/**
 * Markets with more price decimals than the quote token (very cheap tokens), and raising them later.
 * Needs an EMPTY throwaway PostgreSQL database:
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:pricedec
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { Address } from '@ton/core';
import pg from 'pg';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { autoPrecision, createAsset, createMarket, setPriceFeed, updateMarket } from './admin.ts';
import { fitLot, fitTick } from '../../src/lib/units.ts';
import { livePrice } from './oracle.ts';
import { runnerOutdated } from './marketMaker.ts';
import { getMarket, placeOrder, spotHealth, SpotError, type MarketRow } from './engine.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 10 });
const ONE = 1_000_000_000n; // 9-decimal token
const USDT = 1_000_000n;
const jetton = () => new Address(0, crypto.randomBytes(32)).toString();

async function fund(uid: string, asset: string, amount: bigint) {
  await postTransaction(
    {
      idempotencyKey: `t:${crypto.randomUUID()}`,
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

async function healthy() {
  const r = await reconcile(pool);
  assert.deepEqual(r.unbalancedAssets, []);
  assert.deepEqual(r.driftedAccounts, []);
  const s = await spotHealth(pool);
  assert.deepEqual(s.lockDrift, []);
  assert.deepEqual(s.crossedBooks, []);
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
  await createAsset({ code: 'TINY', name: 'Tiny', decimals: 9, contractAddress: jetton() }, 'admin', pool);
  await createAsset({ code: 'OLDT', name: 'Old', decimals: 9, contractAddress: jetton() }, 'admin', pool);
  await createAsset({ code: 'CRSE', name: 'Coarse', decimals: 9, contractAddress: jetton() }, 'admin', pool);
  await createAsset({ code: 'FIXM', name: 'Fix me', decimals: 9, contractAddress: jetton() }, 'admin', pool);
  await createAsset({ code: 'AUTO', name: 'Auto', decimals: 9, contractAddress: jetton() }, 'admin', pool);
  await createAsset({ code: 'LOTT', name: 'Lots', decimals: 9, contractAddress: jetton() }, 'admin', pool);
  await createAsset({ code: 'FINE', name: 'Fine', decimals: 9, contractAddress: jetton() }, 'admin', pool);
});
after(async () => {
  await pool.end();
});

describe('price decimals', () => {
  test('existing markets keep the quote decimals', async () => {
    const m = (await getMarket('PAISA/USDT', pool)) as MarketRow;
    assert.equal(m.price_decimals, 6);
    assert.equal(m.price_base_decimals, m.base_decimals);
  });

  test('a $0.00000099 token trades at its exact price on a 12-decimal USDT market', async () => {
    await rejects(
      createMarket({ base: 'TINY', quote: 'USDT', priceDecimals: 5, priceTick: '0.00001', qtyStep: '1000', minOrder: '1000000' }, 'admin', pool),
      400,
      /priceDecimals/,
    );
    await rejects(
      createMarket({ base: 'TINY', quote: 'USDT', priceDecimals: 12, priceTick: '0.0000000001', qtyStep: '1000', minOrder: '1000000' }, 'admin', pool),
      400,
      /too small/,
    );
    await createMarket({ base: 'TINY', quote: 'USDT', priceDecimals: 12, priceTick: '0.0000000001', qtyStep: '100000', minOrder: '1000000' }, 'admin', pool);
    await updateMarket('TINY/USDT', { status: 'active' }, 'admin', pool);
    const m = (await getMarket('TINY/USDT', pool)) as MarketRow;
    assert.equal(m.price_decimals, 12);
    assert.equal(m.price_tick, '100');
    await fund('seller', 'TINY', 2_000_000n * ONE);
    await fund('buyer', 'USDT', 10n * USDT);
    const price = 990_000n; // 0.00000099 USDT in 10^-12 units
    await placeOrder({ owner: { type: 'user', id: 'seller' }, market: 'TINY/USDT', side: 'sell', type: 'limit', price, baseQty: 1_000_000n * ONE }, pool);
    await rejects(
      placeOrder({ owner: { type: 'user', id: 'seller' }, market: 'TINY/USDT', side: 'sell', type: 'limit', price: price + 1n, baseQty: 1_000_000n * ONE }, pool),
      400,
    );
    const r = await placeOrder({ owner: { type: 'user', id: 'buyer' }, market: 'TINY/USDT', side: 'buy', type: 'limit', price, baseQty: 1_000_000n * ONE }, pool);
    assert.equal(r.trades.length, 1);
    assert.equal(r.trades[0].price, '990000');
    // 1,000,000 TINY x 0.00000099 = 0.99 USDT
    assert.equal(r.trades[0].quote_amount, '990000');
    assert.equal(await getBalance(userAccount('buyer', 'USDT'), pool), 10n * USDT - 990_000n);
    await healthy();
  });

  test('tick: finer any time, coarser only without open orders', async () => {
    await placeOrder({ owner: { type: 'user', id: 'seller' }, market: 'TINY/USDT', side: 'sell', type: 'limit', price: 1_200_000n, baseQty: 1_000_000n * ONE }, pool);
    await updateMarket('TINY/USDT', { priceTick: '0.00000000001' }, 'admin', pool);
    assert.equal(((await getMarket('TINY/USDT', pool)) as MarketRow).price_tick, '10');
    await rejects(updateMarket('TINY/USDT', { priceTick: '0.000000001' }, 'admin', pool), 409, /open orders/);
    await updateMarket('TINY/USDT', { status: 'halted' }, 'admin', pool);
    await updateMarket('TINY/USDT', { priceTick: '0.000000001' }, 'admin', pool);
    assert.equal(((await getMarket('TINY/USDT', pool)) as MarketRow).price_tick, '1000');
    await healthy();
  });

  test('raising price decimals of a 6-decimal market rescales its prices and history', async () => {
    await createMarket({ base: 'OLDT', quote: 'USDT', priceTick: '0.000001', qtyStep: '100000', minOrder: '1000000' }, 'admin', pool);
    await updateMarket('OLDT/USDT', { status: 'active' }, 'admin', pool);
    await fund('s2', 'OLDT', 3_000_000n * ONE);
    await fund('b2', 'USDT', 10n * USDT);
    await placeOrder({ owner: { type: 'user', id: 's2' }, market: 'OLDT/USDT', side: 'sell', type: 'limit', price: 1n, baseQty: 1_000_000n * ONE }, pool);
    await placeOrder({ owner: { type: 'user', id: 'b2' }, market: 'OLDT/USDT', side: 'buy', type: 'market', baseQty: 1_000_000n * ONE }, pool);
    await placeOrder({ owner: { type: 'user', id: 's2' }, market: 'OLDT/USDT', side: 'sell', type: 'limit', price: 2n, baseQty: 1_000_000n * ONE }, pool);
    await rejects(updateMarket('OLDT/USDT', { priceDecimals: 12 }, 'admin', pool), 409, /Halt/);
    await updateMarket('OLDT/USDT', { status: 'halted' }, 'admin', pool);
    await rejects(updateMarket('OLDT/USDT', { priceDecimals: 4 }, 'admin', pool), 400);
    await updateMarket('OLDT/USDT', { priceDecimals: 12, priceTick: '0.0000000001' }, 'admin', pool);
    const m = (await getMarket('OLDT/USDT', pool)) as MarketRow;
    assert.equal(m.price_decimals, 12);
    assert.equal(m.price_tick, '100');
    const t = await pool.query(`SELECT price::text, quote_amount::text FROM trades WHERE market = 'OLDT/USDT'`);
    assert.deepEqual(t.rows, [{ price: '1000000', quote_amount: '1000000' }]);
    const o = await pool.query(`SELECT price::text FROM orders WHERE market = 'OLDT/USDT' AND type = 'limit' ORDER BY id`);
    assert.deepEqual(o.rows.map((x) => x.price), ['1000000', '2000000']);
    // outside that one rescale, trades stay append-only
    await assert.rejects(pool.query(`UPDATE trades SET price = price + 1 WHERE market = 'OLDT/USDT'`), /append-only/);
    await assert.rejects(pool.query(`DELETE FROM trades WHERE market = 'OLDT/USDT'`), /append-only/);
    // trading at the new scale
    await updateMarket('OLDT/USDT', { status: 'active' }, 'admin', pool);
    await placeOrder({ owner: { type: 'user', id: 's2' }, market: 'OLDT/USDT', side: 'sell', type: 'limit', price: 1_500_000n, baseQty: 1_000_000n * ONE }, pool);
    const r = await placeOrder({ owner: { type: 'user', id: 'b2' }, market: 'OLDT/USDT', side: 'buy', type: 'market', baseQty: 1_000_000n * ONE }, pool);
    assert.equal(r.trades[0].quote_amount, '1500000');
    await healthy();
  });
  test('the lot size changes only while halted, and a bigger lot allows a finer tick (the ANTS case)', async () => {
    // like production ANTS/USDT: 1-token lots, 6 price decimals
    await createMarket({ base: 'LOTT', quote: 'USDT', priceTick: '0.000001', qtyStep: '1', minOrder: '100' }, 'admin', pool);
    await updateMarket('LOTT/USDT', { status: 'active' }, 'admin', pool);
    await rejects(updateMarket('LOTT/USDT', { qtyStep: '1000' }, 'admin', pool), 409, /Halt/);
    await updateMarket('LOTT/USDT', { status: 'halted' }, 'admin', pool);
    await updateMarket('LOTT/USDT', { priceDecimals: 12 }, 'admin', pool);
    // 1 token x 0.0000000001 is worth less than one USDT unit
    await rejects(updateMarket('LOTT/USDT', { priceTick: '0.0000000001' }, 'admin', pool), 400, /too small/);
    await rejects(updateMarket('LOTT/USDT', { qtyStep: '1000' }, 'admin', pool), 400, /minOrder/);
    await updateMarket('LOTT/USDT', { qtyStep: '10000', minOrder: '100000', priceTick: '0.0000000001' }, 'admin', pool);
    const m = (await getMarket('LOTT/USDT', pool)) as MarketRow;
    assert.equal(m.qty_step, (10_000n * ONE).toString());
    assert.equal(m.min_order_base, (100_000n * ONE).toString());
    assert.equal(m.price_tick, '100');
  });

  test('a finer lot may be set while trading, so the minimum can go below the old lot', async () => {
    await createMarket({ base: 'FINE', quote: 'USDT', priceTick: '0.01', qtyStep: '1', minOrder: '1' }, 'admin', pool);
    await updateMarket('FINE/USDT', { status: 'active' }, 'admin', pool);
    await rejects(updateMarket('FINE/USDT', { minOrder: '0.001' }, 'admin', pool), 400, /multiple of the lot/);
    await rejects(updateMarket('FINE/USDT', { qtyStep: '0.3', minOrder: '0.3' }, 'admin', pool), 409, /Halt/);
    // the edit form sends these together: lot fitted to the minimum, tick fitted to the lot
    const lot = fitLot(ONE / 1000n, ONE);
    assert.equal(lot, ONE / 1000n);
    assert.equal(fitLot(ONE * 5n, ONE), ONE);
    assert.equal(fitLot((ONE * 12n) / 1000n, ONE), ONE / 1000n);
    assert.equal(fitTick(10_000n, lot, 9), 10_000n);
    assert.equal(fitTick(10n, ONE / 100_000n, 9), 100_000n);
    await updateMarket('FINE/USDT', { qtyStep: '0.001', minOrder: '0.001', maxOrder: '0', minNotional: '0.1' }, 'admin', pool);
    const m = (await getMarket('FINE/USDT', pool)) as MarketRow;
    assert.deepEqual([m.qty_step, m.min_order_base, m.status], [lot.toString(), lot.toString(), 'active']);
  });

  test('a tick finer than the quote token sets the price decimals by itself', async () => {
    await createMarket({ base: 'AUTO', quote: 'USDT', priceTick: '0.0000000001', qtyStep: '100000', minOrder: '1000000' }, 'admin', pool);
    const m = (await getMarket('AUTO/USDT', pool)) as MarketRow;
    assert.equal(m.price_decimals, 10);
    assert.equal(m.price_tick, '1');
  });

  test('a market whose live price is only 1 price unit cannot be activated (the ANTS/USDT bug)', async () => {
    await createMarket({ base: 'CRSE', quote: 'USDT', priceTick: '0.000001', qtyStep: '1', minOrder: '100' }, 'admin', pool);
    await setPriceFeed('CRSE/USDT', { source: 'manual', manualPrice: '0.000001' }, 'admin', pool);
    await rejects(updateMarket('CRSE/USDT', { status: 'active' }, 'admin', pool), 409, /Raise the price decimals/);
    await updateMarket('CRSE/USDT', { priceDecimals: 12 }, 'admin', pool);
    await updateMarket('CRSE/USDT', { qtyStep: '10000', minOrder: '100000', priceTick: '0.0000000001' }, 'admin', pool);
    await updateMarket('CRSE/USDT', { status: 'active' }, 'admin', pool);
    assert.equal(((await getMarket('CRSE/USDT', pool)) as MarketRow).status, 'active');
  });

  test('auto-fix sets decimals, tick, lot and minimum from the live price; other processes see the new scale', async () => {
    await createMarket({ base: 'FIXM', quote: 'USDT', priceTick: '0.000001', qtyStep: '1', minOrder: '100' }, 'admin', pool);
    await setPriceFeed('FIXM/USDT', { source: 'manual', manualPrice: '0.000001' }, 'admin', pool);
    assert.equal((await livePrice('FIXM/USDT', pool))?.price, 1n);
    // too coarse to open; auto-fix is the way out
    await rejects(updateMarket('FIXM/USDT', { status: 'active' }, 'admin', pool), 409, /price decimals/);
    const r = await autoPrecision('FIXM/USDT', 'admin', pool, async () => 1);
    assert.deepEqual(r, { symbol: 'FIXM/USDT', priceDecimals: 9, priceTick: '0.000000001', qtyStep: '10000', minOrder: '1000000' });
    const m = (await getMarket('FIXM/USDT', pool)) as MarketRow;
    assert.equal(m.price_decimals, 9);
    assert.equal((await livePrice('FIXM/USDT', pool))?.price, 1000n);
    await updateMarket('FIXM/USDT', { status: 'active' }, 'admin', pool);
    await rejects(autoPrecision('FIXM/USDT', 'admin', pool, async () => 1), 409, /Halt/);
    // a scale change made by another server instance (no local cache reset) is picked up at once
    await pool.query(`UPDATE markets SET price_decimals = 12 WHERE symbol = 'FIXM/USDT'`);
    await pool.query(`UPDATE market_price_feeds SET manual_price = manual_price * 1000 WHERE market = 'FIXM/USDT'`);
    assert.equal((await livePrice('FIXM/USDT', pool))?.price, 1_000_000n);
  });

  test('a bot runner from before price decimals is recognised as outdated', () => {
    assert.equal(runnerOutdated('8ed2ff6'), true);
    assert.equal(runnerOutdated(null), true);
    assert.equal(runnerOutdated('8ed2ff6|p1'), true);
    assert.equal(runnerOutdated('63f477d|p2', 2), false);
    assert.equal(runnerOutdated('63f477d|p2'), true); // does not know linked prices
    assert.equal(runnerOutdated('63f477d|p3'), false);
  });
});
