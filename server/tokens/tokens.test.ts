/**
 * TON token page tests. Needs an EMPTY throwaway PostgreSQL database (the schema is dropped):
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:tokens
 */
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { Address } from '@ton/core';
import pg from 'pg';
import { runMigrations } from '../ledger/migrate.ts';
import { checkOnChain, FACTS_MS, linkOf, riskOf, TokenBoard, tradesOf, type Facts, type Market, type TokenDeps, type TokenError } from './tokens.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 5 });

const raw = (n: number) => `0:${n.toString(16).padStart(64, '0')}`;
const eq = (r: string) => Address.parse(r).toString({ bounceable: true, urlSafe: true });
const GRAM = eq(raw(0));
const PAISA = 'EQAu7zBy4Th0fZ5qe8jRZhFn0bh_XV1CFEdUQqEhUfwKy9LY';
const ANTS = 'EQBLdaOp-5bWALvVYR4YqeGeRtrcLVK4q1UNltuUlJ2RXuXb';
const NEW = eq(raw(0xabc));
const POOL = eq(raw(0x900));
const ADMIN = raw(0x11);

interface World {
  now: number;
  down: RegExp | null;
  calls: string[];
  pairs: Record<string, object[]>;
  admin: string | null;
  tonapi: object | null;
  ston: object;
  /** STON.fi's pools of a token against GRAM */
  quiet: object[];
  swaps: object[];
  holders: Array<[string, string, string[]]>;
  lp: Array<[string, string, string[]]>;
}
let w: World;
const pair = (token: string, liquidity: number, o: object = {}) => ({
  chainId: 'ton', dexId: 'stonfi', pairAddress: POOL, baseToken: { address: token }, quoteToken: { address: GRAM, symbol: 'GRAM' },
  priceNative: '0.002', priceUsd: '0.0014', txns: { h24: { buys: 3, sells: 1 }, h1: { buys: 0, sells: 0 } }, volume: { h24: 50 }, priceChange: { h24: -4.5 },
  liquidity: { usd: liquidity }, fdv: 1000, marketCap: 900, pairCreatedAt: 1_700_000_000_000, ...o,
});
const wallets = (list: World['holders']) => ({
  jetton_wallets: list.map(([owner, balance]) => ({ owner, balance })),
  address_book: Object.fromEntries(list.map(([owner, , interfaces]) => [owner, { interfaces, domain: null }])),
});
const deps: TokenDeps = {
  now: () => w.now,
  async json(u) {
    w.calls.push(u);
    if (w.down?.test(u)) throw new Error('down');
    if (u.includes('/tokens/v1/ton/')) return u.split('/ton/')[1].split(',').flatMap((a) => w.pairs[a] ?? []);
    if (u.includes('/token-pairs/v1/ton/')) return w.pairs[u.split('/ton/')[1]] ?? [];
    if (u.includes('/jetton/masters')) {
      if (u.includes(eq(raw(0xdead1)))) return { jetton_masters: [] };
      return { jetton_masters: [{ total_supply: '1000000000000', mintable: true, admin_address: w.admin, jetton_content: { symbol: 'NEW', name: 'New token', decimals: '9', image: 'http://plain.example/a.png', description: 'What it is' } }] };
    }
    if (u.includes('/jetton/wallets')) return wallets(u.includes(POOL) ? w.lp : w.holders);
    if (u.includes('/pools/by_market/')) return { pool_list: w.quiet };
    if (u.includes('/actions?')) return { actions: w.swaps };
    if (u.includes('/transactions?')) return { transactions: [{ now: 1_790_000_000, in_msg: { source: ADMIN } }] };
    if (u.includes('/klines')) return u.includes('1d') ? [[86_400_000, '', '', '', '0.5'], [1_799_000_000_000, '', '', '', '9']] : [[1_799_000_000_000, '', '', '', '0.3']];
    if (u.includes('api.ston.fi')) return w.ston;
    if (u.includes('tonapi.io')) return w.tonapi;
    if (/binance.*(24hr|windowSize)/.test(u)) return { lastPrice: '0.36', priceChangePercent: u.includes('24hr') ? '-2.6' : '0.5' };
    if (u.includes('binance')) return { price: '0.35' }; // half of what it was at the last trade
    if (u.includes(`${GRAM}/pools`)) {
      const p = (name: string, base: string, usd: string) => ({ attributes: { name, address: POOL, base_token_price_usd: base === GRAM ? '0.36' : '1', quote_token_price_usd: base === GRAM ? '1' : '0.36', reserve_in_usd: usd, volume_usd: { h24: '5' } }, relationships: { base_token: { data: { id: `ton_${base}` } }, dex: { data: { id: 'dedust-v2' } } } });
      return { data: [p('TON / NOT', GRAM, '10'), p('USD₮ / TON 0.1%', NEW, '20')] };
    }
    if (u.endsWith(`/tokens/${GRAM}`)) return { data: { attributes: { price_usd: '0.35', market_cap_usd: '1800', fdv_usd: '3500', normalized_total_supply: '5000', total_reserve_in_usd: '42', volume_usd: { h24: '12' } }, relationships: { top_pools: { data: [{ id: `ton_${POOL}` }] } } } };
    if (u.includes('geckoterminal')) return { data: { attributes: { holders: { count: 25 } } } };
    throw new Error(`unexpected ${u}`);
  },
};
const asked = (re: RegExp) => w.calls.filter((c) => re.test(c)).length;
const rejects = (p: Promise<unknown>, status: number) => assert.rejects(p, (e: unknown) => (e as TokenError).status === status);
const boards: TokenBoard[] = [];
const board = () => {
  const b = new TokenBoard(() => pool, deps);
  boards.push(b);
  return b;
};
/** A list starts a check that nobody waits for: it must not write into the next test. */
const settle = () => Promise.allSettled(boards.splice(0).flatMap((b) => [...(b as unknown as { checking: Map<string, Promise<void>> }).checking.values()]));

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
});
after(() => pool.end());
afterEach(() => settle());
beforeEach(async () => {
  w = {
    now: 1_800_000_000_000, down: null, calls: [], admin: ADMIN,
    pairs: { [PAISA]: [pair(PAISA, 97)], [ANTS]: [pair(ANTS, 470)], [NEW]: [pair(NEW, 90, { pairAddress: eq(raw(0x901)) }), pair(NEW, 60_000)] },
    tonapi: { holders_count: 31, verification: 'whitelist' },
    quiet: [], swaps: [],
    ston: { asset: { symbol: 'NEW', display_name: 'New token', image_url: 'https://asset.ston.fi/x', tags: ['asset:liquidity:no'] } },
    holders: [
      [ADMIN, '400000000000', ['wallet_v5r1']],
      [raw(0x77), '300000000000', ['stonfi_router', 'stonfi_router_v2']],
      [raw(0), '100000000000', []],
      [raw(0x22), '50000000000', ['nft_item']],
      [raw(0x33), '50000000000', []],
    ],
    lp: [[raw(0x22), '750', ['nft_item']], [ADMIN, '250', ['wallet_v4r2']]],
  };
  await pool.query("DELETE FROM ton_tokens WHERE updated_by <> 'migration'; UPDATE ton_tokens SET facts = NULL, facts_at = NULL, visible = true; DELETE FROM ton_token_holders");
});

