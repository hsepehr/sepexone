/** Virtual cards in Wallet: the "My Cards", "Card Management" and "Card Statement" screens of Kabuli Paisa. */
import React, { useCallback, useEffect, useState } from 'react';
import { ArrowDownLeft, ArrowUpRight, Check, CheckCircle2, Copy, CreditCard, Eye, EyeOff, Loader2, PlusCircle, Receipt, RefreshCw, Zap } from 'lucide-react';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { authedGet, authedPost } from '../../firebase';
import { dateLocale, tr as L } from '../../i18n';
import { cardFeeCents, type CardFees } from '../../lib/cardFees';
import { Notice, PrimaryButton, Segmented, Sheet } from '../portfolio/Sheet';
import type { ExchangeFunds } from '../portfolio/useExchangeFunds';
import { securePost } from '../security/SecondFactor';

interface MyCard {
  id: string;
  last4: string | null;
  network: string | null;
  status: string;
  balanceCents: number;
}
interface Order {
  id: string;
  kind: 'issue' | 'topup';
  card: string | null;
  cardCents: number;
  feeCents: number;
  status: 'pending' | 'processing' | 'completed' | 'refunded';
  reason: string | null;
  createdAt: string;
}
interface Payment {
  id: string;
  card: string;
  type: string;
  cents: number;
  merchant: string | null;
  createdAt: string;
}
interface CardsData {
  enabled: boolean;
  fees: CardFees;
  minUsd: number;
  asset: string;
  cards: MyCard[];
  orders: Order[];
  payments: Payment[];
}
interface Secret {
  number: string;
  cvv: string;
  expiry: string;
}

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const isOffered = (d: CardsData) => d.enabled || d.cards.length > 0 || d.orders.length > 0;
const isOpen = (o: Order) => o.status === 'pending' || o.status === 'processing';
const brand = (c: MyCard) => (c.network?.includes('visa') ? 'Visa' : 'Mastercard');
const newKey = () => crypto.randomUUID();

/** Ferro sends the billing address as one line: "1 Main St, City, ST 12345, USA". */
function billing(line: string) {
  const parts = line.split(',').map((p) => p.trim()).filter(Boolean);
  const zip = /\b\d{5}(?:-\d{4})?\b/.exec(parts.slice(1).join(' '))?.[0] ?? '';
  const state = /\b[A-Z]{2}\b/.exec(parts.slice(1).join(' '))?.[0] ?? '';
  const last = parts.length > 2 ? parts[parts.length - 1] : '';
  const country = /\d/.test(last) ? '' : last; // left out for addresses in the USA
  const middle = parts.slice(1, country ? -1 : undefined).join(', ');
  const city = middle.replace(zip, '').replace(state && new RegExp(`\\b${state}\\b`), '').replace(/[\s,]+$/, '').trim();
  return { street: parts[0] ?? '', city, state, zip, country: country || (zip ? 'USA' : '') };
}

function CopyButton({ value }: { value: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      aria-label={L('کپی', 'Copy')}
      disabled={!value}
      onClick={() =>
        void navigator.clipboard.writeText(value).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 2000);
        })
      }
      className="shrink-0 p-1.5 text-slate-300 enabled:hover:text-white enabled:cursor-pointer disabled:opacity-30"
    >
      {done ? <Check className="h-4 w-4 text-emerald-400" /> : <Copy className="h-4 w-4" />}
    </button>
  );
}

function CardFace({ card, holder, hidden, secret, actions }: { card: MyCard; holder: string; hidden?: boolean; secret?: Secret | null; actions?: React.ReactNode }) {
  const name = brand(card);
  return (
    <div
      dir="ltr"
      className="relative flex aspect-[1.586/1] w-full flex-col justify-between overflow-hidden rounded-2xl border border-white/20 bg-[radial-gradient(120%_120%_at_100%_0%,#155e75_0%,#0f2a44_45%,#0b1020_100%)] p-5 text-left text-white shadow-2xl"
    >
      <span className="text-xl font-bold tracking-wide text-amber-400">Sepex {name}</span>
      <div>
        <div className="flex items-center gap-1.5">
          <span className="font-mono-num text-[15px] font-semibold whitespace-nowrap min-[400px]:text-lg min-[400px]:tracking-wider">
            {secret ? secret.number.replace(/(.{4})/g, '$1 ').trim() : `•••• •••• •••• ${card.last4 ?? '••••'}`}
          </span>
          {actions}
        </div>
        <div className="mt-1 flex items-baseline gap-2">
          <span className="text-xs text-slate-300">{L('موجودی', 'Balance')}</span>
          <span className="font-mono-num text-lg font-bold">{hidden ? '••••' : dollars(card.balanceCents)}</span>
        </div>
      </div>
      <div className="flex items-end justify-between gap-3 border-t border-white/10 pt-2">
        <div className="min-w-0">
          <div className="truncate text-sm font-medium uppercase">{holder}</div>
          <div className="mt-0.5 flex gap-3 whitespace-nowrap font-mono-num text-[11px] text-slate-200">
            <span>EXP: {secret?.expiry ?? '••/••'}</span>
            <span>CVC: {secret?.cvv ?? '•••'}</span>
          </div>
        </div>
        <span className="shrink-0 text-base font-black italic text-orange-400">{name.toUpperCase()}</span>
      </div>
    </div>
  );
}

