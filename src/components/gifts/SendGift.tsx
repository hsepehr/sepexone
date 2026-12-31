/** The form that makes a Leema Gift. The amount is locked once the sender confirms with the PIN. */
import React, { useMemo, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { tr } from '../../i18n';
import { GIFT_HOURS, hoursText, newId, type GiftToken } from '../../lib/gifts';
import { formatUnits, parseUnits, toInput } from '../../lib/units';
import { AmountBox, DetailRows } from '../portfolio/AssetChips';
import { Notice, PrimaryButton, Segmented } from '../portfolio/Sheet';
import { TokenSelect } from '../portfolio/TokenSelect';
import type { ExchangeFunds } from '../portfolio/useExchangeFunds';
import { securePost } from '../security/SecondFactor';
import { card, inner } from '../staking/PoolStaking';
import type { MyGift } from './MyGifts';
import { giftError, type GiftFailure } from './reasons';

const field = 'w-full rounded-2xl border border-slate-800/80 bg-[#0d1424] px-4 py-3 text-base text-white placeholder:text-slate-600 focus:border-slate-600 focus:outline-none sm:text-sm';
const label = 'mb-1.5 block text-xs text-slate-400';

interface Props {
  funds: ExchangeFunds;
  signedIn: boolean;
  maxPeople: number;
  tokens: GiftToken[];
  /** smallest units per token, in the last 24 hours */
  givenToday: Record<string, string>;
  onSignIn: () => void;
  onSent: (g: MyGift) => void;
}

export function SendGift({ funds, signedIn, maxPeople, tokens, givenToday, onSignIn, onSent }: Props) {
  // tokens the user has come first
  const sorted = useMemo(() => {
    const has = (t: GiftToken) => Number((funds.available[t.code] || 0n) > 0n);
    return [...tokens].sort((a, b) => has(b) - has(a));
  }, [tokens, funds.available]);
  const [title, setTitle] = useState('');
  const [chosen, setChosen] = useState('');
  const [total, setTotal] = useState('');
  const [people, setPeople] = useState('100');
  const [kind, setKind] = useState<'fixed' | 'random'>('fixed');
  const [least, setLeast] = useState('');
  const [most, setMost] = useState('');
  const [hours, setHours] = useState(24);
  const [kycOnly, setKycOnly] = useState(false);
  const [review, setReview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<GiftFailure | null>(null);

  const info = tokens.find((t) => t.code === chosen) ?? sorted[0];
  const asset = info?.code ?? '';
  const dec = info?.decimals ?? 9;
  const available = funds.available[asset] || 0n;
  const rest = info?.dailyCap ? BigInt(info.dailyCap) - BigInt(givenToday[asset] || '0') : null;
  /** null = no daily limit */
  const leftToday = rest !== null && rest < 0n ? 0n : rest;
  const typed = parseUnits(total, dec) ?? 0n;
  const n = /^\d{1,6}$/.test(people) ? BigInt(people) : 0n;
  const each = n > 0n ? typed / n : 0n;
  const locks = kind === 'fixed' ? each * n : typed;
  const show = (v: bigint) => `${formatUnits(v, dec)} ${asset}`;
  // what the server uses when a field is left empty
  const lowest = parseUnits(least, dec) || (each / 10n || 1n);
  const highest = parseUnits(most, dec) || (each * 3n > lowest ? each * 3n : lowest);

  const problem = (): GiftFailure | null => {
    if (!title.trim()) return { reason: 'title' };
    if (typed <= 0n) return { reason: 'amount' };
    if (n < 1n || n > BigInt(maxPeople)) return { reason: 'people', max: maxPeople };
    if (each < 1n) return { reason: 'too_small' };
    if (kind === 'random') {
      if (lowest > highest) return { reason: 'range' };
      if (lowest * n > typed) return { reason: 'range_low' };
      if (highest * n < typed) return { reason: 'range_high' };
    }
    if (locks > available) return { reason: 'balance' };
    if (info && locks < BigInt(info.minAmount)) return { error: tr('حداقل مبلغ تحفه {0} است.', 'The smallest gift is {0}.', show(BigInt(info.minAmount))) };
    if (leftToday !== null && locks > leftToday) return { error: tr('سقف ارسال امروز شما {0} است.', 'You can still send {0} today.', show(leftToday)) };
    return null;
  };
  const next = (e: React.FormEvent) => {
    e.preventDefault();
    if (!signedIn) return onSignIn();
    const p = problem();
    setError(p);
    // a new id for every review: the same click twice makes one gift, changed terms make another
    if (!p) setReview(newId());
  };
  const send = async () => {
    setBusy(true);
    setError(null);
    const plain = (v: string) => v.trim().replace(/,/g, '');
    const r = await securePost<{ gift?: MyGift } & GiftFailure>('/api/gifts/create', {
      requestId: review, title, asset, kind, people: Number(people), total: plain(total), hours, kycOnly, ...(kind === 'random' && { min: plain(least), max: plain(most) }),
    }).catch((err: Error) => ({ ok: false, data: { error: err.message } as { gift?: MyGift } & GiftFailure }));
    setBusy(false);
    if (!r.ok || !r.data.gift) return setError(r.data);
    setReview(null);
    setTitle('');
    setTotal('');
    setLeast('');
    setMost('');
    onSent(r.data.gift);
  };

  return (
    <section className={card}>
      <div className={inner}>
        <h2 className="text-lg font-bold text-white">{tr('ساختن تحفه', 'Make a gift')}</h2>
        <p className="mb-4 mt-0.5 text-sm text-slate-400">{tr('یک کد بسازید و در کانال خود بگذارید. مدت آن را خود شما انتخاب می‌کنید.', 'Make a code and post it in your channel. You choose how long it stays open.')}</p>

        {!info ? (
          <Notice kind="warn">{tr('هنوز توکنی برای تحفه اضافه نشده است.', 'No token has been added for gifts yet.')}</Notice>
        ) : review ? (
          <div className="space-y-4">
            <div className="py-2 text-center">
              <div dir="ltr" className="font-mono-num text-3xl font-bold text-white">{show(locks)}</div>
              <div className="mt-1 break-words text-sm text-slate-300"><bdi>{title.trim()}</bdi></div>
            </div>
            <DetailRows
              rows={[
                [tr('تعداد نفر', 'People'), <bdi className="font-mono-num">{people}</bdi>],
                [tr('سهم هر نفر', 'Each person gets'), <bdi className="font-mono-num">{kind === 'fixed' ? show(each) : `${formatUnits(lowest, dec)} – ${show(highest)}`}</bdi>],
                [tr('مدت', 'Open for'), hoursText(hours)],
                [tr('چه کسی می‌تواند بگیرد', 'Who can open it'), kycOnly ? tr('فقط تأییدشده‌ها', 'Verified users only') : tr('هر کسی با حساب Sepex', 'Anyone with a Sepex account')],
                [tr('کارمزد', 'Fee'), <span className="text-emerald-300">{tr('رایگان', 'Free')}</span>],
              ]}
            />
            <Notice kind="warn">{tr('این مبلغ همین حالا از موجودی شما قفل می‌شود. هر چه تا ختم مدت گرفته نشود، خودکار به شما برمی‌گردد.', 'This amount is locked from your balance now. What nobody takes in time comes back to you by itself.')}</Notice>
            {error && <Notice kind="error">{giftError(error)}</Notice>}
            <div className="flex gap-2">
              <button type="button" disabled={busy} onClick={() => { setReview(null); setError(null); }} className="flex-1 cursor-pointer rounded-[20px] bg-white/[0.06] py-4 font-semibold text-white hover:bg-white/10">{tr('برگشت', 'Back')}</button>
              <div className="flex-[2]">
                <PrimaryButton type="button" disabled={busy} onClick={() => void send()}>{busy ? '…' : tr('تأیید و ساختن کد', 'Confirm and get the code')}</PrimaryButton>
              </div>
            </div>
          </div>
        ) : (
          <form onSubmit={next} className="space-y-4">
            <div>
              <label htmlFor="gift-title" className={label}>{tr('عنوان', 'Title')}</label>
              <input id="gift-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={60} dir="auto" placeholder={tr('مثلاً: تحفهٔ سال نو', 'For example: New Year gift')} className={field} />
            </div>
            <div>
              <span className={label}>{tr('توکن', 'Token')}</span>
              <TokenSelect
                label={tr('توکن', 'Token')}
                options={sorted.map((t) => ({ code: t.code, name: t.name, ...(signedIn && { note: formatUnits(funds.available[t.code] || 0n, t.decimals, 4) }) }))}
                value={asset}
                onChange={(c) => { setChosen(c); setError(null); }}
              />
            </div>
            <AmountBox
              label={tr('مبلغ کل', 'Total amount')}
              value={total}
              onChange={setTotal}
              symbol={asset}
              balanceLabel={signedIn ? `${tr('موجودی', 'Bal')} ${formatUnits(available, dec, 6)}` : undefined}
              onMax={signedIn ? () => setTotal(toInput(leftToday === null || available < leftToday ? available : leftToday, dec)) : undefined}
            />
            <div>
              <label htmlFor="gift-people" className={label}>{tr('برای چند نفر', 'For how many people')}</label>
              <input id="gift-people" value={people} onChange={(e) => setPeople(e.target.value.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" dir="ltr" className={`${field} font-mono-num`} />
            </div>
            <div>
              <Segmented value={kind} onChange={setKind} options={[{ id: 'fixed', label: tr('مساوی', 'Equal') }, { id: 'random', label: tr('شانسی', 'Random') }]} />
              <p className="mt-2 px-1 text-xs leading-5 text-slate-400">
                {kind === 'fixed' ? tr('همه یک اندازه می‌گیرند.', 'Everyone gets the same.') : tr('هر نفر یک مقدار شانسی می‌گیرد.', 'Everyone gets a random amount.')}{' '}
                {each > 0n && (
                  <span className="text-slate-200">
                    {kind === 'fixed' ? tr('هر نفر:', 'Each person:') : tr('اوسط هر نفر:', 'On average:')} <bdi className="font-mono-num">{show(each)}</bdi>
                  </span>
                )}
              </p>
            </div>
            {kind === 'random' && (
              <div className="grid grid-cols-2 gap-3">
                {([['gift-min', tr('کمترین سهم', 'Smallest share'), least, setLeast, lowest], ['gift-max', tr('بیشترین سهم', 'Largest share'), most, setMost, highest]] as const).map(([id, name, value, set, auto]) => (
                  <div key={id}>
                    <label htmlFor={id} className={label}>{name}</label>
                    <input id={id} value={value} onChange={(e) => set(e.target.value.replace(/[^\d.]/g, ''))} inputMode="decimal" dir="ltr" placeholder={each > 0n ? formatUnits(auto, dec) : '0'} className={`${field} font-mono-num`} />
                  </div>
                ))}
              </div>
            )}
            <div role="group" aria-labelledby="gift-hours">
              <span id="gift-hours" className={label}>{tr('تحفه چه مدت باز باشد؟', 'How long should it stay open?')}</span>
              <div className="flex flex-wrap gap-1.5">
                {GIFT_HOURS.map((h) => (
                  <button
                    key={h}
                    type="button"
                    aria-pressed={h === hours}
                    onClick={() => setHours(h)}
                    className={`min-h-[42px] flex-auto cursor-pointer whitespace-nowrap rounded-xl border px-1 text-xs font-semibold sm:text-sm ${h === hours ? 'border-emerald-500/60 bg-emerald-500/10 text-white' : 'border-slate-800/80 bg-[#0d1424] text-slate-400 hover:text-white'}`}
                  >
                    {hoursText(h)}
                  </button>
                ))}
              </div>
              <p className="mt-2 px-1 text-xs leading-5 text-slate-400">{tr('از لحظهٔ ساختن شمرده می‌شود. اگر همهٔ سهم‌ها زودتر گرفته شود، همان وقت ختم می‌شود.', 'Counted from when you make it. It ends sooner if all shares are taken.')}</p>
            </div>
            <label className="flex cursor-pointer items-start gap-3 rounded-2xl border border-slate-800/80 bg-[#0d1424] p-4">
              <input type="checkbox" checked={kycOnly} onChange={(e) => setKycOnly(e.target.checked)} className="mt-0.5 h-5 w-5 flex-none accent-emerald-500 [color-scheme:dark]" />
              <span className="text-sm">
                <span className="flex items-center gap-1.5 font-semibold text-white"><ShieldCheck className="h-4 w-4 text-emerald-300" />{tr('فقط کاربران تأییدشده (KYC)', 'Verified users only (KYC)')}</span>
                <span className="mt-1 block text-xs leading-5 text-slate-400">{tr('اگر خاموش باشد، هر کسی با حساب Sepex می‌گیرد و ممکن است یک نفر با چند حساب بیاید.', 'When this is off, anyone with a Sepex account can open it, and one person may come with several accounts.')}</span>
              </span>
            </label>
            {error && <Notice kind="error">{giftError(error)}</Notice>}
            <PrimaryButton>{signedIn ? tr('ادامه', 'Continue') : tr('ورود', 'Sign in')}</PrimaryButton>
          </form>
        )}
      </div>
    </section>
  );
}
