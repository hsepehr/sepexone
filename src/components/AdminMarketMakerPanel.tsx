import React, { useCallback, useEffect, useState } from 'react';
import { authedGet, authedPatch, authedPost } from '../firebase';
import { formatUnits } from '../lib/units';

interface MmConfig {
  ownerId?: string;
  enabled: boolean;
  priceSource: 'stonfi' | 'amm' | 'manual' | 'linked';
  manualPrice: string | null;
  spreadBps: number;
  levelStepBps: number;
  levels: number;
  orderSize: string;
  bidBudgetQuote: string;
  askBudgetBase: string;
  maxBaseInventory: string;
  minBaseInventory: string;
  requoteBps: number;
  maxJumpBps: number;
}
interface MmMarket {
  symbol: string;
  base: string;
  quote: string;
  baseDecimals: number;
  quoteDecimals: number;
  priceDecimals?: number;
  marketStatus: string;
  config: MmConfig;
  status: {
    state: string;
    message: string | null;
    refPrice: string | null;
    refAt: string | null;
    quotedPrice: string | null;
    bids: number;
    asks: number;
    updatedAt: string;
  } | null;
}
interface MmOverview {
  owner: string;
  runner: { heartbeatAt: string; alive: boolean; idle?: boolean; version: string | null; outdated?: boolean } | null;
  balances: { asset: string; decimals: number; available: string; locked: string }[];
  markets: MmMarket[];
}

const input = 'w-full rounded-md border border-slate-700 bg-slate-900 px-2 py-1.5 text-xs text-white outline-none focus:border-sky-500';
const btn = 'rounded-md bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-50';
const plain = (v: string | null, d: number) => (v ? formatUnits(v, d).replace(/,/g, '') : '');

type Form = Record<
  'priceSource' | 'manualPrice' | 'spreadBps' | 'levelStepBps' | 'levels' | 'orderSize' | 'bidBudgetQuote' | 'askBudgetBase' | 'maxBaseInventory' | 'minBaseInventory' | 'requoteBps' | 'maxJumpBps',
  string
>;

function toForm(m: MmMarket): Form {
  const c = m.config;
  return {
    priceSource: c.priceSource,
    manualPrice: plain(c.manualPrice, m.priceDecimals ?? m.quoteDecimals),
    spreadBps: String(c.spreadBps),
    levelStepBps: String(c.levelStepBps),
    levels: String(c.levels),
    orderSize: plain(c.orderSize, m.baseDecimals),
    bidBudgetQuote: plain(c.bidBudgetQuote, m.quoteDecimals),
    askBudgetBase: plain(c.askBudgetBase, m.baseDecimals),
    maxBaseInventory: plain(c.maxBaseInventory, m.baseDecimals),
    minBaseInventory: plain(c.minBaseInventory, m.baseDecimals),
    requoteBps: String(c.requoteBps),
    maxJumpBps: String(c.maxJumpBps),
  };
}

