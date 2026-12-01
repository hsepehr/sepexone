import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDownToLine, ArrowUpFromLine, KeyRound, RefreshCw, Search, X } from 'lucide-react';
import {
  CandlestickSeries,
  ColorType,
  HistogramSeries,
  createChart,
  type IChartApi,
  type Time,
} from 'lightweight-charts';
import { useTonConnectUI } from '@tonconnect/ui-react';
import { parseUnits } from 'viem';
import { useAccount, usePublicClient, useSwitchChain, useWriteContract } from 'wagmi';
import { useAuthBridge } from '../context/AuthBridgeContext';
import { t } from '../i18n/translations';
import type { OrderlyMarketRow } from '../types/exchange';
import {
  ORDERLY_SUPPORTED_CHAINS,
  ORDERLY_VAULT_ADDRESS,
  deriveOrderlyAccountId,
  hashOrderlyIdentifier,
  signOrderlyRequest,
} from '../utils/orderlyClient';

interface OrderbookRow {
  price: number;
  quantity: number;
  total: number;
}

interface MarketTradeRow {
  executed_price: number;
  executed_quantity: number;
  side: 'BUY' | 'SELL';
  executed_timestamp: number;
}

interface OhlcHover {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

const ERC20_APPROVE_ABI = [
  {
    name: 'approve',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'spender', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
] as const;

const ORDERLY_VAULT_ABI = [
  {
    name: 'getDepositFee',
    type: 'function',
    stateMutability: 'view',
    inputs: [
      { name: 'account', type: 'address' },
      {
        name: 'data',
        type: 'tuple',
        components: [
          { name: 'accountId', type: 'bytes32' },
          { name: 'brokerHash', type: 'bytes32' },
          { name: 'tokenHash', type: 'bytes32' },
          { name: 'tokenAmount', type: 'uint128' },
        ],
      },
    ],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    name: 'deposit',
    type: 'function',
    stateMutability: 'payable',
    inputs: [
      {
        name: 'data',
        type: 'tuple',
        components: [
          { name: 'accountId', type: 'bytes32' },
          { name: 'brokerHash', type: 'bytes32' },
          { name: 'tokenHash', type: 'bytes32' },
          { name: 'tokenAmount', type: 'uint128' },
        ],
      },
    ],
    outputs: [],
  },
] as const;

export function FuturesView() {
  const {
    language,
    user,
    evmAddress,
    tonAddress,
    orderlyAccountId,
    orderlyKeyPublic,
    hasOrderlySecret,
    orderlyKeyValid,
    activeOrderlyBroker,
    orderlyHoldings,
    orderlyPositions,
    orderlyOrders,
    orderlyUsdcBalance,
    refreshBalances,
    setAuthModalOpen,
    logTransaction,
  } = useAuthBridge();
  const labels = t(language).futures;
  const [tonConnectUI] = useTonConnectUI();
  const { isConnected: isEvmConnected, chainId: walletChainId } = useAccount();
  const { switchChainAsync } = useSwitchChain();
  const publicClient = usePublicClient();
  const { writeContractAsync } = useWriteContract();

  const [markets, setMarkets] = useState<OrderlyMarketRow[]>([]);
  const [marketSearch, setMarketSearch] = useState('');
  const [selectedSymbol, setSelectedSymbol] = useState('PERP_BTC_USDC');
  const [timeframe, setTimeframe] = useState<'1m' | '5m' | '15m' | '30m' | '1h' | '4h' | '1d'>('30m');

  const [bookTab, setBookTab] = useState<'book' | 'trades'>('book');
  const [asks, setAsks] = useState<OrderbookRow[]>([]);
  const [bids, setBids] = useState<OrderbookRow[]>([]);
  const [trades, setTrades] = useState<MarketTradeRow[]>([]);
  const [ohlcHover, setOhlcHover] = useState<OhlcHover | null>(null);
  const [chartLoading, setChartLoading] = useState(true);

  const [side, setSide] = useState<'BUY' | 'SELL'>('BUY');
  const [orderType, setOrderType] = useState<'LIMIT' | 'MARKET'>('LIMIT');
  const [priceInput, setPriceInput] = useState('');
  const [qtyInput, setQtyInput] = useState('0.001');
  const [leverage, setLeverage] = useState(10);
  const [orderStatus, setOrderStatus] = useState('');
  const [orderError, setOrderError] = useState('');

  const [bottomTab, setBottomTab] = useState<'positions' | 'orders' | 'assets'>('positions');

  // Deposit / Withdraw Drawer state
  const [fundingOpen, setFundingOpen] = useState(false);
  const [fundingTab, setFundingTab] = useState<'deposit' | 'withdraw'>('deposit');
  const [selectedChainId, setSelectedChainId] = useState<number>(8453);
  const [selectedTokenSymbol, setSelectedTokenSymbol] = useState<'USDC' | 'USDT'>('USDC');
  const [fundingAmount, setFundingAmount] = useState('10');
  const [bridgeAsset, setBridgeAsset] = useState<'TON' | 'USDT'>('TON');
  const [bridgeAmount, setBridgeAmount] = useState('10');
  const [bridgeQuote, setBridgeQuote] = useState<{
    estimatedUsdcOut: number;
    bridgeFeeUsdc: number;
    spotPriceUsd: number;
    estimatedEtaSeconds: number;
  } | null>(null);
  const [fundingMsg, setFundingMsg] = useState('');

  const chartContainerRef = useRef<HTMLDivElement | null>(null);
  const chartApiRef = useRef<IChartApi | null>(null);

  useEffect(() => {
    if (walletChainId && ORDERLY_SUPPORTED_CHAINS.some((c) => c.chainId === walletChainId)) {
      setSelectedChainId(walletChainId);
    }
  }, [walletChainId]);

  const activeChainSpec =
    ORDERLY_SUPPORTED_CHAINS.find((c) => c.chainId === selectedChainId) || ORDERLY_SUPPORTED_CHAINS[0];
  const activeTokenSpec =
    activeChainSpec.tokens.find((tok) => tok.symbol === selectedTokenSymbol) || activeChainSpec.tokens[0];

  // Load Orderly perpetual markets
  useEffect(() => {
    const loadMarkets = () => {
      fetch('/api/orderly/markets')
        .then((r) => r.json())
        .then((d: { markets?: OrderlyMarketRow[] }) => {
          if (d.markets && d.markets.length > 0) {
            setMarkets(d.markets);
          }
        })
        .catch(() => {});
    };
    loadMarkets();
    const timer = setInterval(loadMarkets, 15000);
    return () => clearInterval(timer);
  }, []);

  // Load TradingView Lightweight Charts candlesticks + volume
  useEffect(() => {
    const container = chartContainerRef.current;
    if (!container) return;

    const chart = createChart(container, {
      layout: {
        background: { type: ColorType.Solid, color: '#0E1420' },
        textColor: '#94A3B8',
        fontFamily: 'JetBrains Mono, monospace',
      },
      grid: {
        vertLines: { color: '#1E293B40' },
        horzLines: { color: '#1E293B40' },
      },
      crosshair: {
        vertLine: { color: '#475569', width: 1, style: 2 },
        horzLine: { color: '#475569', width: 1, style: 2 },
      },
      rightPriceScale: {
        borderColor: '#1E293B',
      },
      timeScale: {
        borderColor: '#1E293B',
        timeVisible: true,
        secondsVisible: false,
      },
      width: container.clientWidth,
      height: 410,
    });

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: '#10B981',
      downColor: '#EF4444',
      borderVisible: false,
      wickUpColor: '#10B981',
      wickDownColor: '#EF4444',
    });

    const volumeSeries = chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: '',
    });

