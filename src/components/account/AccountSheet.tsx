import React, { useState } from 'react';
import { Check, ChevronRight, Copy, ExternalLink, Gift, Loader2, LogOut, Power, ShieldCheck, UserRound, X } from 'lucide-react';
import { useTonConnectUI } from '@tonconnect/ui-react';
import { useConnect, useDisconnect } from 'wagmi';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { openEvmWalletModal } from '../../providers/Web3Provider';
import { isTelegramMiniApp } from '../../lib/telegram';
import { Avatar, EvmIcon, GoogleIcon, pick, shortAddr, TelegramIcon, TonIcon } from './AccountBits';

/** Shared sign-in / wallet actions, used by the account sheet and the profile page. */
export function useAccountActions() {
  const { language, signInWithGoogle, signInWithTelegram } = useAuthBridge();
  const [tonConnectUI] = useTonConnectUI();
  const { connectAsync, connectors } = useConnect();
  const { disconnect: disconnectEvm } = useDisconnect();
  const [busy, setBusy] = useState<'' | 'google' | 'telegram' | 'evm'>('');
  const [error, setError] = useState('');

  const google = async () => {
    setError('');
    setBusy('google');
    try {
      await signInWithGoogle();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google sign-in failed';
      if (msg.includes('popup-closed') || msg.includes('cancelled-popup')) return;
      if (msg.includes('auth/unauthorized-domain')) {
        setError(
          pick(
            language,
            `دامنه ${window.location.hostname} هنوز در Firebase مجاز نشده است.`,
            `${window.location.hostname} is not an authorized domain in Firebase yet.`,
          ),
        );
      } else if (msg.includes('popup-blocked')) {
        setError(pick(language, 'مرورگر پنجره ورود را بست. اجازه پاپ‌آپ را بدهید و دوباره امتحان کنید.', 'The browser blocked the sign-in popup. Allow popups and try again.'));
      } else {
        setError(msg);
      }
    } finally {
      setBusy('');
    }
  };

  const telegram = async () => {
    setError('');
    setBusy('telegram');
    try {
      const res = await signInWithTelegram();
      if (!res.ok && !/cancelled/i.test(res.message)) setError(res.message);
    } finally {
      setBusy('');
    }
  };

  const connectTon = async () => {
    setError('');
    try {
      await tonConnectUI.openModal();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to open TON Connect');
    }
  };

  const connectEvm = async () => {
    setError('');
    if (isTelegramMiniApp()) {
      setError(
        pick(
          language,
          'داخل تلگرام والت‌ها امضا نمی‌کنند؛ سایت در مرورگر گوشی باز شد. والت را آنجا وصل کنید.',
          'Wallets cannot sign inside Telegram, so the site opened in your phone’s browser. Connect the wallet there.',
        ),
      );
    }
    if (openEvmWalletModal()) return;
    const injected = connectors.find((c) => c.type === 'injected') || connectors[0];
    const hasProvider = Boolean((window as unknown as { ethereum?: unknown }).ethereum);
    if (!injected || !hasProvider) {
      setError(
        pick(
          language,
          'کیف پول EVM پیدا نشد. MetaMask یا Trust را نصب کنید، یا سایت را داخل مرورگر کیف پول باز کنید.',
          'No EVM wallet found. Install MetaMask or Trust, or open this site in your wallet’s browser.',
        ),
      );
      return;
    }
    setBusy('evm');
    try {
      await connectAsync({ connector: injected });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to connect EVM wallet';
      if (!/rejected|denied/i.test(msg)) setError(msg);
    } finally {
      setBusy('');
    }
  };

  return {
    busy,
    error,
    setError,
    google,
    telegram,
    connectTon,
    connectEvm,
    disconnectTon: () => tonConnectUI.disconnect(),
    disconnectEvm: () => disconnectEvm(),
  };
}

export function SignInButtons({ actions, compact = false }: { actions: ReturnType<typeof useAccountActions>; compact?: boolean }) {
  const { language } = useAuthBridge();
  const base = `w-full flex items-center justify-center gap-2.5 ${compact ? 'py-2.5' : 'py-3'} px-4 rounded-xl text-sm font-semibold transition-colors cursor-pointer disabled:opacity-60`;
  return (
    <div className="grid gap-2">
      <button type="button" disabled={Boolean(actions.busy)} onClick={actions.google} className={`${base} bg-white text-slate-900 hover:bg-slate-100`}>
        {actions.busy === 'google' ? <Loader2 className="w-4 h-4 animate-spin" /> : <GoogleIcon className="w-5 h-5" />}
        <span>{pick(language, 'ادامه با گوگل (ایمیل)', 'Continue with Google')}</span>
      </button>
      <button type="button" disabled={Boolean(actions.busy)} onClick={actions.telegram} className={`${base} bg-[#2AABEE] text-white hover:bg-[#229ED9]`}>
        {actions.busy === 'telegram' ? <Loader2 className="w-4 h-4 animate-spin" /> : <TelegramIcon className="w-5 h-5" />}
        <span>{pick(language, 'ادامه با تلگرام', 'Continue with Telegram')}</span>
      </button>
    </div>
  );
}

