# Deploying Sepex One on Cloud Run + Cloud SQL (PostgreSQL)

## 1. Cloud SQL
```bash
gcloud sql instances create sepex-db --database-version=POSTGRES_16 \
  --region=REGION --tier=db-custom-1-3840 --availability-type=REGIONAL \
  --backup-start-time=03:00 --enable-point-in-time-recovery
gcloud sql databases create sepex --instance=sepex-db
gcloud sql users create sepex_app --instance=sepex-db --password='STRONG_PASSWORD'
```
Store the password in Secret Manager, not in the repo.

## 2. Cloud Run service
```bash
gcloud run deploy sepex-one --source . --region=REGION \
  --add-cloudsql-instances=PROJECT:REGION:sepex-db \
  --set-env-vars=RUN_MIGRATIONS=true,FIREBASE_SERVICE_ACCOUNT_EMAIL=RUNTIME_SA@PROJECT.iam.gserviceaccount.com \
  --set-secrets=DATABASE_URL=sepex-database-url:latest,TELEGRAM_BOT_TOKEN=telegram-bot-token:latest,CRON_SECRET=cron-secret:latest
```
`sepex-database-url` secret value:
`postgresql://sepex_app:STRONG_PASSWORD@/sepex?host=/cloudsql/PROJECT:REGION:sepex-db`

The runtime service account needs:
- `roles/cloudsql.client`
- `roles/datastore.user` (Firestore, staking cron)
- `roles/iam.serviceAccountTokenCreator` on itself (signs Telegram login tokens)

Migrations run on startup under an advisory lock, so several instances starting together are safe.
To run them by hand: `DATABASE_URL=... npm run db:migrate`.

## 3. Firestore rules
```bash
firebase deploy --only firestore:rules
```

## 4. Firebase Authentication
- Enable **Google** only. Keep Email/Password and Email link **disabled**.
- Telegram users sign in with server-issued custom tokens (no provider to enable).

## 5. Scheduled jobs (Cloud Scheduler or cron-job.org)
| Job | Endpoint | Schedule |
| --- | --- | --- |
| Staking rewards | `POST /api/cron/distribute-epoch` | daily 00:05 UTC |
| Ledger audit | `GET /api/cron/ledger-reconcile` | hourly |

Both send `Authorization: Bearer <CRON_SECRET>`. The audit returns HTTP 409 if any asset does not sum to zero
or any balance differs from its entries: alert on non-200.

## 6. Ledger tests
Need an empty throwaway database:
```bash
TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:ledger
```
