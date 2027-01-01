/**
 * Listing the native BNB coin from the admin panel, over the real admin routes: token, market, house pool and trades,
 * then deleting the token and adding it again.
 * Needs an EMPTY throwaway PostgreSQL database:
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:bsclisting
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { after, before, test } from 'node:test';
import express from 'express';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
process.env.DATABASE_URL = url;

const { closePool, getPool } = await import('../ledger/db.ts');
const { getBalance, postTransaction, reconcile, SYSTEM, userAccount } = await import('../ledger/ledger.ts');
const { runMigrations } = await import('../ledger/migrate.ts');
const { placeOrder } = await import('../spot/engine.ts');
const { setUsdPriceFn } = await import('../spot/oracle.ts');
const { registerSpotRoutes } = await import('../spot/routes.ts');
const { registerBscRoutes } = await import('./bscRoutes.ts');

const E18 = 10n ** 18n;
const E6 = 1_000_000n;
let server: Server;
let base = '';

async function call(method: string, path: string, body?: unknown, want = 200) {
  const r = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer admin' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await r.json()) as Record<string, any>;
  assert.equal(r.status, want, `${method} ${path}: ${JSON.stringify(data)}`);
  return data;
}
const give = (uid: string, asset: string, amount: bigint) =>
  postTransaction(
    {
      idempotencyKey: `t:${crypto.randomUUID()}`,
      type: 'deposit',
      createdBy: 'test',
      legs: [
        { account: SYSTEM.deposits(asset), amount: -amount },
        { account: userAccount(uid, asset), amount },
      ],
    },
    getPool(),
  );

before(async () => {
  await getPool().query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(getPool(), () => {});
  setUsdPriceFn(async (a) => ({ usd: a.code === 'BNB' ? 464 : 1, source: 'test' }));
  const app = express();
  app.use(express.json());
  // sign-in is replaced: every request is the admin 'boss'
  if (!getApps().length) initializeApp({ projectId: 'sepex-test' });
  Object.defineProperty(getAuth(), 'verifyIdToken', { value: async () => ({ uid: 'boss', admin: true }) });
  const deps = { getAdminFirestoreDb: () => ({}), fetchJsonWithTimeout: async () => ({}) } as any;
  registerBscRoutes(app, deps, () => true);
  registerSpotRoutes(app, deps);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  setUsdPriceFn(null);
  server?.close();
  await closePool();
});

const row = async () =>
  (
    await getPool().query(
      `SELECT a.chain, a.decimals, a.contract_address AS contract, a.is_active AS active, a.delisted_at IS NOT NULL AS delisted,
              n.deposits_enabled AS dep, n.withdrawals_enabled AS wd
         FROM assets a JOIN asset_networks n ON n.asset = a.code AND n.network = 'BSC' WHERE a.code = 'BNB'`,
    )
  ).rows[0];
const FRESH = { chain: 'BSC', decimals: 18, contract: null, active: true, delisted: false, dep: false, wd: false };

test('BNB is listed without a contract address, switched off', async () => {
  const r = await call('POST', '/api/admin/bsc/networks', { asset: 'BNB', contract: 'native', name: 'BNB' });
  assert.equal(r.contract, null);
  assert.deepEqual(await row(), FRESH);
  const again = await call('POST', '/api/admin/bsc/networks', { asset: 'BNB', contract: '' }, 409);
  assert.match(again.error, /already listed/);
  const listed = (await call('GET', '/api/admin/spot/assets')).assets.find((a: any) => a.code === 'BNB');
  assert.equal(listed.usd.price, 464);
});

test('BNB/USDT opens, follows the outside price, and the house pool sells and buys BNB', async () => {
  const symbol = 'BNB/USDT';
  await call('POST', '/api/admin/spot/markets', {
    base: 'BNB', quote: 'USDT', priceTick: '0.01', qtyStep: '0.0001', minOrder: '0.002', minNotional: '1', makerFeeBps: 10, takerFeeBps: 20,
  }, 201);
  const pool = await call('PATCH', '/api/admin/spot/pool', { symbol, baseReserve: '20', quoteReserve: '9280', dailySellCap: '1000' });
  assert.equal(pool.priceMode, 'oracle');
  await give('boss', 'BNB', E18);
  await give('boss', 'USDT', 500n * E6);
  await call('POST', '/api/admin/spot/pool/inventory', { symbol, asset: 'BNB', amount: '1', direction: 'fund' });
  await call('POST', '/api/admin/spot/pool/inventory', { symbol, asset: 'USDT', amount: '500', direction: 'fund' });
  await call('PATCH', '/api/admin/spot/pool', { symbol, enabled: true });
  await call('PATCH', '/api/admin/spot/markets', { symbol, status: 'active' });

  await give('ann', 'USDT', 100n * E6);
  const owner = { type: 'user', id: 'ann' } as const;
  const buy = await placeOrder({ owner, market: symbol, side: 'buy', type: 'market', quoteBudget: 50n * E6 });
  assert.equal(buy.order.status, 'filled');
  const got = await getBalance(userAccount('ann', 'BNB'), getPool());
  assert.ok(got > E18 / 10n && got < (E18 * 11n) / 100n, `about 0.107 BNB for 50 USDT, got ${got}`);
  const sell = await placeOrder({ owner, market: symbol, side: 'sell', type: 'market', baseQty: E18 / 20n });
  assert.equal(sell.order.status, 'filled');
  const r = await reconcile(getPool());
  assert.deepEqual([r.unbalancedAssets, r.driftedAccounts], [[], []]);
});

test('a deleted BNB can be added again: same coin restored, switched off', async () => {
  await call('PATCH', '/api/admin/bsc/networks/BNB', { deposits_enabled: true, withdrawals_enabled: true });
  // as after "Delete token" on a token with history (its own rules are tested in spot/listing.test.ts)
  await getPool().query(`UPDATE assets SET delisted_at = now(), is_active = false WHERE code = 'BNB'`);
  const before = await getBalance(userAccount('ann', 'BNB'), getPool());
  const r = await call('POST', '/api/admin/bsc/networks', { asset: 'BNB', contract: 'native' });
  assert.equal(r.createdAsset, false);
  assert.deepEqual(await row(), FRESH);
  assert.equal(await getBalance(userAccount('ann', 'BNB'), getPool()), before);
});

test('a deleted code from another network is not turned into a BSC coin', async () => {
  const ton = (await getPool().query(`SELECT delisted_at FROM assets WHERE code = 'TON'`)).rows[0];
  assert.ok(ton.delisted_at);
  const r = await call('POST', '/api/admin/bsc/networks', { asset: 'TON', contract: 'native' }, 409);
  assert.match(r.error, /another contract or network/);
});
