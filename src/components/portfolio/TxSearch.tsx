import React, { useState } from 'react';
import { ExternalLink, Search, X } from 'lucide-react';
import { authedGet } from '../../firebase';
import { explorerTx } from '../../lib/explorer';
import { formatUnits } from '../../lib/units';

interface Found {
  kind: 'transfer' | 'deposit' | 'withdrawal' | 'project' | 'return' | 'trade' | 'p2p';
  id: string;
  status: string;
  direction: 'in' | 'out';
  asset: string;
  decimals: number;
  amount: string;
  fee: string | null;
  quote: { asset: string; decimals: number; amount: string } | null;
  counterparty: { label: string | null; accountNo: string | null } | null;
  chain: string | null;
  hash: string | null;
  note: string | null;
  createdAt: string;
}

/** Finds one of the signed-in user's own transactions by number, blockchain hash or explorer link. */
export function TxSearch({ fa, statusName }: { fa: boolean; statusName: (status: string) => string }) {
  const L = (f: string, e: string) => (fa ? f : e);
  const [text, setText] = useState('');
  const [found, setFound] = useState<Found[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const search = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    setError('');
    setFound(null);
    try {
      const r = await authedGet<{ rows: Found[] }>(`/api/transactions/search?q=${encodeURIComponent(text.trim())}`);
      if (r.ok) setFound(r.data.rows);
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
  const kinds: Record<Found['kind'], [string, string]> = {
    transfer: [L('ارسال داخلی', 'Sent'), L('دریافت داخلی', 'Received')],
    deposit: [L('واریز', 'Deposit'), L('واریز', 'Deposit')],
    withdrawal: [L('برداشت', 'Withdrawal'), L('برداشت', 'Withdrawal')],
    project: [L('ارسال از پروژه', 'Sent from a project'), L('دریافت از پروژه', 'Received from a project')],
    return: [L('ارسال به پروژه', 'Sent to a project'), L('دریافت از کاربر', 'Received from a user')],
    trade: [L('فروش اسپات', 'Spot sale'), L('خرید اسپات', 'Spot purchase')],
    p2p: [L('فروش P2P', 'P2P sale'), L('خرید P2P', 'P2P purchase')],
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
        <div key={`${t.kind}${t.id}`} className="space-y-1 rounded-2xl border border-emerald-900/60 bg-emerald-950/20 p-3 text-xs">
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm font-semibold text-white">{kinds[t.kind][t.direction === 'out' ? 0 : 1]}</span>
            <span dir="ltr" className={`font-mono-num text-sm font-semibold ${t.direction === 'in' ? 'text-emerald-400' : 'text-white'}`}>
              {t.direction === 'in' ? '+' : '-'}
              {formatUnits(t.amount, t.decimals)} {t.asset}
            </span>
          </div>
          <div className="flex items-center justify-between gap-3 text-slate-400">
            <span>{new Date(t.createdAt).toLocaleString(fa ? 'fa-IR' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' })}</span>
            <span>{statusName(t.status)}</span>
          </div>
          {t.quote && (
            <div dir="ltr" className="font-mono-num text-end text-slate-400">
              {formatUnits(t.quote.amount, t.quote.decimals)} {t.quote.asset}
            </div>
          )}
          {t.fee && (
            <div className="text-slate-400">
              {L('کارمزد:', 'Fee:')} <bdi className="font-mono-num">{formatUnits(t.fee, t.decimals)} {t.asset}</bdi>
            </div>
          )}
          {t.counterparty?.label && (
            <div className="text-slate-400">
              {t.direction === 'out' ? L('به', 'To') : L('از', 'From')} <bdi>{t.counterparty.label}</bdi>
              {t.note && <> · <bdi>{t.note}</bdi></>}
            </div>
          )}
          <div className="flex items-center justify-between gap-3">
            <bdi className="min-w-0 break-all font-mono-num text-slate-500">{t.id}</bdi>
            {t.hash && (
              <a href={explorerTx(t.chain, t.hash)} target="_blank" rel="noreferrer" className="inline-flex shrink-0 items-center gap-1 text-sky-300 hover:text-sky-200">
                {L('در بلاکچین', 'On the blockchain')}
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
