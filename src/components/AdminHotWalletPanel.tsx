import React, { useCallback, useEffect, useState } from 'react';
import { authedGet, authedPatch, authedPost } from '../firebase';
import { formatUnits } from '../lib/units';

interface HotAsset {
  code: string;
  decimals: number;
  withdrawalsEnabled: boolean;
  balance: string | null;
  autoApproveMax: string;
  hotDailyCap: string;
  lowBalance: string;
  usedToday: string;
  queued: number;
}
interface HotInfo {
  address: string | null;
  paused: boolean;
  updatedBy: string | null;
  updatedAt: string | null;
  balanceError: string | null;
  assets: HotAsset[];
}

/** Hot wallet for automatic withdrawals: balances, limits and the emergency stop. The key is never here. */
export function AdminHotWalletPanel({ fa }: { fa: boolean }) {
  const L = (f: string, e: string) => (fa ? f : e);
  const [info, setInfo] = useState<HotInfo | null>(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const r = await authedGet<HotInfo>('/api/admin/hot-wallet');
    if (r.ok) setInfo(r.data);
    else setMsg((r.data as { error?: string }).error || 'Could not load');
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const togglePause = async () => {
    if (!info) return;
    const next = !info.paused;
    const q = next
      ? L('پرداخت خودکار متوقف شود؟ برداشت‌ها در صف می‌مانند.', 'Stop automatic payouts? Withdrawals stay queued.')
      : L('پرداخت خودکار از کیف پول داغ روشن شود؟', 'Turn on automatic payouts from the hot wallet?');
    if (!window.confirm(q)) return;
    setBusy(true);
    const r = await authedPost('/api/admin/hot-wallet/pause', { paused: next });
    setBusy(false);
    setMsg(r.ok ? L('ذخیره شد.', 'Saved.') : (r.data as { error?: string }).error || 'Failed');
    void load();
  };

  const editLimits = async (a: HotAsset) => {
    const plain = (v: string) => formatUnits(v, a.decimals).replace(/,/g, '');
    const auto_approve_max = window.prompt(
      `${L('تأیید خودکار هر برداشت تا (0 = همه نیاز به تأیید)', 'Auto-approve each withdrawal up to (0 = all need approval)')} (${a.code})`,
      plain(a.autoApproveMax),
    );
    if (auto_approve_max === null) return;
    const hot_daily_cap = window.prompt(
      `${L('سقف پرداخت خودکار روزانه برای همهٔ کاربران', 'Daily automatic payouts, all users together')} (${a.code})`,
      plain(a.hotDailyCap),
    );
    if (hot_daily_cap === null) return;
    const hot_low_balance = window.prompt(
      `${L('هشدار تلگرام وقتی موجودی کمتر از (0 = بدون هشدار)', 'Telegram alert when balance is below (0 = off)')} (${a.code})`,
      plain(a.lowBalance),
    );
    if (hot_low_balance === null) return;
    setBusy(true);
    const r = await authedPatch(`/api/admin/spot/assets/${a.code}`, { auto_approve_max, hot_daily_cap, hot_low_balance });
    setBusy(false);
    setMsg(r.ok ? L('محدودیت‌ها ذخیره شد.', 'Limits saved.') : (r.data as { error?: string }).error || 'Failed');
    void load();
  };

  return (
    <section className="p-5 bg-[#111827] border border-slate-800 rounded-xl space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-white">{L('کیف پول داغ (برداشت خودکار)', 'Hot wallet (automatic withdrawals)')}</h2>
        {info && (
          <button
            type="button"
            disabled={busy}
            onClick={togglePause}
            className={`px-3 py-1 rounded text-xs font-semibold cursor-pointer ${
              info.paused ? 'bg-emerald-600 text-white' : 'bg-rose-600 text-white'
            }`}
          >
            {info.paused ? L('روشن کردن پرداخت خودکار', 'Turn on payouts') : L('توقف اضطراری', 'Emergency stop')}
          </button>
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
            {L('آدرس: ', 'Address: ')}
            {info.address ? (
              <a href={`https://tonviewer.com/${info.address}`} target="_blank" rel="noreferrer" className="font-mono-num text-sky-300">
                {info.address}
              </a>
            ) : (
              <span className="text-amber-300">{L('تنظیم نشده (HOT_WALLET_ADDRESS)', 'Not set (HOT_WALLET_ADDRESS)')}</span>
            )}
          </p>
          {info.balanceError && <p className="text-rose-300">{L('خطای خواندن موجودی: ', 'Balance error: ')}{info.balanceError}</p>}
        </div>
      )}
      {msg && <p className="text-xs text-slate-300">{msg}</p>}
      {info && (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-slate-500 text-start">
                <th className="py-1 text-start">{L('دارایی', 'Asset')}</th>
                <th className="py-1 text-start">{L('موجودی', 'Balance')}</th>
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
                      {a.code}
                      {!a.withdrawalsEnabled && <span className="text-slate-500"> ({L('برداشت خاموش', 'withdrawals off')})</span>}
                    </td>
                    <td className={`py-2 font-mono-num ${low ? 'text-rose-300' : ''}`}>{a.balance === null ? '-' : formatUnits(a.balance, a.decimals, 4)}</td>
                    <td className="py-2 font-mono-num">{formatUnits(a.autoApproveMax, a.decimals)}</td>
                    <td className="py-2 font-mono-num">
                      {formatUnits(a.usedToday, a.decimals, 4)} / {formatUnits(a.hotDailyCap, a.decimals)}
                    </td>
                    <td className="py-2 font-mono-num">{a.queued}</td>
                    <td className="py-2 text-end">
                      <button type="button" disabled={busy} onClick={() => void editLimits(a)} className="text-sky-300 cursor-pointer">
                        {L('محدودیت‌ها', 'Limits')}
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
          'بیشتر از این سقف‌ها در «نیاز به تأیید» می‌ماند. اگر موجودی کافی نباشد، برداشت در صف می‌ماند و در تلگرام هشدار می‌آید؛ از کیف پول سرد شارژ کنید.',
          'Anything above these limits goes to "Needs approval". If the balance is short, payouts wait in the queue and a Telegram alert is sent; refill from the cold wallet.',
        )}
      </p>
    </section>
  );
}
