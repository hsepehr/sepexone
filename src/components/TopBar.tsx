import React, { useEffect, useState } from 'react';
import {
  Wallet,
  ArrowLeftRight,
  CandlestickChart,
  Droplets,
  Coins,
  Briefcase,
  SlidersHorizontal,
  BarChart3,
  Users,
} from 'lucide-react';
import { useAuthBridge } from '../context/AuthBridgeContext';
import { t } from '../i18n/translations';
import { Avatar, shortAddr } from './account/AccountBits';
import type { NavSection } from '../types/exchange';
import { auth } from '../firebase';
import { useAlerts } from '../p2p/alertsCore';

/** Unread P2P alerts on the exchange too (only for people who use P2P; one small request a minute). */
function useP2PUnread(fa: boolean) {
  const [signedIn, setSignedIn] = useState(Boolean(auth.currentUser));
  useEffect(() => auth.onAuthStateChanged((u) => setSignedIn(Boolean(u))), []);
  const trader = typeof localStorage !== 'undefined' && localStorage.getItem('p2p_trader') === '1';
  const { alerts } = useAlerts({ enabled: signedIn && trader, everyMs: 60_000, fa, openOrder: (id) => (window.location.href = `/p2p#/order/${id}`) });
  return alerts?.unread || 0;
}

function UnreadDot({ n, className = '' }: { n: number; className?: string }) {
  if (!n) return null;
  return (
    <span className={`absolute grid h-4 min-w-4 place-items-center rounded-full bg-rose-500 px-1 text-[10px] font-bold leading-none text-white ${className}`}>
      {n > 9 ? '9+' : n}
    </span>
  );
}

/** Where a page can put its own controls in the header on phones (Futures: wallet, network, scan). */
export const HEADER_SLOT_ID = 'sepex-header-slot';

interface TopBarProps {
  activeSection: NavSection;
  onSelectSection: (section: NavSection) => void;
}

