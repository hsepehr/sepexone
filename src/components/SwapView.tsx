import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowDownUp, ExternalLink, RefreshCw, ShieldCheck } from 'lucide-react';
import { useTonConnectUI } from '@tonconnect/ui-react';
import { useAccount, usePublicClient, useSendTransaction, useSwitchChain, useWriteContract } from 'wagmi';
import { erc20Abi, parseUnits } from 'viem';
import { useAuthBridge } from '../context/AuthBridgeContext';
import { t } from '../i18n/translations';

interface SwapAsset {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  logoUrl?: string;
  usdPrice?: number | null;
  verified?: boolean;
  isCustomListed?: boolean;
  feeBps?: number;
  chainId?: number;
}

const DEFAULT_TON_ASSETS: SwapAsset[] = [
  {
    address: 'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c',
    symbol: 'TON',
    name: 'Toncoin',
    decimals: 9,
    verified: true,
  },
  {
    address: 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs',
    symbol: 'USDT',
    name: 'Tether USD (TON)',
    decimals: 6,
    verified: true,
  },
  {
    address: 'EQAvlWFDxGF2lXm67y4yzC17wYKD9A0guwPkMs1gOsM__NOT',
    symbol: 'NOT',
    name: 'Notcoin',
    decimals: 9,
    verified: true,
  },
];

const EVM_SWAP_CHAINS = [
  { id: 56, name: 'BNB Chain', short: 'BSC' },
  { id: 42161, name: 'Arbitrum', short: 'ARB' },
  { id: 8453, name: 'Base', short: 'BASE' },
  { id: 10, name: 'Optimism', short: 'OP' },
  { id: 1, name: 'Ethereum', short: 'ETH' },
] as const;

const DEFAULT_EVM_ASSETS_BY_CHAIN: Record<number, SwapAsset[]> = {
  56: [
    {
      address: '0x0000000000000000000000000000000000000000',
      symbol: 'BNB',
      name: 'BNB (BNB Chain)',
      decimals: 18,
      verified: true,
      chainId: 56,
    },
    {
      address: '0x55d398326f99059fF775485246999027B3197955',
      symbol: 'USDT',
      name: 'Tether USD (BEP20)',
      decimals: 18,
      verified: true,
      chainId: 56,
    },
    {
      address: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d',
      symbol: 'USDC',
      name: 'USD Coin (BEP20)',
      decimals: 18,
      verified: true,
      chainId: 56,
    },
  ],
  42161: [
    {
      address: '0x0000000000000000000000000000000000000000',
      symbol: 'ETH',
      name: 'Ethereum (Arbitrum)',
      decimals: 18,
      verified: true,
      chainId: 42161,
    },
    {
      address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
      symbol: 'USDC',
      name: 'USD Coin (Arbitrum)',
      decimals: 6,
      verified: true,
      chainId: 42161,
    },
    {
      address: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9',
      symbol: 'USDT',
      name: 'Tether USD (Arbitrum)',
      decimals: 6,
      verified: true,
      chainId: 42161,
    },
    {
      address: '0x912CE59144191C1204E64559FE8253a0e49E6548',
      symbol: 'ARB',
      name: 'Arbitrum',
      decimals: 18,
      verified: true,
      chainId: 42161,
    },
  ],
  8453: [
    {
      address: '0x0000000000000000000000000000000000000000',
      symbol: 'ETH',
      name: 'Ethereum (Base)',
      decimals: 18,
      verified: true,
      chainId: 8453,
    },
    {
      address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      symbol: 'USDC',
      name: 'USD Coin (Base)',
      decimals: 6,
      verified: true,
      chainId: 8453,
    },
  ],
  10: [
    {
      address: '0x0000000000000000000000000000000000000000',
      symbol: 'ETH',
      name: 'Ethereum (Optimism)',
      decimals: 18,
      verified: true,
      chainId: 10,
    },
    {
      address: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85',
      symbol: 'USDC',
      name: 'USD Coin (Optimism)',
      decimals: 6,
      verified: true,
      chainId: 10,
    },
  ],
  1: [
    {
      address: '0x0000000000000000000000000000000000000000',
      symbol: 'ETH',
      name: 'Ethereum Mainnet',
      decimals: 18,
      verified: true,
      chainId: 1,
    },
    {
      address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
      symbol: 'USDC',
      name: 'USD Coin (ERC20)',
      decimals: 6,
      verified: true,
      chainId: 1,
    },
    {
      address: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
      symbol: 'USDT',
      name: 'Tether USD (ERC20)',
      decimals: 6,
      verified: true,
      chainId: 1,
    },
  ],
};

