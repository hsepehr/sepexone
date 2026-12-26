import React, { useCallback, useEffect, useState } from 'react';
import { authedGet, authedPatch, authedPost } from '../firebase';
import { usePager } from './admin/ui';
import { checkText, fmtUsd, shortAddr, type CheckResult } from './listings/labels';

interface Suggested {
  priceTick: string;
  /** decimals of the price unit; more than the quote token's for very small prices */
  priceDecimals?: number;
  qtyStep: string;
  minOrder: string;
}

interface AdminListing {
  id: string;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  symbol: string;
  name: string;
  imageUrl: string | null;
  tokenAddress: string;
  poolAddress: string;
  quote: string;
  assetCode: string | null;
  market: string | null;
  website: string | null;
  telegram: string | null;
  twitter: string | null;
  description: string | null;
  contact: string | null;
  fee: string;
  feeAsset: string;
  reviewNote: string | null;
  applicantUid: string;
  createdAt: string;
  checks: CheckResult;
  liquidityUsd: number | null;
  suggested: Suggested | null;
  /** suggestion for each quote the market could use (USDT, GRAM) */
  suggestedByQuote?: Record<string, Suggested | null>;
}

interface Settings {
  feeAsset: string;
  defaultFee: string;
  maxPendingPerUser: number;
}

const STATUS_FA = { pending: 'در انتظار', approved: 'تأییدشده', rejected: 'ردشده', cancelled: 'لغوشده' } as const;
const STATUS_EN = { pending: 'Pending', approved: 'Approved', rejected: 'Rejected', cancelled: 'Cancelled' } as const;

const input = 'w-full rounded-md border border-slate-700 bg-slate-900 px-2 py-1.5 text-xs text-white outline-none focus:border-sky-500';
const btn = 'rounded-md px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50';

/** Admin: project listing applications (approve / reject / fee) and the default listing fee. */
export function AdminListingsPanel({ fa }: { fa: boolean }) {
  const [status, setStatus] = useState<'pending' | 'approved' | 'rejected' | 'cancelled' | ''>('pending');
  const [rows, setRows] = useState<AdminListing[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [feeDraft, setFeeDraft] = useState('0');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await authedGet<{ listings: AdminListing[]; settings: Settings }>(`/api/admin/listings${status ? `?status=${status}` : ''}`);
      if (!r.ok) throw new Error(r.data.error || 'Load failed');
      setRows(r.data.listings);
      setSettings(r.data.settings);
      setFeeDraft(r.data.settings.defaultFee);
    } catch (e) {
      setMsg((e as Error).message);
    }
  }, [status]);

  useEffect(() => {
    load();
  }, [load]);

  const { rows: shown, pager } = usePager(rows, 10);
  const saveDefaultFee = async () => {
    setBusy(true);
    setMsg('');
    const r = await authedPatch<Settings>('/api/admin/listings/settings', { defaultFee: feeDraft || '0' }).catch((e) => ({ ok: false, data: { error: String(e) } as Settings & { error?: string } }));
    setBusy(false);
    if (!r.ok) setMsg(r.data.error || 'Save failed');
    else {
      setSettings(r.data);
      setMsg(fa ? 'هزینه پیش‌فرض ذخیره شد.' : 'Default fee saved.');
    }
  };

  return (
    <section className="rounded-xl border border-slate-800 bg-[#111827] p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-white">{fa ? 'درخواست‌های لیست پروژه‌ها' : 'Project listing applications'}</h3>
          <p className="text-xs text-slate-400 mt-0.5">
            {fa
              ? 'تأیید: توکن (خاموش) و بازار TOKEN/GRAM یا TOKEN/USDT (متوقف، جفت را خودتان انتخاب می‌کنید) با قیمت زنده STON.fi ساخته می‌شود. وقتی نقدینگی پروژه رسید، در بخش اسپات واریز و بازار را باز کنید.'
              : 'Approve: adds the token (switched off) and a halted TOKEN/GRAM or TOKEN/USDT market (you pick the pair) priced live from STON.fi. Open deposits and the market in the Spot panel once the project’s liquidity is in.'}
          </p>
        </div>
        <select className="rounded-md border border-slate-700 bg-slate-900 px-2 py-1.5 text-xs text-white outline-none focus:border-sky-500" value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
          <option value="pending">{fa ? 'در انتظار' : 'Pending'}</option>
          <option value="approved">{fa ? 'تأییدشده' : 'Approved'}</option>
          <option value="rejected">{fa ? 'ردشده' : 'Rejected'}</option>
          <option value="cancelled">{fa ? 'لغوشده' : 'Cancelled'}</option>
          <option value="">{fa ? 'همه' : 'All'}</option>
        </select>
      </div>

      {settings && (
        <div className="flex flex-wrap items-end gap-2 rounded-lg border border-slate-800 bg-slate-900/60 p-3">
          <label className="text-xs text-slate-300">
            <span className="block mb-1">
              {fa ? `هزینه لیست پیش‌فرض (${settings.feeAsset}) — ۰ یعنی رایگان` : `Default listing fee (${settings.feeAsset}) — 0 = free`}
            </span>
            <input className={`${input} w-40 font-mono-num`} dir="ltr" value={feeDraft} onChange={(e) => setFeeDraft(e.target.value)} />
          </label>
          <button type="button" disabled={busy} onClick={saveDefaultFee} className={`${btn} bg-sky-600 hover:bg-sky-500`}>
            {fa ? 'ذخیره' : 'Save'}
          </button>
          <span className="text-[11px] text-slate-500">
            {fa ? 'فقط روی درخواست‌های جدید اثر دارد. هزینه هر درخواست را جدا هم می‌توانید عوض کنید.' : 'Applies to new applications; each pending one can be changed below.'}
          </span>
        </div>
      )}

      {msg && <div className="rounded-md border border-slate-700 bg-slate-900 p-2 text-xs text-slate-200">{msg}</div>}

      {rows.length === 0 ? (
        <p className="text-xs text-slate-500">{fa ? 'درخواستی نیست.' : 'No applications.'}</p>
      ) : (
        <div className="space-y-3">
          {shown.map((l) => (
            <ListingItem key={l.id} l={l} fa={fa} onChanged={(m) => { setMsg(m); load(); }} />
          ))}
          {pager}
        </div>
      )}
    </section>
  );
}