describe('risk', () => {
  const facts: Facts = { totalSupply: 1, mintable: false, admin: null, adminPct: null, holders: 10, verified: null, top: [], top10Pct: 20, lp: { wallets: 10, contracts: 90, burned: 0 }, tags: [] };
  const market = { liquidityUsd: 50_000, createdAt: '2020-01-01T00:00:00.000Z' } as Market;
  const codes = (f: Facts | null, m: Market | null | undefined) => { const r = riskOf(f, m); return [r.level, ...r.flags.map((x) => `${x.code}${x.serious ? '!' : ''}`)]; };
  test('is low only when everything was checked and fine', () => {
    assert.deepEqual(codes(facts, market), ['low']);
    assert.deepEqual(codes(null, market), ['unknown']);
    assert.deepEqual(codes(facts, undefined), ['unknown'], 'a source that is down is not "no pool"');
  });
  test('one warning is medium, two serious ones or a known scam are high', () => {
    assert.deepEqual(codes({ ...facts, mintable: true }, market), ['medium', 'mintable!']);
    assert.deepEqual(codes({ ...facts, top10Pct: 60 }, market), ['medium', 'top10']);
    assert.deepEqual(codes({ ...facts, mintable: true, top10Pct: 99 }, market), ['high', 'mintable!', 'top10!']);
    assert.deepEqual(codes({ ...facts, tags: ['fake'] }, market), ['high', 'fake!']);
    assert.deepEqual(codes(facts, null), ['medium', 'no_market!']);
    assert.deepEqual(codes({ ...facts, lp: { wallets: 100, contracts: 0, burned: 0 } }, { ...market, liquidityUsd: 90 }), ['medium', 'liquidity!', 'lp_wallets']);
    assert.deepEqual(codes(facts, { ...market, createdAt: new Date().toISOString() }), ['medium', 'new']);
  });
});

