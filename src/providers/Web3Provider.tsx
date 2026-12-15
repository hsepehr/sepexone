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

function isDebug(): boolean {
  try {
    return localStorage.getItem('sepex_debug') === '1';
  } catch {
    return false;
  }
}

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
type AppKitLike = { open: () => Promise<unknown> | void; getUniversalProvider?: () => Promise<unknown> };
function buildWallets(): { config: Config; appKit: AppKitLike | null } {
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
        // with the on-page console on (see index.html), Reown logs every step of the connection
        debug: isDebug(),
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

/**
 * Reown encodes the wc: link twice when it thinks it runs in Telegram on Android ("Telegram decodes it
 * once"). Telegram's current Android app passes the link on unchanged, so Trust / MetaMask received
 * uri=wc%253A… , opened, and could not read the pairing (the log showed exactly that). Undo the extra
 * encoding before the link leaves the page. A link encoded once is left as it is.
 */
/**
 * Inside Telegram, the same test Reown uses. Telegram injects TelegramWebviewProxy itself, while
 * window.Telegram only exists once telegram-web-app.js has loaded from telegram.org, which can fail
 * where Telegram is blocked. Then Reown still acted as "inside Telegram" (double-encoded links) while
 * every fix here stayed off.
 */
function inTelegramWebView(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as { Telegram?: unknown; TelegramWebviewProxy?: unknown; TelegramWebviewProxyProto?: unknown };
  return Boolean(w.Telegram || w.TelegramWebviewProxy || w.TelegramWebviewProxyProto);
}

function fixDoubleEncodedWalletLinks() {
  if (typeof window === 'undefined') return;
  if (!inTelegramWebView() || !/Android/i.test(navigator.userAgent)) return;
  const open = window.open.bind(window);
  window.open = ((url?: string | URL, target?: string, features?: string) => {
    let next = url;
    if (typeof url === 'string' && /[?&]uri=wc%253A/i.test(url)) {
      next = url.replace(/([?&]uri=)([^&#]+)/i, (_m, key: string, value: string) => key + decodeURIComponent(value));
    }
    return open(next, target, features);
  }) as typeof window.open;
}
fixDoubleEncodedWalletLinks();

const { config: wagmiConfig, appKit } = buildWallets();

/** Opens the Reown wallet picker when it is configured; returns false if it is not available. */
export function openEvmWalletModal(): boolean {
  if (!appKit) return false;
  void appKit.open();
  return true;
}

/**
 * The WalletConnect provider itself. Its wagmi connector is added only after Reown has finished
 * starting, so looking it up among the wagmi connectors when the page mounts found nothing and the
 * Telegram fixes below silently never switched on. Ask Reown for it instead: it waits until ready.
 */
async function getWalletConnectProvider(): Promise<unknown> {
  try {
    const fromAppKit = await appKit?.getUniversalProvider?.();
    if (fromAppKit) return fromAppKit;
  } catch {
    /* fall back to the wagmi connector */
  }
  const connector = wagmiConfig.connectors.find((c) => c.id === 'walletConnect');
  return connector?.getProvider();
}

const DEEPLINK_KEY = 'WALLETCONNECT_DEEPLINK_CHOICE';
const isPhone = () => typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

type WcSessionProvider = {
  session?: { topic?: string; peer?: { metadata?: { name?: string; redirect?: { native?: string; universal?: string } } } };
  client?: { on?: (event: string, cb: (e: { topic?: string; id?: number }) => void) => void };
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
    const inTelegram = inTelegramWebView();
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

/**
 * Inside Telegram the page is paused as soon as the wallet app comes to the front. WalletConnect opens
 * the wallet at the same moment it sends a request, so in Telegram the request was often cut off and
 * Trust / MetaMask opened with nothing to sign. Here WalletConnect does not open the wallet itself;
 * we open it only after the relay has accepted the request ("session_request_sent"), so the wallet
 * finds it waiting. The wallet's answer is kept by the relay until Telegram resumes the page.
 */
const watchedProviders = new WeakSet<object>();
function useTelegramWalletRequests() {
  useEffect(() => {
    const inTelegram = inTelegramWebView();
    if (!appKit || !isPhone() || !inTelegram) return;
    let walletHref = '';
    const setup = async () => {
      try {
        const connection = wagmiConfig.state.current ? wagmiConfig.state.connections.get(wagmiConfig.state.current) : undefined;
        if (!connection || connection.connector.id !== 'walletConnect') return;
        const provider = (await connection.connector.getProvider()) as WcSessionProvider | undefined;
        if (!provider) return;
        // the wallet picked in the Reown list, else the connected wallet's own app link
        let saved: { href?: string } | null = null;
        try {
          saved = JSON.parse(localStorage.getItem(DEEPLINK_KEY) || 'null');
        } catch {
          saved = null;
        }
        const peer = provider.session?.peer?.metadata;
        walletHref = saved?.href || peer?.redirect?.native || peer?.redirect?.universal || walletHref;
        // stop WalletConnect from opening the wallet before the request is out
        localStorage.removeItem(DEEPLINK_KEY);
        if (watchedProviders.has(provider) || !provider.client?.on) return;
        watchedProviders.add(provider);
        provider.client.on('session_request_sent', ({ topic, id }) => {
          if (isDebug()) console.info('[sepex] request sent', { id, topic, walletHref });
          if (!walletHref || !topic || id === undefined || topic !== provider.session?.topic) return;
          if (walletHref.startsWith('https://t.me')) return;
          const base = walletHref.endsWith('/') ? walletHref.slice(0, -1) : walletHref;
          window.open(`${base}/wc?requestId=${id}&sessionTopic=${topic}`, '_blank', 'noreferrer noopener');
        });
      } catch {
        /* storage or provider unavailable */
      }
    };
    void setup();
    const timers: ReturnType<typeof setTimeout>[] = [];
    const stop = watchConnection(wagmiConfig, {
      onChange: () => {
        void setup();
        // Reown saves its deep link a moment after the connection; take it over once that is done
        timers.push(setTimeout(() => void setup(), 1500));
      },
    });
    return () => {
      stop();
      timers.forEach(clearTimeout);
    };
  }, []);
}

/**
 * While Trust / MetaMask is in front, Telegram freezes the Mini App. Its WalletConnect socket can come
 * back "open" but dead, so the wallet's approval (Connect, or a signature) waits on the relay and the
 * wallet keeps showing "Connecting…". When Telegram shows the page again, reopen the socket at once so
 * the waiting approval arrives, instead of waiting for WalletConnect's own heartbeat to notice.
 */
type WcRelayer = { restartTransport?: () => Promise<void> };
function useTelegramRelayRestart() {
  useEffect(() => {
    if (!appKit || !inTelegramWebView()) return;
    let last = 0;
    const restart = async () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < 3000) return;
      // Only for a connected wallet (signature requests). While a connection is still being approved,
      // a restart makes Reown drop that pairing and open the wallet again with a new one (the log
      // showed exactly that), so the first Connect in Trust was lost.
      if (wagmiConfig.state.status !== 'connected') return;
      last = Date.now();
      try {
        const provider = (await getWalletConnectProvider()) as { client?: { core?: { relayer?: WcRelayer } } } | undefined;
        const relayer = provider?.client?.core?.relayer;
        if (!relayer?.restartTransport) return;
        if (isDebug()) console.info('[sepex] page visible again: reopening the wallet relay');
        await relayer.restartTransport();
      } catch (err) {
        if (isDebug()) console.warn('[sepex] relay restart failed', err);
      }
    };
    const onVisible = () => void restart();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, []);
}

/**
 * Trust approves the connection (it then lists Sepex One among its connected sites), and WalletConnect
 * on the page stores the session, but inside Telegram Reown has often moved on to a fresh pairing by
 * then, so nothing on the page picks the stored session up and the wallet stays "not connected".
 * When a session arrives and the page is still not connected, reload: on load Reown restores the
 * newest stored session and the wallet shows as connected.
 */
function useTelegramAdoptSession() {
  useEffect(() => {
    if (!appKit || !inTelegramWebView()) return;
    let cancelled = false;
    (async () => {
      try {
        const provider = (await getWalletConnectProvider()) as
          | { client?: { on?: (event: string, cb: (e: { session?: { topic?: string } }) => void) => void } }
          | undefined;
        if (cancelled || !provider?.client?.on || watchedProviders.has(provider.client)) return;
        watchedProviders.add(provider.client);
        provider.client.on('session_connect', ({ session }) => {
          if (isDebug()) console.info('[sepex] wallet session arrived', session?.topic);
          setTimeout(() => {
            if (wagmiConfig.state.status === 'connected') return;
            if (isDebug()) console.info('[sepex] page not connected yet: reloading to pick up the session');
            window.location.reload();
          }, 2000);
        });
      } catch {
        /* provider unavailable */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
}

/**
 * In Telegram the first Connect was lost every time: the log showed two wallet links made 3 seconds
 * apart for one tap. WalletConnect deletes the earlier, still-waiting pairing whenever a new connection
 * is started, so Trust approved the first link but the page no longer listened for it, and only the
 * second "Open" worked. Keep one pairing per connection attempt: a second start while the first is
 * still waiting reuses the first link instead of replacing it. In debug mode, log who asked, so the
 * second caller can be identified.
 */
type WcUniversalProvider = {
  connect: (params: unknown) => Promise<unknown>;
  on?: (event: string, cb: (uri: string) => void) => void;
  events?: { emit: (event: string, value: unknown) => void };
};
// The duplicate start comes 2-3 s after the first. A later start is the person pressing "Open" again,
// which Reown answers with a fresh link that it opens itself, so let that one through.
const PENDING_PAIRING_MS = 10_000;
function useTelegramSinglePairing() {
  useEffect(() => {
    if (!appKit || !inTelegramWebView()) return;
    let cancelled = false;
    (async () => {
      try {
        const provider = (await getWalletConnectProvider()) as WcUniversalProvider | undefined;
        if (cancelled || !provider?.connect || watchedProviders.has(provider.connect)) return;
        const original = provider.connect;
        let pending: { promise: Promise<unknown>; uri: string; started: number } | null = null;
        provider.on?.('display_uri', (uri) => {
          if (pending && !pending.uri) pending.uri = uri;
        });
        const wrapped = function (this: unknown, params: unknown) {
          if (pending && Date.now() - pending.started < PENDING_PAIRING_MS) {
            if (isDebug()) console.info('[sepex] wallet connect asked again: keeping the first link', new Error().stack);
            const { uri } = pending;
            if (uri) setTimeout(() => provider.events?.emit('display_uri', uri), 0);
            return pending.promise;
          }
          if (isDebug()) console.info('[sepex] wallet connect started', new Error().stack);
          const promise = original.call(this ?? provider, params);
          const entry = { promise, uri: '', started: Date.now() };
          pending = entry;
          const clear = () => {
            if (pending === entry) pending = null;
          };
          promise.then(clear, clear);
          return promise;
        };
        provider.connect = wrapped;
        watchedProviders.add(provider.connect);
        if (isDebug()) console.info('[sepex] wallet link guard ready');
      } catch {
        /* provider unavailable */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
}

export function Web3Provider({ children }: { children: React.ReactNode }) {
  useTelegramSinglePairing();
  useTelegramRelayRestart();
  useTelegramAdoptSession();
  useWalletDeepLinkForRequests();
  useTelegramWalletRequests();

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
