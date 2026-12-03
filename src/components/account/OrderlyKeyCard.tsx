import React, { useState } from 'react';
import { CheckCircle2, KeyRound, RefreshCw } from 'lucide-react';
import { useAccount, useSignTypedData } from 'wagmi';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { t } from '../../i18n/translations';
import {
  deriveOrderlyAccountId,
  fetchOrderlyAccount,
  generateOrderlyTradingKeyPair,
  getOrderlyRegistrationNonce,
  getStoredBrokerId,
  setStoredBrokerId,
  submitOrderlyAddKey,
  submitOrderlyRegisterAccount,
} from '../../utils/orderlyClient';

/** Advanced: Orderly futures account + trading key (moved here from the old identity modal). */
export function OrderlyKeyCard() {
  const {
    language,
    user,
    evmAddress,
    orderlyAccountId,
    orderlyKeyPublic,
    hasOrderlySecret,
    orderlyKeyValid,
    orderlyStatusError,
    discoveredBrokers,
    setOrderlySession,
    refreshBalances,
    syncWalletsToProfile,
  } = useAuthBridge();
  const labels = t(language).authModal;
  const { chainId } = useAccount();
  const { signTypedDataAsync } = useSignTypedData();
  const [brokerIdInput, setBrokerIdInput] = useState(() => getStoredBrokerId());
  const [statusMessage, setStatusMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const [busy, setBusy] = useState(false);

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
    <div className="space-y-2">
      {errorMessage && (
        <div className="p-2.5 bg-rose-950/60 border border-rose-800/70 rounded-lg text-xs text-rose-200">{errorMessage}</div>
      )}
      {statusMessage && (
        <div className="p-2.5 bg-emerald-950/60 border border-emerald-800/70 rounded-lg text-xs text-emerald-200">{statusMessage}</div>
      )}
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
    </div>
  );
}
