/**
 * Project listings: automatic token checks, apply, admin fee / approve / reject.
 * Needs an EMPTY throwaway PostgreSQL database:
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:listings
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { Address } from '@ton/core';
import pg from 'pg';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { SpotError } from '../spot/engine.ts';
import { checkToken, type CheckDeps, type DexPair, type StonAssetInfo, type StonPoolInfo } from './checks.ts';
import {
  approveListing,
  cancelListing,
  getListingSettings,
  ListingCheckError,
  listListingsAdmin,
  listMyListings,
  listPublicListings,
  rejectListing,
  setListingFee,
  setListingHidden,
  submitListing,
  suggestMarketParams,
  toWhole,
  updateListingSettings,
} from './listings.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 10 });
const USDT_ADDR = 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs';
const newAddr = () => new Address(0, crypto.randomBytes(32)).toString({ bounceable: true, urlSafe: true });

/** A fake STON.fi / DexScreener world. */
class FakeWorld {
  assets = new Map<string, StonAssetInfo>();
  pools = new Map<string, StonPoolInfo>();
  pairs = new Map<string, DexPair[]>();
  down = false;
  key = (a: string) => Address.parse(a).toRawString();

  addToken(opts: Partial<StonAssetInfo> & { symbol: string; liquidityUsd?: number; priceUsd?: string; noPool?: boolean }) {
    const token = newAddr();
    const pool = newAddr();
    this.assets.set(this.key(token), {
      kind: 'Jetton',
      displayName: `${opts.symbol} Token`,
      decimals: 9,
      blacklisted: false,
      deprecated: false,
      taxable: false,
      community: false,
      tags: [],
      dexPriceUsd: opts.priceUsd ?? '0.001',
      ...opts,
    });
    if (!opts.noPool) {
      this.pools.set(this.key(pool), { address: pool, token0Address: token, token1Address: USDT_ADDR, lpTotalSupplyUsd: String(opts.liquidityUsd ?? 200), deprecated: false });
      this.pairs.set(this.key(token), [
        {
          chainId: 'ton',
          dexId: 'stonfi_v2',
          pairAddress: pool,
          priceUsd: opts.priceUsd ?? '0.001',
          baseToken: { address: token, symbol: opts.symbol },
          quoteToken: { address: USDT_ADDR, symbol: 'USD₮' },
          liquidity: { usd: opts.liquidityUsd ?? 200 },
        },
      ]);
    }
    return { token, pool };
  }

  deps(): CheckDeps {
    return {
      stonAsset: async (a) => {
        if (this.down) throw new Error('STON.fi down');
        return this.assets.get(this.key(a)) ?? null;
      },
      stonPool: async (a) => this.pools.get(this.key(a)) ?? null,
      dexPairs: async (a) => this.pairs.get(this.key(a)) ?? [],
    };
  }
}

let world: FakeWorld;
const links = { website: 'example.org', telegram: '@myproject' };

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

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
});
beforeEach(() => {
  world = new FakeWorld();
});
after(async () => {
  await pool.end();
});

