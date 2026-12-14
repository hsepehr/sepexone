import React, { useState } from 'react';
import { ExternalLink, X } from 'lucide-react';
import { useAuthBridge } from '../context/AuthBridgeContext';
import { openInExternalBrowser } from '../lib/telegram';

/** A slim bar inside the Telegram Mini App: the page works here, the browser is offered as a fallback. */
export function TelegramBrowserNotice({ section }: { section: string }) {
  const { language } = useAuthBridge();
  const [hidden, setHidden] = useState(false);
  if (hidden) return null;
  const fa = language === 'fa';
  return (
    <div className="flex items-center gap-2 border-b border-slate-800 bg-slate-900/80 px-3 py-2 text-xs text-slate-300" dir={fa ? 'rtl' : 'ltr'}>
      <span className="flex-1">
        {fa ? 'اگر چارت یا امضای والت داخل تلگرام کار نکرد، در مرورگر باز کنید.' : 'If the chart or wallet signing does not work in Telegram, open it in your browser.'}
      </span>
      <button
        type="button"
        onClick={() => openInExternalBrowser(section)}
        className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-emerald-500 px-2.5 py-1.5 font-semibold text-slate-950"
      >
        <ExternalLink className="h-3.5 w-3.5" />
        {fa ? 'مرورگر' : 'Browser'}
      </button>
      <button type="button" aria-label="close" onClick={() => setHidden(true)} className="shrink-0 p-1 text-slate-500">
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
