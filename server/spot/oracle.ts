/**
 * Live reference prices for the spot markets ("oracle"), kept in memory only.
 *
 * Each market's price is base USD / quote USD, from outside markets:
 *   - stablecoins (USDT, USDC) count as 1 USD,
 *   - native coins (GRAM/TON, BNB) come from the big exchanges (Binance public data, then OKX),
 *     TON falls back to STON.fi / CoinGecko,
 *   - TON jettons come from STON.fi: its USD price, else the token's GRAM pool there (then DexScreener); a pair of
 *     such a token against GRAM is that pool's price itself,
 *   - BSC tokens come from DexScreener (the most liquid pair of that contract).
 * A market can instead use a price the admin sets (source 'manual') or none at all ('off').
 *
 * Nothing here writes to the database. For display (opts.display) the settings kept in memory are enough, so the
 * database can sleep while people watch prices; for trading they are at most 30 s old and the scale is re-checked. Prices are fetched lazily: at most one outside
 * request per asset every few seconds, however many users are watching.
 *
 * Safety for the house pool: a price is only "tradable" when it is fresh (FRESH_MS) and not a sudden jump.
 * A move bigger than max_jump_bps from the last accepted price must be seen JUMP_CONFIRMATIONS times in a
 * row before it is accepted; until then the house pool does not trade.
 */
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { displayMaxAge } from './marketCache.ts';
import { toUnits, tonPrice, usdPrice as stonfiUsdPrice } from './mmPrices.ts';
import {
  fillGaps,
  pairCandles,
  pickGeckoPool,
  settleSinceLastTrade,
  withLivePrice,
  type Candle,
  type GeckoPools,
  type Leg,
} from '../../src/lib/candles.ts';

let SAMPLE_MS = 5_000;
/** Tests: how often an outside price may be fetched again. */
export function setSampleMs(ms: number) {
  SAMPLE_MS = ms;
}
export const FRESH_MS = 60_000;
export const JUMP_CONFIRMATIONS = 3;
const CFG_MS = 30_000;
const STABLES = new Set(['USDT', 'USDC', 'USDE', 'FDUSD', 'DAI']);

export type FeedSource = 'auto' | 'manual' | 'off';

export interface FeedConfig {
  market: string;
  base: OracleAsset;
  quote: OracleAsset;
  source: FeedSource;
  manualPrice: bigint | null;
  maxJumpBps: number;
  /** prices are in 10^-priceDecimals quote tokens per whole base (markets.price_decimals) */
  priceDecimals: number;
}

export interface OracleAsset {
  code: string;
  chain: string;
  decimals: number;
  contract_address: string | null;
}

export interface LivePrice {
  /** quote smallest units per 1 whole base token */
  price: bigint;
  /** when this price was accepted (ms) */
  at: number;
  source: string;
  /** ok | jump (a big move waiting for confirmation) | stale (no fresh price) */
  status: 'ok' | 'jump' | 'stale' | 'disputed';
  message: string | null;
  /** true when the house pool may trade at this price */
  tradable: boolean;
  /** a big move seen but not confirmed yet (status 'jump'): its price */
  pending?: bigint | null;
}

/* ------------------------------------------------------------------------------------------ */
/* outside requests                                                                           */
/* ------------------------------------------------------------------------------------------ */

type Fetcher = (url: string, init?: { headers?: Record<string, string> }) => Promise<unknown>;

const defaultFetch: Fetcher = async (url, init) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(6000), headers: { accept: 'application/json', ...(init?.headers || {}) } });
  if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
  return r.json();
};
let getJson: Fetcher = defaultFetch;

/**
 * GeckoTerminal allows about 30 calls a minute. After a deploy every DEX pair needs its history at once; without this
 * queue most of those calls were refused, and their retries kept the limit used up, so the 24 h change stayed blank.
 * A few calls go out at once, the rest every GECKO_GAP_MS; after a refusal all of them wait.
 */
const GECKO_GAP_MS = 2_500;
const GECKO_BURST = 6;
const GECKO_PAUSE_MS = 20_000;
let geckoNext = 0;
async function geckoJson(url: string): Promise<unknown> {
  if (getJson !== defaultFetch) return getJson(url, { headers: GECKO_HEADERS });
  geckoNext = Math.max(geckoNext, Date.now() - (GECKO_BURST - 1) * GECKO_GAP_MS) + GECKO_GAP_MS;
  const wait = geckoNext - GECKO_GAP_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  try {
    return await getJson(url, { headers: GECKO_HEADERS });
  } catch (err) {
    if (/answered 429/.test((err as Error).message)) geckoNext = Math.max(geckoNext, Date.now() + GECKO_PAUSE_MS);
    throw err;
  }
}

