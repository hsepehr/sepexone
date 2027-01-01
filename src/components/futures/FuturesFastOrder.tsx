import React, { useEffect, useRef, useState } from 'react';
import {
  normalizeUSDCBorrowLimit,
  useAccount,
  useConvertThreshold,
  useLocalStorage,
  useMarginModeBySymbol,
  useMediaQuery,
  useOrderEntry,
} from '@orderly.network/hooks';
import { useTranslation } from '@orderly.network/i18n';
import { useCanTrade } from '@orderly.network/react-app';
import { MarginMode, OrderSide, OrderType } from '@orderly.network/types';
import { createInterceptor, modal, toast, type OrderlyPlugin } from '@orderly.network/ui';
import { GripVertical, X } from 'lucide-react';
import { textDir, tr } from '../../i18n';
import { cleanQuantity, quantityFor, stepDecimals, type QuantityChoice } from './fastOrderQuantity';

/**
 * A small window over the chart that buys or sells at the market price, like Orderly's fast-place-order plugin.
 * That plugin (0.2.6) is not used itself: it sends every order as Cross margin and without the trader's slippage
 * limit, whatever the order form beside it says. This one places the same order the form would.
 */
const PERCENTS = [25, 50, 75, 100];
const EMPTY: QuantityChoice = { typed: '' };

// the SDK's own settings and dialogs, shared with its order form
const CONFIRM_KEY = 'orderly_order_confirm';
const SLIPPAGE_KEY = 'orderly-slippage';
const NOTICE_KEY = 'orderly-permissionless-market-notice';
const CONFIRM_DIALOG = 'orderConfirm';
const NOTICE_DIALOG = 'permissionlessMarketNoticeDesktop';
const readSlippage = { parseJSON: (v: string | null) => (!v || v === '""' ? '1' : JSON.parse(v)) };

/** Open for everyone who can trade until they close it; the switch in the chart's menu opens it again. */
function useOpen() {
  const canTrade = useCanTrade();
  const [saved, setOpen] = useLocalStorage<boolean | null>('sepex-fast-order-open', null);
  return [saved ?? canTrade, setOpen] as const;
}

type Entry = ReturnType<typeof useOrderEntry>;
interface Side {
  entry: Entry;
  max: number;
  quantity: number;
}

/** A market order of one side, always filled in, so a click sends what is on the screen. */
function useSide(symbol: string, side: OrderSide, choice: QuantityChoice, marginMode: MarginMode, slippage: number): Side {
  const entry = useOrderEntry(symbol, {
    initialOrder: { symbol, order_type: OrderType.MARKET, side, margin_mode: marginMode, slippage },
  });
  const max = (side === OrderSide.BUY ? entry.maxQtys.maxBuy : entry.maxQtys.maxSell) || 0;
  const quantity = quantityFor(choice, max, entry.symbolInfo.base_tick);
  const { setValues } = entry;
  useEffect(() => {
    setValues({ margin_mode: marginMode, slippage, order_quantity: quantity > 0 ? String(quantity) : '' });
  }, [setValues, marginMode, slippage, quantity]);
  return { entry, max, quantity };
}

type Problem = { type?: string; value?: unknown; message?: string };

