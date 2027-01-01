import React, { useCallback, useEffect, useState } from 'react';
import { authedGet, authedPatch, authedPost } from '../firebase';
import { formatUnits } from '../lib/units';

interface FuturesAsset {
  code: string;
  decimals: number;
  depositsEnabled: boolean;
  withdrawalsEnabled: boolean;
  minDeposit: string;
  minWithdrawal: string;
  withdrawalFee: string;
  autoApproveMax: string;
  hotDailyCap: string;
  lowBalance: string;
  balance: string | null;
  refill: { address: string; minimum: string } | null;
  usedToday: string;
  queued: number;
}
interface Info {
  paused: boolean;
  accountId: string | null;
  status: { secondsAgo: number; result: string; error: string | null } | null;
  assets: FuturesAsset[];
}

const err = (d: unknown) => (d as { error?: string }).error || 'Failed';

/** Sepex's own account in Futures: it pays and receives the free transfers between Sepex and users' Futures accounts. */
export function AdminFuturesPanel({ fa }: { fa: boolean }) {
  const L = (f: string, e: string) => (fa ? f : e);
  const [info, setInfo] = useState<Info | null>(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const r = await authedGet<Info>('/api/admin/futures');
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
  /** Has the signer look at the account now (the panel only shows its last look), then shows what it found. */
  const refresh = async () => {
    if (!info?.status && info?.paused) return void load(); // not opened yet, so there is nothing to look at
    setBusy(true);
    setMsg(L('سرویس امضا حساب را بررسی می‌کند…', 'The signer is checking the account…'));
    const asked = Date.now();
    let found = false;
    try {
      const r = await authedPost('/api/futures/check', {});
      if (!r.ok) throw new Error(err(r.data));
      while (!found && Date.now() - asked < 60_000) {
        await new Promise((res) => setTimeout(res, 4000));
        const s = await authedGet<Info>('/api/admin/futures');
        if (!s.ok) throw new Error(err(s.data));
        setInfo(s.data);
        found = s.data.status !== null && s.data.status.secondsAgo < (Date.now() - asked) / 1000;
      }
      setMsg(found ? L('به‌روز شد.', 'Up to date.') : L('سرویس امضا هنوز جواب نداده است. یک دقیقه بعد دوباره امتحان کنید.', 'The signer has not answered yet. Try again in a minute.'));
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const togglePause = async () => {
    if (!info) return;
    const paused = !info.paused;
    if (!window.confirm(paused ? L('انتقال به فیوچرز متوقف شود؟', 'Stop transfers to Futures?') : L('انتقال به فیوچرز روشن شود؟ بار اول، حساب Sepex در فیوچرز هم باز می‌شود.', "Turn on transfers to Futures? The first time, this also opens Sepex's account in Futures."))) return;
    await run(
      authedPost('/api/admin/futures/pause', { paused }),
      paused ? L('متوقف شد.', 'Stopped.') : L('روشن شد. سرویس امضا بیدار می‌شود؛ حدود یک دقیقه بعد «به‌روزرسانی» را بزنید.', 'On. The signer is waking up; press Refresh in about a minute.'),
    );
  };
  const toggle = (a: FuturesAsset, field: 'deposits_enabled' | 'withdrawals_enabled', value: boolean) => run(authedPatch(`/api/admin/futures/networks/${a.code}`, { [field]: value }), L('ذخیره شد.', 'Saved.'));
  const editLimits = async (a: FuturesAsset) => {
    const plain = (v: string) => formatUnits(v, a.decimals).replace(/,/g, '');
    const fields: Array<[string, string, string]> = [
      ['min_withdrawal', L('حداقل انتقال به فیوچرز', 'Minimum transfer to Futures'), a.minWithdrawal],
      ['min_deposit', L('حداقل انتقال از فیوچرز', 'Minimum transfer from Futures'), a.minDeposit],
      ['auto_approve_max', L('تأیید خودکار هر انتقال تا (0 = همه نیاز به تأیید)', 'Auto-approve each transfer up to (0 = all need approval)'), a.autoApproveMax],
      ['hot_daily_cap', L('سقف انتقال خودکار روزانه برای همهٔ کاربران', 'Daily automatic transfers, all users together'), a.hotDailyCap],
      ['hot_low_balance', L('هشدار تلگرام وقتی موجودی کمتر از (0 = بدون هشدار)', 'Telegram alert when balance is below (0 = off)'), a.lowBalance],
    ];
    const patch: Record<string, string> = {};
    for (const [key, label, current] of fields) {
      const v = window.prompt(`${label} (${a.code})`, plain(current));
      if (v === null) return;
      if (v.trim() !== plain(current)) patch[key] = v.trim();
    }
    if (Object.keys(patch).length) await run(authedPatch(`/api/admin/futures/networks/${a.code}`, patch), L('محدودیت‌ها ذخیره شد.', 'Limits saved.'));
  };
  const flag = (on: boolean) => `px-2 py-0.5 rounded cursor-pointer block mb-1 ${on ? 'bg-emerald-700' : 'bg-amber-700/60'}`;
  const ago = info?.status ? (info.status.secondsAgo < 120 ? L(`${info.status.secondsAgo} ثانیه پیش`, `${info.status.secondsAgo} s ago`) : L(`${Math.round(info.status.secondsAgo / 60)} دقیقه پیش`, `${Math.round(info.status.secondsAgo / 60)} min ago`)) : '';

  return (
    <section className="p-5 bg-[#111827] border border-slate-800 rounded-xl space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-white">{L('حساب Sepex در فیوچرز (انتقال رایگان)', "Sepex's account in Futures (free transfers)")}</h2>
        {info && (
          <div className="flex gap-2">
            <button type="button" disabled={busy} onClick={() => void refresh()} className="px-3 py-1 rounded text-xs font-semibold bg-slate-700 text-white cursor-pointer">
              {L('به‌روزرسانی', 'Refresh')}
            </button>
            <button type="button" disabled={busy} onClick={() => void togglePause()} className={`px-3 py-1 rounded text-xs font-semibold cursor-pointer text-white ${info.paused ? 'bg-emerald-600' : 'bg-rose-600'}`}>
              {info.paused ? L('روشن کردن', 'Turn on') : L('توقف اضطراری', 'Emergency stop')}
            </button>
          </div>
        )}
      </div>
      {info && (
        <div className="text-xs text-slate-300 space-y-1">
          <p>
            {L('وضعیت: ', 'Status: ')}
            <span className={info.paused ? 'text-amber-300' : 'text-emerald-300'}>{info.paused ? L('متوقف', 'Paused') : L('فعال', 'Active')}</span>
            {info.status && <span className="text-slate-400"> · {L('آخرین بررسی', 'last checked')} {ago} · {info.status.result}</span>}
          </p>
          {info.accountId && <p className="break-all">{L('شماره حساب: ', 'Account ID: ')}<bdi className="font-mono-num text-slate-400">{info.accountId}</bdi></p>}
          {!info.status && (
            <p className="text-amber-300">
              {info.paused
                ? L('هنوز باز نشده است. «روشن کردن» را بزنید.', 'Not opened yet. Press "Turn on".')
                : L('سرویس امضا هنوز آن را باز نکرده است. اگر بعد از چند دقیقه هم نشد، اسکریپت Cloud Shell را دوباره اجرا کنید تا سرویس امضا به‌روز شود.', 'The signer has not opened it yet. If this stays for a few minutes, run the Cloud Shell script again to update the signer.')}
            </p>
          )}
          {info.status?.error && <p className="text-rose-300">{L('خطا: ', 'Error: ')}<bdi>{info.status.error}</bdi></p>}
        </div>
      )}
      {msg && <p className="text-xs text-slate-300">{msg}</p>}
      {info && info.assets.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-slate-500">
                <th className="py-1 text-start">{L('دارایی', 'Asset')}</th>
                <th className="py-1 text-start">{L('جهت‌ها', 'Directions')}</th>
                <th className="py-1 text-start">{L('موجودی', 'Balance')}</th>
                <th className="py-1 text-start">{L('خودکار تا', 'Auto up to')}</th>
                <th className="py-1 text-start">{L('امروز / سقف روزانه', 'Today / daily cap')}</th>
                <th className="py-1 text-start">{L('در صف', 'Queued')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {info.assets.map((a) => (
                <tr key={a.code} className="border-t border-slate-800 text-slate-200">
                  <td className="py-2">{a.code}</td>
                  <td className="py-2">
                    <button type="button" disabled={busy} onClick={() => void toggle(a, 'withdrawals_enabled', !a.withdrawalsEnabled)} className={flag(a.withdrawalsEnabled)}>
                      {L('به فیوچرز', 'To Futures')}: {a.withdrawalsEnabled ? L('روشن ✓', 'ON ✓') : L('خاموش', 'OFF')}
                    </button>
                    <button type="button" disabled={busy} onClick={() => void toggle(a, 'deposits_enabled', !a.depositsEnabled)} className={flag(a.depositsEnabled)}>
                      {L('از فیوچرز', 'From Futures')}: {a.depositsEnabled ? L('روشن ✓', 'ON ✓') : L('خاموش', 'OFF')}
                    </button>
                  </td>
                  <td className={`py-2 font-mono-num ${a.balance !== null && BigInt(a.balance) < BigInt(a.lowBalance) ? 'text-rose-300' : ''}`}>{a.balance === null ? '-' : formatUnits(a.balance, a.decimals, 4)}</td>
                  <td className="py-2 font-mono-num">{formatUnits(a.autoApproveMax, a.decimals)}</td>
                  <td className="py-2 font-mono-num">{formatUnits(a.usedToday, a.decimals, 4)} / {formatUnits(a.hotDailyCap, a.decimals)}</td>
                  <td className="py-2 font-mono-num">{a.queued}</td>
                  <td className="py-2 text-end">
                    <button type="button" disabled={busy} onClick={() => void editLimits(a)} className="text-sky-300 cursor-pointer">{L('محدودیت‌ها', 'Limits')}</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {info?.assets.filter((a) => a.refill).map((a) => (
        <div key={a.code} className="rounded-lg border border-slate-800 p-3 text-xs text-slate-300 space-y-1">
          <p className="font-semibold">{L(`آدرس شارژ ${a.code} (فقط BNB Smart Chain / BEP20)`, `${a.code} refill address (BNB Smart Chain / BEP20 only)`)}</p>
          <p className="break-all font-mono-num text-sky-300" dir="ltr">{a.refill!.address}</p>
          <p className="text-amber-300">{L(`کمتر از ${a.refill!.minimum} ${a.code} نفرستید؛ گم می‌شود و برنمی‌گردد.`, `Never send less than ${a.refill!.minimum} ${a.code}: it is lost and cannot be returned.`)}</p>
        </div>
      ))}
      <p className="text-[11px] text-slate-500">
        {L('این حساب را از کیف پول سرد شارژ کنید. پولی که کاربران از فیوچرز می‌فرستند هم همین‌جا می‌آید و به موجودی Sepex آن‌ها اضافه می‌شود.', 'Refill this account from the cold wallet. What users send from Futures also arrives here and is added to their Sepex balance.')}
      </p>
    </section>
  );
}
