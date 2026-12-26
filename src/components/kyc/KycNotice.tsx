import React, { useCallback, useEffect, useState } from 'react';
import { BadgeCheck, ShieldAlert, X } from 'lucide-react';
import { auth, authedGet } from '../../firebase';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { useAutoRefresh } from '../../lib/autoRefresh';

interface Notice {
  status: 'none' | 'submitted' | 'verified' | 'rejected';
  /** An admin took the verification back. */
  revoked: boolean;
  note: string | null;
  at: string | null;
}
const SEEN_KEY = 'sepex_kyc_notice_seen';
const seenKey = (n: Notice) => `${auth.currentUser?.uid}:${n.at}`;
const wasSeen = (n: Notice) => {
  try {
    return localStorage.getItem(SEEN_KEY) === seenKey(n);
  } catch {
    return false;
  }
};

/** Tells the user, on every page, that their documents were refused (and why) or accepted, until they close it. */
export function KycNotice({ onOpen }: { onOpen: () => void }) {
  const { language, accountKind } = useAuthBridge();
  const member = accountKind === 'member';
  const [notice, setNotice] = useState<Notice | null>(null);
  const load = useCallback(
    () =>
      authedGet<Notice>('/api/kyc/notice')
        .then((r) => r.ok && setNotice(r.data))
        .catch(() => {}),
    [],
  );
  useEffect(() => {
    setNotice(null);
    if (member) void load();
  }, [member, load]);
  // asks again only while something can change: a request that waits for review, or one the user is correcting
  useAutoRefresh(load, 60_000, { enabled: member && (notice?.status === 'submitted' || notice?.status === 'rejected' || notice?.revoked) });

  if (!member || !notice?.at || wasSeen(notice)) return null;
  const refused = notice.status === 'rejected' || notice.revoked;
  if (!refused && (notice.status !== 'verified' || Date.now() - Date.parse(notice.at) > 7 * 86_400_000)) return null;
  const fa = language === 'fa';
  const close = () => {
    try {
      localStorage.setItem(SEEN_KEY, seenKey(notice));
    } catch {
      /* storage blocked: closed until the next visit */
    }
    setNotice({ ...notice, at: null });
  };
  return (
    <div role="alert" dir={fa ? 'rtl' : 'ltr'} className={`border-b px-3 py-3 text-sm ${refused ? 'border-rose-500/30 bg-rose-500/10 text-rose-100' : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-100'}`}>
      <div className="mx-auto flex max-w-3xl items-start gap-2">
        {refused ? <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-rose-400" /> : <BadgeCheck className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" />}
        <div className="min-w-0 flex-1">
          <p className="font-semibold">
            {notice.revoked ? (fa ? 'تأیید هویت شما لغو شد' : 'Your verification was withdrawn') : refused ? (fa ? 'احراز هویت شما رد شد' : 'Your verification was not accepted') : fa ? 'هویت شما تأیید شد' : 'Your identity is verified'}
          </p>
          {refused && notice.note && (
            <p className="break-words text-xs leading-5 text-rose-200">
              {fa ? 'دلیل: ' : 'Reason: '}
              <bdi>{notice.note}</bdi>
            </p>
          )}
        </div>
        {refused && (
          <button
            type="button"
            onClick={() => {
              close();
              onOpen();
            }}
            className="shrink-0 cursor-pointer rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500"
          >
            {notice.revoked ? (fa ? 'ثبت دوباره' : 'Verify again') : fa ? 'اصلاح' : 'Correct it'}
          </button>
        )}
        <button type="button" aria-label={fa ? 'بستن' : 'Close'} onClick={close} className="shrink-0 cursor-pointer p-1 opacity-70 hover:opacity-100">
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}
