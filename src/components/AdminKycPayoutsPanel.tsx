import React, { useCallback, useEffect, useState } from 'react';
import { authedGet, authedPost } from '../firebase';
import { authedImage } from '../p2p/lib';
import { AdminKycEditor, AdminKycWithdraw, fieldLabel } from './kyc/AdminKycEditor';
import { usePager } from './admin/ui';
import { countryLabel, idTypeLabel, type FileKind } from './kyc/kycApi';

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
  idExpiry: string | null;
  birthDate: string | null;
  residenceCountry: string | null;
  address: string | null;
  phone: string | null;
  email: string | null;
  emailVerified: boolean;
  nationality: string | null;
  contact: string | null;
  userNote: string | null;
  verifiedUntil: string | null;
  submittedVia: 'web' | 'telegram' | null;
  files: Array<{ id: string; kind: FileKind; mime: string; size: number; code: string | null; previous: boolean; byAdmin: boolean; replaced: boolean }>;
  edits: Array<{ field: string; from: string | null; to: string | null; by: string; reason: string; at: string }>;
  verifiedAt: string | null;
  /** An admin took the verification back and nothing new was sent yet. */
  revoked: boolean;
  deletions: Array<{ kind: FileKind; reason: string; at: string }>;
  sameId: string[];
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

interface BotStatus {
  configured: boolean;
  username: string | null;
  connected: boolean;
  oldDomain: boolean;
  otherHost: string | null;
  lastError: string | null;
}

/** The documents of one request. They are loaded only when the admin asks, and every view is recorded on the server. */
function Documents({ record, fa, busy: saving, onDelete }: { record: KycRecord; fa: boolean; busy: boolean; onDelete: (fileId: string, reason: string) => void }) {
  const L = (f: string, e: string) => (fa ? f : e);
  const [urls, setUrls] = useState<Record<string, string> | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [removing, setRemoving] = useState<{ id: string; reason: string } | null>(null);
  useEffect(() => () => void (urls && Object.values(urls).forEach((u) => URL.revokeObjectURL(u))), [urls]);

  if (!record.files.length) return record.status === 'submitted' ? <p className="text-amber-300">{L('بدون مدرک فرستاده شده (نسخه قدیمی). رد کنید تا دوباره بفرستد.', 'Sent without documents (old version). Reject it so the user sends it again.')}</p> : null;
  const open = async () => {
    setBusy(true);
    setErr('');
    try {
      const list = await Promise.all(record.files.map(async (f) => [f.id, await authedImage(`/api/admin/kyc/files/${f.id}`)] as const));
      setUrls(Object.fromEntries(list));
    } catch {
      setErr(L('مدارک باز نشد.', 'The documents could not be opened.'));
    } finally {
      setBusy(false);
    }
  };
  if (!urls)
    return (
      <div className="flex items-center gap-3">
        <button type="button" disabled={busy} onClick={() => void open()} className={`${btn} bg-sky-700 hover:bg-sky-600`}>
          {busy ? L('در حال باز کردن…', 'Opening…') : L(`دیدن مدارک (${record.files.length.toLocaleString('fa')})`, `View documents (${record.files.length})`)}
        </button>
        {err && <span className="text-rose-300">{err}</span>}
      </div>
    );
  return (
    <div className="space-y-2">
      <div className="grid gap-2 sm:grid-cols-3">
        {record.files.map((f) => (
          <figure key={f.id} className="overflow-hidden rounded-lg border border-slate-700 bg-black">
            {f.kind === 'selfie' ? (
              <video src={urls[f.id]} controls playsInline className="h-56 w-full object-contain" />
            ) : (
              <a href={urls[f.id]} target="_blank" rel="noreferrer">
                <img src={urls[f.id]} alt={fieldLabel(f.kind, fa)} className="h-56 w-full object-contain" />
              </a>
            )}
            <figcaption className="bg-slate-900 px-2 py-1.5 text-slate-300">
              {fieldLabel(f.kind, fa)}
              {f.previous && <span className="text-slate-500"> · {L('از تأیید فعلی', 'from the current verification')}</span>}
              {f.byAdmin && <span className="ms-1.5 rounded-full bg-amber-500/20 px-2 py-0.5 text-[11px] font-semibold text-amber-200">{L('ادمین اضافه کرد', 'Added by admin')}</span>}
              {f.replaced && <span className="text-slate-500"> · {L('فایل قبلی کاربر', 'the user’s earlier file')}</span>}
              {f.code && (
                <>
                  {' · '}
                  {L('باید بگوید: ', 'must say: ')}
                  <bdi className="font-mono-num font-bold text-white">{f.code}</bdi>
                </>
              )}
              {(record.status !== 'submitted' || f.previous) && removing?.id !== f.id && (
                <button type="button" onClick={() => setRemoving({ id: f.id, reason: '' })} className="float-end text-rose-300 hover:text-rose-200 cursor-pointer">
                  {L('حذف', 'Delete')}
                </button>
              )}
              {removing?.id === f.id && (
                <div className="mt-2 space-y-2">
                  <input autoFocus className={input} maxLength={300} placeholder={L('دلیل حذف (ثبت می‌شود)', 'Reason (it is recorded)')} value={removing.reason} onChange={(e) => setRemoving({ ...removing, reason: e.target.value })} />
                  <div className="flex gap-2">
                    <button type="button" disabled={saving || !removing.reason.trim()} onClick={() => onDelete(f.id, removing.reason)} className={`${btn} bg-rose-700 hover:bg-rose-600`}>
                      {L('حذف برای همیشه', 'Delete for good')}
                    </button>
                    <button type="button" onClick={() => setRemoving(null)} className={`${btn} bg-slate-700 hover:bg-slate-600`}>
                      {L('انصراف', 'Cancel')}
                    </button>
                  </div>
                </div>
              )}
            </figcaption>
          </figure>
        ))}
      </div>
      <button type="button" onClick={() => setUrls(null)} className="text-slate-400 hover:text-white cursor-pointer">{L('بستن مدارک', 'Close documents')}</button>
    </div>
  );
}

