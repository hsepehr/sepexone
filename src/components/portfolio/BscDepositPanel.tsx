import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy, ShieldCheck, Wallet } from 'lucide-react';
import { authedPost } from '../../firebase';
import { formatUnits, parseUnits, toInput } from '../../lib/units';
import { Notice, PrimaryButton, Segmented } from './Sheet';
import { AmountBox, AssetChips, DetailRows } from './AssetChips';
import { fmtUsd, shortAddr, useAssetMeta } from './assetMeta';
import type { BscAssetInfo, ExchangeFunds } from './useExchangeFunds';
import type { EvmVerify } from './useEvmVerify';
import type { PendingDeposits } from './usePendingDeposits';
import { maxDeposit, useWalletBalances } from './useWalletBalances';
import { tr } from '../../i18n';

interface ClaimResult {
  status: 'pending' | 'done';
  confirmations?: number;
  deposits: Array<{ asset: string; amount: string; status: string; owner: 'you' | 'other' | 'unverified' }>;
}

/** Ledger units the user typed -> on-chain units of the BEP20 token. */
function toOnchain(human: string, a: BscAssetInfo): bigint | null {
  const v = parseUnits(human || '0', a.decimals);
  if (v === null) return null;
  const d = a.onchainDecimals - a.decimals;
  return d >= 0 ? v * 10n ** BigInt(d) : v / 10n ** BigInt(-d);
}

