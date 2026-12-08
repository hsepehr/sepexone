# TradingView Advanced Charts (Spot and Futures)

The Spot and Futures charts use TradingView's Advanced Charts library (v33.1.0). It is licensed
separately, is not on npm, and **must never be committed**: this repository is public. `.gitignore`
blocks `public/charting_library/`.

## How it works

- **Spot** (`src/components/spot/TradingViewChart.tsx`): the browser fetches candles itself.
  Big coins come from Binance's public API (`data-api.binance.vision`). TON tokens come from their
  STON.fi pool: the history of that pool from GeckoTerminal (STON.fi's API has no candle history) and
  the live price of the newest candle from `api.ston.fi`. The server and database do no work for the
  chart. Nothing is fetched while the tab is hidden. Only when every outside source fails does the chart
  ask `/api/spot/candles`. If the library files are missing, the page draws the simple
  lightweight-charts chart instead.
- **Futures** (Orderly SDK): the SDK draws the TradingView chart and its candles come from Orderly's
  public API straight to the browser.
- Under every chart: "Charts powered by TradingView", linked to https://www.tradingview.com (licence).

## Where the files go

The library must be served from the site's own address, so it ends up in `dist/charting_library/`.

**On your computer:** copy the `charting_library` folder (the one that contains
`charting_library.js`) to `public/charting_library/`. Run `npm run dev`.

**On the live site (Firebase App Hosting):** keep the folder in a private Cloud Storage bucket. Each
build copies it in (`npm run build` runs `scripts/fetch-charting-library.mjs` first), and the server
copies it at start if the build could not.

1. Google Cloud Console, project `sepex-one`, Cloud Storage, Buckets, Create:
   name `sepex-one-tradingview`, region `us-central1`, "Enforce public access prevention" on.
2. Open the bucket, "Upload folder", choose the `charting_library` folder.
   The bucket must then hold `charting_library/charting_library.js`.
3. Bucket, Permissions, Grant access: principal
   `firebase-app-hosting-compute@sepex-one.iam.gserviceaccount.com`, role "Storage Object Viewer".
4. Push to `main` (or "Create rollout" in Firebase App Hosting). The build log shows
   `[charting_library] copied N files`.

The same in Cloud Shell, from the folder that holds `charting_library/`:

```sh
gcloud storage buckets create gs://sepex-one-tradingview --project=sepex-one --location=us-central1 --public-access-prevention
gcloud storage cp -r charting_library gs://sepex-one-tradingview/
gcloud storage buckets add-iam-policy-binding gs://sepex-one-tradingview \
  --member=serviceAccount:firebase-app-hosting-compute@sepex-one.iam.gserviceaccount.com --role=roles/storage.objectViewer
```

Another bucket or folder: change `TRADINGVIEW_LIBRARY_GCS` in `apphosting.yaml` (`<bucket>/<folder>`).
A few tens of MB in one bucket stays inside Cloud Storage's free tier.
