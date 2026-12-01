import React, { useEffect, useState } from 'react';
import { ExternalLink, Layers, Plus, X } from 'lucide-react';
import { useTonConnectUI } from '@tonconnect/ui-react';
import { useAuthBridge } from '../context/AuthBridgeContext';
import { t } from '../i18n/translations';
import type { CustomPool } from '../types/exchange';

interface StonPoolRow {
  address: string;
  token0_address: string;
  token1_address: string;
  lp_total_supply_usd?: string;
  apy_7d?: string;
  lp_fee?: string;
  volume_24h_usd?: string;
}

export function PoolsView() {
  const { language, user, customPools, tonAddress, logTransaction, setAuthModalOpen } = useAuthBridge();
  const labels = t(language).pools;
  const [tonConnectUI] = useTonConnectUI();

  const [tab, setTab] = useState<'curated' | 'stonfi'>('curated');
  const [stonPools, setStonPools] = useState<StonPoolRow[]>([]);
  const [loadingSton, setLoadingSton] = useState(false);

  const [lpModalPool, setLpModalPool] = useState<{
    address: string;
    label: string;
  } | null>(null);
  const [lpAmountTon, setLpAmountTon] = useState('10');
  const [lpStatus, setLpStatus] = useState('');

  useEffect(() => {
    setLoadingSton(true);
    fetch('/api/swap/stonfi/pools')
      .then((r) => r.json())
      .then((d: { pools?: StonPoolRow[] }) => {
        setStonPools(d.pools || []);
      })
      .catch(() => {})
      .finally(() => setLoadingSton(false));
  }, []);

  const handleProvideLiquidity = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!lpModalPool) return;
    if (!tonAddress) {
      setAuthModalOpen(true);
      return;
    }
    try {
      const nano = BigInt(Math.floor(Number(lpAmountTon) * 10 ** 9)).toString();
      const tx = await tonConnectUI.sendTransaction({
        validUntil: Math.floor(Date.now() / 1000) + 300,
        messages: [
          {
            address: lpModalPool.address,
            amount: nano,
          },
        ],
      });
      if (user) {
        await logTransaction({
          type: 'ADD_LP',
          chain: 'TON',
          assetIn: lpModalPool.label,
          amountIn: lpAmountTon,
          txHash: tx.boc.slice(0, 64),
          status: 'confirmed',
        });
      }
      setLpStatus(
        language === 'fa'
          ? 'تراکنش افزودن نقدینگی با موفقیت در کیف پول TON امضا شد.'
          : 'Add-liquidity transaction signed via TON Connect.',
      );
    } catch (err) {
      setLpStatus(err instanceof Error ? err.message : 'LP transaction cancelled');
    }
  };

  return (
    <div className="max-w-[1440px] mx-auto px-4 lg:px-6 py-8 pb-24 md:pb-10 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-white">{labels.title}</h1>
          <p className="text-xs text-slate-400 mt-1">{labels.subtitle}</p>
        </div>

        <div className="flex items-center gap-1 p-1 bg-[#111827] border border-slate-800 rounded-lg">
          <button
            type="button"
            onClick={() => setTab('curated')}
            className={`px-3.5 py-1.5 text-xs font-semibold rounded-md cursor-pointer ${
              tab === 'curated' ? 'bg-emerald-600 text-white' : 'text-slate-400 hover:text-white'
            }`}
          >
            {labels.tabCurated} ({customPools.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('stonfi')}
            className={`px-3.5 py-1.5 text-xs font-semibold rounded-md cursor-pointer ${
              tab === 'stonfi' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-white'
            }`}
          >
            {labels.tabStonfi}
          </button>
        </div>
      </div>

      {tab === 'curated' ? (
        customPools.length === 0 ? (
          <div className="bg-[#111827] border border-slate-800 rounded-xl p-8 text-center space-y-2">
            <Layers className="w-8 h-8 text-slate-500 mx-auto" />
            <p className="text-sm text-slate-300">{labels.emptyCurated}</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {customPools.map((pool: CustomPool) => (
              <div
                key={pool.id}
                className="bg-[#111827] border border-slate-800 rounded-xl p-5 flex flex-col justify-between space-y-4"
              >
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-base font-semibold text-white">
                      {pool.token0Symbol} / {pool.token1Symbol}
                    </span>
                    <span className="text-xs text-emerald-400 font-mono-num">{pool.dexProtocol}</span>
                  </div>
                  <p className="text-xs text-slate-400 font-mono-num truncate">{pool.poolAddress}</p>
                </div>

                <div className="grid grid-cols-3 gap-2 pt-2 border-t border-slate-800 text-xs">
                  <div>
                    <div className="text-slate-400">{labels.tvl}</div>
                    <div className="font-mono-num text-white font-semibold">
                      ${Number(pool.initialTvlUsd || 0).toLocaleString()}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-400">{labels.apr}</div>
                    <div className="font-mono-num text-emerald-400 font-semibold">{pool.aprEstimate}%</div>
                  </div>
                  <div>
                    <div className="text-slate-400">{labels.fee}</div>
                    <div className="font-mono-num text-slate-200">{(pool.feeBps / 100).toFixed(2)}%</div>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setLpStatus('');
                    setLpModalPool({
                      address: pool.poolAddress,
                      label: `${pool.token0Symbol}/${pool.token1Symbol}`,
                    });
                  }}
                  className="w-full flex items-center justify-center gap-1.5 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold rounded-lg cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  <span>{labels.addLiquidity}</span>
                </button>
              </div>
            ))}
          </div>
        )
      ) : (
        <div className="bg-[#111827] border border-slate-800 rounded-xl overflow-hidden">
          {loadingSton ? (
            <div className="p-8 text-center text-xs text-slate-400">Loading STON.fi live pools...</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400">
                    <th className="py-3 px-4 text-start font-medium">Pool Contract</th>
                    <th className="py-3 px-4 text-end font-medium">{labels.tvl}</th>
                    <th className="py-3 px-4 text-end font-medium">24h Volume</th>
                    <th className="py-3 px-4 text-end font-medium">7d APY</th>
                    <th className="py-3 px-4 text-end font-medium">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70 font-mono-num">
                  {stonPools.map((p) => (
                    <tr key={p.address} className="hover:bg-slate-900/40">
                      <td className="py-3 px-4 text-slate-200">
                        <a
                          href={`https://app.ston.fi/pools/${p.address}`}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1.5 hover:text-sky-400"
                        >
                          <span>
                            {p.address.slice(0, 8)}...{p.address.slice(-6)}
                          </span>
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      </td>
                      <td className="py-3 px-4 text-end text-white">
                        ${Math.round(Number(p.lp_total_supply_usd || 0)).toLocaleString()}
                      </td>
                      <td className="py-3 px-4 text-end text-slate-300">
                        ${Math.round(Number(p.volume_24h_usd || 0)).toLocaleString()}
                      </td>
                      <td className="py-3 px-4 text-end text-emerald-400">
                        {p.apy_7d ? `${(Number(p.apy_7d) * 100).toFixed(2)}%` : '--'}
                      </td>
                      <td className="py-3 px-4 text-end">
                        <button
                          type="button"
                          onClick={() => {
                            setLpStatus('');
                            setLpModalPool({
                              address: p.address,
                              label: `STON Pool ${p.address.slice(0, 6)}`,
                            });
                          }}
                          className="px-3 py-1.5 bg-sky-600/20 text-sky-300 border border-sky-500/40 rounded hover:bg-sky-600/30 cursor-pointer"
                        >
                          {labels.addLiquidity}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {lpModalPool && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
          <form
            onSubmit={handleProvideLiquidity}
            className="w-full max-w-md bg-[#111827] border border-slate-800 rounded-xl p-6 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-white">
                {labels.addLiquidity} · {lpModalPool.label}
              </h3>
              <button
                type="button"
                onClick={() => setLpModalPool(null)}
                className="text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-1">
              <label className="text-xs text-slate-400">TON / Base Amount</label>
              <input
                type="number"
                step="any"
                min="0"
                value={lpAmountTon}
                onChange={(e) => setLpAmountTon(e.target.value)}
                className="w-full px-3 py-2.5 bg-[#0B0F19] border border-slate-800 rounded-lg text-sm text-white font-mono-num"
              />
            </div>

            {lpStatus && (
              <div className="p-3 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200">
                {lpStatus}
              </div>
            )}

            <button
              type="submit"
              className="w-full py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold rounded-lg cursor-pointer"
            >
              {labels.addLiquidity}
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
