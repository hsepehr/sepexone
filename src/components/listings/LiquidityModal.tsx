import React, { useCallback, useEffect, useState } from 'react';
import { ArrowDownToLine, ArrowUpFromLine, ExternalLink, Loader2, ShieldCheck, X } from 'lucide-react';
import { authedGet, authedPost } from '../../firebase';

/** GET /api/listings/:id/liquidity (public) and /liquidity/owner (owner extras). */
export interface LiquidityInfo {
  listingId: string;
  symbol: string;
  name: string;
  market: string;
  primary?: boolean;
  markets?: { market: string; quote: string; primary: boolean; phase: 'active' | 'sell_only' | 'exited'; botOn: boolean; linkedPrice: boolean }[];
  allocation?: { askBudgetBase: string; bidBudgetQuote: string };
  base: string;
  quote: string;
  poolAddress: string;
  tokenAddress: string;
  phase: 'active' | 'sell_only' | 'exited';
  sellOnlyUntil: string | null;
  exitNoticeDays: number;
  reserveQuote: string;
  dailyBuyCapQuote: string;
  skewMaxBps: number;
  botOn: boolean;
  botState: string | null;
  balances: { asset: string; total: string; available: string; inOrders: string }[];
  last24h: { boughtBase: string; boughtQuote: string; soldBase: string; soldQuote: string };
  moves: { id: string; direction: 'in' | 'out'; asset: string; amount: string; at: string; proofUrl: string | null }[];
  ownerBalances?: { asset: string; available: string }[];
  withdrawableQuote?: string;
  proofDeposits?: { id: string; asset: string; amount: string; at: string; txUrl: string }[];
}

const input =
  'w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white outline-none focus:border-emerald-500 placeholder:text-slate-500';
