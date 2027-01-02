/** One TON token: price, chart, trades, holders, pools and every risk we can read from the chain. */
import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, ArrowLeftRight, BarChart3, Check, CircleCheck, Copy, ExternalLink, Globe, Info, Send, Share2, TriangleAlert } from 'lucide-react';
import { useMediaQuery } from '../../hooks/useMediaQuery';
import { currentLanguage, dateLocale, tr } from '../../i18n';
import { startAutoRefresh } from '../../lib/autoRefresh';
import { changeColor, changeText, DEX, pctText, priceDigits, priceText, riskText, shortNumber, shortUsd, tokenUrl, useTokens, wantSwap, type TonTokenPage } from '../../lib/tonTokens';
import type { NavSection } from '../../types/exchange';
import { shortAddr } from '../account/AccountBits';
import { Notice, Segmented } from '../portfolio/Sheet';
import type { ChartMarket } from '../spot/TradingViewChart';
import { TradingViewChart } from '../spot/TradingViewChart';
import { TokenIcon } from '../swap/TokenIcon';
import { RiskBadge, Verified } from './TokensView';

const box = 'rounded-[22px] border border-slate-800/90 bg-[#0d1424]/90';
const scan = (address: string) => `https://tonviewer.com/${address}`;

export function TokenPage({ address, onBack, onNavigate }: { address: string; onBack: () => void; onNavigate: (s: NavSection) => void }) {
  const { data: t, failed } = useTokens<TonTokenPage>(`/api/tokens/${address}`);
  const wide = useMediaQuery('(min-width: 1024px)');
  const [copied, setCopied] = useState('');
  const copy = async (what: string, text: string) => {
    await navigator.clipboard?.writeText(text).catch(() => {});
    setCopied(what);
    setTimeout(() => setCopied(''), 1500);
  };
  const symbol = t?.symbol ?? '';
  const native = t?.native ?? false;
  const chart = useMemo<ChartMarket | null>(
    () => (symbol ? { symbol: `${symbol}/USD`, base: symbol, quote: 'USD', feed: { base: native ? { kind: 'binance', code: 'GRAM', tickers: ['GRAM', 'TON'] } : { kind: 'dex', code: symbol, network: 'ton', address }, quote: { kind: 'stable', code: 'USD' } } } : null),
    [symbol, address, native],
  );
  const backButton = (
    <button type="button" onClick={onBack} className="inline-flex cursor-pointer items-center gap-1.5 text-sm text-slate-400 hover:text-white">
      <ArrowLeft className="h-4 w-4 rtl:rotate-180" />
      {tr('همهٔ توکن‌ها', 'All tokens')}
    </button>
  );
  const page = 'mx-auto max-w-6xl space-y-4 px-3 py-5 pb-28 sm:px-6 md:pb-10';
  if (!t) {
    return (
      <div className={page}>
        {backButton}
        {failed === 404 ? <Notice kind="warn">{tr('این توکن در لست Sepex نیست.', 'This token is not in the Sepex list.')}</Notice>
          : failed !== null ? <Notice kind="error">{tr('صفحه بارگذاری نشد. کمی بعد دوباره امتحان کنید.', 'The page could not be loaded. Please try again later.')}</Notice>
            : <div aria-busy className="space-y-4"><div className={`${box} h-28 animate-pulse`} /><div className={`${box} h-96 animate-pulse`} /></div>}
      </div>
    );
  }

  const m = t.market;
  const about = currentLanguage() === 'fa' ? t.about.fa || t.about.en : t.about.en || t.about.fa;
  const share = async () => {
    const url = window.location.origin + tokenUrl(t.address);
    if (navigator.share) return void navigator.share({ title: `${t.symbol} · Sepex`, url }).catch(() => {});
    await copy('link', url);
  };
  const openSpot = () => {
    window.history.replaceState(null, '', `/?section=spot&market=${t.spotMarket}`);
    onNavigate('spot');
  };
  const links = ([
    [t.links.website, tr('وب‌سایت', 'Website'), Globe],
    [t.links.telegram, 'Telegram', Send],
    [t.links.twitter, 'X', ExternalLink],
    [t.native ? '' : scan(t.address), 'Tonviewer', ExternalLink],
  ] as const).filter(([href]) => href);
  const round = 'grid h-10 w-10 flex-none cursor-pointer place-items-center rounded-full bg-white/[0.07] text-slate-300 hover:bg-white/[0.12] hover:text-white';

  return (
    <div className={page}>
      {backButton}
      <header className={`${box} p-4 sm:p-5`}>
        <div className="flex flex-wrap items-center gap-x-8 gap-y-4">
          <div className="flex min-w-0 items-center gap-3">
            <TokenIcon symbol={t.symbol} logoUrl={t.imageUrl || undefined} size={48} />
            <div className="min-w-0">
              <h1 className="flex items-center gap-1.5 text-xl font-bold text-white"><bdi className="truncate">{t.symbol}</bdi><Verified show={t.verified} />{t.risk && <RiskBadge level={t.risk.level} />}</h1>
              <div className="flex flex-wrap items-center gap-x-2 text-xs text-slate-400">
                <bdi>{t.name}</bdi>
                {/* GRAM has no contract: money sent to its address is lost */}
                {!t.native && (
                  <button type="button" onClick={() => void copy('address', t.address)} aria-label={tr('کاپی آدرس', 'Copy address')} className="inline-flex cursor-pointer items-center gap-1 font-mono-num hover:text-white">
                    <bdi dir="ltr">{shortAddr(t.address, 6, 4)}</bdi>
                    {copied === 'address' ? <Check className="h-3.5 w-3.5 text-emerald-300" /> : <Copy className="h-3.5 w-3.5" />}
                  </button>
                )}
              </div>
            </div>
          </div>
          <div dir="ltr" className="font-mono-num rtl:text-right">
            <div className="flex items-baseline gap-2"><span className="text-2xl font-bold text-white">{priceText(m?.priceUsd)}</span><span className={`text-sm font-semibold ${changeColor(m?.change.h24)}`}>{changeText(m?.change.h24)}</span></div>
            {m?.priceGram != null && <div className="text-xs text-slate-400">{priceText(m.priceGram, '')} GRAM</div>}
          </div>
          <div className="flex w-full items-center gap-2 sm:ms-auto sm:w-auto">
            <button type="button" disabled={!m} onClick={() => { wantSwap(t); onNavigate('swap'); }} className="inline-flex flex-1 cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-full bg-brand-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-brand-500 disabled:cursor-not-allowed disabled:opacity-40">
              <ArrowLeftRight className="h-4 w-4" />
              {tr('خرید با سواپ', 'Buy with Swap')}
            </button>
            {t.spotMarket && (
              <button type="button" onClick={openSpot} className="inline-flex flex-1 cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-full bg-white/[0.07] px-5 py-2.5 text-sm font-semibold text-white hover:bg-white/[0.12]">
                <BarChart3 className="h-4 w-4" />
                {tr('معامله در اسپات', 'Trade on Spot')}
              </button>
            )}
            <button type="button" onClick={() => void share()} aria-label={tr('شریک کردن', 'Share')} className={round}>{copied === 'link' ? <Check className="h-4 w-4 text-emerald-300" /> : <Share2 className="h-4 w-4" />}</button>
          </div>
        </div>
      </header>

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
        {/* phones have one column: the risks, the chart, the numbers, the trades, the text */}
        <div className="min-w-0 max-lg:contents lg:space-y-4">
          {m && chart && (
            <section aria-label={tr('چارت', 'Chart')} className={`${box} h-[360px] min-w-0 overflow-hidden max-lg:order-2 sm:h-[440px]`}>
              <TradingViewChart market={chart} priceDp={priceDigits(m.priceUsd)} livePrice={m.priceUsd} phone={!wide} />
            </section>
          )}
          <Lists t={t} />
        </div>
        <div className="min-w-0 max-lg:contents lg:space-y-4">
          {t.risk && <Safety t={t} risk={t.risk} />}
          <Numbers t={t} />
          {(about || links.length > 0) && <section className={`${box} space-y-3 p-4 max-lg:order-5 sm:p-5`}>
            {about && <p dir="auto" className="whitespace-pre-line break-words text-sm leading-6 text-slate-300">{about}</p>}
            {links.length > 0 && <div className="flex flex-wrap gap-2">
              {links.map(([href, label, Icon]) => (
                <a key={label} href={href} target="_blank" rel="noopener noreferrer nofollow" className="inline-flex items-center gap-1.5 rounded-full bg-white/[0.06] px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-white/[0.12]">
                  <Icon className="h-3.5 w-3.5" />
                  {label}
                </a>
              ))}
            </div>}
          </section>}
        </div>
      </div>
      <p className="text-xs leading-5 text-slate-500">
        {tr('این معلومات مشورهٔ مالی نیست. بودن یک توکن در این لست به معنای امن بودن آن نیست.', 'This is information, not financial advice. Being in this list does not mean that a token is safe.')}
      </p>
    </div>
  );
}

