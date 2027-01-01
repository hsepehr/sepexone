import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeftRight } from 'lucide-react';
import { useAccount, useInternalTransfer, useMaxWithdrawal } from '@orderly.network/hooks';
import { AccountStatusEnum } from '@orderly.network/types';
import { createInterceptor, type OrderlyPlugin } from '@orderly.network/ui';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { authedPost } from '../../firebase';
import { tr } from '../../i18n';
import { onFuturesTransfer, openFuturesTransfer, takeFuturesTransfer, type FuturesTransferDirection } from '../../lib/futuresTransfer';
import { formatUnits, parseUnits } from '../../lib/units';
import { AmountBox, AssetChips, DetailRows } from '../portfolio/AssetChips';
import { shortAddr } from '../portfolio/assetMeta';
import { Notice, PrimaryButton, Segmented, Sheet } from '../portfolio/Sheet';
import { LinkWallet, ToFuturesForm } from '../portfolio/ToFuturesForm';
import { useExchangeFunds, type ExchangeFunds } from '../portfolio/useExchangeFunds';
import { useFuturesInfo, type FuturesInfo } from '../portfolio/useFuturesInfo';

export const futuresTransferTitle = () => tr('انتقال بین Sepex و فیوچرز', 'Move money between Sepex and Futures');

/** Which directions are switched on for this signed-in user; both off until the server has answered. */
export function useFuturesTransferOn(): Record<FuturesTransferDirection, boolean> {
  const { user } = useAuthBridge();
  const { info } = useFuturesInfo(Boolean(user));
  const assets = (user && info?.assets) || [];
  return { to: assets.some((a) => a.toFutures), from: Boolean(info?.accountId) && assets.some((a) => a.fromFutures) };
}

/** The sheet itself. Lives inside the futures SDK, whose wallet signs the transfers to Sepex. */
export function FuturesTransferHost() {
  const { user, setAuthModalOpen } = useAuthBridge();
  const [direction, setDirection] = useState<FuturesTransferDirection | null>(null);
  useEffect(() => {
    const open = () => {
      const d = takeFuturesTransfer();
      if (!d) return;
      if (user) setDirection(d);
      else setAuthModalOpen(true);
    };
    open();
    return onFuturesTransfer(open);
  }, [user, setAuthModalOpen]);
  if (!direction) return null;
  // in <body>: the futures page is always left-to-right, the sheet follows the page language
  return createPortal(
    <Sheet open onClose={() => setDirection(null)} title={tr('Sepex و فیوچرز', 'Sepex and Futures')} subtitle={tr('انتقال رایگان بین دو حساب خودتان', 'Free transfer between your own two accounts')} icon={<ArrowLeftRight className="h-5 w-5 text-brand-400" />}>
      <Body direction={direction} onDirection={setDirection} />
    </Sheet>,
    document.body,
  );
}

function Body({ direction, onDirection }: { direction: FuturesTransferDirection; onDirection: (d: FuturesTransferDirection) => void }) {
  const funds = useExchangeFunds();
  const { info, load } = useFuturesInfo(true);
  const { state } = useAccount();
  return (
    <div className="space-y-4">
      <Segmented
        value={direction}
        onChange={onDirection}
        options={[
          { id: 'to', label: tr('به فیوچرز', 'To Futures') },
          { id: 'from', label: tr('به Sepex', 'To Sepex') },
        ]}
      />
      {!info || !funds.loaded ? (
        <p className="py-10 text-center text-sm text-slate-500">{tr('در حال بارگذاری…', 'Loading…')}</p>
      ) : direction === 'to' ? (
        <ToFuturesForm funds={funds} info={info} connected={state.address} />
      ) : (
        <FromFuturesForm funds={funds} info={info} reload={load} />
      )}
    </div>
  );
}

/** What the exchange answers when a transfer cannot start. */
function transferError(err: unknown): string {
  const e = err as { code?: number | string; message?: string } | null;
  if (e?.code === 34) return tr('یک انتقال دیگر در جریان است. چند ثانیه بعد دوباره امتحان کنید.', 'Another transfer is in progress. Try again in a few seconds.');
  if (e?.code === 17) return tr('یک برداشت در جریان است. بعد از تمام شدن آن دوباره امتحان کنید.', 'A withdrawal is in progress. Try again when it is done.');
  if (e?.code === 4001 || /reject|denied|cancel/i.test(e?.message ?? '')) return tr('امضا در کیف پول لغو شد. چیزی منتقل نشد.', 'The signature was cancelled in the wallet. Nothing was moved.');
  return e?.message || tr('انتقال انجام نشد.', 'The transfer failed.');
}

