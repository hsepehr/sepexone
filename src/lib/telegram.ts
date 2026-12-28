/**
 * Inside the Telegram Mini App, WalletConnect signatures and the futures servers do not work reliably:
 * Telegram pauses the page while the wallet app is open (requests never reach the wallet), and a proxy
 * set in Telegram only carries Telegram's own traffic, not the page's. So for those, send people to
 * the phone's browser, where both work.
 */
type TelegramWebApp = {
  initData?: string;
  platform?: string;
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

/** What came after ?startapp= in the t.me link that opened the Mini App. */
export function telegramStartParam(): string | null {
  return new URLSearchParams(webApp()?.initData || '').get('start_param');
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
