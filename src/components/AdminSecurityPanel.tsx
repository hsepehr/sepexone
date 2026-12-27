import React, { useCallback, useEffect, useState } from 'react';
import { authedGet, authedPost } from '../firebase';
import { usePager } from './admin/ui';

interface Account {
  uid: string;
  accountNo: string | null;
  blocked: boolean;
  reason: string | null;
  holdUntil: string | null;
  totpSince: string | null;
  pinSince: string | null;
  telegram: boolean;
  openWithdrawals: number;
  events: Array<{ action: string; actor: string; note: string | null; at: string }>;
}
interface BlockedRow {
  uid: string;
  accountNo: string | null;
  reason: string;
  at: string;
}

/** Admin: close or open withdrawals and sends of one account, remove a lost authenticator or a forgotten PIN, set the USD limit. */
export function AdminSecurityPanel({ fa, user = '' }: { fa: boolean; user?: string }) {
  const L = (f: string, e: string) => (fa ? f : e);
  const [who, setWho] = useState(user);
  const [account, setAccount] = useState<Account | null>(null);
  const [blocked, setBlocked] = useState<BlockedRow[]>([]);
  const [limitUsd, setLimitUsd] = useState<number | null | undefined>(undefined);
  const [reason, setReason] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const loadList = useCallback(async () => {
    const r = await authedGet<{ blocked: BlockedRow[]; limitUsd: number | null }>('/api/admin/security').catch(() => null);
    if (!r?.ok) return;
    setBlocked(r.data.blocked);
    setLimitUsd(r.data.limitUsd);
  }, []);
  useEffect(() => {
    void loadList();
  }, [loadList]);

  const run = async (call: () => Promise<{ ok: boolean; data: { account?: Account; recalled?: number; error?: string } }>, done: (d: { recalled?: number }) => string) => {
    setBusy(true);
    setMsg('');
    try {
      const r = await call();
      if (!r.ok || !r.data.account) return setMsg(r.data.error || L('انجام نشد', 'Failed'));
      setAccount(r.data.account);
      setReason('');
      setMsg(done(r.data));
    } catch (err) {
      setMsg(err instanceof Error ? err.message : L('انجام نشد', 'Failed'));
    } finally {
      setBusy(false);
    }
  };
  const find = (user: string) => {
    setAccount(null);
    return run(() => authedGet(`/api/admin/security?user=${encodeURIComponent(user)}`), () => '');
  };
  // opened from an account: show it at once
  useEffect(() => {
    if (user) void find(user);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);
  const closedPage = usePager(blocked, 10);
  const block = async (on: boolean) => {
    await run(
      () => authedPost('/api/admin/security/block', { uid: account?.uid, blocked: on, reason }),
      (d) =>
        on
          ? L('برداشت و ارسال این حساب بسته شد.', 'Withdrawals and sends of this account are closed.') +
            (d.recalled ? L(` ${d.recalled} پرداخت از صف خودکار به «نیاز به تأیید» برگشت.`, ` ${d.recalled} queued payout(s) went back to "Needs approval".`) : '')
          : L('برداشت و ارسال این حساب باز شد.', 'Withdrawals and sends of this account are open.'),
    );
    void loadList();
  };
  const reset = () => {
    const q = L(
      'Google Authenticator این حساب برداشته شود؟ اول مطمئن شوید که خود صاحب حساب درخواست کرده است (ویدیو یا مدرک KYC). برداشت و ارسال ۲۴ ساعت بسته می‌ماند.',
      'Remove the authenticator of this account? First make sure the owner asked for it (video or KYC document). Withdrawals and sends stay closed for 24 hours.',
    );
    if (window.confirm(q)) void run(() => authedPost('/api/admin/security/reset-totp', { uid: account?.uid, reason }), () => L('برداشته شد. برداشت و ارسال ۲۴ ساعت بسته است.', 'Removed. Withdrawals and sends are closed for 24 hours.'));
  };
  const resetPin = () => {
    const q = L(
      'پین این حساب برداشته شود؟ اول مطمئن شوید که خود صاحب حساب درخواست کرده است (ویدیو یا مدرک KYC). برداشت و ارسال ۲۴ ساعت بسته می‌ماند و بعد کاربر پین تازه می‌سازد.',
      'Remove the PIN of this account? First make sure the owner asked for it (video or KYC document). Withdrawals and sends stay closed for 24 hours, then the user chooses a new PIN.',
    );
    if (window.confirm(q)) void run(() => authedPost('/api/admin/security/reset-pin', { uid: account?.uid, reason }), () => L('پین برداشته شد. برداشت و ارسال ۲۴ ساعت بسته است.', 'PIN removed. Withdrawals and sends are closed for 24 hours.'));
  };
  const editLimit = async () => {
    const v = window.prompt(
      L('کد Google Authenticator یا تأیید تلگرام برای ارسال بیش از چند دلار در ۲۴ ساعت؟ (0 = همیشه، خالی = خاموش)', 'Authenticator code or Telegram confirmation above how many dollars in 24 hours? (0 = always, empty = off)'),
      limitUsd === null || limitUsd === undefined ? '' : String(limitUsd),
    );
    if (v === null) return;
    const n = v.trim() === '' ? null : Number(v.trim().replace(/,/g, ''));
    if (n !== null && !Number.isFinite(n)) return setMsg(L('عدد درست نیست.', 'Not a number.'));
    const r = await authedPost<{ limitUsd: number | null }>('/api/admin/security/limit', { limitUsd: n });
    if (r.ok) setLimitUsd(r.data.limitUsd);
    setMsg(r.ok ? L('ذخیره شد.', 'Saved.') : r.data.error || L('انجام نشد', 'Failed'));
  };

  const when = (iso: string) => new Date(iso).toLocaleString(fa ? 'fa-IR' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' });
  const events: Record<string, string> = {
    blocked: L('بسته شد', 'closed'),
    unblocked: L('باز شد', 'opened'),
    hold: L('توقف موقت', 'on hold'),
    totp_on: L('Authenticator روشن شد', 'authenticator on'),
    totp_off: L('Authenticator خاموش شد', 'authenticator off'),
    totp_reset: L('Authenticator توسط ادمین برداشته شد', 'authenticator removed by admin'),
    pin_on: L('پین ساخته شد', 'PIN created'),
    pin_changed: L('پین عوض شد', 'PIN changed'),
    pin_reset: L('پین فراموش‌شده عوض شد', 'forgotten PIN replaced'),
    pin_removed: L('پین توسط ادمین برداشته شد', 'PIN removed by admin'),
    backup_codes: L('کدهای پشتیبان تازه', 'new backup codes'),
  };
  const input = 'w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white';
  const button = 'px-3 py-2 rounded-lg text-xs font-semibold text-white cursor-pointer disabled:opacity-50';
  const closed = Boolean(account && (account.blocked || account.holdUntil));

  return (
    <section className="p-5 bg-[#111827] border border-slate-800 rounded-xl space-y-4">
      <h2 className="text-sm font-semibold text-white">{L('امنیت حساب‌ها: بستن و باز کردن برداشت (ادمین)', 'Account security: close or open withdrawals (admin)')}</h2>
      {limitUsd !== undefined && (
        <p className="text-xs text-slate-300">
          {L('پین برای هر برداشت، ترانسفر و فروش P2P لازم است. علاوه بر آن، کد Google Authenticator یا تأیید تلگرام: ', 'Every withdrawal, transfer and P2P sale needs the PIN. On top of it, an authenticator code or Telegram confirmation: ')}
          <span className={limitUsd === null ? 'text-rose-300' : 'text-emerald-300'}>
            {limitUsd === null
              ? L('خاموش', 'off')
              : limitUsd === 0
                ? L('برای هر برداشت، ارسال و فروش P2P', 'for every withdrawal, send and P2P sale')
                : L(`برای بیش از ${limitUsd} دلار در ۲۴ ساعت`, `above $${limitUsd} in 24 hours`)}
          </span>{' '}
          <button type="button" onClick={() => void editLimit()} className="text-sky-300 cursor-pointer">
            {L('تغییر', 'Change')}
          </button>
        </p>
      )}
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void find(who.trim());
        }}
      >
        <input value={who} onChange={(e) => setWho(e.target.value)} aria-label={L('کاربر', 'User')} placeholder={L('شماره حساب، ایمیل، آیدی تلگرام یا UID', 'Account number, email, Telegram id or UID')} className={input} />
        <button type="submit" disabled={busy || !who.trim()} className={`${button} bg-slate-700 hover:bg-slate-600 shrink-0`}>
          {L('پیدا کردن', 'Find')}
        </button>
      </form>

      {account && (
        <div className="space-y-3 p-4 rounded-xl bg-slate-950/50 border border-slate-800 text-xs text-slate-300">
          <div className="flex flex-wrap items-center gap-2">
            <span dir="ltr" className="font-mono-num text-sm text-white">
              {account.accountNo || account.uid}
            </span>
            <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${closed ? 'bg-rose-500/20 text-rose-200' : 'bg-emerald-500/15 text-emerald-300'}`}>
              {account.blocked ? L('برداشت و ارسال بسته', 'Withdrawals closed') : account.holdUntil ? L('توقف موقت', 'On hold') : L('برداشت و ارسال باز', 'Withdrawals open')}
            </span>
          </div>
          {account.reason && <p className="text-rose-200">{L('دلیل: ', 'Reason: ')}{account.reason}</p>}
          {account.holdUntil && <p className="text-amber-200">{L(`بسته تا ${when(account.holdUntil)}`, `Closed until ${when(account.holdUntil)}`)}</p>}
          <p>
            Google Authenticator: {account.totpSince ? L(`روشن از ${when(account.totpSince)}`, `on since ${when(account.totpSince)}`) : L('خاموش', 'off')}
            {' · '}
            {L('پین: ', 'PIN: ')}
            {account.pinSince ? L('دارد', 'set') : L('ندارد', 'not set')}
            {' · '}
            {L('تلگرام: ', 'Telegram: ')}
            {account.telegram ? L('وصل', 'linked') : L('وصل نیست', 'not linked')}
            {' · '}
            {L(`برداشت‌های باز: ${account.openWithdrawals}`, `open withdrawals: ${account.openWithdrawals}`)}
          </p>
          <label className="block space-y-1 text-[11px] text-slate-400">
            {L('دلیل (وقتی می‌بندید، کاربر آن را می‌بیند)', 'Reason (the user sees it when you close the account)')}
            <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} dir="auto" className={input} />
          </label>
          <div className="flex flex-wrap gap-2">
            {!account.blocked && (
              <button type="button" disabled={busy || reason.trim().length < 3} onClick={() => void block(true)} className={`${button} bg-rose-700 hover:bg-rose-600`}>
                {L('بستن برداشت و ارسال', 'Close withdrawals and sends')}
              </button>
            )}
            {closed && (
              <button type="button" disabled={busy || reason.trim().length < 3} onClick={() => void block(false)} className={`${button} bg-emerald-600 hover:bg-emerald-500`}>
                {L('باز کردن برداشت و ارسال', 'Open withdrawals and sends')}
              </button>
            )}
            {account.pinSince && (
              <button type="button" disabled={busy || reason.trim().length < 3} onClick={resetPin} className={`${button} bg-slate-700 hover:bg-slate-600`}>
                {L('برداشتن پین (فراموش شده)', 'Remove PIN (forgotten)')}
              </button>
            )}
            {account.totpSince && (
              <button type="button" disabled={busy || reason.trim().length < 3} onClick={reset} className={`${button} bg-slate-700 hover:bg-slate-600`}>
                {L('برداشتن Google Authenticator (گوشی گم شده)', 'Remove authenticator (lost phone)')}
              </button>
            )}
          </div>
          {account.events.length > 0 && (
            <ul className="space-y-1 border-t border-slate-800 pt-3 text-[11px] text-slate-400">
              {account.events.map((e, i) => (
                <li key={i}>
                  {when(e.at)} · <span className="text-slate-200">{events[e.action] || e.action}</span> · {e.actor === 'user' ? L('خود کاربر', 'the user') : <bdi>{e.actor.slice(0, 12)}</bdi>}
                  {e.note && <> · {e.note}</>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {msg && <p className="text-xs text-slate-300">{msg}</p>}

      {blocked.length > 0 && (
        <div className="text-xs">
          <h3 className="mb-1 font-semibold text-slate-200">{L('حساب‌های بسته', 'Closed accounts')}</h3>
          <ul className="divide-y divide-slate-800">
            {closedPage.rows.map((b) => (
              <li key={b.uid} className="flex items-center justify-between gap-3 py-2 text-slate-300">
                <span className="min-w-0 truncate">
                  <bdi className="font-mono-num text-white">{b.accountNo || b.uid}</bdi> · {b.reason}
                </span>
                <button type="button" disabled={busy} onClick={() => void find(b.uid)} className="shrink-0 text-sky-300 cursor-pointer">
                  {L('دیدن', 'Open')}
                </button>
              </li>
            ))}
          </ul>
          {closedPage.pager}
        </div>
      )}
    </section>
  );
}