function Line({ label, words, children }: { label: string; /** words or a date, not a number */ words?: boolean; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1.5 text-sm">
      <dt className="text-slate-400">{label}</dt>
      <dd className={`min-w-0 truncate text-end text-slate-100 ${words ? '' : 'font-mono-num'}`}><bdi>{children}</bdi></dd>
    </div>
  );
}

function Safety({ t, risk }: { t: TonTokenPage; risk: NonNullable<TonTokenPage['risk']> }) {
  const f = t.facts;
  return (
    <section className={`${box} p-4 max-lg:order-1 sm:p-5`}>
      <div className="flex items-center justify-between gap-2"><h2 className="font-bold text-white">{tr('بررسی امنیت', 'Safety check')}</h2><span className="flex items-center gap-2">{risk.score !== null && <bdi dir="ltr" className="font-mono-num text-xs text-slate-400">{risk.score}/100</bdi>}<RiskBadge level={risk.level} /></span></div>
      {risk.flags.length > 0 && (
        <ul className="mt-3 space-y-2">
          {risk.flags.map((x) => (
            <li key={x.code} className={`flex items-start gap-2 rounded-xl px-3 py-2 text-sm leading-6 ${x.serious ? 'bg-rose-500/10 text-rose-200' : 'bg-amber-400/10 text-amber-200'}`}>
              <TriangleAlert className="mt-1 h-4 w-4 flex-none" />
              {riskText(x)}
            </li>
          ))}
        </ul>
      )}
      {risk.level === 'low' && <p className="mt-3 flex items-start gap-2 text-sm leading-6 text-emerald-200"><CircleCheck className="mt-1 h-4 w-4 flex-none" />{tr('در بررسی‌های ما هشداری پیدا نشد.', 'Our checks found no warnings.')}</p>}
      {risk.issuer && (
        <p className="mt-3 flex items-start gap-2 rounded-xl bg-white/[0.05] px-3 py-2 text-sm leading-6 text-slate-300">
          <Info className="mt-1 h-4 w-4 flex-none text-brand-400" />
          {tr('این توکن را {0} صادر می‌کند. {0} می‌تواند توکن نو بسازد و یک کیف پول را مسدود کند. این برای توکنی که صادرکنندهٔ شناخته‌شده دارد عادی است؛ پس این و کیف پول‌های بزرگ آن هشدار حساب نمی‌شود.', '{0} issues this token. It can create new tokens and freeze a wallet. That is normal for a token with a known issuer, so this and its large wallets are not counted as warnings.', risk.issuer)}
        </p>
      )}
      {!f && <p className="mt-3 text-sm leading-6 text-slate-400">{tr('معلومات شبکه هنوز خوانده نشده است. کمی بعد دوباره ببینید.', 'The network data has not been read yet. Look again in a moment.')}</p>}
      {f && (
        <dl className="mt-3 divide-y divide-slate-800/70">
          <Line label={tr('ساختن توکن نو', 'New tokens can be created')} words>{f.mintable ? tr('ممکن است', 'Yes') : tr('ممکن نیست', 'No')}</Line>
          <Line label={tr('مالک قرارداد', 'Contract owner')} words={!f.admin}>{f.admin ? <a href={scan(f.admin)} target="_blank" rel="noopener noreferrer" className="hover:text-brand-300">{shortAddr(f.admin, 5, 4)}</a> : tr('ندارد', 'None')}</Line>
          {f.adminPct !== null && <Line label={tr('سهم مالک', 'Held by the owner')}>{pctText(f.adminPct)}</Line>}
          <Line label={tr('سهم ۱۰ هولدر بزرگ', 'Held by the top 10')}>{pctText(f.top10Pct)}</Line>
          {f.lp && <Line label={tr('نقدینگی در کیف پول‌ها', 'Liquidity in wallets')}>{pctText(f.lp.wallets)}</Line>}
          {f.lp && <Line label={tr('نقدینگی در قراردادها', 'Liquidity in contracts')}>{pctText(f.lp.contracts)}</Line>}
          {f.lp && <Line label={tr('نقدینگی سوزانده‌شده', 'Liquidity burned')}>{pctText(f.lp.burned)}</Line>}
        </dl>
      )}
      {t.checkedAt && <p className="mt-2 text-xs text-slate-500">{tr('آخرین بررسی: {0}', 'Last checked: {0}', when(t.checkedAt))}</p>}
    </section>
  );
}

