import React from 'react';
import { tr } from '../../i18n';

/** Every way TradingView's Advanced Charts can draw the price (its ChartStyle numbers), in its own menu's order. */
const chartTypes = (): Array<{ id: number; name: string }> => [
  { id: 1, name: tr('کندل', 'Candles') },
  { id: 9, name: tr('کندل توخالی', 'Hollow candles') },
  { id: 8, name: tr('هیکن آشی', 'Heikin Ashi') },
  { id: 0, name: tr('میله‌ای', 'Bars') },
  { id: 21, name: tr('میله‌ای HLC', 'HLC bars') },
  { id: 12, name: tr('سقف و کف', 'High-low') },
  { id: 2, name: tr('خطی', 'Line') },
  { id: 14, name: tr('خطی با نقطه', 'Line + markers') },
  { id: 15, name: tr('خط پله‌ای', 'Step line') },
  { id: 3, name: tr('ناحیه‌ای', 'Area') },
  { id: 16, name: tr('ناحیه HLC', 'HLC area') },
  { id: 10, name: tr('خط پایه', 'Baseline') },
  { id: 13, name: tr('ستونی', 'Columns') },
];

const LINE = 'M2 13 6 7l4 4 6-7';
/** 18 x 18 icons; `fill` parts are solid. */
const SHAPES: Record<number, { d: string; fill?: string }> = {
  0: { d: 'M5 3v12M2.5 12H5M5 6h2.5M12.5 2v11M10 10h2.5M12.5 5H15' },
  1: { d: 'M5.5 2v14M12.5 2v14', fill: 'M3.5 5h4v7h-4zM10.5 6h4v7h-4z' },
  2: { d: LINE },
  3: { d: LINE, fill: 'M2 13 6 7l4 4 6-7v12H2z' },
  8: { d: 'M3.5 7v9M9 4v10M14.5 2v9', fill: 'M2 9h3v5H2zM7.5 6h3v6h-3zM13 4h3v5h-3z' },
  9: { d: 'M5.5 2v3M5.5 12v4M12.5 2v4M12.5 13v3M3.5 5h4v7h-4zM10.5 6h4v7h-4z' },
  10: { d: 'M2 9h1.5M6 9h1.5M10 9h1.5M14 9h1.5M2 13 6 4l5 10 5-9' },
  12: { d: 'M3.5 5h4v8h-4zM10.5 3h4v9h-4z' },
  13: { d: '', fill: 'M2.5 9h3v7h-3zM7.5 5h3v11h-3zM12.5 2h3v14h-3z' },
  14: { d: LINE, fill: 'M4.5 5.5h3v3h-3zM8.5 9.5h3v3h-3z' },
  15: { d: 'M2 14h4V8h5v3h2V4h3' },
  16: { d: 'M2 8l4-4 4 3 6-4M2 15l4-3 4 3 6-5', fill: 'M2 8l4-4 4 3 6-4v7l-6 5-4-3-4 3z' },
  21: { d: 'M5 3v12M5 6h2.5M12.5 2v11M12.5 5H15' },
};

export function ChartTypeIcon({ type, className = 'h-[18px] w-[18px]' }: { type: number; className?: string }) {
  const { d, fill } = SHAPES[type] ?? SHAPES[1];
  const solid = type === 3 || type === 16 ? 0.3 : 1;
  return (
    <svg viewBox="0 0 18 18" className={className} aria-hidden>
      {fill && <path d={fill} fill="currentColor" fillOpacity={solid} />}
      {d && <path d={d} fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />}
    </svg>
  );
}

/** The toolbar button: shows the type in use. */
export function ChartTypeButton({ type, open, onClick }: { type: number; open: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-expanded={open}
      aria-label={tr('نوع کندل', 'Chart type')}
      className={`shrink-0 p-1 ${open ? 'text-white' : 'text-slate-300'}`}
    >
      <ChartTypeIcon type={type} />
    </button>
  );
}

/** The list of types, laid over the top of the chart. Its parent is positioned. */
export function ChartTypePanel({ type, onPick, onClose, className = '' }: { type: number; onPick: (type: number) => void; onClose: () => void; className?: string }) {
  return (
    <>
      {/* a tap on the chart (an iframe) never reaches the page, so this catches it */}
      <div className="pointer-events-auto fixed inset-0" onClick={onClose} />
      <div
        dir="ltr"
        className={`pointer-events-auto absolute inset-x-0 grid grid-cols-2 gap-1.5 bg-[#0f1420] p-3 text-xs font-semibold shadow-2xl min-[400px]:grid-cols-3 ${className}`}
      >
        {chartTypes().map(({ id, name }) => (
          <button
            key={id}
            type="button"
            onClick={() => onPick(id)}
            aria-pressed={id === type}
            className={`flex h-8 min-w-0 items-center gap-2 rounded px-2 ${id === type ? 'bg-emerald-600 text-white' : 'bg-[#242d40] text-slate-300'}`}
          >
            <ChartTypeIcon type={id} className="h-4 w-4 shrink-0" />
            <span className="truncate">{name}</span>
          </button>
        ))}
      </div>
    </>
  );
}
