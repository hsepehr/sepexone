import React, { useEffect, useRef, useState } from 'react';
import {
  CandlestickSeries,
  ColorType,
  createChart,
  CrosshairMode,
  HistogramSeries,
  type IChartApi,
  type ISeriesApi,
  type UTCTimestamp,
} from 'lightweight-charts';

import { startAutoRefresh } from '../../lib/autoRefresh';
import { INTERVAL_SEC, pairBars, type Bar } from './chartData';
import type { ChartMarket } from './TradingViewChart';
import { tr } from '../../i18n';

const INTERVALS = ['1m', '5m', '15m', '1h', '4h', '1d'] as const;
type Interval = (typeof INTERVALS)[number];
const REFRESH_MS: Record<Interval, number> = { '1m': 5000, '5m': 8000, '15m': 10000, '1h': 15000, '4h': 30000, '1d': 60000 };
/** GeckoTerminal allows ~30 calls a minute per visitor: DEX pairs refresh more slowly. */
const DEX_MIN_MS = 30000;

const UP = '#10b981';
const DOWN = '#f43f5e';

/**
 * Simple candlestick chart (TradingView lightweight-charts), used when the Advanced Charts library is not
 * installed. Candles are fetched by the browser from the outside market the pair follows (chartData.ts).
 */
export function SpotChart({
  market,
  priceDp,
  livePrice,
  preview,
}: {
  market: ChartMarket;
  priceDp: number;
  livePrice: number | null;
  /** only the candles of this timeframe, without buttons: shown while TradingView's chart is still loading */
  preview?: Interval;
}) {
  const symbol = market.symbol;
  const feed = useRef(market.feed);
  feed.current = market.feed;
  const live = useRef(livePrice);
  live.current = livePrice;
  const box = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const candles = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const volume = useRef<ISeriesApi<'Histogram'> | null>(null);
  const last = useRef<Bar | null>(null);
  const [interval, setIntervalName] = useState<Interval>(preview ?? '15m');
  const [empty, setEmpty] = useState(false);
  const fitted = useRef('');

  // create once
  useEffect(() => {
    if (!box.current) return;
    const c = createChart(box.current, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: 'transparent' }, textColor: '#94a3b8', fontSize: 11, attributionLogo: false },
      grid: { vertLines: { color: 'rgba(51,65,85,0.25)' }, horzLines: { color: 'rgba(51,65,85,0.25)' } },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: 'rgba(51,65,85,0.6)' },
      // a normal default zoom: ~7 px per candle, so a day or more of 15m candles fits with readable time labels
      timeScale: { borderColor: 'rgba(51,65,85,0.6)', timeVisible: true, secondsVisible: false, barSpacing: 7, minBarSpacing: 1.5, rightOffset: 4 },
    });
    candles.current = c.addSeries(CandlestickSeries, {
      upColor: UP,
      downColor: DOWN,
      borderUpColor: UP,
      borderDownColor: DOWN,
      wickUpColor: UP,
      wickDownColor: DOWN,
    });
    volume.current = c.addSeries(HistogramSeries, { priceScaleId: 'vol', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false });
    c.priceScale('vol').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    candles.current.priceScale().applyOptions({ scaleMargins: { top: 0.08, bottom: 0.2 } });
    chart.current = c;
    return () => {
      c.remove();
      chart.current = null;
      candles.current = null;
      volume.current = null;
    };
  }, []);

  useEffect(() => {
    candles.current?.applyOptions({
      priceFormat: { type: 'price', precision: Math.min(14, Math.max(2, priceDp)), minMove: 1 / 10 ** Math.min(14, Math.max(2, priceDp)) },
    });
  }, [priceDp]);

  // load + refresh
  useEffect(() => {
    if (!symbol) return;
    let stop = false;
    const load = async () => {
      try {
        const sec = INTERVAL_SEC[interval];
        const { bars: cs } = await pairBars({ symbol, feed: feed.current, interval, toSec: Math.floor(Date.now() / 1000) + sec, count: 300, livePrice: live.current });
        if (stop || !candles.current || !volume.current) return;
        candles.current.setData(cs.map((x) => ({ time: (x.time / 1000) as UTCTimestamp, open: x.open, high: x.high, low: x.low, close: x.close })));
        volume.current.setData(
          cs
            .filter((x) => (x.volume || 0) > 0)
            .map((x) => ({
              time: (x.time / 1000) as UTCTimestamp,
              value: x.volume!,
              color: x.close < x.open ? 'rgba(244,63,94,0.45)' : 'rgba(16,185,129,0.45)',
            })),
        );
        last.current = cs[cs.length - 1] || null;
        setEmpty(!cs.length);
        const key = `${symbol}:${interval}`;
        if (fitted.current !== key && cs.length) {
          const ts = chart.current?.timeScale();
          const width = box.current?.clientWidth || 600;
          // show the most recent candles at ~7 px each (never stretch a short history across the whole chart)
          const visible = Math.max(30, Math.floor(width / 7));
          ts?.applyOptions({ barSpacing: 7 });
          ts?.setVisibleLogicalRange({ from: cs.length - visible, to: cs.length + 3 });
          fitted.current = key;
        }
      } catch {
        /* keep the last picture */
      }
    };
    void load();
    if (preview) {
      return () => {
        stop = true;
      };
    }
    const dex = !!feed.current && [feed.current.base, feed.current.quote].some((l) => l.kind === 'dex');
    const stopRefresh = startAutoRefresh(load, Math.max(REFRESH_MS[interval], dex ? DEX_MIN_MS : 0));
    return () => {
      stop = true;
      stopRefresh();
    };
    // a preview that started before the price came is drawn again with it (from the candles already loaded)
  }, [symbol, interval, preview, !!preview && livePrice !== null]);

  // move the last candle with the live price between refreshes
  useEffect(() => {
    const c = last.current;
    if (!c || !livePrice || !candles.current) return;
    c.close = livePrice;
    c.high = Math.max(c.high, livePrice);
    c.low = Math.min(c.low, livePrice);
    candles.current.update({ time: (c.time / 1000) as UTCTimestamp, open: c.open, high: c.high, low: c.low, close: c.close });
  }, [livePrice]);

  return (
    <div className="flex h-full flex-col">
      {!preview && <div className="flex items-center gap-1 border-b border-slate-800 px-2 py-1.5 text-xs" dir="ltr">
        {INTERVALS.map((iv) => (
          <button
            key={iv}
            onClick={() => setIntervalName(iv)}
            className={`rounded px-2 py-0.5 ${interval === iv ? 'bg-sky-500/15 text-sky-300' : 'text-slate-400 hover:text-slate-200'}`}
          >
            {iv}
          </button>
        ))}
      </div>}
      <div className="relative min-h-[300px] flex-1">
        <div ref={box} className="absolute inset-0" />
        {empty && !preview && (
          <div className="absolute inset-0 flex items-center justify-center text-xs text-slate-500">
            {tr('هنوز داده‌ای برای چارت نیست', 'No chart data yet')}
          </div>
        )}
      </div>
    </div>
  );
}
