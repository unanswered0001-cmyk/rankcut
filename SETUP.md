# Turning on RankCut subscriptions

**Status: live.** The worker runs at https://rankcut-api.unanswered0001.workers.dev with the
live Stripe plan `price_1UoYtrDwHsixdUg3JMZJXfZI` and portal `bpc_1UoYtyDwHsixdUg30llbAs5a`.
The steps below are kept for reference.

RankCut has two plans: Creator ($8/month, 7-day free trial, 20 videos a month) and Studio ($25/month, unlimited videos plus background music). Three pieces make that work:

| Piece | Where it runs | What it does |
| --- | --- | --- |
| The site (`index.html`) | GitHub Pages | The editor. Locks "Make my video" until the visitor has a trial or subscription. |
| The API (`worker/index.js`) | Cloudflare Workers (free plan) | Starts Stripe checkouts, checks subscriptions, opens the billing portal. Holds your secret Stripe key. |
| Stripe | Stripe | Takes payments, runs the trial, sends receipts, handles cancelling. With Managed Payments on, Stripe also handles sales tax. |

Already done in your Stripe **sandbox**: the "RankCut Pro" product ($8/month,
`price_1UoX5fDRZbUSTSXGxpvmpofs`, tax category "SaaS, personal use") and the
customer portal (`bpc_1UoXEiDRZbUSTSXGkoK99NAN`).

## 1. Put the API on Cloudflare (about 10 minutes)

1. Create a free account at https://dash.cloudflare.com/sign-up.
2. Go to **Workers & Pages → Create → Create Worker**. Name it `rankcut-api` and press **Deploy**.
3. Press **Edit code**. Delete everything in the editor, paste in the whole of
   [`worker/index.js`](worker/index.js), then press **Deploy**.
4. Go to the worker's **Settings → Variables and Secrets** and add these as **Text**:

   | Name | Value |
   | --- | --- |
   | `PRICE_ID` | `price_1UoX5fDRZbUSTSXGxpvmpofs` |
   | `PORTAL_CONFIG` | `bpc_1UoXEiDRZbUSTSXGkoK99NAN` |
   | `SITE_URL` | `https://unanswered0001-cmyk.github.io/rankcut/` |
   | `ALLOWED_ORIGINS` | `https://unanswered0001-cmyk.github.io` |
   | `TRIAL_DAYS` | `7` |

   And these as **Secret**:

   | Name | Value |
   | --- | --- |
   | `STRIPE_SECRET_KEY` | Your sandbox secret key, from the Stripe dashboard: **Developers → API keys** (starts with `sk_test_`) |
   | `CODE_SECRET` | Any long random text, at least 32 characters. Never change it later, or everyone's access codes stop working. |

5. Copy the worker's address, shown at the top of the page. It looks like
   `https://rankcut-api.YOUR-NAME.workers.dev`.

Prefer the command line? From the `worker` folder: `npx wrangler deploy`, then
`npx wrangler secret put STRIPE_SECRET_KEY` and `npx wrangler secret put CODE_SECRET`.

## 2. Connect the site to it

Put the worker address in `index.html`:

```html
<meta name="rankcut-api" content="https://rankcut-api.YOUR-NAME.workers.dev">
```

Done: the worker is at `https://rankcut-api.unanswered0001.workers.dev`. Then merge the `subscriptions` branch into `main` so GitHub Pages serves it.
(Or give Claude the address and it will do both.)

## 3. Test with a fake card

On the live site, start a trial with any email and the card `4242 4242 4242 4242`,
any future expiry date and any CVC. You should come back to RankCut with a
"You're in" box and an access code, and "Make my video" should work. Check the
subscription in the Stripe dashboard (sandbox), then try **Manage subscription → Cancel**.

## 4. Go live with real money

1. Activate your Stripe account (business details, bank account for payouts).
2. In **live** mode, create the same product and price (tax code `txcd_10103000`) and a
   customer portal configuration. Claude can do this through the Stripe connector.
3. In Cloudflare, replace `PRICE_ID`, `PORTAL_CONFIG` and `STRIPE_SECRET_KEY`
   (now `sk_live_...`) with the live values.
4. Done: Terms and Privacy are filled in (AIIV, unanswered0001@gmail.com, Idaho).

## Operator lookup (lost access codes)

`admin.html` lets operators find a customer's plan and access code by email.
It needs a worker secret called `ADMIN_KEY`: a password of 20+ characters that
you choose. Add it in Cloudflare → rankcut-api → Settings → Variables and
Secrets → Add → Type **Secret**, then Deploy. Share it only with operators;
change it whenever an operator leaves.
