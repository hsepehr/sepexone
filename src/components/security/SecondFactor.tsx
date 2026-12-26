import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink, Loader2, ShieldCheck } from 'lucide-react';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { authedGet, authedPost } from '../../firebase';
import { TelegramIcon } from '../account/AccountBits';
import { Notice, PrimaryButton, Sheet } from '../portfolio/Sheet';

/** What the server says next to an error of the second step (see server/security/guard.ts). */
interface Need {
  error?: string;
  need?: 'code' | 'telegram' | 'setup' | 'wait' | 'open_bot' | 'locked' | 'blocked' | 'hold';
  problem?: 'wrong' | 'used';
  confirmation?: string;
  bot?: string;
  until?: string;
  reason?: string;
  limitUsd?: number | null;
}
type Proof = { sfCode?: string; sfConfirmation?: string };
interface Host {
  /** null = the user closed the question */
  ask: (need: Need) => Promise<Proof | null>;
  explain: (need: Need) => string;
}
let host: Host | null = null;

/**
 * authedPost for anything that sends money out or links a wallet. When the server asks for a code or for a tap in
 * Telegram, the user is asked here and the same request is sent again with the answer.
 */
export async function securePost<T = Record<string, unknown>>(url: string, body: Record<string, unknown>) {
  let proof: Proof = {};
  for (;;) {
    const r = await authedPost<T>(url, { ...body, ...proof });
    const need = r.data as Need;
    if (r.ok || !need.need || !host) return r;
    if (r.status !== 428) return { ...r, data: { ...r.data, error: host.explain(need) } };
    const answer = await host.ask(need);
    if (!answer) return { ...r, data: { ...r.data, error: host.explain({}) } };
    // a code is good for one try; an answer in Telegram stays valid until it is used
    proof = { sfConfirmation: answer.sfConfirmation ?? proof.sfConfirmation, sfCode: answer.sfCode };
  }
}

export function useSecurityText() {
  const { language } = useAuthBridge();
  const fa = language === 'fa';
  return useCallback(
    (n: Need): string => {
      const at = n.until ? new Date(n.until).toLocaleString(fa ? 'fa-IR' : 'en-GB', { weekday: 'long', hour: '2-digit', minute: '2-digit' }) : '';
      switch (n.need) {
        case 'code':
          return n.problem === 'used'
            ? fa ? 'این کد یک بار استفاده شد. منتظر کد بعدی بمانید.' : 'This code was already used. Wait for the next one.'
            : fa ? 'کد درست نیست. ساعت گوشی شما باید روی «خودکار» باشد.' : 'The code is not right. Your phone’s clock must be set to automatic.';
        case 'locked':
          return fa ? `کد چند بار اشتباه بود. بعد از ${at} دوباره امتحان کنید.` : `Too many wrong codes. Try again after ${at}.`;
        case 'blocked':
          return fa ? `برداشت و ارسال این حساب بسته است. دلیل: ${n.reason}` : `Withdrawals and sends are closed for this account. Reason: ${n.reason}`;
        case 'hold':
          return fa ? `Google Authenticator این حساب از نو باز شد. برای امنیت شما برداشت و ارسال تا ${at} بسته است.` : `The authenticator of this account was reset. For your security, withdrawals and sends are closed until ${at}.`;
        case 'wait':
          return fa
            ? `مبلغ بزرگ از ${at} باز می‌شود، یعنی ۲۴ ساعت بعد از اضافه کردن Authenticator یا تلگرام. تا آن وقت مبلغ کوچک‌تر بفرستید.`
            : `Large amounts open ${at}, 24 hours after you added your authenticator or Telegram. Until then, send a smaller amount.`;
        case 'setup': {
          const limit = n.limitUsd ? `$${n.limitUsd}` : '';
          return fa
            ? `برای این مبلغ${limit ? ` (بیش از ${limit} در ۲۴ ساعت)` : ''} اول Google Authenticator را در «پروفایل» روشن کنید.`
            : `For this amount${limit ? ` (above ${limit} in 24 hours)` : ''}, first turn on an authenticator app in Profile.`;
        }
        case 'open_bot':
          return fa ? `ربات @${n.bot} را در تلگرام باز کنید، Start را بزنید و دوباره امتحان کنید.` : `Open @${n.bot} in Telegram, press Start, then try again.`;
        case undefined:
          return fa ? 'تأیید نشد و چیزی فرستاده نشد.' : 'Not confirmed, so nothing was sent.';
        default:
          return n.error || '';
      }
    },
    [fa],
  );
}