export function TopBar({ activeSection, onSelectSection }: TopBarProps) {
  const {
    language,
    setLanguage,
    isAdmin,
    liveTonAddress: tonAddress,
    liveEvmAddress: evmAddress,
    setAuthModalOpen,
    accountKind,
    accountName,
    avatarUrl,
  } = useAuthBridge();
  const labels = t(language);
  const futures = activeSection === 'futures';
  const p2pUnread = useP2PUnread(language === 'fa');

  const navItems: Array<{
    id: NavSection;
    label: string;
    mobileLabel: string;
    icon: React.ComponentType<{ className?: string }>;
  }> = [
    { id: 'swap', label: labels.nav.swap, mobileLabel: labels.nav.swap, icon: ArrowLeftRight },
    { id: 'spot', label: labels.nav.spot, mobileLabel: labels.nav.spot, icon: BarChart3 },
    { id: 'futures', label: labels.nav.futures, mobileLabel: labels.nav.futures, icon: CandlestickChart },
    {
      id: 'pools',
      label: labels.nav.pools,
      mobileLabel: language === 'fa' ? 'استخر' : 'Pools',
      icon: Droplets,
    },
    {
      id: 'staking',
      label: labels.nav.staking,
      mobileLabel: language === 'fa' ? 'استیک' : 'Stake',
      icon: Coins,
    },
    {
      id: 'portfolio',
      label: labels.nav.portfolio,
      mobileLabel: language === 'fa' ? 'دارایی' : 'Wallet',
      icon: Briefcase,
    },
  ];

  if (isAdmin) {
    navItems.push({
      id: 'admin',
      label: labels.nav.admin,
      mobileLabel: language === 'fa' ? 'مدیریت' : 'Admin',
      icon: SlidersHorizontal,
    });
  }

  const guestWallet = tonAddress ? shortAddr(tonAddress, 4, 4) : evmAddress ? shortAddr(evmAddress, 6, 4) : '';
  return (
    <>
      <header className="sticky top-0 z-40 bg-[#0B0F19]/95 backdrop-blur-md border-b border-slate-800/90">
        <div className="max-w-[1440px] mx-auto px-3 sm:px-4 lg:px-6 h-16 flex items-center justify-between gap-2 sm:gap-6">
          {/* Zone 1: Single-line Brand Wordmark */}
          <button
            type="button"
            onClick={() => onSelectSection('swap')}
            aria-label={labels.brand}
            className="flex items-center gap-2 text-base sm:text-lg font-bold tracking-tight text-white whitespace-nowrap shrink-0 cursor-pointer"
          >
            <img src="/sepex-icon.svg" alt="" width={32} height={32} className="w-8 h-8 shrink-0" />
            {/* phones show the logo only (room for the trading controls); the name from tablet width up */}
            <span dir="ltr" className="hidden md:inline">
              {labels.brand}
            </span>
          </button>

          {/* Zone 2: Single-line Text Navigation Links (Desktop) */}
          <nav className="hidden md:flex items-center gap-6 text-sm font-medium">
            {navItems.map((item) => {
              const active = activeSection === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectSection(item.id)}
                  className={`py-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer border-b-2 ${
                    active
                      ? 'text-emerald-400 border-emerald-400'
                      : 'text-slate-400 border-transparent hover:text-slate-100'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
            {/* P2P is its own app (/p2p), so it is a plain link */}
            <a href="/p2p" className="relative py-1.5 whitespace-nowrap shrink-0 transition-colors border-b-2 text-slate-400 border-transparent hover:text-slate-100">
              {language === 'fa' ? 'پی‌تو‌پی' : 'P2P'}
              <UnreadDot n={p2pUnread} className="-top-1.5 -end-3.5" />
            </a>
          </nav>

          {/* Zone 3: page controls (Futures puts its wallet / network / scan buttons here on phones),
              Language Switch + Primary Connect / Account Settings */}
          <div className="flex items-center gap-2 sm:gap-3 shrink-0 min-w-0">
            <div id={HEADER_SLOT_ID} className="md:hidden flex items-center empty:hidden" />
            <button
              type="button"
              onClick={() => setLanguage(language === 'fa' ? 'en' : 'fa')}
              className="px-2.5 py-2 min-h-[36px] text-xs font-medium text-slate-300 hover:text-white bg-slate-900 border border-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {language === 'fa' ? 'EN' : 'فا'}
            </button>

            {accountKind === 'member' ? (
              <button
                type="button"
                onClick={() => setAuthModalOpen(true)}
                className={`flex items-center gap-2 ps-1 py-1 min-h-[36px] rounded-full bg-slate-900 border border-slate-700 hover:border-emerald-500/60 transition-colors shrink-0 cursor-pointer max-w-[170px] sm:max-w-[220px] ${
                  futures ? 'pe-1 md:pe-3' : 'pe-3'
                }`}
              >
                <Avatar name={accountName} src={avatarUrl} size={28} />
                <span className={`text-xs font-semibold text-white truncate ${futures ? 'hidden md:inline' : ''}`}>{accountName}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setAuthModalOpen(true)}
                // on Futures phones the trading controls' own "Connect wallet" opens the same sign-in
                className={`items-center gap-1.5 sm:gap-2 px-3 sm:px-4 py-2 min-h-[36px] text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer bg-emerald-600 hover:bg-emerald-500 text-white ${
                  futures ? 'hidden md:flex' : 'flex'
                }`}
              >
                <Wallet className="w-4 h-4 shrink-0" />
                {guestWallet ? (
                  <span dir="ltr" className="font-mono-num max-w-[110px] sm:max-w-none truncate">
                    {guestWallet}
                  </span>
                ) : (
                  <span>{language === 'fa' ? 'ورود / اتصال' : 'Sign in'}</span>
                )}
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Fixed Mobile Bottom Navigation (sibling outside <header> so backdrop-filter never traps fixed positioning) */}
      <nav
        aria-label="Mobile Navigation"
        data-mobile-nav
        className={`md:hidden fixed bottom-0 inset-x-0 z-40 bg-[#0B0F19]/95 backdrop-blur-md border-t border-slate-800 px-1 py-1.5 pb-[max(0.375rem,env(safe-area-inset-bottom))] grid ${
          navItems.length + 1 >= 8 ? 'grid-cols-8' : navItems.length + 1 === 7 ? 'grid-cols-7' : navItems.length + 1 === 6 ? 'grid-cols-6' : 'grid-cols-5'
        } gap-0.5`}
      >
        {navItems.map((item) => {
          const active = activeSection === item.id;
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectSection(item.id)}
              className={`min-h-[44px] flex flex-col items-center justify-center gap-1 px-1 py-1 text-[10px] leading-tight font-medium rounded-lg transition-colors cursor-pointer ${
                active ? 'text-emerald-400 bg-emerald-500/10' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Icon className="w-4 h-4 shrink-0" />
              <span className="truncate max-w-full">{item.mobileLabel}</span>
            </button>
          );
        })}
        <a
          href="/p2p"
          className="relative min-h-[44px] flex flex-col items-center justify-center gap-1 px-1 py-1 text-[10px] leading-tight font-medium rounded-lg text-slate-400 hover:text-slate-200"
        >
          <Users className="w-4 h-4 shrink-0" />
          <UnreadDot n={p2pUnread} className="top-0.5 start-1/2 ms-1.5" />
          <span className="truncate max-w-full">{language === 'fa' ? 'پی‌تو‌پی' : 'P2P'}</span>
        </a>
      </nav>
    </>
  );
}
