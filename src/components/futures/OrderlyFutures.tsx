import React, { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { defaultNS, i18n as sdkI18n, LocaleProvider, type LocaleCode } from '@orderly.network/i18n';
import { OrderlyAppProvider } from '@orderly.network/react-app';
import { BottomNavBarWidget, TradingPage } from '@orderly.network/trading';
import { useMediaQuery } from '@orderly.network/hooks';
import type { NetworkId, RouteOption } from '@orderly.network/types';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { CHART_BG, hookSdkCharts, TRADINGVIEW_LIBRARY_PATH } from '../../lib/tradingview';
import { onFuturesMarketPicked, readFuturesMarket, saveFuturesMarket, setFuturesPath, useFuturesPath } from '../../lib/futuresMarket';
import { ORDERLY_BROKER_ID } from '../../lib/orderlyPoints';
import { TradingViewAttribution } from '../spot/TradingViewAttribution';
import { HEADER_SLOT_ID } from '../TopBar';
import { chartTypePlugin } from './FuturesChartType';
import { dayStatsPlugin } from './FuturesDayStats';
import { fastOrderPlugin } from './FuturesFastOrder';
import { FuturesLoading } from './FuturesLoading';
import { FuturesTabs } from './FuturesTabs';
import { FuturesTransferHost, futuresTransferPlugin } from './FuturesTransfer';
import { parseFuturesPath, PATHS } from './futuresPaths';
import { marketTabs } from './marketTabs';
import { useHeaderSlot } from './useHeaderSlot';
import { WagmiWalletConnector } from './WagmiWalletConnector';
import { textDir, tr, type Language } from '../../i18n';
import './orderly.css';

/**
 * Broker "paisa" is the Kabuli Paisa broker. Orderly accounts are keyed by
 * (wallet, broker), so with the same broker this page shows the same balance,
 * positions and orders as the Kabuli Paisa site, and fees go to the same broker.
 */
const BROKER_ID = ORDERLY_BROKER_ID;
const BROKER_NAME = 'Sepex';
const NETWORK_ID: NetworkId = import.meta.env.VITE_ORDERLY_NETWORK === 'testnet' ? 'testnet' : 'mainnet';

/** Chains the site's wallet config knows about; Orderly keeps only those it supports. */
const MAINNET_CHAINS = [42161, 8453, 10, 1, 56, 137, 43114].map((id) => ({ id }));

/**
 * The SDK's own texts that name the protocol. Sepex is its own exchange, so these say nothing about
 * the provider (other texts are kept as the SDK ships them).
 */
const brandTexts = (): Record<string, string> => ({
  'markets.symbolInfoBar.24hVolume.tooltip': tr('کل حجم معاملات ۲۴ ساعته.', '24 hour total trading volume.'),
  'orderEntry.permissionlessNotice.content2': tr('توسط Sepex ساخته، بازبینی یا تأیید نشده است. چنین مارکت‌هایی ممکن است نقدینگی کم، نوسان بالا، اطلاعات ناقص یا ریسک لیکوییدیشن بالاتر داشته باشند.', 'It is not created, reviewed, or endorsed by Sepex. Such markets may involve low liquidity, high volatility, incomplete information, or increased liquidation risk.'),
  'tradingRewards.otherOrderlyDex': tr('DEX دیگر', 'Other DEX'),
  'tradingView.noScriptSrc.2': tr('۲. لطفاً بعداً دوباره تلاش کنید.', '2. Please try again later.'),
  'affiliate.referralLink.earn.tooltip': tr('کارمزد خالص {{brokerName}} پس از کسر کارمزد شبکه', "{{brokerName}}'s net fee after deducting the network fee"),
  // the broker sets the real rates, so no fixed percentages
  'affiliate.page.subTitle': tr('کد رفرال خود را با دوستان به اشتراک بگذارید و از معاملات آن‌ها کمیسیون بگیرید.', 'Share your referral code with friends and earn commission from their trades.'),
  'affiliate.asAffiliate.description': tr('از معاملات دوستان خود کمیسیون بگیرید.', 'Earn commission from your friends’ trades.'),
  'affiliate.upTo': '',
  'vaults.card.orderly.title': 'OmniVault',
});

/** Persian texts of the SDK that are unclear here, or too long for their column on phones. */
const PERSIAN_TEXTS: Record<string, string> = {
  'affiliate.asAffiliate.affilates': 'رفرال',
  'common.affiliate': 'رفرال',
  'markets.column.OI': 'OI',
};

/** The page languages the SDK has texts for; the others (Pashto, Urdu) use its English ones. */
const SDK_LOCALES: Partial<Record<Language, () => Promise<{ default?: unknown }>>> = {
  en: () => import('@orderly.network/i18n/locales/en.json'),
  fa: () => import('@orderly.network/i18n/locales/fa.json'),
  ar: () => import('@orderly.network/i18n/locales/ar.json'),
  tr: () => import('@orderly.network/i18n/locales/tr.json'),
  ru: () => import('@orderly.network/i18n/locales/ru.json'),
  fr: () => import('@orderly.network/i18n/locales/fr.json'),
  es: () => import('@orderly.network/i18n/locales/es.json'),
  id: () => import('@orderly.network/i18n/locales/id.json'),
};

/** The SDK's strings for the page language, with the provider's name taken out. */
function useLocaleResource(locale: LocaleCode) {
  const [resource, setResource] = useState<{ locale: LocaleCode; texts: Record<string, string> } | undefined>();
  useEffect(() => {
    let cancelled = false;
    SDK_LOCALES[locale as Language]!().then((mod) => {
      if (cancelled) return;
      const base = (mod.default ?? mod) as Record<string, string>;
      const texts: Record<string, string> = { ...base, ...brandTexts(), ...(locale === 'fa' ? PERSIAN_TEXTS : {}) };
      // anything a newer SDK adds: never show the provider's name
      for (const [k, v] of Object.entries(texts)) {
        if (typeof v === 'string' && /orderly/i.test(v)) {
          texts[k] = (locale === 'en' || locale === 'fa' ? v.replace(/\s*(on|in|on the|in the)?\s*Orderly Network/gi, '') : v).replace(/Orderly( Network)?/gi, 'Sepex');
        }
      }
      // Switch the SDK before it renders: on mount it goes back to the browser's language if that differs.
      sdkI18n.addResourceBundle(locale, defaultNS, texts, true, true);
      return sdkI18n.changeLanguage(locale).then(() => {
        if (!cancelled) setResource({ locale, texts });
      });
    });
    return () => {
      cancelled = true;
    };
  }, [locale]);
  return resource?.locale === locale ? resource.texts : undefined;
}

/**
 * Chart settings. Kept outside the component: the SDK rebuilds the whole chart whenever this object
 * (or anything in it) is a new one, and the page re-renders every few seconds.
 */
const TRADING_VIEW_CONFIG = {
  // licensed TradingView files from public/charting_library/ (never in git); the candles come from the
  // futures API straight to the browser, not through our server
  library_path: TRADINGVIEW_LIBRARY_PATH,
  scriptSRC: `${TRADINGVIEW_LIBRARY_PATH}charting_library.js`,
  theme: 'dark' as const,
  colorConfig: { chartBG: CHART_BG },
  customCssUrl: '/tradingview-theme.css',
  overrides: {
    'paneProperties.background': CHART_BG,
    'paneProperties.backgroundType': 'solid',
    // the legend shows "PERP_BTC_USDC · 15" without the data provider's name
    'mainSeriesProperties.statusViewStyle.showExchange': false,
  },
  // Advanced Charts v33 ships no Persian translation, so the chart stays in English
  locale: 'en' as const,
};
/**
 * A chart the visitor saved before keeps its old legend setting (which beats the overrides above), so
 * turn the provider's name off in saved charts too.
 */
function hideExchangeInSavedCharts() {
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith('orderly_tradingview_')) continue;
      const v = localStorage.getItem(key);
      if (v?.includes('"showExchange":true')) localStorage.setItem(key, v.replaceAll('"showExchange":true', '"showExchange":false'));
    }
  } catch {
    /* storage unavailable */
  }
}
hideExchangeInSavedCharts();
hookSdkCharts();

