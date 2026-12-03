import React, { useCallback, useEffect, useState } from 'react';
import { Coins, RefreshCw } from 'lucide-react';
import { authedGet, authedPost } from '../firebase';

interface PoolInfo {
  asset: string;
  decimals: number;
  poolBalance: string;
  adminBalance: string;
  owedPaisa: number;
}

/**
 * Admin: the PAISA rewards pool that pays daily staking rewards into users' exchange accounts.
 * Funded from the admin's own exchange balance (deposit PAISA first), so every reward is backed.
 */
export function AdminStakingPoolPanel({ fa }: { fa: boolean }) {
  const L = (f: string, e: string) => (fa ? f : e);
  const [info, setInfo] = useState<PoolInfo | null>(null);
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    const r = await authedGet<PoolInfo>('/api/admin/staking/rewards-pool');
    if (r.ok) setInfo(r.data);
    else setMsg({ ok: false, text: r.data.error || 'Could not load' });
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const move = async (direction: 'fund' | 'withdraw') => {
    setBusy(true);
    setMsg(null);
    const r = await authedPost<{ poolBalance?: string }>('/api/admin/staking/rewards-pool', { amount, direction });
    setBusy(false);
    if (!r.ok) return setMsg({ ok: false, text: r.data.error || 'Failed' });
    setAmount('');
    setMsg({ ok: true, text: L(`موجودی صندوق: ${r.data.poolBalance}`, `Pool balance: ${r.data.poolBalance}`) });
    void load();
  };

  const settle = async () => {
    setBusy(true);
    setMsg(null);
    const r = await authedPost<{ credited?: number; creditedPaisa?: number; failed?: number; shortPaisa?: number; skipped?: string }>(
      '/api/admin/staking/settle',
      {},
    );
    setBusy(false);
    if (!r.ok) return setMsg({ ok: false, text: r.data.error || 'Failed' });
    if (r.data.skipped) return setMsg({ ok: false, text: r.data.skipped });
    setMsg({
      ok: !r.data.failed,
      text: L(
        `${r.data.credited} واریز (${r.data.creditedPaisa} PAISA).${r.data.failed ? ` ${r.data.failed} مورد به دلیل کمبود صندوق (${r.data.shortPaisa} PAISA) ماند.` : ''}`,
        `${r.data.credited} credit(s), ${r.data.creditedPaisa} PAISA.${r.data.failed ? ` ${r.data.failed} postponed: pool short by ${r.data.shortPaisa} PAISA.` : ''}`,
      ),
    });
    void load();
  };

  const pool = Number(info?.poolBalance || 0);
  const owed = info?.owedPaisa || 0;
  const short = owed > pool;

  return (
    <div className="bg-[#111827] border border-slate-800 rounded-xl p-6 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-white flex items-center gap-2">
            <Coins className="w-4 h-4 text-emerald-400" />
            {L('صندوق پاداش استیکینگ', 'Staking rewards pool')}
          </h3>
          <p className="text-xs text-slate-400 mt-0.5 max-w-2xl">
            {L(
              'سود روزانه هر روز بعد از کرون از این صندوق به حساب صرافی کاربران واریز می‌شود. صندوق را از موجودی حساب صرافی خودتان شارژ کنید (اول PAISA واریز کنید).',
              "Daily rewards are paid from this pool into users' exchange accounts after each cron run. Fund it from your own exchange balance (deposit PAISA first).",
            )}
          </p>
        </div>
        <button type="button" onClick={() => void load()} className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer">
          <RefreshCw className="w-4 h-4" />
        </button>
      </div>

      <div className="grid gap-3 sm:grid-cols-3 text-xs" dir="ltr">
        <div className="p-3 bg-[#0B0F19] border border-slate-800 rounded-lg">
          <div className="text-slate-400">{L('موجودی صندوق', 'Pool balance')}</div>
          <div className={`text-lg font-bold font-mono-num ${short ? 'text-amber-300' : 'text-emerald-400'}`}>{info?.poolBalance ?? '—'} PAISA</div>
        </div>
        <div className="p-3 bg-[#0B0F19] border border-slate-800 rounded-lg">
          <div className="text-slate-400">{L('بدهی پرداخت‌نشده به کاربران', 'Owed to users (unpaid)')}</div>
          <div className="text-lg font-bold font-mono-num text-white">{owed.toLocaleString('en-US')} PAISA</div>
        </div>
        <div className="p-3 bg-[#0B0F19] border border-slate-800 rounded-lg">
          <div className="text-slate-400">{L('موجودی حساب صرافی شما', 'Your exchange balance')}</div>
          <div className="text-lg font-bold font-mono-num text-white">{info?.adminBalance ?? '—'} PAISA</div>
        </div>
      </div>
      {short && (
        <p className="text-xs text-amber-300">
          {L('موجودی صندوق از بدهی کمتر است؛ بعضی واریزها تا شارژ صندوق عقب می‌افتند.', 'The pool holds less than what is owed; some credits wait until it is funded.')}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <input
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          inputMode="decimal"
          placeholder="PAISA"
          dir="ltr"
          className="w-40 px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white font-mono-num"
        />
        <button type="button" disabled={busy || !amount} onClick={() => move('fund')} className="px-3 py-2 text-xs font-semibold rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white cursor-pointer">
          {L('شارژ صندوق', 'Fund pool')}
        </button>
        <button type="button" disabled={busy || !amount} onClick={() => move('withdraw')} className="px-3 py-2 text-xs font-semibold rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-white cursor-pointer">
          {L('برداشت از صندوق', 'Withdraw from pool')}
        </button>
        <button type="button" disabled={busy} onClick={settle} className="ms-auto px-3 py-2 text-xs font-semibold rounded-lg bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white cursor-pointer">
          {L('واریز سودهای معوق همین حالا', 'Pay owed rewards now')}
        </button>
      </div>
      {msg && <p className={`text-xs ${msg.ok ? 'text-emerald-300' : 'text-rose-300'}`}>{msg.text}</p>}
    </div>
  );
}
