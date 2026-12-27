import React, { useCallback, useEffect, useState } from 'react';
import { Check, Copy, Download, KeyRound, Loader2, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { auth, authedGet, authedPost } from '../../firebase';
import { messagesChanged } from '../../lib/messagesChanged';
import { GoogleIcon, TelegramIcon } from '../account/AccountBits';
import { Notice, PrimaryButton, Sheet } from '../portfolio/Sheet';
import { CodeInput, isBackupCode, isCode } from './CodeInput';
import { PinForm, type PinMode } from './PinForm';
import { useSecurityText } from './SecondFactor';
import { dateLocale, tr } from '../../i18n';

interface SecurityView {
  available: boolean;
  pin: { setAt: string } | null;
  totp: { readyAt: string; backupCodesLeft: number } | null;
  telegram: { readyAt: string } | null;
  limitUsd: number | null;
  blocked: { reason: string } | null;
  holdUntil: string | null;
}
type Step = 'scan' | 'codes' | 'off' | 'renew';

/** The PIN of every send, and the second step of large ones: an authenticator app, or Telegram without one. */
export function SecurityCard() {
  const { language, user } = useAuthBridge();
  const L = tr;
  const explain = useSecurityText(language);
  const [view, setView] = useState<SecurityView | null>(null);
  const [step, setStep] = useState<Step | null>(null);
  const [pinMode, setPinMode] = useState<PinMode | null>(null);

  const load = useCallback(async () => {
    const r = await authedGet<SecurityView>('/api/security').catch(() => null);
    if (r?.ok) setView(r.data);
  }, []);
  useEffect(() => {
    if (user) void load();
  }, [user, load]);

  if (!view) return null;
  const { totp, telegram, pin } = view;
  const later = (iso: string) => (new Date(iso).getTime() > Date.now() ? new Date(iso).toLocaleString(dateLocale('fa-IR', 'en-GB'), { weekday: 'long', hour: '2-digit', minute: '2-digit' }) : '');
  const wait = totp && later(totp.readyAt);
  const limit = view.limitUsd ? `$${view.limitUsd}` : '';

  return (
    <section className="rounded-2xl bg-[#111827] border border-slate-800 p-4 sm:p-5 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
          {totp ? <ShieldCheck className="w-5 h-5 text-emerald-400" /> : <ShieldAlert className="w-5 h-5 text-amber-400" />}
          {L('امنیت برداشت', 'Withdrawal security')}
        </h3>
      </div>

      {view.blocked && <Notice kind="error">{explain({ need: 'blocked', reason: view.blocked.reason })}</Notice>}
      {!view.blocked && view.holdUntil && <Notice kind="warn">{explain({ need: 'hold', until: view.holdUntil })}</Notice>}

      <div className="space-y-2 border-b border-slate-800 pb-4">
        <h4 className="flex items-center gap-2 text-sm text-white">
          <KeyRound className="h-4 w-4 text-slate-400" /> {L('پین ۶ رقمی', '6-digit PIN')} <Badge on={Boolean(pin)} />
        </h4>
        <p className="text-xs leading-5 text-slate-400">{L('برداشت، ترانسفر و آزاد کردن سفارش P2P بدون پین انجام نمی‌شود.', 'Withdrawals, transfers and P2P releases do not go through without your PIN.')}</p>
        {pin ? (
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => setPinMode('change')} className="min-h-10 rounded-xl bg-slate-800 px-4 text-xs font-semibold text-slate-200 hover:bg-slate-700 cursor-pointer">
              {L('تغییر پین', 'Change PIN')}
            </button>
            <button type="button" onClick={() => setPinMode('reset')} className="min-h-10 rounded-xl bg-slate-800 px-4 text-xs font-semibold text-slate-200 hover:bg-slate-700 cursor-pointer">
              {L('پین را فراموش کردم', 'I forgot my PIN')}
            </button>
          </div>
        ) : (
          <button type="button" onClick={() => setPinMode('create')} className="min-h-10 rounded-xl bg-emerald-600 px-4 text-xs font-semibold text-white hover:bg-emerald-500 cursor-pointer">
            {L('ساختن پین', 'Choose a PIN')}
          </button>
        )}
      </div>

      <h4 className="flex items-center gap-2 text-sm text-white">
        <ShieldCheck className="h-4 w-4 text-slate-400" /> Google Authenticator <Badge on={Boolean(totp)} />
      </h4>
      {totp ? (
        <>
          <p className="text-xs leading-5 text-slate-400">
            {limit
              ? L('کد آن کنار پین لازم است برای: ارسال بیش از {0} در ۲۴ ساعت، اولین برداشت هر ۲۴ ساعت، و والت تازه.', 'Its code is needed next to your PIN for: sending more than {0} in 24 hours, the first withdrawal of every 24 hours, and a new wallet.', limit)
              : L('کد آن کنار پین لازم است برای: مبلغ بزرگ، اولین برداشت هر ۲۴ ساعت، و والت تازه.', 'Its code is needed next to your PIN for: large amounts, the first withdrawal of every 24 hours, and a new wallet.')}
          </p>
          {wait && <p className="text-xs leading-5 text-amber-200">{L('برای مبلغ بزرگ از {0} کار می‌کند (۲۴ ساعت بعد از روشن شدن).', 'It works for large amounts from {0} (24 hours after you turned it on).', wait)}</p>}
          {totp.backupCodesLeft <= 3 && <p className="text-xs leading-5 text-amber-200">{L('فقط {1} کد پشتیبان مانده است. کدهای تازه بگیرید.', 'Only {0} backup codes are left. Get new ones.', totp.backupCodesLeft, totp.backupCodesLeft.toLocaleString('fa-IR'))}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => setStep('renew')} className="min-h-10 rounded-xl bg-slate-800 px-4 text-xs font-semibold text-slate-200 hover:bg-slate-700 cursor-pointer">
              {L('کدهای پشتیبان تازه', 'New backup codes')}
            </button>
            <button type="button" onClick={() => setStep('off')} className="min-h-10 rounded-xl bg-slate-800 px-4 text-xs font-semibold text-rose-200 hover:bg-slate-700 cursor-pointer">
              {L('خاموش کردن', 'Turn off')}
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="text-xs leading-5 text-slate-400">
            {limit
              ? L('با Google Authenticator، اگر کسی وارد حساب شما شود هم بدون گوشی شما برداشت نمی‌تواند. برای برداشت و ارسال بیش از {0} در ۲۴ ساعت، این کد یا تأیید در تلگرام لازم است.', 'With an authenticator app, someone who gets into your account still cannot withdraw without your phone. Sending more than {0} in 24 hours needs this code or a confirmation in Telegram.', limit)
              : L('با Google Authenticator، اگر کسی وارد حساب شما شود هم بدون گوشی شما برداشت نمی‌تواند.', 'With an authenticator app, someone who gets into your account still cannot withdraw without your phone.')}
          </p>
          {telegram && (
            <p className="flex items-center gap-1.5 text-xs text-slate-300">
              <TelegramIcon className="h-4 w-4 shrink-0" />
              {later(telegram.readyAt)
                ? L('تأیید در تلگرام از {0} کار می‌کند.', 'Confirming in Telegram works from {0}.', later(telegram.readyAt))
                : L('تا آن وقت، مبلغ بزرگ را در تلگرام تأیید می‌کنید.', 'Until then, you confirm large amounts in Telegram.')}
            </p>
          )}
          {view.available ? (
            <button type="button" onClick={() => setStep('scan')} className="min-h-10 rounded-xl bg-emerald-600 px-4 text-xs font-semibold text-white hover:bg-emerald-500 cursor-pointer">
              {L('روشن کردن Google Authenticator', 'Turn on authenticator app')}
            </button>
          ) : (
            <p className="text-xs text-slate-500">{L('Google Authenticator فعلاً در دسترس نیست.', 'The authenticator is not available right now.')}</p>
          )}
        </>
      )}

      {pinMode && (
        <PinSheet
          mode={pinMode}
          withCode={Boolean(totp)}
          onTelegram={Boolean(telegram) || Boolean(user?.uid.startsWith('tg_'))}
          onClose={() => {
            setPinMode(null);
            void load();
          }}
        />
      )}
      {step && (
        <SecuritySheet
          first={step}
          onClose={() => {
            setStep(null);
            void load();
          }}
        />
      )}
    </section>
  );
}