const CHAIN_FILTER = { mainnet: MAINNET_CHAINS };
const APP_ICONS = { main: { img: '/sepex-icon.svg' }, secondary: { img: '/sepex-icon.svg' } };
/** No announcements from the provider; market lists with our TradFi groups. */
const widgetConfigs = () => ({ announcement: { excludeOfficial: true }, marketTabs: (...args: Parameters<typeof marketTabs>) => marketTabs(...args) });
/** Prediction markets are still "coming soon" in the site menu. */
const FEATURES = { prediction: false };
const PLUGINS = [dayStatsPlugin, chartTypePlugin, futuresTransferPlugin, fastOrderPlugin];

// Portfolio, Markets and referral load when one of them is opened first.
const FuturesPages = lazy(() => import('./FuturesPages'));

export default function OrderlyFutures() {
  const { language, setAuthModalOpen } = useAuthBridge();
  const locale = (SDK_LOCALES[language] ? language : 'en') as LocaleCode;
  const resource = useLocaleResource(locale);
  // a new object per language, so the SDK asks for the tab names again (Pashto and Urdu are both English to it)
  const widgets = useMemo(widgetConfigs, [language]);
  const [symbol, setSymbol] = useState(readFuturesMarket);

  const onSymbolChange = useCallback((next: { symbol: string }) => {
    setSymbol(next.symbol);
    saveFuturesMarket(next.symbol);
  }, []);

  const path = useFuturesPath();
  // The SDK asks for pages by the addresses its own sites use; here they are views inside Futures.
  const navigate = useCallback(
    (href: string) => {
      const next = parseFuturesPath(href);
      if (!next) return;
      if (next.symbol) onSymbolChange({ symbol: next.symbol });
      setFuturesPath(next.path);
    },
    [onSymbolChange],
  );
  // a market picked in the site's Trade menu
  useEffect(() => onFuturesMarketPicked((next) => navigate(`${PATHS.trade}/${next}`)), [navigate]);
  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [path]);
  const onRouteChange = useCallback((option: RouteOption) => navigate(option.href), [navigate]);

  const openWalletModal = useCallback(() => setAuthModalOpen(true), [setAuthModalOpen]);

  // The SDK sets the direction of the whole page for its own languages; keep ours (Pashto and Urdu are not among them).
  useEffect(() => {
    const keep = () => {
      document.documentElement.dir = textDir();
    };
    keep();
    sdkI18n.on('languageChanged', keep);
    return () => sdkI18n.off('languageChanged', keep);
  }, [language, resource]);

  // Wait for the strings so the page does not flash other texts first.
  if (!resource) return <FuturesLoading />;

  return (
    <div className="sepex-futures overflow-x-auto" dir="ltr">
      <LocaleProvider locale={locale} resource={resource}>
        <WagmiWalletConnector onRequestConnect={openWalletModal}>
          <OrderlyAppProvider
            brokerId={BROKER_ID}
            brokerName={BROKER_NAME}
            networkId={NETWORK_ID}
            chainFilter={CHAIN_FILTER}
            appIcons={APP_ICONS}
            widgetConfigs={widgets}
            features={FEATURES}
            plugins={PLUGINS}
            onRouteChange={onRouteChange}
          >
            <FuturesTabs path={path} onNavigate={navigate} />
            {path === PATHS.trade ? (
              <>
                <TradingPage
                  symbol={symbol}
                  onSymbolChange={onSymbolChange}
                  tradingViewConfig={TRADING_VIEW_CONFIG}
                />
                <TradingViewAttribution className="text-center" />
              </>
            ) : (
              // the SDK mirrors these pages for right-to-left languages; Trade stays left-to-right
              <div dir={sdkI18n.dir(locale)}>
                <Suspense fallback={<FuturesLoading />}>
                  <FuturesPages path={path} symbol={symbol} onNavigate={navigate} />
                </Suspense>
              </div>
            )}
            <MobileAccountBar />
            <FuturesTransferHost />
          </OrderlyAppProvider>
        </WagmiWalletConnector>
      </LocaleProvider>
    </div>
  );
}

