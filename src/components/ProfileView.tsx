import React, { useEffect, useState } from 'react';
import {
  CalendarDays,
  Check,
  ChevronDown,
  Coins,
  Copy,
  Gift,
  Link2,
  Loader2,
  Unlink,
  KeyRound,
  ListChecks,
  LogOut,
  Pencil,
  Pickaxe,
  RefreshCw,
  ShieldCheck,
  Users,
} from 'lucide-react';
import { useAuthBridge } from '../context/AuthBridgeContext';
import type { NavSection } from '../types/exchange';
import { Avatar, GoogleIcon, pick, shortAddr, TelegramIcon, TonIcon, EvmIcon } from './account/AccountBits';
import { SignInButtons, useAccountActions, WalletRow } from './account/AccountSheet';
import { OrderlyKeyCard } from './account/OrderlyKeyCard';
import { KycCard } from './account/KycCard';
import { SecurityCard } from './security/SecurityCard';
import { PayoutCard } from './account/PayoutCard';
import { ProfileEditor } from './account/ProfileEditor';

function fmt(n: number, max = 4) {
  return Number.isFinite(n) ? n.toLocaleString('en-US', { maximumFractionDigits: max }) : '0';
}

/** 8-digit account number from the internal-transfer service (shown once that service is live). */
function useAccountNumber() {
  const { user } = useAuthBridge();
  const [accountNo, setAccountNo] = useState('');
  useEffect(() => {
    if (!user) {
      setAccountNo('');
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const token = await user.getIdToken();
        const res = await fetch('/api/transfers/me', { headers: { Authorization: `Bearer ${token}` } });
        if (!res.ok) return;
        const data = (await res.json()) as { accountNo?: string };
        if (!cancelled && typeof data.accountNo === 'string') setAccountNo(data.accountNo);
      } catch {
        // service not available yet
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user]);
  return accountNo;
}

function CopyChip({ label, value }: { label: string; value: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard?.writeText(value);
        setDone(true);
        setTimeout(() => setDone(false), 1200);
      }}
      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-900/80 border border-slate-700 text-xs text-slate-300 hover:text-white cursor-pointer"
    >
      <span className="text-slate-500">{label}</span>
      <span dir="ltr" className="font-mono-num text-white">
        {value}
      </span>
      {done ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
    </button>
  );
}

function Card({ title, icon, children, action }: { title: string; icon: React.ReactNode; children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <section className="p-4 sm:p-5 rounded-2xl bg-[#111827] border border-slate-800">
      <div className="flex items-center justify-between gap-3 mb-3">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-white">
          {icon}
          {title}
        </h2>
        {action}
      </div>
      {children}
    </section>
  );
}

interface VerifiedWallet {
  chain: string;
  raw: string;
  address: string;
  /** payouts to it are instant from this time on */
  readyAt?: string;
}

