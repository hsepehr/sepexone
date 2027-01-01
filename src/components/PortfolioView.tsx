import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowDownLeft,
  ArrowDownToLine,
  ArrowLeftRight,
  ArrowUpFromLine,
  ArrowUpRight,
  Check,
  Coins,
  Copy,
  CreditCard,
  ExternalLink,
  Eye,
  EyeOff,
  Layers,
  Lock,
  History,
  RefreshCw,
  Repeat,
  ScanSearch,
  Wallet,
} from 'lucide-react';
import { useAuthBridge } from '../context/AuthBridgeContext';
import { authedPost } from '../firebase';
import { formatUnits } from '../lib/units';
import { TokenIcon } from './swap/TokenIcon';
import { chainLogo, guessLogo } from './swap/tokens';
import { fmtUsd, shortAddr, useAssetMeta } from './portfolio/assetMeta';
import { useEvmPrices } from './portfolio/usdPrices';
import { useExchangeFunds, type AccountMove } from './portfolio/useExchangeFunds';
import { useTonVerify } from './portfolio/useTonVerify';
import { Segmented } from './portfolio/Sheet';
import { useVirtualCards, VirtualCardsSheet } from './cards/VirtualCards';
import { StakingRewardsCard } from './portfolio/StakingRewardsCard';
import { WalletCard, WalletCardHeader } from './portfolio/WalletCard';
import { DepositSheet } from './portfolio/DepositSheet';
import { WithdrawSheet } from './portfolio/WithdrawSheet';
import { useEvmVerify } from './portfolio/useEvmVerify';
import { usePendingDeposits } from './portfolio/usePendingDeposits';
import { TransferSheet } from './portfolio/TransferSheet';
import { TxSearch } from './portfolio/TxSearch';
import { TxSheet, type OpenTx, type StatusOf } from './portfolio/TxSheet';
import { words } from '../lib/charity';
import { giftName } from '../lib/gifts';
import { explorerTx } from '../lib/explorer';
import { dateLocale, tr, trPair } from '../i18n';

type SheetKind = 'deposit' | 'withdraw' | 'transfer' | 'card' | null;

const STATUS: Record<string, { fa: string; en: string; tone: 'ok' | 'wait' | 'bad' }> = {
  pending_delay: {
    fa: 'تأخیر امنیتی ۲۴ ساعته',
    en: '24h security delay',
    tone: 'wait',
  },
  review: { fa: 'در انتظار بررسی', en: 'In review', tone: 'wait' },
  approved: { fa: 'در صف پرداخت', en: 'Queued', tone: 'wait' },
  signing: { fa: 'در حال ارسال', en: 'Sending', tone: 'wait' },
  completed: { fa: 'انجام شد', en: 'Completed', tone: 'ok' },
  confirming: { fa: 'در انتظار تأیید شبکه', en: 'Waiting for the network', tone: 'wait' },
  confirmed: { fa: 'انجام شد', en: 'Confirmed', tone: 'ok' },
  pending: { fa: 'در انتظار', en: 'Pending', tone: 'wait' },
  failed: { fa: 'ناموفق', en: 'Failed', tone: 'bad' },
  cancelled: { fa: 'لغو شد', en: 'Cancelled', tone: 'bad' },
  rejected: {
    fa: 'رد شد (مبلغ برگشت)',
    en: 'Rejected (refunded)',
    tone: 'bad',
  },
  credited: { fa: 'انجام شد', en: 'Completed', tone: 'ok' },
  manual_credited: { fa: 'انجام شد', en: 'Completed', tone: 'ok' },
  accepted: { fa: 'انجام شد', en: 'Completed', tone: 'ok' },
  below_minimum: { fa: 'کمتر از حداقل واریز', en: 'Below the minimum deposit', tone: 'bad' },
  disabled_asset: { fa: 'واریز این توکن خاموش است', en: 'Deposits of this token are off', tone: 'bad' },
  unmatched: { fa: 'در انتظار بررسی', en: 'In review', tone: 'wait' },
  expired: { fa: 'برگشت خورد', en: 'Refunded', tone: 'bad' },
  refunded: { fa: 'برگشت خورد', en: 'Refunded', tone: 'bad' },
  pending_payment: { fa: 'در انتظار پرداخت', en: 'Waiting for payment', tone: 'wait' },
  paid: { fa: 'پرداخت شد', en: 'Paid', tone: 'wait' },
  appeal: { fa: 'اعتراض', en: 'Appeal', tone: 'wait' },
};

const statusOf: StatusOf = (s) => (STATUS[s] ? { name: trPair(STATUS[s]), tone: STATUS[s].tone } : { name: s, tone: 'wait' });

const TX_LABEL: Record<string, { fa: string; en: string }> = {
  SWAP: { fa: 'سواپ', en: 'Swap' },
  FUTURES_DEPOSIT: { fa: 'واریز به حساب فیوچرز', en: 'Futures deposit' },
  FUTURES_WITHDRAW: { fa: 'برداشت از حساب فیوچرز', en: 'Futures withdrawal' },
  ADD_LP: { fa: 'افزودن نقدینگی', en: 'Add liquidity' },
  CREATE_POOL: { fa: 'ساخت استخر', en: 'Create pool' },
  STAKE: { fa: 'استیک', en: 'Stake' },
  UNSTAKE: { fa: 'آن‌استیک', en: 'Unstake' },
};

