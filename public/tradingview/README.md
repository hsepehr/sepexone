# TradingView Advanced Charts

The Futures page chart needs TradingView's Advanced Charts library, which is licensed separately
and is not on npm. Put the library's `charting_library/` folder here, so that this file exists:

    public/tradingview/charting_library/charting_library.js

Get it from the Kabuli Paisa (Orderly One) repository, which already ships it, or request access at
https://www.tradingview.com/advanced-charts/. Everything else on the Futures page works without it;
only the chart area stays empty.
