import React, { useEffect, useRef, useState } from 'react';
import {
  Wallet,
  ArrowLeftRight,
  CandlestickChart,
  Droplets,
  Gift,
  Coins,
  Briefcase,
  SlidersHorizontal,
  BarChart3,
  Users,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Landmark,
  LineChart,
  Target,
  Sprout,
  HandHeart,
  Sparkles,
  X,
} from 'lucide-react';
import { LanguageMenu } from './LanguageMenu';
import { MarketMenu, type MarketView } from './futures/MarketMenu';
import { pickFuturesMarket } from '../lib/futuresMarket';
import { useAuthBridge } from '../context/AuthBridgeContext';
import { t } from '../i18n/translations';

/** Five quick taps on the logo turn the on-page console (Eruda, see index.html) on or off. */
let debugTaps: number[] = [];
function countDebugTap() {
  const now = Date.now();
  debugTaps = [...debugTaps.filter((x) => now - x < 3000), now];
  if (debugTaps.length < 5) return;
  debugTaps = [];
  try {
    if (localStorage.getItem('sepex_debug') === '1') localStorage.removeItem('sepex_debug');
    else localStorage.setItem('sepex_debug', '1');
  } catch {
    return;
  }
  window.location.reload();
}
import { Avatar, shortAddr } from './account/AccountBits';
import type { NavSection } from '../types/exchange';
import { auth } from '../firebase';
import { useAlerts } from '../p2p/alertsCore';
import { tr } from '../i18n';
import { giftName } from '../lib/gifts';
import { MessagesBell } from './MessagesBell';

/** Unread P2P alerts on the exchange too (only for people who use P2P; one small request a minute). */
function useP2PUnread() {
  const [signedIn, setSignedIn] = useState(Boolean(auth.currentUser));
  useEffect(() => auth.onAuthStateChanged((u) => setSignedIn(Boolean(u))), []);
  const trader = typeof localStorage !== 'undefined' && localStorage.getItem('p2p_trader') === '1';
  const { alerts } = useAlerts({ enabled: signedIn && trader, everyMs: 60_000, openOrder: (id) => (window.location.href = `/p2p#/order/${id}`) });
  return alerts?.unread || 0;
}

const P2P_ON_KEY = 'sepex_p2p_on';
/** P2P is in the menu only while it is switched on (P2P admin). The last answer is kept, so the menu does not jump. */
function useP2POn() {
  const [on, setOn] = useState(() => {
    try {
      return localStorage.getItem(P2P_ON_KEY) === '1';
    } catch {
      return false;
    }
  });
  useEffect(() => {
    fetch('/api/p2p/status')
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { enabled?: boolean } | null) => {
        if (typeof d?.enabled !== 'boolean') return;
        setOn(d.enabled);
        try {
          localStorage.setItem(P2P_ON_KEY, d.enabled ? '1' : '0');
        } catch {
          /* storage blocked */
        }
      })
      .catch(() => {});
  }, []);
  return on;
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
/** The same, before the logo: the page's own menu button (Futures). */
export const HEADER_MENU_SLOT_ID = 'sepex-header-menu-slot';

