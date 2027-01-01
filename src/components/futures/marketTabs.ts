import type { CustomMarketTab, MarketCategoryConfig } from '@orderly.network/hooks';
import { tr } from '../../i18n';
import { marketGroup, type Market, type MarketGroup } from './marketGroups';

/** Market lists of Futures: after the SDK's TradFi tab, one tab for each group that has markets. */
export const marketTabs: MarketCategoryConfig = (original) => {
  const names: [MarketGroup, string][] = [
    ['stocks', tr('سهام', 'Stocks')],
    ['metals', tr('فلزات', 'Metals')],
    ['indices', tr('شاخص‌ها', 'Indices')],
    ['commodities', tr('کالاها', 'Commodities')],
    ['etfs', tr('صندوق‌های ETF', 'ETFs')],
    ['forex', tr('فارکس', 'Forex')],
  ];
  const groups = names.map(
    ([id, name]): CustomMarketTab => ({
      id: `sepex-${id}`,
      name,
      match: (market: Market) => marketGroup(market) === id,
      // the list given here does not say which markets are TradFi; only those have trading hours
      isVisible: (list, { rwaSymbolsInfo }) =>
        list.some(({ symbol }) => {
          const market_session = rwaSymbolsInfo?.[symbol]?.('market_session');
          return !!market_session && marketGroup({ symbol, isRwa: true, market_session }) === id;
        }),
    }),
  );
  return original.flatMap((tab) => ('type' in tab && tab.type === 'rwa' ? [tab, ...groups] : [tab]));
};
