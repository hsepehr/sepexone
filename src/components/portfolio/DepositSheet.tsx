import React, { useEffect, useState } from 'react';
import { ArrowDownToLine, Check, Copy, ShieldCheck, Wallet } from 'lucide-react';
import { authedPost } from '../../firebase';
import { formatUnits, parseUnits, toInput } from '../../lib/units';
import { Notice, PrimaryButton, Segmented, Sheet } from './Sheet';
import { AmountBox, AssetChips, DetailRows } from './AssetChips';
import { fmtUsd, shortAddr, useAssetMeta } from './assetMeta';
import type { ExchangeFunds } from './useExchangeFunds';
import type { TonVerify } from './useTonVerify';
import type { EvmVerify } from './useEvmVerify';
import { BscDepositPanel } from './BscDepositPanel';
import { NetworkPicker } from './NetworkPicker';
import type { PendingDeposits } from './usePendingDeposits';
import { maxDeposit, useWalletBalances } from './useWalletBalances';
import { tr } from '../../i18n';

export function DepositSheet({
  open,
  onClose,
  funds,
  ton,
  evm,
  pending,
}: {
  open: boolean;
  onClose: () => void;
  funds: ExchangeFunds;
  ton: TonVerify;
  evm: EvmVerify;
  pending: PendingDeposits;
}) {
  const L = tr;
  const meta = useAssetMeta();
  const { depositInfo, depositUnavailable, wallets } = funds;
  const [network, setNetwork] = useState<'TON' | 'BSC'>('TON');
  const bscOn = Boolean(funds.bscInfo?.depositAddress && funds.bscInfo.assets.some((a) => a.depositsEnabled));
  const [method, setMethod] = useState<'wallet' | 'address'>('wallet');
  const [asset, setAsset] = useState('GRAM');
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const assets = depositInfo?.assets || [];
  useEffect(() => {
    if (assets.length && !assets.some((a) => a.code === asset)) setAsset(assets[0].code);
  }, [assets, asset]);
  useEffect(() => {
    if (!open) {
      setMsg(null);
      setCopied(false);
      setSent(false);
    }
  }, [open]);

  // Once the deposit is signed there is nothing left to do here: the card closes and Activity shows the rest.
  const [sent, setSent] = useState(false);
  useEffect(() => {
    if (!sent) return;
    const t = setTimeout(onClose, 2500);
    return () => clearTimeout(t);
  }, [sent, onClose]);

  const info = assets.find((a) => a.code === asset);
  const dec = info?.decimals ?? 9;
  const balances = useWalletBalances('TON', ton.connectedWallet, open && network === 'TON');
  const inWallet = balances?.[asset];
  const units = parseUnits(amount || '0', dec);
  const tooHigh = units !== null && inWallet !== undefined && units > inWallet;
  const tooLow = units !== null && units > 0n && units < BigInt(info?.minDeposit || '0');
  const usd = units ? meta.price(asset) * Number(toInput(units, dec)) : 0;

  // The server scans the deposit address on its own only every 30 minutes (to keep the database asleep), so
  // after a transfer we ask it to look now, a few times while TON confirms it.
  const [checking, setChecking] = useState(false);
  const checkNow = async () => {
    await authedPost('/api/deposits/check', {}).catch(() => undefined);
    await funds.load();
  };
  const checkSoon = () => {
    for (const ms of [12_000, 30_000, 60_000, 120_000]) setTimeout(() => void checkNow(), ms);
  };
  const checkByHand = async () => {
    setChecking(true);
    try {
      await checkNow();
      setMsg({
        kind: 'ok',
        text: L('بررسی شد. اگر انتقال روی شبکه ثبت شده باشد، به موجودی اضافه شده است؛ اگر نه، یک دقیقه بعد دوباره بزنید.', 'Checked. If the transfer is confirmed on TON it is now in your balance; otherwise try again in a minute.'),
      });
      checkSoon();
    } finally {
      setChecking(false);
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    if (!ton.connectedWallet || !ton.connectedIsVerified) {
      await ton.verifyWallet();
      return;
    }
    setBusy(true);
    try {
      const r = await authedPost<{
        message?: { address: string; amount: string; payload?: string };
      }>('/api/deposit/prepare', {
        asset,
        amount,
        walletAddress: ton.connectedWallet,
      });
      if (!r.ok || !r.data.message) throw new Error(r.data.error || 'Could not prepare deposit');
      await ton.tonConnectUI.sendTransaction({
        validUntil: Math.floor(Date.now() / 1000) + 300,
        messages: [r.data.message],
      });
      setMsg({
        kind: 'ok',
        text: L('انتقال امضا شد. بعد از ثبت روی شبکه TON (معمولاً کمتر از یک دقیقه) به موجودی شما اضافه می‌شود.', 'Transfer signed. It is credited once TON confirms it (usually under a minute).'),
      });
      pending.add({ network: 'TON', asset, amount: String(units ?? 0n), hash: null });
      setAmount('');
      setSent(true);
    } catch (err) {
      setMsg({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  const copy = () => {
    if (!depositInfo) return;
    void navigator.clipboard?.writeText(depositInfo.address);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={L('واریز', 'Deposit')}
      subtitle={
        network === 'BSC'
          ? L('واریز به حساب صرافی از شبکه BNB Smart Chain (BEP20)', 'Fund your exchange account on BNB Smart Chain (BEP20)')
          : L('واریز به حساب صرافی از شبکه TON', 'Fund your exchange account on TON')
      }
      icon={<ArrowDownToLine className="w-5 h-5 text-emerald-400" />}
    >
      {funds.bscInfo && (
        <div className="mb-4">
          <NetworkPicker
            value={network}
            onChange={setNetwork}
            label={L('شبکه', 'Network')}
            offLabel={L('خاموش', 'off')}
            isOff={(n) => (n === 'BSC' ? !bscOn : !depositInfo)}
          />
        </div>
      )}
      {network === 'BSC' ? (
        <BscDepositPanel funds={funds} evm={evm} pending={pending} onSent={() => setSent(true)} />
      ) : (
      <div className="space-y-4">
        {depositUnavailable && <Notice kind="warn">{depositUnavailable}</Notice>}
        {ton.verifyMsg && <Notice kind={ton.verifyMsg.kind}>{ton.verifyMsg.text}</Notice>}
        {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}

        {!depositInfo ? (
          !depositUnavailable && (
            <div className="py-10 text-center text-sm text-slate-500">{L('در حال بارگذاری…', 'Loading…')}</div>
          )
        ) : (
          <>
            <Segmented
              value={method}
              onChange={setMethod}
              options={[
                {
                  id: 'wallet',
                  label: (
                    <>
                      <Wallet className="w-4 h-4" />
                      {L('از کیف پول', 'From wallet')}
                    </>
                  ),
                },
                {
                  id: 'address',
                  label: (
                    <>
                      <Copy className="w-4 h-4" />
                      {L('آدرس واریز', 'Deposit address')}
                    </>
                  ),
                },
              ]}
            />

            <div className="space-y-2">
              <div className="text-xs text-slate-400">{L('دارایی', 'Asset')}</div>
              <AssetChips
                codes={assets.map((a) => a.code)}
                value={asset}
                onChange={setAsset}
                hint={(c) => (balances?.[c] ? formatUnits(balances[c], assets.find((a) => a.code === c)?.decimals ?? 9, 2) : undefined)}
              />
            </div>

            {method === 'wallet' ? (
              <form onSubmit={submit} className="space-y-3">
                <AmountBox
                  label={L('مقدار واریز', 'Amount')}
                  value={amount}
                  onChange={setAmount}
                  symbol={asset}
                  balanceLabel={ton.connectedWallet ? `${L('در کیف پول', 'In wallet')} ${!balances ? '…' : inWallet === undefined ? '—' : formatUnits(inWallet, dec, 6)}` : undefined}
                  onMax={inWallet ? () => setAmount(toInput(maxDeposit(asset, inWallet, dec), dec)) : undefined}
                  usd={usd > 0 ? `≈ ${fmtUsd(usd)}` : undefined}
                />
                <DetailRows
                  rows={[
                    [
                      L('کیف پول مبدأ', 'From wallet'),
                      ton.connectedWallet ? (
                        <span className="flex items-center gap-1.5 font-mono-num" dir="ltr">
                          {shortAddr(wallets.find((w) => w.raw.toLowerCase() === ton.connectedWallet.toLowerCase())?.address || ton.connectedWallet)}
                          {ton.connectedIsVerified ? (
                            <ShieldCheck className="w-4 h-4 text-emerald-400" />
                          ) : (
                            <span className="text-[11px] text-amber-300 font-sans">{L('تأییدنشده', 'unverified')}</span>
                          )}
                        </span>
                      ) : (
                        <span className="text-slate-500">{L('وصل نیست', 'Not connected')}</span>
                      ),
                    ],
                    [
                      L('حداقل واریز', 'Minimum deposit'),
                      <span className="font-mono-num" dir="ltr">{formatUnits(info?.minDeposit || '0', dec, 6)} {asset}</span>,
                    ],
                  ]}
                />
                <PrimaryButton disabled={busy || sent || (ton.connectedIsVerified && (!units || tooHigh || tooLow))}>
                  {busy
                    ? L('در انتظار امضا…', 'Waiting for signature…')
                    : ton.connectedIsVerified
                    ? tooHigh
                      ? L('موجودی کیف پول کافی نیست', 'Not enough in your wallet')
                      : tooLow
                      ? L('کمتر از حداقل واریز است.', 'Below the minimum deposit.')
                      : L('واریز', 'Deposit')
                    : L('اتصال و تأیید کیف پول', 'Connect & verify wallet')}
                </PrimaryButton>
              </form>
            ) : (
              <div className="space-y-3">
                <button
                  type="button"
                  onClick={copy}
                  className="w-full p-4 bg-[#0B0F19] border border-slate-800/80 hover:border-slate-600 rounded-[22px] text-start cursor-pointer transition-colors"
                >
                  <div className="flex items-center justify-between text-xs text-slate-400 mb-2">
                    <span>{L('آدرس واریز صرافی (TON)', 'Exchange deposit address (TON)')}</span>
                    <span className={`flex items-center gap-1 font-semibold ${copied ? 'text-emerald-300' : 'text-sky-300'}`}>
                      {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                      {copied ? L('کپی شد', 'Copied') : L('کپی', 'Copy')}
                    </span>
                  </div>
                  <div className="font-mono-num text-sm text-white break-all leading-relaxed" dir="ltr">
                    {depositInfo.address}
                  </div>
                </button>
                <Notice kind="warn">
                  {L('انتقال عادی است و memo لازم ندارد. واریز از روی کیف پول فرستنده شناخته می‌شود، پس فقط از کیف پولی بفرستید که تأیید کرده‌اید. اگر از کیف پول تأییدنشده فرستادید، بعد از تأیید همان کیف پول خودکار به حسابتان می‌آید.', 'A normal transfer, no memo needed. Deposits are recognised by the sending wallet, so send from a wallet you verified. If you sent from an unverified wallet, verify it and the deposit is credited automatically.')}
                </Notice>
                <div className="text-xs text-slate-400" dir="ltr">
                  {assets.map((a) => `${a.code} min ${formatUnits(a.minDeposit || '0', a.decimals, 6)}`).join(' · ')}
                </div>
                <PrimaryButton type="button" onClick={() => void checkByHand()} disabled={checking}>
                  {checking ? L('در حال بررسی…', 'Checking…') : L('فرستادم، بررسی کن', 'I sent it, check now')}
                </PrimaryButton>
              </div>
            )}

            <div className="flex items-center justify-between gap-3 pt-1 text-xs">
              <span className="text-slate-500">
                {wallets.length > 0
                  ? L('{0} کیف پول تأییدشده', '{0} verified wallet(s)', wallets.length)
                  : L('هنوز کیف پولی تأیید نشده', 'No verified wallet yet')}
              </span>
              <button
                type="button"
                onClick={() => void ton.verifyWallet()}
                className="flex items-center gap-1 text-sky-300 hover:text-sky-200 font-semibold cursor-pointer"
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                {L('تأیید کیف پول دیگر', 'Verify another wallet')}
              </button>
            </div>
          </>
        )}
      </div>
      )}
    </Sheet>
  );
}