function FastOrder({ symbol, onClose }: { symbol: string; onClose: () => void }) {
  const { t } = useTranslation();
  const canTrade = useCanTrade();
  const { state: account } = useAccount();
  const { marginMode, isPermissionlessListing, isLoading, error: marginError } = useMarginModeBySymbol(symbol);
  const { negative_usdc_threshold } = useConvertThreshold();
  const usdcBorrowLimit = normalizeUSDCBorrowLimit(negative_usdc_threshold);
  const [needConfirm] = useLocalStorage(CONFIRM_KEY, true);
  const [slippage] = useLocalStorage(SLIPPAGE_KEY, '1', readSlippage);
  const [accepted, setAccepted] = useLocalStorage<string[]>(NOTICE_KEY, []);

  const [choice, setChoice] = useState<QuantityChoice>(EMPTY);
  const [busy, setBusy] = useState(false);
  const maxSlippage = Number(slippage) || 1;
  const buy = useSide(symbol, OrderSide.BUY, choice, marginMode, maxSlippage);
  const sell = useSide(symbol, OrderSide.SELL, choice, marginMode, maxSlippage);
  const info = buy.entry.symbolInfo;
  // until the margin mode of this market is known, the order would go out as Cross
  const ready = canTrade && !isLoading && !marginError && info.status !== 'POST_ONLY';

  const problemText = (problems: Record<string, Problem | undefined>) => {
    const { order_quantity: quantity, total, slippage: slip } = problems;
    if (quantity?.type === 'min' || quantity?.type === 'max') return t(`orderEntry.orderQuantity.error.${quantity.type}`, { value: quantity.value });
    if (total?.type === 'min') return t('orderEntry.total.error.min', { value: total.value });
    if (slip) return t('orderEntry.slippage.error.max');
    return Object.values(problems).find((p) => p?.message)?.message;
  };

  /** The same steps, in the same order, as the SDK's order form. */
  const place = async ({ entry }: Side) => {
    // `entry` stays the one of this click: what the dialog shows is what is sent, even if prices move meanwhile
    let borrow: number | null;
    try {
      borrow = entry.helper.getProjectedUSDCBorrow(await entry.helper.validate());
    } catch (problems) {
      toast.error(problemText((problems ?? {}) as Record<string, Problem>) ?? tr('سفارش ثبت نشد', 'The order was not placed'));
      return;
    }
    if (borrow !== null && borrow > usdcBorrowLimit) {
      void modal.alert({
        title: t('orderEntry.usdcBorrowLimit.title'),
        message: t('orderEntry.usdcBorrowLimit.content', { limit: usdcBorrowLimit.toLocaleString('en-US') }),
      });
      return;
    }
    try {
      const notice = `${account.address}_${symbol}`;
      if (isPermissionlessListing && account.address && !accepted?.includes(notice)) {
        await modal.show(NOTICE_DIALOG);
        setAccepted([...(accepted ?? []), notice]);
      }
      if (needConfirm) await modal.show(CONFIRM_DIALOG, { order: entry.formattedOrder, symbolInfo: info });
    } catch {
      return; // closed without confirming
    }
    try {
      const result: { success: boolean; message?: string } = await entry.submit({ resetOnSuccess: false, usdcBorrowLimit });
      // a second order needs a new amount, so a double click cannot repeat this one
      if (result.success) setChoice(EMPTY);
      else toast.error(result.message || tr('سفارش ثبت نشد', 'The order was not placed'));
    } catch (e) {
      toast.error((e as Error)?.message || tr('سفارش ثبت نشد', 'The order was not placed'));
    }
  };
  const click = async (side: Side) => {
    if (busy) return;
    setBusy(true);
    try {
      await place(side);
    } finally {
      setBusy(false);
    }
  };

  const sideButton = (side: Side, label: string, color: string) => (
    <button
      type="button"
      disabled={!ready || busy || !(side.quantity > 0)}
      onClick={() => void click(side)}
      className={`flex h-12 w-24 flex-col items-center justify-center rounded-md px-1 text-white transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${color}`}
    >
      <span className="text-sm font-semibold leading-4">{label}</span>
      <span className="max-w-full truncate text-xs leading-4 text-white/90">
        {!canTrade ? '—' : side.quantity > 0 ? side.quantity : tr('حداکثر {0}', 'Max {0}', quantityFor({ percent: 100 }, side.max, info.base_tick))}
      </span>
    </button>
  );

  return (
    <Draggable onClose={onClose}>
      <div className="flex items-stretch gap-1">
        {sideButton(buy, tr('لانگ', 'Long'), 'bg-emerald-600 enabled:hover:bg-emerald-500')}
        <label className="flex w-24 flex-col items-center justify-center gap-0.5 text-xs text-slate-400">
          <span className="max-w-full truncate">{tr('مقدار ({0})', 'Qty ({0})', info.base)}</span>
          <input
            inputMode="decimal"
            autoComplete="off"
            placeholder="0"
            value={'percent' in choice ? `${choice.percent}%` : choice.typed}
            onFocus={() => 'percent' in choice && setChoice(EMPTY)}
            onChange={(e) => {
              const typed = cleanQuantity(e.target.value, stepDecimals(info.base_tick));
              if (typed !== null) setChoice({ typed });
            }}
            className="h-6 w-full rounded bg-slate-800 px-1 text-center text-sm text-white outline-none placeholder:text-slate-500 focus:ring-1 focus:ring-slate-600"
          />
        </label>
        {sideButton(sell, tr('شورت', 'Short'), 'bg-rose-600 enabled:hover:bg-rose-500')}
      </div>
      <div className="mt-1 flex justify-center gap-1.5">
        {PERCENTS.map((percent) => (
          <button
            key={percent}
            type="button"
            disabled={!ready}
            onClick={() => setChoice({ percent })}
            className={`h-5 rounded border px-1.5 text-xs transition-colors disabled:opacity-50 ${
              'percent' in choice && choice.percent === percent ? 'border-slate-500 bg-slate-700 text-white' : 'border-slate-700 text-slate-400 enabled:hover:text-white'
            }`}
          >
            {percent}%
          </button>
        ))}
      </div>
    </Draggable>
  );
}

