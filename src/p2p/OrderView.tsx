import React, { useCallback, useEffect, useRef, useState } from 'react';
import { BadgeCheck, ImagePlus, Lock, Send, ShieldAlert } from 'lucide-react';
import { IDLE_MS, startAutoRefresh, useAutoRefresh } from '../lib/autoRefresh';
import { api, authedImage, compressImage, fmtAsset, fmtFiat, fmtPrice, timeLeft, useNow, when, type Message, type Order } from './lib';
import { Avatar, Badge, Btn, Card, CopyBtn, Empty, ErrorText, Field, MethodTags, Modal, Notice, Num, Presence, TextArea, cx, useL } from './ui';

export function statusBadge(o: Pick<Order, 'status' | 'cancelReason' | 'resolution'>, L: (en: string, fa: string) => string) {
  switch (o.status) {
    case 'pending_payment':
      return <Badge tone="yellow">{L('Waiting for payment', 'در انتظار پرداخت')}</Badge>;
    case 'paid':
      return <Badge tone="blue">{L('Paid, waiting for release', 'پرداخت شد، در انتظار آزادسازی')}</Badge>;
    case 'appeal':
      return <Badge tone="red">{L('In appeal', 'در اعتراض')}</Badge>;
    case 'completed':
      return <Badge tone="green">{o.resolution === 'released' ? L('Completed by support', 'تکمیل توسط پشتیبانی') : L('Completed', 'تکمیل‌شده')}</Badge>;
    default:
      return (
        <Badge>
          {o.cancelReason === 'timeout'
            ? L('Cancelled: time ran out', 'لغو: زمان تمام شد')
            : o.cancelReason === 'admin'
              ? L('Refunded by support', 'برگشت توسط پشتیبانی')
              : L('Cancelled', 'لغو‌شده')}
        </Badge>
      );
  }
}

/** Text for the system lines the server writes into the chat. */
export function systemText(body: string, L: (en: string, fa: string) => string) {
  const [k, v = ''] = body.split(':');
  switch (k) {
    case 'escrow_locked':
      return L(`🔒 ${v} locked in escrow`, `🔒 ${v} در امانت قفل شد`);
    case 'paid':
      return L(`Buyer marked the order as paid${v ? ` (${v})` : ''}`, `خریدار «پرداخت کردم» را زد${v ? ` (${v})` : ''}`);
    case 'released':
      return v === 'admin' ? L('Support released the crypto to the buyer', 'پشتیبانی کریپتو را به خریدار آزاد کرد') : L('Seller released the crypto. Order completed.', 'فروشنده کریپتو را آزاد کرد. سفارش تکمیل شد.');
    case 'cancelled':
      return v === 'timeout'
        ? L('Payment time ran out. Order cancelled, escrow returned to the seller.', 'زمان پرداخت تمام شد. سفارش لغو و امانت به فروشنده برگشت.')
        : v === 'admin'
          ? L('Support refunded the escrow to the seller.', 'پشتیبانی امانت را به فروشنده برگرداند.')
          : L('Buyer cancelled the order. Escrow returned to the seller.', 'خریدار سفارش را لغو کرد. امانت به فروشنده برگشت.');
    case 'appeal':
      return v === 'buyer' ? L('Buyer opened an appeal. Support will review.', 'خریدار اعتراض ثبت کرد. پشتیبانی بررسی می‌کند.') : L('Seller opened an appeal. Support will review.', 'فروشنده اعتراض ثبت کرد. پشتیبانی بررسی می‌کند.');
    default:
      return body;
  }
}

function ChatImage({ src }: { src: string }) {
  const [url, setUrl] = useState('');
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let u = '';
    authedImage(src)
      .then((x) => setUrl((u = x)))
      .catch(() => {});
    return () => {
      if (u) URL.revokeObjectURL(u);
    };
  }, [src]);
  if (!url) return <div className="mt-1.5 grid h-24 w-36 place-items-center rounded-lg bg-[#16213a] text-xs text-slate-400">🧾</div>;
  return (
    <>
      <img src={url} onClick={() => setOpen(true)} className="mt-1.5 max-h-48 max-w-[220px] cursor-zoom-in rounded-lg border border-[#2a3a5e]" />
      {open && (
        <div className="fixed inset-0 z-[60] grid place-items-center bg-black/80 p-4" onClick={() => setOpen(false)}>
          <img src={url} className="max-h-full max-w-full rounded-lg" />
        </div>
      )}
    </>
  );
}