describe('automatic checks', () => {
  test('a normal token with a small STON.fi pool passes, with a low-liquidity warning only', async () => {
    const { token, pool: p } = world.addToken({ symbol: 'ANTS', liquidityUsd: 150 });
    const c = await checkToken({ tokenAddress: token }, pool, world.deps());
    assert.equal(c.ok, true);
    assert.deepEqual(c.blockers, []);
    assert.deepEqual(c.warnings, ['low_liquidity']);
    assert.equal(c.token?.symbol, 'ANTS');
    assert.ok(Address.parse(c.pool!.address).equals(Address.parse(p)));
    assert.equal(c.usdPrice, 0.001);
  });

  test('blockers: bad address, unknown token, honeypot/fake/blacklisted, no pool, wrong pool, lookup failure', async () => {
    assert.deepEqual((await checkToken({ tokenAddress: 'nope' }, pool, world.deps())).blockers, ['invalid_address']);
    assert.deepEqual((await checkToken({ tokenAddress: newAddr() }, pool, world.deps())).blockers, ['unknown_token']);
    const bad = world.addToken({ symbol: 'BAD', tags: ['asset:honeypot', 'asset:fake'], blacklisted: true });
    const b = await checkToken({ tokenAddress: bad.token }, pool, world.deps());
    assert.deepEqual(b.blockers.sort(), ['blacklisted', 'fake', 'honeypot']);
    const lonely = world.addToken({ symbol: 'LONE', noPool: true });
    assert.deepEqual((await checkToken({ tokenAddress: lonely.token }, pool, world.deps())).blockers, ['no_pool']);
    const other = world.addToken({ symbol: 'OTH' });
    const mine = world.addToken({ symbol: 'MINE' });
    const wrong = await checkToken({ tokenAddress: mine.token, poolAddress: other.pool }, pool, world.deps());
    assert.deepEqual(wrong.blockers, ['pool_mismatch']);
    world.down = true;
    assert.deepEqual((await checkToken({ tokenAddress: mine.token }, pool, world.deps())).blockers, ['lookup_failed']);
  });

  test('warnings never block: taxable, suspicious, no liquidity (Sepex start price)', async () => {
    const t = world.addToken({ symbol: 'TAX', taxable: true, tags: ['asset:suspicious'], liquidityUsd: 0 });
    // following the DEX needs DEX liquidity; with its own start price the token can still be listed
    const dex = await checkToken({ tokenAddress: t.token }, pool, world.deps());
    assert.deepEqual(dex.blockers, ['low_dex_liquidity']);
    assert.equal(dex.suggestedMode, 'sepex');
    const c = await checkToken({ tokenAddress: t.token, mode: 'sepex', initialPrice: '0.001', quote: 'USDT' }, pool, world.deps());
    assert.equal(c.ok, true);
    assert.deepEqual(c.warnings.sort(), ['no_liquidity', 'suspicious', 'taxable']);
  });

  test('a token already listed on the exchange is refused', async () => {
    const c = await checkToken({ tokenAddress: USDT_ADDR }, pool, {
      ...world.deps(),
      stonAsset: async () => ({ kind: 'Jetton', symbol: 'USD₮', decimals: 6, blacklisted: false, deprecated: false, taxable: false, community: false, tags: [] }),
      dexPairs: async () => [{ chainId: 'ton', dexId: 'stonfi', pairAddress: newAddr(), baseToken: { address: USDT_ADDR }, quoteToken: { address: newAddr() }, liquidity: { usd: 1e6 } }],
    });
    assert.deepEqual(c.blockers, ['already_listed']);
  });
});

