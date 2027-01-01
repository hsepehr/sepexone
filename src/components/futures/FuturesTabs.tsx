import React, { useCallback, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeftRight, BarChart3, Briefcase, CandlestickChart, Menu, UserRound, X } from 'lucide-react';
import { useAccount, useMediaQuery } from '@orderly.network/hooks';
import { AccountStatusEnum } from '@orderly.network/types';
import { SubAccountWidget } from '@orderly.network/ui-scaffold';
import { useDismiss } from '../../hooks/useDismiss';
import { tr } from '../../i18n';
import { openFuturesTransfer } from '../../lib/futuresTransfer';
import { HEADER_ACCOUNT_SLOT_ID, HEADER_MENU_SLOT_ID } from '../TopBar';
import { PATHS, tabOf, type FuturesTab } from './futuresPaths';
import { useHeaderSlot } from './useHeaderSlot';
import { futuresTransferTitle, useFuturesTransferOn } from './FuturesTransfer';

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

/**
 * The parts of the site header that need the futures SDK. On phones and tablets: a menu button with Trade, Portfolio, Markets and the
 * accounts. On wider screens those pages are in the site's own menu, and only the account switch is added beside the bell.
 */
export function FuturesTabs({ path, onNavigate }: { path: string; onNavigate: (path: string) => void }) {
  const { state } = useAccount();
  const inMenu = useMediaQuery('(max-width: 1023.98px)');
  const accounts = state.status >= AccountStatusEnum.EnableTrading;
  if (!inMenu) return accounts ? <AccountSwitch /> : null;
  const tabs: Tab[] = [
    { id: 'trade', label: tr('معامله', 'Trade'), icon: CandlestickChart },
    { id: 'portfolio', label: tr('پورتفولیو', 'Portfolio'), icon: Briefcase },
    { id: 'markets', label: tr('مارکت', 'Markets'), icon: BarChart3 },
  ];
  return <PagesMenu tabs={tabs} active={tabOf(path, true)} accounts={accounts} onNavigate={onNavigate} />;
}

function AccountSwitch() {
  const slot = useHeaderSlot(HEADER_ACCOUNT_SLOT_ID, true);
  return (
    slot &&
    createPortal(
      <div className="sepex-sub-account" title={tr('حساب‌ها', 'Accounts')}>
        <SubAccountWidget />
      </div>,
      slot,
    )
  );
}

const ROW = 'flex min-h-[44px] w-full cursor-pointer items-center gap-3 rounded-xl px-3 text-start text-sm font-semibold transition-colors';

function PagesMenu({ tabs, active, accounts, onNavigate }: NavProps) {
  const transferOn = useFuturesTransferOn();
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
            className={`${ROW} ${active === id ? 'bg-brand-500/10 text-brand-300' : 'text-slate-200 hover:bg-slate-800/70'}`}
          >
            <TabIcon className="h-5 w-5 shrink-0" />
            {label}
          </button>
        ))}
        {(transferOn.to || transferOn.from) && (
          <button
            type="button"
            onClick={() => {
              close();
              openFuturesTransfer(transferOn.to ? 'to' : 'from');
            }}
            className={`${ROW} text-slate-200 hover:bg-slate-800/70`}
          >
            <ArrowLeftRight className="h-5 w-5 shrink-0" />
            {futuresTransferTitle()}
          </button>
        )}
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
