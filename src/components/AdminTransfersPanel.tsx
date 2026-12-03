import React, { useCallback, useEffect, useState } from 'react';
import { authedGet, authedPost } from '../firebase';
import { formatUnits, toInput } from '../lib/units';

interface AssetSetting {
  asset: string;
  decimals: number;
  is_active: boolean;
  enabled: boolean;
  min_amount: string;
  daily_cap: string;
}
interface Settings {
  global: { enabled: boolean; max_per_day: number };
  assets: AssetSetting[];
}
interface Row {
  id: string;
  asset: string;
  decimals: number;
  amount: string;
  from: { uid: string; accountNo: string; label: string };
  to: { uid: string; accountNo: string; label: string };
  via: string;
  note: string | null;
  createdAt: string;
}
interface Draft {
  enabled: boolean;
  minAmount: string;
  dailyCap: string;
}

/** Admin: switch internal transfers on/off, per-asset limits, and the latest transfers. */
export function AdminTransfersPanel({ fa }: { fa: boolean }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [maxPerDay, setMaxPerDay] = useState('20');
  const [rows, setRows] = useState<Row[]>([]);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const apply = (s: Settings) => {
    setSettings(s);
    setMaxPerDay(String(s.global.max_per_day));
    setDrafts(
      Object.fromEntries(
        s.assets.map((a) => [a.asset, { enabled: a.enabled, minAmount: toInput(BigInt(a.min_amount), a.decimals), dailyCap: toInput(BigInt(a.daily_cap), a.decimals) }]),
      ),
    );
  };

  const load = useCallback(async () => {
    const [s, r] = await Promise.all([
      authedGet<Settings>('/api/admin/transfers/settings'),
      authedGet<{ transfers: Row[] }>('/api/admin/transfers?limit=50'),
    ]);
    if (s.ok) apply(s.data);
    else setMsg(s.data.error || 'Could not load');
    if (r.ok) setRows(r.data.transfers || []);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async (body: unknown) => {
    setBusy(true);
    setMsg('');
    const r = await authedPost<Settings>('/api/admin/transfers/settings', body);
    setBusy(false);
    if (r.ok) {
      apply(r.data);
      setMsg(fa ? 'ذخیره شد.' : 'Saved.');
    } else setMsg(r.data.error || 'Failed');
  };

  if (!settings) {
    return (
      <section className="p-5 bg-[#111827] border border-slate-800 rounded-xl text-xs text-slate-400">
        {msg || (fa ? 'انتقال داخلی: در حال بارگذاری…' : 'Internal transfers: loading…')}
      </section>
    );
  }

  const g = settings.global;
  return (
    <section className="p-5 bg-[#111827] border border-slate-800 rounded-xl space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-white">{fa ? 'انتقال داخلی بین کاربران (ادمین)' : 'Internal transfers (admin)'}</h2>
        <button
          type="button"
          disabled={busy}
          onClick={() => save({ enabled: !g.enabled })}
          className={`px-3 py-1.5 text-xs font-semibold rounded cursor-pointer ${g.enabled ? 'bg-rose-600 hover:bg-rose-500' : 'bg-emerald-600 hover:bg-emerald-500'} text-white`}
        >
          {g.enabled ? (fa ? 'خاموش کردن همه انتقال‌ها' : 'Turn all transfers off') : fa ? 'روشن کردن انتقال داخلی' : 'Turn transfers on'}
        </button>
      </div>
      <p className="text-xs text-slate-400">
        {fa ? 'وضعیت: ' : 'Status: '}
        <span className={g.enabled ? 'text-emerald-300' : 'text-amber-300'}>{g.enabled ? (fa ? 'روشن' : 'On') : fa ? 'خاموش' : 'Off'}</span>
        {fa ? ' — هر دارایی را هم جداگانه باید روشن کنید. سقف‌ها برای هر فرستنده در ۲۴ ساعت است.' : ' — each asset must also be switched on. Caps are per sender per rolling 24h.'}
      </p>
      {msg && <p className="text-xs text-sky-300">{msg}</p>}

      <div className="flex items-center gap-2 text-xs">
        <label className="text-slate-300">{fa ? 'حداکثر تعداد انتقال در روز برای هر کاربر' : 'Max transfers per user per day'}</label>
        <input value={maxPerDay} onChange={(e) => setMaxPerDay(e.target.value)} inputMode="numeric" className="w-20 px-2 py-1 bg-slate-900 border border-slate-700 rounded text-white font-mono-num" />
        <button type="button" disabled={busy} onClick={() => save({ maxPerDay: Number(maxPerDay) })} className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-white rounded cursor-pointer">
          {fa ? 'ذخیره' : 'Save'}
        </button>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="text-slate-400">
            <tr>
              <th className="text-start py-2">{fa ? 'دارایی' : 'Asset'}</th>
              <th className="text-start py-2">{fa ? 'فعال' : 'On'}</th>
              <th className="text-start py-2">{fa ? 'حداقل هر انتقال' : 'Min per transfer'}</th>
              <th className="text-start py-2">{fa ? 'سقف روزانه هر کاربر' : 'Daily cap per user'}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {settings.assets.map((a) => {
              const d = drafts[a.asset];
              if (!d) return null;
              const set = (patch: Partial<Draft>) => setDrafts((prev) => ({ ...prev, [a.asset]: { ...prev[a.asset], ...patch } }));
              return (
                <tr key={a.asset} className="border-t border-slate-800 text-slate-200">
                  <td className="py-2">
                    {a.asset}
                    {!a.is_active && <span className="ms-1 text-[10px] text-slate-500">{fa ? '(غیرفعال)' : '(inactive)'}</span>}
                  </td>
                  <td className="py-2">
                    <input type="checkbox" checked={d.enabled} disabled={!a.is_active} onChange={(e) => set({ enabled: e.target.checked })} />
                  </td>
                  <td className="py-2">
                    <input value={d.minAmount} onChange={(e) => set({ minAmount: e.target.value })} dir="ltr" className="w-28 px-2 py-1 bg-slate-900 border border-slate-700 rounded text-white font-mono-num" />
                  </td>
                  <td className="py-2">
                    <input value={d.dailyCap} onChange={(e) => set({ dailyCap: e.target.value })} dir="ltr" className="w-32 px-2 py-1 bg-slate-900 border border-slate-700 rounded text-white font-mono-num" />
                  </td>
                  <td className="py-2 text-end">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => save({ assets: [{ asset: a.asset, enabled: d.enabled, minAmount: d.minAmount, dailyCap: d.dailyCap }] })}
                      className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-white rounded cursor-pointer"
                    >
                      {fa ? 'ذخیره' : 'Save'}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {rows.length > 0 && (
        <div className="overflow-x-auto">
          <h3 className="text-xs font-semibold text-slate-300 mb-1">{fa ? 'آخرین انتقال‌ها' : 'Latest transfers'}</h3>
          <table className="w-full text-[11px]">
            <thead className="text-slate-400">
              <tr>
                <th className="text-start py-1">ID</th>
                <th className="text-start py-1">{fa ? 'از' : 'From'}</th>
                <th className="text-start py-1">{fa ? 'به' : 'To'}</th>
                <th className="text-start py-1">{fa ? 'مقدار' : 'Amount'}</th>
                <th className="text-start py-1">{fa ? 'زمان' : 'Time'}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-t border-slate-800 text-slate-200">
                  <td className="py-1 font-mono-num">{r.id}</td>
                  <td className="py-1" title={r.from.uid}>{r.from.label} <span className="text-slate-500 font-mono-num">#{r.from.accountNo}</span></td>
                  <td className="py-1" title={r.to.uid}>{r.to.label} <span className="text-slate-500 font-mono-num">#{r.to.accountNo}</span> <span className="text-slate-500">({r.via})</span></td>
                  <td className="py-1 font-mono-num" dir="ltr">{formatUnits(r.amount, r.decimals, 6)} {r.asset}</td>
                  <td className="py-1 text-slate-400 whitespace-nowrap">{new Date(r.createdAt).toLocaleString(fa ? 'fa-IR' : 'en-US')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
