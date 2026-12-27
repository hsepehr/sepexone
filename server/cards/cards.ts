/**
 * Virtual cards: orders, their money, and what Ferro reports about them. See db/migrations/034_virtual_cards.sql.
 *
 *   pending -> submitting -> awaiting_payment -> paid -> completed
 *      \____________\_______________\______________________ refunded
 *
 * Every step runs under the order's row lock and each order has one ledger key for its end, so it is settled once:
 * either the payer account gets the locked amount, or the user does.
 */
import crypto from 'node:crypto';
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { postTransactionInClient, toLedgerError, userAccount } from '../ledger/ledger.ts';
import { assertCanSendOut } from '../kyc/kyc.ts';
import { telegramNotifier, type Notify } from '../payments/hotWallet.ts';
import { assertNotBlocked, inTx, SecurityError } from '../security/controls.ts';
import { guardPin, guardSend, loadSendPrices, type Proof } from '../security/guard.ts';
import { uidFromAccount } from '../transfers/payouts.ts';
import { TransferError } from '../transfers/transfers.ts';
import { cardFeeCents, type CardFees } from '../../src/lib/cardFees.ts';
import { CardError, ferro as liveFerro, type Ferro } from './ferro.ts';

export { CardError } from './ferro.ts';

/** Orders are paid in this token of the exchange; it counts as one US dollar. */
export const PAY_ASSET = 'USDT';
/** How the admin pays Ferro. */
const NETWORK = 'bsc:usdt';
/** A request to Ferro that never came back may be tried again after this. */
const SUBMIT_MINUTES = 2;

type Db = pg.Pool | pg.PoolClient;

/* ------------------------------------------------------------------ */
/* settings                                                            */
/* ------------------------------------------------------------------ */

export interface CardSettings {
  enabled: boolean;
  payer_uid: string | null;
  ferro_percent: string;
  ferro_fixed: string;
  sepex_percent: string;
  sepex_fixed: string;
  min_usd: string;
}

export async function loadCardSettings(db: Db = getPool()): Promise<CardSettings> {
  const r = await db.query<CardSettings>(
    `SELECT enabled, payer_uid, ferro_percent::text, ferro_fixed::text, sepex_percent::text, sepex_fixed::text, min_usd::text FROM card_settings WHERE id`,
  );
  return r.rows[0];
}

const usd = (v: unknown, name: string) => {
  const s = String(v ?? '').trim();
  if (!/^\d{1,5}(\.\d{1,2})?$/.test(s)) throw new CardError(400, `${name} must be a number with at most 2 decimals`);
  return s;
};

export async function saveCardSettings(input: Record<string, unknown>, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  if (typeof input.enabled !== 'boolean') throw new CardError(400, 'enabled must be true or false');
  const account = String(input.payerAccount ?? '').trim();
  let payer: string | null = null;
  if (account) {
    if (!/^\d{8}$/.test(account)) throw new CardError(400, 'Enter the 8-digit Sepex account number');
    payer = await uidFromAccount(pool, account);
  }
  if (input.enabled && !payer) throw new CardError(400, 'Enter the account that pays Ferro first');
  const [ferroPercent, sepexPercent] = [usd(input.ferroPercent, 'Ferro fee'), usd(input.sepexPercent, 'Sepex fee')];
  if (Number(ferroPercent) > 50 || Number(sepexPercent) > 50) throw new CardError(400, 'A fee can be at most 50%');
  const min = usd(input.minUsd, 'Minimum');
  if (Number(min) < 1) throw new CardError(400, 'The minimum is at least 1 USD');
  await pool.query(
    `UPDATE card_settings SET enabled = $1, payer_uid = $2, ferro_percent = $3, ferro_fixed = $4, sepex_percent = $5, sepex_fixed = $6, min_usd = $7, updated_by = $8, updated_at = now() WHERE id`,
    [input.enabled, payer, ferroPercent, usd(input.ferroFixed, 'Ferro fixed fee'), sepexPercent, usd(input.sepexFixed, 'Sepex fixed fee'), min, adminUid],
  );
}

