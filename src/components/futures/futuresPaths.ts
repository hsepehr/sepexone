/** Views inside Futures, named by the addresses the Orderly SDK asks for. */
export const PATHS = {
  trade: '/perp',
  markets: '/markets',
  portfolio: '/portfolio',
  assets: '/portfolio/assets',
  positions: '/portfolio/positions',
  orders: '/portfolio/orders',
  history: '/portfolio/history',
  feeTier: '/portfolio/feeTier',
  apiKey: '/portfolio/apiKey',
  setting: '/portfolio/setting',
  affiliate: '/rewards/affiliate',
} as const;

const KNOWN = new Set<string>(Object.values(PATHS));

export type FuturesTab = 'trade' | 'portfolio' | 'markets' | 'affiliate';
/** The referral is in the Earn menu; on phones the tabs inside Futures count it as Portfolio, where it also is a card. */
export function tabOf(path: string, isMobile: boolean): FuturesTab {
  if (path === PATHS.trade) return 'trade';
  if (path === PATHS.markets) return 'markets';
  return path === PATHS.affiliate && !isMobile ? 'affiliate' : 'portfolio';
}

/** "/perp/PERP_ETH_USDC", "/rewards/affiliate?tab=trader"… -> the view (and market) to show; null when we have no such page. */
export function parseFuturesPath(href: string): { path: string; symbol?: string } | null {
  const [path] = href.split('?');
  if (KNOWN.has(path)) return { path };
  const market = /^\/perp\/(PERP_[A-Za-z0-9_]+)$/.exec(path);
  return market ? { path: PATHS.trade, symbol: market[1] } : null;
}
