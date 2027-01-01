import React, { useEffect, useRef, useState } from 'react';
import { explorerAddress } from '../../lib/explorer';
import { Badge, Card, CopyBtn, cx, Empty, ErrorText, Input, Notice, Num, Select, useL } from '../../p2p/ui';
import { Amount, fmtUsd, lockReason, PagerButtons, PageTitle, PartyLink, query, RefreshBtn, short, systemName, td, th, useConsole, useLoad, usdValue, usePager, type Party } from './ui';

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
interface WalletAsset {
  asset: string;
  name: string;
  decimals: number;
  usd: number | null;
  balance: string;
  gas: boolean;
  low: boolean;
}
interface ExchangeWallet {
  chain: 'TON' | 'BSC' | 'FUTURES';
  role: 'hot' | 'deposit';
  address: string | null;
  error: string | null;
  lists: string[];
  assets: WalletAsset[];
}

function WalletCard({ w }: { w: ExchangeWallet }) {
  const { L } = useL();
  const total = w.assets.reduce((s, a) => s + (usdValue(a.balance, a.decimals, a.usd) ?? 0), 0);
  // what pays the fees first, then the largest
  const rows = [...w.assets].sort((a, b) => Number(b.gas) - Number(a.gas) || (usdValue(b.balance, b.decimals, b.usd) ?? 0) - (usdValue(a.balance, a.decimals, a.usd) ?? 0));
  return (
    <Card className="overflow-hidden">
      <div className="flex items-start justify-between gap-3 px-4 pt-4">
        <div className="min-w-0">
          <h3 className="text-sm font-bold">
            {w.chain === 'FUTURES' ? L('Sepex account in Futures', 'حساب Sepex در فیوچرز') : w.role === 'hot' ? L('{0} hot wallet', 'هات‌والت {0}').replace('{0}', w.chain) : L('{0} deposit and cold wallet', 'والت واریز و سرد {0}').replace('{0}', w.chain)}
          </h3>
          <p className="text-[11px] text-slate-500">
            {w.chain === 'FUTURES' ? L('Free transfers to and from Futures, as the signer last saw it', 'انتقال‌های رایگان فیوچرز؛ آخرین موجودی که سرویس امضا دیده') : w.role === 'hot' ? L('Pays withdrawals automatically', 'برداشت‌ها را خودکار پرداخت می‌کند') : L('User deposits arrive here', 'واریز کاربران به اینجا می‌آید')}
          </p>
        </div>
        <Num className={cx('flex-none text-lg font-extrabold', w.role === 'hot' ? 'text-amber-300' : 'text-white')}>{w.address && !w.error ? fmtUsd(total) : '—'}</Num>
      </div>
      {w.address && (
        <div className="px-4 pt-1 text-xs">
          <a href={explorerAddress(w.chain, w.address)} target="_blank" rel="noreferrer" className="text-sky-300 hover:text-sky-200"><Num>{short(w.address, 8, 8)}</Num></a>
          <CopyBtn value={w.address} />
        </div>
      )}
      {!w.address && <p className="px-4 py-4 text-xs text-amber-300">{L('The address of this wallet is not set.', 'آدرس این والت تنظیم نشده است.')}</p>}
      {w.error && <p className="px-4 py-4 text-xs text-rose-300">{L('Could not be read from the blockchain:', 'از بلاکچین خوانده نشد:')} <bdi className="break-all">{w.error}</bdi></p>}
      <div className="mt-2">
        {rows.map((a) => (
          <div key={a.asset} className="flex items-center justify-between gap-3 border-t border-[#151f36] px-4 py-2 text-sm">
            <span className="flex flex-wrap items-center gap-1.5">
              <b>{a.asset}</b>
              {a.gas && <Badge tone="blue">{L('Network fees', 'کارمزد شبکه')}</Badge>}
              {a.low && <Badge tone="red">{L('Low, refill', 'کم است، شارژ کنید')}</Badge>}
            </span>
            <span className="flex flex-col items-end">
              <Amount units={a.balance} decimals={a.decimals} max={6} className={a.low ? 'text-rose-300' : a.balance === '0' ? 'text-slate-600' : ''} />
              <Num className="text-[11px] text-slate-500">{fmtUsd(usdValue(a.balance, a.decimals, a.usd))}</Num>
            </span>
          </div>
        ))}
      </div>
    </Card>
  );
}

