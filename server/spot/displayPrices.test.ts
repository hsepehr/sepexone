/**
 * What a balance is worth in USD: the exchange's own price first, then the outside price, and every token gets one.
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:displayprices
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import pg from 'pg';
import { runMigrations } from '../ledger/migrate.ts';
import { setPool, setPriceFeed } from './admin.ts';
import { displayPrices, resetDisplayPrices } from './displayPrices.ts';
import { marketsChanged } from './marketCache.ts';
import { resetOracle, setOracleFetch, setUsdPriceFn } from './oracle.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const db = new pg.Pool({ connectionString: url, max: 5 });
const M = 'PAISA/USDT';
const ADMIN = 'admin-1';
let world: Record<string, number> = {};

const near = (a: number | undefined, b: number) => assert.ok(a !== undefined && Math.abs(a - b) <= b * 1e-6, `${a} is not ${b}`);
/** a new read of everything, as after an admin change */
const read = (keepKnown = false) => {
  marketsChanged();
  resetOracle();
  resetDisplayPrices(keepKnown);
  return displayPrices(db);
};

before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await runMigrations(db, () => {});
  setOracleFetch(async () => {
    throw new Error('offline');
  });
  await db.query(`UPDATE markets SET status = 'active' WHERE symbol = $1`, [M]);
  await db.query(`INSERT INTO assets (code, name, chain, decimals, contract_address) VALUES
    ('BTCB', 'BTCB', 'BSC', 9, '0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c'),
    ('NOPE', 'No price', 'BSC', 9, '0xaaaa000000000000000000000000000000000001')`);
});
beforeEach(() => {
  world = { PAISA: 0.0002, GRAM: 0.7, BTCB: 51000 };
  setUsdPriceFn(async (a) => {
    if (!world[a.code]) throw new Error(`no price for ${a.code}`);
    return { usd: world[a.code], source: 'test' };
  });
});
after(async () => {
  setUsdPriceFn(null);
  setOracleFetch(null);
  await db.end();
});

test('a token without a market gets the outside price, USDT is 1, an unknown token is left out', async () => {
  const p = await read();
  near(p.BTCB, 51000);
  near(p.GRAM, 0.7);
  assert.equal(p.USDT, 1);
  assert.equal('NOPE' in p, false);
});

test('a market that follows the outside price uses it', async () => {
  await setPriceFeed(M, { source: 'auto' }, ADMIN, db);
  near((await read()).PAISA, 0.0002);
});

test("a pool that makes its own price wins over the outside price", async () => {
  await setPriceFeed(M, { source: 'off' }, ADMIN, db);
  await setPool(M, { enabled: true, baseReserve: '10000000', quoteReserve: '10000', priceMode: 'curve' }, ADMIN, db);
  near((await read()).PAISA, 0.001);
  // and it needs no outside price at all
  delete world.PAISA;
  near((await read()).PAISA, 0.001);
});

test("the admin's own price wins too", async () => {
  await setPriceFeed(M, { source: 'manual', manualPrice: '0.0005' }, ADMIN, db);
  near((await read()).PAISA, 0.0005);
});

test('one missed answer does not take the value away', async () => {
  near((await read()).BTCB, 51000);
  delete world.BTCB;
  near((await read(true)).BTCB, 51000);
  assert.equal((await read()).BTCB, undefined);
});