function ManageSheet({ data, onClose, onDone }: { data: CardsData; onClose: () => void; onDone: () => void }) {
  const active = data.cards.filter((c) => c.status === 'active');
  const [tab, setTab] = useState<'topup' | 'issue'>(active.length ? 'topup' : 'issue');
  const [cardId, setCardId] = useState(active[0]?.id ?? '');
  const [amount, setAmount] = useState(String(data.minUsd));
  const [key, setKey] = useState(newKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const cents = /^\d{1,5}(\.\d{1,2})?$/.test(amount) ? Math.round(Number(amount) * 100) : 0;
  const fee = cents ? cardFeeCents(tab, cents, data.fees) : 0;
  const percent = data.fees.ferroPercent + data.fees.sepexPercent;
  const fixed = data.fees.ferroFixed + data.fees.sepexFixed;
  const low = cents < data.minUsd * 100;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || low) return;
    setBusy(true);
    setError('');
    const r = await securePost('/api/cards/orders', { kind: tab, card: tab === 'topup' ? cardId : undefined, amountUsd: amount, requestKey: key }).catch((err: Error) => ({ ok: false, data: { error: err.message } }));
    setBusy(false);
    if (r.ok) onDone();
    else {
      setKey(newKey()); // refused, so the next try is a new order
      setError(r.data.error || L('درخواست ثبت نشد.', 'The request was not submitted.'));
    }
  };

  const row = 'flex justify-between gap-3';
  return (
    <Sheet open onClose={onClose} title={L('مدیریت کارت', 'Card management')} icon={<CreditCard className="h-5 w-5 text-cyan-400" />}>
      <form onSubmit={submit} className="space-y-4">
        {active.length > 0 && (
          <Segmented
            value={tab}
            onChange={setTab}
            options={[
              { id: 'topup', label: <><Zap className="h-4 w-4" />{L('شارژ کارت', 'Top up card')}</> },
              { id: 'issue', label: <><PlusCircle className="h-4 w-4" />{L('کارت جدید', 'New card')}</> },
            ]}
          />
        )}
        <p className="text-sm text-slate-300">
          {tab === 'topup' ? L('به کارت مجازی فعال خود پول اضافه کنید.', 'Add funds to your active virtual card.') : L('یک کارت مجازی تازه بگیرید. برای خرید آنلاین است و هر وقت بخواهید شارژ می‌شود.', 'Get a new virtual card. It is for online shopping and you can top it up any time.')}
        </p>

        {tab === 'topup' && (
          <div className="max-h-44 space-y-2 overflow-y-auto">
            {active.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => setCardId(c.id)}
                className={`flex w-full items-center justify-between rounded-xl border p-3 cursor-pointer ${cardId === c.id ? 'border-cyan-500/50 bg-cyan-950/40 text-white' : 'border-slate-800 bg-white/[0.02] text-slate-300 hover:border-slate-600'}`}
              >
                <span className="flex items-center gap-3">
                  <CreditCard className="h-[18px] w-[18px]" />
                  <span dir="ltr" className="font-mono-num text-sm font-semibold">•••• {c.last4 ?? '••••'}</span>
                  <span className="text-xs text-slate-400">{brand(c)}</span>
                </span>
                {cardId === c.id && <CheckCircle2 className="h-4 w-4 text-cyan-400" />}
              </button>
            ))}
          </div>
        )}

        <label className="block">
          <span className="mb-1.5 block text-xs text-slate-300">{tab === 'topup' ? L('مبلغ شارژ (دلار)', 'Top-up amount (USD)') : L('موجودی اول کارت (دلار)', 'Initial card balance (USD)')}</span>
          <span dir="ltr" className="flex items-center gap-2 rounded-2xl border border-slate-800 bg-[#0B0F19] px-4 py-3 focus-within:border-slate-600">
            <span className="text-lg text-slate-400">$</span>
            <input
              value={amount}
              onChange={(e) => setAmount(e.target.value.replace(',', '.').replace(/[^\d.]/g, ''))}
              inputMode="decimal"
              className="min-w-0 flex-1 bg-transparent font-mono-num text-2xl font-semibold text-white focus:outline-none"
            />
          </span>
          {low && <span className="mt-1.5 block text-xs text-amber-300">{L('حداقل مبلغ {0} دلار است.', 'The minimum amount is ${0}.', data.minUsd)}</span>}
        </label>

        <div className="space-y-2 rounded-2xl border border-slate-800/80 bg-white/[0.02] px-4 py-3 text-sm text-slate-400">
          <div className={row}>
            <span>{L('مبلغ کارت', 'Card amount')}</span>
            <span dir="ltr" className="font-mono-num text-white">{dollars(cents)}</span>
          </div>
          <div className={row}>
            <span>
              {L('کارمزد', 'Fee')}{' '}
              <span dir="ltr" className="text-xs">({tab === 'issue' && fixed > 0 ? `$${fixed.toFixed(2)} + ${percent}%` : `${percent}%`})</span>
            </span>
            <span dir="ltr" className="font-mono-num text-white">{dollars(fee)}</span>
          </div>
          <div className={`${row} border-t border-slate-800 pt-2 font-semibold text-white`}>
            <span>{L('مجموع از موجودی تتر شما', 'Total from your USDT balance')}</span>
            <span dir="ltr" className="font-mono-num text-cyan-300">{((cents + fee) / 100).toFixed(2)} {data.asset}</span>
          </div>
        </div>

        {error && <Notice kind="error">{error}</Notice>}
        <PrimaryButton disabled={busy || low || (tab === 'topup' && !cardId)}>
          {busy ? L('در حال ارسال…', 'Submitting…') : tab === 'topup' ? L('شارژ کارت', 'Top up card') : L('ثبت درخواست کارت', 'Submit card request')}
        </PrimaryButton>
      </form>
    </Sheet>
  );
}

