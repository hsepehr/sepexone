/**
 * Live market prices: the house pool follows the outside price, the jump / stale guard, and resting limit
 * orders filled by the house when the market reaches them.
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:oracle
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { getPoolAdmin, movePoolInventory, setPool, setPriceFeed } from './admin.ts';
import { anchorPool, housePrice, spotPrice } from './amm.ts';
import {
  cancelOrder,
  houseSweep,
  placeOrder,
  previewOrder,
  setHousePriceProvider,
  spotHealth,
  SpotError,
  type PlaceOrderInput,
} from './engine.ts';
import { clearPriceCache } from './mmPrices.ts';
import { assetUsdPrice, divideCandles, fillGaps, livePrice, setOracleFetch, resetOracle, setSampleMs, setUsdPriceFn, tradablePrice } from './oracle.ts';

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

/** the "outside market" for the engine: quote units per whole PAISA, or null = no usable price */
let reference: bigint | null = 2000n; // 0.002 USDT
const avgPrice = (o: { filled_base: string; filled_quote: string }) => (BigInt(o.filled_quote) * PAISA) / BigInt(o.filled_base);

async function healthy() {
  const r = await reconcile(db);
  assert.deepEqual(r.unbalancedAssets, []);
  assert.deepEqual(r.driftedAccounts, []);
  const s = await spotHealth(db);
  assert.deepEqual(s.lockDrift, []);
}

async function cancelAll() {
  const r = await db.query<{ public_id: string }>(
    `SELECT public_id::text FROM orders WHERE market = $1 AND status IN ('open', 'partially_filled')`,
    [M],
  );
  for (const o of r.rows) await cancelOrder(null, o.public_id, db, 'test');
}

before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(db, () => {});
  await db.query(`UPDATE markets SET status = 'active' WHERE symbol = 'PAISA/USDT'`);
  await fund(ADMIN, 'PAISA', 3_000_000n * PAISA);
  await fund(ADMIN, 'USDT', 2_000n * USDT);
  await movePoolInventory(M, 'PAISA', '2000000', 'fund', ADMIN, db);
  await movePoolInventory(M, 'USDT', '1000', 'fund', ADMIN, db);
  // 10,000,000 PAISA x 10,000 USDT of depth; the ratio does not matter in live mode
  await setPool(M, { enabled: true, baseReserve: '10000000', quoteReserve: '10000', dailySellCap: '500', spreadBps: 40 }, ADMIN, db);
  setHousePriceProvider(async () => reference);
});

after(async () => {
  setHousePriceProvider(null);
  setUsdPriceFn(null);
  await db.end();
});

describe('house pool math', () => {
  test('housePrice adds / removes half the spread', () => {
    assert.equal(housePrice(1_000_000n, 40, 'buy'), 1_002_000n);
    assert.equal(housePrice(1_000_000n, 40, 'sell'), 998_000n);
    assert.equal(housePrice(1_000_000n, 0, 'buy'), 1_000_000n);
  });

  test('anchorPool moves the price to the target and keeps k (never lower)', () => {
    const p = { x: 10_000_000n * PAISA, y: 10_000n * USDT };
    for (const target of [1n, 2000n, 1234n, 999_999n]) {
      const a = anchorPool(p, target, 9);
      assert.ok(a.x * a.y >= p.x * p.y);
      const got = spotPrice(a, 9);
      assert.ok(got >= target - 1n && got <= target + 1n, `target ${target}, got ${got}`);
    }
  });

  test('gaps between trades become flat candles up to now, at most max buckets', () => {
    const out = fillGaps([{ t: 60, o: 1, h: 2, l: 1, c: 2 }, { t: 240, o: 2, h: 3, l: 2, c: 3 }], 60, 400, 100);
    assert.deepEqual(out.map((x) => x.t), [60, 120, 180, 240, 300, 360]);
    assert.deepEqual(out[1], { t: 120, o: 2, h: 2, l: 2, c: 2 });
    assert.deepEqual(out[5], { t: 360, o: 3, h: 3, l: 3, c: 3 });
    const capped = fillGaps([{ t: 60, o: 1, h: 1, l: 1, c: 1 }], 60, 6000, 10);
    assert.equal(capped.length, 10);
    assert.equal(capped[0].c, 1);
  });

  test('candles of a cross pair are divided bucket by bucket', () => {
    const out = divideCandles(
      [{ t: 60, o: 2, h: 3, l: 1, c: 2 }, { t: 120, o: 2, h: 2, l: 2, c: 2 }],
      [{ t: 60, o: 1, h: 1, l: 1, c: 1 }],
    );
    assert.deepEqual(out, [{ t: 60, o: 2, h: 3, l: 1, c: 2 }]);
  });
});

