import React, { useEffect, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { explorerAddress, explorerTx } from '../../lib/explorer';
import { Badge, Btn, Card, CopyBtn, cx, Empty, ErrorText, Input, Modal, Num, Select, useL } from '../../p2p/ui';
import { Amount, lockReason, PagerButtons, PageTitle, PartyLink, query, short, shortTime, td, th, useConsole, useLoad, type Kind, type Party, type TxFilter } from './ui';

export interface Tx {
  kind: Kind;
  row: string;
  id: string;
  status: string;
  asset: string;
  decimals: number;
  amount: string;
  fee: string | null;
  quote: { asset: string; decimals: number; amount: string } | null;
  from: Party | null;
  to: Party | null;
  chain: string | null;
  hash: string | null;
  address: string | null;
  note: string | null;
  ledgerTx: string | null;
  createdAt: string;
}
interface LedgerTx {
  id: string;
  type: string;
  reference: Record<string, unknown>;
  createdAt: string;
  legs: Array<{ owner: Party; asset: string; decimals: number; amount: string; balanceAfter: string | null; kind: string; sub: string }>;
}
type Lf = (en: string, fa: string) => string;

export const kindNames = (L: Lf): Record<Kind, string> => ({
  all: L('All', 'همه'),
  transfer: L('Internal transfers', 'انتقال داخلی'),
  deposit: L('Deposits', 'واریز'),
  withdrawal: L('Withdrawals', 'برداشت'),
  project: L('From projects', 'از پروژه‌ها'),
  return: L('Returns to projects', 'برگشت به پروژه‌ها'),
  trade: L('Spot trades', 'معامله اسپات'),
  p2p: L('P2P orders', 'سفارش P2P'),
  gift: L('Leema Gift', 'لیما گیفت'),
});

export const ledgerTypeName = (t: string, L: Lf) =>
  ({
    deposit: L('Deposit', 'واریز'),
    withdrawal_request: L('Withdrawal requested', 'درخواست برداشت'),
    withdrawal_complete: L('Withdrawal paid', 'برداشت پرداخت شد'),
    withdrawal_cancel: L('Withdrawal refunded', 'برداشت برگشت خورد'),
    order_lock: L('Order placed', 'ثبت سفارش'),
    order_unlock: L('Order released', 'آزاد شدن سفارش'),
    trade: L('Spot trade', 'معامله اسپات'),
    fee: L('Fee', 'کارمزد'),
    stake: L('Stake', 'استیک'),
    unstake: L('Unstake', 'خروج از استیک'),
    staking_reward: L('Staking reward', 'سود استیکینگ'),
    admin_adjustment: L('Admin adjustment', 'اصلاح ادمین'),
    internal_transfer: L('Internal transfer', 'انتقال داخلی'),
    project_liquidity: L('Project liquidity', 'نقدینگی پروژه'),
    p2p_ad_lock: L('P2P ad funded', 'قفل آگهی P2P'),
    p2p_ad_unlock: L('P2P ad released', 'آزاد شدن آگهی P2P'),
    p2p_escrow: L('P2P escrow', 'امانت P2P'),
    p2p_release: L('P2P release', 'رهاسازی P2P'),
    p2p_refund: L('P2P refund', 'برگشت P2P'),
    gift_lock: L('Leema Gift made', 'ساخت لیما گیفت'),
    gift_claim: L('Leema Gift share', 'سهم لیما گیفت'),
    gift_refund: L('Leema Gift returned', 'برگشت لیما گیفت'),
    charity_donation: L('Charity donation', 'کمک به خیریه'),
    charity_payout: L('Charity payout', 'پرداخت از خیریه'),
    charity_return: L('Charity money returned', 'برگشت به خیریه'),
    charity_undo: L('Charity record deleted', 'حذف ثبت خیریه'),
  })[t] ?? t;

type Tone = 'green' | 'yellow' | 'red' | 'slate' | 'blue';
const STATUSES: Partial<Record<Kind, string[]>> = {
  deposit: ['credited', 'unmatched', 'below_minimum', 'disabled_asset', 'manual_credited'],
  withdrawal: ['review', 'pending_delay', 'approved', 'signing', 'completed', 'failed', 'cancelled', 'rejected'],
  project: ['completed', 'pending', 'expired'],
  return: ['accepted', 'pending', 'refunded'],
  p2p: ['pending_payment', 'paid', 'appeal', 'completed', 'cancelled'],
};
function statusName(s: string, L: Lf): [string, Tone] {
  const m: Record<string, [string, Tone]> = {
    completed: [L('Completed', 'تکمیل'), 'green'],
    credited: [L('Credited', 'واریز شد'), 'green'],
    manual_credited: [L('Credited by admin', 'واریز توسط ادمین'), 'green'],
    accepted: [L('Arrived', 'رسید'), 'green'],
    unmatched: [L('No owner', 'بی‌صاحب'), 'yellow'],
    below_minimum: [L('Below minimum', 'کمتر از حداقل'), 'slate'],
    disabled_asset: [L('Token is off', 'توکن خاموش'), 'slate'],
    review: [L('Needs approval', 'نیاز به تأیید'), 'yellow'],
    pending_delay: [L('24 h wait', 'انتظار ۲۴ ساعته'), 'yellow'],
    approved: [L('Queued', 'در صف پرداخت'), 'blue'],
    signing: [L('Paying now', 'در حال پرداخت'), 'blue'],
    failed: [L('Failed', 'ناموفق'), 'red'],
    cancelled: [L('Cancelled', 'لغو شد'), 'slate'],
    rejected: [L('Rejected', 'رد شد'), 'red'],
    pending: [L('On its way', 'در راه'), 'yellow'],
    expired: [L('Went back', 'برگشت'), 'slate'],
    refunded: [L('Refunded', 'برگشت خورد'), 'red'],
    pending_payment: [L('Waiting for payment', 'در انتظار پرداخت'), 'yellow'],
    paid: [L('Paid', 'پرداخت‌شده'), 'blue'],
    appeal: [L('Appeal', 'اعتراض'), 'red'],
  };
  return m[s] ?? [ledgerTypeName(s, L), 'blue'];
}
const returnReason = (r: string, L: Lf) =>
  ({
    user_not_found: L('no account with this Telegram', 'حسابی با این تلگرام نیست'),
    several_accounts: L('several accounts with this Telegram', 'چند حساب با این تلگرام'),
    account_suspended: L('account suspended', 'حساب مسدود است'),
    not_available: L('treasury balance too low', 'موجودی خزانه کافی نیست'),
    no_answer: L('no answer from the project', 'سایت پروژه جواب نداد'),
  })[r] ?? r;

export function StatusBadge({ s }: { s: string }) {
  const { L } = useL();
  const [label, tone] = statusName(s, L);
  return <Badge tone={tone} className="whitespace-nowrap">{label}</Badge>;
}

/** Deposits come from an address, withdrawals go to one. */
function Side({ tx, side }: { tx: Tx; side: 'from' | 'to' }) {
  const outside = (tx.kind === 'deposit' && side === 'from') || (tx.kind === 'withdrawal' && side === 'to');
  if (!outside) return <PartyLink p={tx[side]} />;
  if (!tx.address) return <span className="text-slate-500">{tx.chain}</span>;
  return (
    <a href={explorerAddress(tx.chain, tx.address)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className="text-slate-300 hover:text-sky-300">
      <Num>{short(tx.address, 7, 5)}</Num> <span className="text-[11px] text-slate-500">{tx.chain}</span>
    </a>
  );
}

export function TxTable({ rows, showKind, busy, onOpen }: { rows: Tx[]; showKind?: boolean; busy?: boolean; onOpen: (t: Tx) => void }) {
  const { L, fa } = useL();
  const names = kindNames(L);
  return (
    <>
      <ul className={cx('border-t border-[#1c2742] sm:hidden', busy && 'opacity-50')}>
        {rows.map((t) => (
          <li key={`${t.kind}${t.row}`} className="border-b border-[#151f36] last:border-0">
            <button type="button" onClick={() => onOpen(t)} className="block w-full space-y-1.5 px-4 py-3 text-start cursor-pointer">
              <span className="flex items-center justify-between gap-3">
                <span className="flex min-w-0 items-center gap-2 text-xs text-slate-300">
                  {showKind && names[t.kind]}
                  <StatusBadge s={t.status} />
                </span>
                <Amount units={t.amount} decimals={t.decimals} asset={t.asset} className="text-sm font-semibold" />
              </span>
              <span className="flex items-center justify-between gap-3 text-xs text-slate-500">
                <Num className="text-sky-300">{short(t.id, 10, 5)}</Num>
                <span>{shortTime(t.createdAt, fa)}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      <div className="hidden overflow-x-auto sm:block">
        <table className="w-full min-w-[860px] text-sm">
          <thead>
            <tr className="border-b border-[#1c2742]">
              {[L('Number', 'شماره'), showKind && L('Type', 'نوع'), L('Status', 'وضعیت'), L('From', 'از'), L('To', 'به'), L('Amount', 'مقدار'), L('Time', 'زمان')].filter(Boolean).map((h) => (
                <th key={String(h)} className={th}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody className={busy ? 'opacity-50' : ''}>
            {rows.map((t) => (
              <tr key={`${t.kind}${t.row}`} onClick={() => onOpen(t)} className="cursor-pointer border-b border-[#151f36] hover:bg-[#111a2e]">
                <td className={cx(td, 'whitespace-nowrap')}>
                  <button type="button" className="text-sky-300 hover:text-sky-200 cursor-pointer"><Num>{short(t.id, 10, 5)}</Num></button>
                  {t.hash && (
                    <a href={explorerTx(t.chain, t.hash)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} aria-label={L('Open in the blockchain explorer', 'باز کردن در اکسپلورر بلاکچین')} className="ms-1.5 inline-block align-middle text-slate-500 hover:text-sky-300">
                      <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  )}
                </td>
                {showKind && <td className={cx(td, 'whitespace-nowrap text-slate-300')}>{names[t.kind]}</td>}
                <td className={td}><StatusBadge s={t.status} /></td>
                <td className={td}><Side tx={t} side="from" /></td>
                <td className={td}><Side tx={t} side="to" /></td>
                <td className={cx(td, 'whitespace-nowrap')}>
                  <Amount units={t.amount} decimals={t.decimals} asset={t.asset} className="font-semibold" />
                  {t.quote && <span className="block text-[11px] text-slate-500"><Amount units={t.quote.amount} decimals={t.quote.decimals} asset={t.quote.asset} /></span>}
                </td>
                <td className={cx(td, 'whitespace-nowrap text-xs text-slate-400')}>{shortTime(t.createdAt, fa)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

export function TransactionsPage({ filter, onFilter, q, onOpen }: { filter: TxFilter; onFilter: (f: TxFilter) => void; q: string; onOpen: (t: Tx) => void }) {
  const { L } = useL();
  return q ? <SearchResults key={q} q={q} onOpen={onOpen} /> : (
    <div className="space-y-4">
      <PageTitle sub={L('Search by number, blockchain hash or explorer link in the box above.', 'با شماره، هش بلاکچین یا لینک اکسپلورر از کادر بالا جستجو کنید.')}>{L('Transactions', 'تراکنش‌ها')}</PageTitle>
      <TxList key={JSON.stringify(filter)} filter={filter} onFilter={onFilter} onOpen={onOpen} />
    </div>
  );
}

function SearchResults({ q, onOpen }: { q: string; onOpen: (t: Tx) => void }) {
  const { L } = useL();
  const nav = useConsole()!;
  const { data, error, busy } = useLoad<{ rows: Tx[] }>(query('/api/admin/console/search', { q }));
  useEffect(() => {
    if (data?.rows.length === 1) onOpen(data.rows[0]);
    // only when an answer arrives
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);
  return (
    <div className="space-y-4">
      <PageTitle
        sub={<bdi className="break-all font-mono-num">{q}</bdi>}
        right={<Btn kind="ghost" className="!px-3.5 !py-2 !text-xs" onClick={() => nav.openTransactions({ kind: 'all' })}>{L('All transactions', 'همه تراکنش‌ها')}</Btn>}
      >
        {L('Search result', 'نتیجه جستجو')}
      </PageTitle>
      <ErrorText>{error}</ErrorText>
      <Card className="overflow-hidden">
        {busy && !data && <Empty>{L('Searching…', 'در حال جستجو…')}</Empty>}
        {data && data.rows.length > 0 && <TxTable rows={data.rows} showKind onOpen={onOpen} />}
        {data && !data.rows.length && (
          <Empty>
            <p>{L('No transaction with this number or link.', 'تراکنشی با این شماره یا لینک نیست.')}</p>
            {/^[\w@.+-]{3,128}$/.test(q) && (
              <Btn kind="ghost" className="mt-4" onClick={() => nav.openAccount({ user: q })}>{L('Look for a user instead', 'جستجو در کاربران')}</Btn>
            )}
          </Empty>
        )}
      </Card>
    </div>
  );
}

function TxList({ filter, onFilter, onOpen }: { filter: TxFilter; onFilter: (f: TxFilter) => void; onOpen: (t: Tx) => void }) {
  const { L } = useL();
  const names = kindNames(L);
  /** where each page starts; the last one is shown */
  const [starts, setStarts] = useState<string[]>(['']);
  const [user, setUser] = useState(filter.user ?? '');
  const [asset, setAsset] = useState(filter.asset ?? '');
  const { data, error, busy } = useLoad<{ rows: Tx[]; next: string | null }>(query('/api/admin/console/transactions', { ...filter, before: starts.at(-1) }));
  const statuses = STATUSES[filter.kind];
  const apply = (f: Partial<TxFilter>) => onFilter({ ...filter, ...f });
  return (
    <Card className="overflow-hidden">
      <div className="flex gap-1.5 overflow-x-auto p-3">
        {(Object.keys(names) as Kind[]).map((k) => (
          <button
            key={k}
            type="button"
            // a status or project of one list means nothing in another
            onClick={() => onFilter({ kind: k, user: filter.user, asset: filter.asset })}
            className={cx('flex-none rounded-full px-3.5 py-1.5 text-xs font-bold cursor-pointer', filter.kind === k ? 'bg-emerald-600 text-white' : 'bg-[#111a2e] text-slate-400 hover:text-white')}
          >
            {names[k]}
          </button>
        ))}
      </div>
      <form
        className="flex flex-wrap items-center gap-2 px-3 pb-3"
        onSubmit={(e) => {
          e.preventDefault();
          apply({ user: user.trim() || undefined, asset: asset.trim().toUpperCase() || undefined });
        }}
      >
        <Input value={user} onChange={(e) => setUser(e.target.value)} placeholder={L('Account no., email, Telegram id', 'شماره حساب، ایمیل، آیدی تلگرام')} className="w-56 !py-1.5 !text-xs" />
        <Input value={asset} onChange={(e) => setAsset(e.target.value)} placeholder={L('Token', 'توکن')} dir="ltr" className="w-24 !py-1.5 !text-xs" />
        {statuses && (
          <Select value={filter.status ?? ''} onChange={(e) => apply({ status: e.target.value || undefined })} aria-label={L('Status', 'وضعیت')} className="w-40 !py-1.5 !text-xs">
            <option value="">{L('Every status', 'همه وضعیت‌ها')}</option>
            {statuses.map((s) => <option key={s} value={s}>{statusName(s, L)[0]}</option>)}
          </Select>
        )}
        <Btn type="submit" kind="ghost" className="!px-3.5 !py-1.5 !text-xs">{L('Filter', 'فیلتر')}</Btn>
        {(filter.user || filter.asset || filter.status || filter.project) && (
          <button type="button" onClick={() => onFilter({ kind: filter.kind })} className="text-xs text-sky-300 cursor-pointer">
            {filter.project && <><bdi>{filter.project}</bdi> · </>}
            {L('Clear filters', 'پاک کردن فیلترها')}
          </button>
        )}
      </form>
      <ErrorText>{error && <span className="px-4">{error}</span>}</ErrorText>
      {!data && !error && <Empty>{L('Loading…', 'در حال بارگذاری…')}</Empty>}
      {data && data.rows.length > 0 && <TxTable rows={data.rows} busy={busy} onOpen={onOpen} />}
      {data && !data.rows.length && <Empty>{L('Nothing here.', 'موردی نیست.')}</Empty>}
      <PagerButtons
        page={starts.length - 1}
        busy={busy}
        onPrev={starts.length > 1 ? () => setStarts(starts.slice(0, -1)) : undefined}
        onNext={data?.next ? () => setStarts([...starts, data.next!]) : undefined}
      />
    </Card>
  );
}

function Line({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 border-b border-[#151f36] py-2 last:border-0">
      <span className="flex-none text-slate-400">{k}</span>
      <span className="min-w-0 text-end break-all">{children}</span>
    </div>
  );
}

/** Everything about one transaction, like an explorer page: both sides, the hash, and each balance it changed. */
export function TxModal({ tx, onClose }: { tx: Tx; onClose: () => void }) {
  const { L, fa } = useL();
  const nav = useConsole()!;
  const { data, error } = useLoad<{ ledger: LedgerTx[]; events: Array<{ status: string; actor: string; note: string | null; at: string }> }>(query('/api/admin/console/transaction', { kind: tx.kind, row: tx.row }));
  const batch = tx.kind === 'project' && tx.note;
  return (
    <Modal wide onClose={onClose} title={tx.kind === 'all' ? ledgerTypeName(tx.status, L) : kindNames(L)[tx.kind]}>
      <div className="text-center">
        <Amount units={tx.amount} decimals={tx.decimals} asset={tx.asset} max={tx.decimals} className="text-2xl font-extrabold" />
        {tx.quote && <div className="text-sm text-slate-400"><Amount units={tx.quote.amount} decimals={tx.quote.decimals} asset={tx.quote.asset} max={tx.quote.decimals} /></div>}
        <div className="mt-2"><StatusBadge s={tx.status} /></div>
      </div>
      <div className="mt-4 rounded-xl bg-[#111a2e] px-4 py-2 text-sm">
        <Line k={L('Number', 'شماره')}><Num>{tx.id}</Num><CopyBtn value={tx.id} /></Line>
        <Line k={L('Time', 'زمان')}>{shortTime(tx.createdAt, fa)}</Line>
        <Line k={L('From', 'از')}><Side tx={tx} side="from" /></Line>
        <Line k={L('To', 'به')}><Side tx={tx} side="to" /></Line>
        {tx.fee && <Line k={L('Fee', 'کارمزد')}><Amount units={tx.fee} decimals={tx.decimals} asset={tx.asset} max={tx.decimals} /></Line>}
        {tx.hash && (
          <Line k={L('Blockchain hash', 'هش بلاکچین')}>
            <a href={explorerTx(tx.chain, tx.hash)} target="_blank" rel="noreferrer" className="text-sky-300 hover:text-sky-200"><Num>{short(tx.hash, 12, 8)}</Num></a>
            <CopyBtn value={tx.hash} />
          </Line>
        )}
        {tx.kind === 'return' && tx.address && <Line k={L('Telegram id', 'آیدی تلگرام')}><Num>{tx.address}</Num></Line>}
        {batch ? (
          <Line k={L('Paid in', 'پرداخت با')}><button type="button" onClick={() => nav.search(batch)} className="text-sky-300 cursor-pointer"><Num>{batch}</Num></button></Line>
        ) : (
          tx.note && <Line k={tx.kind === 'trade' ? L('Market', 'بازار') : tx.kind === 'p2p' ? L('Currency', 'ارز') : L('Note', 'یادداشت')}><bdi>{tx.kind === 'return' ? returnReason(tx.note, L) : tx.note}</bdi></Line>
        )}
      </div>
      <ErrorText>{error}</ErrorText>

      {data && data.events.length > 0 && (
        <>
          <h4 className="mt-5 mb-1 text-sm font-bold">{L('Steps', 'مراحل')}</h4>
          <ul className="space-y-1.5 text-xs text-slate-300">
            {data.events.map((e, i) => (
              <li key={i} className="flex flex-wrap items-center gap-2">
                <StatusBadge s={e.status} />
                <span className="text-slate-500">{shortTime(e.at, fa)}</span>
                <bdi className="text-slate-500">{short(e.actor, 10, 4)}</bdi>
                {e.note && <bdi className="break-all">{short(e.note, 40, 8)}</bdi>}
              </li>
            ))}
          </ul>
        </>
      )}

      <h4 className="mt-5 mb-1 text-sm font-bold">{L('Balance changes', 'تغییر بیلانس‌ها')}</h4>
      {!data && !error && <p className="text-xs text-slate-500">{L('Loading…', 'در حال بارگذاری…')}</p>}
      {data && !data.ledger.length && <p className="text-xs text-slate-500">{L('No balance was changed.', 'بیلانسی تغییر نکرده است.')}</p>}
      <div className="space-y-3">
        {[...(data?.ledger ?? [])].reverse().map((l) => (
          <div key={l.id} className="rounded-xl border border-[#1c2742]">
            <div className="flex flex-wrap justify-between gap-2 border-b border-[#1c2742] px-3 py-2 text-xs text-slate-400">
              <span>{ledgerTypeName(l.type, L)} <Num>#{l.id}</Num></span>
              <span>{shortTime(l.createdAt, fa)}</span>
            </div>
            {l.legs.map((g, i) => (
              <div key={i} className="flex items-center justify-between gap-3 px-3 py-1.5 text-sm">
                <span className="min-w-0">
                  <PartyLink p={g.owner} />
                  {(g.kind === 'locked' || g.kind === 'staked') && <span className="ms-1.5 text-[11px] text-slate-500">{L('locked', 'قفل')}: {lockReason(g.kind === 'staked' ? 'staked' : g.sub.split(':')[0], L)}</span>}
                </span>
                <Amount units={g.amount} decimals={g.decimals} asset={g.asset} max={g.decimals} className={g.amount.startsWith('-') ? 'text-rose-300' : 'text-emerald-300'} />
              </div>
            ))}
          </div>
        ))}
      </div>
    </Modal>
  );
}
