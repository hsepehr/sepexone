# Sepex landing site

The public page that presents Sepex. It is separate from the exchange: own folder, own server, no shared code and no packages.

- `text/<language>.json`: every text, one file per language. `en.json` is the reference; the build stops if a language lacks a text.
- `page.mjs`: the page. `style.css`: its look, dark and light. `client.js`: theme, market tabs and live prices (public Orderly API).
- `build.mjs` writes `dist/` (`/fa/`, `/ps/`, …; English at `/en/`). `server.mjs` serves it; `/` opens the visitor's language.
- `pictures.mjs` makes the pictures in `public/`: `share/` (shown with a link to the site in Telegram or X) and `steps/`
  (the "Start in three steps" screenshots, taken from the live exchange, signed out). Run it by hand when the title or
  those screens change; it needs Playwright: `node pictures.mjs`.

```
npm run build && npm start   # http://localhost:8080
npm test
```

## Put it online

The landing site takes `sepex.fi` and the exchange moves to `app.sepex.fi`. The order matters, so that nothing is down:

1. Exchange: move it to `app.sepex.fi` with "Moving to a new domain" in `docs/DEPLOY_VERCEL_APPHOSTING.md`
   (domain, Firebase authorized domains, `APP_URL`, admin button, BotFather). Add `sepex.fi` to `TON_PROOF_DOMAINS`.
   Both addresses work at this point.
2. Landing: Firebase console → App Hosting → Create backend, repository `hsepehr/sepexone`, branch `main`,
   **root directory `landing`**. Look at it on its hosted.app address.
3. Move the domain `sepex.fi` from the exchange's backend to the landing backend.

After step 3 this site sends old links (`/?ref=`, `/?gift=`, `/?section=`, `/p2p`, `/api/…`, the Telegram Mini App) on to the exchange.
Callers that refuse redirects (Telegram's webhook, partners, scheduled jobs) must already use `app.sepex.fi` or the hosted.app address.
People sign in once more, because a sign-in belongs to one address.

Links to the terms, privacy, risk and contact pages are left out until their texts are approved (`src/legal/content.ts`).
