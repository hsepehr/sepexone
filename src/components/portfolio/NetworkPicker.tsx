import React, { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { TokenIcon } from '../swap/TokenIcon';
import { chainLogo } from '../swap/tokens';

export type FundsNetwork = 'TON' | 'BSC';

export const NETWORKS: Array<{ id: FundsNetwork; name: string; short: string; logo: string; standard: string }> = [
  { id: 'TON', name: 'TON', short: 'TON', logo: chainLogo('TON'), standard: 'TON / Jetton' },
  { id: 'BSC', name: 'BNB Chain', short: 'BNB', logo: chainLogo(56), standard: 'BEP20' },
];

/** "Network ▾" pill like the cross-chain swap: the network is picked first, then the token. */
export function NetworkPicker({
  value,
  onChange,
  label,
  offLabel,
  isOff,
}: {
  value: FundsNetwork;
  onChange: (n: FundsNetwork) => void;
  label: string;
  offLabel: string;
  isOff: (n: FundsNetwork) => boolean;
}) {
  const [open, setOpen] = useState(false);
  const cur = NETWORKS.find((n) => n.id === value) || NETWORKS[0];
  return (
    <div className="flex items-center justify-between gap-3 px-4 py-3 bg-[#0B0F19] border border-slate-800/80 rounded-[22px]">
      <span className="text-xs text-slate-400">{label}</span>
      <div className="relative">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex items-center gap-1.5 ps-1.5 pe-2.5 py-1 rounded-full bg-white/[0.06] hover:bg-white/[0.1] text-sm font-semibold text-white cursor-pointer"
        >
          <TokenIcon symbol={cur.short} logoUrl={cur.logo} size={20} />
          {cur.name}
          <span className="text-[11px] font-normal text-slate-400">{cur.standard}</span>
          <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
        </button>
        {open && (
          <>
            <div className="fixed inset-0 z-30" onClick={() => setOpen(false)} />
            <div className="absolute z-40 mt-2 end-0 w-60 p-1.5 bg-[#0d1424] border border-slate-800 rounded-2xl shadow-xl shadow-black/50">
              {NETWORKS.map((n) => (
                <button
                  key={n.id}
                  type="button"
                  onClick={() => {
                    onChange(n.id);
                    setOpen(false);
                  }}
                  className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-xl text-sm cursor-pointer ${
                    n.id === value ? 'bg-emerald-500/10 text-white' : 'text-slate-300 hover:bg-white/[0.05]'
                  }`}
                >
                  <TokenIcon symbol={n.short} logoUrl={n.logo} size={22} />
                  <span className="flex-1 text-start">
                    {n.name} <span className="text-[11px] text-slate-500">{n.standard}</span>
                  </span>
                  {isOff(n.id) && <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-700/60 text-slate-400">{offLabel}</span>}
                </button>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
