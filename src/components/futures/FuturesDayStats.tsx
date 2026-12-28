import React, { useCallback, useState } from 'react';
import { createPortal } from 'react-dom';
import { useSymbolsInfo, useTickerStream } from '@orderly.network/hooks';
import { createInterceptor, type OrderlyPlugin } from '@orderly.network/ui';
import { tr } from '../../i18n';

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });

/** Prices from 1,000 up go without decimals, so the three figures fit on one line. */
function shortPrice(v: unknown, dp: number): string {
  const n = Number(v);
  if (!(n > 0)) return '--';
  const digits = n >= 1000 ? 0 : dp;
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** 24 hour high, low and volume (USDC) of the market. */
function DayStats({ symbol }: { symbol: string }) {
  const ticker = useTickerStream(symbol);
  const info = useSymbolsInfo()[symbol];
  const dp = Number(info?.('quote_dp') ?? 2);
  const volume = Number(ticker?.['24h_volume']) * Number(ticker?.['24h_close']);
  const items = [
    ['H', tr('بیشترین قیمت ۲۴ ساعت', '24h high'), shortPrice(ticker?.['24h_high'], dp)],
    ['L', tr('کمترین قیمت ۲۴ ساعت', '24h low'), shortPrice(ticker?.['24h_low'], dp)],
    ['V', tr('حجم ۲۴ ساعت', '24h volume'), volume > 0 ? compact.format(volume) : '--'],
  ];
  return (
    <div className="sepex-day-stats">
      {items.map(([short, label, value]) => (
        <span key={short} title={label} aria-label={`${label} ${value}`}>
          <i>{short}</i> {value}
        </span>
      ))}
    </div>
  );
}

/** Puts the figures inside the SDK's phone symbol bar, which has no place of its own for them (laid out in orderly.css). */
function WithDayStats({ symbol, children }: { symbol: string; children: React.ReactNode }) {
  const [slot, setSlot] = useState<Element | null>(null);
  const root = useCallback((el: HTMLDivElement | null) => {
    setSlot(el?.querySelector('.oui-symbol-info-bar-mobile > :first-child') ?? null);
  }, []);
  return (
    <div ref={root}>
      {children}
      {slot && createPortal(<DayStats symbol={symbol} />, slot)}
    </div>
  );
}

export const dayStatsPlugin: OrderlyPlugin = {
  id: 'sepex-day-stats',
  interceptors: [
    createInterceptor('Trading.Layout.Mobile', (Original, props) => (
      <WithDayStats symbol={props.symbol as string}>
        <Original {...props} />
      </WithDayStats>
    )),
  ],
};
