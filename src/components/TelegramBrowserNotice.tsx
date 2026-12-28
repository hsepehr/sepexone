import React, { useState } from 'react';
import { ExternalLink, X } from 'lucide-react';
import { pendingFuturesReferral } from '../lib/futuresReferral';
import { openInExternalBrowser } from '../lib/telegram';
import { textDir, tr } from '../i18n';

/** A slim bar inside the Telegram Mini App: the page works here, the browser is offered as a fallback. */
export function TelegramBrowserNotice({ section }: { section: string }) {
  const [hidden, setHidden] = useState(false);
  if (hidden) return null;
  const open = () => {
    // the browser has its own storage, so an invite code goes along in the address
    const ref = section === 'futures' ? pendingFuturesReferral() : null;
    openInExternalBrowser(section, ref ? { ref } : {});
  };
  return (
    <div className="flex items-center gap-2 border-b border-slate-800 bg-slate-900/80 px-3 py-2 text-xs text-slate-300" dir={textDir()}>
      <span className="flex-1">
        {tr('اگر چارت یا امضای والت داخل تلگرام کار نکرد، در مرورگر باز کنید.', 'If the chart or wallet signing does not work in Telegram, open it in your browser.')}
      </span>
      <button
        type="button"
        onClick={open}
        className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-emerald-500 px-2.5 py-1.5 font-semibold text-slate-950"
      >
        <ExternalLink className="h-3.5 w-3.5" />
        {tr('مرورگر', 'Browser')}
      </button>
      <button type="button" aria-label={tr('بستن', 'Close')} onClick={() => setHidden(true)} className="shrink-0 p-1 text-slate-500">
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