function StatementSheet({ card, data, holder, onClose, onSynced }: { card: MyCard; data: CardsData; holder: string; onClose: () => void; onSynced: () => void }) {
  const [address, setAddress] = useState<string | null>(null);
  const [secret, setSecret] = useState<Secret | null>(null);
  const [busy, setBusy] = useState<'' | 'sync' | 'show'>('');
  const [error, setError] = useState('');

  const sync = useCallback(async () => {
    setBusy('sync');
    setError('');
    const r = await authedPost<{ address: string | null }>(`/api/cards/${card.id}/sync`, {}).catch((err: Error) => ({ ok: false as const, data: { error: err.message, address: null } }));
    setBusy('');
    if (r.ok) {
      setAddress(r.data.address);
      onSynced();
    } else setError(r.data.error || L('خواندن کارت ممکن نشد.', 'Could not read the card.'));
  }, [card.id, onSynced]);
  useEffect(() => {
    void sync();
  }, [sync]);

  const toggle = async () => {
    if (secret) return setSecret(null);
    setBusy('show');
    setError('');
    const r = await securePost<Secret>(`/api/cards/${card.id}/details`, {}).catch((err: Error) => ({ ok: false as const, data: { error: err.message } as Secret & { error?: string } }));
    setBusy('');
    if (r.ok) setSecret(r.data);
    else setError(r.data.error || L('خواندن کارت ممکن نشد.', 'Could not read the card.'));
  };

  const a = address ? billing(address) : null;
  const rows = [
    ...data.orders
      .filter((o) => o.card === card.id && o.status === 'completed')
      .map((o) => ({ id: o.id, at: o.createdAt, cents: o.cardCents, tone: 'in', title: o.kind === 'issue' ? L('صدور کارت', 'Card issued') : L('شارژ کارت', 'Top up card') })),
    ...data.payments
      .filter((p) => p.card === card.id)
      .map((p) => {
        const shop = p.merchant || L('فروشگاه نامعلوم', 'Unknown merchant');
        return p.type === 'spent' ? { id: p.id, at: p.createdAt, cents: p.cents, tone: 'out', title: shop } : { id: p.id, at: p.createdAt, cents: p.cents, tone: 'failed', title: L('رد شد: {0}', 'Declined: {0}', shop) };
      }),
  ].sort((x, y) => y.at.localeCompare(x.at));

  return (
    <Sheet open onClose={onClose} title={L('صورتحساب کارت', 'Card statement')} icon={<CreditCard className="h-5 w-5 text-cyan-400" />}>
      <div className="space-y-5">
        <CardFace
          card={card}
          holder={holder}
          secret={secret}
          actions={
            <>
              {secret && <CopyButton value={secret.number} />}
              <button type="button" onClick={toggle} disabled={busy !== ''} aria-label={secret ? L('پنهان کردن شماره کارت', 'Hide card number') : L('نمایش شماره کارت', 'Show card number')} className="p-1.5 text-slate-300 hover:text-white cursor-pointer">
                {busy === 'show' ? <Loader2 className="h-4 w-4 animate-spin" /> : secret ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </>
          }
        />
        {error && <Notice kind="error">{error}</Notice>}
        <button type="button" onClick={() => void sync()} disabled={busy !== ''} className="mx-auto flex items-center gap-1.5 rounded-full border border-cyan-500/20 bg-cyan-500/10 px-3 py-1.5 text-xs text-cyan-300 cursor-pointer disabled:cursor-default">
          <RefreshCw className={`h-3.5 w-3.5 ${busy === 'sync' ? 'animate-spin' : ''}`} />
          {busy === 'sync' ? L('در حال تازه کردن…', 'Refreshing…') : L('تازه کردن موجودی', 'Refresh balance')}
        </button>

        {a && (
          <div className="rounded-2xl border border-slate-800/80 bg-white/[0.02] p-4">
            <h3 className="mb-3 text-sm font-bold text-white">{L('آدرس صورتحساب کارت', 'Billing address')}</h3>
            <div className="grid grid-cols-2 gap-2">
              {[
                [L('جاده', 'Street'), a.street],
                [L('شهر', 'City'), a.city],
                [L('ایالت', 'State'), a.state],
                [L('کد پستی', 'Zip code'), a.zip],
                [L('کشور', 'Country'), a.country],
              ].map(([label, value], i) => (
                <div key={label} className={`flex items-center justify-between gap-2 rounded-xl bg-[#0B0F19] p-2.5 ${i === 0 ? 'col-span-2' : ''}`}>
                  <div className="min-w-0">
                    <div className="text-xs text-slate-400">{label}</div>
                    <div dir="ltr" className="break-words text-start text-sm font-semibold text-white">{value || '—'}</div>
                  </div>
                  <CopyButton value={value} />
                </div>
              ))}
            </div>
          </div>
        )}

        <div>
          <h3 className="mb-2.5 text-sm font-bold text-white">{L('تراکنش‌های کارت', 'Card transactions')}</h3>
          {rows.length === 0 && (
            <div className="rounded-2xl border border-slate-800/60 p-6 text-center text-sm text-slate-400">
              <Receipt className="mx-auto mb-2 h-8 w-8 text-slate-600" />
              {L('هنوز تراکنشی نیست', 'No transactions yet')}
            </div>
          )}
          <div className="space-y-2">
            {rows.map((r) => (
              <div key={r.id} className="flex items-center gap-3 rounded-xl border border-slate-800/80 bg-white/[0.02] p-3">
                <span className={`rounded-xl p-2 ${r.tone === 'in' ? 'bg-emerald-500/10 text-emerald-400' : 'bg-rose-500/10 text-rose-400'}`}>
                  {r.tone === 'in' ? <ArrowDownLeft className="h-4 w-4" /> : <ArrowUpRight className="h-4 w-4" />}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-white">{r.title}</p>
                  <p className="text-xs text-slate-400">{new Date(r.at).toLocaleString(dateLocale(), { dateStyle: 'medium', timeStyle: 'short' })}</p>
                </div>
                <span dir="ltr" className={`font-mono-num text-sm font-bold ${r.tone === 'in' ? 'text-emerald-400' : r.tone === 'out' ? 'text-rose-400' : 'text-slate-500 line-through'}`}>
                  {r.tone === 'in' ? '+' : '-'}
                  {dollars(r.cents)}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </Sheet>
  );
}

const OFFERED_KEY = 'sepex_cards_on';
const SEEN_KEY = 'sepex_card_refusal_seen';
const stored = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const store = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage blocked */
  }
};

/** The signed-in user's cards and card orders, kept fresh for the Card button and its sheet. */
export function useVirtualCards(funds: ExchangeFunds) {
  const { user } = useAuthBridge();
  const uid = user?.uid;
  const [mine, setMine] = useState<{ uid: string; data: CardsData } | null>(null);
  const [seen, setSeen] = useState(() => stored(SEEN_KEY));
  // The last answer is kept, so the button does not appear late and move the ones beside it.
  const [wasOffered] = useState(() => stored(OFFERED_KEY) === '1');
  const { loaded, balances } = funds;

  const load = useCallback(async () => {
    if (!uid) return;
    const r = await authedGet<CardsData>('/api/cards').catch(() => null);
    if (!r?.ok) return;
    setMine({ uid, data: r.data });
    store(OFFERED_KEY, isOffered(r.data) ? '1' : '0');
  }, [uid]);
  // Again whenever the balances were read again, so the refresh button covers the cards too.
  useEffect(() => {
    if (loaded) void load();
  }, [loaded, balances, load]);
  const data = mine && mine.uid === uid ? mine.data : null;
  const waiting = data?.orders.some(isOpen) ?? false;
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => void load(), 20_000);
    return () => clearInterval(t);
  }, [waiting, load]);

  const last = data?.orders[0];
  const refused = last?.status === 'refunded' && Date.now() - new Date(last.createdAt).getTime() < 7 * 86_400_000 ? last : null;
  const markSeen = useCallback(() => {
    if (!refused) return;
    store(SEEN_KEY, refused.id);
    setSeen(refused.id);
  }, [refused]);

  return {
    data,
    load,
    waiting,
    refused,
    markSeen,
    /** whether this person gets a Card button at all */
    offered: Boolean(uid) && (data ? isOffered(data) : wasOffered),
    /** what the dot on the Card button says while the sheet is closed */
    alert: refused && refused.id !== seen ? ('refused' as const) : waiting ? ('waiting' as const) : null,
  };
}

