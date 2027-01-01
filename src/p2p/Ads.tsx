import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Lock, Plus, Send } from 'lucide-react';
import { api, country, fiatDec, fmtAsset, fmtFiat, fmtPrice, formatUnits, parseUnits, type Me, type MethodTag } from './lib';
import { Badge, Btn, Card, Empty, ErrorText, Field, Input, MethodTags, Modal, Notice, Num, Seg, Select, TextArea, cx, useL } from './ui';
import type { MyMethod } from './Profile';
import { shareAd } from '../lib/telegram';

interface MyAd {
  id: string;
  /** what opens this ad for other people */
  link: string;
  side: 'buy' | 'sell';
  asset: string;
  fiat: string;
  price: string;
  available: string;
  remaining: string;
  totalAmount: string;
  decimals: number;
  minFiat: string;
  maxFiat: string;
  maxFiatSet: string;
  payWindow: number;
  terms: string | null;
  autoReply: string | null;
  status: 'online' | 'offline' | 'closed';
  methodIds: string[];
  methods: MethodTag[];
  feeBps: number;
  openOrders: number;
  priceKind?: 'fixed' | 'floating';
  floatPct?: number | null;
}

export function MyAds({ me, onChanged }: { me: Me; onChanged: () => void }) {
  const { L } = useL();
  const [ads, setAds] = useState<MyAd[] | null>(null);
  const [edit, setEdit] = useState<MyAd | 'new' | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    api<{ ads: MyAd[] }>('/api/p2p/my/ads')
      .then((r) => setAds(r.ads))
      .catch((e) => setError((e as Error).message));
  }, []);
  useEffect(load, [load]);

  const p = me.profile!;
  const canAdvertise = !me.advertisersNeedApproval || p.advertiser === 'approved';
  const apply = async () => {
    setBusy(true);
    setError('');
    try {
      await api('/api/p2p/advertiser-request', {});
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const act = async (ad: MyAd, body: Record<string, unknown> | 'close') => {
    setError('');
    try {
      if (body === 'close') await api(`/api/p2p/ads/${ad.id}/close`, {});
      else await api(`/api/p2p/ads/${ad.id}`, body);
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (!canAdvertise)
    return (
      <Card className="mx-auto max-w-xl p-6 text-center">
        <h2 className="text-lg font-bold">{L('Become an advertiser', 'آگهی‌دهنده شوید')}</h2>
        <p className="mt-2 text-sm leading-7 text-slate-400">
          {L('Advertisers post buy and sell ads that everyone sees. Your identity is verified; our team reviews each application to keep the market safe.', 'آگهی‌دهنده‌ها آگهی خرید و فروش می‌گذارند که همه می‌بینند. هویت شما تأیید شده است و تیم ما هر درخواست را برای امنیت بازار بررسی می‌کند.')}
        </p>
        {p.advertiser === 'requested' ? (
          <Badge tone="yellow" className="mt-4">{L('Application under review', 'درخواست در حال بررسی')}</Badge>
        ) : (
          <>
            {p.advertiser === 'rejected' && <Notice tone="red" className="mt-4">{L('Your last application was not approved.', 'درخواست قبلی شما تأیید نشد.')} {p.advertiserNote}</Notice>}
            <Btn className="mt-4" busy={busy} onClick={apply}>
              {L('Apply to advertise', 'درخواست آگهی‌دهندگی')}
            </Btn>
          </>
        )}
        <ErrorText>{error}</ErrorText>
      </Card>
    );

  return (
    <div>
      <div className="mb-4 flex items-center justify-between">
        <h2 className="text-lg font-bold">{L('My ads', 'آگهی‌های من')}</h2>
        <Btn onClick={() => setEdit('new')}>
          <Plus className="-mt-0.5 me-1 inline h-4 w-4" />
          {L('Post ad', 'ثبت آگهی')}
        </Btn>
      </div>
      <ErrorText>{error}</ErrorText>
      <div className="space-y-3">
        {ads?.map((ad) => (
          <Card key={ad.id} className="p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <div className="font-bold">
                  <span className={ad.side === 'sell' ? 'text-rose-400' : 'text-emerald-400'}>{ad.side === 'sell' ? L('Sell', 'فروش') : L('Buy', 'خرید')}</span> {ad.asset} ·{' '}
                  <Num>{fmtPrice(ad.price)}</Num> {ad.fiat}
                  {ad.priceKind === 'floating' && (
                    <Badge tone="blue" className="ms-2 align-middle">
                      {L('Floating', 'شناور')} <Num>{ad.floatPct}%</Num>
                    </Badge>
                  )}
                </div>
                <div className="mt-1 text-xs leading-6 text-slate-400">
                  {ad.side === 'sell' ? (
                    <>
                      <Lock className="-mt-0.5 inline h-3 w-3" /> {L('Locked for this ad', 'قفل برای این آگهی')} <Num>{fmtAsset(ad.remaining, ad.decimals, 6)} {ad.asset}</Num>
                    </>
                  ) : (
                    <>
                      {L('Still wanted', 'باقی‌مانده')} <Num>{fmtAsset(ad.remaining, ad.decimals, 6)} {ad.asset}</Num>
                    </>
                  )}
                  {' · '}
                  {L('Limit', 'محدوده')}{' '}
                  <Num>
                    {fmtFiat(ad.minFiat, ad.fiat)} – {fmtFiat(ad.maxFiatSet, ad.fiat)}
                  </Num>
                  {' · '}
                  <Num>{ad.payWindow}</Num> {L('min', 'دقیقه')}
                  {ad.openOrders > 0 && (
                    <>
                      {' · '}
                      <Badge tone="blue">
                        {ad.openOrders} {L('open orders', 'سفارش باز')}
                      </Badge>
                    </>
                  )}
                </div>
                <div className="mt-2">
                  <MethodTags methods={ad.methods} />
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  onClick={() => act(ad, { status: ad.status === 'online' ? 'offline' : 'online' })}
                  className={cx('rounded-full px-3 py-1 text-xs font-bold', ad.status === 'online' ? 'bg-emerald-500/15 text-emerald-300' : 'bg-slate-500/15 text-slate-300')}
                >
                  ● {ad.status === 'online' ? L('Online', 'فعال') : L('Offline', 'غیرفعال')}
                </button>
                {ad.status === 'online' && ad.maxFiat !== '0' && (
                  <Btn kind="ghost" className="py-1.5" onClick={() => shareAd(ad.id, ad.link, `${ad.side === 'sell' ? 'Selling' : 'Buying'} ${ad.asset} · ${fmtPrice(ad.price)} ${ad.fiat} · Sepex P2P`)}>
                    <Send className="-mt-0.5 me-1 inline h-3.5 w-3.5" />
                    {L('Share', 'اشتراک‌گذاری')}
                  </Btn>
                )}
                <Btn kind="ghost" className="py-1.5" onClick={() => setEdit(ad)}>
                  {L('Edit', 'ویرایش')}
                </Btn>
                <Btn kind="ghost" className="py-1.5 text-rose-300" onClick={() => confirm(L('Close this ad? Unsold balance returns to your account.', 'آگهی بسته شود؟ موجودی فروش‌نرفته به حساب شما برمی‌گردد.')) && act(ad, 'close')}>
                  {L('Close', 'بستن')}
                </Btn>
              </div>
            </div>
          </Card>
        ))}
        {ads?.length === 0 && (
          <Card>
            <Empty>{L('You have no ads yet.', 'هنوز آگهی ندارید.')}</Empty>
          </Card>
        )}
      </div>
      {edit && (
        <AdForm
          me={me}
          ad={edit === 'new' ? null : edit}
          onClose={() => setEdit(null)}
          onSaved={() => {
            setEdit(null);
            load();
          }}
        />
      )}
    </div>
  );
}

function AdForm({ me, ad, onClose, onSaved }: { me: Me; ad: MyAd | null; onClose: () => void; onSaved: () => void }) {
  const { L } = useL();
  const p = me.profile!;
  const ownFiat = country(p.country)?.currency || 'USD';
  const [side, setSide] = useState<'buy' | 'sell'>(ad?.side || 'sell');
  const [asset, setAsset] = useState(ad?.asset || me.assets[0]?.code || 'USDT');
  const [fiat, setFiat] = useState(ad?.fiat || ownFiat);
  const decimals = ad?.decimals ?? me.assets.find((a) => a.code === asset)?.decimals ?? 6;
  const fd = fiatDec(fiat);
  const [price, setPrice] = useState(ad ? ad.price.replace(/\.?0+$/, '') : '');
  const floatOk = Boolean(me.floatingPrices) && (asset === 'USDT' || asset === 'USDC');
  const [priceKind, setPriceKind] = useState<'fixed' | 'floating'>(ad?.priceKind === 'floating' ? 'floating' : 'fixed');
  const [floatPct, setFloatPct] = useState(String(ad?.floatPct ?? '100'));
  const [rate, setRate] = useState<{ rate: string; updatedAt: string } | null>(null);
  useEffect(() => {
    if (!floatOk) return;
    api<{ rate: { rate: string; updatedAt: string } | null }>(`/api/p2p/rate?fiat=${fiat}`)
      .then((r) => setRate(r.rate))
      .catch(() => setRate(null));
  }, [fiat, floatOk]);
  const floating = floatOk && priceKind === 'floating';
  const floatPrice = useMemo(() => {
    const r = rate ? parseUnits(rate.rate, 8) : null;
    const pct = Number(floatPct);
    if (!r || !Number.isFinite(pct) || pct <= 0) return null;
    const raw = (r * BigInt(Math.round(pct * 100))) / 10_000n;
    const step = raw >= 10n * 10n ** 8n ? 10n ** 6n : 10n ** 4n; // same rounding as the server
    return formatUnits((raw / step) * step, 8);
  }, [rate, floatPct]);
  const [amount, setAmount] = useState(ad ? formatUnits(ad.remaining, decimals).replace(/,/g, '') : '');
  const [minFiat, setMinFiat] = useState(ad ? formatUnits(ad.minFiat, fd).replace(/,/g, '') : '');
  const [maxFiat, setMaxFiat] = useState(ad ? formatUnits(ad.maxFiatSet, fd).replace(/,/g, '') : '');
  const [payWindow, setPayWindow] = useState(String(ad?.payWindow || 15));
  const [methodIds, setMethodIds] = useState<string[]>(ad?.methodIds || []);
  const [terms, setTerms] = useState(ad?.terms || '');
  const [autoReply, setAutoReply] = useState(ad?.autoReply || '');
  const [mine, setMine] = useState<MyMethod[]>([]);
  const [catalog, setCatalog] = useState<Array<MethodTag & { country: string }>>([]);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ methods: MyMethod[] }>('/api/p2p/my/methods').then((r) => setMine(r.methods)).catch(() => {});
    api<{ methods: Array<MethodTag & { country: string }> }>(`/api/p2p/methods?country=${p.country}`).then((r) => setCatalog(r.methods)).catch(() => {});
    api<{ balances: Array<{ asset: string; kind: string; balance: string }> }>('/api/ledger/balances')
      .then((r) => setBalance(r.balances.filter((b) => b.asset === asset && b.kind === 'available').reduce((s, b) => s + BigInt(b.balance), 0n)))
      .catch(() => setBalance(null));
  }, [p.country, asset]);

  const options = side === 'sell' ? mine.filter((m) => m.methodStatus === 'approved').map((m) => ({ id: m.id, label: `${m.name} · ${m.accountNumber}`, color: m.color })) : catalog.map((m) => ({ id: m.id, label: m.name, color: m.color }));
  const maxSell = useMemo(() => (balance === null ? null : balance + (ad ? BigInt(ad.remaining) : 0n)), [balance, ad]);

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const body = {
        ...(floating ? { priceKind: 'floating', floatPct: Number(floatPct) } : { priceKind: 'fixed', price }),
        amount,
        minFiat,
        maxFiat,
        payWindow: Number(payWindow),
        methodIds,
        terms,
        autoReply,
      };
      if (ad) await api(`/api/p2p/ads/${ad.id}`, body);
      else await api('/api/p2p/ads', { ...body, side, asset, fiat });
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={ad ? L('Edit ad', 'ویرایش آگهی') : L('Post an ad', 'ثبت آگهی')} onClose={onClose}>
      {!ad && (
        <>
          <Field label={L('I want to', 'می‌خواهم')}>
            <Seg
              className="w-full"
              value={side}
              onChange={(s) => (setSide(s), setMethodIds([]))}
              options={[
                { value: 'buy', label: L('Buy', 'بخرم'), tone: 'buy' },
                { value: 'sell', label: L('Sell', 'بفروشم'), tone: 'sell' },
              ]}
            />
          </Field>
          <div className="mt-3 grid grid-cols-2 gap-3">
            <Field label={L('Asset', 'دارایی')}>
              <Select value={asset} onChange={(e) => setAsset(e.target.value)}>
                {me.assets.map((a) => (
                  <option key={a.code}>{a.code}</option>
                ))}
              </Select>
            </Field>
            <Field label={L('Fiat', 'ارز پرداخت')}>
              <Select value={fiat} onChange={(e) => setFiat(e.target.value)}>
                {[...new Set([ownFiat, 'USD'])].map((f) => (
                  <option key={f}>{f}</option>
                ))}
              </Select>
            </Field>
          </div>
        </>
      )}
      {floatOk && (
        <Field className="mt-3" label={L('Price type', 'نوع قیمت')}>
          <Seg
            className="w-full"
            value={priceKind}
            onChange={setPriceKind}
            options={[
              { value: 'fixed', label: L('Fixed', 'ثابت') },
              { value: 'floating', label: L('Floating', 'شناور') },
            ]}
          />
        </Field>
      )}
      {floating ? (
        <Field
          className="mt-3"
          label={
            <>
              <span>{L('Floating price, % of market rate', 'قیمت شناور، درصد از نرخ بازار')}</span>
              {rate && (
                <span>
                  {L('Market', 'بازار')} <Num className="text-slate-200">{fmtPrice(rate.rate)}</Num> {fiat}
                </span>
              )}
            </>
          }
        >
          <Input inputMode="decimal" value={floatPct} onChange={(e) => setFloatPct(e.target.value)} placeholder="100" />
          <div className="mt-1.5 text-xs text-slate-400">
            {rate ? (
              <>
                {L('Your price now', 'قیمت شما اکنون')}: <Num className="font-bold text-slate-100">{floatPrice ? fmtPrice(floatPrice.replace(/,/g, '')) : '—'}</Num> {fiat} / {asset}.{' '}
                {L('It follows the market rate automatically.', 'با نرخ بازار خودکار تغییر می‌کند.')}
              </>
            ) : (
              L('No market rate for {0} yet. Use a fixed price for now.', 'هنوز نرخ بازار برای {0} نیست. فعلاً قیمت ثابت بگذارید.', fiat)
            )}
          </div>
        </Field>
      ) : (
        <Field className="mt-3" label={<span>{L('Price', 'قیمت')} <span className="text-slate-500">{fiat} / {asset}</span></span>}>
          <Input inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} placeholder="0.00" />
        </Field>
      )}
      <Field
        className="mt-3"
        label={
          <>
            <span>{side === 'sell' ? L('Total amount to sell', 'مقدار کل برای فروش') : L('Total amount to buy', 'مقدار کل برای خرید')}</span>
            {side === 'sell' && maxSell !== null && (
              <span>
                {L('Available', 'موجودی')} <Num className="text-slate-200">{fmtAsset(maxSell, decimals, 6)}</Num>
              </span>
            )}
          </>
        }
        hint={side === 'sell' ? L('This amount is locked from your exchange balance while the ad is open. You cannot offer more than you have.', 'این مقدار تا باز بودن آگهی از موجودی شما قفل می‌شود. بیشتر از موجودی ممکن نیست.') : undefined}
      >
        <div className="relative">
          <Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" />
          {side === 'sell' && maxSell !== null && (
            <button type="button" onClick={() => setAmount(formatUnits(maxSell, decimals).replace(/,/g, ''))} className="absolute end-2 top-1/2 -translate-y-1/2 rounded-md bg-brand-500/15 px-2 py-0.5 text-xs font-bold text-brand-300">
              {L('Max', 'حداکثر')}
            </button>
          )}
        </div>
      </Field>
      <Field className="mt-3" label={L('Order limit ({0})', 'محدوده هر سفارش ({0})', fiat)}>
        <div className="flex items-center gap-2">
          <Input inputMode="decimal" value={minFiat} onChange={(e) => setMinFiat(e.target.value)} placeholder={L('Min', 'حداقل')} />
          <span className="text-slate-500">–</span>
          <Input inputMode="decimal" value={maxFiat} onChange={(e) => setMaxFiat(e.target.value)} placeholder={L('Max', 'حداکثر')} />
        </div>
      </Field>
      <Field className="mt-3" label={L('Payment methods (up to 5)', 'روش‌های پرداخت (حداکثر ۵)')} hint={side === 'sell' && options.length === 0 ? L('Add your receiving accounts in Profile first.', 'اول حساب‌های دریافت خود را در پروفایل اضافه کنید.') : undefined}>
        <div className="flex flex-wrap gap-1.5">
          {options.map((o) => {
            const on = methodIds.includes(o.id);
            return (
              <button
                key={o.id}
                type="button"
                onClick={() => setMethodIds(on ? methodIds.filter((x) => x !== o.id) : methodIds.length < 5 ? [...methodIds, o.id] : methodIds)}
                className={cx('rounded-lg border px-2.5 py-1.5 text-xs', on ? 'text-white' : 'border-[#1c2742] text-slate-400')}
                style={on ? { borderColor: o.color } : undefined}
              >
                {on ? '✓ ' : ''}
                {o.label}
              </button>
            );
          })}
        </div>
      </Field>
      <Field className="mt-3" label={L('Payment time limit', 'مهلت پرداخت')}>
        <Select value={payWindow} onChange={(e) => setPayWindow(e.target.value)}>
          {[15, 30, 45, 60, 120, 180].map((m) => (
            <option key={m} value={m}>
              {m} {L('minutes', 'دقیقه')}
            </option>
          ))}
        </Select>
      </Field>
      <Field className="mt-3" label={L('Terms (optional)', 'شرایط (اختیاری)')}>
        <TextArea value={terms} onChange={(e) => setTerms(e.target.value)} maxLength={1000} />
      </Field>
      <Field className="mt-3" label={L('Auto-reply (optional)', 'پاسخ خودکار (اختیاری)')} hint={L('Sent in the chat when an order starts.', 'هنگام شروع سفارش در چت فرستاده می‌شود.')}>
        <TextArea value={autoReply} onChange={(e) => setAutoReply(e.target.value)} maxLength={500} className="min-h-[60px]" />
      </Field>
      {(me.countries.find((c) => c.code === p.country)?.feeBps || 0) > 0 && (
        <Notice className="mt-3">
          {L('Advertiser fee', 'کارمزد آگهی‌دهنده')}: <Num>{(me.countries.find((c) => c.code === p.country)!.feeBps / 100).toFixed(2)}%</Num>
        </Notice>
      )}
      <ErrorText>{error}</ErrorText>
      <Btn className="mt-4 w-full py-3" busy={busy} disabled={(floating ? !floatPrice : !price || !parseUnits(price, 8)) || !amount || !minFiat || !maxFiat || !methodIds.length} onClick={save}>
        {ad ? L('Save', 'ذخیره') : L('Publish ad', 'انتشار آگهی')}
      </Btn>
    </Modal>
  );
}
