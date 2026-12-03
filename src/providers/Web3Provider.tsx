import React, { useEffect, useMemo, useState } from 'react';
import { TonConnectUIProvider } from '@tonconnect/ui-react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createConfig, http, WagmiProvider, type Config } from 'wagmi';
import { arbitrum, avalanche, base, bsc, mainnet, optimism, polygon } from 'wagmi/chains';
import { injected } from 'wagmi/connectors';

const queryClient = new QueryClient();

const reownProjectId = (import.meta.env.VITE_REOWN_PROJECT_ID || '').trim();
export const hasReownProjectId = Boolean(reownProjectId && reownProjectId.length >= 16);

let appKitInstance: { open: () => Promise<unknown> | void } | null = null;
/** Opens the Reown wallet picker when it is configured; returns false if it is not available. */
export function openEvmWalletModal(): boolean {
  if (!appKitInstance) return false;
  void appKitInstance.open();
  return true;
}

const defaultWagmiConfig: Config = createConfig({
  chains: [arbitrum, base, optimism, mainnet, bsc, polygon, avalanche],
  connectors: [injected()],
  transports: {
    [arbitrum.id]: http(),
    [base.id]: http(),
    [optimism.id]: http(),
    [mainnet.id]: http(),
    [bsc.id]: http(),
    [polygon.id]: http(),
    [avalanche.id]: http(),
  },
});

export function Web3Provider({ children }: { children: React.ReactNode }) {
  const [wagmiConfig, setWagmiConfig] = useState<Config>(defaultWagmiConfig);

  useEffect(() => {
    if (!hasReownProjectId) return;

    let cancelled = false;
    (async () => {
      try {
        const [{ createAppKit }, { WagmiAdapter }, networksMod] = await Promise.all([
          import('@reown/appkit/react'),
          import('@reown/appkit-adapter-wagmi'),
          import('@reown/appkit/networks'),
        ]);

        const appNetworks = [
          networksMod.arbitrum,
          networksMod.base,
          networksMod.optimism,
          networksMod.mainnet,
          networksMod.bsc,
          networksMod.polygon,
          networksMod.avalanche,
        ] as [
          typeof networksMod.arbitrum,
          typeof networksMod.base,
          typeof networksMod.optimism,
          typeof networksMod.mainnet,
          typeof networksMod.bsc,
          typeof networksMod.polygon,
          typeof networksMod.avalanche,
        ];

        const wagmiAdapter = new WagmiAdapter({
          networks: appNetworks,
          projectId: reownProjectId,
          ssr: false,
        });

        appKitInstance = createAppKit({
          adapters: [wagmiAdapter],
          networks: appNetworks,
          projectId: reownProjectId,
          metadata: {
            name: 'Sepex One',
            description: 'Multi-Chain DeFi Exchange & Orderly Futures Terminal',
            url: typeof window !== 'undefined' ? window.location.origin : 'https://sepex.one',
            icons: [typeof window !== 'undefined' ? `${window.location.origin}/sepex-icon.svg` : ''],
          },
          features: {
            analytics: false,
            email: false,
            socials: ['google'],
            emailShowWallets: true,
          },
        });

        if (!cancelled) {
          setWagmiConfig(wagmiAdapter.wagmiConfig);
        }
      } catch (err) {
        console.warn('Reown AppKit fallback to injected Wagmi connector:', err);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  const manifestUrl = useMemo(() => {
    if (typeof window === 'undefined') return '/tonconnect-manifest.json';
    return `${window.location.origin}/tonconnect-manifest.json`;
  }, []);

  return (
    <TonConnectUIProvider manifestUrl={manifestUrl}>
      <WagmiProvider config={wagmiConfig}>
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      </WagmiProvider>
    </TonConnectUIProvider>
  );
}
