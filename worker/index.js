// RankCut subscription API: a Cloudflare Worker that talks to Stripe.
//
// Secrets (set with 'wrangler secret put'):
//   STRIPE_SECRET_KEY  your Stripe secret key (sk_test_... or sk_live_...)
//   CODE_SECRET        any long random string; signs customers' access codes
//   ADMIN_KEY          password for the operators' lookup page (admin.html), 20+ characters
// Variables (in wrangler.toml):
//   PRICE_ID           the Stripe price for the Creator plan ($8, 7-day trial, limited videos)
//   STUDIO_PRICE_ID    the Stripe price for the Studio plan ($25, unlimited, background music)
//   VIDEO_LIMIT        videos per billing period on Creator (default 20)
//   PORTAL_CONFIG      the Stripe customer portal configuration (optional)
//   SITE_URL           where the site lives, e.g. https://you.github.io/rankcut/
//   ALLOWED_ORIGINS    comma-separated origins allowed to call this API
//   TRIAL_DAYS         length of the free trial (default 7)

const STRIPE = 'https://api.stripe.com/v1';
const ACTIVE = ['trialing', 'active', 'past_due'];

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    const cors = allowed.includes(origin)
      ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400', Vary: 'Origin' }
      : {};
    const reply = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...cors } });

    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'POST') return reply({ error: 'Not found' }, 404);
    if (!cors['Access-Control-Allow-Origin']) return reply({ error: 'Origin not allowed' }, 403);

    let body = {};
    try { body = await req.json(); } catch (e) { return reply({ error: 'Bad request' }, 400); }

    try {
      const path = new URL(req.url).pathname;
      if (path === '/checkout') return reply(await checkout(env, body));
      if (path === '/claim') return reply(await claim(env, body));
      if (path === '/status') return reply(await status(env, body));
      if (path === '/portal') return reply(await portal(env, body));
      if (path === '/export') return reply(await useVideo(env, body));
      if (path === '/admin/lookup') return reply(await adminLookup(env, body));
      return reply({ error: 'Not found' }, 404);
    } catch (e) {
      if (e instanceof UserError) return reply({ error: e.message, code: e.code }, e.status);
      // A code for a customer Stripe doesn't know (e.g. an old test-mode code) is invalid.
      if (e && e.stripe && e.stripe.code === 'resource_missing' && /^\/(status|portal|export)$/.test(new URL(req.url).pathname)) {
        return reply({ error: "That access code isn't valid.", code: 'bad_code' }, 401);
      }
      console.error('RankCut API error:', String(e && e.message), e && e.stripe ? JSON.stringify({ type: e.stripe.type, code: e.stripe.code, param: e.stripe.param }) : '');
      return reply({ error: 'Something went wrong. Please try again.' }, 500);
    }
  }
};

class UserError extends Error {
  constructor(message, status = 400, code = 'bad_request') { super(message); this.status = status; this.code = code; }
}

/* ---------- Stripe helpers ---------- */
function encode(obj, prefix, out = []) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? prefix + "[" + k + "]" : k;
    if (typeof v === 'object') encode(v, key, out);
    else out.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(v)));
  }
  return out;
}
async function stripe(env, method, path, params = {}) {
  const qs = encode(params).join('&');
  const url = STRIPE + path + (method === 'GET' && qs ? '?' + qs : '');
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Stripe-Version': '2025-03-31.basil'
    },
    body: method === 'GET' ? undefined : qs
  });
  const data = await res.json();
  if (!res.ok) {
    const err = new Error('Stripe: ' + (data.error && data.error.message));
    err.stripe = data.error; err.status = res.status;
    throw err;
  }
  return data;
}

/* ---------- access codes: customer id + signature ---------- */
const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function sign(env, cus) {
  if (!env.CODE_SECRET || env.CODE_SECRET.length < 16) throw new Error('CODE_SECRET is missing or too short');
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.CODE_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(cus));
  return b64url(sig).slice(0, 22);
}
async function makeCode(env, cus) { return 'RC-' + cus.replace(/^cus_/, '') + '-' + await sign(env, cus); }
async function readCode(env, code) {
  const m = /^RC-([A-Za-z0-9]+)-([A-Za-z0-9_-]{22})$/.exec(String(code || '').trim());
  if (!m) throw new UserError("That access code isn't valid.", 401, 'bad_code');
  const cus = 'cus_' + m[1];
  const want = await sign(env, cus);
  let diff = 0;
  for (let i = 0; i < 22; i++) diff |= want.charCodeAt(i) ^ m[2].charCodeAt(i);
  if (diff) throw new UserError("That access code isn't valid.", 401, 'bad_code');
  return cus;
}

