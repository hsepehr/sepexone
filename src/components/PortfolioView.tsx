import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowDownLeft,
  ArrowDownToLine,
  ArrowLeftRight,
  ArrowUpFromLine,
  ArrowUpRight,
  Check,
  ChevronDown,
  Coins,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Layers,
  Lock,
  RefreshCw,
  Repeat,
  ScanSearch,
  Wallet,
} from "lucide-react";
import { useAuthBridge } from "../context/AuthBridgeContext";
import { authedPost } from "../firebase";
import { formatUnits } from "../lib/units";
import { TokenIcon } from "./swap/TokenIcon";
import { chainLogo, guessLogo } from "./swap/tokens";
import { fmtUsd, shortAddr, useAssetMeta } from "./portfolio/assetMeta";
import { useExchangeFunds } from "./portfolio/useExchangeFunds";
import { useTonVerify } from "./portfolio/useTonVerify";
import { Segmented } from "./portfolio/Sheet";
import { DepositSheet } from "./portfolio/DepositSheet";
import { WithdrawSheet } from "./portfolio/WithdrawSheet";
import { TransferSheet } from "./portfolio/TransferSheet";

type SheetKind = "deposit" | "withdraw" | "transfer" | null;

const STATUS: Record<
  string,
  { fa: string; en: string; tone: "ok" | "wait" | "bad" }
> = {
  pending_delay: {
    fa: "تأخیر امنیتی ۲۴ ساعته",
    en: "24h security delay",
    tone: "wait",
  },
  review: { fa: "در انتظار بررسی", en: "In review", tone: "wait" },
  approved: { fa: "در صف پرداخت", en: "Queued", tone: "wait" },
  signing: { fa: "در حال ارسال", en: "Sending", tone: "wait" },
  completed: { fa: "انجام شد", en: "Completed", tone: "ok" },
  confirmed: { fa: "انجام شد", en: "Confirmed", tone: "ok" },
  pending: { fa: "در انتظار", en: "Pending", tone: "wait" },
  failed: { fa: "ناموفق", en: "Failed", tone: "bad" },
  cancelled: { fa: "لغو شد", en: "Cancelled", tone: "bad" },
  rejected: {
    fa: "رد شد (مبلغ برگشت)",
    en: "Rejected (refunded)",
    tone: "bad",
  },
};

const TX_LABEL: Record<string, { fa: string; en: string }> = {
  SWAP: { fa: "سواپ", en: "Swap" },
  FUTURES_DEPOSIT: { fa: "واریز به حساب فیوچرز", en: "Futures deposit" },
  FUTURES_WITHDRAW: { fa: "برداشت از حساب فیوچرز", en: "Futures withdrawal" },
  ADD_LP: { fa: "افزودن نقدینگی", en: "Add liquidity" },
  CREATE_POOL: { fa: "ساخت استخر", en: "Create pool" },
  STAKE: { fa: "استیک", en: "Stake" },
  UNSTAKE: { fa: "آن‌استیک", en: "Unstake" },
};

