import React, { lazy, Suspense, useState } from 'react';
import { AdminPanelView } from './components/AdminPanelView';
import { ErrorBoundary } from './components/ErrorBoundary';
import { PoolsView } from './components/PoolsView';
import { PortfolioView } from './components/PortfolioView';
import { StakingView } from './components/StakingView';
import { SpotView } from './components/SpotView';
import { SwapView } from './components/SwapView';
import { TopBar } from './components/TopBar';
import { AccountSheet } from './components/account/AccountSheet';
import { ProfileView } from './components/ProfileView';
import { AuthBridgeProvider } from './context/AuthBridgeContext';
import { Web3Provider } from './providers/Web3Provider';
import { FuturesLoading } from './components/futures/FuturesLoading';
import type { NavSection } from './types/exchange';
import { TelegramBrowserNotice } from './components/TelegramBrowserNotice';
import { isTelegramMiniApp } from './lib/telegram';

const SECTIONS: NavSection[] = ['swap', 'spot', 'futures', 'pools', 'staking', 'portfolio', 'profile', 'admin'];
/** ?section=futures opens that page (used when the Telegram Mini App sends people to the browser). */
function initialSection(): NavSection {
  try {
    const s = new URLSearchParams(window.location.search).get('section') as NavSection | null;
    if (s && SECTIONS.includes(s)) return s;
  } catch {
    /* no URL */
  }
  return 'swap';
}

// The Orderly SDK is large, so it loads only when the Futures tab is opened.
const OrderlyFutures = lazy(() => import('./components/futures/OrderlyFutures'));

function ExchangeShell() {
  const [activeSection, setActiveSection] = useState<NavSection>(initialSection);
  const [futuresInTelegram, setFuturesInTelegram] = useState(false);

  return (
    <div className="min-h-screen overflow-x-clip bg-[#0B0F19] text-slate-100 flex flex-col">
      <TopBar activeSection={activeSection} onSelectSection={setActiveSection} />

      <main className="flex-1">
        {activeSection === 'swap' && <SwapView />}
        {activeSection === 'spot' && <SpotView />}
        {activeSection === 'futures' && isTelegramMiniApp() && !futuresInTelegram && (
          <TelegramBrowserNotice section="futures" onContinue={() => setFuturesInTelegram(true)} />
        )}
        {activeSection === 'futures' && (!isTelegramMiniApp() || futuresInTelegram) && (
          <Suspense fallback={<FuturesLoading />}>
            <OrderlyFutures />
          </Suspense>
        )}
        {activeSection === 'pools' && <PoolsView onNavigate={setActiveSection} />}
        {activeSection === 'staking' && <StakingView />}
        {activeSection === 'portfolio' && <PortfolioView />}
        {activeSection === 'profile' && <ProfileView onNavigate={setActiveSection} />}
        {activeSection === 'admin' && <AdminPanelView />}
      </main>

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
