import React, { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { textDir, tr } from '../../i18n';

/** The user's own price impact limit in bps, kept on this device; null = the market's limit. */
const KEY = 'sepex_spot_impact_bps';
/** same range as the server */
const MIN = 10;
const MAX = 9000;
const PRESETS = [100, 300, 500];

function saved(): number | null {
  try {
    const n = Number(localStorage.getItem(KEY));
    return Number.isInteger(n) && n >= MIN && n <= MAX ? n : null;
  } catch {
    return null;
  }
}

export function useImpactLimit() {
  const [own, setOwn] = useState<number | null>(saved);
  const save = (v: number | null) => {
    setOwn(v);
    try {
      if (v === null) localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, String(v));
    } catch {
      /* storage unavailable */
    }
  };
  return [own, save] as const;
}

export const pctText = (bps: number) => String(bps / 100);

/** How far a market order may move the price: one line in the order form that opens the choices. */
export function ImpactLimit({ own, max, symbol, onChange }: { own: number | null; max: number; symbol: string; onChange: (bps: number | null) => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(() => (own !== null && !PRESETS.includes(own) ? pctText(own) : ''));
  const used = own === null ? max : Math.min(own, max);
  const typed = text.trim() === '' ? null : Math.round(Number(text) * 100);
  const bad = typed !== null && !(typed >= MIN && typed <= max);

  const type = (v: string) => {
    const t = v.replace(/[^0-9.]/g, '');
    setText(t);
    const n = Math.round(Number(t) * 100);
    if (t.trim() && n >= MIN && n <= max) onChange(n);
  };
  const chip = (label: string, v: number | null, on: boolean) => (
    <button
      key={label}
      type="button"
      dir={textDir()}
      aria-pressed={on}
      onClick={() => {
        setText('');
        onChange(v);
      }}
      className={`h-7 flex-1 whitespace-nowrap rounded-md border px-1.5 text-xs font-semibold ${
        on ? 'border-sky-500 bg-sky-500/15 text-white' : 'border-transparent bg-[#1b2334] text-slate-400 hover:text-slate-200'
      }`}
    >
      {label}
    </button>
  );

  return (
    <div data-impact-limit dir={textDir()} className="text-xs">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="flex w-full items-center justify-between gap-2 py-0.5 font-semibold text-slate-400 hover:text-slate-200">
        <span className="text-start">{tr('حد تغییر قیمت', 'Price impact limit')}</span>
        <span className="flex items-center gap-1 text-slate-100">
          <bdi dir="ltr">{pctText(used)}%</bdi>
          <ChevronDown className={`h-3.5 w-3.5 text-slate-500 transition-transform ${open ? 'rotate-180' : ''}`} />
        </span>
      </button>
      {open && (
        <div className="mt-1 space-y-2 rounded-lg bg-slate-900/70 p-2">
          <div className="flex flex-wrap gap-1" dir="ltr">
            {PRESETS.filter((p) => p < max).map((p) => chip(`${pctText(p)}%`, p, used === p && !text))}
            {chip(tr('حداکثر {0}٪', 'Max {0}%', pctText(max)), null, used === max && !text)}
          </div>
          <label className={`flex h-8 items-center gap-2 rounded-md bg-[#1b2334] px-2 ring-inset focus-within:ring-1 ${bad ? 'ring-1 ring-rose-500' : 'ring-sky-500'}`} dir="ltr">
            <input
              inputMode="decimal"
              value={text}
              onChange={(e) => type(e.target.value)}
              placeholder={tr('عدد دلخواه', 'Custom')}
              aria-label={tr('عدد دلخواه', 'Custom')}
              className="min-w-0 flex-1 bg-transparent font-semibold text-white outline-none placeholder:text-slate-600"
            />
            <span className="text-slate-500">%</span>
          </label>
          {bad && <p className="text-rose-400">{tr('برای {0} عددی از {1} تا {2} درصد بنویسید.', 'For {0}, enter {1} to {2} percent.', symbol, pctText(MIN), pctText(max))}</p>}
          <p className="leading-5 text-slate-500">
            {tr(
              'سفارش بازار وقتی قیمت را به این اندازه جابه‌جا کند متوقف می‌شود. باقی لغو می‌شود و در موجودی شما می‌ماند.',
              'A market order stops once it has moved the price this far. The rest is cancelled and stays in your balance.',
            )}
          </p>
          {used > 1000 && (
            <p className="leading-5 text-amber-400">
              {tr('با حد بالای ۱۰٪ ممکن است خیلی بدتر از قیمت بازار معامله کنید.', 'With a limit above 10%, you may trade at a much worse price than the market price.')}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
