/** Admin: virtual cards. The "Card Requests" screen of Kabuli Paisa, with the fees and the on/off switch. */
import React, { useEffect, useState } from 'react';
import { CreditCard, Zap } from 'lucide-react';
import { authedPost } from '../firebase';
import { Badge, Btn, Card, CopyBtn, Empty, ErrorText, Field, Input, Modal, Notice, Num, Seg } from '../p2p/ui';
import { shortTime, useConsole, useLoad, usePager } from './admin/ui';

/** The whole amount Ferro asks for, as a plain number to paste into a wallet: a cent rounded off can make Ferro send the money back. */
const depositAmount = (cents: number) => String(Number((cents / 100).toFixed(7)));

interface AdminOrder {
  id: string;
  uid: string;
  accountNo: string | null;
  kind: 'issue' | 'topup';
  cardCents: number;
  feeCents: number;
  status: 'pending' | 'submitting' | 'awaiting_payment' | 'paid' | 'completed' | 'refunded';
  error: string | null;
  reason: string | null;
  deposit: { address: string; asset: string; cents: number; note: string } | null;
  /** the card's id at Ferro, and the reference of this request there */
  cardRef: string | null;
  last4: string | null;
  ferroRef: string | null;
  createdAt: string;
  settledAt: string | null;
}
interface Settings {
  enabled: boolean;
  payerAccount: string;
  ferroPercent: string;
  ferroFixed: string;
  sepexPercent: string;
  sepexFixed: string;
  minUsd: string;
}
interface AdminData {
  key: 'live' | 'sandbox' | 'missing';
  settings: Settings;
  cards: number;
  orders: AdminOrder[];
  problems: Array<{ id: string; type: string; ref: string | null; cents: number | null; problem: string; createdAt: string }>;
}

const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const isOpen = (o: AdminOrder) => o.status !== 'completed' && o.status !== 'refunded';