const WAIT_MS = 150_000;

/** Futures -> Sepex: one wallet signature; the server credits the owner of the sending wallet. */
function FromFuturesForm({ funds, info, reload }: { funds: ExchangeFunds; info: FuturesInfo; reload: () => Promise<FuturesInfo | null> }) {
  const L = tr;
  const { state } = useAccount();
  const { transfer } = useInternalTransfer();
  const assets = info.assets.filter((a) => a.fromFutures);
  const [asset, setAsset] = useState('');
  const a = assets.find((x) => x.code === asset) ?? assets[0];
  const max = useMaxWithdrawal(a?.token ?? 'USDC');
  const [amount, setAmount] = useState('');
  const [step, setStep] = useState<'idle' | 'signing' | 'arriving'>('idle');
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error' | 'warn'; text: string } | null>(null);
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
    };
  }, []);

  if (!a || !info.accountId) return <Notice kind="warn">{L('انتقال از فیوچرز فعلاً فعال نیست.', 'Transfers from Futures are not available right now.')}</Notice>;
  if (state.status < AccountStatusEnum.EnableTrading || !state.address) {
    return <Notice kind="warn">{L('اول کیف پول خود را در فیوچرز وصل و معامله را فعال کنید.', 'Connect your wallet in Futures and enable trading first.')}</Notice>;
  }
  if (state.mainAccountId && state.accountId !== state.mainAccountId) {
    return <Notice kind="warn">{L('از حساب فرعی نمی‌شود به Sepex انتقال داد. اول به حساب اصلی فیوچرز بروید.', 'A sub-account cannot send to Sepex. Switch to your main Futures account first.')}</Notice>;
  }
  const wallet = state.address.toLowerCase();
  if (!funds.wallets.some((w) => w.chain === 'BSC' && w.raw.toLowerCase() === wallet)) {
    return <LinkWallet funds={funds} text={L('این کیف پول را یک بار با امضای رایگان تأیید کنید، تا پولی که از فیوچرز می‌فرستید به حساب Sepex شما بنشیند.', 'Verify this wallet once with a free signature, so that money you send from Futures is credited to your Sepex account.')} />;
  }

  // the exchange counts 6 decimals
  const units = parseUnits(amount || '0', 6);
  const maxUnits = parseUnits(Math.max(0, Number(max) || 0).toFixed(8).slice(0, -2), 6) ?? 0n;
  const min = BigInt(a.minFrom);
  const tooLow = units !== null && units > 0n && (parseUnits(amount, a.decimals) ?? 0n) < min;
  const tooHigh = units !== null && units > maxUnits;
  const busy = step !== 'idle';

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    setStep('signing');
    try {
      const before = new Set(((await reload()) ?? info).recent.map((r) => r.id));
      // noted first, so the money is found even if this page is closed right after the signature
      const noted = await authedPost('/api/futures/check', {});
      if (!noted.ok) throw new Error(noted.data.error || 'Sepex did not answer');
      await transfer({ token: a.token, receiver: info.accountId!, amount: formatUnits(units!, 6).replace(/,/g, ''), decimals: 6 });
      setStep('arriving');
      setAmount('');
      const until = Date.now() + WAIT_MS;
      for (let i = 0; Date.now() < until && !gone.current; i++) {
        if (i % 3 === 0) void authedPost('/api/futures/check', {}).catch(() => undefined);
        await new Promise((r) => setTimeout(r, 6000));
        const row = (await reload())?.recent.find((r) => !before.has(r.id));
        if (!row) continue;
        if (row.status === 'credited') setMsg({ kind: 'ok', text: L('{0} به حساب Sepex شما رسید.', '{0} arrived in your Sepex account.', `${formatUnits(row.amount, a.decimals, 6)} ${row.asset}`) });
        else setMsg({ kind: 'warn', text: L('رسید، ولی پشتیبانی باید آن را بررسی کند.', 'It arrived, but our team has to check it.') });
        void funds.load();
        return;
      }
      setMsg({ kind: 'warn', text: L('فرستاده شد. کمی بیشتر طول کشیده و خودکار به حساب Sepex شما می‌نشیند؛ دوباره نفرستید.', 'Sent. It is taking a little longer and will be credited to your Sepex account automatically; do not send it again.') });
    } catch (err) {
      setMsg({ kind: 'error', text: transferError(err) });
    } finally {
      setStep('idle');
    }
  };

  return (
    <form onSubmit={submit} className="space-y-4">
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
      {assets.length > 1 && <AssetChips codes={assets.map((x) => x.code)} value={a.code} onChange={setAsset} />}
      <AmountBox
        label={L('مقدار', 'Amount')}
        value={amount}
        onChange={setAmount}
        symbol={a.code}
        balanceLabel={`${L('قابل انتقال', 'Available')} ${formatUnits(maxUnits, 6)}`}
        onMax={() => setAmount(formatUnits(maxUnits, 6).replace(/,/g, ''))}
      />
      <DetailRows
        rows={[
          [L('از', 'From'), <span key="f">{L('فیوچرز', 'Futures')} <bdi className="font-mono-num text-slate-400">{shortAddr(state.address)}</bdi></span>],
          [L('کارمزد', 'Fee'), <span key="fee" className="text-emerald-300">{L('رایگان', 'Free')}</span>],
          [L('امضای کیف پول', 'Wallet signature'), L('یک بار، بدون گاز', 'Once, no gas')],
          [L('زمان', 'Speed'), L('حدود یک دقیقه', 'About a minute')],
        ]}
      />
      {maxUnits === 0n && (
        <Notice kind="warn">
          {L('فقط {0} منتقل می‌شود. اگر موجودی فیوچرز شما توکن دیگری است، اول آن را در پورتفولیوی فیوچرز تبدیل کنید.', 'Only {0} can be moved. If your Futures balance is another token, convert it in the Futures portfolio first.', assets.map((x) => x.code).join(', '))}
        </Notice>
      )}
      {tooLow && <Notice kind="warn">{L('حداقل انتقال: {0}', 'Minimum transfer: {0}', `${formatUnits(min, a.decimals, 6)} ${a.code}`)}</Notice>}
      <PrimaryButton disabled={busy || !units || tooLow || tooHigh}>
        {step === 'signing'
          ? L('در انتظار امضا…', 'Waiting for the signature…')
          : step === 'arriving'
            ? L('فرستاده شد، در راه Sepex…', 'Sent, on its way to Sepex…')
            : tooHigh
              ? L('موجودی کافی نیست', 'Insufficient balance')
              : L('انتقال به Sepex', 'Transfer to Sepex')}
      </PrimaryButton>
    </form>
  );
}

