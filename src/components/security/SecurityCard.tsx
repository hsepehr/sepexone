import React, { useCallback, useEffect, useState } from 'react';
import { Check, Copy, Download, Loader2, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { authedGet, authedPost } from '../../firebase';
import { pick, TelegramIcon } from '../account/AccountBits';
import { Notice, PrimaryButton, Sheet } from '../portfolio/Sheet';
import { CodeInput, isBackupCode, isCode, useSecurityText } from './SecondFactor';

interface SecurityView {
  available: boolean;
  totp: { readyAt: string; backupCodesLeft: number } | null;
  telegram: { readyAt: string } | null;
  limitUsd: number | null;
  blocked: { reason: string } | null;
  holdUntil: string | null;
}
type Step = 'scan' | 'codes' | 'off' | 'renew';

/** Second step for withdrawals and large sends: an authenticator app, or Telegram without one. */
export function SecurityCard() {
  const { language, user } = useAuthBridge();
  const fa = language === 'fa';
  const L = (f: string, e: string) => pick(language, f, e);
  const explain = useSecurityText();
  const [view, setView] = useState<SecurityView | null>(null);
  const [step, setStep] = useState<Step | null>(null);

  const load = useCallback(async () => {
    const r = await authedGet<SecurityView>('/api/security').catch(() => null);
    if (r?.ok) setView(r.data);
  }, []);
  useEffect(() => {
    if (user) void load();
  }, [user, load]);

  if (!view) return null;
  const { totp, telegram } = view;
  const later = (iso: string) => (new Date(iso).getTime() > Date.now() ? new Date(iso).toLocaleString(fa ? 'fa-IR' : 'en-GB', { weekday: 'long', hour: '2-digit', minute: '2-digit' }) : '');
  const wait = totp && later(totp.readyAt);
  const limit = view.limitUsd ? `$${view.limitUsd}` : '';

  return (
    <section className="rounded-2xl bg-[#111827] border border-slate-800 p-4 sm:p-5 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
          {totp ? <ShieldCheck className="w-5 h-5 text-emerald-400" /> : <ShieldAlert className="w-5 h-5 text-amber-400" />}
          {L('امنیت برداشت', 'Withdrawal security')}
        </h3>
        <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${totp ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300' : 'border-slate-600 bg-slate-800 text-slate-300'}`}>
          {totp ? L('روشن', 'On') : L('خاموش', 'Off')}
        </span>
      </div>

      {view.blocked && <Notice kind="error">{explain({ need: 'blocked', reason: view.blocked.reason })}</Notice>}
      {!view.blocked && view.holdUntil && <Notice kind="warn">{explain({ need: 'hold', until: view.holdUntil })}</Notice>}

      {totp ? (
        <>
          <p className="text-xs leading-5 text-slate-400">
            {limit
              ? L(`برای هر برداشت، وصل کردن والت تازه و ارسال بیش از ${limit} در ۲۴ ساعت، کد Google Authenticator لازم است.`, `Every withdrawal, every new wallet and sends above ${limit} in 24 hours need a code from your authenticator app.`)
              : L('برای هر برداشت و وصل کردن والت تازه، کد Google Authenticator لازم است.', 'Every withdrawal and every new wallet needs a code from your authenticator app.')}
          </p>
          {wait && <p className="text-xs leading-5 text-amber-200">{L(`برای مبلغ بزرگ از ${wait} کار می‌کند (۲۴ ساعت بعد از روشن شدن).`, `It works for large amounts from ${wait} (24 hours after you turned it on).`)}</p>}
          {totp.backupCodesLeft <= 3 && <p className="text-xs leading-5 text-amber-200">{L(`فقط ${totp.backupCodesLeft.toLocaleString('fa-IR')} کد پشتیبان مانده است. کدهای تازه بگیرید.`, `Only ${totp.backupCodesLeft} backup codes are left. Get new ones.`)}</p>}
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
              ? L(
                  `با Google Authenticator، اگر کسی وارد حساب شما شود هم بدون گوشی شما برداشت نمی‌تواند. برای برداشت و ارسال بیش از ${limit} در ۲۴ ساعت، این کد یا تأیید در تلگرام لازم است.`,
                  `With an authenticator app, someone who gets into your account still cannot withdraw without your phone. Sending more than ${limit} in 24 hours needs this code or a confirmation in Telegram.`,
                )
              : L('با Google Authenticator، اگر کسی وارد حساب شما شود هم بدون گوشی شما برداشت نمی‌تواند.', 'With an authenticator app, someone who gets into your account still cannot withdraw without your phone.')}
          </p>
          {telegram && (
            <p className="flex items-center gap-1.5 text-xs text-slate-300">
              <TelegramIcon className="h-4 w-4 shrink-0" />
              {later(telegram.readyAt)
                ? L(`تأیید در تلگرام از ${later(telegram.readyAt)} کار می‌کند.`, `Confirming in Telegram works from ${later(telegram.readyAt)}.`)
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

function SecuritySheet({ first, onClose }: { first: Step; onClose: () => void }) {
  const { language } = useAuthBridge();
  const L = (f: string, e: string) => pick(language, f, e);
  const explain = useSecurityText();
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
            {L(
              'این کدها فقط همین یک بار نشان داده می‌شود. اگر گوشی شما گم شود، با یکی از این‌ها برداشت می‌کنید. هر کد یک بار کار می‌کند. آن‌ها را جایی غیر از همین گوشی نگه دارید و به هیچ‌کس، حتی پشتیبانی، ندهید.',
              'These codes are shown only this once. If you lose your phone, you can use one instead of the 6-digit code. Each works once. Keep them somewhere other than this phone, and never give them to anyone, not even support.',
            )}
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
            <a href={`data:text/plain;charset=utf-8,${encodeURIComponent(`Sepex One backup codes\n\n${codes.join('\n')}\n`)}`} download="sepex-backup-codes.txt" className={smallButton}>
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
