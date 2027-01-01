import React, { createContext, useContext, useState } from 'react';
import { Check, Copy, X } from 'lucide-react';
import type { Lang, MethodTag, Stats } from './lib';
import { onlyEnglish, trEn } from '../i18n';

/* ---------------- language context ---------------- */
const LangCtx = createContext<Lang>('en');
export const LangProvider = LangCtx.Provider;
/** `L('English', 'فارسی', ...values)`: see src/i18n (values go in as {0}, {1}…). */
export function useL() {
  const lang = useContext(LangCtx);
  const L = lang === 'en' ? onlyEnglish : trEn;
  return { lang, fa: lang === 'fa', L };
}

/* ---------------- primitives ---------------- */
export const cx = (...c: Array<string | false | null | undefined>) => c.filter(Boolean).join(' ');

export function Card({ className, children }: { className?: string; children: React.ReactNode }) {
  return <div className={cx('rounded-2xl border border-[#1c2742] bg-[#0d1424]', className)}>{children}</div>;
}

type BtnKind = 'primary' | 'buy' | 'danger' | 'ghost' | 'subtle';
export function Btn({
  kind = 'primary',
  className,
  busy,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { kind?: BtnKind; busy?: boolean }) {
  const k = {
    primary: 'bg-brand-600 hover:bg-brand-500 text-white',
    buy: 'bg-emerald-600 hover:bg-emerald-500 text-white',
    danger: 'bg-[#f6465d] hover:bg-[#ff5b70] text-white',
    ghost: 'bg-[#111a2e] hover:bg-[#16213a] text-slate-100 border border-[#1c2742]',
    subtle: 'text-slate-400 hover:text-slate-100',
  }[kind];
  return (
    <button
      {...props}
      disabled={props.disabled || busy}
      className={cx('rounded-xl px-4 py-2.5 text-sm font-bold whitespace-nowrap transition disabled:opacity-50 disabled:cursor-not-allowed', k, className)}
    >
      {busy ? '…' : props.children}
    </button>
  );
}

export function Field({ label, hint, children, className }: { label?: React.ReactNode; hint?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <label className={cx('block', className)}>
      {label && <div className="mb-1.5 flex justify-between gap-2 text-[13px] text-slate-400">{label}</div>}
      {children}
      {hint && <div className="mt-1.5 text-xs text-slate-500">{hint}</div>}
    </label>
  );
}

export const inputCls =
  'rounded-xl border border-[#1c2742] bg-[#111a2e] px-3.5 py-2.5 text-sm text-slate-100 outline-none placeholder:text-slate-500 focus:border-brand-600';

/** Full width unless the caller sets its own width (w-…). */
const width = (c?: string) => (c && /(^|\s)!?w-/.test(c) ? '' : 'w-full');
export function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={cx(inputCls, width(props.className), props.className)} />;
}
export function Select(props: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} className={cx(inputCls, width(props.className), 'appearance-auto', props.className)} />;
}
export function TextArea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...props} className={cx(inputCls, width(props.className), 'min-h-[80px]', props.className)} />;
}

