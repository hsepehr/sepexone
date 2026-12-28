/**
 * TradingView Advanced Charts (licensed, not on npm, never in git).
 *
 * The files live in public/charting_library/ (ignored by git). On Firebase App Hosting the build puts
 * them there from a private Cloud Storage bucket (scripts/fetch-charting-library.mjs), so the site
 * serves them from its own origin, which the library requires.
 */
export const TRADINGVIEW_LIBRARY_PATH = (import.meta.env.VITE_TRADINGVIEW_LIBRARY_PATH || '/charting_library/').trim().replace(/\/?$/, '/');

/** Chart background: the colour of the Spot and Futures panels (the SDK's base-9, see orderly.css), so the chart blends in. */
export const CHART_BG = '#0F1420';

export const TRADINGVIEW_ATTRIBUTION_URL = 'https://www.tradingview.com';

/** The minimal part of the library's API this site uses. */
export interface TvWidget {
  onChartReady(cb: () => void): void;
  activeChart(): {
    setSymbol(symbol: string, cb?: () => void): void;
    setResolution(resolution: string): void;
    executeActionById(action: string): void;
    onIntervalChanged(): { subscribe(owner: null, cb: (resolution: string) => void): void };
  };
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

const patched = new WeakSet<TvGlobal>();

/**
 * The Futures SDK switches TradingView's drawing toolbar (trend lines, Fibonacci, ...) off on phones and has no
 * setting for it. It creates its charts right after its own copy of the library has loaded, so this runs just
 * before that and takes "left_toolbar" out of the switched-off features. The toolbar starts folded, behind the
 * small handle on the chart's left edge, as on Spot.
 */
export function keepDrawingToolbar(): void {
  document.addEventListener(
    'load',
    (e) => {
      const TV = window.TradingView;
      if (!(e.target instanceof HTMLScriptElement) || !TV?.widget || patched.has(TV)) return;
      patched.add(TV);
      const Original = TV.widget;
      TV.widget = class extends Original {
        constructor(options: Record<string, unknown>) {
          const off = options.disabled_features;
          super(Array.isArray(off) ? { ...options, disabled_features: off.filter((f) => f !== 'left_toolbar') } : options);
        }
      };
    },
    true, // "load" does not bubble; capturing also runs before the SDK's own handler
  );
}
