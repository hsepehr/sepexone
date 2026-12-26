import React, { useEffect, useState } from 'react';
import { authedGet, authedPost } from '../firebase';
import { Avatar } from './account/AccountBits';

interface AdminProfile {
  uid: string;
  name: string;
  photoUrl: string;
  signInName: string;
  email: string;
  legalName: string;
  kycStatus: string;
}

/** Admin: find a user, correct the nickname or remove the photo. Every change is recorded with the admin and reason. */
export function AdminProfilePanel({ fa, user = '' }: { fa: boolean; user?: string }) {
  const L = (f: string, e: string) => (fa ? f : e);
  const [who, setWho] = useState(user);
  const [found, setFound] = useState<AdminProfile | null>(null);
  const [name, setName] = useState('');
  const [reason, setReason] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const show = (p: AdminProfile | null) => {
    setFound(p);
    setName(p?.name || '');
  };
  const run = async (call: () => Promise<{ ok: boolean; data: { profile?: AdminProfile; error?: string } }>, done: string) => {
    setBusy(true);
    setMsg('');
    try {
      const r = await call();
      if (r.ok && r.data.profile) {
        show(r.data.profile);
        setMsg(done);
        return true;
      }
      setMsg(r.data.error || L('انجام نشد', 'Failed'));
    } catch (err) {
      setMsg(err instanceof Error ? err.message : L('انجام نشد', 'Failed'));
    } finally {
      setBusy(false);
    }
    return false;
  };
  // opened from an account: show it at once
  useEffect(() => {
    if (user) void run(() => authedGet(`/api/admin/profile?user=${encodeURIComponent(user)}`), '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);
  const save = async (change: { name?: string; removePhoto?: boolean }) => {
    if (await run(() => authedPost('/api/admin/profile', { uid: found?.uid, reason, ...change }), L('ذخیره شد.', 'Saved.'))) setReason('');
  };

  const input = 'w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white';
  const button = 'px-3 py-2 rounded-lg text-xs text-white cursor-pointer disabled:opacity-50';
  return (
    <section className="p-5 bg-[#111827] border border-slate-800 rounded-xl space-y-4">
      <h2 className="text-sm font-semibold text-white">{L('نیک‌نیم و عکس کاربران (ادمین)', 'User nickname and photo (admin)')}</h2>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          show(null);
          void run(() => authedGet(`/api/admin/profile?user=${encodeURIComponent(who.trim())}`), '');
        }}
      >
        <input
          value={who}
          onChange={(e) => setWho(e.target.value)}
          aria-label={L('کاربر', 'User')}
          placeholder={L('شماره حساب، ایمیل، آیدی تلگرام یا UID', 'Account number, email, Telegram id or UID')}
          className={input}
        />
        <button type="submit" disabled={busy || !who.trim()} className={`${button} bg-slate-700 hover:bg-slate-600 shrink-0`}>
          {L('پیدا کردن', 'Find')}
        </button>
      </form>

      {found && (
        <div className="space-y-3 p-4 rounded-xl bg-slate-950/50 border border-slate-800">
          <div className="flex items-center gap-3">
            <Avatar name={found.name || found.signInName} src={found.photoUrl} size={48} />
            <div className="min-w-0 text-xs text-slate-400 space-y-0.5">
              <div className="text-sm text-white truncate">{found.name || found.signInName}</div>
              <div>
                {L('نام حساب گوگل یا تلگرام', 'Google or Telegram name')}: <span className="text-slate-200">{found.signInName || '—'}</span>
              </div>
              <div>
                {L('نام قانونی (KYC)', 'Legal name (KYC)')}: <span className="text-slate-200">{found.legalName || '—'}</span>
              </div>
              <div dir="ltr" className="truncate text-start">
                {found.email || found.uid}
              </div>
            </div>
          </div>
          <div className="grid sm:grid-cols-2 gap-2">
            <label className="space-y-1 text-[11px] text-slate-400">
              {L('نیک‌نیم', 'Nickname')}
              <input value={name} onChange={(e) => setName(e.target.value)} dir="auto" className={input} />
            </label>
            <label className="space-y-1 text-[11px] text-slate-400">
              {L('دلیل (اختیاری)', 'Reason (optional)')}
              <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} dir="auto" className={input} />
            </label>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy || !name.trim() || name.trim() === found.name} onClick={() => void save({ name })} className={`${button} bg-emerald-600 hover:bg-emerald-500`}>
              {L('ذخیره نام', 'Save name')}
            </button>
            {found.photoUrl && (
              <button type="button" disabled={busy} onClick={() => void save({ removePhoto: true })} className={`${button} bg-rose-900/70 hover:bg-rose-800`}>
                {L('حذف عکس', 'Remove photo')}
              </button>
            )}
          </div>
        </div>
      )}
      {msg && <p className="text-xs text-slate-300">{msg}</p>}
    </section>
  );
}
