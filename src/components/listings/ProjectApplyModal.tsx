import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, ExternalLink, Loader2, ShieldAlert, X } from 'lucide-react';
import { authedPost } from '../../firebase';
import { checkText, fmtUsd, shortAddr, type CheckResult } from './labels';

const input =
  'w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white outline-none focus:border-emerald-500 placeholder:text-slate-500';
const label = 'block text-xs text-slate-400 mb-1';

/** "Register your project": check the token, then send the application. */
export function ProjectApplyModal({
  fa,
  defaultFee,
  feeAsset,
  onClose,
  onSubmitted,
}: {
  fa: boolean;
  defaultFee: string;
  feeAsset: string;
  onClose: () => void;
  onSubmitted: () => void;
}) {
  const [tokenAddress, setTokenAddress] = useState('');
  const [poolAddress, setPoolAddress] = useState('');
  const [website, setWebsite] = useState('');
  const [telegram, setTelegram] = useState('');
  const [twitter, setTwitter] = useState('');
  const [description, setDescription] = useState('');
  const [contact, setContact] = useState('');
  /** market pair: TOKEN/GRAM (most TON tokens trade against GRAM) or TOKEN/USDT */
  const [quote, setQuote] = useState<'GRAM' | 'USDT'>('GRAM');
  const [check, setCheck] = useState<CheckResult | null>(null);
  const [busy, setBusy] = useState<'' | 'check' | 'submit'>('');
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);

  // a changed address needs a new check
  useEffect(() => setCheck(null), [tokenAddress, poolAddress]);

  const runCheck = async () => {
    setError('');
    setBusy('check');
    try {
      const r = await authedPost<CheckResult>('/api/listings/check', { tokenAddress, poolAddress: poolAddress || null });
      if (!r.ok) throw new Error(r.data.error || 'Check failed');
      setCheck(r.data);
      // start from the pair of the token's STON.fi pool
      const qs = (r.data.pool?.quoteSymbol || '').toUpperCase();
      if (/USD/.test(qs)) setQuote('USDT');
      else if (/TON|GRAM/.test(qs)) setQuote('GRAM');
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
        tokenAddress,
        poolAddress: poolAddress || null,
        website,
        telegram,
        twitter,
        description,
        contact,
        quote,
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

  const T = fa
    ? {
        title: 'ثبت پروژه و لیست در SepexOne',
        intro:
          'اول در STON.fi از والت خودتان یک استخر (توکن شما / USDT یا GRAM) بسازید تا قیمت زنده داشته باشد. مقدار نقدینگی به انتخاب خودتان است. بعد این فرم را پر کنید.',
        openSton: 'ساخت استخر در STON.fi',
        token: 'آدرس قرارداد توکن (Jetton master)',
        pool: 'آدرس استخر STON.fi (اختیاری؛ اگر خالی باشد پرنقدینگی‌ترین استخر انتخاب می‌شود)',
        check: 'بررسی توکن',
        website: 'وب‌سایت',
        telegram: 'تلگرام (@name)',
        twitter: 'X / توییتر',
        description: 'معرفی کوتاه پروژه',
        contact: 'راه تماس با شما (ایمیل یا تلگرام، فقط برای ادمین)',
        fee:
          Number(defaultFee) > 0
            ? `هزینه لیست: ${defaultFee} ${feeAsset}. هنگام تأیید از موجودی صرافی شما کم می‌شود.`
            : 'لیست شدن رایگان است.',
        next:
          'پس از تأیید، توکن و بازار اسپات انتخابی شما (TOKEN/GRAM یا TOKEN/USDT) با قیمت زنده STON.fi ساخته می‌شود. برای باز شدن بازار باید نقدینگی (توکن و GRAM یا USDT) در صرافی بگذارید.',
        pair: 'جفت بازار در اسپات',
        pairHint: 'بیشتر توکن‌های TON با GRAM نقدینگی دارند. اگر استخر شما با USDT است، USDT را انتخاب کنید.',
        submit: 'ارسال درخواست',
        doneTitle: 'درخواست شما ثبت شد.',
        doneText: 'وضعیت آن را در «درخواست‌های من» همین صفحه می‌بینید.',
        close: 'بستن',
        price: 'قیمت',
        liquidity: 'نقدینگی استخر',
        passed: 'توکن بررسی‌ها را گذراند.',
        failed: 'این توکن فعلاً قابل ثبت نیست:',
        warnings: 'هشدارها (مانع ثبت نیستند):',
      }
    : {
        title: 'Register your project on SepexOne',
        intro:
          'First create a pool (your token / USDT or GRAM) on STON.fi from your own wallet so it has a live price. How much liquidity is your choice. Then fill in this form.',
        openSton: 'Create a pool on STON.fi',
        token: 'Token contract address (jetton master)',
        pool: 'STON.fi pool address (optional; the most liquid pool is used when empty)',
        check: 'Check token',
        website: 'Website',
        telegram: 'Telegram (@name)',
        twitter: 'X / Twitter',
        description: 'Short project description',
        contact: 'How to reach you (email or Telegram, admin only)',
        fee:
          Number(defaultFee) > 0
            ? `Listing fee: ${defaultFee} ${feeAsset}, taken from your exchange balance on approval.`
            : 'Listing is free.',
        next:
          'After approval the token and the spot market you chose (TOKEN/GRAM or TOKEN/USDT) are created, priced live from STON.fi. The market opens once you put liquidity (token and GRAM or USDT) on the exchange.',
        pair: 'Spot market pair',
        pairHint: 'Most TON tokens have their liquidity against GRAM. Pick USDT if your pool is against USDT.',
        submit: 'Send application',
        doneTitle: 'Your application was sent.',
        doneText: 'Follow its status under “My applications” on this page.',
        close: 'Close',
        price: 'Price',
        liquidity: 'Pool liquidity',
        passed: 'The token passed the checks.',
        failed: 'This token cannot be registered right now:',
        warnings: 'Warnings (they do not block the application):',
      };

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center sm:p-4">
      <form
        onSubmit={submit}
        dir={fa ? 'rtl' : 'ltr'}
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
            <div className="rounded-lg border border-sky-500/30 bg-sky-500/10 p-3 text-xs leading-6 text-sky-100">
              {T.intro}{' '}
              <a href="https://app.ston.fi/pools" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-semibold text-sky-300 underline">
                {T.openSton} <ExternalLink className="w-3 h-3" />
              </a>
            </div>

            <div>
              <label className={label}>{T.token}</label>
              <input className={`${input} font-mono-num`} dir="ltr" value={tokenAddress} onChange={(e) => setTokenAddress(e.target.value.trim())} placeholder="EQ…" required />
            </div>
            <div>
              <label className={label}>{T.pool}</label>
              <input className={`${input} font-mono-num`} dir="ltr" value={poolAddress} onChange={(e) => setPoolAddress(e.target.value.trim())} placeholder="EQ…" />
            </div>

            <button
              type="button"
              onClick={runCheck}
              disabled={!tokenAddress || !!busy}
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
                        {T.price}: <span className="font-mono-num text-slate-200">{fmtUsd(check.usdPrice)}</span>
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
                        <li key={b}>{checkText(b, fa)}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {check.warnings.length > 0 && (
                  <div className="space-y-1">
                    <p className="flex items-center gap-1.5 text-amber-300 font-semibold">
                      <AlertTriangle className="w-4 h-4" /> {T.warnings}
                    </p>
                    <ul className="list-disc ps-5 text-amber-100 space-y-0.5">
                      {check.warnings.map((w) => (
                        <li key={w}>{checkText(w, fa)}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {check.pool && (
                  <a
                    href={`https://app.ston.fi/pools/${check.pool.address}`}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-sky-300 font-mono-num"
                    dir="ltr"
                  >
                    STON.fi {shortAddr(check.pool.address)} <ExternalLink className="w-3 h-3" />
                  </a>
                )}
              </div>
            )}

            {check?.ok && (
              <>
                <div>
                  <label className={label}>{T.pair}</label>
                  <div className="flex gap-2" dir="ltr">
                    {(['GRAM', 'USDT'] as const).map((q) => (
                      <button
                        key={q}
                        type="button"
                        onClick={() => setQuote(q)}
                        className={`flex-1 rounded-lg border px-3 py-2 text-sm font-semibold ${quote === q ? 'border-emerald-500 bg-emerald-500/10 text-emerald-300' : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-500'}`}
                      >
                        {(check.token?.symbol || 'TOKEN').toUpperCase()}/{q}
                      </button>
                    ))}
                  </div>
                  <p className="mt-1 text-[11px] text-slate-500">{T.pairHint}</p>
                </div>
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
                  <p className="font-semibold text-white">{T.fee}</p>
                  <p>{T.next}</p>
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