const feesOf = (s: CardSettings): CardFees => ({
  ferroPercent: Number(s.ferro_percent), ferroFixed: Number(s.ferro_fixed), sepexPercent: Number(s.sepex_percent), sepexFixed: Number(s.sepex_fixed),
});

/* ------------------------------------------------------------------ */
/* reading                                                             */
/* ------------------------------------------------------------------ */

interface OrderRow {
  id: string;
  public_id: string;
  uid: string;
  card_id: string | null;
  kind: 'issue' | 'topup';
  asset: string;
  amount: string;
  card_cents: number;
  fee_cents: number;
  status: 'pending' | 'submitting' | 'awaiting_payment' | 'paid' | 'completed' | 'refunded';
  ferro_ref: string | null;
  deposit_address: string | null;
  deposit_asset: string | null;
  deposit_cents: string | null;
  deposit_note: string | null;
  error: string | null;
  reason: string | null;
  created_at: Date;
  settled_at: Date | null;
}
const isOpen = (o: OrderRow) => !['completed', 'refunded'].includes(o.status);

/** What the user sees: the steps between us and Ferro are one "processing". */
const userOrder = (o: OrderRow & { card?: string | null }) => ({
  id: o.public_id,
  kind: o.kind,
  card: o.card ?? null,
  cardCents: o.card_cents,
  feeCents: o.fee_cents,
  status: isOpen(o) && o.status !== 'pending' ? 'processing' : o.status,
  reason: o.reason,
  createdAt: o.created_at,
});

export async function myCards(uid: string, pool: pg.Pool = getPool()) {
  const [s, cards, orders, events] = await Promise.all([
    loadCardSettings(pool),
    pool.query<{ id: string; last4: string | null; network: string | null; status: string; balance: string }>(
      `SELECT public_id AS id, last4, network, status, balance_cents::text AS balance FROM cards WHERE uid = $1 ORDER BY id DESC`,
      [uid],
    ),
    pool.query<OrderRow & { card: string | null }>(
      `SELECT o.*, c.public_id AS card FROM card_orders o LEFT JOIN cards c ON c.id = o.card_id WHERE o.uid = $1 ORDER BY o.id DESC LIMIT 30`,
      [uid],
    ),
    pool.query<{ id: string; card: string; type: string; cents: string | null; merchant: string | null; created_at: Date }>(
      `SELECT e.event_id AS id, c.public_id AS card, e.type, e.amount_cents::text AS cents, e.merchant, e.created_at
         FROM card_events e JOIN cards c ON c.id = e.card_id
        WHERE c.uid = $1 AND e.type LIKE 'card.%' AND e.type NOT IN ('card.created', 'card.funded') ORDER BY e.created_at DESC LIMIT 50`,
      [uid],
    ),
  ]);
  return {
    enabled: s.enabled,
    fees: feesOf(s),
    minUsd: Number(s.min_usd),
    asset: PAY_ASSET,
    cards: cards.rows.map((c) => ({ ...c, balanceCents: Number(c.balance), balance: undefined })),
    orders: orders.rows.map(userOrder),
    payments: events.rows.map((e) => ({ id: e.id, card: e.card, type: e.type.slice(5), cents: Number(e.cents ?? 0), merchant: e.merchant, createdAt: e.created_at })),
  };
}

/* ------------------------------------------------------------------ */
/* ordering                                                            */
/* ------------------------------------------------------------------ */

const locked = (uid: string, asset: string) => userAccount(uid, asset, 'locked', 'virtual_card');

