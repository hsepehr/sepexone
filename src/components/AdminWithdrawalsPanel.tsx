import React, { useCallback, useEffect, useState } from 'react';
import { authedGet, authedPost } from '../firebase';
import { formatUnits } from '../lib/units';
import { useConsole, usePager } from './admin/ui';

interface Row {
  id: string;
  uid: string;
  asset: string;
  network?: 'TON' | 'BSC' | 'FUTURES';
  amount: string;
  netAmount: string;
  toAddress: string;
  toVerified: boolean;
  status: string;
  error: string | null;
  createdAt: string;
  decimals: number;
  /** no withdrawal of this account was approved by an admin and paid yet */
  first?: boolean;
  kycVerified?: boolean;
  /** an admin closed this account's sends, or its authenticator was just reset */
  blocked?: boolean;
}

type Status = 'review' | 'failed' | 'pending_delay' | 'approved' | 'signing';

/** Admin queue for withdrawals that need a human: large amounts (review) and signer failures. */
export function AdminWithdrawalsPanel({ fa }: { fa: boolean }) {
  const [status, setStatus] = useState<Status>('review');
  const [rows, setRows] = useState<Row[]>([]);
  const [msg, setMsg] = useState('');
  const nav = useConsole();
  const { rows: shown, pager } = usePager(rows, 15);

  const load = useCallback(async () => {
    const r = await authedGet<{ withdrawals: Row[] }>(`/api/admin/withdrawals?status=${status}`);
    if (r.ok) setRows(r.data.withdrawals || []);
    else setMsg(r.data.error || 'Could not load');
  }, [status]);

  useEffect(() => {
    void load();
  }, [load]);

  const decide = async (id: string, action: 'approve' | 'reject' | 'mark_paid') => {
    let txHash: string | undefined;
    if (action === 'mark_paid') {
      txHash = window.prompt(fa ? 'هش تراکنش پرداخت دستی' : 'Manual payout tx hash') || undefined;
      if (!txHash) return;
    }
    const note = action === 'reject' ? window.prompt(fa ? 'دلیل رد' : 'Reason') || '' : '';
    const r = await authedPost(`/api/admin/withdrawals/${encodeURIComponent(id)}/decision`, { action, note, txHash });
    setMsg(r.ok ? (fa ? 'ثبت شد.' : 'Saved.') : r.data.error || 'Failed');
    void load();
  };

  return (
    <section className="p-5 bg-[#111827] border border-slate-800 rounded-xl space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-white">{fa ? 'صف برداشت‌ها (ادمین)' : 'Withdrawal queue (admin)'}</h2>
        <select value={status} onChange={(e) => setStatus(e.target.value as typeof status)} className="px-2 py-1 bg-slate-900 border border-slate-700 rounded text-xs text-white">
          <option value="review">{fa ? 'نیاز به تأیید' : 'Needs approval'}</option>
          <option value="failed">{fa ? 'خطای پرداخت' : 'Failed payouts'}</option>
          <option value="pending_delay">{fa ? 'در تأخیر ۲۴ ساعته' : 'In 24h delay'}</option>
          <option value="approved">{fa ? 'در صف پرداخت خودکار' : 'Queued for payout'}</option>
          <option value="signing">{fa ? 'در حال پرداخت' : 'Paying now'}</option>
        </select>
      </div>
      {status === 'failed' && (
        <p className="text-[11px] text-amber-300">
          {fa
            ? 'قبل از «تأیید دوباره»، کیف پول گرم را در tonviewer بررسی کنید که پرداخت انجام نشده باشد؛ وگرنه «پرداخت‌شده» بزنید.'
            : 'Before "Approve again", check the hot wallet on tonviewer that the payout did NOT happen; otherwise use "Mark paid".'}
        </p>
      )}
      {msg && <p className="text-xs text-slate-300">{msg}</p>}
      <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] text-xs">
        <tbody>
          {rows.length === 0 && (
            <tr>
              <td className="py-2 text-slate-500">{fa ? 'موردی نیست.' : 'Nothing here.'}</td>
            </tr>
          )}
          {shown.map((w) => (
            <tr key={w.id} className="border-t border-slate-800 text-slate-200">
              <td className="py-2 font-mono-num">
                <button type="button" onClick={() => nav?.search(w.id)} className="text-sky-300 cursor-pointer">{w.id}</button>
                <button type="button" onClick={() => nav?.openAccount({ user: w.uid })} className="block text-[11px] text-slate-500 hover:text-sky-300 cursor-pointer">
                  {fa ? 'دیدن حساب کاربر' : 'Open the account'}
                </button>
              </td>
              <td className="py-2">
                {w.asset}
                {w.first && <span className="ms-1 px-1 rounded bg-rose-500/20 text-rose-200 text-[10px]">{fa ? 'اولین برداشت' : 'first withdrawal'}</span>}
                {w.blocked && <span className="ms-1 px-1 rounded bg-rose-600 text-white text-[10px]">{fa ? 'حساب بسته' : 'account closed'}</span>}
                {w.kycVerified && <span className="ms-1 px-1 rounded bg-emerald-500/20 text-emerald-200 text-[10px]">{fa ? 'احراز شده' : 'KYC ok'}</span>}
                {w.network && w.network !== 'TON' && <span className="ms-1 px-1 rounded bg-amber-500/20 text-amber-200 text-[10px]">{w.network === 'FUTURES' ? (fa ? 'به فیوچرز' : 'to Futures') : w.network}</span>}
              </td>
              <td className="py-2 font-mono-num" title={fa ? 'خالص پس از کارمزد' : 'net after fee'}>
                {formatUnits(w.amount, w.decimals)}
                <span className="text-slate-500"> ({fa ? 'خالص' : 'net'} {formatUnits(w.netAmount, w.decimals)})</span>
              </td>
              <td className="py-2 font-mono-num">
                <a
                  href={w.network && w.network !== 'TON' ? `https://bscscan.com/address/${w.toAddress}` : `https://tonviewer.com/${w.toAddress}`}
                  target="_blank"
                  rel="noreferrer"
                  className="hover:text-sky-300"
                  dir="ltr"
                >
                  {w.toAddress.slice(0, 8)}…
                </a>{' '}
                {w.toVerified ? '✓' : ''}
              </td>
              <td className="py-2 text-rose-300">{w.error || ''}</td>
              <td className="py-2 text-end space-x-2 whitespace-nowrap">
                {['review', 'failed', 'pending_delay'].includes(w.status) && (
                  <button type="button" onClick={() => decide(w.id, 'approve')} className="text-brand-300 cursor-pointer">{fa ? 'تأیید' : 'Approve'}</button>
                )}
                {w.status !== 'signing' && (
                  <button type="button" onClick={() => decide(w.id, 'reject')} className="text-rose-300 cursor-pointer">{fa ? 'رد و بازگشت' : 'Reject & refund'}</button>
                )}
                {w.status === 'failed' && (
                  <button type="button" onClick={() => decide(w.id, 'mark_paid')} className="text-sky-300 cursor-pointer">{fa ? 'پرداخت‌شده' : 'Mark paid'}</button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      {pager}
    </section>
  );
}
