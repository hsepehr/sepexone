# Other hosts: Firebase App Hosting and Vercel

Cloud Run (`docs/DEPLOY_CLOUD_RUN.md`) stays the main host. These two are set up so the same code also runs
there; neither needs a code change to switch.

## Firebase App Hosting (recommended way to deploy on every push)

App Hosting runs the app on Cloud Run in the same project (`sepex-one`), builds with `npm run build`,
starts with `npm start`, and redeploys on every push to the chosen branch. Settings live in `apphosting.yaml`.

1. Firebase console → **App Hosting** → *Get started* → connect GitHub repo `hsepehr/sepexone`, root `/`,
   branch `main`, region `us-central1` (or the closest offered). Requires the Blaze plan (same billing as Cloud Run).
2. Let the backend read the existing secrets (names as in `apphosting.yaml`):
   `firebase apphosting:secrets:grantaccess sepex-database-url,telegram-bot-token,cron-secret --backend BACKEND_ID`
3. Grant the backend service account `firebase-app-hosting-compute@sepex-one.iam.gserviceaccount.com`
   `roles/datastore.user` and `roles/iam.serviceAccountTokenCreator` on itself.
4. Copy the remaining Cloud Run variables (APP_URL, DEPOSIT_TON_ADDRESS, ADMIN_EMAILS, ...) into the backend's
   environment in the console. Secrets go in as Secret Manager references, never as plain values.
5. Point cron-job.org at the new URL only after the App Hosting site works.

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
