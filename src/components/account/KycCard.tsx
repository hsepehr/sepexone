import React, { useEffect, useState } from 'react';
import { BadgeCheck, ShieldAlert, ShieldQuestion } from 'lucide-react';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { authedGet } from '../../firebase';
import { countryLabel, dayLabel, type KycView } from '../kyc/kycApi';
import { KycSheet } from '../kyc/KycSheet';
import { pick, TelegramIcon } from './AccountBits';

/** Optional identity verification. Only required when the exchange asks this user. */
export function KycCard() {
  const { language } = useAuthBridge();
  const L = (fa: string, en: string) => pick(language, fa, en);
  const [kyc, setKyc] = useState<KycView | null>(null);
  const [open, setOpen] = useState(false);

  const load = () =>
    void authedGet<{ kyc: KycView }>('/api/kyc')
      .then((r) => r.ok && setKyc(r.data.kyc))
      .catch(() => {});
  useEffect(load, []);

  if (!kyc) return null;
  const s = kyc.status;
  const canSubmit = kyc.canSend;
  const fa = language === 'fa';
  const renewing = s === 'verified' && kyc.request === 'submitted';
  const again = s === 'expired' || s === 'verified';

  return (
    <section className="rounded-2xl bg-[#111827] border border-slate-800 p-4 sm:p-5 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2">
          {s === 'verified' ? (
            <BadgeCheck className="w-5 h-5 text-emerald-400" />
          ) : kyc.blocked ? (
            <ShieldAlert className="w-5 h-5 text-amber-400" />
          ) : (
            <ShieldQuestion className="w-5 h-5 text-slate-400" />
          )}
          <h3 className="text-sm font-semibold text-white">{L('احراز هویت (اختیاری)', 'Identity verification (optional)')}</h3>
        </div>
        <span
          className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
            s === 'verified'
              ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
              : s === 'submitted'
                ? 'border-sky-500/30 bg-sky-500/15 text-sky-300'
                : s === 'rejected' || s === 'expired'
                  ? 'border-rose-500/30 bg-rose-500/15 text-rose-300'
                  : 'border-slate-600 bg-slate-800 text-slate-300'
          }`}
        >
          {s === 'verified'
            ? L('تأییدشده', 'Verified')
            : s === 'submitted'
              ? L('در حال بررسی', 'Under review')
              : s === 'expired'
                ? L('ختم شده', 'Expired')
                : s === 'rejected'
                ? kyc.revoked ? L('لغو شد', 'Withdrawn') : L('رد شد', 'Rejected')
                : kyc.revoked
                  ? L('نیاز به ثبت دوباره', 'Verify again')
                  : L('انجام نشده', 'Not done')}
        </span>
      </div>

      {kyc.blocked && kyc.verifiedUntil ? null : kyc.blocked ? (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs leading-5 text-amber-100">
          {L(
            'صرافی از شما خواسته هویت خود را تأیید کنید. تا تأیید نشود، برداشت و ارسال از حساب شما متوقف است. معامله و واریز کار می‌کند.',
            'The exchange asked you to verify your identity. Until it is verified, withdrawals and sending from your account are paused. Trading and deposits still work.',
          )}
          {kyc.requiredReason && (
            <div className="mt-1 text-amber-200">
              {L('دلیل: ', 'Reason: ')}
              {kyc.requiredReason}
            </div>
          )}
        </div>
      ) : (
        s !== 'verified' && s !== 'expired' && (
          <p className="text-xs leading-5 text-slate-400">
            {L(
              'برای معامله و واریز لازم نیست. برای برداشت‌های بزرگ‌تر، P2P، یا وقتی صرافی از شما بخواهد لازم است. حدود ۳ دقیقه وقت می‌گیرد.',
              'Not needed to trade or deposit. You need it for larger withdrawals, for P2P, or when the exchange asks you. It takes about 3 minutes.',
            )}
          </p>
        )
      )}

      {s === 'verified' && kyc.fullName && (
        <p className="text-xs text-slate-300">
          {kyc.fullName} · {countryLabel(kyc.country, language === 'fa')} {kyc.idNumberEnd && <span className="font-mono-num text-slate-500">· ***{kyc.idNumberEnd}</span>}
        </p>
      )}
      {s === 'verified' && kyc.verifiedUntil && !canSubmit && !renewing && (
        <p className="text-xs text-slate-400">{L(`تا ${dayLabel(kyc.verifiedUntil, fa)} معتبر است.`, `Valid until ${dayLabel(kyc.verifiedUntil, fa)}.`)}</p>
      )}
      {renewing && <p className="text-xs text-sky-200">{L('مدرک جدید شما رسید و در حال بررسی است. تأیید فعلی تا آن وقت معتبر است.', 'Your new document arrived and is under review. Your current verification stays valid until then.')}</p>}
      {kyc.verifiedUntil && (kyc.blocked || (canSubmit && again)) && (
        <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs leading-5 text-amber-100">
          {kyc.blocked
            ? L(`مدرک شما در ${dayLabel(kyc.verifiedUntil, fa)} ختم شد. تا مدرک معتبر شما تأیید نشود، برداشت و ارسال متوقف است. اگر پاسپورت ندارید، مدرک رسمی دیگر هم بررسی می‌شود.`, `Your document expired on ${dayLabel(kyc.verifiedUntil, fa)}. Withdrawals and sending are paused until a valid one is accepted. Without a passport, you can send another official document.`)
            : L(`مدرک شما در ${dayLabel(kyc.verifiedUntil, fa)} ختم می‌شود. از حالا می‌توانید تمدید کنید.`, `Your document expires on ${dayLabel(kyc.verifiedUntil, fa)}. You can renew now.`)}
        </p>
      )}
      {s === 'submitted' && (
        <p className="text-xs text-sky-200">{L('اطلاعات شما رسید و ادمین بررسی می‌کند.', 'Your details arrived; an admin will review them.')}</p>
      )}
      {(kyc.request === 'rejected' || kyc.revoked) && kyc.reviewNote && (
        <p className="text-xs text-rose-200">
          {L('یادداشت ادمین: ', 'Admin note: ')}
          {kyc.reviewNote}
        </p>
      )}

      {canSubmit && !kyc.ready && <p className="text-xs text-slate-400">{L('ارسال مدارک به‌زودی باز می‌شود.', 'Sending documents opens soon.')}</p>}
      {canSubmit && kyc.ready && (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setOpen(true)}
            className={`min-h-10 rounded-xl px-4 text-xs font-semibold text-white cursor-pointer ${kyc.blocked ? 'bg-amber-600 hover:bg-amber-500' : 'bg-emerald-600 hover:bg-emerald-500'}`}
          >
            {again ? L('تمدید احراز هویت', 'Renew verification') : s === 'rejected' ? L('ارسال دوباره', 'Send again') : L('احراز هویت', 'Verify my identity')}
          </button>
          {kyc.bot && kyc.telegramLinked && (
            <a
              href={`https://t.me/${kyc.bot}?start=kyc`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex min-h-10 items-center gap-2 rounded-xl bg-slate-800 px-4 text-xs font-semibold text-slate-200 hover:bg-slate-700"
            >
              <TelegramIcon className="h-4 w-4" /> {L('از طریق تلگرام', 'In Telegram')}
            </a>
          )}
        </div>
      )}
      {canSubmit && kyc.ready && kyc.bot && !kyc.telegramLinked && (
        <p className="text-[11px] text-slate-500">{L('برای احراز هویت در تلگرام، اول تلگرام را در «روش‌های ورود» وصل کنید.', 'To verify in Telegram, first link Telegram under “Sign-in methods”.')}</p>
      )}

      {open && <KycSheet kyc={kyc} fa={language === 'fa'} onClose={() => { setOpen(false); load(); }} onChange={setKyc} />}
    </section>
  );
}
