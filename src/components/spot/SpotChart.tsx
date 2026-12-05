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

interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}
interface Vol {
  t: number;
  v: number;
}

const INTERVALS = ['1m', '5m', '15m', '1h', '4h', '1d'] as const;
type Interval = (typeof INTERVALS)[number];
const REFRESH_MS: Record<Interval, number> = { '1m': 5000, '5m': 8000, '15m': 10000, '1h': 15000, '4h': 30000, '1d': 60000 };

const UP = '#10b981';
const DOWN = '#f43f5e';

/**
 * Candlestick chart (TradingView lightweight-charts). Price candles come from the outside market the pair
 * follows; the volume bars are this exchange's own trades only.
 */
export function SpotChart({ symbol, priceDp, livePrice, fa }: { symbol: string; priceDp: number; livePrice: number | null; fa: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const candles = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const volume = useRef<ISeriesApi<'Histogram'> | null>(null);
  const last = useRef<Candle | null>(null);
  const [interval, setIntervalName] = useState<Interval>('15m');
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
        const r = await fetch(`/api/spot/candles?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=300`);
        const d = (await r.json()) as { candles?: Candle[]; volume?: Vol[]; source?: string };
        if (stop || !r.ok || !candles.current || !volume.current) return;
        const cs = (d.candles || []).filter((x) => x.o > 0 && x.c > 0);
        candles.current.setData(cs.map((x) => ({ time: x.t as UTCTimestamp, open: x.o, high: x.h, low: x.l, close: x.c })));
        const up = new Map(cs.map((x) => [x.t, x.c >= x.o]));
        volume.current.setData(
          (d.volume || [])
            .filter((v) => v.v > 0)
            .map((v) => ({ time: v.t as UTCTimestamp, value: v.v, color: up.get(v.t) === false ? 'rgba(244,63,94,0.45)' : 'rgba(16,185,129,0.45)' })),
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
    const id = setInterval(() => document.visibilityState === 'visible' && void load(), REFRESH_MS[interval]);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, [symbol, interval]);

  // move the last candle with the live price between refreshes
  useEffect(() => {
    const c = last.current;
    if (!c || !livePrice || !candles.current) return;
    c.c = livePrice;
    c.h = Math.max(c.h, livePrice);
    c.l = Math.min(c.l, livePrice);
    candles.current.update({ time: c.t as UTCTimestamp, open: c.o, high: c.h, low: c.l, close: c.c });
  }, [livePrice]);

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-1 border-b border-slate-800 px-2 py-1.5 text-xs" dir="ltr">
        {INTERVALS.map((iv) => (
          <button
            key={iv}
            onClick={() => setIntervalName(iv)}
            className={`rounded px-2 py-0.5 ${interval === iv ? 'bg-sky-500/15 text-sky-300' : 'text-slate-400 hover:text-slate-200'}`}
          >
            {iv}
          </button>
        ))}
      </div>
      <div className="relative min-h-[300px] flex-1">
        <div ref={box} className="absolute inset-0" />
        {empty && (
          <div className="absolute inset-0 flex items-center justify-center text-xs text-slate-500">
            {fa ? 'هنوز داده‌ای برای چارت نیست' : 'No chart data yet'}
          </div>
        )}
      </div>
    </div>
  );
}
