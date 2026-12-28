import React, { useCallback, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { BarChart3, Briefcase, CandlestickChart, Gift, Menu, UserRound, X } from 'lucide-react';
import { useAccount, useMediaQuery } from '@orderly.network/hooks';
import { AccountStatusEnum } from '@orderly.network/types';
import { useScreen } from '@orderly.network/ui';
import { SubAccountWidget } from '@orderly.network/ui-scaffold';
import { useDismiss } from '../../hooks/useDismiss';
import { textDir, tr } from '../../i18n';
import { HEADER_MENU_SLOT_ID } from '../TopBar';
import { PATHS, tabOf, type FuturesTab } from './futuresPaths';
import { useHeaderSlot } from './useHeaderSlot';

interface Tab {
  id: FuturesTab;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}

interface NavProps {
  tabs: Tab[];
  active: FuturesTab;
  /** the account switch (main account and sub-accounts) works once trading is enabled */
  accounts: boolean;
  onNavigate: (path: string) => void;
}

/** Trade / Portfolio / Markets (and Rewards on desktop) and the account switch: a row of tabs, or a menu in the site header on phones. */
export function FuturesTabs({ path, onNavigate }: { path: string; onNavigate: (path: string) => void }) {
  const { state } = useAccount();
  const { isMobile } = useScreen();
  const isPhone = useMediaQuery('(max-width: 767.98px)');
  const tabs: Tab[] = [
    { id: 'trade', label: tr('معامله', 'Trade'), icon: CandlestickChart },
    { id: 'portfolio', label: tr('پورتفولیو', 'Portfolio'), icon: Briefcase },
    { id: 'markets', label: tr('مارکت', 'Markets'), icon: BarChart3 },
    ...(isMobile ? [] : [{ id: 'affiliate' as const, label: tr('ریوارد', 'Rewards'), icon: Gift }]),
  ];
  const nav: NavProps = { tabs, active: tabOf(path, isMobile), accounts: state.status >= AccountStatusEnum.EnableTrading, onNavigate };
  return isPhone ? <PhoneMenu {...nav} /> : <TabRow {...nav} />;
}

function TabRow({ tabs, active, accounts, onNavigate }: NavProps) {
  return (
    <div dir={textDir()} className="flex items-center gap-2 px-3 py-2 lg:px-4">
      <nav aria-label={tr('بخش‌های فیوچرز', 'Futures pages')} className="flex flex-1 gap-1 lg:flex-none">
        {tabs.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            aria-current={active === id ? 'page' : undefined}
            onClick={() => onNavigate(PATHS[id])}
            className={`h-10 flex-1 cursor-pointer rounded-xl px-2 text-sm font-semibold transition-colors lg:flex-none lg:px-5 ${
              active === id ? 'bg-emerald-500/15 text-emerald-300' : 'text-slate-400 hover:text-slate-100'
            }`}
          >
            {label}
          </button>
        ))}
      </nav>
      {accounts && (
        <div className="sepex-sub-account shrink-0 lg:ms-auto" title={tr('حساب‌ها', 'Accounts')}>
          <SubAccountWidget />
        </div>
      )}
    </div>
  );
}

const ROW = 'flex min-h-[44px] w-full cursor-pointer items-center gap-3 rounded-xl px-3 text-start text-sm font-semibold transition-colors';

function PhoneMenu({ tabs, active, accounts, onNavigate }: NavProps) {
  const slot = useHeaderSlot(HEADER_MENU_SLOT_ID, true);
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(ref, open, close);
  if (!slot) return null;
  const Icon = open ? X : Menu;
  return createPortal(
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-label={tr('بخش‌های فیوچرز', 'Futures pages')}
        className="grid h-9 w-9 cursor-pointer place-items-center rounded-lg border border-slate-800 bg-slate-900 text-slate-300 transition-colors hover:text-white"
      >
        <Icon className="h-5 w-5" />
      </button>
      {/* only hidden when closed: the sub-accounts sheet belongs to its row and must outlive the menu */}
      <nav
        aria-label={tr('بخش‌های فیوچرز', 'Futures pages')}
        className={`absolute start-0 top-full z-50 mt-2 w-56 rounded-2xl border border-slate-800 bg-[#111827] p-1.5 shadow-2xl shadow-black/50 ${open ? '' : 'hidden'}`}
      >
        {tabs.map(({ id, label, icon: TabIcon }) => (
          <button
            key={id}
            type="button"
            aria-current={active === id ? 'page' : undefined}
            onClick={() => {
              close();
              onNavigate(PATHS[id]);
            }}
            className={`${ROW} ${active === id ? 'bg-emerald-500/10 text-emerald-300' : 'text-slate-200 hover:bg-slate-800/70'}`}
          >
            <TabIcon className="h-5 w-5 shrink-0" />
            {label}
          </button>
        ))}
        {accounts && (
          <div className="mt-1.5 border-t border-slate-800 pt-1.5" onClick={close}>
            <SubAccountWidget
              customTrigger={
                <button type="button" className={`${ROW} text-slate-200 hover:bg-slate-800/70`}>
                  <UserRound className="h-5 w-5 shrink-0" />
                  {tr('حساب‌های فرعی', 'Sub-accounts')}
                </button>
              }
            />
          </div>
        )}
      </nav>
    </div>,
    slot,
  );
}
