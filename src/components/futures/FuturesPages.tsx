import React, { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, ClipboardList, Gift, Layers } from 'lucide-react';
import { useAccount } from '@orderly.network/hooks';
import { useTranslation } from '@orderly.network/i18n';
import { MarketsHomePage } from '@orderly.network/markets';
import {
  APIManagerModule,
  AssetsModule,
  FeeTierModule,
  HistoryModule,
  OrdersModule,
  OverviewModule,
  PortfolioLayoutWidget,
  PositionsModule,
  SettingModule,
  usePortfolioLayoutScript,
} from '@orderly.network/portfolio';
import { AccountStatusEnum, OrderStatus, type RouterAdapter } from '@orderly.network/types';
import { TabPanel, Tabs, useScreen } from '@orderly.network/ui';
import { MobileOrderListWidget, TabType } from '@orderly.network/ui-orders';
import { MobilePositionHistoryWidget, MobilePositionsWidget } from '@orderly.network/ui-positions';
import { ScaffoldContext, SideBar, type SideMenuItem } from '@orderly.network/ui-scaffold';
import { tr } from '../../i18n';
import { FuturesReferral } from './FuturesReferral';
import { PATHS } from './futuresPaths';

const EXCHANGE = { exchangesName: 'Sepex', exchangesIconSrc: '/sepex-icon.svg' };
const NO_MENU = { mainMenus: [] };

interface PagesProps {
  path: string;
  symbol: string;
  onNavigate: (path: string) => void;
}

/** Every view of Futures other than Trade. The SDK draws the pages; the site gives them their navigation. */
export default function FuturesPages({ path, symbol, onNavigate }: PagesProps) {
  const { isMobile } = useScreen();
  const router = useMemo<RouterAdapter>(() => ({ onRouteChange: (o) => onNavigate(o.href), currentPath: path }), [onNavigate, path]);
  const scaffold = useMemo(
    () => ({ routerAdapter: router }) as React.ContextType<typeof ScaffoldContext>,
    [router],
  );
  const openMarket = (market: { symbol: string }) => onNavigate(`${PATHS.trade}/${market.symbol}`);

  let page: React.ReactNode;
  if (path === PATHS.markets) page = <MarketsHomePage symbol={symbol} onSymbolChange={openMarket} comparisonProps={EXCHANGE} />;
  else if (isMobile) page = <MobilePortfolio path={path} router={router} onNavigate={onNavigate} openMarket={openMarket} />;
  else page = <DesktopPortfolio path={path} onNavigate={onNavigate} openMarket={openMarket} />;

  return (
    <ScaffoldContext.Provider value={scaffold}>
      <div className="sepex-futures-page oui-font-semibold oui-text-base-contrast pb-24 md:pb-20 lg:pb-6">{page}</div>
    </ScaffoldContext.Provider>
  );
}

type OpenMarket = (market: { symbol: string }) => void;

/** The pages that are the same on phones and desktop. */
function SharedPage({ path }: { path: string }) {
  switch (path) {
    case PATHS.assets:
      return <AssetsModule.AssetsPage />;
    case PATHS.history:
      return <HistoryModule.HistoryPage />;
    case PATHS.feeTier:
      return <FeeTierModule.FeeTierPage />;
    case PATHS.apiKey:
      return <APIManagerModule.APIManagerPage />;
    case PATHS.setting:
      return (
        <div className="sepex-setting">
          <SettingModule.SettingPage />
        </div>
      );
    case PATHS.affiliate:
      return <FuturesReferral />;
    default:
      return null;
  }
}

/** The SDK's portfolio menu plus the referral page, which its own sites keep under Rewards. */
function useMenu(path: string): SideMenuItem[] {
  const { items } = usePortfolioLayoutScript({ current: path });
  return [...items, { name: tr('رفرال', 'Referral'), href: PATHS.affiliate, icon: <Gift size={18} /> }];
}

function DesktopPortfolio({ path, onNavigate, openMarket }: { path: string; onNavigate: (p: string) => void; openMarket: OpenMarket }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(true);
  const items = useMenu(path);
  return (
    <div className="flex items-start gap-3 p-3">
      <aside className={`shrink-0 rounded-xl border border-slate-800 oui-bg-base-9 p-4 ${open ? 'w-[200px]' : ''}`}>
        <SideBar
          title={t('common.portfolio')}
          items={items}
          current={path}
          open={open}
          onOpenChange={setOpen}
          onItemSelect={(item) => item.href && onNavigate(item.href)}
        />
      </aside>
      <div className="min-w-0 flex-1">
        {path === PATHS.portfolio ? (
          <OverviewModule.OverviewPage />
        ) : path === PATHS.positions ? (
          <Panel>
            <PositionsModule.PositionsPage onSymbolChange={openMarket} />
          </Panel>
        ) : path === PATHS.orders ? (
          <Panel>
            <OrdersModule.OrdersPage onSymbolChange={openMarket} />
          </Panel>
        ) : (
          <SharedPage path={path} />
        )}
      </div>
    </div>
  );
}

