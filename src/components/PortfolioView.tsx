import React, { useMemo } from 'react';
import { CheckCircle2, Coins, ExternalLink, RefreshCw, ShieldAlert } from 'lucide-react';
import { useAuthBridge } from '../context/AuthBridgeContext';
import { FundsPanel } from './FundsPanel';
import { TransferPanel } from './TransferPanel';
import { t } from '../i18n/translations';

function fmtPaisa(val: number, maxDecimals = 4): string {
  if (!Number.isFinite(val)) return '0';
  return val.toLocaleString('en-US', {
    minimumFractionDigits: 0,
    maximumFractionDigits: maxDecimals,
  });
}

export function PortfolioView() {
  const {
    language,
    user,
    evmAddress,
    tonAddress,
    orderlyAccountId,
    hasOrderlySecret,
    orderlyKeyValid,
    activeOrderlyBroker,
    telegramUser,
    tonBalance,
    jettonBalances,
    evmBalances,
    orderlyHoldings,
    orderlyPositions,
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
  const labels = t(language).portfolio;

  const tonJettonsTotalUsd =
    (tonBalance?.usdValue || 0) +
    jettonBalances.reduce((acc, j) => acc + (j.usdValue || 0), 0);

  const paisaStakingStats = useMemo(() => {
    const minWithdrawal = Number(stakingConfig?.minWithdrawalPaisa ?? 1500);
    const withdrawalFee = Number(stakingConfig?.withdrawalFeePaisa ?? 150);
    const uid = user?.uid;
    const myPos = uid ? stakingPositions.filter((p) => p.uid === uid) : [];
    const myWd = uid ? stakingWithdrawals.filter((w) => w.uid === uid) : [];
    const myLogs = uid ? stakingRewardLogs.filter((l) => l.uid === uid) : [];

    const totalAccruedPaisa = myPos.reduce((s, p) => s + Number(p.accruedRewardPaisa || 0), 0);
    const totalClaimedPaisa = myPos.reduce((s, p) => s + Number(p.claimedRewardPaisa || 0), 0);
    const rawAvail = myPos.reduce(
      (s, p) => s + Math.max(0, Number(p.accruedRewardPaisa || 0) - Number(p.claimedRewardPaisa || 0)),
      0,
    );
    const pendingGross = myWd
      .filter((w) => w.kind === 'reward' && w.status === 'pending')
      .reduce((s, w) => s + Number(w.grossAmountPaisa ?? w.amountPaisa ?? 0), 0);

    const internalAvailablePaisa = Math.max(0, Number((rawAvail - pendingGross).toFixed(6)));
    const principalStakedPaisa = myPos
      .filter((p) => p.status === 'active')
      .reduce((s, p) => s + Number(p.amountPaisa || 0), 0);
    const progressPct = minWithdrawal > 0 ? Math.min(100, (internalAvailablePaisa / minWithdrawal) * 100) : 100;

    return {
      minWithdrawal,
      withdrawalFee,
      totalAccruedPaisa,
      totalClaimedPaisa,
      pendingGross,
      internalAvailablePaisa,
      principalStakedPaisa,
      progressPct,
      myLogs,
    };
  }, [stakingConfig, stakingPositions, stakingWithdrawals, stakingRewardLogs, user?.uid]);

  return (
    <div className="max-w-[1440px] mx-auto px-4 lg:px-6 py-8 pb-24 md:pb-10 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-white">{labels.title}</h1>
          <p className="text-xs text-slate-400 mt-1">{labels.subtitle}</p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => refreshBalances()}
            className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-white rounded-lg cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${balancesLoading ? 'animate-spin' : ''}`} />
            <span>{language === 'fa' ? 'بروزرسانی موجودی‌ها' : 'Refresh Balances'}</span>
          </button>
          <button
            type="button"
            onClick={() => setAuthModalOpen(true)}
            className="px-3.5 py-2 text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg cursor-pointer"
          >
            {language === 'fa' ? 'مدیریت اتصال‌ها' : 'Manage Connections'}
          </button>
        </div>
      </div>

      <FundsPanel />
      <TransferPanel />

      {/* Summary KPI Row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-[#111827] border border-slate-800 rounded-xl p-5 space-y-1">
          <div className="text-xs text-slate-400">TON Wallet Value (TON + Jettons)</div>
          <div className="text-2xl font-bold text-white font-mono-num">
            ${tonJettonsTotalUsd.toFixed(2)}
          </div>
          <div className="text-xs text-sky-400 font-mono-num">
            {tonBalance ? `${tonBalance.balance} GRAM · ${jettonBalances.length} Jettons` : 'Connect TON Wallet'}
          </div>
        </div>

        <div className="bg-[#111827] border border-slate-800 rounded-xl p-5 space-y-1">
          <div className="text-xs text-slate-400">
            {language === 'fa' ? 'موجودی داخلی سود PAISA' : 'Internal PAISA Staking Rewards'}
          </div>
          <div className="text-2xl font-bold text-emerald-400 font-mono-num" dir="ltr">
            {fmtPaisa(paisaStakingStats.internalAvailablePaisa, 4)} PAISA
          </div>
          <div className="text-xs text-slate-400 font-mono-num" dir="ltr">
            {paisaStakingStats.internalAvailablePaisa >= paisaStakingStats.minWithdrawal
              ? `Ready to withdraw (Fee ${fmtPaisa(paisaStakingStats.withdrawalFee)} PAISA)`
              : `Min ${fmtPaisa(paisaStakingStats.minWithdrawal)} PAISA · Fee ${fmtPaisa(paisaStakingStats.withdrawalFee)} PAISA`}
          </div>
        </div>

        <div className="bg-[#111827] border border-slate-800 rounded-xl p-5 space-y-1">
          <div className="text-xs text-slate-400">Orderly Collateral ({activeOrderlyBroker})</div>
          <div className="text-2xl font-bold text-emerald-400 font-mono-num">
            {orderlyUsdcBalance.toFixed(2)} USD
          </div>
          {(!hasOrderlySecret || !orderlyKeyValid) && (evmAddress || orderlyAccountId) ? (
            <button
              type="button"
              onClick={() => setAuthModalOpen(true)}
              className="text-xs text-amber-300 hover:text-amber-200 underline cursor-pointer"
            >
              {language === 'fa' ? 'فعال‌سازی/امضای کلید Orderly برای نمایش موجودی' : 'Sign Orderly key to load live collateral'}
            </button>
          ) : (
            <div className="text-xs text-slate-400 font-mono-num truncate">
              {orderlyHoldings.filter((h) => h.holding > 0).length > 0
                ? orderlyHoldings
                    .filter((h) => h.holding > 0)
                    .map((h) => `${h.holding.toFixed(2)} ${h.token}`)
                    .join(' · ')
                : `${orderlyPositions.length} Open Positions`}
            </div>
          )}
        </div>

        <div className="bg-[#111827] border border-slate-800 rounded-xl p-5 space-y-1">
          <div className="text-xs text-slate-400">EVM Multi-Chain Assets</div>
          <div className="text-2xl font-bold text-white font-mono-num">
            {evmBalances.filter((b) => Number(b.balance) > 0).length} Active Tokens
          </div>
          <div className="text-xs text-slate-400 font-mono-num">
            Arbitrum · Base · Optimism · BNB · ETH
          </div>
        </div>
      </div>

      {/* Unified Identity Matrix */}
      <div className="bg-[#111827] border border-slate-800 rounded-xl p-6 space-y-4">
        <h2 className="text-base font-semibold text-white">{labels.identityCard}</h2>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
          <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-1">
            <div className="text-slate-400">Firebase / Web2 Auth</div>
            <div className="font-mono-num text-white truncate flex items-center gap-1.5">
              {user ? <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" /> : <ShieldAlert className="w-3.5 h-3.5 text-amber-400 shrink-0" />}
              <span className="truncate">{user ? user.email || user.uid : 'Not signed in'}</span>
            </div>
          </div>

          <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-1">
            <div className="text-slate-400">TON Wallet</div>
            <div className="font-mono-num text-white truncate">
              {tonAddress ? `${tonAddress.slice(0, 8)}...${tonAddress.slice(-8)}` : 'Not connected'}
            </div>
          </div>

          <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-1">
            <div className="text-slate-400">EVM Wallet</div>
            <div className="font-mono-num text-white truncate">
              {evmAddress ? `${evmAddress.slice(0, 8)}...${evmAddress.slice(-6)}` : 'Not connected'}
            </div>
          </div>

          <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-1">
            <div className="text-slate-400">Orderly Futures · Telegram</div>
            <div className="font-mono-num text-white truncate">
              {orderlyAccountId ? `Orderly: ${orderlyAccountId.slice(0, 10)}...` : 'Orderly Pending'}
              {telegramUser ? ` · @${telegramUser.username || telegramUser.id}` : ''}
            </div>
          </div>
        </div>
      </div>

      {/* Live Balances Breakdown Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* TON & Jettons Table */}
        <div className="bg-[#111827] border border-slate-800 rounded-xl p-6 space-y-4">
          <h2 className="text-base font-semibold text-white">TON & Jetton Balances</h2>
          {!tonAddress ? (
            <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-slate-400">
              Connect your TON wallet to inspect TON and Jettons.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs font-mono-num">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400">
                    <th className="py-2 text-start">Asset</th>
                    <th className="py-2 text-end">Balance</th>
                    <th className="py-2 text-end">USD Value</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {tonBalance && (
                    <tr>
                      <td className="py-2.5 text-white font-semibold">GRAM · TON network coin</td>
                      <td className="py-2.5 text-end text-white">{tonBalance.balance}</td>
                      <td className="py-2.5 text-end text-emerald-400">${tonBalance.usdValue.toFixed(2)}</td>
                    </tr>
                  )}
                  {jettonBalances.map((j) => (
                    <tr key={j.address}>
                      <td className="py-2.5 text-white">
                        <span className="font-semibold">{j.symbol}</span>{' '}
                        <span className="text-slate-400">· {j.name}</span>
                      </td>
                      <td className="py-2.5 text-end text-white">{j.balance}</td>
                      <td className="py-2.5 text-end text-emerald-400">
                        {j.usdValue > 0
                          ? j.usdValue < 0.01
                            ? `$${j.usdValue.toFixed(4)}`
                            : `$${j.usdValue.toFixed(2)}`
                          : '--'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* EVM & Orderly Futures Assets */}
        <div className="bg-[#111827] border border-slate-800 rounded-xl p-6 space-y-4">
          <h2 className="text-base font-semibold text-white">EVM & Orderly Futures Assets</h2>
          {!evmAddress ? (
            <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-slate-400">
              Connect your EVM wallet to inspect Arbitrum, Base, Optimism, and Orderly USDC holdings.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs font-mono-num">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400">
                    <th className="py-2 text-start">Network / Layer</th>
                    <th className="py-2 text-start">Asset</th>
                    <th className="py-2 text-end">Balance</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {orderlyHoldings.map((h) => (
                    <tr key={`ord-${h.token}`}>
                      <td className="py-2.5 text-emerald-400 font-semibold">Orderly Vault</td>
                      <td className="py-2.5 text-white font-semibold">{h.token}</td>
                      <td className="py-2.5 text-end text-emerald-400 font-bold">{h.holding.toFixed(4)}</td>
                    </tr>
                  ))}
                  {evmBalances.map((b, i) => (
                    <tr key={`${b.chainId}-${b.symbol}-${i}`}>
                      <td className="py-2.5 text-slate-300">{b.chainName}</td>
                      <td className="py-2.5 text-white">{b.symbol}</td>
                      <td className="py-2.5 text-end text-slate-200">{b.balance}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {/* PAISA Internal Staking Reward Balance & Daily Profit History */}
      <div className="bg-[#111827] border border-slate-800 rounded-xl p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Coins className="w-5 h-5 text-emerald-400 shrink-0" />
            <div>
              <h2 className="text-base font-semibold text-white">
                {language === 'fa'
                  ? 'موجودی داخلی سود استیکینگ PAISA و تاریخچه سود روزانه'
                  : 'PAISA Internal Staking Rewards & Daily Profit History'}
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                {language === 'fa'
                  ? 'سود روزانه بدون کارمزد تراکنش بلاکچین به موجودی داخلی شما واریز می‌شود و پس از رسیدن به حداقل برداشت قابل انتقال به کیف پول TON است.'
                  : 'Daily rewards accumulate gas-free in your internal ledger until you reach the minimum threshold for cold-wallet settlement.'}
              </p>
            </div>
          </div>
          <div className="text-xs font-mono-num text-slate-400" dir="ltr">
            Min Withdraw: <span className="text-white">{fmtPaisa(paisaStakingStats.minWithdrawal)} PAISA</span> · Gas Fee:{' '}
            <span className="text-amber-300">{fmtPaisa(paisaStakingStats.withdrawalFee)} PAISA</span>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs font-mono-num" dir="ltr">
          <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-2">
            <div className="text-slate-400">Available Internal Balance</div>
            <div className="text-lg font-bold text-emerald-400">
              {fmtPaisa(paisaStakingStats.internalAvailablePaisa, 4)} PAISA
            </div>
            <div className="space-y-1">
              <div className="h-1.5 w-full bg-slate-800 rounded-full overflow-hidden">
                <div
                  className="h-full bg-emerald-500 transition-all duration-300"
                  style={{ width: `${paisaStakingStats.progressPct}%` }}
                />
              </div>
              <div className="text-[11px] text-slate-500">
                {paisaStakingStats.progressPct.toFixed(1)}% of {fmtPaisa(paisaStakingStats.minWithdrawal)} PAISA min
              </div>
            </div>
          </div>

          <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-1">
            <div className="text-slate-400">Active Principal Staked</div>
            <div className="text-lg font-bold text-white">
              {fmtPaisa(paisaStakingStats.principalStakedPaisa, 2)} PAISA
            </div>
            <div className="text-[11px] text-sky-400">Locked in Profit-Share Vault</div>
          </div>

          <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-1">
            <div className="text-slate-400">Total Lifetime Accrued</div>
            <div className="text-lg font-bold text-white">
              {fmtPaisa(paisaStakingStats.totalAccruedPaisa, 4)} PAISA
            </div>
            <div className="text-[11px] text-slate-500">All automated &amp; manual epochs</div>
          </div>

          <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-1">
            <div className="text-slate-400">Withdrawn / Pending</div>
            <div className="text-lg font-bold text-slate-200">
              {fmtPaisa(paisaStakingStats.totalClaimedPaisa, 4)} PAISA
            </div>
            <div className="text-[11px] text-amber-300">
              {paisaStakingStats.pendingGross > 0
                ? `${fmtPaisa(paisaStakingStats.pendingGross, 4)} PAISA pending payout`
                : 'No pending reward payout'}
            </div>
          </div>
        </div>

        <div className="space-y-2">
          <h3 className="text-xs font-semibold text-slate-300">
            {language === 'fa' ? 'تاریخچه سودهای روزانه واریزشده' : 'Daily Staking Profit History'}
          </h3>
          {!user ? (
            <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-slate-400">
              {language === 'fa'
                ? 'برای مشاهده تاریخچه سود روزانه PAISA وارد حساب خود شوید.'
                : 'Sign in to view your daily PAISA profit history.'}
            </div>
          ) : paisaStakingStats.myLogs.length === 0 ? (
            <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-slate-400">
              {language === 'fa'
                ? 'هنوز هیچ سود روزانه‌ای ثبت نشده است. پس از اجرای توزیع روزانه کرون‌جاب یا ادمین، سودهای شما اینجا ثبت می‌شود.'
                : 'No daily profit credits recorded yet. Credits appear here after each daily epoch distribution.'}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs font-mono-num" dir="ltr">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400">
                    <th className="py-2 px-2 text-start font-medium">Epoch Date (UTC)</th>
                    <th className="py-2 px-2 text-end font-medium">Eff. Power</th>
                    <th className="py-2 px-2 text-end font-medium">Daily Rate</th>
                    <th className="py-2 px-2 text-end font-medium">Reward Credited</th>
                    <th className="py-2 px-2 text-end font-medium">Source</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {paisaStakingStats.myLogs.slice(0, 30).map((log) => (
                    <tr key={log.id}>
                      <td className="py-2.5 px-2 text-white">{log.epochDate}</td>
                      <td className="py-2.5 px-2 text-end text-slate-300">{fmtPaisa(log.effectivePower, 2)}</td>
                      <td className="py-2.5 px-2 text-end text-sky-400">{log.dailyRatePercent.toFixed(4)}%</td>
                      <td className="py-2.5 px-2 text-end text-emerald-400 font-semibold">
                        +{fmtPaisa(log.amountPaisa, 4)} PAISA
                      </td>
                      <td className="py-2.5 px-2 text-end text-slate-400">
                        {log.source === 'cron' ? 'Auto Cron' : 'Admin'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {/* Recorded Transaction History */}
      <div className="bg-[#111827] border border-slate-800 rounded-xl p-6 space-y-4">
        <h2 className="text-base font-semibold text-white">{labels.txHistoryTitle}</h2>

        {!user ? (
          <div className="p-6 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-slate-400">
            {labels.signInToSeeTx}
          </div>
        ) : txHistory.length === 0 ? (
          <div className="p-6 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-slate-400">
            {labels.emptyTx}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400">
                  <th className="py-2.5 px-2 text-start font-medium">Type</th>
                  <th className="py-2.5 px-2 text-start font-medium">Chain</th>
                  <th className="py-2.5 px-2 text-start font-medium">Assets</th>
                  <th className="py-2.5 px-2 text-end font-medium">Amount</th>
                  <th className="py-2.5 px-2 text-end font-medium">Status</th>
                  <th className="py-2.5 px-2 text-end font-medium">Tx Hash</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70 font-mono-num">
                {txHistory.map((tx) => (
                  <tr key={tx.id}>
                    <td className="py-3 px-2 text-white">{tx.type}</td>
                    <td className="py-3 px-2 text-slate-300">{tx.chain}</td>
                    <td className="py-3 px-2 text-slate-200">
                      {tx.assetIn}
                      {tx.assetOut ? ` -> ${tx.assetOut}` : ''}
                    </td>
                    <td className="py-3 px-2 text-end text-white">{tx.amountIn}</td>
                    <td className="py-3 px-2 text-end">
                      <span
                        className={
                          tx.status === 'confirmed'
                            ? 'text-emerald-400'
                            : tx.status === 'failed'
                              ? 'text-rose-400'
                              : 'text-amber-400'
                        }
                      >
                        {tx.status}
                      </span>
                    </td>
                    <td className="py-3 px-2 text-end text-slate-400">
                      <span className="inline-flex items-center gap-1">
                        {tx.txHash.slice(0, 10)}...
                        <ExternalLink className="w-3 h-3" />
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
