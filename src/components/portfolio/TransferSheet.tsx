import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeftRight, Check, Copy, ShieldCheck } from 'lucide-react';
import { authedPost } from '../../firebase';
import { securePost } from '../security/SecondFactor';
import { formatUnits, parseUnits, toInput } from '../../lib/units';
import { Avatar } from '../account/AccountBits';
import { Notice, PrimaryButton, Segmented, Sheet } from './Sheet';
import { AmountBox, AssetChips, DetailRows } from './AssetChips';
import { openFuturesTransfer } from '../../lib/futuresTransfer';
import { ToFuturesForm } from './ToFuturesForm';
import { useFuturesInfo } from './useFuturesInfo';
import { loadReturns, ReturnForm, type ReturnInfo } from './ReturnForm';
import type { ExchangeFunds, RecipientType } from './useExchangeFunds';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { tr, trPair } from '../../i18n';

interface Preview {
  asset: string;
  amount: string;
  decimals: number;
  fee: string;
  recipient: { name: string; photoUrl: string; accountNo: string; via: RecipientType };
  confirmToken: string;
  expiresAt: number;
}

const TYPES: Array<{
  id: RecipientType;
  fa: string;
  en: string;
  phFa: string;
  phEn: string;
}> = [
  {
    id: 'account',
    fa: 'شماره حساب',
    en: 'Account',
    phFa: 'شماره حساب ۸ رقمی',
    phEn: '8-digit account number',
  },
  {
    id: 'email',
    fa: 'ایمیل',
    en: 'Email',
    phFa: 'ایمیل گیرنده',
    phEn: 'Recipient email',
  },
  {
    id: 'telegram',
    fa: 'تلگرام',
    en: 'Telegram',
    phFa: 'آیدی عددی تلگرام',
    phEn: 'Numeric Telegram id',
  },
  {
    id: 'wallet',
    fa: 'کیف پول',
    en: 'Wallet',
    phFa: 'آدرس کیف پول تأییدشده گیرنده',
    phEn: "Recipient's verified wallet",
  },
];