/** The SDK's tables fill the height of their box. */
const Panel = ({ children }: { children: React.ReactNode }) => <div className="h-[calc(100vh-150px)] min-h-[480px] rounded-xl oui-bg-base-9 p-5">{children}</div>;

function MobilePortfolio({
  path,
  router,
  onNavigate,
  openMarket,
}: {
  path: string;
  router: RouterAdapter;
  onNavigate: (p: string) => void;
  openMarket: OpenMarket;
}) {
  const items = useMenu(path);
  if (path === PATHS.portfolio) {
    return (
      <>
        {/* the layout only passes the navigation to the page: its own header and tab bar are hidden in orderly.css */}
        <PortfolioLayoutWidget routerAdapter={router} mainNavProps={NO_MENU} bottomNavProps={NO_MENU}>
          <OverviewModule.OverviewPage hideTraderCard />
        </PortfolioLayoutWidget>
        <div className="space-y-3 px-3">
          <LinkRow icon={Layers} label={items.find((i) => i.href === PATHS.positions)?.name} onClick={() => onNavigate(PATHS.positions)} />
          <LinkRow icon={ClipboardList} label={items.find((i) => i.href === PATHS.orders)?.name} onClick={() => onNavigate(PATHS.orders)} />
        </div>
      </>
    );
  }
  return (
    <>
      <div className="relative flex h-11 items-center justify-center px-12">
        <button
          type="button"
          aria-label={tr('برگشت', 'Back')}
          onClick={() => onNavigate(PATHS.portfolio)}
          className="absolute start-1 grid h-11 w-11 cursor-pointer place-items-center text-slate-400"
        >
          <ChevronLeft className="h-5 w-5 rtl:rotate-180" />
        </button>
        <h2 className="truncate text-base font-bold text-white">{items.find((i) => i.href === path)?.name}</h2>
      </div>
      <div className={path === PATHS.affiliate ? '' : 'px-3'}>
        {path === PATHS.positions ? (
          <MobilePositions openMarket={openMarket} />
        ) : path === PATHS.orders ? (
          <MobileOrders openMarket={openMarket} />
        ) : (
          <SharedPage path={path} />
        )}
      </div>
    </>
  );
}

function LinkRow({ icon: Icon, label, onClick }: { icon: React.ComponentType<{ className?: string }>; label?: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="flex w-full cursor-pointer items-center gap-2 rounded-xl oui-bg-base-9 p-4 text-base font-semibold text-slate-200">
      <Icon className="h-[18px] w-[18px]" />
      <span className="flex-1 text-start">{label}</span>
      <ChevronRight className="h-[18px] w-[18px] text-slate-500 rtl:rotate-180" />
    </button>
  );
}

const TAB_LIST = { tabsList: 'oui-bg-base-9 oui-rounded-t-xl oui-p-2 oui-overflow-x-scroll oui-hide-scrollbar' };
const CELL = 'oui-p-2 oui-bg-base-9 oui-rounded-xl';

/** The SDK's own positions and orders pages are desktop tables; on phones use the cards of its trading page. */
function MobilePositions({ openMarket }: { openMarket: OpenMarket }) {
  const { t } = useTranslation();
  const [tab, setTab] = useState('open');
  return (
    <Tabs value={tab} onValueChange={setTab} size="lg" classNames={TAB_LIST}>
      <TabPanel title={t('common.positions')} value="open">
        <MobilePositionsWidget onSymbolChange={openMarket} />
      </TabPanel>
      <TabPanel title={t('positions.positionHistory')} value="history">
        <MobilePositionHistoryWidget productType="PERP" onSymbolChange={openMarket} classNames={{ cell: CELL }} />
      </TabPanel>
    </Tabs>
  );
}

function MobileOrders({ openMarket }: { openMarket: OpenMarket }) {
  const { t } = useTranslation();
  const { state } = useAccount();
  const [tab, setTab] = useState<string>(TabType.pending);
  const tabs = [
    { type: TabType.pending, title: t('orders.status.pending'), status: OrderStatus.INCOMPLETE },
    { type: TabType.tp_sl, title: t('common.tpsl'), status: OrderStatus.INCOMPLETE },
    { type: TabType.orderHistory, title: t('orders.orderHistory'), status: undefined },
  ];
  return (
    <Tabs value={tab} onValueChange={setTab} size="lg" classNames={TAB_LIST}>
      {tabs.map(({ type, title, status }) => (
        <TabPanel key={type} title={title} value={type}>
          <MobileOrderListWidget
            key={state.accountId}
            type={type}
            ordersStatus={status}
            productType="PERP"
            onSymbolChange={openMarket}
            showFilter={type === TabType.orderHistory && state.status >= AccountStatusEnum.EnableTrading}
            classNames={{ root: 'oui-w-full oui-hide-scrollbar oui-overflow-y-hidden', content: '!oui-space-y-1', cell: CELL }}
          />
        </TabPanel>
      ))}
    </Tabs>
  );
}
