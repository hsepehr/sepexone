'use client';
/**
 * Spot chart on TradingView Advanced Charts. Runs only in the browser: the candles come straight from
 * Binance / STON.fi (see chartData.ts), so the chart costs the server and the database nothing.
 * When the library files are not installed it falls back to the simple lightweight-charts chart.
 */
import React, { useEffect, useRef, useState } from 'react';
import { SPOT_CHART_BG as CHART_BG, loadTradingView, TRADINGVIEW_LIBRARY_PATH, type TvWidget } from '../../lib/tradingview';
import { startAutoRefresh } from '../../lib/autoRefresh';
import { INTERVAL_SEC, pairBars, type Bar, type ChartFeed, type Interval } from './chartData';
import { SpotChart } from './SpotChart';
import { TradingViewAttribution } from './TradingViewAttribution';

export interface ChartMarket {
  symbol: string;
  base: string;
  quote: string;
  feed: ChartFeed | null;
}

const UP = '#10b981';
const DOWN = '#f43f5e';

const RESOLUTIONS: Record<string, Interval> = { '1': '1m', '5': '5m', '15': '15m', '60': '1h', '240': '4h', '1D': '1d', D: '1d' };
const SUPPORTED = ['1', '5', '15', '60', '240', '1D'];
/** How often the newest candle is refreshed while the tab is visible. */
const POLL_MS: Record<Interval, number> = { '1m': 5000, '5m': 8000, '15m': 10000, '1h': 15000, '4h': 30000, '1d': 60000 };
/** GeckoTerminal allows ~30 calls a minute per visitor: DEX pairs refresh more slowly. */
const DEX_MIN_POLL_MS = 30000;
const INTERVAL_KEY = 'sepex_spot_tv_interval';

const pricescale = (dp: number) => 10 ** Math.min(12, Math.max(2, dp));

function savedInterval(): string {
  try {
    const v = localStorage.getItem(INTERVAL_KEY);
    return v && SUPPORTED.includes(v) ? v : '15';
  } catch {
    return '15';
  }
}

function timezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Etc/UTC';
  } catch {
    return 'Etc/UTC';
  }
}

type Markets = Map<string, ChartMarket & { priceDp: number; livePrice: number | null }>;