/** What the ledger calls a move -> what the user calls it. */
const MOVE_LABEL: Record<AccountMove['what'], { fa: string; en: string }> = {
  deposit: { fa: 'واریز', en: 'Deposit' },
  buy: { fa: 'خرید اسپات', en: 'Spot purchase' },
  sell: { fa: 'فروش اسپات', en: 'Spot sale' },
  p2p_buy: { fa: 'خرید P2P', en: 'P2P purchase' },
  p2p_sell: { fa: 'فروش P2P', en: 'P2P sale' },
  card_issue: { fa: 'کارت مجازی جدید', en: 'New virtual card' },
  card_topup: { fa: 'شارژ کارت', en: 'Card top-up' },
  project_hold: { fa: 'ارسال از پروژه', en: 'Sent from a project' },
  stake: { fa: 'استیک', en: 'Stake' },
  unstake: { fa: 'آن‌استیک', en: 'Unstake' },
  staking_reward: { fa: 'پاداش استیکینگ', en: 'Staking reward' },
  fee: { fa: 'کارمزد لیست شدن', en: 'Listing fee' },
  project_liquidity: { fa: 'نقدینگی پروژه', en: 'Project liquidity' },
  admin_adjustment: { fa: 'اصلاح موجودی', en: 'Balance correction' },
};
/** Those with a page of their own on the server (steps, balance after). */
const MOVE_KIND: Partial<Record<AccountMove['what'], 'deposit' | 'p2p' | 'project'>> = { deposit: 'deposit', p2p_buy: 'p2p', p2p_sell: 'p2p', project_hold: 'project' };

