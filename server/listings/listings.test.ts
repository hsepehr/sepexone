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

  test('warnings never block: taxable, suspicious, no liquidity', async () => {
    const t = world.addToken({ symbol: 'TAX', taxable: true, tags: ['asset:suspicious'], liquidityUsd: 0 });
    const c = await checkToken({ tokenAddress: t.token }, pool, world.deps());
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
