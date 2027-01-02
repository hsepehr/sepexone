import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight, BadgeCheck, ChevronDown, CircleDollarSign, CreditCard, Droplets, ExternalLink, Gift, HandHeart, Handshake, LayoutDashboard, Landmark, ListChecks, MessageSquare, PiggyBank, Plug, Repeat, ScrollText, Search, Sparkles, Users, Wallet, WalletCards,
} from 'lucide-react';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { t } from '../../i18n/translations';
import { Badge, cx, Input, LangProvider, useL } from '../../p2p/ui';
import { AdminCardsPanel } from '../AdminCardsPanel';
import { AdminBscPanel } from '../AdminBscPanel';
import { AdminFuturesPanel } from '../AdminFuturesPanel';
import { AdminCharityPanel } from '../AdminCharityPanel';
import { AdminGiftsPanel } from '../AdminGiftsPanel';
import { AdminCrossChainPanel } from '../AdminCrossChainPanel';
import { AdminHotWalletPanel } from '../AdminHotWalletPanel';
import { AdminKycPayoutsPanel } from '../AdminKycPayoutsPanel';
import { AdminListingsPanel } from '../AdminListingsPanel';
import { AdminMessagesPanel } from '../AdminMessagesPanel';
import { AdminPanelView } from '../AdminPanelView';
import { AdminPartnerApiPanel } from '../AdminPartnerApiPanel';
import { AdminPointsPanel } from '../AdminPointsPanel';
import { AdminProfilePanel } from '../AdminProfilePanel';
import { AdminSecurityPanel } from '../AdminSecurityPanel';
import { AdminSpotPanel } from '../AdminSpotPanel';
import { AdminTokensPanel } from '../AdminTokensPanel';
import { AdminTransfersPanel } from '../AdminTransfersPanel';
import { AdminWithdrawalsPanel } from '../AdminWithdrawalsPanel';
import { AccountModal } from './AccountModal';
import { OverviewPage, type Overview } from './OverviewPage';
import { TransactionsPage, TxModal, type Tx } from './TransactionsPage';
import { TreasuryPage, type Treasury } from './TreasuryPage';
import { NavProvider, PageTitle, useLoad, type ConsoleNav, type Owner, type Section, type TxFilter } from './ui';

const TAB_KEY = 'sepex_admin_tab';
const SECTIONS: Section[] = ['overview', 'treasury', 'transactions', 'withdrawals', 'kyc', 'listings', 'users', 'messages', 'wallets', 'markets', 'staking', 'projects', 'transfers', 'swap', 'cards', 'points', 'gifts', 'charity', 'tokens'];

/** ?section=admin&tab=treasury opens that section; otherwise the one used last in this browser tab. */
function firstSection(): Section {
  let s: string | null = null;
  try {
    s = new URLSearchParams(window.location.search).get('tab') || sessionStorage.getItem(TAB_KEY);
  } catch {
    /* storage blocked */
  }
  return SECTIONS.includes(s as Section) ? (s as Section) : 'overview';
}

/** The exchange's admin area: one section at a time, so only what is open is loaded. */
export function AdminConsole() {
  const { language, user, isAdmin } = useAuthBridge();
  if (!isAdmin || !user) {
    const labels = t(language).admin;
    return (
      <div className="mx-auto max-w-xl px-4 py-16">
        <div className="space-y-2 rounded-2xl border border-[#1c2742] bg-[#0d1424] p-6 text-center">
          <h2 className="text-base font-semibold text-rose-400">{labels.title}</h2>
          <p className="text-xs text-slate-400">{labels.unauthorized}</p>
        </div>
      </div>
    );
  }
  return (
    <LangProvider value={language === 'fa' ? 'fa' : 'en'}>
      <Console />
    </LangProvider>
  );
}

