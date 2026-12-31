import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpFromLine, PenLine, ShieldAlert, ShieldCheck } from 'lucide-react';
import { securePost } from '../security/SecondFactor';
import { formatUnits, parseUnits, toInput } from '../../lib/units';
import { Notice, PrimaryButton, Sheet } from './Sheet';
import { NetworkPicker } from './NetworkPicker';
import { AmountBox, AssetChips, DetailRows } from './AssetChips';
import { fmtUsd, shortAddr, useAssetMeta } from './assetMeta';
import type { ExchangeFunds, Withdrawal } from './useExchangeFunds';
import type { TonVerify } from './useTonVerify';
import type { EvmVerify } from './useEvmVerify';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { dateLocale, tr } from '../../i18n';

const sameAddress = (network: 'TON' | 'BSC', a: string, b: string) => (network === 'BSC' ? a.toLowerCase() === b.toLowerCase() : a === b);

export function WithdrawSheet({
  open,
  onClose,
  funds,
  ton,
  evm,
  initialAsset,
}: {
  open: boolean;
  onClose: () => void;
  funds: ExchangeFunds;
  ton: TonVerify;
  evm: EvmVerify;
  initialAsset?: string;
}) {
  const L = tr;
  const meta = useAssetMeta();
  const { evmAddress, tonAddress } = useAuthBridge();
  const when = (iso: string) => new Date(iso).toLocaleString(dateLocale('fa-IR', 'en-GB'), { weekday: 'long', hour: '2-digit', minute: '2-digit' });
  const errorText = (m: string) => {
    if (!/need identity verification/.test(m)) return m;
    const limit = /above (\$[\d.]+) in (\d+) days/.exec(m);
    return limit
      ? tr('برای برداشت بیش از {0} در {1} روز، احراز هویت لازم است. آن را در پروفایل کامل کنید.', 'Withdrawals above {0} in {1} days need identity verification. Complete it in Profile.', limit[1], limit[2])
      : tr('برای برداشت، احراز هویت لازم است. آن را در پروفایل کامل کنید.', 'Withdrawals need identity verification. Complete it in Profile.');
  };
  const { wallets: allWallets, available, bscInfo } = funds;
  const [network, setNetwork] = useState<'TON' | 'BSC'>('TON');
  const bscAssets = useMemo(
    () =>
      (bscInfo?.assets || [])
        .filter((a) => a.withdrawalsEnabled)
        .map((a) => ({ code: a.code, decimals: a.decimals, fee: a.fee, min: a.min })),
    [bscInfo]
  );
  const wdAssets = network === 'BSC' ? bscAssets : funds.wdAssets;
  const wallets = useMemo(() => allWallets.filter((w) => (w.chain || 'TON') === network), [allWallets, network]);
  const [asset, setAsset] = useState('GRAM');
  const [amount, setAmount] = useState('');
  /** The user's own wallets on this network: those proven by signature, then the one that is only connected. */
  const own = useMemo(() => {
    const connected = network === 'BSC' ? evmAddress : tonAddress;
    const list = wallets.map((w) => ({ address: w.address, verified: true }));
    if (connected && !list.some((w) => sameAddress(network, w.address, connected))) list.push({ address: connected, verified: false });
    return list;
  }, [wallets, network, evmAddress, tonAddress]);
  const [address, setAddress] = useState('');
  /** the user is writing a destination of their own, so nothing fills the field for them */
  const [custom, setCustom] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  useEffect(() => {
    if (open && initialAsset && wdAssets.some((a) => a.code === initialAsset)) setAsset(initialAsset);
    if (!open) {
      setMsg(null);
      setCustom(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialAsset]);
  useEffect(() => {
    setCustom(false);
    setMsg(null);
  }, [network]);
  useEffect(() => {
    if (wdAssets.length && !wdAssets.some((a) => a.code === asset)) setAsset(wdAssets[0].code);
  }, [wdAssets, asset]);
  useEffect(() => {
    if (custom) return;
    // a wallet they picked stays picked when the list loads again
    setAddress((now) => (own.find((w) => sameAddress(network, w.address, now)) ?? own[0])?.address || '');
  }, [own, custom, network]);

  const info = wdAssets.find((a) => a.code === asset);
  const dec = info?.decimals ?? 9;
  const bal = available[asset] || 0n;
  const units = parseUnits(amount || '0', dec);
  const fee = BigInt(info?.fee || '0');
  const net = units !== null && units > fee ? units - fee : 0n;
  const linked = useMemo(
    () => wallets.find((w) => sameAddress(network, w.address, address.trim())),
    [wallets, address, network]
  );
  /** a wallet linked less than 24 hours ago: payouts to it wait until this time */
  const waitUntil = linked?.readyAt && new Date(linked.readyAt).getTime() > Date.now() ? when(linked.readyAt) : '';
  const tooLow = units !== null && units > 0n && info?.min && units < BigInt(info.min);
  const tooHigh = units !== null && units > bal;
  /** nothing would arrive: the network fee takes all of it (the server refuses this too) */
  const feeEatsAll = units !== null && units > 0n && units <= fee;
  /** their connected wallet, not proven yet: one signature makes later payouts to it instant */
  const proof = network === 'BSC' ? evm : ton;
  const provable = !linked && !!address.trim() && own.some((w) => !w.verified && w.address === address.trim());

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    setBusy(true);
    try {
      const r = await securePost<{ withdrawal?: Withdrawal }>('/api/withdrawals', {
        asset,
        amount: amount.replace(/,/g, ''),
        toAddress: address.trim(),
        network,
      });
      if (!r.ok || !r.data.withdrawal) throw new Error(r.data.error || 'Withdrawal failed');
      setMsg({
        kind: 'ok',
        text:
          r.data.withdrawal.status === 'pending_delay'
            ? r.data.withdrawal.toVerified
              ? L('درخواست ثبت شد. این کیف پول تازه وصل شده است؛ برای امنیت شما پرداخت بعد از {0} انجام می‌شود.', 'Request saved. This wallet was linked recently; for your security it is paid after {0}.', when(r.data.withdrawal.availableAt))
              : L('درخواست ثبت شد. چون آدرس مقصد با امضا تأیید نشده، پرداخت بعد از ۲۴ ساعت انجام می‌شود.', 'Request saved. The destination is not a verified wallet, so it is paid after a 24-hour delay.')
            : r.data.withdrawal.status === 'review'
              ? L('درخواست ثبت شد. پشتیبانی آن را بررسی می‌کند و بعد پرداخت می‌شود.', 'Request saved. Our team checks it first, then it is paid.')
              : L('درخواست ثبت شد و در صف پرداخت است.', 'Request saved and queued for payout.'),
      });
      setAmount('');
      void funds.load();
    } catch (err) {
      setMsg({
        kind: 'error',
        text: errorText(err instanceof Error ? err.message : String(err)),
      });
    } finally {
      setBusy(false);
    }
  };

  const addressBox = useRef<HTMLInputElement>(null);
  const chip = (on: boolean) => (on ? 'border-emerald-500/60 bg-emerald-500/10 text-white' : 'border-slate-800 text-slate-300 hover:border-slate-600');
  const usd = units ? meta.price(asset) * Number(formatUnits(units, dec).replace(/,/g, '')) : 0;

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={L('برداشت', 'Withdraw')}
      subtitle={
        network === 'BSC'
          ? L('ارسال از حساب صرافی به کیف پول BNB Smart Chain (BEP20)', 'Send from your exchange account to a BNB Smart Chain (BEP20) wallet')
          : L('ارسال از حساب صرافی به کیف پول TON', 'Send from your exchange account to a TON wallet')
      }
      icon={<ArrowUpFromLine className="w-5 h-5 text-sky-400" />}
    >
      {bscInfo && (
        <div className="mb-4">
          <NetworkPicker
            value={network}
            onChange={setNetwork}
            label={L('شبکه', 'Network')}
            offLabel={L('خاموش', 'off')}
            isOff={(n) => (n === 'BSC' ? bscAssets.length === 0 : funds.wdAssets.length === 0)}
          />
        </div>
      )}
      {wdAssets.length === 0 ? (
        <div className="py-10 text-center text-sm text-slate-500">
          {network === 'BSC'
            ? L('برداشت از شبکه BNB Chain هنوز فعال نشده است.', 'Withdrawals on BNB Chain are not enabled yet.')
            : L('برداشت فعلاً فعال نیست.', 'Withdrawals are not enabled yet.')}
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
          <div className="space-y-2">
            <div className="text-xs text-slate-400">{L('دارایی', 'Asset')}</div>
            <AssetChips
              codes={wdAssets.map((a) => a.code)}
              value={asset}
              onChange={setAsset}
              hint={(c) => {
                const b = available[c];
                const d = wdAssets.find((a) => a.code === c)?.decimals ?? 9;
                return b && b > 0n ? formatUnits(b, d, 2) : undefined;
              }}
            />
          </div>

          <AmountBox
            label={L('مقدار (با کارمزد)', 'Amount (incl. fee)')}
            value={amount}
            onChange={setAmount}
            symbol={asset}
            balanceLabel={`${L('موجودی', 'Bal')} ${formatUnits(bal, dec, 6)}`}
            onMax={() => setAmount(toInput(bal, dec))}
            usd={usd > 0 ? `≈ ${fmtUsd(usd)}` : undefined}
          />

          <div className="p-4 bg-[#0B0F19] rounded-[22px] border border-slate-800/80 focus-within:border-slate-600 space-y-2.5">
            <div className="text-xs text-slate-400">
              {network === 'BSC'
                ? L('آدرس مقصد (فقط BNB Smart Chain / BEP20)', 'Destination (BNB Smart Chain / BEP20 only)')
                : L('آدرس مقصد (TON)', 'Destination (TON)')}
            </div>
            <input
              ref={addressBox}
              value={address}
              onChange={(e) => {
                setCustom(true);
                setAddress(e.target.value);
              }}
              required
              dir="ltr"
              placeholder={network === 'BSC' ? '0x…' : 'UQ… / EQ…'}
              className="w-full bg-transparent text-sm text-white placeholder:text-slate-600 focus:outline-none font-mono-num"
            />
            <div className="flex flex-wrap gap-1.5">
              {own.map((w) => (
                <button
                  key={w.address}
                  type="button"
                  onClick={() => {
                    setCustom(false);
                    setAddress(w.address);
                  }}
                  className={`flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-mono-num border cursor-pointer ${chip(!custom && address === w.address)}`}
                  dir="ltr"
                >
                  {w.verified ? <ShieldCheck className="w-3 h-3 text-emerald-400" /> : <ShieldAlert className="w-3 h-3 text-amber-300" />}
                  {shortAddr(w.address)}
                </button>
              ))}
              {own.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setCustom(true);
                    setAddress('');
                    addressBox.current?.focus();
                  }}
                  className={`flex items-center gap-1 px-2.5 py-1 rounded-full text-xs border cursor-pointer ${chip(custom)}`}
                >
                  <PenLine className="w-3 h-3" />
                  {L('آدرس دیگر', 'Another address')}
                </button>
              )}
            </div>
          </div>

          <DetailRows
            rows={[
              [
                L('کارمزد شبکه', 'Network fee'),
                <span className="font-mono-num" dir="ltr">
                  {formatUnits(fee, dec, 6)} {asset}
                </span>,
              ],
              [
                L('دریافتی شما', 'You receive'),
                <span className="font-mono-num font-semibold" dir="ltr">
                  {formatUnits(net, dec, 6)} {asset}
                </span>,
              ],
              [
                L('زمان پرداخت', 'Arrival'),
                address.trim() ? (
                  waitUntil ? (
                    <span className="text-amber-300">{L('بعد از {0} (کیف پول تازه)', 'After {0} (new wallet)', waitUntil)}</span>
                  ) : linked && funds.needsApproval ? (
                    <span className="text-amber-300">{L('بعد از بررسی (اولین برداشت)', 'After a check (first withdrawal)')}</span>
                  ) : linked ? (
                    <span className="text-emerald-300">{L('فوری', 'Instant')}</span>
                  ) : (
                    <span className="text-amber-300">{L('۲۴ ساعت (آدرس تأییدنشده)', '24h (unverified address)')}</span>
                  )
                ) : (
                  '—'
                ),
              ],
            ]}
          />

          {provable && (
            <Notice kind="warn">
              {L('این کیف پول شما وصل است ولی با امضا تأیید نشده، پس هر برداشت به آن ۲۴ ساعت صبر می‌کند. یک بار تأیید کنید (رایگان)؛ ۲۴ ساعت بعد از تأیید، برداشت‌ها به آن دیگر این انتظار را ندارند.', 'This wallet of yours is connected but not verified by signature, so every withdrawal to it waits 24 hours. Verify it once (free); 24 hours after that, withdrawals to it no longer have this wait.')}{' '}
              <button type="button" onClick={() => void proof.verifyWallet()} className="font-semibold text-sky-300 hover:text-sky-200 underline cursor-pointer">
                {L('تأیید کیف پول', 'Verify wallet')}
              </button>
            </Notice>
          )}
          {proof.verifyMsg && <Notice kind={proof.verifyMsg.kind}>{proof.verifyMsg.text}</Notice>}

          {feeEatsAll && !tooLow && (
            <Notice kind="warn">
              {L('مقدار باید بیشتر از کارمزد شبکه ({0}) باشد؛ وگرنه چیزی به کیف پول شما نمی‌رسد.', 'The amount must be more than the network fee ({0}); otherwise nothing reaches your wallet.', `${formatUnits(fee, dec, 6)} ${asset}`)}
            </Notice>
          )}
          {tooLow && info?.min && (
            <Notice kind="warn">
              {L('حداقل برداشت: ', 'Minimum: ')}
              {formatUnits(info.min, dec, 6)} {asset}
            </Notice>
          )}

          <PrimaryButton
            tone="sky"
            disabled={busy || !amount || units === null || units <= 0n || tooHigh || !!tooLow || feeEatsAll || !address.trim()}
          >
            {busy
              ? L('در حال ثبت…', 'Submitting…')
              : tooHigh
              ? L('موجودی کافی نیست', 'Insufficient balance')
              : L('برداشت', 'Withdraw')}
          </PrimaryButton>
        </form>
      )}
    </Sheet>
  );
}
