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
    dataReady(cb: () => void): boolean;
    chartType(): number;
    setChartType(type: number): void;
    onChartTypeChanged(): { subscribe(owner: null, cb: (type: number) => void): void };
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

export interface SdkChart {
  /** differs for every chart the SDK builds */
  id: number;
  widget: TvWidget;
  container: HTMLElement;
}
let sdkChart: SdkChart | null = null;
let sdkCharts = 0;
const sdkChartListeners = new Set<() => void>();
function setSdkChart(chart: SdkChart | null) {
  sdkChart = chart;
  sdkChartListeners.forEach((f) => f());
}
/** The chart the Futures SDK shows now, for useSyncExternalStore. */
export const currentSdkChart = () => sdkChart;
export function onSdkChart(listener: () => void): () => void {
  sdkChartListeners.add(listener);
  return () => sdkChartListeners.delete(listener);
}

const patched = new WeakSet<TvGlobal>();

/**
 * Two things the Futures SDK has no setting for on phones. It creates its charts right after its own copy of the
 * library has loaded, so this wraps the chart class just before that, to
 * - keep TradingView's drawing toolbar (trend lines, Fibonacci, ...), which the SDK always switches off there. It
 *   starts folded, behind the small handle on the chart's left edge, as on Spot;
 * - hand out the chart, for the chart type button (the SDK's own "chart ready" signal does not always come).
 */
export function hookSdkCharts(): void {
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
          if (options.container instanceof HTMLElement) setSdkChart({ id: ++sdkCharts, widget: this, container: options.container });
        }
        remove() {
          if (sdkChart?.widget === this) setSdkChart(null);
          super.remove();
        }
      };
    },
    true, // "load" does not bubble; capturing also runs before the SDK's own handler
  );
}
