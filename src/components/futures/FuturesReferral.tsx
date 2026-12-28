import React, { useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { Dashboard, ReferralProvider, useReferralContext } from '@orderly.network/affiliate';
import { telegramReferralLink } from '../../lib/futuresReferral';
import { tr } from '../../i18n';

/**
 * The broker's own futures referral programme: codes, links, invited people and commission all come from
 * the futures provider, separate from anything else on the exchange.
 */
export function FuturesReferral() {
  return (
    <ReferralProvider
      referralLinkUrl={`${window.location.origin}/`}
      // without these two the SDK opens the provider's own site
      onLearnAffiliate={() => document.getElementById('oui-affiliate-home-becomeAffiliate')?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
      becomeAnAffiliateUrl="/contact"
    >
      <TelegramLink />
      <div className="sepex-referral">
        <Dashboard.DashboardPage />
      </div>
    </ReferralProvider>
  );
}

/** The bot that opens the site as a Mini App, when its t.me links can carry a code. */
function useMiniAppBot() {
  const [bot, setBot] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetch('/api/auth/telegram/config')
      .then((r) => r.json())
      .then((c: { botUsername?: string; hasMainApp?: boolean }) => {
        if (!cancelled && c.hasMainApp && c.botUsername) setBot(c.botUsername);
      })
      .catch(() => {
        /* the website link still works */
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return bot;
}

/** The SDK gives the website link; most people here use the Mini App, so give its link too. */
function TelegramLink() {
  const bot = useMiniAppBot();
  const { multiLevelRebateInfo, referralInfo } = useReferralContext();
  const code = multiLevelRebateInfo?.referral_code || referralInfo?.referrer_info?.referral_codes?.[0]?.code;
  const [copied, setCopied] = useState(false);
  if (!bot || !code) return null;
  const link = telegramReferralLink(bot, code);
  const copy = () => {
    void navigator.clipboard.writeText(link).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };
  const Icon = copied ? Check : Copy;
  return (
    <div className="mx-auto max-w-[1040px] px-5 pt-3">
      <div className="flex items-center gap-3 rounded-xl border border-slate-800 oui-bg-base-9 p-3">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold text-white">{tr('لینک دعوت تلگرام', 'Telegram invite link')}</div>
          <div dir="ltr" className="truncate text-xs text-slate-400 rtl:text-right">{link}</div>
        </div>
        <button type="button" onClick={copy} className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg bg-emerald-600 px-3 text-sm font-semibold text-white">
          <Icon className="h-4 w-4" />
          {copied ? tr('کاپی شد', 'Copied') : tr('کاپی', 'Copy')}
        </button>
      </div>
    </div>
  );
}