describe('a token with a known issuer', () => {
  const USDT = 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs';
  // as read from the network on 2027-01-02
  const facts: Facts = { totalSupply: 1.43e9, mintable: true, admin: 'UQ', adminPct: null, holders: 3_126_261, verified: true, top: [], top10Pct: 81.9972, lp: { wallets: 97.026, contracts: 2.9739, burned: 0 }, tags: [] };
  const market = { liquidityUsd: 3_563_641, createdAt: '2024-10-16T00:45:18.000Z' } as Market;
  const risk = (address: string, f = facts, m = market) => { const r = riskOf(f, m, Date.now(), address); return [r.level, r.issuer, ...r.flags.map((x) => x.code)]; };
  test('its powers are named, not counted', () => {
    assert.deepEqual(risk(USDT), ['low', 'Tether']);
    assert.deepEqual(risk(USDT, { ...facts, tags: ['suspicious'] }, { ...market, liquidityUsd: 90 }), ['high', 'Tether', 'suspicious', 'liquidity'], 'every other rule still counts');
  });
  test('only by its own address: a copy, PAISA and ANTS get the full rules', () => {
    for (const a of [NEW, PAISA, ANTS, 'constructor', '']) assert.deepEqual(risk(a), ['high', undefined, 'mintable', 'top10', 'lp_wallets']);
  });
});

describe('what the chain says', () => {
  test('pools and burned tokens are not counted as holders, and the liquidity is split', async () => {
    const c = (await checkOnChain(NEW, POOL, deps))!;
    assert.equal(c.facts.top10Pct, 50, 'the admin 40, a contract 5 and a wallet 5');
    assert.deepEqual(c.facts.top.map((h) => h.kind), ['wallet', 'pool', 'burned', 'contract', 'wallet']);
    assert.deepEqual(c.facts.lp, { wallets: 25, contracts: 75, burned: 0 });
    assert.deepEqual([c.facts.totalSupply, c.facts.adminPct, c.facts.holders, c.facts.verified, c.facts.mintable], [1000, 40, 31, true, true]);
    assert.ok(c.facts.admin!.startsWith('UQ'));
    assert.equal(c.imageUrl, 'https://asset.ston.fi/x');
  });
  test('a token without an admin cannot be minted, whatever its flag says', async () => {
    for (const a of [null, raw(0)]) {
      w.admin = a;
      const { facts } = (await checkOnChain(NEW, null, deps))!;
      assert.deepEqual([facts.mintable, facts.admin, facts.lp], [false, null, null]);
    }
  });
  test('TonAPI down: holders come from GeckoTerminal, and older answers are kept', async () => {
    w.down = /tonapi/;
    const first = (await checkOnChain(NEW, POOL, deps))!.facts;
    assert.deepEqual([first.holders, first.verified], [25, null]);
    w.down = /tonapi|gecko|ston\.fi/;
    const next = (await checkOnChain(NEW, null, deps, { ...first, tags: ['taxable'] }))!.facts;
    assert.deepEqual([next.holders, next.lp, next.tags], [25, first.lp, ['taxable']]);
    await assert.rejects(checkOnChain(NEW, null, deps), 'warnings that were never read are not "no warnings"');
  });
  test('blacklists', async () => {
    w.tonapi = { verification: 'blacklist' };
    w.ston = { asset: { tags: ['asset:honeypot', 'asset:popular'], taxable: true } };
    assert.deepEqual((await checkOnChain(NEW, null, deps))!.facts.tags.sort(), ['blacklisted', 'honeypot', 'taxable']);
  });
});