/** A line above the SDK's own deposit and withdraw forms, which cost gas or a fee. */
function FreeWay({ direction, close }: { direction: FuturesTransferDirection; close?: () => void }) {
  const on = useFuturesTransferOn();
  if (!on[direction]) return null;
  return (
    <button
      type="button"
      onClick={() => {
        close?.();
        openFuturesTransfer(direction);
      }}
      className="mb-4 flex min-h-[44px] w-full cursor-pointer items-center gap-3 rounded-xl border border-brand-500/40 bg-brand-500/10 px-3 py-2 text-start text-sm font-semibold text-white hover:bg-brand-500/20"
    >
      <ArrowLeftRight className="h-4 w-4 shrink-0 text-brand-300" />
      <span className="flex-1">{direction === 'to' ? tr('از موجودی Sepex خود واریز کنید', 'Deposit from your Sepex balance') : tr('به موجودی Sepex خود برداشت کنید', 'Withdraw to your Sepex balance')}</span>
      <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs text-emerald-300">{tr('رایگان', 'Free')}</span>
    </button>
  );
}

export const futuresTransferPlugin: OrderlyPlugin = {
  id: 'sepex-futures-transfer',
  interceptors: [
    createInterceptor('Deposit.DepositForm', (Original, props) => (
      <>
        <FreeWay direction="to" close={(props as { close?: () => void }).close} />
        <Original {...props} />
      </>
    )),
    createInterceptor('Deposit.WithdrawForm', (Original, props) => (
      <>
        <FreeWay direction="from" close={(props as { close?: () => void }).close} />
        <Original {...props} />
      </>
    )),
  ],
};
