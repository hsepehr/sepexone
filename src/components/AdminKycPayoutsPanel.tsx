import React, { useCallback, useEffect, useState } from 'react';
import { authedGet, authedPost } from '../firebase';

interface KycRecord {
  uid: string;
  accountNo: string | null;
  status: 'none' | 'submitted' | 'verified' | 'rejected';
  required: boolean;
  requiredReason: string | null;
  fullName: string | null;
  country: string | null;
  idType: string | null;
  idNumber: string | null;
  birthDate: string | null;
  contact: string | null;
  submittedAt: string | null;
  reviewNote: string | null;
}
interface Sender {
  uid: string;
  accountNo: string | null;
  enabled: boolean;
  label: string;
  maxPerDay: number;
  caps: { asset: string; dailyCap: string; decimals: number }[];
}

const input = 'w-full rounded-md border border-slate-700 bg-slate-900 px-2 py-1.5 text-xs text-white outline-none focus:border-sky-500';
const btn = 'rounded-md px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50 cursor-pointer';
const whole = (units: string, decimals: number) => {
  const v = BigInt(units || '0');
  const b = 10n ** BigInt(decimals);
  const frac = (v % b).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${v / b}${frac ? '.' + frac : ''}`;
};

/** Admin: optional KYC (queue, ask a user to verify) and project payout senders. */
export function AdminKycPayoutsPanel({ fa }: { fa: boolean }) {
  const L = (f: string, e: string) => (fa ? f : e);
  const [filter, setFilter] = useState('');
  const [records, setRecords] = useState<KycRecord[]>([]);
  const [senders, setSenders] = useState<Sender[]>([]);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [req, setReq] = useState({ user: '', reason: '' });
  const [snd, setSnd] = useState({ user: '', label: '', maxPerDay: '1000', asset: 'USDT', dailyCap: '' });
  const [notes, setNotes] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    const [k, s] = await Promise.all([
      authedGet<{ records: KycRecord[] }>(`/api/admin/kyc${filter ? `?filter=${filter}` : ''}`).catch(() => null),
      authedGet<{ senders: Sender[] }>('/api/admin/payouts/senders').catch(() => null),
    ]);
    if (k?.ok) setRecords(k.data.records);
    if (s?.ok) setSenders(s.data.senders);
  }, [filter]);
  useEffect(() => {
    void load();
  }, [load]);

  const call = async (url: string, body: unknown, ok: string) => {
    setBusy(true);
    setMsg('');
    try {
      const r = await authedPost(url, body);
      if (!r.ok) throw new Error(r.data.error || 'Failed');
      setMsg(ok);
      await load();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="rounded-xl border border-slate-800 bg-[#111827] p-4 space-y-5">
      <div>
        <h3 className="text-sm font-semibold text-white">{L('احراز هویت اختیاری', 'Optional identity verification')}</h3>
        <p className="text-xs text-slate-400 mt-0.5">
          {L(
            'هیچ کاربری مجبور نیست. وقتی برای کسی لازم شد، اینجا از او بخواهید؛ تا تأیید نشود برداشت و ارسالش متوقف است (معامله و واریز آزاد).',
            'Nobody must verify. When one user needs to, ask them here; until verified their withdrawals and sending are paused (trading and deposits stay open).',
          )}
        </p>
      </div>

      <div className="flex flex-wrap items-end gap-2 rounded-lg border border-slate-800 bg-slate-900/60 p-3">
        <label className="w-36">
          <span className="block mb-1 text-[11px] text-slate-400">{L('شماره حساب یا uid', 'Account no. or uid')}</span>
          <input className={`${input} font-mono-num`} dir="ltr" value={req.user} onChange={(e) => setReq({ ...req, user: e.target.value })} />
        </label>
        <label className="flex-1 min-w-48">
          <span className="block mb-1 text-[11px] text-slate-400">{L('دلیل (کاربر می‌بیند)', 'Reason (the user sees it)')}</span>
          <input className={input} value={req.reason} onChange={(e) => setReq({ ...req, reason: e.target.value })} maxLength={300} />
        </label>
        <button
          type="button"
          disabled={busy || !req.user || !req.reason}
          onClick={() => call('/api/admin/kyc/require', { user: req.user, required: true, reason: req.reason }, L('درخواست احراز هویت ثبت شد.', 'Verification requested.'))}
          className={`${btn} bg-amber-600 hover:bg-amber-500`}
        >
          {L('درخواست احراز هویت', 'Ask to verify')}
        </button>
      </div>

      <div className="flex items-center gap-2">
        <select className={`${input} w-auto`} value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option value="">{L('نیاز به اقدام', 'Needs action')}</option>
          <option value="submitted">{L('ارسال‌شده', 'Submitted')}</option>
          <option value="required">{L('درخواست‌شده', 'Asked to verify')}</option>
          <option value="verified">{L('تأییدشده', 'Verified')}</option>
          <option value="rejected">{L('ردشده', 'Rejected')}</option>
        </select>
      </div>

      {msg && <div className="rounded-md border border-slate-700 bg-slate-900 p-2 text-xs text-slate-200">{msg}</div>}

      {records.length === 0 ? (
        <p className="text-xs text-slate-500">{L('موردی نیست.', 'Nothing here.')}</p>
      ) : (
        <div className="space-y-2">
          {records.map((r) => (
            <div key={r.uid} className="rounded-lg border border-slate-800 bg-slate-900/40 p-3 text-xs space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono-num text-slate-300">{r.accountNo ? `#${r.accountNo}` : r.uid}</span>
                <span className="rounded-full bg-slate-800 px-2 py-0.5 text-slate-300">
                  {fa ? { none: 'ارسال نکرده', submitted: 'ارسال‌شده', verified: 'تأییدشده', rejected: 'ردشده' }[r.status] : r.status}
                </span>
                {r.required && r.status !== 'verified' && <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-amber-300">{L('برداشت متوقف', 'Sending paused')}</span>}
                {r.requiredReason && <span className="text-slate-400">{r.requiredReason}</span>}
              </div>
              {r.fullName && (
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-1 text-slate-300">
                  <span>{r.fullName}</span>
                  <span>{r.country}</span>
                  <span dir="ltr" className="font-mono-num">{r.idType}: {r.idNumber}</span>
                  {r.birthDate && <span className="font-mono-num">{r.birthDate}</span>}
                  {r.contact && <span>{r.contact}</span>}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2">
                {r.status === 'submitted' && (
                  <>
                    <input
                      className={`${input} flex-1 min-w-40`}
                      placeholder={L('یادداشت (برای رد لازم است)', 'Note (needed to reject)')}
                      value={notes[r.uid] || ''}
                      onChange={(e) => setNotes({ ...notes, [r.uid]: e.target.value })}
                    />
                    <button type="button" disabled={busy} onClick={() => call('/api/admin/kyc/review', { uid: r.uid, decision: 'verified', note: notes[r.uid] || null }, L('تأیید شد.', 'Verified.'))} className={`${btn} bg-emerald-600 hover:bg-emerald-500`}>
                      {L('تأیید', 'Verify')}
                    </button>
                    <button type="button" disabled={busy || !notes[r.uid]} onClick={() => call('/api/admin/kyc/review', { uid: r.uid, decision: 'rejected', note: notes[r.uid] }, L('رد شد.', 'Rejected.'))} className={`${btn} bg-rose-700 hover:bg-rose-600`}>
                      {L('رد', 'Reject')}
                    </button>
                  </>
                )}
                {r.required && (
                  <button type="button" disabled={busy} onClick={() => call('/api/admin/kyc/require', { user: r.uid, required: false }, L('درخواست برداشته شد.', 'Request lifted.'))} className={`${btn} bg-slate-700 hover:bg-slate-600`}>
                    {L('برداشتن درخواست', 'Lift request')}
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="border-t border-slate-800 pt-4 space-y-3">
        <div>
          <h3 className="text-sm font-semibold text-white">{L('ارسال‌کنندگان پروژه (بدون کارمزد)', 'Project payout senders (fee-free)')}</h3>
          <p className="text-xs text-slate-400 mt-0.5">
            {L(
              'به صاحب پروژه اجازه دهید از موجودی خودش به کاربران (تکی یا CSV) بفرستد. سقف‌ها جدا از انتقال داخلی عادی است.',
              'Let a project owner send from their own balance to users (single or CSV). Limits are separate from normal internal transfers.',
            )}
          </p>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 items-end">
          <label className="sm:col-span-1">
            <span className="block mb-1 text-[11px] text-slate-400">{L('شماره حساب یا uid', 'Account no. or uid')}</span>
            <input className={`${input} font-mono-num`} dir="ltr" value={snd.user} onChange={(e) => setSnd({ ...snd, user: e.target.value })} />
          </label>
          <label className="sm:col-span-2">
            <span className="block mb-1 text-[11px] text-slate-400">{L('نام نمایشی برای گیرنده', 'Name recipients see')}</span>
            <input className={input} value={snd.label} onChange={(e) => setSnd({ ...snd, label: e.target.value })} maxLength={40} />
          </label>
          <label>
            <span className="block mb-1 text-[11px] text-slate-400">{L('ردیف در روز', 'Lines / day')}</span>
            <input className={`${input} font-mono-num`} dir="ltr" value={snd.maxPerDay} onChange={(e) => setSnd({ ...snd, maxPerDay: e.target.value })} />
          </label>
          <label>
            <span className="block mb-1 text-[11px] text-slate-400">{L('توکن', 'Asset')}</span>
            <input className={`${input} font-mono-num`} dir="ltr" value={snd.asset} onChange={(e) => setSnd({ ...snd, asset: e.target.value.toUpperCase() })} />
          </label>
          <label>
            <span className="block mb-1 text-[11px] text-slate-400">{L('سقف روزانه', 'Daily limit')}</span>
            <input className={`${input} font-mono-num`} dir="ltr" value={snd.dailyCap} onChange={(e) => setSnd({ ...snd, dailyCap: e.target.value })} />
          </label>
        </div>
        <button
          type="button"
          disabled={busy || !snd.user}
          onClick={() =>
            call(
              '/api/admin/payouts/senders',
              {
                user: snd.user,
                label: snd.label || undefined,
                maxPerDay: snd.maxPerDay,
                enabled: true,
                caps: snd.asset && snd.dailyCap ? [{ asset: snd.asset, dailyCap: snd.dailyCap }] : [],
              },
              L('ذخیره شد.', 'Saved.'),
            )
          }
          className={`${btn} bg-emerald-600 hover:bg-emerald-500`}
        >
          {L('ذخیره ارسال‌کننده', 'Save sender')}
        </button>

        {senders.length > 0 && (
          <div className="divide-y divide-slate-800 rounded-lg border border-slate-800 text-xs">
            {senders.map((s) => (
              <div key={s.uid} className="flex flex-wrap items-center gap-3 px-3 py-2">
                <span className="font-semibold text-white">{s.label}</span>
                <span className="font-mono-num text-slate-400">{s.accountNo ? `#${s.accountNo}` : s.uid}</span>
                <span className="text-slate-400">
                  {s.maxPerDay} {L('ردیف/روز', 'lines/day')} · {s.caps.map((c) => `${whole(c.dailyCap, c.decimals)} ${c.asset}`).join(' · ') || L('بدون سقف توکن', 'no asset limit set')}
                </span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => call('/api/admin/payouts/senders', { user: s.uid, enabled: !s.enabled }, L('ذخیره شد.', 'Saved.'))}
                  className={`ms-auto ${btn} ${s.enabled ? 'bg-slate-700 hover:bg-slate-600' : 'bg-emerald-700 hover:bg-emerald-600'}`}
                >
                  {s.enabled ? L('توقف', 'Pause') : L('فعال‌سازی', 'Enable')}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