/** Opened with the Card button in Wallet: the user's cards, and from there top-up, a new card and the statement. */
export function VirtualCardsSheet({ cards, funds, hidden, onClose }: { cards: ReturnType<typeof useVirtualCards>; funds: ExchangeFunds; hidden: boolean; onClose: () => void }) {
  const { user } = useAuthBridge();
  const [managing, setManaging] = useState(false);
  const [openId, setOpenId] = useState('');
  const { data, load, waiting, refused, markSeen } = cards;
  useEffect(() => markSeen(), [markSeen]);

  const holder = user?.displayName || 'Sepex User';
  const opened = data?.cards.find((c) => c.id === openId);
  // One sheet at a time: closing the top-up or the statement comes back to the list.
  if (data && managing) {
    return (
      <ManageSheet
        data={data}
        onClose={() => setManaging(false)}
        onDone={() => {
          setManaging(false);
          void funds.load();
          void load();
        }}
      />
    );
  }
  if (data && opened) return <StatementSheet key={opened.id} card={opened} data={data} holder={holder} onClose={() => setOpenId('')} onSynced={load} />;

  return (
    <Sheet open onClose={onClose} title={L('کارت‌های مجازی من', 'My virtual cards')} icon={<CreditCard className="h-5 w-5 text-cyan-400" />}>
      {!data ? (
        <div className="flex justify-center py-12">
          <Loader2 className="h-6 w-6 animate-spin text-slate-500" />
        </div>
      ) : (
        <div className="space-y-4">
          {data.orders.filter(isOpen).map((o) => (
            <Notice key={o.id} kind="warn">
              {o.kind === 'issue'
                ? L('کارت جدید {0} دلاری شما در حال آماده شدن است…', 'Your new ${0} card is being prepared…', (o.cardCents / 100).toFixed(2))
                : L('شارژ {0} دلاری کارت شما در جریان است…', 'Your ${0} top-up is in progress…', (o.cardCents / 100).toFixed(2))}
            </Notice>
          ))}
          {refused && (
            <Notice kind="error">{L('آخرین درخواست کارت رد شد و پول به موجودی شما برگشت. دلیل: {0}', 'Your last card request was refused and the money is back in your balance. Reason: {0}', refused.reason)}</Notice>
          )}

          {data.cards.map((c) => (
            <button key={c.id} type="button" onClick={() => setOpenId(c.id)} aria-label={L('صورتحساب کارت', 'Card statement')} className="block w-full cursor-pointer transition-transform active:scale-[0.99]">
              <CardFace card={c} holder={holder} hidden={hidden} />
            </button>
          ))}
          {!data.cards.length && !waiting && (
            <p className="text-sm leading-6 text-slate-400">{L('با تتر خود یک کارت مجازی دلاری بگیرید و با آن آنلاین خرید کنید.', 'Get a virtual dollar card with your USDT and shop online with it.')}</p>
          )}
          {data.enabled && (
            <PrimaryButton type="button" onClick={() => setManaging(true)}>
              {data.cards.length ? L('شارژ کارت', 'Top up card') : L('گرفتن کارت', 'Get a card')}
            </PrimaryButton>
          )}
        </div>
      )}
    </Sheet>
  );
}