function CopyButton({ value }: { value: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      title="Copy"
      onClick={() => {
        void navigator.clipboard?.writeText(value);
        setDone(true);
        setTimeout(() => setDone(false), 1200);
      }}
      className="p-1.5 rounded-md text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
    >
      {done ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
    </button>
  );
}

/** One wallet line, connected or not (STON.fi style). */
export function WalletRow({
  kind,
  address,
  onConnect,
  onDisconnect,
  busy,
}: {
  kind: 'ton' | 'evm';
  address: string;
  onConnect: () => void;
  onDisconnect: () => void;
  busy?: boolean;
}) {
  const { language } = useAuthBridge();
  const isTon = kind === 'ton';
  const title = isTon ? pick(language, 'کیف پول TON', 'TON wallet') : pick(language, 'کیف پول EVM', 'EVM wallet');
  const hint = isTon ? 'Tonkeeper · Telegram Wallet · MyTonWallet' : 'MetaMask · Trust · WalletConnect';
  const explorer = isTon ? `https://tonviewer.com/${address}` : `https://debank.com/profile/${address}`;
  return (
    <div className="flex items-center gap-3 p-3 rounded-xl bg-slate-900/70 border border-slate-800">
      {isTon ? <TonIcon className="w-8 h-8" /> : <EvmIcon className="w-8 h-8" />}
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium text-white">{title}</div>
        {address ? (
          <div dir="ltr" className="text-xs text-emerald-400 font-mono-num truncate text-start">
            {shortAddr(address, 6, 6)}
          </div>
        ) : (
          <div dir="ltr" className="text-[11px] text-slate-500 truncate text-start">
            {hint}
          </div>
        )}
      </div>
      {address ? (
        <div className="flex items-center gap-0.5 shrink-0">
          <CopyButton value={address} />
          <a href={explorer} target="_blank" rel="noreferrer" title="Explorer" className="p-1.5 rounded-md text-slate-400 hover:text-white hover:bg-slate-800">
            <ExternalLink className="w-3.5 h-3.5" />
          </a>
          <button
            type="button"
            onClick={onDisconnect}
            title={pick(language, 'قطع اتصال', 'Disconnect')}
            className="p-1.5 rounded-md text-slate-400 hover:text-rose-300 hover:bg-rose-950/50 cursor-pointer"
          >
            <Power className="w-3.5 h-3.5" />
          </button>
        </div>
      ) : (
        <button
          type="button"
          disabled={busy}
          onClick={onConnect}
          className="shrink-0 px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white cursor-pointer disabled:opacity-60"
        >
          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : pick(language, 'اتصال', 'Connect')}
        </button>
      )}
    </div>
  );
}

/**
 * The sheet that opens from the header account button (replaces the old "Unified Identity & Wallet Bridge").
 * Two kinds of people: members sign in with Google or Telegram; guests only connect a wallet and trade.
 */
