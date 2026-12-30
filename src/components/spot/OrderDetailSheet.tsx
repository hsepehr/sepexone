import React, { useEffect, useState } from 'react';
import { authedGet } from '../../firebase';
import { dateLocale, tr } from '../../i18n';
import { formatUnits } from '../../lib/units';
import { Notice, Sheet } from '../portfolio/Sheet';
import { box, CopyText, Head, Line } from '../portfolio/TxSheet';
import { pbdOf, pdOf, stepDecimals, type Market, type Order } from '../SpotView';

interface Fill {
  id: string;
  role: 'maker' | 'taker';
  price: string;
  base: string;
  quote: string;
  fee: string;
  createdAt: string;
}
type Detail = { order: Order & { updatedAt: string }; trades: Fill[] };

/** An order's state in words. Cancelled after some of it filled reads as partly filled. */
export function orderStatus(o: Pick<Order, 'status' | 'filled'>): { name: string; tone: 'ok' | 'wait' | 'bad' } {
  if (o.status === 'filled') return { name: tr('انجام شد', 'Filled'), tone: 'ok' };
  if (BigInt(o.filled) > 0n) return { name: tr('بخشی انجام شد', 'Partly filled'), tone: 'wait' };
  if (o.status === 'cancelled') return { name: tr('لغو شد', 'Cancelled'), tone: 'bad' };
  return { name: tr('باز', 'Open'), tone: 'wait' };
}

const time = (at: string) => new Date(at).toLocaleString(dateLocale('fa-IR', 'en-GB'), { dateStyle: 'medium', timeStyle: 'medium' });

/** Everything about one of the user's own spot orders: what filled, at which price, the fee, and each trade. */
export function OrderDetailSheet({
  order,
  market: m,
  reasonText,
  onClose,
}: {
  order: Order;
  market: Market;
  reasonText: (reason: string | null) => string;
  onClose: () => void;
}) {
  const [data, setData] = useState<Detail | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    const failed = () => live && setError(tr('معامله‌های این سفارش باز نشد.', 'Could not load the trades of this order.'));
    setData(null);
    setError('');
    authedGet<Detail>(`/api/spot/orders/${order.id}`)
      .then((r) => (r.ok ? live && setData(r.data) : failed()))
      .catch(failed);
    return () => {
      live = false;
    };
  }, [order.id]);

  // the row that was clicked already has the totals; the server's answer adds the trades and the latest state
  const o = data?.order ?? order;
  const buy = o.side === 'buy';
  const filled = BigInt(o.filled);
  const st = orderStatus(o);
  const base = (v: string | bigint) => `${formatUnits(v, m.baseDecimals)} ${m.base}`;
  const quote = (v: string | bigint) => `${formatUnits(v, m.quoteDecimals)} ${m.quote}`;
  const price = (v: string | bigint) => `${formatUnits(v, pdOf(m), stepDecimals(m.priceTick, pdOf(m)))} ${m.quote}`;
  // two digits finer than the market's price step: an average over several trades falls between the steps
  const avg = filled > 0n ? (BigInt(o.filledQuote) * 10n ** BigInt(pbdOf(m) + 4)) / filled : 0n;
  // the fee comes out of what the order receives
  const got = buy ? base : quote;
  const received = (buy ? filled : BigInt(o.filledQuote)) - BigInt(o.fee);
  const num = (s: string) => <bdi className="font-mono-num">{s}</bdi>;
  const reason =
    o.status !== 'cancelled' || !o.cancelReason
      ? ''
      : o.cancelReason === 'user'
        ? tr('خودتان لغو کردید', 'Cancelled by you')
        : o.cancelReason === 'admin'
          ? tr('صرافی لغو کرد', 'Cancelled by the exchange')
          : reasonText(o.cancelReason);

  return (
    <Sheet open onClose={onClose} title={tr('جزئیات سفارش', 'Order details')} subtitle={m.symbol}>
      <Head
        amount={filled > 0n ? `${buy ? '+' : '-'}${base(filled)}` : o.quantity ? base(o.quantity) : quote(o.quoteAmount || '0')}
        sub={filled > 0n ? `${buy ? '-' : '+'}${quote(o.filledQuote)}` : undefined}
        status={st.name}
        tone={st.tone}
        positive={filled > 0n ? buy : undefined}
      />
      <div className={box}>
        <Line label={tr('نوع', 'Type')}>
          <span className={buy ? 'text-emerald-400' : 'text-rose-400'}>{buy ? tr('خرید', 'Buy') : tr('فروش', 'Sell')}</span>
          {' · '}
          {o.type === 'limit' ? tr('محدود (Limit)', 'Limit') : tr('بازار (Market)', 'Market')}
        </Line>
        {o.price && <Line label={tr('قیمت سفارش', 'Order price')}>{num(price(o.price))}</Line>}
        {filled > 0n && (
          <Line label={tr('قیمت میانگین', 'Avg price')}>{num(`${formatUnits(avg, pdOf(m) + 4, stepDecimals(m.priceTick, pdOf(m)) + 2)} ${m.quote}`)}</Line>
        )}
        <Line label={tr('مقدار سفارش', 'Order amount')}>{num(o.quantity ? base(o.quantity) : quote(o.quoteAmount || '0'))}</Line>
        <Line label={tr('انجام‌شده', 'Filled')}>{num(base(filled))}</Line>
        <Line label={tr('جمع کل', 'Total')}>{num(quote(o.filledQuote))}</Line>
        <Line label={tr('کارمزد', 'Fee')}>{num(got(o.fee))}</Line>
        {filled > 0n && <Line label={tr('دریافتی پس از کارمزد', 'Received after fee')}>{num(got(received))}</Line>}
        {reason && <Line label={tr('دلیل لغو', 'Why it was cancelled')}>{reason}</Line>}
        <Line label={tr('زمان ثبت', 'Placed')}>{time(o.createdAt)}</Line>
        {data && o.status !== 'open' && <Line label={tr('آخرین تغییر', 'Last update')}>{time(data.order.updatedAt)}</Line>}
        <Line label={tr('شماره سفارش', 'Order number')}>
          <CopyText value={o.id} />
        </Line>
      </div>

      {error && (
        <div className="mt-4">
          <Notice kind="error">{error}</Notice>
        </div>
      )}
      {!data && !error && filled > 0n && <p className="py-6 text-center text-sm text-slate-500">{tr('در حال بارگذاری…', 'Loading…')}</p>}
      {data && data.trades.length > 0 && (
        <>
          <h3 className="mb-2 mt-5 text-sm font-bold text-white">
            {tr('معاملات', 'Trades')} ({data.trades.length})
          </h3>
          <div className="space-y-2">
            {data.trades.map((t) => (
              <div key={t.id} className={box}>
                <Line label={tr('شماره معامله', 'Trade number')}>
                  <CopyText value={t.id} />
                </Line>
                <Line label={tr('زمان', 'Time')}>{time(t.createdAt)}</Line>
                <Line label={tr('قیمت', 'Price')}>{num(price(t.price))}</Line>
                <Line label={tr('مقدار', 'Amount')}>{num(base(t.base))}</Line>
                <Line label={tr('جمع کل', 'Total')}>{num(quote(t.quote))}</Line>
                <Line label={tr('کارمزد', 'Fee')}>
                  {num(got(t.fee))} <bdi className="text-slate-500">{t.role === 'maker' ? 'Maker' : 'Taker'}</bdi>
                </Line>
              </div>
            ))}
          </div>
        </>
      )}
    </Sheet>
  );
}
