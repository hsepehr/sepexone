/** Every donation, payout and return, newest first, with the reports and pictures of each payout. */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDownLeft, ArrowUpRight, Clock, FileCheck2, MapPin, RotateCcw, X } from 'lucide-react';
import { authedGet } from '../../firebase';
import { tr } from '../../i18n';
import { photoUrl, tokens, usdText, words, type Fund, type Move } from '../../lib/charity';
import { Notice, Segmented } from '../portfolio/Sheet';
import { txTime } from '../portfolio/TxSheet';
import { card, inner } from '../staking/PoolStaking';

type Tab = 'all' | 'in' | 'out' | 'mine';
interface Page {
  moves: Move[];
  next: string | null;
}

export function MoneyFlow({ funds, signedIn, version }: { funds: Fund[]; signedIn: boolean; version: number }) {
  const [tab, setTab] = useState<Tab>('all');
  const [fund, setFund] = useState('');
  const [page, setPage] = useState<Page | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [photo, setPhoto] = useState<string | null>(null);
  const latest = useRef(0);

  const load = useCallback(async (before?: string) => {
    const n = ++latest.current;
    setBusy(true);
    const q = new URLSearchParams({ ...(tab !== 'all' && tab !== 'mine' && { what: tab }), ...(fund && tab !== 'mine' && { fund }), ...(before && { before }) });
    const r: Page | null = await (tab === 'mine'
      ? authedGet<Page>(`/api/charity/mine?${q}`).then((x) => (x.ok ? x.data : null))
      : fetch(`/api/charity/moves?${q}`).then((x) => (x.ok ? x.json() : null))
    ).catch(() => null);
    if (n !== latest.current) return;
    setBusy(false);
    setFailed(!r);
    if (r) setPage((old) => (before && old ? { moves: [...old.moves, ...r.moves], next: r.next } : r));
  }, [tab, fund]);
  useEffect(() => {
    setPage(null);
    void load();
  }, [load, version]);

  const nameOf = (id: string) => {
    const f = funds.find((x) => x.id === id);
    return f ? words(f.title) : '';
  };
  return (
    <section className={card}>
      <div className={inner}>
        <h2 className="text-lg font-bold text-white">{tr('جریان پول', 'Where the money goes')}</h2>
        <p className="mb-4 mt-0.5 text-sm leading-6 text-slate-400">{tr('هر کمک و هر پرداخت همان لحظه این‌جا ثبت می‌شود. هیچ‌کس، حتی ادمین، آن را پاک یا عوض کرده نمی‌تواند.', 'Each donation and payout is listed here at once. Nobody can delete or change it, not even an admin.')}</p>
        <div className="mb-3 space-y-2">
          <div className="-mx-1 overflow-x-auto px-1">
            <Segmented<Tab>
              value={tab}
              onChange={setTab}
              options={[
                { id: 'all', label: tr('همه', 'All') }, { id: 'in', label: tr('کمک‌ها', 'Donations') }, { id: 'out', label: tr('پرداخت‌ها', 'Payouts') },
                ...(signedIn ? [{ id: 'mine' as const, label: tr('از من', 'Mine') }] : []),
              ]}
            />
          </div>
          {funds.length > 1 && tab !== 'mine' && (
            <select value={fund} onChange={(e) => setFund(e.target.value)} aria-label={tr('صندوق', 'Fund')} className="w-full rounded-2xl border border-slate-800/80 bg-[#0d1424] px-4 py-2.5 text-sm text-white [color-scheme:dark] focus:border-slate-600 focus:outline-none">
              <option value="">{tr('همهٔ صندوق‌ها', 'All funds')}</option>
              {funds.map((f) => <option key={f.id} value={f.id}>{words(f.title)}</option>)}
            </select>
          )}
        </div>
        {failed && <Notice kind="error">{tr('لست بارگذاری نشد. دوباره امتحان کنید.', 'The list could not be loaded. Please try again.')}</Notice>}
        {!page && !failed && <p className="py-8 text-center text-sm text-slate-500">{tr('در حال بارگذاری…', 'Loading…')}</p>}
        {page && !page.moves.length && <p className="py-8 text-center text-sm text-slate-500">{tr('هنوز چیزی ثبت نشده است.', 'Nothing here yet.')}</p>}
        <ul>{page?.moves.map((m) => <Row key={m.tx} m={m} fund={nameOf(m.fund)} onPhoto={setPhoto} />)}</ul>
        {page?.next && (
          <button type="button" disabled={busy} onClick={() => void load(page.next!)} className="mt-3 w-full cursor-pointer rounded-2xl bg-white/[0.06] py-3 text-sm font-semibold text-white hover:bg-white/10 disabled:opacity-50">{busy ? '…' : tr('بیشتر', 'Show more')}</button>
        )}
      </div>
      {photo && <Photo id={photo} onClose={() => setPhoto(null)} />}
    </section>
  );
}