export function AccountSheet({ onOpenProfile }: { onOpenProfile: () => void }) {
  const { language, authModalOpen, setAuthModalOpen, accountKind, accountName, accountHandle, avatarUrl, signInMethod, isAdmin, liveTonAddress: tonAddress, liveEvmAddress: evmAddress, signOutUser, telegramAuthError } =
    useAuthBridge();
  const actions = useAccountActions();
  if (!authModalOpen) return null;
  const close = () => setAuthModalOpen(false);

  return (
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true">
      <button type="button" aria-label="Close" onClick={close} className="absolute inset-0 bg-black/60 backdrop-blur-[2px] cursor-default" />
      <div className="absolute inset-x-0 bottom-0 md:bottom-auto md:inset-x-auto md:top-16 md:end-6 w-full md:w-[400px] max-h-[88vh] overflow-y-auto bg-[#111827] border border-slate-800 rounded-t-2xl md:rounded-2xl shadow-2xl pb-[env(safe-area-inset-bottom)]">
        <div className="flex items-center justify-between px-5 pt-4 pb-2">
          <h2 className="text-base font-semibold text-white">
            {accountKind === 'member' ? pick(language, 'حساب من', 'My account') : pick(language, 'به سپکس وان خوش آمدید', 'Welcome to Sepex One')}
          </h2>
          <button type="button" onClick={close} className="p-2 -me-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="px-5 pb-5 space-y-4">
          {(actions.error || telegramAuthError) && (
            <div className="p-3 rounded-xl bg-rose-950/60 border border-rose-800/70 text-xs text-rose-200 leading-relaxed break-words">{actions.error || telegramAuthError}</div>
          )}

          {accountKind === 'member' ? (
            <button
              type="button"
              onClick={() => {
                close();
                onOpenProfile();
              }}
              className="w-full flex items-center gap-3 p-3.5 rounded-2xl bg-gradient-to-br from-emerald-600/25 via-slate-900 to-sky-700/20 border border-emerald-700/40 hover:border-emerald-500/60 text-start cursor-pointer"
            >
              <Avatar name={accountName} src={avatarUrl} size={48} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="text-sm font-semibold text-white truncate">{accountName}</span>
                  {signInMethod === 'telegram' ? <TelegramIcon className="w-3.5 h-3.5" /> : signInMethod === 'google' ? <GoogleIcon className="w-3.5 h-3.5" /> : null}
                  {isAdmin && <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 text-[10px] font-semibold">Admin</span>}
                </div>
                <div dir="ltr" className="text-xs text-slate-400 truncate text-start">
                  {accountHandle}
                </div>
                <div className="text-[11px] text-emerald-300 mt-0.5">{pick(language, 'مشاهده پروفایل', 'View profile')}</div>
              </div>
              <ChevronRight className="w-4 h-4 text-slate-500 rtl:rotate-180" />
            </button>
          ) : (
            <section className="p-4 rounded-2xl bg-slate-900/60 border border-slate-800 space-y-3">
              <div className="flex items-start gap-3">
                <span className="w-9 h-9 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center shrink-0">
                  <Gift className="w-4.5 h-4.5 text-emerald-400" />
                </span>
                <div>
                  <h3 className="text-sm font-semibold text-white">{pick(language, 'ساخت حساب / ورود', 'Create account / Sign in')}</h3>
                  <p className="text-xs text-slate-400 mt-0.5 leading-relaxed">
                    {pick(
                      language,
                      'پروفایل شما ذخیره می‌شود و می‌توانید در رفرال، تسک‌ها، استیکینگ و ماینینگ شرکت کنید.',
                      'Your profile is saved and you can join referrals, tasks, staking and mining.',
                    )}
                  </p>
                </div>
              </div>
              <SignInButtons actions={actions} />
            </section>
          )}

          <section className="space-y-2">
            {accountKind !== 'member' && (
              <div className="flex items-center gap-3 text-[11px] text-slate-500">
                <span className="h-px flex-1 bg-slate-800" />
                <span>{pick(language, 'یا بدون حساب، فقط با کیف پول معامله کنید', 'or trade with just a wallet')}</span>
                <span className="h-px flex-1 bg-slate-800" />
              </div>
            )}
            {accountKind === 'member' && <h3 className="text-xs font-medium text-slate-400 px-1">{pick(language, 'کیف پول‌ها', 'Wallets')}</h3>}
            <WalletRow kind="ton" address={tonAddress} onConnect={actions.connectTon} onDisconnect={actions.disconnectTon} />
            <WalletRow kind="evm" address={evmAddress} busy={actions.busy === 'evm'} onConnect={actions.connectEvm} onDisconnect={actions.disconnectEvm} />
            {accountKind === 'guest' && (
              <p className="text-[11px] text-slate-500 px-1 leading-relaxed">
                {pick(
                  language,
                  'شما به عنوان مهمان وصل هستید؛ چیزی از شما ذخیره نمی‌شود. برای جوایز و رفرال، حساب بسازید.',
                  'You are connected as a guest; nothing about you is stored. Create an account for rewards and referrals.',
                )}
              </p>
            )}
          </section>

          {accountKind === 'member' && (
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => {
                  close();
                  onOpenProfile();
                }}
                className="flex items-center justify-center gap-2 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-sm text-white cursor-pointer"
              >
                <UserRound className="w-4 h-4" />
                {pick(language, 'پروفایل', 'Profile')}
              </button>
              <button
                type="button"
                onClick={() => void signOutUser()}
                className="flex items-center justify-center gap-2 py-2.5 rounded-xl bg-rose-950/40 hover:bg-rose-950/70 border border-rose-900/60 text-sm text-rose-200 cursor-pointer"
              >
                <LogOut className="w-4 h-4" />
                {pick(language, 'خروج', 'Sign out')}
              </button>
            </div>
          )}

          <div className="flex items-center gap-2 text-[11px] text-slate-500">
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
            <span>
              {pick(
                language,
                'کلیدهای خصوصی همیشه در کیف پول شما می‌مانند؛ هر تراکنش را خودتان امضا می‌کنید.',
                'Your private keys stay in your wallet; you sign every transaction yourself.',
              )}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
