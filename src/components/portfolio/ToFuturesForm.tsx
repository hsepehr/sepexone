import React, { useEffect, useMemo, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { securePost } from '../security/SecondFactor';
import { formatUnits, parseUnits } from '../../lib/units';
import { AmountBox, AssetChips, DetailRows } from './AssetChips';
import { shortAddr } from './assetMeta';
import { Notice, PrimaryButton } from './Sheet';
import type { ExchangeFunds, Withdrawal } from './useExchangeFunds';
import type { FuturesInfo } from './useFuturesInfo';
import { useEvmVerify } from './useEvmVerify';
import { dateLocale, tr } from '../../i18n';

/** One free signature that links the connected EVM wallet to the Sepex account. */
export function LinkWallet({ funds, text }: { funds: ExchangeFunds; text: string }) {
  const evm = useEvmVerify(funds.wallets, funds.load);
  return (
    <div className="space-y-3">
      <Notice kind="warn">{text}</Notice>
      {evm.verifyMsg && <Notice kind={evm.verifyMsg.kind}>{evm.verifyMsg.text}</Notice>}
      <PrimaryButton type="button" disabled={evm.verifying} onClick={() => void evm.verifyWallet()}>
        {evm.verifying ? tr('در انتظار امضا…', 'Waiting for the signature…') : evm.connectedWallet ? tr('تأیید کیف پول', 'Verify wallet') : tr('وصل کردن کیف پول', 'Connect wallet')}
      </PrimaryButton>
    </div>
  );
}

const errorText = (m: string) =>
  /no Futures account/.test(m)
    ? tr('این کیف پول هنوز حساب فیوچرز ندارد. اول فیوچرز را باز کنید و معامله را فعال کنید.', 'This wallet has no Futures account yet. Open Futures and enable trading first.')
    : /need identity verification/.test(m)
      ? tr('برای این انتقال، احراز هویت لازم است. آن را در پروفایل کامل کنید.', 'This transfer needs identity verification. Complete it in Profile.')
      : m;

/** Sepex balance -> the user's own Futures account. Sepex's account sends it, so the wallet signs nothing. */
export function ToFuturesForm({ funds, info, connected }: { funds: ExchangeFunds; info: FuturesInfo; connected?: string }) {
  const L = tr;
  const assets = useMemo(() => info.assets.filter((a) => a.toFutures), [info]);
  const wallets = useMemo(() => funds.wallets.filter((w) => w.chain === 'BSC'), [funds.wallets]);
  const [asset, setAsset] = useState('');
  const [amount, setAmount] = useState('');
  const [wallet, setWallet] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const a = assets.find((x) => x.code === asset) ?? assets[0];
  const now = connected?.toLowerCase();
  const to = wallets.find((w) => w.raw === wallet) ?? wallets.find((w) => w.raw.toLowerCase() === now) ?? wallets[0];
  useEffect(() => setMsg(null), [asset, wallet]);

  if (!a) return <Notice kind="warn">{L('انتقال به فیوچرز فعلاً فعال نیست.', 'Transfers to Futures are not available right now.')}</Notice>;
  if (funds.loaded && !to) {
    return (
      <LinkWallet
        funds={funds}
        text={L('کیف پولی را که با آن در فیوچرز معامله می‌کنید یک بار با امضای رایگان تأیید کنید. پول فقط به حساب فیوچرز خودتان می‌رود.', 'Verify the wallet you trade Futures with once, with a free signature. Money only goes to your own Futures account.')}
      />
    );
  }
  const balance = funds.available[a.code] || 0n;
  const units = parseUnits(amount || '0', a.decimals);
  const fee = BigInt(a.fee);
  const tooLow = units !== null && units > 0n && (units < BigInt(a.minTo) || units <= fee);
  const tooHigh = units !== null && units > balance;
  const when = (iso: string) => new Date(iso).toLocaleString(dateLocale('fa-IR', 'en-GB'), { weekday: 'long', hour: '2-digit', minute: '2-digit' });
  const waitUntil = to?.readyAt && new Date(to.readyAt).getTime() > Date.now() ? when(to.readyAt) : '';

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!to) return;
    setMsg(null);
    setBusy(true);
    try {
      const r = await securePost<{ withdrawal?: Withdrawal }>('/api/withdrawals', { asset: a.code, amount: amount.replace(/,/g, ''), toAddress: to.address, network: 'FUTURES' });
      if (!r.ok || !r.data.withdrawal) throw new Error(r.data.error || 'Transfer failed');
      const { status, availableAt } = r.data.withdrawal;
      setMsg({
        kind: 'ok',
        text:
          status === 'pending_delay'
            ? L('درخواست ثبت شد. این کیف پول تازه وصل شده است؛ برای امنیت شما انتقال بعد از {0} انجام می‌شود.', 'Request saved. This wallet was linked recently; for your security the transfer happens after {0}.', when(availableAt))
            : status === 'review'
              ? L('درخواست ثبت شد. پشتیبانی آن را بررسی می‌کند و بعد به فیوچرز می‌رود.', 'Request saved. Our team checks it first, then it goes to Futures.')
              : L('انجام شد. معمولاً در کمتر از یک دقیقه در حساب فیوچرز شما دیده می‌شود.', 'Done. It usually shows in your Futures account in less than a minute.'),
      });
      setAmount('');
      void funds.load();
    } catch (err) {
      setMsg({ kind: 'error', text: errorText(err instanceof Error ? err.message : String(err)) });
    } finally {
      setBusy(false);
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
        balanceLabel={`${L('موجودی', 'Bal')} ${formatUnits(balance, a.decimals, 6)}`}
        // Futures counts 6 decimals; the rest stays in the Sepex balance
        onMax={() => setAmount(formatUnits(balance, a.decimals, 6).replace(/,/g, ''))}
      />
      {wallets.length > 1 && (
        <div className="space-y-2">
          <div className="text-xs text-slate-400">{L('حساب فیوچرز کدام کیف پول؟', "Which wallet's Futures account?")}</div>
          <div className="flex flex-wrap gap-1.5" dir="ltr">
            {wallets.map((w) => (
              <button
                key={w.raw}
                type="button"
                onClick={() => setWallet(w.raw)}
                className={`flex items-center gap-1 rounded-full border px-2.5 py-1.5 text-xs font-mono-num cursor-pointer ${w === to ? 'border-brand-500/60 bg-brand-500/10 text-white' : 'border-slate-800 text-slate-300 hover:border-slate-600'}`}
              >
                <ShieldCheck className="h-3 w-3 text-emerald-400" />
                {shortAddr(w.address)}
              </button>
            ))}
          </div>
        </div>
      )}
      <DetailRows
        rows={[
          [L('به', 'To'), <span key="to">{L('فیوچرز', 'Futures')} <bdi className="font-mono-num text-slate-400">{to ? shortAddr(to.address) : '…'}</bdi></span>],
          [L('کارمزد', 'Fee'), fee > 0n ? <bdi key="fee">{formatUnits(fee, a.decimals, 6)} {a.code}</bdi> : <span key="fee" className="text-emerald-300">{L('رایگان', 'Free')}</span>],
          [L('امضای کیف پول', 'Wallet signature'), L('لازم نیست', 'Not needed')],
          [
            L('زمان', 'Speed'),
            waitUntil ? (
              <span key="t" className="text-amber-300">{L('بعد از {0} (کیف پول تازه)', 'After {0} (new wallet)', waitUntil)}</span>
            ) : funds.needsApproval ? (
              <span key="t" className="text-amber-300">{L('بعد از بررسی (اولین برداشت)', 'After a check (first withdrawal)')}</span>
            ) : (
              L('کمتر از یک دقیقه', 'Less than a minute')
            ),
          ],
        ]}
      />
      {tooLow && (
        <Notice kind="warn">
          {L('حداقل انتقال: {0}', 'Minimum transfer: {0}', `${formatUnits(a.minTo, a.decimals, 6)} ${a.code}`)}
        </Notice>
      )}
      <PrimaryButton disabled={busy || !to || !units || tooLow || tooHigh}>
        {busy ? L('در حال ارسال…', 'Sending…') : tooHigh ? L('موجودی کافی نیست', 'Insufficient balance') : L('انتقال به فیوچرز', 'Transfer to Futures')}
      </PrimaryButton>
    </form>
  );
}