function Row({ m, fund, onPhoto }: { m: Move; fund: string; onPhoto: (id: string) => void }) {
  const out = m.what === 'payout';
  const Icon = m.what === 'donation' ? ArrowDownLeft : out ? ArrowUpRight : RotateCcw;
  const reported = m.reports.some((r) => !r.removed);
  return (
    <li className="border-t border-slate-800/80 py-3.5 first:border-0">
      <div className="flex items-start gap-3">
        <span className={`grid h-9 w-9 flex-none place-items-center rounded-full ${out ? 'bg-sky-400/10 text-sky-300' : 'bg-emerald-400/10 text-emerald-300'}`}><Icon className="h-4 w-4" /></span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3">
            <span className="min-w-0 break-words font-semibold text-white">
              {m.what === 'donation' ? <bdi>{m.name ?? tr('بی‌نام', 'Anonymous')}</bdi> : out ? <bdi>{words(m.purpose!)}</bdi> : tr('پول مصرف‌نشده به صندوق برگشت', 'Unspent money came back to the fund')}
            </span>
            <span dir="ltr" className={`whitespace-nowrap font-mono-num font-bold ${out ? 'text-sky-300' : 'text-emerald-300'}`}>{out ? '-' : '+'}{tokens(m.amount, m.decimals, m.asset)}</span>
          </div>
          <div className="mt-0.5 flex flex-wrap justify-between gap-x-3 text-xs leading-5 text-slate-400">
            <span className="min-w-0 break-words"><bdi>{fund}</bdi> · {txTime(m.at)}</span>
            {m.usd !== null && <bdi className="font-mono-num">{usdText(m.usd)}</bdi>}
          </div>
          {out && (
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
              <span className="flex items-center gap-1 text-slate-300"><MapPin className="h-3.5 w-3.5" /><bdi>{m.place}</bdi></span>
              {reported
                ? <span className="flex items-center gap-1 text-emerald-300"><FileCheck2 className="h-3.5 w-3.5" />{tr('گزارش دارد', 'Reported')}</span>
                : <span className="flex items-center gap-1 text-amber-300"><Clock className="h-3.5 w-3.5" />{tr('در انتظار گزارش', 'Waiting for the report')}</span>}
              {m.returned !== '0' && <span className="text-slate-400">{tr('برگشته به صندوق:', 'Came back to the fund:')} <bdi className="font-mono-num">{tokens(m.returned, m.decimals, m.asset)}</bdi></span>}
            </div>
          )}
          <div className="mt-0.5 break-all font-mono-num text-[11px] text-slate-500"><bdi>{m.id}</bdi></div>
          {m.reports.map((r) => (
            <div key={r.id} className="mt-2.5 rounded-2xl border border-slate-800/80 bg-[#0d1424] p-3 text-sm">
              {r.removed ? (
                <p className="text-xs leading-5 text-slate-400">{tr('یک گزارش برداشته شد. دلیل:', 'A report was taken down. Reason:')} <bdi>{r.removed}</bdi></p>
              ) : (
                <>
                  <p dir="auto" className="whitespace-pre-line break-words leading-6 text-slate-200">{words(r.text)}</p>
                  {(r.families || r.people) && (
                    <p className="mt-1 text-xs font-semibold text-emerald-300">
                      {[r.families && tr('{0} فامیل', '{0} families', r.families.toLocaleString('en-US')), r.people && tr('{0} نفر', '{0} people', r.people.toLocaleString('en-US'))].filter(Boolean).join(' · ')}
                    </p>
                  )}
                  {r.photos.length > 0 && (
                    <div className="mt-2.5 grid grid-cols-4 gap-2 sm:grid-cols-6">
                      {r.photos.map((p, i) => (
                        <button key={p} type="button" onClick={() => onPhoto(p)} aria-label={tr('سند {0}', 'Proof {0}', i + 1)} className="aspect-square cursor-pointer overflow-hidden rounded-xl border border-slate-800 hover:border-slate-500">
                          <img src={photoUrl(p)} alt="" loading="lazy" className="h-full w-full object-cover" />
                        </button>
                      ))}
                    </div>
                  )}
                  <p className="mt-2 text-[11px] text-slate-500">{txTime(r.at)}</p>
                </>
              )}
            </div>
          ))}
        </div>
      </div>
    </li>
  );
}

function Photo({ id, onClose }: { id: string; onClose: () => void }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onClose]);
  return (
    <div role="dialog" aria-modal="true" aria-label={tr('سند', 'Proof')} onClick={onClose} className="fixed inset-0 z-[80] grid place-items-center bg-black/85 p-4">
      <button type="button" autoFocus onClick={onClose} aria-label={tr('بستن', 'Close')} className="absolute end-4 top-4 grid h-11 w-11 cursor-pointer place-items-center rounded-full bg-white/10 text-white hover:bg-white/20"><X className="h-5 w-5" /></button>
      <img src={photoUrl(id)} alt={tr('سند', 'Proof')} onClick={(e) => e.stopPropagation()} className="max-h-[86vh] max-w-full rounded-2xl object-contain" />
    </div>
  );
}
