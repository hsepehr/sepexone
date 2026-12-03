import React, { useEffect } from "react";
import { X } from "lucide-react";

interface SheetProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  icon?: React.ReactNode;
  children: React.ReactNode;
}

/** Wallet-style sheet: slides up from the bottom on phones, a centred card on larger screens. */
export function Sheet({
  open,
  onClose,
  title,
  subtitle,
  icon,
  children,
}: SheetProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end sm:items-center justify-center"
      role="dialog"
      aria-modal="true"
    >
      <div
        className="absolute inset-0 bg-black/60 backdrop-blur-sm animate-[fadeIn_.15s_ease-out]"
        onClick={onClose}
      />
      <div className="relative w-full sm:max-w-[460px] max-h-[92vh] sm:max-h-[86vh] flex flex-col bg-[#0d1424] border border-slate-800 rounded-t-[28px] sm:rounded-[28px] shadow-2xl shadow-black/60 animate-[sheetUp_.22s_cubic-bezier(.2,.8,.2,1)]">
        <div className="sm:hidden mx-auto mt-2.5 h-1 w-10 rounded-full bg-slate-700" />
        <div className="flex items-start justify-between gap-3 px-5 pt-4 pb-3">
          <div className="flex items-center gap-3 min-w-0">
            {icon && (
              <span className="w-10 h-10 shrink-0 rounded-full flex items-center justify-center bg-white/[0.06]">
                {icon}
              </span>
            )}
            <div className="min-w-0">
              <h2 className="text-lg font-bold text-white leading-tight">
                {title}
              </h2>
              {subtitle && (
                <p className="text-xs text-slate-400 mt-0.5">{subtitle}</p>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-9 h-9 shrink-0 rounded-full flex items-center justify-center bg-white/[0.06] text-slate-300 hover:text-white hover:bg-white/10 cursor-pointer"
            aria-label="Close"
          >
            <X className="w-[18px] h-[18px]" />
          </button>
        </div>
        <div className="overflow-y-auto overscroll-contain px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          {children}
        </div>
      </div>
    </div>
  );
}

/** Pill segmented control in the Swap screen's style. */
export function Segmented<T extends string>({
  value,
  onChange,
  options,
}: {
  value: T;
  onChange: (v: T) => void;
  options: Array<{ id: T; label: React.ReactNode }>;
}) {
  return (
    <div className="flex items-center gap-1 p-1 bg-[#0B0F19] border border-slate-800 rounded-full">
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          onClick={() => onChange(o.id)}
          className={`flex-1 flex items-center justify-center gap-1.5 px-3 py-2 rounded-full text-sm font-semibold whitespace-nowrap cursor-pointer transition-colors ${
            value === o.id
              ? "bg-white/[0.09] text-white"
              : "text-slate-400 hover:text-white"
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Gradient primary button used across the wallet sheets. */
export function PrimaryButton({
  children,
  disabled,
  type = "submit",
  onClick,
  tone = "emerald",
}: {
  children: React.ReactNode;
  disabled?: boolean;
  type?: "submit" | "button";
  onClick?: () => void;
  tone?: "emerald" | "sky" | "violet";
}) {
  const grad =
    tone === "sky"
      ? "from-sky-500 to-blue-500 shadow-sky-500/20"
      : tone === "violet"
      ? "from-violet-500 to-fuchsia-500 shadow-violet-500/20"
      : "from-emerald-500 to-teal-500 shadow-emerald-500/20";
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      className={`w-full py-4 rounded-[20px] text-base font-semibold transition-all cursor-pointer disabled:cursor-not-allowed ${
        disabled
          ? "bg-white/[0.05] text-slate-500"
          : `bg-gradient-to-r ${grad} text-white hover:brightness-110 shadow-lg`
      }`}
    >
      {children}
    </button>
  );
}

export function Notice({
  kind,
  children,
}: {
  kind: "error" | "ok" | "warn";
  children: React.ReactNode;
}) {
  const cls =
    kind === "error"
      ? "bg-rose-500/10 border-rose-500/30 text-rose-200"
      : kind === "warn"
      ? "bg-amber-500/10 border-amber-500/30 text-amber-200"
      : "bg-emerald-500/10 border-emerald-500/30 text-emerald-200";
  return (
    <div
      className={`px-3.5 py-2.5 rounded-2xl border text-xs leading-relaxed break-words ${cls}`}
    >
      {children}
    </div>
  );
}
