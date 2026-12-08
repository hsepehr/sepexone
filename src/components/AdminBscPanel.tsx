import React, { useCallback, useEffect, useState } from 'react';
import { authedGet, authedPatch, authedPost } from '../firebase';
import { formatUnits } from '../lib/units';
import { SignerLine } from './AdminHotWalletPanel';

interface BscAsset {
  code: string;
  decimals: number;
  contract: string | null;
  onchainDecimals: number;
  depositsEnabled: boolean;
  withdrawalsEnabled: boolean;
  minDeposit: string;
  minWithdrawal: string;
  withdrawalFee: string;
  dailyWithdrawalCap: string;
  autoApproveMax: string;
  hotDailyCap: string;
  lowBalance: string;
  balance: string | null;
  usedToday: string;
  queued: number;
}
interface BscAdminInfo {
  address: string | null;
  bnbBalance: string | null;
  depositAddress: string | null;
  paused: boolean;
  signer: {
    lastSeen: string;
    secondsAgo: number;
    result: string;
    error: string | null;
    address: string;
    addressMatches: boolean;
    version: string | null;
    intervalSeconds?: number;
    cronSecondsAgo?: number | null;
  } | null;
  balanceError: string | null;
  assets: BscAsset[];
}

const err = (d: unknown) => (d as { error?: string }).error || 'Failed';

