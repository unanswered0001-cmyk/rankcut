# RankCut

A free ranking-video maker for YouTube Shorts, Instagram Reels and TikTok.

Upload clips, trim each one, put them in rank order and export one vertical
1080×1920 countdown video with a title, an on-screen ranking list and captions.

Everything runs in the browser: videos are never uploaded anywhere. No watermark.
Two plans (Stripe): Creator $8/month with a 7-day free trial and 20 videos a month, and Studio $25/month with unlimited videos and background music. See [SETUP.md](SETUP.md) to switch on
subscriptions.

- Chrome, Edge and Safari export MP4. Firefox exports WebM.
- Rendering runs in real time, so keep the tab open and visible while it works.

The site is `index.html` (plus `terms.html` and `privacy.html`), served with
GitHub Pages. `worker/` is the small Cloudflare Worker that talks to Stripe.

Live at https://unanswered0001-cmyk.github.io/rankcut/
