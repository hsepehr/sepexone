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
  poolAddress: string | null;
  quote: string;
  chain?: 'TON' | 'BSC';
  mode?: 'dex' | 'sepex';
  initialPrice?: string | null;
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
  /** taken off the public Pools page */
  hidden?: boolean;
}

interface Settings {
  feeAsset: string;
  defaultFee: string;
  maxPendingPerUser: number;
  minDexLiquidityUsd?: number;
  minInitialDepositUsd?: number;
  maxPriceDeviationBps?: number;
  maxTaxBps?: number;
  poolSpreadBps?: number;
  poolMaxTradeBps?: number;
  poolDailyCapBps?: number;
  poolMaxImpactBps?: number;
  poolGuardAction?: 'warn' | 'stop';
  poolJumpGuard?: boolean;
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
              ? 'تأیید: توکن (خاموش)، بازار متوقف (جفت را خودتان انتخاب می‌کنید) و استخر پروژه ساخته می‌شود. استخر قیمت DEX را دنبال می‌کند یا اگر DEX نقدینگی کافی ندارد، قیمت را از ذخیره‌های خودش می‌گیرد. وقتی مالک حداقل واریز را گذاشت، در بخش اسپات واریز و بازار را باز کنید.'
              : 'Approve: adds the token (switched off), a halted market (you pick the pair) and the project pool. The pool follows the DEX price, or prices itself from its reserves when the DEX has too little liquidity. Open deposits and the market in the Spot panel once the owner has made the minimum deposit.'}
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

      {settings && <ProjectRules settings={settings} fa={fa} onSaved={(s2, m) => { setSettings(s2); setMsg(m); }} />}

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
            {fa ? 'نقدینگی DEX' : 'DEX liquidity'} <span className="font-mono-num text-slate-200">{fmtUsd(shown.pool?.liquidityUsd ?? l.liquidityUsd)}</span> ·{' '}
            {l.mode === 'sepex'
              ? fa
                ? `قیمت را مالک گذاشته: ${l.initialPrice ?? '—'} ${l.quote}`
                : `owner's start price: ${l.initialPrice ?? '—'} ${l.quote}`
              : fa
                ? 'قیمت DEX را دنبال می‌کند'
                : 'follows the DEX price'}{' '}
            ·{' '}
            {fa ? 'وضعیت' : 'Status'} <span className="text-slate-200">{(fa ? STATUS_FA : STATUS_EN)[l.status]}</span>
            {l.market && <> · {l.market}</>}
          </div>
          <div className="flex flex-wrap gap-3 text-sky-300" dir="ltr">
            <a href={l.chain === 'BSC' ? `https://bscscan.com/token/${l.tokenAddress}` : `https://tonviewer.com/${l.tokenAddress}`} target="_blank" rel="noreferrer">
              {l.chain || 'TON'} token {shortAddr(l.tokenAddress)}
            </a>
            {l.poolAddress && (
              <a href={l.chain === 'BSC' ? `https://dexscreener.com/bsc/${l.poolAddress}` : `https://app.ston.fi/pools/${l.poolAddress}`} target="_blank" rel="noreferrer">
                pool {shortAddr(l.poolAddress)}
              </a>
            )}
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

      {l.status === 'approved' && <PoolsVisibility l={l} fa={fa} onChanged={onChanged} />}
      {l.status === 'approved' && l.market && <PoolGuards market={l.market} fa={fa} onChanged={onChanged} />}
      {l.status === 'approved' && l.market && <DelistNotice l={l} fa={fa} onChanged={onChanged} />}
      {l.status === 'approved' && l.market && <MarketSwitch l={l} fa={fa} onChanged={onChanged} />}
      {l.status === 'approved' && l.market && <LiquiditySetup l={l} fa={fa} onChanged={onChanged} />}

      {err && <div className="rounded-md border border-rose-500/40 bg-rose-500/10 p-2 text-rose-200">{err}</div>}
    </div>
  );
}

