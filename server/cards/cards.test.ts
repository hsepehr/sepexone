/**
 * Virtual cards: the money of an order, Ferro's messages and the routes. Needs an EMPTY throwaway database:
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:cards
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import express from 'express';
import pg from 'pg';
import { cardFeeCents } from '../../src/lib/cardFees.ts';
import { closePool } from '../ledger/db.ts';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { withPin } from '../security/testPin.ts';
import { ensureAccountNo } from '../transfers/transfers.ts';
import { adminCards, cardDetails, checkCardOrder, createCardOrder, handleFerroEvent, loadCardSettings, moveCards, myCards, rejectCardOrder, saveCardSettings, submitCardOrder, syncCard } from './cards.ts';
import { CardError, ferro, isFromFerro, type Ferro, type FerroCard } from './ferro.ts';
import { registerCardRoutes } from './routes.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
process.env.DATABASE_URL = url;
process.env.APP_URL = 'https://sepex.example.org';
process.env.FERRO_API_KEY = 'ferro_sandbox_test';
delete process.env.FERRO_WEBHOOK_SECRET;
const pool = new pg.Pool({ connectionString: url, max: 10 });
const NUMBER = '5412750000004821';
const FEES = { ferroPercent: '2', ferroFixed: '0.5', sepexPercent: '2', sepexFixed: '0.5', minUsd: '1' };

let calls: Array<Parameters<Ferro['create']>[0]> = [];
let fail: Error | null = null;
let live: Partial<FerroCard> = {};
let n = 0;
let wallets = 0;
const api: Ferro = {
  async create(input) {
    calls.push(input);
    if (fail) throw fail;
    // Ferro answers a top-up with the card's own reference
    return { reference: input.cardRef ?? `op-${++n}`, address: `0xabc${++wallets}`, asset: input.asset, cents: Math.round(input.cents * 1.02), note: 'Transfer' };
  },
  async fetchCard() {
    if (fail) throw fail;
    return { number: NUMBER, cvv: '123', expiry: '12/2029', address: '1 Main St, Dover, DE 19901, USA', network: 'mastercard', status: 'active', balanceCents: null, ...live };
  },
};
const notes: string[] = [];
const notify = async (t: string) => void notes.push(t);
let ev = 0;
const event = (type: string, data: Record<string, unknown>, hint = '', id = `ev-${++ev}`) => handleFerroEvent({ id, event: type, data }, hint, pool, api, notify);
const spendable = (uid: string) => getBalance(userAccount(uid, 'USDT'), pool);
const held = (uid: string) => getBalance(userAccount(uid, 'USDT', 'locked', 'virtual_card'), pool);
const cents = (c: number) => BigInt(c) * 10_000n;
let k = 0;
const order = async (uid: string, kind: string, amountUsd: string, card?: string, requestKey = `request-${++k}`) =>
  createCardOrder({ uid, kind, card, amountUsd, requestKey, proof: await withPin(uid, pool) }, pool);
const status = (e: number, m: RegExp) => (err: unknown) => {
  assert.equal((err as { status?: number }).status, e, String(err));
  assert.match((err as Error).message, m);
  return true;
};
const statusOf = async (id: string) => (await pool.query<{ status: string }>('SELECT status FROM card_orders WHERE public_id = $1', [id])).rows[0].status;
const fund = (uid: string, usdt: number) =>
  postTransaction(
    { idempotencyKey: `fund:${uid}`, type: 'deposit', createdBy: 'test', legs: [{ account: SYSTEM.deposits('USDT'), amount: -BigInt(usdt) * 1_000_000n }, { account: userAccount(uid, 'USDT'), amount: BigInt(usdt) * 1_000_000n }] },
    pool,
  );
/** A finished card of `usd` dollars. */
async function issued(uid: string, usd: string, card: string) {
  const { order: o } = await order(uid, 'issue', usd);
  await submitCardOrder(o.id, 'admin', pool, api);
  await event('card.created', { card, reference: `op-${n}`, amount: Number(usd) * 100 });
  return (await myCards(uid, pool)).cards[0].id;
}

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
  for (const u of ['ali', 'bibi', 'karim', 'tg_1', 'poor']) await fund(u, u === 'poor' ? 5 : 1000);
});
after(async () => {
  const r = await reconcile(pool);
  assert.deepEqual(r.unbalancedAssets, []);
  assert.deepEqual(r.driftedAccounts, []);
  await pool.end();
  await closePool();
});

