import React, { useCallback, useEffect, useState } from 'react';
import { authedDelete, authedGet, authedPatch, authedPost } from '../firebase';
import { fitLot, fitTick, formatUnits, parseUnits, plainNumber, toInput } from '../lib/units';
import { usePager } from './admin/ui';
import { AdminMarketMakerPanel } from './AdminMarketMakerPanel';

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
  /** home network of the token: 'TON', 'BSC' or 'INTERNAL' */
  chain: string;
  /** extra deposit/withdraw networks (asset_networks), e.g. ['BSC'] */
  networks?: string[];
  bsc_contract?: string | null;
  /** live USD price and where it comes from */
  usd?: { price: number; source: string; disputed: string | null } | null;
}

const SOURCE_LABEL: Record<string, string> = {
  stable: 'stablecoin = $1',
  stonfi: 'STON.fi',
  binance: 'Binance',
  okx: 'OKX',
  dexscreener: 'DEX (DexScreener)',
};
const sourceLabel = (s: string) => s.split('+').map((x) => SOURCE_LABEL[x] || x).join(' + ');
const fmtUsd = (n: number) => plainNumber(n, 4);
interface MarketRow {
  symbol: string;
  base: string;
  quote: string;
  baseDecimals: number;
  quoteDecimals: number;
  /** price = value x 10^priceDecimals quote per whole base; can be above quoteDecimals for tiny prices */
  priceDecimals?: number;
  /** the live price has under 3 significant digits at this market's price decimals */
  priceTooCoarse?: boolean;
  priceTick: string;
  qtyStep: string;
  minOrder: string;
  minNotional: string;
  /** "0" = no limit */
  maxOrder?: string;
  makerFeeBps: number;
  takerFeeBps: number;
  maxImpactBps?: number;
  /** the market whose price impact limit this one uses (a project's second pair) */
  impactMarket?: string | null;
  status: 'active' | 'cancel_only' | 'halted';
}

interface PoolInfo {
  symbol: string;
  base: string;
  quote: string;
  baseDecimals: number;
  quoteDecimals: number;
  priceDecimals?: number;
  exists: boolean;
  enabled: boolean;
  baseReserve: string | null;
  quoteReserve: string | null;
  price: string | null;
  dailySellCap: string;
  paidToday: string;
  inventoryBase: string;
  inventoryQuote: string;
  /** 'oracle' = live market price; 'curve' = virtual (the reserves set the price) */
  priceMode: 'oracle' | 'curve';
  spreadBps: number;
  feed: { source: 'auto' | 'manual' | 'off'; manualPrice: string | null; maxJumpBps: number };
  live: { price: string; source: string; status: string; message: string | null; at: string } | null;
}

const NATIVE_ZERO = 'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c';
const isNativeContract = (c: string | null) => !c || !c.trim() || c.trim() === NATIVE_ZERO || /^0:0{64}$/.test(c.trim());

const input = 'w-full rounded-md border border-slate-700 bg-slate-900 px-2 py-1.5 text-xs text-white outline-none focus:border-sky-500';
const btn = 'rounded-md bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-50';

