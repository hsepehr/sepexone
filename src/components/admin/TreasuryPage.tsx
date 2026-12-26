import React, { useEffect, useRef, useState } from 'react';
import { Badge, Card, cx, Empty, ErrorText, Input, Notice, Num, Select, useL } from '../../p2p/ui';
import { Amount, fmtUsd, lockReason, PagerButtons, PageTitle, PartyLink, query, RefreshBtn, systemName, td, th, useConsole, useLoad, usdValue, usePager, type Party } from './ui';

export interface TreasuryAsset {
  asset: string;
  name: string;
  decimals: number;
  usd: number | null;
  available: string;
  locked: Array<{ reason: string; amount: string }>;
  users: string;
  holders: number;
  exchange: string;
  total: string;
  balanced: boolean;
}
export interface Treasury {
  assets: TreasuryAsset[];
  system: Array<{ owner: string; asset: string; decimals: number; available: string; locked: string }>;
  at: string;
}
interface HotWallet {
  balanceError: string | null;
  assets: Array<{ code: string; balance: string | null }>;
}

/** What the exchange holds, who owns it, and how much of it is in the hot wallets. */
export function TreasuryPage({ treasury }: { treasury: ReturnType<typeof useLoad<Treasury>> }) {
  const { L } = useL();
  const nav = useConsole()!;
  const { data, error, busy, reload } = treasury;
  // read from the blockchains, so it comes a little later than the rest
  const ton = useLoad<HotWallet>('/api/admin/hot-wallet');
  const bsc = useLoad<HotWallet>('/api/admin/bsc');
  const [asset, setAsset] = useState('');
  const holdersRef = useRef<HTMLDivElement>(null);
  const picked = data?.assets.find((a) => a.asset === asset) ?? data?.assets[0];

  /** null = still loading; undefined = no hot wallet for this token, or it could not be read */
  const hot = (code: string): string | null | undefined => {
    const both = [ton, bsc].map((w) => (w.data ? (w.data.assets.find((a) => a.code === code)?.balance ?? undefined) : w.error ? undefined : null));
    if (both.includes(null)) return null;
    const known = both.filter((b): b is string => typeof b === 'string');
    return known.length ? known.reduce((s, b) => s + BigInt(b), 0n).toString() : undefined;
  };
  const sum = (f: (a: TreasuryAsset) => string | null | undefined) => (data ? data.assets.reduce((s, a) => s + (usdValue(f(a), a.decimals, a.usd) ?? 0), 0) : null);
  const hotReady = (ton.data || ton.error) && (bsc.data || bsc.error);
  const system = usePager((data?.system ?? []).filter((s) => s.available !== '0' || s.locked !== '0'), 10);
  const priced = new Map(data?.assets.map((a) => [a.asset, a.usd]));
  const broken = data?.assets.filter((a) => !a.balanced) ?? [];
  const unread = [ton.error || ton.data?.balanceError, bsc.error || bsc.data?.balanceError].filter(Boolean);

  return (
    <div className="space-y-5">
      <PageTitle
        sub={L('Everything held inside the exchange, by owner.', 'همه دارایی داخل صرافی، به تفکیک صاحب آن.')}
        right={
          <RefreshBtn
            busy={busy}
            onClick={() => {
              void reload(true);
              void ton.reload();
              void bsc.reload();
            }}
          />
        }
      >
        {L('Treasury and balances', 'خزانه و بیلانس‌ها')}
      </PageTitle>
      <ErrorText>{error}</ErrorText>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {(
          [
            [L('Total held inside', 'کل دارایی داخل صرافی'), fmtUsd(sum((a) => a.total)), 'text-white'],
            [L('Owned by users', 'متعلق به کاربران'), fmtUsd(sum((a) => a.users)), 'text-sky-300'],
            [L('Owned by the exchange', 'متعلق به صرافی'), fmtUsd(sum((a) => a.exchange)), 'text-emerald-300'],
            [L('In the hot wallets', 'موجود در هات‌والت‌ها'), !hotReady ? '…' : data?.assets.some((a) => hot(a.asset)) ? fmtUsd(sum((a) => hot(a.asset))) : '—', 'text-amber-300'],
          ] as const
        ).map(([label, v, tone]) => (
          <Card key={label} className="p-4">
            <div className="text-xs text-slate-400">{label}</div>
            <Num className={cx('mt-1 block text-xl font-extrabold sm:text-2xl', tone)}>{v}</Num>
          </Card>
        ))}
      </div>

      {data &&
        (broken.length ? (
          <Notice tone="red">{L(`The books do not balance for: ${broken.map((a) => a.asset).join(', ')}. Pause payouts and check before anything else.`, `حساب این توکن‌ها برابر نیست: ${broken.map((a) => a.asset).join('، ')}. اول پرداخت‌ها را متوقف و بررسی کنید.`)}</Notice>
        ) : (
          <Notice tone="green">{L('The books balance: deposits minus withdrawals equals what users and the exchange hold, for every token.', 'حساب‌ها برابر است: برای هر توکن، واریزها منهای برداشت‌ها با دارایی کاربران و صرافی یکی است.')}</Notice>
        ))}
      {unread.length > 0 && <Notice>{L('A hot wallet could not be read from the blockchain: ', 'یک هات‌والت از بلاکچین خوانده نشد: ')}<bdi>{unread.join(' · ')}</bdi></Notice>}

      <Card className="overflow-hidden">
        <h2 className="px-4 pt-4 text-sm font-bold">{L('By token', 'به تفکیک توکن')}</h2>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[820px] text-sm">
            <thead>
              <tr className="border-b border-[#1c2742]">
                {[L('Token', 'توکن'), L('Total', 'کل'), L('Users', 'کاربران'), L('of it locked', 'از آن قفل‌شده'), L('Exchange', 'صرافی'), L('Hot wallets', 'هات‌والت‌ها'), L('Outside hot wallets', 'بیرون از هات‌والت'), L('Holders', 'دارندگان')].map((h) => (
                  <th key={h} className={th}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data?.assets.map((a) => {
                const h = hot(a.asset);
                const locked = a.locked.reduce((s, x) => s + BigInt(x.amount), 0n).toString();
                const amount = (units: string, className?: string) => (
                  <>
                    <Amount units={units} decimals={a.decimals} max={2} className={className} />
                    <Num className="block w-fit text-[11px] text-slate-500">{fmtUsd(usdValue(units, a.decimals, a.usd))}</Num>
                  </>
                );
                return (
                  <tr
                    key={a.asset}
                    onClick={() => {
                      setAsset(a.asset);
                      holdersRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                    }}
                    className="cursor-pointer border-b border-[#151f36] align-top hover:bg-[#111a2e]"
                  >
                    <td className={td}>
                      <b>{a.asset}</b> {!a.balanced && <Badge tone="red">!</Badge>}
                      <span className="block text-[11px] text-slate-500">{a.usd === null ? L('no price', 'بدون قیمت') : <Num>{`$${a.usd.toLocaleString('en-US', { maximumSignificantDigits: 4 })}`}</Num>}</span>
                    </td>
                    <td className={td}>{amount(a.total, 'font-bold')}</td>
                    <td className={td}>{amount(a.users, 'text-sky-300')}</td>
                    <td className={td} title={a.locked.map((x) => lockReason(x.reason, L)).join(' · ')}>
                      <Amount units={locked} decimals={a.decimals} max={2} className={locked === '0' ? 'text-slate-600' : ''} />
                    </td>
                    <td className={td}>{amount(a.exchange, 'text-emerald-300')}</td>
                    <td className={td}>{h === null ? '…' : h === undefined ? <span className="text-slate-600">—</span> : amount(h, 'text-amber-300')}</td>
                    <td className={td}>{typeof h === 'string' && !unread.length ? amount((BigInt(a.total) - BigInt(h)).toString()) : <span className="text-slate-600">—</span>}</td>
                    <td className={td}><Num>{a.holders}</Num></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {data && !data.assets.length && <Empty>{L('No balances yet.', 'هنوز موجودی نیست.')}</Empty>}
        <p className="px-4 py-3 text-[11px] leading-5 text-slate-500">
          {L(
            '"Outside hot wallets" is what should be in your cold wallet. Network fees paid from the hot wallet make a small difference. PAISA locked in staking is counted on the Staking page.',
            '«بیرون از هات‌والت» یعنی مقداری که باید در کیف پول سرد شما باشد. کارمزد شبکه که از هات‌والت پرداخت می‌شود تفاوت کمی می‌سازد. PAISA قفل در استیکینگ در بخش استیکینگ حساب می‌شود.',
          )}
        </p>
      </Card>

      <Card className="overflow-hidden">
        <h2 className="px-4 pt-4 text-sm font-bold">{L('Accounts of the exchange', 'حساب‌های خود صرافی')}</h2>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-sm">
            <thead>
              <tr className="border-b border-[#1c2742]">
                {[L('Account', 'حساب'), L('Free', 'آزاد'), L('In orders', 'در سفارش‌ها'), L('Value', 'ارزش')].map((h) => (
                  <th key={h} className={th}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {system.rows.map((s) => (
                <tr key={`${s.owner}|${s.asset}`} onClick={() => nav.openAccount({ system: s.owner })} className="cursor-pointer border-b border-[#151f36] hover:bg-[#111a2e]">
                  <td className={td}><bdi>{systemName(s.owner, L)}</bdi></td>
                  <td className={td}><Amount units={s.available} decimals={s.decimals} asset={s.asset} /></td>
                  <td className={td}><Amount units={s.locked} decimals={s.decimals} max={4} className={s.locked === '0' ? 'text-slate-600' : ''} /></td>
                  <td className={td}><Num>{fmtUsd(usdValue((BigInt(s.available) + BigInt(s.locked)).toString(), s.decimals, priced.get(s.asset)))}</Num></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {data && !system.rows.length && <Empty>{L('Empty.', 'خالی است.')}</Empty>}
        {system.pager}
      </Card>

      <div ref={holdersRef} className="scroll-mt-20">
        {picked && data && <Holders key={picked.asset} picked={picked} assets={data.assets} onAsset={setAsset} />}
      </div>
    </div>
  );
}

function Holders({ picked, assets, onAsset }: { picked: TreasuryAsset; assets: TreasuryAsset[]; onAsset: (a: string) => void }) {
  const { L } = useL();
  const nav = useConsole()!;
  const [page, setPage] = useState(0);
  const [who, setWho] = useState('');
  const { data, error, busy } = useLoad<{ rows: Array<Party & { available: string; locked: string; total: string }>; more: boolean }>(query('/api/admin/console/holders', { asset: picked.asset, page }));
  useEffect(() => setPage(0), [picked.asset]);
  const share = (units: string) => (picked.users === '0' ? 0 : (Number(units) / Number(picked.users)) * 100);
  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-4">
        <h2 className="text-sm font-bold">{L('User accounts', 'حساب‌های کاربران')}</h2>
        <div className="flex flex-wrap gap-2">
          <Select value={picked.asset} onChange={(e) => onAsset(e.target.value)} aria-label={L('Token', 'توکن')} className="w-28 !py-1.5 !text-xs">
            {assets.map((a) => <option key={a.asset}>{a.asset}</option>)}
          </Select>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (who.trim()) nav.openAccount({ user: who.trim() });
            }}
          >
            <Input value={who} onChange={(e) => setWho(e.target.value)} placeholder={L('Account no., email, Telegram id', 'شماره حساب، ایمیل، آیدی تلگرام')} className="w-56 !py-1.5 !text-xs" />
          </form>
        </div>
      </div>
      <ErrorText>{error && <span className="px-4">{error}</span>}</ErrorText>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[600px] text-sm">
          <thead>
            <tr className="border-b border-[#1c2742]">
              {['#', L('User', 'کاربر'), L('Free', 'آزاد'), L('Locked', 'قفل‌شده'), L('Value', 'ارزش'), L('Share', 'سهم')].map((h) => <th key={h} className={th}>{h}</th>)}
            </tr>
          </thead>
          <tbody className={busy ? 'opacity-50' : ''}>
            {data?.rows.map((r, i) => (
              <tr key={r.uid} onClick={() => nav.openAccount({ user: r.uid })} className="cursor-pointer border-b border-[#151f36] hover:bg-[#111a2e]">
                <td className={cx(td, 'text-slate-500')}><Num>{page * 25 + i + 1}</Num></td>
                <td className={td}><PartyLink p={r} /></td>
                <td className={td}><Amount units={r.available} decimals={picked.decimals} asset={picked.asset} /></td>
                <td className={td}><Amount units={r.locked} decimals={picked.decimals} className={r.locked === '0' ? 'text-slate-600' : ''} /></td>
                <td className={td}><Num>{fmtUsd(usdValue(r.total, picked.decimals, picked.usd))}</Num></td>
                <td className={td}><Num>{share(r.total).toFixed(1)}%</Num></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {data && !data.rows.length && <Empty>{L('No user holds this token.', 'هیچ کاربری این توکن را ندارد.')}</Empty>}
      <PagerButtons page={page} busy={busy} onPrev={page ? () => setPage(page - 1) : undefined} onNext={data?.more ? () => setPage(page + 1) : undefined} />
    </Card>
  );
}
