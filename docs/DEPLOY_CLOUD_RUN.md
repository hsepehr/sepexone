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
| Staking rewards (accrue + credit to exchange accounts from the rewards pool) | `POST /api/cron/distribute-epoch` | daily 00:05 UTC |
| Ledger audit (optional) | `GET /api/cron/ledger-reconcile` | daily 00:15 UTC |
| Deposit scan + 24h-delay promotion | `GET /api/cron/payments-tick` | only if the signer has no `DEPOSIT_TON_ADDRESS`: every 30 min |

Use the App Hosting URL `https://sepexone--sepex-one.us-central1.hosted.app`. All send `Authorization: Bearer <CRON_SECRET>`.

Neon: the database suspends only after 5 quiet minutes and every wake-up is billed for at least those 5 minutes.
The signer (section 7) does the deposit scan, delayed-withdrawal promotion and payouts once per
`SIGNER_INTERVAL_MS` (default 30 min, on :00/:30), and the idle market maker checks on the same slots, so
background work wakes the database about 48 times a day. Do not schedule any job more often than that.
Immediate paths, which run only while a user is active and the database is awake anyway:
- **Withdrawals:** when a withdrawal is approved (automatically or by an admin) or payouts are switched on, the
  website calls `POST <SIGNER_URL>/wake` with a Google ID token, and the signer runs its pass at once. It then
  follows an in-flight payout every 20 s until it is confirmed. The setup script grants the App Hosting account
  `roles/run.invoker` on `sepex-signer` and writes `SIGNER_URL` to `sepex-server-env`.
- **Deposits:** after a transfer, the deposit sheet calls `POST /api/deposits/check` (signed-in users, at most
  one scan per 10 s per instance) a few times, and offers an "I sent it, check now" button. The audit returns HTTP 409 if any asset does not sum to zero
or any balance differs from its entries: alert on non-200.

## 6. Ledger tests
Need an empty throwaway database:
```bash
TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:ledger
```

## 7. Withdrawal signer and hot wallet (separate service)
The hot-wallet key must never live in the public web service. One command in Cloud Shell creates a
fresh V5R1 wallet, stores its 24 words straight in Secret Manager (`hot-wallet-mnemonic`, never printed),
creates the `sepex-signer` service account as the only reader, deploys the signer and tells the website
the wallet address:
```bash
bash <(curl -fsSL https://raw.githubusercontent.com/hsepehr/sepexone/main/scripts/hot-wallet-setup.sh) ADMIN_TELEGRAM_CHAT_ID
```
- The website never calls the signer (no `SIGNER_URL`, no IAM between them). The signer polls the ledger database
  (`DATABASE_URL`) and writes a heartbeat there; the admin hot wallet card shows it (running/offline, version, last error).
- The image is built from `Dockerfile.signer`. Logs: `gcloud run services logs read sepex-signer --region us-west2 --limit 50`.
- `max-instances=1`: one signer only (the database also allows only one payout in flight).
- Payouts start **paused**. Fund the wallet from the cold wallet, then press "Turn on payouts" in the admin panel.
  "Emergency stop" there stops new payouts at once.
- Keep only a small float in the hot wallet (~$100-200). Refill it by hand from the cold wallet; the signer sends a
  Telegram alert (to `ADMIN_TELEGRAM_CHAT_ID`) when a payout is waiting for funds or a balance is under `hot_low_balance`.
- Limits per asset: `auto_approve_max` (per withdrawal) and `hot_daily_cap` (automatic payouts per rolling 24h, all
  users together). Anything above waits in "Needs approval". Approved payouts the wallet cannot cover stay queued, never failed.
- The hot wallet is a **V5R1** wallet; `HOT_WALLET_ADDRESS` must match the mnemonic or the signer refuses to start.

## 8. Enabling deposits and withdrawals
Everything starts disabled. After a small mainnet test, enable per asset in SQL:
```sql
UPDATE assets SET deposits_enabled = true, withdrawals_enabled = true WHERE code = 'TON';
```
Limits per asset (smallest units): `min_deposit`, `min_withdrawal`, `withdrawal_fee`,
`daily_withdrawal_cap` (per user, rolling 24h) and `auto_approve_max` (above it an admin approves).

Deposits are plain transfers with no memo or comment (commented transfers to unknown addresses
get flagged as spam by Tonviewer and wallets). A deposit is credited to the user who verified the
SENDING wallet with TON Connect. Deposits from a wallet nobody has verified yet wait as `unmatched`
and are credited when the owner verifies that wallet. Deposits sent straight from a centralized
exchange (Binance, OKX, ...) come from the exchange's wallet and can't be matched automatically.

Withdrawals to a wallet the user proved with TON Connect (`ton_proof`) are paid right away; other
addresses wait 24 hours. Failed payouts never refund automatically: the admin queue shows them.

## 9. Spot trading (order book)

Migration `003_spot_orderbook.sql` adds orders, trades and the matching engine tables. It works the same
way for every market, so a new token needs no code change:

1. Admin panel → "Spot tokens and markets" → **Add token**: code, name, decimals and the jetton master
   address. Check decimals and address on Tonviewer first; they cannot be changed afterwards.
2. Set the token's limits (min deposit/withdrawal, fee, daily cap), then tick deposits/withdrawals.
3. **Create market** (e.g. `NEWT/USDT`) with price tick, lot size, minimum order and fees. New markets
   start `halted`.
4. Set the market to `active`. `cancel_only` stops new orders but lets users cancel; `halted` also
   cancels every resting order and returns the funds.

Every order locks its funds in the ledger first, each fill is one balanced ledger transaction, and the
daily `/api/cron/ledger-reconcile` job now also checks that locked balances equal what open orders
hold and that no order book is crossed (it answers 409 if anything is off).

Tests: `TEST_DATABASE_URL=... npm run test:spot` (or `npm run test:server` for everything).

## 10. Virtual liquidity pool (AMM)

Migration `004_virtual_amm.sql` adds a constant-product pool (x · y = k, like STON.fi) to any spot
market. Takers always get the better of the order book and the pool; buying raises the pool price,
selling lowers it.

1. Deposit the tokens the pool should be able to hand out into **your own** exchange account (normal
   deposit), e.g. PAISA and some USDT.
2. Admin panel → "Virtual pool": choose the market, set the virtual reserves (PAISA/USDT is seeded with
   x = 10,000,000 PAISA and y = 10,000 USDT, price 0.001). The ratio is the price; the size is the depth.
3. "Fund pool from my balance" moves real tokens into the pool's inventory. The pool can never give out
   more than this inventory, and it pays sellers at most the daily cap in USDT per UTC day.
4. Enable the pool, then make sure the market itself is `active`.

`GET /api/spot/preview` shows what an order would get before it is sent (the Spot screen uses it).

## 11. Where settings live (so a deploy never loses them)

- **Public web settings** (`VITE_*`) are in `.env.production` in the repo. Vite reads them during
  `npm run build`, so every `gcloud run deploy --source .` includes them. Only public values belong there.
- **Server settings and secrets** are on the Cloud Run service (Variables & Secrets / Secret Manager).
  `gcloud run deploy --source .` keeps them. Never put them in a `.env` file: `.env*` is git-ignored, so
  a deploy from GitHub would not have them. (Deploys from AI Studio used a `.env` file; that is why
  switching to GitHub deploys looked like the variables had been deleted.)
- Use `--update-env-vars` / `--update-secrets` to change them, never `--set-env-vars` (that replaces the
  whole list). A variable that is a secret reference (e.g. `DATABASE_URL`) can only be changed with
  `--update-secrets`.
