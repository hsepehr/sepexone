import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, ExternalLink, Loader2, ShieldAlert, X } from 'lucide-react';
import { authedPost } from '../../firebase';
import { checkText, fmtUsd, shortAddr, type CheckResult } from './labels';
import { textDir, trTable } from '../../i18n';

const input =
  'w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white outline-none focus:border-emerald-500 placeholder:text-slate-500';
const label = 'block text-xs text-slate-400 mb-1';
const choice = (on: boolean) =>
  `flex-1 rounded-lg border px-3 py-2 text-sm font-semibold cursor-pointer ${on ? 'border-emerald-500 bg-emerald-500/10 text-emerald-300' : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-500'}`;

type Chain = 'TON' | 'BSC';
type Mode = 'dex' | 'sepex';

const TEXT = {
  fa: {
    title: 'ثبت پروژه و لیست در Sepex',
    network: 'شبکهٔ توکن',
    question: 'آیا توکن شما در یک DEX نقدینگی دارد؟',
    questionHint: (dexes: string) => `مثلاً یک استخر در ${dexes}.`,
    yes: 'بله، استخر DEX دارد',
    no: 'نه، قیمت را خودم می‌گذارم',
    yesText: (min: string) =>
      `قیمت توکن در Sepex قیمت زندهٔ DEX را دنبال می‌کند. استخر DEX باید دست‌کم ${min} نقدینگی داشته باشد.`,
    noText: 'قیمت شروع را خودتان می‌گذارید. بعد از آن قیمت با خرید و فروش در استخر Sepex بالا و پایین می‌رود، مثل STON.fi.',
    token: (chain: Chain) => (chain === 'TON' ? 'آدرس قرارداد توکن (Jetton master)' : 'آدرس قرارداد توکن (BEP20، 0x…)'),
    pool: 'آدرس استخر DEX (اختیاری؛ اگر خالی باشد پرنقدینگی‌ترین استخر انتخاب می‌شود)',
    pair: 'جفت بازار در Sepex',
    pairHint: 'بیشتر توکن‌های TON با GRAM نقدینگی دارند. اگر استخر شما با USDT است، USDT را انتخاب کنید.',
    pairBsc: 'توکن‌های BSC با USDT لیست می‌شوند.',
    price: (sym: string, q: string) => `قیمت شروع: هر ۱ ${sym} چند ${q}؟`,
    check: 'بررسی توکن',
    website: 'وب‌سایت',
    telegram: 'تلگرام (@name)',
    twitter: 'X / توییتر',
    description: 'معرفی کوتاه پروژه',
    contact: 'راه تماس با شما (ایمیل یا تلگرام، فقط برای ادمین)',
    fee: (amount: string, asset: string) => `هزینه لیست: ${amount} ${asset}. هنگام تأیید از موجودی صرافی شما کم می‌شود.`,
    free: 'لیست شدن رایگان است.',
    next: (min: string) =>
      `پس از تأیید، توکن، بازار و استخر پروژهٔ شما در Sepex ساخته می‌شود. برای باز شدن بازار، دست‌کم ${min} از هر طرف (توکن و ارز جفت) به استخر بگذارید. پول استخر مال شماست.`,
    submit: 'ارسال درخواست',
    doneTitle: 'درخواست شما ثبت شد.',
    doneText: 'وضعیت آن را در «درخواست‌های من» همین صفحه می‌بینید.',
    close: 'بستن',
    priceNow: 'قیمت',
    liquidity: 'نقدینگی استخر',
    passed: 'توکن بررسی‌ها را گذراند.',
    failed: 'این توکن فعلاً قابل ثبت نیست:',
    warnings: 'نکته‌های امنیتی (فقط شما و ادمین می‌بینید؛ مانع ثبت نیستند):',
    switchToSepex: 'ادامه با قیمت شروع خودم',
  },
  en: {
    title: 'Register your project on Sepex',
    network: 'Token network',
    question: 'Does your token have liquidity on a DEX?',
    questionHint: (dexes: string) => `For example a pool on ${dexes}.`,
    yes: 'Yes, it has a DEX pool',
    no: 'No, I set the price',
    yesText: (min: string) => `The price on Sepex follows the live DEX price. The DEX pool needs at least ${min} of liquidity.`,
    noText: 'You set the start price. After that the price moves with buys and sells in the Sepex pool, like on STON.fi.',
    token: (chain: Chain) => (chain === 'TON' ? 'Token contract address (jetton master)' : 'Token contract address (BEP20, 0x…)'),
    pool: 'DEX pool address (optional; the most liquid pool is used when empty)',
    pair: 'Market pair on Sepex',
    pairHint: 'Most TON tokens have their liquidity against GRAM. Pick USDT if your pool is against USDT.',
    pairBsc: 'BSC tokens list against USDT.',
    price: (sym: string, q: string) => `Start price: how many ${q} for 1 ${sym}?`,
    check: 'Check token',
    website: 'Website',
    telegram: 'Telegram (@name)',
    twitter: 'X / Twitter',
    description: 'Short project description',
    contact: 'How to reach you (email or Telegram, admin only)',
    fee: (amount: string, asset: string) => `Listing fee: ${amount} ${asset}, taken from your exchange balance on approval.`,
    free: 'Listing is free.',
    next: (min: string) =>
      `After approval your token, market and project pool are created on Sepex. The market opens once you put at least ${min} on each side (token and pair coin) into the pool. The pool money stays yours.`,
    submit: 'Send application',
    doneTitle: 'Your application was sent.',
    doneText: 'Follow its status under “My applications” on this page.',
    close: 'Close',
    priceNow: 'Price',
    liquidity: 'Pool liquidity',
    passed: 'The token passed the checks.',
    failed: 'This token cannot be registered right now:',
    warnings: 'Safety notes (only you and the admin see them; they do not block the application):',
    switchToSepex: 'Continue with my own start price',
  },
};

