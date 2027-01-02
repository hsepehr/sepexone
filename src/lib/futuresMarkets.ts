import { marketGroup, type MarketGroup } from '../components/futures/marketGroups.ts';

const API = 'https://api.orderly.org/v1/public';
const LOGOS = 'https://oss.orderly.network/static';

export interface FuturesMarket {
  symbol: string;
  ticker: string;
  /** company or product behind the ticker, when we know it */
  name?: string;
  logo: string;
  /** null for crypto */
  group: MarketGroup | null;
  /** listed by another team, not by the futures provider itself */
  community: boolean;
  /** the mark price: it follows the world market every second, while many markets here go hours without a trade */
  price: number;
  /** price 24 hours ago; 0 when there was no trade since */
  open: number;
  /** 24h change in percent, from `open` to `price` */
  change: number;
  /** 24h volume in USDC */
  volume: number;
}

/** Names of TradFi tickers (proper names, the same in every language). */
const NAMES: Record<string, string> = {
  XAU: 'Gold', XAG: 'Silver', COPPER: 'Copper', CL: 'WTI Crude Oil', BZ: 'Brent Oil', NATGAS: 'Natural Gas', SPX500: 'S&P 500', NAS100: 'Nasdaq 100',
  TSLA: 'Tesla', NVDA: 'NVIDIA', GOOGL: 'Alphabet', AAPL: 'Apple', AMZN: 'Amazon', MSFT: 'Microsoft', META: 'Meta', AMD: 'AMD', INTC: 'Intel', AVGO: 'Broadcom',
  MU: 'Micron', MRVL: 'Marvell', ORCL: 'Oracle', TSM: 'TSMC', DELL: 'Dell', WDC: 'Western Digital', GLW: 'Corning', LITE: 'Lumentum', AAOI: 'Applied Optoelectronics',
  COIN: 'Coinbase', CRCL: 'Circle', HOOD: 'Robinhood', MSTR: 'Strategy', PLTR: 'Palantir', NBIS: 'Nebius', CRWV: 'CoreWeave', CBRS: 'Cerebras', BABA: 'Alibaba',
  SAMSUNG: 'Samsung', SKHYNIX: 'SK Hynix', KIOXIA: 'Kioxia', UNITREE: 'Unitree', ANT: 'Anthropic',
  QQQ: 'Nasdaq 100 ETF', SPY: 'S&P 500 ETF', DRAM: 'Roundhill Memory ETF', TQQQ: '3x Nasdaq 100', SQQQ: '-3x Nasdaq 100', SOXL: '3x Semiconductors', SOXS: '-3x Semiconductors', KORU: '3x South Korea',
};

interface FuturesRow {
  symbol: string;
  mark_price: number;
  '24h_open': number;
  '24h_amount': number;
}

async function rows<T>(path: string): Promise<T[]> {
  const r = await fetch(`${API}/${path}`);
  const body = (await r.json()) as { success: boolean; data?: { rows?: T[] } };
  if (!r.ok || !body.success || !body.data?.rows) throw new Error('Futures markets could not be loaded');
  return body.data.rows;
}

const changeOf = (open: number, price: number) => (open > 0 && price > 0 ? (price / open - 1) * 100 : 0);

/** The list with newer mark prices; the same list when none of them moved. */
export function withMarks(list: FuturesMarket[], marks: ReadonlyMap<string, number>): FuturesMarket[] {
  let moved = false;
  const next = list.map((m) => {
    const price = marks.get(m.symbol);
    if (!price || price === m.price) return m;
    moved = true;
    return { ...m, price, change: changeOf(m.open, price) };
  });
  return moved ? next : list;
}

/** A price as people read it: 47,166.9 or 0.02829. */
export const marketPrice = (n: number) =>
  n >= 1000 ? n.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : n.toLocaleString('en-US', { maximumSignificantDigits: 5 });

/** Every futures market, most traded first. */
export async function futuresMarkets(): Promise<FuturesMarket[]> {
  const [all, tradfi] = await Promise.all([rows<FuturesRow>('futures'), rows<{ symbol: string; market_session: string }>('rwa/info')]);
  const sessions = new Map(tradfi.map((r) => [r.symbol, r.market_session]));
  return all
    .map((r): FuturesMarket => {
      const [, ticker, , team] = r.symbol.split('_'); // PERP_MSFT_USDC_mythos
      const group = marketGroup({ symbol: r.symbol, isRwa: sessions.has(r.symbol), market_session: sessions.get(r.symbol) });
      const open = r['24h_open'];
      return {
        symbol: r.symbol,
        ticker,
        name: group ? NAMES[ticker] : undefined,
        logo: team ? `${LOGOS}/broker_symbol_logo/${ticker}_${team}.png` : `${LOGOS}/symbol_logo/${ticker}.png`,
        group,
        community: !!team,
        price: r.mark_price,
        open,
        change: changeOf(open, r.mark_price),
        volume: r['24h_amount'],
      };
    })
    .sort((a, b) => b.volume - a.volume);
}

/** Markets up in 24 hours, the biggest rise first. */
export const gainers = <T extends { change: number | null }>(list: T[]) => list.filter((m) => m.change! > 0).sort((a, b) => b.change! - a.change!);
/** Markets down in 24 hours, the biggest fall first. */
export const losers = <T extends { change: number | null }>(list: T[]) => list.filter((m) => m.change! < 0).sort((a, b) => a.change! - b.change!);

/** Markets starred in Futures. The futures SDK keeps them in this browser and starts with ETH and BTC. */
export function favoriteSymbols(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem('orderly_markets') || 'null') as { favorites?: { name: string }[] } | null;
    if (saved?.favorites) return saved.favorites.map((f) => f.name);
  } catch {
    /* storage unavailable */
  }
  return ['PERP_ETH_USDC', 'PERP_BTC_USDC'];
}
