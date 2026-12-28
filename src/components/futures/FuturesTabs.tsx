import React from 'react';
import { useAccount } from '@orderly.network/hooks';
import { AccountStatusEnum } from '@orderly.network/types';
import { SubAccountWidget } from '@orderly.network/ui-scaffold';
import { textDir, tr } from '../../i18n';
import { PATHS, tabOf, type FuturesTab } from './futuresPaths';

/** Trade / Portfolio / Markets, and the account switch (main account and sub-accounts) once trading is enabled. */
export function FuturesTabs({ path, onNavigate }: { path: string; onNavigate: (path: string) => void }) {
  const { state } = useAccount();
  const active = tabOf(path);
  const tabs: { id: FuturesTab; label: string }[] = [
    { id: 'trade', label: tr('معامله', 'Trade') },
    { id: 'portfolio', label: tr('پورتفولیو', 'Portfolio') },
    { id: 'markets', label: tr('مارکت', 'Markets') },
  ];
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
      {state.status >= AccountStatusEnum.EnableTrading && (
        <div className="sepex-sub-account shrink-0 lg:ms-auto" title={tr('حساب‌ها', 'Accounts')}>
          <SubAccountWidget />
        </div>
      )}
    </div>
  );
}
