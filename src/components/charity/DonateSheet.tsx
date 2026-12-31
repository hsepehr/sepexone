/** Giving to one fund: amount, a check of what will happen, then the PIN. */
import React, { useState } from 'react';
import { CheckCircle2, HandHeart } from 'lucide-react';
import { tr } from '../../i18n';
import { charityError, usdText, words, type CharityFailure, type CharityToken, type Fund } from '../../lib/charity';
import { newId } from '../../lib/gifts';
import { formatUnits, parseUnits, toInput } from '../../lib/units';
import { AmountBox, DetailRows } from '../portfolio/AssetChips';
import { Notice, PrimaryButton, Segmented, Sheet } from '../portfolio/Sheet';
import { TokenSelect } from '../portfolio/TokenSelect';
import { CopyText } from '../portfolio/TxSheet';
import { useExchangeFunds } from '../portfolio/useExchangeFunds';
import { securePost } from '../security/SecondFactor';

const DOLLARS = ['USDT', 'USDC'];
interface Given {
  id: string;
  name: string | null;
}

export function DonateSheet({ fund, assets, signedIn, onSignIn, onDeposit, onGiven, onClose }: {
  fund: Fund;
  assets: CharityToken[];
  signedIn: boolean;
  onSignIn: () => void;
  onDeposit: () => void;
  onGiven: () => void;
  onClose: () => void;
}) {
  const funds = useExchangeFunds();
  const [chosen, setChosen] = useState('');
  const [typed, setTyped] = useState('');
  const [who, setWho] = useState<'anonymous' | 'name'>('anonymous');
  const [review, setReview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<CharityFailure | null>(null);
  const [given, setGiven] = useState<Given | null>(null);

  // the first token they have, in the order of the list
  const token = assets.find((a) => a.code === chosen) ?? assets.find((a) => (funds.available[a.code] || 0n) > 0n) ?? assets[0];
  const asset = token?.code ?? '';
  const dec = token?.decimals ?? 9;
  const available = funds.available[asset] || 0n;
  const amount = parseUnits(typed, dec) ?? 0n;
  const shown = `${formatUnits(amount, dec)} ${asset}`;
  const dollars = DOLLARS.includes(asset);
  const packages = dollars && fund.unit ? Math.floor(Number(amount) / 10 ** dec / fund.unit.usd + 1e-9) : 0;
  const quick = !dollars ? [] : fund.unit ? [1, 2, 5].map((n) => String(n * fund.unit!.usd)) : ['5', '10', '50'];

  const next = (e: React.FormEvent) => {
    e.preventDefault();
    if (!signedIn) return onSignIn();
    const problem: CharityFailure | null =
      amount <= 0n ? { reason: 'amount' }
        : amount < BigInt(token.minAmount) ? { reason: 'min', min: `${formatUnits(token.minAmount, dec)} ${asset}` }
          : amount > available ? { reason: 'balance' } : null;
    setError(problem);
    if (!problem) setReview(newId());
  };
  const send = async () => {
    setBusy(true);
    setError(null);
    const r = await securePost<{ donation?: Given } & CharityFailure>('/api/charity/donate', { requestId: review, fund: fund.id, asset, amount: toInput(amount, dec), showName: who === 'name' })
      .catch((err: Error) => ({ ok: false, data: { error: err.message } as { donation?: Given } & CharityFailure }));
    setBusy(false);
    if (!r.ok || !r.data.donation) return setError(r.data);
    setGiven(r.data.donation);
    onGiven();
  };

  return (
    <Sheet open onClose={onClose} title={given ? tr('تشکر از شما', 'Thank you') : tr('کمک به صندوق', 'Donate to the fund')} subtitle={words(fund.title)} icon={<HandHeart className="h-5 w-5 text-emerald-300" />}>
      {given ? (
        <div role="status" className="space-y-4 text-center">
          <CheckCircle2 className="mx-auto h-12 w-12 text-emerald-300" />
          <div dir="ltr" className="font-mono-num text-3xl font-bold text-white">{shown}</div>
          <p className="text-sm leading-6 text-slate-300">{tr('کمک شما به صندوق رسید و حالا در لست عمومی دیده می‌شود. وقتی پول پرداخت شود، گزارش آن در همین صفحه می‌آید.', 'Your donation is in the fund and now in the public list. When the money is paid out, the report appears on this page.')}</p>
          <DetailRows rows={[[tr('شماره', 'Number'), <CopyText value={given.id} />], [tr('نام در لست', 'Name in the list'), <bdi>{given.name ?? tr('بی‌نام', 'Anonymous')}</bdi>]]} />
          <PrimaryButton type="button" onClick={onClose}>{tr('بستن', 'Close')}</PrimaryButton>
        </div>
      ) : !token ? (
        <Notice kind="warn">{tr('هنوز توکنی برای کمک اضافه نشده است.', 'No token has been added for donations yet.')}</Notice>
      ) : review ? (
        <div className="space-y-4">
          <div dir="ltr" className="py-2 text-center font-mono-num text-3xl font-bold text-white">{shown}</div>
          <DetailRows
            rows={[
              [tr('صندوق', 'Fund'), <bdi>{words(fund.title)}</bdi>],
              [tr('نام در لست', 'Name in the list'), who === 'name' ? tr('نام پروفایل شما', 'Your profile name') : tr('بی‌نام', 'Anonymous')],
              [tr('کارمزد', 'Fee'), <span className="text-emerald-300">{tr('رایگان', 'Free')}</span>],
            ]}
          />
          <Notice kind="warn">{tr('کمک برگشت ندارد: بعد از تأیید، این مبلغ مال صندوق است.', 'A donation cannot be taken back: once you confirm, the amount belongs to the fund.')}</Notice>
          {error && <Notice kind="error">{charityError(error)}</Notice>}
          <div className="flex gap-2">
            <button type="button" disabled={busy} onClick={() => { setReview(null); setError(null); }} className="flex-1 cursor-pointer rounded-[20px] bg-white/[0.06] py-4 font-semibold text-white hover:bg-white/10">{tr('برگشت', 'Back')}</button>
            <div className="flex-[2]"><PrimaryButton type="button" disabled={busy} onClick={() => void send()}>{busy ? '…' : tr('تأیید کمک', 'Confirm donation')}</PrimaryButton></div>
          </div>
        </div>
      ) : (
        <form onSubmit={next} className="space-y-4">
          {fund.zakat && <Notice kind="warn">{tr('این صندوق فقط برای زکات است.', 'This fund is for zakat only.')}</Notice>}
          <TokenSelect
            label={tr('توکن', 'Token')}
            options={assets.map((a) => ({ code: a.code, name: a.name, ...(signedIn && { note: formatUnits(funds.available[a.code] || 0n, a.decimals, 4) }) }))}
            value={asset}
            onChange={(c) => { setChosen(c); setTyped(''); setError(null); }}
          />
          <AmountBox
            label={tr('مبلغ کمک', 'Amount')}
            value={typed}
            onChange={(v) => { setTyped(v); setError(null); }}
            symbol={asset}
            balanceLabel={signedIn ? `${tr('موجودی', 'Bal')} ${formatUnits(available, dec, 6)}` : undefined}
            onMax={signedIn ? () => setTyped(toInput(available, dec)) : undefined}
          />
          {quick.length > 0 && (
            <div className="flex gap-2">
              {quick.map((q) => (
                <button key={q} type="button" onClick={() => { setTyped(q); setError(null); }} className="min-h-[42px] flex-1 cursor-pointer rounded-xl border border-slate-800/80 bg-[#0B0F19] font-mono-num text-sm font-semibold text-slate-200 hover:border-emerald-500/60">{usdText(Number(q))}</button>
              ))}
            </div>
          )}
          {packages > 0 && fund.unit && <p className="px-1 text-sm text-emerald-200"><bdi className="font-mono-num font-bold">{packages.toLocaleString('en-US')} ×</bdi> <bdi>{words(fund.unit)}</bdi></p>}
          <div>
            <Segmented value={who} onChange={setWho} options={[{ id: 'anonymous', label: tr('بی‌نام', 'Anonymous') }, { id: 'name', label: tr('با نام من', 'With my name') }]} />
            <p className="mt-2 px-1 text-xs leading-5 text-slate-400">
              {who === 'name' ? tr('نام پروفایل شما کنار مبلغ برای همه نشان داده می‌شود و بعداً عوض نمی‌شود.', 'Everyone sees your profile name next to the amount, and it cannot be changed later.') : tr('همه مبلغ را می‌بینند، ولی نام شما را نه.', 'Everyone sees the amount, but not your name.')}
            </p>
          </div>
          {error && (
            <Notice kind="error">
              {charityError(error)} {error.reason === 'balance' && <button type="button" onClick={onDeposit} className="cursor-pointer font-semibold underline">{tr('واریز', 'Deposit')}</button>}
            </Notice>
          )}
          <PrimaryButton>{signedIn ? tr('ادامه', 'Continue') : tr('ورود', 'Sign in')}</PrimaryButton>
        </form>
      )}
    </Sheet>
  );
}
