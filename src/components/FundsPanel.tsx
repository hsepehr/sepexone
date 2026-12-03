import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowDownToLine, ArrowUpFromLine, Copy, ShieldCheck, Wallet } from 'lucide-react';
import { useTonConnectUI } from '@tonconnect/ui-react';
import { useAuthBridge } from '../context/AuthBridgeContext';
import { authedGet, authedPost } from '../firebase';

interface AssetInfo {
  code: string;
  decimals: number;
  fee?: string;
  min?: string;
  minDeposit?: string;
}
interface Withdrawal {
  id: string;
  asset: string;
  amount: string;
  netAmount: string;
  toAddress: string;
  toVerified: boolean;
  status: string;
  availableAt: string;
  txHash: string | null;
  createdAt: string;
}
interface BalanceRow {
  asset: string;
  kind: string;
  sub: string;
  balance: string;
}

function fromUnits(units: string | bigint, decimals: number, maxFrac = 6): string {
  const v = BigInt(units);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const int = abs / base;
  let frac = (abs % base).toString().padStart(decimals, '0').slice(0, maxFrac).replace(/0+$/, '');
  if (!frac) frac = '';
  return `${neg ? '-' : ''}${int.toLocaleString('en-US')}${frac ? `.${frac}` : ''}`;
}

const STATUS_FA: Record<string, string> = {
  pending_delay: 'تأخیر امنیتی ۲۴ ساعته',
  review: 'در انتظار بررسی',
  approved: 'در صف پرداخت',
  signing: 'در حال ارسال',
  completed: 'انجام شد',
  failed: 'نیاز به بررسی پشتیبانی',
  cancelled: 'لغو شد',
  rejected: 'رد شد (مبلغ برگشت)',
};