const when = (iso: string) => new Date(iso).toLocaleString(dateLocale(), { dateStyle: 'medium', timeStyle: 'short' });

function Numbers({ t }: { t: TonTokenPage }) {
  const m = t.market;
  return (
    <section className={`${box} p-4 max-lg:order-3 sm:p-5`}>
      <h2 className="font-bold text-white">{tr('بازار', 'Market')}</h2>
      {m && (
        <dl className="mt-3 grid grid-cols-4 gap-1.5 text-center">
          {([['m5', tr('۵ دقیقه', '5m')], ['h1', tr('۱ ساعت', '1h')], ['h6', tr('۶ ساعت', '6h')], ['h24', tr('۲۴ ساعت', '24h')]] as const).map(([k, label]) => (
            <div key={k} className="min-w-0 rounded-xl bg-white/[0.04] px-1 py-2">
              <dt className="truncate text-[11px] text-slate-400">{label}</dt>
              <dd dir="ltr" className={`truncate font-mono-num text-xs font-semibold ${changeColor(m.change[k])}`}>{changeText(m.change[k])}</dd>
            </div>
          ))}
        </dl>
      )}
      <dl className="mt-2 divide-y divide-slate-800/70">
        <Line label={tr('ارزش بازار', 'Market cap')}>{shortUsd(m?.marketCap)}</Line>
        <Line label={tr('نقدینگی', 'Liquidity')}>{shortUsd(m?.liquidityUsd)}</Line>
        <Line label={tr('حجم ۲۴ ساعت', '24h volume')}>{shortUsd(m?.volume24h)}</Line>
        {!t.native && <Line label={tr('خرید / فروش ۲۴ ساعت', '24h buys / sells')}>{m ? `${m.buys24h} / ${m.sells24h}` : '—'}</Line>}
        {!t.native && <Line label={tr('هولدرها', 'Holders')}>{t.holders?.toLocaleString('en-US') ?? '—'}</Line>}
        <Line label={tr('عرضهٔ کل', 'Total supply')}>{shortNumber(t.facts?.totalSupply ?? m?.supply)}</Line>
        {m?.createdAt && <Line label={tr('شروع بازار', 'Market opened')} words>{new Date(m.createdAt).toLocaleDateString(dateLocale(), { dateStyle: 'medium' })}</Line>}
      </dl>
    </section>
  );
}

