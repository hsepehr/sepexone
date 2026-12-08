import React from 'react';
import { TRADINGVIEW_ATTRIBUTION_URL } from '../../lib/tradingview';

/** Required by the TradingView chart licence: shown right under every chart. */
export function TradingViewAttribution({ className = '' }: { className?: string }) {
  return (
    <div className={`shrink-0 px-2 py-1 text-[10px] leading-4 text-slate-500 ${className}`} dir="ltr">
      <a href={TRADINGVIEW_ATTRIBUTION_URL} target="_blank" rel="noopener noreferrer" className="hover:text-sky-300">
        Charts powered by TradingView
      </a>
    </div>
  );
}