/** BNB Smart Chain (BEP20): its own hot wallet, deposit address, tokens, limits and emergency stop. No key here. */
export function AdminBscPanel({ fa }: { fa: boolean }) {
  const L = (f: string, e: string) => (fa ? f : e);
  const [info, setInfo] = useState<BscAdminInfo | null>(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const r = await authedGet<BscAdminInfo>('/api/admin/bsc');
    if (r.ok) setInfo(r.data);
    else setMsg(err(r.data));
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const run = async (p: Promise<{ ok: boolean; data: unknown }>, ok: string) => {
    setBusy(true);
    const r = await p;
    setBusy(false);
    setMsg(r.ok ? ok : err(r.data));
    void load();
  };

  const togglePause = async () => {
    if (!info) return;
    const next = !info.paused;
    if (!window.confirm(next ? L('پرداخت خودکار BSC متوقف شود؟', 'Stop automatic BSC payouts?') : L('پرداخت خودکار BSC روشن شود؟', 'Turn on automatic BSC payouts?'))) return;
    await run(authedPost('/api/admin/bsc/pause', { paused: next }), L('ذخیره شد.', 'Saved.'));
  };

  const setDeposit = async () => {
    const v = window.prompt(
      L('آدرس واریز BSC (یک کیف پول جدا از هات والت، مثلاً کیف پول سرد صرافی، 0x…):', 'BSC deposit address (a wallet separate from the hot wallet, e.g. the cold wallet, 0x…):'),
      info?.depositAddress || '',
    );
    if (v === null) return;
    await run(authedPost('/api/admin/bsc/deposit-address', { address: v.trim() }), L('آدرس واریز ذخیره شد.', 'Deposit address saved.'));
  };

  const addToken = async () => {
    const contract = window.prompt(
      L('آدرس قرارداد توکن BEP20 روی BNB Smart Chain (یا native برای BNB):', 'BEP20 token contract on BNB Smart Chain (or "native" for BNB):'),
      '',
    );
    if (!contract) return;
    const asset = window.prompt(
      L('کد دارایی در صرافی (مثلاً USDT). اگر این کد از قبل هست (مثل USDT روی TON)، موجودی کاربران یکی می‌شود:', 'Exchange asset code (e.g. USDT). An existing code (like USDT on TON) shares the same balance:'),
      contract.trim().toLowerCase() === 'native' ? 'BNB' : '',
    );
    if (!asset) return;
    await run(
      authedPost('/api/admin/bsc/networks', { asset: asset.trim().toUpperCase(), contract: contract.trim() }),
      L('توکن اضافه شد (خاموش). حالا محدودیت‌ها را تنظیم و روشن کنید.', 'Token added (switched off). Now set its limits and switch it on.'),
    );
  };

  const toggle = (a: BscAsset, field: 'deposits_enabled' | 'withdrawals_enabled', value: boolean) =>
    run(authedPatch(`/api/admin/bsc/networks/${a.code}`, { [field]: value }), L('ذخیره شد.', 'Saved.'));

  const editLimits = async (a: BscAsset) => {
    const plain = (v: string) => formatUnits(v, a.decimals).replace(/,/g, '');
    const fields: Array<[string, string, string]> = [
      ['min_deposit', L('حداقل واریز', 'Minimum deposit'), a.minDeposit],
      ['min_withdrawal', L('حداقل برداشت', 'Minimum withdrawal'), a.minWithdrawal],
      ['withdrawal_fee', L('کارمزد برداشت روی BSC', 'Withdrawal fee on BSC'), a.withdrawalFee],
      ['daily_withdrawal_cap', L('سقف برداشت روزانه هر کاربر (برای همهٔ شبکه‌ها)', 'Daily withdrawal cap per user (all networks)'), a.dailyWithdrawalCap],
      ['auto_approve_max', L('تأیید خودکار هر برداشت تا (0 = همه نیاز به تأیید)', 'Auto-approve each withdrawal up to (0 = all need approval)'), a.autoApproveMax],
      ['hot_daily_cap', L('سقف پرداخت خودکار روزانه BSC برای همهٔ کاربران', 'Daily automatic BSC payouts, all users together'), a.hotDailyCap],
      ['hot_low_balance', L('هشدار تلگرام وقتی موجودی کمتر از (0 = بدون هشدار)', 'Telegram alert when balance is below (0 = off)'), a.lowBalance],
    ];
    const patch: Record<string, string> = {};
    for (const [key, label, current] of fields) {
      const v = window.prompt(`${label} (${a.code}, BSC)`, plain(current));
      if (v === null) return;
      if (v.trim() !== plain(current)) patch[key] = v.trim();
    }
    if (!Object.keys(patch).length) return;
    await run(authedPatch(`/api/admin/bsc/networks/${a.code}`, patch), L('محدودیت‌ها ذخیره شد.', 'Limits saved.'));
  };

  return (
    <section className="p-5 bg-[#111827] border border-slate-800 rounded-xl space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-white">{L('کیف پول داغ BSC (BEP20)', 'BSC hot wallet (BEP20)')}</h2>
        {info && (
          <div className="flex gap-2">
            <button type="button" disabled={busy} onClick={() => void addToken()} className="px-3 py-1 rounded text-xs font-semibold bg-slate-700 text-white cursor-pointer">
              {L('افزودن توکن', 'Add token')}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void togglePause()}
              className={`px-3 py-1 rounded text-xs font-semibold cursor-pointer ${info.paused ? 'bg-emerald-600' : 'bg-rose-600'} text-white`}
            >
              {info.paused ? L('روشن کردن پرداخت خودکار', 'Turn on payouts') : L('توقف اضطراری', 'Emergency stop')}
            </button>
          </div>
        )}
      </div>
      {info && (
        <div className="text-xs text-slate-300 space-y-1">
          <p>
            {L('وضعیت: ', 'Status: ')}
            <span className={info.paused ? 'text-amber-300' : 'text-emerald-300'}>
              {info.paused ? L('متوقف (هیچ پرداخت خودکاری انجام نمی‌شود)', 'Paused (no automatic payouts)') : L('فعال', 'Active')}
            </span>
          </p>
          <p className="break-all">
            {L('هات والت: ', 'Hot wallet: ')}
            {info.address ? (
              <a href={`https://bscscan.com/address/${info.address}`} target="_blank" rel="noreferrer" className="font-mono-num text-sky-300">
                {info.address}
              </a>
            ) : (
              <span className="text-amber-300">{L('تنظیم نشده (اسکریپت Cloud Shell را اجرا کنید)', 'Not set (run the Cloud Shell script)')}</span>
            )}
            {info.bnbBalance !== null && (
              <span className="text-slate-400"> · BNB {L('برای کارمزد', 'for gas')}: {formatUnits(info.bnbBalance, 18, 5)}</span>
            )}
          </p>
          <p className="break-all">
            {L('آدرس واریز کاربران: ', 'User deposit address: ')}
            {info.depositAddress ? (
              <a href={`https://bscscan.com/address/${info.depositAddress}`} target="_blank" rel="noreferrer" className="font-mono-num text-sky-300">
                {info.depositAddress}
              </a>
            ) : (
              <span className="text-amber-300">{L('تنظیم نشده', 'Not set')}</span>
            )}{' '}
            <button type="button" disabled={busy} onClick={() => void setDeposit()} className="text-sky-300 cursor-pointer">
              {L('تغییر', 'Change')}
            </button>
          </p>
          {info.signer ? (
            <SignerLine fa={fa} signer={{ ...info.signer, startedAt: null }} />
          ) : (
            <p className="text-amber-300">
              {L(
                'سرویس امضا هنوز کلید BSC ندارد. اسکریپت Cloud Shell را دوباره اجرا کنید تا کلید BSC ساخته و سرویس به‌روز شود.',
                'The signer has no BSC key yet. Run the Cloud Shell script again to create the BSC key and update the signer.',
              )}
            </p>
          )}
          {info.balanceError && <p className="text-rose-300">{L('خطای خواندن موجودی: ', 'Balance error: ')}{info.balanceError}</p>}
        </div>
      )}
      {msg && <p className="text-xs text-slate-300">{msg}</p>}
      {info && info.assets.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-slate-500">
                <th className="py-1 text-start">{L('دارایی', 'Asset')}</th>
                <th className="py-1 text-start">{L('واریز / برداشت', 'Deposit / withdraw')}</th>
                <th className="py-1 text-start">{L('موجودی هات والت', 'Hot balance')}</th>
                <th className="py-1 text-start">{L('خودکار تا', 'Auto up to')}</th>
                <th className="py-1 text-start">{L('امروز / سقف روزانه', 'Today / daily cap')}</th>
                <th className="py-1 text-start">{L('در صف', 'Queued')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {info.assets.map((a) => {
                const low = a.balance !== null && BigInt(a.lowBalance) > 0n && BigInt(a.balance) < BigInt(a.lowBalance);
                return (
                  <tr key={a.code} className="border-t border-slate-800 text-slate-200">
                    <td className="py-2">
                      <div>{a.code}</div>
                      <div className="text-[10px] text-slate-500 font-mono-num" dir="ltr">
                        {a.contract ? `${a.contract.slice(0, 8)}…${a.contract.slice(-6)}` : 'native BNB'}
                      </div>
                    </td>
                    <td className="py-2">
                      <button type="button" disabled={busy} onClick={() => void toggle(a, 'deposits_enabled', !a.depositsEnabled)}
                        className={`px-2 py-0.5 rounded cursor-pointer block mb-1 ${a.depositsEnabled ? 'bg-emerald-700' : 'bg-amber-700/60'}`}>
                        {L('واریز', 'Deposits')}: {a.depositsEnabled ? L('روشن ✓', 'ON ✓') : L('خاموش (بزنید تا روشن شود)', 'OFF (click to turn on)')}
                      </button>
                      <button type="button" disabled={busy} onClick={() => void toggle(a, 'withdrawals_enabled', !a.withdrawalsEnabled)}
                        className={`px-2 py-0.5 rounded cursor-pointer block ${a.withdrawalsEnabled ? 'bg-emerald-700' : 'bg-amber-700/60'}`}>
                        {L('برداشت', 'Withdrawals')}: {a.withdrawalsEnabled ? L('روشن ✓', 'ON ✓') : L('خاموش (بزنید تا روشن شود)', 'OFF (click to turn on)')}
                      </button>
                    </td>
                    <td className={`py-2 font-mono-num ${low ? 'text-rose-300' : ''}`}>{a.balance === null ? '-' : formatUnits(a.balance, a.decimals, 4)}</td>
                    <td className="py-2 font-mono-num">{formatUnits(a.autoApproveMax, a.decimals)}</td>
                    <td className="py-2 font-mono-num">
                      {formatUnits(a.usedToday, a.decimals, 4)} / {formatUnits(a.hotDailyCap, a.decimals)}
                    </td>
                    <td className="py-2 font-mono-num">{a.queued}</td>
                    <td className="py-2 text-end">
                      <button type="button" disabled={busy} onClick={() => void editLimits(a)} className="text-sky-300 cursor-pointer">
                        {L('محدودیت‌ها و کارمزد', 'Limits & fee')}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-[11px] text-slate-500">
        {L(
          'هات والت BSC برای کارمزد شبکه BNB لازم دارد. موجودی هر توکن جداست؛ از کیف پول سرد شارژ کنید. توکن‌های جدید خاموش اضافه می‌شوند.',
          'The BSC hot wallet needs BNB for gas. Refill each token from the cold wallet. New tokens are added switched off.',
        )}
      </p>
    </section>
  );
}
