import React, { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { AdminConsole } from './components/admin/AdminConsole';
import { ErrorBoundary } from './components/ErrorBoundary';
import { PoolsView } from './components/PoolsView';
import { PortfolioView } from './components/PortfolioView';
import { StatusBar } from './components/StatusBar';
import { StakingView } from './components/StakingView';
import { CharityView } from './components/charity/CharityView';
import { GiftsView } from './components/gifts/GiftsView';
import { PointsView } from './components/points/PointsView';
import { SpotView } from './components/SpotView';
import { SwapView } from './components/SwapView';
import { TokensView } from './components/tokens/TokensView';
import { TopBar } from './components/TopBar';
import { AccountSheet } from './components/account/AccountSheet';
import { ProfileView } from './components/ProfileView';
import { AuthBridgeProvider, useAuthBridge } from './context/AuthBridgeContext';
import { Web3Provider } from './providers/Web3Provider';
import { FuturesLoading } from './components/futures/FuturesLoading';
import type { NavSection } from './types/exchange';
import { SecondFactorDialog } from './components/security/SecondFactor';
import { KycNotice } from './components/kyc/KycNotice';
import { ReceivedTransfersNotice } from './components/ReceivedTransfersNotice';
import { TelegramBrowserNotice } from './components/TelegramBrowserNotice';
import { PATHS } from './components/futures/futuresPaths';
import { pickFuturesMarket, setFuturesPath } from './lib/futuresMarket';
import { onFuturesTransfer } from './lib/futuresTransfer';
import { useMediaQuery } from './hooks/useMediaQuery';
import { captureFuturesReferral } from './lib/futuresReferral';
import { captureGiftCode } from './lib/gifts';
import { isTelegramMiniApp } from './lib/telegram';

const SECTIONS: NavSection[] = ['swap', 'tokens', 'spot', 'futures', 'pools', 'staking', 'points', 'gifts', 'charity', 'portfolio', 'profile', 'admin'];
/** Set while someone is signed in, so a reload can open Wallet before sign-in is restored. */
const MEMBER_HINT_KEY = 'sepex_member';
function memberHint(): boolean {
  try {
    return localStorage.getItem(MEMBER_HINT_KEY) === '1';
  } catch {
    return false;
  }
}

/** ?section=futures opens that page (used when the Telegram Mini App sends people to the browser). */
function sectionFromUrl(): NavSection | null {
  try {
    const s = new URLSearchParams(window.location.search).get('section') as NavSection | null;
    if (s && SECTIONS.includes(s)) return s;
  } catch {
    /* no URL */
  }
  return null;
}

/** The page this visit was sent to: an invite link opens Futures, a gift link opens Leema Gift. */
const LINKED_SECTION: NavSection | null = captureGiftCode() ? 'gifts' : captureFuturesReferral() ? 'futures' : sectionFromUrl();

/** Home page: Wallet for signed-in people (balances first), Swap for visitors. */
const homeFor = (member: boolean): NavSection => (member ? 'portfolio' : 'swap');

// The Orderly SDK is large, so it loads only when the Futures tab is opened.
const OrderlyFutures = lazy(() => import('./components/futures/OrderlyFutures'));

function ExchangeShell() {
  const { authReady, accountKind, language } = useAuthBridge();
  const member = accountKind === 'member';
  // read again here: main.tsx turns a Mini App link into an address after this file has loaded
  const [linked] = useState(() => LINKED_SECTION || sectionFromUrl());
  const [activeSection, setActive] = useState<NavSection>(() => linked || homeFor(memberHint()));
  // Until the person picks a page, the start page follows sign-in: signing in opens Wallet,
  // signing out (or a stale hint) goes back to Swap.
  const pickedRef = useRef(Boolean(linked));
  const setActiveSection = (s: NavSection) => {
    pickedRef.current = true;
    if (s !== 'futures') setFuturesPath(PATHS.trade); // Futures opens on its trading page again
    setActive(s);
  };

  // "Futures to Sepex" is signed inside Futures, so asking for it anywhere opens that page
  useEffect(
    () =>
      onFuturesTransfer(() => {
        pickedRef.current = true;
        setActive('futures');
      }),
    [],
  );

  // phones and tablets have their own bars at the bottom
  const isDesktop = useMediaQuery('(min-width: 1024px)');
  const statusPage = isDesktop && (activeSection === 'spot' || activeSection === 'futures') ? activeSection : null;

  useEffect(() => {
    if (!authReady) return;
    try {
      if (member) localStorage.setItem(MEMBER_HINT_KEY, '1');
      else localStorage.removeItem(MEMBER_HINT_KEY);
    } catch {
      /* storage blocked */
    }
    if (member) {
      // a fresh sign-in from the start page lands on Wallet
      if (!pickedRef.current) setActive('portfolio');
    } else if (!pickedRef.current) {
      setActive('swap');
    }
  }, [authReady, member]);

  return (
    <div className="min-h-screen overflow-x-clip bg-[#0B0F19] text-slate-100 flex flex-col">
      <TopBar activeSection={activeSection} onSelectSection={setActiveSection} />

      <main className={`flex-1 ${statusPage ? 'pb-8' : ''}`}>
        <ReceivedTransfersNotice onOpenWallet={() => setActiveSection('portfolio')} />
        {activeSection !== 'profile' && <KycNotice onOpen={() => setActiveSection('profile')} />}
        {activeSection === 'swap' && <SwapView />}
        {activeSection === 'tokens' && <TokensView onNavigate={setActiveSection} />}
        {activeSection === 'spot' && <SpotView />}
        {activeSection === 'futures' && isTelegramMiniApp() && <TelegramBrowserNotice section="futures" />}
        {activeSection === 'futures' && (
          <Suspense fallback={<FuturesLoading />}>
            <OrderlyFutures />
          </Suspense>
        )}
        {activeSection === 'pools' && <PoolsView onNavigate={setActiveSection} />}
        {activeSection === 'staking' && <StakingView onDeposit={() => setActiveSection('portfolio')} />}
        {activeSection === 'points' && <PointsView onNavigate={setActiveSection} />}
        {activeSection === 'gifts' && <GiftsView onNavigate={setActiveSection} />}
        {activeSection === 'charity' && <CharityView onNavigate={setActiveSection} />}
        {activeSection === 'portfolio' && <PortfolioView />}
        {activeSection === 'profile' && <ProfileView onNavigate={setActiveSection} />}
        {activeSection === 'admin' && (
          // the admin panel is written in Persian and English only
          <div dir={language === 'fa' ? 'rtl' : 'ltr'}>
            <AdminConsole />
          </div>
        )}
      </main>
      {statusPage && (
        <StatusBar
          page={statusPage}
          onPickMarket={(symbol) => {
            pickFuturesMarket(symbol);
            setActiveSection('futures');
          }}
        />
      )}

      <SecondFactorDialog language={language} />
      <AccountSheet onOpenProfile={() => setActiveSection('profile')} />
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <Web3Provider>
        <AuthBridgeProvider>
          <ExchangeShell />
        </AuthBridgeProvider>
      </Web3Provider>
    </ErrorBoundary>
  );
}
