/** One TON token: price, chart, trades, holders, pools and what the chain says about it. */
import React, { useMemo, useState } from 'react';
import { ArrowLeft, ArrowLeftRight, BarChart3, Check, Copy, ExternalLink, Globe, Send, Share2 } from 'lucide-react';
import { useMediaQuery } from '../../hooks/useMediaQuery';
import { currentLanguage, dateLocale, tr } from '../../i18n';
import { CARD, changeColor, changeText, DEX, pctText, priceDigits, priceText, shortNumber, shortUsd, tokenUrl, useTokens, wantSwap, type TokenTrade, type TonTokenPage } from '../../lib/tonTokens';
import type { NavSection } from '../../types/exchange';
import { shortAddr } from '../account/AccountBits';
import { Notice } from '../portfolio/Sheet';
import type { ChartMarket } from '../spot/TradingViewChart';
import { TradingViewChart } from '../spot/TradingViewChart';
import { TokenIcon } from '../swap/TokenIcon';
import { Verified } from './TokensView';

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
    <button type="button" onClick={onBack} className="inline-flex cursor-pointer items-center gap-1.5 px-2 py-1 text-sm text-slate-400 hover:text-white md:px-1 md:py-0">
      <ArrowLeft className="h-4 w-4 rtl:rotate-180" />
      {tr('همهٔ توکن‌ها', 'All tokens')}
    </button>
  );
  const page = 'mx-auto max-w-[1920px] space-y-1 px-1 py-2 pb-24 md:space-y-3 md:px-3 md:py-3 md:pb-10';
  if (!t) {
    return (
      <div className={page}>
        {backButton}
        {failed === 404 ? <Notice kind="warn">{tr('این توکن در لست Sepex نیست.', 'This token is not in the Sepex list.')}</Notice>
          : failed !== null ? <Notice kind="error">{tr('صفحه بارگذاری نشد. کمی بعد دوباره امتحان کنید.', 'The page could not be loaded. Please try again later.')}</Notice>
            : <div aria-busy className="space-y-3"><div className={`${CARD} h-28 animate-pulse`} /><div className={`${CARD} h-96 animate-pulse`} /></div>}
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
  const round = 'grid h-9 w-9 flex-none cursor-pointer place-items-center rounded-lg bg-slate-800 text-slate-300 hover:bg-slate-700 hover:text-white';

  return (
    <div className={page}>
      {backButton}
      <header className={`${CARD} px-3 py-3 md:px-4`}>
        <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
          <div className="flex min-w-0 items-center gap-3">
            <TokenIcon symbol={t.symbol} logoUrl={t.imageUrl || undefined} size={40} />
            <div className="min-w-0">
              <h1 className="flex items-center gap-1.5 text-lg font-bold text-white"><bdi className="truncate">{t.symbol}</bdi><Verified show={t.verified} /></h1>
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
            <div className="flex items-baseline gap-2"><span className="text-xl font-semibold text-white">{priceText(m?.priceUsd)}</span><span className={`text-sm font-semibold ${changeColor(m?.change.h24)}`}>{changeText(m?.change.h24)}</span></div>
            {m?.priceGram != null && <div className="text-xs text-slate-400">{priceText(m.priceGram, '')} GRAM</div>}
          </div>
          <div className="flex w-full items-center gap-2 sm:ms-auto sm:w-auto">
            <button type="button" disabled={!m} onClick={() => { wantSwap(t); onNavigate('swap'); }} className="inline-flex flex-1 cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-brand-600 px-3 py-2 sm:px-4 text-sm font-semibold text-white hover:bg-brand-500 disabled:cursor-not-allowed disabled:opacity-40">
              <ArrowLeftRight className="h-4 w-4" />
              {tr('خرید با سواپ', 'Buy with Swap')}
            </button>
            {t.spotMarket && (
              <button type="button" onClick={openSpot} className="inline-flex flex-1 cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-slate-800 px-3 py-2 sm:px-4 text-sm font-semibold text-white hover:bg-slate-700">
                <BarChart3 className="h-4 w-4" />
                {tr('معامله در اسپات', 'Trade on Spot')}
              </button>
            )}
            <button type="button" onClick={() => void share()} aria-label={tr('شریک کردن', 'Share')} className={round}>{copied === 'link' ? <Check className="h-4 w-4 text-emerald-300" /> : <Share2 className="h-4 w-4" />}</button>
          </div>
        </div>
      </header>

      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-1 md:gap-3 lg:grid-cols-[minmax(0,1fr)_320px]">
        {/* phones have one column: the chart, the numbers, the trades, the token, the text */}
        <div className="min-w-0 max-lg:contents lg:space-y-3">
          {m && chart && (
            <section aria-label={tr('چارت', 'Chart')} className={`${CARD} h-[380px] min-w-0 overflow-hidden max-lg:order-2 sm:h-[460px] xl:h-[560px]`}>
              <TradingViewChart market={chart} priceDp={priceDigits(m.priceUsd)} livePrice={m.priceUsd} phone={!wide} />
            </section>
          )}
          <Lists t={t} />
          <Details t={t} copied={copied} copy={copy} />
        </div>
        <div className="min-w-0 max-lg:contents lg:space-y-3">
          <Numbers t={t} />
          {(about || links.length > 0) && <section className={`${CARD} space-y-3 p-3 max-lg:order-5 md:p-4`}>
            {about && <p dir="auto" className="whitespace-pre-line break-words text-sm leading-6 text-slate-300">{about}</p>}
            {links.length > 0 && <div className="flex flex-wrap gap-2">
              {links.map(([href, label, Icon]) => (
                <a key={label} href={href} target="_blank" rel="noopener noreferrer nofollow" className="inline-flex items-center gap-1.5 rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700">
                  <Icon className="h-3.5 w-3.5" />
                  {label}
                </a>
              ))}
            </div>}
          </section>}
        </div>
      </div>
      <p className="px-2 text-xs leading-5 text-slate-500 md:px-1">
        {tr('این معلومات مشورهٔ مالی نیست. بودن یک توکن در این لست به معنای امن بودن آن نیست.', 'This is information, not financial advice. Being in this list does not mean that a token is safe.')}
      </p>
    </div>
  );
}

function Line({ label, words, children }: { label: string; /** words or a date, not a number */ words?: boolean; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 py-2 text-sm">
      <dt className="flex-none text-slate-500">{label}</dt>
      <dd className={`min-w-0 truncate text-end text-slate-100 ${words ? '' : 'font-mono-num'}`}><bdi>{children}</bdi></dd>
    </div>
  );
}

/** A share, with a small bar beside it. */
function Share({ pct }: { pct: number }) {
  return (
    <span className="inline-flex items-center gap-2.5">
      <span aria-hidden className="h-1 w-14 overflow-hidden rounded-full bg-slate-800"><span className="block h-full rounded-full bg-brand-500" style={{ width: `${Math.min(100, pct)}%` }} /></span>
      {pctText(pct)}
    </span>
  );
}

/** Everything about the token itself, as plain facts: what the chain says, and its market in proportion. */
function Details({ t, copied, copy }: { t: TonTokenPage; copied: string; copy: (what: string, text: string) => Promise<void> }) {
  const { facts: f, market: m, history } = t;
  const supply = f?.totalSupply ?? m?.supply ?? null;
  const circulating = m?.marketCap && m.fdv ? Math.min(100, (100 * m.marketCap) / m.fdv) : null;
  const dex = [...new Set(t.pools.map((p) => DEX[p.dex] ?? p.dex))].join(', ');
  const since = history.length > 1 ? history[0] : null;
  const grown = since && history[history.length - 1].holders - since.holders;
  const wallet = (a: string) => <a href={scan(a)} target="_blank" rel="noopener noreferrer" className="hover:text-brand-300">{shortAddr(a, 5, 4)}</a>;
  const copying = (what: string, text: string, short: string) => (
    <button type="button" onClick={() => void copy(what, text)} aria-label={`${tr('کاپی', 'Copy')}: ${text}`} className="inline-flex cursor-pointer items-center gap-1.5 hover:text-brand-300">
      <bdi dir="ltr">{short}</bdi>
      {copied === what ? <Check className="h-3.5 w-3.5 text-emerald-300" /> : <Copy className="h-3.5 w-3.5 text-slate-500" />}
    </button>
  );
  const column = 'min-w-0 divide-y divide-slate-800/70';
  const head = 'pb-1 text-xs font-semibold text-slate-500';
  return (
    <section className={`${CARD} p-3 max-lg:order-4 md:p-4`}>
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-3">
        <h2 className="font-bold text-white">{tr('معلومات توکن', 'Token info')}</h2>
        {t.checkedAt && <span className="text-xs text-slate-500">{tr('آخرین بررسی: {0}', 'Last checked: {0}', when(t.checkedAt))}</span>}
      </div>
      <div className="grid gap-x-8 gap-y-5 sm:grid-cols-2">
        <div className="min-w-0">
          <h3 className={head}>{tr('روی شبکه', 'On-chain')}</h3>
          <dl className={column}>
            <Line label={tr('توکن', 'Token')} words><span className="inline-flex items-center gap-2"><TokenIcon symbol={t.symbol} logoUrl={t.imageUrl || undefined} size={18} />{t.name}</span></Line>
            <Line label={tr('نماد', 'Symbol')} words>{t.symbol}</Line>
            {!t.native && <Line label={tr('آدرس', 'Address')}>{copying('info-address', t.address, shortAddr(t.address, 5, 4))}</Line>}
            {f && <Line label={tr('مالک قرارداد', 'Contract owner')} words={!f.admin}>{f.admin ? wallet(f.admin) : tr('ندارد', 'None')}</Line>}
            {f && <Line label={tr('ساختن توکن نو', 'New tokens can be created')} words>{f.mintable ? tr('ممکن است', 'Yes') : tr('ممکن نیست', 'No')}</Line>}
            <Line label={tr('رقم اعشار', 'Decimals')}>{t.decimals}</Line>
            <Line label={tr('عرضهٔ کل', 'Total supply')}>{supply === null ? '—' : Math.round(supply).toLocaleString('en-US')}</Line>
            {supply !== null && circulating !== null && <Line label={tr('عرضهٔ در گردش', 'Circulating supply')}>{shortNumber((supply * circulating) / 100)}</Line>}
            {f?.metadataUrl !== undefined && (
              <Line label={tr('متادیتا', 'Metadata')} words>
                {f.metadataUrl === null ? tr('ثبت روی شبکه', 'Stored on-chain') : /^https:\/\//.test(f.metadataUrl) ? <a href={f.metadataUrl} target="_blank" rel="noopener noreferrer nofollow" className="hover:text-brand-300">{new URL(f.metadataUrl).hostname}</a> : f.metadataUrl.slice(0, 24)}
              </Line>
            )}
            {f?.codeHash && <Line label={tr('هش کد', 'Code hash')}>{copying('hash', f.codeHash, shortAddr(f.codeHash, 6, 4))}</Line>}
            {m?.createdAt && <Line label={tr('شروع بازار', 'Market opened')} words>{when(m.createdAt)}</Line>}
          </dl>
        </div>
        <div className="min-w-0">
          <h3 className={head}>{tr('بازار', 'Market')}</h3>
          <dl className={column}>
            {!t.native && <Line label={tr('هولدرها', 'Holders')}>{t.holders?.toLocaleString('en-US') ?? '—'}</Line>}
            {since && grown !== null && (
              <div className="py-2">
                <div className="flex items-baseline justify-between gap-3 text-sm">
                  <dt className="text-slate-500">{tr('هولدرها از {0}', 'Holders since {0}', new Date(since.day).toLocaleDateString(dateLocale(), { day: 'numeric', month: 'short', timeZone: 'UTC' }))}</dt>
                  <dd className="font-mono-num text-slate-100"><bdi dir="ltr">{grown > 0 ? '+' : ''}{grown.toLocaleString('en-US')}{since.holders > 0 && ` (${changeText((100 * grown) / since.holders)})`}</bdi></dd>
                </div>
                <Spark values={history.map((h) => h.holders)} />
              </div>
            )}
            {f && <Line label={tr('سهم ۱۰ هولدر بزرگ', 'Held by the top 10')}><Share pct={f.top10Pct} /></Line>}
            {f && f.adminPct !== null && <Line label={tr('سهم مالک', 'Held by the owner')}><Share pct={f.adminPct} /></Line>}
            <Line label={tr('استخرها', 'Pools')}>{t.pools.length}{dex && <span className="font-sans text-slate-400"> · {dex}</span>}</Line>
            {m?.liquidityUsd != null && m.marketCap && <Line label={tr('نقدینگی / ارزش بازار', 'Liquidity / market cap')}>{pctText((100 * m.liquidityUsd) / m.marketCap)}</Line>}
            {f?.lp && <Line label={tr('نقدینگی در کیف پول‌ها', 'Liquidity in wallets')}>{pctText(f.lp.wallets)}</Line>}
            {circulating !== null && <Line label={tr('ارزش بازار / FDV', 'Market cap / FDV')}>{pctText(circulating)}</Line>}
            {circulating !== null && <Line label={tr('در گردش', 'Circulating')}><Share pct={circulating} /></Line>}
            {f?.creator && <Line label={tr('کیف پول سازنده', 'Creator wallet')}>{wallet(f.creator)}{f.creator === f.admin && <span className="font-sans text-xs text-slate-500"> · {tr('مالک', 'Owner')}</span>}</Line>}
            {t.verified !== null && <Line label="Tonkeeper" words>{t.verified ? tr('تأییدشده', 'Verified') : tr('تأییدنشده', 'Unverified')}</Line>}
          </dl>
        </div>
      </div>
    </section>
  );
}

function Spark({ values }: { values: number[] }) {
  const [low, high] = [Math.min(...values), Math.max(...values)];
  const points = values.map((v, i) => `${(100 * i) / (values.length - 1)},${high === low ? 12 : 22 - (20 * (v - low)) / (high - low)}`).join(' ');
  return (
    <svg aria-hidden viewBox="0 0 100 24" preserveAspectRatio="none" className="mt-2 h-6 w-full">
      <polyline points={points} fill="none" stroke="currentColor" strokeWidth={1.5} vectorEffect="non-scaling-stroke" className="text-brand-400" />
    </svg>
  );
}

const when = (iso: string) => new Date(iso).toLocaleString(dateLocale(), { dateStyle: 'medium', timeStyle: 'short' });

function Numbers({ t }: { t: TonTokenPage }) {
  const m = t.market;
  return (
    <section className={`${CARD} p-3 max-lg:order-3 md:p-4`}>
      <h2 className="font-bold text-white">{tr('بازار', 'Market')}</h2>
      {m && (
        <dl className="mt-3 grid grid-cols-4 gap-1.5 text-center">
          {([['m5', tr('۵ دقیقه', '5m')], ['h1', tr('۱ ساعت', '1h')], ['h6', tr('۶ ساعت', '6h')], ['h24', tr('۲۴ ساعت', '24h')]] as const).map(([k, label]) => (
            <div key={k} className="min-w-0 rounded-lg bg-slate-900/70 px-1 py-2">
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
      </dl>
    </section>
  );
}

/* ---------- trades, holders, pools ---------- */

/** The time of a trade today, the day too for an older one. */
const tradeTime = (iso: string) => {
  const d = new Date(iso);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString(dateLocale(), { timeStyle: 'short' })
    : d.toLocaleString(dateLocale(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
};

const KINDS = () => ({ pool: tr('استخر', 'Pool'), burned: tr('سوزانده‌شده', 'Burned'), contract: tr('قرارداد', 'Contract'), wallet: '' });
const th = 'px-1.5 first:ps-3 last:pe-3 sm:px-4 sm:first:ps-4 sm:last:pe-4 py-2.5 font-medium first:text-start text-end';
const td = 'px-1.5 first:ps-3 last:pe-3 sm:px-4 sm:first:ps-4 sm:last:pe-4 py-2.5 max-sm:text-[13px] first:text-start text-end whitespace-nowrap';

function Lists({ t }: { t: TonTokenPage }) {
  const [tab, setTab] = useState<'trades' | 'holders' | 'pools'>('trades');
  const { data, failed } = useTokens<{ trades: TokenTrade[] }>(`/api/tokens/${t.address}/trades`);
  const trades = data?.trades;
  const empty = (text: string) => <p className="px-5 py-10 text-center text-sm text-slate-400">{text}</p>;
  const table = (head: string[], rows: React.ReactNode) => (
    <div className="max-h-[440px] overflow-auto">
      <table className="w-full text-sm">
        <thead className="sticky top-0 bg-[#0f1420] text-xs text-slate-400"><tr>{head.map((h) => <th key={h} className={th}>{h}</th>)}</tr></thead>
        <tbody className="font-mono-num text-slate-200">{rows}</tbody>
      </table>
    </div>
  );
  const row = 'border-t border-slate-800/70';
  return (
    <section className={`${CARD} min-w-0 overflow-hidden max-lg:order-4`}>
      <div className="flex gap-1 border-b border-slate-800 p-1.5 text-sm font-semibold">
        {([['trades', tr('معاملات', 'Trades')], ...(t.native ? [] : [['holders', tr('هولدرها', 'Holders')] as const]), ['pools', tr('استخرها', 'Pools')]] as const).map(([id, label]) => (
          <button key={id} type="button" aria-pressed={tab === id} onClick={() => setTab(id)} className={`cursor-pointer rounded-md px-3 py-1.5 ${tab === id ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'}`}>{label}</button>
        ))}
      </div>
      {tab === 'trades' && (
        trades?.length
          ? table([tr('زمان', 'Time'), tr('قیمت', 'Price'), tr('مقدار', 'Amount'), tr('ارزش', 'Value')], trades.map((x) => (
              <tr key={x.id} className={row}>
                <td className={td}><a href={`https://tonviewer.com/transaction/${x.tx}`} target="_blank" rel="noopener noreferrer" className="font-sans text-slate-400 hover:text-brand-300">{tradeTime(x.at)}</a></td>
                <td className={`${td} ${x.buy ? 'text-emerald-400' : 'text-rose-400'}`}><span className="font-sans text-xs">{x.buy ? tr('خرید', 'Buy') : tr('فروش', 'Sell')}</span> <bdi>{priceText(x.price)}</bdi></td>
                <td className={td}><bdi>{shortNumber(x.amount)}</bdi></td>
                <td className={td}><bdi>{x.usd !== null && x.usd < 0.01 ? '<$0.01' : shortUsd(x.usd)}</bdi></td>
              </tr>
            )))
          : empty(trades ? tr('هنوز معامله‌ای نیست', 'No trades yet') : failed !== null ? tr('معاملات بارگذاری نشد. کمی بعد دوباره امتحان می‌شود.', 'The trades could not be loaded. We will try again soon.') : tr('در حال بارگذاری…', 'Loading…'))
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
