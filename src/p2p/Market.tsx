import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { BadgeCheck, Clock, Lock, RefreshCw } from 'lucide-react';
import { startAutoRefresh } from '../lib/autoRefresh';
import { api, countriesForCurrency, CURRENCIES, currencyFlag, fiatDec, fmtAsset, fmtFiat, fmtPrice, parseUnits, when, type MarketAd, type Me, type MethodTag } from './lib';
import { Avatar, Badge, Btn, Card, Empty, ErrorText, Field, Input, MethodTags, Modal, Notice, Num, Presence, Seg, Select, StatsLine, cx, useL } from './ui';
import { dateLocale, regionName } from '../i18n';

export interface MarketProps {
  me: Me | null;
  signedIn: boolean;
  onOpenOrder: (id: string) => void;
  onNeedSetup: () => void;
}

export function Market({ me, signedIn, onOpenOrder, onNeedSetup }: MarketProps) {
  const { L } = useL();
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  const assets = me?.assets.length ? me.assets.map((a) => a.code) : ['USDT'];
  const [asset, setAsset] = useState(assets[0]);
  const [fiat, setFiat] = useState(me?.profile?.fiat || me?.suggested.fiat || 'USD');
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState('');
  const [merchant, setMerchant] = useState(false);
  const [methods, setMethods] = useState<Array<MethodTag & { country: string }>>([]);
  const [ads, setAds] = useState<MarketAd[] | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [error, setError] = useState('');
  const [trade, setTrade] = useState<MarketAd | null>(null);

  useEffect(() => {
    if (me?.profile?.fiat) setFiat(me.profile.fiat);
    else if (me?.suggested.fiat) setFiat(me.suggested.fiat);
  }, [me?.profile?.fiat, me?.suggested.fiat]);

  useEffect(() => {
    api<{ methods: Array<MethodTag & { country: string }> }>('/api/p2p/methods')
      .then((r) => setMethods(r.methods))
      .catch(() => {});
  }, []);
  const fiatMethods = useMemo(() => {
    const cc = new Set(countriesForCurrency(fiat));
    return methods.filter((m) => cc.has(m.country) || fiat === 'USD');
  }, [methods, fiat]);

  const load = useCallback(async () => {
    setError('');
    const qs = new URLSearchParams({ side, asset, fiat });
    if (amount && parseUnits(amount, fiatDec(fiat))) qs.set('amount', amount);
    if (method) qs.set('method', method);
    if (merchant) qs.set('merchant', '1');
    try {
      const r = await api<{ enabled: boolean; ads: MarketAd[] }>(`/api/p2p/market?${qs}`);
      setEnabled(r.enabled);
      setAds(r.ads);
    } catch (e) {
      setError((e as Error).message);
      setAds([]);
    }
  }, [side, asset, fiat, amount, method, merchant]);

  useEffect(() => {
    setAds(null);
    const t = setTimeout(load, amount ? 400 : 0);
    const stop = startAutoRefresh(load, 30_000);
    return () => {
      clearTimeout(t);
      stop();
    };
  }, [load, amount]);

  const act = (ad: MarketAd) => {
    if (!signedIn || !me?.profile || !me.countryOpen) return onNeedSetup();
    setTrade(ad);
  };
  const actionLabel = side === 'buy' ? L('Buy {0}', 'خرید {0}', asset) : L('Sell {0}', 'فروش {0}', asset);

  return (
    <div>
      <div className="flex flex-wrap items-center gap-3">
        <Seg
          value={side}
          onChange={setSide}
          options={[
            { value: 'buy', label: L('Buy', 'خرید'), tone: 'buy' },
            { value: 'sell', label: L('Sell', 'فروش'), tone: 'sell' },
          ]}
        />
        <div className="flex gap-1">
          {assets.map((a) => (
            <button
              key={a}
              onClick={() => setAsset(a)}
              className={cx('rounded-lg px-3.5 py-1.5 text-sm font-semibold', asset === a ? 'border border-[#1c2742] bg-[#111a2e] text-white' : 'text-slate-400')}
            >
              {a}
            </button>
          ))}
        </div>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-2 md:flex md:flex-wrap">
        <div className="relative md:w-48">
          <Input inputMode="decimal" placeholder={L('Amount', 'مبلغ')} value={amount} onChange={(e) => setAmount(e.target.value)} />
          <span className="pointer-events-none absolute end-3 top-1/2 -translate-y-1/2 text-xs text-slate-500">{fiat}</span>
        </div>
        <Select value={fiat} onChange={(e) => (setFiat(e.target.value), setMethod(''))} className="md:w-60">
          {CURRENCIES.map((c) => (
            <option key={c.code} value={c.code}>
              {currencyFlag(c.code)} {c.code} · {regionName('currency', c)}
            </option>
          ))}
        </Select>
        <Select value={method} onChange={(e) => setMethod(e.target.value)} className="md:w-52">
          <option value="">{L('All payment methods', 'همه روش‌های پرداخت')}</option>
          {fiatMethods.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </Select>
        <label className="flex items-center justify-between gap-3 rounded-xl border border-[#1c2742] bg-[#0d1424] px-3.5 py-2 text-sm md:w-auto">
          <span>{L('Verified merchants only', 'فقط تاجران تأییدشده')}</span>
          <input type="checkbox" checked={merchant} onChange={(e) => setMerchant(e.target.checked)} className="h-4 w-4 accent-brand-500" />
        </label>
        <button onClick={load} className="hidden items-center gap-1 px-2 text-sm text-slate-400 hover:text-white md:flex">
          <RefreshCw className="h-4 w-4" /> {L('Refresh', 'تازه‌سازی')}
        </button>
      </div>

      {!enabled && <Notice className="mt-4">{L('P2P trading is switched off at the moment.', 'معاملات پی‌تو‌پی فعلاً خاموش است.')}</Notice>}
      <ErrorText>{error}</ErrorText>

      {/* desktop table */}
      <Card className="mt-4 hidden overflow-hidden md:block">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-[#1c2742] text-start text-[13px] text-slate-400">
              <th className="px-4 py-3 text-start font-medium">{L('Advertiser', 'آگهی‌دهنده')}</th>
              <th className="px-4 py-3 text-start font-medium">{L('Price', 'قیمت')}</th>
              <th className="px-4 py-3 text-start font-medium">{L('Available / Limits', 'موجودی / محدوده')}</th>
              <th className="px-4 py-3 text-start font-medium">{L('Payment', 'روش پرداخت')}</th>
              <th className="px-4 py-3 text-end font-medium">{L('Trade', 'معامله')}</th>
            </tr>
          </thead>
          <tbody>
            {ads?.map((ad) => (
              <tr key={ad.id} className="border-b border-[#151f36] last:border-0">
                <td className="px-4 py-4">
                  <Advertiser ad={ad} />
                </td>
                <td className="px-4 py-4">
                  <Num className="text-xl font-bold">{fmtPrice(ad.price)}</Num> <span className="text-xs text-slate-400">{ad.fiat}</span>
                </td>
                <td className="px-4 py-4 text-[13px] leading-7">
                  <div>
                    <span className="text-slate-400">{L('Available', 'موجودی')}</span> <Num>{fmtAsset(ad.available, ad.decimals, 2)} {ad.asset}</Num>
                  </div>
                  <div>
                    <span className="text-slate-400">{L('Limit', 'محدوده')}</span>{' '}
                    <Num>
                      {fmtFiat(ad.minFiat, ad.fiat)} – {fmtFiat(ad.maxFiat, ad.fiat)} {ad.fiat}
                    </Num>
                  </div>
                </td>
                <td className="px-4 py-4">
                  <MethodTags methods={ad.methods} />
                </td>
                <td className="px-4 py-4 text-end">
                  {ad.mine ? (
                    <Badge>{L('Your ad', 'آگهی شما')}</Badge>
                  ) : (
                    <Btn kind={side === 'buy' ? 'buy' : 'danger'} onClick={() => act(ad)}>
                      {actionLabel}
                    </Btn>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {ads?.length === 0 && <Empty>{L('No ads match these filters yet.', 'هنوز آگهی با این فیلترها نیست.')}</Empty>}
        {ads === null && <Empty>{L('Loading…', 'در حال بارگذاری…')}</Empty>}
      </Card>

      {/* mobile cards */}
      <div className="mt-3 space-y-2.5 md:hidden">
        {ads?.map((ad) => (
          <Card key={ad.id} className="p-3.5">
            <Advertiser ad={ad} compact />
            <div className="mt-2.5 flex items-end justify-between gap-3">
              <div className="min-w-0">
                <div>
                  <Num className="text-xl font-bold">{fmtPrice(ad.price)}</Num> <span className="text-xs text-slate-400">{ad.fiat}</span>
                </div>
                <div className="text-xs leading-6 text-slate-400">
                  {L('Limit', 'محدوده')}{' '}
                  <Num>
                    {fmtFiat(ad.minFiat, ad.fiat)} – {fmtFiat(ad.maxFiat, ad.fiat)}
                  </Num>
                </div>
                <div className="text-xs leading-6 text-slate-400">
                  {L('Available', 'موجودی')} <Num>{fmtAsset(ad.available, ad.decimals, 2)} {ad.asset}</Num>
                </div>
                <div className="mt-1.5">
                  <MethodTags methods={ad.methods} />
                </div>
              </div>
              {ad.mine ? (
                <Badge>{L('Yours', 'شما')}</Badge>
              ) : (
                <Btn kind={side === 'buy' ? 'buy' : 'danger'} onClick={() => act(ad)}>
                  {side === 'buy' ? L('Buy', 'خرید') : L('Sell', 'فروش')}
                </Btn>
              )}
            </div>
          </Card>
        ))}
        {ads?.length === 0 && <Empty>{L('No ads match these filters yet.', 'هنوز آگهی با این فیلترها نیست.')}</Empty>}
      </div>

      <p className="mt-4 flex items-start gap-2 text-xs leading-6 text-slate-500">
        <Lock className="mt-1 h-3.5 w-3.5 flex-none" />
        {L('The seller’s crypto is locked in Sepex escrow for every order. Pay only to the seller’s own account shown in the order, and never trade outside the order chat.', 'کریپتوی فروشنده برای هر سفارش در امانت سیپیکس قفل است. پول را فقط به حساب خود فروشنده که در سفارش نشان داده می‌شود بفرستید و هرگز بیرون از چت سفارش معامله نکنید.')}
      </p>

      {trade && <TradeDialog ad={trade} side={side} onClose={() => setTrade(null)} onDone={onOpenOrder} />}
    </div>
  );
}

/** One ad by its link (shared in Telegram): what it offers and the way to trade with it. */
export function AdPage({ id, user, gate, onOpenOrder }: { id: string; user: string | null; gate: React.ReactNode; onOpenOrder: (id: string) => void }) {
  const { L } = useL();
  const [ad, setAd] = useState<MarketAd | null | undefined>();
  const [error, setError] = useState('');
  const [trade, setTrade] = useState(false);
  useEffect(() => {
    const load = () =>
      api<{ ad: MarketAd | null }>(`/api/p2p/ads/${encodeURIComponent(id)}`)
        .then((r) => (setAd(r.ad), setError('')))
        .catch((e) => setError((e as Error).message));
    void load();
    return startAutoRefresh(load, 30_000);
  }, [id, user]); // signing in tells whether the ad is one's own
  const all = (
    <a href="#/market" className="mt-4 block text-center text-sm text-brand-300 hover:underline">
      {L('See all ads', 'دیدن همه آگهی‌ها')}
    </a>
  );
  if (ad === undefined) return error ? <Notice tone="red">{error}</Notice> : <Empty>{L('Loading…', 'در حال بارگذاری…')}</Empty>;
  if (!ad)
    return (
      <div className="mx-auto max-w-md">
        <Notice>{L('This ad is not open any more.', 'این آگهی دیگر باز نیست.')}</Notice>
        {all}
      </div>
    );
  const side = ad.side === 'sell' ? 'buy' : 'sell';
  return (
    <div className="mx-auto max-w-md">
      <Card className="p-4">
        <Advertiser ad={ad} />
        <div className="mt-4">
          <Num className="text-2xl font-bold">{fmtPrice(ad.price)}</Num> <span className="text-sm text-slate-400">{ad.fiat}</span>
        </div>
        <div className="mt-2 text-sm leading-7">
          <div>
            <span className="text-slate-400">{L('Available', 'موجودی')}</span> <Num>{fmtAsset(ad.available, ad.decimals, 2)} {ad.asset}</Num>
          </div>
          <div>
            <span className="text-slate-400">{L('Limit', 'محدوده')}</span>{' '}
            <Num>
              {fmtFiat(ad.minFiat, ad.fiat)} – {fmtFiat(ad.maxFiat, ad.fiat)} {ad.fiat}
            </Num>
          </div>
        </div>
        <div className="mt-2">
          <MethodTags methods={ad.methods} />
        </div>
        <div className="mt-4">
          {ad.mine ? (
            <Badge>{L('Your ad', 'آگهی شما')}</Badge>
          ) : (
            !gate && (
              <Btn kind={side === 'buy' ? 'buy' : 'danger'} className="w-full py-3" onClick={() => setTrade(true)}>
                {side === 'buy' ? L('Buy {0}', 'خرید {0}', ad.asset) : L('Sell {0}', 'فروش {0}', ad.asset)}
              </Btn>
            )
          )}
        </div>
      </Card>
      {!ad.mine && gate && <div className="mt-4">{gate}</div>}
      {all}
      {trade && <TradeDialog ad={ad} side={side} onClose={() => setTrade(false)} onDone={onOpenOrder} />}
    </div>
  );
}

function Advertiser({ ad, compact }: { ad: MarketAd; compact?: boolean }) {
  const { L } = useL();
  const a = ad.advertiser;
  return (
    <div className="flex items-center gap-2.5">
      <Avatar name={a.nickname} online={a.online} size={compact ? 30 : 36} />
      <div className="min-w-0">
        <a href={`#/advertiser/${encodeURIComponent(a.nickname)}`} className="flex items-center gap-1.5 font-bold hover:underline">
          {a.nickname}
          {a.merchant && <BadgeCheck className="h-4 w-4 text-amber-400" />}
        </a>
        <StatsLine s={a} />
        <Presence online={a.online} lastSeen={a.lastSeen} className="mt-0.5 block text-[11px]" />
        {!compact && a.avgReleaseMin !== null && (
          <div className="mt-0.5 flex items-center gap-1 text-xs text-slate-500">
            <Clock className="h-3 w-3" /> {L('Avg. release', 'میانگین آزادسازی')} <Num>{a.avgReleaseMin}</Num> {L('min', 'دقیقه')}
          </div>
        )}
      </div>
    </div>
  );
}

function TradeDialog({ ad, side, onClose, onDone }: { ad: MarketAd; side: 'buy' | 'sell'; onClose: () => void; onDone: (id: string) => void }) {
  const { L } = useL();
  const [mode, setMode] = useState<'fiat' | 'crypto'>('fiat');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const price = parseUnits(ad.price, 8) || 1n;
  const fd = ad.fiatDecimals;
  const conv = useMemo(() => {
    if (mode === 'fiat') {
      const f = parseUnits(value || '0', fd);
      if (!f) return null;
      return { fiat: f, amount: (f * 10n ** BigInt(ad.decimals) * 10n ** 8n) / (price * 10n ** BigInt(fd)) };
    }
    const a = parseUnits(value || '0', ad.decimals);
    if (!a) return null;
    const den = 10n ** BigInt(ad.decimals) * 10n ** 8n;
    return { amount: a, fiat: (a * price * 10n ** BigInt(fd) + den - 1n) / den };
  }, [mode, value, ad, price, fd]);
  const inRange = conv && conv.fiat >= BigInt(ad.minFiat) && conv.fiat <= BigInt(ad.maxFiat);

  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      const r = await api<{ order: string }>('/api/p2p/orders', mode === 'fiat' ? { adId: ad.id, fiatAmount: value } : { adId: ad.id, amount: value });
      onDone(r.order);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={side === 'buy' ? L('Buy {0}', 'خرید {0}', ad.asset) : L('Sell {0}', 'فروش {0}', ad.asset)} onClose={onClose}>
      <div className="flex items-center gap-2.5">
        <Avatar name={ad.advertiser.nickname} online={ad.advertiser.online} />
        <div>
          <div className="font-bold">{ad.advertiser.nickname}</div>
          <StatsLine s={ad.advertiser} />
        </div>
      </div>
      <div className="mt-4 grid grid-cols-2 gap-2 text-[13px]">
        <div className="rounded-xl bg-[#111a2e] p-3">
          <div className="text-slate-400">{L('Price', 'قیمت')}</div>
          <Num className="text-base font-bold text-brand-300">
            {fmtPrice(ad.price)} {ad.fiat}
          </Num>
        </div>
        <div className="rounded-xl bg-[#111a2e] p-3">
          <div className="text-slate-400">{L('Payment time limit', 'مهلت پرداخت')}</div>
          <span className="text-base font-bold">
            <Num>{ad.payWindow}</Num> {L('min', 'دقیقه')}
          </span>
        </div>
      </div>
      <Seg
        className="mt-4 w-full"
        value={mode}
        onChange={(m) => (setMode(m), setValue(''))}
        options={[
          { value: 'fiat', label: side === 'buy' ? L('I want to pay', 'پرداخت می‌کنم') : L('I want to receive', 'دریافت می‌کنم') },
          { value: 'crypto', label: side === 'buy' ? L('I will receive', 'دریافت می‌کنم') : L('I will sell', 'می‌فروشم') },
        ]}
      />
      <div className="relative mt-3">
        <Input autoFocus inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} placeholder="0.00" className="py-3 text-lg font-bold" />
        <span className="absolute end-3 top-1/2 -translate-y-1/2 text-sm text-slate-400">{mode === 'fiat' ? ad.fiat : ad.asset}</span>
      </div>
      <div className="mt-2 text-xs text-slate-400">
        {L('Limit', 'محدوده')}{' '}
        <Num>
          {fmtFiat(ad.minFiat, ad.fiat)} – {fmtFiat(ad.maxFiat, ad.fiat)} {ad.fiat}
        </Num>
      </div>
      {conv && (
        <div className="mt-3 rounded-xl border border-[#1c2742] p-3 text-sm leading-7">
          <div className="flex justify-between">
            <span className="text-slate-400">{side === 'buy' ? L('You pay', 'پرداخت شما') : L('You receive', 'دریافت شما')}</span>
            <Num className="font-bold">
              {fmtFiat(conv.fiat, ad.fiat)} {ad.fiat}
            </Num>
          </div>
          <div className="flex justify-between">
            <span className="text-slate-400">{side === 'buy' ? L('You receive', 'دریافت شما') : L('You sell', 'فروش شما')}</span>
            <Num className="font-bold">
              {fmtAsset(conv.amount, ad.decimals, 6)} {ad.asset}
            </Num>
          </div>
        </div>
      )}
      <div className="mt-3">
        <div className="mb-1.5 text-[13px] text-slate-400">{L('Payment methods', 'روش‌های پرداخت')}</div>
        <MethodTags methods={ad.methods} />
      </div>
      {ad.terms && (
        <div className="mt-3 rounded-xl bg-[#111a2e] p-3 text-[13px] leading-6 text-slate-300">
          <div className="mb-1 text-slate-400">{L('Advertiser terms', 'شرایط آگهی‌دهنده')}</div>
          {ad.terms}
        </div>
      )}
      {side === 'sell' && (
        <Notice className="mt-3">
          {L('Your crypto will be locked in escrow when you place the order. Release it only after you see the money in your own account.', 'با ثبت سفارش، کریپتوی شما در امانت قفل می‌شود. فقط وقتی آزاد کنید که پول را در حساب خودتان دیده‌اید.')}
        </Notice>
      )}
      <ErrorText>{error}</ErrorText>
      <Btn kind={side === 'buy' ? 'buy' : 'danger'} className="mt-4 w-full py-3" disabled={!inRange} busy={busy} onClick={submit}>
        {side === 'buy' ? L('Buy {0}', 'خرید {0}', ad.asset) : L('Sell {0}', 'فروش {0}', ad.asset)}
      </Btn>
    </Modal>
  );
}

export function AdvertiserPage({ nickname }: { nickname: string }) {
  const { L } = useL();
  const [a, setA] = useState<null | {
    nickname: string;
    country: string;
    merchant: boolean;
    since: string;
    online: boolean;
    lastSeen: string | null;
    stats: import('./lib').Stats;
    feedback: Array<{ positive: boolean; comment: string | null; created_at: string; nickname: string | null }>;
  }>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api<{ advertiser: NonNullable<typeof a> }>(`/api/p2p/advertiser/${encodeURIComponent(nickname)}`)
      .then((r) => setA(r.advertiser))
      .catch((e) => setError((e as Error).message));
  }, [nickname]);
  if (error) return <Notice tone="red">{error}</Notice>;
  if (!a) return <Empty>{L('Loading…', 'در حال بارگذاری…')}</Empty>;
  const s = a.stats;
  const tiles: Array<[string, React.ReactNode]> = [
    [L('30-day orders', 'معاملات ۳۰ روز'), s.trades30d],
    [L('30-day completion', 'نرخ تکمیل ۳۰ روز'), s.completion30d === null ? '—' : `${s.completion30d}%`],
    [L('Avg. release', 'میانگین آزادسازی'), s.avgReleaseMin === null ? '—' : `${s.avgReleaseMin} ${L('min', 'دقیقه')}`],
    [L('Avg. payment', 'میانگین پرداخت'), s.avgPayMin === null ? '—' : `${s.avgPayMin} ${L('min', 'دقیقه')}`],
    [L('Positive feedback', 'بازخورد مثبت'), s.positive === null ? '—' : `${s.positive}% (${s.feedbackCount})`],
    [L('All-time orders', 'کل معاملات'), s.totalTrades],
  ];
  return (
    <div className="mx-auto max-w-3xl">
      <Card className="p-5">
        <div className="flex items-center gap-3">
          <Avatar name={a.nickname} online={a.online} size={52} />
          <div>
            <div className="flex items-center gap-2 text-xl font-bold">
              {a.nickname} {a.merchant && <Badge tone="yellow">{L('Verified merchant', 'تاجر تأییدشده')}</Badge>}
            </div>
            <div className="text-sm text-slate-400">
              {L('Joined', 'عضویت')} {new Date(a.since).toLocaleDateString(dateLocale('fa-AF', 'en-GB'))} · <Presence online={a.online} lastSeen={a.lastSeen} />
            </div>
          </div>
        </div>
        <div className="mt-5 grid grid-cols-2 gap-2 sm:grid-cols-3">
          {tiles.map(([k, v]) => (
            <div key={k} className="rounded-xl bg-[#111a2e] p-3">
              <div className="text-xs text-slate-400">{k}</div>
              <Num className="text-lg font-bold">{v}</Num>
            </div>
          ))}
        </div>
      </Card>
      <Card className="mt-4 p-5">
        <h3 className="mb-3 font-bold">{L('Feedback', 'بازخوردها')}</h3>
        {a.feedback.length === 0 && <div className="text-sm text-slate-500">{L('No feedback yet.', 'هنوز بازخوردی نیست.')}</div>}
        {a.feedback.map((f, i) => (
          <div key={i} className="flex items-start gap-3 border-b border-[#151f36] py-2.5 text-sm last:border-0">
            <span className={cx('mt-0.5 rounded-md px-1.5 py-0.5 text-xs font-bold', f.positive ? 'bg-emerald-500/10 text-emerald-300' : 'bg-rose-500/10 text-rose-300')}>
              {f.positive ? L('Positive', 'مثبت') : L('Negative', 'منفی')}
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-xs text-slate-400">
                {f.nickname ? `${f.nickname.slice(0, 2)}***` : L('Trader', 'معامله‌گر')} · {when(f.created_at)}
              </div>
              {f.comment && <div className="mt-0.5 text-slate-200">{f.comment}</div>}
            </div>
          </div>
        ))}
      </Card>
    </div>
  );
}
