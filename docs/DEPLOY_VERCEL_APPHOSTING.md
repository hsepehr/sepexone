# Other hosts: Firebase App Hosting and Vercel

Firebase App Hosting is the main web host. Cloud Run (`docs/DEPLOY_CLOUD_RUN.md`) keeps the withdrawal signer
and stays up as a fallback until App Hosting is verified. Vercel is set up for previews only.

## Firebase App Hosting (main site from now on)

Backend `sepexone` in `us-central1`, URL `https://sepexone--sepex-one.us-central1.hosted.app`. It runs on Cloud Run
in the same project, builds with `npm run build`, starts with `npm start`, and redeploys on every push to `main`.

Server settings: all variables of the Cloud Run service are kept in ONE Secret Manager secret, `sepex-server-env`
(a JSON object), read at startup as `SERVER_ENV_JSON` (`server/loadEnv.ts`). Variables set in `apphosting.yaml`
(APP_URL, TON_PROOF_DOMAINS, FIREBASE_SERVICE_ACCOUNT_EMAIL, ...) win over it. `HOT_WALLET_MNEMONIC` is never copied.

One-time setup, in Cloud Shell:
```bash
bash <(curl -fsSL https://raw.githubusercontent.com/hsepehr/sepexone/main/scripts/apphosting-setup.sh)
```
It copies the Cloud Run variables into `sepex-server-env`, grants the App Hosting service account access to it,
Firestore (`roles/datastore.user`) and token signing, and adds the hosted.app domain to Firebase Auth's authorized
domains. Then start a rollout (console → App Hosting → sepexone → Create rollout).

To change a setting later: Secret Manager → `sepex-server-env` → New version (edit the JSON), then Create rollout.
Or rerun the script after changing Cloud Run.

### Moving to a new domain

Every link in a Telegram message or an email comes from `APP_URL` (`server/site.ts`), so the messages need one change.
The "dApp" link in messages to users is the bot's Mini App, from `TELEGRAM_MINI_APP`; step 5 moves it.
The "Sepex" link next to it is the main website, from `LANDING_URL`.
1. App Hosting → sepexone → Settings → Domains: add the domain and wait until it opens the site.
2. Firebase Authentication → Settings → Authorized domains: add it, or signing in there is refused.
3. `apphosting.yaml`: set `APP_URL` to the new address. Leave the old host in `TON_PROOF_DOMAINS`; the new one is
   accepted by itself. The bot keeps working through the old host meanwhile, so do not remove that yet.
4. After the rollout, press "Move to the new domain" in the identity verification part of the admin console, so that
   Telegram calls the new address.
5. In @BotFather, set the bot's website login domain and the address of its Mini App (the one in `TELEGRAM_MINI_APP` too) to the new domain.

The next move, `sepex.fi` for the landing site and `app.sepex.fi` for the exchange, is in `landing/README.md`.

The site's own domain is `sepex.fi`. The hosted.app address keeps serving the same site and must not redirect:
partners (ANTS) call the Partner API there and refuse redirects.

Scheduled jobs: both services share the same database, so cron-job.org can keep calling Cloud Run until Cloud Run
is turned off. Before turning it off, change the three job URLs to the hosted.app domain.
The withdrawal signer stays on Cloud Run.

## Vercel (preview / backup only)

`vercel.json` builds the Vite site to `dist/` (served by Vercel's CDN) and sends `/api/*` and
`/tonconnect-manifest.json` to one function, `api/index.ts`, which runs the same Express app.

Limits to know before making Vercel the main host:
- The free Hobby plan is for personal, non-commercial use. A live exchange needs the Pro plan.
- Vercel's own cron on Hobby runs once a day. Keep the jobs on cron-job.org (they are plain HTTP calls).
- The withdrawal signer (`npm run worker:signer`) is a long-running worker and cannot run on Vercel.
  It stays on Cloud Run.
- Vercel has no Google runtime identity, so Firebase Admin needs `FIREBASE_SERVICE_ACCOUNT_JSON`
  (a service-account key) instead of `FIREBASE_SERVICE_ACCOUNT_EMAIL`.
- In-memory rate limits reset per function instance.

Database (Neon) on Vercel: use the **pooled** URL (host contains `-pooler`) as `DATABASE_URL`, set
`DATABASE_POOL_MAX=1`, and the **direct** URL as `DATABASE_URL_UNPOOLED`. Migrations use the direct URL
when it is set, because the pooler cannot hold the migration lock. The Neon integration in the Vercel
marketplace sets both automatically.
