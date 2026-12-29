/**
 * Routed pools (stage 4 of the listing plan): a project's second pair (PAISA/GRAM) trades from the project's
 * own pool (PAISA/USDT) through the exchange's GRAM/USDT pool, both legs in one transaction (all or nothing).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount, type AccountRef } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { createMarket, setPool } from './admin.ts';
import { ammAccount, loadPool, spotPrice } from './amm.ts';
import { placeOrder, previewOrder, routedHousePools, setHousePriceProvider, shownPool, spotHealth, type PlaceOrderInput } from './engine.ts';
import { setPoolAlertSink } from './poolAlerts.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const db = new pg.Pool({ connectionString: url, max: 20 });
const PAISA = 1_000_000_000n;
const GRAM = 1_000_000_000n;
const USDT = 1_000_000n;
const PRIM = 'PAISA/USDT';
const BRIDGE = 'GRAM/USDT';
const M = 'PAISA/GRAM';
const OWNER = 'pl:routedproject';
const ADMIN = 'admin-1';

const proj = (asset: string) => ammAccount(PRIM, asset, OWNER);
const bridge = (asset: string) => ammAccount(BRIDGE, asset);
async function move(account: AccountRef, asset: string, amount: bigint) {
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
/** sets an account to exactly `amount` */
async function setTo(account: AccountRef, asset: string, amount: bigint) {
  const d = amount - (await getBalance(account, db));
  if (d !== 0n) await move(account, asset, d);
}
const fresh = () => `u-${crypto.randomUUID().slice(0, 8)}`;
const order = (uid: string, o: Omit<PlaceOrderInput, 'owner' | 'market'>) => placeOrder({ market: M, ...o, owner: { type: 'user', id: uid } }, db);
const bal = (a: AccountRef) => getBalance(a, db);

async function healthy() {
  const r = await reconcile(db);
  assert.deepEqual(r.unbalancedAssets, []);
  assert.deepEqual(r.driftedAccounts, []);
  assert.deepEqual((await spotHealth(db)).lockDrift, []);
}

/** project pool 0.001 USDT per PAISA, bridge 0.7 USDT per GRAM, both funded */
async function reset() {
  await db.query('DELETE FROM amm_daily_payout');
  await setPool(PRIM, { enabled: true, baseReserve: '10000000', quoteReserve: '10000', dailySellCap: '0', priceMode: 'curve', autoMode: false, maxTradeBps: 0, dailyCapBps: 0, guardAction: 'stop' }, ADMIN, db);
  await setPool(BRIDGE, { enabled: true, baseReserve: '1000000', quoteReserve: '700000', dailySellCap: '1000', priceMode: 'curve', spreadBps: 0 }, ADMIN, db);
  await db.query(`UPDATE amm_pools SET enabled = true, updated_by = 'test' WHERE market = $1`, [M]);
  await setTo(proj('PAISA'), 'PAISA', 1_000_000n * PAISA);
  await setTo(proj('USDT'), 'USDT', 1_000n * USDT);
  await setTo(bridge('GRAM'), 'GRAM', 10_000n * GRAM);
  await setTo(bridge('USDT'), 'USDT', 5_000n * USDT);
}

before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(db, () => {});
  await db.query(`UPDATE markets SET status = 'active' WHERE symbol IN ($1, $2)`, [PRIM, BRIDGE]);
  await setPool(PRIM, { enabled: true, baseReserve: '10000000', quoteReserve: '10000', priceMode: 'curve' }, ADMIN, db);
  await db.query(`UPDATE amm_pools SET owner_id = $2, updated_by = 'test' WHERE market = $1`, [PRIM, OWNER]);
  await createMarket({ base: 'PAISA', quote: 'GRAM', priceTick: '0.0000001', qtyStep: '1', minOrder: '1' }, ADMIN, db);
  await db.query(`UPDATE markets SET status = 'active' WHERE symbol = $1`, [M]);
  // what addProjectMarket creates for a project with its own pool
  await db.query(
    `INSERT INTO amm_pools (market, enabled, base_reserve, quote_reserve, daily_sell_cap_quote, price_mode, updated_by, owner_id, auto_mode, route_market, bridge_market)
     VALUES ($1, true, 1, 1, 0, 'curve', 'test', $2, false, $3, $4)`,
    [M, OWNER, PRIM, BRIDGE],
  );
  setPoolAlertSink(() => {});
});
after(async () => {
  setPoolAlertSink(null);
  setHousePriceProvider(null);
  await db.end();
});

