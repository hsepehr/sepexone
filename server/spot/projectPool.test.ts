/**
 * Project pools: a pool that trades from the project's own liquidity account, with optional guards
 * ('warn' = trade on and alert the admin, 'stop' = the guard limits the pool) and the auto mode
 * (follow the DEX price only while the DEX has enough liquidity, else price from the reserves).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import pg from 'pg';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { setPool } from './admin.ts';
import { ammAccount, loadPool, reservesForInventory, resyncOwnedPools, spotPrice } from './amm.ts';
import { cancelOrder, placeOrder, setHousePriceProvider, spotHealth, type PlaceOrderInput } from './engine.ts';
import { resetOracle, setDexLiquidityFn } from './oracle.ts';
import { setPoolAlertSink } from './poolAlerts.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const db = new pg.Pool({ connectionString: url, max: 20 });
const PAISA = 1_000_000_000n;
const USDT = 1_000_000n;
const M = 'PAISA/USDT';
const OWNER = 'pl:testproject';
const ADMIN = 'admin-1';
const alerts: Array<{ kind: string; text: string }> = [];

const projectAcct = (asset: string) => ammAccount(M, asset, OWNER);
async function fundAccount(account: ReturnType<typeof userAccount>, asset: string, amount: bigint) {
  await postTransaction(
    {
      idempotencyKey: `fund:${crypto.randomUUID()}`,
      type: 'deposit',
      createdBy: 'test',
      legs: [
        { account: SYSTEM.deposits(asset), amount: -amount },
        { account, amount },
      ],
    },
    db,
  );
}
const fresh = () => `u-${crypto.randomUUID().slice(0, 8)}`;
const order = (uid: string, o: Omit<PlaceOrderInput, 'owner' | 'market'>) => placeOrder({ market: M, ...o, owner: { type: 'user', id: uid } }, db);

async function healthy() {
  const r = await reconcile(db);
  assert.deepEqual(r.unbalancedAssets, []);
  assert.deepEqual(r.driftedAccounts, []);
  assert.deepEqual((await spotHealth(db)).lockDrift, []);
}

/** pool priced 0.001 USDT, 10M PAISA / 10k USDT virtual, the given guards */
async function resetPool(patch: Record<string, unknown>) {
  const r = await db.query<{ public_id: string }>(`SELECT public_id::text FROM orders WHERE market = $1 AND status IN ('open', 'partially_filled')`, [M]);
  for (const o of r.rows) await cancelOrder(null, o.public_id, db, 'test');
  await db.query(`DELETE FROM amm_daily_payout WHERE market = $1`, [M]);
  await setPool(
    M,
    { enabled: true, baseReserve: '10000000', quoteReserve: '10000', dailySellCap: '0', priceMode: 'curve', autoMode: false,
      maxTradeBps: 0, dailyCapBps: 0, guardAction: 'stop', jumpGuard: true, spreadBps: 0, ...patch },
    ADMIN,
    db,
  );
}

before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(db, () => {});
  await db.query(`UPDATE markets SET status = 'active' WHERE symbol = $1`, [M]);
  await setPool(M, { enabled: true, baseReserve: '10000000', quoteReserve: '10000', priceMode: 'curve' }, ADMIN, db);
  await db.query(`UPDATE amm_pools SET owner_id = $2, updated_by = 'test' WHERE market = $1`, [M, OWNER]);
  // the project owner's money: 1,000,000 PAISA and 1,000 USDT in the project account
  await fundAccount(projectAcct('PAISA'), 'PAISA', 1_000_000n * PAISA);
  await fundAccount(projectAcct('USDT'), 'USDT', 1_000n * USDT);
  setPoolAlertSink((_m, kind, text) => alerts.push({ kind, text }));
});
beforeEach(() => {
  alerts.length = 0;
});
after(async () => {
  setPoolAlertSink(null);
  setHousePriceProvider(null);
  setDexLiquidityFn(null);
  await db.end();
});