export function AdminCardsPanel({ fa }: { fa: boolean }) {
  const L = (en: string, persian: string) => (fa ? persian : en);
  const nav = useConsole();
  const { data, error, reload } = useLoad<AdminData>('/api/admin/cards');
  const [tab, setTab] = useState<'topup' | 'issue' | 'done'>('topup');
  const [payId, setPayId] = useState('');
  const [rejecting, setRejecting] = useState<AdminOrder | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [draft, setDraft] = useState<Settings | null>(null);

  useEffect(() => {
    if (data) setDraft((d) => d ?? data.settings);
  }, [data]);

  const run = async (name: string, url: string, body: unknown = {}) => {
    setBusy(name);
    setMsg('');
    const r = await authedPost(url, body).catch((e: Error) => ({ ok: false, data: { error: e.message } }));
    if (!r.ok) setMsg(r.data.error || 'Failed');
    await reload();
    setBusy('');
    return r.ok;
  };
  const order = (o: AdminOrder, step: string, body?: unknown) => run(`${o.id}:${step}`, `/api/admin/cards/orders/${o.id}/${step}`, body);

  const orders = data?.orders ?? [];
  const open = (kind: AdminOrder['kind']) => orders.filter((o) => isOpen(o) && o.kind === kind);
  const { rows, pager } = usePager(tab === 'done' ? orders.filter((o) => !isOpen(o)) : open(tab));

  if (!data || !draft) return <Card className="p-5 text-sm text-slate-400">{error || L('Loading…', 'در حال بارگذاری…')}</Card>;

  const status: Record<AdminOrder['status'], [string, 'green' | 'yellow' | 'red' | 'blue' | 'slate']> = {
    pending: [L('Pending', 'در انتظار شما'), 'yellow'],
    submitting: [L('Sending to Ferro', 'در حال ارسال به فیرو'), 'blue'],
    awaiting_payment: [L('Waiting for your transfer', 'منتظر واریز شما'), 'yellow'],
    paid: [L('Ferro received it', 'فیرو پول را گرفت'), 'blue'],
    completed: [L('Done', 'انجام شد'), 'green'],
    refunded: [L('Rejected, refunded', 'رد شد، پول برگشت'), 'red'],
  };
  const problems: Record<string, string> = {
    no_order: L('A card was made that fits no order', 'کارتی ساخته شد که به هیچ سفارشی نمی‌خورد'),
    no_card: L('A message about a card Sepex does not know', 'پیام دربارهٔ کارتی که در Sepex نیست'),
    unknown_topup: L('A card was topped up without a matching order', 'کارتی بدون سفارش برابر شارژ شد'),
    paid_after_refund: L('Paid at Ferro after the order was refunded', 'بعد از برگشت پول، سفارش در فیرو پرداخت شد'),
    card_after_refund: L('A card was made after the order was refunded', 'بعد از برگشت پول، کارت ساخته شد'),
  };
  const pay = orders.find((o) => o.id === payId);
  const field = (key: Exclude<keyof Settings, 'enabled'>, label: string) => (
    <Field label={label}>
      <Input dir="ltr" value={draft[key]} onChange={(e) => setDraft({ ...draft, [key]: e.target.value })} />
    </Field>
  );
  const save = async (next: Settings) => {
    if (await run('settings', '/api/admin/cards/settings', next)) {
      setDraft(next);
      setMsg(L('Saved.', 'ذخیره شد.'));
    }
  };

  return (
    <div className="space-y-4">
      <Card className="space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-base font-bold">
              <CreditCard className="h-5 w-5 text-cyan-400" />
              {L('Virtual cards', 'کارت‌های مجازی')}
              <Badge tone={data.settings.enabled ? 'green' : 'slate'}>{data.settings.enabled ? L('On', 'روشن') : L('Off', 'خاموش')}</Badge>
            </h2>
            <p className="mt-1 text-sm text-slate-400">
              {L('Cards issued: ', 'کارت‌های صادرشده: ')}
              <Num>{data.cards}</Num>
            </p>
          </div>
          <Btn kind={data.settings.enabled ? 'danger' : 'primary'} busy={busy === 'settings'} onClick={() => save({ ...draft, enabled: !data.settings.enabled })}>
            {data.settings.enabled ? L('Turn off', 'خاموش کردن') : L('Turn on for users', 'روشن کردن برای کاربران')}
          </Btn>
        </div>
        {data.key === 'missing' && <Notice>{L('The Ferro key is not on the server yet. Run scripts/ferro-setup.sh.', 'کلید فیرو هنوز روی سرور نیست. اسکریپت scripts/ferro-setup.sh را اجرا کنید.')}</Notice>}
        {data.key === 'sandbox' && <Notice>{L('This is a test key of Ferro. Its cards are not real.', 'این کلید آزمایشی فیرو است و کارت‌هایش واقعی نیست.')}</Notice>}
        {msg && <p className="text-sm text-sky-300">{msg}</p>}
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
          {field('ferroPercent', L('Ferro fee (%)', 'فیس فیرو (٪)'))}
          {field('ferroFixed', L('Ferro fixed, new card ($)', 'فیس ثابت فیرو، کارت نو ($)'))}
          {field('sepexPercent', L('Sepex fee (%)', 'فیس Sepex (٪)'))}
          {field('sepexFixed', L('Sepex fixed, new card ($)', 'فیس ثابت Sepex، کارت نو ($)'))}
          {field('minUsd', L('Minimum amount ($)', 'حداقل مبلغ ($)'))}
          {field('payerAccount', L('Account that receives the money', 'شماره حسابی که پول را می‌گیرد'))}
        </div>
        <p className="text-xs leading-6 text-slate-400">
          {L('You pay Ferro yourself. When the card is ready, what the user paid goes to this 8-digit Sepex account.', 'پول فیرو را خود شما می‌پردازید. وقتی کارت آماده شد، پول کاربر به این حساب ۸ رقمی Sepex می‌رود.')}
        </p>
        <Btn kind="ghost" busy={busy === 'settings'} onClick={() => save({ ...draft, enabled: data.settings.enabled })}>
          {L('Save fees and account', 'ذخیرهٔ فیس‌ها و حساب')}
        </Btn>
      </Card>

      {data.problems.length > 0 && (
        <Notice tone="red">
          <b>{L('Messages of Ferro that need you', 'پیام‌های فیرو که باید بررسی کنید')}</b>
          {data.problems.map((p) => (
            <div key={p.id} className="mt-1">
              {problems[p.problem] ?? p.problem}
              {p.cents !== null && <> · <Num>{usd(p.cents)}</Num></>} · {shortTime(p.createdAt, fa)}
              <div className="break-all text-xs opacity-80"><Num>{p.ref}</Num></div>
            </div>
          ))}
        </Notice>
      )}

      <Card className="p-4">
        <Seg
          value={tab}
          onChange={setTab}
          options={[
            { value: 'topup', label: `${L('Top-ups', 'شارژ')} (${open('topup').length})` },
            { value: 'issue', label: `${L('New cards', 'کارت نو')} (${open('issue').length})` },
            { value: 'done', label: L('Finished', 'تمام‌شده') },
          ]}
        />
        {!rows.length && <Empty>{L('Nothing here.', 'چیزی نیست.')}</Empty>}
        <div className="mt-3 grid gap-3 md:grid-cols-2">
          {rows.map((o) => (
            <div key={o.id} className="space-y-3 rounded-2xl border border-[#1c2742] bg-[#0b1120] p-4">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <button type="button" onClick={() => nav?.openAccount({ user: o.uid })} className="flex items-center gap-1.5 text-sm font-bold text-cyan-300 hover:underline cursor-pointer">
                    {o.kind === 'topup' ? <Zap className="h-4 w-4" /> : <CreditCard className="h-4 w-4" />}
                    {L('Account', 'حساب')} <Num>{o.accountNo ?? '—'}</Num>
                  </button>
                  <p className="mt-0.5 text-xs text-slate-500">
                    {shortTime(o.createdAt, fa)}
                    {o.settledAt && <> · {L('finished', 'پایان')} {shortTime(o.settledAt, fa)}</>}
                  </p>
                </div>
                <Badge tone={status[o.status][1]}>{status[o.status][0]}</Badge>
              </div>
              <div className="grid grid-cols-2 gap-2 text-sm">
                <div className="rounded-xl bg-[#111a2e] p-2.5">
                  <div className="text-xs text-slate-400">{L('Card amount', 'مبلغ کارت')}</div>
                  <Num className="font-bold text-emerald-300">{usd(o.cardCents)}</Num>
                </div>
                <div className="rounded-xl bg-[#111a2e] p-2.5">
                  <div className="text-xs text-slate-400">{L('Reserved from the user', 'قفل‌شده از کاربر')}</div>
                  <Num className="font-bold">{usd(o.cardCents + o.feeCents)}</Num>
                </div>
              </div>
              {[
                [L('Card reference', 'رفرنس کارت'), o.cardRef, o.last4],
                [L('Request reference', 'رفرنس درخواست'), o.ferroRef !== o.cardRef ? o.ferroRef : null, null],
              ].map(([label, ref, last4]) => ref && (
                <div key={label} className="text-xs text-slate-400">
                  {label} {last4 && <Num>(•••• {last4})</Num>}
                  <div dir="ltr" className="flex items-center justify-between gap-2 text-slate-300">
                    <span className="break-all font-mono">{ref}</span>
                    <CopyBtn value={ref} />
                  </div>
                </div>
              ))}
              {o.error && <p className="text-xs text-rose-300">{o.error}</p>}
              {o.reason && <p className="text-xs text-slate-400">{L('Reason: ', 'دلیل: ')}{o.reason}</p>}
              {isOpen(o) && (
                <div className="flex gap-2">
                  {o.deposit && o.status !== 'pending' ? (
                    <Btn kind="ghost" className="flex-1" onClick={() => setPayId(o.id)}>{L('View wallet address', 'دیدن آدرس واریز')}</Btn>
                  ) : (
                    <Btn className="flex-1" busy={busy === `${o.id}:submit`} disabled={busy !== ''} onClick={async () => (await order(o, 'submit')) && setPayId(o.id)}>
                      {o.kind === 'topup' ? L('Get deposit wallet', 'گرفتن آدرس واریز') : L('Approve and get wallet', 'تأیید و گرفتن آدرس')}
                    </Btn>
                  )}
                  {o.status !== 'paid' && (
                    <Btn kind="danger" disabled={busy !== ''} onClick={() => { setReason(''); setMsg(''); setRejecting(o); }}>{L('Reject', 'رد')}</Btn>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
        {pager}
      </Card>

      {pay?.deposit && (
        <Modal title={L('Transfer to the Ferro wallet', 'واریز به آدرس فیرو')} onClose={() => setPayId('')}>
          <div className="space-y-3 text-sm">
            <p className="leading-7 text-slate-300">
              {L('Send the exact amount below. The card is finished automatically when Ferro confirms it.', 'دقیقاً همین مبلغ را بفرستید. وقتی فیرو تأیید کند، کارت خودکار تمام می‌شود.')}
            </p>
            <div className="space-y-2 rounded-xl bg-[#111a2e] p-3.5">
              {([
                [L('Send exactly', 'دقیقاً بفرستید'), `${(pay.deposit.cents / 100).toFixed(2)} ${pay.deposit.asset.split(':')[1]?.toUpperCase() ?? ''}`],
                [L('Network', 'شبکه'), pay.deposit.asset.split(':')[0].toUpperCase()],
                [L('Card amount', 'مبلغ کارت'), usd(pay.cardCents)],
                [L('Reserved from the user', 'قفل‌شده از کاربر'), usd(pay.cardCents + pay.feeCents)],
                [L('Account', 'حساب'), pay.accountNo ?? '—'],
              ] as const).map(([k, v], i) => (
                <div key={k} className="flex justify-between gap-3">
                  <span className="text-slate-400">{k}</span>
                  <span className="flex items-center gap-2">
                    <Num className={i === 0 ? 'text-base font-bold text-amber-300' : 'font-semibold'}>{v}</Num>
                    {i === 0 && pay.deposit && <CopyBtn value={depositAmount(pay.deposit.cents)} />}
                  </span>
                </div>
              ))}
            </div>
            <div>
              <div className="mb-1.5 text-slate-400">{L('Deposit address', 'آدرس واریز')}</div>
              <div dir="ltr" className="flex items-center justify-between gap-2 rounded-xl border border-[#1c2742] p-3">
                <span className="break-all font-mono text-xs">{pay.deposit.address}</span>
                <CopyBtn value={pay.deposit.address} />
              </div>
            </div>
            {pay.deposit.note && <p dir="ltr" className="break-words text-left text-xs text-slate-400">{pay.deposit.note}</p>}
            <Btn className="w-full" onClick={() => setPayId('')}>{L('Done, waiting for the transfer', 'تمام، منتظر واریز')}</Btn>
            {isOpen(pay) && (
              <details className="text-xs text-slate-400">
                <summary className="cursor-pointer">{L('I paid, but it did not finish', 'واریز کردم ولی تمام نشد')}</summary>
                <p className="mt-2 leading-6">
                  {pay.kind === 'issue'
                    ? L('Sepex asks Ferro whether the card exists and finishes the order if it does.', 'Sepex از فیرو می‌پرسد که کارت ساخته شده یا نه و اگر ساخته شده بود، سفارش را تمام می‌کند.')
                    : L('First see in Ferro that the top-up is on the card. Then finish the order here.', 'اول در فیرو ببینید که شارژ روی کارت آمده است. بعد سفارش را اینجا تمام کنید.')}
                </p>
                <Btn kind="ghost" className="mt-2" busy={busy === `${pay.id}:check`} onClick={() => order(pay, 'check', { arrived: true })}>
                  {pay.kind === 'issue' ? L('Check with Ferro', 'پرسیدن از فیرو') : L('The top-up is on the card', 'شارژ روی کارت آمده است')}
                </Btn>
                <ErrorText>{msg}</ErrorText>
              </details>
            )}
          </div>
        </Modal>
      )}

      {rejecting && (
        <Modal title={L('Reason for rejection', 'دلیل رد کردن')} onClose={() => setRejecting(null)}>
          <div className="space-y-3">
            {rejecting.status !== 'pending' && (
              <Notice tone="red">{L('If you already sent money to Ferro for this order, do not reject it: the user would get the money back and the card too.', 'اگر برای این سفارش به فیرو پول فرستاده‌اید، رد نکنید: کاربر هم پول را پس می‌گیرد و هم کارت را.')}</Notice>
            )}
            <Input value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} placeholder={L('The user sees this', 'کاربر این متن را می‌بیند')} />
            <ErrorText>{msg}</ErrorText>
            <div className="flex gap-2">
              <Btn kind="danger" className="flex-1" disabled={!reason.trim()} busy={busy === `${rejecting.id}:reject`} onClick={async () => (await order(rejecting, 'reject', { reason })) && setRejecting(null)}>
                {L('Reject and refund', 'رد و برگشت پول')}
              </Btn>
              <Btn kind="ghost" onClick={() => setRejecting(null)}>{L('Cancel', 'انصراف')}</Btn>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