describe('trading with the house at the market price', () => {
  test('a market buy pays the market price + half spread, then the next order starts from the market again', async () => {
    reference = 2000n;
    const u = fresh('buyer');
    await fund(u, 'USDT', 100n * USDT);
    const r = await order(u, { side: 'buy', type: 'market', baseQty: 1000n * PAISA });
    assert.equal(r.order.status, 'filled');
    const avg = avgPrice(r.order);
    assert.ok(avg >= 2004n && avg <= 2005n, `avg ${avg}`); // 0.002 * 1.002, tiny slippage
    // the pool's reserves moved along the curve, but the next order is priced from the market again
    const r2 = await order(u, { side: 'buy', type: 'market', baseQty: 1000n * PAISA });
    assert.ok(avgPrice(r2.order) <= avg + 1n);
    await healthy();
  });

  test('a market sell gets the market price - half spread', async () => {
    reference = 2000n;
    const u = fresh('seller');
    await fund(u, 'PAISA', 10_000n * PAISA);
    const r = await order(u, { side: 'sell', type: 'market', baseQty: 1000n * PAISA });
    assert.equal(r.order.status, 'filled');
    const avg = avgPrice(r.order);
    assert.ok(avg >= 1995n && avg <= 1996n, `avg ${avg}`);
    await healthy();
  });

  test('when the market moves, the house price moves with it (no trade needed)', async () => {
    const u = fresh('follow');
    await fund(u, 'USDT', 100n * USDT);
    reference = 3000n;
    const p1 = await previewOrder({ market: M, side: 'buy', type: 'market', baseQty: 1000n * PAISA }, db);
    assert.ok(BigInt(p1.avgPrice!) >= 3006n && BigInt(p1.avgPrice!) <= 3007n, p1.avgPrice!);
    reference = 1500n;
    const p2 = await previewOrder({ market: M, side: 'buy', type: 'market', baseQty: 1000n * PAISA }, db);
    assert.ok(BigInt(p2.avgPrice!) >= 1503n && BigInt(p2.avgPrice!) <= 1504n, p2.avgPrice!);
    reference = 2000n;
  });

  test('no usable market price (stale / unconfirmed jump): the house does not trade', async () => {
    reference = null;
    const u = fresh('nopx');
    await fund(u, 'USDT', 100n * USDT);
    await assert.rejects(order(u, { side: 'buy', type: 'market', baseQty: 1000n * PAISA }), (e: unknown) => e instanceof SpotError);
    assert.equal(await avail(u, 'USDT'), 100n * USDT);
    reference = 2000n;
  });

  test('post-only orders that would meet the house price are rejected; others rest', async () => {
    reference = 2000n;
    const u = fresh('maker');
    await fund(u, 'USDT', 100n * USDT);
    await assert.rejects(
      order(u, { side: 'buy', type: 'limit', tif: 'POST_ONLY', price: 2010n, baseQty: 1000n * PAISA }),
      /Post-only/,
    );
    const ok = await order(u, { side: 'buy', type: 'limit', tif: 'POST_ONLY', price: 1990n, baseQty: 1000n * PAISA });
    assert.equal(ok.order.status, 'open');
    await cancelAll();
    await healthy();
  });
});