/** What the exchange holds, who owns it, and whether it is really in the wallets. */
export function TreasuryPage({ treasury }: { treasury: ReturnType<typeof useLoad<Treasury>> }) {
  const { L } = useL();
  const nav = useConsole()!;
  const { data, error, busy, reload } = treasury;
  // read from the blockchains, so it comes a little later than the rest
  const chain = useLoad<{ wallets: ExchangeWallet[] }>('/api/admin/console/wallets');
  const wallets = chain.data?.wallets ?? [];
  const [asset, setAsset] = useState('');
  const holdersRef = useRef<HTMLDivElement>(null);
  const picked = data?.assets.find((a) => a.asset === asset) ?? data?.assets[0];

  /** Real balance in all wallets. null = still loading; undefined = no wallet for this token, or one that has it could not be read */
  const held = (code: string): string | null | undefined => {
    if (!chain.data) return chain.error ? undefined : null;
    const its = wallets.filter((w) => w.address && w.lists.includes(code));
    if (!its.length || its.some((w) => w.error)) return undefined;
    return its.reduce((s, w) => s + BigInt(w.assets.find((a) => a.asset === code)?.balance ?? 0), 0n).toString();
  };
  // a token nobody owns yet is still worth a line when a wallet holds some (BNB kept for fees)
  const extra: TreasuryAsset[] = [];
  for (const a of wallets.flatMap((w) => w.assets)) {
    if (a.balance === '0' || !data || [...data.assets, ...extra].some((x) => x.asset === a.asset)) continue;
    extra.push({ asset: a.asset, name: a.name, decimals: a.decimals, usd: a.usd, available: '0', locked: [], users: '0', holders: 0, exchange: '0', total: '0', balanced: true });
  }
  const tokens = [...(data?.assets ?? []), ...extra];
  const gas = new Set(wallets.flatMap((w) => w.assets.filter((a) => a.gas).map((a) => a.asset)));
  /** wallets minus what is owed; fees paid by the hot wallet explain a small gap in the coin that pays them */
  const gapOf = (a: TreasuryAsset) => {
    const h = held(a.asset);
    if (typeof h !== 'string') return null;
    const gap = BigInt(h) - BigInt(a.total);
    return { gap: gap.toString(), state: gap >= 0n ? ('ok' as const) : gas.has(a.asset) && -gap * 100n <= BigInt(a.total) ? ('fees' as const) : ('short' as const) };
  };
  const sum = (f: (a: TreasuryAsset) => string | null | undefined) => (data ? data.assets.reduce((s, a) => s + (usdValue(f(a), a.decimals, a.usd) ?? 0), 0) : null);
  const inWallets = wallets.length > 0 && wallets.every((w) => !w.error) ? tokens.reduce((s, a) => s + (usdValue(held(a.asset), a.decimals, a.usd) ?? 0), 0) : null;
  const system = usePager((data?.system ?? []).filter((s) => s.available !== '0' || s.locked !== '0'), 10);
  const priced = new Map(data?.assets.map((a) => [a.asset, a.usd]));
  const broken = data?.assets.filter((a) => !a.balanced) ?? [];
  const missing = tokens.filter((a) => gapOf(a)?.state === 'short').map((a) => a.asset);

  return (
    <div className="space-y-5">
      <PageTitle
        sub={L('Everything held inside the exchange, by owner.', 'همه دارایی داخل صرافی، به تفکیک صاحب آن.')}
        right={
          <RefreshBtn
            busy={busy || chain.busy}
            onClick={() => {
              void reload(true);
              void chain.reload(true);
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
            [L('Really in the wallets', 'موجودی واقعی در والت‌ها'), !chain.data && !chain.error ? '…' : fmtUsd(inWallets), missing.length ? 'text-rose-300' : 'text-amber-300'],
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
      {missing.length > 0 && (
        <Notice tone="red">
          {L('The wallets hold less than users and the exchange own:', 'در والت‌ها کمتر از دارایی کاربران و صرافی موجود است:')} <bdi>{missing.join(', ')}</bdi>.{' '}
          {L('If you keep the rest in another wallet, that is the difference; if not, find out before you pay out.', 'اگر باقی را در والت دیگری نگه می‌دارید، تفاوت از همان است؛ اگر نه، پیش از پرداخت دلیل آن را پیدا کنید.')}
        </Notice>
      )}
      <ErrorText>{chain.error}</ErrorText>

      <Card className="overflow-hidden">
        <h2 className="px-4 pt-4 text-sm font-bold">{L('By token', 'به تفکیک توکن')}</h2>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[820px] text-sm">
            <thead>
              <tr className="border-b border-[#1c2742]">
                {[L('Token', 'توکن'), L('Total', 'کل'), L('Users', 'کاربران'), L('of it locked', 'از آن قفل‌شده'), L('Exchange', 'صرافی'), L('In the wallets', 'در والت‌ها'), L('Difference', 'تفاوت'), L('Holders', 'دارندگان')].map((h) => (
                  <th key={h} className={th}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {tokens.map((a) => {
                const h = held(a.asset);
                const gap = gapOf(a);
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
                    <td className={td}>
                      {!gap ? (
                        <span className="text-slate-600">—</span>
                      ) : (
                        <>
                          {amount(gap.gap, gap.state === 'short' ? 'font-bold text-rose-300' : gap.state === 'fees' ? 'text-amber-300' : 'text-emerald-300')}
                          {gap.state === 'short' && <Badge tone="red">{L('Short', 'کمبود')}</Badge>}
                        </>
                      )}
                    </td>
                    <td className={td}><Num>{a.holders}</Num></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {data && !tokens.length && <Empty>{L('No balances yet.', 'هنوز موجودی نیست.')}</Empty>}
        <p className="px-4 py-3 text-[11px] leading-5 text-slate-500">
          {L(
            '"Difference" is what the wallets below really hold minus the total. More is normal: a deposit without an owner, or coins you added for network fees. A small minus in GRAM or BNB is network fees already paid. The separate staking wallet is not counted here.',
            '«تفاوت» یعنی موجودی واقعی والت‌های پایین منهای کل. بیشتر بودن عادی است: واریز بی‌صاحب، یا مقداری که برای کارمزد شبکه گذاشته‌اید. منفی کوچک در GRAM یا BNB کارمزد پرداخت‌شده شبکه است. والت جداگانه استیکینگ اینجا حساب نمی‌شود.',
          )}
        </p>
      </Card>

      <div>
        <h2 className="mb-2 text-sm font-bold">{L('Each wallet, read from the blockchain', 'هر والت، خوانده‌شده از بلاکچین')}</h2>
        {!chain.data && !chain.error && <Card><Empty>{L('Reading the blockchains…', 'در حال خواندن بلاکچین‌ها…')}</Empty></Card>}
        <div className="grid items-start gap-3 lg:grid-cols-2">
          {wallets.map((w) => <WalletCard key={w.chain + w.role} w={w} />)}
        </div>
      </div>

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