/** Tests: replace the HTTP layer and/or the USD price function. */
export function setOracleFetch(f: Fetcher | null) {
  getJson = f ?? defaultFetch;
}
type Usd = {
  usd: number;
  source: string;
  disputed?: string;
  /** price in GRAM, when it was read from the token's STON.fi GRAM pool */
  inGram?: number | null;
};
type UsdFn = (a: OracleAsset) => Promise<Usd>;
let usdOverride: UsdFn | null = null;
export function setUsdPriceFn(f: UsdFn | null) {
  usdOverride = f;
}

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};
const isNative = (a: OracleAsset) => !a.contract_address?.trim() || /^EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c$/.test(a.contract_address.trim());
/**
 * Exchange tickers to try, in order. TON was renamed GRAM: the old TON pairs can linger with a frozen price,
 * so GRAM is tried first and every ticker must show recent trading (see cexUsd).
 */
const cexSymbols = (a: OracleAsset) => (a.code === 'GRAM' || a.code === 'TON' ? ['GRAM', 'TON'] : [a.code]);
/** A ticker / candle older than this, or with no trades, is a dead market and is ignored. */
const CEX_MAX_AGE_MS = 15 * 60_000;
/** Two sources further apart than this: the house does not trade until they agree again. */
export const MAX_SOURCE_GAP = 0.05;

async function cexUsdOne(sym: string): Promise<{ usd: number; source: string }> {
  try {
    const d = (await getJson(`https://data-api.binance.vision/api/v3/ticker/24hr?symbol=${sym}USDT`)) as {
      lastPrice?: string;
      count?: number;
      closeTime?: number;
    };
    const p = num(d.lastPrice);
    if (p && Number(d.count) > 0 && Date.now() - Number(d.closeTime) < CEX_MAX_AGE_MS) return { usd: p, source: 'binance' };
  } catch {
    /* try the next one */
  }
  const d = (await getJson(`https://www.okx.com/api/v5/market/ticker?instId=${sym}-USDT`)) as {
    data?: Array<{ last?: string; ts?: string; vol24h?: string }>;
  };
  const t = d.data?.[0];
  const p = num(t?.last);
  if (!p || !(Number(t?.vol24h) > 0) || Date.now() - Number(t?.ts) > CEX_MAX_AGE_MS) throw new Error(`No live exchange price for ${sym}`);
  return { usd: p, source: 'okx' };
}

async function cexUsd(a: OracleAsset): Promise<{ usd: number; source: string }> {
  let last: unknown = null;
  for (const sym of cexSymbols(a)) {
    try {
      return await cexUsdOne(sym);
    } catch (err) {
      last = err;
    }
  }
  throw last instanceof Error ? last : new Error(`No live exchange price for ${a.code}`);
}

/** BEP20 contracts that are the big coins themselves (priced like the coin on the big exchanges). */
const BSC_MAJORS: Record<string, string> = {
  '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c': 'BNB', // WBNB
  '0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c': 'BTC', // BTCB
  '0x2170ed0880ac9a755fd29b2688956bd959f933f8': 'ETH', // ETH (Binance-Peg)
  '0x76a797a59ba2c17726896976b7b3747bfd1d220f': 'TON', // TON (Binance-Peg), now GRAM; checked for live trading
};

const gap = (x: number, y: number) => Math.abs(x - y) / Math.min(x, y);

async function dexscreenerUsd(a: OracleAsset): Promise<{ usd: number; source: string }> {
  const addr = a.contract_address!.trim();
  const d = (await getJson(`https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(addr)}`)) as {
    pairs?: Array<{ chainId?: string; priceUsd?: string; baseToken?: { address?: string }; liquidity?: { usd?: number } }>;
  };
  const chain = a.chain === 'BSC' ? 'bsc' : 'ton';
  const best = (d.pairs || [])
    .filter((p) => p.chainId === chain && p.baseToken?.address?.toLowerCase() === addr.toLowerCase() && num(p.priceUsd))
    .sort((x, y) => (y.liquidity?.usd || 0) - (x.liquidity?.usd || 0))[0];
  if (!best) throw new Error(`No DEX price for ${a.code}`);
  return { usd: Number(best.priceUsd), source: 'dexscreener' };
}