/** The admin numbers for project listings and new project pools, with the risk next to the ones that carry it. */
function ProjectRules({ settings, fa, onSaved }: { settings: Settings; fa: boolean; onSaved: (s: Settings, msg: string) => void }) {
  const init = () => ({
    minDexLiquidityUsd: String(settings.minDexLiquidityUsd ?? ''),
    minInitialDepositUsd: String(settings.minInitialDepositUsd ?? ''),
    maxPriceDeviationBps: String(settings.maxPriceDeviationBps ?? ''),
    maxTaxBps: String(settings.maxTaxBps ?? ''),
    poolSpreadBps: String(settings.poolSpreadBps ?? ''),
    poolMaxTradeBps: String(settings.poolMaxTradeBps ?? ''),
    poolDailyCapBps: String(settings.poolDailyCapBps ?? ''),
    poolMaxImpactBps: String(settings.poolMaxImpactBps ?? ''),
  });
  const [d, setD] = useState(init);
  const [guard, setGuard] = useState<'warn' | 'stop'>(settings.poolGuardAction ?? 'warn');
  const [jump, setJump] = useState(settings.poolJumpGuard ?? false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const L = (f: string, e: string) => (fa ? f : e);
  const pct = (bps: string) => (bps.trim() && Number.isFinite(Number(bps)) ? `${Number(bps) / 100}%` : '');
  const field = (k: keyof ReturnType<typeof init>, title: string, hint: string, unit: 'usd' | 'bps') => (
    <label className="text-xs text-slate-300">
      <span className="block mb-1">{title}</span>
      <div className="flex items-center gap-1.5">
        {unit === 'usd' && <span className="text-slate-500">$</span>}
        <input
          className={`${input} w-28 font-mono-num`}
          dir="ltr"
          inputMode="decimal"
          value={d[k]}
          onChange={(e) => setD({ ...d, [k]: e.target.value.replace(/[^0-9.]/g, '') })}
        />
        {unit === 'bps' && <span className="text-slate-500 font-mono-num">bps {pct(d[k])}</span>}
      </div>
      <span className="block mt-1 text-[11px] leading-4 text-slate-500">{hint}</span>
    </label>
  );
  const save = async () => {
    setBusy(true);
    setErr('');
    const patch: Record<string, unknown> = { poolGuardAction: guard, poolJumpGuard: jump };
    for (const [k, v] of Object.entries(d)) if (v.trim()) patch[k] = Number(v);
    const r = await authedPatch<Settings>('/api/admin/listings/settings', patch).catch((e) => ({ ok: false, data: { error: String(e) } as Settings & { error?: string } }));
    setBusy(false);
    if (!r.ok) setErr((r.data as { error?: string }).error || 'Save failed');
    else onSaved(r.data, L('قانون‌های لیست پروژه ذخیره شد.', 'Project listing rules saved.'));
  };
  const liq = Number(d.minDexLiquidityUsd || 0);
  const risky = guard === 'warn' || !jump || liq < 1000;

  return (
    <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-3 space-y-3">
      <div>
        <div className="text-xs font-semibold text-white">{L('قانون‌های لیست پروژه و استخر پروژه', 'Project listing and project pool rules')}</div>
        <p className="text-[11px] text-slate-500 mt-0.5">
          {L(
            'همهٔ عددها اینجا تعیین می‌شود. استخرهای نو با این عددها ساخته می‌شوند؛ هر استخر را بعداً جدا هم می‌توانید عوض کنید.',
            'Every number is set here. New project pools start with these; each pool can be changed on its own later.',
          )}
        </p>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {field('minDexLiquidityUsd', L('حداقل نقدینگی DEX برای دنبال کردن قیمت DEX', 'Minimum DEX liquidity to follow the DEX price'),
          L('کمتر از این: استخر قیمت را از ذخیره‌های خودش می‌گیرد.', 'Below this the pool prices itself from its reserves.'), 'usd')}
        {field('minInitialDepositUsd', L('حداقل واریز اولیهٔ پروژه (هر طرف)', 'Minimum first deposit of a project (each side)'),
          L('بازار پیش از این مقدار باز نمی‌شود. ۰ یعنی بدون حداقل.', 'The market does not open before this. 0 = none.'), 'usd')}
        {field('maxPriceDeviationBps', L('بیشترین فاصلهٔ قیمت شروع از قیمت DEX', 'Largest gap of a start price from the DEX price'),
          L('برای پروژه‌ای که قیمت را خودش می‌گذارد ولی در DEX هم معامله می‌شود.', 'For a project that sets its own price but also trades on a DEX.'), 'bps')}
        {field('maxTaxBps', L('بیشترین مالیات توکن BSC', 'Largest BSC token tax'),
          L('توکن با مالیات خرید یا فروش بیشتر از این رد می‌شود.', 'A token with a higher buy or sell tax is refused.'), 'bps')}
        {field('poolSpreadBps', L('اسپرد استخر', 'Pool spread'), L('فاصلهٔ خرید و فروش استخر از قیمت DEX.', 'Gap of the pool buy / sell price around the DEX price.'), 'bps')}
        {field('poolMaxTradeBps', L('بزرگ‌ترین معامله (از موجودی استخر)', 'Largest trade (of the pool inventory)'),
          L('۰ یعنی خاموش.', '0 = off.'), 'bps')}
        {field('poolDailyCapBps', L('سقف پرداخت روزانه به فروشنده‌ها (از موجودی استخر)', 'Daily payout cap to sellers (of the pool inventory)'),
          L('۰ یعنی خاموش.', '0 = off.'), 'bps')}
        {field('poolMaxImpactBps', L('حداکثر تغییر قیمت در یک سفارش بازار', 'Max price impact of a market order'),
          L('کاربر می‌تواند حد کمتری برای خودش بگذارد، نه بیشتر.', 'A user can set a lower limit for themselves, never a higher one.'), 'bps')}
        <div className="text-xs text-slate-300 space-y-2">
          <div>
            <span className="block mb-1">{L('وقتی یک محافظ می‌رسد', 'When a guard is reached')}</span>
            <select className={`${input} w-auto`} value={guard} onChange={(e) => setGuard(e.target.value as 'warn' | 'stop')}>
              <option value="warn">{L('فقط به ادمین هشدار بده، معامله ادامه دارد', 'Only alert the admin, trading goes on')}</option>
              <option value="stop">{L('استخر را محدود کن', 'Limit the pool')}</option>
            </select>
          </div>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={jump} onChange={(e) => setJump(e.target.checked)} />
            {L('صبر برای تأیید جهش ناگهانی قیمت DEX', 'Wait to confirm a sudden DEX price jump')}
          </label>
        </div>
      </div>
      {risky && (
        <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-[11px] leading-5 text-amber-100">
          {L(
            'ریسک: وقتی استخر DEX کوچک است، کسی می‌تواند با پول کم قیمت DEX را بالا یا پایین ببرد. اگر محافظ‌ها خاموش باشند یا فقط هشدار بدهند، استخر پروژه در Sepex به همان قیمت معامله می‌کند و پول مالک پروژه ممکن است از دست برود. پول کاربران در خطر نیست و فروش همیشه باز است. این انتخاب شماست؛ برای پروژه‌های کوچک «محدود کن» امن‌تر است.',
            'Risk: when the DEX pool is small, someone can push its price up or down with little money. With guards off or on "alert only", the project pool on Sepex trades at that price and the project owner can lose money. User funds are not at risk and selling stays open. Your choice; for small projects "Limit the pool" is safer.',
          )}
        </div>
      )}
      <div className="flex items-center gap-2">
        <button type="button" disabled={busy} onClick={save} className={`${btn} bg-sky-600 hover:bg-sky-500`}>
          {L('ذخیرهٔ قانون‌ها', 'Save rules')}
        </button>
        {err && <span className="text-[11px] text-rose-300">{err}</span>}
      </div>
    </div>
  );
}

interface PoolInfo {
  exists: boolean;
  ownerId: string | null;
  autoMode: boolean;
  minDexLiquidityUsd: number | null;
  maxTradeBps: number;
  dailyCapBps: number;
  guardAction: 'warn' | 'stop';
  jumpGuard: boolean;
  spreadBps: number;
  maxImpactBps: number;
  routeMarket?: string | null;
  bridgeMarket?: string | null;
}

/** One project pool: its own guards (alert only or limit), the jump guard and its own minimum DEX liquidity. */
function PoolGuards({ market, fa, onChanged }: { market: string; fa: boolean; onChanged: (msg: string) => void }) {
  const [p, setP] = useState<PoolInfo | null>(null);
  const [draft, setDraft] = useState({ minLiq: '', maxTrade: '', dailyCap: '', spread: '', impact: '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const url = `/api/admin/spot/pool?symbol=${encodeURIComponent(market)}`;
  const L = (f: string, e: string) => (fa ? f : e);
  useEffect(() => {
    authedGet<PoolInfo>(url)
      .then((r) => {
        if (!r.ok) return;
        setP(r.data);
        setDraft({
          minLiq: r.data.minDexLiquidityUsd === null ? '' : String(r.data.minDexLiquidityUsd),
          maxTrade: String(r.data.maxTradeBps),
          dailyCap: String(r.data.dailyCapBps),
          spread: String(r.data.spreadBps),
          impact: String(r.data.maxImpactBps),
        });
      })
      .catch(() => {});
  }, [url]);
  if (!p?.exists || !p.ownerId) return null;
  if (p.routeMarket) {
    return (
      <div className="border-t border-slate-800 pt-3 text-slate-400">
        {L(
          `این بازار استخر جدا ندارد: از استخر ${p.routeMarket} پروژه معامله می‌کند و از راه استخر ${p.bridgeMarket} صرافی تبدیل می‌شود (هر دو با هم یا هیچ‌کدام). محافظ‌ها و حد تغییر قیمت ${p.routeMarket} اینجا هم اعمال می‌شود.`,
          `This market has no pool of its own: it trades from the project's ${p.routeMarket} pool, converted through the exchange's ${p.bridgeMarket} pool (both together or neither). The guards and the price impact limit of ${p.routeMarket} apply here too.`,
        )}
      </div>
    );
  }
  const save = async (patch: Record<string, unknown>) => {
    setBusy(true);
    setErr('');
    const r = await authedPatch<PoolInfo>(url, patch).catch((e) => ({ ok: false, data: { error: String(e) } as PoolInfo & { error?: string } }));
    setBusy(false);
    if (!r.ok) setErr((r.data as { error?: string }).error || 'Save failed');
    else {
      setP(r.data);
      onChanged(L(`محافظ‌های استخر ${market} ذخیره شد.`, `${market} pool guards saved.`));
    }
  };
  return (
    <div className="space-y-2 border-t border-slate-800 pt-3">
      <div className="font-semibold text-slate-200">{L('استخر پروژه و محافظ‌ها', 'Project pool and guards')}</div>
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
        <label>
          <span className="block mb-1 text-slate-400">{L('حداقل نقدینگی DEX ($، خالی = پیش‌فرض)', 'Min DEX liquidity ($, empty = default)')}</span>
          <input className={`${input} font-mono-num`} dir="ltr" value={draft.minLiq} onChange={(e) => setDraft({ ...draft, minLiq: e.target.value.replace(/[^0-9.]/g, '') })} />
        </label>
        <label>
          <span className="block mb-1 text-slate-400">{L('بزرگ‌ترین معامله (bps، ۰ = خاموش)', 'Largest trade (bps, 0 = off)')}</span>
          <input className={`${input} font-mono-num`} dir="ltr" value={draft.maxTrade} onChange={(e) => setDraft({ ...draft, maxTrade: e.target.value.replace(/\D/g, '') })} />
        </label>
        <label>
          <span className="block mb-1 text-slate-400">{L('سقف روزانه (bps، ۰ = خاموش)', 'Daily cap (bps, 0 = off)')}</span>
          <input className={`${input} font-mono-num`} dir="ltr" value={draft.dailyCap} onChange={(e) => setDraft({ ...draft, dailyCap: e.target.value.replace(/\D/g, '') })} />
        </label>
        <label>
          <span className="block mb-1 text-slate-400">{L('اسپرد (bps)', 'Spread (bps)')}</span>
          <input className={`${input} font-mono-num`} dir="ltr" value={draft.spread} onChange={(e) => setDraft({ ...draft, spread: e.target.value.replace(/\D/g, '') })} />
        </label>
        <label>
          <span className="block mb-1 text-slate-400">{L('حداکثر تغییر قیمت (bps، ۱۰۰ = ۱٪)', 'Max price impact (bps, 100 = 1%)')}</span>
          <input className={`${input} font-mono-num`} dir="ltr" value={draft.impact} onChange={(e) => setDraft({ ...draft, impact: e.target.value.replace(/\D/g, '') })} />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <select className={`${input} w-auto`} value={p.guardAction} disabled={busy} onChange={(e) => save({ guardAction: e.target.value })}>
          <option value="warn">{L('محافظ: فقط هشدار به ادمین', 'Guards: only alert the admin')}</option>
          <option value="stop">{L('محافظ: استخر را محدود کن', 'Guards: limit the pool')}</option>
        </select>
        <label className="flex items-center gap-1.5 text-slate-300">
          <input type="checkbox" checked={p.jumpGuard} disabled={busy} onChange={(e) => save({ jumpGuard: e.target.checked })} />
          {L('صبر برای تأیید جهش قیمت', 'Confirm price jumps')}
        </label>
        <label className="flex items-center gap-1.5 text-slate-300">
          <input type="checkbox" checked={p.autoMode} disabled={busy} onChange={(e) => save({ autoMode: e.target.checked })} />
          {L('دنبال کردن قیمت DEX وقتی نقدینگی کافی است', 'Follow the DEX price when its liquidity is enough')}
        </label>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            save({
              minDexLiquidityUsd: draft.minLiq.trim() === '' ? null : Number(draft.minLiq),
              maxTradeBps: Number(draft.maxTrade || 0),
              dailyCapBps: Number(draft.dailyCap || 0),
              spreadBps: Number(draft.spread || 0),
              ...(draft.impact ? { maxImpactBps: Number(draft.impact) } : {}),
            })
          }
          className={`${btn} bg-slate-700 hover:bg-slate-600`}
        >
          {L('ذخیرهٔ عددها', 'Save numbers')}
        </button>
      </div>
      {(p.guardAction === 'warn' || !p.jumpGuard) && (
        <p className="text-[11px] leading-5 text-amber-200">
          {L(
            'این استخر با محافظ خاموش یا «فقط هشدار» کار می‌کند: اگر قیمت DEX با پول کم جابه‌جا شود، استخر به همان قیمت معامله می‌کند و پول مالک پروژه در خطر است. هشدار به تلگرام ادمین می‌رسد.',
            'This pool runs with guards off or on "alert only": if the DEX price is moved with little money, the pool trades at it and the project owner\'s money is at risk. Alerts go to the admin Telegram.',
          )}
        </p>
      )}
      {err && <div className="text-rose-300">{err}</div>}
    </div>
  );
}

/** Show or hide the project's card on the public Pools page (its markets are not touched: halt those under Markets). */
function PoolsVisibility({ l, fa, onChanged }: { l: AdminListing; fa: boolean; onChanged: (msg: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const hidden = !!l.hidden;
  const toggle = async () => {
    setBusy(true);
    setErr('');
    const r = await authedPatch(`/api/admin/listings/${l.id}/visibility`, { hidden: !hidden }).catch((e) => ({ ok: false, data: { error: String(e) } }));
    setBusy(false);
    if (!r.ok) setErr((r.data as { error?: string }).error || 'Failed');
    else
      onChanged(
        hidden
          ? fa ? `${l.symbol} دوباره در صفحهٔ استخرها نمایش داده می‌شود.` : `${l.symbol} is shown on the Pools page again.`
          : fa ? `${l.symbol} از صفحهٔ استخرها پنهان شد.` : `${l.symbol} is hidden from the Pools page.`,
      );
  };
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-slate-800 pt-3">
      <span className={hidden ? 'text-amber-300' : 'text-slate-400'}>
        {hidden
          ? fa ? 'در صفحهٔ استخرها پنهان است.' : 'Hidden from the Pools page.'
          : fa ? 'در صفحهٔ استخرها نمایش داده می‌شود.' : 'Shown on the Pools page.'}
      </span>
      <button type="button" disabled={busy} onClick={toggle} className={`${btn} ${hidden ? 'bg-emerald-700 hover:bg-emerald-600' : 'bg-slate-700 hover:bg-slate-600'}`}>
        {hidden ? (fa ? 'نمایش در صفحهٔ استخرها' : 'Show on Pools page') : fa ? 'پنهان از صفحهٔ استخرها' : 'Hide from Pools page'}
      </button>
      <span className="text-slate-500">{fa ? 'بازارها تغییر نمی‌کنند؛ برای بستن بازار آن را halt کنید.' : 'Markets are not changed; halt them to stop trading.'}</span>
      {err && <span className="text-rose-300">{err}</span>}
    </div>
  );
}

/** Tell every user that a project's token is going to be delisted or switched off (an in-app message to all). */
function DelistNotice({ l, fa, onChanged }: { l: AdminListing; fa: boolean; onChanged: (msg: string) => void }) {
  const [open, setOpen] = useState(false);
  const sym = l.assetCode || l.symbol;
  const [title, setTitle] = useState(fa ? `اطلاعیهٔ ${sym}` : `${sym} notice`);
  const [body, setBody] = useState(
    fa
      ? `توکن ${sym} از Sepex دیلست می‌شود. تا آن روز می‌توانید ${sym} را بفروشید یا به والت خود برداشت کنید.`
      : `${sym} will be delisted from Sepex. Until then you can sell ${sym} or withdraw it to your wallet.`,
  );
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [requestId] = useState(() => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`));
  if (!open) {
    return (
      <div className="border-t border-slate-800 pt-3">
        <button type="button" onClick={() => setOpen(true)} className={`${btn} bg-slate-700 hover:bg-slate-600`}>
          {fa ? 'اعلان دیلست به همهٔ کاربران' : 'Delisting notice to all users'}
        </button>
      </div>
    );
  }
  const send = async () => {
    setBusy(true);
    setErr('');
    const r = await authedPost('/api/admin/messages', { audience: 'all', title, body, inApp: true, telegram: false, requestId }).catch((e) => ({
      ok: false,
      data: { error: String(e) },
    }));
    setBusy(false);
    if (!r.ok) setErr((r.data as { error?: string }).error || 'Send failed');
    else {
      setOpen(false);
      onChanged(fa ? `اعلان ${sym} برای همه فرستاده شد (در بخش پیام‌ها می‌توانید آن را پس بگیرید).` : `${sym} notice sent to everyone (you can withdraw it under Messages).`);
    }
  };
  return (
    <div className="space-y-2 border-t border-slate-800 pt-3">
      <div className="font-semibold text-slate-200">{fa ? 'اعلان دیلست (به همهٔ کاربران، داخل برنامه)' : 'Delisting notice (all users, in the app)'}</div>
      <input className={input} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} dir="auto" />
      <textarea className={`${input} min-h-[64px]`} value={body} onChange={(e) => setBody(e.target.value)} maxLength={1000} dir="auto" />
      <div className="flex gap-2">
        <button type="button" disabled={busy || !title.trim() || !body.trim()} onClick={send} className={`${btn} bg-rose-700 hover:bg-rose-600`}>
          {fa ? 'فرستادن به همه' : 'Send to everyone'}
        </button>
        <button type="button" disabled={busy} onClick={() => setOpen(false)} className={`${btn} bg-slate-700 hover:bg-slate-600`}>
          {fa ? 'لغو' : 'Cancel'}
        </button>
      </div>
      {err && <div className="text-rose-300">{err}</div>}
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
