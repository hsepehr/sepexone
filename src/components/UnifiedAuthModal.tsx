import React, { useState } from 'react';
import { X, CheckCircle2, Shield, KeyRound, RefreshCw, LogOut } from 'lucide-react';
import { TonConnectButton, useTonConnectUI } from '@tonconnect/ui-react';
import { useAccount, useConnect, useDisconnect, useSignTypedData, type Connector } from 'wagmi';
import { useAuthBridge } from '../context/AuthBridgeContext';
import { hasReownProjectId } from '../providers/Web3Provider';
import { t } from '../i18n/translations';
import {
  deriveOrderlyAccountId,
  fetchOrderlyAccount,
  generateOrderlyTradingKeyPair,
  getOrderlyRegistrationNonce,
  getStoredBrokerId,
  setStoredBrokerId,
  submitOrderlyAddKey,
  submitOrderlyRegisterAccount,
} from '../utils/orderlyClient';

export function UnifiedAuthModal() {
  const {
    language,
    user,
    isAdmin,
    evmAddress,
    tonAddress,
    orderlyAccountId,
    orderlyKeyPublic,
    hasOrderlySecret,
    orderlyKeyValid,
    orderlyStatusError,
    discoveredBrokers,
    setOrderlySession,
    refreshBalances,
    telegramUser,
    telegramInitData,
    signInWithGoogle,
    verifyTelegramSession,
    signOutUser,
    syncWalletsToProfile,
    authModalOpen,
    setAuthModalOpen,
  } = useAuthBridge();

  const labels = t(language).authModal;
  const [tonConnectUI] = useTonConnectUI();
  const { isConnected: isEvmConnected, chainId } = useAccount();
  const { connectAsync, connectors } = useConnect();
  const { disconnect: disconnectEvm } = useDisconnect();
  const { signTypedDataAsync } = useSignTypedData();

  const [brokerIdInput, setBrokerIdInput] = useState(() => getStoredBrokerId());
  const [statusMessage, setStatusMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const [busy, setBusy] = useState(false);

  if (!authModalOpen) return null;

  const isInsideIframe = typeof window !== 'undefined' && window.self !== window.top;
  const isDevPrivateHost =
    typeof window !== 'undefined' && window.location.hostname.startsWith('ais-dev-');
  const hasInjectedProvider =
    typeof window !== 'undefined' && Boolean((window as unknown as { ethereum?: unknown }).ethereum);

  const handleGoogleLogin = async () => {
    setErrorMessage('');
    setBusy(true);
    try {
      await signInWithGoogle();
      setStatusMessage(language === 'fa' ? 'حساب گوگل متصل شد.' : 'Google account connected.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google sign-in failed';
      if (msg.includes('auth/unauthorized-domain')) {
        setErrorMessage(
          language === 'fa'
            ? `دامنه فعلی (${window.location.hostname}) باید در کنسول Firebase -> Authentication -> Settings -> Authorized domains اضافه شود.`
            : `Add ${window.location.hostname} to Firebase Console -> Authentication -> Settings -> Authorized domains.`,
        );
      } else {
        setErrorMessage(msg);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyTelegram = async () => {
    setErrorMessage('');
    setBusy(true);
    try {
      const res = await verifyTelegramSession();
      if (res.ok) setStatusMessage(res.message);
      else setErrorMessage(res.message);
    } finally {
      setBusy(false);
    }
  };

  const handleConnectConnector = async (connector: Connector) => {
    setErrorMessage('');
    setBusy(true);
    try {
      await connectAsync({ connector });
      setStatusMessage(
        language === 'fa' ? `کیف پول ${connector.name} متصل شد.` : `${connector.name} connected.`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to connect EVM wallet';
      if (msg.toLowerCase().includes('provider not found') || !hasInjectedProvider) {
        setErrorMessage(
          language === 'fa'
            ? 'افزونه کیف پول EVM (مثل MetaMask یا Rabby) در این فریم در دسترس نیست. لطفاً برنامه را در تب جدید یا نسخه Publish باز کنید یا VITE_REOWN_PROJECT_ID را تنظیم نمایید.'
            : 'No injected EVM wallet detected in this iframe. Open the app in a standalone tab / published URL or configure VITE_REOWN_PROJECT_ID for WalletConnect.',
        );
      } else {
        setErrorMessage(msg);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleOpenTonModal = async () => {
    setErrorMessage('');
    try {
      await tonConnectUI.openModal();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to open TON Connect modal');
    }
  };

  const handleActivateOrderly = async () => {
    if (!evmAddress) {
      setErrorMessage(language === 'fa' ? 'ابتدا کیف پول EVM را متصل کنید.' : 'Connect an EVM wallet first.');
      return;
    }
    setErrorMessage('');
    setBusy(true);
    try {
      const brokerId = brokerIdInput.trim() || getStoredBrokerId();
      setStoredBrokerId(brokerId);

      const activeChainId = chainId || 42161;
      const existingAcc = await fetchOrderlyAccount(evmAddress, brokerId);
      let accountId = existingAcc.accountId || deriveOrderlyAccountId(evmAddress, brokerId);

      const { publicKeyBase58, orderlyKey } = await generateOrderlyTradingKeyPair();
      const timestamp = Date.now();
      const expiration = timestamp + 1000 * 60 * 60 * 24 * 30;

      if (!existingAcc.exists) {
        const nonce = await getOrderlyRegistrationNonce();
        const regSignature = await signTypedDataAsync({
          domain: {
            name: 'Orderly',
            version: '1',
            chainId: activeChainId,
            verifyingContract: '0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC',
          },
          types: {
            Registration: [
              { name: 'brokerId', type: 'string' },
              { name: 'chainId', type: 'uint256' },
              { name: 'timestamp', type: 'uint64' },
              { name: 'registrationNonce', type: 'uint256' },
            ],
          },
          primaryType: 'Registration',
          message: {
            brokerId,
            chainId: BigInt(activeChainId),
            timestamp: BigInt(timestamp),
            registrationNonce: BigInt(nonce),
          },
        });

        accountId = await submitOrderlyRegisterAccount({
          message: {
            brokerId,
            chainId: activeChainId,
            timestamp,
            registrationNonce: nonce,
            chainType: 'EVM',
          },
          signature: regSignature,
          userAddress: evmAddress,
        });
      }

      const keySignature = await signTypedDataAsync({
        domain: {
          name: 'Orderly',
          version: '1',
          chainId: activeChainId,
          verifyingContract: '0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC',
        },
        types: {
          AddOrderlyKey: [
            { name: 'brokerId', type: 'string' },
            { name: 'chainId', type: 'uint256' },
            { name: 'orderlyKey', type: 'string' },
            { name: 'scope', type: 'string' },
            { name: 'timestamp', type: 'uint64' },
            { name: 'expiration', type: 'uint64' },
          ],
        },
        primaryType: 'AddOrderlyKey',
        message: {
          brokerId,
          chainId: BigInt(activeChainId),
          orderlyKey,
          scope: 'read,trading',
          timestamp: BigInt(timestamp),
          expiration: BigInt(expiration),
        },
      });

      await submitOrderlyAddKey({
        message: {
          brokerId,
          chainId: activeChainId,
          orderlyKey,
          scope: 'read,trading',
          timestamp,
          expiration,
          chainType: 'EVM',
        },
        signature: keySignature,
        userAddress: evmAddress,
      });

      setOrderlySession(accountId, publicKeyBase58, brokerId);
      if (user) {
        await syncWalletsToProfile();
      }
      await refreshBalances();
      setStatusMessage(
        language === 'fa'
          ? 'کلید معاملاتی Orderly روی شبکه اصلی ثبت و فعال شد؛ موجودی‌ها بروزرسانی شدند.'
          : 'Orderly Account & ed25519 key registered on Orderly mainnet and balances refreshed.',
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Orderly key registration cancelled or failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-start sm:items-center justify-center p-2 sm:p-4 overflow-y-auto">
      <div className="w-full max-w-2xl bg-[#111827] border border-slate-800 rounded-xl shadow-2xl overflow-hidden my-2 sm:my-6 flex flex-col max-h-[calc(100vh-1rem)] sm:max-h-[90vh]">
        <div className="flex items-start justify-between gap-4 px-4 sm:px-6 py-4 sm:py-5 border-b border-slate-800 shrink-0">
          <div>
            <h2 className="text-base sm:text-lg font-semibold text-white">{labels.title}</h2>
            <p className="text-xs text-slate-400 mt-1">{labels.subtitle}</p>
          </div>
          <button
            type="button"
            onClick={() => setAuthModalOpen(false)}
            className="p-2 min-w-[40px] min-h-[40px] flex items-center justify-center text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-4 sm:p-6 space-y-5 overflow-y-auto flex-1">
          {(isInsideIframe || isDevPrivateHost) && (
            <div className="p-3 bg-amber-950/50 border border-amber-800/70 rounded-lg text-xs text-amber-200 space-y-1">
              <div>
                {language === 'fa'
                  ? 'نکته محیط پیش‌نمایش: افزونه‌های کیف پول (MetaMask / Tonkeeper) داخل iframe یا آدرس خصوصی پیش‌نمایش محدود می‌شوند. با Publish موقت یا باز کردن آدرس عمومی، هر دو کیف پول کامل کار می‌کنند.'
                  : 'Preview environment notice: Browser extensions (MetaMask) are isolated inside cross-origin iframes, and mobile Tonkeeper requires a public manifest URL (Publish or Shared URL).'}
              </div>
            </div>
          )}

          {errorMessage && (
            <div className="p-3 bg-rose-950/60 border border-rose-800/70 rounded-lg text-xs text-rose-200">
              {errorMessage}
            </div>
          )}
          {statusMessage && (
            <div className="p-3 bg-emerald-950/60 border border-emerald-800/70 rounded-lg text-xs text-emerald-200">
              {statusMessage}
            </div>
          )}

          {/* Layer 1: Firebase + Telegram */}
          <section className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-3">
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-sm font-semibold text-white">{labels.layer1Title}</h3>
              {user && (
                <span className="text-xs text-emerald-400 font-mono-num">
                  {user.email || user.uid.slice(0, 10)} {isAdmin ? '· Admin' : ''}
                </span>
              )}
            </div>

            {!user ? (
              <div className="space-y-2.5">
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleGoogleLogin}
                  className="w-full py-2.5 px-4 bg-white text-slate-900 hover:bg-slate-100 disabled:opacity-50 text-xs font-semibold rounded-lg transition-colors cursor-pointer"
                >
                  {labels.googleSignIn}
                </button>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  {labels.googleSecurityNote}
                </p>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="text-xs text-slate-400 font-mono-num">UID: {user.uid}</div>
                <button
                  type="button"
                  onClick={signOutUser}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs text-rose-300 bg-rose-950/40 hover:bg-rose-950/70 border border-rose-800/60 rounded-lg cursor-pointer"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  <span>{labels.signOut}</span>
                </button>
              </div>
            )}

            <div className="pt-2 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-slate-400">
                {telegramUser
                  ? `${labels.telegramDetected}: @${telegramUser.username || telegramUser.id}`
                  : labels.telegramNotDetected}
              </span>
              {telegramInitData && (
                <button
                  type="button"
                  onClick={handleVerifyTelegram}
                  className="px-3 py-1.5 bg-sky-600/20 text-sky-300 border border-sky-500/40 rounded-lg hover:bg-sky-600/30 cursor-pointer"
                >
                  {labels.verifyTelegram}
                </button>
              )}
            </div>
          </section>

          {/* Layer 2: EVM Wallet (Reown AppKit + EIP-6963 Connectors) */}
          <section className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-2.5">
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-sm font-semibold text-white">{labels.layer2Title}</h3>
              {evmAddress && (
                <span className="text-xs text-emerald-400 font-mono-num">
                  {evmAddress.slice(0, 6)}...{evmAddress.slice(-4)}
                </span>
              )}
            </div>
            <p className="text-xs text-slate-400">
              {hasReownProjectId ? labels.reownNote : labels.reownMissing}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              {hasReownProjectId ? (
                <div className="inline-block">{React.createElement('appkit-button')}</div>
              ) : null}

              {isEvmConnected ? (
                <button
                  type="button"
                  onClick={() => disconnectEvm()}
                  className="px-4 py-2 text-xs font-medium bg-slate-800 hover:bg-slate-700 text-white rounded-lg cursor-pointer"
                >
                  {language === 'fa' ? 'قطع اتصال کیف پول EVM' : 'Disconnect EVM'}
                </button>
              ) : (
                connectors.map((connector) => (
                  <button
                    key={connector.uid}
                    type="button"
                    disabled={busy}
                    onClick={() => handleConnectConnector(connector)}
                    className="px-4 py-2 text-xs font-medium bg-slate-800 hover:bg-slate-700 text-white rounded-lg cursor-pointer"
                  >
                    {connector.name || labels.openReown}
                  </button>
                ))
              )}
            </div>
          </section>

          {/* Layer 3: TON Connect */}
          <section className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-2.5">
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-sm font-semibold text-white">{labels.layer3Title}</h3>
              {tonAddress && (
                <span className="text-xs text-sky-400 font-mono-num">
                  {tonAddress.slice(0, 6)}...{tonAddress.slice(-6)}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <TonConnectButton />
              {!tonAddress ? (
                <button
                  type="button"
                  onClick={handleOpenTonModal}
                  className="px-4 py-2 text-xs font-semibold bg-sky-600 hover:bg-sky-500 text-white rounded-lg cursor-pointer"
                >
                  {labels.connectTon}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => tonConnectUI.disconnect()}
                  className="px-4 py-2 text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg cursor-pointer"
                >
                  {labels.disconnectTon}
                </button>
              )}
            </div>
          </section>

          {/* Layer 4: Orderly Network Futures Key */}
          <section className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-2.5">
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                <KeyRound className="w-4 h-4 text-emerald-400" />
                <span>{labels.layer4Title}</span>
              </h3>
              {orderlyAccountId && orderlyKeyPublic && (
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
              )}
            </div>

            {orderlyAccountId && orderlyKeyPublic && hasOrderlySecret && orderlyKeyValid ? (
              <div className="text-xs text-slate-300 space-y-1 font-mono-num">
                <p className="text-emerald-400">{labels.orderlyReady}</p>
                <p className="truncate text-slate-400">Account ID: {orderlyAccountId}</p>
                <p className="truncate text-slate-400">Key: ed25519:{orderlyKeyPublic}</p>
              </div>
            ) : (
              <div className="space-y-1">
                <p className="text-xs text-slate-400">{labels.orderlyNotReady}</p>
                {orderlyStatusError && (
                  <p className="text-[11px] text-amber-300 font-mono-num">
                    {orderlyStatusError}
                  </p>
                )}
              </div>
            )}

            {discoveredBrokers.length > 0 && (
              <div className="p-2.5 bg-emerald-950/30 border border-emerald-800/50 rounded-lg space-y-1.5 text-xs">
                <div className="text-emerald-300 font-medium">
                  {language === 'fa'
                    ? 'حساب‌های ثبت‌شده Orderly شناسایی‌شده برای کیف پول شما:'
                    : 'Registered Orderly accounts detected for your wallet:'}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {discoveredBrokers.map((item) => (
                    <button
                      key={item.brokerId}
                      type="button"
                      onClick={() => setBrokerIdInput(item.brokerId)}
                      className={`px-2.5 py-1 rounded border font-mono-num cursor-pointer ${
                        brokerIdInput === item.brokerId
                          ? 'bg-emerald-600 text-white border-emerald-500'
                          : 'bg-slate-900 text-emerald-300 border-emerald-700/60 hover:bg-slate-800'
                      }`}
                    >
                      {item.brokerId} ({item.accountId.slice(0, 8)}...)
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2 text-xs">
              <label className="text-slate-400 shrink-0">Broker ID:</label>
              <input
                type="text"
                value={brokerIdInput}
                onChange={(e) => setBrokerIdInput(e.target.value)}
                placeholder="orderly"
                className="w-36 px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white font-mono-num focus:outline-none focus:border-emerald-500"
              />
              {(['orderly', 'woofi_pro', 'paisa'] as const).map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setBrokerIdInput(preset)}
                  className={`px-2 py-1 rounded border font-mono-num cursor-pointer ${
                    brokerIdInput === preset
                      ? 'bg-emerald-600/20 border-emerald-500 text-emerald-300'
                      : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-white'
                  }`}
                >
                  {preset}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="button"
                disabled={busy || !evmAddress}
                onClick={handleActivateOrderly}
                className="px-4 py-2 text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white rounded-lg cursor-pointer"
              >
                {labels.activateOrderly}
              </button>

              {user && (
                <button
                  type="button"
                  onClick={async () => {
                    await syncWalletsToProfile();
                    setStatusMessage(labels.synced);
                  }}
                  className="flex items-center gap-1.5 px-3 py-2 text-xs bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>{labels.syncToProfile}</span>
                </button>
              )}
            </div>
          </section>

          <div className="flex items-center gap-2 text-[11px] text-slate-500">
            <Shield className="w-3.5 h-3.5 shrink-0" />
            <span>
              {language === 'fa'
                ? 'تمامی کلیدهای خصوصی و امضاها سمت کیف پول شما باقی می‌مانند؛ سرور هیچ دسترسی به دارایی شما ندارد.'
                : 'Non-custodial architecture: all swaps, deposits, and signatures stay inside your personal wallets.'}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