function toNum(s: string | number | undefined | null): number {
  if (s === undefined || s === null) return 0;
  const n = typeof s === "number" ? s : parseFloat(String(s).replace(/,/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function fmtAmt(n: number): string {
  if (!Number.isFinite(n) || n === 0) return "0";
  const a = Math.abs(n);
  if (a < 0.0001) return n.toPrecision(2);
  return n.toLocaleString("en-US", {
    maximumFractionDigits: a >= 1000 ? 2 : a >= 1 ? 4 : 6,
  });
}

function toDate(v: unknown): Date | null {
  if (!v) return null;
  if (v instanceof Date) return v;
  if (typeof v === "string" || typeof v === "number") {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const o = v as { toDate?: () => Date; seconds?: number };
  if (typeof o.toDate === "function") return o.toDate();
  if (typeof o.seconds === "number") return new Date(o.seconds * 1000);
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
  icon: "in" | "out" | "swap" | "other";
  title: string;
  sub: string;
  amount: string;
  positive: boolean;
  status?: string;
  when: Date | null;
  href?: string;
  onCancel?: () => void;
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
    stakingConfig,
    stakingPositions,
    stakingWithdrawals,
    stakingRewardLogs,
  } = useAuthBridge();
  const fa = language === "fa";
  const L = (f: string, e: string) => (fa ? f : e);
  const meta = useAssetMeta();
  const funds = useExchangeFunds();
  const ton = useTonVerify(funds.wallets, funds.load);

  const [sheet, setSheet] = useState<SheetKind>(null);
  const [withdrawAsset, setWithdrawAsset] = useState<string | undefined>();
  const [tab, setTab] = useState<"exchange" | "wallets">("exchange");
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem("sepex.hideBalances") === "1";
    } catch {
      return false;
    }
  });
  const [copied, setCopied] = useState(false);
  const [showAllActivity, setShowAllActivity] = useState(false);
  const [showRewards, setShowRewards] = useState(false);
  const [cancelError, setCancelError] = useState("");

  useEffect(() => {
    try {
      localStorage.setItem("sepex.hideBalances", hidden ? "1" : "0");
    } catch {
      /* private mode */
    }
  }, [hidden]);

  const mask = (s: string) => (hidden ? "••••" : s);

  const openSheet = (k: Exclude<SheetKind, null>, asset?: string) => {
    if (!user) {
      setAuthModalOpen(true);
      return;
    }
    setWithdrawAsset(asset);
    setSheet(k);
  };
  const closeSheet = useCallback(() => setSheet(null), []);

  const refreshAll = () => {
    void refreshBalances();
    void funds.load();
  };

  /* ---------- Exchange account (custodial ledger) ---------- */
  const exchangeRows: AssetRow[] = useMemo(() => {
    const codes = new Set([
      ...Object.keys(funds.available),
      ...Object.keys(funds.locked),
    ]);
    const rows: AssetRow[] = [];
    for (const code of codes) {
      const av = funds.available[code] || 0n;
      const lk = funds.locked[code] || 0n;
      if (av + lk <= 0n) continue;
      const dec = funds.decimalsOf(code);
      const amount = toNum(formatUnits(av + lk, dec, 6));
      rows.push({
        key: `ex-${code}`,
        symbol: code,
        name: code === "GRAM" ? "Gram · TON" : code,
        logo: meta.logo(code),
        amount,
        amountText: formatUnits(av + lk, dec, 6),
        usd: amount * meta.price(code),
        extra:
          lk > 0n ? (
            <span className="inline-flex items-center gap-1 text-amber-300/90">
              <Lock className="w-3 h-3" />
              {formatUnits(lk, dec, 4)} {L("در سفارش", "in orders")}
            </span>
          ) : undefined,
      });
    }
    return rows.sort((a, b) => b.usd - a.usd || b.amount - a.amount);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [funds.available, funds.locked, funds.decimalsOf, meta, fa]);

  /* ---------- On-chain wallets: scan, keep only balances > 0 ---------- */
  const tonRows: AssetRow[] = useMemo(() => {
    const rows: AssetRow[] = [];
    if (tonBalance && toNum(tonBalance.balance) > 0) {
      rows.push({
        key: "ton-native",
        symbol: "GRAM",
        name: "Gram · TON",
        logo: chainLogo("TON"),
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
        fallback: guessLogo("TON", j.address),
        amount,
        amountText: fmtAmt(amount),
        usd: j.usdValue || 0,
      });
    }
    return rows.sort((a, b) => b.usd - a.usd || b.amount - a.amount);
  }, [tonBalance, jettonBalances]);

  const evmRows: AssetRow[] = useMemo(() => {
    const rows: AssetRow[] = [];
    for (const b of evmBalances) {
      const amount = toNum(b.balance);
      if (amount <= 0) continue;
      rows.push({
        key: `evm-${b.chainId}-${b.address}`,
        symbol: b.symbol,
        name: b.chainName,
        logo: guessLogo("EVM", b.address, b.chainId),
        badge: chainLogo(b.chainId),
        amount,
        amountText: fmtAmt(amount),
        usd: amount * meta.price(b.symbol),
      });
    }
    return rows.sort((a, b) => b.usd - a.usd || b.amount - a.amount);
  }, [evmBalances, meta]);

  const futuresRows: AssetRow[] =
    orderlyUsdcBalance > 0
      ? [
          {
            key: "futures-usdc",
            symbol: "USDC",
            name: L("حساب فیوچرز", "Futures account"),
            logo: guessLogo(
              "EVM",
              "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
              42161
            ),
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

  /* ---------- Staking rewards ---------- */
  const staking = useMemo(() => {
    const minWithdrawal = Number(stakingConfig?.minWithdrawalPaisa ?? 1500);
    const withdrawalFee = Number(stakingConfig?.withdrawalFeePaisa ?? 150);
    const uid = user?.uid;
    const myPos = uid ? stakingPositions.filter((p) => p.uid === uid) : [];
    const myWd = uid ? stakingWithdrawals.filter((w) => w.uid === uid) : [];
    const myLogs = uid ? stakingRewardLogs.filter((l) => l.uid === uid) : [];
    const totalAccrued = myPos.reduce(
      (s, p) => s + Number(p.accruedRewardPaisa || 0),
      0
    );
    const totalClaimed = myPos.reduce(
      (s, p) => s + Number(p.claimedRewardPaisa || 0),
      0
    );
    const rawAvail = myPos.reduce(
      (s, p) =>
        s +
        Math.max(
          0,
          Number(p.accruedRewardPaisa || 0) - Number(p.claimedRewardPaisa || 0)
        ),
      0
    );
    const pending = myWd
      .filter((w) => w.kind === "reward" && w.status === "pending")
      .reduce(
        (s, w) => s + Number(w.grossAmountPaisa ?? w.amountPaisa ?? 0),
        0
      );
    const availableRewards = Math.max(
      0,
      Number((rawAvail - pending).toFixed(6))
    );
    const principal = myPos
      .filter((p) => p.status === "active")
      .reduce((s, p) => s + Number(p.amountPaisa || 0), 0);
    const pct =
      minWithdrawal > 0
        ? Math.min(100, (availableRewards / minWithdrawal) * 100)
        : 100;
    return {
      minWithdrawal,
      withdrawalFee,
      totalAccrued,
      totalClaimed,
      pending,
      availableRewards,
      principal,
      pct,
      myLogs,
    };
  }, [
    stakingConfig,
    stakingPositions,
    stakingWithdrawals,
    stakingRewardLogs,
    user?.uid,
  ]);
  const hasStaking =
    staking.principal > 0 ||
    staking.totalAccrued > 0 ||
    staking.myLogs.length > 0;

  /* ---------- Activity: withdrawals, internal transfers, on-chain actions ---------- */
  const cancelWithdrawal = useCallback(
    async (id: string) => {
      setCancelError("");
      const r = await authedPost(
        `/api/withdrawals/${encodeURIComponent(id)}/cancel`,
        {}
      );
      if (!r.ok) setCancelError(r.data.error || "Cancel failed");
      void funds.load();
    },
    [funds]
  );

  const activity: ActivityItem[] = useMemo(() => {
    const items: ActivityItem[] = [];
    for (const w of funds.withdrawals) {
      items.push({
        key: `wd-${w.id}`,
        icon: "out",
        title: L("برداشت", "Withdrawal"),
        sub: `${L("به", "To")} ${shortAddr(w.toAddress)}`,
        amount: `-${formatUnits(w.netAmount, funds.decimalsOf(w.asset), 6)} ${
          w.asset
        }`,
        positive: false,
        status: w.status,
        when: toDate(w.createdAt),
        href: w.txHash
          ? `https://tonviewer.com/transaction/${encodeURIComponent(w.txHash)}`
          : undefined,
        onCancel:
          w.status === "pending_delay" || w.status === "review"
            ? () => void cancelWithdrawal(w.id)
            : undefined,
      });
    }
    for (const t of funds.transfers) {
      const out = t.direction === "out";
      items.push({
        key: `tr-${t.id}`,
        icon: out ? "out" : "in",
        title: out ? L("ارسال داخلی", "Sent") : L("دریافت داخلی", "Received"),
        sub: `${out ? L("به", "To") : L("از", "From")} ${t.counterparty.label}${
          t.note ? ` · ${t.note}` : ""
        }`,
        amount: `${out ? "-" : "+"}${formatUnits(t.amount, t.decimals, 6)} ${
          t.asset
        }`,
        positive: !out,
        status: "completed",
        when: toDate(t.createdAt),
      });
    }
    for (const tx of txHistory) {
      const lbl = TX_LABEL[tx.type] || { fa: tx.type, en: tx.type };
      const chain = tx.chain === "ORDERLY" ? L("فیوچرز", "Futures") : tx.chain;
      items.push({
        key: `tx-${tx.id}`,
        icon:
          tx.type === "SWAP"
            ? "swap"
            : tx.type === "UNSTAKE" || tx.type === "FUTURES_WITHDRAW"
            ? "in"
            : "other",
        title: fa ? lbl.fa : lbl.en,
        sub: `${chain} · ${tx.assetIn}${
          tx.assetOut ? ` → ${tx.assetOut}` : ""
        }`,
        amount: `${tx.amountIn} ${tx.assetIn}`,
        positive: tx.type === "UNSTAKE" || tx.type === "FUTURES_WITHDRAW",
        status: tx.status,
        when: toDate(tx.createdAt),
      });
    }
    return items.sort(
      (a, b) => (b.when?.getTime() || 0) - (a.when?.getTime() || 0)
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    funds.withdrawals,
    funds.transfers,
    funds.decimalsOf,
    txHistory,
    fa,
    cancelWithdrawal,
  ]);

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
  }> = [
    {
      id: "deposit",
      label: L("واریز", "Deposit"),
      icon: <ArrowDownToLine className="w-6 h-6" />,
      cls: "bg-gradient-to-br from-emerald-400 to-teal-500 text-white shadow-lg shadow-emerald-500/25",
    },
    {
      id: "withdraw",
      label: L("برداشت", "Withdraw"),
      icon: <ArrowUpFromLine className="w-6 h-6" />,
      cls: "bg-white/[0.07] text-sky-300 border border-white/[0.06]",
    },
    {
      id: "transfer",
      label: L("انتقال", "Transfer"),
      icon: <ArrowLeftRight className="w-6 h-6" />,
      cls: "bg-white/[0.07] text-violet-300 border border-white/[0.06]",
    },
  ];

  const renderRow = (r: AssetRow, onClick?: () => void) => (
    <div
      key={r.key}
      onClick={onClick}
      className={`flex items-center gap-3 px-3 py-3 rounded-2xl transition-colors ${
        onClick
          ? "hover:bg-white/[0.04] cursor-pointer"
          : "hover:bg-white/[0.02]"
      }`}
    >
      <TokenIcon
        symbol={r.symbol}
        logoUrl={r.logo}
        fallbackUrl={r.fallback}
        size={42}
        badgeUrl={r.badge}
      />
      <div className="min-w-0 flex-1">
        <div className="font-semibold text-white truncate">
          <bdi>{r.symbol}</bdi>
        </div>
        <div className="text-xs text-slate-400 truncate">
          {r.extra ? r.extra : <bdi>{r.name}</bdi>}
        </div>
      </div>
      <div dir="ltr" className="text-end shrink-0">
        <div className="text-[15px] font-semibold text-white font-mono-num">
          {mask(r.amountText)}
        </div>
        <div className="text-xs text-slate-400 font-mono-num">
          {r.usd > 0 ? mask(fmtUsd(r.usd)) : "—"}
        </div>
      </div>
    </div>
  );

  const GroupHeader = ({
    icon,
    title,
    addr,
    total,
  }: {
    icon: React.ReactNode;
    title: string;
    addr?: string;
    total?: number;
  }) => (
    <div className="flex items-center justify-between gap-2 px-3 pt-3 pb-1">
      <div className="flex items-center gap-2 min-w-0">
        {icon}
        <span className="text-sm font-semibold text-slate-200">{title}</span>
        {addr && (
          <span
            dir="ltr"
            className="text-xs text-slate-500 font-mono-num truncate"
          >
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
      <div className="w-14 h-14 rounded-full bg-white/[0.04] flex items-center justify-center text-slate-500 mb-3">
        {icon}
      </div>
      <div className="text-sm font-semibold text-white">{title}</div>
      <p className="text-xs text-slate-400 mt-1 max-w-[300px] leading-relaxed">
        {body}
      </p>
      {cta && <div className="mt-4">{cta}</div>}
    </div>
  );

  const anyWallet = !!tonAddress || !!evmAddress;
  const walletRowsCount = tonRows.length + evmRows.length + futuresRows.length;

  return (
    <div className="relative min-h-[calc(100vh-64px)] px-4 py-6 sm:py-10 pb-28 md:pb-12 overflow-hidden">
      <div
        aria-hidden
        className="pointer-events-none absolute left-1/2 top-0 -translate-x-1/2 w-[900px] h-[460px] rounded-full opacity-40 blur-3xl"
        style={{
          background:
            "radial-gradient(closest-side, rgba(16,185,129,0.22), rgba(14,165,233,0.10), transparent)",
        }}
      />

      <div className="relative mx-auto w-full max-w-[1080px] space-y-5">
        {/* ---------- Hero: total balance + wallet actions ---------- */}
        <section className="p-2 bg-[#0d1424]/90 backdrop-blur border border-slate-800/90 rounded-[28px] shadow-2xl shadow-black/40">
          <div className="relative overflow-hidden px-5 pt-5 pb-6 sm:px-8 sm:pt-7 sm:pb-8 bg-[#0B0F19] rounded-[22px]">
            <div
              aria-hidden
              className="pointer-events-none absolute -top-24 end-[-60px] w-[320px] h-[320px] rounded-full opacity-50 blur-3xl"
              style={{
                background:
                  "radial-gradient(closest-side, rgba(16,185,129,0.25), transparent)",
              }}
            />
            <div className="relative flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-sm text-slate-400">
                <Wallet className="w-4 h-4" />
                {L("موجودی کل", "Total balance")}
                <button
                  type="button"
                  onClick={() => setHidden((v) => !v)}
                  className="p-1 rounded-full hover:bg-white/5 text-slate-500 hover:text-white cursor-pointer"
                  aria-label={hidden ? "Show balances" : "Hide balances"}
                >
                  {hidden ? (
                    <EyeOff className="w-4 h-4" />
                  ) : (
                    <Eye className="w-4 h-4" />
                  )}
                </button>
              </div>
              <div className="flex items-center gap-2">
                {funds.transferMe && (
                  <button
                    type="button"
                    onClick={copyAccount}
                    className="flex items-center gap-1.5 ps-3 pe-2.5 py-1.5 rounded-full bg-white/[0.05] border border-white/[0.06] text-xs text-slate-300 hover:text-white cursor-pointer"
                    title={L(
                      "شماره حساب برای دریافت انتقال",
                      "Account no. for receiving transfers"
                    )}
                  >
                    <span className="hidden sm:inline">
                      {L("شماره حساب", "Account")}
                    </span>
                    <span
                      dir="ltr"
                      className="font-mono-num text-white tracking-wider"
                    >
                      {funds.transferMe.accountNo}
                    </span>
                    {copied ? (
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                  </button>
                )}
                <button
                  type="button"
                  onClick={refreshAll}
                  className="w-8 h-8 rounded-full flex items-center justify-center bg-white/[0.05] border border-white/[0.06] text-slate-300 hover:text-white cursor-pointer"
                  aria-label="Refresh"
                >
                  <RefreshCw
                    className={`w-4 h-4 ${
                      balancesLoading ? "animate-spin" : ""
                    }`}
                  />
                </button>
              </div>
            </div>

            <div className="relative sm:flex sm:items-end sm:justify-between sm:gap-6">
              <div className="mt-4 sm:mt-5 text-center sm:text-start">
                <div className="text-[40px] sm:text-[52px] leading-none font-bold text-white font-mono-num tracking-tight">
                  <bdi>{hidden ? "$ ••••••" : fmtUsd(totalUsd)}</bdi>
                </div>
                <div className="mt-3 flex flex-wrap items-center justify-center sm:justify-start gap-2 text-xs">
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-500/10 text-emerald-300">
                    <Layers className="w-3.5 h-3.5" />
                    {L("حساب صرافی", "Exchange")}{" "}
                    <span dir="ltr" className="font-mono-num">
                      {mask(fmtUsd(exchangeUsd))}
                    </span>
                  </span>
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-sky-500/10 text-sky-300">
                    <Wallet className="w-3.5 h-3.5" />
                    {L("کیف پول‌ها", "Wallets")}{" "}
                    <span dir="ltr" className="font-mono-num">
                      {mask(fmtUsd(walletsUsd))}
                    </span>
                  </span>
                </div>
              </div>

              {/* Wallet-style action buttons */}
              <div className="mt-7 grid grid-cols-3 gap-3 sm:gap-5 sm:shrink-0">
                {actions.map((a) => (
                  <button
                    key={a.id}
                    type="button"
                    onClick={() => openSheet(a.id)}
                    className="group flex flex-col items-center gap-2 cursor-pointer"
                  >
                    <span
                      className={`w-14 h-14 sm:w-[60px] sm:h-[60px] rounded-[20px] flex items-center justify-center transition-transform group-hover:-translate-y-0.5 group-active:scale-95 ${a.cls}`}
                    >
                      {a.icon}
                    </span>
                    <span className="text-sm font-semibold text-slate-200 group-hover:text-white">
                      {a.label}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        </section>

        <div className="grid gap-5 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] items-start">
          {/* ---------- Assets ---------- */}
          <section className="p-2 bg-[#0d1424]/90 border border-slate-800/90 rounded-[28px]">
            <div className="flex items-center justify-between gap-3 px-3 pt-3 pb-2">
              <h2 className="text-base font-bold text-white">
                {L("دارایی‌ها", "Assets")}
              </h2>
              <div className="w-[240px] sm:w-[280px]">
                <Segmented
                  value={tab}
                  onChange={setTab}
                  options={[
                    { id: "exchange", label: L("حساب صرافی", "Exchange") },
                    { id: "wallets", label: L("کیف پول‌ها", "Wallets") },
                  ]}
                />
              </div>
            </div>

            <div className="px-1 pb-2 min-h-[220px]">
              {tab === "exchange" ? (
                !user ? (
                  <EmptyState
                    icon={<Wallet className="w-6 h-6" />}
                    title={L("وارد حساب شوید", "Sign in")}
                    body={L(
                      "برای دیدن موجودی حساب صرافی و واریز و برداشت، وارد حساب خود شوید.",
                      "Sign in to see your exchange balance, deposit and withdraw."
                    )}
                    cta={
                      <button
                        type="button"
                        onClick={() => setAuthModalOpen(true)}
                        className="px-5 py-2.5 rounded-full bg-gradient-to-r from-emerald-500 to-teal-500 text-white text-sm font-semibold cursor-pointer"
                      >
                        {L("ورود", "Sign in")}
                      </button>
                    }
                  />
                ) : exchangeRows.length === 0 ? (
                  <EmptyState
                    icon={<Coins className="w-6 h-6" />}
                    title={
                      funds.loaded
                        ? L(
                            "حساب صرافی خالی است",
                            "Your exchange account is empty"
                          )
                        : L("در حال بارگذاری…", "Loading…")
                    }
                    body={L(
                      "با واریز از کیف پول TON، موجودی شما اینجا نمایش داده می‌شود و می‌توانید معامله، برداشت یا انتقال کنید.",
                      "Deposit from your TON wallet; your balance appears here and you can trade, withdraw or transfer it."
                    )}
                    cta={
                      funds.loaded && (
                        <button
                          type="button"
                          onClick={() => openSheet("deposit")}
                          className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-gradient-to-r from-emerald-500 to-teal-500 text-white text-sm font-semibold cursor-pointer"
                        >
                          <ArrowDownToLine className="w-4 h-4" />
                          {L("اولین واریز", "Make a deposit")}
                        </button>
                      )
                    }
                  />
                ) : (
                  <div className="space-y-0.5">
                    {exchangeRows.map((r) =>
                      renderRow(r, () => openSheet("withdraw", r.symbol))
                    )}
                  </div>
                )
              ) : !anyWallet ? (
                <EmptyState
                  icon={<ScanSearch className="w-6 h-6" />}
                  title={L("کیف پولی وصل نیست", "No wallet connected")}
                  body={L(
                    "کیف پول TON یا EVM خود را وصل کنید تا موجودی توکن‌ها خودکار اسکن شود.",
                    "Connect a TON or EVM wallet and its token balances are scanned automatically."
                  )}
                  cta={
                    <button
                      type="button"
                      onClick={() => setAuthModalOpen(true)}
                      className="px-5 py-2.5 rounded-full bg-white/[0.07] border border-white/10 text-white text-sm font-semibold cursor-pointer"
                    >
                      {L("اتصال کیف پول", "Connect wallet")}
                    </button>
                  }
                />
              ) : (
                <>
                  {tonAddress && (
                    <>
                      <GroupHeader
                        icon={
                          <TokenIcon
                            symbol="TON"
                            logoUrl={chainLogo("TON")}
                            size={18}
                          />
                        }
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
                        icon={
                          <TokenIcon
                            symbol="ETH"
                            logoUrl={chainLogo(1)}
                            size={18}
                          />
                        }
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
                        icon={
                          <Layers className="w-[18px] h-[18px] text-emerald-400" />
                        }
                        title={L("حساب فیوچرز", "Futures account")}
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
                          ? L("در حال اسکن موجودی…", "Scanning balances…")
                          : L(
                              "توکنی با موجودی پیدا نشد",
                              "No tokens with a balance"
                            )
                      }
                      body={L(
                        "فقط توکن‌هایی که موجودی دارند نمایش داده می‌شوند.",
                        "Only tokens you actually hold are shown."
                      )}
                    />
                  )}
                  <p className="px-3 pt-3 pb-1 text-[11px] text-slate-500 flex items-center gap-1.5">
                    <ScanSearch className="w-3.5 h-3.5" />
                    {L(
                      "موجودی آدرس‌های شما خودکار اسکن می‌شود؛ فقط توکن‌های با موجودی نمایش داده می‌شوند.",
                      "Your addresses are scanned automatically; only tokens with a balance are listed."
                    )}
                  </p>
                </>
              )}
            </div>
          </section>

          <div className="space-y-5">
            {/* ---------- Staking rewards ---------- */}
            {user && hasStaking && (
              <section className="p-2 bg-[#0d1424]/90 border border-slate-800/90 rounded-[28px]">
                <div className="p-4 bg-[#0B0F19] rounded-[22px] space-y-4">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span className="w-8 h-8 rounded-full bg-emerald-500/15 flex items-center justify-center">
                        <Coins className="w-4 h-4 text-emerald-400" />
                      </span>
                      <span className="text-sm font-bold text-white">
                        {L("سود استیکینگ PAISA", "PAISA staking rewards")}
                      </span>
                    </div>
                  </div>
                  <div>
                    <div className="text-2xl font-bold text-emerald-400 font-mono-num">
                      <bdi>
                        {mask(fmtAmt(staking.availableRewards))}{" "}
                        <span className="text-sm text-slate-400">PAISA</span>
                      </bdi>
                    </div>
                    <div className="mt-2 h-1.5 w-full bg-white/[0.06] rounded-full overflow-hidden">
                      <div
                        className="h-full bg-gradient-to-r from-emerald-500 to-teal-400"
                        style={{ width: `${staking.pct}%` }}
                      />
                    </div>
                    <div className="mt-1.5 text-[11px] text-slate-500">
                      {staking.availableRewards >= staking.minWithdrawal
                        ? L(
                            `آماده برداشت · کارمزد ${fmtAmt(
                              staking.withdrawalFee
                            )} PAISA`,
                            `Ready to withdraw · fee ${fmtAmt(
                              staking.withdrawalFee
                            )} PAISA`
                          )
                        : L(
                            `${staking.pct.toFixed(
                              0
                            )}٪ تا حداقل برداشت ${fmtAmt(
                              staking.minWithdrawal
                            )} PAISA`,
                            `${staking.pct.toFixed(0)}% of ${fmtAmt(
                              staking.minWithdrawal
                            )} PAISA minimum`
                          )}
                    </div>
                  </div>
                  <div className="grid grid-cols-3 gap-2 text-center">
                    {[
                      [L("در استیک", "Staked"), staking.principal],
                      [L("کل سود", "Earned"), staking.totalAccrued],
                      [L("برداشت‌شده", "Claimed"), staking.totalClaimed],
                    ].map(([k, v]) => (
                      <div
                        key={String(k)}
                        className="py-2.5 rounded-2xl bg-white/[0.03]"
                      >
                        <div className="text-[11px] text-slate-500">{k}</div>
                        <div
                          dir="ltr"
                          className="text-sm font-semibold text-white font-mono-num"
                        >
                          {mask(fmtAmt(Number(v)))}
                        </div>
                      </div>
                    ))}
                  </div>
                  {staking.pending > 0 && (
                    <div className="text-[11px] text-amber-300">
                      {L("در انتظار پرداخت: ", "Pending payout: ")}
                      <span dir="ltr" className="font-mono-num">
                        {fmtAmt(staking.pending)} PAISA
                      </span>
                    </div>
                  )}
                  {staking.myLogs.length > 0 && (
                    <div>
                      <button
                        type="button"
                        onClick={() => setShowRewards((v) => !v)}
                        className="w-full flex items-center justify-between text-xs text-slate-400 hover:text-white cursor-pointer"
                      >
                        {L("سودهای روزانه", "Daily rewards")}
                        <ChevronDown
                          className={`w-4 h-4 transition-transform ${
                            showRewards ? "rotate-180" : ""
                          }`}
                        />
                      </button>
                      {showRewards && (
                        <div className="mt-2 max-h-[220px] overflow-y-auto divide-y divide-white/[0.04]">
                          {staking.myLogs.slice(0, 30).map((log) => (
                            <div
                              key={log.id}
                              dir="ltr"
                              className="flex items-center justify-between py-2 text-xs font-mono-num"
                            >
                              <span className="text-slate-400">
                                {log.epochDate}
                              </span>
                              <span className="text-sky-300">
                                {log.dailyRatePercent.toFixed(3)}%
                              </span>
                              <span className="text-emerald-400 font-semibold">
                                +{fmtAmt(log.amountPaisa)}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </section>
            )}

            {/* ---------- Activity ---------- */}
            <section className="p-2 bg-[#0d1424]/90 border border-slate-800/90 rounded-[28px]">
              <div className="flex items-center justify-between px-3 pt-3 pb-2">
                <h2 className="text-base font-bold text-white">
                  {L("فعالیت‌ها", "Activity")}
                </h2>
                {activity.length > 6 && (
                  <button
                    type="button"
                    onClick={() => setShowAllActivity((v) => !v)}
                    className="text-xs font-semibold text-emerald-300 hover:text-emerald-200 cursor-pointer"
                  >
                    {showAllActivity ? L("کمتر", "Less") : L("همه", "See all")}
                  </button>
                )}
              </div>
              {cancelError && (
                <p className="px-3 pb-2 text-xs text-rose-300">{cancelError}</p>
              )}
              {!user ? (
                <EmptyState
                  icon={<Repeat className="w-6 h-6" />}
                  title={L("فعالیتی نیست", "No activity")}
                  body={L(
                    "برای دیدن تاریخچه وارد حساب شوید.",
                    "Sign in to see your history."
                  )}
                />
              ) : activity.length === 0 ? (
                <EmptyState
                  icon={<Repeat className="w-6 h-6" />}
                  title={L("هنوز فعالیتی نیست", "No activity yet")}
                  body={L(
                    "واریزها، برداشت‌ها، انتقال‌ها و سواپ‌های شما اینجا نمایش داده می‌شوند.",
                    "Your deposits, withdrawals, transfers and swaps show up here."
                  )}
                />
              ) : (
                <div className="px-1 pb-2 space-y-0.5">
                  {shownActivity.map((a) => {
                    const st = a.status ? STATUS[a.status] : undefined;
                    return (
                      <div
                        key={a.key}
                        className="flex items-center gap-3 px-3 py-2.5 rounded-2xl hover:bg-white/[0.02]"
                      >
                        <span
                          className={`w-10 h-10 shrink-0 rounded-full flex items-center justify-center ${
                            a.icon === "in"
                              ? "bg-emerald-500/12 text-emerald-400"
                              : a.icon === "out"
                              ? "bg-sky-500/12 text-sky-300"
                              : a.icon === "swap"
                              ? "bg-violet-500/12 text-violet-300"
                              : "bg-white/[0.06] text-slate-300"
                          }`}
                        >
                          {a.icon === "in" ? (
                            <ArrowDownLeft className="w-[18px] h-[18px]" />
                          ) : a.icon === "out" ? (
                            <ArrowUpRight className="w-[18px] h-[18px]" />
                          ) : a.icon === "swap" ? (
                            <Repeat className="w-[18px] h-[18px]" />
                          ) : (
                            <Layers className="w-[18px] h-[18px]" />
                          )}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="text-sm font-semibold text-white truncate">
                              {a.title}
                            </span>
                            {a.href && (
                              <a
                                href={a.href}
                                target="_blank"
                                rel="noreferrer"
                                className="text-slate-500 hover:text-sky-300"
                                aria-label="Explorer"
                              >
                                <ExternalLink className="w-3.5 h-3.5" />
                              </a>
                            )}
                          </div>
                          <div className="text-xs text-slate-500 truncate">
                            {a.when
                              ? a.when.toLocaleDateString(
                                  fa ? "fa-IR" : "en-US",
                                  { month: "short", day: "numeric" }
                                )
                              : ""}
                            {a.when ? " · " : ""}
                            <bdi>{a.sub}</bdi>
                          </div>
                        </div>
                        <div className="text-end shrink-0">
                          <div
                            dir="ltr"
                            className={`text-sm font-semibold font-mono-num ${
                              a.positive ? "text-emerald-400" : "text-white"
                            }`}
                          >
                            {mask(a.amount)}
                          </div>
                          {st && st.tone !== "ok" && (
                            <div
                              className={`text-[11px] ${
                                st.tone === "bad"
                                  ? "text-rose-300"
                                  : "text-amber-300"
                              }`}
                            >
                              {fa ? st.fa : st.en}
                              {a.onCancel && (
                                <button
                                  type="button"
                                  onClick={a.onCancel}
                                  className="ms-2 text-rose-300 hover:text-rose-200 underline cursor-pointer"
                                >
                                  {L("لغو", "Cancel")}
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
            </section>
          </div>
        </div>
      </div>

      {user && (
        <>
          <DepositSheet
            open={sheet === "deposit"}
            onClose={closeSheet}
            funds={funds}
            ton={ton}
          />
          <WithdrawSheet
            open={sheet === "withdraw"}
            onClose={closeSheet}
            funds={funds}
            initialAsset={withdrawAsset}
          />
          <TransferSheet
            open={sheet === "transfer"}
            onClose={closeSheet}
            funds={funds}
          />
        </>
      )}
    </div>
  );
}
