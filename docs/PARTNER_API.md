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
`201` = the user has the tokens. `202` = this Telegram user has no Sepex account yet: the tokens are reserved for them (see
**Users without a Sepex account**). Everything below is optional or explains errors.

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

`201` means paid now, `202` means reserved, `200` means this `externalId` was already used (its current state). `completed`
and `expired` are final:
```json
{ "transfer": { "externalId": "withdrawal-8841", "status": "completed", "transferId": "P...", "asset": "PAISA",
  "amount": "1500.5", "recipient": { "type": "telegram", "value": "123456789", "name": "Ah***d" }, "expiresAt": null, "createdAt": "..." } }
```
**On a timeout or a 5xx, retry with the same `externalId`.** Never make a new id for the same withdrawal, and do not
refund the user or pay on-chain until `GET /transfers/{externalId}` answers `404`.

| Status | Code | Meaning |
|---|---|---|
| 401 | `invalid_api_key` | wrong or replaced key |
| 403 | `project_disabled`, `sender_disabled`, `sender_blocked` | turned off by Sepex |
| 404 | `account_not_found` | there is no Sepex account with this number |
| 400 | `insufficient_balance` | top up the project account, then retry |
| 400 | `daily_amount_limit`, `daily_count_limit`, `asset_not_allowed` | the project's limits (rolling 24 hours) |
| 400 | `account_disabled`, `invalid_recipient`, `invalid_amount`, `invalid_external_id`, `invalid_note`, `unknown_asset` | fix the request |
| 409 | `external_id_conflict` | this id was already used with another amount, token or recipient |
| 429 | `rate_limited` | at most 120 requests per minute |

### Users without a Sepex account
When `recipient.type` is `telegram` and that person has no account, the tokens leave your available balance and are
reserved for them. The answer is `202` with `"status": "pending"`, `expiresAt` and a `claimUrl`.
- Show the user the `claimUrl`: they sign in to Sepex **with the same Telegram account** and the tokens are there.
  You then get the webhook `transfer.completed`.
- After 14 days without a sign-in the tokens return to your balance, the status becomes `expired` and you get the webhook
  `transfer.expired`. **Only then refund the user.** The id stays used; a new withdrawal needs a new `externalId`.
- A webhook can be missed, so also check your pending transfers now and then with `GET /transfers/{externalId}`.

An unknown `account` number is never reserved: it answers `404 account_not_found`.

### `GET /transfers/{externalId}`
The same `transfer` with its current `status` (`pending`, `completed` or `expired`), or `404 transfer_not_found` when
this id was never accepted.

### `GET /accounts?type=telegram&value=123456789`
`{"exists": true, "name": "Ah***d", "signupUrl": "https://..."}`. Show the masked name so the user can check an
account number before confirming.

### `POST /holdings`
What your own users hold on Sepex, for example to give them a benefit in your app. Only tokens you have a daily limit for.
It is off (`403 holdings_disabled`) until the Sepex admin turns on **Read balances** for your project.
```json
{ "asset": "ANTS", "telegramIds": ["123456789", "987654321"] }
```
```json
{ "asset": "ANTS", "holdings": [{ "telegramId": "123456789", "account": "5f0c…", "available": "40000", "staked": "100000" }] }
```
- 1 to 200 ids per request. Ids without a Sepex account or without a balance are left out.
- `available` is free to use, `staked` is locked in Sepex staking. Tokens in open orders or withdrawals are not counted.
- Two Telegram ids with the same `account` are one Sepex account: count it once.
- Your project's own account is never in the answer.

### `GET /me`
The project's balances, limits and today's use.

## Returns: from Sepex back to your project
A Sepex user can send tokens back to their account in your project. The recipient is always the account of the same
Telegram user; nobody types an address. It is off until the Sepex admin saves a **return limit** for a token (Admin →
Project API; all users together, rolling 24 hours). It needs a webhook address.

Only users the Sepex admin allowed for your project (same place, by account number) can use it. Everyone else never sees
your project in Sepex. Receiving tokens from your project does not allow a user by itself.

1. The user confirms in Sepex. The amount is locked and you get the webhook `return.created` with
   `{"returnId": "R...", "status": "pending", "asset": "PAISA", "amount": "250.5", "telegramId": "123456789", ...}`.
2. Read it with your own key: `GET /returns/{returnId}`. Find your user by the `telegramId` **Telegram verified**.
3. `POST /returns/{returnId}/accept` moves the tokens to your Sepex account. Or `POST /returns/{returnId}/reject` with
   `{"reason": "user_not_found"}` gives them back to the user. Use `several_accounts` when
   more than one of your accounts has this Telegram id.
4. **Only after `"status": "accepted"`** credit your user, once per `returnId` (make it the unique id of your deposit).

Repeating accept or reject is safe. The opposite decision answers `409` (`return_accepted` or `return_refunded`): follow the
status that `GET` shows. If the credit fails after accepting, answer the webhook with an error and it is sent again.
A return without an answer goes back to the user after 24 hours. Amounts have at most 4 decimals; a user can send 5 a day.

## Webhook
Sepex sends `POST` with JSON to your address:
```json
{ "id": "evt_...", "type": "transfer.completed", "createdAt": "...", "data": { "externalId": "withdrawal-8841", "status": "completed" } }
```
`data` is the whole `transfer`. `type` is `transfer.completed`, `transfer.expired` (refund the user), `return.created` (see **Returns**; `data` is the return), or `ping` for the admin's test. Answer any `2xx` within 8 seconds. Otherwise Sepex tries again, about once an hour, up to 24 times.
After a `201` the webhook is only a second confirmation; for a reserved transfer it is the news. The same event can arrive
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
