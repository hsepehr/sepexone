/**
 * Market-maker bot tests. Needs an EMPTY throwaway PostgreSQL database (the schema is dropped):
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:mm
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { getMarket, getOrderBook, placeOrder, spotHealth, SpotError, type MarketRow } from './engine.ts';
import {
  acquireLease,
  mmHasWork,
  buildLadder,
  loadConfigs,
  marketMakerTick,
  MM_OWNER,
  mmMoveFunds,
  mmOverview,
  mmStopAll,
  mmUpdate,
  runMarket,
  STALE_MS,
  type PriceFn,
} from './marketMaker.ts';
import { toUnits } from './mmPrices.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 20 });
const PAISA = 1_000_000_000n;
const USDT = 1_000_000n;
const M = 'PAISA/USDT';
const ADMIN = 'admin-mm';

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
const fresh = (p: string) => `${p}-${crypto.randomUUID().slice(0, 8)}`;
const market = async () => (await getMarket(M, pool)) as MarketRow;

let price = 1000n; // 0.001 USDT per PAISA
const priceFn: PriceFn = async () => {
  if (price <= 0n) throw new Error('feed down');
  return price;
};

async function tick(now = new Date()) {
  const m = await market();
  const { loadConfigs } = await import('./marketMaker.ts');
  const st = await pool.query(
    `SELECT market, state, message, ref_price::text, ref_at, quoted_price::text, pending_price::text, pending_count, bids, asks
       FROM mm_status WHERE market = $1`,
    [M],
  );
  const r = st.rows[0];
  const prev = r
    ? {
        market: M,
        state: r.state,
        message: r.message,
        refPrice: r.ref_price ? BigInt(r.ref_price) : null,
        refAt: r.ref_at,
        quotedPrice: r.quoted_price ? BigInt(r.quoted_price) : null,
        pendingPrice: r.pending_price ? BigInt(r.pending_price) : null,
        pendingCount: r.pending_count,
        bids: r.bids,
        asks: r.asks,
      }
    : undefined;
  return runMarket(pool, m, (await loadConfigs(pool)).get(M), prev, priceFn, now);
}

async function botOrders() {
  const r = await pool.query<{ side: string; price: string; base_qty: string }>(
    `SELECT side, price::text, base_qty::text FROM orders
      WHERE owner_type = 'system' AND owner_id = 'market_maker' AND market = $1 AND status IN ('open', 'partially_filled')
      ORDER BY side, price`,
    [M],
  );
  return r.rows;
}

async function healthy() {
  const r = await reconcile(pool);
  assert.deepEqual(r.unbalancedAssets, []);
  assert.deepEqual(r.driftedAccounts, []);
  const s = await spotHealth(pool);
  assert.deepEqual(s.lockDrift, []);
  assert.deepEqual(s.crossedBooks, []);
  // the bot never trades with itself
  const self = await pool.query(
    `SELECT t.id FROM trades t JOIN orders mk ON mk.id = t.maker_order_id JOIN orders tk ON tk.id = t.taker_order_id
      WHERE mk.owner_type = tk.owner_type AND mk.owner_id = tk.owner_id`,
  );
  assert.equal(self.rowCount, 0, 'no self-trades');
  const botTaker = await pool.query(
    `SELECT t.id FROM trades t JOIN orders tk ON tk.id = t.taker_order_id WHERE tk.owner_type = 'system' AND tk.owner_id = 'market_maker'`,
  );
  assert.equal(botTaker.rowCount, 0, 'the bot never takes liquidity');
}

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
  await pool.query(`UPDATE markets SET status = 'active' WHERE symbol = $1`, [M]);
  await fund(ADMIN, 'PAISA', 1_000_000n * PAISA);
  await fund(ADMIN, 'USDT', 10_000n * USDT);
});
after(async () => {
  await pool.end();
});

describe('ladder', () => {
  const m = { price_tick: '1', qty_step: String(PAISA), min_order_base: String(100n * PAISA), max_order_base: '0', min_notional: '100000', base_decimals: 9, price_base_decimals: 9 };
  test('levels sit spread/2 + i*step away from the price, bids below asks', () => {
    const l = buildLadder(m, { spreadBps: 100, levelStepBps: 50, levels: 3, orderSize: 1000n * PAISA }, 1000n, { quote: 10n ** 12n, base: 10n ** 15n });
    assert.deepEqual(l.bids.map((x) => x.price), [995n, 990n, 985n]);
    assert.deepEqual(l.asks.map((x) => x.price), [1005n, 1010n, 1015n]);
    assert.ok(l.bids.every((b) => l.asks.every((a) => b.price < a.price)));
  });
  test('budgets cap the number of levels', () => {
    // each bid costs ~1 USDT, each ask 1000 PAISA
    const l = buildLadder(m, { spreadBps: 100, levelStepBps: 50, levels: 5, orderSize: 1000n * PAISA }, 1000n, { quote: 2n * USDT, base: 3000n * PAISA });
    assert.equal(l.bids.length, 2);
    assert.equal(l.asks.length, 3);
  });
  test('prices round away from the mid to the tick and never repeat', () => {
    const l = buildLadder({ ...m, price_tick: '10' }, { spreadBps: 2, levelStepBps: 1, levels: 4, orderSize: 1000n * PAISA }, 1000n, {
      quote: 10n ** 12n,
      base: 10n ** 15n,
    });
    assert.deepEqual(l.bids.map((x) => x.price), [990n]);
    assert.deepEqual(l.asks.map((x) => x.price), [1010n]);
  });
  test('an order size below the market minimum quotes nothing', () => {
    const l = buildLadder(m, { spreadBps: 100, levelStepBps: 50, levels: 3, orderSize: 10n * PAISA }, 1000n, { quote: 10n ** 12n, base: 10n ** 15n });
    assert.equal(l.bids.length + l.asks.length, 0);
    assert.match(l.notes.join(), /minimum/);
  });
  test('toUnits converts feed decimals exactly', () => {
    assert.equal(toUnits(0.001234, 6), 1234n);
    assert.equal(toUnits(3.5, 6), 3_500_000n);
    assert.equal(toUnits(0, 6), 0n);
  });
});

describe('bot', () => {
  test('admin funds the bot from their own balance; enabling needs a size and a budget', async () => {
    await mmMoveFunds('PAISA', '100000', 'fund', ADMIN, pool);
    await mmMoveFunds('USDT', '500', 'fund', ADMIN, pool);
    assert.equal(await getBalance({ ownerType: 'system', ownerId: 'market_maker', asset: 'USDT', kind: 'available' }, pool), 500n * USDT);
    await assert.rejects(mmMoveFunds('USDT', '1000000', 'fund', ADMIN, pool), /too low/);
    await assert.rejects(mmUpdate(M, { enabled: true }, ADMIN, pool), /order size/);
    await assert.rejects(mmUpdate(M, { orderSize: '1000', enabled: true }, ADMIN, pool), /budget/);
    await mmUpdate(
      M,
      { priceSource: 'stonfi', orderSize: '1000', spreadBps: 100, levelStepBps: 50, levels: 3, bidBudgetQuote: '100', askBudgetBase: '50000', enabled: true },
      ADMIN,
      pool,
    );
    const ov = await mmOverview(pool);
    assert.equal(ov.markets.find((x) => x.symbol === M)?.config.enabled, true);
  });

  test('an order size off the lot is rounded to the nearest lot and lifted to the minimum', async () => {
    const m = (await getMarket(M, pool)) as MarketRow;
    const step = BigInt(m.qty_step);
    const min = BigInt(m.min_order_base);
    const whole = (v: bigint) => (Number(v) / 10 ** m.base_decimals).toString();
    await mmUpdate(M, { orderSize: whole(min + step * 3n + (step * 6n) / 10n) }, ADMIN, pool);
    assert.equal((await loadConfigs(pool)).get(M)?.orderSize, min + step * 4n);
    await mmUpdate(M, { orderSize: whole(step > 1n ? step / 2n : 1n) }, ADMIN, pool);
    assert.equal((await loadConfigs(pool)).get(M)?.orderSize, min);
    await mmUpdate(M, { orderSize: '1000' }, ADMIN, pool);
  });

  test('places a POST_ONLY ladder around the reference price', async () => {
    price = 1000n;
    const s = await tick();
    assert.equal(s.state, 'quoting', s.message || '');
    assert.equal(s.bids, 3);
    assert.equal(s.asks, 3);
    const book = await getOrderBook(M, 10, pool);
    assert.deepEqual(book.bids.map((l) => l.price), ['995', '990', '985']);
    assert.deepEqual(book.asks.map((l) => l.price), ['1005', '1010', '1015']);
    const tifs = await pool.query(`SELECT DISTINCT tif FROM orders WHERE owner_id = 'market_maker'`);
    assert.deepEqual(tifs.rows.map((r) => r.tif), ['POST_ONLY']);
    // a second pass with the same price changes nothing
    const ids = (await pool.query(`SELECT id FROM orders WHERE owner_id = 'market_maker' AND status = 'open' ORDER BY id`)).rows;
    await tick();
    const ids2 = (await pool.query(`SELECT id FROM orders WHERE owner_id = 'market_maker' AND status = 'open' ORDER BY id`)).rows;
    assert.deepEqual(ids2, ids);
    await healthy();
  });

  test('a user trades with the bot; the filled level is put back on the next pass', async () => {
    const u = fresh('user');
    await fund(u, 'USDT', 100n * USDT);
    const r = await placeOrder({ owner: { type: 'user', id: u }, market: M, side: 'buy', type: 'limit', price: 1005n, baseQty: 1000n * PAISA }, pool);
    assert.equal(r.order.status, 'filled');
    assert.equal(r.trades.length, 1);
    assert.equal((await botOrders()).filter((o) => o.side === 'sell').length, 2);
    await tick();
    const asks = (await botOrders()).filter((o) => o.side === 'sell').map((o) => o.price);
    assert.deepEqual(asks, ['1005', '1010', '1015']);
    await healthy();
  });

  test('small moves keep the ladder; a move past requote_bps moves it without trading with itself', async () => {
    price = 1002n; // 0.2% < 0.3% requote
    await tick();
    assert.deepEqual((await botOrders()).filter((o) => o.side === 'buy').map((o) => o.price), ['985', '990', '995']);
    price = 1050n; // +5%: new bids (1044..) are above the old asks (1005..)
    await tick();
    const o = await botOrders();
    assert.deepEqual(o.filter((x) => x.side === 'buy').map((x) => x.price), ['1034', '1039', '1044']);
    assert.deepEqual(o.filter((x) => x.side === 'sell').map((x) => x.price), ['1056', '1061', '1066']);
    await healthy();
  });

  test('a user order already at a bot price is never taken by the bot (the level is skipped)', async () => {
    const u = fresh('seller');
    await fund(u, 'PAISA', 5000n * PAISA);
    // after the last test the bot bids at 1044; drop its orders, then a user rests a sell at 1040
    await mmUpdate(M, { enabled: false }, ADMIN, pool);
    assert.equal((await botOrders()).length, 0, 'switching off cancels the orders right away');
    await placeOrder({ owner: { type: 'user', id: u }, market: M, side: 'sell', type: 'limit', price: 1040n, baseQty: 1000n * PAISA }, pool);
    await mmUpdate(M, { enabled: true }, ADMIN, pool);
    const s = await tick();
    assert.equal(s.state, 'quoting');
    assert.match(s.message || '', /skipped/);
    const bids = (await botOrders()).filter((o) => o.side === 'buy').map((o) => o.price);
    assert.deepEqual(bids, ['1034', '1039'], 'the 1044 bid would have crossed the user sell at 1040');
    const trades = await pool.query(`SELECT count(*)::int AS n FROM trades WHERE market = $1`, [M]);
    assert.equal(trades.rows[0].n, 1, 'still only the one real user trade');
    await healthy();
    // tidy up the user order
    const uo = await pool.query(`SELECT public_id::text FROM orders WHERE owner_id = $1 AND status = 'open'`, [u]);
    const { cancelOrder } = await import('./engine.ts');
    for (const x of uo.rows) await cancelOrder(null, x.public_id, pool, 'test');
  });

  test('a big jump pulls the orders until it is confirmed', async () => {
    price = 2000n; // +90%, max_jump 10%
    let s = await tick();
    assert.equal(s.state, 'price_jump');
    assert.equal((await botOrders()).length, 0);
    s = await tick();
    assert.equal(s.state, 'price_jump');
    s = await tick();
    assert.equal(s.state, 'quoting', 'third reading in a row is accepted');
    assert.equal(s.refPrice, 2000n);
    assert.ok((await botOrders()).length > 0);
    await healthy();
  });

  test('feed outage: orders stay for a short while, then are pulled', async () => {
    price = 0n; // feed throws
    const before = (await botOrders()).length;
    let s = await tick();
    assert.equal(s.state, 'stale');
    assert.equal((await botOrders()).length, before);
    s = await tick(new Date(Date.now() + STALE_MS + 1000));
    assert.equal(s.state, 'no_price');
    assert.equal((await botOrders()).length, 0);
    price = 2000n;
    s = await tick(new Date(Date.now() + STALE_MS + 2000));
    assert.equal(s.state, 'quoting');
    await healthy();
  });

  test('inventory limit: no bids once the bot holds enough base', async () => {
    await mmUpdate(M, { maxBaseInventory: '1000' }, ADMIN, pool);
    const s = await tick();
    assert.match(s.message || '', /bids paused/);
    assert.equal((await botOrders()).filter((o) => o.side === 'buy').length, 0);
    assert.ok((await botOrders()).filter((o) => o.side === 'sell').length > 0);
    await mmUpdate(M, { maxBaseInventory: '0' }, ADMIN, pool);
    await healthy();
  });

  test('locked funds cannot be withdrawn; free funds can', async () => {
    const paisa = await getBalance({ ownerType: 'system', ownerId: 'market_maker', asset: 'PAISA', kind: 'available' }, pool);
    const usdt = await getBalance({ ownerType: 'system', ownerId: 'market_maker', asset: 'USDT', kind: 'available' }, pool);
    // part of the PAISA sits in open asks
    await assert.rejects(mmMoveFunds('PAISA', ((paisa + PAISA) / PAISA).toString(), 'withdraw', ADMIN, pool), /does not hold/);
    await mmMoveFunds('USDT', (usdt / USDT).toString(), 'withdraw', ADMIN, pool);
  });

  test('the full tick and the emergency stop', async () => {
    price = 2000n;
    await tick();
    const results = await marketMakerTick(pool, priceFn, () => {});
    assert.ok(results.some((r) => r.market === M));
    const stop = await mmStopAll(ADMIN, pool);
    assert.ok(stop.cancelled > 0);
    assert.equal((await botOrders()).length, 0);
    const s = await tick();
    assert.equal(s.state, 'off');
    await healthy();
  });

  test('only one runner holds the lease', async () => {
    assert.equal(await acquireLease(pool, 'a', 60_000), true);
    assert.equal(await acquireLease(pool, 'b', 60_000), false);
    assert.equal(await acquireLease(pool, 'a', 60_000), true);
    await pool.query(`UPDATE mm_runner SET lease_until = now() - interval '1 second'`);
    assert.equal(await acquireLease(pool, 'b', 60_000), true);
  });

  test('idle check: work only while a market is on or the bot has open orders', async () => {
    await mmStopAll(ADMIN, pool);
    assert.equal(await mmHasWork(pool), false);
    await mmUpdate(
      M,
      { priceSource: 'stonfi', orderSize: '1000', spreadBps: 100, levelStepBps: 50, levels: 3, bidBudgetQuote: '100', askBudgetBase: '50000', enabled: true },
      ADMIN,
      pool,
    );
    assert.equal(await mmHasWork(pool), true);
    await mmStopAll(ADMIN, pool);
    assert.equal(await mmHasWork(pool), false);
  });

  test('settings are validated', async () => {
    await assert.rejects(mmUpdate(M, { levels: 50 }, ADMIN, pool), (e: unknown) => e instanceof SpotError && e.status === 400);
    await assert.rejects(mmUpdate(M, { priceSource: 'manual' }, ADMIN, pool), /manual price/);
    await mmUpdate(M, { priceSource: 'manual', manualPrice: '0.0012' }, ADMIN, pool);
    const ov = await mmOverview(pool);
    assert.equal(ov.markets.find((x) => x.symbol === M)?.config.manualPrice, '1200');
    void MM_OWNER;
  });
});