/** BNB Smart Chain (BEP20) deposit: from the verified wallet, or to the address and then by tx hash. */
export function BscDepositPanel({ funds, evm, pending, onSent }: { funds: ExchangeFunds; evm: EvmVerify; pending: PendingDeposits; onSent: () => void }) {
  const L = tr;
  const meta = useAssetMeta();
  const info = funds.bscInfo;
  const assets = (info?.assets || []).filter((a) => a.depositsEnabled);
  const [method, setMethod] = useState<'wallet' | 'address'>('wallet');
  const [asset, setAsset] = useState('USDT');
  const [amount, setAmount] = useState('');
  const [txHash, setTxHash] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error' | 'warn'; text: string } | null>(null);
  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach((t) => window.clearTimeout(t)), []);
  useEffect(() => {
    if (assets.length && !assets.some((a) => a.code === asset)) setAsset(assets[0].code);
  }, [assets, asset]);
  const a = assets.find((x) => x.code === asset);
  const dec = a?.decimals ?? 6;
  const balances = useWalletBalances('BSC', evm.connectedWallet, true);
  const inWallet = balances?.[asset];
  const typed = parseUnits(amount || '0', dec);
  const tooHigh = typed !== null && inWallet !== undefined && typed > inWallet;
  const tooLow = typed !== null && typed > 0n && typed < BigInt(a?.minDeposit || '0');
  const usd = typed ? meta.price(asset) * Number(toInput(typed, dec)) : 0;
  const bscWallets = funds.wallets.filter((w) => w.chain === 'BSC');

  const describe = (r: ClaimResult): { kind: 'ok' | 'warn'; text: string } => {
    if (r.status === 'pending') {
      return {
        kind: 'warn',
        text: L('تراکنش هنوز تأیید کافی ندارد ({0} از {1}). چند ثانیه بعد خودکار دوباره بررسی می‌شود.', 'Waiting for confirmations ({0} of {1}). It is checked again automatically.', r.confirmations || 0, info?.confirmations || 15),
      };
    }
    const parts = r.deposits.map((d) => {
      const dec = funds.decimalsOf(d.asset);
      const amt = `${formatUnits(d.amount, dec, 6)} ${d.asset}`;
      if (d.status === 'credited') return d.owner === 'other' ? L('{0} به حساب صاحب کیف پول فرستنده واریز شد', "{0} credited to the sending wallet's owner", amt) : L('{0} به موجودی شما اضافه شد', '{0} added to your balance', amt);
      if (d.status === 'unmatched') return L('{0} رسید؛ کیف پول فرستنده را تأیید کنید تا به حسابتان بیاید', '{0} arrived; verify the sending wallet to receive it', amt);
      if (d.status === 'below_minimum') return L('{0} کمتر از حداقل واریز است', '{0} is below the minimum deposit', amt);
      return L('{0}: واریز این دارایی فعلاً بسته است', '{0}: deposits of this asset are closed', amt);
    });
    return { kind: r.deposits.every((d) => d.status === 'credited') ? 'ok' : 'warn', text: parts.join(' · ') };
  };

  const claim = async (hash: string, auto: boolean) => {
    const r = await authedPost<ClaimResult>('/api/bsc/deposits/claim', { txHash: hash });
    if (!r.ok) {
      // A just-sent tx may not be visible to the node yet: keep trying quietly.
      if (!auto) setMsg({ kind: 'error', text: r.data.error || L('واریز بررسی نشد.', 'Could not check the deposit.') });
      return false;
    }
    setMsg(describe(r.data));
    if (r.data.status === 'done') {
      void funds.load();
      if (r.data.deposits.length && r.data.deposits.every((d) => d.status === 'credited' && d.owner === 'you')) onSent();
      return true;
    }
    return false;
  };

  // After sending, BSC needs ~15 blocks (under a minute); check a few times, then stop.
  const claimSoon = (hash: string) => {
    timers.current.forEach((t) => window.clearTimeout(t));
    timers.current = [];
    let done = false;
    for (const ms of [20_000, 45_000, 90_000, 180_000, 300_000]) {
      timers.current.push(
        window.setTimeout(async () => {
          if (!done) done = await claim(hash, true).catch(() => false);
        }, ms)
      );
    }
  };

  const submitWallet = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    if (!evm.connectedWallet || !evm.connectedIsVerified) {
      await evm.verifyWallet();
      return;
    }
    if (!a || !info?.depositAddress) return;
    const units = toOnchain(amount, a);
    if (!units || units <= 0n) return;
    setBusy(true);
    try {
      const hash = await evm.sendDeposit(info.depositAddress, a.contract, units);
      pending.add({ network: 'BSC', asset, amount: String(typed ?? 0n), hash });
      setAmount('');
      setMsg({
        kind: 'ok',
        text: L('تراکنش فرستاده شد. بعد از تأیید شبکه BSC (معمولاً کمتر از یک دقیقه) به موجودی شما اضافه می‌شود.', 'Sent. It is credited once BNB Smart Chain confirms it (usually under a minute).'),
      });
      onSent();
    } catch (err) {
      setMsg({ kind: 'error', text: err instanceof Error ? err.message.split('\n')[0] : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const checkHash = async () => {
    setMsg(null);
    setBusy(true);
    try {
      const h = txHash.trim();
      if (!(await claim(h, false))) claimSoon(h);
    } finally {
      setBusy(false);
    }
  };

  if (!info?.depositAddress || !assets.length) {
    return <Notice kind="warn">{L('واریز از شبکه BNB Chain (BEP20) هنوز فعال نشده است.', 'Deposits on BNB Chain (BEP20) are not enabled yet.')}</Notice>;
  }

  return (
    <div className="space-y-4">
      {evm.verifyMsg && <Notice kind={evm.verifyMsg.kind}>{evm.verifyMsg.text}</Notice>}
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
      <Segmented
        value={method}
        onChange={setMethod}
        options={[
          { id: 'wallet', label: (<><Wallet className="w-4 h-4" />{L('از کیف پول', 'From wallet')}</>) },
          { id: 'address', label: (<><Copy className="w-4 h-4" />{L('آدرس واریز', 'Deposit address')}</>) },
        ]}
      />
      <div className="space-y-2">
        <div className="text-xs text-slate-400">{L('دارایی (BEP20)', 'Asset (BEP20)')}</div>
        <AssetChips
          codes={assets.map((x) => x.code)}
          value={asset}
          onChange={setAsset}
          hint={(c) => (balances?.[c] ? formatUnits(balances[c], assets.find((x) => x.code === c)?.decimals ?? 6, 4) : undefined)}
        />
      </div>

      {method === 'wallet' ? (
        <form onSubmit={submitWallet} className="space-y-3">
          <AmountBox
            label={L('مقدار واریز', 'Amount')}
            value={amount}
            onChange={setAmount}
            symbol={asset}
            balanceLabel={evm.connectedWallet ? `${L('در کیف پول', 'In wallet')} ${!balances ? '…' : inWallet === undefined ? '—' : formatUnits(inWallet, dec, 6)}` : undefined}
            onMax={inWallet ? () => setAmount(toInput(maxDeposit(asset, inWallet, dec), dec)) : undefined}
            usd={usd > 0 ? `≈ ${fmtUsd(usd)}` : undefined}
          />
          <DetailRows
            rows={[
              [
                L('کیف پول مبدأ', 'From wallet'),
                evm.connectedWallet ? (
                  <span className="flex items-center gap-1.5 font-mono-num" dir="ltr">
                    {shortAddr(evm.connectedWallet)}
                    {evm.connectedIsVerified ? (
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
                <span className="font-mono-num" dir="ltr">{formatUnits(a?.minDeposit || '0', dec, 6)} {asset}</span>,
              ],
            ]}
          />
          <PrimaryButton disabled={busy || evm.verifying || (evm.connectedIsVerified && (!typed || tooHigh || tooLow))}>
            {busy || evm.verifying
              ? L('در انتظار امضا…', 'Waiting for signature…')
              : !evm.connectedWallet
              ? L('اتصال کیف پول BSC', 'Connect BSC wallet')
              : evm.connectedIsVerified
              ? tooHigh
                ? L('موجودی کیف پول کافی نیست', 'Not enough in your wallet')
                : tooLow
                ? L('کمتر از حداقل واریز است.', 'Below the minimum deposit.')
                : L('واریز', 'Deposit')
              : L('تأیید کیف پول با امضا (رایگان)', 'Verify wallet by signature (free)')}
          </PrimaryButton>
        </form>
      ) : (
        <div className="space-y-3">
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(info.depositAddress!);
              setCopied(true);
              setTimeout(() => setCopied(false), 1800);
            }}
            className="w-full p-4 bg-[#0B0F19] border border-slate-800/80 hover:border-slate-600 rounded-[22px] text-start cursor-pointer transition-colors"
          >
            <div className="flex items-center justify-between text-xs text-slate-400 mb-2">
              <span>{L('آدرس واریز صرافی (BNB Smart Chain / BEP20)', 'Exchange deposit address (BNB Smart Chain / BEP20)')}</span>
              <span className={`flex items-center gap-1 font-semibold ${copied ? 'text-emerald-300' : 'text-sky-300'}`}>
                {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                {copied ? L('کپی شد', 'Copied') : L('کپی', 'Copy')}
              </span>
            </div>
            <div className="font-mono-num text-sm text-white break-all leading-relaxed" dir="ltr">{info.depositAddress}</div>
          </button>
          <Notice kind="warn">
            {L('فقط از شبکه BNB Smart Chain (BEP20) بفرستید؛ شبکه‌های دیگر (ERC20، TRC20) از دست می‌روند. از کیف پولی بفرستید که تأیید کرده‌اید (از صرافی‌ها نفرستید). بعد از ارسال، هش تراکنش (TxID) را این‌جا بگذارید.', 'Send on BNB Smart Chain (BEP20) only; other networks (ERC20, TRC20) are lost. Send from a wallet you verified (not from an exchange). Then paste the transaction hash (TxID) here.')}
          </Notice>
          <div className="text-xs text-slate-400" dir="ltr">
            {assets.map((x) => `${x.code} min ${formatUnits(x.minDeposit || '0', x.decimals, 6)}`).join(' · ')}
          </div>
          <input
            value={txHash}
            onChange={(e) => setTxHash(e.target.value)}
            dir="ltr"
            placeholder="0x… (TxID)"
            className="w-full px-4 py-3 bg-[#0B0F19] border border-slate-800/80 rounded-2xl text-sm text-white placeholder:text-slate-600 focus:outline-none focus:border-slate-600 font-mono-num"
          />
          <PrimaryButton type="button" onClick={() => void checkHash()} disabled={busy || !/^0x[0-9a-fA-F]{64}$/.test(txHash.trim())}>
            {busy ? L('در حال بررسی…', 'Checking…') : L('فرستادم، بررسی کن', 'I sent it, check now')}
          </PrimaryButton>
        </div>
      )}

      <div className="flex items-center justify-between gap-3 pt-1 text-xs">
        <span className="text-slate-500">
          {bscWallets.length > 0
            ? L('{0} کیف پول BSC تأییدشده', '{0} verified BSC wallet(s)', bscWallets.length)
            : L('هنوز کیف پول BSC تأیید نشده', 'No verified BSC wallet yet')}
        </span>
        <button
          type="button"
          onClick={() => void evm.verifyWallet()}
          className="flex items-center gap-1 text-sky-300 hover:text-sky-200 font-semibold cursor-pointer"
        >
          <ShieldCheck className="w-3.5 h-3.5" />
          {evm.connectedWallet && !evm.connectedIsVerified ? L('تأیید این کیف پول', 'Verify this wallet') : L('اتصال/تأیید کیف پول', 'Connect / verify wallet')}
        </button>
      </div>
    </div>
  );
}