describe('apply and review', () => {
  test('apply: links required, one open application per token, per-user limit, cancel', async () => {
    const { token } = world.addToken({ symbol: 'ONE' });
    await rejects(submitListing('u1', { tokenAddress: token }, world.deps(), pool), 400, /at least one link/);
    await rejects(submitListing('u1', { tokenAddress: token, telegram: 'not a handle!' }, world.deps(), pool), 400, /telegram/);
    const l = await submitListing('u1', { tokenAddress: token, ...links }, world.deps(), pool);
    assert.equal(l.status, 'pending');
    assert.equal(l.telegram, 'https://t.me/myproject');
    assert.equal(l.website, 'https://example.org/');
    assert.equal(l.listing_fee, '0', 'free by default');
    await assert.rejects(submitListing('u2', { tokenAddress: token, ...links }, world.deps(), pool), (err: unknown) => {
      assert.ok(err instanceof ListingCheckError);
      assert.deepEqual(err.check.blockers, ['already_applied']);
      return true;
    });
    await cancelListing('u1', l.public_id, pool);
    // after cancelling, the token may be applied for again
    const again = await submitListing('u2', { tokenAddress: token, ...links }, world.deps(), pool);
    assert.equal(again.status, 'pending');
    await rejects(cancelListing('u1', again.public_id, pool), 404);

    await updateListingSettings({ maxPendingPerUser: 1 }, 'admin1', pool);
    await rejects(submitListing('u2', { tokenAddress: world.addToken({ symbol: 'TWO' }).token, ...links }, world.deps(), pool), 429);
    await updateListingSettings({ maxPendingPerUser: 3 }, 'admin1', pool);
    assert.equal((await listMyListings('u2', pool)).length, 1);
  });

  test('approve (free): the token and a halted TOKEN/USDT market appear, priced for the token', async () => {
    const { token } = world.addToken({ symbol: 'ANTS', priceUsd: '0.0025' });
    const l = await submitListing('owner1', { tokenAddress: token, ...links }, world.deps(), pool);
    const out = await approveListing(l.public_id, {}, 'admin1', pool);
    assert.equal(out.market, 'ANTS/USDT');
    assert.equal(out.listing.status, 'approved');
    assert.equal(out.listing.asset_code, 'ANTS');
    const a = await pool.query(`SELECT decimals, deposits_enabled, contract_address FROM assets WHERE code = 'ANTS'`);
    assert.equal(a.rows[0].decimals, 9);
    assert.equal(a.rows[0].deposits_enabled, false, 'deposits stay off until the admin opens them');
    assert.ok(Address.parse(a.rows[0].contract_address).equals(Address.parse(token)));
    const m = await pool.query(`SELECT status, price_tick::text, qty_step::text, min_order_base::text FROM markets WHERE symbol = 'ANTS/USDT'`);
    assert.equal(m.rows[0].status, 'halted');
    // $0.0025: tick 0.0000001 USDT is below USDT's 6 decimals -> 1 unit; lot = 1 whole token (~$0.0025); min ~ $1
    assert.equal(m.rows[0].price_tick, '1');
    assert.deepEqual(out.params, suggestMarketParams(0.0025, 9, 6));
    const pub = await listPublicListings(pool);
    assert.ok(pub.some((p) => p.public_id === l.public_id && p.market_status === 'halted'));
    await rejects(approveListing(l.public_id, {}, 'admin1', pool), 409, /already approved/);
  });

  test('approve with a listing fee: charged from the applicant, refused when the balance is short', async () => {
    const { token } = world.addToken({ symbol: 'FEEZ' });
    const l = await submitListing('owner2', { tokenAddress: token, ...links }, world.deps(), pool);
    await setListingFee(l.public_id, '300', 'admin1', pool);
    await rejects(approveListing(l.public_id, {}, 'admin1', pool), 409, /listing fee/);
    // nothing was created by the failed approval
    assert.equal((await pool.query(`SELECT 1 FROM assets WHERE code = 'FEEZ'`)).rowCount, 0);
    await credit('owner2', 'USDT', 500_000_000n);
    const fees0 = await getBalance(SYSTEM.fees('USDT'), pool);
    const out = await approveListing(l.public_id, {}, 'admin1', pool);
    assert.ok(out.listing.fee_tx_id);
    assert.equal(await getBalance(userAccount('owner2', 'USDT'), pool), 200_000_000n);
    assert.equal((await getBalance(SYSTEM.fees('USDT'), pool)) - fees0, 300_000_000n);
    await rejects(setListingFee(l.public_id, '1', 'admin1', pool), 409);
    const r = await reconcile(pool);
    assert.deepEqual(r.unbalancedAssets, []);
  });

  test('approve: a symbol that is taken needs another code; manual market parameters', async () => {
    const { token } = world.addToken({ symbol: 'USDT' });
    const l = await submitListing('owner3', { tokenAddress: token, ...links }, world.deps(), pool);
    await rejects(approveListing(l.public_id, {}, 'admin1', pool), 409, /already used/);
    await rejects(approveListing(l.public_id, { code: 'FAKEUSD', priceTick: '0.001' }, 'admin1', pool), 400, /together/);
    const out = await approveListing(l.public_id, { code: 'FAKEUSD', priceTick: '0.001', qtyStep: '1', minOrder: '10' }, 'admin1', pool);
    assert.equal(out.market, 'FAKEUSD/USDT');
  });

  test('reject needs a reason; rejected tokens may apply again', async () => {
    const { token } = world.addToken({ symbol: 'NOPE' });
    const l = await submitListing('owner4', { tokenAddress: token, ...links }, world.deps(), pool);
    await rejects(rejectListing(l.public_id, '', 'admin1', pool), 400);
    const r = await rejectListing(l.public_id, 'No website yet', 'admin1', pool);
    assert.equal(r.status, 'rejected');
    assert.equal(r.review_note, 'No website yet');
    assert.ok((await listListingsAdmin('rejected', pool)).some((x) => x.public_id === l.public_id));
    const again = await submitListing('owner4', { tokenAddress: token, ...links }, world.deps(), pool);
    assert.equal(again.status, 'pending');
  });

  test('settings: default fee applies to new applications; history is kept', async () => {
    await updateListingSettings({ defaultFee: '25.5' }, 'admin1', pool);
    const s = await getListingSettings(pool);
    assert.equal(s.defaultFeeWhole, '25.5');
    const l = await submitListing('owner5', { tokenAddress: world.addToken({ symbol: 'PAID' }).token, ...links }, world.deps(), pool);
    assert.equal(l.listing_fee, '25500000');
    await updateListingSettings({ defaultFee: '0' }, 'admin1', pool);
    const h = await pool.query(`SELECT count(*)::int AS n FROM project_listings_history WHERE scope = 'settings'`);
    assert.ok(h.rows[0].n >= 3);
    await assert.rejects(pool.query(`DELETE FROM project_listings`));
  });
});

