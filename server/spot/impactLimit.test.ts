/**
 * Price impact limit of market orders: the admin's limit per market, the user's own limit below it, and a
 * project's second pair (KAFN/GRAM through KAFN/USDT and GRAM/USDT).
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:impact
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import pg from 'pg';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { createMarket, getPoolAdmin, setPool, updateMarket } from './admin.ts';
import { ammAccount, displayPool, loadPool, spotPrice } from './amm.ts';
import { getMarket, placeOrder, previewOrder, spotHealth, SpotError, type PlaceOrderInput } from './engine.ts';
import { setPoolAlertSink } from './poolAlerts.ts';
import type { AccountRef } from '../ledger/ledger.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const db = new pg.Pool({ connectionString: url, max: 10 });
const PAISA = 1_000_000_000n;
const GRAM = 1_000_000_000n;
const USDT = 1_000_000n;
const PRIM = 'PAISA/USDT';
const BRIDGE = 'GRAM/USDT';
const ROUTED = 'PAISA/GRAM';
const ADMIN = 'admin-1';

async function give(account: AccountRef, asset: string, amount: bigint) {
  await postTransaction(
    { idempotencyKey: `t:${crypto.randomUUID()}`, type: 'deposit', createdBy: 'test', legs: [{ account: SYSTEM.deposits(asset), amount: -amount }, { account, amount }] },
    db,
  );
}
const user = async (asset: string, amount: bigint) => {
  const id = `u-${crypto.randomUUID().slice(0, 8)}`;
  await give(userAccount(id, asset), asset, amount);
  return id;
};
const order = (uid: string, market: string, o: Omit<PlaceOrderInput, 'owner' | 'market'>) =>
  placeOrder({ market, ...o, owner: { type: 'user', id: uid } }, db);
const rejects = (p: Promise<unknown>, status: number, re: RegExp) =>
  assert.rejects(p, (e: unknown) => e instanceof SpotError && e.status === status && re.test(e.message));
const price = async (m: string) => Number(spotPrice((await displayPool(db, m))!, 9));
/** how far the price moved, in % */
const moved = async (m: string, before: number) => Math.abs((await price(m)) / before - 1) * 100;

before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(db, () => {});
  await db.query(`UPDATE markets SET status = 'active' WHERE symbol IN ($1, $2)`, [PRIM, BRIDGE]);
  await setPool(PRIM, { enabled: true, baseReserve: '10000', quoteReserve: '10', priceMode: 'curve' }, ADMIN, db);
  await setPool(BRIDGE, { enabled: true, baseReserve: '1000', quoteReserve: '700', priceMode: 'curve' }, ADMIN, db);
  await createMarket({ base: 'PAISA', quote: 'GRAM', priceTick: '0.0000001', qtyStep: '1', minOrder: '1' }, ADMIN, db);
  await db.query(`UPDATE markets SET status = 'active' WHERE symbol = $1`, [ROUTED]);
  await db.query(`UPDATE markets SET min_order_base = $2, qty_step = $2, min_notional = 0 WHERE symbol = $1`, [PRIM, PAISA.toString()]);
  await db.query(
    `INSERT INTO amm_pools (market, enabled, base_reserve, quote_reserve, daily_sell_cap_quote, price_mode, updated_by, route_market, bridge_market)
     VALUES ($1, true, 1, 1, 0, 'curve', 'test', $2, $3)`,
    [ROUTED, PRIM, BRIDGE],
  );
  await give(ammAccount(PRIM, 'PAISA'), 'PAISA', 1_000_000n * PAISA);
  await give(ammAccount(PRIM, 'USDT'), 'USDT', 10_000n * USDT);
  await give(ammAccount(BRIDGE, 'GRAM'), 'GRAM', 10_000n * GRAM);
  await give(ammAccount(BRIDGE, 'USDT'), 'USDT', 10_000n * USDT);
  setPoolAlertSink(() => {});
});
beforeEach(async () => {
  await setPool(PRIM, { enabled: true, baseReserve: '10000', quoteReserve: '10', dailySellCap: '100000', priceMode: 'curve' }, ADMIN, db);
  await setPool(BRIDGE, { enabled: true, baseReserve: '1000', quoteReserve: '700', dailySellCap: '100000', priceMode: 'curve', spreadBps: 0 }, ADMIN, db);
  await updateMarket(PRIM, { maxImpactBps: 1000 }, ADMIN, db);
});
after(async () => {
  setPoolAlertSink(null);
  await db.end();
});