export function FundsPanel() {
  const { language, user, setAuthModalOpen } = useAuthBridge();
  const fa = language === 'fa';
  const [tonConnectUI] = useTonConnectUI();

  const [depositInfo, setDepositInfo] = useState<{ address: string; assets: AssetInfo[] } | null>(null);
  const [depAsset, setDepAsset] = useState('GRAM');
  const [depAmount, setDepAmount] = useState('');
  const [wdAssets, setWdAssets] = useState<AssetInfo[]>([]);
  const [balances, setBalances] = useState<BalanceRow[]>([]);
  const [wallets, setWallets] = useState<Array<{ address: string; raw: string }>>([]);
  const [withdrawals, setWithdrawals] = useState<Withdrawal[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [unavailable, setUnavailable] = useState('');

  const [wdAsset, setWdAsset] = useState('GRAM');
  const [wdAmount, setWdAmount] = useState('');
  const [wdAddress, setWdAddress] = useState('');

  const decimalsOf = useMemo(() => {
    const m = new Map<string, number>();
    for (const a of [...(depositInfo?.assets || []), ...wdAssets]) m.set(a.code, a.decimals);
    return (code: string) => m.get(code) ?? 9;
  }, [depositInfo, wdAssets]);

  const load = useCallback(async () => {
    if (!user) return;
    const [dep, cfg, bal, wl, wds] = await Promise.all([
      authedGet<{ address: string; assets: AssetInfo[] }>('/api/deposit/info'),
      authedGet<{ assets: AssetInfo[] }>('/api/withdrawal/config'),
      authedGet<{ balances: BalanceRow[] }>('/api/ledger/balances'),
      authedGet<{ wallets: Array<{ address: string; raw: string }> }>('/api/wallet/links'),
      authedGet<{ withdrawals: Withdrawal[] }>('/api/withdrawals'),
    ]);
    if (dep.status === 503) {
      setUnavailable(dep.data.error || 'Deposits are not available yet');
    } else if (dep.ok) {
      setDepositInfo(dep.data);
      setUnavailable('');
    }
    if (cfg.ok) setWdAssets(cfg.data.assets || []);
    if (bal.ok) setBalances(bal.data.balances || []);
    if (wl.ok) {
      setWallets(wl.data.wallets || []);
      if (!wdAddress && wl.data.wallets?.[0]) setWdAddress(wl.data.wallets[0].address);
    }
    if (wds.ok) setWithdrawals(wds.data.withdrawals || []);
  }, [user, wdAddress]);

  useEffect(() => {
    void load();
  }, [load]);

  // The dropdowns show the first enabled asset when the current choice is not offered (e.g. a
  // disabled or deleted token), so keep the state in step; otherwise the form sends an asset the
  // user never sees and the server answers "Deposits of this asset are not enabled".
  useEffect(() => {
    const list = depositInfo?.assets || [];
    if (list.length && !list.some((a) => a.code === depAsset)) setDepAsset(list[0].code);
  }, [depositInfo, depAsset]);
  useEffect(() => {
    if (wdAssets.length && !wdAssets.some((a) => a.code === wdAsset)) setWdAsset(wdAssets[0].code);
  }, [wdAssets, wdAsset]);

  // TON Connect ton_proof: verify ownership as soon as the wallet returns a proof.
  useEffect(() => {
    return tonConnectUI.onStatusChange(async (wallet) => {
      const item = wallet?.connectItems?.tonProof;
      if (!wallet || !item || !('proof' in item) || !user) return;
      const res = await authedPost<{ address?: string }>('/api/wallet/ton-proof/verify', {
        address: wallet.account.address,
        network: wallet.account.chain,
        public_key: wallet.account.publicKey,
        proof: { ...item.proof, state_init: wallet.account.walletStateInit },
      });
      if (res.ok) {
        setNotice(fa ? `کیف پول ${res.data.address} با امضا تأیید شد.` : `Wallet ${res.data.address} verified by signature.`);
        void load();
      } else {
        setError(res.data.error || 'Wallet verification failed');
      }
    });
  }, [tonConnectUI, user, fa, load]);

  const verifyWallet = async () => {
    setError('');
    setNotice('');
    try {
      const r = await authedGet<{ payload: string }>('/api/wallet/ton-proof/payload');
      if (!r.ok) throw new Error(r.data.error || 'Could not start verification');
      tonConnectUI.setConnectRequestParameters({ state: 'ready', value: { tonProof: r.data.payload } });
      if (tonConnectUI.connected) await tonConnectUI.disconnect(); // a proof is only produced on connect
      await tonConnectUI.openModal();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const submitWithdrawal = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    setBusy(true);
    try {
      const r = await authedPost<{ withdrawal?: Withdrawal }>('/api/withdrawals', {
        asset: wdAsset,
        amount: wdAmount,
        toAddress: wdAddress,
      });
      if (!r.ok || !r.data.withdrawal) throw new Error(r.data.error || 'Withdrawal failed');
      const w = r.data.withdrawal;
      setNotice(
        w.status === 'pending_delay'
          ? fa
            ? 'درخواست ثبت شد. چون آدرس مقصد با امضا تأیید نشده، پرداخت بعد از ۲۴ ساعت انجام می‌شود.'
            : 'Request saved. The destination is not a verified wallet, so it is paid after a 24-hour delay.'
          : fa
            ? 'درخواست ثبت شد و در صف پرداخت است.'
            : 'Request saved and queued for payout.',
      );
      setWdAmount('');
      void load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const connectedWallet = tonConnectUI.account?.address || '';
  const connectedIsVerified = useMemo(() => {
    if (!connectedWallet) return false;
    // TON Connect reports the raw form "0:abcd..."; the API returns the same raw form.
    return wallets.some((w) => w.raw.toLowerCase() === connectedWallet.toLowerCase());
  }, [connectedWallet, wallets]);

  const depositFromWallet = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    if (!connectedWallet) {
      await verifyWallet();
      return;
    }
    setBusy(true);
    try {
      const r = await authedPost<{ message?: { address: string; amount: string; payload?: string } }>('/api/deposit/prepare', {
        asset: depAsset,
        amount: depAmount,
        walletAddress: connectedWallet,
      });
      if (!r.ok || !r.data.message) throw new Error(r.data.error || 'Could not prepare deposit');
      await tonConnectUI.sendTransaction({ validUntil: Math.floor(Date.now() / 1000) + 300, messages: [r.data.message] });
      setNotice(
        fa
          ? 'انتقال عادی امضا شد. بعد از ثبت روی شبکه TON (معمولاً کمتر از یک دقیقه) به موجودی شما اضافه می‌شود.'
          : 'Plain transfer signed. It is credited once TON confirms it (usually under a minute).',
      );
      setDepAmount('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const cancel = async (id: string) => {
    const r = await authedPost(`/api/withdrawals/${encodeURIComponent(id)}/cancel`, {});
    if (!r.ok) setError(r.data.error || 'Cancel failed');
    void load();
  };

  const copy = (text: string) => {
    void navigator.clipboard?.writeText(text);
    setNotice(fa ? 'کپی شد.' : 'Copied.');
  };

  if (!user) {
    return (
      <section className="p-5 bg-[#111827] border border-slate-800 rounded-xl text-sm text-slate-300">
        <button type="button" onClick={() => setAuthModalOpen(true)} className="text-emerald-400 underline cursor-pointer">
          {fa ? 'برای واریز و برداشت وارد شوید' : 'Sign in to deposit and withdraw'}
        </button>
      </section>
    );
  }

  const available = balances.filter((b) => b.kind === 'available');
  const locked = balances.filter((b) => b.kind === 'locked' && BigInt(b.balance) > 0n);

  return (
    <section className="p-5 bg-[#111827] border border-slate-800 rounded-xl space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-white flex items-center gap-2">
          <Wallet className="w-4 h-4 text-emerald-400" />
          {fa ? 'حساب صرافی (واریز و برداشت)' : 'Exchange account (deposit & withdraw)'}
        </h2>
        <button
          type="button"
          onClick={verifyWallet}
          className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-sky-600/20 text-sky-300 border border-sky-500/40 rounded-lg hover:bg-sky-600/30 cursor-pointer"
        >
          <ShieldCheck className="w-3.5 h-3.5" />
          {fa ? 'تأیید کیف پول TON با امضا' : 'Verify TON wallet (signature)'}
        </button>
      </div>

      {unavailable && <p className="text-xs text-amber-300">{unavailable}</p>}
      {error && <p className="text-xs text-rose-300">{error}</p>}
      {notice && <p className="text-xs text-emerald-300">{notice}</p>}

      {wallets.length > 0 && (
        <p className="text-xs text-slate-400">
          {fa ? 'کیف پول‌های تأییدشده: ' : 'Verified wallets: '}
          <span className="font-mono-num text-slate-200">{wallets.map((w) => `${w.address.slice(0, 6)}…${w.address.slice(-6)}`).join(', ')}</span>
        </p>
      )}

      <div className="grid gap-3 sm:grid-cols-3">
        {available.length === 0 && <p className="text-xs text-slate-500">{fa ? 'هنوز موجودی ندارید.' : 'No balance yet.'}</p>}
        {available.map((b) => (
          <div key={`${b.asset}-${b.sub}`} className="p-3 bg-[#0B0F19] border border-slate-800 rounded-lg">
            <div className="text-xs text-slate-400">{b.asset}</div>
            <div className="text-lg font-semibold text-white font-mono-num">{fromUnits(b.balance, decimalsOf(b.asset))}</div>
            {locked
              .filter((l) => l.asset === b.asset)
              .map((l) => (
                <div key={l.sub} className="text-[11px] text-slate-500">
                  {fa ? 'قفل‌شده' : 'Locked'}: {fromUnits(l.balance, decimalsOf(b.asset))}
                </div>
              ))}
          </div>
        ))}
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        {/* Deposit */}
        <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-3">
          <h3 className="text-sm font-semibold text-white flex items-center gap-2">
            <ArrowDownToLine className="w-4 h-4 text-emerald-400" /> {fa ? 'واریز (شبکه TON)' : 'Deposit (TON network)'}
          </h3>
          {depositInfo ? (
            <>
              <form onSubmit={depositFromWallet} className="space-y-2">
                <div className="flex gap-2">
                  <select value={depAsset} onChange={(e) => setDepAsset(e.target.value)} className="px-2 py-2 bg-slate-900 border border-slate-700 rounded text-xs text-white">
                    {depositInfo.assets.map((a) => (
                      <option key={a.code} value={a.code}>{a.code}</option>
                    ))}
                  </select>
                  <input value={depAmount} onChange={(e) => setDepAmount(e.target.value)} inputMode="decimal" required placeholder={fa ? 'مقدار' : 'Amount'} className="flex-1 min-w-0 px-3 py-2 bg-slate-900 border border-slate-700 rounded text-xs text-white font-mono-num" />
                </div>
                <button type="submit" disabled={busy || !depositInfo.assets.length} className="w-full py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-semibold rounded cursor-pointer">
                  {connectedIsVerified
                    ? fa ? 'واریز از کیف پول وصل‌شده' : 'Deposit from connected wallet'
                    : fa ? 'اول کیف پول را وصل و تأیید کنید' : 'Connect & verify your wallet first'}
                </button>
              </form>
              <div className="space-y-1 pt-1">
                <div className="text-[11px] text-slate-400">{fa ? 'یا انتقال دستی به آدرس صرافی' : 'Or send manually to the exchange address'}</div>
                <button type="button" onClick={() => copy(depositInfo.address)} className="w-full flex items-center justify-between gap-2 px-3 py-2 bg-slate-900 border border-slate-700 rounded text-xs font-mono-num text-slate-100 break-all text-start cursor-pointer">
                  {depositInfo.address} <Copy className="w-3.5 h-3.5 shrink-0" />
                </button>
              </div>
              <p className="text-[11px] text-slate-300 leading-relaxed">
                {fa
                  ? 'انتقال عادی است و به memo یا comment نیاز ندارد. واریز از روی کیف پول فرستنده شناخته می‌شود، پس فقط از کیف پولی بفرستید که با امضا تأیید کرده‌اید. اگر از کیف پول تأییدنشده فرستادید، بعد از تأیید همان کیف پول خودکار به حسابتان می‌آید.'
                  : 'A normal transfer, no memo or comment needed. Deposits are recognised by the sending wallet, so send from a wallet you verified. If you sent from a wallet you have not verified yet, verify it and the deposit is credited automatically.'}
              </p>
              <p className="text-[11px] text-slate-400">
                {fa ? 'دارایی‌های قابل واریز: ' : 'Accepted: '}
                {depositInfo.assets.map((a) => `${a.code} (min ${fromUnits(a.minDeposit || '0', a.decimals)})`).join(' · ') || '—'}
              </p>
            </>
          ) : (
            <p className="text-xs text-slate-500">{fa ? 'در حال بارگذاری…' : 'Loading…'}</p>
          )}
        </div>

        {/* Withdraw */}
        <form onSubmit={submitWithdrawal} className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-3">
          <h3 className="text-sm font-semibold text-white flex items-center gap-2">
            <ArrowUpFromLine className="w-4 h-4 text-sky-400" /> {fa ? 'برداشت' : 'Withdraw'}
          </h3>
          {wdAssets.length === 0 ? (
            <p className="text-xs text-slate-500">{fa ? 'برداشت فعلاً فعال نیست.' : 'Withdrawals are not enabled yet.'}</p>
          ) : (
            <>
              <select value={wdAsset} onChange={(e) => setWdAsset(e.target.value)} className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded text-xs text-white">
                {wdAssets.map((a) => (
                  <option key={a.code} value={a.code}>
                    {a.code} — {fa ? 'کارمزد' : 'fee'} {fromUnits(a.fee || '0', a.decimals)}, min {fromUnits(a.min || '0', a.decimals)}
                  </option>
                ))}
              </select>
              <input value={wdAmount} onChange={(e) => setWdAmount(e.target.value)} inputMode="decimal" required placeholder={fa ? 'مقدار (با کارمزد)' : 'Amount (incl. fee)'} className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded text-xs text-white font-mono-num" />
              <input value={wdAddress} onChange={(e) => setWdAddress(e.target.value)} required placeholder={fa ? 'آدرس TON مقصد' : 'Destination TON address'} className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded text-xs text-white font-mono-num" />
              <p className="text-[11px] text-slate-400">
                {fa
                  ? 'برداشت به کیف پولی که با امضا تأیید کرده‌اید فوری است؛ به آدرس دیگر ۲۴ ساعت تأخیر امنیتی دارد.'
                  : 'Payouts to a signature-verified wallet are immediate; other addresses wait 24 hours.'}
              </p>
              <button type="submit" disabled={busy} className="w-full py-2 bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white text-xs font-semibold rounded cursor-pointer">
                {fa ? 'ثبت درخواست برداشت' : 'Request withdrawal'}
              </button>
            </>
          )}
        </form>
      </div>

      {withdrawals.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="text-slate-400">
              <tr>
                <th className="text-start py-2">{fa ? 'دارایی' : 'Asset'}</th>
                <th className="text-start py-2">{fa ? 'مقدار خالص' : 'Net'}</th>
                <th className="text-start py-2">{fa ? 'مقصد' : 'To'}</th>
                <th className="text-start py-2">{fa ? 'وضعیت' : 'Status'}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {withdrawals.map((w) => (
                <tr key={w.id} className="border-t border-slate-800 text-slate-200">
                  <td className="py-2">{w.asset}</td>
                  <td className="py-2 font-mono-num">{fromUnits(w.netAmount, decimalsOf(w.asset))}</td>
                  <td className="py-2 font-mono-num">{w.toAddress.slice(0, 6)}…{w.toAddress.slice(-6)}</td>
                  <td className="py-2">
                    {fa ? STATUS_FA[w.status] || w.status : w.status}
                    {w.txHash && (
                      <a className="ms-2 text-sky-400 underline" href={`https://tonviewer.com/transaction/${encodeURIComponent(w.txHash)}`} target="_blank" rel="noreferrer">
                        tx
                      </a>
                    )}
                  </td>
                  <td className="py-2 text-end">
                    {(w.status === 'pending_delay' || w.status === 'review') && (
                      <button type="button" onClick={() => cancel(w.id)} className="text-rose-300 hover:text-rose-200 cursor-pointer">
                        {fa ? 'لغو' : 'Cancel'}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