describe('fees and settings', () => {
  test('fees are those of Kabuli Paisa: each half rounded by itself, the fixed part only for a new card', () => {
    const f = { ferroPercent: 2, ferroFixed: 0.5, sepexPercent: 2, sepexFixed: 0.5 };
    assert.equal(cardFeeCents('issue', 1000, f), 140); // $10 -> $11.40
    assert.equal(cardFeeCents('topup', 1000, f), 40);
    assert.equal(cardFeeCents('topup', 125, f), 6); // 2.5 + 2.5 cents, each rounded up
    assert.equal(cardFeeCents('issue', 100, { ferroPercent: 0, ferroFixed: 0, sepexPercent: 0, sepexFixed: 0 }), 0);
  });

  test('off by default; needs a receiving account to be turned on', async () => {
    assert.equal((await loadCardSettings(pool)).enabled, false);
    await assert.rejects(order('ali', 'issue', '10'), status(403, /not available/));
    await assert.rejects(saveCardSettings({ ...FEES, enabled: true }, 'admin', pool), status(400, /account/));
    await assert.rejects(saveCardSettings({ ...FEES, enabled: true, payerAccount: '99999999' }, 'admin', pool));
    await assert.rejects(saveCardSettings({ ...FEES, enabled: true, sepexPercent: '51', payerAccount: '' }, 'admin', pool));
    await saveCardSettings({ ...FEES, enabled: true, payerAccount: await ensureAccountNo(pool, 'payer') }, 'admin', pool);
    assert.equal((await loadCardSettings(pool)).enabled, true);
  });
});

