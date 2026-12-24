# Sepex Partner API

Let your users withdraw to their Sepex account instead of an on-chain wallet: instant, no network fee, one
request from your server. You keep your own rules and approval; call Sepex only after you approved a withdrawal.

Base URL: `https://sepexone--sepex-one.us-central1.hosted.app/api/partner/v1`

## One request is enough
```bash
curl https://sepexone--sepex-one.us-central1.hosted.app/api/partner/v1/transfers \
  -H "Authorization: Bearer $SEPEX_API_KEY" -H "Content-Type: application/json" \
  -d '{"externalId":"withdrawal-8841","asset":"PAISA","amount":"1500","recipient":{"type":"telegram","value":"123456789"}}'
```
`201` = the user has the tokens. Everything below is optional or explains errors.

## Setup (Sepex admin)
1. Create a Sepex account for the project and deposit its tokens there. Transfers are paid from this balance.
2. Admin → **Project API**: enter the name, that account number, the token and a daily limit, then **Create project and key**.
   Copy both values into the project's **server** settings: `SEPEX_API_KEY` and `SEPEX_WEBHOOK_SECRET`. They are shown once.
3. Press **Turn on**. **Turn off** stops the key at once.

More tokens, or another daily limit: Admin → **Project payout senders**, same account number.

Never put the key in a website, an app or a Git repository. Whoever has it can spend the project's balance up to
its daily limits. If it leaks, press **New key**: the old key and webhook secret stop working immediately.

## Requests
Every request needs `Authorization: Bearer <SEPEX_API_KEY>`. Errors are `{"error": {"code", "message"}}`.

### `POST /transfers`
```json
{
  "externalId": "withdrawal-8841",
  "asset": "PAISA",
  "amount": "1500.5",
  "recipient": { "type": "telegram", "value": "123456789" },
  "note": "Kabuli Paisa withdrawal"
}
```
- `externalId`: your withdrawal id, 1-160 characters (`A-Z a-z 0-9 . _ : -`). **One id is paid once.**
- `amount`: a string.
- `recipient.type`: `telegram` (the numeric id your server verified) or `account` (the 8-digit Sepex account number).

`201` means paid now, `200` means this `externalId` was already paid (same answer). Both are final:
```json
{ "transfer": { "externalId": "withdrawal-8841", "status": "completed", "transferId": "P...", "asset": "PAISA",
  "amount": "1500.5", "recipient": { "type": "telegram", "value": "123456789", "name": "Ah***d" }, "createdAt": "..." } }
```
**On a timeout or a 5xx, retry with the same `externalId`.** Never make a new id for the same withdrawal, and do not
refund the user or pay on-chain until `GET /transfers/{externalId}` answers `404`.

| Status | Code | Meaning |
|---|---|---|
| 401 | `invalid_api_key` | wrong or replaced key |
| 403 | `project_disabled`, `sender_disabled`, `sender_blocked` | turned off by Sepex |
| 404 | `account_not_found` | this person has no Sepex account yet; show them the sign-up link |
| 400 | `insufficient_balance` | top up the project account, then retry |
| 400 | `daily_amount_limit`, `daily_count_limit`, `asset_not_allowed` | the project's limits (rolling 24 hours) |
| 400 | `account_disabled`, `invalid_recipient`, `invalid_amount`, `invalid_external_id`, `invalid_note`, `unknown_asset` | fix the request |
| 409 | `external_id_conflict` | this id was already paid with another amount, token or recipient |
| 429 | `rate_limited` | at most 120 requests per minute |

### `GET /transfers/{externalId}`
The same `transfer`, or `404 transfer_not_found` when it was not paid.

### `GET /accounts?type=telegram&value=123456789`
`{"exists": true, "name": "Ah***d", "signupUrl": "https://..."}`. Show the masked name so the user can check an
account number before confirming.

### `GET /me`
The project's balances, limits and today's use.

## Webhook
Sepex sends `POST` with JSON to your address:
```json
{ "id": "evt_...", "type": "transfer.completed", "createdAt": "...", "data": { "externalId": "withdrawal-8841", "status": "completed" } }
```
`data` is the whole `transfer`. `type` is `ping` for the admin's test. Answer any `2xx` within 8 seconds. Otherwise Sepex tries again, about once an hour, up to 24 times.
The answer to `POST /transfers` is already final, so the webhook is a second confirmation. The same event can arrive
twice: ignore an `id` you have seen.

Check the signature on the **raw** body before trusting it:
```js
import crypto from 'node:crypto';

export function isFromSepex(rawBody, header, secret) {
  const { t, v1 } = Object.fromEntries(String(header).split(',').map((p) => p.split('=')));
  if (!t || !v1 || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return v1.length === expected.length && crypto.timingSafeEqual(Buffer.from(v1), Buffer.from(expected));
}
// isFromSepex(rawBody, req.headers['sepex-signature'], process.env.SEPEX_WEBHOOK_SECRET)
```

`INTERNAL_TRANSFER_SECRET` on the Sepex server protects the keys. Changing it invalidates every project's key and
webhook secret, so create new ones afterwards.
