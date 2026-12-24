import React from 'react';
import { CheckCircle2, X } from 'lucide-react';
import { useAuthBridge } from '../context/AuthBridgeContext';

/** Shown once after a sign-in that paid out tokens another project was holding for this user. */
export function ReceivedTransfersNotice({ onOpenWallet }: { onOpenWallet: () => void }) {
  const { language, receivedTransfers, clearReceivedTransfers } = useAuthBridge();
  if (!receivedTransfers.length) return null;
  const fa = language === 'fa';
  return (
    <div role="status" className="border-b border-emerald-500/30 bg-emerald-500/10 px-3 py-3 text-sm text-emerald-100" dir={fa ? 'rtl' : 'ltr'}>
      <div className="mx-auto flex max-w-3xl items-start gap-2">
        <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" />
        <div className="min-w-0 flex-1">
          <p className="font-semibold">{fa ? 'توکن‌های شما رسید' : 'Your tokens have arrived'}</p>
          {receivedTransfers.map((t, i) => (
            <p key={i} className="text-xs text-emerald-200">
              <bdi className="font-mono-num">{t.amount} {t.asset}</bdi> {fa ? 'از' : 'from'} <bdi>{t.from}</bdi>
            </p>
          ))}
        </div>
        <button
          type="button"
          onClick={() => {
            clearReceivedTransfers();
            onOpenWallet();
          }}
          className="shrink-0 cursor-pointer rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-slate-950"
        >
          {fa ? 'کیف پول' : 'Wallet'}
        </button>
        <button type="button" aria-label={fa ? 'بستن' : 'Close'} onClick={clearReceivedTransfers} className="shrink-0 cursor-pointer p-1 text-emerald-300">
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}
