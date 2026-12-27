import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink, KeyRound, Loader2, ShieldCheck } from 'lucide-react';
import { authedGet } from '../../firebase';
import { TelegramIcon } from '../account/AccountBits';
import { Notice, PrimaryButton, Sheet } from '../portfolio/Sheet';
import { CodeInput, isBackupCode, isCode } from './CodeInput';
import { PinForm } from './PinForm';
import { setHost, type Need, type Proof } from './securePost';
import { dateLocale, tr, type Language } from '../../i18n';

export { securePost } from './securePost';

export function useSecurityText(language: Language) {
  return useCallback(
    (n: Need): string => {
      const at = n.until ? new Date(n.until).toLocaleString(dateLocale('fa-IR', 'en-GB'), { weekday: 'long', hour: '2-digit', minute: '2-digit' }) : '';
      switch (n.need) {
        case 'pin':
          return n.problem === 'locked'
            ? tr('پین تا {0} بسته است. تا آن وقت با Google Authenticator ادامه دهید.', 'The PIN is locked until {0}. Until then, continue with your authenticator app.', at)
            : tr('پین درست نیست. {0} بار دیگر می‌توانید امتحان کنید.', 'The PIN is not right. Tries left: {0}.', n.left);
        case 'pin_locked':
          return tr('پین چند بار اشتباه بود. بعد از {0} دوباره امتحان کنید.', 'Too many wrong PINs. Try again after {0}.', at);
        case 'pin_easy':
          return tr('حدس زدن این پین آسان است. پین دیگری بسازید.', 'This PIN is too easy to guess. Choose another one.');
        case 'login':
          return tr('برای پین تازه، اول دوباره وارد حساب شوید.', 'To replace your PIN, sign in again first.');
        case 'pin_owner':
          return tr(
            'برای پین تازه، Google Authenticator یا تلگرامی لازم است که بیش از ۲۴ ساعت پیش به حساب وصل شده باشد. اگر ندارید، به پشتیبانی پیام دهید.',
            'Replacing a PIN needs an authenticator or Telegram that you added more than 24 hours ago. If you have neither, message support.',
          );
        case 'code':
          return n.problem === 'used'
            ? tr('این کد یک بار استفاده شد. منتظر کد بعدی بمانید.', 'This code was already used. Wait for the next one.')
            : tr('کد درست نیست. ساعت گوشی شما باید روی «خودکار» باشد.', 'The code is not right. Your phone’s clock must be set to automatic.');
        case 'locked':
          return tr('کد چند بار اشتباه بود. بعد از {0} دوباره امتحان کنید.', 'Too many wrong codes. Try again after {0}.', at);
        case 'blocked':
          return tr('برداشت و ارسال این حساب بسته است. دلیل: {0}', 'Withdrawals and sends are closed for this account. Reason: {0}', n.reason);
        case 'hold':
          return tr('Google Authenticator یا پین این حساب از نو ساخته شد. برای امنیت شما برداشت و ارسال تا {0} بسته است.', 'The authenticator or PIN of this account was reset. For your security, withdrawals and sends are closed until {0}.', at);
        case 'wait':
          return tr('مبلغ بزرگ از {0} باز می‌شود، یعنی ۲۴ ساعت بعد از اضافه کردن Authenticator یا تلگرام. تا آن وقت مبلغ کوچک‌تر بفرستید.', 'Large amounts open {0}, 24 hours after you added your authenticator or Telegram. Until then, send a smaller amount.', at);
        case 'setup': {
          const limit = n.limitUsd ? `$${n.limitUsd}` : '';
          return limit
            ? tr(
                'برای این مبلغ (بیش از {0} در ۲۴ ساعت) اول Google Authenticator را در «پروفایل» سیپیکس روشن کنید.',
                'For this amount (above {0} in 24 hours), first turn on an authenticator app in your Sepex profile.',
                limit,
              )
            : tr('برای این مبلغ اول Google Authenticator را در «پروفایل» سیپیکس روشن کنید.', 'For this amount, first turn on an authenticator app in your Sepex profile.');
        }
        case 'open_bot':
          return tr('ربات @{0} را در تلگرام باز کنید، Start را بزنید و دوباره امتحان کنید.', 'Open @{0} in Telegram, press Start, then try again.', n.bot);
        case undefined:
          return tr('تأیید نشد و چیزی فرستاده نشد.', 'Not confirmed, so nothing was sent.');
        default:
          return n.error || '';
      }
    },
    [language],
  );
}

