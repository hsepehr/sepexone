import React, { useCallback, useEffect, useState } from 'react';
import { authedGet, authedPatch, authedPost } from '../firebase';
import { formatUnits } from '../lib/units';

interface AssetRow {
  code: string;
  name: string;
  decimals: number;
  contract_address: string | null;
  is_active: boolean;
  deposits_enabled: boolean;
  withdrawals_enabled: boolean;
  min_deposit: string;
  min_withdrawal: string;
  withdrawal_fee: string;
  daily_withdrawal_cap: string;
  auto_approve_max: string;
}
interface MarketRow {
  symbol: string;
  base: string;
  quote: string;
  baseDecimals: number;
  quoteDecimals: number;
  priceTick: string;
  qtyStep: string;
  minOrder: string;
  minNotional: string;
  makerFeeBps: number;
  takerFeeBps: number;
  status: 'active' | 'cancel_only' | 'halted';
}

const input = 'w-full rounded-md border border-slate-700 bg-slate-900 px-2 py-1.5 text-xs text-white outline-none focus:border-sky-500';
const btn = 'rounded-md bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-50';

/** Admin: list tokens (any jetton) and open spot markets for them. */
export function AdminSpotPanel({ fa }: { fa: boolean }) {
  const L = (f: string, e: string) => (fa ? f : e);
  const [assets, setAssets] = useState<AssetRow[]>([]);
  const [markets, setMarkets] = useState<MarketRow[]>([]);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [na, setNa] = useState({ code: '', name: '', decimals: '9', contractAddress: '' });
  const [nm, setNm] = useState({ base: '', quote: 'USDT', priceTick: '0.000001', qtyStep: '1', minOrder: '100', minNotional: '0.1', makerFeeBps: '10', takerFeeBps: '20' });

  const load = useCallback(async () => {
    const [a, m] = await Promise.all([
      authedGet<{ assets: AssetRow[] }>('/api/admin/spot/assets'),
      authedGet<{ markets: MarketRow[] }>('/api/admin/spot/markets'),
    ]);
    if (a.ok) setAssets(a.data.assets);
    if (m.ok) setMarkets(m.data.markets);
    if (!a.ok || !m.ok) setMsg({ ok: false, text: a.data.error || m.data.error || 'Could not load' });
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (fn: () => Promise<{ ok: boolean; data: { error?: string } }>, okText: string) => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await fn();
      setMsg(r.ok ? { ok: true, text: okText } : { ok: false, text: r.data.error || 'Failed' });
      if (r.ok) await load();
    } finally {
      setBusy(false);
    }
  };

  const addAsset = () =>
    run(() => authedPost('/api/admin/spot/assets', { ...na, decimals: Number(na.decimals) }), L('توکن اضافه شد', 'Token added'));

  const addMarket = () =>
    run(
      () =>
        authedPost('/api/admin/spot/markets', {
          ...nm,
          makerFeeBps: Number(nm.makerFeeBps),
          takerFeeBps: Number(nm.takerFeeBps),
        }),
      L('بازار ساخته شد (متوقف). برای شروع معامله آن را فعال کنید.', 'Market created (halted). Activate it to start trading.'),
    );

  const patchAsset = (code: string, patch: Record<string, unknown>) =>
    run(() => authedPatch(`/api/admin/spot/assets/${code}`, patch), L('ذخیره شد', 'Saved'));

  const setStatus = (symbol: string, status: MarketRow['status']) => {
    if (status === 'halted' && !window.confirm(L('همه سفارش‌های باز این بازار لغو می‌شوند. ادامه؟', 'All open orders in this market will be cancelled. Continue?'))) {
      return;
    }
    void run(() => authedPatch('/api/admin/spot/markets', { symbol, status }), L('وضعیت بازار تغییر کرد', 'Market status changed'));
  };

  const editFees = (mk: MarketRow) => {
    const maker = window.prompt('Maker fee (bps, 10 = 0.1%)', String(mk.makerFeeBps));
    if (maker === null) return;
    const taker = window.prompt('Taker fee (bps, 20 = 0.2%)', String(mk.takerFeeBps));
    if (taker === null) return;
    void run(
      () => authedPatch('/api/admin/spot/markets', { symbol: mk.symbol, makerFeeBps: Number(maker), takerFeeBps: Number(taker) }),
      L('کارمزد ذخیره شد', 'Fees saved'),
    );
  };

  const editLimits = (a: AssetRow) => {
    const f = (k: keyof AssetRow, label: string) => window.prompt(`${label} (${a.code})`, formatUnits(String(a[k]), a.decimals).replace(/,/g, ''));
    const min_deposit = f('min_deposit', L('حداقل واریز', 'Min deposit'));
    if (min_deposit === null) return;
    const min_withdrawal = f('min_withdrawal', L('حداقل برداشت', 'Min withdrawal'));
    if (min_withdrawal === null) return;
    const withdrawal_fee = f('withdrawal_fee', L('کارمزد برداشت', 'Withdrawal fee'));
    if (withdrawal_fee === null) return;
    const daily_withdrawal_cap = f('daily_withdrawal_cap', L('سقف برداشت روزانه هر کاربر', 'Daily withdrawal cap per user'));
    if (daily_withdrawal_cap === null) return;
    const auto_approve_max = f('auto_approve_max', L('تأیید خودکار تا', 'Auto-approve up to'));
    if (auto_approve_max === null) return;
    void patchAsset(a.code, { min_deposit, min_withdrawal, withdrawal_fee, daily_withdrawal_cap, auto_approve_max });
  };

  return (
    <div className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-4">
      <div>
        <h2 className="text-sm font-semibold text-white">{L('توکن‌ها و بازارهای اسپات', 'Spot tokens and markets')}</h2>
        <p className="mt-1 text-xs text-slate-400">
          {L(
            'هر توکن جدید و هر بازار جدید خاموش شروع می‌شود. اول تنظیمات را بررسی کنید، بعد واریز/برداشت و بازار را روشن کنید. همه تغییرها با نام شما ثبت می‌شوند.',
            'New tokens and markets start switched off. Check the settings, then enable deposits/withdrawals and the market. Every change is logged with your account.',
          )}
        </p>
      </div>
      {msg && <div className={`text-xs ${msg.ok ? 'text-emerald-400' : 'text-rose-400'}`}>{msg.text}</div>}

      {/* assets */}
      <div className="overflow-x-auto">
        <table className="w-full text-xs" dir="ltr">
          <thead className="text-slate-500">
            <tr className="text-left">
              <th className="py-1 pr-2">Token</th>
              <th className="pr-2">Decimals</th>
              <th className="pr-2">{L('واریز', 'Deposits')}</th>
              <th className="pr-2">{L('برداشت', 'Withdrawals')}</th>
              <th className="pr-2">{L('فعال', 'Active')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {assets.map((a) => (
              <tr key={a.code} className="border-t border-slate-800/70 text-slate-300">
                <td className="py-1.5 pr-2">
                  <div className="font-semibold text-white">{a.code}</div>
                  <div className="max-w-[180px] truncate text-slate-500" title={a.contract_address || ''}>
                    {a.contract_address || 'native'}
                  </div>
                </td>
                <td className="pr-2">{a.decimals}</td>
                {(['deposits_enabled', 'withdrawals_enabled', 'is_active'] as const).map((k) => (
                  <td key={k} className="pr-2">
                    <input type="checkbox" checked={a[k]} disabled={busy} onChange={(e) => void patchAsset(a.code, { [k]: e.target.checked })} />
                  </td>
                ))}
                <td className="text-right">
                  <button className="text-sky-400 hover:underline" onClick={() => editLimits(a)}>
                    {L('محدودیت‌ها', 'Limits')}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="grid gap-2 rounded-lg border border-slate-800 p-3 sm:grid-cols-5">
        <div className="sm:col-span-5 text-xs font-semibold text-slate-300">{L('افزودن توکن (جتون TON)', 'Add token (TON jetton)')}</div>
        <input className={input} placeholder="CODE" value={na.code} onChange={(e) => setNa({ ...na, code: e.target.value.toUpperCase() })} />
        <input className={input} placeholder={L('نام', 'Name')} value={na.name} onChange={(e) => setNa({ ...na, name: e.target.value })} />
        <input className={input} placeholder="Decimals" value={na.decimals} onChange={(e) => setNa({ ...na, decimals: e.target.value })} />
        <input className={`${input} sm:col-span-2`} dir="ltr" placeholder={L('آدرس جتون مستر', 'Jetton master address')} value={na.contractAddress} onChange={(e) => setNa({ ...na, contractAddress: e.target.value.trim() })} />
        <div className="sm:col-span-5 flex items-center gap-2">
          <button className={btn} disabled={busy} onClick={() => void addAsset()}>
            {L('افزودن توکن', 'Add token')}
          </button>
          <span className="text-[11px] text-amber-400">
            {L('تعداد اعشار و آدرس بعداً قابل تغییر نیست؛ آن را در Tonviewer بررسی کنید.', 'Decimals and address cannot change later; double-check them on Tonviewer.')}
          </span>
        </div>
      </div>

      {/* markets */}
      <div className="overflow-x-auto">
        <table className="w-full text-xs" dir="ltr">
          <thead className="text-slate-500">
            <tr className="text-left">
              <th className="py-1 pr-2">Market</th>
              <th className="pr-2">Tick</th>
              <th className="pr-2">Lot</th>
              <th className="pr-2">Min</th>
              <th className="pr-2">Fees</th>
              <th className="pr-2">Status</th>
            </tr>
          </thead>
          <tbody>
            {markets.map((mk) => (
              <tr key={mk.symbol} className="border-t border-slate-800/70 text-slate-300">
                <td className="py-1.5 pr-2 font-semibold text-white">{mk.symbol}</td>
                <td className="pr-2">{formatUnits(mk.priceTick, mk.quoteDecimals)}</td>
                <td className="pr-2">{formatUnits(mk.qtyStep, mk.baseDecimals)}</td>
                <td className="pr-2">{formatUnits(mk.minOrder, mk.baseDecimals)}</td>
                <td className="pr-2">
                  <button className="text-sky-400 hover:underline" onClick={() => editFees(mk)}>
                    {mk.makerFeeBps}/{mk.takerFeeBps} bps
                  </button>
                </td>
                <td className="pr-2">
                  <select
                    className="rounded border border-slate-700 bg-slate-900 px-1 py-0.5"
                    value={mk.status}
                    disabled={busy}
                    onChange={(e) => setStatus(mk.symbol, e.target.value as MarketRow['status'])}
                  >
                    <option value="active">active</option>
                    <option value="cancel_only">cancel_only</option>
                    <option value="halted">halted</option>
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="grid gap-2 rounded-lg border border-slate-800 p-3 sm:grid-cols-4">
        <div className="sm:col-span-4 text-xs font-semibold text-slate-300">{L('ساخت بازار جدید', 'Create market')}</div>
        {(
          [
            ['base', 'Base (e.g. NEWT)'],
            ['quote', 'Quote (e.g. USDT)'],
            ['priceTick', L('گام قیمت (به quote)', 'Price tick (quote)')],
            ['qtyStep', L('گام مقدار (به base)', 'Lot size (base)')],
            ['minOrder', L('حداقل مقدار سفارش', 'Min order (base)')],
            ['minNotional', L('حداقل ارزش سفارش (quote)', 'Min order value (quote)')],
            ['makerFeeBps', 'Maker fee bps'],
            ['takerFeeBps', 'Taker fee bps'],
          ] as const
        ).map(([k, label]) => (
          <label key={k} className="block">
            <span className="mb-0.5 block text-[11px] text-slate-500">{label}</span>
            <input dir="ltr" className={input} value={nm[k]} onChange={(e) => setNm({ ...nm, [k]: k === 'base' || k === 'quote' ? e.target.value.toUpperCase() : e.target.value })} />
          </label>
        ))}
        <div className="sm:col-span-4">
          <button className={btn} disabled={busy} onClick={() => void addMarket()}>
            {L('ساخت بازار', 'Create market')}
          </button>
        </div>
      </div>
    </div>
  );
}