describe('market parameter suggestions', () => {
  test('tick ~4 significant digits, lot ~1 cent, minimum ~1 dollar', () => {
    const p = suggestMarketParams(1.2345, 9, 6);
    assert.deepEqual(p, { priceTick: '0.001', priceDecimals: 6, qtyStep: '0.001', minOrder: '0.811' });
    // a $0.00000042 token: 4 significant digits need 10 price decimals (USDT has 6)
    const q = suggestMarketParams(0.00000042, 9, 6);
    assert.equal(q.priceDecimals, 10);
    assert.equal(q.priceTick, '0.0000000001');
    // one lot at one tick must be worth at least one quote unit
    const tick = 1n;
    const step = BigInt(Math.round(Number(q.qtyStep) * 1e9));
    assert.ok((tick * step) / 10n ** BigInt(9 + 10 - 6) >= 1n);
    // the same token against GRAM ($2): price in GRAM, GRAM has 9 decimals
    const g = suggestMarketParams(0.00000042, 9, 9, 2);
    assert.equal(g.priceDecimals, 10);
    assert.equal(g.priceTick, '0.0000000001');
    assert.throws(() => suggestMarketParams(0, 9, 6), /No live price/);
    assert.equal(toWhole(1500000n, 6), '1.5');
    assert.equal(toWhole(0n, 6), '0');
  });
});

