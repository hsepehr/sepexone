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

export function isTelegramMiniApp(): boolean {
  const tg = webApp();
  return Boolean(tg && (tg.initData || (tg.platform && tg.platform !== 'unknown')));
}

/** Opens this site (on the given page) in the phone's own browser. */
export function openInExternalBrowser(section?: string) {
  const url = new URL(window.location.origin + window.location.pathname);
  if (section) url.searchParams.set('section', section);
  const tg = webApp();
  if (tg?.openLink) {
    // try_browser asks Telegram for the system browser instead of its in-app one
    tg.openLink(url.toString(), { try_browser: 'chrome', try_instant_view: false });
  } else {
    window.open(url.toString(), '_blank', 'noopener');
  }
}
