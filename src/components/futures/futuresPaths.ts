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

export type FuturesTab = 'trade' | 'portfolio' | 'markets';
export const tabOf = (path: string): FuturesTab => (path === PATHS.trade ? 'trade' : path === PATHS.markets ? 'markets' : 'portfolio');

/** "/perp/PERP_ETH_USDC", "/rewards/affiliate?tab=trader"… -> the view (and market) to show; null when we have no such page. */
export function parseFuturesPath(href: string): { path: string; symbol?: string } | null {
  const [path] = href.split('?');
  if (KNOWN.has(path)) return { path };
  const market = /^\/perp\/(PERP_[A-Za-z0-9_]+)$/.exec(path);
  return market ? { path: PATHS.trade, symbol: market[1] } : null;
}
