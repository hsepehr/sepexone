import React, { useEffect, useMemo } from 'react';
import { TonConnectUIProvider } from '@tonconnect/ui-react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createConfig, http, WagmiProvider, type Config } from 'wagmi';
import { arbitrum, avalanche, base, bsc, mainnet, optimism, polygon } from 'wagmi/chains';
import { injected } from 'wagmi/connectors';
import { createAppKit } from '@reown/appkit/react';
import { WagmiAdapter } from '@reown/appkit-adapter-wagmi';
import {
  arbitrum as akArbitrum,
  avalanche as akAvalanche,
  base as akBase,
  bsc as akBsc,
  mainnet as akMainnet,
  optimism as akOptimism,
  polygon as akPolygon,
  type AppKitNetwork,
} from '@reown/appkit/networks';
import { watchConnection } from 'wagmi/actions';

const queryClient = new QueryClient();

const reownProjectId = (import.meta.env.VITE_REOWN_PROJECT_ID || '').trim();
export const hasReownProjectId = Boolean(reownProjectId && reownProjectId.length >= 16);

/**
 * One wagmi config for the whole life of the page, built before the first render.
 *
 * It used to start with an injected-only config and swap in the Reown one a moment later. In a
 * phone browser (no window.ethereum) that first config "reconnected" to nothing and saved an empty
 * connection list over the saved WalletConnect one, so after every reload the wallet looked
 * disconnected and Orderly asked to connect again. The first taps also hit the injected fallback
 * ("No EVM wallet found") while the Reown modal was still loading.
 */
function buildWallets(): { config: Config; appKit: { open: () => Promise<unknown> | void } | null } {
  if (hasReownProjectId) {
    try {
      const networks: [AppKitNetwork, ...AppKitNetwork[]] = [akArbitrum, akBase, akOptimism, akMainnet, akBsc, akPolygon, akAvalanche];
      const adapter = new WagmiAdapter({ networks, projectId: reownProjectId, ssr: false });
      const origin = typeof window !== 'undefined' ? window.location.origin : 'https://sepex.one';
      const appKit = createAppKit({
        adapters: [adapter],
        networks,
        projectId: reownProjectId,
        metadata: {
          name: 'Sepex One',
          description: 'Multi-Chain DeFi Exchange & Futures Terminal',
          url: origin,
          icons: [`${origin}/sepex-icon.svg`],
        },
        features: {
          analytics: false,
          email: false,
          socials: ['google'],
          emailShowWallets: true,
        },
      });
      return { config: adapter.wagmiConfig, appKit };
    } catch (err) {
      console.warn('Reown AppKit unavailable, using the browser wallet only:', err);
    }
  }
  return {
    config: createConfig({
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
    }),
    appKit: null,
  };
}

const { config: wagmiConfig, appKit } = buildWallets();

/** Opens the Reown wallet picker when it is configured; returns false if it is not available. */
export function openEvmWalletModal(): boolean {
  if (!appKit) return false;
  void appKit.open();
  return true;
}

const DEEPLINK_KEY = 'WALLETCONNECT_DEEPLINK_CHOICE';
const isPhone = () => typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

type WcSessionProvider = {
  session?: { peer?: { metadata?: { name?: string; redirect?: { native?: string; universal?: string } } } };
};

/**
 * Signature requests (Orderly's "Enable trading", swaps, withdrawals) open the wallet app only when
 * the browser knows which app it is. Reown saves that when the wallet is picked from its list, but not
 * when the phone connected by scanning the QR code, so then every request had to be found in the
 * wallet by hand. Take it from the connected wallet's own details instead.
 */
function useWalletDeepLinkForRequests() {
  useEffect(() => {
    // Inside Telegram, opening the wallet the moment a request is sent pauses the page before the request
    // is out, so the wallet opens with nothing to sign. Keep Telegram as it was: the person switches.
    const inTelegram = Boolean((window as unknown as { Telegram?: unknown }).Telegram);
    if (!appKit || !isPhone() || inTelegram) return;
    const remember = async () => {
      try {
        if (localStorage.getItem(DEEPLINK_KEY)) return;
        const connection = wagmiConfig.state.current ? wagmiConfig.state.connections.get(wagmiConfig.state.current) : undefined;
        if (!connection || connection.connector.id !== 'walletConnect') return;
        const provider = (await connection.connector.getProvider()) as WcSessionProvider | undefined;
        const peer = provider?.session?.peer?.metadata;
        // a custom scheme (trust://, metamask://) opens the app even when the request is not a direct tap
        const href = peer?.redirect?.native || peer?.redirect?.universal;
        if (href) localStorage.setItem(DEEPLINK_KEY, JSON.stringify({ href, name: peer?.name || 'Wallet' }));
      } catch {
        /* storage or provider unavailable */
      }
    };
    void remember();
    return watchConnection(wagmiConfig, { onChange: () => void remember() });
  }, []);
}

export function Web3Provider({ children }: { children: React.ReactNode }) {
  useWalletDeepLinkForRequests();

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
