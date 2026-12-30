/** A dropdown of tokens with their logos. Longer lists can be searched. */
import React, { useEffect, useId, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { tr } from '../../i18n';
import { TokenIcon } from '../swap/TokenIcon';
import { useAssetMeta } from './assetMeta';

export interface TokenOption {
  code: string;
  name?: string;
  /** shown at the end of the row, like the balance */
  note?: string;
}

export function TokenSelect({ options, value, onChange, label }: { options: TokenOption[]; value: string; onChange: (code: string) => void; label: string }) {
  const meta = useAssetMeta();
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const picked = options.find((o) => o.code === value);
  const q = query.trim().toLowerCase();
  const shown = q ? options.filter((o) => o.code.toLowerCase().includes(q) || o.name?.toLowerCase().includes(q)) : options;

  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);

  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  const pick = (code: string) => {
    onChange(code);
    close();
  };
  const keys = (e: React.KeyboardEvent) => {
    if (!open) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') {
      e.preventDefault(); // the form around must not be sent
      if (shown[0]) pick(shown[0].code);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const rows = [...(box.current?.querySelectorAll<HTMLElement>('[role=option]') ?? [])];
      const at = rows.indexOf(document.activeElement as HTMLElement);
      rows[Math.max(0, Math.min(rows.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))]?.focus();
    }
  };

  return (
    <div ref={box} className="relative" onKeyDown={keys}>
      <button
        ref={button}
        type="button"
        aria-label={`${label}: ${picked?.code ?? tr('انتخاب توکن', 'Select token')}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => {
          setQuery('');
          setOpen(!open);
        }}
        className="flex w-full cursor-pointer items-center gap-3 rounded-2xl border border-slate-800/80 bg-[#0d1424] px-4 py-3 text-sm hover:border-slate-600"
      >
        {picked ? <Row o={picked} logo={meta.logo(picked.code)} /> : <span className="flex-1 text-start text-slate-400">{tr('انتخاب توکن', 'Select token')}</span>}
        <ChevronDown className={`h-4 w-4 flex-none text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="absolute inset-x-0 z-40 mt-2 rounded-2xl border border-slate-700 bg-[#0d1424] p-1.5 shadow-xl shadow-black/50">
          {options.length > 6 && (
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label={tr('جستجوی توکن', 'Search tokens')}
              placeholder={tr('جستجوی توکن', 'Search tokens')}
              className="mb-1.5 w-full rounded-xl bg-white/[0.05] px-3 py-2.5 text-base text-white outline-none placeholder:text-slate-500 sm:text-sm"
            />
          )}
          <div id={id} role="listbox" aria-label={label} className="max-h-64 overflow-y-auto">
            {shown.map((o) => (
              <button
                key={o.code}
                type="button"
                role="option"
                aria-selected={o.code === value}
                onClick={() => pick(o.code)}
                className={`flex w-full cursor-pointer items-center gap-3 rounded-xl px-2.5 py-2.5 text-sm outline-none focus-visible:bg-white/[0.08] ${o.code === value ? 'bg-emerald-500/10' : 'hover:bg-white/[0.05]'}`}
              >
                <Row o={o} logo={meta.logo(o.code)} />
                <Check className={`h-4 w-4 flex-none text-emerald-300 ${o.code === value ? '' : 'invisible'}`} />
              </button>
            ))}
            {!shown.length && <p className="px-3 py-4 text-center text-sm text-slate-400">{tr('توکنی پیدا نشد', 'No tokens found')}</p>}
          </div>
        </div>
      )}
    </div>
  );
}

function Row({ o, logo }: { o: TokenOption; logo: string }) {
  return (
    <>
      <TokenIcon symbol={o.code} logoUrl={logo} size={26} />
      <span className="min-w-0 flex-1 text-start">
        <span className="block font-semibold text-white"><bdi>{o.code}</bdi></span>
        {o.name && o.name !== o.code && <span className="block truncate text-xs text-slate-400"><bdi>{o.name}</bdi></span>}
      </span>
      {o.note && <bdi className="font-mono-num text-xs text-slate-400">{o.note}</bdi>}
    </>
  );
}