describe('routed pool (second pair from the same project pool)', () => {
  test('a GRAM buy: GRAM goes to the GRAM/USDT pool, its USDT buys from the project pool', async () => {
    await reset();
    const u = fresh();
    await move(userAccount(u, 'GRAM'), 'GRAM', 100n * GRAM);
    const before = { pp: await bal(proj('PAISA')), pu: await bal(proj('USDT')), bg: await bal(bridge('GRAM')), bu: await bal(bridge('USDT')) };
    const r = await order(u, { side: 'buy', type: 'market', baseQty: 10_000n * PAISA });
    assert.equal(r.order.status, 'filled');
    const q = BigInt(r.order.filled_quote);
    const usdIn = (await bal(proj('USDT'))) - before.pu;
    // ~10 USDT of PAISA, ~14.3 GRAM
    assert.equal(before.pp - (await bal(proj('PAISA'))), 10_000n * PAISA);
    assert.ok(usdIn > 10n * USDT && usdIn < 10_020_000n, `usd ${usdIn}`);
    assert.equal(before.bu - (await bal(bridge('USDT'))), usdIn);
    assert.equal((await bal(bridge('GRAM'))) - before.bg, q);
    assert.ok(q > 14n * GRAM && q < 15n * GRAM, `gram ${q}`);
    assert.equal(await bal(userAccount(u, 'GRAM')), 100n * GRAM - q);
    assert.equal(await bal(userAccount(u, 'PAISA')), 10_000n * PAISA - BigInt(r.order.fee_paid));
    // both pools moved
    const p = await loadPool(db, PRIM);
    const b = await loadPool(db, BRIDGE);
    assert.ok(spotPrice(p!, 9) > 1000n);
    assert.ok(spotPrice(b!, 9) < 700_000n);
    await healthy();
  });

  test('a sell pays GRAM from the GRAM/USDT pool with USDT from the project pool', async () => {
    await reset();
    const u = fresh();
    await move(userAccount(u, 'PAISA'), 'PAISA', 5_000n * PAISA);
    const pu = await bal(proj('USDT'));
    const bg = await bal(bridge('GRAM'));
    const r = await order(u, { side: 'sell', type: 'market', baseQty: 5_000n * PAISA });
    assert.equal(r.order.status, 'filled');
    const g = BigInt(r.order.filled_quote);
    const usdOut = pu - (await bal(proj('USDT')));
    assert.ok(usdOut > 4n * USDT && usdOut < 5n * USDT, `usd ${usdOut}`);
    assert.equal(bg - (await bal(bridge('GRAM'))), g);
    assert.equal(await bal(userAccount(u, 'GRAM')), g - BigInt(r.order.fee_paid));
    assert.equal(await bal(userAccount(u, 'PAISA')), 0n);
    await healthy();
  });

  test('all or nothing: no fill when either pool lacks the money', async () => {
    await reset();
    const u = fresh();
    await move(userAccount(u, 'GRAM'), 'GRAM', 100n * GRAM);
    await move(userAccount(u, 'PAISA'), 'PAISA', 5_000n * PAISA);
    const snap = async () => [await bal(proj('PAISA')), await bal(proj('USDT')), await bal(bridge('GRAM')), await bal(bridge('USDT'))].join();

    // the GRAM/USDT pool has no USDT to pay the project pool: the buy does not happen at all
    await setTo(bridge('USDT'), 'USDT', 0n);
    let s = await snap();
    const buy = await order(u, { side: 'buy', type: 'market', baseQty: 10_000n * PAISA });
    assert.equal(buy.order.filled_base, '0');
    assert.equal(await snap(), s);
    assert.equal(await bal(userAccount(u, 'GRAM')), 100n * GRAM);

    // the GRAM/USDT pool has no GRAM to pay the seller: the sell does not happen at all
    await setTo(bridge('USDT'), 'USDT', 5_000n * USDT);
    await setTo(bridge('GRAM'), 'GRAM', 0n);
    s = await snap();
    const sell = await order(u, { side: 'sell', type: 'market', baseQty: 5_000n * PAISA });
    assert.equal(sell.order.filled_base, '0');
    assert.equal(await snap(), s);

    // only part of the money: fills only what both pools can pay
    await setTo(bridge('USDT'), 'USDT', 3n * USDT);
    const part = await order(u, { side: 'buy', type: 'market', baseQty: 10_000n * PAISA });
    assert.equal(part.order.cancel_reason, 'pool_empty');
    assert.ok(BigInt(part.order.filled_base) > 0n && BigInt(part.order.filled_base) < 3_100n * PAISA);
    assert.ok((await bal(bridge('USDT'))) >= 0n);

    // the project pool switched off: its second pair stops too
    await reset();
    await db.query(`UPDATE amm_pools SET enabled = false, updated_by = 'test' WHERE market = $1`, [PRIM]);
    const off = await order(u, { side: 'buy', type: 'market', baseQty: 1_000n * PAISA }).catch((e) => e);
    assert.ok(off instanceof Error || off.order.filled_base === '0');
    await healthy();
  });

  test('a buy by GRAM budget, a limit order, and the preview match the real order', async () => {
    await reset();
    const u = fresh();
    await move(userAccount(u, 'GRAM'), 'GRAM', 50n * GRAM);
    const pv = await previewOrder({ market: M, side: 'buy', type: 'market', quoteBudget: 7n * GRAM }, db);
    const r = await order(u, { side: 'buy', type: 'market', quoteBudget: 7n * GRAM });
    assert.equal(pv.base, r.order.filled_base);
    assert.equal(pv.quote, r.order.filled_quote);
    assert.ok(BigInt(r.order.filled_quote) <= 7n * GRAM);
    // ~7 GRAM = ~4.9 USDT = ~4,900 PAISA
    assert.ok(BigInt(r.order.filled_base) > 4_800n * PAISA && BigInt(r.order.filled_base) < 4_900n * PAISA);

    // a limit buy below the routed price does not trade
    const shown = await shownPool(db, M);
    const price = spotPrice(shown!, 9); // PAISA/GRAM: 9 price decimals, tick 100
    const tick = (v: bigint) => v - (v % 100n);
    const low = await order(u, { side: 'buy', type: 'limit', tif: 'IOC', price: tick(price / 2n), baseQty: 100n * PAISA });
    assert.equal(low.order.filled_base, '0');
    const ok = await order(u, { side: 'buy', type: 'limit', tif: 'IOC', price: tick((price * 11n) / 10n), baseQty: 100n * PAISA });
    assert.equal(ok.order.status, 'filled');
    assert.ok((BigInt(ok.order.filled_quote) * 10n ** 9n) / (100n * PAISA) <= (price * 11n) / 10n);
    await healthy();
  });

  test('the shown price is the project price over the GRAM price', async () => {
    await reset();
    const shown = await shownPool(db, M);
    // 0.001 USDT / 0.7 USDT = 0.0014286 GRAM per PAISA (9 price decimals)
    const p = spotPrice(shown!, 9);
    assert.ok(p >= 1_428_000n && p <= 1_429_000n, `price ${p}`);
  });

  test('the shown price is the executed price, also when the GRAM pool follows a live price (stale stored reserves)', async () => {
    await reset();
    // GRAM/USDT follows the live price 0.6857; its stored reserves still say 0.729 (last trade long ago)
    await setPool(BRIDGE, { priceMode: 'oracle', spreadBps: 40, baseReserve: '1000000', quoteReserve: '729000' }, ADMIN, db);
    setHousePriceProvider(async (sym) => (sym === BRIDGE ? 685_700n : null));
    try {
      const r = (await routedHousePools(db, M))!;
      const mid = Number(spotPrice(r.mid, 9)) / 1e9;
      // 0.001 USDT / 0.6857 = 0.0014584 GRAM per PAISA (not 0.001 / 0.729 = 0.0013717)
      assert.ok(Math.abs(mid - 0.001 / 0.6857) < 0.000001, `mid ${mid}`);
      assert.equal(spotPrice((await shownPool(db, M))!, 9), spotPrice(r.mid, 9));
      const ask = Number(spotPrice(r.ask, 9)) / 1e9;
      const bid = Number(spotPrice(r.bid, 9)) / 1e9;
      assert.ok(bid < mid && mid < ask);

      const u = fresh();
      await move(userAccount(u, 'GRAM'), 'GRAM', 10n * GRAM);
      const buy = await order(u, { side: 'buy', type: 'market', baseQty: 10n * PAISA });
      const paid = Number(buy.order.filled_quote) / 1e9 / 10;
      assert.ok(Math.abs(paid - ask) / ask < 0.001, `bought at ${paid}, shown ask ${ask}`);
      const sell = await order(u, { side: 'sell', type: 'market', baseQty: 5n * PAISA });
      const got = Number(sell.order.filled_quote) / 1e9 / 5;
      assert.ok(Math.abs(got - bid) / bid < 0.001, `sold at ${got}, shown bid ${bid}`);
      await healthy();
    } finally {
      setHousePriceProvider(null);
    }
  });
});