function ListingItem({ l, fa, onChanged }: { l: AdminListing; fa: boolean; onChanged: (msg: string) => void }) {
  const [fee, setFee] = useState(l.fee);
  const [code, setCode] = useState(l.symbol.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16));
  const [quote, setQuote] = useState(l.quote);
  const quotes = l.suggestedByQuote ? Object.keys(l.suggestedByQuote) : [l.quote];
  if (!quotes.includes(l.quote)) quotes.unshift(l.quote);
  const sugg = (q: string) => (l.suggestedByQuote ? (l.suggestedByQuote[q] ?? null) : q === l.quote ? l.suggested : null);
  const sg = sugg(quote);
  const [tick, setTick] = useState(l.suggested?.priceTick || '');
  const [pd, setPd] = useState(l.suggested?.priceDecimals !== undefined ? String(l.suggested.priceDecimals) : '');
  const [step, setStep] = useState(l.suggested?.qtyStep || '');
  const [minOrder, setMinOrder] = useState(l.suggested?.minOrder || '');
  const pickQuote = (q: string) => {
    setQuote(q);
    const x = sugg(q);
    setTick(x?.priceTick || '');
    setPd(x?.priceDecimals !== undefined ? String(x.priceDecimals) : '');
    setStep(x?.qtyStep || '');
    setMinOrder(x?.minOrder || '');
  };
  const [note, setNote] = useState('');
  const [recheck, setRecheck] = useState<CheckResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const pending = l.status === 'pending';
  const shown = recheck || l.checks;

  const call = async (fn: () => Promise<{ ok: boolean; data: { error?: string } }>, okMsg: string) => {
    setBusy(true);
    setErr('');
    try {
      const r = await fn();
      if (!r.ok) throw new Error(r.data.error || 'Failed');
      onChanged(okMsg);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const approve = () => {
    const sgPd = sg?.priceDecimals !== undefined ? String(sg.priceDecimals) : '';
    const custom = tick !== (sg?.priceTick || '') || pd !== sgPd || step !== (sg?.qtyStep || '') || minOrder !== (sg?.minOrder || '');
    return call(
      () =>
        authedPost(`/api/admin/listings/${l.id}/approve`, {
          code,
          note: note || undefined,
          ...(quote !== l.quote ? { quote } : {}),
          ...(custom || !sg ? { priceTick: tick, priceDecimals: pd.trim() ? Number(pd) : undefined, qtyStep: step, minOrder } : {}),
        }),
      fa ? `${l.symbol} تأیید شد. بازار ${code}/${quote} (متوقف) ساخته شد.` : `${l.symbol} approved. Market ${code}/${quote} created (halted).`,
    );
  };

  return (
    <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-3 space-y-3 text-xs">
      <div className="flex flex-wrap items-start gap-3">
        {l.imageUrl ? <img src={l.imageUrl} alt="" className="w-9 h-9 rounded-full bg-slate-800" /> : <div className="w-9 h-9 rounded-full bg-slate-800" />}
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="text-sm font-semibold text-white">
            {l.symbol} <span className="font-normal text-slate-400">· {l.name}</span>{' '}
            <span className="font-mono-num text-slate-500">{l.id}</span>
          </div>
          <div className="text-slate-400">
            {fa ? 'قیمت' : 'Price'} <span className="font-mono-num text-slate-200">{fmtUsd(shown.usdPrice)}</span> ·{' '}
            {fa ? 'نقدینگی STON.fi' : 'STON.fi liquidity'} <span className="font-mono-num text-slate-200">{fmtUsd(shown.pool?.liquidityUsd ?? l.liquidityUsd)}</span> ·{' '}
            {fa ? 'وضعیت' : 'Status'} <span className="text-slate-200">{(fa ? STATUS_FA : STATUS_EN)[l.status]}</span>
            {l.market && <> · {l.market}</>}
          </div>
          <div className="flex flex-wrap gap-3 text-sky-300" dir="ltr">
            <a href={`https://tonviewer.com/${l.tokenAddress}`} target="_blank" rel="noreferrer">token {shortAddr(l.tokenAddress)}</a>
            <a href={`https://app.ston.fi/pools/${l.poolAddress}`} target="_blank" rel="noreferrer">pool {shortAddr(l.poolAddress)}</a>
            {l.website && <a href={l.website} target="_blank" rel="noreferrer">website</a>}
            {l.telegram && <a href={l.telegram} target="_blank" rel="noreferrer">telegram</a>}
            {l.twitter && <a href={l.twitter} target="_blank" rel="noreferrer">X</a>}
          </div>
          {l.description && <p className="text-slate-300 leading-5">{l.description}</p>}
          <div className="text-slate-500">
            {fa ? 'متقاضی' : 'Applicant'}: <span className="font-mono-num">{l.applicantUid}</span>
            {l.contact && <> · {fa ? 'تماس' : 'Contact'}: <span className="text-slate-300">{l.contact}</span></>}
          </div>
          {l.reviewNote && <div className="text-slate-300">{fa ? 'یادداشت' : 'Note'}: {l.reviewNote}</div>}
        </div>
      </div>

      {(shown.blockers.length > 0 || shown.warnings.length > 0) && (
        <ul className="list-disc ps-5 space-y-0.5">
          {shown.blockers.map((b) => (
            <li key={b} className="text-rose-300">{checkText(b, fa)}</li>
          ))}
          {shown.warnings.map((w) => (
            <li key={w} className="text-amber-200">{checkText(w, fa)}</li>
          ))}
        </ul>
      )}

      {pending && (
        <div className="space-y-3 border-t border-slate-800 pt-3">
          <div className="flex flex-wrap items-end gap-2">
            <label>
              <span className="block mb-1 text-slate-400">{fa ? `هزینه لیست (${l.feeAsset})` : `Listing fee (${l.feeAsset})`}</span>
              <input className={`${input} w-28 font-mono-num`} dir="ltr" value={fee} onChange={(e) => setFee(e.target.value)} />
            </label>
            <button
              type="button"
              disabled={busy || fee === l.fee}
              onClick={() => call(() => authedPatch(`/api/admin/listings/${l.id}/fee`, { fee: fee || '0' }), fa ? 'هزینه عوض شد.' : 'Fee changed.')}
              className={`${btn} bg-slate-700 hover:bg-slate-600`}
            >
              {fa ? 'ثبت هزینه' : 'Set fee'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setErr('');
                const r = await authedPost<CheckResult>(`/api/admin/listings/${l.id}/recheck`, {}).catch(() => null);
                setBusy(false);
                if (r?.ok) setRecheck(r.data);
                else setErr(r?.data.error || 'Re-check failed');
              }}
              className={`${btn} bg-slate-700 hover:bg-slate-600`}
            >
              {fa ? 'بررسی دوباره' : 'Re-check'}
            </button>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-6 gap-2">
            <label>
              <span className="block mb-1 text-slate-400">{fa ? 'کد توکن' : 'Code'}</span>
              <input className={`${input} font-mono-num`} dir="ltr" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} />
            </label>
            <label>
              <span className="block mb-1 text-slate-400">{fa ? 'جفت بازار' : 'Pair'}</span>
              <select className={`${input} font-mono-num`} dir="ltr" value={quote} onChange={(e) => pickQuote(e.target.value)}>
                {quotes.map((q) => (
                  <option key={q} value={q}>
                    {code || l.symbol}/{q}
                    {q === l.quote ? (fa ? ' (درخواست پروژه)' : ' (requested)') : ''}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span className="block mb-1 text-slate-400">{fa ? `پله قیمت (${quote})` : `Price tick (${quote})`}</span>
              <input className={`${input} font-mono-num`} dir="ltr" value={tick} onChange={(e) => setTick(e.target.value)} />
            </label>
            <label>
              <span className="block mb-1 text-slate-400">{fa ? 'اعشار قیمت' : 'Price decimals'}</span>
              <input className={`${input} font-mono-num`} dir="ltr" inputMode="numeric" value={pd} placeholder={fa ? 'خودکار' : 'auto'} onChange={(e) => setPd(e.target.value.replace(/\D/g, ''))} />
            </label>
            <label>
              <span className="block mb-1 text-slate-400">{fa ? 'پله مقدار' : 'Lot size'}</span>
              <input className={`${input} font-mono-num`} dir="ltr" value={step} onChange={(e) => setStep(e.target.value)} />
            </label>
            <label>
              <span className="block mb-1 text-slate-400">{fa ? 'حداقل سفارش' : 'Min order'}</span>
              <input className={`${input} font-mono-num`} dir="ltr" value={minOrder} onChange={(e) => setMinOrder(e.target.value)} />
            </label>
          </div>
          <label className="block">
            <span className="block mb-1 text-slate-400">{fa ? 'یادداشت برای پروژه (برای رد لازم است)' : 'Note to the project (required to reject)'}</span>
            <input className={input} value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
          </label>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy || !code} onClick={approve} className={`${btn} bg-emerald-600 hover:bg-emerald-500`}>
              {Number(l.fee) > 0
                ? fa
                  ? `تأیید و دریافت ${l.fee} ${l.feeAsset}`
                  : `Approve and charge ${l.fee} ${l.feeAsset}`
                : fa
                  ? 'تأیید (رایگان)'
                  : 'Approve (free)'}
            </button>
            <button
              type="button"
              disabled={busy || !note.trim()}
              onClick={() => call(() => authedPost(`/api/admin/listings/${l.id}/reject`, { note }), fa ? 'رد شد.' : 'Rejected.')}
              className={`${btn} bg-rose-700 hover:bg-rose-600`}
            >
              {fa ? 'رد' : 'Reject'}
            </button>
          </div>
        </div>
      )}

      {l.status === 'approved' && l.market && <MarketSwitch l={l} fa={fa} onChanged={onChanged} />}
      {l.status === 'approved' && l.market && <LiquiditySetup l={l} fa={fa} onChanged={onChanged} />}

      {err && <div className="rounded-md border border-rose-500/40 bg-rose-500/10 p-2 text-rose-200">{err}</div>}
    </div>
  );
}

interface LiquiditySummary {
  reserveQuote: string;
  dailyBuyCapQuote: string;
  skewMaxBps: number;
  exitNoticeDays: number;
  phase: 'active' | 'sell_only' | 'exited';
  botOn: boolean;
  market?: string;
  quote?: string;
  markets?: { market: string; quote: string; primary: boolean }[];
  balances: { asset: string; total: string }[];
}

/** Admin: give an approved project its own liquidity account and set its user-protection rules. */
/** Move an approved project (and its liquidity account) to another market of its token, e.g. ANTS/USDT -> ANTS/GRAM. */
function MarketSwitch({ l, fa, onChanged }: { l: AdminListing; fa: boolean; onChanged: (msg: string) => void }) {
  const base = (l.market || '').split('/')[0];
  const [options, setOptions] = useState<string[]>([]);
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    authedGet<{ markets: { symbol: string; base: string }[] }>('/api/admin/spot/markets')
      .then((r) => {
        if (!r.ok) return;
        const list = r.data.markets.filter((m) => m.base === base && m.symbol !== l.market).map((m) => m.symbol);
        setOptions(list);
        setTarget(list[0] || '');
      })
      .catch(() => {});
  }, [base, l.market]);

  if (!options.length) return null;
  const go = async () => {
    const ok = window.confirm(
      fa
        ? `پروژه و حساب نقدینگی آن از ${l.market} به ${target} منتقل شود؟\nسفارش‌های باز ربات لغو می‌شوند، ${l.quote} باقی‌مانده در حساب پروژه به موجودی صاحب پروژه برمی‌گردد، ذخیره و سقف روزانه صفر می‌شوند و ربات خاموش می‌شود.`
        : `Move the project and its liquidity account from ${l.market} to ${target}?\nThe bot's open orders are cancelled, the ${l.quote} left in the project account goes back to the owner, reserve and daily cap reset to 0 and the bot is switched off.`,
    );
    if (!ok) return;
    setBusy(true);
    setErr('');
    const r = await authedPost<{ market: string }>(`/api/admin/listings/${l.id}/market`, { market: target }).catch(() => null);
    setBusy(false);
    if (r?.ok) onChanged(fa ? `پروژه به ${r.data.market} منتقل شد. حالا ذخیره و ربات را برای بازار جدید تنظیم کنید.` : `Project moved to ${r.data.market}. Now set the reserve and the bot for the new market.`);
    else setErr(r?.data.error || 'Failed');
  };
  return (
    <div className="flex flex-wrap items-end gap-2 border-t border-slate-800 pt-3">
      <label>
        <span className="block mb-1 text-slate-400">{fa ? 'انتقال پروژه به بازار دیگر' : 'Move project to another market'}</span>
        <select className={`${input} w-40 font-mono-num`} dir="ltr" value={target} onChange={(e) => setTarget(e.target.value)}>
          {options.map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
      </label>
      <button type="button" disabled={busy || !target} onClick={go} className={`${btn} bg-slate-700 hover:bg-slate-600`}>
        {fa ? 'انتقال' : 'Move'}
      </button>
      {err && <span className="text-rose-300">{err}</span>}
    </div>
  );
}

