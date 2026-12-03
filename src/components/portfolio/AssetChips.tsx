import React from "react";
import { TokenIcon } from "../swap/TokenIcon";
import { useAssetMeta } from "./assetMeta";

/** Horizontal token chips used to pick the asset inside a sheet. */
export function AssetChips({
  codes,
  value,
  onChange,
  hint,
}: {
  codes: string[];
  value: string;
  onChange: (code: string) => void;
  hint?: (code: string) => string | undefined;
}) {
  const meta = useAssetMeta();
  return (
    <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1" dir="ltr">
      {codes.map((c) => {
        const active = c === value;
        const h = hint?.(c);
        return (
          <button
            key={c}
            type="button"
            onClick={() => onChange(c)}
            className={`flex items-center gap-2 shrink-0 ps-1.5 pe-3.5 py-1.5 rounded-full border text-sm font-semibold cursor-pointer transition-colors ${
              active
                ? "border-emerald-500/60 bg-emerald-500/10 text-white"
                : "border-slate-800 bg-white/[0.03] text-slate-300 hover:border-slate-600"
            }`}
          >
            <TokenIcon symbol={c} logoUrl={meta.logo(c)} size={24} />
            <span>{c}</span>
            {h && (
              <span className="text-xs font-normal text-slate-400 font-mono-num">
                {h}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** Big amount box, styled like the Swap screen's "You pay" panel. */
export function AmountBox({
  label,
  value,
  onChange,
  symbol,
  balanceLabel,
  onMax,
  usd,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  symbol: string;
  balanceLabel?: React.ReactNode;
  onMax?: () => void;
  usd?: string;
}) {
  const meta = useAssetMeta();
  return (
    <div className="p-4 bg-[#0B0F19] rounded-[22px] border border-slate-800/80 focus-within:border-slate-600 transition-colors">
      <div className="flex items-center justify-between text-xs text-slate-400 mb-2">
        <span>{label}</span>
        {balanceLabel && (
          <span className="flex items-center gap-2">
            <span className="font-mono-num" dir="ltr">
              {balanceLabel}
            </span>
            {onMax && (
              <button
                type="button"
                onClick={onMax}
                className="px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 font-semibold hover:bg-emerald-500/25 cursor-pointer"
              >
                MAX
              </button>
            )}
          </span>
        )}
      </div>
      <div className="flex items-center gap-3" dir="ltr">
        <input
          value={value}
          onChange={(e) => onChange(e.target.value.replace(/[^\d.,]/g, ""))}
          inputMode="decimal"
          placeholder="0"
          className="flex-1 min-w-0 bg-transparent text-3xl font-semibold text-white placeholder:text-slate-600 focus:outline-none font-mono-num"
        />
        <span className="flex items-center gap-2 shrink-0 ps-1.5 pe-3 py-1.5 rounded-full bg-white/[0.06]">
          <TokenIcon
            symbol={symbol || "?"}
            logoUrl={meta.logo(symbol)}
            size={24}
          />
          <span className="text-base font-semibold text-white">
            {symbol || "—"}
          </span>
        </span>
      </div>
      {usd && (
        <div className="mt-1 text-xs text-slate-500 font-mono-num" dir="ltr">
          {usd}
        </div>
      )}
    </div>
  );
}

/** Two-column detail rows (fee, you receive, arrival...). */
export function DetailRows({
  rows,
}: {
  rows: Array<[React.ReactNode, React.ReactNode]>;
}) {
  return (
    <div className="px-4 py-3 bg-white/[0.02] border border-slate-800/80 rounded-2xl space-y-2 text-sm">
      {rows.map(([k, v], i) => (
        <div key={i} className="flex items-center justify-between gap-3">
          <span className="text-slate-400">{k}</span>
          <span className="text-white text-end">{v}</span>
        </div>
      ))}
    </div>
  );
}