describe('limit orders filled by the house when the market reaches them', () => {
  test('a resting buy fills at its own price once the market falls to it', async () => {
    await cancelAll();
    reference = 2000n;
    const u = fresh('limitbuy');
    await fund(u, 'USDT', 10n * USDT);
    const r = await order(u, { side: 'buy', type: 'limit', price: 1900n, baseQty: 1000n * PAISA });
    assert.equal(r.order.status, 'open');
    assert.equal(await houseSweep(M, db), 0); // market still above
    reference = 1850n; // house ask = 1853.7 <= 1900
    assert.equal(await houseSweep(M, db), 1);
    const o = await db.query<{ status: string; filled_quote: string }>('SELECT status, filled_quote::text FROM orders WHERE public_id = $1', [
      r.order.public_id,
    ]);
    assert.equal(o.rows[0].status, 'filled');
    assert.equal(BigInt(o.rows[0].filled_quote), 1_900_000n); // 1000 PAISA at its own 0.0019
    assert.equal(await avail(u, 'PAISA'), 999n * PAISA); // 0.1% maker fee
    assert.equal(await avail(u, 'USDT'), 10n * USDT - 1_900_000n);
    await healthy();
  });

  test('a resting sell fills once the market rises to it, and counts against the daily cap', async () => {
    await cancelAll();
    reference = 2000n;
    const u = fresh('limitsell');
    await fund(u, 'PAISA', 1000n * PAISA);
    const before = BigInt((await getPoolAdmin(M, db)).paidToday);
    const r = await order(u, { side: 'sell', type: 'limit', price: 2100n, baseQty: 1000n * PAISA });
    assert.equal(r.order.status, 'open');
    reference = 2200n;
    assert.equal(await houseSweep(M, db), 1);
    assert.equal(await avail(u, 'USDT'), 2_100_000n - 2_100n); // 2.1 USDT minus 0.1% maker fee
    const paid = BigInt((await getPoolAdmin(M, db)).paidToday);
    assert.equal(paid - before, 2_100_000n);
    await healthy();
    reference = 2000n;
  });

  test('the house never sweeps without a usable price, and never more than its inventory', async () => {
    await cancelAll();
    reference = 2000n;
    const u = fresh('big');
    await fund(u, 'USDT', 10_000n * USDT);
    // a bid for 3,000,000 PAISA at 0.0021: the house only holds ~2,000,000
    const r = await order(u, { side: 'buy', type: 'limit', price: 2100n, baseQty: 3_000_000n * PAISA });
    assert.notEqual(r.order.status, 'filled');
    reference = null;
    assert.equal(await houseSweep(M, db), 0);
    reference = 2000n;
    await houseSweep(M, db);
    const inv = await getPoolAdmin(M, db);
    assert.equal(BigInt(inv.inventoryBase) >= 0n, true);
    await cancelAll();
    await healthy();
  });
});

describe('live price feed', () => {
  test('manual price and off', async () => {
    resetOracle();
    await setPriceFeed(M, { source: 'manual', manualPrice: '0.0025' }, ADMIN, db);
    const p = await livePrice(M, db);
    assert.equal(p?.price, 2500n);
    assert.equal(p?.source, 'manual');
    assert.equal(await tradablePrice(M, db), 2500n);
    await setPriceFeed(M, { source: 'off' }, ADMIN, db);
    assert.equal(await livePrice(M, db), null);
  });

  test('auto: a sudden jump must be confirmed before the house trades at it; a failing feed goes stale', async () => {
    resetOracle();
    setSampleMs(0);
    await setPriceFeed(M, { source: 'auto', maxJumpBps: 1500 }, ADMIN, db);
    let usd = 0.002;
    let fail = false;
    setUsdPriceFn(async (a) => {
      if (fail) throw new Error('down');
      return a.code === 'USDT' ? { usd: 1, source: 'stable' } : { usd, source: 'stonfi' };
    });
    assert.equal((await livePrice(M, db, { wait: true }))?.price, 2000n);
    usd = 0.0021; // +5%: accepted at once
    assert.equal((await livePrice(M, db, { wait: true }))?.price, 2100n);
    usd = 0.004; // +90%: held back
    let p = await livePrice(M, db, { wait: true });
    assert.equal(p?.status, 'jump');
    assert.equal(p?.tradable, false);
    assert.equal(p?.price, 2100n);
    await livePrice(M, db, { wait: true });
    p = await livePrice(M, db, { wait: true }); // third time in a row: confirmed
    assert.equal(p?.status, 'ok');
    assert.equal(p?.price, 4000n);
    fail = true;
    p = await livePrice(M, db, { wait: true });
    assert.equal(p?.price, 4000n); // keeps the last good price while it is fresh
    assert.equal(p?.tradable, true);
    setUsdPriceFn(null);
    setSampleMs(5000);
  });
});