export function SwapView() {
  const {
    language,
    user,
    tonAddress,
    evmAddress,
    tonBalance,
    jettonBalances,
    evmBalances,
    refreshBalances,
    listedTokens,
    logTransaction,
    setAuthModalOpen,
  } = useAuthBridge();
  const labels = t(language).swap;
  const [tonConnectUI] = useTonConnectUI();
  const { chainId: walletChainId } = useAccount();
  const { switchChainAsync } = useSwitchChain();
  const publicClient = usePublicClient();
  const { writeContractAsync } = useWriteContract();
  const { sendTransactionAsync } = useSendTransaction();

  const [chain, setChain] = useState<'TON' | 'EVM'>('TON');
  const [selectedEvmChainId, setSelectedEvmChainId] = useState<number>(56);
  const [stonAssets, setStonAssets] = useState<SwapAsset[]>([]);
  const [offerAddress, setOfferAddress] = useState(DEFAULT_TON_ASSETS[0].address);
  const [askAddress, setAskAddress] = useState(DEFAULT_TON_ASSETS[1].address);
  const [amountIn, setAmountIn] = useState('1');
  const [slippage, setSlippage] = useState('0.5');

  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState('');
  const [quoteOut, setQuoteOut] = useState<{
    askUnitsHuman: string;
    rate: string;
    priceImpact: string;
    route: string;
    routeHops?: string[];
    feeBps: number;
    routerAddress?: string;
    minAskUnits?: string;
    aggregatorPaths?: unknown[];
    chainId?: number;
    chainSlug?: string;
    routeSummary?: unknown;
    resolvedOfferAddress?: string;
  } | null>(null);
  const [execMessage, setExecMessage] = useState('');

  useEffect(() => {
    fetch('/api/swap/stonfi/assets')
      .then((r) => r.json())
      .then((d: { assets?: SwapAsset[] }) => {
        if (d.assets && d.assets.length > 0) {
          setStonAssets(d.assets);
        }
      })
      .catch(() => {});
  }, []);

  const availableAssets = useMemo(() => {
    const adminListed = listedTokens
      .filter(
        (tok) =>
          tok.chain === chain &&
          tok.isActive &&
          (chain === 'TON' || !tok.chainId || tok.chainId === selectedEvmChainId || tok.contractAddress.toLowerCase() === askAddress.toLowerCase()),
      )
      .map<SwapAsset>((tok) => ({
        address: tok.contractAddress,
        symbol: tok.symbol,
        name: tok.name,
        decimals: tok.decimals,
        logoUrl: tok.logoUrl,
        verified: tok.verified,
        isCustomListed: true,
        feeBps: tok.feeBps,
        chainId: tok.chainId,
      }));

    const walletJettons: SwapAsset[] =
      chain === 'TON'
        ? jettonBalances.map((j) => ({
            address: j.address,
            symbol: j.symbol,
            name: j.name,
            decimals: j.decimals,
            logoUrl: j.logoUrl,
            usdPrice: j.usdPrice,
          }))
        : [];

    const evmDefaults = DEFAULT_EVM_ASSETS_BY_CHAIN[selectedEvmChainId] || DEFAULT_EVM_ASSETS_BY_CHAIN[56];
    const base = chain === 'TON' ? [...DEFAULT_TON_ASSETS, ...walletJettons, ...stonAssets] : evmDefaults;
    const seen = new Set<string>();
    const merged: SwapAsset[] = [];
    for (const item of [...adminListed, ...base]) {
      const key = item.address.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(item);
      }
    }
    return merged;
  }, [askAddress, chain, jettonBalances, listedTokens, selectedEvmChainId, stonAssets]);

  const offerAsset = availableAssets.find((a) => a.address.toLowerCase() === offerAddress.toLowerCase()) || availableAssets[0];
  const askAsset =
    availableAssets.find((a) => a.address.toLowerCase() === askAddress.toLowerCase()) ||
    availableAssets[1] ||
    availableAssets[0];

  const getBalanceForAsset = useCallback(
    (asset: SwapAsset | undefined): string => {
      if (!asset) return '0';
      if (chain === 'TON') {
        if (asset.symbol === 'TON') {
          return tonBalance?.balance || '0';
        }
        const match = jettonBalances.find(
          (j) =>
            j.address.toLowerCase() === asset.address.toLowerCase() ||
            j.symbol.toUpperCase() === asset.symbol.toUpperCase(),
        );
        return match?.balance || '0';
      } else {
        const match =
          evmBalances.find(
            (b) => b.chainId === selectedEvmChainId && b.address.toLowerCase() === asset.address.toLowerCase(),
          ) ||
          evmBalances.find(
            (b) => b.chainId === selectedEvmChainId && b.symbol.toUpperCase() === asset.symbol.toUpperCase(),
          ) ||
          evmBalances.find((b) => b.address.toLowerCase() === asset.address.toLowerCase());
        return match?.balance || '0';
      }
    },
    [chain, evmBalances, jettonBalances, selectedEvmChainId, tonBalance],
  );

  const offerWalletBalance = getBalanceForAsset(offerAsset);
  const askWalletBalance = getBalanceForAsset(askAsset);

  useEffect(() => {
    if (chain === 'TON') {
      setOfferAddress(DEFAULT_TON_ASSETS[0].address);
      setAskAddress(DEFAULT_TON_ASSETS[1].address);
    } else {
      const evmDefaults = DEFAULT_EVM_ASSETS_BY_CHAIN[selectedEvmChainId] || DEFAULT_EVM_ASSETS_BY_CHAIN[56];
      setOfferAddress(evmDefaults[0].address);
      setAskAddress(evmDefaults[1].address);
    }
    setQuoteOut(null);
    setQuoteError('');
  }, [chain, selectedEvmChainId]);

  useEffect(() => {
    const numeric = Number(amountIn);
    if (!offerAsset || !askAsset || !numeric || numeric <= 0 || offerAsset.address.toLowerCase() === askAsset.address.toLowerCase()) {
      setQuoteOut(null);
      return;
    }

    const timer = setTimeout(async () => {
      setQuoteLoading(true);
      setQuoteError('');
      try {
        if (chain === 'TON') {
          const units = BigInt(Math.floor(numeric * 10 ** offerAsset.decimals)).toString();
          const slip = (Number(slippage) / 100).toString();
          const res = await fetch(
            `/api/swap/stonfi/quote?offerAddress=${encodeURIComponent(offerAsset.address)}&askAddress=${encodeURIComponent(askAsset.address)}&units=${encodeURIComponent(units)}&amountHuman=${encodeURIComponent(numeric)}&offerDecimals=${offerAsset.decimals}&askDecimals=${askAsset.decimals}&slippageTolerance=${encodeURIComponent(slip)}`,
          );
          const data = (await res.json()) as {
            provider?: string;
            routeHops?: string[];
            aggregatorPaths?: unknown[];
            error?: string;
            quote?: {
              ask_units?: string;
              min_ask_units?: string;
              output_amount_human?: number;
              price_impact?: string;
              swap_rate?: string;
              router_address?: string;
            };
          };
          if (!res.ok || !data.quote) {
            throw new Error(data.error || 'No liquidity route found for this Jetton pair');
          }
          const rawAsk =
            data.quote.output_amount_human !== undefined
              ? data.quote.output_amount_human
              : Number(data.quote.ask_units || 0) / 10 ** askAsset.decimals;
          setQuoteOut({
            askUnitsHuman: rawAsk.toFixed(6),
            rate: Number(data.quote.swap_rate || rawAsk / numeric).toFixed(6),
            priceImpact: data.quote.price_impact
              ? (Number(data.quote.price_impact) * 100).toFixed(2)
              : '0.10',
            route: data.provider || 'STON.fi / Omniston',
            routeHops: data.routeHops,
            feeBps: offerAsset.feeBps || askAsset.feeBps || 20,
            routerAddress: data.quote.router_address,
            minAskUnits: data.quote.min_ask_units,
            aggregatorPaths: data.aggregatorPaths,
          });
        } else {
          const res = await fetch(
            `/api/swap/evm/quote?offerAddress=${encodeURIComponent(offerAsset.address)}&askAddress=${encodeURIComponent(askAsset.address)}&offerSymbol=${encodeURIComponent(offerAsset.symbol)}&askSymbol=${encodeURIComponent(askAsset.symbol)}&offerDecimals=${offerAsset.decimals}&askDecimals=${askAsset.decimals}&amount=${numeric}&chainId=${selectedEvmChainId}`,
          );
          const data = (await res.json()) as {
            provider?: string;
            chainId?: number;
            chainSlug?: string;
            resolvedOfferAddress?: string;
            askAmount?: string;
            rate?: number;
            priceImpact?: string;
            feeBps?: number;
            routerAddress?: string;
            routeSummary?: unknown;
            error?: string;
          };
          if (!res.ok || !data.askAmount) {
            throw new Error(data.error || 'EVM quote unavailable');
          }
          setQuoteOut({
            askUnitsHuman: data.askAmount,
            rate: Number(data.rate || 0).toFixed(6),
            priceImpact: data.priceImpact || '0.12',
            route: data.provider || 'EVM DEX Aggregator',
            feeBps: data.feeBps || 25,
            routerAddress: data.routerAddress,
            chainId: data.chainId,
            chainSlug: data.chainSlug,
            routeSummary: data.routeSummary,
            resolvedOfferAddress: data.resolvedOfferAddress,
          });
        }
      } catch (err) {
        setQuoteOut(null);
        setQuoteError(err instanceof Error ? err.message : 'Quote lookup failed');
      } finally {
        setQuoteLoading(false);
      }
    }, 380);

    return () => clearTimeout(timer);
  }, [amountIn, askAsset, chain, offerAsset, selectedEvmChainId, slippage]);

  const handleFlipPair = () => {
    setOfferAddress(askAddress);
    setAskAddress(offerAddress);
  };

  const handleQuickFill = (ratio: number) => {
    const bal = Number(offerWalletBalance || 0);
    if (bal <= 0) return;
    const reserveGas = offerAsset?.symbol === 'TON' && ratio === 1 ? Math.max(0, bal - 0.15) : bal * ratio;
    setAmountIn(reserveGas.toFixed(4));
  };

  const handleExecuteSwap = async () => {
    setExecMessage('');
    setQuoteError('');
    if (chain === 'TON') {
      if (!tonAddress) {
        setAuthModalOpen(true);
        return;
      }
      if (!quoteOut?.routerAddress && !quoteOut?.aggregatorPaths?.length) {
        setQuoteError(language === 'fa' ? 'ابتدا نرخ زنده دریافت شود.' : 'Wait for live quote first.');
        return;
      }
      try {
        let messages: Array<{ address: string; amount: string; payload?: string }> = [];
        if (quoteOut.aggregatorPaths && quoteOut.aggregatorPaths.length > 0) {
          const buildRes = await fetch('/api/swap/ton/build', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              senderAddress: tonAddress,
              slippage: Number(slippage) / 100,
              paths: quoteOut.aggregatorPaths,
            }),
          });
          const buildJson = (await buildRes.json()) as {
            messages?: Array<{ address: string; amount: string; payload?: string }>;
            error?: string;
          };
          if (!buildRes.ok || !buildJson.messages?.length) {
            throw new Error(buildJson.error || 'Failed to build TON aggregator payload');
          }
          messages = buildJson.messages;
        } else {
          const nanoAmount = BigInt(Math.floor(Number(amountIn) * 10 ** 9)).toString();
          messages = [
            {
              address: quoteOut.routerAddress!,
              amount: offerAsset.symbol === 'TON' ? nanoAmount : '150000000',
            },
          ];
        }

        const result = await tonConnectUI.sendTransaction({
          validUntil: Math.floor(Date.now() / 1000) + 300,
          messages,
        });
        if (user) {
          await logTransaction({
            type: 'SWAP',
            chain: 'TON',
            assetIn: offerAsset.symbol,
            assetOut: askAsset.symbol,
            amountIn,
            amountOut: quoteOut.askUnitsHuman,
            txHash: result.boc.slice(0, 64),
            status: 'confirmed',
          });
        }
        setExecMessage(
          language === 'fa'
            ? 'تراکنش سواپ در کیف پول TON امضا و ارسال شد.'
            : 'Swap transaction signed and broadcast via TON Connect.',
        );
        refreshBalances();
      } catch (err) {
        setQuoteError(err instanceof Error ? err.message : 'TON swap rejected');
      }
    } else {
      if (!evmAddress) {
        setAuthModalOpen(true);
        return;
      }
      if (!quoteOut?.routeSummary) {
        setQuoteError(
          language === 'fa'
            ? 'مسیر آن‌چین DEX برای این جفت یافت نشد؛ شبکه یا مقدار را بررسی کنید.'
            : 'No executable DEX aggregator route available for this EVM pair.',
        );
        return;
      }
      try {
        const execChainId = quoteOut.chainId || selectedEvmChainId;
        if (walletChainId !== execChainId && switchChainAsync) {
          await switchChainAsync({ chainId: execChainId });
        }

        const isNativeOffer =
          offerAsset.address.toLowerCase() === '0x0000000000000000000000000000000000000000';
        const sellTokenAddr = (quoteOut.resolvedOfferAddress || offerAsset.address) as `0x${string}`;
        const amountUnits = parseUnits(amountIn || '0', offerAsset.decimals);

        if (!isNativeOffer && quoteOut.routerAddress) {
          const routerAddr = quoteOut.routerAddress as `0x${string}`;
          let needsApprove = true;
          if (publicClient) {
            try {
              const allowance = (await publicClient.readContract({
                address: sellTokenAddr,
                abi: erc20Abi,
                functionName: 'allowance',
                args: [evmAddress as `0x${string}`, routerAddr],
              })) as bigint;
              needsApprove = allowance < amountUnits;
            } catch {
              needsApprove = true;
            }
          }
          if (needsApprove) {
            setExecMessage(
              language === 'fa'
                ? `در حال تایید دسترسی ${offerAsset.symbol} برای روتر...`
                : `Approving ${offerAsset.symbol} for DEX router...`,
            );
            await writeContractAsync({
              address: sellTokenAddr,
              abi: erc20Abi,
              functionName: 'approve',
              args: [routerAddr, amountUnits],
              chainId: execChainId,
            });
          }
        }

        const buildRes = await fetch('/api/swap/evm/build', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chainSlug: quoteOut.chainSlug || 'bsc',
            routeSummary: quoteOut.routeSummary,
            sender: evmAddress,
            recipient: evmAddress,
            slippageBps: Math.round(Number(slippage) * 100),
          }),
        });
        const built = (await buildRes.json()) as {
          to?: string;
          data?: string;
          value?: string;
          error?: string;
        };
        if (!buildRes.ok || !built.to || !built.data) {
          throw new Error(built.error || 'Failed to build EVM swap transaction');
        }

        const hash = await sendTransactionAsync({
          to: built.to as `0x${string}`,
          data: built.data as `0x${string}`,
          value: BigInt(built.value || '0'),
          chainId: execChainId,
        });
        if (user) {
          await logTransaction({
            type: 'SWAP',
            chain: 'EVM',
            assetIn: offerAsset.symbol,
            assetOut: askAsset.symbol,
            amountIn,
            amountOut: quoteOut?.askUnitsHuman || '0',
            txHash: hash,
            status: 'confirmed',
          });
        }
        setExecMessage(`EVM DEX Swap Broadcast: ${hash.slice(0, 14)}...`);
        refreshBalances();
      } catch (err) {
        setQuoteError(err instanceof Error ? err.message : 'EVM swap cancelled');
      }
    }
  };

  const customListedTokens = listedTokens.filter((tok) => tok.isActive);

  return (
    <div className="max-w-[1440px] mx-auto px-4 lg:px-6 py-8 pb-24 md:pb-10">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Swap Terminal Card */}
        <div className="lg:col-span-5 bg-[#111827] border border-slate-800 rounded-xl p-4 sm:p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h1 className="text-lg font-semibold text-white">{labels.title}</h1>
                <span dir="ltr" className="text-xs font-mono-num text-slate-400">
                  Spot Swap
                </span>
              </div>
              <p className="text-xs text-slate-400 mt-1">{labels.subtitle}</p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {chain === 'EVM' && (
                <select
                  dir="ltr"
                  value={selectedEvmChainId}
                  onChange={(e) => setSelectedEvmChainId(Number(e.target.value))}
                  className="px-2.5 py-1.5 bg-[#0B0F19] border border-slate-700 rounded-lg text-xs font-semibold text-white"
                >
                  {EVM_SWAP_CHAINS.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              )}
              <div dir="ltr" className="flex items-center gap-1 p-1 bg-[#0B0F19] border border-slate-800 rounded-lg">
                <button
                  type="button"
                  onClick={() => setChain('TON')}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
                    chain === 'TON' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-white'
                  }`}
                >
                  TON
                </button>
                <button
                  type="button"
                  onClick={() => setChain('EVM')}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
                    chain === 'EVM' ? 'bg-emerald-600 text-white' : 'text-slate-400 hover:text-white'
                  }`}
                >
                  EVM
                </button>
              </div>
            </div>
          </div>

          {/* Pay Input */}
          <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-2">
            <div className="flex items-center justify-between gap-2 text-xs text-slate-400">
              <span>{labels.from}</span>
              <div dir="ltr" className="flex items-center gap-1.5 font-mono-num">
                <span>
                  Bal: <strong className="text-slate-200">{offerWalletBalance}</strong> {offerAsset?.symbol}
                </span>
                <button
                  type="button"
                  onClick={() => handleQuickFill(0.5)}
                  className="px-1.5 py-0.5 bg-slate-800 hover:bg-slate-700 text-[10px] text-slate-200 rounded cursor-pointer"
                >
                  50%
                </button>
                <button
                  type="button"
                  onClick={() => handleQuickFill(1)}
                  className="px-1.5 py-0.5 bg-emerald-600/20 text-emerald-300 border border-emerald-500/40 text-[10px] rounded cursor-pointer"
                >
                  MAX
                </button>
              </div>
            </div>
            <div className="flex items-center gap-3">
              <input
                dir="ltr"
                type="number"
                min="0"
                step="any"
                value={amountIn}
                onChange={(e) => setAmountIn(e.target.value)}
                className="w-full min-w-0 bg-transparent text-2xl font-semibold text-white font-mono-num focus:outline-none"
                placeholder="0.00"
              />
              <select
                dir="ltr"
                value={offerAddress}
                onChange={(e) => setOfferAddress(e.target.value)}
                className="px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-sm font-semibold text-white shrink-0 max-w-[140px] focus:outline-none focus:border-emerald-500"
              >
                {availableAssets.map((asset) => (
                  <option key={`in-${asset.address}`} value={asset.address}>
                    {asset.symbol} {asset.isCustomListed ? '★' : ''}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Flip */}
          <div className="flex justify-center -my-2 relative z-10">
            <button
              type="button"
              onClick={handleFlipPair}
              className="p-2 bg-[#111827] border border-slate-700 hover:border-emerald-500 text-slate-300 hover:text-emerald-400 rounded-lg transition-colors cursor-pointer"
            >
              <ArrowDownUp className="w-4 h-4" />
            </button>
          </div>

          {/* Receive Output */}
          <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-2">
            <div className="flex items-center justify-between gap-2 text-xs text-slate-400">
              <span>{labels.to}</span>
              <span dir="ltr" className="font-mono-num">
                Bal: <strong className="text-slate-200">{askWalletBalance}</strong> {askAsset?.symbol}
              </span>
            </div>
            <div className="flex items-center gap-3">
              <div dir="ltr" className="w-full min-w-0 truncate text-2xl font-semibold text-emerald-400 font-mono-num">
                {quoteLoading ? '...' : quoteOut?.askUnitsHuman || '0.00'}
              </div>
              <select
                dir="ltr"
                value={askAddress}
                onChange={(e) => setAskAddress(e.target.value)}
                className="px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-sm font-semibold text-white shrink-0 max-w-[140px] focus:outline-none focus:border-emerald-500"
              >
                {availableAssets.map((asset) => (
                  <option key={`out-${asset.address}`} value={asset.address}>
                    {asset.symbol} {asset.isCustomListed ? '★' : ''}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="space-y-2 text-xs text-slate-400 pt-1">
            <div className="flex items-center justify-between">
              <span>{labels.slippage}</span>
              <div dir="ltr" className="flex items-center gap-1">
                {['0.1', '0.5', '1.0'].map((val) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => setSlippage(val)}
                    className={`px-2 py-1 rounded font-mono-num cursor-pointer ${
                      slippage === val
                        ? 'bg-slate-800 text-white border border-slate-600'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    {val}%
                  </button>
                ))}
              </div>
            </div>

            {quoteOut && (
              <>
                <div className="flex items-center justify-between gap-2">
                  <span>{labels.rate}</span>
                  <span dir="ltr" className="font-mono-num text-slate-200">
                    1 {offerAsset?.symbol} = {quoteOut.rate} {askAsset?.symbol}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span>{labels.impact}</span>
                  <span dir="ltr" className="font-mono-num text-slate-200">{quoteOut.priceImpact}%</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span>{labels.route}</span>
                  <span dir="ltr" className="text-emerald-400 text-end">
                    {quoteOut.route}
                    {quoteOut.routeHops && quoteOut.routeHops.length > 1
                      ? ` · ${quoteOut.routeHops.join(' → ')}`
                      : ''}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span>{labels.fee}</span>
                  <span dir="ltr" className="font-mono-num text-slate-300">{(quoteOut.feeBps / 100).toFixed(2)}%</span>
                </div>
              </>
            )}
          </div>

          {quoteLoading && (
            <div className="flex items-center gap-2 text-xs text-slate-400">
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
              <span>{labels.fetchingQuote}</span>
            </div>
          )}

          {quoteError && (
            <div className="p-3 bg-rose-950/50 border border-rose-800/70 rounded-lg text-xs text-rose-200">
              {quoteError}
            </div>
          )}

          {execMessage && (
            <div className="p-3 bg-emerald-950/50 border border-emerald-800/70 rounded-lg text-xs text-emerald-200">
              {execMessage}
            </div>
          )}

          <button
            type="button"
            onClick={handleExecuteSwap}
            className="w-full py-3 px-4 bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-semibold rounded-lg transition-colors cursor-pointer"
          >
            {chain === 'TON'
              ? tonAddress
                ? labels.executeTon
                : labels.connectToSwap
              : evmAddress
                ? labels.executeEvm
                : labels.connectToSwap}
          </button>
        </div>

        {/* Right Side: Listed Exchange Tokens + Live Wallet Holdings */}
        <div className="lg:col-span-7 space-y-6">
          {/* Live Wallet Balances Card */}
          <div className="bg-[#111827] border border-slate-800 rounded-xl p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-white">
                {language === 'fa' ? 'موجودی زنده کیف پول‌های متصل' : 'Connected Wallet Balances'}
              </h2>
              <button
                type="button"
                onClick={() => refreshBalances()}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>{language === 'fa' ? 'بروزرسانی' : 'Refresh'}</span>
              </button>
            </div>

            {!tonAddress && !evmAddress ? (
              <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-slate-400">
                {language === 'fa'
                  ? 'برای مشاهده موجودی زنده، کیف پول TON یا EVM خود را متصل کنید.'
                  : 'Connect your TON or EVM wallet to view real-time balances.'}
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 font-mono-num">
                {tonBalance && (
                  <div className="p-3 bg-[#0B0F19] border border-slate-800 rounded-lg">
                    <div className="text-xs text-slate-400">TON · Toncoin</div>
                    <div className="text-sm font-bold text-white mt-0.5">{tonBalance.balance} TON</div>
                    <div className="text-[11px] text-emerald-400">${tonBalance.usdValue.toFixed(2)}</div>
                  </div>
                )}

                {jettonBalances.map((j) => (
                  <button
                    key={j.address}
                    type="button"
                    onClick={() => {
                      setChain('TON');
                      setOfferAddress(j.address);
                    }}
                    className="text-start p-3 bg-[#0B0F19] border border-slate-800 hover:border-emerald-500/60 rounded-lg transition-colors cursor-pointer"
                  >
                    <div className="flex items-center justify-between text-xs text-slate-400">
                      <span>Jetton · {j.symbol}</span>
                      <span className="text-[10px] text-emerald-400">Swap</span>
                    </div>
                    <div className="text-sm font-bold text-white mt-0.5 truncate">
                      {j.balance} {j.symbol}
                    </div>
                    <div className="text-[11px] text-slate-400 truncate">
                      {j.usdValue > 0
                        ? j.usdValue < 0.01
                          ? `$${j.usdValue.toFixed(4)}`
                          : `$${j.usdValue.toFixed(2)}`
                        : j.name}
                    </div>
                  </button>
                ))}

                {evmBalances
                  .filter((b) => Number(b.balance) > 0)
                  .slice(0, 6)
                  .map((b, i) => (
                    <div key={`${b.chainId}-${b.symbol}-${i}`} className="p-3 bg-[#0B0F19] border border-slate-800 rounded-lg">
                      <div className="text-xs text-slate-400">{b.chainName}</div>
                      <div className="text-sm font-bold text-white mt-0.5">
                        {b.balance} {b.symbol}
                      </div>
                      <div className="text-[11px] text-slate-500">EVM Spot</div>
                    </div>
                  ))}
              </div>
            )}
          </div>

          {/* Listed Tokens Table */}
          <div className="bg-[#111827] border border-slate-800 rounded-xl p-6 space-y-5">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-white">{labels.listedTokensTitle}</h2>
              <span className="text-xs text-slate-400 font-mono-num">
                {customListedTokens.length} {language === 'fa' ? 'توکن لیست‌شده' : 'Listed'}
              </span>
            </div>

            {customListedTokens.length === 0 ? (
              <div className="p-6 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-slate-400">
                {labels.emptyTokens}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-slate-800 text-slate-400 text-start">
                      <th className="py-2.5 px-2 font-medium text-start">Asset</th>
                      <th className="py-2.5 px-2 font-medium text-start">Chain</th>
                      <th className="py-2.5 px-2 font-medium text-end">Your Balance</th>
                      <th className="py-2.5 px-2 font-medium text-end">Fee</th>
                      <th className="py-2.5 px-2 font-medium text-end">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {customListedTokens.map((tok) => {
                      const jetMatch =
                        tok.chain === 'TON'
                          ? jettonBalances.find(
                              (j) =>
                                j.address.toLowerCase() === tok.contractAddress.toLowerCase() ||
                                j.symbol.toUpperCase() === tok.symbol.toUpperCase(),
                            )
                          : null;
                      const evmMatch =
                        tok.chain === 'EVM'
                          ? evmBalances.find(
                              (b) => b.address.toLowerCase() === tok.contractAddress.toLowerCase(),
                            ) ||
                            evmBalances.find(
                              (b) => b.chainId === tok.chainId && b.symbol.toUpperCase() === tok.symbol.toUpperCase(),
                            )
                          : null;
                      const chainBadge =
                        tok.chain === 'TON'
                          ? 'TON'
                          : evmMatch?.chainName ||
                            EVM_SWAP_CHAINS.find((c) => c.id === tok.chainId)?.short ||
                            'EVM';
                      const matchedBalance = jetMatch?.balance || evmMatch?.balance;
                      return (
                        <tr key={tok.id} className="hover:bg-slate-900/50 transition-colors">
                          <td className="py-3 px-2">
                            <div className="flex items-center gap-2">
                              <span className="font-semibold text-white">{tok.symbol}</span>
                              <span className="text-slate-400">{tok.name}</span>
                              {tok.verified && <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />}
                            </div>
                          </td>
                          <td className="py-3 px-2 text-slate-300 font-mono-num">{chainBadge}</td>
                          <td dir="ltr" className="py-3 px-2 text-end font-mono-num text-emerald-400">
                            {matchedBalance ? `${matchedBalance} ${tok.symbol}` : '0'}
                          </td>
                          <td className="py-3 px-2 text-end font-mono-num text-slate-300">
                            {((tok.feeBps || 20) / 100).toFixed(2)}%
                          </td>
                          <td className="py-3 px-2 text-end">
                            <button
                              type="button"
                              onClick={() => {
                                setChain(tok.chain);
                                if (tok.chain === 'EVM') {
                                  const targetCid =
                                    evmMatch?.chainId ||
                                    (EVM_SWAP_CHAINS.some((c) => c.id === tok.chainId) ? tok.chainId : 56);
                                  setSelectedEvmChainId(targetCid);
                                }
                                setAskAddress(tok.contractAddress);
                              }}
                              className="px-2.5 py-1 text-xs font-medium bg-emerald-600/20 text-emerald-300 border border-emerald-500/40 rounded hover:bg-emerald-600/30 cursor-pointer"
                            >
                              {language === 'fa' ? 'انتخاب در سواپ' : 'Select'}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            <div className="pt-4 border-t border-slate-800 space-y-3">
              <h3 className="text-sm font-semibold text-slate-200">{labels.allAssetsTitle} (STON.fi Live)</h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {(stonAssets.length > 0 ? stonAssets.slice(0, 6) : DEFAULT_TON_ASSETS).map((asset) => (
                  <div
                    key={asset.address}
                    className="p-3 bg-[#0B0F19] border border-slate-800 rounded-lg flex items-center justify-between gap-2"
                  >
                    <div>
                      <div className="text-xs font-semibold text-white">
                        {asset.symbol} <span className="text-slate-500 font-normal">· {asset.name}</span>
                      </div>
                      <div className="text-[11px] font-mono-num text-slate-400 mt-0.5">
                        {asset.usdPrice ? `$${asset.usdPrice.toFixed(4)}` : 'TON Jetton'}
                      </div>
                    </div>
                    <a
                      href={`https://tonviewer.com/${asset.address}`}
                      target="_blank"
                      rel="noreferrer"
                      className="p-1.5 text-slate-400 hover:text-white"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