function LiquiditySetup({ l, fa, onChanged }: { l: AdminListing; fa: boolean; onChanged: (msg: string) => void }) {
  const [cur, setCur] = useState<LiquiditySummary | null>(null);
  const [reserve, setReserve] = useState('0');
  const [cap, setCap] = useState('0');
  const [skew, setSkew] = useState('0');
  const [days, setDays] = useState('7');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [mkt, setMkt] = useState('');
  const [addQuote, setAddQuote] = useState('');
  const quote = cur?.quote || l.quote;

  useEffect(() => {
    fetch(`/api/listings/${encodeURIComponent(l.id)}/liquidity${mkt ? `?market=${encodeURIComponent(mkt)}` : ''}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { liquidity?: LiquiditySummary } | null) => {
        if (!d?.liquidity) return;
        setCur(d.liquidity);
        setReserve(d.liquidity.reserveQuote);
        setCap(d.liquidity.dailyBuyCapQuote);
        setSkew(String(d.liquidity.skewMaxBps));
        setDays(String(d.liquidity.exitNoticeDays));
      })
      .catch(() => {});
  }, [l.id, mkt]);

  const addMarket = async () => {
    if (!addQuote) return;
    setBusy(true);
    setErr('');
    try {
      const r = await authedPost<{ liquidity: LiquiditySummary }>(`/api/admin/listings/${l.id}/liquidity/markets`, { quote: addQuote });
      if (!r.ok) throw new Error(r.data.error || 'Failed');
      setCur(r.data.liquidity);
      setMkt(r.data.liquidity.market || '');
      setAddQuote('');
      onChanged(
        fa
          ? `جفت ${r.data.liquidity.market} به همین پروژه اضافه شد (ربات خاموش، قیمت خودکار از جفت اصلی).`
          : `${r.data.liquidity.market} added to this project (bot off, price linked to the main pair).`,
      );
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const save = async (reopen = false) => {
    setBusy(true);
    setErr('');
    try {
      const r = await authedPost<{ liquidity: LiquiditySummary }>(`/api/admin/listings/${l.id}/liquidity`, {
        ...(cur?.market ? { market: cur.market } : {}),
        reserveQuote: reserve || '0',
        dailyBuyCapQuote: cap || '0',
        skewMaxBps: Number(skew || 0),
        exitNoticeDays: Number(days || 7),
        reopen,
      });
      if (!r.ok) throw new Error(r.data.error || 'Failed');
      setCur(r.data.liquidity);
      onChanged(
        cur
          ? fa
            ? 'قوانین حساب نقدینگی ذخیره شد.'
            : 'Liquidity rules saved.'
          : fa
            ? `حساب نقدینگی ${l.symbol} ساخته شد. ربات بازارساز این بازار حالا از این حساب کار می‌کند (خاموش). در پنل بازارساز اندازه سفارش و بودجه را بدهید و روشن کنید.`
            : `${l.symbol} liquidity account created. The market's bot now trades from it (off). Set size and budgets in the market-maker panel and switch it on.`,
      );
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2 border-t border-slate-800 pt-3">
      <div className="text-slate-300 font-semibold">
        {fa ? 'حساب نقدینگی پروژه' : 'Project liquidity account'}
        {cur && (
          <span className="ms-2 font-normal text-slate-400" dir="ltr">
            {cur.balances.map((b) => `${b.total} ${b.asset}`).join(' · ')} · {cur.phase} · {cur.botOn ? 'bot on' : 'bot off'}
          </span>
        )}
      </div>
      {cur && (
        <div className="flex flex-wrap items-center gap-2">
          {(cur.markets || []).map((x) => (
            <button
              key={x.market}
              type="button"
              onClick={() => setMkt(x.market)}
              className={`${btn} ${x.market === cur.market ? 'bg-emerald-700' : 'bg-slate-700 hover:bg-slate-600'}`}
            >
              {x.market}
              {x.primary ? (fa ? ' (اصلی)' : ' (main)') : ''}
            </button>
          ))}
          <select className={`${input} w-auto`} value={addQuote} onChange={(e) => setAddQuote(e.target.value)}>
            <option value="">{fa ? 'افزودن جفت…' : 'Add a pair…'}</option>
            {['GRAM', 'USDT']
              .filter((q) => !(cur.markets || []).some((x) => x.quote === q))
              .map((q) => (
                <option key={q} value={q}>
                  {(cur.market || l.market || '').split('/')[0]}/{q}
                </option>
              ))}
          </select>
          {addQuote && (
            <button type="button" disabled={busy} onClick={addMarket} className={`${btn} bg-emerald-600 hover:bg-emerald-500`}>
              {fa ? 'افزودن' : 'Add'}
            </button>
          )}
        </div>
      )}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <label>
          <span className="block mb-1 text-slate-400">{fa ? `ذخیره حداقل (${quote})` : `Minimum reserve (${quote})`}</span>
          <input className={`${input} font-mono-num`} dir="ltr" value={reserve} onChange={(e) => setReserve(e.target.value)} />
        </label>
        <label>
          <span className="block mb-1 text-slate-400">{fa ? `سقف خرید روزانه ربات (${quote}) — ۰ بدون سقف` : `Daily bot buy cap (${quote}) — 0 none`}</span>
          <input className={`${input} font-mono-num`} dir="ltr" value={cap} onChange={(e) => setCap(e.target.value)} />
        </label>
        <label>
          <span className="block mb-1 text-slate-400">{fa ? 'حداکثر چرخش قیمت با موجودی (bps) — ۰ خاموش' : 'Max inventory lean (bps) — 0 off'}</span>
          <input className={`${input} font-mono-num`} dir="ltr" value={skew} onChange={(e) => setSkew(e.target.value)} />
        </label>
        <label>
          <span className="block mb-1 text-slate-400">{fa ? 'مهلت خروج (روز)' : 'Exit notice (days)'}</span>
          <input className={`${input} font-mono-num`} dir="ltr" value={days} onChange={(e) => setDays(e.target.value)} />
        </label>
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={busy} onClick={() => save(false)} className={`${btn} bg-emerald-600 hover:bg-emerald-500`}>
          {cur ? (fa ? 'ذخیره قوانین' : 'Save rules') : fa ? 'ساخت حساب نقدینگی' : 'Create liquidity account'}
        </button>
        {cur?.phase === 'exited' && (
          <button type="button" disabled={busy} onClick={() => save(true)} className={`${btn} bg-slate-700 hover:bg-slate-600`}>
            {fa ? 'باز کردن دوباره حساب' : 'Reopen the account'}
          </button>
        )}
      </div>
      {err && <div className="rounded-md border border-rose-500/40 bg-rose-500/10 p-2 text-rose-200">{err}</div>}
    </div>
  );
}
