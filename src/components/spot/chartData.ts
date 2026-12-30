/**
 * Chart candles fetched by the browser itself, straight from public market APIs, so drawing a chart
 * costs the server (Cloud Run) and the database (Neon) nothing:
 *
 * - big coins (BTC, ETH, BNB, GRAM/TON, ...): Binance public klines (data-api.binance.vision)
 * - TON jettons: the token's STON.fi pool against GRAM. STON.fi's API has no candle history, so the history
 *   of that same pool comes from GeckoTerminal (which indexes STON.fi), in GRAM.
 * - other BSC tokens: their most liquid pool on GeckoTerminal
 *
 * A pair is built bucket by bucket from its two sides (see lib/candles.ts). The newest candle always ends at the
 * price the page shows (header and order book), which the server reads from the same pool.
 * Only when every outside source fails does the chart ask our own server (/api/spot/candles).
 */

import {
  fillGaps,
  pairCandles,
  pickGeckoPool,
  settleSinceLastTrade,
  withLivePrice,
  type Candle,
  type GeckoPools,
  type Leg,
} from '../../lib/candles';

export type ChartLeg =
  | { kind: 'stable'; code: string }
  | { kind: 'binance'; code: string; tickers: string[] }
  | { kind: 'dex'; code: string; network: 'ton' | 'bsc'; address: string };

export interface ChartFeed {
  base: ChartLeg;
  quote: ChartLeg;
}

export interface Bar {
  /** bucket start, unix ms (TradingView's unit) */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

export type Interval = '1m' | '5m' | '15m' | '1h' | '4h' | '1d';
export const INTERVAL_SEC: Record<Interval, number> = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 };

const BINANCE = 'https://data-api.binance.vision/api/v3';
const GECKO = 'https://api.geckoterminal.com/api/v2';
const GT_TF: Record<Interval, [string, number]> = {
  '1m': ['minute', 1],
  '5m': ['minute', 5],
  '15m': ['minute', 15],
  '1h': ['hour', 1],
  '4h': ['hour', 4],
  '1d': ['day', 1],
};
/** GeckoTerminal's free API answers for the last 180 days only. */
const GT_HISTORY_SEC = 180 * 86400;

async function getJson(url: string, init?: RequestInit): Promise<unknown> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
  return r.json();
}

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/* ---------------------------------------------------------------------------------------- */
/* one side of a pair                                                                        */
/* ---------------------------------------------------------------------------------------- */

/** Which Binance ticker is alive, per asset (TON was renamed GRAM; the dead one keeps a frozen price). */
const liveTicker = new Map<string, string>();

async function binanceBars(leg: Extract<ChartLeg, { kind: 'binance' }>, iv: Interval, toSec: number, count: number): Promise<Candle[]> {
  const known = liveTicker.get(leg.code);
  const tickers = known ? [known, ...leg.tickers.filter((t) => t !== known)] : leg.tickers;
  let last: unknown = null;
  for (const t of tickers) {
    try {
      const rows = (await getJson(
        `${BINANCE}/klines?symbol=${t}USDT&interval=${iv}&endTime=${toSec * 1000 - 1}&limit=${Math.min(1000, Math.max(2, count))}`,
      )) as unknown[][];
      const bars = rows
        .map((r) => ({ t: Number(r[0]) / 1000, o: num(r[1]), h: num(r[2]), l: num(r[3]), c: num(r[4]), v: Number(r[5]) || 0 }))
        .filter((b) => b.o && b.c);
      // a ticker whose newest candle is old is a dead (renamed) market: skip it while looking at recent data
      const recent = toSec * 1000 > Date.now() - 3 * INTERVAL_SEC[iv] * 1000;
      if (recent && (!bars.length || Date.now() - bars[bars.length - 1].t * 1000 > Math.max(3 * INTERVAL_SEC[iv], 900) * 1000)) {
        throw new Error(`${t}USDT is not trading`);
      }
      // further back than this ticker goes: the coin's older ticker may have it
      if (!bars.length) continue;
      if (recent) liveTicker.set(leg.code, t);
      return bars;
    } catch (err) {
      last = err;
    }
  }
  if (last) throw last instanceof Error ? last : new Error(`No Binance candles for ${leg.code}`);
  return [];
}

/** The pool GeckoTerminal draws for a token (see pickGeckoPool), looked up once per visit. */
const poolOf = new Map<string, Promise<{ address: string; inGram: boolean }>>();

function dexPool(leg: Extract<ChartLeg, { kind: 'dex' }>) {
  const key = `${leg.network}:${leg.address}`;
  let p = poolOf.get(key);
  if (!p) {
    p = (async () => {
      const d = (await getJson(`${GECKO}/networks/${leg.network}/tokens/${encodeURIComponent(leg.address)}/pools?page=1`, {
        headers: { accept: 'application/json' },
      })) as GeckoPools;
      const pool = pickGeckoPool(d, leg.network);
      if (!pool) throw new Error(`No DEX pool for ${leg.code}`);
      return pool;
    })();
    p.catch(() => poolOf.delete(key));
    poolOf.set(key, p);
  }
  return p;
}

