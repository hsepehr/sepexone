import React, { useEffect, useState } from 'react';
import { Check, Copy, ExternalLink } from 'lucide-react';
import { authedGet } from '../../firebase';
import { dateLocale, tr } from '../../i18n';
import { explorerTx } from '../../lib/explorer';
import { giftName } from '../../lib/gifts';
import { formatUnits } from '../../lib/units';
import { shortAddr } from './assetMeta';
import { Notice, Sheet } from './Sheet';

/** One of the user's own transactions, as the server sends it. */
export interface UserTx {
  kind: 'transfer' | 'deposit' | 'withdrawal' | 'project' | 'return' | 'trade' | 'p2p' | 'gift';
  id: string;
  status: string;
  direction: 'in' | 'out';
  asset: string;
  decimals: number;
  amount: string;
  fee: string | null;
  quote: { asset: string; decimals: number; amount: string } | null;
  counterparty: { label: string | null; accountNo: string | null } | null;
  chain: string | null;
  hash: string | null;
  address: string | null;
  note: string | null;
  createdAt: string;
}
interface Detail {
  tx: UserTx;
  steps: Array<{ status: string; at: string }>;
  changes: Array<{ asset: string; decimals: number; amount: string; balanceAfter: string | null; locked: boolean; at: string }>;
}
/** A swap, stake or futures move: it happened in the user's own wallet, so the exchange has no more about it. */
export interface WalletTx {
  title: string;
  amount: string;
  received?: string;
  /** a purchase: what it cost */
  paid?: string;
  status: string;
  network: string;
  hash: string;
  href?: string;
  when: Date | null;
}
export type OpenTx = { id: string; kind?: UserTx['kind']; at?: string } | WalletTx;
export type StatusOf = (status: string) => { name: string; tone: 'ok' | 'wait' | 'bad' };

export function txTitle(t: UserTx): string {
  const names: Record<UserTx['kind'], [string, string]> = {
    transfer: [tr('ارسال داخلی', 'Sent'), tr('دریافت داخلی', 'Received')],
    deposit: [tr('واریز', 'Deposit'), tr('واریز', 'Deposit')],
    withdrawal: [tr('برداشت', 'Withdrawal'), tr('برداشت', 'Withdrawal')],
    project: [tr('ارسال از پروژه', 'Sent from a project'), tr('دریافت از پروژه', 'Received from a project')],
    return: [tr('ارسال به پروژه', 'Sent to a project'), tr('دریافت از کاربر', 'Received from a user')],
    trade: [tr('فروش اسپات', 'Spot sale'), tr('خرید اسپات', 'Spot purchase')],
    p2p: [tr('فروش P2P', 'P2P sale'), tr('خرید P2P', 'P2P purchase')],
    gift: [giftName(), giftName()],
  };
  return names[t.kind][t.direction === 'out' ? 0 : 1];
}
export const txTime = (at: string | Date) => new Date(at).toLocaleString(dateLocale('fa-IR', 'en-US'), { dateStyle: 'medium', timeStyle: 'short' });

export function Line({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 border-b border-white/[0.05] py-2.5 last:border-0">
      <span className="shrink-0 text-slate-400">{label}</span>
      <span className="min-w-0 break-words text-end text-white">{children}</span>
    </div>
  );
}

export function CopyText({ value, short }: { value: string; short?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard?.writeText(value);
        setDone(true);
        setTimeout(() => setDone(false), 1500);
      }}
      aria-label={tr('کپی', 'Copy')}
      className="inline-flex max-w-full items-center gap-1.5 hover:text-emerald-300 cursor-pointer"
    >
      <bdi className="min-w-0 break-all font-mono-num">{short ?? value}</bdi>
      {done ? <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" /> : <Copy className="h-3.5 w-3.5 shrink-0 text-slate-500" />}
    </button>
  );
}

const TONE = { ok: 'bg-emerald-500/12 text-emerald-300', wait: 'bg-amber-500/12 text-amber-300', bad: 'bg-rose-500/12 text-rose-300' };

export function Head({ amount, sub, status, tone, positive }: { amount: string; sub?: string; status: string; tone: keyof typeof TONE; positive?: boolean }) {
  return (
    <div className="pb-4 text-center">
      <div dir="ltr" className={`font-mono-num text-2xl font-bold ${positive ? 'text-emerald-400' : positive === false && tone !== 'bad' ? 'text-rose-400' : 'text-white'}`}>{amount}</div>
      {sub && <div dir="ltr" className="font-mono-num text-sm text-slate-400">{sub}</div>}
      <span className={`mt-2 inline-block rounded-full px-3 py-1 text-xs font-semibold ${TONE[tone]}`}>{status}</span>
    </div>
  );
}

function ExplorerLink({ href }: { href: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="mt-4 flex items-center justify-center gap-2 rounded-2xl bg-white/[0.06] py-3 text-sm font-semibold text-sky-300 hover:bg-white/10">
      {tr('دیدن در بلاکچین', 'View on the blockchain')}
      <ExternalLink className="h-4 w-4" />
    </a>
  );
}

export const box = 'rounded-2xl bg-white/[0.03] px-4 text-sm';