async function resolveUsd(a: OracleAsset): Promise<Usd> {
  if (usdOverride) return usdOverride(a);
  if (STABLES.has(a.code)) return { usd: 1, source: 'stable' };
  if (a.chain === 'INTERNAL') throw new Error(`${a.code} has no outside market`);
  if (isNative(a) && a.chain === 'TON') {
    // the TON network coin (GRAM): STON.fi first, checked against the big exchanges
    const [dex, cex] = await Promise.all([
      stonfiUsdPrice({ code: 'TON', decimals: 9, contract_address: null }).catch(() => null),
      cexUsd(a).catch(() => null),
    ]);
    if (dex && cex && gap(dex, cex.usd) > MAX_SOURCE_GAP) {
      return { usd: dex, source: 'stonfi', disputed: `STON.fi ${dex} and ${cex.source} ${cex.usd} disagree` };
    }
    if (dex) return { usd: dex, source: cex ? `stonfi+${cex.source}` : 'stonfi' };
    if (cex) return cex;
    throw new Error(`No price for ${a.code} from STON.fi or the exchanges`);
  }
  if (isNative(a)) return cexUsd(a);
  if (a.chain === 'BSC') {
    // wrapped majors on BSC follow their big-exchange price; any other BEP20 token its most liquid DEX pair
    const major = BSC_MAJORS[a.contract_address!.trim().toLowerCase()];
    if (major) {
      try {
        return await cexUsd({ ...a, code: major });
      } catch {
        /* fall back to the DEX price */
      }
    }
    return dexscreenerUsd(a);
  }
  if (a.chain === 'TON') {
    try {
      return { ...(await tonPrice(a)), source: 'stonfi' };
    } catch {
      return dexscreenerUsd(a);
    }
  }
  return dexscreenerUsd(a);
}

const usdCache = new Map<string, Usd & { at: number }>();
const inflight = new Map<string, Promise<Usd>>();