/** Wallets proven by signature (used for deposits and fast withdrawals) and wallets saved in the profile. */
function WalletLinksCard() {
  const { language, user, profile, liveTonAddress, liveEvmAddress, forgetSavedWallet } = useAuthBridge();
  const L = (fa: string, en: string) => pick(language, fa, en);
  const [wallets, setWallets] = useState<VerifiedWallet[]>([]);
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  const load = React.useCallback(async () => {
    if (!user) return;
    try {
      const token = await user.getIdToken();
      const res = await fetch('/api/wallet/links', { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) return;
      const data = (await res.json()) as { wallets?: VerifiedWallet[] };
      setWallets(data.wallets || []);
    } catch {
      // ledger not configured
    }
  }, [user]);
  useEffect(() => {
    void load();
  }, [load]);

  const unlink = async (w: VerifiedWallet) => {
    if (!user) return;
    if (confirm !== w.raw) {
      setConfirm(w.raw);
      return;
    }
    setBusy(w.raw);
    setError('');
    try {
      const token = await user.getIdToken();
      const res = await fetch('/api/wallet/unlink', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ chain: w.chain, raw: w.raw }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) setError(data.error || 'Could not unlink wallet');
      setConfirm('');
      await load();
    } finally {
      setBusy('');
    }
  };

  const saved: Array<{ kind: 'ton' | 'evm'; address: string }> = [];
  if (profile?.tonAddress && profile.tonAddress !== liveTonAddress) saved.push({ kind: 'ton', address: profile.tonAddress });
  if (profile?.evmAddress && profile.evmAddress !== liveEvmAddress) saved.push({ kind: 'evm', address: profile.evmAddress });

  if (!wallets.length && !saved.length) return null;
  return (
    <Card title={L('والت‌های ثبت‌شده در حساب', 'Wallets linked to this account')} icon={<Link2 className="w-4 h-4 text-emerald-400" />}>
      <p className="text-[11px] text-slate-500 mb-3 leading-relaxed">
        {L(
          'والت تأییدشده برای واریز و برداشت سریع (۲۴ ساعت بعد از وصل شدن) استفاده می‌شود و هر والت فقط به یک حساب وصل می‌شود. اگر نمی‌خواهید، حذفش کنید؛ هر وقت خواستید دوباره (در همین یا حساب دیگر) تأیید کنید.',
          'A verified wallet is used for deposits and, 24 hours after linking, for fast withdrawals, and belongs to one account only. Unlink it if you no longer want it here; you can verify it again later, on this or another account.',
        )}
      </p>
      {error && <div className="mb-2 p-2.5 rounded-lg bg-rose-950/60 border border-rose-800/70 text-xs text-rose-200">{error}</div>}
      <div className="space-y-2">
        {wallets.map((w) => (
          <div key={w.raw} className="flex items-center gap-3 p-2.5 rounded-xl bg-slate-900/70 border border-slate-800">
            {w.chain === 'TON' ? <TonIcon className="w-6 h-6" /> : <EvmIcon className="w-6 h-6" />}
            <div className="min-w-0 flex-1">
              <div dir="ltr" className="text-xs text-white font-mono-num truncate text-start">{shortAddr(w.address, 8, 8)}</div>
              {w.readyAt && new Date(w.readyAt).getTime() > Date.now() ? (
                <div className="text-[10px] text-amber-300">{L('تازه وصل شده: برداشت به آن ۲۴ ساعت بعد از وصل شدن انجام می‌شود', 'Newly linked: withdrawals to it wait 24 hours after linking')}</div>
              ) : (
                <div className="text-[10px] text-emerald-400">{L('تأییدشده با امضا', 'Verified by signature')}</div>
              )}
            </div>
            <button
              type="button"
              disabled={busy === w.raw}
              onClick={() => void unlink(w)}
              className={`shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs cursor-pointer ${
                confirm === w.raw ? 'bg-rose-600 text-white hover:bg-rose-500' : 'bg-slate-800 text-slate-300 hover:text-rose-200'
              }`}
            >
              {busy === w.raw ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Unlink className="w-3.5 h-3.5" />}
              {confirm === w.raw ? L('مطمئنم، حذف کن', 'Yes, unlink') : L('حذف', 'Unlink')}
            </button>
          </div>
        ))}
        {saved.map((w) => (
          <div key={w.kind} className="flex items-center gap-3 p-2.5 rounded-xl bg-slate-900/70 border border-slate-800">
            {w.kind === 'ton' ? <TonIcon className="w-6 h-6" /> : <EvmIcon className="w-6 h-6" />}
            <div className="min-w-0 flex-1">
              <div dir="ltr" className="text-xs text-white font-mono-num truncate text-start">{shortAddr(w.address, 8, 8)}</div>
              <div className="text-[10px] text-slate-500">{L('ذخیره در پروفایل (وصل نیست)', 'Saved in profile (not connected)')}</div>
            </div>
            <button
              type="button"
              onClick={() => void forgetSavedWallet(w.kind).catch(() => undefined)}
              className="shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs bg-slate-800 text-slate-300 hover:text-rose-200 cursor-pointer"
            >
              <Unlink className="w-3.5 h-3.5" />
              {L('حذف', 'Remove')}
            </button>
          </div>
        ))}
      </div>
    </Card>
  );
}

