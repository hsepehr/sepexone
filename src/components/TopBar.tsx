import React from 'react';
import {
  Wallet,
  ShieldCheck,
  ArrowLeftRight,
  CandlestickChart,
  Droplets,
  Coins,
  Briefcase,
  SlidersHorizontal,
  BarChart3,
} from 'lucide-react';
import { useAuthBridge } from '../context/AuthBridgeContext';
import { t } from '../i18n/translations';
import type { NavSection } from '../types/exchange';

interface TopBarProps {
  activeSection: NavSection;
  onSelectSection: (section: NavSection) => void;
}

export function TopBar({ activeSection, onSelectSection }: TopBarProps) {
  const {
    language,
    setLanguage,
    user,
    isAdmin,
    tonAddress,
    evmAddress,
    setAuthModalOpen,
  } = useAuthBridge();
  const labels = t(language);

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

  const shortWallet = tonAddress
    ? `${tonAddress.slice(0, 4)}...${tonAddress.slice(-4)}`
    : evmAddress
      ? `${evmAddress.slice(0, 6)}...${evmAddress.slice(-4)}`
      : user?.displayName || user?.email?.split('@')[0] || '';

  return (
    <>
      <header className="sticky top-0 z-40 bg-[#0B0F19]/95 backdrop-blur-md border-b border-slate-800/90">
        <div className="max-w-[1440px] mx-auto px-3 sm:px-4 lg:px-6 h-16 flex items-center justify-between gap-2 sm:gap-6">
          {/* Zone 1: Single-line Brand Wordmark */}
          <button
            type="button"
            onClick={() => onSelectSection('swap')}
            className="flex items-center gap-2 text-base sm:text-lg font-bold tracking-tight text-white whitespace-nowrap shrink-0 cursor-pointer"
          >
            <span className="w-7 h-7 rounded-lg bg-emerald-500/15 border border-emerald-500/40 flex items-center justify-center text-emerald-400 text-xs sm:text-sm font-mono-num">
              S1
            </span>
            <span dir="ltr">{labels.brand}</span>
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
          </nav>

          {/* Zone 3: Language Switch + Primary Connect / Account Settings */}
          <div className="flex items-center gap-2 sm:gap-3 shrink-0 min-w-0">
            <button
              type="button"
              onClick={() => setLanguage(language === 'fa' ? 'en' : 'fa')}
              className="px-2.5 py-2 min-h-[36px] text-xs font-medium text-slate-300 hover:text-white bg-slate-900 border border-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {language === 'fa' ? 'EN' : 'فا'}
            </button>

            <button
              type="button"
              onClick={() => setAuthModalOpen(true)}
              className="flex items-center gap-1.5 sm:gap-2 px-3 sm:px-4 py-2 min-h-[36px] text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer bg-emerald-600 hover:bg-emerald-500 text-white"
            >
              {shortWallet ? <ShieldCheck className="w-4 h-4 shrink-0" /> : <Wallet className="w-4 h-4 shrink-0" />}
              <span dir="ltr" className="font-mono-num max-w-[110px] sm:max-w-none truncate">
                {shortWallet || labels.connectAccount}
              </span>
            </button>
          </div>
        </div>
      </header>

      {/* Fixed Mobile Bottom Navigation (sibling outside <header> so backdrop-filter never traps fixed positioning) */}
      <nav
        aria-label="Mobile Navigation"
        data-mobile-nav
        className={`md:hidden fixed bottom-0 inset-x-0 z-40 bg-[#0B0F19]/95 backdrop-blur-md border-t border-slate-800 px-1 py-1.5 pb-[max(0.375rem,env(safe-area-inset-bottom))] grid ${
          navItems.length >= 7 ? 'grid-cols-7' : navItems.length === 6 ? 'grid-cols-6' : 'grid-cols-5'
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
      </nav>
    </>
  );
}