function Badge({ on }: { on: boolean }) {
  return (
    <span className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${on ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300' : 'border-slate-600 bg-slate-800 text-slate-300'}`}>
      {on ? tr('روشن', 'On') : tr('خاموش', 'Off')}
    </span>
  );
}

function PinSheet({ mode, withCode, onTelegram, onClose }: { mode: PinMode; withCode: boolean; onTelegram: boolean; onClose: () => void }) {
  const { language, signInWithGoogle, signInWithTelegram } = useAuthBridge();
  const L = tr;
  const explain = useSecurityText(language);
  const [signedIn, setSignedIn] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  // a forgotten PIN: whoever only found the site open must not get past this
  const signInAgain = async (how: 'google' | 'telegram') => {
    const before = auth.currentUser?.uid;
    setBusy(true);
    setError('');
    try {
      if (how === 'google') await signInWithGoogle();
      else {
        const r = await signInWithTelegram();
        if (!r.ok) return setError(r.message);
      }
      if (auth.currentUser?.uid !== before) return setError(L('با حساب دیگری وارد شدید. با همان حساب قبلی وارد شوید.', 'You signed in to another account. Sign in to the same account as before.'));
      setSignedIn(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/popup-closed|cancelled-popup/.test(msg)) setError(msg);
    } finally {
      setBusy(false);
    }
  };

  const button = 'flex w-full items-center justify-center gap-2.5 rounded-xl px-4 py-3 text-sm font-semibold cursor-pointer disabled:opacity-60';
  const title = mode === 'create' ? L('پین خود را بسازید', 'Choose your PIN') : mode === 'change' ? L('تغییر پین', 'Change PIN') : L('پین تازه', 'New PIN');
  return (
    <Sheet open onClose={onClose} title={title} icon={<KeyRound className="h-5 w-5 text-emerald-400" />}>
      <div className="space-y-4">
        {mode === 'reset' && (
          <Notice kind="warn">
            {L('بعد از ساختن پین تازه، برداشت و ارسال تا ۲۴ ساعت بسته می‌ماند. اگر کسی دیگر این کار را کرده باشد، وقت دارید جلو او را بگیرید.', 'After you set a new PIN, withdrawals and sends stay closed for 24 hours. If someone else did this, it gives you time to stop them.')}
          </Notice>
        )}
        {mode === 'reset' && !signedIn ? (
          <>
            <p className="text-sm leading-6 text-slate-300">
              {L('۱. دوباره وارد همین حساب شوید. ۲. پین تازه را بنویسید. ۳. با Google Authenticator یا در تلگرام تأیید کنید.', '1. Sign in to this account again. 2. Enter a new PIN. 3. Confirm with your authenticator app or in Telegram.')}
            </p>
            {error && <Notice kind="error">{error}</Notice>}
            {auth.currentUser?.providerData.some((p) => p.providerId === 'google.com') && (
              <button type="button" disabled={busy} onClick={() => void signInAgain('google')} className={`${button} bg-white text-slate-900 hover:bg-slate-100`}>
                <GoogleIcon className="h-5 w-5" /> {L('ادامه با گوگل (ایمیل)', 'Continue with Google')}
              </button>
            )}
            {onTelegram && (
              <button type="button" disabled={busy} onClick={() => void signInAgain('telegram')} className={`${button} bg-[#2AABEE] text-white hover:bg-[#229ED9]`}>
                <TelegramIcon className="h-5 w-5" /> {L('ادامه با تلگرام', 'Continue with Telegram')}
              </button>
            )}
          </>
        ) : (
          <PinForm mode={mode} withCode={mode === 'create' && withCode} explain={explain} onDone={onClose} />
        )}
      </div>
    </Sheet>
  );
}

function SecuritySheet({ first, onClose }: { first: Step; onClose: () => void }) {
  const { language } = useAuthBridge();
  const L = tr;
  const explain = useSecurityText(language);
  const [step, setStep] = useState<Step>(first);
  const [setup, setSetup] = useState<{ secret: string; uri: string; qr: string } | null>(null);
  const [codes, setCodes] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const [code, setCode] = useState('');
  const [backup, setBackup] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState('');

  useEffect(() => {
    if (first !== 'scan') return;
    let gone = false;
    void (async () => {
      const r = await authedPost<{ secret: string; uri: string }>('/api/security/totp/setup', {}).catch(() => null);
      if (gone) return;
      if (!r?.ok) return setError(r?.data.error || L('انجام نشد. دوباره امتحان کنید.', 'That did not work. Please try again.'));
      // drawn here: the secret never goes to another website
      const { toDataURL } = await import('qrcode');
      const qr = await toDataURL(r.data.uri, { margin: 1, width: 440 });
      if (!gone) setSetup({ ...r.data, qr });
    })();
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const copy = (what: string, text: string) => {
    void navigator.clipboard?.writeText(text);
    setCopied(what);
    setTimeout(() => setCopied(''), 1500);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const path = step === 'scan' ? 'enable' : step === 'off' ? 'disable' : 'backup-codes';
      const r = await authedPost<{ backupCodes?: string[]; need?: 'code' | 'locked' }>(`/api/security/totp/${path}`, { code });
      if (!r.ok) {
        setCode('');
        return setError(r.data.need ? explain(r.data) : r.data.error || L('انجام نشد.', 'That did not work.'));
      }
      messagesChanged();
      if (r.data.backupCodes) {
        setCodes(r.data.backupCodes);
        setStep('codes');
      } else onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const title =
    step === 'scan' ? L('روشن کردن Google Authenticator', 'Turn on authenticator app') : step === 'codes' ? L('کدهای پشتیبان', 'Backup codes') : step === 'off' ? L('خاموش کردن Google Authenticator', 'Turn off authenticator app') : L('کدهای پشتیبان تازه', 'New backup codes');
  const smallButton = 'inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-slate-800 px-3 py-2.5 text-xs font-semibold text-slate-200 hover:bg-slate-700 cursor-pointer';

  return (
    <Sheet open onClose={onClose} title={title} icon={<ShieldCheck className="h-5 w-5 text-emerald-400" />}>
      {step === 'codes' ? (
        <div className="space-y-4">
          <Notice kind="warn">
            {L('این کدها فقط همین یک بار نشان داده می‌شود. اگر گوشی شما گم شود، با یکی از این‌ها برداشت می‌کنید. هر کد یک بار کار می‌کند. آن‌ها را جایی غیر از همین گوشی نگه دارید و به هیچ‌کس، حتی پشتیبانی، ندهید.', 'These codes are shown only this once. If you lose your phone, you can use one instead of the 6-digit code. Each works once. Keep them somewhere other than this phone, and never give them to anyone, not even support.')}
          </Notice>
          <ul dir="ltr" className="grid grid-cols-2 gap-2 rounded-2xl border border-slate-800 bg-[#0B0F19] p-4 text-center font-mono-num text-sm text-white">
            {codes.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
          <div className="flex gap-2">
            <button type="button" onClick={() => copy('codes', codes.join('\n'))} className={smallButton}>
              {copied === 'codes' ? <Check className="h-4 w-4 text-emerald-400" /> : <Copy className="h-4 w-4" />} {L('کپی', 'Copy')}
            </button>
            <a href={`data:text/plain;charset=utf-8,${encodeURIComponent(`Sepex backup codes\n\n${codes.join('\n')}\n`)}`} download="sepex-backup-codes.txt" className={smallButton}>
              <Download className="h-4 w-4" /> {L('دانلود', 'Download')}
            </a>
          </div>
          <label className="flex items-center gap-2 text-sm text-slate-200 cursor-pointer">
            <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} className="h-4 w-4 accent-emerald-500" />
            {L('کدها را در جای امن نگه داشتم', 'I saved the codes in a safe place')}
          </label>
          <PrimaryButton type="button" disabled={!saved} onClick={onClose}>
            {L('تمام', 'Done')}
          </PrimaryButton>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          {step === 'scan' && (
            <>
              <p className="text-sm leading-6 text-slate-300">{L('۱. برنامه Google Authenticator را باز کنید، + را بزنید و این QR را اسکن کنید.', '1. Open Google Authenticator (or a similar app), tap + and scan this QR code.')}</p>
              <div className="mx-auto flex h-[220px] w-[220px] items-center justify-center rounded-2xl bg-white p-1.5">
                {setup ? <img src={setup.qr} alt="QR" className="h-full w-full" /> : <Loader2 className="h-6 w-6 animate-spin text-slate-400" />}
              </div>
              {setup && (
                <div className="space-y-2">
                  <p className="text-xs text-slate-400">{L('سایت را با همان گوشی باز کرده‌اید؟', 'Using this site on the same phone?')}</p>
                  <div className="flex gap-2">
                    <a href={setup.uri} className={smallButton}>
                      {L('باز کردن برنامه', 'Open the app')}
                    </a>
                    <button type="button" onClick={() => copy('secret', setup.secret)} className={smallButton}>
                      {copied === 'secret' ? <Check className="h-4 w-4 text-emerald-400" /> : <Copy className="h-4 w-4" />} {L('کپی کلید', 'Copy the key')}
                    </button>
                  </div>
                  <p dir="ltr" className="break-all text-center font-mono-num text-xs text-slate-500">
                    {setup.secret.match(/.{1,4}/g)!.join(' ')}
                  </p>
                </div>
              )}
              <p className="text-sm leading-6 text-slate-300">{L('۲. کد ۶ رقمی را که برنامه نشان می‌دهد بنویسید.', '2. Enter the 6-digit code the app shows.')}</p>
            </>
          )}
          {step === 'off' && <Notice kind="warn">{L('بعد از خاموش کردن، حساب شما کمتر محافظت می‌شود و مبلغ بزرگ فقط با تأیید در تلگرام فرستاده می‌شود.', 'Without it your account is less protected, and large amounts can only be sent with a confirmation in Telegram.')}</Notice>}
          {step === 'renew' && <p className="text-sm leading-6 text-slate-300">{L('کدهای قبلی دیگر کار نمی‌کند.', 'Your old backup codes stop working.')}</p>}
          {error && <Notice kind="error">{error}</Notice>}
          <CodeInput key={String(backup)} value={code} onChange={setCode} backup={backup} />
          <PrimaryButton disabled={busy || (step === 'scan' && !setup) || !(backup ? isBackupCode(code) : isCode(code))}>
            {step === 'scan' ? L('روشن کردن', 'Turn on') : step === 'off' ? L('خاموش کردن', 'Turn off') : L('گرفتن کدهای تازه', 'Get new codes')}
          </PrimaryButton>
          {step !== 'scan' && (
            <button
              type="button"
              onClick={() => {
                setBackup(!backup);
                setCode('');
              }}
              className="w-full py-2 text-xs text-sky-300 hover:text-sky-200 cursor-pointer"
            >
              {backup ? L('کد ۶ رقمی را دارم', 'I have the 6-digit code') : L('گوشی همراهم نیست، کد پشتیبان دارم', 'I don’t have my phone, use a backup code')}
            </button>
          )}
        </form>
      )}
    </Sheet>
  );
}
