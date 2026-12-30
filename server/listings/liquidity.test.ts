/**
 * Project liquidity accounts: the owner funds a separate account, the bot quotes the market from it,
 * the USDT reserve stays while the market runs, exit = sell-only notice, everything public.
 * Needs an EMPTY throwaway PostgreSQL database:
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:liquidity
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { Address } from '@ton/core';
import pg from 'pg';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { createMarket, updateMarket } from '../spot/admin.ts';
import { getMarket, placeOrder, spotHealth, SpotError, type MarketRow } from '../spot/engine.ts';
import { botBalances, linkedPrice, loadConfigs, marketMakerTick, mmUpdate, runMarket, skewPrice, type PriceFn } from '../spot/marketMaker.ts';
import type { CheckDeps } from './checks.ts';
import { addProjectMarket, liquidityView, moveLiquidity, setAllocation, setExit, setupLiquidity, switchProjectMarket } from './liquidity.ts';
import { setUsdPriceFn } from '../spot/oracle.ts';
import { approveListing, submitListing, updateListingSettings } from './listings.ts';
import { listProjectOverviews, resetOverviewCache } from './overview.ts';
import { ownPoolPrice } from '../spot/amm.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 10 });
const USDT_ADDR = 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs';
const ANTS = 1_000_000_000n;
const USDT = 1_000_000n;
const OWNER = 'owner-ants';
const ADMIN = 'admin-pl';
const M = 'ANTS/USDT';

const token = new Address(0, crypto.randomBytes(32)).toString({ bounceable: true, urlSafe: true });
const poolAddr = new Address(0, crypto.randomBytes(32)).toString({ bounceable: true, urlSafe: true });
const deps: CheckDeps = {
  stonAsset: async () => ({
    kind: 'Jetton',
    displayName: 'ANTS Token',
    symbol: 'ANTS',
    decimals: 9,
    blacklisted: false,
    deprecated: false,
    taxable: false,
    community: false,
    tags: [],
    dexPriceUsd: '0.001',
  }),
  stonPool: async () => ({ address: poolAddr, token0Address: token, token1Address: USDT_ADDR, lpTotalSupplyUsd: '300', deprecated: false }),
  dexPairs: async () => [
    {
      chainId: 'ton',
      dexId: 'stonfi_v2',
      pairAddress: poolAddr,
      priceUsd: '0.001',
      baseToken: { address: token, symbol: 'ANTS' },
      quoteToken: { address: USDT_ADDR, symbol: 'USD₮' },
      liquidity: { usd: 300 },
    },
  ],
};

let price = 1000n; // 0.001 USDT per ANTS
const priceFn: PriceFn = async () => price;
let listingId = '';
let accountId = '';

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

async function chainDeposit(uid: string, asset: string, amount: bigint) {
  const r = await pool.query<{ id: string }>(
    `INSERT INTO chain_deposits (chain, tx_hash, asset, amount, uid, status) VALUES ('TON', $1, $2, $3, $4, 'credited') RETURNING id::text`,
    [crypto.randomBytes(32).toString('hex'), asset, amount.toString(), uid],
  );
  await credit(uid, asset, amount);
  return r.rows[0].id;
}

const rejects = async (p: Promise<unknown>, status: number, re?: RegExp) => {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof SpotError, `expected SpotError, got ${err}`);
    assert.equal(err.status, status);
    if (re) assert.match(err.message, re);
    return true;
  });
};

const held = async (asset: string) => {
  const b = (await botBalances(pool, accountId)).get(asset) || { available: 0n, locked: 0n };
  return b.available + b.locked;
};

async function tick(now = new Date()) {
  const m = (await getMarket(M, pool)) as MarketRow;
  const st = await pool.query(
    `SELECT state, ref_price::text, ref_at, quoted_price::text, pending_price::text, pending_count, bids, asks FROM mm_status WHERE market = $1`,
    [M],
  );
  const r = st.rows[0];
  const prev = r
    ? {
        market: M,
        state: r.state,
        message: null,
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

async function botOrders(owner = accountId) {
  const r = await pool.query<{ side: string; price: string }>(
    `SELECT side, price::text FROM orders WHERE owner_type = 'system' AND owner_id = $1 AND market = $2
        AND status IN ('open', 'partially_filled') ORDER BY side, price`,
    [owner, M],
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
}

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
  const l = await submitListing(OWNER, { tokenAddress: token, website: 'ants.example', telegram: '@ants' }, deps, pool);
  await approveListing(l.public_id, {}, ADMIN, pool);
  // a project pool does not open before the owner's first deposit (admin minimum, each side)
  await rejects(updateMarket(M, { status: 'active' }, ADMIN, pool), 409, /at least \$200 on each side/);
  // these tests cover the market-maker bot trading from the project account: no minimum, pool off
  await updateListingSettings({ minInitialDepositUsd: 0 }, ADMIN, pool);
  await pool.query(`UPDATE amm_pools SET enabled = false, updated_by = 'test' WHERE market = $1`, [M]);
  await updateMarket(M, { status: 'active' }, ADMIN, pool);
  listingId = l.public_id;
  accountId = `pl:${listingId}`;
});
after(async () => {
  await pool.end();
});

describe('project liquidity', () => {
  test('skew leans the price toward the side the account lacks', () => {
    // all token -> -max, half/half -> 0, all USDT -> +max
    assert.equal(skewPrice(1000n, 10n * ANTS, 0n, 9, 1000), 900n);
    assert.equal(skewPrice(1000n, 10n * ANTS, 10_000n, 9, 1000), 1000n);
    assert.equal(skewPrice(1000n, 0n, 5n * USDT, 9, 1000), 1100n);
    assert.equal(skewPrice(1000n, 10n * ANTS, 0n, 9, 0), 1000n, 'off by default');
  });

  test('only an approved project gets an account; the market bot moves to it, switched off', async () => {
    await rejects(setupLiquidity('PLNOPE', {}, ADMIN, pool), 404);
    const v = await setupLiquidity(listingId, { reserveQuote: '50', exitNoticeDays: 7 }, ADMIN, pool);
    assert.ok(v);
    assert.equal(v.reserveQuote, '50');
    assert.equal(v.phase, 'active');
    assert.equal(v.botOn, false);
    const cfg = (await loadConfigs(pool)).get(M)!;
    assert.equal(cfg.ownerId, accountId);
    assert.equal(cfg.enabled, false);
  });

  test('owner moves funds in, with an on-chain deposit as public proof', async () => {
    const dep = await chainDeposit(OWNER, 'USDT', 200n * USDT);
    await credit(OWNER, 'ANTS', 1_000_000n * ANTS);
    await rejects(moveLiquidity('someone-else', listingId, { direction: 'in', asset: 'USDT', amount: '1' }, pool), 404);
    await rejects(moveLiquidity(OWNER, listingId, { direction: 'in', asset: 'TON', amount: '1' }, pool), 400, /ANTS or USDT/);
    await rejects(moveLiquidity(OWNER, listingId, { direction: 'in', asset: 'USDT', amount: '201', depositId: dep }, pool), 400, /larger/);
    await moveLiquidity(OWNER, listingId, { direction: 'in', asset: 'USDT', amount: '200', depositId: dep }, pool);
    await rejects(moveLiquidity(OWNER, listingId, { direction: 'in', asset: 'USDT', amount: '1', depositId: dep }, pool), 409, /already backs/);
    const other = await chainDeposit('stranger', 'USDT', 5n * USDT);
    await rejects(moveLiquidity(OWNER, listingId, { direction: 'in', asset: 'USDT', amount: '1', depositId: other }, pool), 400, /not one of your/);
    const v = await moveLiquidity(OWNER, listingId, { direction: 'in', asset: 'ANTS', amount: '1000000' }, pool);
    assert.ok(v && 'ownerBalances' in v);
    await rejects(moveLiquidity(OWNER, listingId, { direction: 'in', asset: 'ANTS', amount: '1' }, pool), 400, /too low/);
    assert.equal(await held('USDT'), 200n * USDT);
    assert.equal(await held('ANTS'), 1_000_000n * ANTS);

    const pub = await liquidityView(listingId, pool);
    assert.ok(pub);
    assert.ok(!('ownerBalances' in pub), 'the public view has no owner details');
    assert.equal(pub.moves.length, 2);
    const usdtMove = pub.moves.find((x) => x.asset === 'USDT')!;
    assert.equal(usdtMove.amount, '200');
    assert.match(usdtMove.proofUrl!, /^https:\/\/tonscan\.org\/tx\//);
    assert.deepEqual(
      pub.balances.map((b) => [b.asset, b.total]),
      [
        ['ANTS', '1000000'],
        ['USDT', '200'],
      ],
    );
    await healthy();
  });

  test('pools overview: reserve held on the exchange with USD value, market cap from supply', async () => {
    const rows = await listProjectOverviews(pool, {
      usd: async (a) => (a.code === 'USDT' ? 1 : a.code === 'ANTS' ? 0.0001 : null),
      supply: async () => 1_000_000_000,
      change: async () => 2.5,
    });
    const o = rows.find((x) => x.listingId === listingId);
    assert.ok(o);
    assert.deepEqual(
      o.reserve.map((r) => [r.asset, r.amount, r.usd]),
      [
        ['ANTS', '1000000', 100],
        ['USDT', '200', 200],
      ],
    );
    assert.equal(o.reserveUsd, 300);
    assert.equal(o.priceUsd, 0.0001);
    assert.equal(o.marketCapUsd, 100_000);
    assert.equal(o.change24h, 2.5);
  });

  test('the bot quotes the market from the project account, not the exchange bot account', async () => {
    await mmUpdate(M, { enabled: true, priceSource: 'manual', manualPrice: '0.001', orderSize: '5000', levels: 3, bidBudgetQuote: '1000', askBudgetBase: '1000000' }, ADMIN, pool);
    // use the live price function in the ticks below
    await pool.query(`UPDATE mm_markets SET price_source = 'stonfi' WHERE market = $1`, [M]);
    await marketMakerTick(pool, priceFn, () => {});
    const mine = await botOrders();
    assert.equal(mine.filter((o) => o.side === 'buy').length, 3);
    assert.equal(mine.filter((o) => o.side === 'sell').length, 3);
    assert.equal((await botOrders('market_maker')).length, 0);
    assert.equal((await botBalances(pool)).size, 0, 'the exchange bot account is untouched');

    // a user sells to the project account
    await credit('seller', 'ANTS', 20_000n * ANTS);
    await placeOrder({ owner: { type: 'user', id: 'seller' }, market: M, side: 'sell', type: 'market', baseQty: 5000n * ANTS }, pool);
    assert.ok((await getBalance(userAccount('seller', 'USDT'), pool)) > 0n, 'the seller got USDT');
    assert.ok((await held('ANTS')) > 1_000_000n * ANTS);
    await healthy();
  });

  test('daily buy limit pauses the bids once reached', async () => {
    await setupLiquidity(listingId, { dailyBuyCapQuote: '1' }, ADMIN, pool);
    const s = await tick();
    assert.equal(s.state, 'quoting');
    assert.match(s.message || '', /daily buy limit/);
    assert.equal((await botOrders()).filter((o) => o.side === 'buy').length, 0);
    assert.ok((await botOrders()).filter((o) => o.side === 'sell').length > 0);
    await setupLiquidity(listingId, { dailyBuyCapQuote: '0' }, ADMIN, pool);
    await tick();
    assert.ok((await botOrders()).filter((o) => o.side === 'buy').length > 0);
  });

  test('the USDT reserve cannot be taken out while the market runs', async () => {
    const quote = await held('USDT');
    const free = quote - 50n * USDT;
    const tooMuch = Number(free + 1n) / 1e6;
    await rejects(moveLiquidity(OWNER, listingId, { direction: 'out', asset: 'USDT', amount: tooMuch.toFixed(6) }, pool), 409, /reserve/);
    await moveLiquidity(OWNER, listingId, { direction: 'out', asset: 'USDT', amount: '10' }, pool);
    assert.equal(await held('USDT'), quote - 10n * USDT);
    // tokens are not reserved
    await moveLiquidity(OWNER, listingId, { direction: 'out', asset: 'ANTS', amount: '1000' }, pool);
    await healthy();
  });

  test('a project moves its liquidity account to TOKEN/GRAM: the USDT goes back to the owner, history stays', async () => {
    await tick();
    const ownerUsdtBefore = await getBalance(userAccount(OWNER, 'USDT'), pool);
    const usdtHeld = await held('USDT');
    const antsHeld = await held('ANTS');
    const movesBefore = (await liquidityView(listingId, pool))!.moves.length;
    await createMarket({ base: 'ANTS', quote: 'GRAM', priceTick: '0.000001', qtyStep: '1', minOrder: '1' }, ADMIN, pool);
    await rejects(switchProjectMarket(listingId, { market: 'GRAM/USDT' }, ADMIN, pool), 400, /must trade ANTS/);
    const r = await switchProjectMarket(listingId, { market: 'ANTS/GRAM' }, ADMIN, pool);
    assert.equal(r.market, 'ANTS/GRAM');
    assert.equal(r.liquidity?.quote, 'GRAM');
    assert.equal(await held('USDT'), 0n);
    assert.equal(await held('ANTS'), antsHeld, 'the token stays in the project account (open orders were cancelled)');
    assert.equal(await getBalance(userAccount(OWNER, 'USDT'), pool), ownerUsdtBefore + usdtHeld);
    assert.equal(r.liquidity!.moves.length, movesBefore + 1, 'old moves are kept, plus the USDT that went back');
    const mm = await pool.query(`SELECT market, owner_id, enabled FROM mm_markets WHERE market IN ('ANTS/USDT', 'ANTS/GRAM') ORDER BY market`);
    assert.deepEqual(mm.rows, [
      { market: 'ANTS/GRAM', owner_id: accountId, enabled: false },
      { market: 'ANTS/USDT', owner_id: 'market_maker', enabled: false },
    ]);
    const l = await pool.query(`SELECT market_symbol, quote_asset FROM project_listings WHERE public_id = $1`, [listingId]);
    assert.deepEqual(l.rows[0], { market_symbol: 'ANTS/GRAM', quote_asset: 'GRAM' });
    // owner funds GRAM now
    await credit(OWNER, 'GRAM', 50n * ANTS);
    await moveLiquidity(OWNER, listingId, { direction: 'in', asset: 'GRAM', amount: '50' }, pool);
    await rejects(moveLiquidity(OWNER, listingId, { direction: 'in', asset: 'USDT', amount: '1' }, pool), 400);
    // and back (the rest of this suite runs on ANTS/USDT)
    await switchProjectMarket(listingId, { market: M }, ADMIN, pool);
    assert.equal(await held('GRAM'), 0n);
    await moveLiquidity(OWNER, listingId, { direction: 'in', asset: 'USDT', amount: (Number(usdtHeld) / 1e6).toFixed(6) }, pool);
    await setupLiquidity(listingId, { reserveQuote: '50' }, ADMIN, pool);
    await mmUpdate(M, { enabled: true }, ADMIN, pool);
    await healthy();
  });

  test('one project, two markets: ANTS/USDT and ANTS/GRAM from the same account', async () => {
    const G = 'ANTS/GRAM';
    const usd = async (code: string) => (code === 'GRAM' ? 2 : code === 'USDT' ? 1 : 0.001);
    await rejects(addProjectMarket(OWNER, listingId, { quote: 'BTC' }, `user:${OWNER}`, pool, usd), 400);
    await rejects(addProjectMarket('someone-else', listingId, { quote: 'GRAM' }, 'user:x', pool, usd), 404);
    await rejects(addProjectMarket(OWNER, listingId, { quote: 'USDT' }, `user:${OWNER}`, pool, usd), 409, /already/);
    // the exchange's GRAM/USDT pool (live it exists; the new pair routes through it)
    await pool.query(
      `INSERT INTO amm_pools (market, enabled, base_reserve, quote_reserve, daily_sell_cap_quote, updated_by) VALUES ('GRAM/USDT', false, 1, 1, 0, 'test')`,
    );
    const v = await addProjectMarket(OWNER, listingId, { quote: 'GRAM' }, `user:${OWNER}`, pool, usd);
    assert.equal(v?.market, G);
    assert.equal(v?.primary, false);
    assert.deepEqual(
      v?.markets.map((x) => [x.market, x.primary, x.linkedPrice]),
      [[M, true, false], [G, false, true]],
    );
    // the default view is still the primary market
    assert.equal((await liquidityView(listingId, pool))?.market, M);
    // a project with its own pool: the new pair trades from that pool through the exchange's GRAM/USDT pool
    const routed = await pool.query(`SELECT owner_id, route_market, bridge_market FROM amm_pools WHERE market = $1`, [G]);
    assert.deepEqual(routed.rows[0], { owner_id: accountId, route_market: M, bridge_market: 'GRAM/USDT' });

    // GRAM goes into the same account, recorded against the GRAM market; USDT is not a GRAM-market asset
    await credit(OWNER, 'GRAM', 20n * ANTS);
    await moveLiquidity(OWNER, listingId, { direction: 'in', asset: 'GRAM', amount: '20', market: G }, pool);
    await rejects(moveLiquidity(OWNER, listingId, { direction: 'in', asset: 'USDT', amount: '1', market: G }, pool), 400);
    assert.equal(await held('GRAM'), 20n * ANTS);

    // each market has its own reserve
    await setupLiquidity(listingId, { market: G, reserveQuote: '15' }, ADMIN, pool);
    await rejects(moveLiquidity(OWNER, listingId, { direction: 'out', asset: 'GRAM', amount: '6', market: G }, pool), 409, /reserve of 15 GRAM/);
    await moveLiquidity(OWNER, listingId, { direction: 'out', asset: 'GRAM', amount: '5', market: G }, pool);
    assert.equal((await liquidityView(listingId, pool, { market: M }))?.reserveQuote, '50');

    // the owner splits the token between the markets (the bot's per-market budgets)
    const a = await setAllocation(OWNER, listingId, { market: G, askBudgetBase: '20000', bidBudgetQuote: '10' }, pool);
    assert.deepEqual(a?.allocation, { askBudgetBase: '20000', bidBudgetQuote: '10' });
    const cfg = (await loadConfigs(pool)).get(G)!;
    assert.equal(cfg.askBudgetBase, 20000n * ANTS);
    assert.equal(cfg.ownerId, accountId);

    // the GRAM market follows the primary: 0.001 USDT per ANTS at 1 USDT / 2 GRAM = 0.0005 GRAM
    setUsdPriceFn(async (x) => ({ usd: x.code === 'GRAM' ? 2 : 1, source: 'test' }));
    await pool.query(`UPDATE mm_markets SET price_source = 'manual' WHERE market = $1`, [M]); // the owner's price: 0.001 USDT
    try {
      const gm = (await getMarket(G, pool)) as MarketRow;
      const p = await linkedPrice(gm, cfg, pool);
      assert.equal(Number(p) / 10 ** gm.price_decimals, 0.0005);
    } finally {
      setUsdPriceFn(null);
      await pool.query(`UPDATE mm_markets SET price_source = 'stonfi' WHERE market = $1`, [M]);
    }
    await rejects(mmUpdate(M, { priceSource: 'linked' }, ADMIN, pool), 400);

    // the exit runs per market: leaving GRAM does not touch the USDT market
    const e = await setExit(OWNER, listingId, true, pool, G);
    assert.equal(e?.phase, 'sell_only');
    assert.equal((await liquidityView(listingId, pool))?.phase, 'active');
    await setExit(OWNER, listingId, false, pool, G);
    await healthy();
  });

  test('exit: sell-only notice (bot only buys), can be called off, then everything can come out', async () => {
    await tick();
    const v = await setExit(OWNER, listingId, true, pool);
    assert.equal(v?.phase, 'sell_only');
    await rejects(setExit(OWNER, listingId, true, pool), 409);
    const s = await tick();
    assert.match(s.message || '', /sell only/);
    const o = await botOrders();
    assert.ok(o.length > 0 && o.every((x) => x.side === 'buy'), 'only buy orders while the exit runs');
    await rejects(moveLiquidity(OWNER, listingId, { direction: 'out', asset: 'USDT', amount: '200' }, pool), 409, /reserve/);

    await setExit(OWNER, listingId, false, pool);
    await tick();
    assert.ok((await botOrders()).some((x) => x.side === 'sell'), 'asks come back after calling it off');

    await setExit(OWNER, listingId, true, pool);
    const later = new Date(Date.now() + 8 * 86400_000);
    const done = await tick(later);
    assert.equal(done.state, 'exit_done');
    assert.equal((await botOrders()).length, 0);
    await pool.query(`UPDATE project_liquidity SET sell_only_until = now() - interval '1 minute' WHERE market = $1`, [M]);
    const all = await liquidityView(listingId, pool, { owner: true });
    assert.equal(all?.phase, 'exited');
    const usdt = await held('USDT');
    await moveLiquidity(OWNER, listingId, { direction: 'out', asset: 'USDT', amount: (Number(usdt) / 1e6).toFixed(6) }, pool);
    assert.equal(await held('USDT'), 0n);
    await healthy();
  });

  test("a token without a DEX price is priced from its own pool; the pool's trades count in the 24h flow", async () => {
    await pool.query(`UPDATE amm_pools SET enabled = true, auto_mode = false, price_mode = 'curve', updated_by = 'test' WHERE market = $1`, [M]);
    const own = await ownPoolPrice(pool, 'ANTS');
    assert.ok(own && own.quote === 'USDT' && own.price > 0);

    // a user buys from the project pool: the owner's page shows it under "users bought"
    await credit('pool-buyer', 'USDT', 10n * USDT);
    const r = await placeOrder({ owner: { type: 'user', id: 'pool-buyer' }, market: M, side: 'buy', type: 'market', quoteBudget: 1n * USDT }, pool);
    assert.ok(BigInt(r.order.filled_base) > 0n);
    const v = await liquidityView(listingId, pool);
    assert.ok(Number(v!.last24h.soldBase) > 0, 'users bought from the pool');
    assert.ok(Number(v!.last24h.soldQuote) > 0);

    // the Pools page: no outside price for ANTS, so price, market cap and reserve value come from the pool
    resetOverviewCache();
    const rows = await listProjectOverviews(pool, {
      usd: async (a) => (a.code === 'USDT' ? 1 : a.code === 'GRAM' ? 2 : null),
      supply: async () => 1_000_000_000,
      change: async () => null,
    });
    const o = rows.find((x) => x.listingId === listingId)!;
    const now = (await ownPoolPrice(pool, 'ANTS'))!.price;
    assert.ok(Math.abs(o.priceUsd! - now) < now * 1e-9, `price ${o.priceUsd} vs ${now}`);
    assert.ok(Math.abs(o.marketCapUsd! - now * 1_000_000_000) < 1e-3);
    assert.ok(o.reserveUsd !== null && o.reserve.every((x) => x.usd !== null));
    await pool.query(`UPDATE amm_pools SET enabled = false, updated_by = 'test' WHERE market = $1`, [M]);
    await healthy();
  });
});