const WIDTH = 348;
const HEIGHT = 86;

/** The window itself. It stays inside the chart, also when the chart gets smaller after it was moved. */
function Draggable({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  const [saved, save] = useLocalStorage<{ x: number; y: number } | null>('sepex-fast-order-place', null);
  const [moving, setMoving] = useState<{ x: number; y: number } | null>(null);
  const grab = useRef<{ dx: number; dy: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const at = moving ?? saved;

  const move = (e: React.PointerEvent) => {
    const area = box.current?.offsetParent?.getBoundingClientRect();
    if (!grab.current || !area) return;
    setMoving({
      x: Math.round(Math.max(0, Math.min(e.clientX - area.left - grab.current.dx, area.width - WIDTH))),
      y: Math.round(Math.max(0, Math.min(e.clientY - area.top - grab.current.dy, area.height - HEIGHT))),
    });
  };
  const drop = () => {
    grab.current = null;
    if (moving) save(moving);
    setMoving(null);
  };

  return (
    <div
      ref={box}
      role="group"
      aria-label={tr('سفارش سریع', 'Fast order')}
      className="absolute z-[3] flex items-stretch rounded-lg border border-slate-700 bg-slate-900 p-1.5 shadow-lg"
      style={{
        width: WIDTH,
        height: HEIGHT,
        left: at ? `max(0px, min(${at.x}px, 100% - ${WIDTH}px))` : `calc(50% - ${WIDTH / 2}px)`,
        top: at ? `max(0px, min(${at.y}px, 100% - ${HEIGHT}px))` : 48,
      }}
    >
      <div
        title={tr('جابه‌جا کردن', 'Move')}
        className="flex w-5 shrink-0 cursor-grab touch-none items-center justify-center text-slate-500 hover:text-slate-300 active:cursor-grabbing"
        onPointerDown={(e) => {
          if (e.button !== 0 || !box.current) return;
          const r = box.current.getBoundingClientRect();
          grab.current = { dx: e.clientX - r.left, dy: e.clientY - r.top };
          // keeps the pointer while it is over the chart, which is a page of its own
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={move}
        onPointerUp={drop}
        onPointerCancel={drop}
      >
        <GripVertical size={14} />
      </div>
      <div className="min-w-0 flex-1" dir="ltr">
        {children}
      </div>
      <button type="button" aria-label={tr('بستن', 'Close')} onClick={onClose} className="flex w-5 shrink-0 items-center justify-center text-slate-500 hover:text-white">
        <X size={14} />
      </button>
    </div>
  );
}

function ChartWithFastOrder({ symbol, children }: { symbol?: string; children: React.ReactNode }) {
  const [open, setOpen] = useOpen();
  // phones have the order form right below the chart, and no room over it
  const isDesktop = useMediaQuery('(min-width: 1024px)');
  return (
    <>
      {children}
      {/* the key: an amount typed for one market must never be sent to another */}
      {isDesktop && open && symbol && <FastOrder key={symbol} symbol={symbol} onClose={() => setOpen(false)} />}
    </>
  );
}

interface MenuItem {
  id: string;
  label: React.ReactNode;
  checked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
}

function useMenuItem(): MenuItem {
  const [open, setOpen] = useOpen();
  return { id: 'sepex-fast-order', label: <span dir={textDir()}>{tr('سفارش سریع', 'Fast order')}</span>, checked: open, onCheckedChange: setOpen };
}

function MenuWithFastOrder({ items, render }: { items: MenuItem[]; render: (items: MenuItem[]) => React.ReactNode }) {
  const item = useMenuItem();
  return <>{render([...items, item])}</>;
}

export const fastOrderPlugin: OrderlyPlugin = {
  id: 'sepex-fast-order',
  interceptors: [
    createInterceptor('TradingView.Desktop', (Original, props) => (
      <ChartWithFastOrder symbol={props.symbol as string | undefined}>
        <Original {...props} />
      </ChartWithFastOrder>
    )),
    createInterceptor('TradingView.DisplayControl.DesktopMenuList', (Original, props) => (
      <MenuWithFastOrder items={(props.items ?? []) as MenuItem[]} render={(items) => <Original {...props} items={items} />} />
    )),
  ],
};