describe('project pool', () => {
  test('trades from the project account, not the exchange pool account', async () => {
    await resetPool({});
    const u = fresh();
    await fundAccount(userAccount(u, 'USDT'), 'USDT', 50n * USDT);
    const before = await getBalance(projectAcct('PAISA'), db);
    const r = await order(u, { side: 'buy', type: 'market', baseQty: 1000n * PAISA });
    assert.equal(r.order.status, 'filled');
    assert.equal(before - (await getBalance(projectAcct('PAISA'), db)), 1000n * PAISA);
    assert.equal(await getBalance(ammAccount(M, 'PAISA'), db), 0n);
    await healthy();
  });

  test("per-trade cap 'stop' limits a big buy; 'warn' lets it through and alerts the admin", async () => {
    const u = fresh();
    await fundAccount(userAccount(u, 'USDT'), 'USDT', 500n * USDT);
    // 1% of ~1M PAISA inventory = ~10,000 PAISA per trade
    await resetPool({ maxTradeBps: 100, guardAction: 'stop' });
    const stop = await order(u, { side: 'buy', type: 'market', baseQty: 50_000n * PAISA });
    assert.equal(stop.order.cancel_reason, 'pool_limit');
    assert.ok(BigInt(stop.order.filled_base) <= 10_000n * PAISA);
    assert.equal(alerts.length, 0);

    await resetPool({ maxTradeBps: 100, guardAction: 'warn' });
    const warn = await order(u, { side: 'buy', type: 'market', baseQty: 50_000n * PAISA });
    assert.equal(warn.order.status, 'filled');
    assert.ok(alerts.some((a) => a.kind === 'max_trade'));
    await healthy();
  });

  test("daily cap 'stop' limits what sellers get paid; 'warn' never stops a sell", async () => {
    const u = fresh();
    await fundAccount(userAccount(u, 'PAISA'), 'PAISA', 2_000_000n * PAISA);
    // 5% of the ~1000 USDT inventory per day = ~50 USDT
    await resetPool({ dailyCapBps: 500, guardAction: 'stop' });
    const stop = await order(u, { side: 'sell', type: 'market', baseQty: 200_000n * PAISA });
    assert.equal(stop.order.cancel_reason, 'pool_limit');
    assert.ok(BigInt(stop.order.filled_quote) <= 55n * USDT, `paid ${stop.order.filled_quote}`);

    await resetPool({ dailyCapBps: 500, guardAction: 'warn' });
    const warn = await order(u, { side: 'sell', type: 'market', baseQty: 100_000n * PAISA });
    assert.equal(warn.order.status, 'filled');
    assert.ok(alerts.some((a) => a.kind === 'daily_cap'));
    await healthy();
  });

  test('a sell is only stopped by the real money in the pool, with every guard off', async () => {
    await resetPool({ guardAction: 'warn' });
    const u = fresh();
    await fundAccount(userAccount(u, 'PAISA'), 'PAISA', 50_000_000n * PAISA);
    const r = await order(u, { side: 'sell', type: 'limit', price: 1n, tif: 'IOC', baseQty: 40_000_000n * PAISA });
    assert.equal(r.order.cancel_reason, 'pool_empty');
    assert.ok((await getBalance(projectAcct('USDT'), db)) < 1n * USDT);
    await healthy();
  });

  test('auto mode: follows the DEX price only while the DEX has enough liquidity', async () => {
    const u = fresh();
    await fundAccount(userAccount(u, 'USDT'), 'USDT', 100n * USDT);
    await fundAccount(projectAcct('USDT'), 'USDT', 1_000n * USDT);
    setHousePriceProvider(async () => 2000n); // DEX: 0.002 USDT, pool reserves: 0.001
    try {
      await resetPool({ autoMode: true, minDexLiquidityUsd: 5000, spreadBps: 0 });
      setDexLiquidityFn(async () => 6000);
      const follow = await order(u, { side: 'buy', type: 'market', baseQty: 100n * PAISA });
      const avg1 = (BigInt(follow.order.filled_quote) * PAISA) / BigInt(follow.order.filled_base);
      assert.ok(avg1 >= 1990n, `follows the DEX: ${avg1}`);

      resetOracle();
      setDexLiquidityFn(async () => 100); // below the minimum: reserves price the pool
      await resetPool({ autoMode: true, minDexLiquidityUsd: 5000, spreadBps: 0 });
      const own = await order(u, { side: 'buy', type: 'market', baseQty: 100n * PAISA });
      const avg2 = (BigInt(own.order.filled_quote) * PAISA) / BigInt(own.order.filled_base);
      assert.ok(avg2 < 1100n, `prices itself: ${avg2}`);

      // the admin lowers the minimum to 50 dollars: it follows the DEX again
      resetOracle();
      await resetPool({ autoMode: true, minDexLiquidityUsd: 50, spreadBps: 0 });
      const low = await order(u, { side: 'buy', type: 'market', baseQty: 100n * PAISA });
      assert.ok((BigInt(low.order.filled_quote) * PAISA) / BigInt(low.order.filled_base) >= 1990n);
    } finally {
      setHousePriceProvider(null);
      setDexLiquidityFn(null);
    }
    await healthy();
  });

  test('money moved in or out resets the depth at the same price', async () => {
    await resetPool({});
    const p0 = await loadPool(db, M);
    const price0 = spotPrice(p0!, 9);
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      await resyncOwnedPools(c, OWNER);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    const p1 = await loadPool(db, M);
    const diff = spotPrice(p1!, 9) - price0;
    assert.ok(diff >= -1n && diff <= 1n, `price kept: ${price0} -> ${spotPrice(p1!, 9)}`);
    assert.ok(p1!.x <= (await getBalance(projectAcct('PAISA'), db)), 'depth not more than the real tokens');
  });

  test('a buy by amount that fills under the minimum can always be sold back in full', async () => {
    await resetPool({});
    const m = await db.query<{ min: string; step: string }>(`SELECT min_order_base::text AS min, qty_step::text AS step FROM markets WHERE symbol = $1`, [M]);
    await db.query(`UPDATE markets SET min_order_base = $2 WHERE symbol = $1`, [M, (2000n * PAISA).toString()]);
    try {
      const u = fresh();
      await fundAccount(userAccount(u, 'USDT'), 'USDT', 1n * USDT);
      const buy = await order(u, { side: 'buy', type: 'market', quoteBudget: 1n * USDT });
      const got = await getBalance(userAccount(u, 'PAISA'), db);
      assert.ok(got > 0n && got < 2000n * PAISA, `bought ${got}`);
      assert.equal(buy.order.status === 'cancelled' || buy.order.status === 'filled', true);
      const step = BigInt(m.rows[0].step);
      const all = got - (got % step);
      // part of it is still refused (below the minimum), all of it is accepted
      await assert.rejects(order(u, { side: 'sell', type: 'market', baseQty: all - step }), /below the market minimum/);
      const sell = await order(u, { side: 'sell', type: 'market', baseQty: all });
      assert.equal(sell.order.status, 'filled');
      assert.equal(await getBalance(userAccount(u, 'PAISA'), db), got - all);
    } finally {
      await db.query(`UPDATE markets SET min_order_base = $2 WHERE symbol = $1`, [M, m.rows[0].min]);
    }
    await healthy();
  });

  test('reservesForInventory takes the smaller side and keeps the price', () => {
    const p = { x: 10_000_000n * PAISA, y: 10_000n * USDT }; // 0.001
    const r = reservesForInventory(p, 1_000_000n * PAISA, 100n * USDT, 9)!;
    assert.equal(r.x, 100_000n * PAISA); // 100 USDT buys 100k PAISA at 0.001
    assert.equal(spotPrice(r, 9), 1000n);
    assert.equal(reservesForInventory(p, 0n, 0n, 9), null);
    const onlyBase = reservesForInventory(p, 5n * PAISA, 0n, 9)!;
    assert.equal(onlyBase.x, 5n * PAISA);
  });
});
