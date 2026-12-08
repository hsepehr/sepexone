/**
 * Chart candles fetched by the browser itself, straight from public market APIs, so drawing a chart
 * costs the server (Cloud Run) and the database (Neon) nothing:
 *
 * - big coins (BTC, ETH, BNB, GRAM/TON, ...): Binance public klines (data-api.binance.vision)
 * - TON jettons: the token's STON.fi pool. STON.fi's API has no candle history, so the history of that
 *   same STON.fi pool comes from GeckoTerminal (which indexes STON.fi), and the live price of the
 *   current candle comes from STON.fi itself.
 * - other BSC tokens: their most liquid pool on GeckoTerminal
 *
 * A pair like JETTON/GRAM is built bucket by bucket from the two USD series (base / quote).
 * Only when every outside source fails does the chart ask our own server (/api/spot/candles).
 */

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
const STONFI = 'https://api.ston.fi/v1';
const GECKO = 'https://api.geckoterminal.com/api/v2';
const GT_TF: Record<Interval, [string, number]> = {
  '1m': ['minute', 1],
  '5m': ['minute', 5],
  '15m': ['minute', 15],
  '1h': ['hour', 1],
  '4h': ['hour', 4],
  '1d': ['day', 1],
};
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
/* one asset in USD                                                                          */
/* ---------------------------------------------------------------------------------------- */

/** Which Binance ticker is alive, per asset (TON was renamed GRAM; the dead one keeps a frozen price). */
const liveTicker = new Map<string, string>();

async function binanceBars(leg: Extract<ChartLeg, { kind: 'binance' }>, iv: Interval, toSec: number, count: number): Promise<Bar[]> {
  const known = liveTicker.get(leg.code);
  const tickers = known ? [known, ...leg.tickers.filter((t) => t !== known)] : leg.tickers;
  let last: unknown = null;
  for (const t of tickers) {
    try {
      const rows = (await getJson(
        `${BINANCE}/klines?symbol=${t}USDT&interval=${iv}&endTime=${toSec * 1000 - 1}&limit=${Math.min(1000, Math.max(2, count))}`,
      )) as unknown[][];
      const bars = rows
        .map((r) => ({ time: Number(r[0]), open: num(r[1]), high: num(r[2]), low: num(r[3]), close: num(r[4]), volume: Number(r[5]) || 0 }))
        .filter((b) => b.open && b.close);
      // a ticker whose newest candle is old is a dead (renamed) market: skip it while looking at recent data
      const recent = toSec * 1000 > Date.now() - 3 * INTERVAL_SEC[iv] * 1000;
      if (recent && (!bars.length || Date.now() - bars[bars.length - 1].time > Math.max(3 * INTERVAL_SEC[iv], 900) * 1000)) {
        throw new Error(`${t}USDT is not trading`);
      }
      liveTicker.set(leg.code, t);
      return bars;
    } catch (err) {
      last = err;
    }
  }
  throw last instanceof Error ? last : new Error(`No Binance candles for ${leg.code}`);
}

/** The pool GeckoTerminal draws for a token: on TON the STON.fi pool, elsewhere the most liquid one. */
const poolOf = new Map<string, Promise<string>>();

function dexPool(leg: Extract<ChartLeg, { kind: 'dex' }>): Promise<string> {
  const key = `${leg.network}:${leg.address}`;
  let p = poolOf.get(key);
  if (!p) {
    p = (async () => {
      const d = (await getJson(`${GECKO}/networks/${leg.network}/tokens/${encodeURIComponent(leg.address)}/pools?page=1`, {
        headers: { accept: 'application/json' },
      })) as { data?: Array<{ attributes?: { address?: string }; relationships?: { dex?: { data?: { id?: string } } } }> };
      const pools = d.data || [];
      const ston = pools.find((x) => /^stonfi/.test(x.relationships?.dex?.data?.id || ''));
      const addr = (leg.network === 'ton' ? ston : null)?.attributes?.address || pools[0]?.attributes?.address;
      if (!addr) throw new Error(`No DEX pool for ${leg.code}`);
      return addr;
    })();
    p.catch(() => poolOf.delete(key));
    poolOf.set(key, p);
  }
  return p;
}

