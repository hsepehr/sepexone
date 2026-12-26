import React, { useState } from 'react';
import { ArrowDownLeft, ArrowLeftRight, ArrowUpRight, CandlestickChart, Coins, Handshake } from 'lucide-react';
import { Card, cx, ErrorText, Num, Seg, useL } from '../../p2p/ui';
import { Amount, fmtUsd, PageTitle, RefreshBtn, useConsole, useLoad, usdValue, type Section } from './ui';
import type { Treasury } from './TreasuryPage';

interface AssetSum {
  asset: string;
  decimals: number;
  count: number;
  amount: string;
}
export interface Overview {
  open: Record<string, number>;
  activity: { users: { total: number; added: number } } & Record<'deposits' | 'withdrawals' | 'transfers' | 'trades' | 'p2p' | 'fees', AssetSum[]>;
}
type Period = 'day' | 'week' | 'month';

export function OverviewPage({ treasury, stakingQueue }: { treasury: ReturnType<typeof useLoad<Treasury>>; stakingQueue: number }) {
  const { L } = useL();
  const nav = useConsole()!;
  const [period, setPeriod] = useState<Period>('day');
  const { data, error, busy, reload } = useLoad<Overview>(`/api/admin/console/overview?period=${period}`);
  const prices = new Map(treasury.data?.assets.map((a) => [a.asset, a.usd]));

  const o = data?.open;
  const work: Array<[string, number | undefined, Section | string, 'red' | 'yellow']> = [
    [L('Withdrawals to approve', 'برداشت در انتظار تأیید'), o?.withdrawals_review, 'withdrawals', 'yellow'],
    [L('Failed payouts', 'پرداخت ناموفق'), o?.withdrawals_failed, 'withdrawals', 'red'],
    [L('Staking payouts', 'پرداخت‌های استیکینگ'), stakingQueue, 'staking', 'yellow'],
    [L('Identity checks', 'احراز هویت برای بررسی'), o?.kyc_submitted, 'kyc', 'yellow'],
    [L('P2P appeals', 'اعتراض P2P'), o?.p2p_appeals, '/p2p/admin#appeals', 'red'],
    [L('Listing requests', 'درخواست لیست'), o?.listings_pending, 'listings', 'yellow'],
    [L('Deposits without an owner', 'واریز بی‌صاحب'), o?.deposits_unmatched, 'deposits', 'yellow'],
    [L('Closed accounts', 'حساب‌های بسته'), o?.accounts_blocked, 'users', 'yellow'],
  ];
  const tile = 'rounded-2xl border border-[#1c2742] bg-[#0d1424] p-4 text-start hover:border-[#2a3a5e] cursor-pointer block';

  const a = data?.activity;
  const flows: Array<[string, AssetSum[] | undefined, React.ReactNode, () => void]> = [
    [L('Deposits', 'واریزها'), a?.deposits, <ArrowDownLeft className="h-4 w-4 text-emerald-300" />, () => nav.openTransactions({ kind: 'deposit' })],
    [L('Withdrawals paid', 'برداشت‌های پرداخت‌شده'), a?.withdrawals, <ArrowUpRight className="h-4 w-4 text-sky-300" />, () => nav.openTransactions({ kind: 'withdrawal' })],
    [L('Internal transfers', 'انتقال‌های داخلی'), a?.transfers, <ArrowLeftRight className="h-4 w-4 text-violet-300" />, () => nav.openTransactions({ kind: 'transfer' })],
    [L('Spot trades', 'معامله‌های اسپات'), a?.trades, <CandlestickChart className="h-4 w-4 text-amber-300" />, () => nav.openTransactions({ kind: 'trade' })],
    [L('P2P completed', 'P2P تکمیل‌شده'), a?.p2p, <Handshake className="h-4 w-4 text-teal-300" />, () => nav.openTransactions({ kind: 'p2p' })],
    [L('Fees earned', 'کارمزد صرافی'), a?.fees, <Coins className="h-4 w-4 text-yellow-300" />, () => nav.openAccount({ system: 'fees' })],
  ];
  const usd = (rows: AssetSum[]) => {
    const known = rows.map((r) => usdValue(r.amount, r.decimals, prices.get(r.asset)));
    return { sum: known.reduce<number>((s, v) => s + (v ?? 0), 0), missing: known.some((v) => v === null) };
  };

  const t = treasury.data?.assets;
  const total = (k: 'total' | 'users' | 'exchange') => (t ? t.reduce((s, x) => s + (usdValue(x[k], x.decimals, x.usd) ?? 0), 0) : null);

  return (
    <div className="space-y-5">
      <PageTitle
        right={
          <>
            <Seg<Period>
              value={period}
              onChange={setPeriod}
              options={[
                { value: 'day', label: L('24 h', '۲۴ ساعت') },
                { value: 'week', label: L('7 days', '۷ روز') },
                { value: 'month', label: L('30 days', '۳۰ روز') },
              ]}
              className="[&_button]:!px-3 [&_button]:!text-xs"
            />
            <RefreshBtn
              busy={busy || treasury.busy}
              onClick={() => {
                void reload(true);
                void treasury.reload(true);
              }}
            />
          </>
        }
      >
        {L('Dashboard', 'داشبورد')}
      </PageTitle>
      <ErrorText>{error || treasury.error}</ErrorText>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {(
          [
            [L('Total held inside', 'کل دارایی داخل صرافی'), fmtUsd(total('total')), 'text-white'],
            [L('Owned by users', 'متعلق به کاربران'), fmtUsd(total('users')), 'text-sky-300'],
            [L('Owned by the exchange', 'متعلق به صرافی'), fmtUsd(total('exchange')), 'text-emerald-300'],
          ] as const
        ).map(([label, v, tone]) => (
          <button key={label} type="button" onClick={() => nav.go('treasury')} className={tile}>
            <div className="text-xs text-slate-400">{label}</div>
            <Num className={cx('mt-1 block text-xl font-extrabold sm:text-2xl', tone)}>{v}</Num>
          </button>
        ))}
        <div className="rounded-2xl border border-[#1c2742] bg-[#0d1424] p-4">
          <div className="text-xs text-slate-400">{L('Accounts', 'حساب‌ها')}</div>
          <Num className="mt-1 block text-xl font-extrabold sm:text-2xl">{a?.users.total ?? '—'}</Num>
          {a && a.users.added > 0 && (
            <div className="text-xs text-emerald-300">
              <Num>+{a.users.added}</Num> {L('new', 'جدید')}
            </div>
          )}
        </div>
      </div>

      <section>
        <h2 className="mb-2 text-sm font-bold text-slate-200">{L('Needs your attention', 'کارهای در انتظار شما')}</h2>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {work.map(([label, n, to, tone]) => {
            const body = (
              <>
                <div className="text-xs text-slate-400">{label}</div>
                <Num className={cx('mt-1 block text-2xl font-extrabold', !n ? 'text-slate-600' : tone === 'red' ? 'text-rose-300' : 'text-amber-300')}>{n ?? '—'}</Num>
              </>
            );
            return to.startsWith('/') ? (
              <a key={label} href={to} className={tile}>
                {body}
              </a>
            ) : (
              <button key={label} type="button" onClick={() => (to === 'deposits' ? nav.openTransactions({ kind: 'deposit', status: 'unmatched' }) : nav.go(to as Section))} className={tile}>
                {body}
              </button>
            );
          })}
        </div>
      </section>

      <section>
        <h2 className="mb-2 text-sm font-bold text-slate-200">{L('Activity', 'فعالیت')}</h2>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {flows.map(([label, rows, icon, open]) => {
            const v = rows && treasury.data ? usd(rows) : null;
            return (
              <button key={label} type="button" onClick={open} className={tile}>
                <div className="flex items-center justify-between gap-2 text-xs text-slate-400">
                  <span className="flex items-center gap-2">
                    {icon}
                    {label}
                  </span>
                  <Num>{rows ? rows.reduce((s, r) => s + r.count, 0) : '—'}</Num>
                </div>
                <Num className="mt-1.5 block text-xl font-extrabold">{v ? `${fmtUsd(v.sum)}${v.missing ? ' +' : ''}` : '—'}</Num>
                <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-slate-400">
                  {rows?.length ? rows.slice(0, 4).map((r) => <Amount key={r.asset} units={r.amount} decimals={r.decimals} asset={r.asset} max={2} />) : L('Nothing in this period', 'در این مدت چیزی نبود')}
                  {rows && rows.length > 4 && <Num>+{rows.length - 4}</Num>}
                </div>
              </button>
            );
          })}
        </div>
        <p className="mt-2 text-[11px] text-slate-500">
          {L('Dollar values use today’s prices. "+" means a token without a price is not counted.', 'ارزش دلاری با قیمت امروز است. علامت + یعنی توکنی بدون قیمت در آن حساب نشده است.')}
        </p>
      </section>
      {treasury.data && treasury.data.assets.some((x) => !x.balanced) && <Card className="p-4 text-sm text-rose-300">{L('The books of a token do not balance. See Treasury.', 'حساب یک توکن برابر نیست. بخش خزانه را ببینید.')}</Card>}
    </div>
  );
}