/* ---------- subscription state ---------- */
const prices = env => [env.PRICE_ID, env.STUDIO_PRICE_ID].filter(Boolean);
const itemOf = (env, sub) => (sub.items && sub.items.data || []).find(i => i.price && prices(env).includes(i.price.id)) || null;
const planOf = (env, sub) => { const i = itemOf(env, sub); return i && i.price.id === env.STUDIO_PRICE_ID ? 'studio' : 'creator'; };
const limitOf = env => parseInt(env.VIDEO_LIMIT || '20', 10);
function usage(env, sub) {
  // Creator videos are counted per billing period, stored on the subscription itself.
  const item = itemOf(env, sub) || {};
  const period = String(item.current_period_start || sub.current_period_start || 0);
  const m = sub.metadata || {};
  return { period, used: m.rc_period === period ? parseInt(m.rc_used || '0', 10) || 0 : 0 };
}
function summary(env, sub) {
  if (!sub) return { active: false, status: 'none' };
  const item = itemOf(env, sub);
  const plan = planOf(env, sub);
  const out = {
    active: ACTIVE.includes(sub.status),
    status: sub.status,
    plan,
    trial_end: sub.trial_end || null,
    period_end: sub.current_period_end || (item && item.current_period_end) || null,
    cancel_at_period_end: !!sub.cancel_at_period_end,
    cancel_at: sub.cancel_at || null,
    limit: plan === 'studio' ? null : limitOf(env)
  };
  if (plan !== 'studio') out.used = usage(env, sub).used;
  return out;
}
async function bestSub(env, cus) {
  const list = await stripe(env, 'GET', '/subscriptions', { customer: cus, status: 'all', limit: 30 });
  const subs = (list.data || []).filter(s => itemOf(env, s));
  return subs.find(s => ACTIVE.includes(s.status)) || subs[0] || null;
}

/* ---------- endpoints ---------- */
async function checkout(env, { email, plan }) {
  plan = plan === 'studio' ? 'studio' : 'creator';
  if (plan === 'studio' && !env.STUDIO_PRICE_ID) throw new UserError('Studio is not available yet.');
  email = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) throw new UserError('Enter a valid email address.');

  // Same email again: reuse the customer, block a second subscription and skip the trial.
  const found = await stripe(env, 'GET', '/customers', { email, limit: 10 });
  let customer = null, hadSub = false;
  for (const c of found.data || []) {
    const sub = await bestSub(env, c.id);
    if (sub && ACTIVE.includes(sub.status)) {
      throw new UserError('This email already has a RankCut subscription. Enter your access code to unlock this device.', 409, 'already_subscribed');
    }
    if (sub) hadSub = true;
    customer = customer || c.id;
  }

  const site = env.SITE_URL;
  const days = plan === 'creator' ? parseInt(env.TRIAL_DAYS || '7', 10) : 0;
  const session = await stripe(env, 'POST', '/checkout/sessions', {
    mode: 'subscription',
    line_items: [{ price: plan === 'studio' ? env.STUDIO_PRICE_ID : env.PRICE_ID, quantity: 1 }],
    customer: customer || undefined,
    customer_email: customer ? undefined : email,
    success_url: site + (site.includes('?') ? '&' : '?') + 'session_id={CHECKOUT_SESSION_ID}',
    cancel_url: site + '#pricing',
    allow_promotion_codes: true,
    payment_method_collection: 'always',
    subscription_data: hadSub || !days ? undefined : { trial_period_days: days }
  });
  return { url: session.url, plan, trial: !hadSub && days > 0 };
}

async function claim(env, { session_id }) {
  if (!/^cs_[A-Za-z0-9_]+$/.test(String(session_id || ''))) throw new UserError('Bad checkout session.');
  const s = await stripe(env, 'GET', '/checkout/sessions/' + session_id, { expand: ['subscription'] });
  if (s.mode !== 'subscription' || s.status !== 'complete' || !s.customer || !s.subscription) {
    throw new UserError("That checkout isn't finished yet.", 400, 'incomplete');
  }
  const sub = typeof s.subscription === 'object' ? s.subscription : await stripe(env, 'GET', '/subscriptions/' + s.subscription);
  const priceOk = !!itemOf(env, sub);
  if (!priceOk) throw new UserError('That checkout was for a different product.', 400, 'wrong_product');
  return { code: await makeCode(env, s.customer), email: s.customer_details && s.customer_details.email, ...summary(env, sub) };
}