/** Order chat with receipt images. `base` is /api/p2p/orders/<id> or /api/p2p/admin/orders/<id>. */
export function Chat({ base, me, closed, header }: { base: string; me: 'buyer' | 'seller' | 'admin'; closed?: boolean; header?: React.ReactNode }) {
  const { L } = useL();
  const [msgs, setMsgs] = useState<Message[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const last = useRef('0');

  const poll = useCallback(async () => {
    try {
      const path = me === 'admin' ? base.replace('/messages', '') : `${base}/messages?after=${last.current}`;
      const r = await api<{ messages: Message[] }>(path);
      const fresh = me === 'admin' ? r.messages : r.messages;
      if (fresh.length) {
        last.current = fresh[fresh.length - 1].id;
        setMsgs((m) => (me === 'admin' ? fresh : [...m, ...fresh]));
      }
    } catch {
      /* keep last state */
    }
  }, [base, me]);

  useEffect(() => {
    last.current = '0';
    setMsgs([]);
    void poll();
  }, [poll, closed]);
  // an open trade keeps refreshing while visible: the other side's payment or message must not be missed
  useAutoRefresh(poll, closed ? 30_000 : 4_000, { idleMs: closed ? IDLE_MS : null });
  useEffect(() => {
    box.current?.scrollTo({ top: box.current.scrollHeight });
  }, [msgs.length]);

  const send = async (payload: { body?: string; image?: string }) => {
    setBusy(true);
    setError('');
    try {
      await api(`${base}/messages`, payload);
      setText('');
      await poll();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const pick = async (f: File | undefined) => {
    if (!f) return;
    try {
      await send({ image: await compressImage(f) });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="flex h-full min-h-[460px] flex-col">
      {header}
      <div ref={box} className="flex-1 space-y-2.5 overflow-y-auto p-4" style={{ maxHeight: 560 }}>
        {msgs.map((m) => {
          if (m.sender === 'system')
            return (
              <div key={m.id} className="mx-auto w-fit max-w-[90%] rounded-full border border-[#1c2742] bg-[#0f1626] px-3 py-1 text-center text-xs text-slate-400">
                {systemText(m.body || '', L)}
              </div>
            );
          const mine = m.sender === me;
          const isAdmin = m.sender === 'admin';
          return (
            <div key={m.id} className={cx('flex', mine ? 'justify-start' : 'justify-end', isAdmin && 'justify-center')}>
              <div
                className={cx(
                  'max-w-[80%] rounded-xl px-3 py-2 text-[13px] leading-6',
                  isAdmin ? 'bg-rose-950/60 text-rose-100' : mine ? 'rounded-ee-sm bg-emerald-900/50' : 'rounded-es-sm bg-[#111a2e]',
                )}
              >
                {(isAdmin || me === 'admin') && <div className="mb-0.5 text-[11px] font-bold opacity-70">{isAdmin ? L('Support', 'پشتیبانی') : m.sender === 'buyer' ? L('Buyer', 'خریدار') : L('Seller', 'فروشنده')}</div>}
                {m.body && <div className="whitespace-pre-wrap break-words">{m.body}</div>}
                {m.image && <ChatImage src={`${base}/messages/${m.id}/image`} />}
                <div className="mt-0.5 text-[10px] opacity-50">{new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>
              </div>
            </div>
          );
        })}
        {msgs.length === 0 && <Empty>{L('No messages yet', 'هنوز پیامی نیست')}</Empty>}
      </div>
      <ErrorText>{error}</ErrorText>
      {!closed && (
        <form
          className="flex gap-2 border-t border-[#1c2742] p-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) void send({ body: text.trim() });
          }}
        >
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={1000}
            placeholder={me === 'admin' ? L('Message both sides…', 'پیام به هر دو طرف…') : L('Write a message…', 'پیام بنویسید…')}
            className="min-w-0 flex-1 rounded-xl border border-[#1c2742] bg-[#111a2e] px-3 py-2 text-sm outline-none focus:border-emerald-600"
          />
          <input ref={file} type="file" accept="image/*" className="hidden" onChange={(e) => void pick(e.target.files?.[0])} />
          <Btn type="button" kind="ghost" className="px-3" onClick={() => file.current?.click()} disabled={busy} title={L('Send receipt', 'ارسال رسید')}>
            <ImagePlus className="h-4 w-4" />
          </Btn>
          <Btn type="submit" className="px-3" busy={busy}>
            <Send className="h-4 w-4" />
          </Btn>
        </form>
      )}
    </div>
  );
}

export function OrderPage({ id, onBack }: { id: string; onBack: () => void }) {
  const { L, fa } = useL();
  const [o, setO] = useState<Order | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [dialog, setDialog] = useState<'' | 'paid' | 'cancel' | 'release' | 'appeal'>('');
  const [method, setMethod] = useState(0);
  const [reason, setReason] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const now = useNow();

  const load = useCallback(async () => {
    try {
      const r = await api<{ order: Order }>(`/api/p2p/orders/${id}`);
      setO(r.order);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);
  const live = !o || ['pending_payment', 'paid', 'appeal'].includes(o.status);
  useAutoRefresh(load, live ? 5_000 : 30_000, { idleMs: live ? null : IDLE_MS });

  const act = async (path: string, body: unknown = {}) => {
    setBusy(path);
    setError('');
    try {
      await api(`/api/p2p/orders/${id}/${path}`, body);
      setDialog('');
      setConfirm(false);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy('');
    }
  };

  if (!o) return error ? <Notice tone="red">{error}</Notice> : <Empty>{L('Loading…', 'در حال بارگذاری…')}</Empty>;
  const open = ['pending_payment', 'paid', 'appeal'].includes(o.status);
  const buyer = o.role === 'buyer';
  const deadline = new Date(o.payDeadline).getTime() - now;
  const appealIn = o.appealOpensAt ? new Date(o.appealOpensAt).getTime() - now : Infinity;
  const step = o.status === 'pending_payment' ? 2 : o.status === 'completed' ? 4 : 3;
  const fiat = `${fmtFiat(o.fiatAmount, o.fiat)} ${o.fiat}`;
  const crypto = `${fmtAsset(o.amount, o.decimals, 6)} ${o.asset}`;

  const chatHeader = o.counterparty && (
    <div className="flex items-center gap-2.5 border-b border-[#1c2742] px-4 py-3">
      <Avatar name={o.counterparty.nickname} online={o.counterparty.online} />
      <div>
        <div className="flex items-center gap-1.5 font-bold">
          {o.counterparty.nickname} {o.counterparty.merchant && <BadgeCheck className="h-4 w-4 text-amber-400" />}
        </div>
        <Presence online={o.counterparty.online} lastSeen={o.counterparty.lastSeen} className="text-xs" />
      </div>
    </div>
  );

  return (
    <div>
      <button onClick={onBack} className="mb-3 text-sm text-slate-400 hover:text-white">
        {fa ? '→' : '←'} {L('Orders', 'سفارش‌ها')}
      </button>
      <div className="grid gap-4 lg:grid-cols-[1.35fr_1fr]">
        <div className="space-y-4">
          <Card className="p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-xl font-bold">
                  {buyer ? L(`Buy ${o.asset} from ${o.seller}`, `خرید ${o.asset} از ${o.seller}`) : L(`Sell ${o.asset} to ${o.buyer}`, `فروش ${o.asset} به ${o.buyer}`)}
                </h2>
                <div className="mt-1 text-xs text-slate-400">
                  {L('Order', 'سفارش')} <Num>{o.id}</Num>
                  <CopyBtn value={o.id} /> · {when(o.createdAt, fa)}
                </div>
                <div className="mt-2">{statusBadge(o, L)}</div>
              </div>
              {o.status === 'pending_payment' && (
                <div className="text-end">
                  <div className="text-xs text-slate-400">{buyer ? L('Pay within', 'زمان باقی‌مانده برای پرداخت') : L('Buyer must pay within', 'خریدار باید پرداخت کند تا')}</div>
                  <Num className="text-3xl font-extrabold text-amber-300">{timeLeft(deadline)}</Num>
                </div>
              )}
            </div>
            <div className="mt-5 flex items-center gap-2 text-xs sm:text-sm">
              {[L('Order created', 'ثبت سفارش'), buyer ? L('Pay the seller', 'پرداخت به فروشنده') : L('Buyer pays you', 'خریدار پرداخت می‌کند'), L('Crypto released', 'آزادسازی کریپتو')].map((s, i) => (
                <React.Fragment key={s}>
                  <div className={cx('flex items-center gap-2', step > i + 1 ? 'text-slate-200' : step === i + 1 ? 'text-white' : 'text-slate-500')}>
                    <span
                      className={cx(
                        'grid h-6 w-6 flex-none place-items-center rounded-full text-xs font-extrabold',
                        step > i + 1 ? 'bg-emerald-500 text-emerald-950' : step === i + 1 ? 'border border-emerald-500 text-emerald-300' : 'border border-[#1c2742]',
                      )}
                    >
                      {step > i + 1 ? '✓' : i + 1}
                    </span>
                    <span className="hidden sm:inline">{s}</span>
                  </div>
                  {i < 2 && <div className="h-px flex-1 bg-[#1c2742]" />}
                </React.Fragment>
              ))}
            </div>
          </Card>

          <div className="grid gap-4 md:grid-cols-2">
            <Card className="p-5">
              <h3 className="mb-2 font-bold">{L('Order details', 'جزئیات سفارش')}</h3>
              <KV k={buyer ? L('You pay', 'مبلغ پرداختی') : L('You receive (fiat)', 'دریافت می‌کنید')} v={<Num className="text-lg font-extrabold text-emerald-300">{fiat}</Num>} />
              <KV k={L('Price', 'قیمت')} v={<Num>{fmtPrice(o.price)} {o.fiat}</Num>} />
              <KV k={buyer ? L('You receive', 'دریافت می‌کنید') : L('You sell', 'می‌فروشید')} v={<Num>{buyer ? fmtAsset(o.receive, o.decimals, 6) : fmtAsset(o.amount, o.decimals, 6)} {o.asset}</Num>} />
              {BigInt(o.fee) > 0n && <KV k={L('Advertiser fee', 'کارمزد آگهی‌دهنده')} v={<Num>{fmtAsset(o.fee, o.decimals, 6)} {o.asset}</Num>} />}
              <KV
                k={L('Escrow', 'امانت')}
                v={
                  open ? (
                    <Badge tone="green">
                      <Lock className="h-3 w-3" /> <Num>{fmtAsset(o.escrow, o.decimals, 6)}</Num> {o.asset}
                    </Badge>
                  ) : (
                    <span className="text-slate-400">{o.status === 'completed' ? L('Released', 'آزاد شد') : L('Returned', 'برگشت')}</span>
                  )
                }
              />
            </Card>
            {buyer ? (
              <Card className="p-5">
                <h3 className="mb-2 font-bold">
                  {o.status === 'completed' || o.status === 'cancelled' ? L('Payment method', 'روش پرداخت') : L('Pay to this account', 'به این حساب پرداخت کنید')}
                </h3>
                {o.payMethods.length > 1 && (
                  <div className="mb-2 flex flex-wrap gap-1.5">
                    {o.payMethods.map((m, i) => (
                      <button
                        key={i}
                        onClick={() => setMethod(i)}
                        className={cx('rounded-lg border px-2.5 py-1 text-xs', i === method ? 'text-white' : 'border-[#1c2742] text-slate-400')}
                        style={i === method ? { borderColor: m.color } : undefined}
                      >
                        {m.name}
                      </button>
                    ))}
                  </div>
                )}
                {o.payMethods[method]?.accountNumber ? (
                  <>
                    <KV k={L('Method', 'روش')} v={o.payMethods[method].name} />
                    <KV k={L('Account holder', 'نام صاحب حساب')} v={<span>{o.payMethods[method].accountName}<CopyBtn value={o.payMethods[method].accountName || ''} /></span>} />
                    <KV
                      k={o.payMethods[method].accountLabel || L('Account', 'حساب')}
                      v={
                        <span>
                          <Num>{o.payMethods[method].accountNumber}</Num>
                          <CopyBtn value={o.payMethods[method].accountNumber || ''} />
                        </span>
                      }
                    />
                    {o.payMethods[method].extra && <KV k={L('Details', 'جزئیات')} v={o.payMethods[method].extra} />}
                    <KV k={L('Reference', 'یادداشت پرداخت')} v={<span><Num>{o.id.slice(-5)}</Num><CopyBtn value={o.id.slice(-5)} /></span>} />
                  </>
                ) : (
                  <>
                    <MethodTags methods={o.payMethods} />
                    {(o.status === 'completed' || o.status === 'cancelled') && (
                      <p className="mt-2 text-xs text-slate-500">{L('Account details are hidden once an order is finished.', 'بعد از پایان سفارش، مشخصات حساب پنهان می‌شود.')}</p>
                    )}
                  </>
                )}
              </Card>
            ) : (
              <Card className="p-5">
                <h3 className="mb-2 font-bold">{L('Buyer', 'خریدار')}</h3>
                <KV k={L('Nickname', 'نام کاربری')} v={o.buyer} />
                <KV k={L('Verified name', 'نام احراز شده')} v={<b>{o.buyerVerifiedName || '—'}</b>} />
                <KV k={L('Paid with', 'پرداخت با')} v={o.paidMethod || '—'} />
                <p className="mt-2 text-xs leading-6 text-slate-400">
                  {L('The payment must come from an account in this exact name. Refuse third-party payments.', 'پرداخت باید از حسابی به همین نام باشد. پرداخت از حساب شخص سوم را قبول نکنید.')}
                </p>
              </Card>
            )}
          </div>

          {open && buyer && o.status === 'pending_payment' && (
            <Notice>
              {L(
                'Pay from an account in your own verified name. Do not write “crypto”, “USDT” or the exchange name in the payment note. Then press “I have paid”.',
                'از حسابی پرداخت کنید که به نام خود شما (مطابق احراز هویت) باشد. در یادداشت پرداخت کلمات «کریپتو / USDT» یا نام صرافی را ننویسید. بعد «پرداخت کردم» را بزنید.',
              )}
            </Notice>
          )}
          {open && !buyer && (
            <Notice tone="red">
              <ShieldAlert className="me-1 inline h-4 w-4" />
              {L(
                'Release only after you see the money in your own account. Do not trust receipts, screenshots or SMS. Releasing cannot be undone.',
                'فقط وقتی آزاد کنید که پول را در حساب خودتان دیده‌اید. به رسید، اسکرین‌شات یا پیامک اعتماد نکنید. آزادسازی برگشت‌ناپذیر است.',
              )}
            </Notice>
          )}
          {o.status === 'appeal' && (
            <Notice tone="blue">
              {L('An appeal is open. Support will review the chat and evidence. Upload your proof in the chat.', 'اعتراض باز است. پشتیبانی چت و مدارک را بررسی می‌کند. مدرک خود را در چت بفرستید.')}
              {o.appealReason && <div className="mt-1 opacity-80">“{o.appealReason}”</div>}
            </Notice>
          )}
          {o.resolveNote && !open && <Notice tone="blue">{L('Support note: ', 'یادداشت پشتیبانی: ')}{o.resolveNote}</Notice>}

          <ErrorText>{error}</ErrorText>
          {open && (
            <div className="flex flex-wrap items-center gap-2">
              {buyer && o.status === 'pending_payment' && (
                <Btn className="px-6 py-3" onClick={() => setDialog('paid')}>
                  {L('I have paid, notify the seller', 'پرداخت کردم، به فروشنده اطلاع بده')}
                </Btn>
              )}
              {!buyer && (
                <Btn className="px-6 py-3" onClick={() => setDialog('release')}>
                  {L(`Payment received, release ${o.asset}`, `پول را دریافت کردم، ${o.asset} آزاد شود`)}
                </Btn>
              )}
              {buyer && (o.status === 'pending_payment' || o.status === 'paid') && (
                <Btn kind="ghost" className="py-3" onClick={() => setDialog('cancel')}>
                  {L('Cancel order', 'لغو سفارش')}
                </Btn>
              )}
              {o.status === 'paid' && (
                <Btn kind="ghost" className="py-3 text-rose-300" disabled={appealIn > 0} onClick={() => setDialog('appeal')}>
                  {L('Appeal', 'اعتراض')} {appealIn > 0 && <Num className="text-slate-400">({timeLeft(appealIn)})</Num>}
                </Btn>
              )}
              <Btn kind="ghost" className="py-3 lg:hidden" onClick={() => setChatOpen(true)}>
                💬 {L('Chat', 'چت')}
              </Btn>
            </div>
          )}
          {o.status === 'completed' && o.role !== 'admin' && <Feedback order={o} onDone={load} />}
          {!open && (
            <Btn kind="ghost" className="lg:hidden" onClick={() => setChatOpen(true)}>
              💬 {L('Chat history', 'تاریخچه چت')}
            </Btn>
          )}
        </div>

        <Card className="hidden overflow-hidden lg:block">
          <Chat base={`/api/p2p/orders/${o.id}`} me={buyer ? 'buyer' : 'seller'} closed={!open && Boolean(o.finishedAt) && Date.now() - new Date(o.finishedAt!).getTime() > 3 * 86_400_000} header={chatHeader} />
        </Card>
      </div>

      {chatOpen && (
        <Modal title={L('Chat', 'چت')} onClose={() => setChatOpen(false)} wide>
          <Chat base={`/api/p2p/orders/${o.id}`} me={buyer ? 'buyer' : 'seller'} header={chatHeader} />
        </Modal>
      )}

      {dialog === 'paid' && (
        <Modal title={L('Confirm payment', 'تأیید پرداخت')} onClose={() => setDialog('')}>
          <p className="text-sm leading-7 text-slate-300">
            {L(`Did you send ${fiat} to the seller’s account? Pressing this without paying can get your account restricted.`, `آیا ${fiat} را به حساب فروشنده فرستادید؟ زدن این دکمه بدون پرداخت باعث محدود شدن حساب شما می‌شود.`)}
          </p>
          <ErrorText>{error}</ErrorText>
          <Btn className="mt-4 w-full py-3" busy={busy === 'paid'} onClick={() => act('paid', { method: o.payMethods[method]?.name })}>
            {L('Yes, I have paid', 'بله، پرداخت کردم')}
          </Btn>
        </Modal>
      )}
      {dialog === 'cancel' && (
        <Modal title={L('Cancel order', 'لغو سفارش')} onClose={() => setDialog('')}>
          <p className="text-sm leading-7 text-slate-300">
            {L('Only cancel if you have NOT paid. If you already paid, ask the seller to release or open an appeal. 3 cancellations in 24 hours pause buying for a day.', 'فقط اگر پرداخت نکرده‌اید لغو کنید. اگر پرداخت کرده‌اید، از فروشنده بخواهید آزاد کند یا اعتراض ثبت کنید. ۳ لغو در ۲۴ ساعت خرید را یک روز متوقف می‌کند.')}
          </p>
          <ErrorText>{error}</ErrorText>
          <Btn kind="danger" className="mt-4 w-full py-3" busy={busy === 'cancel'} onClick={() => act('cancel')}>
            {L('I have not paid, cancel', 'پرداخت نکرده‌ام، لغو شود')}
          </Btn>
        </Modal>
      )}
      {dialog === 'release' && (
        <Modal title={L(`Release ${o.asset}`, `آزادسازی ${o.asset}`)} onClose={() => setDialog('')}>
          <Notice tone="red">
            {L(`Release ${crypto} to ${o.buyer}? Check that ${fiat} from ${o.buyerVerifiedName || o.buyer} is in your own account. This cannot be undone.`, `${crypto} به ${o.buyer} آزاد شود؟ مطمئن شوید ${fiat} از ${o.buyerVerifiedName || o.buyer} در حساب خودتان است. برگشت‌ناپذیر است.`)}
          </Notice>
          <label className="mt-3 flex items-start gap-2 text-sm">
            <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} className="mt-1 h-4 w-4 accent-emerald-500" />
            {L('I checked my account and received the full payment.', 'حسابم را بررسی کردم و کل مبلغ را دریافت کرده‌ام.')}
          </label>
          <ErrorText>{error}</ErrorText>
          <Btn className="mt-4 w-full py-3" disabled={!confirm} busy={busy === 'release'} onClick={() => act('release', { confirm: true })}>
            {L('Release now', 'آزاد شود')}
          </Btn>
        </Modal>
      )}
      {dialog === 'appeal' && (
        <Modal title={L('Open an appeal', 'ثبت اعتراض')} onClose={() => setDialog('')}>
          <Field label={L('What happened?', 'چه اتفاقی افتاد؟')} hint={L('Then upload proof (bank statement, receipt) in the chat.', 'بعد مدرک (صورت‌حساب، رسید) را در چت بفرستید.')}>
            <TextArea value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
          </Field>
          <ErrorText>{error}</ErrorText>
          <Btn kind="danger" className="mt-4 w-full py-3" disabled={reason.trim().length < 5} busy={busy === 'appeal'} onClick={() => act('appeal', { reason })}>
            {L('Open appeal', 'ثبت اعتراض')}
          </Btn>
        </Modal>
      )}
    </div>
  );
}

function KV({ k, v }: { k: React.ReactNode; v: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-dashed border-[#1a2540] py-2 text-sm last:border-0">
      <span className="text-slate-400">{k}</span>
      <span className="text-end">{v}</span>
    </div>
  );
}

function Feedback({ order, onDone }: { order: Order; onDone: () => void }) {
  const { L } = useL();
  const [comment, setComment] = useState('');
  const [error, setError] = useState('');
  if (order.myFeedback)
    return (
      <div className="text-sm text-slate-400">
        {L('Your feedback:', 'بازخورد شما:')} {order.myFeedback.positive ? '👍' : '👎'} {order.myFeedback.comment}
      </div>
    );
  const send = async (positive: boolean) => {
    try {
      await api(`/api/p2p/orders/${order.id}/feedback`, { positive, comment });
      onDone();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <Card className="p-4">
      <div className="mb-2 text-sm font-bold">{L('How was this trade?', 'این معامله چطور بود؟')}</div>
      <input
        value={comment}
        onChange={(e) => setComment(e.target.value)}
        maxLength={200}
        placeholder={L('Optional comment', 'نظر (اختیاری)')}
        className="w-full rounded-xl border border-[#1c2742] bg-[#111a2e] px-3 py-2 text-sm outline-none"
      />
      <div className="mt-2 flex gap-2">
        <Btn kind="ghost" onClick={() => send(true)}>
          👍 {L('Positive', 'مثبت')}
        </Btn>
        <Btn kind="ghost" onClick={() => send(false)}>
          👎 {L('Negative', 'منفی')}
        </Btn>
      </div>
      <ErrorText>{error}</ErrorText>
    </Card>
  );
}

export function OrdersList({ onOpen, unread = {} }: { onOpen: (id: string) => void; unread?: Record<string, number> }) {
  const { L, fa } = useL();
  const [filter, setFilter] = useState<'open' | 'done'>('open');
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    setOrders(null);
    const load = () =>
      api<{ orders: Order[] }>(`/api/p2p/orders?filter=${filter}`)
        .then((r) => setOrders(r.orders))
        .catch((e) => setError((e as Error).message));
    void load();
    return startAutoRefresh(load, 15_000);
  }, [filter]);
  return (
    <div>
      <div className="mb-4 flex gap-2">
        {(['open', 'done'] as const).map((f) => (
          <button key={f} onClick={() => setFilter(f)} className={cx('rounded-lg px-4 py-1.5 text-sm font-semibold', filter === f ? 'bg-[#16213a] text-white' : 'text-slate-400')}>
            {f === 'open' ? L('In progress', 'در جریان') : L('Completed / cancelled', 'تکمیل / لغو')}
          </button>
        ))}
      </div>
      <ErrorText>{error}</ErrorText>
      <Card className="divide-y divide-[#151f36]">
        {orders?.map((o) => (
          <button key={o.id} onClick={() => onOpen(o.id)} className="flex w-full flex-wrap items-center justify-between gap-3 px-4 py-3.5 text-start hover:bg-[#111a2e]">
            <div>
              <div className="font-bold">
                <span className={o.role === 'buyer' ? 'text-emerald-400' : 'text-rose-400'}>{o.role === 'buyer' ? L('Buy', 'خرید') : L('Sell', 'فروش')}</span> {o.asset}{' '}
                <span className="text-sm font-normal text-slate-400">· {o.counterparty?.nickname}</span>
                {unread[o.id] ? (
                  <span className="ms-2 inline-grid h-5 min-w-5 place-items-center rounded-full bg-rose-500 px-1.5 align-middle text-[11px] font-bold text-white">{unread[o.id]}</span>
                ) : null}
              </div>
              <div className="text-xs text-slate-500">
                <Num>{o.id}</Num> · {when(o.createdAt, fa)}
              </div>
            </div>
            <div className="text-end">
              <Num className="font-bold">
                {fmtFiat(o.fiatAmount, o.fiat)} {o.fiat}
              </Num>
              <div className="text-xs text-slate-400">
                <Num>{fmtAsset(o.amount, o.decimals, 4)} {o.asset}</Num>
              </div>
            </div>
            <div className="w-full sm:w-auto">{statusBadge(o, L)}</div>
          </button>
        ))}
        {orders?.length === 0 && <Empty>{L('No orders here.', 'سفارشی نیست.')}</Empty>}
        {orders === null && <Empty>{L('Loading…', 'در حال بارگذاری…')}</Empty>}
      </Card>
    </div>
  );
}
