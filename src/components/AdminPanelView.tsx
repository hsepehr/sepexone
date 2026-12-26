import React, { useEffect, useMemo, useState } from 'react';
import { deleteDoc, doc, serverTimestamp, setDoc, writeBatch } from 'firebase/firestore';
import { CheckCircle2, ExternalLink, RefreshCw, ShieldCheck, Trash2, XCircle } from 'lucide-react';
import { useTonConnectUI } from '@tonconnect/ui-react';
import { useAuthBridge } from '../context/AuthBridgeContext';
import { db, handleFirestoreError, OperationType } from '../firebase';
import { t } from '../i18n/translations';
import type { StakingPlan, StakingWithdrawal } from '../types/exchange';
import { AdminSpotPanel } from './AdminSpotPanel';
import { AdminListingsPanel } from './AdminListingsPanel';
import { AdminKycPayoutsPanel } from './AdminKycPayoutsPanel';
import { AdminSecurityPanel } from './AdminSecurityPanel';
import { AdminMessagesPanel } from './AdminMessagesPanel';
import { AdminProfilePanel } from './AdminProfilePanel';
import { AdminPartnerApiPanel } from './AdminPartnerApiPanel';
import { AdminHotWalletPanel } from './AdminHotWalletPanel';
import { AdminBscPanel } from './AdminBscPanel';
import { AdminWithdrawalsPanel } from './AdminWithdrawalsPanel';
import { AdminTransfersPanel } from './AdminTransfersPanel';
import { AdminCrossChainPanel } from './AdminCrossChainPanel';
import { AdminStakingPoolPanel } from './AdminStakingPoolPanel';

const DEFAULT_PAISA_MASTER = 'EQAu7zBy4Th0fZ5qe8jRZhFn0bh_XV1CFEdUQqEhUfwKy9LY';

const EVM_LISTING_CHAINS = [
  { id: 56, name: 'BNB Chain (BSC)' },
  { id: 42161, name: 'Arbitrum One' },
  { id: 8453, name: 'Base' },
  { id: 1, name: 'Ethereum' },
  { id: 10, name: 'Optimism' },
] as const;

