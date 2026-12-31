/**
 * USD price of every token on the exchange, for showing what a balance is worth (never for trading or limits).
 *
 * A token's price is, in this order:
 *   1. this exchange's own price: a price the admin set, or a pool here that makes its own price (KAFN/USDT),
 *   2. the outside price. The markets that follow the outside price use this same number,
 *   3. the last trade here.
 * A price that cannot be read right now keeps its last value for a while, so a balance does not lose its value
 * because one source missed an answer.
 */
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { loadPool, spotPrice, type Pool } from './amm.ts';
import { getTickers, listMarkets } from './engine.ts';
import { cachedMarket } from './marketCache.ts';
import { assetUsdPrice, livePrice, type OracleAsset } from './oracle.ts';

const STABLES = new Set(['USDT', 'USDC', 'USDE', 'FDUSD', 'DAI']);
const CACHE_MS = 20_000;
const KEEP_MS = 60 * 60_000;
const WAIT_MS = 6000;

interface Market {
  symbol: string;
  base: string;
  quote: string;
  priceDecimals: number;
  priceBaseDecimals: number;
  pool: Pool | null;
  last: string | null;
}

/** Tokens and markets, from memory like the other public market data. */
const catalog = (db: pg.Pool) =>
  cachedMarket('display-prices', async () => {
    const [assets, markets, tickers] = await Promise.all([
      db.query<OracleAsset>('SELECT code, chain, decimals, contract_address FROM assets'),
      listMarkets(db),
      getTickers(db),
    ]);
    const last = new Map(tickers.map((t) => [t.symbol, t.last]));
    const rows = await Promise.all(
      markets.map(async (m): Promise<Market> => ({
        symbol: m.symbol,
        base: m.base_asset,
        quote: m.quote_asset,
        priceDecimals: m.price_decimals,
        priceBaseDecimals: m.price_base_decimals,
        pool: await loadPool(db, m.symbol),
        last: last.get(m.symbol) ?? null,
      })),
    );
    // markets in dollars first: their price needs no second price
    rows.sort((a, b) => Number(STABLES.has(b.quote)) - Number(STABLES.has(a.quote)));
    return { assets: assets.rows, markets: rows };
  });

const orNull = <T,>(p: Promise<T>): Promise<T | null> => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), WAIT_MS)));
  return Promise.race([p.catch(() => null), late]).finally(() => clearTimeout(timer));
};
const good = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

const known = new Map<string, { usd: number; at: number }>();

async function load(db: pg.Pool): Promise<Record<string, number>> {
  const { assets, markets } = await catalog(db);

  const outside = new Map<string, Promise<number | null>>();
  const outsideUsd = (a: OracleAsset) => {
    let p = outside.get(a.code);
    if (!p) {
      p = STABLES.has(a.code) ? Promise.resolve(1) : orNull(assetUsdPrice(a)).then((x) => (good(x?.usd) ? x.usd : null));
      outside.set(a.code, p);
    }
    return p;
  };

  /** This exchange's own price in the market's quote token; null when the market follows the outside price. */
  const ownPrice = async (m: Market): Promise<number | null> => {
    const live = await orNull(livePrice(m.symbol, db, { display: true }));
    if (live) return live.source === 'manual' ? Number(live.price) / 10 ** m.priceDecimals : null;
    const p = m.pool;
    if (!p?.enabled || p.priceMode === 'oracle' || p.routeMarket || p.x <= 0n || p.y <= 0n) return null;
    return Number(spotPrice(p, m.priceBaseDecimals)) / 10 ** m.priceDecimals;
  };

  const fresh = (code: string, usd: number) => {
    known.set(code, { usd, at: Date.now() });
    return usd;
  };

  /** `above`: the tokens being priced through this one, so two tokens never wait for each other. */
  const usdOf = async (code: string, above: string[] = []): Promise<number | null> => {
    if (STABLES.has(code)) return 1;
    const a = assets.find((x) => x.code === code);
    if (!a || above.includes(code)) return null;
    const mine = markets.filter((m) => m.base === code);
    const inUsd = async (m: Market, price: number | null) => {
      if (!good(price)) return null;
      const q = await usdOf(m.quote, [...above, code]);
      return good(q) ? price * q : null;
    };
    for (const m of mine) {
      const usd = await inUsd(m, await ownPrice(m));
      if (good(usd)) return fresh(code, usd);
    }
    const world = await outsideUsd(a);
    if (good(world)) return fresh(code, world);
    const kept = known.get(code);
    if (kept && Date.now() - kept.at < KEEP_MS) return kept.usd;
    for (const m of mine) {
      const usd = await inUsd(m, m.last === null ? null : Number(m.last) / 10 ** m.priceDecimals);
      if (good(usd)) return usd;
    }
    return null;
  };

  const out: Record<string, number> = {};
  await Promise.all(
    assets.map(async (a) => {
      const usd = await usdOf(a.code);
      if (good(usd)) out[a.code] = usd;
    }),
  );
  return out;
}

let cache: { at: number; value: Promise<Record<string, number>> } | null = null;

/** Token code -> USD per whole token. Tokens without any price are left out. */
export function displayPrices(db: pg.Pool = getPool()): Promise<Record<string, number>> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  const entry = { at: Date.now(), value: load(db) };
  cache = entry;
  entry.value.catch(() => {
    if (cache === entry) cache = null;
  });
  return entry.value;
}

/** Tests: forget the short cache, and the kept prices too when asked. */
export function resetDisplayPrices(keepKnown = false) {
  cache = null;
  if (!keepKnown) known.clear();
}