/** The TradingView datafeed (JS API), reading markets from a live map so symbol switches need no rebuild. */
function makeDatafeed(markets: { current: Markets }) {
  const subs = new Map<string, { symbol: string; sec: number; key: string; onTick: (b: Bar) => void; stop: () => void }>();
  /** the newest candle drawn, per pair and timeframe */
  const lastBar = new Map<string, Bar>();

  return {
    /** The page got a new price for `symbol`: move the newest candle there, so chart, header and order book agree. */
    priceChanged(symbol: string, price: number) {
      for (const s of subs.values()) {
        const last = lastBar.get(s.key);
        if (s.symbol !== symbol || !last) continue;
        const time = Math.floor(Date.now() / 1000 / s.sec) * s.sec * 1000;
        if (time < last.time || (time === last.time && last.close === price)) continue;
        const from = time === last.time ? last : { time, open: last.close, high: last.close, low: last.close, close: price, volume: 0 };
        const bar = { ...from, close: price, high: Math.max(from.high, price), low: Math.min(from.low, price) };
        lastBar.set(s.key, bar);
        s.onTick({ ...bar });
      }
    },
    onReady(cb: (c: unknown) => void) {
      setTimeout(() => cb({ supported_resolutions: SUPPORTED, exchanges: [], symbols_types: [] }), 0);
    },
    searchSymbols(_q: string, _e: string, _t: string, onResult: (r: unknown[]) => void) {
      onResult([]);
    },
    resolveSymbol(name: string, onResolve: (s: unknown) => void, onError: (e: string) => void) {
      const m = markets.current.get(name);
      setTimeout(() => {
        if (!m) return onError('unknown_symbol');
        // the legend shows only the pair and timeframe, never where the candles come from
        const exchange = 'Sepex';
        onResolve({
          name: m.symbol,
          ticker: m.symbol,
          full_name: m.symbol,
          description: `${m.base}/${m.quote}`,
          type: 'crypto',
          session: '24x7',
          timezone: 'Etc/UTC',
          exchange,
          listed_exchange: exchange,
          format: 'price',
          minmov: 1,
          pricescale: pricescale(m.priceDp),
          has_intraday: true,
          has_daily: true,
          has_weekly_and_monthly: false,
          supported_resolutions: SUPPORTED,
          intraday_multipliers: ['1', '5', '15', '60', '240'],
          volume_precision: 2,
          data_status: 'streaming',
        });
      }, 0);
    },
    async getBars(
      info: { ticker?: string; name: string },
      resolution: string,
      period: { from: number; to: number; countBack: number; firstDataRequest: boolean },
      onResult: (bars: Bar[], meta: { noData: boolean }) => void,
      onError: (e: string) => void,
    ) {
      const symbol = info.ticker || info.name;
      const m = markets.current.get(symbol);
      const iv = RESOLUTIONS[resolution];
      if (!m || !iv) return onError('unsupported');
      try {
        const sec = INTERVAL_SEC[iv];
        const toSec = period.firstDataRequest ? Math.floor(Date.now() / 1000) + sec : period.to;
        const count = Math.min(1000, Math.max(period.countBack || 0, Math.ceil((period.to - period.from) / sec), 2));
        const { bars } = await pairBars({ symbol, feed: m.feed, interval: iv, toSec, count, livePrice: m.livePrice });
        if (period.firstDataRequest && bars.length) lastBar.set(`${symbol}:${resolution}`, { ...bars[bars.length - 1] });
        onResult(bars, { noData: !bars.length });
      } catch (err) {
        onError(err instanceof Error ? err.message : 'error');
      }
    },
    subscribeBars(info: { ticker?: string; name: string }, resolution: string, onTick: (b: Bar) => void, guid: string) {
      const symbol = info.ticker || info.name;
      const iv = RESOLUTIONS[resolution];
      const m = markets.current.get(symbol);
      if (!iv || !m) return;
      const key = `${symbol}:${resolution}`;
      const sec = INTERVAL_SEC[iv];
      const dex = !!m.feed && [m.feed.base, m.feed.quote].some((l) => l.kind === 'dex');
      let busy = false;
      const poll = async () => {
        if (busy) return;
        busy = true;
        try {
          const livePrice = markets.current.get(symbol)?.livePrice;
          const { bars } = await pairBars({ symbol, feed: m.feed, interval: iv, toSec: Math.floor(Date.now() / 1000) + sec, count: 3, livePrice });
          if (!subs.has(guid)) return;
          const since = lastBar.get(key)?.time ?? 0;
          for (const b of bars) {
            if (b.time < since) continue;
            lastBar.set(key, { ...b });
            onTick(b);
          }
        } catch {
          /* keep the last picture */
        } finally {
          busy = false;
        }
      };
      const stop = startAutoRefresh(poll, Math.max(POLL_MS[iv], dex ? DEX_MIN_POLL_MS : 0));
      subs.set(guid, { symbol, sec, key, onTick, stop });
    },
    unsubscribeBars(guid: string) {
      subs.get(guid)?.stop();
      subs.delete(guid);
    },
  };
}