/** Candles of a DEX token before `toSec`, gaps filled: in GRAM when its pool is against GRAM, else in USD. */
async function dexLeg(leg: Extract<ChartLeg, { kind: 'dex' }>, iv: Interval, toSec: number, count: number): Promise<Leg> {
  const pool = await dexPool(leg);
  if (toSec < Date.now() / 1000 - GT_HISTORY_SEC) return { unit: pool.inGram ? 'gram' : 'usd', candles: [] };
  const [tf, agg] = GT_TF[iv];
  const d = (await getJson(
    `${GECKO}/networks/${leg.network}/pools/${encodeURIComponent(pool.address)}/ohlcv/${tf}?aggregate=${agg}&before_timestamp=${toSec}` +
      `&limit=${Math.min(1000, Math.max(2, count))}&currency=${pool.inGram ? 'token' : 'usd'}&token=${encodeURIComponent(leg.address)}`,
    { headers: { accept: 'application/json' } },
  )) as { data?: { attributes?: { ohlcv_list?: unknown[][] } } };
  const traded = (d.data?.attributes?.ohlcv_list || [])
    .map((r) => {
      const c = num(r[4]);
      // GeckoTerminal gives volume in the price's currency; the chart shows volume in the token
      return { t: Number(r[0]), o: num(r[1]), h: num(r[2]), l: num(r[3]), c, v: c ? Number(r[5]) / c : 0 };
    })
    .filter((b) => b.o && b.c)
    .sort((a, b) => a.t - b.t);
  return {
    unit: pool.inGram ? 'gram' : 'usd',
    candles: fillGaps(traded, INTERVAL_SEC[iv], Math.min(Date.now() / 1000, toSec - 1)),
    lastTrade: traded[traded.length - 1]?.t,
  };
}

const GRAM: Extract<ChartLeg, { kind: 'binance' }> = { kind: 'binance', code: 'GRAM', tickers: ['GRAM', 'TON'] };

async function chartLeg(leg: ChartLeg, iv: Interval, toSec: number, count: number): Promise<Leg> {
  if (leg.kind === 'stable') return { unit: 'usd', candles: null };
  if (leg.kind === 'dex') return dexLeg(leg, iv, toSec, count);
  if (leg.code === 'GRAM' || leg.code === 'TON') return { unit: 'gram', candles: null };
  return { unit: 'usd', candles: await binanceBars(leg, iv, toSec, count) };
}

/* ---------------------------------------------------------------------------------------- */
/* the pair                                                                                  */
/* ---------------------------------------------------------------------------------------- */

/** Fallback: this exchange's own server (only when no outside source answers). */
async function serverBars(symbol: string, iv: Interval, count: number): Promise<Bar[]> {
  const d = (await getJson(`/api/spot/candles?symbol=${encodeURIComponent(symbol)}&interval=${iv}&limit=${Math.min(1000, Math.max(10, count))}`)) as {
    candles?: Array<{ t: number; o: number; h: number; l: number; c: number }>;
    volume?: Array<{ t: number; v: number }>;
  };
  const vol = new Map((d.volume || []).map((v) => [v.t, v.v]));
  return (d.candles || [])
    .filter((c) => c.o > 0 && c.c > 0)
    .map((c) => ({ time: c.t * 1000, open: c.o, high: c.h, low: c.l, close: c.c, volume: vol.get(c.t) || 0 }));
}

export interface PairQuery {
  symbol: string;
  feed: ChartFeed | null;
  interval: Interval;
  /** candles that start before this time (unix seconds) */
  toSec: number;
  count: number;
  /** the price the page shows now; the newest candle ends there */
  livePrice?: number | null;
}

/**
 * Candles of a pair, oldest first. `source` says where they came from:
 * binance | stonfi | dex | server. An empty list with source 'none' means no history before toSec.
 */
export async function pairBars(q: PairQuery): Promise<{ bars: Bar[]; source: string }> {
  const live = q.toSec * 1000 > Date.now() - INTERVAL_SEC[q.interval] * 1000;
  if (q.feed) {
    try {
      const [b, c] = await Promise.all([
        chartLeg(q.feed.base, q.interval, q.toSec, q.count),
        chartLeg(q.feed.quote, q.interval, q.toSec, q.count),
      ]);
      let candles = await pairCandles(b, c, () => binanceBars(GRAM, q.interval, q.toSec, q.count));
      if (live && q.livePrice && candles.length) {
        candles = withLivePrice(settleSinceLastTrade(candles, b, c, q.livePrice), q.livePrice, INTERVAL_SEC[q.interval]);
      }
      const bars = candles
        .filter((x) => x.t < q.toSec)
        .map((x) => ({ time: x.t * 1000, open: x.o, high: x.h, low: x.l, close: x.c, volume: x.v || 0 }));
      const legs = [q.feed.base, q.feed.quote].filter((l) => l.kind !== 'stable');
      const source = legs.some((l) => l.kind === 'dex' && l.network === 'ton') ? 'stonfi' : legs.some((l) => l.kind === 'dex') ? 'dex' : 'binance';
      if (bars.length || !live) return { bars, source: bars.length ? source : 'none' };
    } catch (err) {
      // history further back failing is not worth a server call; only the first (live) screen falls back
      if (!live) return { bars: [], source: 'none' };
      console.warn(`[chart] ${q.symbol}: outside source failed, using the server`, err);
    }
  } else if (!live) {
    return { bars: [], source: 'none' }; // the server only keeps recent candles
  }
  const bars = await serverBars(q.symbol, q.interval, q.count).catch(() => [] as Bar[]);
  return { bars, source: bars.length ? 'server' : 'none' };
}