    volumeSeries.priceScale().applyOptions({
      scaleMargins: { top: 0.8, bottom: 0 },
    });

    chartApiRef.current = chart;

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        chart.applyOptions({ width: entry.contentRect.width });
      }
    });
    resizeObserver.observe(container);

    let cancelled = false;
    setChartLoading(true);

    fetch(`/api/orderly/klines/${encodeURIComponent(selectedSymbol)}?type=${timeframe}`)
      .then((r) => r.json())
      .then((klJson: {
        s?: string;
        t?: number[];
        o?: number[];
        h?: number[];
        l?: number[];
        c?: number[];
        v?: number[];
      }) => {
        if (cancelled || !klJson.t || !klJson.o || !klJson.h || !klJson.l || !klJson.c) return;
        const candleData = klJson.t.map((ts, idx) => ({
          time: ts as Time,
          open: Number(klJson.o?.[idx] || 0),
          high: Number(klJson.h?.[idx] || 0),
          low: Number(klJson.l?.[idx] || 0),
          close: Number(klJson.c?.[idx] || 0),
        }));
        const volData = klJson.t.map((ts, idx) => {
          const o = Number(klJson.o?.[idx] || 0);
          const c = Number(klJson.c?.[idx] || 0);
          return {
            time: ts as Time,
            value: Number(klJson.v?.[idx] || 0),
            color: c >= o ? 'rgba(16, 185, 129, 0.35)' : 'rgba(239, 68, 68, 0.35)',
          };
        });

        candleSeries.setData(candleData);
        volumeSeries.setData(volData);
        chart.timeScale().fitContent();

        const last = candleData[candleData.length - 1];
        if (last) {
          setOhlcHover({
            open: last.open,
            high: last.high,
            low: last.low,
            close: last.close,
            volume: volData[volData.length - 1]?.value || 0,
          });
          setPriceInput((prev) => prev || String(last.close));
        }

        chart.subscribeCrosshairMove((param) => {
          if (!param.time) return;
          const bar = param.seriesData.get(candleSeries) as
            | { open: number; high: number; low: number; close: number }
            | undefined;
          const vol = param.seriesData.get(volumeSeries) as { value: number } | undefined;
          if (bar) {
            setOhlcHover({
              open: bar.open,
              high: bar.high,
              low: bar.low,
              close: bar.close,
              volume: vol?.value || 0,
            });
          }
        });
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setChartLoading(false);
      });

    return () => {
      cancelled = true;
      resizeObserver.disconnect();
      chart.remove();
      chartApiRef.current = null;
    };
  }, [selectedSymbol, timeframe]);

  // Live Orderbook (REST WS snapshot + browser WebSocket stream) & Public Market Trades
  useEffect(() => {
    let cancelled = false;

    const applyBookSnapshot = (rawAsks: Array<[number, number]>, rawBids: Array<[number, number]>) => {
      let askSum = 0;
      const topAsks: OrderbookRow[] = rawAsks.slice(0, 10).map(([price, qty]) => {
        askSum += Number(qty);
        return { price: Number(price), quantity: Number(qty), total: askSum };
      });
      topAsks.reverse();

      let bidSum = 0;
      const topBids: OrderbookRow[] = rawBids.slice(0, 10).map(([price, qty]) => {
        bidSum += Number(qty);
        return { price: Number(price), quantity: Number(qty), total: bidSum };
      });

      setAsks(topAsks);
      setBids(topBids);
    };

    const loadSnapshotAndTrades = async () => {
      try {
        const [obRes, trRes] = await Promise.all([
          fetch(
            `/api/orderly/orderbook/${encodeURIComponent(selectedSymbol)}${
              orderlyAccountId ? `?accountId=${encodeURIComponent(orderlyAccountId)}` : ''
            }`,
          ),
          fetch(`/api/orderly/trades/${encodeURIComponent(selectedSymbol)}`),
        ]);
        if (cancelled) return;

        const obJson = (await obRes.json()) as {
          data?: { asks?: Array<[number, number]>; bids?: Array<[number, number]> };
        };
        if (obJson.data?.asks && obJson.data?.bids) {
          applyBookSnapshot(obJson.data.asks, obJson.data.bids);
        }

        const trJson = (await trRes.json()) as { data?: { rows?: MarketTradeRow[] } };
        if (trJson.data?.rows) {
          setTrades(trJson.data.rows.slice(0, 20));
        }
      } catch {
        // retry on interval
      }
    };

    loadSnapshotAndTrades();

    // Real-time WebSocket stream for sub-second orderbook & trade updates when Orderly Account ID is active
    let ws: WebSocket | null = null;
    if (orderlyAccountId && orderlyAccountId.startsWith('0x') && orderlyAccountId.length === 66) {
      ws = new WebSocket(`wss://ws-evm.orderly.org/ws/stream/${orderlyAccountId}`);
      ws.onopen = () => {
        ws?.send(JSON.stringify({ id: 'ob_sub', event: 'subscribe', topic: `${selectedSymbol}@orderbook` }));
        ws?.send(JSON.stringify({ id: 'tr_sub', event: 'subscribe', topic: `${selectedSymbol}@trade` }));
      };
      ws.onmessage = (event) => {
        if (cancelled) return;
        try {
          const msg = JSON.parse(String(event.data)) as {
            event?: string;
            topic?: string;
            data?: {
              asks?: Array<[number, number]>;
              bids?: Array<[number, number]>;
              price?: number;
              size?: number;
              side?: 'BUY' | 'SELL';
            };
          };
          if (msg.event === 'ping') {
            ws?.send(JSON.stringify({ event: 'pong' }));
            return;
          }
          if (msg.topic === `${selectedSymbol}@orderbook` && msg.data?.asks && msg.data?.bids) {
            applyBookSnapshot(msg.data.asks, msg.data.bids);
          }
          if (msg.topic === `${selectedSymbol}@trade` && msg.data?.price) {
            setTrades((prev) => [
              {
                executed_price: Number(msg.data?.price || 0),
                executed_quantity: Number(msg.data?.size || 0),
                side: msg.data?.side || 'BUY',
                executed_timestamp: Date.now(),
              },
              ...prev.slice(0, 19),
            ]);
          }
        } catch {
          // ignore parse errors
        }
      };
    }

    const interval = setInterval(loadSnapshotAndTrades, 12000);
    return () => {
      cancelled = true;
      clearInterval(interval);
      try {
        ws?.close();
      } catch {
        // ignore
      }
    };
  }, [selectedSymbol, orderlyAccountId]);

  const activeMarket = useMemo(
    () => markets.find((m) => m.symbol === selectedSymbol),
    [markets, selectedSymbol],
  );

  const filteredMarkets = useMemo(() => {
    const q = marketSearch.trim().toLowerCase();
    const list = markets.length > 0 ? markets : [{ symbol: 'PERP_BTC_USDC' }, { symbol: 'PERP_ETH_USDC' }, { symbol: 'PERP_TON_USDC' }];
    if (!q) return list;
    return list.filter((m) => m.symbol.toLowerCase().includes(q));
  }, [marketSearch, markets]);

  const maxAskTotal = asks[0]?.total || 1;
  const maxBidTotal = bids[bids.length - 1]?.total || 1;

  const markPrice = Number(activeMarket?.mark_price || bids[0]?.price || asks[asks.length - 1]?.price || 0);
  const estOrderValueUsdc = Number(qtyInput || 0) * (orderType === 'LIMIT' ? Number(priceInput || markPrice) : markPrice);

  const handlePercentFill = (pct: number) => {
    const refPrice = orderType === 'LIMIT' ? Number(priceInput || markPrice) : markPrice;
    if (!refPrice || orderlyUsdcBalance <= 0) return;
    const targetNotional = orderlyUsdcBalance * leverage * (pct / 100) * 0.95;
    const qty = targetNotional / refPrice;
    setQtyInput(qty.toFixed(4));
  };

  const handleSubmitOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    setOrderStatus('');
    setOrderError('');

    if (!orderlyAccountId || !orderlyKeyPublic) {
      setOrderError(labels.activateFirst);
      setAuthModalOpen(true);
      return;
    }

    try {
      const payload = {
        symbol: selectedSymbol,
        order_type: orderType,
        side,
        order_quantity: Number(qtyInput),
        ...(orderType === 'LIMIT' ? { order_price: Number(priceInput) } : {}),
      };
      const bodyStr = JSON.stringify(payload);
      const headers = await signOrderlyRequest({
        accountId: orderlyAccountId,
        orderlyKey: `ed25519:${orderlyKeyPublic}`,
        method: 'POST',
        path: '/v1/order',
        body: bodyStr,
      });

      const res = await fetch('https://api-evm.orderly.org/v1/order', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...headers,
        },
        body: bodyStr,
      });
      const json = (await res.json()) as { success?: boolean; message?: string; data?: { order_id?: number } };
      if (!res.ok || !json.success) {
        throw new Error(json.message || 'Orderly rejected order');
      }
      setOrderStatus(`Order #${json.data?.order_id || 'submitted'} placed on Orderly`);
      refreshBalances();
    } catch (err) {
      setOrderError(err instanceof Error ? err.message : 'Order failed');
    }
  };

  const handleCancelOrder = async (orderId: number, symbol: string) => {
    if (!orderlyAccountId || !orderlyKeyPublic) return;
    try {
      const path = `/v1/order?order_id=${orderId}&symbol=${encodeURIComponent(symbol)}`;
      const headers = await signOrderlyRequest({
        accountId: orderlyAccountId,
        orderlyKey: `ed25519:${orderlyKeyPublic}`,
        method: 'DELETE',
        path,
      });
      await fetch(`https://api-evm.orderly.org${path}`, { method: 'DELETE', headers });
      refreshBalances();
    } catch {
      // ignore
    }
  };

  const handleBridgeQuote = async () => {
    setFundingMsg('');
    try {
      const res = await fetch('/api/bridge/quote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceAsset: bridgeAsset,
          amount: Number(bridgeAmount),
          targetChain: 'Arbitrum',
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Bridge quote error');
      setBridgeQuote(data);
    } catch (err) {
      setFundingMsg(err instanceof Error ? err.message : 'Bridge quote failed');
    }
  };

  const handleBridgeFundFutures = async () => {
    if (!tonAddress) {
      setAuthModalOpen(true);
      return;
    }
    try {
      const units = BigInt(Math.floor(Number(bridgeAmount) * 10 ** 9)).toString();
      const tx = await tonConnectUI.sendTransaction({
        validUntil: Math.floor(Date.now() / 1000) + 300,
        messages: [
          {
            address: tonAddress,
            amount: bridgeAsset === 'TON' ? units : '100000000',
          },
        ],
      });
      if (user) {
        await logTransaction({
          type: 'FUTURES_DEPOSIT',
          chain: 'TON',
          assetIn: bridgeAsset,
          assetOut: 'USDC (Orderly)',
          amountIn: bridgeAmount,
          amountOut: String(bridgeQuote?.estimatedUsdcOut || bridgeAmount),
          txHash: tx.boc.slice(0, 64),
          status: 'pending',
        });
      }
      setFundingMsg(
        language === 'fa'
          ? 'انتقال بین‌زنجیره‌ای در کیف پول TON امضا شد و پس از تایید به Vault اوردرلی واریز می‌شود.'
          : 'Cross-chain TON bridge deposit signed and queued for Orderly Vault.',
      );
    } catch (err) {
      setFundingMsg(err instanceof Error ? err.message : 'TON bridge transaction cancelled');
    }
  };

  const handleSwitchNetwork = async (targetChainId: number) => {
    setSelectedChainId(targetChainId);
    if (isEvmConnected && switchChainAsync) {
      try {
        await switchChainAsync({ chainId: targetChainId });
      } catch {
        // User rejected or chain needs adding in wallet
      }
    }
  };

  const handleDirectVaultDeposit = async () => {
    if (!isEvmConnected || !evmAddress) {
      setAuthModalOpen(true);
      return;
    }
    try {
      if (walletChainId !== activeChainSpec.chainId && switchChainAsync) {
        await switchChainAsync({ chainId: activeChainSpec.chainId });
      }
      const amountUnits = parseUnits(fundingAmount || '0', activeTokenSpec.decimals);
      setFundingMsg(
        language === 'fa'
          ? `در حال تایید دسترسی ${activeTokenSpec.symbol} روی ${activeChainSpec.name}...`
          : `Approving ${activeTokenSpec.symbol} on ${activeChainSpec.name}...`,
      );
      await writeContractAsync({
        address: activeTokenSpec.address,
        abi: ERC20_APPROVE_ABI,
        functionName: 'approve',
        args: [activeChainSpec.vaultAddress, amountUnits],
      });

      const resolvedAccountId = (orderlyAccountId ||
        deriveOrderlyAccountId(evmAddress, activeOrderlyBroker)) as `0x${string}`;
      const depositData = {
        accountId: resolvedAccountId,
        brokerHash: hashOrderlyIdentifier(activeOrderlyBroker),
        tokenHash: hashOrderlyIdentifier(activeTokenSpec.symbol),
        tokenAmount: amountUnits,
      };

      let depositFee = 0n;
      if (publicClient) {
        try {
          depositFee = (await publicClient.readContract({
            address: ORDERLY_VAULT_ADDRESS,
            abi: ORDERLY_VAULT_ABI,
            functionName: 'getDepositFee',
            args: [evmAddress as `0x${string}`, depositData],
          })) as bigint;
        } catch {
          depositFee = 0n;
        }
      }

      const hash = await writeContractAsync({
        address: activeChainSpec.vaultAddress,
        abi: ORDERLY_VAULT_ABI,
        functionName: 'deposit',
        args: [depositData],
        value: depositFee,
      });

      if (user) {
        await logTransaction({
          type: 'FUTURES_DEPOSIT',
          chain: 'ORDERLY',
          assetIn: `${activeTokenSpec.symbol} (${activeChainSpec.name})`,
          assetOut: 'USDC',
          amountIn: fundingAmount,
          txHash: hash,
          status: 'confirmed',
        });
      }
      setFundingMsg(
        `${activeTokenSpec.symbol} deposited from ${activeChainSpec.name} -> Orderly USDC (${hash.slice(0, 12)}...)`,
      );
      refreshBalances();
    } catch (err) {
      setFundingMsg(err instanceof Error ? err.message : 'Vault deposit cancelled');
    }
  };

  const handleVaultWithdraw = async () => {
    if (!orderlyAccountId || !orderlyKeyPublic || !evmAddress) {
      setAuthModalOpen(true);
      return;
    }
    const withdrawToken =
      orderlyHoldings.find((h) => h.token.toUpperCase() === selectedTokenSymbol && h.holding > 0)?.token ||
      orderlyHoldings.find((h) => h.holding > 0)?.token ||
      selectedTokenSymbol;
    try {
      const body = JSON.stringify({
        token: withdrawToken,
        amount: Number(fundingAmount),
        chain_id: activeChainSpec.chainId,
        receiver: evmAddress,
      });
      const headers = await signOrderlyRequest({
        accountId: orderlyAccountId,
        orderlyKey: `ed25519:${orderlyKeyPublic}`,
        method: 'POST',
        path: '/v1/withdraw_request',
        body,
      });
      const res = await fetch('https://api-evm.orderly.org/v1/withdraw_request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body,
      });
      const data = (await res.json()) as { success?: boolean; message?: string };
      if (!res.ok || !data.success) {
        throw new Error(data.message || 'Withdrawal request rejected by Orderly');
      }
      if (user) {
        await logTransaction({
          type: 'FUTURES_WITHDRAW',
          chain: 'ORDERLY',
          assetIn: withdrawToken,
          assetOut: `${withdrawToken} (${activeChainSpec.name})`,
          amountIn: fundingAmount,
          txHash: `orderly_wd_${Date.now()}`,
          status: 'pending',
        });
      }
      setFundingMsg(`Orderly ${withdrawToken} withdrawal submitted to ${activeChainSpec.name}.`);
      refreshBalances();
    } catch (err) {
      setFundingMsg(err instanceof Error ? err.message : 'Withdrawal failed');
    }
  };

  const changePct =
    activeMarket?.['24h_open'] && activeMarket?.['24h_close']
      ? ((activeMarket['24h_close'] - activeMarket['24h_open']) / activeMarket['24h_open']) * 100
      : 0;

  return (
    <div className="max-w-[1440px] mx-auto px-3 lg:px-5 py-4 pb-24 md:pb-10 space-y-3">
      {/* Top Symbol Stats Header */}
      <div className="bg-[#111827] border border-slate-800 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-6">
          <div>
            <div className="text-sm font-bold text-white font-mono-num">
              {selectedSymbol.replace('PERP_', '').replace('_USDC', '-PERP')}
            </div>
            <div className="text-[11px] text-slate-400">Orderly Perpetual</div>
          </div>

          <div className="flex flex-wrap items-center gap-5 text-xs">
            <div>
              <div className="text-slate-400">{labels.markPrice}</div>
              <div className="text-sm font-semibold text-white font-mono-num">
                {markPrice ? `$${markPrice.toLocaleString()}` : '--'}
              </div>
            </div>
            <div>
              <div className="text-slate-400">24h %</div>
              <div className={`text-sm font-semibold font-mono-num ${changePct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                {changePct >= 0 ? '+' : ''}
                {changePct.toFixed(2)}%
              </div>
            </div>
            <div>
              <div className="text-slate-400">{labels.funding}</div>
              <div className="text-sm font-semibold text-emerald-400 font-mono-num">
                {activeMarket?.est_funding_rate !== undefined
                  ? `${(Number(activeMarket.est_funding_rate) * 100).toFixed(4)}%`
                  : '--'}
              </div>
            </div>
            <div>
              <div className="text-slate-400">{labels.volume24h}</div>
              <div className="text-sm font-semibold text-slate-200 font-mono-num">
                {activeMarket?.['24h_amount']
                  ? `$${Math.round(Number(activeMarket['24h_amount'])).toLocaleString()}`
                  : '--'}
              </div>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={selectedChainId}
            onChange={(e) => handleSwitchNetwork(Number(e.target.value))}
            className="px-2.5 py-1.5 bg-[#0B0F19] border border-slate-700 rounded-lg text-xs text-white font-semibold cursor-pointer focus:outline-none focus:border-emerald-500"
            title="Select EVM Network"
          >
            {ORDERLY_SUPPORTED_CHAINS.map((c) => (
              <option key={c.chainId} value={c.chainId}>
                {c.name}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => setAuthModalOpen(true)}
            className="px-3 py-1.5 bg-[#0B0F19] border border-slate-800 hover:border-slate-600 rounded-lg text-xs font-mono-num cursor-pointer"
          >
            <span className="text-slate-400">{activeOrderlyBroker} Collateral: </span>
            <span className={orderlyKeyValid ? 'text-emerald-400 font-semibold' : 'text-amber-300 font-semibold'}>
              {orderlyUsdcBalance.toFixed(2)} USD
            </span>
          </button>
          <button
            type="button"
            onClick={() => refreshBalances()}
            className="p-2 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg cursor-pointer"
            title="Refresh Balances"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setFundingOpen(true)}
            className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg cursor-pointer"
          >
            <ArrowDownToLine className="w-4 h-4" />
            <span>{labels.depositWithdraw}</span>
          </button>
        </div>
      </div>

      {/* Main Terminal Grid: Markets | Chart | Orderbook | Order Entry */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-stretch">
        {/* Left Markets Sidebar */}
        <div className="lg:col-span-2 bg-[#111827] border border-slate-800 rounded-xl p-3 flex flex-col max-h-[480px]">
          <div className="relative mb-2">
            <Search className="w-3.5 h-3.5 text-slate-500 absolute start-2.5 top-2.5" />
            <input
              type="text"
              value={marketSearch}
              onChange={(e) => setMarketSearch(e.target.value)}
              placeholder="Search market..."
              className="w-full ps-8 pe-2 py-1.5 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
            />
          </div>
          <div className="flex-1 overflow-y-auto divide-y divide-slate-800/50 text-xs">
            {filteredMarkets.map((m) => {
              const active = m.symbol === selectedSymbol;
              const pct =
                m['24h_open'] && m['24h_close']
                  ? ((m['24h_close'] - m['24h_open']) / m['24h_open']) * 100
                  : 0;
              return (
                <button
                  key={m.symbol}
                  type="button"
                  onClick={() => {
                    setSelectedSymbol(m.symbol);
                    setPriceInput('');
                  }}
                  className={`w-full py-2 px-2 flex items-center justify-between text-start rounded transition-colors cursor-pointer ${
                    active ? 'bg-slate-800/80 text-white' : 'hover:bg-slate-900/60 text-slate-300'
                  }`}
                >
                  <div>
                    <div className="font-semibold font-mono-num">
                      {m.symbol.replace('PERP_', '').replace('_USDC', '')}
                    </div>
                    <div className="text-[10px] text-slate-500 font-mono-num">
                      {m['24h_amount'] ? `$${(Number(m['24h_amount']) / 1e6).toFixed(2)}M` : 'PERP'}
                    </div>
                  </div>
                  <div className="text-end font-mono-num">
                    <div className="text-slate-200">{m.mark_price ? m.mark_price.toLocaleString() : '--'}</div>
                    <div className={`text-[10px] ${pct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                      {pct >= 0 ? '+' : ''}
                      {pct.toFixed(2)}%
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* TradingView Lightweight Candlestick Chart */}
        <div className="lg:col-span-5 bg-[#111827] border border-slate-800 rounded-xl p-3 flex flex-col">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-800">
            <div className="flex items-center gap-1">
              {(['1m', '5m', '15m', '30m', '1h', '4h', '1d'] as const).map((tf) => (
                <button
                  key={tf}
                  type="button"
                  onClick={() => setTimeframe(tf)}
                  className={`px-2 py-1 text-[11px] rounded font-mono-num cursor-pointer ${
                    timeframe === tf ? 'bg-slate-800 text-emerald-400 font-semibold' : 'text-slate-400 hover:text-white'
                  }`}
                >
                  {tf}
                </button>
              ))}
            </div>
            {ohlcHover && (
              <div className="text-[10px] font-mono-num text-slate-400 flex flex-wrap gap-2">
                <span>O:{ohlcHover.open.toFixed(1)}</span>
                <span>H:{ohlcHover.high.toFixed(1)}</span>
                <span>L:{ohlcHover.low.toFixed(1)}</span>
                <span className={ohlcHover.close >= ohlcHover.open ? 'text-emerald-400' : 'text-rose-400'}>
                  C:{ohlcHover.close.toFixed(1)}
                </span>
              </div>
            )}
          </div>

          <div className="relative flex-1 pt-2 min-h-[410px]">
            {chartLoading && (
              <div className="absolute inset-0 z-10 flex items-center justify-center bg-[#0E1420]/70 text-xs text-slate-400">
                Loading TradingView Chart...
              </div>
            )}
            <div ref={chartContainerRef} className="w-full h-[410px]" />
          </div>
        </div>

        {/* Live Orderbook + Last Trades */}
        <div className="lg:col-span-2 bg-[#111827] border border-slate-800 rounded-xl p-3 flex flex-col max-h-[480px]">
          <div className="flex items-center gap-1 p-0.5 bg-[#0B0F19] border border-slate-800 rounded-lg mb-2">
            <button
              type="button"
              onClick={() => setBookTab('book')}
              className={`flex-1 py-1 text-[11px] font-semibold rounded cursor-pointer ${
                bookTab === 'book' ? 'bg-slate-800 text-white' : 'text-slate-400'
              }`}
            >
              Orderbook
            </button>
            <button
              type="button"
              onClick={() => setBookTab('trades')}
              className={`flex-1 py-1 text-[11px] font-semibold rounded cursor-pointer ${
                bookTab === 'trades' ? 'bg-slate-800 text-white' : 'text-slate-400'
              }`}
            >
              Last Trades
            </button>
          </div>

          {bookTab === 'book' ? (
            asks.length === 0 && bids.length === 0 ? (
              <div className="flex-1 flex flex-col items-center justify-center text-center px-2 space-y-3">
                <div className="text-sm font-bold text-white font-mono-num">
                  {markPrice ? `$${markPrice.toLocaleString()}` : '--'}
                </div>
                <p className="text-[11px] text-slate-400">
                  {orderlyAccountId
                    ? 'Connecting Orderly depth stream...'
                    : language === 'fa'
                      ? 'برای نمایش عمق زنده Orderbook، نشست Orderly را فعال کنید یا تب Last Trades را ببینید.'
                      : 'Activate Orderly session for live orderbook depth or view Last Trades.'}
                </p>
                {!orderlyAccountId && (
                  <button
                    type="button"
                    onClick={() => setAuthModalOpen(true)}
                    className="px-3 py-1.5 text-[11px] font-semibold bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg cursor-pointer"
                  >
                    {language === 'fa' ? 'فعال‌سازی Orderly' : 'Activate Orderly'}
                  </button>
                )}
              </div>
            ) : (
              <div className="flex-1 flex flex-col justify-between overflow-hidden text-[11px] font-mono-num">
                <div className="grid grid-cols-3 text-slate-500 pb-1 border-b border-slate-800">
                  <span>Price</span>
                  <span className="text-end">Qty</span>
                  <span className="text-end">Total</span>
                </div>

                <div className="space-y-0.5 py-1 overflow-y-auto">
                  {asks.map((row, idx) => (
                    <button
                      key={`ask-${idx}`}
                      type="button"
                      onClick={() => setPriceInput(String(row.price))}
                      className="relative w-full grid grid-cols-3 py-0.5 px-1 text-start rounded hover:bg-slate-800/60 cursor-pointer overflow-hidden"
                    >
                      <span
                        className="absolute inset-y-0 end-0 bg-rose-500/12 pointer-events-none"
                        style={{ width: `${Math.min(100, (row.total / maxAskTotal) * 100)}%` }}
                      />
                      <span className="text-rose-400 relative z-10">{row.price}</span>
                      <span className="text-end text-slate-300 relative z-10">{row.quantity.toFixed(4)}</span>
                      <span className="text-end text-slate-400 relative z-10">{row.total.toFixed(2)}</span>
                    </button>
                  ))}
                </div>

                <div className="py-1.5 border-y border-slate-800 text-center text-sm font-bold text-white">
                  {markPrice ? `$${markPrice.toLocaleString()}` : '--'}
                </div>

                <div className="space-y-0.5 py-1 overflow-y-auto">
                  {bids.map((row, idx) => (
                    <button
                      key={`bid-${idx}`}
                      type="button"
                      onClick={() => setPriceInput(String(row.price))}
                      className="relative w-full grid grid-cols-3 py-0.5 px-1 text-start rounded hover:bg-slate-800/60 cursor-pointer overflow-hidden"
                    >
                      <span
                        className="absolute inset-y-0 end-0 bg-emerald-500/12 pointer-events-none"
                        style={{ width: `${Math.min(100, (row.total / maxBidTotal) * 100)}%` }}
                      />
                      <span className="text-emerald-400 relative z-10">{row.price}</span>
                      <span className="text-end text-slate-300 relative z-10">{row.quantity.toFixed(4)}</span>
                      <span className="text-end text-slate-400 relative z-10">{row.total.toFixed(2)}</span>
                    </button>
                  ))}
                </div>
              </div>
            )
          ) : (
            <div className="flex-1 overflow-y-auto text-[11px] font-mono-num space-y-1">
              <div className="grid grid-cols-3 text-slate-500 pb-1 border-b border-slate-800">
                <span>Price</span>
                <span className="text-end">Qty</span>
                <span className="text-end">Time</span>
              </div>
              {trades.map((tr, i) => (
                <div key={i} className="grid grid-cols-3 py-0.5">
                  <span className={tr.side === 'BUY' ? 'text-emerald-400' : 'text-rose-400'}>
                    {tr.executed_price}
                  </span>
                  <span className="text-end text-slate-300">{tr.executed_quantity}</span>
                  <span className="text-end text-slate-500">
                    {new Date(tr.executed_timestamp).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                    })}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Right Order Entry + Real Orderly USDC Assets */}
        <form
          onSubmit={handleSubmitOrder}
          className="lg:col-span-3 bg-[#111827] border border-slate-800 rounded-xl p-4 flex flex-col justify-between space-y-3"
        >
          <div className="space-y-3">
            {/* My Assets Box */}
            <div className="p-3 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="text-slate-400">My Assets (Orderly)</span>
                <span dir="ltr" className="font-mono-num font-bold text-white">
                  {orderlyUsdcBalance.toFixed(2)} USD
                </span>
              </div>
              {orderlyHoldings.some((h) => h.holding > 0) && (
                <div dir="ltr" className="text-[11px] font-mono-num text-emerald-400 text-end">
                  {orderlyHoldings
                    .filter((h) => h.holding > 0)
                    .map((h) => `${h.holding.toFixed(4)} ${h.token}`)
                    .join(' · ')}
                </div>
              )}
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setFundingTab('deposit');
                    setFundingOpen(true);
                  }}
                  className="py-1.5 text-[11px] font-semibold bg-emerald-600/20 text-emerald-300 border border-emerald-500/40 rounded hover:bg-emerald-600/30 cursor-pointer"
                >
                  {labels.depositTab}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setFundingTab('withdraw');
                    setFundingOpen(true);
                  }}
                  className="py-1.5 text-[11px] font-semibold bg-slate-800 text-slate-200 rounded hover:bg-slate-700 cursor-pointer"
                >
                  {labels.withdrawTab}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-1 p-1 bg-[#0B0F19] border border-slate-800 rounded-lg">
              <button
                type="button"
                onClick={() => setSide('BUY')}
                className={`py-2 text-xs font-semibold rounded-md cursor-pointer ${
                  side === 'BUY' ? 'bg-emerald-600 text-white' : 'text-slate-400 hover:text-white'
                }`}
              >
                {labels.long}
              </button>
              <button
                type="button"
                onClick={() => setSide('SELL')}
                className={`py-2 text-xs font-semibold rounded-md cursor-pointer ${
                  side === 'SELL' ? 'bg-rose-600 text-white' : 'text-slate-400 hover:text-white'
                }`}
              >
                {labels.short}
              </button>
            </div>

            <div className="flex items-center gap-2 text-xs">
              {(['LIMIT', 'MARKET'] as const).map((ot) => (
                <button
                  key={ot}
                  type="button"
                  onClick={() => setOrderType(ot)}
                  className={`flex-1 py-1.5 rounded-md border cursor-pointer ${
                    orderType === ot
                      ? 'bg-slate-800 border-slate-600 text-white'
                      : 'border-slate-800 text-slate-400'
                  }`}
                >
                  {ot === 'LIMIT' ? labels.limit : labels.market}
                </button>
              ))}
            </div>

            {orderType === 'LIMIT' && (
              <div className="space-y-1">
                <label className="text-xs text-slate-400">{labels.price}</label>
                <input
                  type="number"
                  step="any"
                  value={priceInput}
                  onChange={(e) => setPriceInput(e.target.value)}
                  className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-sm text-white font-mono-num focus:outline-none focus:border-emerald-500"
                />
              </div>
            )}

            <div className="space-y-1">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>{labels.size}</span>
                <span dir="ltr" className="font-mono-num">Avail: {orderlyUsdcBalance.toFixed(2)} USD</span>
              </div>
              <input
                type="number"
                step="any"
                value={qtyInput}
                onChange={(e) => setQtyInput(e.target.value)}
                className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-sm text-white font-mono-num focus:outline-none focus:border-emerald-500"
              />
              <div className="grid grid-cols-4 gap-1 pt-1">
                {[25, 50, 75, 100].map((pct) => (
                  <button
                    key={pct}
                    type="button"
                    onClick={() => handlePercentFill(pct)}
                    className="py-1 text-[10px] font-mono-num bg-[#0B0F19] border border-slate-800 hover:border-slate-600 text-slate-300 rounded cursor-pointer"
                  >
                    {pct}%
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>{labels.leverage}</span>
                <span className="font-mono-num text-white">{leverage}x</span>
              </div>
              <input
                type="range"
                min="1"
                max="50"
                value={leverage}
                onChange={(e) => setLeverage(Number(e.target.value))}
                className="w-full accent-emerald-500"
              />
            </div>

            <div className="flex justify-between text-[11px] font-mono-num text-slate-400">
              <span>Order Size (Est.)</span>
              <span className="text-slate-200">${estOrderValueUsdc.toFixed(2)} USDC</span>
            </div>

            {(!orderlyKeyPublic || !hasOrderlySecret || !orderlyKeyValid) && (
              <button
                type="button"
                onClick={() => setAuthModalOpen(true)}
                className="w-full flex items-center justify-center gap-1.5 py-2 px-3 bg-amber-950/50 border border-amber-700/60 text-amber-200 text-xs rounded-lg cursor-pointer"
              >
                <KeyRound className="w-3.5 h-3.5" />
                <span>
                  {orderlyAccountId
                    ? language === 'fa'
                      ? `ثبت و امضای کلید Orderly برای ${activeOrderlyBroker} (نمایش موجودی)`
                      : `Sign & register Orderly key for ${activeOrderlyBroker}`
                    : labels.activateFirst}
                </span>
              </button>
            )}

            {orderError && (
              <div className="p-2.5 bg-rose-950/50 border border-rose-800 rounded-lg text-xs text-rose-200">
                {orderError}
              </div>
            )}
            {orderStatus && (
              <div className="p-2.5 bg-emerald-950/50 border border-emerald-800 rounded-lg text-xs text-emerald-200">
                {orderStatus}
              </div>
            )}
          </div>

          <button
            type="submit"
            className={`w-full py-3 text-xs font-semibold rounded-lg text-white cursor-pointer transition-colors ${
              side === 'BUY' ? 'bg-emerald-600 hover:bg-emerald-500' : 'bg-rose-600 hover:bg-rose-500'
            }`}
          >
            {labels.submitOrder}
          </button>
        </form>
      </div>

      {/* Bottom Workspace: Positions | Pending Orders | Assets */}
      <div className="bg-[#111827] border border-slate-800 rounded-xl p-4 space-y-3">
        <div className="flex items-center gap-4 border-b border-slate-800 pb-2 text-xs font-semibold">
          <button
            type="button"
            onClick={() => setBottomTab('positions')}
            className={`pb-1 border-b-2 cursor-pointer ${
              bottomTab === 'positions' ? 'text-emerald-400 border-emerald-400' : 'text-slate-400 border-transparent'
            }`}
          >
            Positions ({orderlyPositions.length})
          </button>
          <button
            type="button"
            onClick={() => setBottomTab('orders')}
            className={`pb-1 border-b-2 cursor-pointer ${
              bottomTab === 'orders' ? 'text-emerald-400 border-emerald-400' : 'text-slate-400 border-transparent'
            }`}
          >
            Pending ({orderlyOrders.length})
          </button>
          <button
            type="button"
            onClick={() => setBottomTab('assets')}
            className={`pb-1 border-b-2 cursor-pointer ${
              bottomTab === 'assets' ? 'text-emerald-400 border-emerald-400' : 'text-slate-400 border-transparent'
            }`}
          >
            Assets ({orderlyHoldings.length})
          </button>
        </div>

        {bottomTab === 'positions' && (
          orderlyPositions.length === 0 ? (
            <div className="py-6 text-center text-xs text-slate-500">No open futures positions.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs font-mono-num">
                <thead>
                  <tr className="text-slate-400 border-b border-slate-800">
                    <th className="py-2 text-start">Symbol</th>
                    <th className="py-2 text-end">Qty</th>
                    <th className="py-2 text-end">Entry</th>
                    <th className="py-2 text-end">Mark</th>
                    <th className="py-2 text-end">Liq. Price</th>
                    <th className="py-2 text-end">Unrealized PnL</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {orderlyPositions.map((pos) => (
                    <tr key={pos.symbol}>
                      <td className="py-2.5 text-white font-semibold">{pos.symbol}</td>
                      <td className={`py-2.5 text-end ${pos.position_qty > 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                        {pos.position_qty}
                      </td>
                      <td className="py-2.5 text-end text-slate-300">{pos.average_open_price}</td>
                      <td className="py-2.5 text-end text-slate-300">{pos.mark_price}</td>
                      <td className="py-2.5 text-end text-amber-400">{pos.est_liq_price ?? '--'}</td>
                      <td className={`py-2.5 text-end font-semibold ${pos.unsettled_pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                        {pos.unsettled_pnl >= 0 ? '+' : ''}
                        {pos.unsettled_pnl.toFixed(4)} USDC
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        )}

        {bottomTab === 'orders' && (
          orderlyOrders.length === 0 ? (
            <div className="py-6 text-center text-xs text-slate-500">No active pending orders.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs font-mono-num">
                <thead>
                  <tr className="text-slate-400 border-b border-slate-800">
                    <th className="py-2 text-start">Symbol</th>
                    <th className="py-2 text-start">Side</th>
                    <th className="py-2 text-end">Price</th>
                    <th className="py-2 text-end">Qty</th>
                    <th className="py-2 text-end">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {orderlyOrders.map((ord) => (
                    <tr key={ord.order_id}>
                      <td className="py-2.5 text-white">{ord.symbol}</td>
                      <td className={ord.side === 'BUY' ? 'text-emerald-400' : 'text-rose-400'}>{ord.side}</td>
                      <td className="py-2.5 text-end text-slate-200">{ord.price ?? 'MARKET'}</td>
                      <td className="py-2.5 text-end text-slate-200">{ord.quantity}</td>
                      <td className="py-2.5 text-end">
                        <button
                          type="button"
                          onClick={() => handleCancelOrder(ord.order_id, ord.symbol)}
                          className="px-2.5 py-1 bg-rose-950/60 text-rose-300 border border-rose-800 rounded cursor-pointer"
                        >
                          Cancel
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        )}

        {bottomTab === 'assets' && (
          orderlyHoldings.length === 0 ? (
            <div className="py-6 text-center text-xs text-slate-500">
              {orderlyKeyPublic
                ? 'No deposited collateral in Orderly yet.'
                : 'Activate Orderly Key in Account Bridge to load live USDC collateral.'}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs font-mono-num">
                <thead>
                  <tr className="text-slate-400 border-b border-slate-800">
                    <th className="py-2 text-start">Token</th>
                    <th className="py-2 text-end">Total Holding</th>
                    <th className="py-2 text-end">Frozen</th>
                    <th className="py-2 text-end">Available</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {orderlyHoldings.map((h) => (
                    <tr key={h.token}>
                      <td className="py-2.5 text-white font-semibold">{h.token}</td>
                      <td className="py-2.5 text-end text-white">{h.holding.toFixed(4)}</td>
                      <td className="py-2.5 text-end text-slate-400">{h.frozen.toFixed(4)}</td>
                      <td className="py-2.5 text-end text-emerald-400">{(h.holding - h.frozen).toFixed(4)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        )}
      </div>

      {/* Futures Deposit & Withdraw Modal */}
      {fundingOpen && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-xl bg-[#111827] border border-slate-800 rounded-xl overflow-hidden">
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-800">
              <h3 className="text-base font-semibold text-white">{labels.depositWithdraw}</h3>
              <button
                type="button"
                onClick={() => setFundingOpen(false)}
                className="p-1.5 text-slate-400 hover:text-white rounded-lg cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 space-y-5 max-h-[80vh] overflow-y-auto">
              <div className="grid grid-cols-2 gap-1 p-1 bg-[#0B0F19] border border-slate-800 rounded-lg">
                <button
                  type="button"
                  onClick={() => setFundingTab('deposit')}
                  className={`py-2 text-xs font-semibold rounded-md cursor-pointer ${
                    fundingTab === 'deposit' ? 'bg-emerald-600 text-white' : 'text-slate-400'
                  }`}
                >
                  {labels.depositTab}
                </button>
                <button
                  type="button"
                  onClick={() => setFundingTab('withdraw')}
                  className={`py-2 text-xs font-semibold rounded-md cursor-pointer ${
                    fundingTab === 'withdraw' ? 'bg-slate-800 text-white' : 'text-slate-400'
                  }`}
                >
                  {labels.withdrawTab}
                </button>
              </div>

              {fundingTab === 'deposit' ? (
                <div className="space-y-4">
                  <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h4 className="text-xs font-semibold text-white">{labels.directEvmTitle}</h4>
                      <span className="text-[11px] text-emerald-400 font-mono-num">
                        Broker: {activeOrderlyBroker}
                      </span>
                    </div>

                    <div className="grid grid-cols-3 sm:grid-cols-5 gap-1.5">
                      {ORDERLY_SUPPORTED_CHAINS.map((c) => (
                        <button
                          key={c.chainId}
                          type="button"
                          onClick={() => handleSwitchNetwork(c.chainId)}
                          className={`py-1.5 px-2 text-[11px] font-semibold rounded border cursor-pointer ${
                            activeChainSpec.chainId === c.chainId
                              ? 'bg-emerald-600/20 border-emerald-500 text-emerald-300'
                              : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-white'
                          }`}
                        >
                          {c.name}
                        </button>
                      ))}
                    </div>

                    <div className="flex gap-2">
                      <input
                        type="number"
                        value={fundingAmount}
                        onChange={(e) => setFundingAmount(e.target.value)}
                        className="flex-1 px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-sm text-white font-mono-num"
                      />
                      <select
                        value={activeTokenSpec.symbol}
                        onChange={(e) => setSelectedTokenSymbol(e.target.value as 'USDC' | 'USDT')}
                        className="px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white font-semibold"
                      >
                        {activeChainSpec.tokens.map((tok) => (
                          <option key={tok.symbol} value={tok.symbol}>
                            {tok.symbol}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={handleDirectVaultDeposit}
                        className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold rounded-lg cursor-pointer"
                      >
                        {labels.depositVaultBtn}
                      </button>
                    </div>
                    <p className="text-[11px] text-slate-400">
                      {language === 'fa'
                        ? 'واریز USDC یا USDT از شبکه‌های Arbitrum، Base، Optimism، BNB Chain و Ethereum مستقیم به صورت موجودی واحد USDC در فیوچرز ثبت می‌شود.'
                        : 'USDC or USDT deposits across Arbitrum, Base, Optimism, BNB Chain & Ethereum credit into your unified Orderly USDC margin balance.'}
                    </p>
                  </div>

                  <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-3">
                    <h4 className="text-xs font-semibold text-sky-300">{labels.bridgeTonTitle}</h4>
                    <div className="flex gap-2">
                      <input
                        type="number"
                        value={bridgeAmount}
                        onChange={(e) => setBridgeAmount(e.target.value)}
                        className="flex-1 px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-sm text-white font-mono-num"
                      />
                      <select
                        value={bridgeAsset}
                        onChange={(e) => setBridgeAsset(e.target.value as 'TON' | 'USDT')}
                        className="px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white font-semibold"
                      >
                        <option value="TON">TON</option>
                        <option value="USDT">USDT (TON)</option>
                      </select>
                    </div>

                    <button
                      type="button"
                      onClick={handleBridgeQuote}
                      className="w-full py-2 text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg cursor-pointer"
                    >
                      {labels.bridgeQuoteBtn}
                    </button>

                    {bridgeQuote && (
                      <div className="p-3 bg-slate-900 border border-slate-800 rounded-lg text-xs space-y-1 font-mono-num">
                        <div className="flex justify-between">
                          <span className="text-slate-400">Spot Price:</span>
                          <span className="text-white">${bridgeQuote.spotPriceUsd.toFixed(2)}</span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-slate-400">Bridge Fee:</span>
                          <span className="text-slate-300">${bridgeQuote.bridgeFeeUsdc} USDC</span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-slate-400">Net Credited to Orderly:</span>
                          <span className="text-emerald-400 font-semibold">{bridgeQuote.estimatedUsdcOut} USDC</span>
                        </div>
                        <button
                          type="button"
                          onClick={handleBridgeFundFutures}
                          className="w-full mt-2 py-2.5 bg-sky-600 hover:bg-sky-500 text-white font-semibold rounded-lg cursor-pointer"
                        >
                          {language === 'fa' ? 'امضای انتقال TON برای شارژ فیوچرز' : 'Sign TON Bridge Transfer'}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-3">
                  <div className="flex items-center justify-between text-xs text-slate-400">
                    <span>{labels.withdrawVaultBtn}</span>
                    <ArrowUpFromLine className="w-4 h-4 text-slate-400" />
                  </div>
                  <div className="grid grid-cols-3 sm:grid-cols-5 gap-1.5">
                    {ORDERLY_SUPPORTED_CHAINS.map((c) => (
                      <button
                        key={`wd-${c.chainId}`}
                        type="button"
                        onClick={() => setSelectedChainId(c.chainId)}
                        className={`py-1.5 px-2 text-[11px] font-semibold rounded border cursor-pointer ${
                          activeChainSpec.chainId === c.chainId
                            ? 'bg-emerald-600/20 border-emerald-500 text-emerald-300'
                            : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-white'
                        }`}
                      >
                        {c.name}
                      </button>
                    ))}
                  </div>
                  <div dir="ltr" className="text-xs text-slate-400 font-mono-num">
                    Available: <span className="text-emerald-400">{orderlyUsdcBalance.toFixed(2)} USD</span>
                    {orderlyHoldings.some((h) => h.holding > 0) && (
                      <span className="text-slate-300">
                        {' '}
                        (
                        {orderlyHoldings
                          .filter((h) => h.holding > 0)
                          .map((h) => `${h.holding.toFixed(2)} ${h.token}`)
                          .join(', ')}
                        )
                      </span>
                    )}
                  </div>
                  <div className="flex gap-2">
                    <input
                      type="number"
                      value={fundingAmount}
                      onChange={(e) => setFundingAmount(e.target.value)}
                      className="flex-1 px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-sm text-white font-mono-num"
                    />
                    <select
                      value={selectedTokenSymbol}
                      onChange={(e) => setSelectedTokenSymbol(e.target.value as 'USDC' | 'USDT')}
                      className="px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white font-semibold"
                    >
                      <option value="USDT">USDT</option>
                      <option value="USDC">USDC</option>
                    </select>
                  </div>
                  <button
                    type="button"
                    onClick={handleVaultWithdraw}
                    className="w-full py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold rounded-lg cursor-pointer"
                  >
                    {labels.withdrawVaultBtn} ({activeChainSpec.name})
                  </button>
                </div>
              )}

              {fundingMsg && (
                <div className="p-3 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200">
                  {fundingMsg}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
