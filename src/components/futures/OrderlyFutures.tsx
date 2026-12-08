import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { LocaleProvider, type LocaleCode } from '@orderly.network/i18n';
import { OrderlyAppProvider } from '@orderly.network/react-app';
import { BottomNavBarWidget, TradingPage } from '@orderly.network/trading';
import { useMediaQuery } from '@orderly.network/hooks';
import type { NetworkId } from '@orderly.network/types';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { CHART_BG, TRADINGVIEW_LIBRARY_PATH } from '../../lib/tradingview';
import { TradingViewAttribution } from '../spot/TradingViewAttribution';
import { HEADER_SLOT_ID } from '../TopBar';
import { FuturesLoading } from './FuturesLoading';
import { WagmiWalletConnector } from './WagmiWalletConnector';
import './orderly.css';

/**
 * Broker "paisa" is the Kabuli Paisa broker. Orderly accounts are keyed by
 * (wallet, broker), so with the same broker this page shows the same balance,
 * positions and orders as the Kabuli Paisa site, and fees go to the same broker.
 */
const BROKER_ID = (import.meta.env.VITE_ORDERLY_FUTURES_BROKER_ID || 'paisa').trim();
const BROKER_NAME = 'Sepex One';
const NETWORK_ID: NetworkId = import.meta.env.VITE_ORDERLY_NETWORK === 'testnet' ? 'testnet' : 'mainnet';

const SYMBOL_KEY = 'sepex_futures_symbol';
const DEFAULT_SYMBOL = 'PERP_BTC_USDC';

/** Chains the site's wallet config knows about; Orderly keeps only those it supports. */
const MAINNET_CHAINS = [42161, 8453, 10, 1, 56, 137, 43114].map((id) => ({ id }));

function readSymbol(): string {
  try {
    return localStorage.getItem(SYMBOL_KEY) || DEFAULT_SYMBOL;
  } catch {
    return DEFAULT_SYMBOL;
  }
}

function usePersianResource(locale: LocaleCode) {
  const [resource, setResource] = useState<Record<string, string> | undefined>();
  useEffect(() => {
    if (locale !== 'fa') {
      setResource(undefined);
      return;
    }
    let cancelled = false;
    import('@orderly.network/i18n/locales/fa.json').then((mod) => {
      if (!cancelled) setResource((mod.default ?? mod) as Record<string, string>);
    });
    return () => {
      cancelled = true;
    };
  }, [locale]);
  return resource;
}

export default function OrderlyFutures() {
  const { language, setAuthModalOpen } = useAuthBridge();
  const locale = (language === 'fa' ? 'fa' : 'en') as LocaleCode;
  const faResource = usePersianResource(locale);
  const [symbol, setSymbol] = useState(readSymbol);

  const onSymbolChange = useCallback((next: { symbol: string }) => {
    setSymbol(next.symbol);
    try {
      localStorage.setItem(SYMBOL_KEY, next.symbol);
    } catch {
      /* storage unavailable */
    }
  }, []);

  const openWalletModal = useCallback(() => setAuthModalOpen(true), [setAuthModalOpen]);

  // Wait for the Persian strings so the page does not flash English first.
  if (locale === 'fa' && !faResource) return <FuturesLoading />;

  return (
    <div className="sepex-futures overflow-x-auto" dir="ltr">
      <LocaleProvider locale={locale} resource={locale === 'fa' ? faResource : undefined}>
        <WagmiWalletConnector onRequestConnect={openWalletModal}>
          <OrderlyAppProvider
            brokerId={BROKER_ID}
            brokerName={BROKER_NAME}
            networkId={NETWORK_ID}
            chainFilter={{ mainnet: MAINNET_CHAINS }}
            appIcons={{ main: { img: '/sepex-icon.svg' }, secondary: { img: '/sepex-icon.svg' } }}
          >
            <TradingPage
              symbol={symbol}
              onSymbolChange={onSymbolChange}
              tradingViewConfig={{
                // licensed TradingView files from public/charting_library/ (never in git); the candles come
                // from Orderly's public API straight to the browser, not through our server
                library_path: TRADINGVIEW_LIBRARY_PATH,
                scriptSRC: `${TRADINGVIEW_LIBRARY_PATH}charting_library.js`,
                theme: 'dark',
                colorConfig: { chartBG: CHART_BG },
                customCssUrl: '/tradingview-theme.css',
                overrides: {
                  'paneProperties.background': CHART_BG,
                  'paneProperties.backgroundType': 'solid',
                },
                // Advanced Charts v33 ships no Persian translation, so the chart stays in English
                locale: 'en',
              }}
            />
            <TradingViewAttribution className="text-center" />
            <MobileAccountBar />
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

/** The header's slot for page controls, while it is shown (phones). */
function useHeaderSlot(active: boolean) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setSlot(active ? document.getElementById(HEADER_SLOT_ID) : null);
  }, [active]);
  return slot;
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
  const slot = useHeaderSlot(isPhone);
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