/** Height of the site's own fixed mobile tab bar (0 when it is hidden, from 768px up). */
function useSiteNavHeight() {
  const [height, setHeight] = useState(0);
  useEffect(() => {
    const nav = document.querySelector<HTMLElement>('[data-mobile-nav]');
    if (!nav) return;
    // offsetParent is always null for fixed elements, so check display instead.
    const update = () => setHeight(getComputedStyle(nav).display === 'none' ? 0 : nav.offsetHeight);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(nav);
    window.addEventListener('resize', update);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', update);
    };
  }, []);
  return height;
}

/**
 * On phones and tablets the SDK leaves the account bar to the host page (Orderly's own
 * sites put it in their layout). It holds Connect wallet / Create account / Enable
 * trading, the scan button and the chain switch, so without it nobody can start trading
 * on mobile. On phones it sits in the site header next to the logo, as on Orderly's own
 * sites; on tablets (the site header has its full menu there) it stays at the bottom.
 */
function MobileAccountBar() {
  const isMobile = useMediaQuery('(max-width: 1023.98px)');
  const isPhone = useMediaQuery('(max-width: 767.98px)');
  const navHeight = useSiteNavHeight();
  const slot = useHeaderSlot(HEADER_SLOT_ID, isPhone);
  if (!isMobile) return null;
  if (isPhone) {
    return slot
      ? createPortal(
          <div className="sepex-header-orderly">
            <BottomNavBarWidget />
          </div>,
          slot,
        )
      : null;
  }
  return (
    <>
      <div aria-hidden style={{ height: 64 }} />
      <div className="fixed inset-x-0 z-30" style={{ bottom: navHeight }}>
        <BottomNavBarWidget />
      </div>
    </>
  );
}