function Console() {
  const { L, fa } = useL();
  const { stakingWithdrawals } = useAuthBridge();
  const [section, setSection] = useState<Section>(firstSection);
  const [menu, setMenu] = useState(false);
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<TxFilter>({ kind: 'all' });
  const [account, setAccount] = useState<Owner | null>(null);
  const [tx, setTx] = useState<Tx | null>(null);
  const [managed, setManaged] = useState('');
  const top = useRef<HTMLDivElement>(null);

  // the same address as the dashboard's first view, so the menu numbers cost no extra query
  const counts = useLoad<Overview>('/api/admin/console/overview?period=day');
  const treasury = useLoad<Treasury>('/api/admin/console/treasury');
  const prices = useMemo(() => new Map((treasury.data?.assets ?? []).map((a) => [a.asset, a.usd])), [treasury.data]);
  const stakingQueue = stakingWithdrawals.filter((w) => w.status === 'pending').length;

  const go = useCallback((s: Section) => {
    setSection(s);
    setMenu(false);
    setAccount(null);
    setTx(null);
    try {
      sessionStorage.setItem(TAB_KEY, s);
    } catch {
      /* storage blocked */
    }
    top.current?.scrollIntoView({ block: 'start' });
  }, []);
  const nav = useMemo<ConsoleNav>(
    () => ({
      go: (s) => {
        setQ('');
        go(s);
      },
      openAccount: (o) => {
        setTx(null);
        setAccount(o);
      },
      openTransactions: (f) => {
        setQ('');
        setFilter(f);
        go('transactions');
      },
      search: (x) => {
        setQ(x);
        go('transactions');
      },
      manageUser: (u) => {
        setManaged(u);
        go('users');
      },
    }),
    [go],
  );

  const o = counts.data?.open ?? {};
  type Item = [Section, string, React.ComponentType<{ className?: string }>, number?];
  const groups: Array<[string, Item[]]> = [
    [
      L('Monitor', 'نظارت'),
      [
        ['overview', L('Dashboard', 'داشبورد'), LayoutDashboard],
        ['treasury', L('Treasury and balances', 'خزانه و بیلانس‌ها'), Landmark],
        ['transactions', L('Transactions', 'تراکنش‌ها'), ScrollText],
      ],
    ],
    [
      L('Requests', 'درخواست‌ها'),
      [
        ['withdrawals', L('Withdrawals', 'برداشت‌ها'), CreditCard, (o.withdrawals_review ?? 0) + (o.withdrawals_failed ?? 0)],
        ['kyc', L('Identity checks', 'احراز هویت'), BadgeCheck, o.kyc_submitted],
        ['cards', L('Virtual cards', 'کارت‌های مجازی'), WalletCards, o.card_orders_open],
        ['listings', L('Project listings', 'لیست پروژه‌ها'), ListChecks, o.listings_pending],
      ],
    ],
    [
      L('Users', 'کاربران'),
      [
        ['users', L('Security and profile', 'امنیت و پروفایل'), Users],
        ['messages', L('Messages', 'پیام‌ها'), MessageSquare],
      ],
    ],
    [
      L('Settings', 'تنظیمات'),
      [
        ['wallets', L('Hot wallets', 'هات‌والت‌ها'), Wallet],
        ['markets', L('Tokens and markets', 'توکن‌ها و بازارها'), Repeat],
        ['tokens', L('TON tokens page', 'صفحهٔ توکن‌های TON'), CircleDollarSign],
        ['staking', L('Staking', 'استیکینگ'), PiggyBank, stakingQueue],
        ['points', L('Points and tasks', 'پوینت و تسک'), Sparkles],
        ['gifts', L('Leema Gift', 'لیما گیفت'), Gift],
        ['charity', L('Charity', 'خیریه'), HandHeart],
        ['projects', L('Project API', 'API پروژه‌ها'), Plug],
        ['transfers', L('Internal transfers', 'انتقال داخلی'), ArrowLeftRight],
        ['swap', L('Swap and pools', 'سواپ و استخر'), Droplets],
      ],
    ],
  ];
  const items = groups.flatMap(([, list]) => list);
  const title = items.find(([id]) => id === section)?.[1];
  const waiting = items.reduce((s, i) => s + (i[3] || 0), 0);

  const menuList = (grid: boolean) =>
    groups.map(([name, list]) => (
      <div key={name}>
        <div className="px-3 pb-1 text-[11px] font-bold text-slate-500">{name}</div>
        <div className={grid ? 'grid grid-cols-2 gap-1' : 'space-y-0.5'}>
          {list.map(([id, label, Icon, n]) => (
            <button
              key={id}
              type="button"
              aria-current={section === id ? 'page' : undefined}
              onClick={() => nav.go(id)}
              className={cx('flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-start text-sm cursor-pointer', section === id ? 'bg-[#16213a] text-white' : 'text-slate-400 hover:bg-[#111a2e] hover:text-white')}
            >
              <Icon className="h-4 w-4 flex-none" />
              <span className="min-w-0 flex-1 truncate">{label}</span>
              {n ? <Badge tone="yellow">{n}</Badge> : null}
            </button>
          ))}
        </div>
      </div>
    ));
  const p2pLink = (
    <a href="/p2p/admin" className="flex items-center gap-2.5 rounded-xl border border-brand-800 bg-brand-950/40 px-3 py-2.5 text-sm font-bold text-brand-300 hover:bg-brand-950">
      <Handshake className="h-4 w-4" />
      <span className="flex-1">{L('P2P admin panel', 'پنل ادمین P2P')}</span>
      {o.p2p_appeals ? <Badge tone="red">{o.p2p_appeals}</Badge> : null}
      <ExternalLink className="h-3.5 w-3.5" />
    </a>
  );

  return (
    <NavProvider value={nav}>
      <div ref={top} className="mx-auto flex max-w-[1440px] scroll-mt-16 flex-col md:flex-row">
        <aside className="hidden w-60 flex-none border-e border-[#1c2742] md:block">
          <nav aria-label={L('Admin sections', 'بخش‌های مدیریت')} className="sticky top-16 max-h-[calc(100vh-64px)] space-y-4 overflow-y-auto p-3">
            {menuList(false)}
            {p2pLink}
          </nav>
        </aside>

        <div className="min-w-0 flex-1 space-y-5 p-4 pb-28 md:p-6 md:pb-10">
          <div className="md:hidden">
            <button
              type="button"
              aria-expanded={menu}
              onClick={() => setMenu(!menu)}
              className="flex w-full items-center justify-between gap-3 rounded-xl border border-[#1c2742] bg-[#0d1424] px-4 py-3 text-sm font-bold cursor-pointer"
            >
              <span>{title}</span>
              <span className="flex items-center gap-2 text-xs font-normal text-slate-400">
                {waiting ? <Badge tone="yellow">{waiting}</Badge> : null}
                {L('All sections', 'همه بخش‌ها')}
                <ChevronDown className={cx('h-4 w-4 transition-transform', menu && 'rotate-180')} />
              </span>
            </button>
            {menu && (
              <nav className="mt-2 space-y-3 rounded-xl border border-[#1c2742] bg-[#0d1424] p-3">
                {menuList(true)}
                {p2pLink}
              </nav>
            )}
          </div>

          <form
            role="search"
            onSubmit={(e) => {
              e.preventDefault();
              const x = text.trim();
              if (!x) return;
              if (/^\d{8}$/.test(x) || /^[^\s/]+@[^\s/]+$/.test(x)) nav.openAccount({ user: x });
              else nav.search(x);
            }}
            className="relative"
          >
            <Search className="pointer-events-none absolute start-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
            <Input
              value={text}
              onChange={(e) => setText(e.target.value)}
              className="!ps-10"
              aria-label={L('Search', 'جستجو')}
              placeholder={L('Transaction number, hash or link; account number or email', 'شماره، هش یا لینک تراکنش؛ شماره حساب یا ایمیل')}
            />
          </form>

          {section === 'overview' && <OverviewPage treasury={treasury} stakingQueue={stakingQueue} />}
          {section === 'treasury' && <TreasuryPage treasury={treasury} />}
          {section === 'transactions' && <TransactionsPage filter={filter} onFilter={setFilter} q={q} onOpen={setTx} />}
          {!['overview', 'treasury', 'transactions'].includes(section) && <PageTitle>{title}</PageTitle>}
          {section === 'withdrawals' && <AdminWithdrawalsPanel fa={fa} />}
          {section === 'kyc' && <AdminKycPayoutsPanel fa={fa} part="kyc" />}
          {section === 'cards' && <AdminCardsPanel fa={fa} />}
          {section === 'listings' && <AdminListingsPanel fa={fa} />}
          {section === 'users' && (
            <>
              <AdminSecurityPanel key={`s${managed}`} fa={fa} user={managed} />
              <AdminProfilePanel key={`p${managed}`} fa={fa} user={managed} />
            </>
          )}
          {section === 'messages' && <AdminMessagesPanel fa={fa} />}
          {section === 'wallets' && (
            <>
              <AdminHotWalletPanel fa={fa} />
              <AdminBscPanel fa={fa} />
              <AdminFuturesPanel fa={fa} />
            </>
          )}
          {section === 'markets' && <AdminSpotPanel fa={fa} />}
          {section === 'tokens' && <AdminTokensPanel fa={fa} />}
          {section === 'staking' && <AdminPanelView part="staking" />}
          {section === 'points' && <AdminPointsPanel fa={fa} />}
          {section === 'gifts' && <AdminGiftsPanel fa={fa} />}
          {section === 'charity' && <AdminCharityPanel fa={fa} />}
          {section === 'projects' && (
            <>
              <AdminPartnerApiPanel fa={fa} />
              <AdminKycPayoutsPanel fa={fa} part="senders" />
            </>
          )}
          {section === 'transfers' && <AdminTransfersPanel fa={fa} />}
          {section === 'swap' && (
            <>
              <AdminCrossChainPanel fa={fa} />
              <AdminPanelView part="swap" />
            </>
          )}
        </div>
      </div>
      {account && <AccountModal key={JSON.stringify(account)} owner={account} prices={prices} onClose={() => setAccount(null)} />}
      {tx && <TxModal key={`${tx.kind}${tx.row}`} tx={tx} onClose={() => setTx(null)} />}
    </NavProvider>
  );
}
