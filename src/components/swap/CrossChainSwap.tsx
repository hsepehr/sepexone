import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDownUp, CheckCircle2, ChevronDown, Clock, ExternalLink, Loader2, RefreshCw, Wallet, XCircle } from 'lucide-react';
import { useAccount, useBalance, usePublicClient, useReadContract, useSendTransaction, useSwitchChain, useWriteContract } from 'wagmi';
import { erc20Abi, formatUnits, parseUnits } from 'viem';
import { startAutoRefresh, useAutoRefresh } from '../../lib/autoRefresh';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { TokenIcon } from './TokenIcon';
import { TokenPickerModal, type PickerRow } from './TokenPickerModal';
import { swapPoints } from '../../lib/swapPoints';
import {
  DEFAULT_EVM_ASSETS_BY_CHAIN,
  EVM_NATIVE,
  XCHAIN_CHAINS,
  chainLogo,
  explorerTx,
  formatAmount,
  formatUsd,
  guessLogo,
  sameAddress,
  type SwapAsset,
} from './tokens';
import { tr, trTable } from '../../i18n';

interface XQuote {
  quoteId: string;
  sellAmount: string;
  buyAmount: string;
  minBuyAmount: string;
  estimatedTimeSeconds: number | null;
  bridges: string[];
  steps: Array<{ type: string; chainId: number | null; originChainId: number | null; destinationChainId: number | null; provider: string | null }>;
  networkFeeWei: string | null;
  bridgeNativeFeeWei: string | null;
  providerFee: { amount: string; token: string } | null;
  allowanceSpender: string | null;
  allowanceTarget: string | null;
  transaction: { to: string; data: string; value: string; gas: string | null } | null;
}
interface QuoteSet {
  key: string;
  quotes: XQuote[];
}

export interface XHistoryItem {
  id: string;
  originChain: number;
  destinationChain: number;
  sellSymbol: string;
  buySymbol: string;
  sellAmount: string;
  buyAmount: string;
  buyDecimals: number;
  originTxHash: string;
  quoteId: string;
  bridge: string;
  status: string;
  destTxHash?: string | null;
  failure?: string | null;
  createdAt: number;
  updatedAt: number;
}

const HISTORY_KEY = 'sepex.xchain.history.v1';
const QUOTE_REFRESH_MS = 20_000;
const TERMINAL = new Set(['bridge_filled', 'origin_tx_reverted']);

