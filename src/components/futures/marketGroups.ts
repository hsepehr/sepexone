export type MarketGroup = 'stocks' | 'metals' | 'indices' | 'commodities' | 'etfs' | 'forex';

/**
 * The provider only says at which hours a TradFi market trades (`market_session`), not what it is, so what is
 * not a stock is named here by its ticker. Names that are not listed yet are there for when they are.
 */
const TICKERS: Record<Exclude<MarketGroup, 'stocks' | 'forex'>, string[]> = {
  metals: ['XAU', 'XAG', 'XPT', 'XPD', 'COPPER'],
  indices: ['SPX500', 'NAS100', 'US30', 'US2000', 'JP225', 'HK50', 'GER40', 'UK100', 'KOSPI200'],
  commodities: ['CL', 'BZ', 'NATGAS', 'WHEAT', 'CORN'],
  etfs: ['QQQ', 'SPY', 'TQQQ', 'SQQQ', 'SOXL', 'SOXS', 'KORU', 'EWY', 'DRAM', 'MVLL', 'MUU', 'SNXX'],
};
const GROUP_OF = new Map(Object.entries(TICKERS).flatMap(([group, tickers]) => tickers.map((t) => [t, group as MarketGroup] as const)));

export interface Market {
  symbol: string;
  isRwa?: boolean;
  market_session?: string;
}

/** The TradFi group of a market; null for crypto (also when a coin has the ticker of a stock or metal). */
export function marketGroup(market: Market): MarketGroup | null {
  if (!market.isRwa) return null;
  const group = GROUP_OF.get(market.symbol.split('_')[1]); // PERP_XAU_USDC, PERP_COPPER_USDC_mythos
  if (group) return group;
  return market.market_session === 'FX' ? 'forex' : 'stocks';
}
