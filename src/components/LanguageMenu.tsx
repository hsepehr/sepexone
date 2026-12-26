import React, { useEffect, useRef, useState } from 'react';
import { Check, Globe } from 'lucide-react';
import { LANGUAGES, tr, type Language } from '../i18n';

/** Globe button with the list of page languages, each in its own name. */
export function LanguageMenu({ language, onChange }: { language: Language; onChange: (l: Language) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={tr('زبان', 'Language')}
        className="flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-2 text-xs font-medium text-slate-300 transition-colors hover:text-white"
      >
        <Globe className="h-4 w-4" />
        <span dir="ltr">{language.toUpperCase()}</span>
      </button>
      {open && (
        <div role="menu" className="absolute end-0 top-full z-50 mt-2 max-h-[70vh] w-48 overflow-y-auto rounded-2xl border border-slate-800 bg-[#111827] p-1.5 shadow-2xl shadow-black/50">
          {LANGUAGES.map((l) => (
            <button
              key={l.code}
              type="button"
              role="menuitemradio"
              aria-checked={l.code === language}
              lang={l.code}
              dir={l.rtl ? 'rtl' : 'ltr'}
              onClick={() => {
                setOpen(false);
                if (l.code !== language) onChange(l.code);
              }}
              className={`flex min-h-[40px] w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-3 py-2 text-start text-sm transition-colors ${
                l.code === language ? 'bg-emerald-500/10 text-emerald-300' : 'text-slate-200 hover:bg-slate-800/70'
              }`}
            >
              {l.name}
              {l.code === language && <Check className="h-4 w-4 shrink-0" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