/** Google and Telegram on one account: shows both, with a Link button for the missing one. */
function SignInMethodsCard() {
  const { language, user, profile, telegramUser, accountHandle, linkTelegram, linkGoogle } = useAuthBridge();
  const L = (fa: string, en: string) => pick(language, fa, en);
  const [busy, setBusy] = useState<'' | 'google' | 'telegram'>('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  if (!user) return null;
  const isTg = user.uid.startsWith('tg_');
  const google = user.providerData.find((p) => p.providerId === 'google.com');
  const tgId = isTg ? user.uid.slice(3) : profile?.telegramId || '';
  const tgLabel = isTg ? accountHandle : tgId ? (telegramUser?.username ? `@${telegramUser.username}` : `ID ${tgId}`) : '';

  const run = async (kind: 'google' | 'telegram') => {
    setBusy(kind);
    setMsg(null);
    try {
      const r = kind === 'google' ? await linkGoogle() : await linkTelegram();
      if (r.message) setMsg({ ok: r.ok, text: r.ok ? L('وصل شد.', 'Linked.') : r.message });
    } finally {
      setBusy('');
    }
  };

  const row = (kind: 'google' | 'telegram', linked: boolean, label: string, canLink: boolean) => (
    <div className="flex items-center gap-3 p-3 rounded-xl bg-slate-900/70 border border-slate-800">
      {kind === 'telegram' ? <TelegramIcon className="w-7 h-7" /> : <GoogleIcon className="w-7 h-7" />}
      <div className="min-w-0 flex-1">
        <div className="text-sm text-white">{kind === 'telegram' ? 'Telegram' : 'Google'}</div>
        <div dir="ltr" className="text-xs text-slate-400 truncate text-start">
          {linked ? label : L('وصل نیست', 'Not linked')}
        </div>
      </div>
      {linked ? (
        <Check className="w-4 h-4 text-emerald-400" />
      ) : canLink ? (
        <button
          type="button"
          disabled={Boolean(busy)}
          onClick={() => void run(kind)}
          className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white cursor-pointer disabled:opacity-60"
        >
          {busy === kind ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Link2 className="w-3.5 h-3.5" />}
          {L('وصل کردن', 'Link')}
        </button>
      ) : null}
    </div>
  );

  return (
    <Card title={L('روش‌های ورود', 'Sign-in methods')} icon={<ShieldCheck className="w-4 h-4 text-emerald-400" />}>
      <div className="space-y-2">
        {row('google', Boolean(google), google?.email || '', isTg)}
        {row('telegram', Boolean(tgId), tgLabel, !isTg)}
      </div>
      <p className="text-[11px] text-slate-500 mt-2.5 leading-relaxed">
        {L(
          'با وصل کردن هر دو، ورود با گوگل یا تلگرام هر دو همین حساب را باز می‌کنند.',
          'Link both and signing in with Google or Telegram opens this same account.',
        )}
      </p>
      {msg && (
        <div className={`mt-2 p-2.5 rounded-lg text-xs ${msg.ok ? 'bg-emerald-950/60 text-emerald-200' : 'bg-rose-950/60 text-rose-200'}`}>{msg.text}</div>
      )}
    </Card>
  );
}

export function ProfileView({ onNavigate }: { onNavigate: (s: NavSection) => void }) {
  const {
    language,
    user,
    accountKind,
    accountName,
    accountHandle,
    avatarUrl,
    signInMethod,
    isAdmin,
    liveTonAddress: tonAddress,
    liveEvmAddress: evmAddress,
    tonBalance,
    jettonBalances,
    evmBalances,
    balancesLoading,
    refreshBalances,
    signOutUser,
  } = useAuthBridge();
  const actions = useAccountActions();
  const accountNo = useAccountNumber();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const L = (fa: string, en: string) => pick(language, fa, en);

  const memberSince = user?.metadata.creationTime
    ? new Date(user.metadata.creationTime).toLocaleDateString(language === 'fa' ? 'fa-IR' : 'en-US', { year: 'numeric', month: 'long' })
    : '';

  const tonTotalUsd = (tonBalance?.usdValue || 0) + jettonBalances.reduce((a, j) => a + (j.usdValue || 0), 0);
  const topJettons = [...jettonBalances].sort((a, b) => (b.usdValue || 0) - (a.usdValue || 0)).slice(0, 4);
  const evmNonZero = evmBalances.filter((b) => Number(b.balance) > 0).slice(0, 4);

  const rewards = [
    { id: 'referral', icon: Users, title: L('رفرال', 'Referrals'), text: L('دوستان را دعوت کنید و پاداش بگیرید', 'Invite friends, earn rewards'), soon: true },
    { id: 'tasks', icon: ListChecks, title: L('تسک‌ها', 'Tasks'), text: L('تسک روزانه انجام دهید', 'Complete daily tasks'), soon: true },
    { id: 'staking', icon: Coins, title: L('استیکینگ', 'Staking'), text: L('PAISA استیک کنید و سود بگیرید', 'Stake PAISA and earn'), soon: false },
    { id: 'mining', icon: Pickaxe, title: L('ماینینگ', 'Mining'), text: L('ماینینگ روزانه', 'Daily mining'), soon: true },
  ];

  return (
    <div className="max-w-5xl mx-auto px-3 sm:px-6 py-6 pb-28 md:pb-10 space-y-5">
      {editing && accountKind === 'member' && <ProfileEditor onClose={() => setEditing(false)} />}
      {/* Hero */}
      <section className="relative overflow-hidden rounded-3xl border border-slate-800 bg-[#111827]">
        <div className="h-24 sm:h-32 bg-[radial-gradient(circle_at_20%_20%,rgba(16,185,129,0.45),transparent_55%),radial-gradient(circle_at_85%_30%,rgba(14,165,233,0.4),transparent_50%),linear-gradient(135deg,#0f172a,#111827)]" />
        <div className="px-4 sm:px-6 pb-5 -mt-10 sm:-mt-12 flex flex-col sm:flex-row sm:items-end gap-4">
          <div className="rounded-full p-1 bg-[#111827] w-fit">
            {accountKind === 'member' ? (
              <Avatar name={accountName} src={avatarUrl} size={88} />
            ) : (
              <span className="w-[88px] h-[88px] rounded-full bg-slate-800 border border-slate-700 flex items-center justify-center text-slate-400 text-2xl">?</span>
            )}
          </div>
          <div className="flex-1 min-w-0 space-y-1.5">
            {accountKind === 'member' ? (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="text-xl sm:text-2xl font-bold text-white truncate">{accountName}</h1>
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-[11px] font-medium">
                    <ShieldCheck className="w-3 h-3" />
                    {L('عضو ثبت‌شده', 'Member')}
                  </span>
                  {isAdmin && <span className="px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/30 text-amber-300 text-[11px] font-medium">Admin</span>}
                </div>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-400">
                  <span className="inline-flex items-center gap-1.5" dir="ltr">
                    {signInMethod === 'telegram' ? <TelegramIcon className="w-3.5 h-3.5" /> : signInMethod === 'google' ? <GoogleIcon className="w-3.5 h-3.5" /> : null}
                    {accountHandle}
                  </span>
                  {memberSince && (
                    <span className="inline-flex items-center gap-1.5">
                      <CalendarDays className="w-3.5 h-3.5" />
                      {L('عضو از', 'Member since')} {memberSince}
                    </span>
                  )}
                </div>
                {accountNo && (
                  <div className="pt-1">
                    <CopyChip label={L('شماره حساب', 'Account no.')} value={accountNo} />
                  </div>
                )}
              </>
            ) : (
              <>
                <h1 className="text-xl sm:text-2xl font-bold text-white">{accountKind === 'guest' ? L('شما مهمان هستید', 'You are a guest') : L('وارد نشده‌اید', 'Not signed in')}</h1>
                <p className="text-sm text-slate-400 max-w-xl">
                  {L(
                    'با گوگل یا تلگرام حساب بسازید تا نام و عکس شما نمایش داده شود و در رفرال، تسک، استیکینگ و ماینینگ شرکت کنید. برای خرید و فروش ساده، فقط کیف پول وصل کنید.',
                    'Create an account with Google or Telegram to keep a profile and join referrals, tasks, staking and mining. To just buy or sell, connect a wallet.',
                  )}
                </p>
              </>
            )}
          </div>
          {accountKind === 'member' && (
            <div className="flex gap-2 self-start sm:self-end">
              <button
                type="button"
                onClick={() => setEditing(true)}
                className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white cursor-pointer"
              >
                <Pencil className="w-4 h-4" />
                {L('ویرایش پروفایل', 'Edit profile')}
              </button>
              <button
                type="button"
                onClick={() => void signOutUser()}
                className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-slate-900 border border-slate-700 hover:border-rose-700 text-xs text-slate-300 hover:text-rose-200 cursor-pointer"
              >
                <LogOut className="w-4 h-4" />
                {L('خروج', 'Sign out')}
              </button>
            </div>
          )}
        </div>
        {accountKind !== 'member' && (
          <div className="px-4 sm:px-6 pb-6 max-w-md">
            {actions.error && <div className="mb-3 p-3 rounded-xl bg-rose-950/60 border border-rose-800/70 text-xs text-rose-200">{actions.error}</div>}
            <SignInButtons actions={actions} />
          </div>
        )}
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-5 gap-5">
        {/* Wallets */}
        <div className="lg:col-span-3 space-y-5">
          <Card
            title={L('کیف پول‌های من', 'My wallets')}
            icon={<KeyRound className="w-4 h-4 text-emerald-400" />}
            action={
              <button type="button" onClick={() => void refreshBalances()} className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer" title="Refresh">
                <RefreshCw className={`w-4 h-4 ${balancesLoading ? 'animate-spin' : ''}`} />
              </button>
            }
          >
            {actions.error && accountKind === 'member' && <div className="mb-3 p-3 rounded-xl bg-rose-950/60 border border-rose-800/70 text-xs text-rose-200">{actions.error}</div>}
            <div className="space-y-3">
              <div className="rounded-2xl border border-sky-900/50 bg-gradient-to-br from-sky-950/50 to-slate-950 p-1">
                <WalletRow kind="ton" address={tonAddress} onConnect={actions.connectTon} onDisconnect={actions.disconnectTon} />
                {tonAddress && (
                  <div className="px-3 pt-3 pb-2 space-y-2">
                    <div className="flex items-baseline justify-between">
                      <span className="text-xs text-slate-400">{L('ارزش کل', 'Total value')}</span>
                      <span className="text-lg font-semibold text-white font-mono-num">${fmt(tonTotalUsd, 2)}</span>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      {tonBalance && (
                        <div className="p-2 rounded-lg bg-slate-900/70 text-xs">
                          <div className="text-slate-500">{tonBalance.symbol}</div>
                          <div className="text-white font-mono-num">{fmt(Number(tonBalance.balance))}</div>
                        </div>
                      )}
                      {topJettons.map((j) => (
                        <div key={j.address} className="p-2 rounded-lg bg-slate-900/70 text-xs flex items-center gap-2 min-w-0">
                          {j.logoUrl ? <img src={j.logoUrl} alt="" className="w-5 h-5 rounded-full shrink-0" /> : null}
                          <div className="min-w-0">
                            <div className="text-slate-500 truncate">{j.symbol}</div>
                            <div className="text-white font-mono-num truncate">{fmt(Number(j.balance))}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              <div className="rounded-2xl border border-indigo-900/50 bg-gradient-to-br from-indigo-950/50 to-slate-950 p-1">
                <WalletRow kind="evm" address={evmAddress} busy={actions.busy === 'evm'} onConnect={actions.connectEvm} onDisconnect={actions.disconnectEvm} />
                {evmAddress && evmNonZero.length > 0 && (
                  <div className="px-3 pt-3 pb-2 grid grid-cols-2 gap-2">
                    {evmNonZero.map((b) => (
                      <div key={`${b.chainId}-${b.address}`} className="p-2 rounded-lg bg-slate-900/70 text-xs">
                        <div className="text-slate-500">
                          {b.symbol} · {b.chainName}
                        </div>
                        <div className="text-white font-mono-num">{fmt(Number(b.balance))}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              {accountKind === 'member' && (tonAddress || evmAddress) && (
                <p className="text-[11px] text-slate-500 flex items-center gap-1.5">
                  <Check className="w-3.5 h-3.5 text-emerald-500" />
                  {L('کیف پول‌های وصل‌شده در پروفایل شما ذخیره می‌شوند.', 'Connected wallets are saved to your profile.')}
                </p>
              )}
            </div>
          </Card>

          {accountKind === 'member' && <SecurityCard />}

          {accountKind === 'member' && <WalletLinksCard />}

          {accountKind === 'member' && <KycCard />}
          {accountKind === 'member' && <PayoutCard />}

          {evmAddress && (
            <section className="rounded-2xl bg-[#111827] border border-slate-800">
              <button
                type="button"
                onClick={() => setAdvancedOpen((v) => !v)}
                className="w-full flex items-center justify-between gap-3 p-4 sm:px-5 text-sm text-slate-300 hover:text-white cursor-pointer"
              >
                <span>{L('پیشرفته: کلید معاملاتی فیوچرز', 'Advanced: futures trading key')}</span>
                <ChevronDown className={`w-4 h-4 transition-transform ${advancedOpen ? 'rotate-180' : ''}`} />
              </button>
              {advancedOpen && (
                <div className="px-4 sm:px-5 pb-5">
                  <OrderlyKeyCard />
                </div>
              )}
            </section>
          )}
        </div>

        {/* Rewards */}
        <div className="lg:col-span-2 space-y-5">
          <Card title={L('جوایز و برنامه‌ها', 'Rewards & programs')} icon={<Gift className="w-4 h-4 text-emerald-400" />}>
            {accountKind !== 'member' && (
              <p className="mb-3 text-xs text-amber-200/90 bg-amber-950/40 border border-amber-900/60 rounded-xl p-2.5">
                {L('این بخش فقط برای کاربران ثبت‌شده است.', 'These are for registered members only.')}
              </p>
            )}
            <div className="grid grid-cols-2 gap-2.5">
              {rewards.map((r) => {
                const Icon = r.icon;
                const clickable = !r.soon;
                return (
                  <button
                    key={r.id}
                    type="button"
                    disabled={!clickable}
                    onClick={() => clickable && onNavigate('staking')}
                    className={`relative text-start p-3 rounded-xl border ${
                      clickable ? 'bg-emerald-950/30 border-emerald-800/50 hover:border-emerald-500/60 cursor-pointer' : 'bg-slate-900/60 border-slate-800 cursor-default'
                    }`}
                  >
                    <Icon className={`w-5 h-5 mb-2 ${clickable ? 'text-emerald-400' : 'text-slate-500'}`} />
                    <div className="text-sm font-medium text-white">{r.title}</div>
                    <div className="text-[11px] text-slate-400 leading-snug mt-0.5">{r.text}</div>
                    {r.soon && <span className="absolute top-2 end-2 px-1.5 py-0.5 rounded bg-slate-800 text-[10px] text-slate-400">{L('به‌زودی', 'Soon')}</span>}
                  </button>
                );
              })}
            </div>
          </Card>

          {accountKind === 'member' && <SignInMethodsCard />}
        </div>
      </div>
    </div>
  );
}