export function Seg<T extends string>({
  value,
  options,
  onChange,
  className,
}: {
  value: T;
  options: Array<{ value: T; label: React.ReactNode; tone?: 'buy' | 'sell' }>;
  onChange: (v: T) => void;
  className?: string;
}) {
  return (
    <div className={cx('inline-flex rounded-xl border border-[#1c2742] bg-[#0d1424] p-1', className)}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          onClick={() => onChange(o.value)}
          className={cx(
            'flex-1 whitespace-nowrap rounded-lg px-5 py-1.5 text-sm font-bold transition',
            value === o.value
              ? o.tone === 'sell'
                ? 'bg-[#f6465d] text-white'
                : o.tone === 'buy'
                  ? 'bg-emerald-600 text-white'
                  : 'bg-[#16213a] text-white'
              : 'text-slate-400 hover:text-slate-200',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Badge({ tone = 'slate', children, className }: { tone?: 'green' | 'yellow' | 'red' | 'blue' | 'slate'; children: React.ReactNode; className?: string }) {
  const t = {
    green: 'bg-emerald-500/10 text-emerald-300',
    yellow: 'bg-amber-500/10 text-amber-300',
    red: 'bg-rose-500/10 text-rose-300',
    blue: 'bg-sky-500/10 text-sky-300',
    slate: 'bg-slate-500/10 text-slate-300',
  }[tone];
  return <span className={cx('inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-bold', t, className)}>{children}</span>;
}

export function Num({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <span dir="ltr" className={cx('font-mono-num', className)} style={{ unicodeBidi: 'isolate' }}>
      {children}
    </span>
  );
}

export function CopyBtn({ value }: { value: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard?.writeText(value);
        setDone(true);
        setTimeout(() => setDone(false), 1200);
      }}
      className="ms-1.5 inline-flex items-center rounded-md border border-[#1c2742] px-1.5 py-0.5 text-[11px] text-slate-400 hover:text-white"
    >
      {done ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
    </button>
  );
}

export function MethodTags({ methods }: { methods: Array<Pick<MethodTag, 'name' | 'color'>> }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {methods.map((m, i) => (
        <span key={i} className="rounded-md bg-[#121c33] px-2 py-0.5 text-xs text-slate-200" style={{ borderInlineStart: `3px solid ${m.color}` }}>
          {m.name}
        </span>
      ))}
    </div>
  );
}

const AV_COLORS = ['#7c3aed', '#0ea5e9', '#db2777', '#059669', '#ea580c', '#2563eb', '#ca8a04', '#9333ea'];
export function Avatar({ name, online, size = 36 }: { name: string; online?: boolean; size?: number }) {
  const color = AV_COLORS[[...name].reduce((a, c) => a + c.charCodeAt(0), 0) % AV_COLORS.length];
  return (
    <div className="relative grid flex-none place-items-center rounded-full font-extrabold text-white" style={{ width: size, height: size, background: color, fontSize: size * 0.42 }}>
      {name.slice(0, 1).toUpperCase()}
      {online !== undefined && (
        <span className={cx('absolute -bottom-px -start-px h-2.5 w-2.5 rounded-full border-2 border-[#0d1424]', online ? 'bg-emerald-500' : 'bg-slate-500')} />
      )}
    </div>
  );
}

/** "Online" or "Last seen 12 min ago". */
export function Presence({ online, lastSeen, className }: { online: boolean; lastSeen?: string | null; className?: string }) {
  const { L } = useL();
  if (online) return <span className={cx('text-emerald-400', className)}>{L('Online', 'آنلاین')}</span>;
  if (!lastSeen) return <span className={cx('text-slate-500', className)}>{L('Offline', 'آفلاین')}</span>;
  const min = Math.max(1, Math.round((Date.now() - new Date(lastSeen).getTime()) / 60_000));
  const v =
    min < 60
      ? L('{0} min ago', '{0} دقیقه پیش', min)
      : min < 48 * 60
        ? L('{0} h ago', '{0} ساعت پیش', Math.round(min / 60))
        : L('{0} days ago', '{0} روز پیش', Math.round(min / 1440));
  return (
    <span className={cx('text-slate-500', className)}>
      {L('Offline', 'آفلاین')} · {L('seen', 'آخرین بازدید')} {v}
    </span>
  );
}

export function StatsLine({ s }: { s: Stats }) {
  const { L } = useL();
  return (
    <div className="mt-0.5 text-xs text-slate-400">
      <Num>{s.trades30d}</Num> {L('orders', 'معامله')}
      {s.completion30d !== null && (
        <>
          {' · '}
          <Num>{s.completion30d}%</Num> {L('completion', 'تکمیل')}
        </>
      )}
      {s.positive !== null && (
        <>
          {' · 👍 '}
          <Num>{s.positive}%</Num>
        </>
      )}
    </div>
  );
}

export function Modal({ title, onClose, children, wide }: { title: React.ReactNode; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-0 sm:items-center sm:p-4" onClick={onClose}>
      <div
        className={cx('max-h-[92vh] w-full overflow-y-auto rounded-t-2xl border border-[#1c2742] bg-[#0d1424] p-5 sm:rounded-2xl', wide ? 'sm:max-w-2xl' : 'sm:max-w-md')}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-lg font-bold">{title}</h3>
          <button onClick={onClose} className="text-slate-400 hover:text-white">
            <X className="h-5 w-5" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function Notice({ tone = 'yellow', children, className }: { tone?: 'yellow' | 'red' | 'blue' | 'green'; children: React.ReactNode; className?: string }) {
  const t = {
    yellow: 'border-amber-700/50 bg-amber-950/40 text-amber-100',
    red: 'border-rose-800/60 bg-rose-950/40 text-rose-100',
    blue: 'border-sky-800/60 bg-sky-950/40 text-sky-100',
    green: 'border-emerald-800/60 bg-emerald-950/40 text-emerald-100',
  }[tone];
  return <div className={cx('rounded-xl border px-4 py-3 text-[13px] leading-7', t, className)}>{children}</div>;
}

export function ErrorText({ children }: { children: React.ReactNode }) {
  if (!children) return null;
  return <div className="mt-2 text-sm text-rose-300">{children}</div>;
}

export function Empty({ children }: { children: React.ReactNode }) {
  return <div className="px-4 py-12 text-center text-sm text-slate-500">{children}</div>;
}

export function Logo({ suffix }: { suffix?: string }) {
  return (
    <a href="/" className="flex items-center gap-2 font-bold" dir="ltr">
      <img src="/sepex-icon.svg" alt="" width={32} height={32} className="h-8 w-8 shrink-0" />
      <span className="text-lg">Sepex</span>
      {suffix && <span className="rounded-md bg-amber-400/10 px-1.5 py-0.5 text-xs font-extrabold text-amber-300">{suffix}</span>}
    </a>
  );
}