// PAISA/USDT prices here are about 1000 units, so one unit is 0.1%
describe('price impact limit', () => {
  test('starts at 10% and the admin changes it per market', async () => {
    assert.equal((await getMarket(PRIM, db))!.max_impact_bps, 1000);
    const u = await user('PAISA', 50_000n * PAISA);
    let p = await price(PRIM);
    const a = await order(u, PRIM, { side: 'sell', type: 'market', baseQty: 20_000n * PAISA });
    assert.equal(a.order.cancel_reason, 'band');
    assert.ok(Math.abs((await moved(PRIM, p)) - 10) < 0.05);

    await updateMarket(PRIM, { maxImpactBps: 3000 }, ADMIN, db);
    assert.equal((await getPoolAdmin(PRIM, db)).maxImpactBps, 3000);
    p = await price(PRIM);
    const b = await order(u, PRIM, { side: 'sell', type: 'market', baseQty: 20_000n * PAISA });
    assert.ok(Math.abs((await moved(PRIM, p)) - 30) < 0.05);
    assert.ok(BigInt(b.order.filled_base) > BigInt(a.order.filled_base) * 3n);
    // the other markets keep their own
    assert.equal((await getMarket(BRIDGE, db))!.max_impact_bps, 1000);
  });

  test("a user's own limit works below the market's, never above it", async () => {
    const u = await user('USDT', 1_000n * USDT);
    let p = await price(PRIM);
    const pv = await previewOrder({ market: PRIM, side: 'buy', type: 'market', quoteBudget: 100n * USDT, maxImpactBps: 200 }, db);
    assert.equal(pv.maxImpactBps, 200);
    const a = await order(u, PRIM, { side: 'buy', type: 'market', quoteBudget: 100n * USDT, maxImpactBps: 200 });
    assert.equal(a.order.cancel_reason, 'band');
    assert.equal(pv.base, a.order.filled_base);
    assert.ok(Math.abs((await moved(PRIM, p)) - 2) < 0.15);

    p = await price(PRIM);
    await order(u, PRIM, { side: 'buy', type: 'market', quoteBudget: 100n * USDT, maxImpactBps: 5000 });
    assert.ok((await moved(PRIM, p)) <= 10.01);
  });

  test('a limit too tight for one lot says so instead of "no liquidity"', async () => {
    await setPool(PRIM, { baseReserve: '100', quoteReserve: '0.1' }, ADMIN, db);
    const u = await user('PAISA', 100n * PAISA);
    const r = await order(u, PRIM, { side: 'sell', type: 'market', baseQty: 10n * PAISA, maxImpactBps: 10 });
    assert.equal(r.order.filled_base, '0');
    assert.equal(r.order.cancel_reason, 'band');
    assert.equal(await getBalance(userAccount(u, 'PAISA'), db), 100n * PAISA);
  });

  test('bad limits are refused', async () => {
    const u = await user('USDT', 10n * USDT);
    for (const v of [0, 9, 9001, 1.5, NaN]) {
      await rejects(order(u, PRIM, { side: 'buy', type: 'market', quoteBudget: USDT, maxImpactBps: v }), 400, /maxImpactBps/);
      await rejects(updateMarket(PRIM, { maxImpactBps: v }, ADMIN, db), 400, /price impact limit/);
    }
  });

  test('a wide limit does not ask a buyer by quantity for the worst-case price', async () => {
    await updateMarket(PRIM, { maxImpactBps: 5000 }, ADMIN, db);
    // 1000 PAISA cost ~1.112 USDT; the worst case of a 50% limit would lock 1.5 USDT
    const u = await user('USDT', 1_200_000n);
    const r = await order(u, PRIM, { side: 'buy', type: 'market', baseQty: 1_000n * PAISA });
    assert.equal(r.order.status, 'filled');
    assert.equal(await getBalance(userAccount(u, 'USDT'), db), 1_200_000n - BigInt(r.order.filled_quote));
    // not enough for all of it: refused as a whole, nothing moves
    await rejects(order(u, PRIM, { side: 'buy', type: 'market', baseQty: 1_000n * PAISA }), 400, /Insufficient balance/);
    assert.equal(await getBalance(userAccount(u, 'USDT'), db), 1_200_000n - BigInt(r.order.filled_quote));
  });

  test("the second pair uses the project market's limit, counting both pools", async () => {
    // a small bridge: it moves about as much as the project pool
    await setPool(BRIDGE, { baseReserve: '20', quoteReserve: '14' }, ADMIN, db);
    await updateMarket(PRIM, { maxImpactBps: 2000 }, ADMIN, db);
    const m = await getMarket(ROUTED, db);
    assert.equal(m!.max_impact_bps, 2000);
    assert.equal(m!.impact_market, PRIM);
    await rejects(updateMarket(ROUTED, { maxImpactBps: 500 }, ADMIN, db), 409, /PAISA\/USDT/);

    const seller = await user('PAISA', 50_000n * PAISA);
    let p = await price(ROUTED);
    const s = await order(seller, ROUTED, { side: 'sell', type: 'market', baseQty: 50_000n * PAISA });
    assert.equal(s.order.cancel_reason, 'band');
    assert.ok(Math.abs((await moved(ROUTED, p)) - 20) < 0.1, `moved ${await moved(ROUTED, p)}%`);
    // the price really is both pools together
    const [a, b] = [(await loadPool(db, PRIM))!, (await loadPool(db, BRIDGE))!];
    const real = Number(spotPrice(a, 9)) / Number(spotPrice(b, 9));
    assert.ok(Math.abs((await price(ROUTED)) / 1e9 / real - 1) < 0.001);

    const buyer = await user('GRAM', 1_000n * GRAM);
    p = await price(ROUTED);
    await order(buyer, ROUTED, { side: 'buy', type: 'market', quoteBudget: 1_000n * GRAM, maxImpactBps: 500 });
    assert.ok(Math.abs((await moved(ROUTED, p)) - 5) < 0.1, `moved ${await moved(ROUTED, p)}%`);
  });

  test('the books stay balanced', async () => {
    const r = await reconcile(db);
    assert.deepEqual(r.unbalancedAssets, []);
    assert.deepEqual(r.driftedAccounts, []);
    assert.deepEqual((await spotHealth(db)).lockDrift, []);
  });
});
