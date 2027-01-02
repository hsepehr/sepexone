import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDownUp, ChevronDown, RefreshCw, Settings2, Shuffle, Wallet } from 'lucide-react';
import { useTonConnectUI } from '@tonconnect/ui-react';
import { useAccount, usePublicClient, useSendTransaction, useSignTypedData, useSwitchChain, useWriteContract } from 'wagmi';
import { erc20Abi, parseSignature, parseUnits } from 'viem';
import { startAutoRefresh, useAutoRefresh } from '../lib/autoRefresh';
import { useAuthBridge } from '../context/AuthBridgeContext';
import { TokenIcon } from './swap/TokenIcon';
import { TokenPickerModal, type PickerRow } from './swap/TokenPickerModal';
import { CrossChainSwap } from './swap/CrossChainSwap';
import {
  DEFAULT_EVM_ASSETS_BY_CHAIN,
  DEFAULT_TON_ASSETS,
  EVM_NATIVE,
  EVM_SWAP_CHAINS,
  TON_NATIVE,
  chainLogo,
  formatAmount,
  formatUsd,
  guessLogo,
  sameAddress,
  type SwapAsset,
} from './swap/tokens';
import { tr, trTable } from '../i18n';
import { takeWantedSwap } from '../lib/tonTokens';
import { swapPoints } from '../lib/swapPoints';

interface Quote {
  engine: 'stonfi' | 'coffee' | 'kyber' | '0x';
  askAmount: number;
  minAskAmount?: number;
  rate: number;
  priceImpact: number | null;
  networkFeeTon?: number | null;
  networkFeeUsd?: number | null;
  networkFeeNative?: number | null;
  offerUsd?: number | null;
  askUsd?: number | null;
  aggregatorPaths?: unknown[];
  chainId?: number;
  chainSlug?: string;
  routerAddress?: string;
  routeSummary?: unknown;
  units: string;
}

const SLIPPAGE_PRESETS = ['0.1', '0.5', '1', '3'];
const QUOTE_REFRESH_MS = 15_000;

const L = {
  fa: {
    swap: 'سواپ',
    send: 'پرداخت می‌کنید',
    receive: 'دریافت می‌کنید',
    select: 'انتخاب توکن',
    connect: 'اتصال کیف پول',
    enterAmount: 'مقدار را وارد کنید',
    insufficient: (s: string) => `موجودی ${s} کافی نیست`,
    swapBtn: 'سواپ',
    noRoute: 'مسیری برای این جفت یافت نشد',
    fetching: 'در حال یافتن بهترین قیمت...',
    slippage: 'حداکثر لغزش',
    minReceived: 'حداقل دریافتی',
    impact: 'تاثیر قیمت',
    networkFee: 'کارمزد شبکه',
    route: 'مسیر',
    settings: 'تنظیمات',
    footer: 'غیرحضانتی · کلیدها نزد شماست',
    sent: 'تراکنش امضا و ارسال شد.',
    approving: (s: string) => `در حال تأیید دسترسی ${s}...`,
    approveFailed: 'تراکنش تأیید دسترسی ناموفق بود. دوباره امتحان کنید.',
    approvePending: 'تأیید دسترسی هنوز روی شبکه ثبت نشده است. چند لحظه بعد دوباره «سواپ» را بزنید.',
    sending: 'در حال ارسال سواپ... در کیف پول تأیید کنید.',
    gaslessSign: 'سواپ بدون کارمزد شبکه: پیام را در کیف پول امضا کنید.',
    gaslessWait: 'سواپ ارسال شد؛ در انتظار ثبت روی شبکه...',
    gaslessFailed: (r: string) => `سواپ بدون گاز انجام نشد (${r}). دوباره امتحان کنید.`,
    gaslessNote: 'بدون نیاز به BNB/ETH؛ کارمزد شبکه از همین توکن کم می‌شود',
    waitQuote: 'منتظر قیمت زنده بمانید.',
    crossChain: 'بین‌شبکه‌ای',
  },
  en: {
    swap: 'Swap',
    send: 'You send',
    receive: 'You receive',
    select: 'Select token',
    connect: 'Connect wallet',
    enterAmount: 'Enter an amount',
    insufficient: (s: string) => `Insufficient ${s} balance`,
    swapBtn: 'Swap',
    noRoute: 'No route found for this pair',
    fetching: 'Finding the best price...',
    slippage: 'Max slippage',
    minReceived: 'Minimum received',
    impact: 'Price impact',
    networkFee: 'Network fee',
    route: 'Route',
    settings: 'Settings',
    footer: 'Non-custodial · Your keys, your tokens',
    sent: 'Transaction signed and sent.',
    approving: (s: string) => `Approving ${s}...`,
    approveFailed: 'The approval transaction failed. Please try again.',
    approvePending: 'The approval is not confirmed on chain yet. Press Swap again in a moment.',
    sending: 'Sending the swap... confirm it in your wallet.',
    gaslessSign: 'Gasless swap: sign the message in your wallet.',
    gaslessWait: 'Swap submitted; waiting for it to land on chain...',
    gaslessFailed: (r: string) => `The gasless swap did not go through (${r}). Please try again.`,
    gaslessNote: 'No BNB/ETH needed; the network fee is taken from this token',
    waitQuote: 'Wait for a live quote.',
    crossChain: 'Cross-chain',
  },
};

function toUnits(amount: string, decimals: number): string {
  try {
    const clean = amount.trim();
    if (!clean || !/^\d*\.?\d*$/.test(clean)) return '0';
    const [w = '0', f = ''] = clean.split('.');
    return parseUnits(`${w || '0'}.${(f || '0').slice(0, decimals)}`, decimals).toString();
  } catch {
    return '0';
  }
}

