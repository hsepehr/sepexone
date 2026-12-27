import React, { useState } from 'react';
import { Badge, Btn, CopyBtn, Empty, ErrorText, Modal, Num, useL } from '../../p2p/ui';
import { ledgerTypeName } from './TransactionsPage';
import { Amount, fmtUsd, lockReason, PagerButtons, query, shortTime, systemName, useConsole, useLoad, usdValue, type Owner, type Party } from './ui';

interface Move {
  id: string;
  tx: string;
  type: string;
  asset: string;
  decimals: number;
  kind: string;
  sub: string;
  amount: string;
  after: string;
  at: string;
}
interface Page {
  rows: Move[];
  next: string | null;
}
interface AccountView {
  owner: Party;
  balances: Array<{ asset: string; decimals: number; kind: string; sub: string; balance: string }>;
  statement: Page;
}

/** One account: its balances, and every change of them like a bank statement. */
export function AccountModal({ owner, prices, onClose }: { owner: Owner; prices: Map<string, number | null>; onClose: () => void }) {
  const { L, fa } = useL();
  const nav = useConsole()!;
  const { data, error } = useLoad<AccountView>(query('/api/admin/console/account', { ...owner }));
  const [starts, setStarts] = useState<string[]>([]);
  const older = useLoad<Page>(starts.length && data ? query('/api/admin/console/statement', { ...(data.owner.system ? { system: data.owner.uid } : { user: data.owner.uid }), before: starts.at(-1) }) : null);
  const page = starts.length ? older.data : data?.statement;
  const total = data?.balances.reduce((s, b) => s + (usdValue(b.balance, b.decimals, prices.get(b.asset)) ?? 0), 0) ?? 0;
  const o = data?.owner;
  const title = o ? (o.system ? systemName(o.uid, L) : o.name || (o.accountNo ? `#${o.accountNo}` : L('Account', 'حساب'))) : L('Account', 'حساب');
  return (
    <Modal wide onClose={onClose} title={<bdi>{title}</bdi>}>
      {!data ? (
        <Empty>{error || L('Loading…', 'در حال بارگذاری…')}</Empty>
      ) : (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 text-xs text-slate-400">
              {o!.accountNo && <div>{L('Account no.', 'شماره حساب')}: <Num className="text-slate-200">{o!.accountNo}</Num><CopyBtn value={o!.accountNo} /></div>}
              {!o!.system && <div className="break-all">UID: <Num>{o!.uid}</Num></div>}
              <Num className="mt-1 block text-2xl font-extrabold text-white">{fmtUsd(total)}</Num>
            </div>
            {!o!.system && (
              <div className="flex flex-wrap gap-2">
                <Btn kind="ghost" className="!px-3 !py-2 !text-xs" onClick={() => nav.openTransactions({ kind: 'all', user: o!.uid })}>{L('Transactions', 'تراکنش‌ها')}</Btn>
                <Btn kind="ghost" className="!px-3 !py-2 !text-xs" onClick={() => nav.manageUser(o!.accountNo || o!.uid)}>{L('Security and profile', 'امنیت و پروفایل')}</Btn>
              </div>
            )}
          </div>

          <div>
            <h4 className="mb-1 text-sm font-bold">{L('Balances', 'بیلانس‌ها')}</h4>
            {!data.balances.length && <p className="text-xs text-slate-500">{L('No balance.', 'موجودی ندارد.')}</p>}
            {data.balances.map((b) => (
              <div key={`${b.asset}${b.kind}${b.sub}`} className="flex items-center justify-between gap-3 border-b border-[#151f36] py-2 text-sm last:border-0">
                <span>
                  <b>{b.asset}</b>{' '}
                  {b.kind === 'locked' || b.kind === 'staked' ? <Badge tone="yellow">{L('locked', 'قفل')}: {lockReason(b.kind === 'staked' ? 'staked' : b.sub.split(':')[0], L)}</Badge> : <span className="text-xs text-slate-500">{L('free', 'آزاد')}</span>}
                </span>
                <span className="text-end">
                  <Amount units={b.balance} decimals={b.decimals} max={b.decimals} />
                  <Num className="block text-[11px] text-slate-500">{fmtUsd(usdValue(b.balance, b.decimals, prices.get(b.asset)))}</Num>
                </span>
              </div>
            ))}
          </div>

          <div>
            <h4 className="mb-1 text-sm font-bold">{L('Statement', 'صورت‌حساب')}</h4>
            <ErrorText>{older.error}</ErrorText>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[480px] text-xs">
                <tbody>
                  {page?.rows.map((m) => (
                    <tr key={m.id} onClick={() => nav.search(`#${m.tx}`)} className="cursor-pointer border-b border-[#151f36] hover:bg-[#111a2e]">
                      <td className="py-2 pe-3 whitespace-nowrap text-slate-400">{shortTime(m.at, fa)}</td>
                      <td className="py-2 pe-3">
                        {ledgerTypeName(m.type, L)}
                        {(m.kind === 'locked' || m.kind === 'staked') && <span className="text-slate-500"> · {m.kind === 'staked' ? L('staked', 'استیک‌شده') : L('locked', 'قفل')}</span>}
                      </td>
                      <td className="py-2 pe-3 text-end"><Amount units={m.amount} decimals={m.decimals} asset={m.asset} className={m.amount.startsWith('-') ? 'text-rose-300' : 'text-emerald-300'} /></td>
                      <td className="py-2 text-end text-slate-500" title={L('Balance after', 'بیلانس بعد از آن')}><Amount units={m.after} decimals={m.decimals} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {page && !page.rows.length && <p className="text-xs text-slate-500">{L('No movements.', 'حرکتی نیست.')}</p>}
            <PagerButtons
              page={starts.length}
              busy={older.busy}
              onPrev={starts.length ? () => setStarts(starts.slice(0, -1)) : undefined}
              onNext={page?.next ? () => setStarts([...starts, page.next!]) : undefined}
            />
          </div>
        </div>
      )}
    </Modal>
  );
}
