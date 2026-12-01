import React, { useState } from 'react';
import { AdminPanelView } from './components/AdminPanelView';
import { ErrorBoundary } from './components/ErrorBoundary';
import { FuturesView } from './components/FuturesView';
import { PoolsView } from './components/PoolsView';
import { PortfolioView } from './components/PortfolioView';
import { StakingView } from './components/StakingView';
import { SpotView } from './components/SpotView';
import { SwapView } from './components/SwapView';
import { TopBar } from './components/TopBar';
import { UnifiedAuthModal } from './components/UnifiedAuthModal';
import { AuthBridgeProvider } from './context/AuthBridgeContext';
import { Web3Provider } from './providers/Web3Provider';
import type { NavSection } from './types/exchange';

function ExchangeShell() {
  const [activeSection, setActiveSection] = useState<NavSection>('swap');

  return (
    <div className="min-h-screen overflow-x-clip bg-[#0B0F19] text-slate-100 flex flex-col">
      <TopBar activeSection={activeSection} onSelectSection={setActiveSection} />

      <main className="flex-1">
        {activeSection === 'swap' && <SwapView />}
        {activeSection === 'spot' && <SpotView />}
        {activeSection === 'futures' && <FuturesView />}
        {activeSection === 'pools' && <PoolsView />}
        {activeSection === 'staking' && <StakingView />}
        {activeSection === 'portfolio' && <PortfolioView />}
        {activeSection === 'admin' && <AdminPanelView />}
      </main>

      <UnifiedAuthModal />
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
