/**
 * Phase 3 tests: spot order book and matching engine.
 * Needs an EMPTY throwaway PostgreSQL database (the schema is dropped):
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:spot
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { createAsset, createMarket, updateMarket } from './admin.ts';
import { cancelOrder, getOrderBook, getOwnerOrder, placeOrder, spotHealth, SpotError, type PlaceOrderInput } from './engine.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 30 });
const PAISA = 1_000_000_000n; // 1 PAISA (9 decimals)
const USDT = 1_000_000n; // 1 USDT (6 decimals)
const M = 'PAISA/USDT';
const P = (usdt: number) => BigInt(Math.round(usdt * 1e6)); // price in USDT units per 1 PAISA

async function fund(uid: string, asset: string, amount: bigint) {
  await postTransaction(
    {
      idempotencyKey: `fund:${crypto.randomUUID()}`,
      type: 'deposit',
      createdBy: 'test',
      legs: [
        { account: SYSTEM.deposits(asset), amount: -amount },
        { account: userAccount(uid, asset), amount },
      ],
    },
    pool,
  );
}
const avail = (uid: string, asset: string) => getBalance(userAccount(uid, asset), pool);
const lockedBal = (uid: string, asset: string) => getBalance(userAccount(uid, asset, 'locked', 'spot'), pool);
const order = (uid: string, o: Omit<PlaceOrderInput, 'owner' | 'market'> & { market?: string }) =>
  placeOrder({ market: M, ...o, owner: { type: 'user', id: uid } }, pool);
const fresh = (p: string) => `${p}-${crypto.randomUUID().slice(0, 8)}`;

async function healthy() {
  const r = await reconcile(pool);
  assert.deepEqual(r.unbalancedAssets, []);
  assert.deepEqual(r.driftedAccounts, []);
  const s = await spotHealth(pool);
  assert.deepEqual(s.lockDrift, []);
  assert.deepEqual(s.crossedBooks, []);
}

async function clearBook(market = M) {
  const r = await pool.query<{ public_id: string }>(
    `SELECT public_id::text FROM orders WHERE market = $1 AND status IN ('open', 'partially_filled')`,
    [market],
  );
  for (const o of r.rows) await cancelOrder(null, o.public_id, pool, 'test');
}

const rejects = async (p: Promise<unknown>, status: number, re?: RegExp) => {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof SpotError, `expected SpotError, got ${err}`);
    assert.equal(err.status, status);
    if (re) assert.match(err.message, re);
    return true;
  });
};

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
  await pool.query(`UPDATE markets SET status = 'active' WHERE symbol IN ('PAISA/USDT', 'TON/USDT')`);
});
after(async () => {
  await pool.end();
});

describe('matching', () => {
  test('limit buy fills a resting sell at the maker price, fees go to the fee account', async () => {
    await clearBook();
    const s = fresh('seller');
    const b = fresh('buyer');
    await fund(s, 'PAISA', 10_000n * PAISA);
    await fund(b, 'USDT', 100n * USDT);

    const sell = await order(s, { side: 'sell', type: 'limit', price: P(0.001), baseQty: 5_000n * PAISA });
    assert.equal(sell.order.status, 'open');
    assert.equal(await lockedBal(s, 'PAISA'), 5_000n * PAISA);
    assert.equal(await avail(s, 'PAISA'), 5_000n * PAISA);

    const feesQ0 = await getBalance(SYSTEM.fees('USDT'), pool);
    const feesB0 = await getBalance(SYSTEM.fees('PAISA'), pool);
    // buyer bids higher (0.0012) but trades at the maker's 0.001
    const buy = await order(b, { side: 'buy', type: 'limit', price: P(0.0012), baseQty: 5_000n * PAISA });
    assert.equal(buy.order.status, 'filled');
    assert.equal(buy.trades.length, 1);
    assert.equal(buy.trades[0].price, P(0.001).toString());
    assert.equal(buy.trades[0].quote_amount, (5n * USDT).toString());

    // buyer: paid 5 USDT, got 5000 PAISA minus 0.2% taker fee; price improvement refunded
    assert.equal(await avail(b, 'USDT'), 95n * USDT);
    assert.equal(await lockedBal(b, 'USDT'), 0n);
    assert.equal(await avail(b, 'PAISA'), 5_000n * PAISA - 10n * PAISA);
    // seller: got 5 USDT minus 0.1% maker fee
    assert.equal(await avail(s, 'USDT'), 5n * USDT - 5_000n);
    assert.equal(await lockedBal(s, 'PAISA'), 0n);
    assert.equal((await getBalance(SYSTEM.fees('USDT'), pool)) - feesQ0, 5_000n);
    assert.equal((await getBalance(SYSTEM.fees('PAISA'), pool)) - feesB0, 10n * PAISA);
    await healthy();
  });

  test('price-time priority and partial fills', async () => {
    await clearBook();
    const [s1, s2, s3, b] = [fresh('s1'), fresh('s2'), fresh('s3'), fresh('b')];
    for (const s of [s1, s2, s3]) await fund(s, 'PAISA', 10_000n * PAISA);
    await fund(b, 'USDT', 100n * USDT);
    await order(s1, { side: 'sell', type: 'limit', price: P(0.002), baseQty: 2_000n * PAISA });
    const first = await order(s2, { side: 'sell', type: 'limit', price: P(0.0015), baseQty: 2_000n * PAISA });
    const second = await order(s3, { side: 'sell', type: 'limit', price: P(0.0015), baseQty: 2_000n * PAISA });

    const buy = await order(b, { side: 'buy', type: 'limit', price: P(0.0015), baseQty: 3_000n * PAISA });
    assert.equal(buy.order.status, 'filled');
    assert.equal(buy.trades.length, 2);
    assert.equal(buy.trades[0].maker_order_id, first.order.id, 'older order at the same price fills first');
    assert.equal(buy.trades[1].maker_order_id, second.order.id);
    assert.equal(buy.trades[1].base_amount, (1_000n * PAISA).toString());

    const book = await getOrderBook(M, 10, pool);
    assert.deepEqual(
      book.asks.map((l) => [l.price, l.base]),
      [
        [P(0.0015).toString(), (1_000n * PAISA).toString()],
        [P(0.002).toString(), (2_000n * PAISA).toString()],
      ],
    );
    await healthy();
  });

  test('priority compares prices and ages as numbers (990 before 1016, order 9 before 10)', async () => {
    await clearBook();
    const sellers = Array.from({ length: 12 }, (_, i) => fresh(`num${i}`));
    for (const s of sellers) await fund(s, 'PAISA', 1_000n * PAISA);
    const placed = [];
    for (const s of sellers.slice(0, 11)) placed.push(await order(s, { side: 'sell', type: 'limit', price: 1016n, baseQty: 1_000n * PAISA }));
    const cheap = await order(sellers[11], { side: 'sell', type: 'limit', price: 990n, baseQty: 1_000n * PAISA });
    const book = await getOrderBook(M, 5, pool);
    assert.deepEqual(book.asks.map((l) => l.price), ['990', '1016']);
    const b = fresh('numb');
    await fund(b, 'USDT', 100n * USDT);
    const r = await order(b, { side: 'buy', type: 'limit', price: 1016n, baseQty: 12_000n * PAISA });
    assert.equal(r.trades[0].maker_order_id, cheap.order.id, 'cheapest first');
    assert.deepEqual(
      r.trades.slice(1).map((t) => t.maker_order_id),
      placed.map((p) => p.order.id),
      'same price: oldest first, compared numerically',
    );
    await healthy();
  });

  test('GTC remainder rests on the book with its funds still locked', async () => {
    await clearBook();
    const s = fresh('s');
    const b = fresh('b');
    await fund(s, 'PAISA', 1_000n * PAISA);
    await fund(b, 'USDT', 10n * USDT);
    await order(s, { side: 'sell', type: 'limit', price: P(0.001), baseQty: 1_000n * PAISA });
    const buy = await order(b, { side: 'buy', type: 'limit', price: P(0.001), baseQty: 3_000n * PAISA });
    assert.equal(buy.order.status, 'partially_filled');
    assert.equal(await lockedBal(b, 'USDT'), 2n * USDT);
    const cancelled = await cancelOrder({ type: 'user', id: b }, buy.order.public_id, pool);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(await lockedBal(b, 'USDT'), 0n);
    assert.equal(await avail(b, 'USDT'), 9n * USDT);
    await healthy();
  });

  test('market buy spends a quote budget across levels', async () => {
    await clearBook();
    const s = fresh('s');
    const b = fresh('b');
    await fund(s, 'PAISA', 100_000n * PAISA);
    await fund(b, 'USDT', 50n * USDT);
    await order(s, { side: 'sell', type: 'limit', price: P(0.001), baseQty: 2_000n * PAISA });
    await order(s, { side: 'sell', type: 'limit', price: P(0.00105), baseQty: 10_000n * PAISA });
    const r = await order(b, { side: 'buy', type: 'market', quoteBudget: 5n * USDT });
    assert.equal(r.order.status, 'filled');
    assert.equal(r.trades.length, 2);
    // 2,000 @ 0.001 = 2 USDT, then 3 USDT / 0.00105 = 2857 whole PAISA
    assert.equal(r.order.filled_base, (4_857n * PAISA).toString());
    assert.equal(await lockedBal(b, 'USDT'), 0n);
    assert.ok((await avail(b, 'USDT')) >= 45n * USDT);
    await healthy();
  });

  test('market order stops at the 10% price band and returns the rest', async () => {
    await clearBook();
    const s = fresh('s');
    const b = fresh('b');
    await fund(s, 'PAISA', 100_000n * PAISA);
    await fund(b, 'USDT', 100n * USDT);
    await order(s, { side: 'sell', type: 'limit', price: P(0.001), baseQty: 1_000n * PAISA });
    await order(s, { side: 'sell', type: 'limit', price: P(0.005), baseQty: 10_000n * PAISA });
    const r = await order(b, { side: 'buy', type: 'market', quoteBudget: 20n * USDT });
    assert.equal(r.trades.length, 1);
    assert.equal(r.order.status, 'cancelled');
    assert.equal(r.order.cancel_reason, 'band');
    assert.equal(await avail(b, 'USDT'), 99n * USDT);
    await healthy();
  });

  test('market orders with no liquidity at all are refused and change nothing', async () => {
    await clearBook();
    const s = fresh('s');
    await fund(s, 'PAISA', 5_000n * PAISA);
    await rejects(order(s, { side: 'sell', type: 'market', baseQty: 2_000n * PAISA }), 409, /No liquidity/);
    assert.equal(await avail(s, 'PAISA'), 5_000n * PAISA);
    await healthy();
  });

  test('IOC limit fills what it can and cancels the rest', async () => {
    await clearBook();
    const s = fresh('s');
    const b = fresh('b');
    await fund(s, 'PAISA', 1_000n * PAISA);
    await fund(b, 'USDT', 10n * USDT);
    await order(s, { side: 'sell', type: 'limit', price: P(0.001), baseQty: 1_000n * PAISA });
    const r = await order(b, { side: 'buy', type: 'limit', tif: 'IOC', price: P(0.001), baseQty: 2_000n * PAISA });
    assert.equal(r.order.status, 'cancelled');
    assert.equal(r.order.cancel_reason, 'ioc');
    assert.equal(r.order.filled_base, (1_000n * PAISA).toString());
    assert.equal(await lockedBal(b, 'USDT'), 0n);
    await healthy();
  });

  test('self-trade prevention cancels the incoming order, not the resting one', async () => {
    await clearBook();
    const u = fresh('self');
    await fund(u, 'PAISA', 2_000n * PAISA);
    await fund(u, 'USDT', 10n * USDT);
    const sell = await order(u, { side: 'sell', type: 'limit', price: P(0.001), baseQty: 2_000n * PAISA });
    const buy = await order(u, { side: 'buy', type: 'limit', price: P(0.001), baseQty: 2_000n * PAISA });
    assert.equal(buy.trades.length, 0);
    assert.equal(buy.order.status, 'cancelled');
    assert.equal(buy.order.cancel_reason, 'self_trade_prevention');
    const still = await pool.query('SELECT status FROM orders WHERE id = $1', [sell.order.id]);
    assert.equal(still.rows[0].status, 'open');
    assert.equal(await avail(u, 'USDT'), 10n * USDT);
    await healthy();
  });

  test('post-only orders never take liquidity', async () => {
    await clearBook();
    const s = fresh('s');
    const b = fresh('b');
    await fund(s, 'PAISA', 1_000n * PAISA);
    await fund(b, 'USDT', 10n * USDT);
    await order(s, { side: 'sell', type: 'limit', price: P(0.001), baseQty: 1_000n * PAISA });
    await rejects(order(b, { side: 'buy', type: 'limit', tif: 'POST_ONLY', price: P(0.001), baseQty: 1_000n * PAISA }), 409);
    const ok = await order(b, { side: 'buy', type: 'limit', tif: 'POST_ONLY', price: P(0.0009), baseQty: 1_000n * PAISA });
    assert.equal(ok.order.status, 'open');
    assert.equal(await avail(b, 'USDT'), 10n * USDT - 900_000n);
    await healthy();
  });
});

describe('safety', () => {
  test('cannot spend more than the balance; nothing is written', async () => {
    const b = fresh('poor');
    await fund(b, 'USDT', 1n * USDT);
    const before = await pool.query('SELECT count(*)::int AS n FROM orders');
    await rejects(order(b, { side: 'buy', type: 'limit', price: P(0.001), baseQty: 2_000n * PAISA }), 400, /Insufficient/);
    const after = await pool.query('SELECT count(*)::int AS n FROM orders');
    assert.equal(after.rows[0].n, before.rows[0].n);
    assert.equal(await avail(b, 'USDT'), 1n * USDT);
    await healthy();
  });

  test('order rules: tick, lot size, minimums, market status', async () => {
    const u = fresh('rules');
    await fund(u, 'USDT', 100n * USDT);
    await fund(u, 'PAISA', 100_000n * PAISA);
    await rejects(order(u, { side: 'buy', type: 'limit', price: P(0.001), baseQty: 1_500_000_000n + PAISA * 1000n }), 400, /lot/);
    await rejects(order(u, { side: 'buy', type: 'limit', price: P(0.001), baseQty: 10n * PAISA }), 400, /minimum/);
    await rejects(order(u, { side: 'buy', type: 'limit', price: 0n, baseQty: 1_000n * PAISA }), 400);
    await rejects(order(u, { side: 'buy', type: 'market', quoteBudget: 1_000n }), 400, /minimum/);
    await rejects(order(u, { side: 'buy', type: 'market', baseQty: 1_000n * PAISA, quoteBudget: 1n * USDT }), 400);
    await rejects(order(u, { side: 'sell', type: 'limit', price: P(0.001), baseQty: 1_000n * PAISA, market: 'NOPE/USDT' }), 404);
    await pool.query(`UPDATE markets SET status = 'cancel_only' WHERE symbol = 'TON/USDT'`);
    await rejects(order(u, { side: 'buy', type: 'limit', price: 1_000_000n, baseQty: 1_000_000_000n, market: 'TON/USDT' }), 409);
    await pool.query(`UPDATE markets SET status = 'active' WHERE symbol = 'TON/USDT'`);
  });

  test('only the owner can cancel, and only once', async () => {
    await clearBook();
    const u = fresh('owner');
    await fund(u, 'PAISA', 1_000n * PAISA);
    const o = await order(u, { side: 'sell', type: 'limit', price: P(0.002), baseQty: 1_000n * PAISA });
    await rejects(cancelOrder({ type: 'user', id: 'someone-else' }, o.order.public_id, pool), 404);
    await cancelOrder({ type: 'user', id: u }, o.order.public_id, pool);
    await rejects(cancelOrder({ type: 'user', id: u }, o.order.public_id, pool), 409);
    assert.equal(await avail(u, 'PAISA'), 1_000n * PAISA);
    await healthy();
  });

  test('clientOrderId makes retries safe', async () => {
    await clearBook();
    const u = fresh('retry');
    await fund(u, 'PAISA', 1_000n * PAISA);
    const input = { side: 'sell' as const, type: 'limit' as const, price: P(0.002), baseQty: 1_000n * PAISA, clientOrderId: 'abc-1' };
    const [a, b] = await Promise.all([order(u, input), order(u, input)]);
    assert.equal(a.order.id, b.order.id);
    assert.equal([a.duplicate, b.duplicate].filter(Boolean).length, 1);
    assert.equal(await lockedBal(u, 'PAISA'), 1_000n * PAISA);
    await healthy();
  });

  test('database refuses edits to order terms and to trades', async () => {
    const r = await pool.query<{ id: string }>('SELECT id::text FROM orders LIMIT 1');
    await assert.rejects(pool.query('UPDATE orders SET price = price + 1 WHERE id = $1', [r.rows[0].id]), /immutable|final/);
    await assert.rejects(pool.query('DELETE FROM orders WHERE id = $1', [r.rows[0].id]), /not allowed/);
    await assert.rejects(pool.query('DELETE FROM trades'), /not allowed/);
    await assert.rejects(pool.query('UPDATE trades SET price = 1'), /not allowed/);
  });

  test('parallel takers against one maker never overfill', async () => {
    await clearBook();
    const s = fresh('maker');
    await fund(s, 'PAISA', 5_000n * PAISA);
    const sell = await order(s, { side: 'sell', type: 'limit', price: P(0.001), baseQty: 5_000n * PAISA });
    const buyers = Array.from({ length: 12 }, (_, i) => fresh(`par${i}`));
    for (const b of buyers) await fund(b, 'USDT', 10n * USDT);
    const results = await Promise.allSettled(
      buyers.map((b) => order(b, { side: 'buy', type: 'limit', tif: 'IOC', price: P(0.001), baseQty: 1_000n * PAISA })),
    );
    assert.ok(results.every((r) => r.status === 'fulfilled'));
    const filled = results.reduce((n, r) => n + (r.status === 'fulfilled' ? BigInt(r.value.order.filled_base) : 0n), 0n);
    assert.equal(filled, 5_000n * PAISA);
    const m = await pool.query('SELECT status, filled_base::text FROM orders WHERE id = $1', [sell.order.id]);
    assert.deepEqual(m.rows[0], { status: 'filled', filled_base: (5_000n * PAISA).toString() });
    await healthy();
  });

  test('an order shows its own fills and fees to its owner only', async () => {
    await clearBook();
    const [s1, s2, b, other] = ['ds1', 'ds2', 'db', 'dx'].map(fresh);
    await fund(s1, 'PAISA', 10_000n * PAISA);
    await fund(s2, 'PAISA', 10_000n * PAISA);
    await fund(b, 'USDT', 100n * USDT);
    const sell = await order(s1, { side: 'sell', type: 'limit', price: P(0.001), baseQty: 1_000n * PAISA });
    await order(s2, { side: 'sell', type: 'limit', price: P(0.002), baseQty: 1_000n * PAISA });
    const buy = await order(b, { side: 'buy', type: 'limit', price: P(0.002), baseQty: 1_500n * PAISA });
    const view = (uid: string, id: string) => getOwnerOrder({ type: 'user', id: uid }, id, pool);

    const d = await view(b, buy.order.public_id);
    assert.deepEqual(d!.trades.map((t) => [t.price, t.base_amount, t.role]), [
      [P(0.001).toString(), (1_000n * PAISA).toString(), 'taker'],
      [P(0.002).toString(), (500n * PAISA).toString(), 'taker'],
    ]);
    const sum = (f: (t: { base_amount: string; quote_amount: string; fee: string }) => string) => d!.trades.reduce((n, t) => n + BigInt(f(t)), 0n).toString();
    assert.equal(sum((t) => t.base_amount), d!.order.filled_base);
    assert.equal(sum((t) => t.quote_amount), d!.order.filled_quote);
    assert.equal(sum((t) => t.fee), d!.order.fee_paid);

    // the maker sees the same trade from its own side, with its own fee
    const mk = await view(s1, sell.order.public_id);
    assert.deepEqual(mk!.trades.map((t) => [t.id, t.role, t.fee]), [[d!.trades[0].id, 'maker', mk!.order.fee_paid]]);

    assert.equal(await view(other, buy.order.public_id), null);
    assert.equal(await view(b, crypto.randomUUID()), null);
    assert.equal(await view(b, '1'), null);
  });

  test('random order flow keeps every invariant', async () => {
    await clearBook();
    const users = Array.from({ length: 6 }, (_, i) => fresh(`rnd${i}`));
    for (const u of users) {
      await fund(u, 'PAISA', 200_000n * PAISA);
      await fund(u, 'USDT', 500n * USDT);
    }
    const fee0 = { P: await getBalance(SYSTEM.fees('PAISA'), pool), U: await getBalance(SYSTEM.fees('USDT'), pool) };
    const trades0 = (await pool.query('SELECT count(*)::int AS n FROM trades')).rows[0].n;
    let seed = 42;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return (seed >>> 8) % n; // low LCG bits are not random
    };
    const ops: Promise<unknown>[] = [];
    for (let i = 0; i < 150; i++) {
      const u = users[rnd(users.length)];
      const side = rnd(2) ? 'buy' : 'sell';
      const price = P(0.0009) + BigInt(rnd(40)) * 5n;
      const qty = BigInt(1_000 + rnd(9_000)) * PAISA;
      const kind = rnd(10);
      const p =
        kind === 0
          ? order(u, side === 'buy' ? { side, type: 'market', quoteBudget: BigInt(1 + rnd(5)) * USDT } : { side, type: 'market', baseQty: qty })
          : order(u, { side, type: 'limit', price, baseQty: qty, tif: kind === 1 ? 'IOC' : 'GTC' });
      ops.push(p.catch((e) => (e instanceof SpotError ? null : Promise.reject(e))));
      if (i % 10 === 9) await Promise.all(ops.splice(0));
    }
    await Promise.all(ops);
    await healthy();
    await clearBook();
    const trades1 = (await pool.query('SELECT count(*)::int AS n FROM trades')).rows[0].n;
    assert.ok(trades1 - trades0 > 20, `expected many trades, got ${trades1 - trades0}`);
    // conservation: what these users hold now + fees earned = what they deposited
    const tot = await pool.query<{ asset: string; s: string }>(
      `SELECT asset, sum(balance)::text AS s FROM accounts
        WHERE owner_type = 'user' AND owner_id = ANY($1) GROUP BY asset ORDER BY asset`,
      [users],
    );
    const held = Object.fromEntries(tot.rows.map((r) => [r.asset, BigInt(r.s)]));
    const feeP = (await getBalance(SYSTEM.fees('PAISA'), pool)) - fee0.P;
    const feeU = (await getBalance(SYSTEM.fees('USDT'), pool)) - fee0.U;
    assert.equal(held.PAISA + feeP, 6n * 200_000n * PAISA);
    assert.equal(held.USDT + feeU, 6n * 500n * USDT);
  });
});

describe('admin listing', () => {
  test('list a new token, open its market, trade, then halt (cancels resting orders)', async () => {
    await createAsset({ code: 'NEWT', name: 'New Token', decimals: 9, contractAddress: 'EQD4FPq-PRDieyQKkizFTRtSDyucUIqrj0v_zXJmqaDp6_0t' }, 'admin1', pool);
    await rejects(
      createAsset({ code: 'DUP', name: 'Dup', decimals: 9, contractAddress: 'EQD4FPq-PRDieyQKkizFTRtSDyucUIqrj0v_zXJmqaDp6_0t' }, 'admin1', pool),
      409,
    );
    await createMarket(
      { base: 'NEWT', quote: 'USDT', priceTick: '0.0001', qtyStep: '1', minOrder: '10', minNotional: '0.1' },
      'admin1',
      pool,
    );
    const s = fresh('ns');
    const b = fresh('nb');
    await fund(s, 'NEWT', 1_000n * PAISA);
    await fund(b, 'USDT', 100n * USDT);
    const sell = { side: 'sell' as const, type: 'limit' as const, price: 50_000n, baseQty: 100n * PAISA, market: 'NEWT/USDT' };
    await rejects(order(s, sell), 409, /not accepting/); // new markets start halted
    await updateMarket('NEWT/USDT', { status: 'active' }, 'admin1', pool);
    await order(s, sell);
    const r = await order(b, { side: 'buy', type: 'limit', price: 50_000n, baseQty: 40n * PAISA, market: 'NEWT/USDT' });
    assert.equal(r.order.status, 'filled');
    assert.equal(r.trades[0].quote_amount, (2n * USDT).toString());

    const halted = await updateMarket('NEWT/USDT', { status: 'halted' }, 'admin1', pool);
    assert.equal(halted.cancelled, 1);
    assert.equal(await avail(s, 'NEWT'), 1_000n * PAISA - 40n * PAISA);
    const hist = await pool.query(`SELECT count(*)::int AS n FROM markets_history WHERE symbol = 'NEWT/USDT'`);
    assert.equal(hist.rows[0].n, 3);
    await assert.rejects(pool.query(`UPDATE assets SET decimals = 6 WHERE code = 'NEWT'`), /cannot change/);
    await healthy();
  });

  test('market parameters that would make one lot worth zero are refused', async () => {
    await rejects(
      createMarket({ base: 'PAISA', quote: 'TON', priceTick: '0.000000001', qtyStep: '0.000000001', minOrder: '1' }, 'a', pool),
      400,
      /too small/,
    );
  });
});