type MenuGroup = 'trade' | 'earn';
interface MenuItem {
  /** a page of the exchange, a list of futures markets, or a coming-soon entry */
  id: NavSection | 'stocks' | 'tradfi' | 'predict';
  label: string;
  hint: string;
  icon: React.ComponentType<{ className?: string }>;
  soon?: boolean;
  /** the futures markets shown beside this entry */
  markets?: MarketView;
}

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
  const p2pUnread = useP2PUnread();
  // admins keep the link while it is off, to test it before opening it
  const showP2P = useP2POn() || isAdmin;

  const L = tr;
  const [openMenu, setOpenMenu] = useState<MenuGroup | null>(null);
  // the market list beside the Trade menu on desktop; on phones the one opened from it, if any
  const [marketView, setMarketView] = useState<MarketView>('futures');
  const [sheetView, setSheetView] = useState<MarketView | null>(null);
  const desktopNavRef = useRef<HTMLElement>(null);

  // close the open menu on a page change, Escape, or a click outside the desktop nav
  useEffect(() => setOpenMenu(null), [activeSection]);
  useEffect(() => {
    setMarketView('futures');
    setSheetView(null);
  }, [openMenu]);
  useEffect(() => {
    if (!openMenu) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpenMenu(null);
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (desktopNavRef.current?.contains(target)) return;
      if ((target as Element).closest?.('[data-nav-sheet],[data-mobile-nav]')) return;
      setOpenMenu(null);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onDown);
    };
  }, [openMenu]);

  const groups: Record<MenuGroup, { label: string; icon: React.ComponentType<{ className?: string }>; items: MenuItem[] }> = {
    trade: {
      label: L('ترید', 'Trade'),
      icon: CandlestickChart,
      items: [
        { id: 'swap', label: labels.nav.swap, hint: L('تبادل سریع توکن‌ها', 'Instant token swap'), icon: ArrowLeftRight },
        { id: 'spot', label: labels.nav.spot, hint: L('معامله با دفتر سفارش', 'Order book trading'), icon: BarChart3 },
        { id: 'futures', label: labels.nav.futures, hint: L('معاملات اهرمی دائمی', 'Perpetual contracts'), icon: CandlestickChart, markets: 'futures' },
        { id: 'stocks', label: L('سهام', 'Stocks'), hint: L('سهام شرکت‌های بزرگ جهان', 'The world’s big companies'), icon: LineChart, markets: 'stocks' },
        { id: 'tradfi', label: L('ترید‌فای', 'TradFi'), hint: L('طلا، نفت و شاخص‌ها', 'Gold, oil and indices'), icon: Landmark, markets: 'tradfi' },
        { id: 'predict', label: L('پیش‌بینی', 'Predict'), hint: L('بازار پیش‌بینی', 'Prediction markets'), icon: Target, soon: true },
      ],
    },
    earn: {
      label: L('درآمد', 'Earn'),
      icon: Sprout,
      items: [
        { id: 'pools', label: L('استخر', 'Pool'), hint: L('تأمین نقدینگی و کارمزد', 'Provide liquidity, earn fees'), icon: Droplets },
        { id: 'staking', label: labels.nav.staking, hint: L('PAISA استیک کنید و سود بگیرید', 'Stake PAISA and earn'), icon: Coins },
        { id: 'points', label: L('پوینت', 'Points'), hint: L('پوینت معامله و تسک‌ها', 'Points for trades and tasks'), icon: Sparkles },
        { id: 'gifts', label: giftName(), hint: L('تحفهٔ توکن با کد', 'Token gifts with a code'), icon: Gift },
        { id: 'charity', label: L('خیریه', 'Charity'), hint: L('کمک به نیازمندان، شفاف', 'Help people in need, openly'), icon: HandHeart },
      ],
    },
  };
  const groupOf = (s: NavSection): MenuGroup | null =>
    (Object.keys(groups) as MenuGroup[]).find((g) => groups[g].items.some((i) => i.id === s)) || null;
  const activeGroup = groupOf(activeSection);
  const soonLabel = L('به‌زودی', 'Soon');

  const pickItem = (item: MenuItem) => {
    if (item.soon) return;
    if (item.id === 'stocks' || item.id === 'tradfi') {
      setMarketView(item.id);
      setSheetView(item.id);
      return;
    }
    setOpenMenu(null);
    onSelectSection(item.id as NavSection);
  };
  const pickMarket = (symbol: string) => {
    setOpenMenu(null);
    pickFuturesMarket(symbol);
    onSelectSection('futures');
  };
  const homeSection: NavSection = accountKind === 'member' ? 'portfolio' : 'swap';
  const walletLabel = L('کیف پول', 'Wallet');
  const p2pLabel = L('پی‌تو‌پی', 'P2P');

  const guestWallet = tonAddress ? shortAddr(tonAddress, 4, 4) : evmAddress ? shortAddr(evmAddress, 6, 4) : '';
  return (
    <>
      <header className="sticky top-0 z-40 bg-[#0B0F19]/95 backdrop-blur-md border-b border-slate-800/90">
        <div className="max-w-[1440px] mx-auto px-3 sm:px-4 lg:px-6 h-16 flex items-center justify-between gap-2 sm:gap-6">
          {/* Zone 1: Single-line Brand Wordmark */}
          <div className="flex items-center gap-2 shrink-0">
            <div id={HEADER_MENU_SLOT_ID} className="md:hidden empty:hidden" />
            <button
              type="button"
              onClick={() => {
                onSelectSection(homeSection);
                countDebugTap();
              }}
              aria-label={labels.brand}
              className="flex items-center gap-2 text-base sm:text-lg font-bold tracking-tight text-white whitespace-nowrap shrink-0 cursor-pointer"
            >
              <img src="/sepex-icon.svg" alt="" width={32} height={32} className="w-8 h-8 shrink-0" />
              {/* phones show the logo only (room for the trading controls); the name from tablet width up */}
              <span dir="ltr" className="hidden md:inline">
                {labels.brand}
              </span>
            </button>
          </div>

          {/* Zone 2: Wallet | Trade ▾ | Earn ▾ | P2P (Desktop) */}
          <nav ref={desktopNavRef} className="hidden md:flex items-center gap-6 text-sm font-medium">
            <DeskLink active={activeSection === 'portfolio'} onClick={() => onSelectSection('portfolio')}>
              {walletLabel}
            </DeskLink>
            {(Object.keys(groups) as MenuGroup[]).map((g) => {
              const group = groups[g];
              const open = openMenu === g;
              const current = activeGroup === g ? group.items.find((i) => i.id === activeSection) : undefined;
              return (
                // the wide Trade panel is centered below the header instead of its own button, so it fits on tablets
                <div key={g} className={g === 'trade' ? '' : 'relative'}>
                  <DeskLink active={activeGroup === g} open={open} onClick={() => setOpenMenu(open ? null : g)} aria-expanded={open} aria-haspopup={g === 'trade' ? 'dialog' : 'menu'}>
                    {group.label}
                    {current && <span className="text-slate-500 font-normal">· {current.label}</span>}
                    <ChevronDown className={`w-3.5 h-3.5 transition-transform ${open ? 'rotate-180' : ''}`} />
                  </DeskLink>
                  {open && g === 'trade' && (
                    <div
                      role="dialog"
                      aria-label={group.label}
                      className="absolute inset-x-0 top-full mx-auto mt-1 flex h-[min(560px,calc(100vh-5.5rem))] w-[720px] max-w-[calc(100vw-1.5rem)] rounded-2xl border border-slate-800 bg-[#111827] shadow-2xl shadow-black/50"
                    >
                      <div className="w-[272px] shrink-0 overflow-y-auto border-e border-slate-800 p-2">
                        {group.items.map((item) => (
                          <MenuRow
                            key={item.id}
                            item={item}
                            active={item.id === activeSection}
                            shown={item.markets === marketView}
                            soonLabel={soonLabel}
                            onPick={() => pickItem(item)}
                            onPoint={item.markets && (() => setMarketView(item.markets!))}
                          />
                        ))}
                      </div>
                      <MarketMenu key={marketView} view={marketView} onPick={pickMarket} className="flex-1 p-3" />
                    </div>
                  )}
                  {open && g !== 'trade' && (
                    <div role="menu" className="absolute top-full mt-3 start-0 w-72 rounded-2xl border border-slate-800 bg-[#111827] p-2 shadow-2xl shadow-black/50">
                      {group.items.map((item) => (
                        <MenuRow key={item.id} item={item} active={item.id === activeSection} soonLabel={soonLabel} onPick={() => pickItem(item)} />
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
            {/* P2P is its own app (/p2p), so it is a plain link */}
            {showP2P && (
              <a href="/p2p" className="relative py-1.5 whitespace-nowrap shrink-0 transition-colors border-b-2 text-slate-400 border-transparent hover:text-slate-100">
                {p2pLabel}
                <UnreadDot n={p2pUnread} className="-top-1.5 -end-3.5" />
              </a>
            )}
            {isAdmin && (
              <DeskLink active={activeSection === 'admin'} onClick={() => onSelectSection('admin')}>
                {labels.nav.admin}
              </DeskLink>
            )}
          </nav>

          {/* Zone 3: page controls (Futures puts its wallet / network / scan buttons here on phones),
              Language Switch + Primary Connect / Account Settings */}
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <div id={HEADER_SLOT_ID} className="md:hidden flex min-w-0 items-center empty:hidden" />
            {accountKind === 'member' && <MessagesBell className={futures ? 'hidden md:block' : ''} />}
            <LanguageMenu language={language} onChange={setLanguage} compact={futures} />

            {accountKind === 'member' ? (
              <button
                type="button"
                onClick={() => setAuthModalOpen(true)}
                className={`flex items-center gap-2 ps-1 py-1 min-h-[36px] rounded-full bg-slate-900 border border-slate-700 hover:border-brand-500/60 transition-colors shrink-0 cursor-pointer max-w-[170px] sm:max-w-[220px] ${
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
                className={`items-center gap-1.5 sm:gap-2 px-3 sm:px-4 py-2 min-h-[36px] text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer bg-brand-600 hover:bg-brand-500 text-white ${
                  futures ? 'hidden md:flex' : 'flex'
                }`}
              >
                <Wallet className="w-4 h-4 shrink-0" />
                {guestWallet ? (
                  <span dir="ltr" className="font-mono-num max-w-[110px] sm:max-w-none truncate">
                    {guestWallet}
                  </span>
                ) : (
                  <span>{tr('ورود / اتصال', 'Sign in')}</span>
                )}
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Mobile: the Trade / Earn menu floats above the bottom bar */}
      {openMenu && (
        <div className="md:hidden fixed inset-0 z-[39] bg-black/50 backdrop-blur-[2px]" onClick={() => setOpenMenu(null)}>
          <div
            data-nav-sheet
            role={sheetView ? 'dialog' : 'menu'}
            onClick={(e) => e.stopPropagation()}
            className="absolute inset-x-3 bottom-[calc(4.25rem+env(safe-area-inset-bottom))] rounded-3xl border border-slate-800 bg-[#111827] p-3 shadow-2xl shadow-black/60"
          >
            <div className="flex items-center justify-between px-1 pb-2">
              {sheetView ? (
                <button type="button" onClick={() => setSheetView(null)} className="flex min-h-8 cursor-pointer items-center gap-1 text-sm font-semibold text-white">
                  <ChevronLeft className="h-4 w-4 text-slate-400 rtl:rotate-180" />
                  {groups.trade.items.find((i) => i.markets === sheetView)?.label}
                </button>
              ) : (
                <span className="text-sm font-semibold text-white">{groups[openMenu].label}</span>
              )}
              <button type="button" onClick={() => setOpenMenu(null)} aria-label={L('بستن', 'Close')} className="grid place-items-center w-8 h-8 rounded-full text-slate-400 hover:text-white hover:bg-slate-800">
                <X className="w-4 h-4" />
              </button>
            </div>
            {sheetView ? (
              <MarketMenu key={sheetView} view={sheetView} onPick={pickMarket} className="h-[min(440px,60dvh)]" />
            ) : (
              <div className="grid grid-cols-2 gap-2">
                {groups[openMenu].items.map((item) => {
                  const Icon = item.icon;
                  const active = item.id === activeSection;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="menuitem"
                      disabled={item.soon}
                      onClick={() => pickItem(item)}
                      className={`relative flex flex-col items-start gap-2 rounded-2xl border p-3 text-start transition-colors ${
                        active
                          ? 'border-brand-500/60 bg-brand-500/10'
                          : item.soon
                            ? 'border-slate-800 bg-slate-900/40 opacity-60'
                            : 'border-slate-800 bg-slate-900 hover:border-slate-600'
                      }`}
                    >
                      <span className={`grid place-items-center w-9 h-9 rounded-xl ${active ? 'bg-brand-500/20 text-brand-300' : 'bg-slate-800 text-slate-300'}`}>
                        <Icon className="w-[18px] h-[18px]" />
                      </span>
                      <span className="text-sm font-semibold text-white">{item.label}</span>
                      <span className="text-[11px] leading-snug text-slate-400">{item.hint}</span>
                      {item.soon && (
                        <span className="absolute top-2.5 end-2.5 rounded-full bg-slate-800 px-2 py-0.5 text-[10px] font-medium text-slate-300">{soonLabel}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Fixed Mobile Bottom Navigation (sibling outside <header> so backdrop-filter never traps fixed positioning) */}
      <nav
        aria-label={L('منوی اصلی', 'Main menu')}
        data-mobile-nav
        className={`md:hidden fixed bottom-0 inset-x-0 z-40 bg-[#0B0F19]/95 backdrop-blur-md border-t border-slate-800 px-1 py-1.5 pb-[max(0.375rem,env(safe-area-inset-bottom))] grid ${
          isAdmin ? 'grid-cols-5' : showP2P ? 'grid-cols-4' : 'grid-cols-3'
        } gap-0.5`}
      >
        <MobileTab icon={Briefcase} label={walletLabel} active={activeSection === 'portfolio' && !openMenu} onClick={() => { setOpenMenu(null); onSelectSection('portfolio'); }} />
        {(Object.keys(groups) as MenuGroup[]).map((g) => (
          <MobileTab
            key={g}
            icon={groups[g].icon}
            label={groups[g].label}
            active={openMenu ? openMenu === g : activeGroup === g}
            caret
            onClick={() => setOpenMenu(openMenu === g ? null : g)}
          />
        ))}
        {showP2P && <a
          href="/p2p"
          className="relative min-h-[48px] flex flex-col items-center justify-center gap-1 px-1 py-1 text-[11px] leading-tight font-medium rounded-lg text-slate-400 hover:text-slate-200"
        >
          <Users className="w-5 h-5 shrink-0" />
          <UnreadDot n={p2pUnread} className="top-0.5 start-1/2 ms-1.5" />
          <span className="truncate max-w-full">{p2pLabel}</span>
        </a>}
        {isAdmin && (
          <MobileTab icon={SlidersHorizontal} label={L('مدیریت', 'Admin')} active={activeSection === 'admin' && !openMenu} onClick={() => { setOpenMenu(null); onSelectSection('admin'); }} />
        )}
      </nav>
    </>
  );
}

function DeskLink({
  active,
  open,
  children,
  ...rest
}: { active: boolean; open?: boolean; children: React.ReactNode } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      {...rest}
      className={`flex items-center gap-1.5 py-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer border-b-2 ${
        active ? 'text-brand-400 border-brand-400' : open ? 'text-slate-100 border-transparent' : 'text-slate-400 border-transparent hover:text-slate-100'
      }`}
    >
      {children}
    </button>
  );
}

const POINT_MS = 120;

function MenuRow({
  item,
  active,
  shown,
  soonLabel,
  onPick,
  onPoint,
}: {
  item: MenuItem;
  active: boolean;
  /** its market list is the one beside the menu */
  shown?: boolean;
  soonLabel: string;
  onPick: () => void;
  /** the mouse rests on the entry, or the keyboard reaches it */
  onPoint?: () => void;
}) {
  const Icon = item.icon;
  // a short rest, so that crossing an entry on the way to the market list does not change the list
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      role={shown === undefined ? 'menuitem' : undefined}
      disabled={item.soon}
      onClick={onPick}
      onFocus={onPoint}
      onPointerEnter={onPoint && (() => (timer.current = setTimeout(onPoint, POINT_MS)))}
      onPointerLeave={() => clearTimeout(timer.current)}
      className={`w-full flex items-center gap-3 rounded-xl px-3 py-2.5 text-start transition-colors ${
        active ? 'bg-brand-500/10' : shown ? 'bg-slate-800/70 cursor-pointer' : item.soon ? 'opacity-55 cursor-default' : 'hover:bg-slate-800/70 cursor-pointer'
      }`}
    >
      <span className={`grid place-items-center w-9 h-9 shrink-0 rounded-xl ${active ? 'bg-brand-500/20 text-brand-300' : 'bg-slate-800 text-slate-300'}`}>
        <Icon className="w-[18px] h-[18px]" />
      </span>
      <span className="flex-1 min-w-0">
        <span className={`block text-sm font-semibold ${active ? 'text-brand-300' : 'text-white'}`}>{item.label}</span>
        <span className="block text-xs font-normal text-slate-400 truncate">{item.hint}</span>
      </span>
      {item.soon && <span className="rounded-full bg-slate-800 px-2 py-0.5 text-[10px] font-medium text-slate-300">{soonLabel}</span>}
      {item.markets && <ChevronRight className={`h-4 w-4 shrink-0 rtl:rotate-180 ${shown ? 'text-slate-200' : 'text-slate-600'}`} />}
    </button>
  );
}

function MobileTab({
  icon: Icon,
  label,
  active,
  caret,
  onClick,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  active: boolean;
  caret?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-haspopup={caret ? 'menu' : undefined}
      className={`min-h-[48px] flex flex-col items-center justify-center gap-1 px-1 py-1 text-[11px] leading-tight font-medium rounded-lg transition-colors cursor-pointer ${
        active ? 'text-brand-400 bg-brand-500/10' : 'text-slate-400 hover:text-slate-200'
      }`}
    >
      <Icon className="w-5 h-5 shrink-0" />
      <span className="flex items-center gap-0.5 truncate max-w-full">
        {label}
        {caret && <ChevronDown className="w-3 h-3 shrink-0 opacity-70" />}
      </span>
    </button>
  );
}