/** Asks for the PIN or the code, or waits for the tap in Telegram. Mounted once in App and once in the P2P app. */
export function SecondFactorDialog({ language }: { language: Language }) {
  const L = tr;
  const explain = useSecurityText(language);
  const [need, setNeed] = useState<Need | null>(null);
  const [code, setCode] = useState('');
  const [backup, setBackup] = useState(false);
  const [byCode, setByCode] = useState(false); // the code in place of the PIN
  const [ended, setEnded] = useState<'' | 'rejected' | 'expired'>('');
  const resolver = useRef<((p: Proof | null) => void) | null>(null);

  const finish = useCallback((p: Proof | null) => {
    setNeed(null);
    resolver.current?.(p);
    resolver.current = null;
  }, []);
  const close = useCallback(() => finish(null), [finish]);

  useEffect(() => {
    return setHost({
      explain,
      ask: (n) =>
        new Promise((resolve) => {
          resolver.current?.(null);
          resolver.current = resolve;
          setCode('');
          setBackup(false);
          setByCode(n.need === 'pin' && n.problem === 'locked');
          setEnded('');
          setNeed(n);
        }),
    });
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

  const pin = need?.need === 'pin' && !byCode;
  const setup = need?.need === 'pin_setup';
  const ready = backup ? isBackupCode(code) : isCode(code);
  const small = 'block w-full py-2 text-center text-xs text-sky-300 hover:text-sky-200 cursor-pointer';
  const problem = need?.problem === 'locked' ? byCode : need?.problem && !(need.need === 'pin' && byCode);
  return (
    <Sheet
      open={Boolean(need)}
      onClose={close}
      title={id ? L('تأیید در تلگرام', 'Confirm in Telegram') : setup ? L('پین خود را بسازید', 'Choose your PIN') : pin ? L('پین', 'PIN') : L('کد امنیتی', 'Security code')}
      subtitle={id ? undefined : setup ? L('برای برداشت، ترانسفر و فروش P2P', 'For withdrawals, transfers and P2P sales') : pin ? L('پین ۶ رقمی حساب شما', 'The 6-digit PIN of your account') : L('از برنامه Google Authenticator', 'From your authenticator app')}
      icon={id ? <TelegramIcon className="h-6 w-6" /> : pin || setup ? <KeyRound className="h-5 w-5 text-emerald-400" /> : <ShieldCheck className="h-5 w-5 text-emerald-400" />}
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
                {L('یک پیام از ربات سیپیکس در تلگرام شما رسید. مبلغ و مقصد را ببینید و «تأیید» را بزنید. این صفحه را باز نگه دارید.', 'Our bot sent you a message in Telegram. Check the amount and destination there and tap Confirm. Keep this page open.')}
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
      ) : setup ? (
        <div className="space-y-4">
          <p className="text-sm leading-6 text-slate-300">
            {L('از حالا هر برداشت، ترانسفر و آزاد کردن سفارش P2P این پین را می‌خواهد. فقط یک بار آن را می‌سازید.', 'From now on, every withdrawal, transfer and P2P release asks for this PIN. You choose it only once.')}
          </p>
          <PinForm mode="create" withCode={need?.withCode} explain={explain} onDone={(sfPin) => finish({ sfPin })} />
        </div>
      ) : (
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (ready) finish(pin ? { sfPin: code } : { sfCode: code.trim() });
          }}
        >
          {need && problem && <Notice kind="error">{explain(need)}</Notice>}
          <CodeInput key={`${pin}${backup}`} value={code} onChange={setCode} backup={backup} pin={pin} label={pin ? L('پین', 'PIN') : undefined} />
          <PrimaryButton disabled={!ready}>{L('تأیید', 'Confirm')}</PrimaryButton>
          {pin ? (
            <div>
              {need?.codeInstead && (
                <button
                  type="button"
                  onClick={() => {
                    setByCode(true);
                    setCode('');
                  }}
                  className={small}
                >
                  {L('به جای پین، کد Google Authenticator می‌زنم', 'Use a code of my authenticator app instead')}
                </button>
              )}
              <button type="button" onClick={() => window.location.assign('/?section=profile')} className={small}>
                {L('پین را فراموش کردم', 'I forgot my PIN')}
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => {
                setBackup(!backup);
                setCode('');
              }}
              className={small}
            >
              {backup ? L('کد ۶ رقمی را دارم', 'I have the 6-digit code') : L('گوشی همراهم نیست، کد پشتیبان دارم', 'I don’t have my phone, use a backup code')}
            </button>
          )}
        </form>
      )}
    </Sheet>
  );
}