/** Admin: list tokens (any jetton) and open spot markets for them. */
export function AdminSpotPanel({ fa }: { fa: boolean }) {
  const L = (f: string, e: string) => (fa ? f : e);
  const [assets, setAssets] = useState<AssetRow[]>([]);
  const [markets, setMarkets] = useState<MarketRow[]>([]);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  /** market whose lot and order limits are being edited */
  const [sizing, setSizing] = useState<MarketRow | null>(null);
  const [na, setNa] = useState({ network: 'TON' as 'TON' | 'BSC', code: '', name: '', decimals: '9', contractAddress: '' });
  const [nm, setNm] = useState({ base: '', quote: 'USDT', priceTick: '0.000001', priceDecimals: '', qtyStep: '1', minOrder: '100', minNotional: '0.1', makerFeeBps: '10', takerFeeBps: '20' });

  const [view, setView] = useState<'tokens' | 'markets' | 'pool' | 'bot'>('tokens');
  const [find, setFind] = useState('');
  const wanted = (...names: string[]) => names.some((n) => n.toUpperCase().includes(find.trim().toUpperCase()));
  const assetPage = usePager(assets.filter((a) => wanted(a.code, a.name)), 15);
  const marketPage = usePager(markets.filter((m) => wanted(m.symbol)), 15);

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
    na.network === 'BSC'
      ? // one BSC listing serves both the spot market and BSC deposits/withdrawals (no second entry to add later)
        run(
          () => authedPost('/api/admin/bsc/networks', { asset: na.code, contract: na.contractAddress || 'native', name: na.name }),
          L('توکن BSC اضافه شد. واریز و برداشت آن را در بخش هات‌والت BSC روشن کنید.', 'BSC token added. Turn on its deposits/withdrawals in the BSC hot wallet section.'),
        )
      : run(
          () => authedPost('/api/admin/spot/assets', { code: na.code, name: na.name, decimals: Number(na.decimals), contractAddress: na.contractAddress }),
          L('توکن اضافه شد', 'Token added'),
        );

  const addMarket = () =>
    run(
      () =>
        authedPost('/api/admin/spot/markets', {
          ...nm,
          priceDecimals: nm.priceDecimals.trim() ? Number(nm.priceDecimals) : undefined,
          makerFeeBps: Number(nm.makerFeeBps),
          takerFeeBps: Number(nm.takerFeeBps),
        }),
      L('بازار ساخته شد (متوقف). برای شروع معامله آن را فعال کنید.', 'Market created (halted). Activate it to start trading.'),
    );

  const deleteAsset = async (a: AssetRow) => {
    const ok = window.confirm(
      L(
        `توکن ${a.code} از لیست حذف شود؟\nاگر هنوز کاربری موجودی ${a.code} دارد، سفارش باز یا برداشت نیمه‌کاره هست، یا بازارش فعال است، حذف انجام نمی‌شود.\nتوکنی که سابقه دارد پنهان و خاموش می‌شود ولی تاریخچه حسابداری آن باقی می‌ماند.`,
        `Remove ${a.code} from the listing?\nThis is refused while any user still holds ${a.code}, has an open order or unfinished withdrawal in it, or one of its markets is not halted.\nA token with history is hidden and switched off; its ledger history is kept.`,
      ),
    );
    if (!ok) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await authedDelete<{ mode: 'deleted' | 'delisted'; merged: number }>(`/api/admin/spot/assets/${encodeURIComponent(a.code)}`);
      if (!r.ok) {
        setMsg({ ok: false, text: r.data.error || 'Failed' });
        return;
      }
      const merged = r.data.merged ? L(` موجودی ${r.data.merged} حساب به GRAM منتقل شد.`, ` ${r.data.merged} balance(s) moved to GRAM.`) : '';
      setMsg({
        ok: true,
        text:
          (r.data.mode === 'deleted'
            ? L(`${a.code} کاملاً حذف شد.`, `${a.code} was deleted.`)
            : L(`${a.code} از لیست حذف شد (تاریخچه حفظ شد).`, `${a.code} was removed from the listing (history kept).`)) + merged,
      });
      await load();
    } finally {
      setBusy(false);
    }
  };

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

  const pdOf = (mk: MarketRow) => mk.priceDecimals ?? mk.quoteDecimals;

  const editTick = (mk: MarketRow) => {
    const pd = pdOf(mk);
    const priceTick = window.prompt(
      L(
        `گام قیمت ${mk.symbol} (به ${mk.quote}، حداکثر ${pd} رقم اعشار)`,
        `Price tick for ${mk.symbol} (in ${mk.quote}, up to ${pd} decimals)`,
      ),
      formatUnits(mk.priceTick, pd).replace(/,/g, ''),
    );
    if (priceTick === null || !priceTick.trim()) return;
    void run(() => authedPatch('/api/admin/spot/markets', { symbol: mk.symbol, priceTick: priceTick.trim() }), L('گام قیمت ذخیره شد', 'Price tick saved'));
  };

  const editPriceDecimals = (mk: MarketRow) => {
    const pd = pdOf(mk);
    if (mk.status !== 'halted') {
      window.alert(
        L(
          'برای تغییر تعداد اعشار قیمت، اول وضعیت بازار را halted کنید (سفارش‌های باز لغو می‌شوند). بعد از تغییر دوباره active کنید.',
          'To change the price decimals, set the market to halted first (open orders are cancelled). Set it back to active afterwards.',
        ),
      );
      return;
    }
    const v = window.prompt(
      L(
        `تعداد اعشار قیمت ${mk.symbol} (الان ${pd}، فقط بیشتر می‌شود، تا ۳۰). مثلاً برای قیمت 0.00000099 عدد 12 بدهید.`,
        `Price decimals for ${mk.symbol} (now ${pd}, can only go up, max 30). For a price like 0.00000099 use 12.`,
      ),
      String(Math.max(pd, 12)),
    );
    if (v === null || !v.trim()) return;
    void run(
      () => authedPatch('/api/admin/spot/markets', { symbol: mk.symbol, priceDecimals: Number(v) }),
      L('اعشار قیمت ذخیره شد. حالا گام قیمت را تنظیم کنید.', 'Price decimals saved. Now set the price tick.'),
    );
  };

  const autoFix = (mk: MarketRow) => {
    if (mk.status !== 'halted') {
      window.alert(L('اول وضعیت بازار را halted کنید، بعد «تنظیم خودکار» را بزنید و بعد دوباره active کنید.', 'Set the market to halted first, then auto-fix, then set it active again.'));
      return;
    }
    void run(async () => {
      const r = await authedPost<{ priceDecimals: number; priceTick: string; qtyStep: string; minOrder: string; error?: string }>(
        '/api/admin/spot/markets/auto-precision',
        { symbol: mk.symbol },
      );
      if (r.ok) {
        window.alert(
          L(
            `${mk.symbol}: اعشار قیمت ${r.data.priceDecimals}، Tick ${r.data.priceTick}، Lot ${r.data.qtyStep}، حداقل سفارش ${r.data.minOrder}.\nاندازه سفارش ربات را مضرب Lot جدید بگذارید، بعد بازار را active کنید.`,
            `${mk.symbol}: price decimals ${r.data.priceDecimals}, tick ${r.data.priceTick}, lot ${r.data.qtyStep}, min order ${r.data.minOrder}.\nSet the bot order size to a multiple of the new lot, then set the market active.`,
          ),
        );
      }
      return r;
    }, L('دقت بازار تنظیم شد', 'Market precision set'));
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

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex max-w-full gap-1 overflow-x-auto rounded-lg bg-slate-900 p-1 text-xs">
          {(
            [
              ['tokens', `${L('توکن‌ها', 'Tokens')} (${assets.length})`],
              ['markets', `${L('بازارها', 'Markets')} (${markets.length})`],
              ['pool', L('استخر و قیمت', 'Pool and price')],
              ['bot', L('ربات بازارساز', 'Market maker bot')],
            ] as const
          ).map(([id, label]) => (
            <button key={id} type="button" onClick={() => setView(id)} className={`flex-none cursor-pointer rounded-md px-3 py-1.5 font-semibold ${view === id ? 'bg-emerald-600 text-white' : 'text-slate-400 hover:text-white'}`}>
              {label}
            </button>
          ))}
        </div>
        {(view === 'tokens' || view === 'markets') && (
          <input className={`${input} !w-44`} dir="ltr" value={find} onChange={(e) => setFind(e.target.value)} placeholder={L('جستجوی توکن', 'Search token')} aria-label={L('جستجوی توکن', 'Search token')} />
        )}
      </div>

      {view === 'pool' && markets.length > 0 && <PoolPanel fa={fa} markets={markets} />}
      {view === 'bot' && markets.length > 0 && <AdminMarketMakerPanel fa={fa} />}

      {view === 'tokens' && (
      <>
      <div className="overflow-x-auto">
        <table className="w-full text-xs" dir="ltr">
          <thead className="text-slate-500">
            <tr className="text-left">
              <th className="py-1 pr-2">Token</th>
              <th className="pr-2">{L('شبکه', 'Network')}</th>
              <th className="pr-2">{L('قیمت زنده (USD)', 'Live price (USD)')}</th>
              <th className="pr-2">Decimals</th>
              <th className="pr-2">{L('واریز', 'Deposits')}</th>
              <th className="pr-2">{L('برداشت', 'Withdrawals')}</th>
              <th className="pr-2">{L('فعال', 'Active')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {assetPage.rows.map((a) => (
              <tr key={a.code} className="border-t border-slate-800/70 text-slate-300">
                <td className="py-1.5 pr-2">
                  <div className="font-semibold text-white">{a.code}</div>
                  <div className="max-w-[180px] truncate text-slate-500" title={a.contract_address || ''}>
                    {isNativeContract(a.contract_address)
                      ? a.chain === 'BSC'
                        ? L('کوین بومی شبکه BSC', 'BSC network native coin')
                        : L('کوین بومی شبکه TON', 'TON network native coin')
                      : a.contract_address}
                  </div>
                </td>
                <td className="pr-2">
                  <div className="flex flex-wrap gap-1">
                    {[a.chain, ...(a.networks || []).filter((n) => n !== a.chain)].map((n) => (
                      <span
                        key={n}
                        className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${n === 'BSC' ? 'bg-amber-500/15 text-amber-300' : 'bg-sky-500/15 text-sky-300'}`}
                      >
                        {n === 'BSC' ? 'BSC · BEP20' : n === 'TON' ? 'TON' : n}
                      </span>
                    ))}
                  </div>
                </td>
                <td className="pr-2">
                  {a.usd ? (
                    <div title={a.usd.disputed || ''}>
                      <span className={a.usd.disputed ? 'text-amber-300' : 'text-slate-200'}>${fmtUsd(a.usd.price)}</span>
                      <div className="text-[10px] text-slate-500">{sourceLabel(a.usd.source)}{a.usd.disputed ? ' ⚠' : ''}</div>
                    </div>
                  ) : (
                    <span className="text-slate-500">{L('بدون قیمت', 'no price')}</span>
                  )}
                </td>
                <td className="pr-2">{a.decimals}</td>
                {a.chain === 'BSC' ? (
                  <td colSpan={2} className="pr-2 text-[11px] text-amber-300/80">
                    {L('واریز/برداشت در بخش هات‌والت BSC', 'Deposits/withdrawals: BSC hot wallet section')}
                  </td>
                ) : (
                  (['deposits_enabled', 'withdrawals_enabled'] as const).map((k) => (
                    <td key={k} className="pr-2">
                      <input type="checkbox" checked={a[k]} disabled={busy} onChange={(e) => void patchAsset(a.code, { [k]: e.target.checked })} />
                    </td>
                  ))
                )}
                <td className="pr-2">
                  <input type="checkbox" checked={a.is_active} disabled={busy} onChange={(e) => void patchAsset(a.code, { is_active: e.target.checked })} />
                </td>
                <td className="text-right">
                  <button className="text-sky-400 hover:underline" onClick={() => editLimits(a)}>
                    {L('محدودیت‌ها', 'Limits')}
                  </button>
                  {a.code !== 'GRAM' && (
                    <button className="ml-3 text-rose-400 hover:underline disabled:opacity-50" disabled={busy} onClick={() => void deleteAsset(a)}>
                      {L('حذف', 'Delete')}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {assetPage.pager}
      </div>

      <div className="grid gap-2 rounded-lg border border-slate-800 p-3 sm:grid-cols-5">
        <div className="sm:col-span-5 flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold text-slate-300">{L('افزودن توکن', 'Add token')}</span>
          <div className="flex gap-1 rounded-md bg-slate-900 p-0.5 text-xs">
            {(['TON', 'BSC'] as const).map((n) => (
              <button
                key={n}
                onClick={() => setNa({ ...na, network: n, contractAddress: '' })}
                className={`rounded px-2.5 py-1 ${na.network === n ? (n === 'BSC' ? 'bg-amber-500 text-black' : 'bg-sky-600 text-white') : 'text-slate-400'}`}
              >
                {n === 'TON' ? L('شبکه TON (جتون)', 'TON network (jetton)') : L('شبکه BSC (BEP20)', 'BSC network (BEP20)')}
              </button>
            ))}
          </div>
        </div>
        <input className={input} placeholder="CODE" value={na.code} onChange={(e) => setNa({ ...na, code: e.target.value.toUpperCase() })} />
        <input className={input} placeholder={L('نام', 'Name')} value={na.name} onChange={(e) => setNa({ ...na, name: e.target.value })} />
        {na.network === 'TON' ? (
          <input className={input} placeholder="Decimals" value={na.decimals} onChange={(e) => setNa({ ...na, decimals: e.target.value })} />
        ) : (
          <div className="flex items-center text-[11px] text-slate-500">{L('اعشار خودکار از قرارداد خوانده می‌شود', 'Decimals are read from the contract')}</div>
        )}
        <input
          className={`${input} sm:col-span-2`}
          dir="ltr"
          placeholder={na.network === 'TON' ? L('آدرس جتون مستر', 'Jetton master address') : L('آدرس قرارداد 0x… (برای BNB خالی بگذارید)', 'Contract 0x… (empty for BNB)')}
          value={na.contractAddress}
          onChange={(e) => setNa({ ...na, contractAddress: e.target.value.trim() })}
        />
        <div className="sm:col-span-5 flex flex-wrap items-center gap-2">
          <button className={btn} disabled={busy} onClick={() => void addAsset()}>
            {L('افزودن توکن', 'Add token')}
          </button>
          <span className="text-[11px] text-amber-400">
            {na.network === 'TON'
              ? L('تعداد اعشار و آدرس بعداً قابل تغییر نیست؛ آن را در Tonviewer بررسی کنید.', 'Decimals and address cannot change later; double-check them on Tonviewer.')
              : L(
                  'آدرس را در BscScan بررسی کنید. همین یک بار کافی است: واریز و برداشت BSC هم از همین ثبت استفاده می‌کند.',
                  'Check the address on BscScan. Adding it once is enough: BSC deposits/withdrawals use this same listing.',
                )}
          </span>
        </div>
        <div className="sm:col-span-5 text-[11px] leading-5 text-slate-500">
          {L(
            'قیمت خودکار: کوین TON (GRAM) از STON.fi و صرافی‌های بزرگ، جتون‌های TON از STON.fi، BNB و توکن‌های بزرگ BSC از Binance/OKX، بقیه توکن‌های BSC از استخر PancakeSwap با DexScreener. توکنی که هیچ‌جا بازار ندارد را با قیمت دستی در بخش استخر تنظیم کنید.',
            'Automatic price: the TON coin (GRAM) from STON.fi and the big exchanges, TON jettons from STON.fi, BNB and big BSC tokens from Binance/OKX, other BSC tokens from their PancakeSwap pool via DexScreener. A token with no market anywhere gets a manual price in the pool section.',
          )}
        </div>
      </div>

      </>
      )}

      {view === 'markets' && (
      <>
      {sizing && (
        <MarketSizeForm
          key={sizing.symbol}
          fa={fa}
          mk={sizing}
          onClose={() => setSizing(null)}
          onSaved={() => {
            setSizing(null);
            setMsg({ ok: true, text: `${sizing.symbol}: ${L('ذخیره شد', 'Saved')}` });
            void load();
          }}
        />
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-xs" dir="ltr">
          <thead className="text-slate-500">
            <tr className="text-left">
              <th className="py-1 pr-2">Market</th>
              <th className="pr-2">Tick</th>
              <th className="pr-2">Price dp</th>
              <th className="pr-2">Lot</th>
              <th className="pr-2">Min (qty · value)</th>
              <th className="pr-2">Fees</th>
              <th className="pr-2">Max impact</th>
              <th className="pr-2">Status</th>
            </tr>
          </thead>
          <tbody>
            {marketPage.rows.map((mk) => (
              <tr key={mk.symbol} className="border-t border-slate-800/70 text-slate-300">
                <td className="py-1.5 pr-2 font-semibold text-white">{mk.symbol}</td>
                <td className="pr-2">
                  <button className="text-sky-400 hover:underline" disabled={busy} onClick={() => editTick(mk)}>
                    {formatUnits(mk.priceTick, pdOf(mk))}
                  </button>
                </td>
                <td className="pr-2">
                  <button className="text-sky-400 hover:underline" disabled={busy} onClick={() => editPriceDecimals(mk)}>
                    {pdOf(mk)}
                  </button>
                  {(mk.priceTooCoarse || mk.status === 'halted') && (
                    <button
                      className={`ms-1 rounded px-1 ${mk.priceTooCoarse ? 'bg-rose-700/40 text-rose-200' : 'text-slate-400 hover:text-sky-300'}`}
                      disabled={busy}
                      title={L('تنظیم خودکار اعشار قیمت، Tick، Lot و حداقل سفارش از روی قیمت زنده', 'Set price decimals, tick, lot and minimum from the live price')}
                      onClick={() => autoFix(mk)}
                    >
                      {mk.priceTooCoarse ? `⚠ ${L('تنظیم خودکار', 'auto-fix')}` : L('خودکار', 'auto')}
                    </button>
                  )}
                </td>
                <td className="pr-2">
                  <button className="text-sky-400 hover:underline" disabled={busy} onClick={() => setSizing(mk)}>
                    {formatUnits(mk.qtyStep, mk.baseDecimals)}
                  </button>
                </td>
                <td className="pr-2">
                  <button className="text-sky-400 hover:underline" disabled={busy} onClick={() => setSizing(mk)}>
                    {formatUnits(mk.minOrder, mk.baseDecimals)} · {formatUnits(mk.minNotional, mk.quoteDecimals)} {mk.quote}
                  </button>
                </td>
                <td className="pr-2">
                  <button className="text-sky-400 hover:underline" onClick={() => editFees(mk)}>
                    {mk.makerFeeBps}/{mk.takerFeeBps} bps
                  </button>
                </td>
                <td className="pr-2">
                  {mk.impactMarket ? (
                    <span className="text-slate-500" title={L(`از ${mk.impactMarket} می‌آید`, `Set on ${mk.impactMarket}`)}>
                      {(mk.maxImpactBps ?? 1000) / 100}% ({mk.impactMarket})
                    </span>
                  ) : (
                    <button className="text-sky-400 hover:underline" disabled={busy} onClick={() => setSizing(mk)}>
                      {(mk.maxImpactBps ?? 1000) / 100}%
                    </button>
                  )}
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
        {marketPage.pager}
      </div>

      <div className="grid gap-2 rounded-lg border border-slate-800 p-3 sm:grid-cols-4">
        <div className="sm:col-span-4 text-xs font-semibold text-slate-300">{L('ساخت بازار جدید', 'Create market')}</div>
        {(
          [
            ['base', 'Base (e.g. NEWT)'],
            ['quote', 'Quote (e.g. USDT)'],
            ['priceTick', L('گام قیمت (به quote)', 'Price tick (quote)')],
            ['priceDecimals', L('اعشار قیمت (خالی = اعشار quote)', 'Price decimals (blank = quote decimals)')],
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
      </>
      )}
    </div>
  );
}

/**
 * Lot, minimum and maximum of one market in one form. The minimum must be a multiple of the lot, so typing a smaller
 * minimum makes the lot (and, if needed, the price tick) follow; what will change is shown before saving.
 */
function MarketSizeForm({ fa, mk, onClose, onSaved }: { fa: boolean; mk: MarketRow; onClose: () => void; onSaved: () => void }) {
  const L = (f: string, e: string) => (fa ? f : e);
  const pd = mk.priceDecimals ?? mk.quoteDecimals;
  const [min, setMin] = useState(toInput(BigInt(mk.minOrder), mk.baseDecimals));
  const [value, setValue] = useState(toInput(BigInt(mk.minNotional), mk.quoteDecimals));
  const [max, setMax] = useState(toInput(BigInt(mk.maxOrder || '0'), mk.baseDecimals));
  const [impact, setImpact] = useState(String((mk.maxImpactBps ?? 1000) / 100));
  const impactBps = impact.trim() === '' ? NaN : Math.round(Number(impact) * 100);
  /** null = follows the minimum */
  const [lotTyped, setLotTyped] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const minU = parseUnits(min, mk.baseDecimals);
  const valueU = parseUnits(value, mk.quoteDecimals);
  const maxU = parseUnits(max, mk.baseDecimals);
  const oldLot = BigInt(mk.qtyStep);
  const lotU = lotTyped === null ? fitLot(minU ?? 0n, oldLot) : parseUnits(lotTyped, mk.baseDecimals);
  const oldTick = BigInt(mk.priceTick);
  // the tick is touched only together with the lot
  const tickU = lotU === null || lotU === oldLot ? oldTick : fitTick(oldTick, lotU, mk.baseDecimals + pd - mk.quoteDecimals);

  const problem =
    minU === null || minU <= 0n
      ? L(`حداقل مقدار باید عددی بزرگ‌تر از صفر با حداکثر ${mk.baseDecimals} رقم اعشار باشد.`, `The minimum amount must be above zero, with up to ${mk.baseDecimals} decimals.`)
      : valueU === null
        ? L(`حداقل ارزش باید عدد با حداکثر ${mk.quoteDecimals} رقم اعشار باشد.`, `The minimum value must be a number with up to ${mk.quoteDecimals} decimals.`)
        : lotU === null || lotU <= 0n
          ? L('Lot باید عددی بزرگ‌تر از صفر باشد.', 'The lot must be above zero.')
          : minU % lotU !== 0n
            ? L('حداقل مقدار باید مضرب Lot باشد.', 'The minimum amount must be a multiple of the lot.')
            : maxU === null || maxU % lotU !== 0n || (maxU > 0n && maxU < minU)
              ? L('حداکثر باید 0 یا مضرب Lot و بزرگ‌تر از حداقل باشد.', 'The maximum must be 0, or a multiple of the lot above the minimum.')
              : !(impactBps >= 10 && impactBps <= 9000)
                ? L('حد تغییر قیمت باید از 0.1 تا 90 درصد باشد.', 'The price impact limit must be from 0.1 to 90 percent.')
                : '';

  const save = async () => {
    if (problem || minU === null || valueU === null || maxU === null || lotU === null) return;
    setBusy(true);
    setError('');
    try {
      const r = await authedPatch<{ error?: string }>('/api/admin/spot/markets', {
        symbol: mk.symbol,
        minOrder: toInput(minU, mk.baseDecimals),
        minNotional: toInput(valueU, mk.quoteDecimals),
        maxOrder: toInput(maxU, mk.baseDecimals),
        ...(!mk.impactMarket && impactBps !== mk.maxImpactBps ? { maxImpactBps: impactBps } : {}),
        ...(lotU !== oldLot ? { qtyStep: toInput(lotU, mk.baseDecimals) } : {}),
        ...(tickU !== oldTick ? { priceTick: toInput(tickU, pd) } : {}),
      });
      if (r.ok) onSaved();
      else setError(r.data.error || 'Failed');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const field = (label: string, v: string, on: (x: string) => void) => (
    <label className="block">
      <span className="mb-0.5 block text-[11px] text-slate-500">{label}</span>
      <input dir="ltr" inputMode="decimal" className={input} value={v} onChange={(e) => on(e.target.value)} />
    </label>
  );
  const change = (name: string, from: bigint, to: bigint, d: number) => (
    <div>
      {name}: <bdi dir="ltr">{formatUnits(from, d)}</bdi> {L('می‌شود', 'becomes')} <bdi dir="ltr">{formatUnits(to, d)}</bdi>
    </div>
  );

  return (
    <div data-market-size className="space-y-2 rounded-lg border border-sky-500/40 bg-slate-900/60 p-3">
      <div className="text-xs font-semibold text-slate-200">
        {L('حداقل و حداکثر سفارش', 'Order limits')} <bdi dir="ltr">{mk.symbol}</bdi>
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {field(`${L('حداقل مقدار', 'Min amount')} (${mk.base})`, min, setMin)}
        {field(`${L('حداقل ارزش', 'Min value')} (${mk.quote})`, value, setValue)}
        {field(`${L('حداکثر مقدار، 0 = بدون سقف', 'Max amount, 0 = no limit')} (${mk.base})`, max, setMax)}
        {field(`${L('گام مقدار (Lot)', 'Lot size')} (${mk.base})`, lotTyped ?? (lotU === null ? '' : toInput(lotU, mk.baseDecimals)), setLotTyped)}
        {!mk.impactMarket && field(L('حداکثر تغییر قیمت در سفارش بازار (٪)', 'Max price impact of a market order (%)'), impact, setImpact)}
      </div>
      <div className="text-[11px] leading-5 text-slate-500">
        {mk.impactMarket
          ? L(`حد تغییر قیمت این بازار از ${mk.impactMarket} می‌آید.`, `The price impact limit of this market is the one of ${mk.impactMarket}.`)
          : L(
              'سفارش بازار وقتی قیمت را به این اندازه جابه‌جا کند متوقف می‌شود. هر کاربر می‌تواند در صفحه اسپات حد کمتری برای خودش بگذارد، نه بیشتر.',
              'A market order stops once it has moved the price this far. Each user can set a lower limit for themselves on the Spot page, never a higher one.',
            )}
      </div>
      {!problem && lotU !== null && (lotU !== oldLot || tickU !== oldTick) && (
        <div className="text-[11px] text-amber-300">
          {lotU !== oldLot && change('Lot', oldLot, lotU, mk.baseDecimals)}
          {tickU !== oldTick && change(L('گام قیمت (Tick)', 'Price tick'), oldTick, tickU, pd)}
        </div>
      )}
      {(problem || error) && <div className="text-xs text-rose-400">{problem || error}</div>}
      <div className="flex gap-2">
        <button className={btn} disabled={busy || !!problem} onClick={() => void save()}>
          {L('ذخیره', 'Save')}
        </button>
        <button className="px-3 py-1.5 text-xs text-slate-400 hover:text-slate-200" disabled={busy} onClick={onClose}>
          {L('انصراف', 'Cancel')}
        </button>
      </div>
    </div>
  );
}

/** Virtual pool (x * y = k) for one market: price, depth, daily cap and real inventory. */
function PoolPanel({ fa, markets }: { fa: boolean; markets: MarketRow[] }) {
  const L = (f: string, e: string) => (fa ? f : e);
  const [symbol, setSymbol] = useState('PAISA/USDT');
  const [info, setInfo] = useState<PoolInfo | null>(null);
  const [form, setForm] = useState({ baseReserve: '', quoteReserve: '', dailySellCap: '' });
  const [move, setMove] = useState({ asset: '', amount: '' });
  const [feed, setFeed] = useState({ source: 'auto', manualPrice: '', maxJumpBps: '1500', spreadBps: '40' });
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const r = await authedGet<PoolInfo>(`/api/admin/spot/pool?symbol=${encodeURIComponent(symbol)}`);
    if (!r.ok) {
      setMsg({ ok: false, text: r.data.error || 'Could not load pool' });
      return;
    }
    setInfo(r.data);
    setForm({
      baseReserve: r.data.baseReserve ? formatUnits(r.data.baseReserve, r.data.baseDecimals).replace(/,/g, '') : '',
      quoteReserve: r.data.quoteReserve ? formatUnits(r.data.quoteReserve, r.data.quoteDecimals).replace(/,/g, '') : '',
      dailySellCap: formatUnits(r.data.dailySellCap, r.data.quoteDecimals).replace(/,/g, ''),
    });
    // the asset picked for another market is not valid here
    setMove((mv) => ({ ...mv, asset: mv.asset === r.data.base || mv.asset === r.data.quote ? mv.asset : r.data.base }));
    setFeed({
      source: r.data.feed?.source ?? 'auto',
      manualPrice: r.data.feed?.manualPrice ? formatUnits(r.data.feed.manualPrice, r.data.priceDecimals ?? r.data.quoteDecimals).replace(/,/g, '') : '',
      maxJumpBps: String(r.data.feed?.maxJumpBps ?? 1500),
      spreadBps: String(r.data.spreadBps ?? 40),
    });
  }, [symbol]);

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

  // price the form would set: quote / base
  const newPrice = (() => {
    if (!info) return null;
    const x = parseUnits(form.baseReserve, info.baseDecimals);
    const y = parseUnits(form.quoteReserve, info.quoteDecimals);
    if (!x || !y) return null;
    return (y * 10n ** BigInt(info.baseDecimals + (info.priceDecimals ?? info.quoteDecimals) - info.quoteDecimals)) / x;
  })();

  return (
    <div className="space-y-3 rounded-lg border border-sky-900/60 bg-sky-950/20 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="text-xs font-semibold text-slate-200">{L('نقدینگی صرافی (استخر)', 'House liquidity (pool)')}</div>
        <select className="rounded border border-slate-700 bg-slate-900 px-1 py-0.5 text-xs" value={symbol} onChange={(e) => setSymbol(e.target.value)}>
          {markets.map((mk) => (
            <option key={mk.symbol} value={mk.symbol}>
              {mk.symbol}
            </option>
          ))}
        </select>
      </div>
      {msg && <div className={`text-xs ${msg.ok ? 'text-emerald-400' : 'text-rose-400'}`}>{msg.text}</div>}
      {info && (
        <div className="space-y-2 rounded-md border border-slate-800 bg-slate-900/40 p-2">
          <div className="text-[11px] font-semibold text-slate-300">{L('حالت قیمت این جفت', 'Price mode of this pair')}</div>
          <div className="grid grid-cols-2 gap-1 rounded-lg bg-slate-900 p-1 text-xs">
            {(['oracle', 'curve'] as const).map((md) => (
              <button
                key={md}
                disabled={busy || !info.exists}
                onClick={() =>
                  void run(
                    () => authedPatch('/api/admin/spot/pool', { symbol, priceMode: md }),
                    md === 'oracle' ? L('حالت بازار زنده فعال شد', 'Live market mode on') : L('حالت مجازی فعال شد', 'Virtual mode on'),
                  )
                }
                className={`rounded-md py-1.5 ${info.priceMode === md ? 'bg-sky-500 text-white' : 'text-slate-400 hover:text-slate-200'}`}
              >
                {md === 'oracle' ? L('بازار زنده', 'Live market') : L('مجازی (قیمت با نقدینگی)', 'Virtual (price from reserves)')}
              </button>
            ))}
          </div>
          <p className="text-[11px] text-slate-400">
            {info.priceMode === 'oracle'
              ? L(
                  'قیمت از بازار جهانی می‌آید (صرافی‌های بزرگ، STON.fi یا DexScreener) و هر چند ثانیه به‌روز می‌شود. صرافی با همین قیمت طرف معامله است: نصف اسپرد بالاتر می‌فروشد و نصف اسپرد پایین‌تر می‌خرد. ذخیره‌های پایین فقط «عمق» را تعیین می‌کنند (هرچه بزرگ‌تر، لغزش قیمت در سفارش‌های بزرگ کمتر). اگر قیمت بیرونی قطع شود یا ناگهان جهش کند، صرافی تا تأیید قیمت معامله نمی‌کند.',
                  'The price comes from the global market (big exchanges, STON.fi or DexScreener) and updates every few seconds. The exchange trades at that price: it sells half the spread above and buys half the spread below. The reserves below only set the depth (bigger = less slippage on big orders). If the outside price stops or jumps suddenly, the house pauses until the price is confirmed.',
                )
              : L(
                  'قیمت را خودتان با ذخیره‌ها تعیین می‌کنید (قیمت = ذخیره ' + info.quote + ' ÷ ذخیره ' + info.base + ') و فقط با معاملات همین صرافی تغییر می‌کند. برای توکنی که هیچ بازار بیرونی ندارد.',
                  'You set the price with the reserves (price = ' + info.quote + ' reserve ÷ ' + info.base + ' reserve) and only trades here move it. For a token with no outside market.',
                )}
          </p>
          <div className="grid gap-2 text-xs sm:grid-cols-4" dir="ltr">
            <label className="block">
              <span className="mb-0.5 block text-[11px] text-slate-500">{L('منبع قیمت', 'Price source')}</span>
              <select className={input} value={feed.source} onChange={(e) => setFeed({ ...feed, source: e.target.value })}>
                <option value="auto">{L('بازار جهانی (خودکار)', 'Global market (auto)')}</option>
                <option value="manual">{L('قیمت دستی', 'Manual price')}</option>
                <option value="off">{L('خاموش', 'Off')}</option>
              </select>
            </label>
            <label className="block">
              <span className="mb-0.5 block text-[11px] text-slate-500">{L('قیمت دستی', 'Manual price')} ({info.quote})</span>
              <input dir="ltr" className={input} value={feed.manualPrice} onChange={(e) => setFeed({ ...feed, manualPrice: e.target.value })} />
            </label>
            <label className="block">
              <span className="mb-0.5 block text-[11px] text-slate-500">{L('اسپرد کل (bps، ۴۰ = ۰٫۴٪)', 'Total spread (bps, 40 = 0.4%)')}</span>
              <input dir="ltr" className={input} value={feed.spreadBps} onChange={(e) => setFeed({ ...feed, spreadBps: e.target.value })} />
            </label>
            <label className="block">
              <span className="mb-0.5 block text-[11px] text-slate-500">{L('محافظ جهش قیمت (bps)', 'Price jump guard (bps)')}</span>
              <input dir="ltr" className={input} value={feed.maxJumpBps} onChange={(e) => setFeed({ ...feed, maxJumpBps: e.target.value })} />
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="text-slate-400" dir="ltr">
              {L('قیمت زنده', 'Live price')}:{' '}
              {info.live ? `${formatUnits(info.live.price, info.priceDecimals ?? info.quoteDecimals)} ${info.quote} · ${info.live.source} · ${info.live.status}` : L('ندارد', 'none')}
              {info.live?.message ? ` (${info.live.message})` : ''}
            </span>
            <button
              className={btn}
              disabled={busy}
              onClick={() =>
                void run(
                  () =>
                    authedPatch('/api/admin/spot/pool', {
                      symbol,
                      feed: { source: feed.source, manualPrice: feed.manualPrice, maxJumpBps: feed.maxJumpBps },
                      ...(info.exists ? { spreadBps: feed.spreadBps } : {}),
                    }),
                  L('تنظیمات قیمت ذخیره شد', 'Price settings saved'),
                )
              }
            >
              {L('ذخیره تنظیمات قیمت', 'Save price settings')}
            </button>
          </div>
        </div>
      )}
      {info && (
        <>
          <div className="grid gap-2 text-xs sm:grid-cols-4" dir="ltr">
            <Info
              k={info.priceMode === 'oracle' ? L('قیمت بازار', 'Market price') : L('قیمت فعلی', 'Price now')}
              v={
                info.priceMode === 'oracle'
                  ? info.live ? `${formatUnits(info.live.price, info.priceDecimals ?? info.quoteDecimals)} ${info.quote}` : '-'
                  : info.price ? `${formatUnits(info.price, info.priceDecimals ?? info.quoteDecimals)} ${info.quote}` : '-'
              }
            />
            <Info k={L('وضعیت', 'Status')} v={info.enabled ? L('فعال', 'enabled') : L('خاموش', 'disabled')} />
            <Info k={`${L('موجودی واقعی', 'Real inventory')} ${info.base}`} v={formatUnits(info.inventoryBase, info.baseDecimals, 2)} />
            <Info k={`${L('موجودی واقعی', 'Real inventory')} ${info.quote}`} v={formatUnits(info.inventoryQuote, info.quoteDecimals, 2)} />
            <Info k={L('پرداخت امروز به فروشنده‌ها', 'Paid to sellers today')} v={`${formatUnits(info.paidToday, info.quoteDecimals, 2)} / ${formatUnits(info.dailySellCap, info.quoteDecimals, 2)} ${info.quote}`} />
          </div>
          <div className="grid gap-2 sm:grid-cols-3">
            <label className="block">
              <span className="mb-0.5 block text-[11px] text-slate-500">{info.priceMode === 'oracle' ? L('عمق', 'Depth') : L('ذخیره مجازی', 'Virtual reserve')} {info.base} (x)</span>
              <input dir="ltr" className={input} value={form.baseReserve} onChange={(e) => setForm({ ...form, baseReserve: e.target.value })} />
            </label>
            <label className="block">
              <span className="mb-0.5 block text-[11px] text-slate-500">{info.priceMode === 'oracle' ? L('عمق', 'Depth') : L('ذخیره مجازی', 'Virtual reserve')} {info.quote} (y)</span>
              <input dir="ltr" className={input} value={form.quoteReserve} onChange={(e) => setForm({ ...form, quoteReserve: e.target.value })} />
            </label>
            <label className="block">
              <span className="mb-0.5 block text-[11px] text-slate-500">{L('سقف پرداخت روزانه به فروشنده‌ها', 'Daily payout cap to sellers')} ({info.quote})</span>
              <input dir="ltr" className={input} value={form.dailySellCap} onChange={(e) => setForm({ ...form, dailySellCap: e.target.value })} />
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {info.priceMode === 'curve' && (
              <span className="text-slate-400" dir="ltr">
                {L('قیمت جدید', 'New price')}: {newPrice !== null ? `${formatUnits(newPrice, info.priceDecimals ?? info.quoteDecimals)} ${info.quote}` : '-'}
              </span>
            )}
            <button
              className={btn}
              disabled={busy}
              onClick={() =>
                void run(() => authedPatch('/api/admin/spot/pool', { symbol, ...form }), L('استخر ذخیره شد', 'Pool saved'))
              }
            >
              {L('ذخیره', 'Save')}
            </button>
            <button
              className={btn}
              disabled={busy || !info.exists}
              onClick={() =>
                void run(
                  () => authedPatch('/api/admin/spot/pool', { symbol, enabled: !info.enabled }),
                  info.enabled ? L('استخر خاموش شد', 'Pool disabled') : L('استخر فعال شد', 'Pool enabled'),
                )
              }
            >
              {info.enabled ? L('خاموش کردن استخر', 'Disable pool') : L('فعال کردن استخر', 'Enable pool')}
            </button>
          </div>
          <div className="flex flex-wrap items-end gap-2 border-t border-slate-800 pt-3 text-xs">
            <select className="rounded border border-slate-700 bg-slate-900 px-1 py-1" value={move.asset} onChange={(e) => setMove({ ...move, asset: e.target.value })}>
              <option value={info.base}>{info.base}</option>
              <option value={info.quote}>{info.quote}</option>
            </select>
            <input dir="ltr" className={`${input} w-36`} placeholder={L('مقدار', 'Amount')} value={move.amount} onChange={(e) => setMove({ ...move, amount: e.target.value })} />
            <button
              className={btn}
              disabled={busy}
              onClick={() =>
                void run(
                  () => authedPost('/api/admin/spot/pool/inventory', { symbol, asset: move.asset, amount: move.amount, direction: 'fund' }),
                  L('به موجودی استخر واریز شد', 'Moved into the pool'),
                )
              }
            >
              {L('واریز از حساب من به استخر', 'Fund pool from my balance')}
            </button>
            <button
              className="rounded-md border border-slate-600 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-50"
              disabled={busy}
              onClick={() =>
                void run(
                  () => authedPost('/api/admin/spot/pool/inventory', { symbol, asset: move.asset, amount: move.amount, direction: 'withdraw' }),
                  L('از استخر به حساب شما برگشت', 'Moved back to your balance'),
                )
              }
            >
              {L('برداشت از استخر به حساب من', 'Withdraw to my balance')}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function Info({ k, v }: { k: string; v: string }) {
  return (
    <div className="rounded-md bg-slate-900/70 px-2 py-1.5">
      <div className="text-[10px] text-slate-500">{k}</div>
      <div className="text-slate-200">{v}</div>
    </div>
  );
}
