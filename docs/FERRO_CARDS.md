# Virtual cards (Ferro)

The card system of Kabuli Paisa on the ledger of Sepex: same fees, same steps, same screens.

## Steps

1. The user asks for a new card or a top-up in Wallet. Card amount + fee leaves the USDT balance at once and is reserved
   (`locked:virtual_card`). Not enough balance, no request.
2. Admin -> Virtual cards: "Approve and get wallet" (new card) or "Get deposit wallet" (top-up). Every request gets its own
   address from Ferro. An old address is never used again.
3. The admin sends the exact amount to that address on BSC. It is what Ferro asks for: card amount + Ferro's own 2%.
4. Ferro confirms it to `/api/cards/ferro/webhook`, usually in about a minute. The card appears (or its balance goes up), and
   the reserved money goes to the receiving account set in the panel.

A rejected request goes back to the user in full. Do not reject a request that was already paid at Ferro.

## What is recorded

In the Postgres database of the exchange, next to the balances, so the money and its record are saved together or not at all:

- `cards`: owner, Ferro's card reference, last 4 digits, network, status, balance, dates.
- `card_orders`: every request (new card or top-up): amount, fee, status, Ferro's reference, deposit address and amount, reason
  of a refusal, who handled it, dates. Rows cannot be deleted.
- `card_events`: every message of Ferro (deposit, card made, top-up, purchase, declined purchase): its id, references, amount,
  shop, address, time.
- `ledger_*`: each movement of the user's money.

## Fees

`amount × Ferro % + Ferro fixed` plus `amount × Sepex % + Sepex fixed`, each half rounded to the cent. The fixed parts are only
for a new card. Defaults: 2% + $0.50 and 2% + $0.50. A $10 card costs 11.40 USDT, a $10 top-up 10.40 USDT.

## Where Sepex differs from Kabuli Paisa

- A request and showing the card number ask for the PIN (and the second step for large amounts), like every payment of Sepex.
- Card number, CVV and expiry are not stored, not even encrypted. They are read from Ferro each time the owner opens them.
- There is an on/off switch. Turning it off stops new requests; existing cards stay visible.

## Setup

1. `scripts/ferro-setup.sh` in Google Cloud Shell saves the live key. Then create a rollout.
2. Admin -> Virtual cards: the 8-digit account that receives the money, the fees, "Turn on for users".

## When something is stuck

- Paid at Ferro but not finished: open the address of the request, "I paid, but it did not finish".
- Messages of Ferro that fit no request are listed in red in the panel and sent to the admin on Telegram.

Tests: `npm run test:cards`. Code: `server/cards/`, `src/components/cards/`, `src/components/AdminCardsPanel.tsx`.