async function assetUsd(a: OracleAsset): Promise<Usd> {
  const key = `${a.chain}:${a.contract_address?.trim() || a.code}`;
  const hit = usdCache.get(key);
  if (hit && Date.now() - hit.at < SAMPLE_MS) return hit;
  let p = inflight.get(key);
  if (!p) {
    p = resolveUsd(a)
      .then((v) => {
        usdCache.set(key, { ...v, at: Date.now() });
        return v;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}

/** USD price of one token and where it came from (for the admin token list). */
export async function assetUsdPrice(a: OracleAsset): Promise<{ usd: number; source: string; disputed?: string }> {
  return assetUsd(a);
}

/* ------------------------------------------------------------------------------------------ */
/* settings (read from the database at most every 30 s)                                       */
/* ------------------------------------------------------------------------------------------ */

let cfgCache: { at: number; map: Map<string, FeedConfig> } | null = null;
let cfgLoading: Promise<Map<string, FeedConfig>> | null = null;

export async function loadFeedConfigs(db: pg.Pool | pg.PoolClient = getPool(), force = false, maxAgeMs = CFG_MS): Promise<Map<string, FeedConfig>> {
  if (!force && cfgCache && Date.now() - cfgCache.at < maxAgeMs) return cfgCache.map;
  if (!force && cfgLoading) return cfgLoading;
  const run = (async () => {
    const r = await db.query<{
      symbol: string;
      b_code: string; b_chain: string; b_dec: number; b_addr: string | null;
      q_code: string; q_chain: string; q_dec: number; q_addr: string | null;
      source: FeedSource | null; manual_price: string | null; max_jump_bps: number | null; p_dec: number;
    }>(
      `SELECT m.symbol, b.code AS b_code, b.chain AS b_chain, b.decimals AS b_dec, b.contract_address AS b_addr,
              q.code AS q_code, q.chain AS q_chain, q.decimals AS q_dec, q.contract_address AS q_addr,
              f.source, f.manual_price::text, f.max_jump_bps, m.price_decimals AS p_dec
         FROM markets m JOIN assets b ON b.code = m.base_asset JOIN assets q ON q.code = m.quote_asset
         LEFT JOIN market_price_feeds f ON f.market = m.symbol`,
    );
    const map = new Map<string, FeedConfig>();
    for (const x of r.rows) {
      map.set(x.symbol, {
        market: x.symbol,
        base: { code: x.b_code, chain: x.b_chain, decimals: x.b_dec, contract_address: x.b_addr },
        quote: { code: x.q_code, chain: x.q_chain, decimals: x.q_dec, contract_address: x.q_addr },
        source: x.source ?? 'auto',
        manualPrice: x.manual_price ? BigInt(x.manual_price) : null,
        maxJumpBps: x.max_jump_bps ?? 1500,
        priceDecimals: x.p_dec ?? x.q_dec,
      });
    }
    cfgCache = { at: Date.now(), map };
    return map;
  })().finally(() => {
    cfgLoading = null;
  });
  cfgLoading = run;
  return run;
}

/** Call after an admin changes a feed, so the next request sees it at once. */
export function invalidateFeedConfigs() {
  cfgCache = null;
}

/** Forget a market's accepted price and chart ticks (after its price scale changed). */
export function resetMarketPrice(symbol: string) {
  cfgCache = null;
  states.delete(symbol);
  ticks.delete(symbol);
}

/* ------------------------------------------------------------------------------------------ */
/* live price per market                                                                       */
/* ------------------------------------------------------------------------------------------ */

interface MarketState {
  accepted: { price: bigint; at: number; source: string } | null;
  pending: { price: bigint; count: number } | null;
  lastTry: number;
  error: string | null;
  /** sources disagree: the price is shown but the house does not trade */
  disputed: string | null;
  sampling: Promise<void> | null;
  /** the price scale these prices are on */
  priceDecimals: number;
}
const states = new Map<string, MarketState>();
/** Recent accepted prices per market (for the chart when there is no outside candle history). */
const ticks = new Map<string, Array<{ t: number; p: number }>>();

const absDiff = (a: bigint, b: bigint) => (a > b ? a - b : b - a);
const movedMore = (a: bigint, b: bigint, bps: number) => absDiff(a, b) * 10000n > BigInt(bps) * b;

function remember(symbol: string, price: bigint, decimals: number) {
  const list = ticks.get(symbol) || [];
  list.push({ t: Date.now(), p: Number(price) / 10 ** decimals });
  if (list.length > 5000) list.splice(0, list.length - 5000);
  ticks.set(symbol, list);
}

/** Price of 1 base in quote. A token priced from its GRAM pool keeps that pool's exact price against GRAM. */
function crossPrice(cfg: FeedConfig, b: Usd, q: Usd): number {
  const isGram = (a: OracleAsset) => a.chain === 'TON' && isNative(a);
  const bg = isGram(cfg.base) ? 1 : b.inGram;
  const qg = isGram(cfg.quote) ? 1 : q.inGram;
  return bg && qg ? bg / qg : b.usd / q.usd;
}

async function sample(cfg: FeedConfig, st: MarketState) {
  st.lastTry = Date.now();
  try {
    const [b, q] = await Promise.all([assetUsd(cfg.base), assetUsd(cfg.quote)]);
    const price = toUnits(crossPrice(cfg, b, q), cfg.priceDecimals);
    if (price <= 0n) throw new Error('Price rounds to 0');
    const source = q.source === 'stable' || q.source === b.source ? b.source : `${b.source}+${q.source}`;
    const prev = st.accepted;
    const recent = prev && Date.now() - prev.at < 5 * 60_000;
    if (recent && movedMore(price, prev!.price, cfg.maxJumpBps)) {
      const same = st.pending && !movedMore(price, st.pending.price, Math.max(50, Math.floor(cfg.maxJumpBps / 4)));
      const count = same ? st.pending!.count + 1 : 1;
      if (count < JUMP_CONFIRMATIONS) {
        st.pending = { price, count };
        st.error = `price moved from ${prev!.price} to ${price}; waiting for confirmation (${count}/${JUMP_CONFIRMATIONS})`;
        return;
      }
    }
    st.pending = null;
    st.disputed = b.disputed || q.disputed || null;
    st.error = st.disputed;
    st.accepted = { price, at: Date.now(), source };
    remember(cfg.market, price, cfg.priceDecimals);
  } catch (err) {
    st.error = err instanceof Error ? err.message : String(err);
  }
}

/**
 * The live price of a market, or null when it has none (source off, or never priced).
 * Waits for an outside request only when there is no usable price yet; otherwise refreshes in the background.
 * display: for showing only, never for trading. Skips the database check of the price scale.
 */
export async function livePrice(symbol: string, db: pg.Pool | pg.PoolClient = getPool(), opts: { wait?: boolean; display?: boolean } = {}): Promise<LivePrice | null> {
  let cfg = (await loadFeedConfigs(db, false, opts.display ? displayMaxAge() : CFG_MS)).get(symbol);
  if (cfg && !opts.display) {
    // another server instance may have changed this market's price scale (price decimals) since the settings
    // were cached: a price on the old scale must never be used on the new one
    const cur = await db.query<{ price_decimals: number }>('SELECT price_decimals FROM markets WHERE symbol = $1', [symbol]);
    const pd = cur.rows[0]?.price_decimals;
    if (pd !== undefined && pd !== cfg.priceDecimals) {
      resetMarketPrice(symbol);
      cfg = (await loadFeedConfigs(db, true)).get(symbol);
    }
  }
  if (!cfg || cfg.source === 'off') return null;
  if (cfg.source === 'manual') {
    if (!cfg.manualPrice) return null;
    return { price: cfg.manualPrice, at: Date.now(), source: 'manual', status: 'ok', message: null, tradable: true };
  }
  let st = states.get(symbol);
  if (!st || st.priceDecimals !== cfg.priceDecimals) {
    st = { accepted: null, pending: null, lastTry: 0, error: null, disputed: null, sampling: null, priceDecimals: cfg.priceDecimals };
    states.set(symbol, st);
    ticks.delete(symbol);
  }
  const s = st;
  if (Date.now() - s.lastTry >= SAMPLE_MS && !s.sampling) {
    s.sampling = sample(cfg, s).finally(() => {
      s.sampling = null;
    });
  }
  const usable = () => s.accepted && Date.now() - s.accepted.at < FRESH_MS && !s.pending;
  if (s.sampling && (opts.wait || !usable())) await s.sampling;
  if (!s.accepted) return null;
  const fresh = Date.now() - s.accepted.at < FRESH_MS;
  const status: LivePrice['status'] = s.pending ? 'jump' : !fresh ? 'stale' : s.disputed ? 'disputed' : 'ok';
  return {
    price: s.accepted.price,
    at: s.accepted.at,
    source: s.accepted.source,
    status,
    message: s.error,
    tradable: status === 'ok',
    pending: s.pending?.price ?? null,
  };
}

/**
 * Price a pool may trade at, by its own guard setting. jumpGuard on: only a confirmed, fresh, undisputed price
 * (like tradablePrice). jumpGuard off: an unconfirmed jump is traded at the new price at once, and a dispute
 * between sources does not stop it; a stale price never trades. `onGuard` hears when the guard was skipped.
 */
export async function poolTradePrice(
  symbol: string,
  db: pg.Pool | pg.PoolClient,
  jumpGuard: boolean,
  onGuard?: (kind: 'jump' | 'disputed', message: string) => void,
): Promise<bigint | null> {
  if (jumpGuard) return tradablePrice(symbol, db);
  const p = await livePrice(symbol, db, { wait: true }).catch(() => null);
  if (!p || p.status === 'stale') return null;
  if (p.status === 'jump' && p.pending) {
    onGuard?.('jump', p.message || `price jumped to ${p.pending}`);
    return p.pending;
  }
  if (p.status === 'disputed') onGuard?.('disputed', p.message || 'sources disagree');
  return p.price;
}

/* ---- DEX liquidity (decides whether a project pool follows the DEX price) ---- */

const LIQ_MS = 10 * 60_000;
const liqCache = new Map<string, { usd: number; at: number }>();
type LiqFn = (a: OracleAsset) => Promise<number>;
let liqOverride: LiqFn | null = null;
/** Tests: replace the DEX liquidity lookup. */
export function setDexLiquidityFn(f: LiqFn | null) {
  liqOverride = f;
  liqCache.clear();
}

async function fetchDexLiquidity(a: OracleAsset): Promise<number> {
  const addr = (a.contract_address || '').trim();
  if (!addr) return 0;
  const d = (await getJson(`https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(addr)}`)) as {
    pairs?: Array<{ chainId?: string; baseToken?: { address?: string }; quoteToken?: { address?: string }; liquidity?: { usd?: number } }>;
  };
  const chain = a.chain === 'BSC' ? 'bsc' : 'ton';
  const same = (x?: string) => !!x && x.toLowerCase() === addr.toLowerCase();
  let best = 0;
  for (const p of d.pairs || []) {
    if (p.chainId !== chain || !(same(p.baseToken?.address) || same(p.quoteToken?.address))) continue;
    best = Math.max(best, Number(p.liquidity?.usd) || 0);
  }
  return best;
}

/**
 * USD liquidity of the market's base token in its most liquid DEX pool (cached 10 minutes; 0 when none or
 * unknown). Only for project pools in auto mode, right before a trade.
 */
export async function dexLiquidityUsd(symbol: string, db: pg.Pool | pg.PoolClient = getPool()): Promise<number> {
  const cfg = (await loadFeedConfigs(db)).get(symbol);
  if (!cfg) return 0;
  const key = `${cfg.base.chain}:${cfg.base.contract_address || cfg.base.code}`;
  const hit = liqCache.get(key);
  if (hit && Date.now() - hit.at < LIQ_MS) return hit.usd;
  let usd = 0;
  try {
    usd = await (liqOverride ?? fetchDexLiquidity)(cfg.base);
  } catch {
    usd = hit?.usd ?? 0; // keep the last known value through a hiccup
  }
  liqCache.set(key, { usd, at: Date.now() });
  return usd;
}

/** Price the house pool may trade at right now, or null (no price, stale, or an unconfirmed jump). */
export async function tradablePrice(symbol: string, db: pg.Pool | pg.PoolClient = getPool()): Promise<bigint | null> {
  const p = await livePrice(symbol, db, { wait: true }).catch(() => null);
  return p?.tradable ? p.price : null;
}

/** Tests. */
export function resetOracle() {
  states.clear();
  ticks.clear();
  usdCache.clear();
  inflight.clear();
  cfgCache = null;
  candleCache.clear();
  poolAddr.clear();
  liqCache.clear();
}

/* ------------------------------------------------------------------------------------------ */
/* candles from outside markets                                                                */
/* ------------------------------------------------------------------------------------------ */

export const INTERVAL_SEC: Record<string, number> = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 };
const OKX_BAR: Record<string, string> = { '1m': '1m', '5m': '5m', '15m': '15m', '1h': '1H', '4h': '4H', '1d': '1Dutc' };
const GT_TF: Record<string, [string, number]> = {
  '1m': ['minute', 1], '5m': ['minute', 5], '15m': ['minute', 15], '1h': ['hour', 1], '4h': ['hour', 4], '1d': ['day', 1],
};

const candleCache = new Map<string, { at: number; loadedAt: number; data: Candle[]; p?: Promise<Candle[]> }>();
const poolAddr = new Map<string, { at: number; pool: ReturnType<typeof pickGeckoPool> }>();

const toCandle = (row: unknown[], tMs: boolean): Candle | null => {
  const t = Number(row[0]);
  const [o, h, l, c] = [num(row[1]), num(row[2]), num(row[3]), num(row[4])];
  if (!Number.isFinite(t) || !o || !h || !l || !c) return null;
  return { t: tMs ? Math.floor(t / 1000) : t, o, h, l, c };
};

/** A candle series whose last bucket is long past is a dead (e.g. renamed) market. */
function freshSeries(c: Candle[], interval: string): boolean {
  const last = c[c.length - 1];
  return !!last && Date.now() / 1000 - last.t < Math.max(3 * INTERVAL_SEC[interval], CEX_MAX_AGE_MS / 1000);
}

async function cexCandles(sym: string, interval: string, limit: number): Promise<Candle[]> {
  try {
    const rows = (await getJson(
      `https://data-api.binance.vision/api/v3/klines?symbol=${sym}USDT&interval=${interval}&limit=${Math.min(1000, limit)}`,
    )) as unknown[][];
    const out = rows.map((r) => toCandle(r, true)).filter((x): x is Candle => !!x);
    if (freshSeries(out, interval)) return out;
  } catch {
    /* next */
  }
  const d = (await getJson(
    `https://www.okx.com/api/v5/market/candles?instId=${sym}-USDT&bar=${OKX_BAR[interval]}&limit=${Math.min(300, limit)}`,
  )) as { data?: unknown[][] };
  const out = (d.data || []).map((r) => toCandle(r, true)).filter((x): x is Candle => !!x).reverse();
  if (!freshSeries(out, interval)) throw new Error(`No live candles for ${sym}`);
  return out;
}

const GECKO_HEADERS = { accept: 'application/json;version=20230302' };

/** The pool a DEX token's history comes from (looked up again every 6 hours). */
async function dexPool(a: OracleAsset) {
  const net = a.chain === 'BSC' ? 'bsc' : 'ton';
  const addr = a.contract_address!.trim();
  let pa = poolAddr.get(addr);
  if (!pa || Date.now() - pa.at > 6 * 3600_000) {
    const d = (await geckoJson(`https://api.geckoterminal.com/api/v2/networks/${net}/tokens/${encodeURIComponent(addr)}/pools?page=1`)) as GeckoPools;
    pa = { at: Date.now(), pool: pickGeckoPool(d, net) };
    poolAddr.set(addr, pa);
  }
  if (!pa.pool) throw new Error(`No DEX pool for ${a.code}`);
  return { net, addr, pool: pa.pool };
}

/** Candles of a DEX token: in GRAM when its pool is against GRAM, else in USD. */
async function dexCandles(a: OracleAsset, interval: string, limit: number): Promise<Candle[]> {
  const { net, addr, pool } = await dexPool(a);
  const [tf, agg] = GT_TF[interval];
  const d = (await geckoJson(
    `https://api.geckoterminal.com/api/v2/networks/${net}/pools/${encodeURIComponent(pool.address)}/ohlcv/${tf}?aggregate=${agg}&limit=${Math.min(1000, limit)}&currency=${pool.inGram ? 'token' : 'usd'}&token=${encodeURIComponent(addr)}`,
  )) as { data?: { attributes?: { ohlcv_list?: unknown[][] } } };
  return (d.data?.attributes?.ohlcv_list || []).map((r) => toCandle(r, false)).filter((x): x is Candle => !!x).sort((x, y) => x.t - y.t);
}

/** USD candles of a big coin, from the first of its exchange tickers that is trading. */
async function coinCandles(a: OracleAsset, interval: string, limit: number): Promise<Candle[]> {
  let last: unknown = null;
  for (const sym of cexSymbols(a)) {
    try {
      return await cexCandles(sym, interval, limit);
    } catch (err) {
      last = err;
    }
  }
  throw last instanceof Error ? last : new Error(`No candles for ${a.code}`);
}

/** Candles up to this old are shown at once while newer ones load, so a slow source never blanks the 24 h figures. */
const CANDLES_STALE_MS = 10 * 60_000;
/** Hourly candles (the 24 h figures) move little in an hour, and the newest one is set to the live price anyway. */
const HOURLY_STALE_MS = 60 * 60_000;
const HOURLY_TTL_MS = 5 * 60_000;

/** load(), cached per asset and interval; the last answer is kept while the source is slow or down. */
async function cachedCandles(key: string, interval: string, load: () => Promise<Candle[]>): Promise<Candle[]> {
  const ttl = interval === '1m' ? 20_000 : interval === '1h' ? HOURLY_TTL_MS : 60_000;
  const hit = candleCache.get(key);
  const usable = !!hit?.data.length && Date.now() - hit.loadedAt < (interval === '1h' ? HOURLY_STALE_MS : CANDLES_STALE_MS);
  if (hit?.p) return usable ? hit.data : hit.p;
  if (hit && Date.now() - hit.at < ttl) return hit.data;
  const old = { at: hit?.at ?? 0, loadedAt: hit?.loadedAt ?? 0, data: hit?.data ?? [] };
  const p = load().then(
    (data) => {
      candleCache.set(key, { at: Date.now(), loadedAt: Date.now(), data });
      return data;
    },
    (err) => {
      candleCache.set(key, { ...old, at: Date.now() - ttl + 10_000 }); // retry in 10 s
      if (old.data.length) return old.data;
      throw err;
    },
  );
  candleCache.set(key, { ...old, p });
  return usable ? old.data : p;
}

const GRAM: OracleAsset = { code: 'GRAM', chain: 'TON', decimals: 9, contract_address: null };

/** One side of a pair for its candles, gaps filled up to now. */
async function candleLeg(a: OracleAsset, interval: string, limit: number): Promise<Leg> {
  if (STABLES.has(a.code)) return { unit: 'usd', candles: null };
  if (a.chain === 'TON' && isNative(a)) return { unit: 'gram', candles: null };
  if (a.chain === 'INTERNAL') return { unit: 'usd', candles: [] };
  const sec = INTERVAL_SEC[interval];
  const fill = (c: Candle[]) => fillGaps(c, sec, Date.now() / 1000, limit);
  const key = `${a.chain}:${a.contract_address?.trim() || a.code}:${interval}:${limit}`;
  // BTCB, WBNB, ...: the coin's own exchange candles, as in the browser's chart (chartLeg below)
  const major = a.chain === 'BSC' && !isNative(a) ? BSC_MAJORS[a.contract_address!.trim().toLowerCase()] : undefined;
  if (isNative(a) || major) {
    return { unit: 'usd', candles: fill(await cachedCandles(key, interval, () => coinCandles(major ? { ...a, code: major } : a, interval, limit))) };
  }
  const c = await cachedCandles(key, interval, () => dexCandles(a, interval, limit));
  const { pool } = await dexPool(a);
  return { unit: pool.inGram ? 'gram' : 'usd', candles: fill(c), lastTrade: c[c.length - 1]?.t };
}

/** Candles built from the prices this server saw (used when no outside history exists). */
function tickCandles(symbol: string, interval: string): Candle[] {
  const sec = INTERVAL_SEC[interval];
  const out: Candle[] = [];
  for (const { t, p } of ticks.get(symbol) || []) {
    const b = Math.floor(t / 1000 / sec) * sec;
    const last = out[out.length - 1];
    if (last && last.t === b) {
      last.c = p;
      last.h = Math.max(last.h, p);
      last.l = Math.min(last.l, p);
    } else out.push({ t: b, o: last ? last.c : p, h: p, l: p, c: p });
  }
  return out;
}

/**
 * Market candles in whole quote per whole base, newest last, with the last candle moved to the live price.
 * null when the market has no outside price (source off / manual).
 */
export async function marketCandles(
  symbol: string,
  interval: string,
  limit = 300,
  db: pg.Pool | pg.PoolClient = getPool(),
): Promise<{ candles: Candle[]; source: string } | null> {
  const sec = INTERVAL_SEC[interval];
  if (!sec) throw new Error('Unsupported interval');
  const cfg = (await loadFeedConfigs(db, false, displayMaxAge())).get(symbol);
  if (!cfg || cfg.source !== 'auto') return null;
  const n = Math.max(10, Math.min(1000, limit));
  let candles: Candle[] = [];
  let source = 'market';
  const livePromise = livePrice(symbol, db, { display: true })
    .then((l) => (l ? Number(l.price) / 10 ** cfg.priceDecimals : 0))
    .catch(() => 0);
  try {
    const [now, b, q] = await Promise.all([livePromise, candleLeg(cfg.base, interval, n), candleLeg(cfg.quote, interval, n)]);
    candles = await pairCandles(b, q, async () =>
      fillGaps(await cachedCandles(`GRAM:${interval}:${n}`, interval, () => coinCandles(GRAM, interval, n)), sec, Date.now() / 1000, n),
    );
    // where the outside history has no trades yet (flat filler), draw the prices this server sampled
    const lastReal = Math.min(b.lastTrade ?? Infinity, q.lastTrade ?? Infinity);
    const sampled = new Map(tickCandles(symbol, interval).map((x) => [x.t, x]));
    candles = settleSinceLastTrade(candles, b, q, now).map((x) => (x.t > lastReal && sampled.get(x.t)) || x);
  } catch {
    candles = [];
  }
  if (!candles.length) {
    candles = tickCandles(symbol, interval);
    source = 'live';
  }
  const now = await livePromise;
  const fromExchange = isNative(cfg.base) && STABLES.has(cfg.quote.code);
  if (now && source === 'market' && candles.length && fromExchange) {
    // exchange history that does not end near the live price is the wrong (e.g. renamed) market: do not draw it
    if (gap(candles[candles.length - 1].c, now) > 0.1) {
      candles = tickCandles(symbol, interval);
      source = 'live';
    }
  }
  candles = withLivePrice(candles, now, sec);
  return { candles: candles.slice(-n), source };
}

/** 24 h open / high / low from hourly market candles (cached), or null. */
export async function stats24h(symbol: string, db: pg.Pool | pg.PoolClient = getPool()) {
  const r = await marketCandles(symbol, '1h', 25, db).catch(() => null);
  if (!r || r.candles.length < 2) return null;
  const since = Date.now() / 1000 - 24 * 3600;
  const last = r.candles.filter((c) => c.t + 3600 > since);
  if (!last.length) return null;
  return {
    open: last[0].o,
    high: Math.max(...last.map((c) => c.h)),
    low: Math.min(...last.map((c) => c.l)),
    close: last[last.length - 1].c,
  };
}

/* ------------------------------------------------------------------------------------------ */
/* where the browser fetches chart candles itself (no server work per chart)                   */
/* ------------------------------------------------------------------------------------------ */

/**
 * One side of a pair, as the browser's chart datafeed needs it:
 * - stable: priced at 1 USD
 * - binance: the big-exchange ticker(s) to try, e.g. ['GRAM', 'TON'] for TONUSDT
 * - dex: a token on a DEX (TON: the STON.fi pool, BSC: the most liquid pool)
 */
export type ChartLeg =
  | { kind: 'stable'; code: string }
  | { kind: 'binance'; code: string; tickers: string[] }
  | { kind: 'dex'; code: string; network: 'ton' | 'bsc'; address: string };

function chartLeg(a: OracleAsset): ChartLeg | null {
  if (STABLES.has(a.code)) return { kind: 'stable', code: a.code };
  if (a.chain === 'INTERNAL') return null;
  if (isNative(a)) return { kind: 'binance', code: a.code, tickers: cexSymbols(a) };
  const addr = a.contract_address!.trim();
  if (a.chain === 'BSC') {
    const major = BSC_MAJORS[addr.toLowerCase()];
    if (major) return { kind: 'binance', code: a.code, tickers: cexSymbols({ ...a, code: major }) };
    return { kind: 'dex', code: a.code, network: 'bsc', address: addr };
  }
  if (a.chain === 'TON') return { kind: 'dex', code: a.code, network: 'ton', address: addr };
  return null;
}

/** How the browser draws this market's chart, or null when it follows no outside market. */
export async function chartFeed(symbol: string, db: pg.Pool | pg.PoolClient = getPool()): Promise<{ base: ChartLeg; quote: ChartLeg } | null> {
  const cfg = (await loadFeedConfigs(db, false, displayMaxAge())).get(symbol);
  if (!cfg || cfg.source !== 'auto') return null;
  const base = chartLeg(cfg.base);
  const quote = chartLeg(cfg.quote);
  if (!base || !quote || (base.kind === 'stable' && quote.kind === 'stable')) return null;
  return { base, quote };
}