function toNum(s: string | number | undefined | null): number {
  if (s === undefined || s === null) return 0;
  const n = typeof s === 'number' ? s : parseFloat(String(s).replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
}

function fmtAmt(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '0';
  const a = Math.abs(n);
  if (a < 0.0001) return n.toPrecision(2);
  return n.toLocaleString('en-US', {
    maximumFractionDigits: a >= 1000 ? 2 : a >= 1 ? 4 : 6,
  });
}

function toDate(v: unknown): Date | null {
  if (!v) return null;
  if (v instanceof Date) return v;
  if (typeof v === 'string' || typeof v === 'number') {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const o = v as { toDate?: () => Date; seconds?: number };
  if (typeof o.toDate === 'function') return o.toDate();
  if (typeof o.seconds === 'number') return new Date(o.seconds * 1000);
  return null;
}

interface AssetRow {
  key: string;
  symbol: string;
  name: string;
  logo?: string;
  fallback?: string;
  badge?: string;
  amount: number;
  amountText: string;
  usd: number;
  extra?: React.ReactNode;
}

interface ActivityItem {
  key: string;
  icon: 'in' | 'out' | 'swap' | 'other';
  title: string;
  sub: string;
  /** transfers: the other person, always readable in full, and the note */
  name?: string;
  note?: string;
  amount: string;
  positive: boolean;
  status?: string;
  when: Date | null;
  href?: string;
  onCancel?: () => void;
  open: OpenTx;
}

export function PortfolioView() {
  const {
    language,
    user,
    evmAddress,
    tonAddress,
    tonBalance,
    jettonBalances,
    evmBalances,
    orderlyUsdcBalance,
    balancesLoading,
    refreshBalances,
    txHistory,
    setAuthModalOpen,
  } = useAuthBridge();
  const L = tr;
  const meta = useAssetMeta();
  const funds = useExchangeFunds();
  const cards = useVirtualCards(funds);
  const ton = useTonVerify(funds.wallets, funds.load);
  const evm = useEvmVerify(funds.wallets, funds.load);
  const pending = usePendingDeposits(user?.uid, funds);

  const [sheet, setSheet] = useState<SheetKind>(null);
  const [withdrawAsset, setWithdrawAsset] = useState<string | undefined>();
  const [tab, setTab] = useState<'exchange' | 'wallets'>('exchange');
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem('sepex.hideBalances') === '1';
    } catch {
      return false;
    }
  });
  const [copied, setCopied] = useState(false);
  const [openTx, setOpenTx] = useState<OpenTx | null>(null);
  const [showAllActivity, setShowAllActivity] = useState(false);
  const [cancelError, setCancelError] = useState('');

  useEffect(() => {
    try {
      localStorage.setItem('sepex.hideBalances', hidden ? '1' : '0');
    } catch {
      /* private mode */
    }
  }, [hidden]);

  const mask = (s: string) => (hidden ? '••••' : s);

  const openSheet = (k: Exclude<SheetKind, null>, asset?: string) => {
    if (!user) {
      setAuthModalOpen(true);
      return;
    }
    setWithdrawAsset(asset);
    setSheet(k);
  };
  const { setVerifyMsg: setTonMsg } = ton;
  const { setVerifyMsg: setEvmMsg } = evm;
  const closeSheet = useCallback(() => {
    setSheet(null);
    setTonMsg(null);
    setEvmMsg(null);
  }, [setTonMsg, setEvmMsg]);

  const refreshAll = () => {
    void refreshBalances();
    void funds.load();
  };

  /* ---------- Exchange account (custodial ledger) ---------- */
  const exchangeRows: AssetRow[] = useMemo(() => {
    const codes = new Set([...Object.keys(funds.available), ...Object.keys(funds.locked)]);
    const rows: AssetRow[] = [];
    for (const code of codes) {
      const av = funds.available[code] || 0n;
      const lk = funds.locked[code] || 0n;
      const p2p = funds.p2pLocked[code] || 0n;
      const stk = funds.staked[code] || 0n;
      const gift = funds.giftLocked[code] || 0n;
      const spot = lk - p2p - stk - gift;
      if (av + lk <= 0n) continue;
      const dec = funds.decimalsOf(code);
      const amount = toNum(formatUnits(av + lk, dec, 6));
      rows.push({
        key: `ex-${code}`,
        symbol: code,
        name: code === 'GRAM' ? 'Gram · TON' : code,
        logo: meta.logo(code),
        amount,
        amountText: formatUnits(av + lk, dec, 6),
        usd: amount * meta.price(code),
        extra:
          lk > 0n ? (
            <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5">
              {spot > 0n && (
                <span className="inline-flex items-center gap-1 text-amber-300/90">
                  <Lock className="w-3 h-3 shrink-0" />
                  {formatUnits(spot, dec, 4)} {L('در سفارش', 'in orders')}
                </span>
              )}
              {stk > 0n && (
                <span className="inline-flex items-center gap-1 text-brand-300/90">
                  <Lock className="w-3 h-3 shrink-0" />
                  {formatUnits(stk, dec, 4)} {L('در استیک', 'Staked')}
                </span>
              )}
              {gift > 0n && (
                <span className="inline-flex items-center gap-1 text-amber-300/90">
                  <Lock className="w-3 h-3 shrink-0" />
                  {formatUnits(gift, dec, 4)} {L('در لیما گیفت', 'in Leema Gift')}
                </span>
              )}
              {p2p > 0n && (
                <a href="/p2p#/ads" className="inline-flex items-center gap-1 text-amber-300 hover:underline">
                  <Lock className="w-3 h-3 shrink-0" />
                  {formatUnits(p2p, dec, 4)} {L('قفل در P2P', 'locked in P2P')}
                </a>
              )}
            </span>
          ) : undefined,
      });
    }
    return rows.sort((a, b) => b.usd - a.usd || b.amount - a.amount);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [funds.available, funds.locked, funds.p2pLocked, funds.giftLocked, funds.staked, funds.decimalsOf, meta, language]);

  /* ---------- On-chain wallets: scan, keep only balances > 0 ---------- */
  const tonRows: AssetRow[] = useMemo(() => {
    const rows: AssetRow[] = [];
    if (tonBalance && toNum(tonBalance.balance) > 0) {
      rows.push({
        key: 'ton-native',
        symbol: 'GRAM',
        name: 'Gram · TON',
        logo: chainLogo('TON'),
        amount: toNum(tonBalance.balance),
        amountText: fmtAmt(toNum(tonBalance.balance)),
        usd: tonBalance.usdValue || 0,
      });
    }
    for (const j of jettonBalances) {
      const amount = toNum(j.balance);
      if (amount <= 0) continue;
      rows.push({
        key: `jt-${j.address}`,
        symbol: j.symbol,
        name: j.name,
        logo: j.logoUrl,
        fallback: guessLogo('TON', j.address),
        amount,
        amountText: fmtAmt(amount),
        usd: j.usdValue || 0,
      });
    }
    return rows.sort((a, b) => b.usd - a.usd || b.amount - a.amount);
  }, [tonBalance, jettonBalances]);

  const evmPrice = useEvmPrices(evmBalances);
  const evmRows: AssetRow[] = useMemo(() => {
    const rows: AssetRow[] = [];
    for (const b of evmBalances) {
      const amount = toNum(b.balance);
      if (amount <= 0) continue;
      rows.push({
        key: `evm-${b.chainId}-${b.address}`,
        symbol: b.symbol,
        name: b.chainName,
        logo: guessLogo('EVM', b.address, b.chainId),
        badge: chainLogo(b.chainId),
        amount,
        amountText: fmtAmt(amount),
        usd: amount * (evmPrice(b.chainId, b.address) || meta.price(b.symbol)),
      });
    }
    return rows.sort((a, b) => b.usd - a.usd || b.amount - a.amount);
  }, [evmBalances, evmPrice, meta]);

  const futuresRows: AssetRow[] =
    orderlyUsdcBalance > 0
      ? [
          {
            key: 'futures-usdc',
            symbol: 'USDC',
            name: L('حساب فیوچرز', 'Futures account'),
            logo: guessLogo('EVM', '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', 42161),
            amount: orderlyUsdcBalance,
            amountText: fmtAmt(orderlyUsdcBalance),
            usd: orderlyUsdcBalance,
          },
        ]
      : [];

  const sum = (rows: AssetRow[]) => rows.reduce((s, r) => s + r.usd, 0);
  const exchangeUsd = sum(exchangeRows);
  const walletsUsd = sum(tonRows) + sum(evmRows) + sum(futuresRows);
  const totalUsd = exchangeUsd + walletsUsd;

  /* ---------- Activity: everything that moved money, newest first ---------- */
  const cancelWithdrawal = useCallback(
    async (id: string) => {
      setCancelError('');
      const r = await authedPost(`/api/withdrawals/${encodeURIComponent(id)}/cancel`, {});
      if (!r.ok) setCancelError(r.data.error || L('لغو نشد.', 'Could not cancel.'));
      void funds.load();
    },
    [funds]
  );

  const activity: ActivityItem[] = useMemo(() => {
    const items: ActivityItem[] = [];
    for (const p of pending.items) {
      const amount = `${formatUnits(p.amount, funds.decimalsOf(p.asset), 6)} ${p.asset}`;
      items.push({
        key: `pending-${p.id}`,
        icon: 'in',
        title: L('واریز', 'Deposit'),
        sub: p.network,
        amount: `+${amount}`,
        positive: true,
        status: 'confirming',
        when: new Date(p.at),
        href: p.hash ? explorerTx(p.network, p.hash) : undefined,
        open: { title: L('واریز', 'Deposit'), amount: `+${amount}`, status: 'confirming', network: p.network, hash: p.hash || '', href: p.hash ? explorerTx(p.network, p.hash) : undefined, when: new Date(p.at) },
      });
    }
    for (const m of funds.activity) {
      const fromFutures = m.what === 'deposit' && m.chain === 'FUTURES';
      const title = fromFutures ? L('انتقال از فیوچرز', 'Transfer from Futures') : trPair(MOVE_LABEL[m.what] ?? { fa: m.what, en: m.what });
      const plus = m.direction === 'in';
      const amount = `${plus ? '+' : '-'}${formatUnits(m.amount, m.decimals, 6)} ${m.asset}`;
      const quote = m.quote && `${formatUnits(m.quote.amount, m.quote.decimals, 6)} ${m.quote.asset}`;
      const kind = MOVE_KIND[m.what];
      const chain = fromFutures ? '' : m.chain ?? '';
      items.push({
        key: `move-${m.what}-${m.id}-${m.asset}`,
        icon: m.quote ? 'swap' : plus ? 'in' : 'out',
        title,
        sub: quote ? (plus ? L('پرداخت {0}', 'Paid {0}', quote) : L('دریافت {0}', 'Received {0}', quote)) : chain,
        amount,
        positive: plus,
        status: m.status,
        when: toDate(m.at),
        href: m.hash ? explorerTx(m.chain, m.hash) : undefined,
        open: kind
          ? { id: m.id, kind }
          : { title, amount, paid: plus && quote ? quote : undefined, received: !plus && quote ? quote : undefined, status: m.status, network: 'Sepex', hash: '', when: toDate(m.at) },
      });
    }
    for (const w of funds.withdrawals) {
      items.push({
        key: `wd-${w.id}`,
        icon: 'out',
        title: w.network === 'FUTURES' ? L('انتقال به فیوچرز', 'Transfer to Futures') : L('برداشت', 'Withdrawal'),
        sub: `${L('به', 'To')} ${shortAddr(w.toAddress)}`,
        amount: `-${formatUnits(w.netAmount, funds.decimalsOf(w.asset), 6)} ${w.asset}`,
        positive: false,
        status: w.status,
        when: toDate(w.createdAt),
        href: w.txHash ? explorerTx(w.network ?? 'TON', w.txHash) : undefined,
        onCancel: w.status === 'pending_delay' || w.status === 'review' ? () => void cancelWithdrawal(w.id) : undefined,
        open: { id: w.id, kind: 'withdrawal' },
      });
    }
    for (const t of funds.transfers) {
      const out = t.direction === 'out';
      items.push({
        key: `tr-${t.id}`,
        icon: out ? 'out' : 'in',
        title: out ? L('ارسال داخلی', 'Sent') : L('دریافت داخلی', 'Received'),
        sub: out ? L('به', 'To') : L('از', 'From'),
        name: t.counterparty.label,
        note: t.note || undefined,
        amount: `${out ? '-' : '+'}${formatUnits(t.amount, t.decimals, 6)} ${t.asset}`,
        positive: !out,
        status: t.status ?? 'completed',
        when: toDate(t.createdAt),
        open: { id: t.id },
      });
    }
    for (const g of funds.gifts) {
      const title = g.what === 'returned' ? L('برگشت لیما گیفت', 'Leema Gift returned') : giftName();
      const amount = `${formatUnits(g.amount, g.decimals, 6)} ${g.asset}`;
      items.push({
        key: `gift-${g.what}-${g.id}`,
        icon: g.what === 'sent' ? 'out' : 'in',
        title,
        sub: g.from ? L('از', 'From') : '',
        name: g.from || undefined,
        note: g.title,
        amount: `${g.what === 'sent' ? '-' : '+'}${amount}`,
        positive: g.what !== 'sent',
        status: 'completed',
        when: toDate(g.at),
        open: g.what === 'received' ? { id: g.id, kind: 'gift' } : { title, amount, status: 'completed', network: 'Sepex', hash: '', when: toDate(g.at) },
      });
    }
    for (const m of funds.charity) {
      const title = m.what === 'given' ? L('کمک به خیریه', 'Charity donation') : m.what === 'refund' ? L('برگشت کمک خیریه به شما', 'Charity donation returned to you') : m.what === 'payout' ? L('دریافت از خیریه', 'Received from charity') : L('برگشت به خیریه', 'Returned to charity');
      const amount = `${formatUnits(m.amount, m.decimals, 6)} ${m.asset}`;
      const positive = m.what === 'payout' || m.what === 'refund';
      items.push({
        key: `charity-${m.what}-${m.id}-${m.at}`,
        icon: positive ? 'in' : 'out',
        title,
        sub: '',
        note: words(m.title),
        amount: `${positive ? '+' : '-'}${amount}`,
        positive,
        status: 'completed',
        when: toDate(m.at),
        open: { title, amount, status: 'completed', network: 'Sepex', hash: '', when: toDate(m.at) },
      });
    }
    for (const tx of txHistory) {
      const lbl = TX_LABEL[tx.type] || { fa: tx.type, en: tx.type };
      const chain = tx.chain === 'ORDERLY' ? L('فیوچرز', 'Futures') : tx.chain;
      items.push({
        key: `tx-${tx.id}`,
        icon: tx.type === 'SWAP' ? 'swap' : tx.type === 'UNSTAKE' || tx.type === 'FUTURES_WITHDRAW' ? 'in' : 'other',
        title: trPair(lbl),
        sub: `${chain} · ${tx.assetIn}${tx.assetOut ? ` → ${tx.assetOut}` : ''}`,
        amount: `${tx.amountIn} ${tx.assetIn}`,
        positive: tx.type === 'UNSTAKE' || tx.type === 'FUTURES_WITHDRAW',
        status: tx.status,
        when: toDate(tx.createdAt),
        open: {
          title: trPair(lbl),
          amount: `${tx.amountIn} ${tx.assetIn}`,
          received: tx.assetOut && tx.amountOut ? `${tx.amountOut} ${tx.assetOut}` : undefined,
          status: tx.status,
          network: chain,
          hash: tx.txHash,
          href: tx.chain === 'TON' && /^([0-9a-f]{64}|[\w+/=-]{43,44})$/i.test(tx.txHash) ? explorerTx('TON', tx.txHash) : undefined,
          when: toDate(tx.createdAt),
        },
      });
    }
    return items.sort((a, b) => (b.when?.getTime() || 0) - (a.when?.getTime() || 0));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending.items, funds.activity, funds.withdrawals, funds.transfers, funds.gifts, funds.charity, funds.decimalsOf, txHistory, language, cancelWithdrawal]);

  const shownActivity = showAllActivity ? activity : activity.slice(0, 6);

  const copyAccount = () => {
    if (!funds.transferMe) return;
    void navigator.clipboard?.writeText(funds.transferMe.accountNo);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  const actions: Array<{
    id: Exclude<SheetKind, null>;
    label: string;
    icon: React.ReactNode;
    cls: string;
    /** a dot on the button: something about it needs a look */
    dot?: string;
  }> = [
    {
      id: 'deposit',
      label: L('واریز', 'Deposit'),
      icon: <ArrowDownToLine className="w-6 h-6" />,
      cls: 'bg-gradient-to-br from-brand-400 to-brand-600 text-white shadow-lg shadow-brand-500/25',
    },
    {
      id: 'withdraw',
      label: L('برداشت', 'Withdraw'),
      icon: <ArrowUpFromLine className="w-6 h-6" />,
      cls: 'bg-white/[0.07] text-sky-300 border border-white/[0.06]',
    },
    {
      id: 'transfer',
      label: L('انتقال', 'Transfer'),
      icon: <ArrowLeftRight className="w-6 h-6" />,
      cls: 'bg-white/[0.07] text-violet-300 border border-white/[0.06]',
    },
  ];
  // Not everyone has or wants a card, so it is a button here and not a card on the page.
  if (cards.offered) {
    actions.push({
      id: 'card',
      label: L('کارت', 'Card'),
      icon: <CreditCard className="w-6 h-6" />,
      cls: 'bg-white/[0.07] text-cyan-300 border border-white/[0.06]',
      dot: cards.alert === 'refused' ? 'bg-rose-500' : cards.alert === 'waiting' ? 'bg-amber-400' : undefined,
    });
  }

  const accountChip = (cls: string) =>
    funds.transferMe && (
      <button
        type="button"
        onClick={copyAccount}
        className={`${cls} items-center gap-1.5 ps-3 pe-2.5 py-1.5 rounded-full bg-white/[0.05] border border-white/[0.06] text-xs text-slate-300 hover:text-white cursor-pointer`}
        title={L('شماره حساب برای دریافت انتقال', 'Account no. for receiving transfers')}
      >
        <span>{L('شماره حساب', 'Account')}</span>
        <span dir="ltr" className="font-mono-num text-white tracking-wider">
          {funds.transferMe.accountNo}
        </span>
        {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
      </button>
    );

  const renderRow = (r: AssetRow, onClick?: () => void) => (
    <div
      key={r.key}
      onClick={onClick}
      className={`flex items-center gap-3 px-2 py-3 rounded-2xl transition-colors ${
        onClick ? 'hover:bg-white/[0.04] cursor-pointer' : 'hover:bg-white/[0.02]'
      }`}
    >
      <TokenIcon symbol={r.symbol} logoUrl={r.logo} fallbackUrl={r.fallback} size={42} badgeUrl={r.badge} />
      <div className="min-w-0 flex-1">
        <div className="font-semibold text-white truncate">
          <bdi>{r.symbol}</bdi>
        </div>
        <div className={`text-xs text-slate-400 ${r.extra ? '' : 'truncate'}`}>{r.extra ? r.extra : <bdi>{r.name}</bdi>}</div>
      </div>
      <div dir="ltr" className="text-end shrink-0">
        <div className="text-[13px] min-[360px]:text-[15px] font-semibold text-white font-mono-num">{mask(r.amountText)}</div>
        <div className="text-xs text-slate-400 font-mono-num">{r.usd > 0 ? mask(fmtUsd(r.usd)) : '—'}</div>
      </div>
    </div>
  );

  const GroupHeader = ({ icon, title, addr, total }: { icon: React.ReactNode; title: string; addr?: string; total?: number }) => (
    <div className="flex items-center justify-between gap-2 px-2 pt-3 pb-1">
      <div className="flex items-center gap-2 min-w-0">
        {icon}
        <span className="text-sm font-semibold text-slate-200">{title}</span>
        {addr && (
          <span dir="ltr" className="text-xs text-slate-500 font-mono-num truncate">
            {shortAddr(addr, 4, 4)}
          </span>
        )}
      </div>
      {total !== undefined && total > 0 && (
        <span dir="ltr" className="text-xs text-slate-400 font-mono-num">
          {mask(fmtUsd(total))}
        </span>
      )}
    </div>
  );

  const EmptyState = ({
    icon,
    title,
    body,
    cta,
  }: {
    icon: React.ReactNode;
    title: string;
    body: string;
    cta?: React.ReactNode;
  }) => (
    <div className="flex flex-col items-center text-center px-6 py-10">
      <div className="w-14 h-14 rounded-full bg-white/[0.04] flex items-center justify-center text-slate-500 mb-3">{icon}</div>
      <div className="text-sm font-semibold text-white">{title}</div>
      <p className="text-xs text-slate-400 mt-1 max-w-[300px] leading-relaxed">{body}</p>
      {cta && <div className="mt-4">{cta}</div>}
    </div>
  );

  const anyWallet = !!tonAddress || !!evmAddress;
  const walletRowsCount = tonRows.length + evmRows.length + futuresRows.length;

  return (
    <div className="relative min-h-[calc(100vh-64px)] px-3 sm:px-4 py-4 sm:py-10 pb-28 md:pb-12 overflow-hidden">
      <div
        aria-hidden
        className="pointer-events-none absolute left-1/2 top-0 -translate-x-1/2 w-[900px] h-[460px] rounded-full opacity-40 blur-3xl"
        style={{
          background: 'radial-gradient(closest-side, rgba(0,136,255,0.22), rgba(14,165,233,0.10), transparent)',
        }}
      />

      <div className="relative mx-auto w-full max-w-[1080px] space-y-4 sm:space-y-5">
        {/* ---------- Hero: total balance + wallet actions ---------- */}
        <WalletCard className="px-4 pt-4 pb-5 sm:px-8 sm:pt-7 sm:pb-8">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2 text-sm text-slate-400">
              <Wallet className="w-4 h-4 shrink-0" />
              {L('موجودی کل', 'Total balance')}
              <button
                type="button"
                onClick={() => setHidden((v) => !v)}
                className="p-1 rounded-full hover:bg-white/5 text-slate-500 hover:text-white cursor-pointer"
                aria-label={hidden ? L('نمایش موجودی', 'Show balances') : L('پنهان کردن موجودی', 'Hide balances')}
              >
                {hidden ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
            <div className="flex items-center gap-2">
              {accountChip('hidden sm:flex')}
              <button
                type="button"
                onClick={refreshAll}
                className="w-8 h-8 rounded-full flex items-center justify-center bg-white/[0.05] border border-white/[0.06] text-slate-300 hover:text-white cursor-pointer"
                aria-label={L('تازه‌سازی', 'Refresh')}
              >
                <RefreshCw className={`w-4 h-4 ${balancesLoading ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          <div className="sm:flex sm:items-end sm:justify-between sm:gap-6">
            <div className="mt-4 sm:mt-5 text-center sm:text-start">
              <div className="text-[40px] sm:text-[52px] leading-none font-bold text-white font-mono-num tracking-tight">
                <bdi>{hidden ? '$ ••••••' : fmtUsd(totalUsd)}</bdi>
              </div>
              <div className="mt-3 flex flex-wrap items-center justify-center sm:justify-start gap-2 text-xs">
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-brand-500/10 text-brand-300">
                  <Layers className="w-3.5 h-3.5" />
                  {L('حساب صرافی', 'Exchange')}{' '}
                  <span dir="ltr" className="font-mono-num">
                    {mask(fmtUsd(exchangeUsd))}
                  </span>
                </span>
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white/[0.06] text-slate-300">
                  <Wallet className="w-3.5 h-3.5" />
                  {L('کیف پول‌ها', 'Wallets')}{' '}
                  <span dir="ltr" className="font-mono-num">
                    {mask(fmtUsd(walletsUsd))}
                  </span>
                </span>
              </div>
              {accountChip('mx-auto mt-3 flex sm:hidden')}
            </div>

            {/* Wallet-style action buttons */}
            <div className={`mt-6 grid ${actions.length > 3 ? 'grid-cols-4' : 'grid-cols-3'} gap-1 sm:mt-7 sm:gap-5 sm:shrink-0`}>
              {actions.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  onClick={() => openSheet(a.id)}
                  className="group flex min-w-0 flex-col items-center gap-2 cursor-pointer"
                >
                  <span
                    className={`relative w-14 h-14 sm:w-[60px] sm:h-[60px] rounded-[20px] flex items-center justify-center transition-transform group-hover:-translate-y-0.5 group-active:scale-95 ${a.cls}`}
                  >
                    {a.icon}
                    {a.dot && <span className={`absolute -top-1 -end-1 h-3 w-3 rounded-full ring-2 ring-[#0B0F19] ${a.dot}`} />}
                  </span>
                  <span className="max-w-full text-center text-[11px] min-[360px]:text-xs sm:text-sm leading-tight font-semibold text-slate-200 group-hover:text-white">{a.label}</span>
                </button>
              ))}
            </div>
          </div>
        </WalletCard>

        {/* minmax(0,…) on phones too: without it the longest row sets the width and the cards run off the screen */}
        <div className="grid grid-cols-[minmax(0,1fr)] gap-4 sm:gap-5 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] items-start">
          {/* ---------- Assets ---------- */}
          <WalletCard className="px-4 pt-4 pb-2 sm:px-5 sm:pt-5 sm:pb-3">
            <WalletCardHeader
              icon={<Layers />}
              title={L('دارایی‌ها', 'Assets')}
              action={
                <div className="w-full sm:w-[280px]">
                  <Segmented
                    value={tab}
                    onChange={setTab}
                    options={[
                      { id: 'exchange', label: L('حساب صرافی', 'Exchange') },
                      { id: 'wallets', label: L('کیف پول‌ها', 'Wallets') },
                    ]}
                  />
                </div>
              }
            />

            <div className="-mx-2 mt-2 min-h-[220px]">
              {tab === 'exchange' ? (
                !user ? (
                  <EmptyState
                    icon={<Wallet className="w-6 h-6" />}
                    title={L('وارد حساب شوید', 'Sign in')}
                    body={L('برای دیدن موجودی حساب صرافی و واریز و برداشت، وارد حساب خود شوید.', 'Sign in to see your exchange balance, deposit and withdraw.')}
                    cta={
                      <button
                        type="button"
                        onClick={() => setAuthModalOpen(true)}
                        className="px-5 py-2.5 rounded-full bg-gradient-to-r from-brand-600 to-brand-500 text-white text-sm font-semibold cursor-pointer"
                      >
                        {L('ورود', 'Sign in')}
                      </button>
                    }
                  />
                ) : exchangeRows.length === 0 ? (
                  <EmptyState
                    icon={<Coins className="w-6 h-6" />}
                    title={
                      funds.loaded
                        ? L('حساب صرافی خالی است', 'Your exchange account is empty')
                        : L('در حال بارگذاری…', 'Loading…')
                    }
                    body={L('با واریز از کیف پول TON، موجودی شما اینجا نمایش داده می‌شود و می‌توانید معامله، برداشت یا انتقال کنید.', 'Deposit from your TON wallet; your balance appears here and you can trade, withdraw or transfer it.')}
                    cta={
                      funds.loaded && (
                        <button
                          type="button"
                          onClick={() => openSheet('deposit')}
                          className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-gradient-to-r from-brand-600 to-brand-500 text-white text-sm font-semibold cursor-pointer"
                        >
                          <ArrowDownToLine className="w-4 h-4" />
                          {L('اولین واریز', 'Make a deposit')}
                        </button>
                      )
                    }
                  />
                ) : (
                  <div className="space-y-0.5">
                    {exchangeRows.map((r) => renderRow(r, () => openSheet('withdraw', r.symbol)))}
                  </div>
                )
              ) : !anyWallet ? (
                <EmptyState
                  icon={<ScanSearch className="w-6 h-6" />}
                  title={L('کیف پولی وصل نیست', 'No wallet connected')}
                  body={L('کیف پول TON یا EVM خود را وصل کنید تا موجودی توکن‌ها خودکار اسکن شود.', 'Connect a TON or EVM wallet and its token balances are scanned automatically.')}
                  cta={
                    <button
                      type="button"
                      onClick={() => setAuthModalOpen(true)}
                      className="px-5 py-2.5 rounded-full bg-white/[0.07] border border-white/10 text-white text-sm font-semibold cursor-pointer"
                    >
                      {L('اتصال کیف پول', 'Connect wallet')}
                    </button>
                  }
                />
              ) : (
                <>
                  {tonAddress && (
                    <>
                      <GroupHeader
                        icon={<TokenIcon symbol="TON" logoUrl={chainLogo('TON')} size={18} />}
                        title="TON"
                        addr={tonAddress}
                        total={sum(tonRows)}
                      />
                      {tonRows.map((r) => renderRow(r))}
                    </>
                  )}
                  {evmAddress && evmRows.length > 0 && (
                    <>
                      <GroupHeader
                        icon={<TokenIcon symbol="ETH" logoUrl={chainLogo(1)} size={18} />}
                        title="EVM"
                        addr={evmAddress}
                        total={sum(evmRows)}
                      />
                      {evmRows.map((r) => renderRow(r))}
                    </>
                  )}
                  {futuresRows.length > 0 && (
                    <>
                      <GroupHeader
                        icon={<Layers className="w-[18px] h-[18px] text-brand-400" />}
                        title={L('حساب فیوچرز', 'Futures account')}
                        total={sum(futuresRows)}
                      />
                      {futuresRows.map((r) => renderRow(r))}
                    </>
                  )}
                  {walletRowsCount === 0 && (
                    <EmptyState
                      icon={<ScanSearch className="w-6 h-6" />}
                      title={
                        balancesLoading
                          ? L('در حال اسکن موجودی…', 'Scanning balances…')
                          : L('توکنی با موجودی پیدا نشد', 'No tokens with a balance')
                      }
                      body={L('فقط توکن‌هایی که موجودی دارند نمایش داده می‌شوند.', 'Only tokens you actually hold are shown.')}
                    />
                  )}
                  <p className="px-2 pt-3 pb-1 text-[11px] text-slate-500 flex items-center gap-1.5">
                    <ScanSearch className="w-3.5 h-3.5" />
                    {L('موجودی آدرس‌های شما خودکار اسکن می‌شود؛ فقط توکن‌های با موجودی نمایش داده می‌شوند.', 'Your addresses are scanned automatically; only tokens with a balance are listed.')}
                  </p>
                </>
              )}
            </div>
          </WalletCard>

          <div className="min-w-0 space-y-4 sm:space-y-5">
            {user && <StakingRewardsCard key={user.uid} funds={funds} show={(n) => mask(fmtAmt(n))} />}

            {/* ---------- Activity ---------- */}
            <WalletCard className="px-4 pt-4 pb-2 sm:px-5 sm:pt-5 sm:pb-3">
              <WalletCardHeader
                icon={<History />}
                title={L('فعالیت‌ها', 'Activity')}
                action={activity.length > 6 && (
                  <button
                    type="button"
                    onClick={() => setShowAllActivity((v) => !v)}
                    className="text-xs font-semibold text-brand-300 hover:text-brand-200 cursor-pointer"
                  >
                    {showAllActivity ? L('کمتر', 'Less') : L('همه', 'See all')}
                  </button>
                )}
              />
              {cancelError && <p className="mt-3 text-xs text-rose-300">{cancelError}</p>}
              {user && <TxSearch statusOf={statusOf} onOpen={setOpenTx} />}
              {!user ? (
                <EmptyState
                  icon={<Repeat className="w-6 h-6" />}
                  title={L('فعالیتی نیست', 'No activity')}
                  body={L('برای دیدن تاریخچه وارد حساب شوید.', 'Sign in to see your history.')}
                />
              ) : activity.length === 0 ? (
                <EmptyState
                  icon={<Repeat className="w-6 h-6" />}
                  title={L('هنوز فعالیتی نیست', 'No activity yet')}
                  body={L('واریزها، برداشت‌ها، معامله‌ها، انتقال‌ها و سواپ‌های شما اینجا نمایش داده می‌شوند.', 'Your deposits, withdrawals, trades, transfers and swaps show up here.')}
                />
              ) : (
                <div className="-mx-2 mt-1 space-y-0.5">
                  {shownActivity.map((a) => {
                    const st = a.status ? STATUS[a.status] : undefined;
                    return (
                      <div key={a.key} onClick={() => setOpenTx(a.open)} className="flex items-start gap-3 px-2 py-2.5 rounded-2xl hover:bg-white/[0.04] cursor-pointer">
                        <span
                          className={`w-10 h-10 shrink-0 rounded-full flex items-center justify-center ${
                            a.icon === 'in'
                              ? 'bg-emerald-500/12 text-emerald-400'
                              : a.icon === 'out'
                              ? 'bg-rose-500/12 text-rose-400'
                              : a.icon === 'swap'
                              ? 'bg-violet-500/12 text-violet-300'
                              : 'bg-white/[0.06] text-slate-300'
                          }`}
                        >
                          {a.icon === 'in' ? (
                            <ArrowDownLeft className="w-[18px] h-[18px]" />
                          ) : a.icon === 'out' ? (
                            <ArrowUpRight className="w-[18px] h-[18px]" />
                          ) : a.icon === 'swap' ? (
                            <Repeat className="w-[18px] h-[18px]" />
                          ) : (
                            <Layers className="w-[18px] h-[18px]" />
                          )}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-3">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <button type="button" className="text-sm font-semibold text-white truncate cursor-pointer">{a.title}</button>
                              {a.href && (
                                <a
                                  href={a.href}
                                  target="_blank"
                                  rel="noreferrer"
                                  onClick={(e) => e.stopPropagation()}
                                  className="text-slate-500 hover:text-sky-300"
                                  aria-label="Explorer"
                                >
                                  <ExternalLink className="w-3.5 h-3.5" />
                                </a>
                              )}
                            </div>
                            <div
                              dir="ltr"
                              className={`shrink-0 text-xs min-[360px]:text-sm font-semibold font-mono-num ${
                                // a cancelled or failed one never moved the balance
                                st?.tone === 'bad' ? 'text-slate-400' : a.positive ? 'text-emerald-400' : a.icon !== 'out' ? 'text-white' : 'text-rose-400'
                              }`}
                            >
                              {mask(a.amount)}
                            </div>
                          </div>
                          <div className={`text-xs text-slate-500 ${a.name ? 'break-words' : 'truncate'}`}>
                            {a.when ? a.when.toLocaleDateString(dateLocale('fa-IR', 'en-US'), { month: 'short', day: 'numeric' }) : ''}
                            {a.when && (a.sub || a.name) ? ' · ' : ''}
                            <bdi>{a.sub}</bdi> {a.name && <bdi className="text-slate-300">{a.name}</bdi>}
                          </div>
                          {a.note && <div className="truncate text-xs text-slate-500"><bdi>{a.note}</bdi></div>}
                          {st && st.tone !== 'ok' && (
                            <div className={`text-[11px] ${st.tone === 'bad' ? 'text-rose-300' : 'text-amber-300'}`}>
                              {trPair(st)}
                              {a.onCancel && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    a.onCancel?.();
                                  }}
                                  className="ms-2 text-rose-300 hover:text-rose-200 underline cursor-pointer"
                                >
                                  {L('لغو', 'Cancel')}
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </WalletCard>
          </div>
        </div>
      </div>

      {user && (
        <>
          <DepositSheet open={sheet === 'deposit'} onClose={closeSheet} funds={funds} ton={ton} evm={evm} pending={pending} />
          <WithdrawSheet open={sheet === 'withdraw'} onClose={closeSheet} funds={funds} ton={ton} evm={evm} initialAsset={withdrawAsset} />
          {openTx && <TxSheet open={openTx} statusOf={statusOf} onClose={() => setOpenTx(null)} />}
          {sheet === 'card' && <VirtualCardsSheet cards={cards} funds={funds} hidden={hidden} onClose={closeSheet} />}
          <TransferSheet open={sheet === 'transfer'} onClose={closeSheet} funds={funds} />
        </>
      )}
    </div>
  );
}
