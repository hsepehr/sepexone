import React from 'react';
import { ChevronDown } from 'lucide-react';
import { tr } from '../../i18n';

/** Parts of the order form, drawn like the Futures one: filled boxes with the label inside, stacked as one block. */

const BOX = 'bg-[#1b2334]';

export function OrderFieldGroup({ children }: { children: React.ReactNode }) {
  return <div className="space-y-1 [&>:first-child]:rounded-t-xl [&>:last-child]:rounded-b-xl">{children}</div>;
}

export function OrderField({
  label,
  value,
  onChange,
  unit,
  derived,
}: {
  label: string;
  value: string;
  /** left out = the figure is shown only */
  onChange?: (v: string) => void;
  unit?: string;
  /** the figure was worked out from the other field (an estimate): the label shows ≈ */
  derived?: boolean;
}) {
  return (
    <label
      dir="ltr"
      className={`block rounded px-2 py-1.5 ring-inset ring-emerald-500 ${BOX} ${onChange ? 'cursor-text focus-within:ring-1' : ''}`}
    >
      <span className="block text-xs font-semibold leading-5 text-slate-500">
        {label}
        {derived && value && ' ≈'}
      </span>
      <span className="flex items-center gap-2">
        <input
          inputMode="decimal"
          value={value}
          readOnly={!onChange}
          onChange={(e) => onChange?.(e.target.value.replace(/[^0-9.]/g, ''))}
          placeholder="0"
          className={`min-w-0 flex-1 bg-transparent text-sm font-semibold leading-5 outline-none placeholder:text-slate-600 ${onChange ? 'text-white' : 'text-slate-400'}`}
        />
        <span className="text-xs font-semibold text-slate-500">{unit}</span>
      </span>
    </label>
  );
}

export function OrderTypeSelect<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (v: T) => void;
}) {
  return (
    <div className="relative">
      <select
        value={value}
        onChange={(e) => onChange(e.target.value as T)}
        aria-label={tr('نوع سفارش', 'Order type')}
        className="h-8 w-full cursor-pointer appearance-none rounded-md border border-slate-700 bg-[#151c2c] pe-8 ps-2 text-xs font-semibold text-slate-200 outline-none focus:border-emerald-500"
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      <ChevronDown className="pointer-events-none absolute end-2 top-2 h-4 w-4 text-slate-500" />
    </div>
  );
}

const MARKS = [0, 25, 50, 75, 100];
/** a finger rarely hits a mark exactly */
const SNAP = 3;

/** Share of the balance to use, 0 to 100 %. */
export function PercentSlider({ value, onChange, disabled }: { value: number; onChange: (pct: number) => void; disabled?: boolean }) {
  return (
    <div dir="ltr" className={`relative h-5 ${disabled ? 'opacity-60' : ''}`}>
      <div className="absolute inset-x-1 top-1/2 h-0.5 -translate-y-1/2 rounded bg-[#333d52]">
        <div className="h-full rounded bg-emerald-500" style={{ width: `${value}%` }} />
        {MARKS.map((m) => (
          <span
            key={m}
            className={`absolute top-1/2 h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full border ${
              value >= m && value > 0 ? 'border-emerald-500 bg-emerald-500' : 'border-[#475569] bg-[#1b2334]'
            }`}
            style={{ left: `${m}%` }}
          />
        ))}
        {value > 0 && (
          <span
            className="absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-emerald-500 bg-white"
            style={{ left: `${value}%` }}
          />
        )}
      </div>
      <input
        type="range"
        min={0}
        max={100}
        value={value}
        disabled={disabled}
        aria-label={tr('درصد موجودی', 'Share of balance')}
        onChange={(e) => {
          const v = Number(e.target.value);
          onChange(MARKS.find((m) => Math.abs(m - v) <= SNAP) ?? v);
        }}
        className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
      />
    </div>
  );
}