/** The input for a 6-digit code (or a backup code). */
export function CodeInput({ value, onChange, backup = false }: { value: string; onChange: (v: string) => void; backup?: boolean }) {
  return (
    <input
      value={value}
      onChange={(e) => onChange(e.target.value.slice(0, 14))}
      autoFocus
      dir="ltr"
      inputMode={backup ? 'text' : 'numeric'}
      autoComplete={backup ? 'off' : 'one-time-code'}
      aria-label={backup ? 'Backup code' : 'Code'}
      placeholder={backup ? 'ABCDE-FGHIJ' : '000000'}
      className={`w-full rounded-2xl border border-slate-700 bg-[#0B0F19] px-4 py-4 text-center font-mono-num text-white placeholder:text-slate-700 focus:border-emerald-500 focus:outline-none ${backup ? 'text-xl tracking-widest' : 'text-3xl tracking-[0.35em]'}`}
    />
  );
}
/** Six digits, Persian ones too. */
export const isCode = (v: string) => /^[0-9۰-۹٠-٩]{6}$/.test(v.replace(/\s/g, ''));
export const isBackupCode = (v: string) => /^[A-Za-z2-7]{10}$/.test(v.replace(/[\s-]/g, ''));

/** Asks for the code, or waits for the tap in Telegram. Mounted once in App. */
export function SecondFactorDialog() {
  const { language } = useAuthBridge();
  const fa = language === 'fa';
  const L = (f: string, e: string) => (fa ? f : e);
  const explain = useSecurityText();
  const [need, setNeed] = useState<Need | null>(null);
  const [code, setCode] = useState('');
  const [backup, setBackup] = useState(false);
  const [ended, setEnded] = useState<'' | 'rejected' | 'expired'>('');
  const resolver = useRef<((p: Proof | null) => void) | null>(null);

  const finish = useCallback((p: Proof | null) => {
    setNeed(null);
    resolver.current?.(p);
    resolver.current = null;
  }, []);
  const close = useCallback(() => finish(null), [finish]);

  useEffect(() => {
    const mine: Host = {
      explain,
      ask: (n) =>
        new Promise((resolve) => {
          resolver.current?.(null);
          resolver.current = resolve;
          setCode('');
          setBackup(false);
          setEnded('');
          setNeed(n);
        }),
    };
    host = mine;
    return () => {
      if (host === mine) host = null;
    };
  }, [explain]);

  const id = need?.need === 'telegram' ? need.confirmation : undefined;
  useEffect(() => {
    if (!id) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const r = await authedGet<{ status: string }>(`/api/security/confirmations/${id}`).catch(() => null);
      if (stop) return;
      const s = r?.ok ? r.data.status : 'pending';
      if (s === 'approved') return finish({ sfConfirmation: id });
      if (s === 'rejected' || s === 'expired') return setEnded(s);
      timer = setTimeout(poll, 3000);
    };
    timer = setTimeout(poll, 3000);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [id, finish]);

  const ready = backup ? isBackupCode(code) : isCode(code);
  return (
    <Sheet
      open={Boolean(need)}
      onClose={close}
      title={id ? L('تأیید در تلگرام', 'Confirm in Telegram') : L('کد امنیتی', 'Security code')}
      subtitle={id ? undefined : L('از برنامه Google Authenticator', 'From your authenticator app')}
      icon={id ? <TelegramIcon className="h-6 w-6" /> : <ShieldCheck className="h-5 w-5 text-emerald-400" />}
    >
      {id ? (
        <div className="space-y-4">
          {ended ? (
            <Notice kind="error">
              {ended === 'rejected' ? L('در تلگرام رد شد. چیزی فرستاده نشد.', 'It was refused in Telegram. Nothing was sent.') : L('وقت تأیید تمام شد. دوباره امتحان کنید.', 'The time to confirm ran out. Please try again.')}
            </Notice>
          ) : (
            <>
              <p className="text-sm leading-6 text-slate-300">
                {L('یک پیام از ربات سپکس در تلگرام شما رسید. مبلغ و مقصد را ببینید و «تأیید» را بزنید. این صفحه را باز نگه دارید.', 'Our bot sent you a message in Telegram. Check the amount and destination there and tap Confirm. Keep this page open.')}
              </p>
              <div className="flex items-center justify-center gap-2 py-2 text-xs text-slate-400" role="status">
                <Loader2 className="h-4 w-4 animate-spin" /> {L('منتظر تأیید شما', 'Waiting for you')}
              </div>
              <a
                href={`https://t.me/${need?.bot}`}
                target="_blank"
                rel="noreferrer"
                className="flex w-full items-center justify-center gap-2 rounded-[20px] bg-[#2AABEE] py-4 text-base font-semibold text-white hover:bg-[#229ED9]"
              >
                {L('باز کردن تلگرام', 'Open Telegram')} <ExternalLink className="h-4 w-4" />
              </a>
            </>
          )}
        </div>
      ) : (
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (ready) finish({ sfCode: code.trim() });
          }}
        >
          {need?.problem && <Notice kind="error">{explain(need)}</Notice>}
          <CodeInput key={String(backup)} value={code} onChange={setCode} backup={backup} />
          <PrimaryButton disabled={!ready}>{L('تأیید', 'Confirm')}</PrimaryButton>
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
        </form>
      )}
    </Sheet>
  );
}
