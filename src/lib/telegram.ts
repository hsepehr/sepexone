/**
 * Inside the Telegram Mini App, WalletConnect signatures and the futures servers do not work reliably:
 * Telegram pauses the page while the wallet app is open (requests never reach the wallet), and a proxy
 * set in Telegram only carries Telegram's own traffic, not the page's. So for those, send people to
 * the phone's browser, where both work.
 */
type TelegramWebApp = {
  initData?: string;
  platform?: string;
  openTelegramLink?: (url: string) => void;
  switchInlineQuery?: (query: string, chatTypes?: string[]) => void;
  openLink?: (url: string, options?: { try_browser?: string; try_instant_view?: boolean }) => void;
};

function webApp(): TelegramWebApp | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { Telegram?: { WebApp?: TelegramWebApp } }).Telegram?.WebApp;
}

/**
 * True inside Telegram: the Mini App, or Telegram's in-app browser (any webview). index.html removes
 * window.Telegram in normal browsers, so whatever still has Telegram.WebApp here is Telegram.
 */
export function isTelegramMiniApp(): boolean {
  return Boolean(webApp());
}

/** Telegram's signed proof of who opened the Mini App; empty anywhere else. */
export const telegramInitData = (): string => webApp()?.initData || '';

/** What came after ?startapp= in the t.me link that opened the Mini App. */
export function telegramStartParam(): string | null {
  return new URLSearchParams(telegramInitData()).get('start_param');
}

/**
 * The page a start parameter stands for: p2p_<order> is a P2P order, ad_<id> a P2P ad, spot_<BASE>_<QUOTE> a Spot
 * market. The server writes these (server/p2p/p2p.ts, server/telegram/inline.ts).
 */
export function startPath(start: string | null): string | null {
  const order = /^p2p_(\d{6,20})$/.exec(start ?? '');
  if (order) return `/p2p#/order/${order[1]}`;
  const ad = /^ad_(\d{1,18})$/.exec(start ?? '');
  if (ad) return `/p2p#/ad/${ad[1]}`;
  const market = /^spot_([A-Z0-9]{2,16})_([A-Z0-9]{2,16})$/.exec(start ?? '');
  return market ? `/?section=spot&market=${market[1]}/${market[2]}` : null;
}

/**
 * Lets the person pick a Telegram chat for their P2P ad. In the Mini App the bot writes the card itself (inline mode);
 * where that is not possible, the link is shared as an ordinary message.
 */
export function shareAd(id: string, link: string, text: string) {
  const tg = webApp();
  try {
    if (tg?.initData && tg.switchInlineQuery) return tg.switchInlineQuery(`ad ${id}`, ['users', 'groups', 'channels']);
  } catch {
    /* inline mode is off, or this Telegram is too old */
  }
  const url = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(text)}`;
  if (tg?.initData && tg.openTelegramLink) tg.openTelegramLink(url);
  else window.open(url, '_blank', 'noopener');
}

/**
 * Moves to the page the Mini App was opened for. Telegram's data is in the address only on that first load, but the
 * start parameter stays for the whole visit, so going back to the home page later does not jump here again.
 */
export function openStartPage() {
  const to = window.location.hash.includes('tgWebAppData=') ? startPath(telegramStartParam()) : null;
  if (to) window.history.replaceState(null, '', to);
}

/** Opens this site (on the given page) in the phone's own browser. */
export function openInExternalBrowser(section?: string, params: Record<string, string> = {}) {
  const url = new URL(window.location.origin + window.location.pathname);
  if (section) url.searchParams.set('section', section);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const tg = webApp();
  if (tg?.initData && tg.openLink) {
    // a real Mini App: try_browser asks Telegram for the system browser instead of its in-app one
    tg.openLink(url.toString(), { try_browser: 'chrome', try_instant_view: false });
    return;
  }
  if (/Android/i.test(navigator.userAgent)) {
    // Telegram's in-app browser on Android: hand the page to Chrome (or the default browser)
    const fallback = encodeURIComponent(url.toString());
    window.location.href = `intent://${url.host}${url.pathname}${url.search}#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=${fallback};end`;
    return;
  }
  window.open(url.toString(), '_blank', 'noopener');
}