describe('the list', () => {
  test('starts with PAISA and ANTS, and many visitors cost one request', async () => {
    const b = board();
    const all = await Promise.all(Array.from({ length: 20 }, () => b.list()));
    assert.deepEqual(all[0].tokens.map((t) => t.symbol), ['PAISA', 'ANTS']);
    assert.equal(asked(/tokens\/v1/), 1);
    const [m] = all[0].tokens.map((t) => t.market!);
    assert.deepEqual([m.priceUsd, m.priceGram, m.change.h24, m.change.h1, m.change.m5], [0.0007, 0.002, -4.5, 0, 0]);
    assert.deepEqual([m.marketCap, m.fdv, m.liquidityUsd, m.volume24h], [450, 500, 48.5, 50]);
    w.now += 61_000;
    await b.list();
    assert.equal(asked(/tokens\/v1/), 2);
  });
  test('keeps the last prices for a while when DexScreener is down, then shows none', async () => {
    const b = board();
    await b.list();
    w.down = /dexscreener/;
    w.now += 120_000;
    assert.equal((await b.list()).tokens[0].market?.priceUsd, 0.0007);
    w.now += 31 * 60_000;
    const t = (await b.list()).tokens[0];
    assert.equal(t.market, null);
    assert.ok(!t.risk!.flags.some((f) => f.code === 'no_market'));
  });
  test('a token page: the first check is waited for, kept in the database, and renewed when old', async () => {
    const t = await board().one(Address.parse(PAISA).toRawString());
    assert.equal(t.risk!.level, 'high', 'our own token gets the same rules');
    assert.equal(t.facts?.holders, 31);
    assert.equal(t.pools.length, 1);
    const masters = asked(/masters/);
    const b = board(); // a server that just started
    assert.equal((await b.one(PAISA)).facts?.holders, 31);
    assert.equal(asked(/masters/), masters);
    w.now += FACTS_MS;
    w.tonapi = { holders_count: 40 };
    assert.equal((await b.one(PAISA)).facts?.holders, 31, 'nobody waits for the newer answer');
    for (let i = 0; i < 100 && (await b.one(PAISA)).facts?.holders !== 40; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal((await b.one(PAISA)).facts?.holders, 40);
    assert.equal(asked(/masters/), masters + 1);
  });
  test('the chain is down: the page still opens, and it is not asked again at once', async () => {
    w.down = /toncenter/;
    const b = board();
    assert.deepEqual([(await b.one(PAISA)).facts, (await b.one(PAISA)).risk!.level], [null, 'unknown']);
    assert.equal(asked(/masters/), 1);
  });
  test('a token that DexScreener forgot after a quiet day keeps its price, from STON.fi', async () => {
    w.pairs = {};
    w.quiet = [
      { address: eq(raw(0x901)), reserve0: '1', reserve1: '1', token0_address: GRAM, lp_total_supply_usd: '9000', tags: ['pool:type:weighted_constant_product'] },
      { address: POOL, reserve0: '5000000000000', reserve1: '10000000000', token0_address: ANTS, lp_total_supply_usd: '458', tags: ['pool:type:constant_product'] },
    ];
    const t = await board().one(ANTS);
    assert.deepEqual([t.market?.address, t.market?.priceGram, t.market?.priceUsd, t.market?.liquidityUsd, t.market?.change.h24, t.market?.buys24h], [POOL, 0.002, 0.0007, 458, 0, 0]);
    assert.equal(t.market?.createdAt, new Date(1_790_000_000_000).toISOString());
    assert.deepEqual(t.pools.map((p) => p.address), [POOL]);
    w.quiet = [];
    assert.equal((await board().one(ANTS)).market, null, 'no pool anywhere');
  });
  test('trades come from the chain, one request a minute for everybody', async () => {
    const swap = (o: object, at = 1_799_990_000) => ({ success: true, start_utime: at, action_id: 'a', transactions: ['q80='], details: { asset_in: null, asset_out: Address.parse(PAISA).toRawString(), dex_incoming_transfer: { amount: '2000000000' }, dex_outgoing_transfer: { amount: '4000000000' }, peer_swaps: [], ...o } });
    w.swaps = [swap({}), { ...swap({}), success: false }, swap({ asset_in: Address.parse(PAISA).toRawString(), asset_out: null }, 100_000)];
    const b = board();
    const [{ trades }] = await Promise.all([b.trades(PAISA), b.trades(PAISA), b.trades(PAISA)]);
    assert.equal(asked(/actions/), 1);
    assert.ok(w.calls.some((c) => c.includes(`account=${POOL}`)));
    assert.deepEqual(trades.map((x) => [x.buy, x.amount, x.usd, x.price, x.tx]), [[true, 4, 0.6, 0.15, 'abcd'], [false, 2, 2, 1, 'abcd']], "GRAM's price at the time: by the hour, before that by the day");
    w.down = /toncenter/;
    w.now += 61_000;
    await assert.rejects(b.trades(PAISA));
    await rejects(b.trades(NEW), 404);
  });
  test("STON.fi's wrapped GRAM counts as GRAM", () => {
    const USDT = 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs';
    const a = { success: true, start_utime: 1, details: { asset_in: Address.parse(USDT).toRawString(), asset_out: Address.parse('EQCM3B12QK1e4yZSf8GtBRT0aLMNyEsBc_DhVfRRtOEffLez').toRawString(), dex_incoming_transfer: { amount: '2000000' }, dex_outgoing_transfer: { amount: '4000000000' } } };
    const gram = tradesOf({ actions: [a] }, GRAM, 9, () => 0.4)[0];
    assert.deepEqual([gram.buy, gram.amount, gram.usd, gram.price], [true, 4, 2, 0.5]);
    const usdt = tradesOf({ actions: [a] }, USDT, 6, () => 0.5)[0];
    assert.deepEqual([usdt.buy, usdt.amount, usdt.usd], [false, 2, 2]);
  });
  test('of a swap through several pools only the step with this token counts', () => {
    const other = raw(0x55);
    const hop = { success: true, start_utime: 1, details: { asset_in: null, asset_out: other, peer_swaps: [{ asset_in: null, amount_in: '1000000000', asset_out: Address.parse(NEW).toRawString(), amount_out: '500' }, { asset_in: Address.parse(NEW).toRawString(), amount_in: '500', asset_out: other, amount_out: '7' }] } };
    const [t] = tradesOf({ actions: [hop] }, NEW, 2, () => 3);
    assert.deepEqual([t.buy, t.amount, t.usd], [true, 5, 3]);
    const [u] = tradesOf({ actions: [hop] }, eq(other), 0, () => 3);
    assert.deepEqual([u.buy, u.amount, u.usd, u.price], [true, 7, null, null], 'paid with something that has no known price');
  });
  test('facts kept before the newer ones existed are read again, and holders are kept by the day', async () => {
    await board().one(PAISA);
    await pool.query(`UPDATE ton_tokens SET facts = facts - 'codeHash' - 'creator' WHERE address = $1`, [PAISA]);
    w.now += 86_400_000;
    w.tonapi = { holders_count: 40 };
    const b = board();
    assert.equal((await b.one(PAISA)).facts?.codeHash, undefined, 'nobody waits for it');
    while ((await b.one(PAISA)).facts?.codeHash === undefined) await new Promise((r) => setTimeout(r, 5));
    const t = await b.one(PAISA);
    assert.ok(t.facts?.creator?.startsWith('UQ') && t.facts.codeHash !== undefined);
    assert.deepEqual(t.history.map((h) => h.holders), [31, 40]);
  });
  test('only chosen tokens have a page', async () => {
    await rejects(board().one(NEW), 404);
    await rejects(board().one('nonsense'), 404);
  });
});

describe('admin', () => {
  test('adds a token by its address, in any form, once', async () => {
    const b = board();
    await b.add(` ${Address.parse(NEW).toString({ bounceable: false })} `, 'admin');
    const t = await b.one(NEW);
    assert.deepEqual([t.symbol, t.name, t.about.en, t.market?.liquidityUsd, t.risk!.level], ['NEW', 'New token', 'What it is', 30_000, 'medium']);
    await rejects(b.add(NEW, 'admin'), 409);
    await rejects(b.add('hello', 'admin'), 400);
    await rejects(b.add(eq(raw(0xdead1)), 'admin'), 404);
    w.down = /toncenter/;
    await rejects(b.add(eq(raw(0xabd)), 'admin'), 503);
  });
  test('GRAM, the coin of the network, has a market but no contract to check', async () => {
    const b = board();
    await b.add(GRAM, 'admin');
    const t = await b.one(GRAM);
    assert.deepEqual([t.symbol, t.native, t.risk, t.facts, t.holders, t.imageUrl], ['GRAM', true, null, null, null, 'https://asset.ston.fi/x']);
    assert.deepEqual([t.market?.priceUsd, t.market?.change, t.market?.marketCap, t.market?.liquidityUsd, t.market?.supply, t.market?.address], [0.36, { m5: 0.5, h1: 0.5, h6: 0.5, h24: -2.6 }, 1800, 42, 5000, POOL]);
    assert.deepEqual(t.pools.map((p) => [p.quote, p.dex, p.priceUsd]), [['USD₮', 'dedust', 0.36], ['NOT', 'dedust', 0.36]]);
    await b.recheck(GRAM);
    assert.equal(asked(/toncenter|tonapi/), 0);
    assert.ok(!w.calls.some((c) => c.includes('dexscreener') && c.includes(GRAM)));
    await rejects(b.add(GRAM, 'admin'), 409);
    w.down = /gecko/;
    w.now += 61_000;
    assert.equal((await b.one(GRAM)).market?.marketCap, 1800, 'older numbers stay');
    w.down = /binance|gecko/;
    const other = board();
    assert.equal((await other.one(GRAM)).market, null);
    w.down = /gecko/;
    w.now += 61_000;
    assert.deepEqual([(await other.one(GRAM)).market?.priceUsd, (await other.one(GRAM)).market?.liquidityUsd], [0.36, null], 'unknown is not zero');
  });
  test('hides, moves, edits and removes', async () => {
    const b = board();
    await b.add(NEW, 'admin');
    const order = async () => (await b.adminList()).tokens.map((t) => t.symbol);
    await b.move(NEW, true, 'admin');
    await b.move(PAISA, true, 'admin');
    assert.deepEqual(await order(), ['PAISA', 'NEW', 'ANTS']);
    await b.setVisible(NEW, false, 'admin');
    assert.deepEqual((await b.list()).tokens.map((t) => t.symbol), ['PAISA', 'ANTS']);
    await rejects(b.one(NEW), 404);
    await b.setVisible(NEW, true, 'admin');
    await b.save({ address: NEW, aboutFa: 'توکن نو', aboutEn: '', website: 'example.com', telegram: '@newtoken', twitter: 'https://x.com/new' }, 'admin');
    const t = await b.one(NEW);
    assert.deepEqual(t.links, { website: 'https://example.com/', telegram: 'https://t.me/newtoken', twitter: 'https://x.com/new' });
    assert.deepEqual(t.about, { fa: 'توکن نو', en: '' });
    await b.remove(NEW);
    assert.deepEqual(await order(), ['PAISA', 'ANTS']);
    await rejects(b.remove(NEW), 404);
    await pool.query("UPDATE ton_tokens SET updated_by = 'migration', position = CASE symbol WHEN 'PAISA' THEN 1 ELSE 2 END");
  });
  test('links only lead where they say', () => {
    for (const [k, v] of [['website', 'javascript:alert(1)'], ['website', 'https://a@evil.com'], ['telegram', 'https://evil.com/t.me'], ['twitter', 'https://t.me/x'], ['website', 'localhost']] as const) assert.throws(() => linkOf(k, v));
    assert.equal(linkOf('website', 'http://a.com/x'), 'https://a.com/x');
    assert.equal(linkOf('telegram', ''), '');
  });
});