export function SwapView() {
  const {
    user,
    tonAddress,
    evmAddress,
    tonBalance,
    jettonBalances,
    evmBalances,
    refreshBalancesAfterTx,
    listedTokens,
    logTransaction,
    setAuthModalOpen,
  } = useAuthBridge();
  const tx = trTable(L);
  const [tonConnectUI] = useTonConnectUI();
  const { chainId: walletChainId } = useAccount();
  const { switchChainAsync } = useSwitchChain();
  const { writeContractAsync } = useWriteContract();
  const { sendTransactionAsync } = useSendTransaction();
  const { signTypedDataAsync } = useSignTypedData();

  const [chain, setChain] = useState<'TON' | 'EVM'>('TON');
  // Cross-chain mode (0x Cross-Chain API): EVM chain A -> EVM chain B, its own card below.
  const [xchain, setXchain] = useState(false);
  const [xchainEnabled, setXchainEnabled] = useState(false);
  useEffect(() => {
    fetch('/api/swap/xchain/config')
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((d: { enabled?: boolean }) => setXchainEnabled(Boolean(d.enabled)))
      .catch(() => {});
  }, []);
  const [evmChainId, setEvmChainId] = useState<number>(56);
  // Bound to the selected EVM chain: the default client follows the wallet's chain at render time,
  // so after a chain switch it could wait for a BSC hash on another network and time out.
  const publicClient = usePublicClient({ chainId: evmChainId });
  const [stonAssets, setStonAssets] = useState<SwapAsset[]>([]);
  const [offerAddress, setOfferAddress] = useState(DEFAULT_TON_ASSETS[0].address);
  const [askAddress, setAskAddress] = useState(DEFAULT_TON_ASSETS[1].address);
  const [amountIn, setAmountIn] = useState('');
  // Exact-output mode: the user typed how much they want to receive and we solve for the send amount.
  const [amountOut, setAmountOut] = useState('');
  const [exactOut, setExactOut] = useState(false);
  const [solving, setSolving] = useState(false);
  const solveSeq = useRef(0);
  const [slippage, setSlippage] = useState('1');
  const [picker, setPicker] = useState<'offer' | 'ask' | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showChains, setShowChains] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [rateInverted, setRateInverted] = useState(false);

  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState('');
  const [execError, setExecError] = useState('');
  const [execMessage, setExecMessage] = useState('');
  const [executing, setExecuting] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const quoteSeq = useRef(0);

  // STON.fi list (logos + USD prices). Tokens listed in admin are always included, so they get a
  // logo and price even when they are not among STON.fi's popular assets.
  const listedTonAddrs = useMemo(
    () =>
      listedTokens
        .filter((tok) => tok.isActive && tok.chain === 'TON' && tok.contractAddress)
        .map((tok) => tok.contractAddress)
        .sort()
        .join(','),
    [listedTokens],
  );
  useEffect(() => {
    const url = listedTonAddrs ? `/api/swap/stonfi/assets?include=${encodeURIComponent(listedTonAddrs)}` : '/api/swap/stonfi/assets';
    fetch(url)
      .then((r) => r.json())
      .then((d: { assets?: SwapAsset[] }) => d.assets?.length && setStonAssets(d.assets))
      .catch(() => {});
  }, [listedTonAddrs]);

  const assets = useMemo(() => {
    const adminListed: SwapAsset[] = listedTokens
      .filter((tok) => tok.isActive && tok.chain === chain && (chain === 'TON' || !tok.chainId || tok.chainId === evmChainId))
      .map((tok) => ({
        address: tok.contractAddress,
        symbol: tok.symbol,
        name: tok.name,
        decimals: tok.decimals,
        logoUrl: tok.logoUrl,
        verified: tok.verified,
        isCustomListed: true,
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
            usdPrice: j.usdPrice || null,
          }))
        : [];
    const base =
      chain === 'TON'
        ? [...DEFAULT_TON_ASSETS, ...stonAssets, ...walletJettons]
        : DEFAULT_EVM_ASSETS_BY_CHAIN[evmChainId] || [];

    // Merge by address: the first entry wins for identity, later ones fill in logo/price.
    // STON.fi may spell an address differently (EQ… vs UQ…) than the admin listing; `alias` links them.
    const aliasOf = new Map<string, string>();
    for (const a of stonAssets) if (a.alias) aliasOf.set(a.address.toLowerCase(), a.alias.toLowerCase());
    const byAddr = new Map<string, SwapAsset>();
    for (const item of [...adminListed, ...base]) {
      const key = aliasOf.get(item.address.toLowerCase()) || item.address.toLowerCase();
      const prev = byAddr.get(key);
      if (!prev) byAddr.set(key, { ...item });
      else {
        if (!prev.logoUrl && item.logoUrl) prev.logoUrl = item.logoUrl;
        if (!prev.usdPrice && item.usdPrice) prev.usdPrice = item.usdPrice;
        if (!prev.verified && item.verified) prev.verified = true;
      }
    }
    return Array.from(byAddr.values());
  }, [chain, evmChainId, jettonBalances, listedTokens, stonAssets]);

  const [extraAssets, setExtraAssets] = useState<SwapAsset[]>([]);
  const findAsset = useCallback(
    (addr: string) => assets.find((a) => sameAddress(a.address, addr)) || extraAssets.find((a) => sameAddress(a.address, addr)),
    [assets, extraAssets],
  );
  const offerAsset = findAsset(offerAddress) || assets[0];
  const askAsset = findAsset(askAddress) || assets[1] || assets[0];

  const balanceOf = useCallback(
    (asset: SwapAsset | undefined): number => {
      if (!asset) return 0;
      if (chain === 'TON') {
        if (sameAddress(asset.address, TON_NATIVE)) return Number(tonBalance?.balance || 0);
        const m = jettonBalances.find((j) => sameAddress(j.address, asset.address));
        return Number(m?.balance || 0);
      }
      const m =
        evmBalances.find((b) => b.chainId === evmChainId && sameAddress(b.address, asset.address)) ||
        (sameAddress(asset.address, EVM_NATIVE)
          ? evmBalances.find((b) => b.chainId === evmChainId && b.symbol.toUpperCase() === asset.symbol.toUpperCase())
          : undefined);
      return Number(m?.balance || 0);
    },
    [chain, evmBalances, evmChainId, jettonBalances, tonBalance],
  );

  // EVM USD prices from DEX pools, refreshed every minute for the tokens of the selected chain.
  const [evmPrices, setEvmPrices] = useState<Record<string, number | null>>({});
  const evmPriceAddrs = useMemo(
    () =>
      chain === 'EVM'
        ? Array.from(new Set([...assets, ...extraAssets].map((a) => a.address.toLowerCase()))).sort().join(',')
        : '',
    [chain, assets, extraAssets],
  );
  useEffect(() => {
    if (!evmPriceAddrs) return;
    let cancelled = false;
    const load = () =>
      fetch(`/api/swap/evm/prices?chainId=${evmChainId}&addresses=${evmPriceAddrs}`)
        .then((r) => (r.ok ? r.json() : Promise.reject()))
        .then((d: { chainId?: number; prices?: Record<string, number | null> }) => {
          if (cancelled || !d.prices) return;
          setEvmPrices((prev) => {
            const next = { ...prev };
            for (const [k, v] of Object.entries(d.prices!)) next[`${evmChainId}:${k}`] = v;
            return next;
          });
        })
        .catch(() => {});
    load();
    const stop = startAutoRefresh(load, 60_000);
    return () => {
      cancelled = true;
      stop();
    };
  }, [evmChainId, evmPriceAddrs]);

  const usdPriceOf = useCallback(
    (asset: SwapAsset | undefined): number | null => {
      if (!asset) return null;
      if (asset.usdPrice) return asset.usdPrice;
      if (chain === 'TON' && sameAddress(asset.address, TON_NATIVE) && tonBalance?.usdPrice) return tonBalance.usdPrice;
      if (chain === 'EVM') return evmPrices[`${evmChainId}:${asset.address.toLowerCase()}`] ?? null;
      return null;
    },
    [chain, tonBalance, evmPrices, evmChainId],
  );

  const pickerRows: PickerRow[] = useMemo(
    () =>
      [...assets, ...extraAssets.filter((e) => !assets.some((a) => sameAddress(a.address, e.address)))].map((a) => {
        const bal = balanceOf(a);
        const price = usdPriceOf(a);
        return { asset: { ...a, usdPrice: price }, balance: bal, usdValue: price && bal ? price * bal : null };
      }),
    [assets, extraAssets, balanceOf, usdPriceOf],
  );

  // Reset pair when switching network.
  useEffect(() => {
    if (chain === 'TON') {
      // "Buy" on a token page opens Swap with that token
      const buy = takeWantedSwap();
      const gram = buy !== null && sameAddress(buy.address, TON_NATIVE); // GRAM is bought with USDT
      if (buy && !gram) setExtraAssets((xs) => [...xs, buy]);
      setOfferAddress(DEFAULT_TON_ASSETS[gram ? 1 : 0].address);
      setAskAddress(buy?.address ?? DEFAULT_TON_ASSETS[1].address);
    } else {
      const d = DEFAULT_EVM_ASSETS_BY_CHAIN[evmChainId];
      setOfferAddress(d[0].address);
      setAskAddress(d[1].address);
    }
    setQuote(null);
    setQuoteError('');
    setExecError('');
    setExecMessage('');
  }, [chain, evmChainId]);

  const offerBalance = balanceOf(offerAsset);
  const askBalance = balanceOf(askAsset);
  const units = offerAsset ? toUnits(amountIn, offerAsset.decimals) : '0';

  const fetchQuote = async (offerUnits: string): Promise<Omit<Quote, 'units'>> => {
    if (!offerAsset || !askAsset) throw new Error(tx.noRoute);
    const url =
      chain === 'TON'
        ? `/api/swap/stonfi/quote?offerAddress=${encodeURIComponent(offerAsset.address)}&askAddress=${encodeURIComponent(askAsset.address)}&units=${offerUnits}&offerDecimals=${offerAsset.decimals}&askDecimals=${askAsset.decimals}&slippageTolerance=${Number(slippage) / 100}`
        : `/api/swap/evm/quote?chainId=${evmChainId}&offerAddress=${encodeURIComponent(offerAsset.address)}&askAddress=${encodeURIComponent(askAsset.address)}&units=${offerUnits}&askDecimals=${askAsset.decimals}${evmAddress ? `&taker=${evmAddress}` : ''}`;
    const res = await fetch(url);
    const data = (await res.json()) as Omit<Quote, 'units'> & { error?: string };
    if (!res.ok || !data.askAmount) throw new Error(data.error || tx.noRoute);
    // The EVM quote has no rate field; derive it from the amounts.
    const humanIn = Number(offerUnits) / 10 ** offerAsset.decimals;
    if (!(Number(data.rate) > 0) && humanIn > 0) data.rate = data.askAmount / humanIn;
    return data;
  };

  // Exact output: the DEX quotes here are forward-only (with our fee applied), so solve for the send
  // amount with forward quotes. Start from the current rate (or a 1-token probe), then rescale by
  // wanted/received until the quote covers the wanted amount; a few rounds converge even with price impact.
  useEffect(() => {
    if (!exactOut) return;
    const want = Number(amountOut);
    const seq = ++solveSeq.current;
    if (!offerAsset || !askAsset || !(want > 0) || sameAddress(offerAsset.address, askAsset.address)) {
      setSolving(false);
      if (!(want > 0)) setAmountIn('');
      return;
    }
    setSolving(true);
    const f = 10 ** Math.min(offerAsset.decimals, 8);
    const fmt = (n: number) => String(Math.ceil(n * f) / f);
    const timer = setTimeout(async () => {
      try {
        const target = want * 1.002;
        let rate = 0;
        const curIn = Number(amountIn);
        if (quote && curIn > 0 && quote.askAmount > 0) rate = quote.askAmount / curIn;
        if (!(rate > 0)) {
          const probe = await fetchQuote(toUnits('1', offerAsset.decimals));
          if (seq !== solveSeq.current) return;
          rate = probe.askAmount;
        }
        let guess = target / rate;
        for (let i = 0; i < 4; i++) {
          const q = await fetchQuote(toUnits(fmt(guess), offerAsset.decimals));
          if (seq !== solveSeq.current) return;
          if (q.askAmount >= want && q.askAmount <= target * 1.004) break;
          guess = guess * (target / q.askAmount);
        }
        setAmountIn(fmt(guess));
        setQuoteError('');
      } catch (err) {
        if (seq !== solveSeq.current) return;
        setAmountIn('');
        setQuoteError(err instanceof Error ? err.message : tx.noRoute);
      } finally {
        if (seq === solveSeq.current) setSolving(false);
      }
    }, 450);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [exactOut, amountOut, chain, evmChainId, offerAsset?.address, askAsset?.address, slippage]);

  // Live quote, refreshed every 15 s while the pair and amount stay the same.
  useEffect(() => {
    if (!offerAsset || !askAsset || units === '0' || sameAddress(offerAsset.address, askAsset.address)) {
      setQuote(null);
      setQuoteError('');
      setQuoteLoading(false);
      return;
    }
    const seq = ++quoteSeq.current;
    setQuoteLoading(true);
    const timer = setTimeout(async () => {
      try {
        const data = await fetchQuote(units);
        if (seq !== quoteSeq.current) return;
        setQuote({ ...data, units });
        setQuoteError('');
      } catch (err) {
        if (seq !== quoteSeq.current) return;
        setQuote(null);
        setQuoteError(err instanceof Error ? err.message : tx.noRoute);
      } finally {
        if (seq === quoteSeq.current) setQuoteLoading(false);
      }
    }, 350);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chain, evmChainId, offerAsset?.address, askAsset?.address, units, slippage, refreshTick]);

  useAutoRefresh(() => setRefreshTick((n) => n + 1), QUOTE_REFRESH_MS, { enabled: !!quote });

  const handleFlip = () => {
    setOfferAddress(askAddress);
    setAskAddress(offerAddress);
    setExactOut(false);
    if (exactOut && amountOut) setAmountIn(amountOut);
    else if (quote) setAmountIn(String(Number(quote.askAmount.toPrecision(8))));
  };

  const handleFill = (ratio: number) => {
    if (offerBalance <= 0 || !offerAsset) return;
    const isNative = sameAddress(offerAsset.address, chain === 'TON' ? TON_NATIVE : EVM_NATIVE);
    let v = offerBalance * ratio;
    if (isNative && ratio === 1) v = Math.max(0, offerBalance - (chain === 'TON' ? 0.3 : 0.002));
    setExactOut(false);
    setAmountIn(String(Number(v.toFixed(Math.min(6, offerAsset.decimals)))));
  };

  const handlePick = (asset: SwapAsset) => {
    if (!assets.some((a) => sameAddress(a.address, asset.address))) setExtraAssets((xs) => [...xs, asset]);
    if (picker === 'offer') {
      if (sameAddress(asset.address, askAddress)) setAskAddress(offerAddress);
      setOfferAddress(asset.address);
    } else {
      if (sameAddress(asset.address, offerAddress)) setOfferAddress(askAddress);
      setAskAddress(asset.address);
    }
    setPicker(null);
  };

  const connected = chain === 'TON' ? Boolean(tonAddress) : Boolean(evmAddress);
  const amountNum = Number(amountIn || 0);
  const insufficient = connected && amountNum > 0 && amountNum > offerBalance;

  const execute = async () => {
    setExecError('');
    setExecMessage('');
    if (!connected) {
      setAuthModalOpen(true);
      return;
    }
    if (solving || !quote || quote.units !== units) {
      setExecError(tx.waitQuote);
      return;
    }
    setExecuting(true);
    try {
      if (chain === 'TON') {
        const buildRes = await fetch('/api/swap/ton/build', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            quote.engine === 'stonfi'
              ? {
                  engine: 'stonfi',
                  senderAddress: tonAddress,
                  offerAddress: offerAsset.address,
                  askAddress: askAsset.address,
                  units,
                  slippage: Number(slippage) / 100,
                }
              : { engine: 'coffee', senderAddress: tonAddress, slippage: Number(slippage) / 100, paths: quote.aggregatorPaths },
          ),
        });
        const built = (await buildRes.json()) as {
          messages?: Array<{ address: string; amount: string; payload?: string; stateInit?: string }>;
          error?: string;
        };
        if (!buildRes.ok || !built.messages?.length) throw new Error(built.error || 'Failed to build swap');
        // only STON.fi routes carry the Sepex fee
        const points = swapPoints('ton', quote.engine === 'stonfi' ? tonAddress : null);
        const result = await tonConnectUI.sendTransaction({
          validUntil: Math.floor(Date.now() / 1000) + 300,
          messages: built.messages,
        });
        points(result.boc);
        if (user) {
          await logTransaction({
            type: 'SWAP',
            chain: 'TON',
            assetIn: offerAsset.symbol,
            assetOut: askAsset.symbol,
            amountIn,
            amountOut: String(quote.askAmount),
            txHash: result.boc.slice(0, 64),
            status: 'confirmed',
          });
        }
      } else {
        const execChainId = quote.chainId || evmChainId;
        if (walletChainId !== execChainId && switchChainAsync) await switchChainAsync({ chainId: execChainId });
        const points = swapPoints(execChainId, evmAddress);
        const isNative = sameAddress(offerAsset.address, EVM_NATIVE);
        const amountUnits = BigInt(units);
        let txReq: { to: string; data: string; value?: string };
        const token = offerAsset.address as `0x${string}`;
        const readAllowance = async (spender: `0x${string}`) =>
          publicClient
            ? ((await publicClient.readContract({
                address: token,
                abi: erc20Abi,
                functionName: 'allowance',
                args: [evmAddress as `0x${string}`, spender],
              })) as bigint)
            : 0n;
        // Approve, then wait until the allowance is really on chain before sending the swap.
        // A slow receipt (busy RPC) is not a failure: keep checking the allowance for up to ~3 minutes.
        const approveAndWait = async (spender: `0x${string}`) => {
          setExecMessage(tx.approving(offerAsset.symbol));
          const approveHash = await writeContractAsync({
            address: token,
            abi: erc20Abi,
            functionName: 'approve',
            args: [spender, amountUnits],
            chainId: execChainId,
          });
          if (!publicClient) return;
          try {
            const rc = await publicClient.waitForTransactionReceipt({ hash: approveHash, timeout: 90_000 });
            if (rc.status === 'reverted') throw new Error(tx.approveFailed);
            return;
          } catch (err) {
            if (err instanceof Error && err.message === tx.approveFailed) throw err;
          }
          for (let i = 0; i < 18; i++) {
            try {
              if ((await readAllowance(spender)) >= amountUnits) return;
            } catch {
              /* RPC hiccup: try again */
            }
            await new Promise((r) => setTimeout(r, 5_000));
          }
          throw new Error(tx.approvePending);
        };

        // Gasless first (0x relayer pays gas, taken from the sell token). Native sells, smart wallets and
        // pairs without a gasless route fall back to the normal 0x transaction below.
        type Eip712 = {
          types: Record<string, Array<{ name: string; type: string }>>;
          domain: Record<string, unknown>;
          message: Record<string, unknown>;
          primaryType: string;
        };
        const tryGasless = async (): Promise<string | null> => {
          const getQuote = async () => {
            const r = await fetch('/api/swap/evm/gasless/quote', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                chainId: execChainId,
                offerAddress: offerAsset.address,
                askAddress: askAsset.address,
                units,
                taker: evmAddress,
                slippageBps: Math.round(Number(slippage) * 100),
              }),
            });
            if (!r.ok) return null;
            return (await r.json()) as { tradeHash: string; trade: Eip712; approval: Eip712 | null; allowanceSpender: string | null };
          };
          let gq = await getQuote();
          if (!gq) return null;
          if (gq.allowanceSpender) {
            // Token without permit: one normal approval (with gas) the first time, gasless afterwards.
            const spender = gq.allowanceSpender as `0x${string}`;
            if ((await readAllowance(spender)) < amountUnits) await approveAndWait(spender);
            gq = await getQuote();
            if (!gq) return null;
          }
          setExecMessage(tx.gaslessSign);
          const sign = async (p: Eip712) => {
            const sig = parseSignature(
              await signTypedDataAsync({
                domain: p.domain,
                types: p.types,
                primaryType: p.primaryType,
                message: p.message,
              } as unknown as Parameters<typeof signTypedDataAsync>[0]),
            );
            return { r: sig.r, s: sig.s, v: sig.v ? Number(sig.v) : sig.yParity + 27 };
          };
          const approvalSignature = gq.approval ? await sign(gq.approval) : undefined;
          const tradeSignature = await sign(gq.trade);
          const sub = await fetch('/api/swap/evm/gasless/submit', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tradeHash: gq.tradeHash, tradeSignature, approvalSignature }),
          });
          const sj = (await sub.json()) as { tradeHash?: string; error?: string };
          if (!sub.ok || !sj.tradeHash) throw new Error(tx.gaslessFailed(sj.error || 'submit'));
          setExecMessage(tx.gaslessWait);
          for (let i = 0; i < 90; i++) {
            await new Promise((r) => setTimeout(r, 2_000));
            try {
              const st = (await (
                await fetch(`/api/swap/evm/gasless/status/${sj.tradeHash}?chainId=${execChainId}`)
              ).json()) as { status?: string; reason?: string | null; txHash?: string | null };
              if (st.status === 'succeeded' || st.status === 'confirmed') return st.txHash || sj.tradeHash;
              if (st.status === 'failed') throw new Error(tx.gaslessFailed(st.reason || 'failed'));
            } catch (err) {
              if (err instanceof Error && err.message.startsWith(tx.gaslessFailed('').split('(')[0])) throw err;
            }
          }
          // Still pending after 3 minutes: it was accepted by the relayer; report it as sent.
          return sj.tradeHash;
        };
        const gaslessHash = quote.engine === '0x' && !isNative ? await tryGasless() : null;

        if (gaslessHash) {
          txReq = { to: '', data: '' };
        } else if (quote.engine === '0x') {
          const build0x = async () => {
            const r = await fetch('/api/swap/evm/0x/build', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                chainId: execChainId,
                offerAddress: offerAsset.address,
                askAddress: askAsset.address,
                units,
                taker: evmAddress,
                slippageBps: Math.round(Number(slippage) * 100),
              }),
            });
            const j = (await r.json()) as { allowanceSpender?: string | null; to?: string; data?: string; value?: string; error?: string };
            if (!r.ok || !j.to || !j.data) throw new Error(j.error || 'Failed to build swap');
            return j;
          };
          let built = await build0x();
          if (!isNative && built.allowanceSpender) {
            await approveAndWait(built.allowanceSpender as `0x${string}`);
            built = await build0x();
          }
          txReq = { to: built.to!, data: built.data!, value: built.value };
        } else {
          if (!isNative && quote.routerAddress) {
            const router = quote.routerAddress as `0x${string}`;
            let needsApprove = true;
            if (publicClient) {
              try {
                needsApprove = (await readAllowance(router)) < amountUnits;
              } catch {
                needsApprove = true;
              }
            }
            if (needsApprove) await approveAndWait(router);
          }
          const buildRes = await fetch('/api/swap/evm/build', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chainSlug: quote.chainSlug,
              routeSummary: quote.routeSummary,
              sender: evmAddress,
              recipient: evmAddress,
              slippageBps: Math.round(Number(slippage) * 100),
            }),
          });
          const built = (await buildRes.json()) as { to?: string; data?: string; value?: string; error?: string };
          if (!buildRes.ok || !built.to || !built.data) throw new Error(built.error || 'Failed to build swap');
          txReq = { to: built.to, data: built.data, value: built.value };
        }
        let hash: string;
        if (gaslessHash) hash = gaslessHash;
        else {
          setExecMessage(tx.sending);
          hash = await sendTransactionAsync({
            to: txReq.to as `0x${string}`,
            data: txReq.data as `0x${string}`,
            value: BigInt(txReq.value || '0'),
            chainId: execChainId,
          });
        }
        points(hash);
        if (user) {
          await logTransaction({
            type: 'SWAP',
            chain: 'EVM',
            assetIn: offerAsset.symbol,
            assetOut: askAsset.symbol,
            amountIn,
            amountOut: String(quote.askAmount),
            txHash: hash,
            status: 'confirmed',
          });
        }
      }
      setExecMessage(tx.sent);
      setAmountIn('');
      setAmountOut('');
      setExactOut(false);
      refreshBalancesAfterTx();
    } catch (err) {
      setExecMessage('');
      setExecError(err instanceof Error ? err.message.slice(0, 200) : tr('سواپ لغو شد.', 'The swap was cancelled.'));
    } finally {
      setExecuting(false);
    }
  };

  const offerUsd =
    quote?.offerUsd ?? (usdPriceOf(offerAsset) && amountNum ? (usdPriceOf(offerAsset) as number) * amountNum : null);
  const askUsd = quote?.askUsd ?? (usdPriceOf(askAsset) && quote ? (usdPriceOf(askAsset) as number) * quote.askAmount : null);
  const minReceived = quote ? quote.minAskAmount ?? quote.askAmount * (1 - Number(slippage) / 100) : null;
  const impact = quote?.priceImpact ?? null;
  const impactClass = impact === null ? 'text-slate-200' : impact > 5 ? 'text-rose-400' : impact > 1 ? 'text-amber-300' : 'text-emerald-400';
  const evmChain = EVM_SWAP_CHAINS.find((c) => c.id === evmChainId)!;

  let cta = tx.swapBtn;
  let ctaDisabled = false;
  if (!connected) cta = tx.connect;
  else if (solving) {
    cta = tx.fetching;
    ctaDisabled = true;
  } else if (!amountNum) {
    cta = tx.enterAmount;
    ctaDisabled = true;
  } else if (insufficient) {
    cta = tx.insufficient(offerAsset?.symbol || '');
    ctaDisabled = true;
  } else if (quoteLoading && !quote) {
    cta = tx.fetching;
    ctaDisabled = true;
  } else if (!quote) {
    cta = tx.noRoute;
    ctaDisabled = true;
  }
  if (executing) ctaDisabled = true;

  const renderTokenButton = (asset: SwapAsset | undefined, side: 'offer' | 'ask') => (
    <button
      type="button"
      onClick={() => setPicker(side)}
      className="flex items-center gap-2 ps-1.5 pe-2.5 py-1.5 rounded-full bg-white/[0.06] hover:bg-white/[0.1] border border-white/[0.06] transition-colors cursor-pointer shrink-0"
    >
      {asset ? (
        <>
          <TokenIcon
            symbol={asset.symbol}
            logoUrl={asset.logoUrl}
            fallbackUrl={guessLogo(chain, asset.address, asset.chainId || evmChainId)}
            size={28}
            badgeUrl={chain === 'EVM' ? chainLogo(evmChainId) : undefined}
          />
          <span dir="ltr" className="text-base font-semibold text-white max-w-[96px] truncate">
            {asset.symbol}
          </span>
        </>
      ) : (
        <span className="ps-2 text-sm font-semibold text-white">{tx.select}</span>
      )}
      <ChevronDown className="w-4 h-4 text-slate-400" />
    </button>
  );

  return (
    <div className="relative min-h-[calc(100vh-64px)] px-4 py-8 sm:py-12 pb-28 md:pb-12 overflow-hidden">
      <div
        aria-hidden
        className="pointer-events-none absolute left-1/2 top-0 -translate-x-1/2 w-[720px] h-[420px] rounded-full opacity-40 blur-3xl"
        style={{ background: 'radial-gradient(closest-side, rgba(0,136,255,0.22), rgba(14,165,233,0.10), transparent)' }}
      />
      <div className="relative mx-auto w-full max-w-[460px]">
        {/* Header: network + tools */}
        <div className="flex items-center justify-between mb-3">
          <div dir="ltr" className="flex items-center gap-1 p-1 bg-[#0d1424]/80 border border-slate-800 rounded-full">
            <button
              type="button"
              onClick={() => {
                setXchain(false);
                setChain('TON');
              }}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-sm font-semibold cursor-pointer transition-colors ${
                chain === 'TON' && !xchain ? 'bg-white/[0.08] text-white' : 'text-slate-400 hover:text-white'
              }`}
            >
              <TokenIcon symbol="TON" logoUrl={chainLogo('TON')} size={18} />
              TON
            </button>
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  if (chain === 'EVM' && !xchain) setShowChains((v) => !v);
                  else {
                    setXchain(false);
                    setChain('EVM');
                  }
                }}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-sm font-semibold cursor-pointer transition-colors ${
                  chain === 'EVM' && !xchain ? 'bg-white/[0.08] text-white' : 'text-slate-400 hover:text-white'
                }`}
              >
                <TokenIcon symbol={evmChain.short} logoUrl={chainLogo(evmChainId)} size={18} />
                {chain === 'EVM' && !xchain ? evmChain.name : 'EVM'}
                {chain === 'EVM' && !xchain && <ChevronDown className="w-3.5 h-3.5 text-slate-400" />}
              </button>
              {showChains && chain === 'EVM' && !xchain && (
                <>
                  <div className="fixed inset-0 z-30" onClick={() => setShowChains(false)} />
                  <div className="absolute z-40 mt-2 left-0 w-52 p-1.5 bg-[#0d1424] border border-slate-800 rounded-2xl shadow-xl shadow-black/50">
                    {EVM_SWAP_CHAINS.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => {
                          setEvmChainId(c.id);
                          setShowChains(false);
                        }}
                        className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-xl text-sm cursor-pointer ${
                          c.id === evmChainId ? 'bg-brand-500/10 text-white' : 'text-slate-300 hover:bg-white/[0.05]'
                        }`}
                      >
                        <TokenIcon symbol={c.short} logoUrl={chainLogo(c.id)} size={22} />
                        {c.name}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
            {xchainEnabled && (
              <button
                type="button"
                onClick={() => setXchain(true)}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-sm font-semibold cursor-pointer transition-colors ${
                  xchain ? 'bg-white/[0.08] text-white' : 'text-slate-400 hover:text-white'
                }`}
              >
                <Shuffle className="w-4 h-4" />
                {tx.crossChain}
              </button>
            )}
          </div>
          <div className="flex items-center gap-1">
            {!xchain && (
            <button
              type="button"
              onClick={() => setRefreshTick((n) => n + 1)}
              className="p-2 rounded-full text-slate-400 hover:text-white hover:bg-white/[0.05] cursor-pointer"
              aria-label={tr('تازه‌سازی', 'Refresh')}
            >
              <RefreshCw className={`w-[18px] h-[18px] ${quoteLoading ? 'animate-spin text-brand-400' : ''}`} />
            </button>
            )}
            <div className="relative">
              <button
                type="button"
                onClick={() => setShowSettings((v) => !v)}
                className="flex items-center gap-1 p-2 rounded-full text-slate-400 hover:text-white hover:bg-white/[0.05] cursor-pointer"
                aria-label={tx.settings}
              >
                <span dir="ltr" className="text-xs font-mono-num">{slippage}%</span>
                <Settings2 className="w-[18px] h-[18px]" />
              </button>
              {showSettings && (
                <>
                  <div className="fixed inset-0 z-30" onClick={() => setShowSettings(false)} />
                  <div className="absolute z-40 mt-2 end-0 w-64 p-4 bg-[#0d1424] border border-slate-800 rounded-2xl shadow-xl shadow-black/50">
                    <div className="text-sm font-semibold text-white mb-3">{tx.slippage}</div>
                    <div dir="ltr" className="grid grid-cols-4 gap-1.5">
                      {SLIPPAGE_PRESETS.map((v) => (
                        <button
                          key={v}
                          type="button"
                          onClick={() => setSlippage(v)}
                          className={`py-1.5 rounded-lg text-sm font-mono-num cursor-pointer ${
                            slippage === v ? 'bg-brand-500 text-white' : 'bg-white/[0.05] text-slate-300 hover:bg-white/[0.08]'
                          }`}
                        >
                          {v}%
                        </button>
                      ))}
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>

        {xchain ? (
          <CrossChainSwap slippage={slippage} />
        ) : (
        <>
        {/* Swap card */}
        <div className="p-2 bg-[#0d1424]/90 backdrop-blur border border-slate-800/90 rounded-[28px] shadow-2xl shadow-black/40">
          {/* Send */}
          <div className="p-4 sm:p-5 bg-[#0B0F19] rounded-[22px] border border-transparent focus-within:border-slate-700 transition-colors">
            <div className="flex items-center justify-between text-sm text-slate-400 mb-3">
              <span>{tx.send}</span>
              {connected && (
                <div dir="ltr" className="flex items-center gap-1.5 text-xs">
                  <Wallet className="w-3.5 h-3.5" />
                  <span className="font-mono-num text-slate-300">{formatAmount(offerBalance)}</span>
                  {offerBalance > 0 && (
                    <>
                      <button
                        type="button"
                        onClick={() => handleFill(0.5)}
                        className="ms-1 px-2 py-0.5 rounded-md bg-white/[0.06] hover:bg-white/[0.1] text-slate-200 font-semibold cursor-pointer"
                      >
                        50%
                      </button>
                      <button
                        type="button"
                        onClick={() => handleFill(1)}
                        className="px-2 py-0.5 rounded-md bg-brand-500/15 hover:bg-brand-500/25 text-brand-300 font-semibold cursor-pointer"
                      >
                        MAX
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
            <div className="flex items-center gap-3">
              <input
                dir="ltr"
                inputMode="decimal"
                autoComplete="off"
                value={amountIn}
                onChange={(e) => {
                  const v = e.target.value.replace(',', '.');
                  if (/^\d*\.?\d*$/.test(v)) {
                    setExactOut(false);
                    setAmountIn(v);
                  }
                }}
                placeholder="0"
                className={`w-full min-w-0 bg-transparent text-[32px] leading-tight font-semibold text-white placeholder:text-slate-600 font-mono-num focus:outline-none transition-opacity ${
                  solving ? 'opacity-50' : ''
                }`}
              />
              {renderTokenButton(offerAsset, 'offer')}
            </div>
            <div dir="ltr" className="mt-1.5 h-5 text-sm text-slate-500 font-mono-num">{formatUsd(offerUsd)}</div>
          </div>

          {/* Flip */}
          <div className="relative h-2 flex justify-center z-10">
            <button
              type="button"
              onClick={handleFlip}
              className="absolute -top-5 w-11 h-11 flex items-center justify-center rounded-2xl bg-[#111a2e] border-4 border-[#0d1424] text-slate-300 hover:text-brand-400 hover:rotate-180 transition-all duration-300 cursor-pointer"
              aria-label={tr('جابه‌جا کردن', 'Swap sides')}
            >
              <ArrowDownUp className="w-[18px] h-[18px]" />
            </button>
          </div>

          {/* Receive */}
          <div className="p-4 sm:p-5 bg-[#0B0F19]/60 rounded-[22px]">
            <div className="flex items-center justify-between text-sm text-slate-400 mb-3">
              <span>{tx.receive}</span>
              {connected && (
                <div dir="ltr" className="flex items-center gap-1.5 text-xs">
                  <Wallet className="w-3.5 h-3.5" />
                  <span className="font-mono-num text-slate-300">{formatAmount(askBalance)}</span>
                </div>
              )}
            </div>
            <div className="flex items-center gap-3">
              <input
                dir="ltr"
                inputMode="decimal"
                autoComplete="off"
                value={exactOut ? amountOut : quote ? String(Number(quote.askAmount.toFixed(Math.min(askAsset?.decimals ?? 6, 6)))) : ''}
                onChange={(e) => {
                  const v = e.target.value.replace(',', '.');
                  if (/^\d*\.?\d*$/.test(v)) {
                    setExactOut(true);
                    setAmountOut(v);
                  }
                }}
                placeholder="0"
                className={`w-full min-w-0 bg-transparent text-[32px] leading-tight font-semibold text-white placeholder:text-slate-600 font-mono-num focus:outline-none transition-opacity ${
                  quoteLoading && !exactOut ? 'opacity-50' : ''
                }`}
              />
              {renderTokenButton(askAsset, 'ask')}
            </div>
            <div dir="ltr" className="mt-1.5 h-5 text-sm text-slate-500 font-mono-num">{formatUsd(askUsd)}</div>
          </div>

          {/* Quote details */}
          {quote && (
            <div className="mx-2 mt-2">
              <button
                type="button"
                onClick={() => setShowDetails((v) => !v)}
                className="w-full flex items-center justify-between gap-2 py-2.5 text-sm cursor-pointer"
              >
                <span
                  dir="ltr"
                  className="text-slate-300 font-mono-num truncate"
                  onClick={(e) => {
                    e.stopPropagation();
                    setRateInverted((v) => !v);
                  }}
                >
                  {rateInverted
                    ? `1 ${askAsset?.symbol} = ${formatAmount(quote.rate ? 1 / quote.rate : 0)} ${offerAsset?.symbol}`
                    : `1 ${offerAsset?.symbol} = ${formatAmount(quote.rate)} ${askAsset?.symbol}`}
                </span>
                <span className="flex items-center gap-2 text-slate-400 shrink-0">
                  {impact !== null && <span dir="ltr" className={`text-xs font-mono-num ${impactClass}`}>{impact.toFixed(2)}%</span>}
                  <ChevronDown className={`w-4 h-4 transition-transform ${showDetails ? 'rotate-180' : ''}`} />
                </span>
              </button>
              {showDetails && (
                <div className="pb-3 space-y-2 text-sm">
                  <Row label={tx.slippage} value={`${slippage}%`} />
                  <Row label={tx.minReceived} value={`${formatAmount(minReceived)} ${askAsset?.symbol}`} />
                  <Row label={tx.impact} value={impact !== null ? `${impact.toFixed(2)}%` : '—'} valueClass={impactClass} />
                  {Boolean(quote.networkFeeTon || quote.networkFeeUsd || quote.networkFeeNative) && (
                    <Row
                      label={tx.networkFee}
                      value={
                        quote.networkFeeTon
                          ? `≈ ${formatAmount(quote.networkFeeTon)} GRAM`
                          : quote.networkFeeNative
                            ? `≈ ${formatAmount(quote.networkFeeNative)} ${evmChainId === 56 ? 'BNB' : 'ETH'}`
                            : `≈ ${formatUsd(quote.networkFeeUsd)}`
                      }
                    />
                  )}
                  <Row label={tx.route} value={`${offerAsset?.symbol} → ${askAsset?.symbol}`} />
                  {chain === 'EVM' && quote.engine === '0x' && offerAsset && !sameAddress(offerAsset.address, EVM_NATIVE) && (
                    <p className="pt-1 text-xs text-brand-300/90">⛽ {tx.gaslessNote}</p>
                  )}
                </div>
              )}
            </div>
          )}

          {quoteError && !quoteLoading && amountNum > 0 && (
            <div className="mx-2 mt-2 px-3 py-2.5 rounded-xl bg-amber-500/10 border border-amber-500/20 text-sm text-amber-200">
              {quoteError}
            </div>
          )}

          <button
            type="button"
            onClick={execute}
            disabled={ctaDisabled}
            className={`mt-2 w-full py-4 rounded-[22px] text-base font-semibold transition-all cursor-pointer disabled:cursor-not-allowed ${
              ctaDisabled
                ? 'bg-white/[0.05] text-slate-500'
                : 'bg-gradient-to-r from-brand-600 to-brand-500 text-white hover:brightness-110 shadow-lg shadow-brand-500/20'
            }`}
          >
            {executing ? (
              <span className="inline-flex items-center gap-2">
                <RefreshCw className="w-4 h-4 animate-spin" />
                {tx.swapBtn}
              </span>
            ) : (
              <span className="inline-flex items-center gap-2">
                {!connected && <Wallet className="w-[18px] h-[18px]" />}
                {cta}
              </span>
            )}
          </button>
        </div>

        {execError && (
          <div className="mt-3 px-4 py-3 rounded-2xl bg-rose-500/10 border border-rose-500/20 text-sm text-rose-200 break-words">
            {execError}
          </div>
        )}
        {execMessage && (
          <div className="mt-3 px-4 py-3 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 text-sm text-emerald-200">
            {execMessage}
          </div>
        )}

        <p className="mt-6 text-center text-xs text-slate-500">
          {tx.footer}
        </p>
        </>
        )}
      </div>

      <TokenPickerModal
        open={picker !== null}
        onClose={() => setPicker(null)}
        chain={chain}
        chainId={evmChainId}
        rows={pickerRows}
        selectedAddress={picker === 'offer' ? offerAddress : askAddress}
        onSelect={handlePick}
      />
    </div>
  );
}

function Row({ label, value, valueClass = 'text-slate-200' }: { label: string; value: string; valueClass?: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-slate-400">{label}</span>
      <span dir="ltr" className={`font-mono-num text-end truncate ${valueClass}`}>
        {value}
      </span>
    </div>
  );
}