export function AdminPanelView() {
  const {
    language,
    user,
    isAdmin,
    tonAddress,
    listedTokens,
    logTransaction,
    setAuthModalOpen,
    stakingConfig,
    stakingPlans,
    stakingPositions,
    stakingWithdrawals,
    stakingEpochs,
  } = useAuthBridge();
  const labels = t(language).admin;
  const [tonConnectUI] = useTonConnectUI();

  const [tab, setTab] = useState<'token' | 'pool' | 'staking'>('token');
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  // Token Listing State
  const [chain, setChain] = useState<'TON' | 'EVM'>('TON');
  const [evmChainId, setEvmChainId] = useState<number>(56);
  const [contractAddress, setContractAddress] = useState('');
  const [symbol, setSymbol] = useState('');
  const [name, setName] = useState('');
  const [decimals, setDecimals] = useState('9');
  const [logoUrl, setLogoUrl] = useState('');
  const [feeBps, setFeeBps] = useState('25');
  const [verified, setVerified] = useState(true);

  // Pool Creation State
  const [selectedJettonId, setSelectedJettonId] = useState('');
  const [pairTokenSymbol, setPairTokenSymbol] = useState<'GRAM' | 'USDT'>('GRAM');
  const [initialJettonAmount, setInitialJettonAmount] = useState('10000');
  const [initialPairAmount, setInitialPairAmount] = useState('50');
  const [poolAddressInput, setPoolAddressInput] = useState('');
  const [aprEstimate, setAprEstimate] = useState('42');

  // Profit-Share Vault Config State
  const [dailyEmissionInput, setDailyEmissionInput] = useState('1000');
  const [minWithdrawalInput, setMinWithdrawalInput] = useState('1500');
  const [withdrawalFeeInput, setWithdrawalFeeInput] = useState('150');
  const [treasuryAddrInput, setTreasuryAddrInput] = useState(
    (import.meta.env.VITE_PAISA_TREASURY_ADDRESS as string | undefined) || '',
  );
  const [paisaMasterInput, setPaisaMasterInput] = useState(DEFAULT_PAISA_MASTER);
  const [jvaultPoolInput, setJvaultPoolInput] = useState(
    (import.meta.env.VITE_JVAULT_POOL_ADDRESS as string | undefined) || '',
  );

  // New Lock Plan State
  const [planLabel, setPlanLabel] = useState('');
  const [planLockDays, setPlanLockDays] = useState('30');
  const [planMultiplier, setPlanMultiplier] = useState('1.0');
  const [planMinStake, setPlanMinStake] = useState('10');

  // Epoch & Payout Queue State
  const [epochDateInput, setEpochDateInput] = useState(() => new Date().toISOString().slice(0, 10));
  const [verifiedTxMap, setVerifiedTxMap] = useState<Record<string, boolean>>({});
  const [verifyingBatch, setVerifyingBatch] = useState(false);
  const [distributingEpoch, setDistributingEpoch] = useState(false);
  const [manualTxHashes, setManualTxHashes] = useState<Record<string, string>>({});
  const [payoutBusyId, setPayoutBusyId] = useState('');

  useEffect(() => {
    if (stakingConfig) {
      setDailyEmissionInput(String(stakingConfig.dailyEmissionPaisa ?? 0));
      setMinWithdrawalInput(String(stakingConfig.minWithdrawalPaisa ?? 1500));
      setWithdrawalFeeInput(String(stakingConfig.withdrawalFeePaisa ?? 150));
      setTreasuryAddrInput(
        stakingConfig.treasuryAddress ||
          (import.meta.env.VITE_PAISA_TREASURY_ADDRESS as string | undefined) ||
          '',
      );
      setPaisaMasterInput(stakingConfig.paisaMasterAddress || DEFAULT_PAISA_MASTER);
      setJvaultPoolInput(
        stakingConfig.jvaultPoolAddress ||
          (import.meta.env.VITE_JVAULT_POOL_ADDRESS as string | undefined) ||
          '',
      );
    }
  }, [stakingConfig]);

  const activePositions = useMemo(
    () => stakingPositions.filter((p) => p.status === 'active'),
    [stakingPositions],
  );
  const totalNetworkPower = useMemo(
    () => activePositions.reduce((s, p) => s + Number(p.effectivePower || 0), 0),
    [activePositions],
  );
  const totalPrincipalPaisa = useMemo(
    () => activePositions.reduce((s, p) => s + Number(p.amountPaisa || 0), 0),
    [activePositions],
  );
  const pendingWithdrawals = useMemo(
    () => stakingWithdrawals.filter((w) => w.status === 'pending'),
    [stakingWithdrawals],
  );

  if (!isAdmin || !user) {
    return (
      <div className="max-w-xl mx-auto px-4 py-16">
        <div className="bg-[#111827] border border-slate-800 rounded-xl p-6 text-center space-y-2">
          <h2 className="text-base font-semibold text-rose-400">{labels.title}</h2>
          <p className="text-xs text-slate-400">{labels.unauthorized}</p>
        </div>
      </div>
    );
  }

  const handleFetchJettonInfo = async () => {
    setErrorMsg('');
    setStatusMsg('');
    if (!contractAddress.trim()) return;
    try {
      const res = await fetch(`/api/ton/jetton/${encodeURIComponent(contractAddress.trim())}`);
      const data = (await res.json()) as {
        name?: string;
        symbol?: string;
        decimals?: number;
        logoUrl?: string;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || 'Jetton lookup failed');
      setName(data.name || '');
      setSymbol(data.symbol || '');
      setDecimals(String(data.decimals ?? 9));
      setLogoUrl(data.logoUrl || '');
      setStatusMsg('On-chain Jetton metadata loaded from TON.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to fetch Jetton info');
    }
  };

  const handleFetchEvmTokenInfo = async () => {
    setErrorMsg('');
    setStatusMsg('');
    if (!contractAddress.trim()) return;
    try {
      const res = await fetch(
        `/api/evm/token/${encodeURIComponent(contractAddress.trim())}?chainId=${evmChainId}`,
      );
      const data = (await res.json()) as {
        tokenAddress?: string;
        wasPairAddress?: boolean;
        chainId?: number;
        symbol?: string;
        name?: string;
        decimals?: number;
        logoUrl?: string;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || 'EVM token lookup failed');
      if (data.tokenAddress) setContractAddress(data.tokenAddress);
      if (data.chainId) setEvmChainId(data.chainId);
      if (data.name) setName(data.name);
      if (data.symbol) setSymbol(data.symbol);
      if (data.decimals !== undefined) setDecimals(String(data.decimals));
      if (data.logoUrl) setLogoUrl(data.logoUrl);
      setStatusMsg(
        data.wasPairAddress
          ? `Pair address detected and converted automatically to token contract ${data.tokenAddress}.`
          : 'On-chain EVM ERC-20 metadata loaded.',
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to inspect EVM contract');
    }
  };

  const handlePublishToken = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setStatusMsg('');
    let finalAddress = contractAddress.trim();
    let finalChainId = chain === 'TON' ? -239 : evmChainId;

    if (chain === 'EVM' && /^0x[a-fA-F0-9]{40}$/.test(finalAddress)) {
      try {
        const res = await fetch(`/api/evm/token/${encodeURIComponent(finalAddress)}?chainId=${evmChainId}`);
        const d = (await res.json()) as { tokenAddress?: string; chainId?: number; wasPairAddress?: boolean };
        if (res.ok && d.wasPairAddress && d.tokenAddress) {
          finalAddress = d.tokenAddress;
          if (d.chainId) finalChainId = d.chainId;
        }
      } catch {
        // continue with entered address
      }
    }

    const cleanId = `tok_${symbol.trim().toLowerCase().replace(/[^a-z0-9]/g, '')}_${Date.now()}`;
    const path = `listed_tokens/${cleanId}`;
    try {
      await setDoc(doc(db, 'listed_tokens', cleanId), {
        id: cleanId,
        symbol: symbol.trim().toUpperCase(),
        name: name.trim(),
        chain,
        chainId: finalChainId,
        contractAddress: finalAddress,
        decimals: Number(decimals),
        logoUrl: logoUrl.trim(),
        verified,
        isCustomLiquidity: true,
        feeBps: Number(feeBps),
        isActive: true,
        listedBy: user.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      setStatusMsg(`Token ${symbol.toUpperCase()} listed successfully in Firestore.`);
      setContractAddress('');
      setSymbol('');
      setName('');
      setLogoUrl('');
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, path);
    }
  };

  const handleDeleteToken = async (tokenId: string) => {
    setErrorMsg('');
    setStatusMsg('');
    try {
      await deleteDoc(doc(db, 'listed_tokens', tokenId));
      setStatusMsg('Token removed from exchange listing.');
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `listed_tokens/${tokenId}`);
    }
  };

  const handleCreatePool = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setStatusMsg('');

    const token0 = listedTokens.find((t) => t.id === selectedJettonId) || listedTokens[0];
    if (!token0) {
      setErrorMsg('Please list a Jetton token first before creating its pool.');
      return;
    }

    if (!tonAddress) {
      setAuthModalOpen(true);
      return;
    }

    const pairAddress =
      pairTokenSymbol === 'GRAM'
        ? 'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c'
        : 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs';

    const routerAddress = 'EQB3ncyBUTjZUA5EnFKR5_EnOMI9V1tTEAAPaiU71gc4TiUt'; // STON.fi Router v1

    try {
      const nanoPair = BigInt(Math.floor(Number(initialPairAmount) * 10 ** 9)).toString();
      const tx = await tonConnectUI.sendTransaction({
        validUntil: Math.floor(Date.now() / 1000) + 300,
        messages: [
          {
            address: poolAddressInput.trim() || routerAddress,
            amount: pairTokenSymbol === 'GRAM' ? nanoPair : '300000000',
          },
        ],
      });

      const poolId = `pool_${token0.symbol.toLowerCase().replace(/[^a-z0-9]/g, '')}_${Date.now()}`;
      await setDoc(doc(db, 'custom_pools', poolId), {
        id: poolId,
        chain: 'TON',
        dexProtocol: 'STONFI',
        poolAddress: poolAddressInput.trim() || routerAddress,
        token0Symbol: token0.symbol,
        token0Address: token0.contractAddress,
        token1Symbol: pairTokenSymbol,
        token1Address: pairAddress,
        feeBps: Number(feeBps || 30),
        aprEstimate: Number(aprEstimate || 25),
        initialTvlUsd: Number(initialPairAmount) * 5,
        farmingEnabled: true,
        txHash: tx.boc.slice(0, 64),
        createdBy: user.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      await logTransaction({
        type: 'CREATE_POOL',
        chain: 'TON',
        assetIn: `${token0.symbol}/${pairTokenSymbol}`,
        amountIn: `${initialJettonAmount} / ${initialPairAmount}`,
        txHash: tx.boc.slice(0, 64),
        status: 'confirmed',
      });

      setStatusMsg(`Pool ${token0.symbol}/${pairTokenSymbol} created & registered!`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Pool creation cancelled or failed');
    }
  };

  const handleSaveStakingConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setStatusMsg('');
    const emission = Number(dailyEmissionInput || 0);
    const minW = Number(minWithdrawalInput || 0);
    const feeW = Number(withdrawalFeeInput || 0);
    if (!Number.isFinite(emission) || emission < 0) {
      setErrorMsg('Daily emission must be 0 or greater.');
      return;
    }
    if (!Number.isFinite(minW) || minW < 0 || !Number.isFinite(feeW) || feeW < 0) {
      setErrorMsg('Minimum withdrawal and withdrawal network fee must be 0 or greater.');
      return;
    }
    if (minW > 0 && minW <= feeW) {
      setErrorMsg('Minimum withdrawal amount must be strictly greater than the withdrawal network fee.');
      return;
    }
    const payload: Record<string, unknown> = {
      id: 'main',
      dailyEmissionPaisa: emission,
      minWithdrawalPaisa: minW,
      withdrawalFeePaisa: feeW,
      treasuryAddress: treasuryAddrInput.trim(),
      jvaultPoolAddress: jvaultPoolInput.trim(),
      paisaMasterAddress: paisaMasterInput.trim() || DEFAULT_PAISA_MASTER,
      updatedBy: user.uid,
      updatedAt: serverTimestamp(),
    };
    if (stakingConfig?.lastEpochDate) payload.lastEpochDate = stakingConfig.lastEpochDate;
    if (stakingConfig?.lastEpochRatePercent !== undefined) {
      payload.lastEpochRatePercent = stakingConfig.lastEpochRatePercent;
    }

    try {
      await setDoc(doc(db, 'staking_config', 'main'), payload);
      setStatusMsg('Profit-share vault & withdrawal fee configuration saved to Firestore.');
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'staking_config/main');
    }
  };

  const handleSeedDefaultPlans = async () => {
    setErrorMsg('');
    setStatusMsg('');
    const batch = writeBatch(db);
    batch.set(doc(db, 'staking_plans', 'plan_30d'), {
      id: 'plan_30d',
      label: '30 Days Standard',
      lockDays: 30,
      multiplier: 1.0,
      minStake: 10,
      isActive: true,
      createdBy: user.uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    batch.set(doc(db, 'staking_plans', 'plan_90d'), {
      id: 'plan_90d',
      label: '90 Days Boosted',
      lockDays: 90,
      multiplier: 1.5,
      minStake: 10,
      isActive: true,
      createdBy: user.uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    try {
      await batch.commit();
      setStatusMsg('Default plans (30 Days ×1.0 & 90 Days ×1.5) created.');
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'staking_plans');
    }
  };

  const handleAddPlan = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setStatusMsg('');
    const mult = Number(planMultiplier);
    const days = Number(planLockDays);
    const minS = Number(planMinStake);
    if (!planLabel.trim() || !Number.isFinite(mult) || mult < 0.1 || mult > 10) {
      setErrorMsg('Multiplier must be between 0.1 and 10.');
      return;
    }
    const planId = `plan_${days}d_${Date.now()}`;
    try {
      await setDoc(doc(db, 'staking_plans', planId), {
        id: planId,
        label: planLabel.trim().slice(0, 64),
        lockDays: days,
        multiplier: mult,
        minStake: Math.max(0, minS),
        isActive: true,
        createdBy: user.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      setPlanLabel('');
      setStatusMsg(`Staking plan "${planLabel.trim()}" added.`);
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `staking_plans/${planId}`);
    }
  };

  const handleTogglePlan = async (plan: StakingPlan) => {
    try {
      await setDoc(doc(db, 'staking_plans', plan.id), {
        id: plan.id,
        label: plan.label,
        lockDays: plan.lockDays,
        multiplier: plan.multiplier,
        minStake: plan.minStake,
        isActive: !plan.isActive,
        createdBy: plan.createdBy,
        createdAt: plan.createdAt,
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `staking_plans/${plan.id}`);
    }
  };

  const handleDeletePlan = async (planId: string) => {
    try {
      await deleteDoc(doc(db, 'staking_plans', planId));
      setStatusMsg('Plan removed.');
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `staking_plans/${planId}`);
    }
  };

  const handleVerifyBatchDeposits = async () => {
    const treasury = treasuryAddrInput.trim();
    if (!treasury) {
      setErrorMsg('Enter Treasury Address first.');
      return;
    }
    setVerifyingBatch(true);
    setErrorMsg('');
    try {
      const res = await fetch('/api/staking/paisa/verify-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          treasuryAddress: treasury,
          txHashes: activePositions.map((p) => p.depositTxHash),
        }),
      });
      const data = (await res.json()) as { verifiedMap?: Record<string, boolean>; error?: string };
      if (!res.ok) throw new Error(data.error || 'Batch verification failed');
      setVerifiedTxMap(data.verifiedMap || {});
      setStatusMsg(`Checked ${activePositions.length} active positions against Treasury on TON.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Verification error');
    } finally {
      setVerifyingBatch(false);
    }
  };

  const handleDistributeDailyEpoch = async () => {
    setErrorMsg('');
    setStatusMsg('');
    const emission = Number(dailyEmissionInput || stakingConfig?.dailyEmissionPaisa || 0);
    if (!Number.isFinite(emission) || emission <= 0) {
      setErrorMsg('Daily Emission must be greater than 0.');
      return;
    }
    if (activePositions.length === 0 || totalNetworkPower <= 0) {
      setErrorMsg('No active positions with effective power to distribute to.');
      return;
    }
    const cleanDate = epochDateInput.trim();
    if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(cleanDate)) {
      setErrorMsg('Epoch date must be YYYY-MM-DD.');
      return;
    }
    if (stakingEpochs.some((e) => e.epochDate === cleanDate)) {
      setErrorMsg(`Epoch ${cleanDate} was already distributed.`);
      return;
    }

    setDistributingEpoch(true);
    try {
      const batch = writeBatch(db);
      const baseDailyRatePercent = Number(((emission / totalNetworkPower) * 100).toFixed(6));

      const dateKey = cleanDate.replace(/-/g, '_');

      for (const pos of activePositions) {
        const share = Number(((pos.effectivePower / totalNetworkPower) * emission).toFixed(6));
        const nextAccrued = Number((Number(pos.accruedRewardPaisa || 0) + share).toFixed(6));
        const posPayload: Record<string, unknown> = {
          id: pos.id,
          uid: pos.uid,
          walletAddress: pos.walletAddress,
          planId: pos.planId,
          planLabel: pos.planLabel,
          amountPaisa: pos.amountPaisa,
          multiplier: pos.multiplier,
          effectivePower: pos.effectivePower,
          lockDays: pos.lockDays,
          unlockAt: pos.unlockAt,
          accruedRewardPaisa: nextAccrued,
          claimedRewardPaisa: pos.claimedRewardPaisa,
          depositTxHash: pos.depositTxHash,
          lastEpochDate: cleanDate,
          status: pos.status,
          createdAt: pos.createdAt,
          updatedAt: serverTimestamp(),
        };
        batch.set(doc(db, 'staking_positions', pos.id), posPayload);

        const logId = `rl_${dateKey}_${pos.id}`.slice(0, 128);
        batch.set(doc(db, 'staking_reward_logs', logId), {
          id: logId,
          uid: pos.uid,
          positionId: pos.id,
          epochDate: cleanDate,
          amountPaisa: share,
          effectivePower: pos.effectivePower,
          dailyRatePercent: Number((baseDailyRatePercent * pos.multiplier).toFixed(6)),
          source: 'admin',
          createdAt: serverTimestamp(),
        });
      }

      const epochId = `ep_${dateKey}`;
      batch.set(doc(db, 'staking_epochs', epochId), {
        id: epochId,
        epochDate: cleanDate,
        dailyEmissionPaisa: emission,
        networkEffectivePower: Number(totalNetworkPower.toFixed(6)),
        dailyRatePercent: baseDailyRatePercent,
        positionsCredited: activePositions.length,
        executedBy: user.uid,
        createdAt: serverTimestamp(),
      });

      batch.set(doc(db, 'staking_config', 'main'), {
        id: 'main',
        dailyEmissionPaisa: emission,
        minWithdrawalPaisa: Number(minWithdrawalInput || stakingConfig?.minWithdrawalPaisa || 1500),
        withdrawalFeePaisa: Number(withdrawalFeeInput || stakingConfig?.withdrawalFeePaisa || 150),
        treasuryAddress: treasuryAddrInput.trim(),
        jvaultPoolAddress: jvaultPoolInput.trim(),
        paisaMasterAddress: paisaMasterInput.trim() || DEFAULT_PAISA_MASTER,
        lastEpochDate: cleanDate,
        lastEpochRatePercent: baseDailyRatePercent,
        updatedBy: user.uid,
        updatedAt: serverTimestamp(),
      });

      await batch.commit();
      setStatusMsg(
        `Distributed ${emission} PAISA across ${activePositions.length} positions (${baseDailyRatePercent.toFixed(4)}% base daily rate) for ${cleanDate}.`,
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'staking_epochs');
    } finally {
      setDistributingEpoch(false);
    }
  };

  const commitPaidWithdrawal = async (req: StakingWithdrawal, txHash: string) => {
    const pos = stakingPositions.find((p) => p.id === req.positionId);
    const batch = writeBatch(db);
    const grossPaisa = Number(req.grossAmountPaisa ?? req.amountPaisa);
    const feePaisa = Number(req.feePaisa ?? 0);

    batch.set(doc(db, 'staking_withdrawals', req.id), {
      id: req.id,
      uid: req.uid,
      positionId: req.positionId,
      walletAddress: req.walletAddress,
      kind: req.kind,
      grossAmountPaisa: grossPaisa,
      feePaisa,
      amountPaisa: req.amountPaisa,
      status: 'paid',
      payoutTxHash: txHash.slice(0, 155),
      processedBy: user.uid,
      createdAt: req.createdAt,
      updatedAt: serverTimestamp(),
    });

    if (pos) {
      if (req.kind === 'reward') {
        const nextClaimed = Math.min(
          pos.accruedRewardPaisa,
          Number((Number(pos.claimedRewardPaisa || 0) + grossPaisa).toFixed(6)),
        );
        const posUpdate: Record<string, unknown> = {
          id: pos.id,
          uid: pos.uid,
          walletAddress: pos.walletAddress,
          planId: pos.planId,
          planLabel: pos.planLabel,
          amountPaisa: pos.amountPaisa,
          multiplier: pos.multiplier,
          effectivePower: pos.effectivePower,
          lockDays: pos.lockDays,
          unlockAt: pos.unlockAt,
          accruedRewardPaisa: pos.accruedRewardPaisa,
          claimedRewardPaisa: nextClaimed,
          depositTxHash: pos.depositTxHash,
          status: pos.status,
          createdAt: pos.createdAt,
          updatedAt: serverTimestamp(),
        };
        if (pos.lastEpochDate) posUpdate.lastEpochDate = pos.lastEpochDate;
        batch.set(doc(db, 'staking_positions', pos.id), posUpdate);
      } else {
        const posUpdate: Record<string, unknown> = {
          id: pos.id,
          uid: pos.uid,
          walletAddress: pos.walletAddress,
          planId: pos.planId,
          planLabel: pos.planLabel,
          amountPaisa: pos.amountPaisa,
          multiplier: pos.multiplier,
          effectivePower: pos.effectivePower,
          lockDays: pos.lockDays,
          unlockAt: pos.unlockAt,
          accruedRewardPaisa: pos.accruedRewardPaisa,
          claimedRewardPaisa: pos.claimedRewardPaisa,
          depositTxHash: pos.depositTxHash,
          status: 'withdrawn',
          createdAt: pos.createdAt,
          updatedAt: serverTimestamp(),
        };
        if (pos.lastEpochDate) posUpdate.lastEpochDate = pos.lastEpochDate;
        batch.set(doc(db, 'staking_positions', pos.id), posUpdate);
        batch.set(doc(db, 'stake_ledger', pos.id), {
          id: pos.id,
          planId: pos.planId,
          amountPaisa: pos.amountPaisa,
          effectivePower: pos.effectivePower,
          status: 'withdrawn',
          createdAt: pos.createdAt,
          updatedAt: serverTimestamp(),
        });
      }
    }

    await batch.commit();
  };

  const handlePayWithdrawalWithWallet = async (req: StakingWithdrawal) => {
    setErrorMsg('');
    setStatusMsg('');
    if (!tonAddress) {
      setAuthModalOpen(true);
      return;
    }
    setPayoutBusyId(req.id);
    try {
      const buildRes = await fetch('/api/staking/paisa/build-transfer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          senderAddress: tonAddress,
          recipientAddress: req.walletAddress,
          masterAddress: paisaMasterInput.trim() || DEFAULT_PAISA_MASTER,
          amountHuman: String(req.amountPaisa),
          decimals: 9,
        }),
      });
      const built = (await buildRes.json()) as {
        message?: { address: string; amount: string; payload: string };
        error?: string;
      };
      if (!buildRes.ok || !built.message) throw new Error(built.error || 'Failed to build payout tx');

      const tx = await tonConnectUI.sendTransaction({
        validUntil: Math.floor(Date.now() / 1000) + 300,
        messages: [built.message],
      });

      await commitPaidWithdrawal(req, tx.boc.slice(0, 80));
      setStatusMsg(`Paid ${req.amountPaisa} PAISA (${req.kind}) via TON Connect & updated ledger.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Cold-wallet payout failed');
    } finally {
      setPayoutBusyId('');
    }
  };

  const handleManualMarkPaid = async (req: StakingWithdrawal) => {
    const txHash = (manualTxHashes[req.id] || '').trim();
    if (!txHash) {
      setErrorMsg('Paste the TON transaction hash from your cold wallet before marking paid.');
      return;
    }
    setPayoutBusyId(req.id);
    setErrorMsg('');
    try {
      await commitPaidWithdrawal(req, txHash);
      setStatusMsg(`Withdrawal ${req.id} marked paid with txHash.`);
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `staking_withdrawals/${req.id}`);
    } finally {
      setPayoutBusyId('');
    }
  };

  const handleRejectWithdrawal = async (req: StakingWithdrawal) => {
    setPayoutBusyId(req.id);
    setErrorMsg('');
    try {
      await setDoc(doc(db, 'staking_withdrawals', req.id), {
        id: req.id,
        uid: req.uid,
        positionId: req.positionId,
        walletAddress: req.walletAddress,
        kind: req.kind,
        grossAmountPaisa: Number(req.grossAmountPaisa ?? req.amountPaisa),
        feePaisa: Number(req.feePaisa ?? 0),
        amountPaisa: req.amountPaisa,
        status: 'rejected',
        adminNote: 'Rejected by administrator',
        processedBy: user.uid,
        createdAt: req.createdAt,
        updatedAt: serverTimestamp(),
      });
      setStatusMsg(`Withdrawal ${req.id} rejected.`);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `staking_withdrawals/${req.id}`);
    } finally {
      setPayoutBusyId('');
    }
  };

  return (
    <div className="max-w-4xl mx-auto px-4 lg:px-6 py-8 pb-24 md:pb-10 space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-white">{labels.title}</h1>
        <p className="text-xs text-slate-400 mt-1">{labels.subtitle}</p>
      </div>

      <AdminHotWalletPanel fa={language === 'fa'} />
      <AdminBscPanel fa={language === 'fa'} />
      <AdminWithdrawalsPanel fa={language === 'fa'} />
      <AdminSecurityPanel fa={language === 'fa'} />
      <AdminTransfersPanel fa={language === 'fa'} />
      <AdminListingsPanel fa={language === 'fa'} />
      <AdminKycPayoutsPanel fa={language === 'fa'} />
      <AdminProfilePanel fa={language === 'fa'} />
      <AdminMessagesPanel fa={language === 'fa'} />
      <AdminPartnerApiPanel fa={language === 'fa'} />
      <AdminSpotPanel fa={language === 'fa'} />
      <AdminCrossChainPanel fa={language === 'fa'} />

      <div className="flex flex-wrap gap-1 p-1 bg-[#111827] border border-slate-800 rounded-lg w-fit">
        {(
          [
            { id: 'token', label: labels.tabToken },
            { id: 'pool', label: labels.tabPool },
            { id: 'staking', label: labels.tabStaking },
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => {
              setTab(item.id);
              setErrorMsg('');
              setStatusMsg('');
            }}
            className={`px-4 py-2 text-xs font-semibold rounded-md cursor-pointer ${
              tab === item.id ? 'bg-emerald-600 text-white' : 'text-slate-400 hover:text-white'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {errorMsg && (
        <div className="p-3 bg-rose-950/60 border border-rose-800 rounded-lg text-xs text-rose-200">{errorMsg}</div>
      )}
      {statusMsg && (
        <div className="p-3 bg-emerald-950/60 border border-emerald-800 rounded-lg text-xs text-emerald-200">
          {statusMsg}
        </div>
      )}

      {tab === 'token' && (
        <div className="space-y-6">
          <form onSubmit={handlePublishToken} className="bg-[#111827] border border-slate-800 rounded-xl p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setChain('TON');
                    setDecimals('9');
                  }}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-md cursor-pointer ${
                    chain === 'TON' ? 'bg-sky-600 text-white' : 'bg-[#0B0F19] text-slate-400'
                  }`}
                >
                  TON Jetton
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setChain('EVM');
                    setDecimals('18');
                  }}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-md cursor-pointer ${
                    chain === 'EVM' ? 'bg-emerald-600 text-white' : 'bg-[#0B0F19] text-slate-400'
                  }`}
                >
                  EVM ERC-20
                </button>
              </div>

              {chain === 'EVM' && (
                <select
                  value={evmChainId}
                  onChange={(e) => setEvmChainId(Number(e.target.value))}
                  className="px-3 py-1.5 bg-[#0B0F19] border border-slate-700 rounded-lg text-xs text-white font-semibold"
                >
                  {EVM_LISTING_CHAINS.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              )}
            </div>

            <div className="space-y-1.5">
              <label className="text-xs text-slate-400">Contract / Master Address</label>
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  dir="ltr"
                  type="text"
                  required
                  value={contractAddress}
                  onChange={(e) => setContractAddress(e.target.value)}
                  placeholder={chain === 'TON' ? 'EQ...' : '0x...'}
                  className="flex-1 px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white font-mono-num"
                />
                {chain === 'TON' ? (
                  <button
                    type="button"
                    onClick={handleFetchJettonInfo}
                    className="px-3 py-2 bg-sky-600/20 text-sky-300 border border-sky-500/40 text-xs rounded-lg hover:bg-sky-600/30 cursor-pointer whitespace-nowrap"
                  >
                    {labels.fetchJetton}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleFetchEvmTokenInfo}
                    className="px-3 py-2 bg-emerald-600/20 text-emerald-300 border border-emerald-500/40 text-xs rounded-lg hover:bg-emerald-600/30 cursor-pointer whitespace-nowrap"
                  >
                    {language === 'fa' ? 'استعلام خودکار EVM' : 'Auto-Fetch ERC-20 Info'}
                  </button>
                )}
              </div>
            </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="space-y-1">
              <label className="text-xs text-slate-400">Symbol</label>
              <input
                type="text"
                required
                value={symbol}
                onChange={(e) => setSymbol(e.target.value)}
                className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs text-slate-400">Token Name</label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs text-slate-400">Decimals</label>
              <input
                type="number"
                required
                value={decimals}
                onChange={(e) => setDecimals(e.target.value)}
                className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white font-mono-num"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1">
              <label className="text-xs text-slate-400">Logo URL (optional)</label>
              <input
                type="url"
                value={logoUrl}
                onChange={(e) => setLogoUrl(e.target.value)}
                className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs text-slate-400">Platform Fee (bps, e.g. 25 = 0.25%)</label>
              <input
                type="number"
                value={feeBps}
                onChange={(e) => setFeeBps(e.target.value)}
                className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white font-mono-num"
              />
            </div>
          </div>

          <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
            <input type="checkbox" checked={verified} onChange={(e) => setVerified(e.target.checked)} />
            <span>Mark as Exchange Verified Token</span>
          </label>

          <button
            type="submit"
            className="w-full py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold rounded-lg cursor-pointer"
          >
            {labels.publishToken}
          </button>
        </form>

          {listedTokens.length > 0 && (
            <div className="bg-[#111827] border border-slate-800 rounded-xl p-6 space-y-3">
              <h3 className="text-sm font-semibold text-white">
                {language === 'fa' ? 'مدیریت توکن‌های لیست‌شده' : 'Manage Listed Tokens'}
              </h3>
              <div className="overflow-x-auto">
                <table className="w-full text-xs font-mono-num">
                  <thead>
                    <tr className="border-b border-slate-800 text-slate-400">
                      <th className="py-2 text-start">Token</th>
                      <th className="py-2 text-start">Network</th>
                      <th className="py-2 text-start">Contract</th>
                      <th className="py-2 text-end">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60">
                    {listedTokens.map((tok) => {
                      const netLabel =
                        tok.chain === 'TON'
                          ? 'TON'
                          : EVM_LISTING_CHAINS.find((c) => c.id === tok.chainId)?.name || `EVM (${tok.chainId})`;
                      return (
                        <tr key={tok.id}>
                          <td className="py-2.5 text-white font-semibold">{tok.symbol}</td>
                          <td className="py-2.5 text-slate-300">{netLabel}</td>
                          <td dir="ltr" className="py-2.5 text-slate-400 max-w-[160px] truncate">
                            {tok.contractAddress}
                          </td>
                          <td className="py-2.5 text-end">
                            <button
                              type="button"
                              onClick={() => handleDeleteToken(tok.id)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] bg-rose-950/60 hover:bg-rose-900/80 border border-rose-800/70 text-rose-200 rounded cursor-pointer"
                            >
                              <Trash2 className="w-3 h-3" />
                              <span>{language === 'fa' ? 'حذف' : 'Delete'}</span>
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {tab === 'pool' && (
        <form onSubmit={handleCreatePool} className="bg-[#111827] border border-slate-800 rounded-xl p-6 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1">
              <label className="text-xs text-slate-400">Listed Jetton</label>
              <select
                value={selectedJettonId}
                onChange={(e) => setSelectedJettonId(e.target.value)}
                className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white"
              >
                {listedTokens.map((tok) => (
                  <option key={tok.id} value={tok.id}>
                    {tok.symbol} · {tok.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <label className="text-xs text-slate-400">Pair Asset</label>
              <select
                value={pairTokenSymbol}
                onChange={(e) => setPairTokenSymbol(e.target.value as 'GRAM' | 'USDT')}
                className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white"
              >
                <option value="GRAM">GRAM</option>
                <option value="USDT">USDT (TON)</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1">
              <label className="text-xs text-slate-400">Initial Jetton Liquidity</label>
              <input
                type="number"
                value={initialJettonAmount}
                onChange={(e) => setInitialJettonAmount(e.target.value)}
                className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white font-mono-num"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs text-slate-400">Initial {pairTokenSymbol} Liquidity</label>
              <input
                type="number"
                value={initialPairAmount}
                onChange={(e) => setInitialPairAmount(e.target.value)}
                className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white font-mono-num"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1">
              <label className="text-xs text-slate-400">STON.fi Pool Address (if existing)</label>
              <input
                type="text"
                value={poolAddressInput}
                onChange={(e) => setPoolAddressInput(e.target.value)}
                placeholder="EQ... (defaults to STON.fi Router)"
                className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white font-mono-num"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs text-slate-400">Estimated APR (%)</label>
              <input
                type="number"
                value={aprEstimate}
                onChange={(e) => setAprEstimate(e.target.value)}
                className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white font-mono-num"
              />
            </div>
          </div>

          <button
            type="submit"
            className="w-full py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold rounded-lg cursor-pointer"
          >
            {labels.createPoolBtn}
          </button>
        </form>
      )}

      {tab === 'staking' && (
        <div className="space-y-6">
          {/* 1. Global Vault & Emission Config */}
          <form
            onSubmit={handleSaveStakingConfig}
            className="bg-[#111827] border border-slate-800 rounded-xl p-6 space-y-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-white">
                  1. PAISA Profit-Share Vault &amp; JVault Pool Configuration
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Configure public Treasury address (cold wallet — no private keys stored), daily emission budget, and JVault contract address.
                </p>
              </div>
              <ShieldCheck className="w-5 h-5 text-emerald-400" />
            </div>

            {(!stakingConfig || Number(stakingConfig.dailyEmissionPaisa ?? 0) <= 0) && (
              <div className="p-3 bg-amber-950/60 border border-amber-700/70 rounded-lg text-xs text-amber-200">
                {language === 'fa'
                  ? 'توجه: تنظیمات استیکینگ هنوز در فایرستور ذخیره نشده است (یا Daily Emission صفر است). تا زمانی که دکمه «ذخیره تنظیمات استیکینگ» را در پایین همین فرم نزنید، کرون‌جاب سود روزانه را توزیع نمی‌کند.'
                  : 'Action required: staking_config/main is not saved in Firestore yet (or Daily Emission is 0). Click Save Staking Config below so the automated cron job can distribute daily profit.'}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1">
                <label className="text-xs text-slate-400">Daily Emission Budget (PAISA / day)</label>
                <input
                  dir="ltr"
                  type="number"
                  step="any"
                  min="0"
                  required
                  value={dailyEmissionInput}
                  onChange={(e) => setDailyEmissionInput(e.target.value)}
                  className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white font-mono-num"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs text-slate-400">Public Treasury Wallet Address (TON)</label>
                <input
                  dir="ltr"
                  type="text"
                  value={treasuryAddrInput}
                  onChange={(e) => setTreasuryAddrInput(e.target.value)}
                  placeholder="EQ... or UQ..."
                  className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white font-mono-num"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs text-slate-400">Min Withdrawal Amount (PAISA)</label>
                <input
                  dir="ltr"
                  type="number"
                  step="any"
                  min="0"
                  required
                  value={minWithdrawalInput}
                  onChange={(e) => setMinWithdrawalInput(e.target.value)}
                  className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white font-mono-num"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs text-slate-400">Withdrawal Network Fee (PAISA · deducted from user)</label>
                <input
                  dir="ltr"
                  type="number"
                  step="any"
                  min="0"
                  required
                  value={withdrawalFeeInput}
                  onChange={(e) => setWithdrawalFeeInput(e.target.value)}
                  className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white font-mono-num"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs text-slate-400">PAISA Jetton Master Contract</label>
                <input
                  dir="ltr"
                  type="text"
                  value={paisaMasterInput}
                  onChange={(e) => setPaisaMasterInput(e.target.value)}
                  className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white font-mono-num"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs text-slate-400">JVault Pool Contract Address (TON Mainnet)</label>
                <input
                  dir="ltr"
                  type="text"
                  value={jvaultPoolInput}
                  onChange={(e) => setJvaultPoolInput(e.target.value)}
                  placeholder="EQ... (optional, leaves live directory picker available)"
                  className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white font-mono-num"
                />
              </div>
            </div>

            <button
              type="submit"
              className="w-full py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold rounded-lg cursor-pointer"
            >
              {labels.createStakingBtn}
            </button>
          </form>

          {/* 2. Lock Plans & Multipliers */}
          <div className="bg-[#111827] border border-slate-800 rounded-xl p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-white">2. Lock Plans &amp; Power Multipliers</h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Define lock durations and power weights (e.g., 30d ×1.0, 90d ×1.5).
                </p>
              </div>
              {stakingPlans.length === 0 && (
                <button
                  type="button"
                  onClick={handleSeedDefaultPlans}
                  className="px-3 py-1.5 bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold rounded-lg cursor-pointer"
                >
                  Seed Default Plans (30d ×1.0 &amp; 90d ×1.5)
                </button>
              )}
            </div>

            <form onSubmit={handleAddPlan} className="grid grid-cols-2 sm:grid-cols-5 gap-3 items-end">
              <div className="col-span-2 sm:col-span-2 space-y-1">
                <label className="text-xs text-slate-400">Plan Label</label>
                <input
                  type="text"
                  required
                  value={planLabel}
                  onChange={(e) => setPlanLabel(e.target.value)}
                  placeholder="e.g. 90 Days Boosted"
                  className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs text-slate-400">Lock Days</label>
                <input
                  dir="ltr"
                  type="number"
                  min="0"
                  required
                  value={planLockDays}
                  onChange={(e) => setPlanLockDays(e.target.value)}
                  className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white font-mono-num"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs text-slate-400">Multiplier</label>
                <input
                  dir="ltr"
                  type="number"
                  step="0.1"
                  min="0.1"
                  max="10"
                  required
                  value={planMultiplier}
                  onChange={(e) => setPlanMultiplier(e.target.value)}
                  className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white font-mono-num"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs text-slate-400">Min Stake</label>
                <div className="flex gap-2">
                  <input
                    dir="ltr"
                    type="number"
                    step="any"
                    min="0"
                    required
                    value={planMinStake}
                    onChange={(e) => setPlanMinStake(e.target.value)}
                    className="w-full px-2.5 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white font-mono-num"
                  />
                  <button
                    type="submit"
                    className="px-3 py-2 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold rounded-lg cursor-pointer shrink-0"
                  >
                    Add
                  </button>
                </div>
              </div>
            </form>

            {stakingPlans.length > 0 && (
              <div className="divide-y divide-slate-800 border border-slate-800 rounded-lg bg-[#0B0F19]">
                {stakingPlans.map((plan) => (
                  <div key={plan.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs">
                    <div className="flex items-center gap-3 font-mono-num" dir="ltr">
                      <span className="font-semibold text-white">{plan.label}</span>
                      <span className="text-slate-400">{plan.lockDays}d</span>
                      <span className="text-emerald-400">×{plan.multiplier}</span>
                      <span className="text-slate-500">Min {plan.minStake}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleTogglePlan(plan)}
                        className={`px-2.5 py-1 rounded text-[11px] font-semibold cursor-pointer ${
                          plan.isActive ? 'bg-emerald-950 text-emerald-300 border border-emerald-800' : 'bg-slate-800 text-slate-400'
                        }`}
                      >
                        {plan.isActive ? 'Active' : 'Paused'}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeletePlan(plan.id)}
                        className="p-1.5 text-rose-400 hover:bg-rose-950/60 rounded cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <AdminStakingPoolPanel fa={language === 'fa'} />

          {/* 3. Distribute Daily Profit Epoch */}
          <div className="bg-[#111827] border border-slate-800 rounded-xl p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-white">3. Distribute Daily Mudarabah Profit Epoch</h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Credits accrued rewards to all active PAISA positions: (User Power ÷ Network Power) × Daily Emission.
                </p>
              </div>
              <button
                type="button"
                disabled={verifyingBatch || activePositions.length === 0}
                onClick={handleVerifyBatchDeposits}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-[#0B0F19] border border-slate-700 hover:border-slate-500 text-slate-200 text-xs rounded-lg cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${verifyingBatch ? 'animate-spin' : ''}`} />
                Verify Deposits On-Chain
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs font-mono-num" dir="ltr">
              <div className="p-3 bg-[#0B0F19] border border-slate-800 rounded-lg">
                <div className="text-slate-400">Active Positions</div>
                <div className="text-sm font-semibold text-white mt-0.5">{activePositions.length}</div>
              </div>
              <div className="p-3 bg-[#0B0F19] border border-slate-800 rounded-lg">
                <div className="text-slate-400">Principal Staked</div>
                <div className="text-sm font-semibold text-white mt-0.5">{totalPrincipalPaisa.toLocaleString()} PAISA</div>
              </div>
              <div className="p-3 bg-[#0B0F19] border border-slate-800 rounded-lg">
                <div className="text-slate-400">Network Eff. Power</div>
                <div className="text-sm font-semibold text-sky-400 mt-0.5">{totalNetworkPower.toLocaleString()} PAISA</div>
              </div>
              <div className="p-3 bg-[#0B0F19] border border-slate-800 rounded-lg">
                <div className="text-slate-400">Projected Base Rate</div>
                <div className="text-sm font-semibold text-emerald-400 mt-0.5">
                  {totalNetworkPower > 0 ? ((Number(dailyEmissionInput || 0) / totalNetworkPower) * 100).toFixed(4) : '0.0000'}%
                </div>
              </div>
            </div>

            <div className="p-3 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs space-y-1" dir="ltr">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-slate-300 font-semibold">Automated Cron Endpoint (cron-job.org)</span>
                <span className="text-[11px] text-emerald-400 font-mono-num">UTC Daily Idempotent Lock</span>
              </div>
              <div className="text-[11px] font-mono-num text-sky-400 break-all">
                {typeof window !== 'undefined' ? `${window.location.origin}/api/cron/distribute-epoch` : '/api/cron/distribute-epoch'}
              </div>
              <div className="text-[11px] text-slate-500">
                Set header <code className="text-slate-300">x-cron-secret: &lt;CRON_SECRET&gt;</code> or{' '}
                <code className="text-slate-300">Authorization: Bearer &lt;CRON_SECRET&gt;</code> in cron-job.org. Duplicate runs for the same UTC date are safely skipped.
              </div>
            </div>

            <div className="flex flex-col sm:flex-row gap-3 items-end">
              <div className="space-y-1 w-full sm:w-52">
                <label className="text-xs text-slate-400">Epoch Date (UTC)</label>
                <input
                  dir="ltr"
                  type="date"
                  value={epochDateInput}
                  onChange={(e) => setEpochDateInput(e.target.value)}
                  className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white font-mono-num"
                />
              </div>
              <button
                type="button"
                disabled={distributingEpoch || activePositions.length === 0}
                onClick={handleDistributeDailyEpoch}
                className="flex-1 w-full py-2.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-semibold rounded-lg cursor-pointer"
              >
                {distributingEpoch
                  ? 'Crediting Positions in Firestore...'
                  : `Manual Trigger: Distribute ${dailyEmissionInput || 0} PAISA for ${epochDateInput}`}
              </button>
            </div>

            {activePositions.length > 0 && (
              <div className="overflow-x-auto pt-2">
                <table className="w-full text-[11px] font-mono-num" dir="ltr">
                  <thead>
                    <tr className="text-slate-500 border-b border-slate-800">
                      <th className="py-1.5 text-start">Wallet</th>
                      <th className="py-1.5 text-start">Plan</th>
                      <th className="py-1.5 text-end">Amount</th>
                      <th className="py-1.5 text-end">Power</th>
                      <th className="py-1.5 text-end">Accrued</th>
                      <th className="py-1.5 text-end">On-Chain</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60">
                    {activePositions.slice(0, 20).map((pos) => {
                      const v = verifiedTxMap[pos.depositTxHash];
                      return (
                        <tr key={pos.id}>
                          <td className="py-1.5 text-slate-300">
                            {pos.walletAddress.slice(0, 6)}...{pos.walletAddress.slice(-5)}
                          </td>
                          <td className="py-1.5 text-slate-400">{pos.planLabel}</td>
                          <td className="py-1.5 text-end text-white">{pos.amountPaisa}</td>
                          <td className="py-1.5 text-end text-sky-400">{pos.effectivePower}</td>
                          <td className="py-1.5 text-end text-emerald-400">{pos.accruedRewardPaisa.toFixed(4)}</td>
                          <td className="py-1.5 text-end">
                            {v === true ? (
                              <span className="text-emerald-400">Verified</span>
                            ) : v === false ? (
                              <span className="text-rose-400">Unverified</span>
                            ) : (
                              <span className="text-slate-500">—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* 4. Withdrawal & Unstake Requests Queue */}
          <div className="bg-[#111827] border border-slate-800 rounded-xl p-6 space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold text-white">4. Cold-Wallet Withdrawal &amp; Unstake Queue</h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Sign payouts directly via Admin TON Connect cold wallet or paste a manual cold-wallet tx hash.
                </p>
              </div>
              <span className="text-xs font-mono-num text-amber-400">{pendingWithdrawals.length} Pending</span>
            </div>

            {pendingWithdrawals.length === 0 ? (
              <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-slate-400">
                No pending withdrawal or principal unstake requests.
              </div>
            ) : (
              <div className="space-y-3">
                {pendingWithdrawals.map((req) => (
                  <div
                    key={req.id}
                    className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono-num" dir="ltr">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="uppercase font-semibold text-amber-400">{req.kind}</span>
                        <span className="text-slate-600">·</span>
                        <span className="text-emerald-400 font-semibold">Net Payout: {req.amountPaisa} PAISA</span>
                        {Number(req.feePaisa || 0) > 0 && (
                          <span className="text-slate-400">
                            (Gross {Number(req.grossAmountPaisa ?? req.amountPaisa)} − Fee {req.feePaisa})
                          </span>
                        )}
                        <span className="text-slate-600">·</span>
                        <a
                          href={`https://tonviewer.com/${encodeURIComponent(req.walletAddress)}`}
                          target="_blank"
                          rel="noreferrer"
                          className="text-sky-400 hover:underline inline-flex items-center gap-1"
                        >
                          {req.walletAddress.slice(0, 8)}...{req.walletAddress.slice(-6)}
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      </div>
                      <span className="text-[11px] text-slate-500">Pos: {req.positionId}</span>
                    </div>

                    <div className="flex flex-col sm:flex-row gap-2">
                      <button
                        type="button"
                        disabled={payoutBusyId === req.id}
                        onClick={() => handlePayWithdrawalWithWallet(req)}
                        className="px-3 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-semibold rounded-lg cursor-pointer shrink-0"
                      >
                        {payoutBusyId === req.id ? 'Processing...' : 'Pay via Cold Wallet (TON Connect)'}
                      </button>

                      <input
                        dir="ltr"
                        type="text"
                        value={manualTxHashes[req.id] || ''}
                        onChange={(e) =>
                          setManualTxHashes((prev) => ({ ...prev, [req.id]: e.target.value }))
                        }
                        placeholder="Or paste paid TxHash..."
                        className="flex-1 px-3 py-2 bg-[#111827] border border-slate-800 rounded-lg text-xs text-white font-mono-num"
                      />

                      <button
                        type="button"
                        disabled={payoutBusyId === req.id}
                        onClick={() => handleManualMarkPaid(req)}
                        className="inline-flex items-center justify-center gap-1 px-3 py-2 bg-sky-600/20 hover:bg-sky-600/30 border border-sky-500/40 text-sky-300 text-xs font-semibold rounded-lg cursor-pointer shrink-0"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" /> Mark Paid
                      </button>

                      <button
                        type="button"
                        disabled={payoutBusyId === req.id}
                        onClick={() => handleRejectWithdrawal(req)}
                        className="inline-flex items-center justify-center gap-1 px-3 py-2 bg-rose-950/60 hover:bg-rose-900/70 border border-rose-800 text-rose-200 text-xs font-semibold rounded-lg cursor-pointer shrink-0"
                      >
                        <XCircle className="w-3.5 h-3.5" /> Reject
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