async function status(env, { code }) {
  const cus = await readCode(env, code);
  return summary(env, await bestSub(env, cus));
}

async function useVideo(env, { code }) {
  const cus = await readCode(env, code);
  const sub = await bestSub(env, cus);
  if (!sub || !ACTIVE.includes(sub.status)) throw new UserError('Your subscription has ended. Subscribe again to keep making videos.', 402, 'inactive');
  if (planOf(env, sub) === 'studio') return summary(env, sub);
  const limit = limitOf(env);
  const u = usage(env, sub);
  if (u.used >= limit) {
    throw new UserError("You've made all " + limit + ' videos for this month on Creator. Upgrade to Studio for unlimited videos.', 402, 'limit');
  }
  const updated = await stripe(env, 'POST', '/subscriptions/' + sub.id, { metadata: { rc_period: u.period, rc_used: String(u.used + 1) } });
  return summary(env, updated);
}

async function portal(env, { code, upgrade }) {
  const cus = await readCode(env, code);
  if (upgrade && env.STUDIO_PRICE_ID) {
    // Straight to the "confirm upgrade to Studio" screen.
    const sub = await bestSub(env, cus);
    const item = sub && ACTIVE.includes(sub.status) && planOf(env, sub) === 'creator' && itemOf(env, sub);
    if (item) {
      try {
        const p = await stripe(env, 'POST', '/billing_portal/sessions', {
          customer: cus,
          return_url: env.SITE_URL,
          configuration: env.PORTAL_CONFIG || undefined,
          flow_data: {
            type: 'subscription_update_confirm',
            subscription_update_confirm: { subscription: sub.id, items: [{ id: item.id, price: env.STUDIO_PRICE_ID, quantity: 1 }] },
            after_completion: { type: 'redirect', redirect: { return_url: env.SITE_URL + (env.SITE_URL.includes('?') ? '&' : '?') + 'upgraded=1' } }
          }
        });
        return { url: p.url };
      } catch (e) { console.error('Upgrade flow failed, opening the normal portal:', String(e && e.message)); }
    }
  }
  const p = await stripe(env, 'POST', '/billing_portal/sessions', {
    customer: cus,
    return_url: env.SITE_URL,
    configuration: env.PORTAL_CONFIG || undefined
  });
  return { url: p.url };
}

/* ---------- operators: find a customer's access code ---------- */
async function sameSecret(a, b) {
  const h = async s => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s))));
  const [x, y] = await Promise.all([h(a), h(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
async function adminLookup(env, { key, query }) {
  if (!env.ADMIN_KEY || env.ADMIN_KEY.length < 20) throw new UserError("The lookup tool isn't set up yet: add an ADMIN_KEY secret (20+ characters) to the worker.", 503, 'not_setup');
  // Trim both sides: a space copied along with the password is the usual cause of a mismatch.
  if (!key || !(await sameSecret(String(key).trim(), String(env.ADMIN_KEY).trim()))) {
    await new Promise(r => setTimeout(r, 800)); // slow down guessing
    console.warn('RankCut admin: wrong admin password');
    throw new UserError('Wrong admin password.', 401, 'bad_admin');
  }
  query = String(query || '').trim();
  let customers = [];
  if (/^cus_[A-Za-z0-9]+$/.test(query)) {
    try { customers = [await stripe(env, 'GET', '/customers/' + query)]; } catch (e) { customers = []; }
  } else if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(query)) {
    const found = await stripe(env, 'GET', '/customers', { email: query.toLowerCase(), limit: 10 });
    customers = found.data || [];
  } else throw new UserError('Enter the email address the customer paid with, or a Stripe customer ID (cus_…).');
  const results = [];
  for (const c of customers.filter(c => c && !c.deleted)) {
    const sub = await bestSub(env, c.id);
    results.push({ customer: c.id, email: c.email || '', created: c.created || null, code: await makeCode(env, c.id), ...summary(env, sub) });
  }
  console.log('RankCut admin: lookup returned ' + results.length + ' customer(s)');
  return { results };
}