/** Admin: the spot market-maker bot (one internal account, real resting orders, no self-trading). */
export function AdminMarketMakerPanel({ fa }: { fa: boolean }) {
  const L = (f: string, e: string) => (fa ? f : e);
  const [ov, setOv] = useState<MmOverview | null>(null);
  const [symbol, setSymbol] = useState('');
  const [form, setForm] = useState<Form | null>(null);
  const [move, setMove] = useState({ asset: 'USDT', amount: '' });
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadedAt, setLoadedAt] = useState<Date | null>(null);

  const load = useCallback(async (resetForm = false) => {
    const r = await authedGet<MmOverview>('/api/admin/spot/mm');
    if (!r.ok) {
      setMsg({ ok: false, text: r.data.error || 'Could not load the market maker' });
      return;
    }
    setOv(r.data);
    setLoadedAt(new Date());
    setSymbol((s) => s || r.data.markets.find((m) => m.marketStatus === 'active')?.symbol || r.data.markets[0]?.symbol || '');
    if (resetForm) setForm(null);
  }, []);

  useEffect(() => {
    // no automatic refresh: this page is often left open, and every load wakes the database
    void load();
  }, [load]);

  const mk = ov?.markets.find((m) => m.symbol === symbol) || null;
  useEffect(() => {
    if (mk && !form) setForm(toForm(mk));
  }, [mk, form]);

  const run = async (fn: () => Promise<{ ok: boolean; data: { error?: string } }>, okText: string, resetForm = false) => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await fn();
      setMsg(r.ok ? { ok: true, text: okText } : { ok: false, text: r.data.error || 'Failed' });
      if (r.ok) await load(resetForm);
    } finally {
      setBusy(false);
    }
  };

  const stateLabel = (s: string) =>
    ({
      off: L('خاموش', 'off'),
      quoting: L('فعال، سفارش‌ها روی بازار', 'quoting'),
      stale: L('قیمت موقتاً نمی‌رسد', 'price feed late'),
      no_price: L('قیمت نیست، سفارش‌ها جمع شد', 'no price, orders pulled'),
      price_jump: L('پرش قیمت، منتظر تأیید', 'price jump, waiting'),
      market_closed: L('بازار بسته است', 'market closed'),
      error: L('خطا', 'error'),
      exit_done: L('پروژه خارج شد، ربات متوقف', 'project left, bot stopped'),
    })[s] || s;

  const assets = Array.from(new Set((ov?.markets || []).flatMap((m) => [m.base, m.quote])));

  const field = (k: keyof Form, label: string, hint?: string) =>
    form && (
      <label className="block" key={k}>
        <span className="mb-0.5 block text-[11px] text-slate-500">{label}</span>
        <input dir="ltr" className={input} value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value })} />
        {hint && <span className="mt-0.5 block text-[10px] text-slate-600">{hint}</span>}
      </label>
    );

  return (
    <div className="space-y-3 rounded-lg border border-emerald-900/60 bg-emerald-950/10 p-3">
      {ov?.runner?.outdated && (
        <div className="rounded-md border border-rose-500/50 bg-rose-500/10 p-2 text-xs leading-5 text-rose-200">
          {L(
            'نسخه ربات (سرویس sepex-signer) قدیمی است و اعشار قیمت بازارها را نمی‌شناسد. در Cloud Shell فرمان همیشگی signer را دوباره اجرا کنید: ',
            'The bot (sepex-signer service) runs an old version that does not know market price decimals. Re-run the usual signer command in Cloud Shell: ',
          )}
          <code dir="ltr" className="break-all text-rose-100">bash &lt;(curl -fsSL https://raw.githubusercontent.com/hsepehr/sepexone/main/scripts/hot-wallet-setup.sh)</code>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-semibold text-slate-200">{L('ربات بازارساز (Market maker)', 'Market-maker bot')}</div>
        <div className="flex items-center gap-2 text-[11px]">
          <span className={ov?.runner?.alive ? 'text-emerald-400' : 'text-rose-400'}>
            {ov?.runner?.alive && ov.runner.idle
              ? L('ربات آماده است (بازاری روشن نیست؛ بعد از روشن کردن، تا ۳۰ دقیقه شروع می‌کند)', 'bot ready (no market on; starts within 30 min of switching one on)')
              : ov?.runner?.alive
              ? L('ربات در حال اجراست', 'bot process running')
              : L('ربات اجرا نمی‌شود (سرویس sepex-signer را بررسی کنید)', 'bot process not running (check sepex-signer)')}
          </span>
          {loadedAt && (
            <span className="text-slate-500">
              {L('آخرین به‌روزرسانی', 'updated')} <span dir="ltr">{loadedAt.toLocaleTimeString()}</span>
            </span>
          )}
          <button
            className="rounded-md bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700 disabled:opacity-50"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void load().finally(() => setBusy(false));
            }}
          >
            {L('تازه کردن', 'Refresh')}
          </button>
          <button
            className="rounded-md bg-rose-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-600 disabled:opacity-50"
            disabled={busy}
            onClick={() => {
              if (!window.confirm(L('ربات در همه بازارها خاموش و همه سفارش‌هایش لغو شود؟', 'Switch the bot off everywhere and cancel all its orders?'))) return;
              void run(() => authedPost('/api/admin/spot/mm/stop', {}), L('ربات متوقف شد', 'Bot stopped'), true);
            }}
          >
            {L('توقف فوری', 'Emergency stop')}
          </button>
        </div>
      </div>
      <p className="text-[11px] text-slate-400">
        {L(
          'ربات با یک حساب داخلی جدا کار می‌کند که از موجودی صرافی خودتان پر می‌شود. فقط سفارش Post-only می‌گذارد: هیچ‌وقت خودش خریدار یا فروشنده فوری نیست، با خودش معامله نمی‌کند و حجم جعلی نمی‌سازد. هر معامله‌اش یک کاربر واقعی در طرف دیگر دارد.',
          'The bot trades from one separate internal account that you fund from your own exchange balance. It only places post-only orders: it never takes liquidity, never trades with itself and never fakes volume. Every bot trade has a real user on the other side.',
        )}
      </p>
      {msg && <div className={`text-xs ${msg.ok ? 'text-emerald-400' : 'text-rose-400'}`}>{msg.text}</div>}

      {ov && (
        <>
          {/* balances and funding */}
          <div className="grid gap-2 text-xs sm:grid-cols-4" dir="ltr">
            {ov.balances.length === 0 && <div className="text-slate-500">{L('حساب ربات خالی است', 'The bot account is empty')}</div>}
            {ov.balances.map((b) => (
              <div key={b.asset} className="rounded-md bg-slate-900/70 px-2 py-1.5">
                <div className="text-[10px] text-slate-500">{b.asset}</div>
                <div className="text-slate-200">
                  {formatUnits(b.available, b.decimals, 4)} <span className="text-slate-500">+ {formatUnits(b.locked, b.decimals, 4)} {L('در سفارش', 'in orders')}</span>
                </div>
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-end gap-2 text-xs">
            <select className="rounded border border-slate-700 bg-slate-900 px-1 py-1" value={move.asset} onChange={(e) => setMove({ ...move, asset: e.target.value })}>
              {assets.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
            <input dir="ltr" className={`${input} w-36`} placeholder={L('مقدار', 'Amount')} value={move.amount} onChange={(e) => setMove({ ...move, amount: e.target.value })} />
            <button
              className={btn}
              disabled={busy}
              onClick={() => void run(() => authedPost('/api/admin/spot/mm/funds', { ...move, direction: 'fund' }), L('به حساب ربات واریز شد', 'Moved to the bot'))}
            >
              {L('واریز از حساب من به ربات', 'Fund bot from my balance')}
            </button>
            <button
              className="rounded-md border border-slate-600 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-50"
              disabled={busy}
              onClick={() => void run(() => authedPost('/api/admin/spot/mm/funds', { ...move, direction: 'withdraw' }), L('به حساب شما برگشت', 'Moved back to your balance'))}
            >
              {L('برداشت از ربات به حساب من', 'Withdraw to my balance')}
            </button>
          </div>

          {/* per market */}
          <div className="flex flex-wrap items-center gap-2 border-t border-slate-800 pt-3">
            <select
              className="rounded border border-slate-700 bg-slate-900 px-1 py-0.5 text-xs"
              value={symbol}
              onChange={(e) => {
                setSymbol(e.target.value);
                setForm(null);
              }}
            >
              {ov.markets.map((m) => (
                <option key={m.symbol} value={m.symbol}>
                  {m.symbol} {m.config.enabled ? '●' : ''}
                </option>
              ))}
            </select>
            {mk && (
              <button
                className={btn}
                disabled={busy}
                onClick={() =>
                  void run(
                    () => authedPatch('/api/admin/spot/mm', { symbol, ...(mk.config.enabled ? {} : form || {}), enabled: !mk.config.enabled }),
                    mk.config.enabled ? L('ربات در این بازار خاموش شد', 'Bot switched off here') : L('ربات در این بازار روشن شد', 'Bot switched on here'),
                    true,
                  )
                }
              >
                {mk.config.enabled ? L('خاموش کردن در این بازار', 'Switch off here') : L('ذخیره و روشن کردن', 'Save and switch on')}
              </button>
            )}
          </div>

          {mk && (
            <div className="grid gap-2 text-xs sm:grid-cols-4" dir="ltr">
              <Info k={L('وضعیت', 'State')} v={mk.status ? stateLabel(mk.status.state) : L('هنوز اجرا نشده', 'not run yet')} />
              <Info k={L('قیمت مرجع', 'Reference price')} v={mk.status?.refPrice ? `${formatUnits(mk.status.refPrice, mk.priceDecimals ?? mk.quoteDecimals)} ${mk.quote}` : '-'} />
              <Info k={L('سفارش‌های باز (خرید / فروش)', 'Open orders (bids / asks)')} v={mk.status ? `${mk.status.bids} / ${mk.status.asks}` : '-'} />
              <Info k={L('آخرین اجرا', 'Last run')} v={mk.status ? new Date(mk.status.updatedAt).toLocaleTimeString() : '-'} />
              {mk.status?.message && <div className="sm:col-span-4 text-[11px] text-amber-400">{mk.status.message}</div>}
              {mk.config.ownerId && mk.config.ownerId !== 'market_maker' && (
                <div className="sm:col-span-4 text-[11px] text-sky-300">
                  {L(
                    `این بازار از حساب نقدینگی خود پروژه (${mk.config.ownerId}) معامله می‌کند، نه از موجودی ربات صرافی. بودجه‌ها از همان حساب است.`,
                    `This market trades from the project's own liquidity account (${mk.config.ownerId}), not the exchange bot balance. Budgets come from that account.`,
                  )}
                </div>
              )}
              {mk.marketStatus !== 'active' && (
                <div className="sm:col-span-4 text-[11px] text-amber-400">{L('این بازار فعال نیست؛ ربات در آن سفارش نمی‌گذارد.', 'This market is not active; the bot will not quote it.')}</div>
              )}
            </div>
          )}

          {mk && form && (
            <>
              <div className="grid gap-2 sm:grid-cols-4">
                <label className="block">
                  <span className="mb-0.5 block text-[11px] text-slate-500">{L('منبع قیمت', 'Price source')}</span>
                  <select className={input} value={form.priceSource} onChange={(e) => setForm({ ...form, priceSource: e.target.value })}>
                    <option value="stonfi">{L('قیمت زندهٔ بازار', 'Live market price')}</option>
                    <option value="amm">{L('استخر مجازی همین بازار', 'This market’s virtual pool')}</option>
                    <option value="manual">{L('قیمت دستی', 'Manual price')}</option>
                    <option value="linked">{L('پیوسته به جفت اصلی پروژه (× نرخ گرام/تتر)', 'Linked to the project’s main pair (× GRAM/USDT)')}</option>
                  </select>
                </label>
                {form.priceSource === 'manual' && field('manualPrice', `${L('قیمت دستی', 'Manual price')} (${mk.quote})`)}
                {field('spreadBps', L('اسپرد کل (bps، 100 = 1٪)', 'Total spread (bps, 100 = 1%)'))}
                {field('levels', L('تعداد پله در هر طرف (1 تا 20)', 'Levels per side (1-20)'))}
                {field('levelStepBps', L('فاصله پله‌ها (bps)', 'Gap between levels (bps)'))}
                {field('orderSize', `${L('اندازه هر سفارش', 'Size per order')} (${mk.base})`)}
                {field('bidBudgetQuote', `${L('سقف پول برای خریدها', 'Max in buy orders')} (${mk.quote})`, L('0 = خرید نمی‌کند', '0 = no buy orders'))}
                {field('askBudgetBase', `${L('سقف توکن برای فروش‌ها', 'Max in sell orders')} (${mk.base})`, L('0 = فروش نمی‌گذارد', '0 = no sell orders'))}
                {field('maxBaseInventory', `${L('حداکثر موجودی', 'Max holding')} ${mk.base}`, L('بالاتر از این، خرید متوقف می‌شود. 0 = بدون سقف', 'Stops buying above this. 0 = no limit'))}
                {field('minBaseInventory', `${L('حداقل موجودی', 'Min holding')} ${mk.base}`, L('پایین‌تر از این، فروش متوقف می‌شود', 'Stops selling below this'))}
                {field('requoteBps', L('جابجایی سفارش‌ها بعد از تغییر قیمت (bps)', 'Move orders after a price change of (bps)'))}
                {field('maxJumpBps', L('محافظ پرش قیمت (bps)', 'Price jump guard (bps)'))}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  className={btn}
                  disabled={busy}
                  onClick={() => void run(() => authedPatch('/api/admin/spot/mm', { symbol, ...form }), L('تنظیمات ذخیره شد', 'Settings saved'), true)}
                >
                  {L('ذخیره تنظیمات', 'Save settings')}
                </button>
                <span className="text-[11px] text-slate-500">
                  {L(
                    'نمونه: اسپرد 100 و فاصله 50 یعنی بهترین خرید 0.5٪ زیر قیمت، بهترین فروش 0.5٪ بالای قیمت، و هر پله بعدی 0.5٪ دورتر.',
                    'Example: spread 100 and gap 50 put the best bid 0.5% under the price, the best ask 0.5% above, and each next level 0.5% further out.',
                  )}
                </span>
              </div>
            </>
          )}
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
