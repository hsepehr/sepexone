/**
 * Public market data is served from memory: watching prices must not touch the database, and every change must show.
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:marketcache
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, test } from 'node:test';
import express from 'express';
import pg from 'pg';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
process.env.DATABASE_URL = url; // the routes use the shared pool

const { closePool, getPool } = await import('../ledger/db.ts');
const { postTransaction, SYSTEM, userAccount } = await import('../ledger/ledger.ts');
const { runMigrations } = await import('../ledger/migrate.ts');
const { cancelOrder, placeOrder } = await import('./engine.ts');
const { cachedMarket, marketsChanged, setBotOn } = await import('./marketCache.ts');
const { setOracleFetch, setUsdPriceFn } = await import('./oracle.ts');
const { registerSpotRoutes } = await import('./routes.ts');

const M = 'PAISA/USDT';
let server: http.Server;
let base = '';
let queries = 0;

const get = async (path: string) => {
  const r = await fetch(base + path);
  assert.equal(r.status, 200, path);
  return { cache: r.headers.get('cache-control'), body: (await r.json()) as any };
};
const book = () => get(`/api/spot/orderbook?symbol=${encodeURIComponent(M)}&depth=12&trades=30`);
const buy = (price: bigint) =>
  placeOrder({ market: M, side: 'buy', type: 'limit', price, baseQty: 1_000_000_000_000n, owner: { type: 'user', id: 'u1' } }, getPool());

before(async () => {
  const p = new pg.Pool({ connectionString: url, max: 1 });
  await p.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await p.end();
  const pool = getPool();
  await runMigrations(pool);
  setOracleFetch(async () => {
    throw new Error('offline');
  });
  setUsdPriceFn(async (a) => ({ usd: a.code === 'PAISA' ? 0.0002 : 1, source: 'test' }));
  await pool.query(`UPDATE markets SET status = 'active' WHERE symbol = $1`, [M]);
  await postTransaction(
    {
      idempotencyKey: `fund:${crypto.randomUUID()}`,
      type: 'deposit',
      createdBy: 'test',
      legs: [
        { account: SYSTEM.deposits('USDT'), amount: -1_000_000_000n },
        { account: userAccount('u1', 'USDT'), amount: 1_000_000_000n },
      ],
    },
    pool,
  );
  const app = express();
  registerSpotRoutes(app, {} as any);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const orig = pg.Client.prototype.query;
  (pg.Client.prototype as any).query = function (...a: unknown[]) {
    queries++;
    return (orig as any).apply(this, a);
  };
});

after(async () => {
  server.close();
  await closePool();
});

test('repeated page views read the database once', async () => {
  marketsChanged();
  await get('/api/spot/markets');
  const first = await book();
  assert.equal(first.cache, 'public, max-age=0, s-maxage=5');
  assert.ok(Array.isArray(first.body.trades));
  assert.ok(first.body.price, 'has a live price');
  assert.ok(queries > 0);
  queries = 0;
  for (let i = 0; i < 20; i++) {
    await get('/api/spot/markets');
    await book();
    await get(`/api/spot/trades?symbol=${encodeURIComponent(M)}`);
  }
  // /trades was not asked for before with this limit: one read
  assert.ok(queries <= 1, `${queries} queries for 60 requests`);
});

test('an order and its cancellation show at once', async () => {
  const { order } = await buy(190n);
  const has = async () => (await book()).body.bids.some((b: { price: string; orders: number }) => b.price === '190' && b.orders > 0);
  assert.equal(await has(), true);
  await cancelOrder({ type: 'user', id: 'u1' }, order.public_id, getPool());
  assert.equal(await has(), false);
});

test('the list starts with GRAM/USDT, which the Spot page opens on', async () => {
  // a new database has it halted, which hides it, so the order is read from the table
  const r = await getPool().query('SELECT symbol FROM markets ORDER BY display_order, symbol LIMIT 2');
  assert.deepEqual(r.rows.map((m) => m.symbol), ['GRAM/USDT', 'PAISA/USDT']);
});

test('a market is marked tradable only with a pool or orders in it', async () => {
  const tradable = async () => (await get('/api/spot/markets')).body.markets.find((m: { symbol: string }) => m.symbol === M).tradable;
  const pool = getPool();
  const was = (await pool.query('SELECT enabled FROM amm_pools WHERE market = $1', [M])).rows[0]?.enabled;
  await pool.query('UPDATE amm_pools SET enabled = false WHERE market = $1', [M]);
  marketsChanged();
  assert.equal(await tradable(), false);
  const { order } = await buy(190n);
  assert.equal(await tradable(), true);
  await cancelOrder({ type: 'user', id: 'u1' }, order.public_id, pool);
  assert.equal(await tradable(), false);
  await pool.query('UPDATE amm_pools SET enabled = $2 WHERE market = $1', [M, was ?? false]);
  marketsChanged();
});

test('merging the house levels does not change the cached book', async () => {
  const a = (await book()).body;
  const b = (await book()).body;
  assert.deepEqual(a.bids, b.bids);
  assert.deepEqual(a.asks, b.asks);
});

test('a change while loading is not lost, and failures are not kept', async () => {
  let release!: (v: string) => void;
  const slow = cachedMarket('x', () => new Promise<string>((r) => (release = r)));
  marketsChanged();
  release('old');
  assert.equal(await slow, 'old');
  assert.equal(await cachedMarket('x', async () => 'new'), 'new');
  await assert.rejects(cachedMarket('y', async () => Promise.reject(new Error('db down'))));
  assert.equal(await cachedMarket('y', async () => 'ok'), 'ok');
});

test('while the market-maker bot is on, answers are at most a few seconds old', async () => {
  const now = Date.now;
  try {
    assert.equal(await cachedMarket('z', async () => 1), 1);
    Date.now = () => now() + 10_000;
    assert.equal(await cachedMarket('z', async () => 2), 1);
    setBotOn(true);
    assert.equal(await cachedMarket('z', async () => 2), 2);
  } finally {
    Date.now = now;
    setBotOn(false);
  }
});
