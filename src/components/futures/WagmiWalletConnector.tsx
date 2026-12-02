import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { WalletConnectorContext, type WalletConnectorContextState, type WalletState } from '@orderly.network/hooks';
import { ChainNamespace } from '@orderly.network/types';
import { useConnection, useDisconnect, useSwitchChain } from 'wagmi';

/**
 * Bridges the site's own wagmi / Reown AppKit wallet to the Orderly SDK, so the
 * futures page uses the same EVM wallet as the rest of Sepex One instead of
 * opening a second wallet modal.
 */
export function WagmiWalletConnector({
  onRequestConnect,
  children,
}: {
  onRequestConnect: () => void;
  children: React.ReactNode;
}) {
  const { address, connector, chainId, status } = useConnection();
  const { disconnectAsync } = useDisconnect();
  const { switchChainAsync, chains, isPending: settingChain } = useSwitchChain();
  const [provider, setProvider] = useState<unknown>(null);

  useEffect(() => {
    let cancelled = false;
    setProvider(null);
    if (!connector || !address) return;
    connector
      .getProvider()
      .then((p) => {
        if (!cancelled) setProvider(p ?? null);
      })
      .catch(() => {
        if (!cancelled) setProvider(null);
      });
    return () => {
      cancelled = true;
    };
  }, [connector, address]);

  const wallet = useMemo<WalletState | null>(() => {
    if (!address || !connector || !provider || !chainId) return null;
    return {
      label: connector.name,
      icon: connector.icon ?? '',
      provider: provider as WalletState['provider'],
      accounts: [{ address }],
      chains: [{ id: chainId, namespace: ChainNamespace.evm }],
    };
  }, [address, connector, provider, chainId]);

  const connect = useCallback(async (options?: { autoSelect?: { disableModals?: boolean } }) => {
    // Orderly calls connect() with disableModals to restore a session silently; wagmi reconnects on its own.
    if (wallet) return [wallet];
    if (!options?.autoSelect?.disableModals) onRequestConnect();
    return [];
  }, [wallet, onRequestConnect]);

  const disconnect = useCallback(async () => {
    await disconnectAsync();
    return [];
  }, [disconnectAsync]);

  const setChain = useCallback(
    async ({ chainId: next }: { chainId: string | number }) => {
      const id = typeof next === 'string' ? Number.parseInt(next, next.startsWith('0x') ? 16 : 10) : next;
      await switchChainAsync({ chainId: id });
      return true;
    },
    [switchChainAsync],
  );

  const value = useMemo<WalletConnectorContextState>(
    () => ({
      connect,
      disconnect,
      connecting: status === 'connecting' || status === 'reconnecting',
      setChain: setChain as WalletConnectorContextState['setChain'],
      chains: [...chains] as WalletConnectorContextState['chains'],
      wallet,
      connectedChain: wallet && chainId ? { id: chainId, namespace: ChainNamespace.evm } : null,
      settingChain,
      namespace: wallet ? ChainNamespace.evm : null,
    }),
    [connect, disconnect, status, setChain, chains, wallet, chainId, settingChain],
  );

  return <WalletConnectorContext.Provider value={value}>{children}</WalletConnectorContext.Provider>;
}
