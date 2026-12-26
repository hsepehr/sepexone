import React, { useState } from 'react';
import { Search, X } from 'lucide-react';
import { authedGet } from '../../firebase';
import { formatUnits } from '../../lib/units';
import { tr } from '../../i18n';
import { txTime, txTitle, type OpenTx, type StatusOf, type UserTx } from './TxSheet';

/** Finds one of the signed-in user's own transactions by number, blockchain hash or explorer link. */
export function TxSearch({ statusOf, onOpen }: { statusOf: StatusOf; onOpen: (t: OpenTx) => void }) {
  const L = tr;
  const [text, setText] = useState('');
  const [found, setFound] = useState<UserTx[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const open = (t: UserTx) => onOpen({ id: t.id, kind: t.kind, at: t.createdAt });
  const search = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    setError('');
    setFound(null);
    try {
      const r = await authedGet<{ rows: UserTx[] }>(`/api/transactions/search?q=${encodeURIComponent(text.trim())}`);
      if (r.ok) {
        setFound(r.data.rows);
        if (r.data.rows.length === 1) open(r.data.rows[0]);
      }
      else setError(r.data.error || L('جستجو انجام نشد.', 'The search failed.'));
    } catch {
      setError(L('جستجو انجام نشد.', 'The search failed.'));
    } finally {
      setBusy(false);
    }
  };
  const clear = () => {
    setText('');
    setFound(null);
    setError('');
  };
  return (
    <div className="px-3 pb-2 space-y-2">
      <form role="search" onSubmit={search} className="relative">
        <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          maxLength={400}
          enterKeyHint="search"
          aria-label={L('جستجوی تراکنش', 'Search transactions')}
          placeholder={L('شماره، هش یا لینک تراکنش', 'Transaction number, hash or link')}
          className="w-full rounded-2xl border border-slate-800 bg-white/[0.03] ps-9 pe-9 py-2.5 text-xs text-white outline-none placeholder:text-slate-500 focus:border-emerald-600"
        />
        {text && (
          <button type="button" onClick={clear} aria-label={L('پاک کردن', 'Clear')} className="absolute end-3 top-1/2 -translate-y-1/2 text-slate-500 hover:text-white cursor-pointer">
            <X className="h-4 w-4" />
          </button>
        )}
      </form>
      {busy && <p className="text-xs text-slate-500">{L('در حال جستجو…', 'Searching…')}</p>}
      {error && <p className="text-xs text-rose-300">{error}</p>}
      {found && !found.length && (
        <p className="text-xs text-slate-400">{L('در حساب شما تراکنشی با این شماره یا لینک نیست.', 'Your account has no transaction with this number or link.')}</p>
      )}
      {found?.map((t) => (
        <button
          key={`${t.kind}${t.id}${t.createdAt}`}
          type="button"
          onClick={() => open(t)}
          className="block w-full space-y-1 rounded-2xl border border-emerald-900/60 bg-emerald-950/20 p-3 text-start text-xs hover:border-emerald-700 cursor-pointer"
        >
          <span className="flex items-center justify-between gap-3">
            <span className="text-sm font-semibold text-white">{txTitle(t)}</span>
            <span dir="ltr" className={`font-mono-num text-sm font-semibold ${t.direction === 'in' ? 'text-emerald-400' : 'text-white'}`}>
              {t.direction === 'in' ? '+' : '-'}
              {formatUnits(t.amount, t.decimals)} {t.asset}
            </span>
          </span>
          <span className="flex items-center justify-between gap-3 text-slate-400">
            <span>{txTime(t.createdAt)}</span>
            <span>{statusOf(t.status).name}</span>
          </span>
          <span className="flex items-center justify-between gap-3">
            <bdi className="min-w-0 break-all font-mono-num text-slate-500">{t.id}</bdi>
            <span className="shrink-0 font-semibold text-emerald-300">{L('مشخصات', 'Details')}</span>
          </span>
        </button>
      ))}
    </div>
  );
}