describe('GRAM (the renamed TON coin)', () => {
  const G = 'GRAM/USDT';
  const realFetch = globalThis.fetch;
  /** fake outside APIs: STON.fi TON price, and Binance tickers by symbol (null = not listed) */
  function fake(stonfi: number | null, binance: Record<string, { price: number; live: boolean } | null>) {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const u = new URL(String(input instanceof Request ? input.url : input));
      const ok = (d: unknown) => new Response(JSON.stringify(d), { status: 200 });
      if (u.host === 'api.ston.fi') return stonfi ? ok({ asset: { dex_usd_price: String(stonfi) } }) : new Response('x', { status: 503 });
      if (u.host === 'data-api.binance.vision') {
        const t = binance[(u.searchParams.get('symbol') || '').replace(/USDT$/, '')];
        if (!t) return new Response('{"code":-1121}', { status: 400 });
        return ok({
          lastPrice: String(t.price),
          count: t.live ? 1000 : 0,
          closeTime: t.live ? Date.now() : Date.now() - 30 * 86400_000,
        });
      }
      return new Response('x', { status: 503 }); // OKX, CoinGecko, ...
    }) as typeof fetch;
  }

  before(async () => {
    await db.query(`UPDATE markets SET status = 'active' WHERE symbol = $1`, [G]);
    setSampleMs(0);
  });
  after(() => {
    globalThis.fetch = realFetch;
    setSampleMs(5000);
  });
  const fresh = async () => {
    resetOracle();
    clearPriceCache();
    return livePrice(G, db, { wait: true });
  };

  test('a frozen old TON ticker (no trades) is ignored: STON.fi price is used', async () => {
    fake(0.79, { TON: { price: 1.6, live: false } });
    const p = await fresh();
    assert.equal(p?.price, 790_000n);
    assert.equal(p?.status, 'ok');
  });

  test('STON.fi and a live exchange that agree: ok', async () => {
    fake(0.79, { GRAM: { price: 0.788, live: true }, TON: { price: 1.6, live: false } });
    const p = await fresh();
    assert.equal(p?.price, 790_000n);
    assert.equal(p?.tradable, true);
  });

  test('sources that disagree by more than 5%: shown, but the house does not trade', async () => {
    fake(0.79, { GRAM: { price: 1.6, live: true } });
    const p = await fresh();
    assert.equal(p?.price, 790_000n);
    assert.equal(p?.status, 'disputed');
    assert.equal(p?.tradable, false);
    assert.equal(await tradablePrice(G, db), null);
  });

  test('STON.fi down: a live exchange price is used', async () => {
    fake(null, { GRAM: { price: 0.8, live: true } });
    const p = await fresh();
    assert.equal(p?.price, 800_000n);
    assert.equal(p?.source, 'binance');
  });
});

describe('BSC token prices', () => {
  const calls: string[] = [];
  before(() => {
    setSampleMs(0);
    setOracleFetch(async (url) => {
      calls.push(url);
      const u = new URL(url);
      if (u.host === 'data-api.binance.vision') {
        const sym = (u.searchParams.get('symbol') || '').replace(/USDT$/, '');
        if (sym === 'BNB') return { lastPrice: '600', count: 10, closeTime: Date.now() };
        throw new Error('400');
      }
      if (u.host === 'api.dexscreener.com') {
        return {
          pairs: [
            { chainId: 'bsc', priceUsd: '0.5', baseToken: { address: '0xAAaa000000000000000000000000000000000001' }, liquidity: { usd: 1000 } },
            { chainId: 'bsc', priceUsd: '0.52', baseToken: { address: '0xaaaa000000000000000000000000000000000001' }, liquidity: { usd: 90000 } },
            { chainId: 'ethereum', priceUsd: '9', baseToken: { address: '0xaaaa000000000000000000000000000000000001' }, liquidity: { usd: 1e9 } },
          ],
        };
      }
      throw new Error('blocked');
    });
  });
  after(() => {
    setOracleFetch(null);
    setSampleMs(5000);
  });

  test('BNB (native) comes from the big exchanges', async () => {
    resetOracle();
    const p = await assetUsdPrice({ code: 'BNB', chain: 'BSC', decimals: 18, contract_address: null });
    assert.deepEqual([p.usd, p.source], [600, 'binance']);
  });

  test('WBNB follows BNB; any other BEP20 token uses its most liquid BSC pair', async () => {
    resetOracle();
    const w = await assetUsdPrice({ code: 'WBNB', chain: 'BSC', decimals: 18, contract_address: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c' });
    assert.deepEqual([w.usd, w.source], [600, 'binance']);
    const t = await assetUsdPrice({ code: 'NEWT', chain: 'BSC', decimals: 18, contract_address: '0xaaaa000000000000000000000000000000000001' });
    assert.deepEqual([t.usd, t.source], [0.52, 'dexscreener']);
  });

  test('a BEP20 token named like a big coin is NOT priced as that coin', async () => {
    resetOracle();
    const t = await assetUsdPrice({ code: 'BNB2', chain: 'BSC', decimals: 18, contract_address: '0xaaaa000000000000000000000000000000000001' });
    assert.equal(t.source, 'dexscreener');
  });
});
