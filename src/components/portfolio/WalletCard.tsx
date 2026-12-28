import React from 'react';

/** The frame every card on the Wallet page shares: a thin border, a dark panel and a soft glow in the corner. */
export function WalletCard({ children, className = '' }: { children: React.ReactNode; className?: string }) {
  return (
    <section className="min-w-0 rounded-[26px] border border-slate-800/90 bg-[#0d1424]/90 p-1 shadow-2xl shadow-black/40 backdrop-blur sm:rounded-[28px] sm:p-2">
      <div className={`relative overflow-hidden rounded-[22px] bg-[#0B0F19] ${className}`}>
        <div
          aria-hidden
          className="pointer-events-none absolute -top-24 end-[-60px] h-[320px] w-[320px] rounded-full opacity-50 blur-3xl"
          style={{ background: 'radial-gradient(closest-side, rgba(16,185,129,0.25), transparent)' }}
        />
        <div className="relative">{children}</div>
      </div>
    </section>
  );
}

/** Title row of a card. A wide `action` goes below the title on phones. */
export function WalletCardHeader({ icon, title, subtitle, action }: { icon: React.ReactNode; title: string; subtitle?: string; action?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex min-w-0 items-center gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-500/12 text-emerald-400 [&>svg]:h-[18px] [&>svg]:w-[18px]">{icon}</span>
        <div className="min-w-0">
          <h2 className="text-base font-bold leading-tight text-white">{title}</h2>
          {subtitle && <p className="mt-0.5 text-[11px] leading-snug text-slate-400">{subtitle}</p>}
        </div>
      </div>
      {action}
    </div>
  );
}