const DEXES: Record<Chain, string> = { TON: 'STON.fi / DeDust', BSC: 'PancakeSwap' };
const dexLink = (chain: Chain, pool: string) =>
  chain === 'TON' ? `https://app.ston.fi/pools/${pool}` : `https://dexscreener.com/bsc/${pool}`;

/** "Register your project": network, "DEX liquidity?" (follow the DEX or set the price), check, then apply. */
export function ProjectApplyModal({
  defaultFee,
  feeAsset,
  onClose,
  onSubmitted,
}: {
  defaultFee: string;
  feeAsset: string;
  onClose: () => void;
  onSubmitted: () => void;
}) {
  const [chain, setChain] = useState<Chain>('TON');
  const [mode, setMode] = useState<Mode>('dex');
  const [tokenAddress, setTokenAddress] = useState('');
  const [poolAddress, setPoolAddress] = useState('');
  const [initialPrice, setInitialPrice] = useState('');
  const [website, setWebsite] = useState('');
  const [telegram, setTelegram] = useState('');
  const [twitter, setTwitter] = useState('');
  const [description, setDescription] = useState('');
  const [contact, setContact] = useState('');
  /** market pair: TOKEN/GRAM (most TON tokens trade against GRAM) or TOKEN/USDT; BSC: USDT */
  const [quote, setQuote] = useState<'GRAM' | 'USDT'>('GRAM');
  const [limits, setLimits] = useState<{ minDexLiquidityUsd: number; minInitialDepositUsd: number } | null>(null);
  const [check, setCheck] = useState<CheckResult | null>(null);
  const [busy, setBusy] = useState<'' | 'check' | 'submit'>('');
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);

  useEffect(() => {
    fetch('/api/listings/settings')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setLimits({ minDexLiquidityUsd: Number(d.minDexLiquidityUsd ?? 0), minInitialDepositUsd: Number(d.minInitialDepositUsd ?? 0) }))
      .catch(() => {});
  }, []);
  // anything that changes what is checked needs a new check
  useEffect(() => setCheck(null), [chain, mode, tokenAddress, poolAddress, initialPrice, quote]);
  useEffect(() => {
    if (chain === 'BSC') setQuote('USDT');
  }, [chain]);

  const body = () => ({
    chain,
    mode,
    tokenAddress,
    poolAddress: mode === 'dex' ? poolAddress || null : null,
    initialPrice: mode === 'sepex' ? initialPrice || null : null,
    quote,
  });

  const runCheck = async () => {
    setError('');
    setBusy('check');
    try {
      const r = await authedPost<CheckResult>('/api/listings/check', body());
      if (!r.ok) throw new Error(r.data.error || 'Check failed');
      setCheck(r.data);
      // start from the pair of the token's DEX pool (TON)
      const qs = (r.data.pool?.quoteSymbol || '').toUpperCase();
      if (chain === 'TON' && mode === 'dex') {
        if (/USD/.test(qs)) setQuote('USDT');
        else if (/TON|GRAM/.test(qs)) setQuote('GRAM');
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy('');
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setBusy('submit');
    try {
      const r = await authedPost<{ check?: CheckResult }>('/api/listings', {
        ...body(),
        website,
        telegram,
        twitter,
        description,
        contact,
      });
      if (!r.ok) {
        if (r.data.check) setCheck(r.data.check);
        throw new Error(r.data.error || 'Could not submit');
      }
      setDone(true);
      onSubmitted();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy('');
    }
  };

  const T = trTable(TEXT);
  const quotes: Array<'GRAM' | 'USDT'> = chain === 'BSC' ? ['USDT'] : ['GRAM', 'USDT'];
  const minLiq = fmtUsd(limits?.minDexLiquidityUsd ?? null);
  const minDep = fmtUsd(limits?.minInitialDepositUsd ?? null);
  const sym = (check?.token?.symbol || 'TOKEN').toUpperCase();
  const canCheck = !!tokenAddress && (mode === 'dex' || !!initialPrice) && !busy;

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center sm:p-4">
      <form
        onSubmit={submit}
        dir={textDir()}
        className="w-full sm:max-w-lg max-h-[92vh] overflow-y-auto bg-[#111827] border border-slate-800 rounded-t-2xl sm:rounded-xl p-5 space-y-4"
      >
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-base font-semibold text-white">{T.title}</h3>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-white cursor-pointer" aria-label={T.close}>
            <X className="w-5 h-5" />
          </button>
        </div>

        {done ? (
          <div className="space-y-3 py-6 text-center">
            <CheckCircle2 className="w-10 h-10 text-emerald-400 mx-auto" />
            <p className="text-sm font-semibold text-white">{T.doneTitle}</p>
            <p className="text-xs text-slate-400">{T.doneText}</p>
            <button type="button" onClick={onClose} className="mt-2 px-4 py-2 rounded-lg bg-slate-800 text-xs text-white cursor-pointer">
              {T.close}
            </button>
          </div>
        ) : (
          <>
            <div>
              <label className={label}>{T.network}</label>
              <div className="flex gap-2" dir="ltr">
                {(['TON', 'BSC'] as const).map((c) => (
                  <button key={c} type="button" onClick={() => setChain(c)} className={choice(chain === c)}>
                    {c === 'TON' ? 'TON' : 'BNB Smart Chain (BEP20)'}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className={label}>{T.question}</label>
              <div className="flex gap-2">
                <button type="button" onClick={() => setMode('dex')} className={choice(mode === 'dex')}>
                  {T.yes}
                </button>
                <button type="button" onClick={() => setMode('sepex')} className={choice(mode === 'sepex')}>
                  {T.no}
                </button>
              </div>
              <p className="mt-1.5 text-[11px] leading-5 text-slate-400">
                {mode === 'dex' ? `${T.questionHint(DEXES[chain])} ${T.yesText(minLiq)}` : T.noText}
              </p>
            </div>

            <div>
              <label className={label}>{T.token(chain)}</label>
              <input
                className={`${input} font-mono-num`}
                dir="ltr"
                value={tokenAddress}
                onChange={(e) => setTokenAddress(e.target.value.trim())}
                placeholder={chain === 'TON' ? 'EQ…' : '0x…'}
                required
              />
            </div>
            {mode === 'dex' && (
              <div>
                <label className={label}>{T.pool}</label>
                <input
                  className={`${input} font-mono-num`}
                  dir="ltr"
                  value={poolAddress}
                  onChange={(e) => setPoolAddress(e.target.value.trim())}
                  placeholder={chain === 'TON' ? 'EQ…' : '0x…'}
                />
              </div>
            )}

            <div>
              <label className={label}>{T.pair}</label>
              <div className="flex gap-2" dir="ltr">
                {quotes.map((q) => (
                  <button key={q} type="button" onClick={() => setQuote(q)} className={choice(quote === q)}>
                    {sym}/{q}
                  </button>
                ))}
              </div>
              <p className="mt-1 text-[11px] text-slate-500">{chain === 'BSC' ? T.pairBsc : T.pairHint}</p>
            </div>

            {mode === 'sepex' && (
              <div>
                <label className={label}>{T.price(sym, quote)}</label>
                <input
                  className={`${input} font-mono-num`}
                  dir="ltr"
                  inputMode="decimal"
                  value={initialPrice}
                  onChange={(e) => setInitialPrice(e.target.value.replace(/[^0-9.]/g, ''))}
                  placeholder="0.001"
                />
              </div>
            )}

            <button
              type="button"
              onClick={runCheck}
              disabled={!canCheck}
              className="w-full flex items-center justify-center gap-2 py-2.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 text-emerald-300 text-xs font-semibold disabled:opacity-50 cursor-pointer"
            >
              {busy === 'check' && <Loader2 className="w-4 h-4 animate-spin" />}
              {T.check}
            </button>

            {check && (
              <div className={`rounded-lg border p-3 space-y-2 text-xs ${check.ok ? 'border-emerald-500/30 bg-emerald-500/5' : 'border-rose-500/40 bg-rose-500/10'}`}>
                {check.token && (
                  <div className="flex items-center gap-3">
                    {check.token.imageUrl ? (
                      <img src={check.token.imageUrl} alt="" className="w-9 h-9 rounded-full bg-slate-800" />
                    ) : (
                      <div className="w-9 h-9 rounded-full bg-slate-800" />
                    )}
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-white">
                        {check.token.symbol} <span className="text-slate-400 font-normal">· {check.token.name}</span>
                      </div>
                      <div className="text-slate-400">
                        {T.priceNow}: <span className="font-mono-num text-slate-200">{fmtUsd(check.usdPrice)}</span>
                        {check.pool && (
                          <>
                            {' · '}
                            {T.liquidity}: <span className="font-mono-num text-slate-200">{fmtUsd(check.pool.liquidityUsd)}</span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                )}
                {check.ok ? (
                  <p className="flex items-center gap-1.5 text-emerald-300 font-semibold">
                    <CheckCircle2 className="w-4 h-4" /> {T.passed}
                  </p>
                ) : (
                  <div className="space-y-1">
                    <p className="flex items-center gap-1.5 text-rose-300 font-semibold">
                      <ShieldAlert className="w-4 h-4" /> {T.failed}
                    </p>
                    <ul className="list-disc ps-5 text-rose-200 space-y-0.5">
                      {check.blockers.map((b) => (
                        <li key={b}>{checkText(b)}</li>
                      ))}
                    </ul>
                    {mode === 'dex' && (check.blockers.includes('low_dex_liquidity') || check.blockers.includes('no_pool')) && (
                      <button
                        type="button"
                        onClick={() => setMode('sepex')}
                        className="mt-1 rounded-lg border border-slate-600 px-3 py-1.5 text-[11px] font-semibold text-slate-200 hover:border-slate-400 cursor-pointer"
                      >
                        {T.switchToSepex}
                      </button>
                    )}
                  </div>
                )}
                {check.warnings.length > 0 && (
                  <div className="space-y-1">
                    <p className="flex items-center gap-1.5 text-amber-300 font-semibold">
                      <AlertTriangle className="w-4 h-4" /> {T.warnings}
                    </p>
                    <ul className="list-disc ps-5 text-amber-100 space-y-0.5">
                      {check.warnings.map((w) => (
                        <li key={w}>{checkText(w)}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {check.pool && (
                  <a
                    href={dexLink(chain, check.pool.address)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-sky-300 font-mono-num"
                    dir="ltr"
                  >
                    {check.pool.dex} {shortAddr(check.pool.address)} <ExternalLink className="w-3 h-3" />
                  </a>
                )}
              </div>
            )}

            {check?.ok && (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className={label}>{T.website}</label>
                    <input className={input} dir="ltr" value={website} onChange={(e) => setWebsite(e.target.value)} placeholder="https://" />
                  </div>
                  <div>
                    <label className={label}>{T.telegram}</label>
                    <input className={input} dir="ltr" value={telegram} onChange={(e) => setTelegram(e.target.value)} placeholder="@project" />
                  </div>
                  <div className="sm:col-span-2">
                    <label className={label}>{T.twitter}</label>
                    <input className={input} dir="ltr" value={twitter} onChange={(e) => setTwitter(e.target.value)} placeholder="https://x.com/…" />
                  </div>
                </div>
                <div>
                  <label className={label}>{T.description}</label>
                  <textarea className={`${input} min-h-[72px]`} maxLength={1000} value={description} onChange={(e) => setDescription(e.target.value)} />
                </div>
                <div>
                  <label className={label}>{T.contact}</label>
                  <input className={input} maxLength={200} value={contact} onChange={(e) => setContact(e.target.value)} />
                </div>
                <div className="rounded-lg bg-slate-900 border border-slate-800 p-3 text-xs leading-6 text-slate-300 space-y-1">
                  <p className="font-semibold text-white">{Number(defaultFee) > 0 ? T.fee(defaultFee, feeAsset) : T.free}</p>
                  <p>{T.next(minDep)}</p>
                </div>
              </>
            )}

            {error && <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">{error}</div>}

            {check?.ok && (
              <button
                type="submit"
                disabled={!!busy}
                className="w-full flex items-center justify-center gap-2 py-3 bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-semibold rounded-lg disabled:opacity-50 cursor-pointer"
              >
                {busy === 'submit' && <Loader2 className="w-4 h-4 animate-spin" />}
                {T.submit}
              </button>
            )}
          </>
        )}
      </form>
    </div>
  );
}