describe('two paths, two networks, admin numbers', () => {
  const BSC_TOKEN = '0x' + 'ab'.repeat(20);
  const bscPair = (liq: number, price = '0.002'): DexPair => ({
    chainId: 'bsc',
    dexId: 'pancakeswap',
    pairAddress: '0x' + 'cd'.repeat(20),
    priceUsd: price,
    baseToken: { address: BSC_TOKEN, symbol: 'BEE' },
    quoteToken: { address: '0x' + '55'.repeat(20), symbol: 'USDT' },
    liquidity: { usd: liq },
  });
  const safe = { honeypot: false, buyTax: 0, sellTax: 0, cannotSellAll: false, mintable: false, blacklist: false, pausable: false, openSource: true, proxy: false, ownerChangeBalance: false };
  const bscDeps = (pairs: DexPair[], sec: Partial<typeof safe> | null = {}): CheckDeps => ({
    ...world.deps(),
    dexPairs: async () => pairs,
    bscToken: async (a) => (a === BSC_TOKEN ? { symbol: 'BEE', name: 'Bee', decimals: 18 } : null),
    bscSecurity: async () => (sec === null ? null : { ...safe, ...sec }),
  });

  test('the minimum DEX liquidity is the admin number: 5000 blocks a $100 pool, 50 lets it follow the DEX', async () => {
    const t = world.addToken({ symbol: 'SMALL', liquidityUsd: 100 });
    await updateListingSettings({ minDexLiquidityUsd: 5000 }, 'admin1', pool);
    const hi = await checkToken({ tokenAddress: t.token }, pool, world.deps());
    assert.deepEqual(hi.blockers, ['low_dex_liquidity']);
    assert.equal(hi.minDexLiquidityUsd, 5000);
    await updateListingSettings({ minDexLiquidityUsd: 50 }, 'admin1', pool);
    const lo = await checkToken({ tokenAddress: t.token }, pool, world.deps());
    assert.equal(lo.ok, true);
    assert.equal(lo.suggestedMode, 'dex');
    await updateListingSettings({ minDexLiquidityUsd: 100 }, 'admin1', pool);
  });

  test('Sepex start price: required, and near the DEX price when the token has one', async () => {
    const t = world.addToken({ symbol: 'NEAR', liquidityUsd: 300, priceUsd: '0.001' });
    const none = await checkToken({ tokenAddress: t.token, mode: 'sepex', quote: 'USDT' }, pool, world.deps());
    assert.deepEqual(none.blockers, ['no_initial_price']);
    const far = await checkToken({ tokenAddress: t.token, mode: 'sepex', initialPrice: '0.002', quote: 'USDT' }, pool, world.deps());
    assert.deepEqual(far.blockers, ['price_far_from_dex']);
    const ok = await checkToken({ tokenAddress: t.token, mode: 'sepex', initialPrice: '0.00102', quote: 'USDT' }, pool, world.deps());
    assert.equal(ok.ok, true);
    // a token without any DEX pool: any start price
    const lone = world.addToken({ symbol: 'ALONE', noPool: true });
    const free = await checkToken({ tokenAddress: lone.token, mode: 'sepex', initialPrice: '5', quote: 'USDT' }, pool, world.deps());
    assert.equal(free.ok, true);
    assert.equal(free.usdPrice, 5);
  });

  test('BSC: honeypot, cannot-sell and tax above the admin limit block; mint / blacklist only warn', async () => {
    assert.deepEqual((await checkToken({ chain: 'BSC', tokenAddress: '0x12' }, pool, bscDeps([]))).blockers, ['invalid_address']);
    assert.deepEqual((await checkToken({ chain: 'BSC', tokenAddress: '0x' + '99'.repeat(20) }, pool, bscDeps([]))).blockers, ['unknown_token']);
    const ok = await checkToken({ chain: 'BSC', tokenAddress: BSC_TOKEN }, pool, bscDeps([bscPair(800)], { mintable: true, blacklist: true }));
    assert.equal(ok.ok, true, JSON.stringify(ok.blockers));
    assert.deepEqual(ok.warnings.sort(), ['blacklist_function', 'low_liquidity', 'mintable']);
    assert.equal(ok.token?.symbol, 'BEE');
    assert.equal(ok.usdPrice, 0.002);
    const bad = await checkToken({ chain: 'BSC', tokenAddress: BSC_TOKEN }, pool, bscDeps([bscPair(800)], { honeypot: true, cannotSellAll: true, sellTax: 0.1 }));
    assert.deepEqual(bad.blockers.sort(), ['cannot_sell', 'high_tax', 'honeypot']);
    const lowTax = await checkToken({ chain: 'BSC', tokenAddress: BSC_TOKEN }, pool, bscDeps([bscPair(800)], { buyTax: 0.03 }));
    assert.equal(lowTax.ok, true);
    assert.ok(lowTax.warnings.includes('taxable'));
    const unknownSafety = await checkToken({ chain: 'BSC', tokenAddress: BSC_TOKEN }, pool, bscDeps([bscPair(800)], null));
    assert.ok(unknownSafety.warnings.includes('security_unavailable'));
  });

  test('BSC token lists against USDT only; approval adds the BSC asset, the market and the project pool', async () => {
    await rejects(
      submitListing('bscowner', { chain: 'BSC', tokenAddress: BSC_TOKEN, quote: 'GRAM', ...links }, bscDeps([bscPair(800)]), pool),
      400,
      /USDT/,
    );
    const l = await submitListing('bscowner', { chain: 'BSC', tokenAddress: BSC_TOKEN, quote: 'USDT', ...links }, bscDeps([bscPair(800)]), pool);
    assert.equal(l.chain, 'BSC');
    assert.equal(l.listing_mode, 'dex');
    assert.equal(l.initial_price, '0.002');
    const out = await approveListing(l.public_id, {}, 'admin1', pool, async () => 1);
    const a = await pool.query(`SELECT chain, contract_address FROM assets WHERE code = 'BEE'`);
    assert.equal(a.rows[0].chain, 'BSC');
    const n = await pool.query(`SELECT onchain_decimals, deposits_enabled FROM asset_networks WHERE asset = 'BEE' AND network = 'BSC'`);
    assert.equal(n.rows[0].onchain_decimals, 18);
    assert.equal(n.rows[0].deposits_enabled, false);
    const p = await pool.query(
      `SELECT owner_id, auto_mode, guard_action, jump_guard, max_trade_bps, daily_cap_bps FROM amm_pools WHERE market = $1`,
      [out.market],
    );
    const s = await getListingSettings(pool);
    assert.equal(p.rows[0].owner_id, `pl:${l.public_id}`);
    assert.equal(p.rows[0].auto_mode, true);
    assert.equal(p.rows[0].guard_action, s.poolGuardAction);
    assert.equal(p.rows[0].jump_guard, s.poolJumpGuard);
    assert.equal(p.rows[0].max_trade_bps, s.poolMaxTradeBps);
    const liq = await pool.query(`SELECT account_id FROM project_liquidity WHERE market = $1`, [out.market]);
    assert.equal(liq.rows[0].account_id, `pl:${l.public_id}`);
  });

  test('Sepex-only token: the pool starts at the owner price', async () => {
    const t = world.addToken({ symbol: 'OWNP', noPool: true });
    const l = await submitListing('ownp', { tokenAddress: t.token, mode: 'sepex', initialPrice: '0.05', quote: 'USDT', ...links }, world.deps(), pool);
    assert.equal(l.pool_address, null);
    const out = await approveListing(l.public_id, {}, 'admin1', pool, async () => 1);
    const r = await pool.query<{ x: string; y: string; pd: number }>(
      `SELECT p.base_reserve::text AS x, p.quote_reserve::text AS y, m.price_decimals AS pd FROM amm_pools p JOIN markets m ON m.symbol = p.market WHERE p.market = $1`,
      [out.market],
    );
    // y/x in whole tokens = 0.05 USDT (USDT 6 decimals, token 9)
    const price = (Number(r.rows[0].y) / 1e6) / (Number(r.rows[0].x) / 1e9);
    assert.ok(Math.abs(price - 0.05) < 1e-9, `price ${price}`);
  });

  test('every number is an admin setting, with checked ranges', async () => {
    const s = await updateListingSettings(
      { minInitialDepositUsd: 50, maxPriceDeviationBps: 1000, maxTaxBps: 300, poolSpreadBps: 80, poolMaxTradeBps: 0, poolDailyCapBps: 0, poolGuardAction: 'stop', poolJumpGuard: true },
      'admin1',
      pool,
    );
    assert.equal(s.minInitialDepositUsd, 50);
    assert.equal(s.poolGuardAction, 'stop');
    assert.equal(s.poolJumpGuard, true);
    assert.equal(s.poolSpreadBps, 80);
    await rejects(updateListingSettings({ poolGuardAction: 'maybe' }, 'admin1', pool), 400);
    await rejects(updateListingSettings({ maxTaxBps: 20000 }, 'admin1', pool), 400);
    await rejects(updateListingSettings({ minDexLiquidityUsd: -1 }, 'admin1', pool), 400);
  });
});

