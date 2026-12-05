import React, { useEffect, useState } from 'react';
import { BadgeCheck, Loader2, ShieldAlert, ShieldQuestion } from 'lucide-react';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { authedGet, authedPost } from '../../firebase';
import { pick } from './AccountBits';

interface KycView {
  status: 'none' | 'submitted' | 'verified' | 'rejected';
  required: boolean;
  requiredReason: string | null;
  blocked: boolean;
  fullName?: string | null;
  country?: string | null;
  idType?: string | null;
  idNumberEnd?: string | null;
  reviewNote?: string | null;
}

const input =
  'w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white outline-none focus:border-emerald-500 placeholder:text-slate-500';

/** Optional identity verification. Only required when the exchange asks this user. */
export function KycCard() {
  const { language } = useAuthBridge();
  const L = (fa: string, en: string) => pick(language, fa, en);
  const [kyc, setKyc] = useState<KycView | null>(null);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ fullName: '', country: '', idType: 'national_id', idNumber: '', birthDate: '', contact: '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    authedGet<{ kyc: KycView }>('/api/kyc')
      .then((r) => r.ok && setKyc(r.data.kyc))
      .catch(() => {});
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      const r = await authedPost<{ kyc: KycView }>('/api/kyc', { ...form, birthDate: form.birthDate || null });
      if (!r.ok) throw new Error(r.data.error || 'Failed');
      setKyc(r.data.kyc);
      setOpen(false);
    } catch (e2) {
      setErr((e2 as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!kyc) return null;
  const s = kyc.status;
  const canSubmit = s !== 'verified' && s !== 'submitted';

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
                : s === 'rejected'
                  ? 'border-rose-500/30 bg-rose-500/15 text-rose-300'
                  : 'border-slate-600 bg-slate-800 text-slate-300'
          }`}
        >
          {s === 'verified'
            ? L('تأییدشده', 'Verified')
            : s === 'submitted'
              ? L('در حال بررسی', 'Under review')
              : s === 'rejected'
                ? L('رد شد', 'Rejected')
                : L('انجام نشده', 'Not done')}
        </span>
      </div>

      {kyc.blocked ? (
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
        s !== 'verified' && (
          <p className="text-xs leading-5 text-slate-400">
            {L(
              'لازم نیست. مثل دیفای بدون احراز هویت معامله، واریز و برداشت می‌کنید. فقط اگر روزی صرافی برای حساب شما لازم دانست، از شما خواسته می‌شود.',
              'Not needed. Like DeFi, you trade, deposit and withdraw without it. You are only asked if the exchange ever needs it for your account.',
            )}
          </p>
        )
      )}

      {s === 'verified' && kyc.fullName && (
        <p className="text-xs text-slate-300">
          {kyc.fullName} · {kyc.country} {kyc.idNumberEnd && <span className="font-mono-num text-slate-500">· ***{kyc.idNumberEnd}</span>}
        </p>
      )}
      {s === 'submitted' && (
        <p className="text-xs text-sky-200">{L('اطلاعات شما رسید و ادمین بررسی می‌کند.', 'Your details arrived; an admin will review them.')}</p>
      )}
      {s === 'rejected' && kyc.reviewNote && (
        <p className="text-xs text-rose-200">
          {L('یادداشت ادمین: ', 'Admin note: ')}
          {kyc.reviewNote}
        </p>
      )}

      {canSubmit && !open && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className={`rounded-lg px-3 py-1.5 text-xs font-semibold text-white cursor-pointer ${
            kyc.blocked ? 'bg-amber-600 hover:bg-amber-500' : 'bg-slate-700 hover:bg-slate-600'
          }`}
        >
          {s === 'rejected' ? L('ارسال دوباره', 'Send again') : L('احراز هویت', 'Verify my identity')}
        </button>
      )}

      {open && (
        <form onSubmit={submit} className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <input className={input} placeholder={L('نام کامل مطابق مدرک', 'Full name as on the document')} value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} />
          <input className={input} placeholder={L('کشور', 'Country')} value={form.country} onChange={(e) => setForm({ ...form, country: e.target.value })} />
          <select className={input} value={form.idType} onChange={(e) => setForm({ ...form, idType: e.target.value })}>
            <option value="national_id">{L('تذکره / کارت ملی', 'National ID')}</option>
            <option value="passport">{L('پاسپورت', 'Passport')}</option>
            <option value="driving_license">{L('گواهینامه', 'Driving licence')}</option>
            <option value="other">{L('دیگر', 'Other')}</option>
          </select>
          <input className={input} dir="ltr" placeholder={L('شماره مدرک', 'Document number')} value={form.idNumber} onChange={(e) => setForm({ ...form, idNumber: e.target.value })} />
          <input className={input} dir="ltr" type="date" value={form.birthDate} onChange={(e) => setForm({ ...form, birthDate: e.target.value })} />
          <input className={input} placeholder={L('تلگرام یا شماره تماس (برای تماس تصویری)', 'Telegram or phone (for a video check)')} value={form.contact} onChange={(e) => setForm({ ...form, contact: e.target.value })} />
          {err && <div className="sm:col-span-2 rounded-lg border border-rose-500/30 bg-rose-500/10 p-2 text-xs text-rose-200">{err}</div>}
          <div className="sm:col-span-2 flex gap-2">
            <button type="submit" disabled={busy} className="rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-4 py-2 text-xs font-semibold text-white cursor-pointer">
              {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : L('ارسال', 'Send')}
            </button>
            <button type="button" onClick={() => setOpen(false)} className="rounded-lg px-3 py-2 text-xs text-slate-400 hover:text-white cursor-pointer">
              {L('انصراف', 'Cancel')}
            </button>
          </div>
          <p className="sm:col-span-2 text-[11px] text-slate-500">
            {L('این اطلاعات فقط برای ادمین صرافی دیده می‌شود.', 'Only exchange admins can see these details.')}
          </p>
        </form>
      )}
    </section>
  );
}