const T = {
  fa: {
    from: 'از شبکه',
    to: 'به شبکه',
    send: 'پرداخت می‌کنید',
    receive: 'دریافت می‌کنید (تخمینی)',
    connect: 'اتصال کیف پول',
    enterAmount: 'مقدار را وارد کنید',
    insufficient: (s: string) => `موجودی ${s} کافی نیست`,
    swapBtn: 'سواپ بین‌شبکه‌ای',
    fetching: 'در حال یافتن بهترین مسیر بین شبکه‌ها...',
    noRoute: 'مسیری برای این جفت و مقدار پیدا نشد',
    sameChain: 'برای سواپ روی یک شبکه از تب EVM استفاده کنید.',
    best: 'بهترین قیمت',
    fastest: 'سریع‌ترین',
    sortPrice: 'قیمت بهتر',
    sortSpeed: 'سرعت بیشتر',
    eta: 'زمان تقریبی',
    route: 'مسیر',
    bridge: 'پل',
    minReceived: 'حداقل دریافتی',
    slippage: 'حداکثر لغزش',
    networkFee: 'کارمزد شبکه مبدا',
    bridgeFee: 'کارمزد پل',
    switching: 'در حال تغییر شبکه کیف پول...',
    approving: (s: string) => `در حال تأیید دسترسی ${s}... در کیف پول تأیید کنید.`,
    approveFailed: 'تراکنش تأیید دسترسی ناموفق بود.',
    requoting: 'دریافت قیمت نهایی برای کیف پول شما...',
    sending: 'سواپ را در کیف پول تأیید کنید...',
    sent: 'تراکنش ارسال شد. انتقال بین شبکه‌ها در حال انجام است؛ وضعیت را پایین ببینید.',
    history: 'سواپ‌های بین‌شبکه‌ای اخیر',
    footer: 'غیرحضانتی · کلیدها نزد شماست',
    minutes: (m: number) => (m < 1 ? 'کمتر از ۱ دقیقه' : `حدود ${m} دقیقه`),
    st: {
      origin_tx_pending: 'در انتظار تأیید شبکه مبدا',
      origin_tx_confirmed: 'تأیید شد در مبدا',
      origin_tx_reverted: 'ناموفق (وجه در کیف پول شما ماند)',
      bridge_pending: 'در حال انتقال با پل',
      bridge_filled: 'تکمیل شد',
      bridge_failed: 'مشکل در پل (بازپرداخت/تلاش مجدد در جریان)',
      unknown: 'نامشخص',
    } as Record<string, string>,
    clear: 'پاک کردن',
  },
  en: {
    from: 'From network',
    to: 'To network',
    send: 'You send',
    receive: 'You receive (estimated)',
    connect: 'Connect wallet',
    enterAmount: 'Enter an amount',
    insufficient: (s: string) => `Insufficient ${s} balance`,
    swapBtn: 'Cross-chain swap',
    fetching: 'Finding the best cross-chain route...',
    noRoute: 'No route found for this pair and amount',
    sameChain: 'For a swap on one network use the EVM tab.',
    best: 'Best price',
    fastest: 'Fastest',
    sortPrice: 'Best price',
    sortSpeed: 'Fastest',
    eta: 'Estimated time',
    route: 'Route',
    bridge: 'Bridge',
    minReceived: 'Minimum received',
    slippage: 'Max slippage',
    networkFee: 'Origin network fee',
    bridgeFee: 'Bridge fee',
    switching: 'Switching your wallet network...',
    approving: (s: string) => `Approving ${s}... confirm in your wallet.`,
    approveFailed: 'The approval transaction failed.',
    requoting: 'Getting a final quote for your wallet...',
    sending: 'Confirm the swap in your wallet...',
    sent: 'Transaction sent. The bridge is moving your funds; follow the status below.',
    history: 'Recent cross-chain swaps',
    footer: 'Non-custodial · Your keys, your tokens',
    minutes: (m: number) => (m < 1 ? 'under 1 min' : `about ${m} min`),
    st: {
      origin_tx_pending: 'Waiting for origin confirmation',
      origin_tx_confirmed: 'Confirmed on origin',
      origin_tx_reverted: 'Failed (funds stayed in your wallet)',
      bridge_pending: 'Bridging',
      bridge_filled: 'Completed',
      bridge_failed: 'Bridge issue (refund/retry in progress)',
      unknown: 'Unknown',
    } as Record<string, string>,
    clear: 'Clear',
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
const human = (units: string | null | undefined, decimals: number) => {
  try {
    return Number(formatUnits(BigInt(units || '0'), decimals));
  } catch {
    return 0;
  }
};
const chainMeta = (id: number) => XCHAIN_CHAINS.find((c) => c.id === id) || XCHAIN_CHAINS[0];

function loadHistory(): XHistoryItem[] {
  try {
    const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
    return Array.isArray(raw) ? (raw as XHistoryItem[]).slice(0, 20) : [];
  } catch {
    return [];
  }
}

export function CrossChainSwap({ slippage }: { slippage: string }) {
  const t = trTable(T);
  const { user, evmAddress, evmBalances, listedTokens, logTransaction, setAuthModalOpen, refreshBalancesAfterTx } = useAuthBridge();
  const { chainId: walletChainId } = useAccount();
  const { switchChainAsync } = useSwitchChain();
  const { writeContractAsync } = useWriteContract();
  const { sendTransactionAsync } = useSendTransaction();

  const [fromChain, setFromChain] = useState(56);
  const [toChain, setToChain] = useState(42161);
  const [sellAddr, setSellAddr] = useState(DEFAULT_EVM_ASSETS_BY_CHAIN[56][1].address);
  const [buyAddr, setBuyAddr] = useState(DEFAULT_EVM_ASSETS_BY_CHAIN[42161][1].address);
  const [extra, setExtra] = useState<SwapAsset[]>([]);
  const [amount, setAmount] = useState('');
  const [sortBy, setSortBy] = useState<'price' | 'speed'>('price');
  const [picker, setPicker] = useState<'sell' | 'buy' | null>(null);
  const [chainMenu, setChainMenu] = useState<'from' | 'to' | null>(null);
  const [quoteSet, setQuoteSet] = useState<QuoteSet | null>(null);
  const [selected, setSelected] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [execError, setExecError] = useState('');
  const [execMsg, setExecMsg] = useState('');
  const [executing, setExecuting] = useState(false);
  const [tick, setTick] = useState(0);
  const [history, setHistory] = useState<XHistoryItem[]>(() => (typeof window === 'undefined' ? [] : loadHistory()));
  const seq = useRef(0);
  const publicClient = usePublicClient({ chainId: fromChain });

  const assetsFor = useCallback(
    (chainId: number): SwapAsset[] => {
      const listed: SwapAsset[] = listedTokens
        .filter((tok) => tok.isActive && tok.chain === 'EVM' && (tok.chainId || 56) === chainId && /^0x[0-9a-fA-F]{40}$/.test(tok.contractAddress))
        .map((tok) => ({
          address: tok.contractAddress,
          symbol: tok.symbol,
          name: tok.name,
          decimals: tok.decimals,
          logoUrl: tok.logoUrl,
          verified: tok.verified,
          isCustomListed: true,
          chainId,
        }));
      const all = [...(DEFAULT_EVM_ASSETS_BY_CHAIN[chainId] || []), ...listed, ...extra.filter((e) => e.chainId === chainId)];
      const seen = new Set<string>();
      return all.filter((a) => {
        const k = a.address.toLowerCase();
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    },
    [extra, listedTokens],
  );
  const sellAssets = useMemo(() => assetsFor(fromChain), [assetsFor, fromChain]);
  const buyAssets = useMemo(() => assetsFor(toChain), [assetsFor, toChain]);
  const sellAsset = sellAssets.find((a) => sameAddress(a.address, sellAddr)) || sellAssets[0];
  const buyAsset = buyAssets.find((a) => sameAddress(a.address, buyAddr)) || buyAssets[0];
  const sellIsNative = sameAddress(sellAsset.address, EVM_NATIVE);

  // Balance of the sell token on the origin chain, read directly from that chain.
  const nativeBal = useBalance({
    address: evmAddress as `0x${string}` | undefined,
    chainId: fromChain,
    query: { enabled: Boolean(evmAddress) && sellIsNative },
  });
  const tokenBal = useReadContract({
    address: sellAsset.address as `0x${string}`,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [(evmAddress || EVM_NATIVE) as `0x${string}`],
    chainId: fromChain,
    query: { enabled: Boolean(evmAddress) && !sellIsNative },
  });
  const sellBalance = evmAddress
    ? sellIsNative
      ? human(nativeBal.data?.value?.toString(), 18)
      : human((tokenBal.data as bigint | undefined)?.toString(), sellAsset.decimals)
    : 0;

  // USD prices (where our price endpoint covers the chain).
  const [prices, setPrices] = useState<Record<string, number | null>>({});
  useEffect(() => {
    const load = (chainId: number, addr: string) => {
      if (![1, 10, 56, 8453, 42161].includes(chainId)) return;
      fetch(`/api/swap/evm/prices?chainId=${chainId}&addresses=${addr.toLowerCase()}`)
        .then((r) => (r.ok ? r.json() : Promise.reject()))
        .then((d: { prices?: Record<string, number | null> }) =>
          setPrices((p) => ({ ...p, [`${chainId}:${addr.toLowerCase()}`]: d.prices?.[addr.toLowerCase()] ?? null })),
        )
        .catch(() => {});
    };
    load(fromChain, sellAsset.address);
    load(toChain, buyAsset.address);
  }, [fromChain, toChain, sellAsset.address, buyAsset.address]);
  const priceOf = (chainId: number, a: SwapAsset) => prices[`${chainId}:${a.address.toLowerCase()}`] ?? null;

  const units = toUnits(amount, sellAsset.decimals);
  const amountNum = Number(amount || 0);
  const insufficient = Boolean(evmAddress) && amountNum > 0 && amountNum > sellBalance;
  const quoteKey = `${fromChain}:${sellAsset.address}:${toChain}:${buyAsset.address}:${units}:${slippage}:${sortBy}`;

  const fetchQuotes = useCallback(
    async (originAddress?: string): Promise<XQuote[]> => {
      const r = await fetch('/api/swap/xchain/quote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          originChain: fromChain,
          destinationChain: toChain,
          sellToken: sellAsset.address,
          buyToken: buyAsset.address,
          sellAmount: units,
          originAddress,
          slippageBps: Math.round(Number(slippage) * 100),
          sortBy,
        }),
      });
      const d = (await r.json()) as { quotes?: XQuote[]; error?: string };
      if (!r.ok || !d.quotes?.length) throw new Error(d.error || t.noRoute);
      return d.quotes;
    },
    [fromChain, toChain, sellAsset.address, buyAsset.address, units, slippage, sortBy, t.noRoute],
  );

  // Live quotes while the inputs stay the same.
  useEffect(() => {
    if (units === '0' || fromChain === toChain) {
      setQuoteSet(null);
      setError(fromChain === toChain ? t.sameChain : '');
      setLoading(false);
      return;
    }
    const my = ++seq.current;
    setLoading(true);
    const timer = setTimeout(async () => {
      try {
        const quotes = await fetchQuotes(evmAddress || undefined);
        if (my !== seq.current) return;
        setQuoteSet({ key: quoteKey, quotes });
        setSelected((s) => (s < quotes.length ? s : 0));
        setError('');
      } catch (err) {
        if (my !== seq.current) return;
        setQuoteSet(null);
        setError(err instanceof Error ? err.message : t.noRoute);
      } finally {
        if (my === seq.current) setLoading(false);
      }
    }, 450);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quoteKey, evmAddress, tick]);

  useAutoRefresh(() => setTick((n) => n + 1), QUOTE_REFRESH_MS, { enabled: !!quoteSet && !executing });

  // Persist history and poll unfinished bridges.
  useEffect(() => {
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(0, 20)));
    } catch {
      /* storage full or blocked */
    }
  }, [history]);
  const pending = history.filter((h) => !TERMINAL.has(h.status) && Date.now() - h.createdAt < 24 * 3600_000);
  const pendingKey = pending.map((h) => h.id).join(',');
  useEffect(() => {
    if (!pendingKey) return;
    let stop = false;
    const poll = async () => {
      for (const h of pending) {
        try {
          const r = await fetch(
            `/api/swap/xchain/status?originChain=${h.originChain}&originTxHash=${h.originTxHash}&quoteId=${encodeURIComponent(h.quoteId)}`,
          );
          if (!r.ok) continue;
          const d = (await r.json()) as {
            status: string;
            failure?: { status?: string; reason?: string; message?: string } | null;
            settledBuyAmount?: string | null;
            transactions?: Array<{ chainId: number | null; hash: string | null }>;
          };
          if (stop) return;
          const dest = d.transactions?.filter((x) => x.chainId === h.destinationChain && x.hash).pop()?.hash || null;
          setHistory((list) =>
            list.map((x) =>
              x.id === h.id
                ? {
                    ...x,
                    status: d.status,
                    buyAmount: d.settledBuyAmount || x.buyAmount,
                    destTxHash: dest || x.destTxHash || null,
                    failure: d.failure ? [d.failure.status, d.failure.reason || d.failure.message].filter(Boolean).join(': ') : null,
                    updatedAt: Date.now(),
                  }
                : x,
            ),
          );
          if (d.status === 'bridge_filled') refreshBalancesAfterTx();
        } catch {
          /* try again next round */
        }
      }
    };
    void poll();
    const stopPolling = startAutoRefresh(poll, 8_000);
    return () => {
      stop = true;
      stopPolling();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingKey]);

  const quotes = quoteSet?.key === quoteKey ? quoteSet.quotes : [];
  const q = quotes[selected] || quotes[0] || null;
  const fastestIdx = quotes.length
    ? quotes.reduce((b, x, i) => ((x.estimatedTimeSeconds ?? 1e9) < (quotes[b].estimatedTimeSeconds ?? 1e9) ? i : b), 0)
    : -1;
  const bestIdx = quotes.length ? quotes.reduce((b, x, i) => (BigInt(x.buyAmount) > BigInt(quotes[b].buyAmount) ? i : b), 0) : -1;

  const execute = async () => {
    setExecError('');
    setExecMsg('');
    if (!evmAddress) {
      setAuthModalOpen(true);
      return;
    }
    if (!q) return;
    setExecuting(true);
    try {
      if (walletChainId !== fromChain && switchChainAsync) {
        setExecMsg(t.switching);
        await switchChainAsync({ chainId: fromChain });
      }
      // Fresh quote for the connected wallet; keep the bridge the user picked when it is still offered.
      setExecMsg(t.requoting);
      const pickFrom = (list: XQuote[]) => list.find((x) => x.bridges.join() === q.bridges.join()) || list[0];
      let fresh = pickFrom(await fetchQuotes(evmAddress));
      const spender = (fresh.allowanceSpender || fresh.allowanceTarget) as `0x${string}` | null;
      if (!sellIsNative && spender && publicClient) {
        const need = BigInt(fresh.sellAmount || units);
        const allowance = (await publicClient.readContract({
          address: sellAsset.address as `0x${string}`,
          abi: erc20Abi,
          functionName: 'allowance',
          args: [evmAddress as `0x${string}`, spender],
        })) as bigint;
        if (allowance < need) {
          setExecMsg(t.approving(sellAsset.symbol));
          const h = await writeContractAsync({
            address: sellAsset.address as `0x${string}`,
            abi: erc20Abi,
            functionName: 'approve',
            args: [spender, need],
            chainId: fromChain,
          });
          const rc = await publicClient.waitForTransactionReceipt({ hash: h, timeout: 180_000 });
          if (rc.status === 'reverted') throw new Error(t.approveFailed);
          setExecMsg(t.requoting);
          fresh = pickFrom(await fetchQuotes(evmAddress));
        }
      }
      if (!fresh.transaction) throw new Error(t.noRoute);
      setExecMsg(t.sending);
      const points = swapPoints(fromChain, evmAddress);
      const hash = await sendTransactionAsync({
        to: fresh.transaction.to as `0x${string}`,
        data: fresh.transaction.data as `0x${string}`,
        value: BigInt(fresh.transaction.value || '0'),
        gas: fresh.transaction.gas ? BigInt(fresh.transaction.gas) : undefined,
        chainId: fromChain,
      });
      points(hash);
      const item: XHistoryItem = {
        id: hash,
        originChain: fromChain,
        destinationChain: toChain,
        sellSymbol: sellAsset.symbol,
        buySymbol: buyAsset.symbol,
        sellAmount: amount,
        buyAmount: fresh.buyAmount,
        buyDecimals: buyAsset.decimals,
        originTxHash: hash,
        quoteId: fresh.quoteId,
        bridge: fresh.bridges.join(' + ') || '—',
        status: 'origin_tx_pending',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      setHistory((list) => [item, ...list.filter((x) => x.id !== hash)].slice(0, 20));
      if (user) {
        await logTransaction({
          type: 'SWAP',
          chain: 'EVM',
          assetIn: `${sellAsset.symbol} (${chainMeta(fromChain).short})`,
          assetOut: `${buyAsset.symbol} (${chainMeta(toChain).short})`,
          amountIn: amount,
          amountOut: String(human(fresh.buyAmount, buyAsset.decimals)),
          txHash: hash,
          status: 'pending',
        }).catch(() => {});
      }
      setExecMsg(t.sent);
      setAmount('');
      refreshBalancesAfterTx();
    } catch (err) {
      setExecMsg('');
      const m = err instanceof Error ? err.message : 'Swap cancelled';
      setExecError(/user (rejected|denied)/i.test(m) ? (tr('در کیف پول لغو شد.', 'Cancelled in wallet.')) : m.slice(0, 220));
    } finally {
      setExecuting(false);
    }
  };

  const flip = () => {
    setFromChain(toChain);
    setToChain(fromChain);
    setSellAddr(buyAsset.address);
    setBuyAddr(sellAsset.address);
    setSelected(0);
  };

  const pickChain = (side: 'from' | 'to', id: number) => {
    setChainMenu(null);
    setSelected(0);
    if (side === 'from') {
      if (id === toChain) setToChain(fromChain);
      setFromChain(id);
      const d = DEFAULT_EVM_ASSETS_BY_CHAIN[id];
      const same = d.find((a) => a.symbol === sellAsset.symbol);
      setSellAddr((same || d[1] || d[0]).address);
      if (id === toChain) setBuyAddr(DEFAULT_EVM_ASSETS_BY_CHAIN[fromChain][1].address);
    } else {
      if (id === fromChain) setFromChain(toChain);
      setToChain(id);
      const d = DEFAULT_EVM_ASSETS_BY_CHAIN[id];
      const same = d.find((a) => a.symbol === buyAsset.symbol);
      setBuyAddr((same || d[1] || d[0]).address);
      if (id === fromChain) setSellAddr(DEFAULT_EVM_ASSETS_BY_CHAIN[toChain][1].address);
    }
  };

  const pickerChain = picker === 'sell' ? fromChain : toChain;
  const pickerRows: PickerRow[] = useMemo(() => {
    const list = picker === 'sell' ? sellAssets : buyAssets;
    return list.map((a) => {
      const bal =
        picker === 'sell' && sameAddress(a.address, sellAsset.address)
          ? sellBalance
          : Number(evmBalances.find((b) => b.chainId === pickerChain && sameAddress(b.address, a.address))?.balance || 0);
      const price = priceOf(pickerChain, a);
      return { asset: { ...a, usdPrice: price }, balance: bal, usdValue: price && bal ? price * bal : null };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [picker, sellAssets, buyAssets, evmBalances, pickerChain, sellBalance, prices]);

  const onPick = (a: SwapAsset) => {
    const withChain = { ...a, chainId: pickerChain };
    if (!assetsFor(pickerChain).some((x) => sameAddress(x.address, a.address))) setExtra((xs) => [...xs, withChain]);
    if (picker === 'sell') setSellAddr(a.address);
    else setBuyAddr(a.address);
    setPicker(null);
  };

  let cta = t.swapBtn;
  let disabled = false;
  if (!evmAddress) cta = t.connect;
  else if (!amountNum) [cta, disabled] = [t.enterAmount, true];
  else if (insufficient) [cta, disabled] = [t.insufficient(sellAsset.symbol), true];
  else if (loading && !q) [cta, disabled] = [t.fetching, true];
  else if (!q) [cta, disabled] = [t.noRoute, true];
  if (executing) disabled = true;

  const buyHuman = q ? human(q.buyAmount, buyAsset.decimals) : 0;
  const sellUsd = priceOf(fromChain, sellAsset);
  const buyUsd = priceOf(toChain, buyAsset);
  const nativeSym = chainMeta(fromChain).native;
  const gasNative = q ? human(q.networkFeeWei, 18) + human(q.bridgeNativeFeeWei, 18) : 0;
  const eta = (s: number | null) => (s === null ? '—' : s < 60 ? `~${s}s` : t.minutes(Math.round(s / 60)));

  const chainButton = (side: 'from' | 'to') => {
    const id = side === 'from' ? fromChain : toChain;
    const c = chainMeta(id);
    return (
      <div className="relative">
        <button
          type="button"
          onClick={() => setChainMenu((m) => (m === side ? null : side))}
          className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white/[0.05] hover:bg-white/[0.09] text-xs font-semibold text-slate-200 cursor-pointer"
        >
          <TokenIcon symbol={c.short} logoUrl={chainLogo(id)} size={16} />
          <span dir="ltr">{c.name}</span>
          <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
        </button>
        {chainMenu === side && (
          <>
            <div className="fixed inset-0 z-30" onClick={() => setChainMenu(null)} />
            <div className="absolute z-40 mt-2 end-0 w-48 p-1.5 bg-[#0d1424] border border-slate-800 rounded-2xl shadow-xl shadow-black/50">
              {XCHAIN_CHAINS.map((x) => (
                <button
                  key={x.id}
                  type="button"
                  onClick={() => pickChain(side, x.id)}
                  className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-xl text-sm cursor-pointer ${
                    x.id === id ? 'bg-emerald-500/10 text-white' : 'text-slate-300 hover:bg-white/[0.05]'
                  }`}
                >
                  <TokenIcon symbol={x.short} logoUrl={chainLogo(x.id)} size={20} />
                  <span dir="ltr">{x.name}</span>
                </button>
              ))}
            </div>
          </>
        )}
      </div>
    );
  };

  const tokenButton = (a: SwapAsset, side: 'sell' | 'buy', chainId: number) => (
    <button
      type="button"
      onClick={() => setPicker(side)}
      className="flex items-center gap-2 ps-1.5 pe-2.5 py-1.5 rounded-full bg-white/[0.06] hover:bg-white/[0.1] border border-white/[0.06] cursor-pointer shrink-0"
    >
      <TokenIcon symbol={a.symbol} logoUrl={a.logoUrl} fallbackUrl={guessLogo('EVM', a.address, chainId)} size={28} badgeUrl={chainLogo(chainId)} />
      <span dir="ltr" className="text-base font-semibold text-white max-w-[96px] truncate">
        {a.symbol}
      </span>
      <ChevronDown className="w-4 h-4 text-slate-400" />
    </button>
  );

  return (
    <>
      <div className="p-2 bg-[#0d1424]/90 backdrop-blur border border-slate-800/90 rounded-[28px] shadow-2xl shadow-black/40">
        {/* Send */}
        <div className="p-4 sm:p-5 bg-[#0B0F19] rounded-[22px] border border-transparent focus-within:border-slate-700">
          <div className="flex items-center justify-between gap-2 text-sm text-slate-400 mb-3">
            <span className="flex items-center gap-2">
              {t.from} {chainButton('from')}
            </span>
            {evmAddress && (
              <button
                type="button"
                onClick={() => {
                  if (sellBalance <= 0) return;
                  const v = sellIsNative ? Math.max(0, sellBalance - 0.003) : sellBalance;
                  setAmount(String(Number(v.toFixed(Math.min(6, sellAsset.decimals)))));
                }}
                dir="ltr"
                className="flex items-center gap-1.5 text-xs cursor-pointer hover:text-slate-200"
              >
                <Wallet className="w-3.5 h-3.5" />
                <span className="font-mono-num text-slate-300">{formatAmount(sellBalance)}</span>
                {sellBalance > 0 && <span className="px-1.5 py-0.5 rounded-md bg-emerald-500/15 text-emerald-300 font-semibold">MAX</span>}
              </button>
            )}
          </div>
          <div className="flex items-center gap-3">
            <input
              dir="ltr"
              inputMode="decimal"
              autoComplete="off"
              value={amount}
              onChange={(e) => {
                const v = e.target.value.replace(',', '.');
                if (/^\d*\.?\d*$/.test(v)) setAmount(v);
              }}
              placeholder="0"
              className="w-full min-w-0 bg-transparent text-[32px] leading-tight font-semibold text-white placeholder:text-slate-600 font-mono-num focus:outline-none"
            />
            {tokenButton(sellAsset, 'sell', fromChain)}
          </div>
          <div dir="ltr" className="mt-1.5 h-5 text-sm text-slate-500 font-mono-num">
            {formatUsd(sellUsd && amountNum ? sellUsd * amountNum : null)}
          </div>
        </div>

        <div className="relative h-2 flex justify-center z-10">
          <button
            type="button"
            onClick={flip}
            className="absolute -top-5 w-11 h-11 flex items-center justify-center rounded-2xl bg-[#111a2e] border-4 border-[#0d1424] text-slate-300 hover:text-emerald-400 hover:rotate-180 transition-all duration-300 cursor-pointer"
            aria-label={tr('جابه‌جا کردن', 'Swap sides')}
          >
            <ArrowDownUp className="w-[18px] h-[18px]" />
          </button>
        </div>

        {/* Receive */}
        <div className="p-4 sm:p-5 bg-[#0B0F19]/60 rounded-[22px]">
          <div className="flex items-center justify-between text-sm text-slate-400 mb-3">
            <span className="flex items-center gap-2">
              {t.to} {chainButton('to')}
            </span>
            <span className="text-xs">{t.receive}</span>
          </div>
          <div className="flex items-center gap-3">
            <div
              dir="ltr"
              className={`w-full min-w-0 text-[32px] leading-tight font-semibold font-mono-num truncate ${q ? 'text-white' : 'text-slate-600'} ${
                loading ? 'opacity-50' : ''
              }`}
            >
              {q ? formatAmount(buyHuman) : '0'}
            </div>
            {tokenButton(buyAsset, 'buy', toChain)}
          </div>
          <div dir="ltr" className="mt-1.5 h-5 text-sm text-slate-500 font-mono-num">
            {formatUsd(buyUsd && q ? buyUsd * buyHuman : null)}
          </div>
        </div>

        {/* Routes */}
        {quotes.length > 0 && (
          <div className="mx-2 mt-3 space-y-2">
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span>{t.route}</span>
              <div className="flex gap-1 p-0.5 bg-white/[0.04] rounded-lg">
                {(['price', 'speed'] as const).map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => setSortBy(s)}
                    className={`px-2 py-1 rounded-md cursor-pointer ${sortBy === s ? 'bg-emerald-500/20 text-emerald-300' : 'hover:text-white'}`}
                  >
                    {s === 'price' ? t.sortPrice : t.sortSpeed}
                  </button>
                ))}
              </div>
            </div>
            {quotes.map((x, i) => (
              <button
                key={x.quoteId || i}
                type="button"
                onClick={() => setSelected(i)}
                className={`w-full p-3 rounded-2xl border text-start cursor-pointer transition-colors ${
                  i === selected ? 'border-emerald-500/50 bg-emerald-500/[0.06]' : 'border-slate-800 bg-white/[0.02] hover:border-slate-700'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span dir="ltr" className="font-mono-num font-semibold text-white truncate">
                    {formatAmount(human(x.buyAmount, buyAsset.decimals))} {buyAsset.symbol}
                  </span>
                  <span className="flex items-center gap-1 shrink-0">
                    {i === bestIdx && <span className="px-1.5 py-0.5 rounded-md text-[10px] font-semibold bg-emerald-500/15 text-emerald-300">{t.best}</span>}
                    {i === fastestIdx && quotes.length > 1 && (
                      <span className="px-1.5 py-0.5 rounded-md text-[10px] font-semibold bg-sky-500/15 text-sky-300">{t.fastest}</span>
                    )}
                  </span>
                </div>
                <div className="mt-1 flex items-center justify-between gap-2 text-xs text-slate-400">
                  <span dir="ltr" className="truncate">
                    {t.bridge}: {x.bridges.join(' + ') || '—'}
                  </span>
                  <span className="flex items-center gap-1 shrink-0">
                    <Clock className="w-3.5 h-3.5" />
                    <span dir="ltr">{eta(x.estimatedTimeSeconds)}</span>
                  </span>
                </div>
              </button>
            ))}
            {q && (
              <div className="pt-1 pb-2 px-1 space-y-2 text-sm">
                <Row label={t.minReceived} value={`${formatAmount(human(q.minBuyAmount, buyAsset.decimals))} ${buyAsset.symbol}`} />
                <Row label={t.slippage} value={`${slippage}%`} />
                {gasNative > 0 && <Row label={t.networkFee} value={`≈ ${formatAmount(gasNative)} ${nativeSym}`} />}
                {q.providerFee && sameAddress(q.providerFee.token, sellAsset.address) && q.providerFee.amount !== '0' && (
                  <Row label={t.bridgeFee} value={`${formatAmount(human(q.providerFee.amount, sellAsset.decimals))} ${sellAsset.symbol}`} />
                )}
                <Row label={t.eta} value={eta(q.estimatedTimeSeconds)} />
                <Row
                  label={t.route}
                  value={`${chainMeta(fromChain).short} ${sellAsset.symbol} → ${q.bridges.join(' + ') || '—'} → ${chainMeta(toChain).short} ${buyAsset.symbol}`}
                />
              </div>
            )}
          </div>
        )}

        {error && !loading && (amountNum > 0 || fromChain === toChain) && (
          <div className="mx-2 mt-2 px-3 py-2.5 rounded-xl bg-amber-500/10 border border-amber-500/20 text-sm text-amber-200">{error}</div>
        )}

        <button
          type="button"
          onClick={execute}
          disabled={disabled}
          className={`mt-2 w-full py-4 rounded-[22px] text-base font-semibold transition-all cursor-pointer disabled:cursor-not-allowed ${
            disabled
              ? 'bg-white/[0.05] text-slate-500'
              : 'bg-gradient-to-r from-emerald-500 to-teal-500 text-white hover:brightness-110 shadow-lg shadow-emerald-500/20'
          }`}
        >
          <span className="inline-flex items-center gap-2">
            {executing ? <RefreshCw className="w-4 h-4 animate-spin" /> : !evmAddress && <Wallet className="w-[18px] h-[18px]" />}
            {cta}
          </span>
        </button>
      </div>

      {execError && (
        <div className="mt-3 px-4 py-3 rounded-2xl bg-rose-500/10 border border-rose-500/20 text-sm text-rose-200 break-words">{execError}</div>
      )}
      {execMsg && (
        <div className="mt-3 px-4 py-3 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 text-sm text-emerald-200">{execMsg}</div>
      )}

      {history.length > 0 && (
        <div className="mt-5 p-3 bg-[#0d1424]/80 border border-slate-800 rounded-2xl">
          <div className="flex items-center justify-between mb-2 px-1">
            <span className="text-sm font-semibold text-white">{t.history}</span>
            <button
              type="button"
              onClick={() => setHistory((l) => l.filter((h) => !TERMINAL.has(h.status) && Date.now() - h.createdAt < 24 * 3600_000))}
              className="text-xs text-slate-500 hover:text-slate-300 cursor-pointer"
            >
              {t.clear}
            </button>
          </div>
          <div className="space-y-1.5">
            {history.slice(0, 8).map((h) => {
              const done = h.status === 'bridge_filled';
              const bad = h.status === 'origin_tx_reverted';
              const originUrl = explorerTx(h.originChain, h.originTxHash);
              const destUrl = h.destTxHash ? explorerTx(h.destinationChain, h.destTxHash) : '';
              return (
                <div key={h.id} className="px-2.5 py-2 rounded-xl bg-white/[0.02] text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span dir="ltr" className="text-slate-200 font-mono-num truncate">
                      {h.sellAmount} {h.sellSymbol} ({chainMeta(h.originChain).short}) → {formatAmount(human(h.buyAmount, h.buyDecimals))} {h.buySymbol} (
                      {chainMeta(h.destinationChain).short})
                    </span>
                    <span
                      className={`flex items-center gap-1 shrink-0 ${done ? 'text-emerald-300' : bad ? 'text-rose-300' : h.status === 'bridge_failed' ? 'text-amber-300' : 'text-sky-300'}`}
                    >
                      {done ? <CheckCircle2 className="w-3.5 h-3.5" /> : bad ? <XCircle className="w-3.5 h-3.5" /> : <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                      {t.st[h.status] || h.status}
                    </span>
                  </div>
                  <div className="mt-1 flex items-center gap-3 text-slate-500">
                    <span dir="ltr">{h.bridge}</span>
                    {originUrl && (
                      <a href={originUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 hover:text-slate-300">
                        {chainMeta(h.originChain).short} <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                    {destUrl && (
                      <a href={destUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 hover:text-slate-300">
                        {chainMeta(h.destinationChain).short} <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                  </div>
                  {h.failure && <div className="mt-1 text-amber-300/80 break-words">{h.failure}</div>}
                </div>
              );
            })}
          </div>
        </div>
      )}

      <p className="mt-6 text-center text-xs text-slate-500">{t.footer}</p>

      <TokenPickerModal
        open={picker !== null}
        onClose={() => setPicker(null)}
        chain="EVM"
        chainId={pickerChain}
        rows={pickerRows}
        selectedAddress={picker === 'sell' ? sellAsset.address : buyAsset.address}
        onSelect={onPick}
      />
    </>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-slate-400">{label}</span>
      <span dir="ltr" className="font-mono-num text-end truncate text-slate-200">
        {value}
      </span>
    </div>
  );
}
