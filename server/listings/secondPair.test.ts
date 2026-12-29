/**
 * End to end, the way the owner and the admin do it on the site: a token without any DEX pool (priced by its
 * own project pool) is approved, funded and opened on USDT; the owner adds the GRAM pair; the admin opens it;
 * users buy and sell it with GRAM. The GRAM pair has no funds of its own: it trades from the USDT pool.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { Address } from '@ton/core';
import pg from 'pg';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { getPoolAdmin, setPool, updateMarket } from '../spot/admin.ts';
import { ammAccount } from '../spot/amm.ts';
import { getMarket, placeOrder, previewOrder, spotHealth, SpotError } from '../spot/engine.ts';
import type { CheckDeps } from './checks.ts';
import { addProjectMarket, liquidityView, moveLiquidity } from './liquidity.ts';
import { approveListing, defaultQuoteUsd, submitListing, updateListingSettings } from './listings.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 10 });
const TOK = 1_000_000_000n;
const GRAM = 1_000_000_000n;
const USDT = 1_000_000n;
const OWNER = 'owner-kfn';
const ADMIN = 'admin-2p';
const token = new Address(0, crypto.randomBytes(32)).toString({ bounceable: true, urlSafe: true });
// no DEX pool anywhere: only the owner's start price
const deps: CheckDeps = {
  stonAsset: async () => ({
    kind: 'Jetton',
    displayName: 'Kabuli Test',
    symbol: 'KFN',
    decimals: 9,
    blacklisted: false,
    deprecated: false,
    taxable: false,
    community: false,
    tags: [],
    dexPriceUsd: null as unknown as string,
  }),
  stonPool: async () => null,
  dexPairs: async () => [],
};
// GRAM's outside price; everything else as on the site (a project token: its own pool)
const usd = (code: string, db: pg.Pool | pg.PoolClient) => (code === 'GRAM' ? Promise.resolve(0.7) : defaultQuoteUsd(code, db));

let listingId = '';
let M = '';
let G = '';

async function credit(uid: string, asset: string, amount: bigint) {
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
const rejects = async (p: Promise<unknown>, status: number, re?: RegExp) => {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof SpotError, `expected SpotError, got ${err}`);
    assert.equal(err.status, status);
    if (re) assert.match(err.message, re);
    return true;
  });
};
async function healthy() {
  const r = await reconcile(pool);
  assert.deepEqual(r.unbalancedAssets, []);
  assert.deepEqual(r.driftedAccounts, []);
  assert.deepEqual((await spotHealth(pool)).lockDrift, []);
}

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
  await updateListingSettings({ minInitialDepositUsd: 40 }, ADMIN, pool);
  // the exchange's GRAM/USDT pool (0.7 USDT), funded
  await pool.query(`UPDATE markets SET status = 'active' WHERE symbol = 'GRAM/USDT'`);
  await setPool('GRAM/USDT', { enabled: true, baseReserve: '1000000', quoteReserve: '700000', dailySellCap: '1000', priceMode: 'curve', spreadBps: 0 }, ADMIN, pool);
  for (const [asset, amount] of [['GRAM', 10_000n * GRAM], ['USDT', 5_000n * USDT]] as const) {
    await postTransaction(
      {
        idempotencyKey: `bridge-fund:${asset}`,
        type: 'deposit',
        createdBy: 'test',
        legs: [
          { account: SYSTEM.deposits(asset), amount: -amount },
          { account: ammAccount('GRAM/USDT', asset), amount },
        ],
      },
      pool,
    );
  }
});
after(async () => {
  await pool.end();
});

describe('second pair of a project priced by its own pool', () => {
  test('approve, fund and open the USDT pair', async () => {
    const l = await submitListing(OWNER, { tokenAddress: token, mode: 'sepex', initialPrice: '0.0142', quote: 'USDT', website: 'kfn.example', telegram: '@kfn' }, deps, pool);
    const out = await approveListing(l.public_id, {}, ADMIN, pool, async () => 1);
    listingId = l.public_id;
    M = out.market;
    G = M.replace('/USDT', '/GRAM');
    await rejects(updateMarket(M, { status: 'active' }, ADMIN, pool), 409, /at least \$40/);
    await credit(OWNER, 'KFN', 3_500n * TOK);
    await credit(OWNER, 'USDT', 50n * USDT);
    await moveLiquidity(OWNER, listingId, { direction: 'in', asset: 'KFN', amount: '3500' }, pool);
    await moveLiquidity(OWNER, listingId, { direction: 'in', asset: 'USDT', amount: '50' }, pool);
    await updateMarket(M, { status: 'active' }, ADMIN, pool);
    assert.equal((await getMarket(M, pool))?.status, 'active');
  });

  test('the owner adds the GRAM pair: no live price needed, nothing to fund', async () => {
    // no outside price for KFN: its own pool gives it (0.0142 USDT)
    const kfnUsd = await defaultQuoteUsd('KFN', pool);
    assert.ok(Math.abs(kfnUsd - 0.0142) < 1e-6, `KFN $${kfnUsd}`);
    const v = await addProjectMarket(OWNER, listingId, { quote: 'GRAM' }, `user:${OWNER}`, pool, usd);
    assert.equal(v?.market, G);
    assert.equal(v?.routedVia, M);
    assert.equal(v?.bridge, 'GRAM/USDT');
    assert.equal(v?.markets.find((x) => x.market === G)?.routedVia, M);
    // the minimum order is about $1 of KFN (~70 KFN), as on the USDT pair
    const g = (await getMarket(G, pool))!;
    const minKfn = Number(g.min_order_base) / 1e9;
    assert.ok(minKfn > 50 && minKfn < 100, `min ${minKfn}`);
  });

  test('the admin opens it: the deposit check looks at the USDT pool; the price is KFN in GRAM', async () => {
    // the account holds no GRAM, and needs none
    await updateMarket(G, { status: 'active' }, ADMIN, pool);
    const info = await getPoolAdmin(G, pool);
    // 0.0142 USDT / 0.7 USDT per GRAM = 0.02029 GRAM per KFN, never 1 GRAM
    const price = Number(info.price) / 10 ** info.priceDecimals;
    assert.ok(Math.abs(price - 0.0142 / 0.7) < 0.0002, `price ${price}`);
    // its own numbers cannot be edited (only on/off): they live in the USDT pool
    await rejects(setPool(G, { baseReserve: '1', quoteReserve: '1' }, ADMIN, pool), 409, /trades from/);
  });

  test('users buy and sell it with GRAM, from the USDT pool', async () => {
    const acct = `pl:${listingId}`;
    const projUsdt = () => getBalance(ammAccount(M, 'USDT', acct), pool);
    const projKfn = () => getBalance(ammAccount(M, 'KFN', acct), pool);
    const u = 'gram-user';
    await credit(u, 'GRAM', 20n * GRAM);
    const before = { usdt: await projUsdt(), kfn: await projKfn() };
    const pv = await previewOrder({ market: G, side: 'buy', type: 'market', baseQty: 100n * TOK }, pool);
    const buy = await placeOrder({ market: G, side: 'buy', type: 'market', baseQty: 100n * TOK, owner: { type: 'user', id: u } }, pool);
    assert.equal(buy.order.status, 'filled');
    assert.equal(pv.quote, buy.order.filled_quote);
    // ~100 KFN = ~1.42 USDT = ~2.03 GRAM
    const paid = Number(buy.order.filled_quote) / 1e9;
    assert.ok(paid > 1.9 && paid < 2.2, `paid ${paid} GRAM`);
    assert.equal(before.kfn - (await projKfn()), 100n * TOK);
    assert.ok((await projUsdt()) - before.usdt > 1_400_000n);

    const have = await getBalance(userAccount(u, 'KFN'), pool);
    const sell = await placeOrder({ market: G, side: 'sell', type: 'market', baseQty: have, owner: { type: 'user', id: u } }, pool);
    assert.equal(sell.order.status, 'filled');
    assert.equal(await getBalance(userAccount(u, 'KFN'), pool), 0n);
    // the owner's page counts both trades
    const v = await liquidityView(listingId, pool, { market: G });
    assert.ok(Number(v!.last24h.soldBase) > 0 && Number(v!.last24h.boughtBase) > 0);
    await healthy();
  });
});
