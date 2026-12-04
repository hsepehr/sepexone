/**
 * Phase 4 tests: virtual constant-product pool inside the spot market.
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:amm
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { getPoolAdmin, movePoolInventory, setPool } from './admin.ts';
import { ammAccount, baseToPrice, costToBuy, isqrt, loadPool, proceedsOfSell, spotPrice } from './amm.ts';
import { cancelOrder, placeOrder, previewOrder, spotHealth, SpotError, type PlaceOrderInput } from './engine.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const db = new pg.Pool({ connectionString: url, max: 30 });
const PAISA = 1_000_000_000n;
const USDT = 1_000_000n;
const M = 'PAISA/USDT';
const ADMIN = 'admin-1';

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
    db,
  );
}
const avail = (uid: string, asset: string) => getBalance(userAccount(uid, asset), db);
const order = (uid: string, o: Omit<PlaceOrderInput, 'owner' | 'market'>) =>
  placeOrder({ market: M, ...o, owner: { type: 'user', id: uid } }, db);
const fresh = (p: string) => `${p}-${crypto.randomUUID().slice(0, 8)}`;
const pool = async () => (await loadPool(db, M))!;
const price = async () => spotPrice(await pool(), 9);

async function healthy() {
  const r = await reconcile(db);
  assert.deepEqual(r.unbalancedAssets, []);
  assert.deepEqual(r.driftedAccounts, []);
  const s = await spotHealth(db);
  assert.deepEqual(s.lockDrift, []);
}

async function resetPool(opts: { x?: string; y?: string; cap?: string } = {}) {
  // these tests cover the free-floating ("virtual") pool; the live-price mode is in oracle.test.ts
  const r = await db.query<{ public_id: string }>(
    `SELECT public_id::text FROM orders WHERE market = $1 AND status IN ('open', 'partially_filled')`,
    [M],
  );
  for (const o of r.rows) await cancelOrder(null, o.public_id, db, 'test');
  await setPool(M, { enabled: true, baseReserve: opts.x ?? '10000000', quoteReserve: opts.y ?? '10000', dailySellCap: opts.cap ?? '500', priceMode: 'curve' }, ADMIN, db);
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
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(db, () => {});
  await db.query(`UPDATE markets SET status = 'active' WHERE symbol = 'PAISA/USDT'`);
  // the admin deposits real tokens and moves them into the pool's inventory
  await fund(ADMIN, 'PAISA', 3_000_000n * PAISA);
  await fund(ADMIN, 'USDT', 2_000n * USDT);
  await movePoolInventory(M, 'PAISA', '2000000', 'fund', ADMIN, db);
  await movePoolInventory(M, 'USDT', '1000', 'fund', ADMIN, db);
});
after(async () => {
  await db.end();
});

describe('pool math', () => {
  test('isqrt is exact', () => {
    for (let i = 0; i < 2000; i++) {
      const n = BigInt('0x' + crypto.randomBytes(1 + (i % 30)).toString('hex'));
      const r = isqrt(n);
      assert.ok(r * r <= n && (r + 1n) * (r + 1n) > n, `isqrt(${n})`);
    }
  });

  test('trades never decrease k and land on the requested price', () => {
    const p = { x: 10_000_000n * PAISA, y: 10_000n * USDT };
    const k = p.x * p.y;
    for (const b of [1n, 7n * PAISA, 250n * PAISA, 1_234_567n * PAISA]) {
      const q = costToBuy(p, b);
      assert.ok((p.x - b) * (p.y + q) >= k, 'buy keeps k');
      const s = proceedsOfSell(p, b);
      assert.ok((p.x + b) * (p.y - s) >= k, 'sell keeps k');
    }
    assert.equal(spotPrice(p, 9), 1000n); // 0.001 USDT
    const b = baseToPrice(p, 1100n, 9, 'buy');
    const after = { x: p.x - b, y: p.y + costToBuy(p, b) };
    const pa = spotPrice(after, 9);
    assert.ok(pa >= 1099n && pa <= 1101n, `price after ${pa}`);
  });
});

describe('trading with the pool', () => {
  test('buying raises the price, selling lowers it, everything is backed by real inventory', async () => {
    await resetPool();
    const u = fresh('u');
    await fund(u, 'USDT', 100n * USDT);
    const p0 = await price();
    assert.equal(p0, 1000n);
    const invBase0 = await getBalance(ammAccount(M, 'PAISA'), db);

    const buy = await order(u, { side: 'buy', type: 'market', baseQty: 250n * PAISA });
    assert.equal(buy.order.status, 'filled');
    assert.equal(buy.trades.length, 1);
    const paid = BigInt(buy.trades[0].quote_amount);
    assert.ok(paid >= 250_000n && paid <= 250_010n, `paid ${paid}`); // ~0.25 USDT
    assert.equal(await avail(u, 'PAISA'), 250n * PAISA - (250n * PAISA * 20n) / 10000n); // minus 0.2% fee
    assert.equal(await avail(u, 'USDT'), 100n * USDT - paid);
    assert.equal(invBase0 - (await getBalance(ammAccount(M, 'PAISA'), db)), 250n * PAISA);
    const p1 = await price();
    const after1 = await pool();
    assert.ok(after1.y * 10n ** 16n > after1.x * 10n ** 7n * 1000n, 'exact price (y/x) went up');

    // the price moves by ~0.005% for 250 PAISA; a bigger order shows it in whole ticks
    await fund(u, 'USDT', 100n * USDT);
    await order(u, { side: 'buy', type: 'market', baseQty: 50_000n * PAISA });
    const p2 = await price();
    assert.ok(p2 >= p1 + 9n, `price went up: ${p1} -> ${p2}`);

    const sell = await order(u, { side: 'sell', type: 'market', baseQty: 40_000n * PAISA });
    assert.equal(sell.order.status, 'filled');
    assert.ok((await price()) < p2, 'price went down');
    const k0 = 10_000_000n * PAISA * 10_000n * USDT;
    const pl = await pool();
    assert.ok(pl.x * pl.y >= k0, 'k never shrinks');
    await healthy();
  });

  test('a big buy moves the price along the curve (STON.fi style)', async () => {
    await resetPool();
    const u = fresh('whale');
    await fund(u, 'USDT', 2_000n * USDT);
    const r = await order(u, { side: 'buy', type: 'market', quoteBudget: 1_000n * USDT });
    // 1,000 USDT into a 10,000 USDT pool: ~909,090 PAISA out, price 0.001 -> ~0.00121 (+21%), but the
    // 10% band stops a market order first.
    assert.equal(r.order.status, 'cancelled');
    assert.equal(r.order.cancel_reason, 'band');
    const p = await price();
    assert.ok(p >= 1099n && p <= 1100n, `stopped at the band, price ${p}`);
    // a limit order can go further on purpose
    const l = await order(u, { side: 'buy', type: 'limit', price: 1300n, baseQty: 300_000n * PAISA, tif: 'IOC' });
    assert.equal(l.order.status, 'filled');
    assert.ok((await price()) > 1100n);
    await healthy();
  });

  test('takers get the better of book and pool, in price order', async () => {
    await resetPool();
    const mk = fresh('mk');
    const u = fresh('taker');
    await fund(mk, 'PAISA', 100_000n * PAISA);
    await fund(u, 'USDT', 500n * USDT);
    // a sell below the pool price would trade with the pool at once, so rest it while the pool is off
    await setPool(M, { enabled: false }, ADMIN, db);
    const cheap = await order(mk, { side: 'sell', type: 'limit', price: 950n, baseQty: 1_000n * PAISA });
    await setPool(M, { enabled: true }, ADMIN, db);
    const mid = await order(mk, { side: 'sell', type: 'limit', price: 1003n, baseQty: 1_000n * PAISA });
    const r = await order(u, { side: 'buy', type: 'limit', price: 1010n, baseQty: 50_000n * PAISA, tif: 'IOC' });
    const seq = r.trades.map((t) => (t.maker_order_id === null ? 'amm' : t.maker_order_id));
    assert.equal(seq[0], cheap.order.id, 'cheaper book order first');
    assert.equal(seq[1], 'amm', 'then the pool up to the next book price');
    assert.ok(seq.includes(mid.order.id), 'then the book order at 0.001003');
    assert.equal(seq[seq.length - 1], 'amm', 'then the pool again up to the limit');
    const prices = r.trades.map((t) => BigInt(t.price));
    assert.ok(prices.every((p) => p <= 1010n), 'never above the limit');
    assert.ok((await price()) <= 1010n);
    await healthy();
  });

  test('the pool never sells more than its real inventory', async () => {
    await resetPool();
    const inv = await getBalance(ammAccount(M, 'PAISA'), db);
    await movePoolInventory(M, 'PAISA', ((inv - 100n * PAISA) / PAISA).toString(), 'withdraw', ADMIN, db);
    const u = fresh('inv');
    await fund(u, 'USDT', 100n * USDT);
    const r = await order(u, { side: 'buy', type: 'market', baseQty: 1_000n * PAISA });
    assert.equal(r.order.filled_base, (100n * PAISA).toString());
    assert.equal(r.order.status, 'cancelled');
    assert.equal(r.order.cancel_reason, 'pool_empty');
    assert.equal(await getBalance(ammAccount(M, 'PAISA'), db), 0n);
    await movePoolInventory(M, 'PAISA', '1999000', 'fund', ADMIN, db);
    await rejects(movePoolInventory(M, 'PAISA', '999999999', 'withdraw', ADMIN, db), 400, /does not hold/);
    await healthy();
  });

  test('the daily sell cap limits what the pool pays sellers', async () => {
    const paid0 = BigInt((await getPoolAdmin(M, db)).paidToday); // earlier tests sold today too
    const cap = paid0 + 2n * USDT;
    await resetPool({ cap: (Number(cap) / 1e6).toFixed(6) });
    const u = fresh('seller');
    await fund(u, 'PAISA', 10_000n * PAISA);
    const r = await order(u, { side: 'sell', type: 'market', baseQty: 5_000n * PAISA });
    assert.equal(r.order.cancel_reason, 'pool_limit');
    const paid1 = BigInt((await getPoolAdmin(M, db)).paidToday);
    assert.equal(paid1 - paid0, BigInt(r.order.filled_quote));
    assert.ok(paid1 <= cap && paid1 > cap - 10_000n, `paid today ${paid1}`);
    const again = await order(u, { side: 'sell', type: 'market', baseQty: 1_000n * PAISA }).catch((e) => e);
    assert.ok(again instanceof SpotError || again.order.filled_base === '0');
    const info = await getPoolAdmin(M, db);
    assert.ok(BigInt(info.paidToday) <= cap);
    await setPool(M, { dailySellCap: '500' }, ADMIN, db);
    await healthy();
  });

  test('a preview matches the real order and changes nothing', async () => {
    await resetPool();
    const before = await pool();
    const pv = await previewOrder({ market: M, side: 'buy', type: 'market', baseQty: 250n * PAISA }, db);
    assert.deepEqual(await pool(), before, 'preview rolled back');
    assert.equal(pv.base, (250n * PAISA).toString());
    assert.ok(pv.complete);
    assert.equal(pv.priceBefore, '1000');
    const u = fresh('pv');
    await fund(u, 'USDT', 10n * USDT);
    const real = await order(u, { side: 'buy', type: 'market', baseQty: 250n * PAISA });
    assert.equal(real.order.filled_quote, pv.quote);
    assert.equal(real.order.fee_paid, pv.fee);
    assert.equal(spotPrice(await pool(), 9).toString(), pv.poolPriceAfter);
    await rejects(previewOrder({ market: M, side: 'buy', type: 'market', baseQty: 1n * PAISA }, db), 400, /minimum/);
    await healthy();
  });

  test('post-only orders that would hit the pool are refused', async () => {
    await resetPool();
    const u = fresh('po');
    await fund(u, 'USDT', 10n * USDT);
    await rejects(order(u, { side: 'buy', type: 'limit', tif: 'POST_ONLY', price: 1000n, baseQty: 1_000n * PAISA }), 409);
    const ok = await order(u, { side: 'buy', type: 'limit', tif: 'POST_ONLY', price: 990n, baseQty: 1_000n * PAISA });
    assert.equal(ok.order.status, 'open');
    await healthy();
  });

  test('a disabled pool does not trade', async () => {
    await resetPool();
    await setPool(M, { enabled: false }, ADMIN, db);
    const u = fresh('off');
    await fund(u, 'USDT', 10n * USDT);
    await rejects(order(u, { side: 'buy', type: 'market', baseQty: 1_000n * PAISA }), 409, /No liquidity/);
    await setPool(M, { enabled: true }, ADMIN, db);
  });

  test('admin changes are audited; trades cannot change pool settings', async () => {
    await resetPool();
    const h = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM amm_pools_history WHERE market = $1`, [M]);
    const u = fresh('aud');
    await fund(u, 'USDT', 10n * USDT);
    await order(u, { side: 'buy', type: 'market', baseQty: 500n * PAISA });
    const h2 = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM amm_pools_history WHERE market = $1`, [M]);
    assert.equal(h2.rows[0].n, h.rows[0].n, 'trades are not admin changes');
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('sepex.amm_trade', 'on', true)");
      await assert.rejects(c.query(`UPDATE amm_pools SET enabled = false WHERE market = $1`, [M]), /cannot change pool settings/);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
    await rejects(setPool(M, { baseReserve: '0' }, ADMIN, db), 400);
  });

  test('parallel buyers and sellers keep every invariant', async () => {
    await resetPool();
    const users = Array.from({ length: 10 }, (_, i) => fresh(`par${i}`));
    for (const u of users) {
      await fund(u, 'USDT', 50n * USDT);
      await fund(u, 'PAISA', 50_000n * PAISA);
    }
    const k0 = (await pool()).x * (await pool()).y;
    await Promise.all(
      users.flatMap((u, i) => [
        order(u, { side: 'buy', type: 'market', baseQty: BigInt(1_000 + i * 300) * PAISA }).catch((e) => (e instanceof SpotError ? null : Promise.reject(e))),
        order(u, { side: 'sell', type: 'market', baseQty: BigInt(800 + i * 200) * PAISA }).catch((e) => (e instanceof SpotError ? null : Promise.reject(e))),
      ]),
    );
    const p = await pool();
    assert.ok(p.x * p.y >= k0);
    await healthy();
  });
});