describe('a new card', () => {
  let id = '';
  test('locks amount and fee once, and only with the PIN', async () => {
    await assert.rejects(createCardOrder({ uid: 'ali', kind: 'issue', amountUsd: '10', requestKey: 'no-pin-given' }, pool), (e: { need?: string; status?: number }) => e.status === 428);
    await assert.rejects(order('ali', 'issue', '0.99'), status(400, /minimum/));
    await assert.rejects(order('ali', 'issue', '10.001'), status(400, /decimals/));
    await assert.rejects(order('ali', 'issue', '-5'), status(400, /number/));
    await assert.rejects(order('poor', 'issue', '10'), status(400, /Insufficient/));
    assert.equal(await spendable('ali'), cents(100_000));

    const both = await Promise.all([order('ali', 'issue', '10', undefined, 'same-key-1'), order('ali', 'issue', '10', undefined, 'same-key-1')]);
    assert.deepEqual(both.map((b) => b.created).sort(), [false, true]);
    id = both[0].order.id;
    assert.equal(both[0].order.feeCents, 140);
    assert.equal(await spendable('ali'), cents(100_000 - 1140));
    assert.equal(await held('ali'), cents(1140));
  });

  test('a refusal of Ferro puts the order back; two clicks send it once', async () => {
    fail = new CardError(503, 'Ferro: Amount must be at least 300 cents');
    await assert.rejects(submitCardOrder(id, 'admin', pool, api), /300 cents/);
    fail = null;
    assert.equal(await statusOf(id), 'pending');
    assert.match((await adminCards(pool)).orders[0].error ?? '', /300 cents/);

    calls = [];
    const two = await Promise.allSettled([submitCardOrder(id, 'admin', pool, api), submitCardOrder(id, 'admin', pool, api)]);
    assert.deepEqual(two.map((t) => t.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { cents: 1000, cardRef: null, asset: 'bsc:usdt', callbackUrl: `https://sepex.example.org/api/cards/ferro/webhook?order=${id}` });
    assert.deepEqual((await adminCards(pool)).orders[0].deposit, { address: '0xabc1', asset: 'bsc:usdt', cents: 1020, note: 'Transfer' });
  });

  test('the card arrives: money to the receiving account, once, and no card number in the database', async () => {
    await event('deposit.initiated', { reference: `op-${n}` });
    await handleFerroEvent({ id: 'dep-A', event: 'deposit.completed', timestamp: '2026-08-23 14:19:54', data: { reference: `op-${n}`, deposit: { wallet_address: '0xabc1', amount: 1020, asset: 'bsc:usdt' } } }, '', pool, api, notify);
    assert.equal(await statusOf(id), 'paid');
    await assert.rejects(rejectCardOrder(id, { reason: 'late' }, 'admin', pool), status(409, /has received/));
    // Ferro may say "funded" before "created"
    assert.deepEqual(await event('card.funded', { card: 'card-A', reference: `op-${n}`, amount: 1000 }), {});

    const data = { card: 'card-A', reference: `op-${n}`, amount: 1000 };
    const r = await event('card.created', data, '', 'created-A');
    assert.deepEqual(r.done, { uid: 'ali', kind: 'issue', cents: 1000 });
    assert.deepEqual(await event('card.created', data, '', 'created-A'), { duplicate: true });
    assert.equal((await event('card.created', data, '', 'created-A-again')).done, undefined);
    assert.equal(await held('ali'), 0n);
    assert.equal(await spendable('payer'), cents(1140));
    // the record that stays: the card's reference, the reference of the charge, the deposit and its time
    const kept = (await pool.query(`SELECT event_id, ferro_ref, operation_ref, amount_cents::float AS cents, currency, deposit_address, ferro_time, order_id IS NOT NULL AS linked FROM card_events WHERE event_id IN ('dep-A', 'created-A') ORDER BY event_id DESC`)).rows;
    assert.deepEqual(kept, [
      { event_id: 'dep-A', ferro_ref: `op-${n}`, operation_ref: `op-${n}`, cents: 1020, currency: 'bsc:usdt', deposit_address: '0xabc1', ferro_time: '2026-08-23 14:19:54', linked: true },
      { event_id: 'created-A', ferro_ref: 'card-A', operation_ref: `op-${n}`, cents: 1000, currency: null, deposit_address: null, ferro_time: null, linked: true },
    ]);
    const seen = (await adminCards(pool)).orders[0];
    assert.deepEqual([seen.cardRef, seen.ferroRef, seen.last4], ['card-A', `op-${n}`, '4821']);

    const mine = await myCards('ali', pool);
    assert.equal(mine.cards.length, 1);
    assert.equal(mine.cards[0].last4, '4821');
    assert.equal(mine.cards[0].balanceCents, 1000);
    assert.equal(mine.orders[0].status, 'completed');
    for (const t of ['cards', 'card_orders', 'card_events']) {
      const dump = JSON.stringify((await pool.query(`SELECT * FROM ${t}`)).rows);
      assert.ok(!dump.includes(NUMBER) && !dump.includes('12/2029'), t);
    }
  });

  test('the number is shown to the owner with the PIN only', async () => {
    const card = (await myCards('ali', pool)).cards[0].id;
    await assert.rejects(cardDetails('ali', card, {}, pool, api), (e: { status?: number }) => e.status === 428);
    await assert.rejects(cardDetails('bibi', card, await withPin('bibi', pool), pool, api), status(404, /not found/));
    await assert.rejects(syncCard('bibi', card, pool, api), status(404, /not found/));
    assert.deepEqual(await cardDetails('ali', card, await withPin('ali', pool), pool, api), { number: NUMBER, cvv: '123', expiry: '12/2029' });
    assert.deepEqual(await syncCard('ali', card, pool, api), { address: '1 Main St, Dover, DE 19901, USA' });
  });
});

describe('a top-up', () => {
  test('one at a time, on the own active card, without the fixed fee', async () => {
    const card = (await myCards('ali', pool)).cards[0].id;
    const start = await spendable('ali');
    await assert.rejects(order('bibi', 'topup', '2', card), status(404, /not found/));
    const { order: o } = await order('ali', 'topup', '2', card);
    assert.equal(o.feeCents, 8);
    await assert.rejects(order('ali', 'topup', '3', card), status(409, /under way/));
    calls = [];
    await submitCardOrder(o.id, 'admin', pool, api);
    assert.equal(calls[0].cardRef, 'card-A');

    // the live event of a 2 USD top-up at Kabuli Paisa said 199.86049
    const r = await event('card.funded', { card: 'card-A', reference: 'op-other', amount: 199.86049 }, o.id);
    assert.deepEqual(r.done, { uid: 'ali', kind: 'topup', cents: 200 });
    assert.equal(await spendable('ali'), start - cents(208));
    assert.equal(await held('ali'), 0n);
    assert.equal(await spendable('payer'), cents(1140 + 208));
    assert.equal((await myCards('ali', pool)).cards[0].balanceCents, 1199.86049);
  });

  test('a late message about the first funding does not finish a top-up', async () => {
    const card = await issued('bibi', '10', 'card-B');
    const { order: o } = await order('bibi', 'topup', '10', card);
    await submitCardOrder(o.id, 'admin', pool, api);
    assert.equal((await event('card.funded', { card: 'card-B', amount: 1000 })).done, undefined);
    assert.equal(await statusOf(o.id), 'awaiting_payment');
    assert.ok((await event('card.funded', { card: 'card-B', amount: 1000 })).done);
    assert.equal(await statusOf(o.id), 'completed');
  });

  test('right after a new card, and without a message about its first funding, a paid top-up is still found', async () => {
    const card = await issued('tg_1', '5', 'card-T');
    const { order: o } = await order('tg_1', 'topup', '5', card);
    await submitCardOrder(o.id, 'admin', pool, api);
    await event('deposit.completed', { reference: 'card-T', deposit: { wallet_address: '0xOLD' } });
    assert.equal(await statusOf(o.id), 'awaiting_payment'); // the address of another charge
    await event('deposit.completed', { reference: 'card-T', deposit: { wallet_address: `0xABC${wallets}` } });
    assert.equal(await statusOf(o.id), 'paid');
    assert.ok((await event('card.funded', { card: 'card-T', amount: 499 })).done);
  });

  test('an amount that does not fit is not taken for the top-up, and the admin is told', async () => {
    const card = (await myCards('bibi', pool)).cards[0].id;
    const { order: o } = await order('bibi', 'topup', '6', card);
    await submitCardOrder(o.id, 'admin', pool, api);
    notes.length = 0;
    assert.equal((await event('card.funded', { card: 'card-B', amount: 300 })).problem, 'unknown_topup');
    assert.equal(notes.length, 1);
    assert.equal(await statusOf(o.id), 'awaiting_payment');
    await assert.rejects(checkCardOrder(o.id, false, 'admin', pool, api), status(409, /Confirm/));
    assert.ok((await checkCardOrder(o.id, true, 'admin', pool, api)).done);
    await assert.rejects(checkCardOrder(o.id, true, 'admin', pool, api), status(409, /not waiting/));
  });
});

describe('refusals and spending', () => {
  test('a refused order goes back in full, once; a card that comes later is flagged and not given away', async () => {
    const start = await spendable('karim');
    const { order: o } = await order('karim', 'issue', '25');
    await submitCardOrder(o.id, 'admin', pool, api);
    await assert.rejects(rejectCardOrder(o.id, { reason: ' ' }, 'admin', pool), status(400, /reason/));
    const both = await Promise.allSettled([rejectCardOrder(o.id, { reason: 'x' }, 'admin', pool), rejectCardOrder(o.id, { reason: 'x' }, 'admin', pool)]);
    assert.deepEqual(both.map((b) => b.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(await spendable('karim'), start);
    assert.equal(await held('karim'), 0n);
    assert.equal((await event('deposit.completed', { reference: `op-${n}` })).problem, 'paid_after_refund');
    assert.equal((await event('card.created', { card: 'card-K', reference: `op-${n}`, amount: 2500 })).problem, 'card_after_refund');
    assert.equal((await myCards('karim', pool)).cards.length, 0);
    assert.equal((await adminCards(pool)).problems.length, 3);
  });

  test('payments and declines show on the card; Ferro has the last word on the balance', async () => {
    await event('card.spent', { card: 'card-A', amount: 100, merchant: 'namecheap.com' });
    await event('card.declined', { card: 'card-A', amount: 900, merchant: 'shop' });
    let mine = await myCards('ali', pool);
    assert.equal(mine.cards[0].balanceCents, 1099.86049);
    assert.deepEqual(mine.payments.map((p) => [p.type, p.cents, p.merchant]).sort(), [['declined', 900, 'shop'], ['spent', 100, 'namecheap.com']]);
    live = { balanceCents: 1050 };
    await syncCard('ali', mine.cards[0].id, pool, api);
    live = {};
    mine = await myCards('ali', pool);
    assert.equal(mine.cards[0].balanceCents, 1050);
  });

  test('a new card whose message never came is found at Ferro; not before it is funded', async () => {
    const { order: o } = await order('karim', 'issue', '10');
    await submitCardOrder(o.id, 'admin', pool, api);
    live = { balanceCents: 0 };
    await assert.rejects(checkCardOrder(o.id, true, 'admin', pool, api), status(409, /not made/));
    live = {};
    await assert.rejects(checkCardOrder(o.id, false, 'admin', pool, api), status(409, /does not say/));
    live = { balanceCents: 1000 };
    assert.ok((await checkCardOrder(o.id, true, 'admin', pool, api)).done);
    live = {};
    assert.equal((await myCards('karim', pool)).cards.length, 1);
    // the real message comes after all, with the card's own id
    assert.equal((await event('card.created', { card: 'card-late', reference: `op-${n}`, amount: 1000 })).done, undefined);
    assert.equal((await myCards('karim', pool)).cards.length, 1);
  });

  test('messages about unknown cards change nothing', async () => {
    assert.equal((await event('card.spent', { card: 'nobody', amount: 5 })).problem, 'no_card');
    assert.equal((await event('card.created', { card: 'nobody', amount: 5 })).problem, 'no_order');
    await assert.rejects(handleFerroEvent({ event: 'card.spent' }, '', pool, api, notify), status(400, /required/));
  });

  test('cards follow a merged account', async () => {
    await moveCards('tg_1', 'google_1', pool);
    assert.equal((await myCards('google_1', pool)).cards.length, 1);
    assert.equal((await myCards('tg_1', pool)).orders.length, 0);
  });

  test('turned off: no new orders, but cards stay visible', async () => {
    await pool.query('UPDATE card_settings SET enabled = false');
    await assert.rejects(order('ali', 'issue', '10'), status(403, /not available/));
    assert.equal((await myCards('ali', pool)).cards.length, 1);
    await pool.query('UPDATE card_settings SET enabled = true');
  });
});

describe('requests to Ferro', () => {
  test('a new card says it is reusable; a top-up only names its card', async () => {
    const real = globalThis.fetch;
    const sent: unknown[] = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return Response.json({ success: true, data: { reference: 'r', deposit: { wallet_address: '0x1', amount: 306, asset: 'bsc:usdt' } } });
    }) as typeof fetch;
    try {
      await ferro.create({ cents: 300, cardRef: null, asset: 'bsc:usdt', callbackUrl: 'https://x' });
      await ferro.create({ cents: 300, cardRef: 'card-A', asset: 'bsc:usdt', callbackUrl: 'https://x' });
    } finally {
      globalThis.fetch = real;
    }
    const rest = { amount_usd: 300, callback_url: 'https://x', deposit: { method: 'blockchain', asset: 'bsc:usdt' } };
    assert.deepEqual(sent, [{ disposable: false, ...rest }, { card_reference: 'card-A', ...rest }]);
  });
});

describe('routes', () => {
  test('only a message signed with the key is read; the others need a sign-in', async () => {
    const app = express();
    app.use(express.json({ verify: (req, _res, buf) => void ((req as { rawBody?: Buffer }).rawBody = buf) }));
    registerCardRoutes(app, { getAdminFirestoreDb: () => null as never, fetchJsonWithTimeout: async () => null as never });
    const server = app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const raw = JSON.stringify({ id: 'http-1', event: 'deposit.initiated', data: {} });
      const sign = (s: string) => crypto.createHmac('sha256', 'ferro_sandbox_test').update(s).digest('hex');
      const send = (body: string, sig?: string) => fetch(`${base}/api/cards/ferro/webhook?order=x`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(sig ? { 'x-ferro-signature': sig } : {}) }, body });
      assert.equal((await send(raw)).status, 401);
      assert.equal((await send(raw, 'f'.repeat(64))).status, 401);
      assert.equal((await send(raw.replace('http-1', 'http-2'), sign(raw))).status, 401);
      assert.equal((await send(raw, sign(raw))).status, 200);
      assert.equal((await pool.query(`SELECT 1 FROM card_events WHERE event_id LIKE 'http-%'`)).rowCount, 1);
      assert.equal(isFromFerro(undefined, sign(raw)), false);
      for (const p of ['/api/cards', '/api/admin/cards']) assert.equal((await fetch(base + p)).status, 401, p);
      for (const p of ['/api/cards/orders', '/api/cards/x/details', '/api/admin/cards/settings', '/api/admin/cards/orders/x/submit', '/api/admin/cards/orders/x/reject', '/api/admin/cards/orders/x/check'])
        assert.equal((await fetch(base + p, { method: 'POST' })).status, 401, p);
    } finally {
      server.close();
    }
  });
});