export function TradingViewChart({
  market,
  priceDp,
  livePrice,
}: {
  market: ChartMarket;
  priceDp: number;
  livePrice: number | null;
}) {
  const box = useRef<HTMLDivElement>(null);
  const widget = useRef<TvWidget | null>(null);
  const ready = useRef(false);
  const markets = useRef<Markets>(new Map());
  const shown = useRef(market.symbol);
  /** the pair the page wants now (read inside callbacks that outlive this render) */
  const wanted = useRef(market.symbol);
  wanted.current = market.symbol;
  const [failed, setFailed] = useState(false);

  markets.current.set(market.symbol, { ...market, priceDp, livePrice });
  const datafeed = useRef<ReturnType<typeof makeDatafeed> | null>(null);
  datafeed.current ??= makeDatafeed(markets);

  useEffect(() => {
    // a pair with no outside market draws this exchange's own trades, not its reference price
    if (livePrice && market.feed) datafeed.current?.priceChanged(market.symbol, livePrice);
  }, [market.symbol, market.feed, livePrice]);

  // build the widget once; pair switches go through setSymbol
  useEffect(() => {
    if (!box.current) return;
    let cancelled = false;
    loadTradingView()
      .then((TV) => {
        if (cancelled || !box.current) return;
        ready.current = false;
        const grid = 'rgba(51,65,85,0.25)';
        const w = new TV.widget({
          container: box.current,
          library_path: TRADINGVIEW_LIBRARY_PATH,
          datafeed: datafeed.current,
          symbol: shown.current,
          interval: savedInterval(),
          // Advanced Charts v33 ships no Persian translation, so the chart stays in English
          locale: 'en',
          theme: 'dark',
          autosize: true,
          timezone: timezone(),
          toolbar_bg: CHART_BG,
          custom_css_url: '/tradingview-theme.css',
          loading_screen: { backgroundColor: CHART_BG, foregroundColor: '#38bdf8' },
          disabled_features: ['header_symbol_search', 'symbol_search_hot_key', 'header_compare', 'popup_hints', 'use_localstorage_for_settings'],
          enabled_features: ['hide_left_toolbar_by_default'],
          overrides: {
            'paneProperties.background': CHART_BG,
            'paneProperties.backgroundType': 'solid',
            'mainSeriesProperties.statusViewStyle.showExchange': false,
            'paneProperties.vertGridProperties.color': grid,
            'paneProperties.horzGridProperties.color': grid,
            'scalesProperties.textColor': '#94a3b8',
            'scalesProperties.lineColor': 'rgba(51,65,85,0.6)',
            'mainSeriesProperties.candleStyle.upColor': UP,
            'mainSeriesProperties.candleStyle.downColor': DOWN,
            'mainSeriesProperties.candleStyle.borderUpColor': UP,
            'mainSeriesProperties.candleStyle.borderDownColor': DOWN,
            'mainSeriesProperties.candleStyle.wickUpColor': UP,
            'mainSeriesProperties.candleStyle.wickDownColor': DOWN,
          },
          studies_overrides: {
            'volume.volume.color.0': 'rgba(244,63,94,0.45)',
            'volume.volume.color.1': 'rgba(16,185,129,0.45)',
          },
        });
        widget.current = w;
        const whenReady = (cb: () => void) => {
          const r = w as unknown as { chartReady?: () => Promise<void> };
          if (r.chartReady) void r.chartReady().then(() => !cancelled && cb());
          else w.onChartReady(cb);
        };
        whenReady(() => {
          ready.current = true;
          // keep the chosen timeframe for the next visit
          try {
            const chart = (w as unknown as { activeChart(): { onIntervalChanged(): { subscribe(o: null, f: (i: string) => void): void } } }).activeChart();
            chart.onIntervalChanged().subscribe(null, (i) => {
              try {
                localStorage.setItem(INTERVAL_KEY, i);
              } catch {
                /* storage unavailable */
              }
            });
          } catch {
            /* older library */
          }
          if (shown.current !== wanted.current) {
            shown.current = wanted.current;
            w.activeChart().setSymbol(wanted.current);
          }
        });
      })
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
      ready.current = false;
      widget.current?.remove();
      widget.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // switch pairs without rebuilding the chart
  useEffect(() => {
    if (shown.current === market.symbol) return;
    if (widget.current && ready.current) {
      shown.current = market.symbol;
      widget.current.activeChart().setSymbol(market.symbol);
    } else if (!widget.current) {
      shown.current = market.symbol;
    }
  }, [market.symbol]);

  return (
    <div className="flex h-full flex-col" style={{ background: CHART_BG }}>
      <div className="relative min-h-0 flex-1">
        {failed ? (
          <SpotChart market={market} priceDp={priceDp} livePrice={livePrice} />
        ) : (
          <div ref={box} className="absolute inset-0" />
        )}
      </div>
      <TradingViewAttribution />
    </div>
  );
}