export async function createCardOrder(
  input: { uid: string; kind: unknown; card?: unknown; amountUsd: unknown; requestKey: unknown; proof?: Proof },
  pool: pg.Pool = getPool(),
) {
  const { uid } = input;
  const kind = input.kind;
  if (kind !== 'issue' && kind !== 'topup') throw new CardError(400, 'Unknown order');
  const key = String(input.requestKey ?? '');
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(key)) throw new CardError(400, 'Invalid request key');
  const cents = Math.round(Number(usd(input.amountUsd, 'The amount')) * 100);
  const already = async (db: Db) => (await db.query<OrderRow>('SELECT * FROM card_orders WHERE uid = $1 AND request_key = $2', [uid, key])).rows[0];
  const first = await already(pool);
  if (first) return { order: userOrder(first), created: false };

  const decimals = (await pool.query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1', [PAY_ASSET])).rows[0].decimals;
  const prices = await loadSendPrices(pool, uid, PAY_ASSET);
  try {
    return await inTx(pool, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`cards:${uid}`]);
      const raced = await already(c);
      if (raced) return { order: userOrder(raced), created: false };
      const s = await loadCardSettings(c);
      if (!s.enabled) throw new CardError(403, 'Virtual cards are not available now');
      if (s.payer_uid === uid) throw new CardError(400, 'This account pays for the cards, so it cannot order one');
      if (cents < Number(s.min_usd) * 100) throw new CardError(400, `The minimum amount is $${Number(s.min_usd)}`);
      await assertCanSendOut(c, uid, (status, msg) => new CardError(status, msg));

      let cardId: string | null = null;
      if (kind === 'topup') {
        const card = (await c.query<{ id: string; status: string }>('SELECT id, status FROM cards WHERE public_id = $1 AND uid = $2', [String(input.card ?? ''), uid])).rows[0];
        if (!card) throw new CardError(404, 'Card not found');
        if (card.status !== 'active') throw new CardError(409, 'This card is not active');
        if ((await c.query(`SELECT 1 FROM card_orders WHERE card_id = $1 AND kind = 'topup' AND status NOT IN ('completed', 'refunded')`, [card.id])).rowCount)
          throw new CardError(409, 'A top-up of this card is already under way');
        cardId = card.id;
      }

      const fee = cardFeeCents(kind, cents, feesOf(s));
      const amount = BigInt(cents + fee) * 10n ** BigInt(decimals - 2);
      const total = `${((cents + fee) / 100).toFixed(2)} ${PAY_ASSET}`;
      await guardSend(
        c,
        uid,
        {
          asset: PAY_ASSET,
          amount,
          action: `card:${kind}:${cardId ?? 'new'}:${amount}`,
          message: kind === 'issue' ? `گرفتن کارت مجازی، ${total}\nNew virtual card, ${total}` : `شارژ کارت مجازی، ${total}\nVirtual card top-up, ${total}`,
        },
        prices,
        input.proof,
      );
      const id = `C${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(8).toString('hex').toUpperCase()}`;
      await postTransactionInClient(c, {
        idempotencyKey: `card-hold:${id}`,
        type: 'internal_transfer',
        createdBy: uid,
        reference: { cardOrder: id, step: 'hold' },
        legs: [
          { account: userAccount(uid, PAY_ASSET), amount: -amount },
          { account: locked(uid, PAY_ASSET), amount },
        ],
      });
      const r = await c.query<OrderRow>(
        `INSERT INTO card_orders (public_id, request_key, uid, card_id, kind, asset, amount, card_cents, fee_cents)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
        [id, key, uid, cardId, kind, PAY_ASSET, amount.toString(), cents, fee],
      );
      return { order: userOrder(r.rows[0]), created: true };
    });
  } catch (err) {
    if (err instanceof CardError || err instanceof SecurityError || err instanceof TransferError) throw err;
    const le = toLedgerError(err);
    if (le.code === 'insufficient_funds') throw new CardError(400, 'Insufficient balance');
    throw le;
  }
}

/* ------------------------------------------------------------------ */
/* settling                                                            */
/* ------------------------------------------------------------------ */

const lockOrder = async (c: pg.PoolClient, publicId: string) =>
  (await c.query<OrderRow>('SELECT * FROM card_orders WHERE public_id = $1 FOR UPDATE', [publicId])).rows[0];

/** The caller holds the order's row lock and has checked that it is open. */
async function settle(c: pg.PoolClient, o: OrderRow, to: 'completed' | 'refunded', by: string, reason: string | null = null) {
  const target = to === 'refunded' ? o.uid : (await loadCardSettings(c)).payer_uid;
  if (!target) throw new CardError(409, 'No account is set that pays Ferro');
  await postTransactionInClient(c, {
    idempotencyKey: `card-settle:${o.public_id}`,
    type: 'internal_transfer',
    createdBy: by,
    reference: { cardOrder: o.public_id, step: to },
    legs: [
      { account: locked(o.uid, o.asset), amount: -BigInt(o.amount) },
      { account: userAccount(target, o.asset), amount: BigInt(o.amount) },
    ],
  });
  await c.query('UPDATE card_orders SET status = $2, reason = $3, settled_at = now(), error = NULL WHERE id = $1', [o.id, to, reason]);
}

/** Admin: refuses an order, up to the moment Ferro has the payment. The screen warns not to refuse one that was paid. */
export async function rejectCardOrder(publicId: string, input: { reason?: unknown }, adminUid: string, pool: pg.Pool = getPool()): Promise<string> {
  const reason = String(input.reason ?? '').trim();
  if (!reason || reason.length > 300) throw new CardError(400, 'Write a reason (up to 300 characters)');
  return inTx(pool, async (c) => {
    const o = await lockOrder(c, publicId);
    if (!o) throw new CardError(404, 'Order not found');
    if (!isOpen(o)) throw new CardError(409, `This order is already ${o.status}`);
    if (o.status === 'paid') throw new CardError(409, 'Ferro has received the payment for this order. Press "Check with Ferro" instead.');
    // the answer of Ferro is on its way; a refund now could race with it
    if (o.status === 'submitting') throw new CardError(409, 'This order is being sent to Ferro. Try again in a minute.');
    await c.query('UPDATE card_orders SET reviewed_by = $2 WHERE id = $1', [o.id, adminUid]);
    await settle(c, o, 'refunded', adminUid, reason);
    return o.uid;
  });
}

/* ------------------------------------------------------------------ */
/* Ferro                                                               */
/* ------------------------------------------------------------------ */

function callbackUrl(orderId: string): string {
  const base = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
  if (!base.startsWith('https://')) throw new CardError(503, 'APP_URL is not set, so Ferro could not reach this server');
  return `${base}/api/cards/ferro/webhook?order=${orderId}`;
}

/** Admin: asks Ferro for the payment address. Nothing is charged by this, so a failed try simply goes back to the list. */
export async function submitCardOrder(publicId: string, adminUid: string, pool: pg.Pool = getPool(), api: Ferro = liveFerro): Promise<void> {
  const url = callbackUrl(publicId);
  const { o, cardRef, asset } = await inTx(pool, async (c) => {
    const o = await lockOrder(c, publicId);
    if (!o) throw new CardError(404, 'Order not found');
    const again = await c.query(`SELECT 1 FROM card_orders WHERE id = $1 AND submitted_at < now() - make_interval(mins => $2)`, [o.id, SUBMIT_MINUTES]);
    if (o.status !== 'pending' && !(o.status === 'submitting' && again.rowCount)) throw new CardError(409, `This order is already ${o.status}`);
    await c.query(`UPDATE card_orders SET status = 'submitting', submitted_at = now(), reviewed_by = $2, error = NULL WHERE id = $1`, [o.id, adminUid]);
    const card = o.card_id ? (await c.query<{ ferro_ref: string }>('SELECT ferro_ref FROM cards WHERE id = $1', [o.card_id])).rows[0] : null;
    return { o, cardRef: card?.ferro_ref ?? null, asset: NETWORK };
  });
  try {
    const d = await api.create({ cents: o.card_cents, cardRef, asset, callbackUrl: url });
    await pool.query(
      `UPDATE card_orders SET ferro_ref = $2, deposit_address = $3, deposit_asset = $4, deposit_cents = $5, deposit_note = $6,
              status = CASE WHEN status = 'submitting' THEN 'awaiting_payment' ELSE status END WHERE id = $1`,
      [o.id, d.reference, d.address, d.asset, d.cents, d.note],
    );
  } catch (err) {
    await pool.query(`UPDATE card_orders SET status = 'pending', error = $2 WHERE id = $1 AND status = 'submitting'`, [o.id, (err as Error).message.slice(0, 300)]);
    throw err;
  }
}

/** Reads the card at Ferro and keeps what is not secret. Returns the full answer to the caller only. */
async function refresh(cardId: string, ref: string, api: Ferro, pool: pg.Pool) {
  const card = await api.fetchCard(ref);
  await pool.query(
    `UPDATE cards SET last4 = coalesce($2, last4), network = coalesce($3, network), status = $4, balance_cents = coalesce($5, balance_cents), updated_at = now() WHERE id = $1`,
    [cardId, /\d{4}$/.exec(card.number)?.[0] ?? null, card.network, card.status, card.balanceCents],
  );
  return card;
}

const ownCard = async (db: Db, uid: string, publicId: string) => {
  const r = await db.query<{ id: string; ferro_ref: string }>('SELECT id, ferro_ref FROM cards WHERE public_id = $1 AND uid = $2', [publicId, uid]);
  if (!r.rowCount) throw new CardError(404, 'Card not found');
  return r.rows[0];
};

export async function syncCard(uid: string, publicId: string, pool: pg.Pool = getPool(), api: Ferro = liveFerro) {
  const c = await ownCard(pool, uid, publicId);
  const { address } = await refresh(c.id, c.ferro_ref, api, pool);
  return { address }; // the billing address that shops ask for; the same for whoever holds the card
}

/** The number, CVV and expiry, for the owner with the PIN of the account. Not stored anywhere on the way. */
export async function cardDetails(uid: string, publicId: string, proof: Proof, pool: pg.Pool = getPool(), api: Ferro = liveFerro) {
  const own = await inTx(pool, async (c) => {
    const card = await ownCard(c, uid, publicId);
    await assertNotBlocked(c, uid);
    await guardPin(c, uid, proof);
    return card;
  });
  const { number, cvv, expiry } = await refresh(own.id, own.ferro_ref, api, pool);
  if (!number || !cvv || !expiry) throw new CardError(503, 'The card is not ready yet. Please try again in a few minutes.');
  return { number, cvv, expiry };
}

export interface FerroEvent {
  id?: unknown;
  event?: unknown;
  timestamp?: unknown;
  data?: { card?: unknown; reference?: unknown; amount?: unknown; currency?: unknown; merchant?: unknown; deposit?: { wallet_address?: unknown; amount?: unknown; asset?: unknown } };
}
const text = (v: unknown, max = 100) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Which top-up a `card.funded` belongs to. null = it is the first funding of a new card. */
async function fundedTopup(c: pg.PoolClient, cardId: string, cents: number | null, hint: string): Promise<string | null> {
  const r = await c.query<{ public_id: string; card_cents: number }>(
    `SELECT t.public_id, t.card_cents FROM card_orders t
      WHERE t.card_id = $1 AND t.kind = 'topup' AND t.status IN ('awaiting_payment', 'paid')
        -- The message about the first funding may be late. It is not that one when Ferro has seen the payment of this
        -- top-up or answers to its address, when the first one has come, or when the card is older than that.
        AND (t.status = 'paid' OR t.public_id = $2
          OR EXISTS (SELECT 1 FROM card_events e WHERE e.type = 'card.funded' AND (e.card_id = $1
               OR e.order_id IN (SELECT i.id FROM card_orders i WHERE i.card_id = $1 AND i.kind = 'issue')))
          OR EXISTS (SELECT 1 FROM cards k WHERE k.id = $1 AND k.created_at < now() - interval '10 minutes'))`,
    [cardId, hint],
  );
  const t = r.rows[0];
  // Ferro reports what arrived, which differs a little from what was ordered (1.9986 for 2.00)
  return t && cents !== null && Math.abs(cents - t.card_cents) <= Math.max(5, t.card_cents * 0.05) ? t.public_id : null;
}

export interface EventResult {
  done?: { uid: string; kind: 'issue' | 'topup'; cents: number };
  problem?: string;
  duplicate?: boolean;
}

/**
 * One message of Ferro (its signature is already checked). Safe to repeat. `hint` is the order in the address we gave
 * Ferro; the reference in the signed message goes first.
 */
export async function handleFerroEvent(e: FerroEvent, hint: string, pool: pg.Pool = getPool(), api: Ferro = liveFerro, notify: Notify = telegramNotifier()): Promise<EventResult> {
  const id = text(e.id);
  const type = text(e.event, 60);
  if (!id || !type) throw new CardError(400, 'id and event are required');
  const refs = [text(e.data?.card), text(e.data?.reference)].filter(Boolean);
  const wallet = text(e.data?.deposit?.wallet_address); // each charge has its own
  const sum = e.data?.amount ?? e.data?.deposit?.amount;
  const n = Number(sum);
  const cents = sum != null && Number.isFinite(n) && n >= 0 && n < 1e8 ? n : null;

  const out = await inTx(pool, async (c): Promise<EventResult & { sync?: { id: string; ref: string } }> => {
    const isNew = await c.query(
      `INSERT INTO card_events (event_id, type, amount_cents, currency, merchant, ferro_ref, operation_ref, deposit_address, ferro_time)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING`,
      [id, type, cents, text(e.data?.currency, 20) || text(e.data?.deposit?.asset, 40) || null, text(e.data?.merchant) || null, refs[0] ?? null, text(e.data?.reference) || null, wallet || null, text(e.timestamp, 40) || null],
    );
    if (!isNew.rowCount) return { duplicate: true };
    const note = (cardId: string | null, orderId: string | null, problem: string | null = null) =>
      c.query('UPDATE card_events SET card_id = $2, order_id = $3, problem = $4 WHERE event_id = $1', [id, cardId, orderId, problem]);

    // Ferro names a card by its own id or by the reference of the order it came from, so both are looked up
    const card = (
      await c.query<{ id: string; ferro_ref: string }>(
        `SELECT k.id, k.ferro_ref FROM cards k WHERE k.ferro_ref = ANY($1)
            OR k.id IN (SELECT o.card_id FROM card_orders o WHERE o.ferro_ref = ANY($1) OR o.public_id = $2)
          ORDER BY (k.ferro_ref = ANY($1)) DESC LIMIT 1`,
        [refs, hint],
      )
    ).rows[0];
    const issue = async () =>
      (
        await c.query<{ public_id: string }>(
          `SELECT public_id FROM card_orders WHERE kind = 'issue' AND (ferro_ref = ANY($1) OR public_id = $2) ORDER BY coalesce(ferro_ref = ANY($1), false) DESC LIMIT 1`,
          [refs, hint],
        )
      ).rows[0]?.public_id;

    if (type === 'deposit.initiated') {
      await note(card?.id ?? null, null);
      return {};
    }

    if (type === 'deposit.completed') {
      const topup = card
        ? (await c.query<{ public_id: string }>(
            `SELECT public_id FROM card_orders WHERE card_id = $1 AND kind = 'topup' AND status = 'awaiting_payment' AND ($2 = '' OR lower(deposit_address) = lower($2))`,
            [card.id, wallet],
          )).rows[0]?.public_id
        : undefined;
      const target = topup ?? (card ? undefined : await issue());
      const o = target ? await lockOrder(c, target) : undefined;
      if (o?.status === 'awaiting_payment') await c.query(`UPDATE card_orders SET status = 'paid' WHERE id = $1`, [o.id]);
      const problem = o?.status === 'refunded' ? 'paid_after_refund' : null;
      await note(card?.id ?? null, o?.id ?? null, problem);
      return problem ? { problem } : {};
    }

    if (type === 'card.created') {
      const target = await issue();
      const o = target ? await lockOrder(c, target) : undefined;
      const ref = refs[0] ?? o?.ferro_ref; // top-ups and reads use the card's own id
      if (!o || !ref) {
        await note(null, null, 'no_order');
        return { problem: 'no_order' };
      }
      if (!isOpen(o)) {
        const problem = o.status === 'refunded' ? 'card_after_refund' : null;
        await note(card?.id ?? null, o.id, problem);
        return problem ? { problem } : {};
      }
      const made = await c.query<{ id: string }>(
        `INSERT INTO cards (public_id, uid, ferro_ref, balance_cents) VALUES ($1, $2, $3, $4) RETURNING id`,
        [`V${crypto.randomBytes(9).toString('hex').toUpperCase()}`, o.uid, ref, cents ?? o.card_cents],
      );
      await c.query('UPDATE card_orders SET card_id = $2 WHERE id = $1', [o.id, made.rows[0].id]);
      await settle(c, o, 'completed', 'ferro');
      await note(made.rows[0].id, o.id);
      return { done: { uid: o.uid, kind: 'issue', cents: o.card_cents }, sync: { id: made.rows[0].id, ref } };
    }

    if (!card) {
      // the first card.funded can come before card.created, which settles the order
      const early = type === 'card.funded' ? await issue() : undefined;
      const problem = early ? null : 'no_card';
      await note(null, early ? (await c.query<{ id: string }>('SELECT id FROM card_orders WHERE public_id = $1', [early])).rows[0].id : null, problem);
      return problem ? { problem } : {};
    }
    const sync = { id: card.id, ref: card.ferro_ref };

    if (type === 'card.funded') {
      const target = await fundedTopup(c, card.id, cents, hint);
      const o = target ? await lockOrder(c, target) : undefined;
      if (o && isOpen(o)) {
        await c.query('UPDATE cards SET balance_cents = balance_cents + $2, updated_at = now() WHERE id = $1', [card.id, cents]);
        await settle(c, o, 'completed', 'ferro');
        await note(card.id, o.id);
        return { done: { uid: o.uid, kind: 'topup', cents: o.card_cents }, sync };
      }
      const seen = await c.query(`SELECT 1 FROM card_events WHERE card_id = $1 AND type = 'card.funded'`, [card.id]);
      const problem = seen.rowCount ? 'unknown_topup' : null; // the first one belongs to the new card itself
      await note(card.id, null, problem);
      return { sync, ...(problem ? { problem } : {}) };
    }

    if (type === 'card.spent' && cents !== null) await c.query('UPDATE cards SET balance_cents = greatest(0, balance_cents - $2), updated_at = now() WHERE id = $1', [card.id, cents]);
    await note(card.id, null);
    return { sync };
  });

  if (out.problem) await notify(`⚠️ Sepex: یک پیام فیرو نیاز به بررسی شما دارد (${out.problem})\n${type} ${refs[0] ?? ''}\nپنل ادمین ← کارت‌های مجازی`);
  // The balance at Ferro is the true one. If it cannot be read now, the sum above stays until the next time.
  if (out.sync) await refresh(out.sync.id, out.sync.ref, api, pool).catch((err: Error) => console.error('[cards] could not read the card at Ferro:', err.message));
  const { sync: _, ...result } = out;
  return result;
}

/**
 * Admin: Ferro's message never came. A new card is looked up at Ferro. Nothing there says "this top-up is done", so
 * for a top-up the admin compares the card's balance and says it (`arrived`).
 */
export async function checkCardOrder(publicId: string, arrived: boolean, adminUid: string, pool: pg.Pool = getPool(), api: Ferro = liveFerro): Promise<EventResult> {
  const o = (await pool.query<OrderRow>('SELECT * FROM card_orders WHERE public_id = $1', [publicId])).rows[0];
  if (!o) throw new CardError(404, 'Order not found');
  if (!['awaiting_payment', 'paid'].includes(o.status) || !o.ferro_ref) throw new CardError(409, 'This order is not waiting for Ferro');
  if (o.kind === 'issue') {
    const card = await api.fetchCard(o.ferro_ref);
    if (!card.number || card.balanceCents === 0) throw new CardError(409, 'Ferro has not made this card yet');
    if (card.balanceCents === null && !arrived) throw new CardError(409, 'Ferro does not say what is on the card. Confirm that it was paid');
    return handleFerroEvent({ id: `check:${o.public_id}`, event: 'card.created', data: { card: o.ferro_ref } }, o.public_id, pool, api);
  }
  return inTx(pool, async (c) => {
    const fresh = await lockOrder(c, publicId);
    if (!isOpen(fresh)) return {};
    if (!arrived) throw new CardError(409, 'Confirm that the top-up is on the card');
    await c.query('UPDATE cards SET balance_cents = balance_cents + $2 WHERE id = $1', [fresh.card_id, fresh.card_cents]);
    await c.query('UPDATE card_orders SET reviewed_by = $2 WHERE id = $1', [fresh.id, adminUid]);
    await settle(c, fresh, 'completed', adminUid);
    return { done: { uid: fresh.uid, kind: 'topup', cents: fresh.card_cents } };
  });
}

/* ------------------------------------------------------------------ */
/* admin                                                               */
/* ------------------------------------------------------------------ */

export async function adminCards(pool: pg.Pool = getPool()) {
  const [s, orders, problems, totals] = await Promise.all([
    loadCardSettings(pool),
    pool.query<OrderRow & { account_no: string | null; card_ref: string | null; last4: string | null }>(
      `(SELECT o.*, n.account_no, k.ferro_ref AS card_ref, k.last4 FROM card_orders o LEFT JOIN user_account_numbers n ON n.uid = o.uid LEFT JOIN cards k ON k.id = o.card_id WHERE o.status NOT IN ('completed', 'refunded') ORDER BY o.id LIMIT 200)
       UNION ALL
       (SELECT o.*, n.account_no, k.ferro_ref AS card_ref, k.last4 FROM card_orders o LEFT JOIN user_account_numbers n ON n.uid = o.uid LEFT JOIN cards k ON k.id = o.card_id WHERE o.status IN ('completed', 'refunded') ORDER BY o.id DESC LIMIT 50)`,
    ),
    pool.query<{ id: string; type: string; ref: string | null; cents: string | null; problem: string; created_at: Date }>(
      `SELECT event_id AS id, type, ferro_ref AS ref, amount_cents::text AS cents, problem, created_at FROM card_events WHERE problem IS NOT NULL ORDER BY created_at DESC LIMIT 20`,
    ),
    pool.query<{ cards: string }>('SELECT count(*) AS cards FROM cards'),
  ]);
  const payer = s.payer_uid ? (await pool.query<{ account_no: string }>('SELECT account_no FROM user_account_numbers WHERE uid = $1', [s.payer_uid])).rows[0]?.account_no ?? '' : '';
  return {
    settings: { enabled: s.enabled, payerAccount: payer, ferroPercent: s.ferro_percent, ferroFixed: s.ferro_fixed, sepexPercent: s.sepex_percent, sepexFixed: s.sepex_fixed, minUsd: s.min_usd },
    cards: Number(totals.rows[0].cards),
    orders: orders.rows.map((o) => ({
      id: o.public_id, uid: o.uid, accountNo: o.account_no, kind: o.kind, cardCents: o.card_cents, feeCents: o.fee_cents, status: o.status, error: o.error, reason: o.reason,
      deposit: o.deposit_address ? { address: o.deposit_address, asset: o.deposit_asset, cents: Number(o.deposit_cents), note: o.deposit_note } : null,
      cardRef: o.card_ref, last4: o.last4, ferroRef: o.ferro_ref,
      createdAt: o.created_at, settledAt: o.settled_at,
    })),
    problems: problems.rows.map((p) => ({ id: p.id, type: p.type, ref: p.ref, cents: p.cents === null ? null : Number(p.cents), problem: p.problem, createdAt: p.created_at })),
  };
}

/** A Telegram-only account was folded into another one. */
export async function moveCards(fromUid: string, toUid: string, pool: pg.Pool = getPool()): Promise<void> {
  await pool.query('WITH o AS (UPDATE card_orders SET uid = $2 WHERE uid = $1) UPDATE cards SET uid = $2 WHERE uid = $1', [fromUid, toUid]);
}
