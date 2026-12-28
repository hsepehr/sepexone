import React from 'react';
import { tr } from '../../i18n';

export interface BookRow {
  /** price in smallest units, handed back on click */
  id: string;
  price: string;
  amount: string;
  /** amount as a number, for the depth bars */
  size: number;
}

/** Same number of decimals in every row, so the figures line up (0.715 -> 0.7150). */
function alignDecimals(figures: string[]): (p: string) => string {
  const dpOf = (p: string) => p.split('.')[1]?.length ?? 0;
  const dp = Math.max(0, ...figures.map(dpOf));
  return (p) => (dp ? `${p}${dpOf(p) ? '' : '.'}${'0'.repeat(dp - dpOf(p))}` : p);
}

/** Share of each row plus all rows nearer the market price, in % of the whole side. Rows run from the best price outwards. */
function cumulative(rows: BookRow[]): number[] {
  const total = rows.reduce((s, r) => s + r.size, 0);
  let sum = 0;
  return rows.map((r) => {
    sum += r.size;
    return total > 0 ? (sum / total) * 100 : 0;
  });
}

/** The order book, drawn like the Futures one: total depth behind the rows and the buy / sell share below. */
export function OrderBook({
  asks,
  bids,
  base,
  quote,
  middle,
  onPick,
  className = '',
}: {
  /** best price first */
  asks: BookRow[];
  /** best price first */
  bids: BookRow[];
  base: string;
  quote: string;
  middle: React.ReactNode;
  onPick: (id: string) => void;
  className?: string;
}) {
  const alignPrice = alignDecimals([...asks, ...bids].map((r) => r.price));
  const alignAmount = alignDecimals([...asks, ...bids].map((r) => r.amount));
  const askSize = asks.reduce((s, r) => s + r.size, 0);
  const bidSize = bids.reduce((s, r) => s + r.size, 0);
  const buy = askSize + bidSize > 0 ? (bidSize / (askSize + bidSize)) * 100 : null;

  const side = (rows: BookRow[], ask: boolean) => {
    const depth = cumulative(rows);
    const list = rows.map((r, i) => (
      <button
        key={r.id}
        type="button"
        onClick={() => onPick(r.id)}
        className="relative flex h-5 w-full items-center justify-between overflow-hidden hover:bg-white/[0.04]"
      >
        <span
          className={`absolute inset-y-0 right-0 transition-[width] ${ask ? 'bg-rose-500/20' : 'bg-emerald-500/20'}`}
          style={{ width: `${depth[i]}%` }}
        />
        <span className={`relative ${ask ? 'text-rose-500' : 'text-emerald-500'}`}>{alignPrice(r.price)}</span>
        <span className="relative text-slate-200">{alignAmount(r.amount)}</span>
      </button>
    ));
    return <div className="flex flex-col gap-px">{ask ? list.reverse() : list}</div>;
  };

  return (
    <div className={`flex flex-col text-xs font-semibold tabular-nums ${className}`} dir="ltr">
      <div className="flex justify-between pb-1.5 leading-[18px] text-slate-500">
        <span>
          {tr('قیمت', 'Price')}
          <br />({quote})
        </span>
        <span className="text-right">
          {tr('مقدار', 'Amount')}
          <br />({base})
        </span>
      </div>
      {asks.length ? side(asks, true) : <div className="py-2 text-center text-slate-600">{tr('فروشنده‌ای نیست', 'No asks')}</div>}
      <div className="flex flex-wrap items-center justify-between gap-x-2 py-1.5">{middle}</div>
      {bids.length ? side(bids, false) : <div className="py-2 text-center text-slate-600">{tr('خریداری نیست', 'No bids')}</div>}
      {buy !== null && (
        <div className="mt-auto flex items-center gap-1 pt-3 text-[9px]">
          <span className="text-slate-300">B</span>
          <span className="text-emerald-500">{buy.toFixed(1)}%</span>
          <span className="flex h-1 flex-1 gap-0.5 overflow-hidden rounded-sm">
            <span className="rounded-sm bg-emerald-500" style={{ width: `${buy}%` }} />
            <span className="flex-1 rounded-sm bg-rose-500" />
          </span>
          <span className="text-rose-500">{(100 - buy).toFixed(1)}%</span>
          <span className="text-slate-300">S</span>
        </div>
      )}
    </div>
  );
}