async function dexBars(leg: Extract<ChartLeg, { kind: 'dex' }>, iv: Interval, toSec: number, count: number): Promise<Bar[]> {
  const pool = await dexPool(leg);
  const [tf, agg] = GT_TF[iv];
  const d = (await getJson(
    `${GECKO}/networks/${leg.network}/pools/${encodeURIComponent(pool)}/ohlcv/${tf}?aggregate=${agg}&before_timestamp=${toSec}` +
      `&limit=${Math.min(1000, Math.max(2, count))}&currency=usd&token=${encodeURIComponent(leg.address)}`,
    { headers: { accept: 'application/json' } },
  )) as { data?: { attributes?: { ohlcv_list?: unknown[][] } } };
  return (d.data?.attributes?.ohlcv_list || [])
    .map((r) => {
      const close = num(r[4]);
      // GeckoTerminal gives volume in USD; the chart shows volume in the token
      return { time: Number(r[0]) * 1000, open: num(r[1]), high: num(r[2]), low: num(r[3]), close, volume: close ? Number(r[5]) / close : 0 };
    })
    .filter((b) => b.open && b.close)
    .sort((a, b) => a.time - b.time);
}

/** Live USD price of a TON token from STON.fi (moves the newest candle between history updates). */
async function stonfiUsd(address: string): Promise<number> {
  const d = (await getJson(`${STONFI}/assets/${encodeURIComponent(address)}`)) as {
    asset?: { dex_usd_price?: string; dex_price_usd?: string };
  };
  return num(d.asset?.dex_usd_price || d.asset?.dex_price_usd);
}

/**
 * A continuous series: a bucket with no trades gets a flat candle at the previous close (a DEX token
 * that trades a few times a day would otherwise draw a handful of huge, far-apart bars).
 */
function fillGaps(bars: Bar[], sec: number, untilMs: number): Bar[] {
  if (bars.length < 1) return bars;
  const step = sec * 1000;
  const out: Bar[] = [];
  const end = Math.max(Math.floor(untilMs / step) * step, bars[bars.length - 1].time);
  let i = 0;
  let prev: Bar | null = null;
  for (let t = bars[0].time; t <= end; t += step) {
    while (i < bars.length && bars[i].time < t) i++;
    if (i < bars.length && bars[i].time === t) {
      prev = bars[i];
      out.push(prev);
    } else if (prev) out.push({ time: t, open: prev.close, high: prev.close, low: prev.close, close: prev.close, volume: 0 });
  }
  return out;
}

/** USD candles of one asset ending before `toSec`; null for a stablecoin (= 1 USD). */
async function legBars(leg: ChartLeg, iv: Interval, toSec: number, count: number, live: boolean): Promise<Bar[] | null> {
  if (leg.kind === 'stable') return null;
  if (leg.kind === 'binance') return binanceBars(leg, iv, toSec, count);
  const sec = INTERVAL_SEC[iv];
  const bars = fillGaps(await dexBars(leg, iv, toSec, count), sec, Math.min(Date.now(), toSec * 1000 - 1));
  if (live && leg.network === 'ton' && bars.length) {
    const p = await stonfiUsd(leg.address).catch(() => 0);
    if (p) {
      const step = sec * 1000;
      const b = Math.floor(Date.now() / step) * step;
      const last = bars[bars.length - 1];
      if (last.time === b) bars[bars.length - 1] = { ...last, close: p, high: Math.max(last.high, p), low: Math.min(last.low, p) };
      else if (last.time < b) bars.push({ time: b, open: last.close, high: Math.max(p, last.close), low: Math.min(p, last.close), close: p, volume: 0 });
    }
  }
  return bars;
}

/** base/quote candles from two USD series, bucket by bucket. */
function divide(base: Bar[] | null, quote: Bar[] | null): Bar[] {
  if (base && !quote) return base;
  if (!base && quote) return quote.map((x) => ({ time: x.time, open: 1 / x.open, close: 1 / x.close, high: 1 / x.low, low: 1 / x.high, volume: 0 }));
  if (!base || !quote) return [];
  const q = new Map(quote.map((x) => [x.time, x]));
  const out: Bar[] = [];
  for (const b of base) {
    const x = q.get(b.time);
    if (!x) continue;
    const open = b.open / x.open;
    const close = b.close / x.close;
    out.push({ time: b.time, open, close, high: Math.max(open, close, b.high / x.close), low: Math.min(open, close, b.low / x.close), volume: b.volume });
  }
  return out;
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
        legBars(q.feed.base, q.interval, q.toSec, q.count, live),
        legBars(q.feed.quote, q.interval, q.toSec, q.count, live),
      ]);
      const bars = divide(b, c).filter((x) => x.time < q.toSec * 1000);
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

/** Human name of a source, shown on the chart's legend. */
export function sourceName(feed: ChartFeed | null): string {
  if (!feed) return 'Sepex One';
  const legs = [feed.base, feed.quote].filter((l) => l.kind !== 'stable');
  if (legs.some((l) => l.kind === 'dex' && l.network === 'ton')) return 'STON.fi';
  if (legs.some((l) => l.kind === 'dex')) return 'DEX';
  return 'Binance';
}