/* ---------- trades, holders, pools ---------- */

interface TokenTrade {
  id: string;
  buy: boolean;
  amount: number;
  price: number;
  usd: number;
  at: string;
  tx: string;
}
/**
 * The last day's trades of the main pool, read by the browser from GeckoTerminal like the chart's candles. It knows no trades of
 * some pools (STON.fi's stable ones), so the next pool is asked then. `pools`: addresses with a comma between, the main one first.
 */
function useTrades(token: string, pools: string): { trades: TokenTrade[] | null; failed: boolean } {
  const [state, setState] = useState<{ trades: TokenTrade[] | null; failed: boolean }>({ trades: null, failed: false });
  useEffect(() => {
    if (!pools) return;
    let stop = false;
    const load = async () => {
      try {
        let found: Array<{ id: string; attributes: Record<string, string> }> = [];
        let refused = false;
        for (const pool of pools.split(',')) {
          const r = await fetch(`https://api.geckoterminal.com/api/v2/networks/ton/pools/${pool}/trades`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
          if (!r?.ok) {
            refused = true; // its limit for one visitor; the next pool may still answer
            continue;
          }
          found = ((await r.json()) as { data?: typeof found }).data ?? [];
          if (found.length) break;
        }
        if (!found.length && refused) throw new Error('no answer');
        const trades = found.slice(0, 50).map(({ id, attributes: a }) => {
          const buy = a.to_token_address === token;
          return {
            id, buy, tx: a.tx_hash, at: a.block_timestamp, usd: Number(a.volume_in_usd),
            amount: Number(buy ? a.to_token_amount : a.from_token_amount), price: Number(buy ? a.price_to_in_usd : a.price_from_in_usd),
          };
        });
        if (!stop) setState({ trades, failed: false });
      } catch {
        if (!stop) setState((s) => ({ ...s, failed: true }));
      }
    };
    void load();
    const end = startAutoRefresh(load, 60_000);
    return () => { stop = true; end(); };
  }, [token, pools]);
  return state;
}

const KINDS = () => ({ pool: tr('استخر', 'Pool'), burned: tr('سوزانده‌شده', 'Burned'), contract: tr('قرارداد', 'Contract'), wallet: '' });
const th = 'px-4 py-2.5 font-medium first:text-start text-end';
const td = 'px-4 py-2.5 first:text-start text-end whitespace-nowrap';

function Lists({ t }: { t: TonTokenPage }) {
  const [tab, setTab] = useState<'trades' | 'holders' | 'pools'>('trades');
  const { trades, failed } = useTrades(t.address, [...new Set([t.market?.address, ...t.pools.map((p) => p.address)])].filter(Boolean).slice(0, 3).join(','));
  /** nothing came, though the market counts trades: it is our source that does not know them */
  const unknown = trades?.length === 0 && (t.market?.buys24h ?? 0) + (t.market?.sells24h ?? 0) > 0;
  const empty = (text: string) => <p className="px-5 py-10 text-center text-sm text-slate-400">{text}</p>;
  const table = (head: string[], rows: React.ReactNode) => (
    <div className="max-h-[440px] overflow-auto">
      <table className="w-full text-sm">
        <thead className="sticky top-0 bg-[#0d1424] text-xs text-slate-400"><tr>{head.map((h) => <th key={h} className={th}>{h}</th>)}</tr></thead>
        <tbody className="font-mono-num text-slate-200">{rows}</tbody>
      </table>
    </div>
  );
  const row = 'border-t border-slate-800/70';
  return (
    <section className={`${box} min-w-0 overflow-hidden max-lg:order-4`}>
      <div className="p-3">
        <Segmented
          value={tab}
          onChange={setTab}
          options={[
            { id: 'trades', label: tr('معاملات', 'Trades') },
            ...(t.native ? [] : [{ id: 'holders' as const, label: tr('هولدرها', 'Holders') }]),
            { id: 'pools', label: tr('استخرها', 'Pools') },
          ]}
        />
      </div>
      {tab === 'trades' && (
        trades?.length
          ? table([tr('زمان', 'Time'), tr('قیمت', 'Price'), tr('مقدار', 'Amount'), tr('ارزش', 'Value')], trades.map((x) => (
              <tr key={x.id} className={row}>
                <td className={td}><a href={`https://tonviewer.com/transaction/${x.tx}`} target="_blank" rel="noopener noreferrer" className="text-slate-400 hover:text-brand-300">{new Date(x.at).toLocaleTimeString(dateLocale(), { timeStyle: 'short' })}</a></td>
                <td className={`${td} ${x.buy ? 'text-emerald-400' : 'text-rose-400'}`}><span className="font-sans text-xs">{x.buy ? tr('خرید', 'Buy') : tr('فروش', 'Sell')}</span> <bdi>{priceText(x.price)}</bdi></td>
                <td className={td}><bdi>{shortNumber(x.amount)}</bdi></td>
                <td className={td}><bdi>{shortUsd(x.usd)}</bdi></td>
              </tr>
            )))
          : empty((trades && !unknown) || !t.market ? tr('در ۲۴ ساعت گذشته معامله‌ای نشده است', 'No trades in the last 24 hours') : failed || unknown ? tr('معاملات بارگذاری نشد. کمی بعد دوباره امتحان می‌شود.', 'The trades could not be loaded. We will try again soon.') : tr('در حال بارگذاری…', 'Loading…'))
      )}
      {tab === 'holders' && (
        t.facts?.top.length
          ? table([tr('آدرس', 'Address'), tr('سهم', 'Share')], t.facts.top.map((h) => (
              <tr key={h.address} className={row}>
                <td className={td}>
                  <a href={scan(h.address)} target="_blank" rel="noopener noreferrer" className="hover:text-brand-300"><bdi>{h.name ?? shortAddr(h.address, 6, 6)}</bdi></a>
                  {(KINDS()[h.kind] || h.address === t.facts!.admin) && <span className="ms-2 rounded-full bg-white/[0.07] px-2 py-0.5 font-sans text-[11px] text-slate-300">{KINDS()[h.kind] || tr('مالک', 'Owner')}</span>}
                </td>
                <td className={td}>
                  <span className="inline-flex items-center gap-3">
                    <span aria-hidden className="hidden h-1.5 w-24 overflow-hidden rounded-full bg-slate-800 sm:block"><span className="block h-full rounded-full bg-brand-500" style={{ width: `${Math.min(100, h.pct)}%` }} /></span>
                    <bdi className="min-w-14">{pctText(h.pct)}</bdi>
                  </span>
                </td>
              </tr>
            )))
          : empty(tr('معلومات شبکه هنوز خوانده نشده است. کمی بعد دوباره ببینید.', 'The network data has not been read yet. Look again in a moment.'))
      )}
      {tab === 'pools' && (
        t.pools.length
          ? table([tr('استخر', 'Pool'), tr('قیمت', 'Price'), tr('نقدینگی', 'Liquidity'), tr('حجم ۲۴ ساعت', '24h volume')], t.pools.map((p) => (
              <tr key={p.address} className={row}>
                <td className={td}><a href={scan(p.address)} target="_blank" rel="noopener noreferrer" className="hover:text-brand-300"><bdi>{t.symbol}/{p.quote}</bdi> <span className="text-xs text-slate-400">{DEX[p.dex] ?? p.dex}</span></a></td>
                <td className={td}><bdi>{priceText(p.priceUsd)}</bdi></td>
                <td className={td}><bdi>{shortUsd(p.liquidityUsd)}</bdi></td>
                <td className={td}><bdi>{shortUsd(p.volume24h)}</bdi></td>
              </tr>
            )))
          : empty(tr('استخری برای خرید و فروش آن پیدا نشد', 'No pool was found to trade it'))
      )}
    </section>
  );
}
