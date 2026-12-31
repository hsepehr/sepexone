/** Leema Gift page: open a gift with its code, make one, and follow your own. The rules are in server/gifts/gifts.ts. */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Gift, PartyPopper } from 'lucide-react';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { authedGet, authedPost } from '../../firebase';
import { tr } from '../../i18n';
import { deviceId, forgetGiftCode, giftName, savedGiftCode, type GiftToken } from '../../lib/gifts';
import { formatUnits } from '../../lib/units';
import type { NavSection } from '../../types/exchange';
import { Notice, PrimaryButton } from '../portfolio/Sheet';
import { useExchangeFunds } from '../portfolio/useExchangeFunds';
import { card, inner } from '../staking/PoolStaking';
import { MyGifts, type MyGift } from './MyGifts';
import { giftError, type GiftFailure } from './reasons';
import { SendGift } from './SendGift';

interface Received {
  amount: string;
  asset: string;
  decimals: number;
  title: string;
  from: string;
  already: boolean;
}

export function GiftsView({ onNavigate }: { onNavigate: (s: NavSection) => void }) {
  const { user, accountKind, isAdmin, setAuthModalOpen } = useAuthBridge();
  const uid = accountKind === 'member' ? user?.uid : undefined;
  const [status, setStatus] = useState<{ enabled: boolean; maxPeople: number; assets: GiftToken[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const [gifts, setGifts] = useState<MyGift[]>([]);
  const [given, setGiven] = useState<Record<string, string>>({});
  const funds = useExchangeFunds();
  const mineRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    fetch('/api/gifts/status')
      .then(async (r) => (r.ok ? setStatus(await r.json()) : setFailed(true)))
      .catch(() => setFailed(true));
  }, []);
  const loadMine = useCallback(async () => {
    if (!uid) return setGifts([]);
    const r = await authedGet<{ gifts: MyGift[]; givenToday: Record<string, string> }>('/api/gifts/mine').catch(() => null);
    if (!r?.ok) return;
    setGifts(r.data.gifts);
    setGiven(r.data.givenToday);
  }, [uid]);
  useEffect(() => void loadMine(), [loadMine]);

  const loadFunds = funds.load;
  // the list first: it sends back what is left of gifts that are over
  const refresh = useCallback(() => loadMine().then(loadFunds), [loadMine, loadFunds]);

  const closed = status && !status.enabled;
  return (
    <div className="mx-auto max-w-5xl space-y-5 px-3 py-6 pb-28 sm:px-6 md:pb-10">
      {failed && <Notice kind="error">{tr('صفحه بارگذاری نشد. کمی بعد دوباره امتحان کنید.', 'The page could not be loaded. Please try again later.')}</Notice>}
      {closed && (
        <Notice kind="warn">
          {tr('لیما گیفت هنوز باز نشده است. به‌زودی فعال می‌شود.', 'Leema Gift is not open yet. It starts soon.')}
          {isAdmin && ` ${tr('ادمین: از پنل مدیریت، بخش لیما گیفت آن را روشن کنید.', 'Admin: turn it on in the admin panel under Leema Gift.')}`}
        </Notice>
      )}
      <OpenGift
        key={uid ?? 'guest'}
        signedIn={Boolean(uid)}
        onSignIn={() => setAuthModalOpen(true)}
        onVerify={() => onNavigate('profile')}
        onWallet={() => onNavigate('portfolio')}
        onOpened={() => void funds.load()}
      />
      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-5 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
        {status?.enabled && (
          <SendGift
            funds={funds}
            signedIn={Boolean(uid)}
            maxPeople={status.maxPeople}
            tokens={status.assets}
            givenToday={given}
            onSignIn={() => setAuthModalOpen(true)}
            onSent={(g) => {
              setGifts((all) => [g, ...all.filter((x) => x.id !== g.id)]);
              void funds.load();
              void loadMine();
              // on phones the new code is below the long form
              setTimeout(() => mineRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
            }}
          />
        )}
        {uid && (status?.enabled || gifts.length > 0) && (
          <div ref={mineRef} className="scroll-mt-20">
            <MyGifts gifts={gifts} onRefresh={refresh} />
          </div>
        )}
      </div>
    </div>
  );
}

function OpenGift({ signedIn, onSignIn, onVerify, onWallet, onOpened }: { signedIn: boolean; onSignIn: () => void; onVerify: () => void; onWallet: () => void; onOpened: () => void }) {
  const [linked] = useState(savedGiftCode);
  const [code, setCode] = useState(linked);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<GiftFailure | null>(null);
  const [got, setGot] = useState<Received | null>(null);

  const open = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!signedIn) return onSignIn();
    setBusy(true);
    setError(null);
    const r = await authedPost<{ received?: Received } & GiftFailure>('/api/gifts/claim', { code, device: deviceId() }).catch((err: Error) => ({ ok: false, data: { error: err.message } as { received?: Received } & GiftFailure }));
    setBusy(false);
    if (!r.ok || !r.data.received) return setError(r.data);
    forgetGiftCode();
    setGot(r.data.received);
    setCode('');
    onOpened();
  };

  return (
    <section className={card}>
      <div className={`${inner} bg-[radial-gradient(circle_at_15%_0%,rgba(251,191,36,0.16),transparent_55%)]`}>
        <div className="flex items-center gap-3">
          <span className="grid h-12 w-12 flex-none place-items-center rounded-2xl bg-amber-400/15 text-amber-300">
            <Gift className="h-6 w-6" />
          </span>
          <div>
            <h1 className="text-xl font-bold text-white"><bdi>{giftName()}</bdi></h1>
            <p className="text-sm text-slate-400">
              {linked && !got ? tr('یک تحفه برای شما رسیده است. آن را باز کنید.', 'A gift is waiting for you. Open it.') : tr('کد تحفه را وارد کنید؛ توکن فوراً به موجودی شما می‌آید.', 'Enter a gift code and the tokens go straight to your balance.')}
            </p>
          </div>
        </div>

        {got ? (
          <div role="status" className="mt-5 rounded-[22px] border border-amber-400/25 bg-amber-400/[0.07] p-5 text-center">
            <PartyPopper className="mx-auto h-8 w-8 text-amber-300" />
            <div className="mt-2 text-sm text-slate-300">{got.already ? tr('این تحفه را قبلاً باز کرده‌اید:', 'You already opened this gift:') : tr('مبارک! به موجودی شما اضافه شد:', 'Congratulations! Added to your balance:')}</div>
            <div dir="ltr" className="mt-1 font-mono-num text-3xl font-bold text-amber-300">{got.already ? '' : '+'}{formatUnits(got.amount, got.decimals)} {got.asset}</div>
            <div className="mt-2 break-words text-sm text-white"><bdi>{got.title}</bdi></div>
            <div className="text-xs text-slate-400">{tr('از', 'From')} <bdi>{got.from}</bdi></div>
            <div className="mt-4 flex justify-center gap-2">
              <button type="button" onClick={onWallet} className="min-h-[42px] cursor-pointer rounded-full bg-emerald-500 px-5 text-sm font-bold text-slate-950 hover:bg-emerald-400">{tr('کیف پول', 'Wallet')}</button>
              <button type="button" onClick={() => setGot(null)} className="min-h-[42px] cursor-pointer rounded-full bg-white/[0.07] px-5 text-sm font-bold text-white hover:bg-white/[0.12]">{tr('کد دیگر', 'Another code')}</button>
            </div>
          </div>
        ) : (
          <form onSubmit={open} className="mt-5 flex flex-col gap-3 sm:flex-row">
            <input
              value={code}
              onChange={(e) => setCode(e.target.value)}
              dir="ltr"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              maxLength={200}
              aria-label={tr('کد تحفه', 'Gift code')}
              placeholder="XXXX-XXXX"
              className="min-w-0 flex-1 rounded-[20px] border border-slate-700 bg-[#0d1424] px-4 py-3.5 text-center font-mono-num text-xl font-bold uppercase tracking-[0.15em] text-white outline-none placeholder:text-slate-600 focus:border-amber-400"
            />
            <div className="sm:w-56">
              <PrimaryButton disabled={busy || (signedIn && !code.trim())}>{busy ? '…' : signedIn ? tr('باز کردن تحفه', 'Open the gift') : tr('ورود و دریافت تحفه', 'Sign in to open it')}</PrimaryButton>
            </div>
          </form>
        )}
        {error && !got && (
          <div className="mt-3">
            <Notice kind="error">
              {giftError(error)}{' '}
              {error.reason === 'kyc' && <button type="button" onClick={onVerify} className="cursor-pointer font-semibold underline">{tr('تأیید هویت', 'Verify your identity')}</button>}
            </Notice>
          </div>
        )}
      </div>
    </section>
  );
}
