/**
 * TradingView Advanced Charts (licensed, not on npm, never in git).
 *
 * The files live in public/charting_library/ (ignored by git). On Firebase App Hosting the build puts
 * them there from a private Cloud Storage bucket (scripts/fetch-charting-library.mjs), so the site
 * serves them from its own origin, which the library requires.
 */
export const TRADINGVIEW_LIBRARY_PATH = (import.meta.env.VITE_TRADINGVIEW_LIBRARY_PATH || '/charting_library/').trim().replace(/\/?$/, '/');

/** Chart backgrounds: the same colour as the panels around each chart, so the chart blends in. */
export const SPOT_CHART_BG = '#111827';
/** Futures panels (the SDK's base-9 colour, see orderly.css). */
export const FUTURES_CHART_BG = '#0F1420';

export const TRADINGVIEW_ATTRIBUTION_URL = 'https://www.tradingview.com';

/** The minimal part of the library's API this site uses. */
export interface TvWidget {
  onChartReady(cb: () => void): void;
  activeChart(): { setSymbol(symbol: string, cb?: () => void): void };
  remove(): void;
}
export interface TvGlobal {
  widget: new (options: Record<string, unknown>) => TvWidget;
}

declare global {
  interface Window {
    TradingView?: TvGlobal;
  }
}

let loading: Promise<TvGlobal> | null = null;

function inject(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => {
      s.remove();
      reject(new Error(`Could not load ${src}`));
    };
    document.head.appendChild(s);
  });
}

/**
 * Loads the library once. Rejects when its files are missing (for example on a local copy without
 * public/charting_library/), so the caller can draw its simple chart instead.
 */
export function loadTradingView(): Promise<TvGlobal> {
  if (window.TradingView?.widget) return Promise.resolve(window.TradingView);
  if (!loading) {
    loading = (async () => {
      // the standalone build defines window.TradingView; older packages only have charting_library.js
      for (const file of ['charting_library.standalone.js', 'charting_library.js']) {
        try {
          await inject(`${TRADINGVIEW_LIBRARY_PATH}${file}`);
          if (window.TradingView?.widget) return window.TradingView;
        } catch {
          /* try the next file */
        }
      }
      throw new Error('TradingView charting_library is not installed');
    })();
    loading.catch(() => {
      loading = null;
    });
  }
  return loading;
}