/** Internal transfer to another Sepex user: instant, free, off-chain. */
export function TransferSheet({ open, onClose, funds }: { open: boolean; onClose: () => void; funds: ExchangeFunds }) {
  const L = tr;
  const { evmAddress } = useAuthBridge();
  const me = funds.transferMe;
  const [asset, setAsset] = useState('');
  const [type, setType] = useState<RecipientType>('account');
  const [recipient, setRecipient] = useState('');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [now, setNow] = useState(Date.now());
  const [copied, setCopied] = useState(false);
  // 'user' = another Sepex user, otherwise the id of a project that takes tokens back (e.g. Kabuli Paisa).
  const [target, setTarget] = useState('user');
  const [returns, setReturns] = useState<ReturnInfo | null>(null);
  const futures = useFuturesInfo(open).info;
  const toFutures = target === 'futures';
  /** not a transfer to another person, so none of its fields */
  const project = returns?.projects.find((p) => p.id === target);

  useEffect(() => {
    if (me?.assets.length && !me.assets.some((a) => a.code === asset)) setAsset(me.assets[0].code);
  }, [me, asset]);
  useEffect(() => {
    if (open) void loadReturns().then((r) => r && setReturns(r));
  }, [open]);
  useEffect(() => {
    if (!open) {
      setTarget('user');
      setMsg(null);
      setPreview(null);
    }
  }, [open]);
  useEffect(() => {
    if (!preview) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [preview]);

  const assetInfo = useMemo(() => me?.assets.find((a) => a.code === asset), [me, asset]);
  const decimals = assetInfo?.decimals ?? 9;
  const available = funds.available[asset] || 0n;
  const usedToday = BigInt(me?.usedToday.byAsset[asset] || '0');
  const leftToday = assetInfo ? BigInt(assetInfo.dailyCap) - usedToday : 0n;
  const typeInfo = TYPES.find((t) => t.id === type)!;
  const secondsLeft = preview ? Math.max(0, Math.floor((preview.expiresAt - now) / 1000)) : 0;

  const review = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    const units = parseUnits(amount, decimals);
    if (units === null || units <= 0n)
      return setMsg({
        kind: 'error',
        text: L('مقدار نامعتبر است.', 'Invalid amount.'),
      });
    if (units > available)
      return setMsg({
        kind: 'error',
        text: L('موجودی کافی نیست.', 'Insufficient balance.'),
      });
    setBusy(true);
    try {
      const r = await authedPost<{ preview?: Preview }>('/api/transfers/preview', {
        asset,
        amount: amount.trim().replace(/,/g, ''),
        recipientType: type,
        recipient: recipient.trim(),
        note: note.trim() || undefined,
      });
      if (!r.ok || !r.data.preview) throw new Error(r.data.error || 'Could not check the transfer');
      setPreview(r.data.preview);
      setNow(Date.now());
    } catch (err) {
      setMsg({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    if (!preview) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await securePost<{ transfer?: { id: string } }>('/api/transfers/confirm', { confirmToken: preview.confirmToken });
      if (!r.ok || !r.data.transfer) throw new Error(r.data.error || 'Transfer failed');
      setMsg({
        kind: 'ok',
        text: L('{0} {1} به {2} رسید.', '{0} {1} arrived at {2}.', formatUnits(preview.amount, preview.decimals), preview.asset, preview.recipient.name),
      });
      setPreview(null);
      setAmount('');
      setNote('');
      void funds.load();
    } catch (err) {
      setMsg({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
      setPreview(null);
    } finally {
      setBusy(false);
    }
  };

  const copyAccount = () => {
    if (!me) return;
    void navigator.clipboard?.writeText(me.accountNo);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={L('انتقال', 'Transfer')}
      subtitle={project || toFutures ? L('انتقال رایگان به حساب خودتان', 'Free transfer to your own account') : L('انتقال فوری و رایگان به کاربر دیگر', 'Instant, free transfer to another user')}
      icon={<ArrowLeftRight className="w-5 h-5 text-violet-400" />}
    >
      <div className="space-y-4">
        {((returns && returns.projects.length > 0) || (futures && futures.assets.length > 0)) && !preview && (
          <Segmented
            value={target}
            onChange={setTarget}
            options={[
              { id: 'user', label: L('کاربر Sepex', 'Sepex user') },
              ...(futures?.assets.length ? [{ id: 'futures', label: L('فیوچرز من', 'My Futures') }] : []),
              ...(returns?.projects ?? []).map((p) => ({ id: p.id, label: <bdi>{p.name}</bdi> })),
            ]}
          />
        )}
        {toFutures && futures && (
          <>
            <ToFuturesForm funds={funds} info={futures} connected={evmAddress} />
            {futures.assets.some((a) => a.fromFutures) && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  openFuturesTransfer('from');
                }}
                className="w-full min-h-[44px] text-sm font-semibold text-sky-300 hover:text-sky-200 cursor-pointer"
              >
                {L('برعکس: از فیوچرز به Sepex', 'The other way: from Futures to Sepex')}
              </button>
            )}
          </>
        )}
        {project && (
          <ReturnForm
            key={project.id}
            project={project}
            telegramId={returns!.telegramId}
            funds={funds}
            onSent={() => void loadReturns().then((r) => r && setReturns(r))}
          />
        )}
        {!project && !toFutures && me && (
          <button
            type="button"
            onClick={copyAccount}
            className="w-full flex items-center justify-between gap-3 px-4 py-3 rounded-2xl bg-gradient-to-r from-violet-500/10 to-fuchsia-500/5 border border-violet-500/25 cursor-pointer"
          >
            <span className="text-xs text-slate-300 text-start">
              {L('شماره حساب شما برای دریافت', 'Your account no. to receive')}
            </span>
            <span className="flex items-center gap-2 font-mono-num text-white tracking-widest" dir="ltr">
              {me.accountNo}
              {copied ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4 text-slate-400" />}
            </span>
          </button>
        )}

        {!project && !toFutures && funds.transferUnavailable && <Notice kind="warn">{funds.transferUnavailable}</Notice>}
        {!project && !toFutures && msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
        {!project && !toFutures && me && (!me.enabled || me.assets.length === 0) && (
          <Notice kind="warn">{L('انتقال داخلی هنوز فعال نشده است.', 'Internal transfers are not enabled yet.')}</Notice>
        )}

        {!project && !toFutures && me && me.enabled && me.assets.length > 0 && !preview && (
          <form onSubmit={review} className="space-y-4">
            <Segmented
              value={type}
              onChange={setType}
              options={TYPES.map((t) => ({
                id: t.id,
                label: trPair(t),
              }))}
            />
            <div className="p-4 bg-[#0B0F19] rounded-[22px] border border-slate-800/80 focus-within:border-slate-600">
              <div className="text-xs text-slate-400 mb-2">{L('گیرنده', 'Recipient')}</div>
              <input
                value={recipient}
                onChange={(e) => setRecipient(e.target.value)}
                required
                dir="ltr"
                inputMode={type === 'account' || type === 'telegram' ? 'numeric' : type === 'email' ? 'email' : 'text'}
                placeholder={tr(typeInfo.phFa, typeInfo.phEn)}
                className="w-full bg-transparent text-base text-white placeholder:text-slate-600 focus:outline-none font-mono-num"
              />
            </div>

            <AssetChips codes={me.assets.map((a) => a.code)} value={asset} onChange={setAsset} />

            <AmountBox
              label={L('مقدار', 'Amount')}
              value={amount}
              onChange={setAmount}
              symbol={asset}
              balanceLabel={`${L('موجودی', 'Bal')} ${formatUnits(available, decimals, 6)}`}
              onMax={() => {
                const max = available < leftToday ? available : leftToday;
                setAmount(toInput(max > 0n ? max : 0n, decimals));
              }}
            />
            {assetInfo && (
              <div className="flex flex-wrap justify-between gap-2 px-1 text-xs text-slate-500" dir="ltr">
                <span>
                  {L('سقف باقی‌مانده امروز', 'Left today')}:{' '}
                  <span className="text-slate-300 font-mono-num">
                    {formatUnits(leftToday > 0n ? leftToday : 0n, decimals, 6)}
                  </span>
                </span>
                <span>
                  {L('حداقل', 'Min')}:{' '}
                  <span className="text-slate-300 font-mono-num">{formatUnits(assetInfo.minAmount, decimals, 6)}</span>
                </span>
              </div>
            )}

            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={140}
              placeholder={L('یادداشت (اختیاری، گیرنده می‌بیند)', 'Note (optional, the recipient sees it)')}
              className="w-full px-4 py-3 bg-[#0B0F19] border border-slate-800/80 focus:border-slate-600 rounded-2xl text-sm text-white placeholder:text-slate-600 focus:outline-none"
            />

            <PrimaryButton tone="violet" disabled={busy || !recipient.trim() || !amount}>
              {busy ? L('در حال بررسی…', 'Checking…') : L('بررسی انتقال', 'Review transfer')}
            </PrimaryButton>
          </form>
        )}

        {preview && (
          <div className="space-y-4">
            <div className="text-center py-3">
              <div className="text-xs text-slate-400">{L('ارسال به', 'Sending to')}</div>
              <Avatar name={preview.recipient.name} src={preview.recipient.photoUrl} size={80} className="mx-auto mt-3 ring-2 ring-violet-500/40" />
              <div className="mt-3 text-lg font-bold text-white break-words">
                <bdi>{preview.recipient.name}</bdi>
              </div>
              <div className="text-xs text-slate-500 font-mono-num" dir="ltr">
                #{preview.recipient.accountNo}
              </div>
              <div className="mt-4 text-3xl font-bold text-white font-mono-num" dir="ltr">
                {formatUnits(preview.amount, preview.decimals)} <span className="text-slate-400 text-xl">{preview.asset}</span>
              </div>
            </div>
            <DetailRows
              rows={[
                [L('کارمزد', 'Fee'), <span className="text-emerald-300">{L('رایگان', 'Free')}</span>],
                [L('زمان', 'Speed'), L('فوری', 'Instant')],
                ...(note.trim()
                  ? ([[L('یادداشت', 'Note'), <span className="break-words">{note.trim()}</span>]] as Array<
                      [React.ReactNode, React.ReactNode]
                    >)
                  : []),
              ]}
            />
            <Notice kind="warn">
              <span className="inline-flex items-start gap-1.5">
                <ShieldCheck className="w-4 h-4 shrink-0" />
                {L('انتقال برگشت‌پذیر نیست. اگر نام گیرنده درست نیست، تأیید نکنید. ({0} ثانیه)', 'Transfers cannot be reversed. If this is not the person you meant, do not confirm. ({0}s)', secondsLeft)}
              </span>
            </Notice>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setPreview(null)}
                disabled={busy}
                className="flex-1 py-4 rounded-[20px] bg-white/[0.06] hover:bg-white/10 text-white font-semibold cursor-pointer"
              >
                {L('برگشت', 'Back')}
              </button>
              <div className="flex-[2]">
                <PrimaryButton type="button" tone="violet" onClick={confirm} disabled={busy || secondsLeft === 0}>
                  {busy ? L('در حال ارسال…', 'Sending…') : L('تأیید و ارسال', 'Confirm & send')}
                </PrimaryButton>
              </div>
            </div>
          </div>
        )}
      </div>
    </Sheet>
  );
}
