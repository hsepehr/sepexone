import React, { useEffect, useRef, useState } from 'react';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { authedGet } from '../../firebase';
import { securePost } from '../security/SecondFactor';
import { formatUnits, parseUnits, toInput } from '../../lib/units';
import { AmountBox, AssetChips, DetailRows } from './AssetChips';
import { Notice, PrimaryButton } from './Sheet';
import type { ExchangeFunds } from './useExchangeFunds';

export interface ReturnProject {
  id: string;
  name: string;
  assets: { code: string; decimals: number; leftToday: string }[];
}
interface SentReturn {
  id: string;
  project: string;
  telegramId: string;
  asset: string;
  decimals: number;
  amount: string;
  status: 'pending' | 'accepted' | 'refunded';
  reason: string | null;
}
export interface ReturnInfo {
  telegramId: string | null;
  projects: ReturnProject[];
  recent: SentReturn[];
}

export async function loadReturns(): Promise<ReturnInfo | null> {
  const r = await authedGet<ReturnInfo>('/api/returns').catch(() => null);
  return r?.ok ? r.data : null;
}

/** Send tokens back to a project (e.g. Kabuli Paisa), always to the account of the user's own Telegram. */
export function ReturnForm({ project, telegramId, funds, onSent }: { project: ReturnProject; telegramId: string | null; funds: ExchangeFunds; onSent: () => void }) {
  const { language } = useAuthBridge();
  const fa = language === 'fa';
  const L = (f: string, e: string) => (fa ? f : e);
  const [asset, setAsset] = useState(project.assets[0].code);
  const [amount, setAmount] = useState('');
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState<SentReturn | null>(null);
  // The same key is used for every retry of one transfer, so a lost answer can never send twice.
  const requestKey = useRef('');

  const info = project.assets.find((a) => a.code === asset) ?? project.assets[0];
  const available = funds.available[info.code] || 0n;
  const left = BigInt(info.leftToday);
  const max = available < left ? available : left;

  // The project normally answers in a few seconds.
  useEffect(() => {
    if (sent?.status !== 'pending') return;
    let tries = 0;
    const t = setInterval(async () => {
      if (++tries >= 15) clearInterval(t);
      const now = (await loadReturns())?.recent.find((r) => r.id === sent.id);
      if (now && now.status !== 'pending') {
        setSent(now);
        void funds.load();
      }
    }, 4000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sent?.id, sent?.status]);

  const check = (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const units = parseUnits(amount, info.decimals);
    if (units === null || units <= 0n) return setError(L('مقدار نامعتبر است.', 'Invalid amount.'));
    if (((amount.split('.')[1] || '').replace(/0+$/, '')).length > 4) return setError(L('حداکثر ۴ رقم اعشار مجاز است.', 'At most 4 decimals.'));
    if (units > available) return setError(L('موجودی کافی نیست.', 'Insufficient balance.'));
    if (units > left) return setError(L('از سقف باقی‌ماندهٔ امروز بیشتر است.', "This is more than today's remaining limit."));
    requestKey.current = crypto.randomUUID();
    setReview(true);
  };

  const send = async () => {
    setBusy(true);
    setError('');
    try {
      const r = await securePost<{ transfer?: SentReturn }>('/api/returns', {
        project: project.id,
        asset: info.code,
        amount: amount.trim().replace(/,/g, ''),
        requestKey: requestKey.current,
      });
      if (!r.ok || !r.data.transfer) throw new Error(r.data.error || 'Transfer failed');
      setSent(r.data.transfer);
      setAmount('');
      setReview(false);
      void funds.load();
      onSent();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (sent) {
    const what = `\u2066${formatUnits(sent.amount, sent.decimals)} ${sent.asset}\u2069`; // kept left-to-right inside Persian text
    const tg = `\u2066${sent.telegramId}\u2069`;
    return (
      <div className="space-y-4">
        {sent.status === 'accepted' && <Notice kind="ok">{L(`${what} به حساب ${project.name} شما رسید.`, `${what} is in your ${project.name} account.`)}</Notice>}
        {sent.status === 'pending' && (
          <Notice kind="warn">
            {L(
              `${what} در راه ${project.name} است. اگر تا ۲۴ ساعت نرسد، خودکار به موجودی شما برمی‌گردد.`,
              `${what} is on its way to ${project.name}. If it does not arrive within 24 hours, it returns to your balance by itself.`,
            )}
          </Notice>
        )}
        {sent.status === 'refunded' && (
          <Notice kind="error">
            {sent.reason === 'user_not_found'
              ? L(
                  `در ${project.name} حسابی با تلگرام ${tg} پیدا نشد. ${what} به موجودی شما برگشت. اول ${project.name} را با همین تلگرام باز کنید.`,
                  `${project.name} has no account with Telegram ${tg}. ${what} is back in your balance. Open ${project.name} with this Telegram first.`,
                )
              : sent.reason === 'several_accounts'
              ? L(
                  `در ${project.name} بیش از یک حساب با تلگرام ${tg} هست. ${what} به موجودی شما برگشت. به پشتیبانی ${project.name} پیام دهید.`,
                  `${project.name} has more than one account with Telegram ${tg}. ${what} is back in your balance. Contact ${project.name} support.`,
                )
              : L(`${project.name} این انتقال را نپذیرفت. ${what} به موجودی شما برگشت.`, `${project.name} did not accept this transfer. ${what} is back in your balance.`)}
          </Notice>
        )}
        <PrimaryButton type="button" tone="violet" onClick={() => setSent(null)}>
          {L('انتقال دیگر', 'Another transfer')}
        </PrimaryButton>
      </div>
    );
  }

  if (!telegramId) {
    return (
      <Notice kind="warn">
        {L(
          `انتقال به ${project.name} فقط به حساب همان تلگرام شما می‌رود. اول در پروفایل، تلگرام خود را وصل کنید.`,
          `Transfers to ${project.name} go only to the account of your own Telegram. Link your Telegram in your profile first.`,
        )}
      </Notice>
    );
  }

  if (review) {
    return (
      <div className="space-y-4">
        <div className="text-center py-3">
          <div className="text-xs text-slate-400">{L('ارسال به', 'Sending to')}</div>
          <div className="mt-1 text-lg font-bold text-white">{project.name}</div>
          <div className="mt-4 text-3xl font-bold text-white font-mono-num" dir="ltr">
            {amount} <span className="text-slate-400 text-xl">{info.code}</span>
          </div>
        </div>
        <DetailRows
          rows={[
            [L('گیرنده', 'Recipient'), <span>{L('حساب تلگرام شما', 'Your Telegram account')} <bdi className="font-mono-num">{telegramId}</bdi></span>],
            [L('کارمزد', 'Fee'), <span className="text-emerald-300">{L('رایگان', 'Free')}</span>],
          ]}
        />
        {error && <Notice kind="error">{error}</Notice>}
        <div className="flex gap-2">
          <button type="button" onClick={() => { setReview(false); setError(''); }} disabled={busy} className="flex-1 py-4 rounded-[20px] bg-white/[0.06] hover:bg-white/10 text-white font-semibold cursor-pointer">
            {L('برگشت', 'Back')}
          </button>
          <div className="flex-[2]">
            <PrimaryButton type="button" tone="violet" onClick={send} disabled={busy}>
              {busy ? L('در حال ارسال…', 'Sending…') : L('تأیید و ارسال', 'Confirm & send')}
            </PrimaryButton>
          </div>
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={check} className="space-y-4">
      <p className="text-xs text-slate-400 leading-relaxed">
        {L(`توکن به حساب ${project.name} با همین تلگرام شما می‌رود:`, `The tokens go to the ${project.name} account of your own Telegram:`)} <bdi className="font-mono-num text-slate-200">{telegramId}</bdi>
      </p>
      <AssetChips codes={project.assets.map((a) => a.code)} value={info.code} onChange={setAsset} />
      <AmountBox
        label={L('مقدار', 'Amount')}
        value={amount}
        onChange={(v) => setAmount(v.replace(/,/g, ''))}
        symbol={info.code}
        balanceLabel={`${L('موجودی', 'Bal')} ${formatUnits(available, info.decimals, 4)}`}
        onMax={() => {
          const step = 10n ** BigInt(Math.max(0, info.decimals - 4));
          setAmount(toInput((max / step) * step, info.decimals));
        }}
      />
      <div className="px-1 text-xs text-slate-500">
        {L('سقف باقی‌مانده امروز', 'Left today')}: <bdi className="text-slate-300 font-mono-num">{formatUnits(left, info.decimals, 4)} {info.code}</bdi>
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      <PrimaryButton tone="violet" disabled={!amount}>{L('بررسی انتقال', 'Review transfer')}</PrimaryButton>
    </form>
  );
}