const num = (s: string) => Number(s).toLocaleString(undefined, { maximumFractionDigits: 6 });
const when = (iso: string, fa: boolean) => new Date(iso).toLocaleString(fa ? 'fa-IR' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' });

export function phaseText(phase: LiquidityInfo['phase'], fa: boolean) {
  if (phase === 'sell_only') return fa ? 'در حال خروج (فقط فروش کاربران)' : 'Exiting (users can only sell)';
  if (phase === 'exited') return fa ? 'پروژه خارج شده' : 'Project has left';
  return fa ? 'فعال' : 'Active';
}

/**
 * The transparency view of a project's liquidity account. With `owner` it also shows the owner's tools:
 * move funds in or out, point to an on-chain deposit as proof, start or call off the exit.
 */
export function LiquidityModal({ fa, listingId, owner, onClose }: { fa: boolean; listingId: string; owner?: boolean; onClose: () => void }) {
  const [info, setInfo] = useState<LiquidityInfo | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [direction, setDirection] = useState<'in' | 'out'>('in');
  const [asset, setAsset] = useState('');
  const [amount, setAmount] = useState('');
  const [depositId, setDepositId] = useState('');
  const [notice, setNotice] = useState('');
  const [market, setMarket] = useState('');
  const [askBudget, setAskBudget] = useState('');
  const [bidBudget, setBidBudget] = useState('');

  const load = useCallback(async () => {
    setError('');
    try {
      const q = market ? `?market=${encodeURIComponent(market)}` : '';
      const path = `/api/listings/${encodeURIComponent(listingId)}/liquidity${owner ? '/owner' : ''}${q}`;
      const r = owner
        ? await authedGet<{ liquidity: LiquidityInfo }>(path)
        : await fetch(path).then(async (x) => ({ ok: x.ok, data: (await x.json()) as { liquidity: LiquidityInfo; error?: string } }));
      if (!r.ok) throw new Error(r.data.error || 'Could not load');
      setInfo(r.data.liquidity);
      const l = r.data.liquidity;
      setAsset((a) => ([l.base, l.quote].includes(a) ? a : l.quote));
      setAskBudget(l.allocation?.askBudgetBase ?? '');
      setBidBudget(l.allocation?.bidBudgetQuote ?? '');
    } catch (e) {
      setError((e as Error).message);
    }
  }, [listingId, owner, market]);
  useEffect(() => {
    void load();
  }, [load]);

  const act = async (path: string, body: unknown, ok: string) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const r = await authedPost<{ liquidity: LiquidityInfo }>(`/api/listings/${encodeURIComponent(listingId)}/liquidity/${path}`, body);
      if (!r.ok) throw new Error(r.data.error || 'Failed');
      const l = r.data.liquidity;
      setInfo(l);
      if (l.market !== (market || info?.market)) setMarket(l.market);
      setAsset((a) => ([l.base, l.quote].includes(a) ? a : l.quote));
      setAskBudget(l.allocation?.askBudgetBase ?? '');
      setBidBudget(l.allocation?.bidBudgetQuote ?? '');
      setNotice(ok);
      setAmount('');
      setDepositId('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const proofs = (info?.proofDeposits || []).filter((d) => d.asset === asset);
  const markets = info?.markets || [];
  const missingQuotes = info ? ['GRAM', 'USDT'].filter((q) => !markets.some((x) => x.quote === q)) : [];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" onClick={onClose}>
      <div
        className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl border border-slate-700 bg-[#0b1220] p-5 space-y-4"
        onClick={(e) => e.stopPropagation()}
        dir={fa ? 'rtl' : 'ltr'}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-white flex items-center gap-2">
              <ShieldCheck className="w-5 h-5 text-emerald-400" />
              {owner ? (fa ? 'مدیریت نقدینگی پروژه' : 'Manage project liquidity') : fa ? 'شفافیت نقدینگی' : 'Liquidity transparency'}
              {info && <span className="text-slate-400 font-normal">· {info.market}</span>}
            </h2>
            <p className="text-xs text-slate-400 mt-1 leading-5">
              {fa
                ? 'این حساب جدا فقط مال همین پروژه است. ربات بازارساز با همین پول در اسپات می‌خرد و می‌فروشد تا کاربران همیشه بتوانند بفروشند.'
                : "This separate account belongs to this project only. The market-maker bot buys and sells on Spot with it, so users can always sell."}
            </p>
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-white cursor-pointer">
            <X className="w-5 h-5" />
          </button>
        </div>

        {!info && !error && (
          <div className="flex justify-center py-8">
            <Loader2 className="w-6 h-6 animate-spin text-slate-400" />
          </div>
        )}
        {error && <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">{error}</div>}
        {notice && <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">{notice}</div>}

        {info && (
          <>
            {(markets.length > 1 || (owner && missingQuotes.length > 0)) && (
              <div className="flex flex-wrap items-center gap-2 text-xs">
                {markets.map((x) => (
                  <button
                    key={x.market}
                    type="button"
                    onClick={() => {
                      setNotice('');
                      setMarket(x.market);
                    }}
                    className={`rounded-lg px-3 py-1.5 font-semibold cursor-pointer ${
                      x.market === info.market ? 'bg-emerald-600 text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                    }`}
                  >
                    {x.market}
                    {x.primary && <span className="ms-1 font-normal opacity-70">{fa ? '(اصلی)' : '(main)'}</span>}
                  </button>
                ))}
                {owner &&
                  info.phase === 'active' &&
                  missingQuotes.map((q) => (
                    <button
                      key={q}
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        act(
                          'markets',
                          { quote: q },
                          fa
                            ? `جفت ${info.base}/${q} اضافه شد. حالا ${q} و ${info.base} را برای این بازار تعیین کنید.`
                            : `${info.base}/${q} added. Now set the ${q} and ${info.base} for this market.`,
                        )
                      }
                      className="rounded-lg border border-dashed border-emerald-500/50 px-3 py-1.5 text-emerald-200 hover:bg-emerald-500/10 cursor-pointer"
                    >
                      + {fa ? `افزودن جفت ${info.base}/${q}` : `Add ${info.base}/${q}`}
                    </button>
                  ))}
              </div>
            )}
            {info.markets && info.markets.find((x) => x.market === info.market)?.linkedPrice && (
              <p className="text-[11px] leading-5 text-sky-200/80">
                {fa
                  ? 'قیمت این جفت خودکار از جفت اصلی و نرخ زنده گرام/تتر حساب می‌شود؛ لازم نیست جدا تنظیم کنید.'
                  : 'This pair is priced automatically from the main pair and the live GRAM/USDT rate; nothing to set.'}
              </p>
            )}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
              {info.balances.map((b) => (
                <div key={b.asset} className="rounded-lg border border-slate-800 bg-slate-900/60 p-3">
                  <div className="text-slate-400">{fa ? `موجودی ${b.asset}` : `${b.asset} held`}</div>
                  <div className="font-mono-num text-white font-semibold text-sm">{num(b.total)}</div>
                  <div className="text-slate-500 mt-0.5">
                    {fa ? 'در سفارش‌ها: ' : 'in orders: '}
                    <span className="font-mono-num">{num(b.inOrders)}</span>
                  </div>
                </div>
              ))}
              <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-3">
                <div className="text-slate-400">{fa ? 'ذخیره حداقل' : 'Minimum reserve'}</div>
                <div className="font-mono-num text-white font-semibold text-sm">
                  {num(info.reserveQuote)} {info.quote}
                </div>
                <div className="text-slate-500 mt-0.5">{fa ? 'برای خرید از کاربران' : 'for buying back from users'}</div>
              </div>
              <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-3">
                <div className="text-slate-400">{fa ? 'وضعیت' : 'Status'}</div>
                <div className={`font-semibold text-sm ${info.phase === 'active' ? 'text-emerald-300' : 'text-amber-300'}`}>{phaseText(info.phase, fa)}</div>
                <div className="text-slate-500 mt-0.5">
                  {info.botOn ? (fa ? 'ربات روشن' : 'Bot on') : fa ? 'ربات خاموش' : 'Bot off'}
                </div>
              </div>
            </div>

            {info.phase === 'sell_only' && info.sellOnlyUntil && (
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs leading-5 text-amber-100">
                {fa
                  ? `پروژه درخواست خروج داده است. تا ${when(info.sellOnlyUntil, fa)} ربات فقط از کاربران می‌خرد تا هر کس بخواهد بتواند ${info.symbol} خود را بفروشد.`
                  : `The project asked to leave. Until ${when(info.sellOnlyUntil, fa)} the bot only buys from users, so anyone can sell their ${info.symbol}.`}
              </div>
            )}

            <div className="rounded-lg border border-slate-800 p-3 text-xs grid grid-cols-2 gap-2">
              <div>
                <div className="text-slate-400">{fa ? '۲۴ ساعت: کاربران فروختند' : '24h: users sold'}</div>
                <div className="font-mono-num text-white" dir="ltr">
                  {num(info.last24h.boughtBase)} {info.base} → {num(info.last24h.boughtQuote)} {info.quote}
                </div>
              </div>
              <div>
                <div className="text-slate-400">{fa ? '۲۴ ساعت: کاربران خریدند' : '24h: users bought'}</div>
                <div className="font-mono-num text-white" dir="ltr">
                  {num(info.last24h.soldQuote)} {info.quote} → {num(info.last24h.soldBase)} {info.base}
                </div>
              </div>
            </div>

            {owner && info.ownerBalances && (
              <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/5 p-4 space-y-3">
                <div className="flex flex-wrap gap-2">
                  {(['in', 'out'] as const).map((d) => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => setDirection(d)}
                      className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold cursor-pointer ${
                        direction === d ? 'bg-emerald-600 text-white' : 'bg-slate-800 text-slate-300'
                      }`}
                    >
                      {d === 'in' ? <ArrowDownToLine className="w-4 h-4" /> : <ArrowUpFromLine className="w-4 h-4" />}
                      {d === 'in' ? (fa ? 'واریز به حساب پروژه' : 'Move in') : fa ? 'برداشت به حساب من' : 'Move out'}
                    </button>
                  ))}
                </div>
                <p className="text-[11px] leading-5 text-slate-400">
                  {direction === 'in'
                    ? fa
                      ? 'از موجودی صرافی خودتان به حساب پروژه منتقل می‌شود. اگر این پول را تازه از کیف پول واریز کرده‌اید، تراکنش آن را انتخاب کنید تا با لینک tonscan برای همه نمایش داده شود.'
                      : 'Moves from your own exchange balance. If you just deposited it from your wallet, pick that deposit so it shows publicly with its tonscan link.'
                    : fa
                      ? `توکن را هر وقت بخواهید برمی‌دارید. از ${info.quote} فقط مقدار بالای ذخیره قابل برداشت است (${num(info.withdrawableQuote || '0')} ${info.quote}).`
                      : `Tokens can come out any time. Of ${info.quote}, only what is above the reserve (${num(info.withdrawableQuote || '0')} ${info.quote}).`}
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <select value={asset} onChange={(e) => setAsset(e.target.value)} className={input}>
                    {[info.base, info.quote].map((a) => (
                      <option key={a} value={a}>
                        {`${a} (${num(info.ownerBalances!.find((b) => b.asset === a)?.available || '0')})`}
                      </option>
                    ))}
                  </select>
                  <input dir="ltr" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder={fa ? 'مقدار' : 'Amount'} className={input} />
                  {direction === 'in' && (
                    <select value={depositId} onChange={(e) => setDepositId(e.target.value)} className={input}>
                      <option value="">{fa ? 'بدون مدرک واریز' : 'No deposit proof'}</option>
                      {proofs.map((d) => (
                        <option key={d.id} value={d.id}>
                          {num(d.amount)} {d.asset} · {when(d.at, fa)}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
                <button
                  type="button"
                  disabled={busy || !amount}
                  onClick={() =>
                    act('move', { market: info.market, direction, asset, amount, depositId: depositId || null }, fa ? 'انجام شد.' : 'Done.')
                  }
                  className="w-full rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 py-2 text-xs font-semibold text-white cursor-pointer"
                >
                  {busy ? <Loader2 className="w-4 h-4 animate-spin mx-auto" /> : fa ? 'تأیید' : 'Confirm'}
                </button>

                {info.allocation && (
                  <div className="border-t border-slate-800 pt-3 space-y-2">
                    <h3 className="text-xs font-semibold text-white">{fa ? `سهم ربات در بازار ${info.market}` : `Bot share in ${info.market}`}</h3>
                    <p className="text-[11px] leading-5 text-slate-400">
                      {fa
                        ? `حساب پروژه بین همه جفت‌ها مشترک است. اینجا تعیین می‌کنید ربات در همین بازار حداکثر چقدر ${info.base} بفروشد و با چقدر ${info.quote} از کاربران بخرد.`
                        : `The project account is shared by all its pairs. Here you set how much ${info.base} the bot may sell and how much ${info.quote} it may buy with in this market.`}
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <label className="text-[11px] text-slate-400 space-y-1">
                        <span>{fa ? `${info.base} برای فروش` : `${info.base} to sell`}</span>
                        <input dir="ltr" value={askBudget} onChange={(e) => setAskBudget(e.target.value)} className={input} />
                      </label>
                      <label className="text-[11px] text-slate-400 space-y-1">
                        <span>{fa ? `${info.quote} برای خرید` : `${info.quote} to buy with`}</span>
                        <input dir="ltr" value={bidBudget} onChange={(e) => setBidBudget(e.target.value)} className={input} />
                      </label>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          act(
                            'allocation',
                            { market: info.market, askBudgetBase: askBudget, bidBudgetQuote: bidBudget },
                            fa ? 'سهم ربات ذخیره شد.' : 'Bot share saved.',
                          )
                        }
                        className="self-end rounded-lg bg-slate-700 hover:bg-slate-600 disabled:opacity-50 py-2 text-xs font-semibold text-white cursor-pointer"
                      >
                        {fa ? 'ذخیره سهم' : 'Save share'}
                      </button>
                    </div>
                  </div>
                )}

                <div className="border-t border-slate-800 pt-3 text-[11px] leading-5 text-slate-400 space-y-2">
                  {info.phase === 'active' && (
                    <>
                      <p>
                        {fa
                          ? `برای برداشت ذخیره باید خروج را شروع کنید: ${info.exitNoticeDays} روز بازار «فقط فروش» می‌شود (ربات فقط از کاربران می‌خرد)، بعد همه‌چیز آزاد می‌شود.`
                          : `To take out the reserve, start the exit: for ${info.exitNoticeDays} days the market is "sell only" (the bot only buys from users), then everything is free.`}
                      </p>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => act('exit', { market: info.market }, fa ? 'خروج شروع شد.' : 'Exit started.')}
                        className="rounded-lg border border-amber-500/40 px-3 py-1.5 text-amber-200 hover:bg-amber-500/10 cursor-pointer"
                      >
                        {fa ? 'شروع خروج' : 'Start exit'}
                      </button>
                    </>
                  )}
                  {info.phase === 'sell_only' && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => act('exit', { market: info.market, cancel: true }, fa ? 'خروج لغو شد.' : 'Exit called off.')}
                      className="rounded-lg border border-slate-600 px-3 py-1.5 text-slate-200 hover:bg-slate-800 cursor-pointer"
                    >
                      {fa ? 'لغو خروج' : 'Call off the exit'}
                    </button>
                  )}
                  {info.phase === 'exited' && <p>{fa ? 'دوره خروج تمام شده؛ همه موجودی قابل برداشت است.' : 'The exit notice is over; everything can be taken out.'}</p>}
                </div>
              </div>
            )}

            <div className="space-y-2">
              <h3 className="text-xs font-semibold text-white">{fa ? 'تاریخچه واریز و برداشت' : 'Money in and out'}</h3>
              {info.moves.length === 0 ? (
                <p className="text-xs text-slate-500">{fa ? 'هنوز چیزی ثبت نشده.' : 'Nothing yet.'}</p>
              ) : (
                <div className="divide-y divide-slate-800 rounded-lg border border-slate-800 text-xs">
                  {info.moves.map((mv) => (
                    <div key={mv.id} className="flex flex-wrap items-center gap-3 px-3 py-2">
                      <span className={mv.direction === 'in' ? 'text-emerald-300' : 'text-rose-300'}>
                        {mv.direction === 'in' ? (fa ? 'واریز' : 'In') : fa ? 'برداشت' : 'Out'}
                      </span>
                      <span className="font-mono-num text-white">
                        {num(mv.amount)} {mv.asset}
                      </span>
                      <span className="text-slate-500">{when(mv.at, fa)}</span>
                      {mv.proofUrl && (
                        <a href={mv.proofUrl} target="_blank" rel="noreferrer" className="ms-auto inline-flex items-center gap-1 text-sky-300 hover:text-sky-200">
                          tonscan <ExternalLink className="w-3 h-3" />
                        </a>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <p className="text-[11px] leading-5 text-slate-500">
              {fa
                ? 'اعداد مستقیم از دفتر حساب صرافی خوانده می‌شوند. قیمت مرجع از استخر STON.fi پروژه می‌آید.'
                : "Figures come straight from the exchange ledger. The reference price comes from the project's STON.fi pool."}{' '}
              <a href={`https://app.ston.fi/pools/${info.poolAddress}`} target="_blank" rel="noreferrer" className="text-sky-300 hover:text-sky-200">
                STON.fi
              </a>
            </p>
          </>
        )}
      </div>
    </div>
  );
}