describe('a token with the symbol of a listed one', () => {
  test('passes with a symbol_taken note; approval needs another code and leaves the listed token alone', async () => {
    // PAISA is listed by the migrations
    const t = world.addToken({ symbol: 'PAISA', liquidityUsd: 300 });
    const c = await checkToken({ tokenAddress: t.token }, pool, world.deps());
    assert.equal(c.ok, true);
    assert.ok(c.warnings.includes('symbol_taken'));
    const before = await pool.query(`SELECT contract_address FROM assets WHERE code = 'PAISA'`);
    const l = await submitListing('dup', { tokenAddress: t.token, ...links }, world.deps(), pool);
    await rejects(approveListing(l.public_id, {}, 'admin1', pool, async () => 1), 409, /already used/);
    const out = await approveListing(l.public_id, { code: 'PAISAT' }, 'admin1', pool, async () => 1);
    assert.equal(out.market, 'PAISAT/USDT');
    const after = await pool.query(`SELECT contract_address FROM assets WHERE code = 'PAISA'`);
    assert.deepEqual(after.rows, before.rows);
  });
});

describe('hide a project from the Pools page', () => {
  test('the admin hides an approved project and shows it again; its market is not touched', async () => {
    const t = world.addToken({ symbol: 'HIDE', liquidityUsd: 300 });
    const l = await submitListing('hider', { tokenAddress: t.token, ...links }, world.deps(), pool);
    const out = await approveListing(l.public_id, {}, 'admin1', pool, async () => 1);
    const inPublic = async () => (await listPublicListings(pool)).some((x) => x.public_id === l.public_id);
    assert.equal(await inPublic(), true);
    await rejects(setListingHidden(l.public_id, 'yes', 'admin1', pool), 400);
    await rejects(setListingHidden('PLNOPE', true, 'admin1', pool), 404);
    const h = await setListingHidden(l.public_id, true, 'admin1', pool);
    assert.equal(h.hidden, true);
    assert.equal(await inPublic(), false);
    // still in the admin list and the owner's own list, and its market still exists
    assert.ok((await listListingsAdmin('approved', pool)).some((x) => x.public_id === l.public_id && x.hidden));
    assert.ok((await listMyListings('hider', pool)).some((x) => x.public_id === l.public_id));
    const m = await pool.query('SELECT 1 FROM markets WHERE symbol = $1', [out.market]);
    assert.equal(m.rowCount, 1);
    await setListingHidden(l.public_id, false, 'admin1', pool);
    assert.equal(await inPublic(), true);
  });
});