/** Everything the user may know about one of their transactions: never the other side's legal name or balance. */
export function TxSheet({ open, statusOf, onClose }: { open: OpenTx; statusOf: StatusOf; onClose: () => void }) {
  if (!('id' in open)) {
    const st = statusOf(open.status);
    return (
      <Sheet open onClose={onClose} title={open.title}>
        <Head amount={open.amount} status={st.name} tone={st.tone} />
        <div className={box}>
          {open.paid && <Line label={tr('پرداخت', 'Paid')}><bdi className="font-mono-num">{open.paid}</bdi></Line>}
          {open.received && <Line label={tr('دریافت', 'Received')}><bdi className="font-mono-num">{open.received}</bdi></Line>}
          {open.when && <Line label={tr('زمان', 'Time')}>{txTime(open.when)}</Line>}
          <Line label={tr('شبکه', 'Network')}>{open.network}</Line>
          {open.hash && <Line label={tr('هش تراکنش', 'Transaction hash')}><CopyText value={open.hash} short={shortAddr(open.hash)} /></Line>}
        </div>
        {open.href && <ExplorerLink href={open.href} />}
      </Sheet>
    );
  }
  return <ExchangeTx open={open} statusOf={statusOf} onClose={onClose} />;
}

function ExchangeTx({ open, statusOf, onClose }: { open: { id: string; kind?: string; at?: string }; statusOf: StatusOf; onClose: () => void }) {
  const [data, setData] = useState<Detail | null>(null);
  const [error, setError] = useState('');
  const { id, kind = '', at = '' } = open;
  useEffect(() => {
    let live = true;
    setData(null);
    setError('');
    authedGet<Detail>(`/api/transactions/detail?${new URLSearchParams({ id, kind, at })}`)
      .then((r) => {
        if (!live) return;
        if (r.ok) setData(r.data);
        else setError(r.data.error || tr('مشخصات تراکنش باز نشد.', 'Could not load the transaction.'));
      })
      .catch(() => live && setError(tr('مشخصات تراکنش باز نشد.', 'Could not load the transaction.')));
    return () => {
      live = false;
    };
  }, [id, kind, at]);

  const t = data?.tx;
  const st = t && statusOf(t.status);
  return (
    <Sheet open onClose={onClose} title={t ? txTitle(t) : tr('مشخصات تراکنش', 'Transaction details')}>
      {error && <Notice kind="error">{error}</Notice>}
      {!t && !error && <p className="py-10 text-center text-sm text-slate-500">{tr('در حال بارگذاری…', 'Loading…')}</p>}
      {data && t && st && (
        <>
          <Head
            amount={`${t.direction === 'in' ? '+' : '-'}${formatUnits(t.amount, t.decimals)} ${t.asset}`}
            sub={t.quote ? `${formatUnits(t.quote.amount, t.quote.decimals)} ${t.quote.asset}` : undefined}
            status={st.name}
            tone={st.tone}
            positive={t.direction === 'in'}
          />
          <div className={box}>
            <Line label={tr('شماره', 'Number')}><CopyText value={t.id} /></Line>
            <Line label={tr('زمان', 'Time')}>{txTime(t.createdAt)}</Line>
            {t.counterparty?.label && (
              <Line label={t.direction === 'out' ? tr('به', 'To') : tr('از', 'From')}>
                <bdi>{t.counterparty.label}</bdi> {t.counterparty.accountNo && <bdi className="font-mono-num text-slate-400">#{t.counterparty.accountNo}</bdi>}
              </Line>
            )}
            {t.address && <Line label={t.direction === 'out' ? tr('به', 'To') : tr('از', 'From')}><CopyText value={t.address} short={shortAddr(t.address)} /></Line>}
            {t.fee && <Line label={tr('کارمزد', 'Fee')}><bdi className="font-mono-num">{formatUnits(t.fee, t.decimals)} {t.asset}</bdi></Line>}
            {t.fee && t.kind === 'withdrawal' && (
              <Line label={tr('مبلغ دریافتی', 'You receive')}><bdi className="font-mono-num">{formatUnits((BigInt(t.amount) - BigInt(t.fee)).toString(), t.decimals)} {t.asset}</bdi></Line>
            )}
            {t.chain && <Line label={tr('شبکه', 'Network')}>{t.chain}</Line>}
            {t.hash && <Line label={tr('هش تراکنش', 'Transaction hash')}><CopyText value={t.hash} short={shortAddr(t.hash)} /></Line>}
            {t.note && <Line label={tr('یادداشت', 'Note')}><bdi>{t.note}</bdi></Line>}
          </div>

          {data.steps.length > 0 && (
            <>
              <h3 className="mb-2 mt-5 text-sm font-bold text-white">{tr('مراحل', 'Steps')}</h3>
              <div className={box}>{data.steps.map((s, i) => <Line key={i} label={txTime(s.at)}>{statusOf(s.status).name}</Line>)}</div>
            </>
          )}

          {data.changes.length > 0 && (
            <>
              <h3 className="mb-2 mt-5 text-sm font-bold text-white">{tr('تغییر موجودی شما', 'Your balance change')}</h3>
              <div className={box}>
                {data.changes.map((c, i) => (
                  <div key={i} className="flex items-start justify-between gap-4 border-b border-white/[0.05] py-2.5 last:border-0">
                    <span className="text-xs text-slate-400">
                      {txTime(c.at)}
                      {c.locked && <span className="block text-slate-500">{tr('از موجودی قفل‌شده', 'Locked balance')}</span>}
                    </span>
                    <span className="text-end">
                      <bdi className={`block font-mono-num font-semibold ${c.amount.startsWith('-') ? 'text-rose-300' : 'text-emerald-400'}`}>
                        {c.amount.startsWith('-') ? '' : '+'}
                        {formatUnits(c.amount, c.decimals)} {c.asset}
                      </bdi>
                      {c.balanceAfter !== null && !c.locked && (
                        <span className="text-xs text-slate-500">
                          {tr('موجودی بعد از آن:', 'Balance after:')} <bdi className="font-mono-num">{formatUnits(c.balanceAfter, c.decimals)}</bdi>
                        </span>
                      )}
                    </span>
                  </div>
                ))}
              </div>
            </>
          )}
          {t.hash && <ExplorerLink href={explorerTx(t.chain, t.hash)} />}
        </>
      )}
    </Sheet>
  );
}
