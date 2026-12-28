import React, { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { tr } from '../../i18n';
import { ChartTypeButton, ChartTypePanel } from './ChartTypeMenu';

/** TradingView resolutions, laid out as on the Futures chart: the common ones in the row, the rest under "More". */
const MAIN = [
  ['1', '1m'],
  ['15', '15m'],
  ['60', '1h'],
  ['240', '4h'],
  ['1D', '1D'],
  ['1W', '1W'],
] as const;
const MORE = [
  ['3', '3m'],
  ['5', '5m'],
  ['30', '30m'],
  ['120', '2h'],
  ['360', '6h'],
  ['720', '12h'],
  ['3D', '3D'],
  ['1M', '1M'],
] as const;

/** Every timeframe the chart offers; the library builds the ones the datafeed lacks from smaller candles. */
export const SPOT_RESOLUTIONS = ['1', '3', '5', '15', '30', '60', '120', '240', '360', '720', '1D', '3D', '1W', '1M'];

/** The phone chart's own top row (timeframes, chart type and indicators), in place of TradingView's. */
export function ChartToolbar({
  resolution,
  onResolution,
  chartType,
  onChartType,
  onIndicators,
}: {
  resolution: string;
  onResolution: (r: string) => void;
  chartType: number;
  onChartType: (type: number) => void;
  onIndicators: () => void;
}) {
  const [open, setOpen] = useState<'more' | 'type' | null>(null);
  const more = MORE.find(([r]) => r === resolution);
  const pick = (r: string) => {
    setOpen(null);
    onResolution(r);
  };

  return (
    <div className="relative z-10 flex h-11 shrink-0 items-center justify-between gap-1 px-2 text-xs font-semibold text-slate-500" dir="ltr">
      <div className="flex items-center gap-0.5 min-[400px]:gap-1">
        {MAIN.map(([r, label]) => (
          <button
            key={r}
            type="button"
            onClick={() => pick(r)}
            aria-pressed={r === resolution}
            className={`rounded px-1.5 py-1 min-[400px]:px-2 ${r === resolution ? 'bg-white/[0.06] text-slate-200' : ''}`}
          >
            {label}
          </button>
        ))}
      </div>
      <button
        type="button"
        onClick={() => setOpen((v) => (v === 'more' ? null : 'more'))}
        aria-expanded={open === 'more'}
        className={`flex items-center gap-0.5 whitespace-nowrap py-1 ${more || open === 'more' ? 'text-slate-200' : ''}`}
      >
        {more ? more[1] : tr('بیشتر', 'More')}
        <ChevronDown className={`h-3.5 w-3.5 transition-transform ${open === 'more' ? 'rotate-180' : ''}`} />
      </button>
      <ChartTypeButton type={chartType} open={open === 'type'} onClick={() => setOpen((v) => (v === 'type' ? null : 'type'))} />
      <button
        type="button"
        onClick={onIndicators}
        aria-label={tr('اندیکاتورها', 'Indicators')}
        className="px-2 py-1 font-serif text-base italic leading-none hover:text-slate-200"
      >
        f<span className="text-[10px]">x</span>
      </button>

      {open === 'type' && (
        <ChartTypePanel
          type={chartType}
          onClose={() => setOpen(null)}
          onPick={(t) => {
            setOpen(null);
            onChartType(t);
          }}
          className="top-full"
        />
      )}
      {open === 'more' && (
        <>
          {/* a tap on the chart (an iframe) never reaches the page, so this catches it */}
          <div className="fixed inset-0" onClick={() => setOpen(null)} />
          <div className="absolute inset-x-0 top-full grid grid-cols-4 gap-2 bg-[#0f1420] p-3 shadow-2xl">
            {MORE.map(([r, label]) => (
              <button
                key={r}
                type="button"
                onClick={() => pick(r)}
                className={`h-7 rounded ${r === resolution ? 'bg-emerald-600 text-white' : 'bg-[#242d40] text-slate-400'}`}
              >
                {label}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