/** Admin: optional KYC (queue, ask a user to verify) and project payout senders. */
/** part "kyc": identity checks. part "senders": projects that pay their users without fees. */
export function AdminKycPayoutsPanel({ fa, part }: { fa: boolean; part: 'kyc' | 'senders' }) {
  const L = (f: string, e: string) => (fa ? f : e);
  const [filter, setFilter] = useState('');
  const [records, setRecords] = useState<KycRecord[]>([]);
  const [senders, setSenders] = useState<Sender[]>([]);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [req, setReq] = useState({ user: '', reason: '' });
  const [snd, setSnd] = useState({ user: '', label: '', maxPerDay: '1000', asset: 'USDT', dailyCap: '' });
  const [until, setUntil] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const [withdrawing, setWithdrawing] = useState<string | null>(null);
  const [resend, setResend] = useState<Record<string, FileKind[]>>({});

  const [bot, setBot] = useState<BotStatus | null>(null);
  useEffect(() => {
    if (part !== 'kyc') return;
    authedGet<{ bot: BotStatus }>('/api/admin/kyc/bot')
      .then((r) => r.ok && setBot(r.data.bot))
      .catch(() => {});
  }, [part]);
  const connectBot = async () => {
    setBusy(true);
    setMsg('');
    try {
      const r = await authedPost<{ bot: BotStatus }>('/api/admin/kyc/bot', {});
      if (!r.ok) throw new Error(r.data.error || 'Failed');
      setBot(r.data.bot);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const load = useCallback(async () => {
    const [k, s] = await Promise.all([
      part !== 'kyc' ? null : authedGet<{ records: KycRecord[] }>(`/api/admin/kyc${filter ? `?filter=${filter}` : ''}`).catch(() => null),
      part !== 'senders' ? null : authedGet<{ senders: Sender[] }>('/api/admin/payouts/senders').catch(() => null),
    ]);
    if (k?.ok) setRecords(k.data.records);
    if (s?.ok) setSenders(s.data.senders);
  }, [filter, part]);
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

  const recordPage = usePager(records, 10);
  const senderPage = usePager(senders, 10);
  const message = msg && <div className="rounded-md border border-slate-700 bg-slate-900 p-2 text-xs text-slate-200">{msg}</div>;

  return (
    <section className="rounded-xl border border-slate-800 bg-[#111827] p-4 space-y-5">
      {part === 'kyc' && (
      <>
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

      {bot?.configured && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-800 bg-slate-900/60 p-3 text-xs text-slate-300">
          <span>
            {L('احراز هویت در تلگرام', 'Verification in Telegram')} <bdi>@{bot.username}</bdi>:{' '}
            {bot.connected ? (
              <span className="text-emerald-300">{L('روشن', 'on')}</span>
            ) : bot.otherHost ? (
              <span className="text-amber-300">
                {L('پیام‌های این ربات به جای دیگری می‌رود: ', 'this bot already sends its messages to ')}
                <bdi>{bot.otherHost}</bdi>
              </span>
            ) : (
              <span className="text-amber-300">{L('خاموش', 'off')}</span>
            )}
            {bot.lastError && <span className="ms-2 text-rose-300">{bot.lastError}</span>}
          </span>
          {(bot.oldDomain || (!bot.connected && !bot.otherHost)) && (
            <button type="button" disabled={busy} onClick={() => void connectBot()} className={`ms-auto ${btn} bg-sky-700 hover:bg-sky-600`}>
              {bot.oldDomain ? L('انتقال به دامنه تازه', 'Move to the new domain') : L('روشن کردن', 'Turn on')}
            </button>
          )}
        </div>
      )}

      <div className="flex items-center gap-2">
        <select className={`${input} w-auto`} value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option value="">{L('نیاز به اقدام', 'Needs action')}</option>
          <option value="submitted">{L('ارسال‌شده', 'Submitted')}</option>
          <option value="required">{L('درخواست‌شده', 'Asked to verify')}</option>
          <option value="verified">{L('تأییدشده', 'Verified')}</option>
          <option value="expired">{L('ختم‌شده', 'Expired')}</option>
          <option value="rejected">{L('ردشده', 'Rejected')}</option>
          <option value="revoked">{L('لغوشده', 'Withdrawn')}</option>
        </select>
      </div>

      {message}

      {records.length === 0 ? (
        <p className="text-xs text-slate-500">{L('موردی نیست.', 'Nothing here.')}</p>
      ) : (
        <div className="space-y-2">
          {recordPage.rows.map((r) => (
            <div key={r.uid} className="rounded-lg border border-slate-800 bg-slate-900/40 p-3 text-xs space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono-num text-slate-300">{r.accountNo ? `#${r.accountNo}` : r.uid}</span>
                <span className="rounded-full bg-slate-800 px-2 py-0.5 text-slate-300">
                  {fa ? { none: 'ارسال نکرده', submitted: 'ارسال‌شده', verified: 'تأییدشده', rejected: 'ردشده' }[r.status] : r.status}
                </span>
                {r.required && r.status !== 'verified' && <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-amber-300">{L('برداشت متوقف', 'Sending paused')}</span>}
                {r.revoked && <span className="rounded-full bg-rose-500/15 px-2 py-0.5 text-rose-300">{L('تأیید لغو شد', 'Withdrawn')}</span>}
                {r.requiredReason && <span className="text-slate-400">{r.requiredReason}</span>}
              </div>
              {r.fullName && (
                <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-slate-200 sm:grid-cols-4">
                  {(
                    [
                      [L('نام', 'Name'), r.fullName],
                      [L('مدرک', 'Document'), `${idTypeLabel(r.idType, fa)} · ${countryLabel(r.country, fa)}`],
                      [L('شماره', 'Number'), r.idNumber],
                      [L('ختم اعتبار', 'Expires'), r.idExpiry],
                      [L('تاریخ تولد', 'Born'), r.birthDate],
                      [L('موبایل', 'Mobile'), r.phone || r.contact],
                      [L('ایمیل', 'Email'), r.email && `${r.email}${r.emailVerified ? ' ✓' : ''}`],
                      [L('تابعیت', 'Nationality'), countryLabel(r.nationality, fa)],
                      [L('آدرس', 'Address'), r.address && `${r.address}, ${countryLabel(r.residenceCountry, fa)}`],
                      [L('تأیید معتبر تا', 'Verified until'), r.verifiedUntil],
                      [L('فرستاده از', 'Sent from'), r.submittedVia === 'telegram' ? L('تلگرام', 'Telegram') : r.submittedVia ? L('وب', 'Web') : null],
                    ] as Array<[string, string | null]>
                  ).map(([label, value]) =>
                    value ? (
                      <div key={label} className="min-w-0">
                        <dt className="text-[11px] text-slate-500">{label}</dt>
                        <dd className="break-words">
                          <bdi>{value}</bdi>
                        </dd>
                      </div>
                    ) : null,
                  )}
                </dl>
              )}
              {r.userNote && (
                <p className="rounded-md bg-slate-800/60 p-2 text-slate-200">
                  <span className="text-slate-400">{L('یادداشت کاربر: ', 'User’s note: ')}</span>
                  <bdi>{r.userNote}</bdi>
                </p>
              )}
              {r.sameId.length > 0 && (
                <p className="rounded-md border border-rose-500/30 bg-rose-500/10 p-2 text-rose-200">
                  {L('همین شماره مدرک در حساب دیگر هم هست: ', 'The same document number is on another account: ')}
                  <bdi className="font-mono-num">{r.sameId.join(', ')}</bdi>
                </p>
              )}
              <Documents key={r.files.map((f) => f.id).join()} record={r} fa={fa} busy={busy} onDelete={(id, reason) => void call(`/api/admin/kyc/files/${id}/delete`, { reason }, L('مدرک حذف شد.', 'Document deleted.'))} />
              {r.deletions.length > 0 && (
                <ul className="space-y-0.5 text-[11px] text-slate-500">
                  {r.deletions.map((d) => (
                    <li key={d.at + d.kind}>
                      {L('حذف شد: ', 'Deleted: ')}
                      {fieldLabel(d.kind, fa)} · {new Date(d.at).toLocaleDateString(fa ? 'fa-IR-u-ca-gregory' : 'en-GB')} · <bdi>{d.reason}</bdi>
                    </li>
                  ))}
                </ul>
              )}
              {r.edits.length > 0 && (
                <details className="text-[11px] text-slate-400">
                  <summary className="cursor-pointer text-amber-200">{L(`اصلاح‌های ادمین (${r.edits.length.toLocaleString('fa')})`, `Admin corrections (${r.edits.length})`)}</summary>
                  <ul className="mt-1 space-y-1">
                    {r.edits.map((e) => (
                      <li key={e.at + e.field}>
                        {new Date(e.at).toLocaleString(fa ? 'fa-IR-u-ca-gregory' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' })} · {fieldLabel(e.field, fa)}
                        {(e.from !== null || e.to !== null) && (
                          <>
                            : <bdi className="line-through">{e.from || '-'}</bdi> {L('به', 'to')} <bdi className="text-slate-200">{e.to || '-'}</bdi>
                          </>
                        )}{' '}
                        · <bdi>{e.reason}</bdi> · <bdi className="font-mono-num">{e.by.slice(0, 8)}</bdi>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {editing === r.uid && r.status !== 'none' && (
                <AdminKycEditor
                  uid={r.uid}
                  fa={fa}
                  details={r}
                  onClose={() => setEditing(null)}
                  onSaved={async (m) => {
                    setMsg(m);
                    await load();
                  }}
                />
              )}
              {withdrawing === r.uid && (
                <AdminKycWithdraw
                  canRevoke={r.status === 'verified' || Boolean(r.verifiedAt)}
                  busy={busy}
                  fa={fa}
                  onClose={() => setWithdrawing(null)}
                  onSend={(mode, reason, block) =>
                    void call('/api/admin/kyc/withdraw', { uid: r.uid, mode, reason, block }, mode === 'revoke' ? L('تأیید لغو شد.', 'Verification withdrawn.') : L('فورم برای ثبت نو باز شد.', 'The form is open for a new request.')).then(() => setWithdrawing(null))
                  }
                />
              )}
              {r.status === 'submitted' && r.files.some((f) => !f.previous) && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-slate-300">
                  <span className="text-slate-400">{L('اگر رد می‌کنید، فقط این‌ها دوباره فرستاده شود:', 'If you reject, ask only for these again:')}</span>
                  {r.files.filter((f) => !f.previous && !f.replaced).map(({ kind }) => {
                    const chosen = resend[r.uid] || [];
                    return (
                      <label key={kind} className="flex items-center gap-1.5 cursor-pointer">
                        <input type="checkbox" checked={chosen.includes(kind)} onChange={(e) => setResend({ ...resend, [r.uid]: e.target.checked ? [...chosen, kind] : chosen.filter((x) => x !== kind) })} />
                        {fieldLabel(kind, fa)}
                      </label>
                    );
                  })}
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
                    <label className="flex items-center gap-2 whitespace-nowrap text-slate-400">
                      {L('معتبر تا', 'Valid until')}
                      <input type="date" dir="ltr" className={`${input} w-36 [color-scheme:dark]`} max={r.idExpiry || undefined} value={until[r.uid] ?? r.idExpiry ?? ''} onChange={(e) => setUntil({ ...until, [r.uid]: e.target.value })} />
                    </label>
                    <button type="button" disabled={busy} onClick={() => call('/api/admin/kyc/review', { uid: r.uid, decision: 'verified', note: notes[r.uid] || null, validUntil: until[r.uid] || null }, L('تأیید شد.', 'Verified.'))} className={`${btn} bg-emerald-600 hover:bg-emerald-500`}>
                      {L('تأیید', 'Verify')}
                    </button>
                    <button type="button" disabled={busy || !notes[r.uid]} onClick={() => call('/api/admin/kyc/review', { uid: r.uid, decision: 'rejected', note: notes[r.uid], resend: resend[r.uid] || [] }, L('رد شد.', 'Rejected.')).then(() => setResend((x) => ({ ...x, [r.uid]: [] })))} className={`${btn} bg-rose-700 hover:bg-rose-600`}>
                      {L('رد', 'Reject')}
                    </button>
                  </>
                )}
                {r.status !== 'none' && editing !== r.uid && (
                  <button type="button" disabled={busy} onClick={() => setEditing(r.uid)} className={`${btn} bg-sky-700 hover:bg-sky-600`}>
                    {L('اصلاح عکس یا مشخصات', 'Correct photo or details')}
                  </button>
                )}
                {(r.status === 'verified' || r.status === 'rejected' || r.verifiedAt) && withdrawing !== r.uid && (
                  <button type="button" disabled={busy} onClick={() => setWithdrawing(r.uid)} className={`${btn} bg-rose-700 hover:bg-rose-600`}>
                    {r.status === 'verified' || r.verifiedAt ? L('لغو تأیید یا ثبت از نو', 'Withdraw or start over') : L('ثبت از نو', 'Start over')}
                  </button>
                )}
                {r.required && (
                  <button type="button" disabled={busy} onClick={() => call('/api/admin/kyc/require', { user: r.uid, required: false }, L('درخواست برداشته شد.', 'Request lifted.'))} className={`${btn} bg-slate-700 hover:bg-slate-600`}>
                    {L('برداشتن درخواست', 'Lift request')}
                  </button>
                )}
              </div>
            </div>
          ))}
          {recordPage.pager}
        </div>
      )}
      </>
      )}

      {part === 'senders' && (
      <div className="space-y-3">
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
            {senderPage.rows.map((s) => (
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
            {senderPage.pager}
          </div>
        )}
        {message}
      </div>
      )}
    </section>
  );
}
