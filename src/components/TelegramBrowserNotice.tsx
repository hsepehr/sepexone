import React from 'react';
import { ExternalLink } from 'lucide-react';
import { useAuthBridge } from '../context/AuthBridgeContext';
import { openInExternalBrowser } from '../lib/telegram';

/** Shown inside the Telegram Mini App for pages that need the phone's browser. */
export function TelegramBrowserNotice({ section, onContinue }: { section: string; onContinue?: () => void }) {
  const { language } = useAuthBridge();
  const fa = language === 'fa';
  return (
    <div className="mx-auto flex min-h-[60vh] max-w-md flex-col items-center justify-center gap-4 px-6 text-center" dir={fa ? 'rtl' : 'ltr'}>
      <h2 className="text-lg font-semibold text-white">{fa ? 'فیوچرز را در مرورگر باز کنید' : 'Open Futures in your browser'}</h2>
      <p className="text-sm leading-6 text-slate-400">
        {fa
          ? 'داخل تلگرام، چارت و حساب فیوچرز لود نمی‌شوند و MetaMask یا Trust Wallet درخواست امضا را دریافت نمی‌کنند. در مرورگر گوشی (Chrome یا Safari) همه‌چیز کار می‌کند.'
          : 'Inside Telegram the futures chart and account do not load, and MetaMask or Trust Wallet do not receive signature requests. In your phone’s browser (Chrome or Safari) everything works.'}
      </p>
      <button
        type="button"
        onClick={() => openInExternalBrowser(section)}
        className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-5 py-3 text-sm font-semibold text-slate-950 hover:bg-emerald-400"
      >
        <ExternalLink className="h-4 w-4" />
        {fa ? 'باز کردن در مرورگر' : 'Open in browser'}
      </button>
      {onContinue && (
        <button type="button" onClick={onContinue} className="text-xs text-slate-500 underline underline-offset-4">
          {fa ? 'با این حال اینجا ادامه بده' : 'Continue here anyway'}
        </button>
      )}
    </div>
  );
}
