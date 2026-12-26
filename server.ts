import './server/loadEnv.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import { JVault, ToncenterProvider, fromUnits as jvaultFromUnits, toTonConnectRequest, toUnits as jvaultToUnits } from '@jvault/sdk';
import express, { type Request, type Response } from 'express';
import { cert, getApp as getAdminApp, getApps as getAdminApps, initializeApp as initializeAdminApp, type AppOptions } from 'firebase-admin/app';
import { FieldValue, getFirestore as getAdminFirestore, type Firestore as AdminFirestore, type QueryDocumentSnapshot, type Transaction } from 'firebase-admin/firestore';
import { registerSecureRoutes } from './server/secureRoutes.ts';
import { initLedger, registerLedgerRoutes } from './server/ledger/routes.ts';
import { registerPaymentRoutes } from './server/payments/routes.ts';
import { marketsChanged } from './server/spot/marketCache.ts';
import { registerSpotRoutes } from './server/spot/routes.ts';
import { registerCrossChainRoutes } from './server/swap/crossChain.ts';
import { registerTransferRoutes } from './server/transfers/routes.ts';
import { registerPartnerRoutes } from './server/partners/routes.ts';
import { registerListingRoutes } from './server/listings/routes.ts';
import { registerKycRoutes } from './server/kyc/routes.ts';
import { registerProfileRoutes } from './server/profile/routes.ts';
import { registerSecurityRoutes } from './server/security/routes.ts';
import { registerMessageRoutes } from './server/messages/routes.ts';
import { registerP2PRoutes } from './server/p2p/routes.ts';
import { registerAdminConsoleRoutes } from './server/admin/routes.ts';
import { registerStakingRewardRoutes, runStakingSettlement } from './server/staking/routes.ts';
import { getSwapFeeConfig } from './server/swap/config.ts';
import { buildStonfiSwapMessages, simulateStonfiSwap, spotPriceInTon } from './server/swap/tonStonfi.ts';
import {
  ZEROX_CHAINS,
  zeroXGaslessQuote,
  zeroXGaslessStatus,
  zeroXGaslessSubmit,
  zeroXPrice,
  zeroXQuote,
  zeroXSources,
  type GaslessQuote,
} from './server/swap/evmZeroX.ts';


const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const STONFI_API_BASE = 'https://api.ston.fi/v1';
const ORDERLY_API_BASE = process.env.ORDERLY_API_URL || 'https://api-evm.orderly.org';
const TONAPI_BASE = 'https://tonapi.io/v2';

function getAdminFirestoreDb(): AdminFirestore {
  const cfgPath = path.resolve(__dirname, 'firebase-applet-config.json');
  const raw = fs.readFileSync(cfgPath, 'utf8');
  const cfg = JSON.parse(raw) as { projectId?: string; firestoreDatabaseId?: string };
  if (!cfg.projectId || cfg.projectId === 'remixed-project-id') {
    throw new Error('Firebase projectId is not configured in firebase-applet-config.json');
  }
  // Custom tokens (Telegram / email login) must be signed by a service account:
  //  - FIREBASE_SERVICE_ACCOUNT_JSON: full service-account key JSON (simplest), or
  //  - FIREBASE_SERVICE_ACCOUNT_EMAIL: runtime account with roles/iam.serviceAccountTokenCreator (no key file).
  const options: AppOptions = { projectId: cfg.projectId };
  const saJson = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (saJson) options.credential = cert(JSON.parse(saJson));
  const saEmail = (process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL || '').trim();
  if (saEmail) options.serviceAccountId = saEmail;
  const app = getAdminApps().length ? getAdminApp() : initializeAdminApp(options);
  if (cfg.firestoreDatabaseId && cfg.firestoreDatabaseId !== '(default)') {
    return getAdminFirestore(app, cfg.firestoreDatabaseId);
  }
  return getAdminFirestore(app);
}

function timingSafeSecretMatch(expected: string, provided: string): boolean {
  if (!expected || !provided) return false;
  const a = crypto.createHash('sha256').update(expected).digest();
  const b = crypto.createHash('sha256').update(provided).digest();
  return crypto.timingSafeEqual(a, b);
}

const jvaultClient = new JVault({
  provider: new ToncenterProvider({
    apiKey: process.env.TONCENTER_API_KEY || undefined,
  }),
});

async function resolveUserJettonWallet(ownerAddress: string, jettonMaster: string): Promise<string> {
  const masterFriendly = toFriendlyTonAddress(jettonMaster, true);
  const ownerFriendly = toFriendlyTonAddress(ownerAddress, false);

  // 1. Try Toncenter v3 jetton/wallets
  try {
    const tc = (await fetchJsonWithTimeout(
      `https://toncenter.com/api/v3/jetton/wallets?owner_address=${encodeURIComponent(ownerFriendly)}&jetton_address=${encodeURIComponent(masterFriendly)}&limit=5`,
      undefined,
      6000,
    )) as { jetton_wallets?: Array<{ address?: string }> };
    const found = tc.jetton_wallets?.[0]?.address;
    if (found) return toFriendlyTonAddress(found, true);
  } catch {
    // fallback to TonAPI
  }

  // 2. Fallback: TonAPI account jetton balance endpoint
  const headers: Record<string, string> = {};
  if (process.env.TONAPI_KEY) headers.Authorization = `Bearer ${process.env.TONAPI_KEY}`;
  try {
    const ta = (await fetchJsonWithTimeout(
      `${TONAPI_BASE}/accounts/${encodeURIComponent(ownerFriendly)}/jettons/${encodeURIComponent(masterFriendly)}`,
      { headers },
      6000,
    )) as { wallet_address?: { address?: string } };
    if (ta.wallet_address?.address) {
      return toFriendlyTonAddress(ta.wallet_address.address, true);
    }
  } catch {
    // fallback to get_wallet_address runGetMethod on Toncenter v2
  }

  // 3. Fallback: Toncenter v2 runGetMethod get_wallet_address
  const ownerSliceCell = beginCell().storeAddress(Address.parse(ownerAddress)).endCell();
  const res = (await fetchJsonWithTimeout(
    'https://toncenter.com/api/v2/runGetMethod',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        address: masterFriendly,
        method: 'get_wallet_address',
        stack: [['tvm.Slice', ownerSliceCell.toBoc().toString('base64')]],
      }),
    },
    6000,
  )) as { ok?: boolean; result?: { stack?: Array<[string, { bytes?: string }]> } };
  const b64 = res.result?.stack?.[0]?.[1]?.bytes;
  if (b64) {
    const addr = Cell.fromBase64(b64).beginParse().loadAddress();
    if (addr) return addr.toString({ bounceable: true, urlSafe: true });
  }
  throw new Error('Could not resolve user Jetton Wallet for PAISA on TON.');
}

function getOrigin(req: Request): string {
  const configured = process.env.APP_URL;
  if (configured && configured.startsWith('http')) {
    return configured.replace(/\/$/, '');
  }
  const proto = (req.headers['x-forwarded-proto'] as string) || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

async function fetchJsonWithTimeout(url: string, init?: RequestInit, timeoutMs = 9000): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        ...(init?.headers || {}),
      },
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Upstream ${res.status}: ${text.slice(0, 240)}`);
    }
    return text ? JSON.parse(text) : {};
  } finally {
    clearTimeout(timer);
  }
}

async function rpcCall(rpcUrl: string, method: string, params: unknown[]): Promise<string> {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  const res = (await fetchJsonWithTimeout(
    rpcUrl,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    },
    6000,
  )) as { result?: string; error?: { message?: string } };
  if (res.error) throw new Error(res.error.message || 'RPC error');
  return res.result || '0x0';
}

function formatUnitsFromBigInt(value: bigint, decimals: number): string {
  const divisor = 10n ** BigInt(decimals);
  const whole = value / divisor;
  const frac = value % divisor;
  if (frac === 0n) return whole.toString();
  const fracStr = frac.toString().padStart(decimals, '0').slice(0, 6).replace(/0+$/, '');
  return fracStr ? `${whole}.${fracStr}` : whole.toString();
}

const TON_NATIVE_SENTINEL = 'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c';

function toFriendlyTonAddress(rawOrFriendly: string, bounceable = true): string {
  if (!rawOrFriendly) return '';
  if (rawOrFriendly === TON_NATIVE_SENTINEL || rawOrFriendly.toLowerCase() === 'ton') {
    return TON_NATIVE_SENTINEL;
  }
  try {
    return Address.parse(rawOrFriendly).toString({ bounceable, urlSafe: true });
  } catch {
    return rawOrFriendly;
  }
}

interface StonAssetCached {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  logoUrl: string;
  usdPrice: number | null;
  verified: boolean;
}

let stonAssetCache: { ts: number; map: Map<string, StonAssetCached>; list: StonAssetCached[] } = {
  ts: 0,
  map: new Map(),
  list: [],
};

async function getStonAssetIndex(): Promise<{ map: Map<string, StonAssetCached>; list: StonAssetCached[] }> {
  if (Date.now() - stonAssetCache.ts < 60_000 && stonAssetCache.list.length > 0) {
    return { map: stonAssetCache.map, list: stonAssetCache.list };
  }
  const data = (await fetchJsonWithTimeout(`${STONFI_API_BASE}/assets`)) as {
    asset_list?: Array<{
      contract_address: string;
      symbol: string;
      display_name?: string;
      decimals: number;
      image_url?: string;
      dex_usd_price?: string;
      tags?: string[];
    }>;
  };
  const map = new Map<string, StonAssetCached>();
  const list: StonAssetCached[] = [];
  for (const a of data.asset_list || []) {
    if (!a.symbol || !a.contract_address) continue;
    const friendly = toFriendlyTonAddress(a.contract_address, true);
    const item: StonAssetCached = {
      address: friendly,
      symbol: a.symbol,
      name: a.display_name || a.symbol,
      decimals: Number(a.decimals ?? 9),
      logoUrl: a.image_url || '',
      usdPrice: a.dex_usd_price ? Number(a.dex_usd_price) : null,
      verified: Boolean(a.tags?.includes('asset:essential') || a.tags?.includes('asset:popular')),
    };
    list.push(item);
    map.set(friendly.toLowerCase(), item);
    map.set(a.contract_address.toLowerCase(), item);
  }
  stonAssetCache = { ts: Date.now(), map, list };
  return { map, list };
}

async function fetchOrderlyOrderbookViaWs(symbol: string, accountId?: string): Promise<{
  asks: Array<[number, number]>;
  bids: Array<[number, number]>;
  requiresAccount?: boolean;
}> {
  const envAccount = process.env.ORDERLY_PUBLIC_ACCOUNT_ID || '';
  const streamAccount =
    accountId && accountId.startsWith('0x') && accountId.length === 66
      ? accountId
      : envAccount.startsWith('0x') && envAccount.length === 66
        ? envAccount
        : '';

  if (!streamAccount) {
    return { asks: [], bids: [], requiresAccount: true };
  }

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://ws-evm.orderly.org/ws/stream/${streamAccount}`);
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        // ignore
      }
      reject(new Error('Orderbook WS timeout'));
    }, 5000);

    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          id: 'ob_req',
          event: 'request',
          params: { type: 'orderbook', symbol },
        }),
      );
    };

    ws.onmessage = (event) => {
      try {
        const parsed = JSON.parse(String(event.data)) as {
          id?: string;
          event?: string;
          success?: boolean;
          data?: { asks?: Array<[number, number]>; bids?: Array<[number, number]> };
        };
        if (parsed.id === 'ob_req' && parsed.data) {
          clearTimeout(timer);
          ws.close();
          resolve({
            asks: parsed.data.asks || [],
            bids: parsed.data.bids || [],
          });
        }
      } catch {
        // wait for target message
      }
    };

    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error('Orderbook WS connection error'));
    };
  });
}

export async function createApp() {
  const app = express();
  const jsonParser = express.json({ limit: '1mb' });
  app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') {
      next();
      return;
    }
    jsonParser(req, res, next);
  });

  // Admin and listing changes (markets, pools, prices, the bot) empty the in-memory market data.
  app.use(['/api/admin', '/api/listings'], (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') res.on('finish', marketsChanged);
    next();
  });

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, service: 'sepex-one-api', timestamp: new Date().toISOString() });
  });

  // Dynamic TON Connect 2.0 manifest so Tonkeeper & Telegram Wallet work on any host
  app.get('/tonconnect-manifest.json', (req: Request, res: Response) => {
    const origin = getOrigin(req);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.json({
      url: origin,
      name: 'Sepex',
      // wallets need a PNG icon (public/apple-touch-icon.png, 180 px)
      iconUrl: `${origin}/apple-touch-icon.png`,
    });
  });

  // Auth (Telegram) and value-moving staking routes live in server/secureRoutes.ts
  registerSecureRoutes(app, { getAdminFirestoreDb, fetchJsonWithTimeout });
  registerLedgerRoutes(app, { getAdminFirestoreDb, fetchJsonWithTimeout });
  registerPaymentRoutes(app, { getAdminFirestoreDb, fetchJsonWithTimeout });
  registerSpotRoutes(app, { getAdminFirestoreDb, fetchJsonWithTimeout });
  registerCrossChainRoutes(app, { getAdminFirestoreDb, fetchJsonWithTimeout });
  registerTransferRoutes(app, { getAdminFirestoreDb, fetchJsonWithTimeout });
  registerPartnerRoutes(app, { getAdminFirestoreDb, fetchJsonWithTimeout });
  registerListingRoutes(app, { getAdminFirestoreDb, fetchJsonWithTimeout });
  registerKycRoutes(app, { getAdminFirestoreDb, fetchJsonWithTimeout });
  registerSecurityRoutes(app, { getAdminFirestoreDb, fetchJsonWithTimeout });
  registerProfileRoutes(app, { getAdminFirestoreDb, fetchJsonWithTimeout });
  registerMessageRoutes(app, { getAdminFirestoreDb, fetchJsonWithTimeout });
  registerP2PRoutes(app, { getAdminFirestoreDb, fetchJsonWithTimeout });
  registerAdminConsoleRoutes(app, { getAdminFirestoreDb, fetchJsonWithTimeout });
  registerStakingRewardRoutes(app, { getAdminFirestoreDb, fetchJsonWithTimeout });
  await initLedger();

  // Real TON + ALL Jetton Wallet Balances via Toncenter v2/v3 + TonAPI + STON.fi asset enrichment
  app.get('/api/balances/ton/:address', async (req: Request, res: Response) => {
    const { address } = req.params;
    if (!address || address.length < 10) {
      res.status(400).json({ error: 'Invalid TON address' });
      return;
    }

    const headers: Record<string, string> = {};
    if (process.env.TONAPI_KEY) {
      headers.Authorization = `Bearer ${process.env.TONAPI_KEY}`;
    }

    try {
      const [tcBalanceRes, tcJettonsRes, tonApiJettonsRes, assetIndexRes] = await Promise.allSettled([
        fetchJsonWithTimeout(`https://toncenter.com/api/v2/getAddressBalance?address=${encodeURIComponent(address)}`),
        fetchJsonWithTimeout(`https://toncenter.com/api/v3/jetton/wallets?owner_address=${encodeURIComponent(address)}&limit=100`),
        fetchJsonWithTimeout(
          `${TONAPI_BASE}/accounts/${encodeURIComponent(address)}/jettons?currencies=usd`,
          { headers },
        ),
        getStonAssetIndex(),
      ]);

      let tonRaw = 0n;
      if (tcBalanceRes.status === 'fulfilled') {
        const tc = tcBalanceRes.value as { result?: string };
        tonRaw = BigInt(tc.result || '0');
      } else {
        try {
          const acc = (await fetchJsonWithTimeout(
            `${TONAPI_BASE}/accounts/${encodeURIComponent(address)}`,
            { headers },
          )) as { balance?: number | string };
          tonRaw = BigInt(acc.balance ?? 0);
        } catch {
          tonRaw = 0n;
        }
      }

      const assetMap = assetIndexRes.status === 'fulfilled' ? assetIndexRes.value.map : new Map<string, StonAssetCached>();
      const tonMeta = assetMap.get(TON_NATIVE_SENTINEL.toLowerCase());
      const tonPriceUsd = tonMeta?.usdPrice || 0;
      const tonBalanceStr = formatUnitsFromBigInt(tonRaw, 9);
      const tonUsdValue = Number(tonBalanceStr) * tonPriceUsd;

      const jettonByMaster = new Map<
        string,
        {
          address: string;
          symbol: string;
          name: string;
          decimals: number;
          balance: string;
          rawBalance: string;
          usdPrice: number;
          usdValue: number;
          logoUrl: string;
        }
      >();

      // Source 1: TonAPI single-call /jettons response
      if (tonApiJettonsRes.status === 'fulfilled') {
        const jData = tonApiJettonsRes.value as {
          balances?: Array<{
            balance?: string;
            price?: { prices?: { USD?: number } };
            jetton?: {
              address?: string;
              name?: string;
              symbol?: string;
              decimals?: number;
              image?: string;
            };
          }>;
        };

        for (const row of jData.balances || []) {
          const rawAddr = row.jetton?.address || '';
          const friendly = toFriendlyTonAddress(rawAddr, true);
          const stonMeta = assetMap.get(friendly.toLowerCase()) || assetMap.get(rawAddr.toLowerCase());
          const dec = Number(row.jetton?.decimals ?? stonMeta?.decimals ?? 9);
          const raw = BigInt(row.balance || '0');
          if (raw <= 0n || !friendly) continue;
          const human = formatUnitsFromBigInt(raw, dec);
          const usdPrice = Number(row.price?.prices?.USD || stonMeta?.usdPrice || 0);
          jettonByMaster.set(friendly.toLowerCase(), {
            address: friendly,
            symbol: row.jetton?.symbol || stonMeta?.symbol || 'JETTON',
            name: row.jetton?.name || stonMeta?.name || 'TON Jetton',
            decimals: dec,
            balance: human,
            rawBalance: raw.toString(),
            usdPrice,
            usdValue: Number(human) * usdPrice,
            logoUrl: row.jetton?.image || stonMeta?.logoUrl || '',
          });
        }
      }

      // Source 2: Toncenter v3 /jetton/wallets (guarantees ALL wallet jettons even if TonAPI throttles)
      if (tcJettonsRes.status === 'fulfilled') {
        const v3 = tcJettonsRes.value as {
          jetton_wallets?: Array<{
            balance?: string;
            jetton?: string;
          }>;
        };
        const nonZeroWallets = (v3.jetton_wallets || []).filter((w) => {
          try {
            return w.jetton && BigInt(w.balance || '0') > 0n;
          } catch {
            return false;
          }
        });

        const missingMetaMasters: string[] = [];
        for (const w of nonZeroWallets) {
          const rawMaster = w.jetton || '';
          const friendly = toFriendlyTonAddress(rawMaster, true);
          if (!jettonByMaster.has(friendly.toLowerCase()) && !assetMap.has(friendly.toLowerCase())) {
            missingMetaMasters.push(rawMaster);
          }
        }

        const tcMasterMeta = new Map<string, { name?: string; symbol?: string; decimals?: number; image?: string }>();
        if (missingMetaMasters.length > 0) {
          try {
            const qs = missingMetaMasters
              .slice(0, 25)
              .map((m) => `address=${encodeURIComponent(m)}`)
              .join('&');
            const mRes = (await fetchJsonWithTimeout(`https://toncenter.com/api/v3/jetton/masters?${qs}`)) as {
              jetton_masters?: Array<{
                address?: string;
                jetton_content?: {
                  name?: string;
                  symbol?: string;
                  decimals?: string | number;
                  image?: string;
                };
              }>;
            };
            for (const m of mRes.jetton_masters || []) {
              if (!m.address) continue;
              const friendly = toFriendlyTonAddress(m.address, true);
              tcMasterMeta.set(friendly.toLowerCase(), {
                name: m.jetton_content?.name,
                symbol: m.jetton_content?.symbol,
                decimals: m.jetton_content?.decimals !== undefined ? Number(m.jetton_content.decimals) : undefined,
                image: m.jetton_content?.image,
              });
            }
          } catch {
            // continue with partial metadata
          }
        }

        for (const w of nonZeroWallets) {
          const rawMaster = w.jetton || '';
          const friendly = toFriendlyTonAddress(rawMaster, true);
          if (!friendly || jettonByMaster.has(friendly.toLowerCase())) continue;
          const stonMeta = assetMap.get(friendly.toLowerCase());
          const tcMeta = tcMasterMeta.get(friendly.toLowerCase());
          const dec = Number(stonMeta?.decimals ?? tcMeta?.decimals ?? 9);
          const raw = BigInt(w.balance || '0');
          const human = formatUnitsFromBigInt(raw, dec);
          const usdPrice = stonMeta?.usdPrice || 0;
          jettonByMaster.set(friendly.toLowerCase(), {
            address: friendly,
            symbol: stonMeta?.symbol || tcMeta?.symbol || `JTN-${friendly.slice(0, 4)}`,
            name: stonMeta?.name || tcMeta?.name || 'TON Jetton',
            decimals: dec,
            balance: human,
            rawBalance: raw.toString(),
            usdPrice,
            usdValue: Number(human) * usdPrice,
            logoUrl: stonMeta?.logoUrl || tcMeta?.image || '',
          });
        }
      }

      const jettons = Array.from(jettonByMaster.values());

      // Live USD Price Enrichment for Jettons missing usdPrice from TonAPI/STON.fi (e.g. PAISA, STON.fi v2 / DeDust tokens)
      const missingPriceJettons = jettons.filter((j) => (!j.usdPrice || j.usdPrice <= 0) && j.address);
      if (missingPriceJettons.length > 0) {
        const addrBatch = missingPriceJettons.slice(0, 30).map((j) => j.address);
        // 1. GeckoTerminal batch TON token price lookup
        try {
          const gtRes = (await fetchJsonWithTimeout(
            `https://api.geckoterminal.com/api/v2/simple/networks/ton/token_price/${encodeURIComponent(addrBatch.join(','))}`,
            undefined,
            6000,
          )) as {
            data?: { attributes?: { token_prices?: Record<string, string> } };
          };
          const priceMap = gtRes.data?.attributes?.token_prices || {};
          for (const j of missingPriceJettons) {
            const matchedKey = Object.keys(priceMap).find(
              (k) => toFriendlyTonAddress(k, true).toLowerCase() === j.address.toLowerCase(),
            );
            const p = matchedKey ? Number(priceMap[matchedKey]) : 0;
            if (p > 0) {
              j.usdPrice = p;
              j.usdValue = Number(j.balance) * p;
            }
          }
        } catch {
          // fallback to DexScreener / Swap.Coffee
        }

        // 2. DexScreener batch lookup for any still unpriced Jettons
        const stillMissing = missingPriceJettons.filter((j) => !j.usdPrice || j.usdPrice <= 0);
        if (stillMissing.length > 0) {
          try {
            const dsBatch = stillMissing.slice(0, 25).map((j) => j.address).join(',');
            const dsRes = (await fetchJsonWithTimeout(
              `https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(dsBatch)}`,
              undefined,
              6000,
            )) as {
              pairs?: Array<{
                chainId?: string;
                baseToken?: { address?: string };
                priceUsd?: string;
                liquidity?: { usd?: number };
              }>;
            };
            const bestPairPrice = new Map<string, { price: number; liq: number }>();
            for (const pair of dsRes.pairs || []) {
              if (pair.chainId !== 'ton' || !pair.baseToken?.address || !pair.priceUsd) continue;
              const friendly = toFriendlyTonAddress(pair.baseToken.address, true).toLowerCase();
              const p = Number(pair.priceUsd);
              const liq = Number(pair.liquidity?.usd || 0);
              if (p > 0) {
                const prev = bestPairPrice.get(friendly);
                if (!prev || liq > prev.liq) {
                  bestPairPrice.set(friendly, { price: p, liq });
                }
              }
            }
            for (const j of stillMissing) {
              const found = bestPairPrice.get(j.address.toLowerCase());
              if (found) {
                j.usdPrice = found.price;
                j.usdValue = Number(j.balance) * found.price;
              }
            }
          } catch {
            // fallback to Swap.Coffee
          }
        }

        // 3. Swap.Coffee DEX aggregator spot probe for any remaining liquid Jettons
        const unpricedTop = missingPriceJettons.filter((j) => (!j.usdPrice || j.usdPrice <= 0) && Number(j.balance) > 0).slice(0, 5);
        if (unpricedTop.length > 0) {
          await Promise.allSettled(
            unpricedTop.map(async (j) => {
              const probeAmt = Number(j.balance) >= 1 ? 1 : Number(j.balance);
              if (probeAmt <= 0) return;
              const routeRes = (await fetchJsonWithTimeout(
                'https://backend.swap.coffee/v1/route',
                {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    input_token: { blockchain: 'ton', address: j.address },
                    output_token: { blockchain: 'ton', address: 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs' },
                    input_amount: probeAmt,
                  }),
                },
                5000,
              )) as { output_amount?: number };
              if (routeRes.output_amount && routeRes.output_amount > 0) {
                j.usdPrice = routeRes.output_amount / probeAmt;
                j.usdValue = Number(j.balance) * j.usdPrice;
              }
            }),
          );
        }
      }

      jettons.sort((a, b) => b.usdValue - a.usdValue);

      res.json({
        address,
        ton: {
          symbol: 'TON',
          name: 'Toncoin',
          balance: tonBalanceStr,
          rawBalance: tonRaw.toString(),
          usdPrice: tonPriceUsd,
          usdValue: tonUsdValue,
        },
        jettons,
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to fetch TON balances' });
    }
  });

  // Real Multi-Chain EVM Balances (Arbitrum / Base / Optimism / Ethereum / BNB Chain)
  app.get('/api/balances/evm/:address', async (req: Request, res: Response) => {
    const { address } = req.params;
    if (!address || !/^0x[a-fA-F0-9]{40}$/.test(address)) {
      res.status(400).json({ error: 'Invalid EVM address' });
      return;
    }

    const paddedAddr = address.slice(2).toLowerCase().padStart(64, '0');
    const balanceOfData = `0x70a08231${paddedAddr}`;

    const chains = [
      {
        chainId: 42161,
        chainName: 'Arbitrum',
        nativeSymbol: 'ETH',
        rpc: 'https://arb1.arbitrum.io/rpc',
        tokens: [
          { symbol: 'USDC', address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', decimals: 6 },
          { symbol: 'USDT', address: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', decimals: 6 },
          { symbol: 'ARB', address: '0x912CE59144191C1204E64559FE8253a0e49E6548', decimals: 18 },
          { symbol: 'WBTC', address: '0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f', decimals: 8 },
        ],
      },
      {
        chainId: 8453,
        chainName: 'Base',
        nativeSymbol: 'ETH',
        rpc: 'https://mainnet.base.org',
        tokens: [
          { symbol: 'USDC', address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 },
          { symbol: 'WETH', address: '0x4200000000000000000000000000000000000006', decimals: 18 },
        ],
      },
      {
        chainId: 10,
        chainName: 'Optimism',
        nativeSymbol: 'ETH',
        rpc: 'https://mainnet.optimism.io',
        tokens: [
          { symbol: 'USDC', address: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', decimals: 6 },
          { symbol: 'USDT', address: '0x94b008aA00579c1307B0EF2c499aD98a8ce58e58', decimals: 6 },
          { symbol: 'OP', address: '0x4200000000000000000000000000000000000042', decimals: 18 },
        ],
      },
      {
        chainId: 56,
        chainName: 'BNB Chain',
        nativeSymbol: 'BNB',
        rpc: 'https://bsc-dataseed.binance.org',
        tokens: [
          { symbol: 'USDC', address: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', decimals: 18 },
          { symbol: 'USDT', address: '0x55d398326f99059fF775485246999027B3197955', decimals: 18 },
          { symbol: 'ETH', address: '0x2170Ed0880ac9A755fd29B2688956BD959F933F8', decimals: 18 },
          { symbol: 'BTCB', address: '0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c', decimals: 18 },
          { symbol: 'CAKE', address: '0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82', decimals: 18 },
        ],
      },
      {
        chainId: 1,
        chainName: 'Ethereum',
        nativeSymbol: 'ETH',
        rpc: 'https://ethereum-rpc.publicnode.com',
        tokens: [
          { symbol: 'USDC', address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 },
          { symbol: 'USDT', address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 },
          { symbol: 'WBTC', address: '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599', decimals: 8 },
        ],
      },
    ];

    const results: Array<{
      chainId: number;
      chainName: string;
      symbol: string;
      address: string;
      balance: string;
    }> = [];

    const customExtraRaw = String(req.query.extra || '');
    if (customExtraRaw) {
      for (const entry of customExtraRaw.split(',').slice(0, 20)) {
        const [cidStr, addr, sym, decStr] = entry.split(':');
        const cid = Number(cidStr);
        if (!cid || !addr || !/^0x[a-fA-F0-9]{40}$/.test(addr)) continue;
        const targetChain = chains.find((c) => c.chainId === cid);
        if (
          targetChain &&
          !targetChain.tokens.some((t) => t.address.toLowerCase() === addr.toLowerCase()) &&
          addr !== '0x0000000000000000000000000000000000000000'
        ) {
          targetChain.tokens.push({
            symbol: sym || 'TOKEN',
            address: addr,
            decimals: Number(decStr || 18),
          });
        }
      }
    }

    await Promise.all(
      chains.map(async (c) => {
        try {
          const nativeHex = await rpcCall(c.rpc, 'eth_getBalance', [address, 'latest']);
          const nativeBal = formatUnitsFromBigInt(BigInt(nativeHex), 18);
          results.push({
            chainId: c.chainId,
            chainName: c.chainName,
            symbol: c.nativeSymbol,
            address: '0x0000000000000000000000000000000000000000',
            balance: nativeBal,
          });
        } catch {
          // ignore individual rpc timeout
        }

        await Promise.all(
          c.tokens.map(async (tok) => {
            try {
              const hex = await rpcCall(c.rpc, 'eth_call', [{ to: tok.address, data: balanceOfData }, 'latest']);
              const bal = formatUnitsFromBigInt(BigInt(hex === '0x' ? '0x0' : hex), tok.decimals);
              results.push({
                chainId: c.chainId,
                chainName: c.chainName,
                symbol: tok.symbol,
                address: tok.address,
                balance: bal,
              });
            } catch {
              // ignore token rpc timeout
            }
          }),
        );
      }),
    );

    res.json({ address, balances: results });
  });

  // Resolve EVM ERC-20 token or LP pair address across BSC, Arbitrum, Base, Optimism, Ethereum
  app.get('/api/evm/token/:address', async (req: Request, res: Response) => {
    const { address } = req.params;
    const hintChainId = Number(req.query.chainId || 0);
    if (!address || !/^0x[a-fA-F0-9]{40}$/.test(address)) {
      res.status(400).json({ error: 'Invalid EVM 0x contract or pair address' });
      return;
    }

    const chainSlugToId: Record<string, number> = {
      ethereum: 1,
      optimism: 10,
      bsc: 56,
      base: 8453,
      arbitrum: 42161,
      polygon: 137,
      avalanche: 43114,
    };
    const chainIdToRpc: Record<number, string> = {
      1: 'https://ethereum-rpc.publicnode.com',
      10: 'https://mainnet.optimism.io',
      56: 'https://bsc-dataseed.binance.org',
      8453: 'https://mainnet.base.org',
      42161: 'https://arb1.arbitrum.io/rpc',
      137: 'https://polygon-bor-rpc.publicnode.com',
      43114: 'https://api.avax.network/ext/bc/C/rpc',
    };
    const chainIdToSlug: Record<number, string> = {
      1: 'ethereum',
      10: 'optimism',
      56: 'bsc',
      8453: 'base',
      42161: 'arbitrum',
      137: 'polygon',
      43114: 'avalanche',
    };

    try {
      interface DexScreenerPair {
        chainId?: string;
        pairAddress?: string;
        baseToken?: { address?: string; name?: string; symbol?: string };
        priceUsd?: string;
        info?: { imageUrl?: string };
        liquidity?: { usd?: number };
      }

      // 1. Check DexScreener by token address first
      let matchedPair: DexScreenerPair | null = null;
      let wasPairAddress = false;

      try {
        const dsTok = (await fetchJsonWithTimeout(
          `https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(address)}`,
          undefined,
          6000,
        )) as { pairs?: DexScreenerPair[] };
        const supported = (dsTok.pairs || []).filter(
          (p): p is DexScreenerPair =>
            Boolean(p && p.chainId && chainSlugToId[p.chainId]),
        );
        if (hintChainId && chainIdToSlug[hintChainId]) {
          const onHint = supported.filter((p) => p.chainId === chainIdToSlug[hintChainId]);
          if (onHint.length > 0) {
            matchedPair = onHint.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
          }
        }
        if (!matchedPair && supported.length > 0) {
          matchedPair = supported.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
        }
      } catch {
        // continue to pair check
      }

      // 2. If user accidentally pasted a DEX Pair/Pool address (e.g. 0x26deb... for EVAA), resolve baseToken
      if (!matchedPair) {
        const slugsToTry = hintChainId && chainIdToSlug[hintChainId]
          ? [chainIdToSlug[hintChainId], 'bsc', 'arbitrum', 'base', 'ethereum', 'optimism']
          : ['bsc', 'arbitrum', 'base', 'ethereum', 'optimism'];
        for (const slug of Array.from(new Set(slugsToTry))) {
          try {
            const dsPair = (await fetchJsonWithTimeout(
              `https://api.dexscreener.com/latest/dex/pairs/${slug}/${encodeURIComponent(address)}`,
              undefined,
              4500,
            )) as { pairs?: DexScreenerPair[] };
            if (dsPair.pairs && dsPair.pairs.length > 0 && dsPair.pairs[0]?.baseToken?.address) {
              matchedPair = dsPair.pairs[0];
              wasPairAddress = true;
              break;
            }
          } catch {
            // continue
          }
        }
      }

      const resolvedChainId =
        (matchedPair?.chainId && chainSlugToId[matchedPair.chainId]) || hintChainId || 56;
      const resolvedTokenAddress = matchedPair?.baseToken?.address || address;
      const rpcUrl = chainIdToRpc[resolvedChainId] || chainIdToRpc[56];

      // 3. Query on-chain ERC-20 decimals() (0x313ce567) for exact accuracy
      let decimals = 18;
      try {
        const decHex = await rpcCall(rpcUrl, 'eth_call', [{ to: resolvedTokenAddress, data: '0x313ce567' }, 'latest']);
        const parsed = parseInt(decHex, 16);
        if (!Number.isNaN(parsed) && parsed >= 0 && parsed <= 36) {
          decimals = parsed;
        }
      } catch {
        decimals = 18;
      }

      res.json({
        tokenAddress: resolvedTokenAddress,
        poolAddress: wasPairAddress ? address : matchedPair?.pairAddress || '',
        wasPairAddress,
        chainId: resolvedChainId,
        chainSlug: chainIdToSlug[resolvedChainId] || 'bsc',
        symbol: matchedPair?.baseToken?.symbol || '',
        name: matchedPair?.baseToken?.name || '',
        decimals,
        logoUrl: matchedPair?.info?.imageUrl || '',
        priceUsd: matchedPair?.priceUsd ? Number(matchedPair.priceUsd) : null,
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to inspect EVM address' });
    }
  });

  // Fetch real on-chain Jetton metadata via TonAPI
  app.get('/api/ton/jetton/:address', async (req: Request, res: Response) => {
    const { address } = req.params;
    if (!address || address.length < 10) {
      res.status(400).json({ error: 'Invalid TON Jetton address' });
      return;
    }
    try {
      const headers: Record<string, string> = {};
      if (process.env.TONAPI_KEY) {
        headers.Authorization = `Bearer ${process.env.TONAPI_KEY}`;
      }
      const data = (await fetchJsonWithTimeout(`${TONAPI_BASE}/jettons/${encodeURIComponent(address)}`, {
        headers,
      })) as {
        metadata?: { name?: string; symbol?: string; decimals?: string | number; image?: string; address?: string };
        verification?: string;
        total_supply?: string;
      };
      res.json({
        address: data.metadata?.address || address,
        name: data.metadata?.name || 'Unknown Jetton',
        symbol: data.metadata?.symbol || 'JETTON',
        decimals: Number(data.metadata?.decimals ?? 9),
        logoUrl: data.metadata?.image || '',
        verifiedOnChain: data.verification === 'whitelist',
        totalSupply: data.total_supply || '0',
      });
    } catch (err) {
      try {
        const stonAsset = (await fetchJsonWithTimeout(`${STONFI_API_BASE}/assets/${encodeURIComponent(address)}`)) as {
          asset?: {
            contract_address?: string;
            display_name?: string;
            symbol?: string;
            decimals?: number;
            image_url?: string;
            tags?: string[];
          };
        };
        if (stonAsset.asset) {
          res.json({
            address: stonAsset.asset.contract_address || address,
            name: stonAsset.asset.display_name || stonAsset.asset.symbol || 'Jetton',
            symbol: stonAsset.asset.symbol || 'JETTON',
            decimals: Number(stonAsset.asset.decimals ?? 9),
            logoUrl: stonAsset.asset.image_url || '',
            verifiedOnChain: Boolean(stonAsset.asset.tags?.includes('asset:essential')),
            totalSupply: '0',
          });
          return;
        }
      } catch {
        // Ignore secondary failure
      }
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to fetch Jetton metadata from TON',
      });
    }
  });

  // STON.fi asset list (full list cached for 5 minutes; the upstream list is large).
  //   GET /api/swap/stonfi/assets               -> top 150 (essential / popular first)
  //   GET /api/swap/stonfi/assets?include=a,b   -> top 150 plus these addresses (e.g. tokens listed in admin)
  //   GET /api/swap/stonfi/assets?q=ants        -> up to 30 matches by symbol or name from the full list
  type StonAssetOut = {
    address: string;
    symbol: string;
    name: string;
    decimals: number;
    logoUrl: string;
    usdPrice: number | null;
    verified: boolean;
    rank: number;
  };
  let stonAssetsCache: { at: number; all: StonAssetOut[]; byAddr: Map<string, StonAssetOut> } | null = null;
  const loadStonAssets = async () => {
    if (stonAssetsCache && Date.now() - stonAssetsCache.at < 5 * 60_000) return stonAssetsCache;
    const data = (await fetchJsonWithTimeout(`${STONFI_API_BASE}/assets`, undefined, 15000)) as {
      asset_list?: Array<{
        contract_address: string;
        symbol: string;
        display_name?: string;
        decimals: number;
        image_url?: string;
        dex_usd_price?: string;
        dex_price_usd?: string;
        tags?: string[];
      }>;
    };
    const rank = (tags?: string[]) =>
      tags?.includes('asset:essential') ? 0 : tags?.includes('asset:popular') ? 1 : tags?.includes('asset:default_symbol') ? 2 : 3;
    const all = (data.asset_list || [])
      .filter((a) => a.symbol && a.contract_address && !a.tags?.includes('asset:blacklisted') && !a.tags?.includes('asset:deprecated'))
      .map<StonAssetOut>((a) => {
        const price = Number(a.dex_usd_price || a.dex_price_usd || 0);
        return {
          address: a.contract_address,
          symbol: a.symbol,
          name: a.display_name || a.symbol,
          decimals: a.decimals,
          logoUrl: a.image_url || '',
          usdPrice: price > 0 ? price : null,
          verified: Boolean(a.tags?.includes('asset:essential') || a.tags?.includes('asset:popular')),
          rank: rank(a.tags),
        };
      })
      .sort((x, y) => x.rank - y.rank);
    const byAddr = new Map<string, StonAssetOut>();
    for (const a of all) byAddr.set(toFriendlyTonAddress(a.address, true) || a.address, a);
    stonAssetsCache = { at: Date.now(), all, byAddr };
    return stonAssetsCache;
  };
  const publicAsset = ({ rank: _rank, ...rest }: StonAssetOut) => rest;
  const derivedPriceCache = new Map<string, { at: number; usd: number | null }>();

  app.get('/api/swap/stonfi/assets', async (req: Request, res: Response) => {
    try {
      const cache = await loadStonAssets();
      const q = String(req.query.q || '').trim().toLowerCase();
      if (q) {
        const starts = cache.all.filter((a) => a.symbol.toLowerCase().startsWith(q));
        const contains = cache.all.filter(
          (a) => !a.symbol.toLowerCase().startsWith(q) && (a.symbol.toLowerCase().includes(q) || a.name.toLowerCase().includes(q)),
        );
        res.json({ assets: [...starts, ...contains].slice(0, 30).map(publicAsset) });
        return;
      }
      const top = cache.all.slice(0, 150);
      const seen = new Set<string>();
      const aliased: Array<ReturnType<typeof publicAsset> & { alias: string }> = [];
      for (const raw of String(req.query.include || '').split(',').slice(0, 50)) {
        const key = toFriendlyTonAddress(raw.trim(), true);
        const hit = key ? cache.byAddr.get(key) : undefined;
        if (hit) {
          // alias = the address exactly as the caller has it (admin listings may use another format)
          aliased.push({ ...publicAsset(hit), alias: raw.trim() });
          seen.add(hit.address);
        }
      }
      // STON.fi has no USD price for small pools. Derive one from the pool rate: 1 token -> TON x TON/USD.
      const tonUsd = cache.byAddr.get(TON_NATIVE_SENTINEL)?.usdPrice || 0;
      if (tonUsd > 0) {
        await Promise.all(
          aliased
            .filter((a) => !a.usdPrice && a.address !== TON_NATIVE_SENTINEL)
            .map(async (a) => {
              const cached = derivedPriceCache.get(a.address);
              if (cached && Date.now() - cached.at < 2 * 60_000) {
                a.usdPrice = cached.usd;
                return;
              }
              const inTon = await spotPriceInTon(a.address, a.decimals);
              const usd = inTon ? inTon * tonUsd : null;
              derivedPriceCache.set(a.address, { at: Date.now(), usd });
              a.usdPrice = usd;
            }),
        );
      }
      res.json({ assets: [...aliased, ...top.filter((a) => !seen.has(a.address)).map(publicAsset)] });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to load STON.fi assets' });
    }
  });

  // TON swap quote. STON.fi v2 (with the platform referral fee) is the primary route, so the fee
  // is collected on every swap STON.fi can route. Swap.Coffee is only a fallback for pairs that
  // STON.fi has no pool for.
  app.get('/api/swap/stonfi/quote', async (req: Request, res: Response) => {
    const offerAddress = toFriendlyTonAddress(String(req.query.offerAddress || ''), true);
    const askAddress = toFriendlyTonAddress(String(req.query.askAddress || ''), true);
    const units = String(req.query.units || '');
    const offerDecimals = Number(req.query.offerDecimals || 9);
    const askDecimals = Number(req.query.askDecimals || 9);
    const slippageTolerance = String(req.query.slippageTolerance || '0.005');

    if (!offerAddress || !askAddress || !/^\d+$/.test(units) || units === '0') {
      res.status(400).json({ error: 'offerAddress, askAddress and units are required' });
      return;
    }
    const humanIn = Number(units) / 10 ** offerDecimals;

    const [stonRes, coffeeRes] = await Promise.allSettled([
      simulateStonfiSwap({ offerAddress, askAddress, offerUnits: units, slippageTolerance }),
      fetchJsonWithTimeout('https://backend.swap.coffee/v1/route', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          input_token: { blockchain: 'ton', address: offerAddress },
          output_token: { blockchain: 'ton', address: askAddress },
          input_amount: humanIn,
        }),
      }) as Promise<{
        output_amount?: number;
        price_impact?: number;
        paths?: Array<{ dex?: string }>;
      }>,
    ]);

    if (stonRes.status === 'fulfilled' && Number(stonRes.value.askUnits) > 0) {
      const sim = stonRes.value;
      const askHuman = Number(sim.askUnits) / 10 ** askDecimals;
      res.json({
        engine: 'stonfi',
        provider: 'STON.fi',
        routeHops: [],
        askUnits: sim.askUnits,
        minAskUnits: sim.minAskUnits,
        askAmount: askHuman,
        minAskAmount: Number(sim.minAskUnits) / 10 ** askDecimals,
        rate: humanIn > 0 ? askHuman / humanIn : 0,
        priceImpact: Math.abs(Number(sim.priceImpact || 0)) * 100,
        networkFeeTon: Number(sim.gasParams?.estimatedGasConsumption || 0) / 1e9 || null,
      });
      return;
    }

    const coffee = coffeeRes.status === 'fulfilled' ? coffeeRes.value : null;
    if (coffee?.output_amount && coffee.output_amount > 0) {
      const slip = Number(slippageTolerance) || 0.005;
      const askHuman = coffee.output_amount;
      const dexNames = Array.from(new Set((coffee.paths || []).map((p) => (p.dex || 'DEX').toUpperCase())));
      res.json({
        engine: 'coffee',
        provider: dexNames.join(' + ') || 'TON DEX',
        aggregatorPaths: coffee.paths,
        askUnits: String(Math.floor(askHuman * 10 ** askDecimals)),
        askAmount: askHuman,
        minAskAmount: askHuman * (1 - slip),
        rate: humanIn > 0 ? askHuman / humanIn : 0,
        priceImpact: Math.abs(Number(coffee.price_impact || 0)) * 100,
        networkFeeTon: null,
      });
      return;
    }

    const reason = stonRes.status === 'rejected' && stonRes.reason instanceof Error ? stonRes.reason.message : '';
    res.status(422).json({ error: 'No liquidity route found for this pair', detail: reason.slice(0, 200) });
  });

  // Build TonConnect messages. STON.fi routes are re-simulated and built on the server with the
  // referral fee; Swap.Coffee fallback routes are built by Swap.Coffee.
  app.post('/api/swap/ton/build', async (req: Request, res: Response) => {
    const body = req.body as {
      engine?: string;
      senderAddress?: string;
      offerAddress?: string;
      askAddress?: string;
      units?: string;
      slippage?: number;
      paths?: unknown[];
    };
    const senderAddress = String(body.senderAddress || '');
    if (!senderAddress) {
      res.status(400).json({ error: 'senderAddress is required' });
      return;
    }
    const slippage = Math.max(0.001, Math.min(0.25, Number(body.slippage) || 0.01));
    try {
      if (body.engine === 'stonfi') {
        const offerAddress = toFriendlyTonAddress(String(body.offerAddress || ''), true);
        const askAddress = toFriendlyTonAddress(String(body.askAddress || ''), true);
        const units = String(body.units || '');
        if (!offerAddress || !askAddress || !/^\d+$/.test(units) || units === '0') {
          res.status(400).json({ error: 'offerAddress, askAddress and units are required' });
          return;
        }
        const built = await buildStonfiSwapMessages({
          senderAddress,
          offerAddress,
          askAddress,
          offerUnits: units,
          slippageTolerance: String(slippage),
        });
        res.json(built);
        return;
      }
      if (!Array.isArray(body.paths) || body.paths.length === 0) {
        res.status(400).json({ error: 'route paths are required' });
        return;
      }
      const built = (await fetchJsonWithTimeout('https://backend.swap.coffee/v2/route/transactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sender_address: senderAddress, slippage, paths: body.paths }),
      })) as { route_id?: number; transactions?: Array<{ address: string; value: string; cell: string }> };
      const messages = (built.transactions || []).map((tx) => ({
        address: tx.address,
        amount: tx.value,
        payload: tx.cell,
      }));
      res.json({ routeId: built.route_id, messages });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to build TON swap payload' });
    }
  });

  // Live STON.fi Pools list
  app.get('/api/swap/stonfi/pools', async (_req: Request, res: Response) => {
    try {
      const data = (await fetchJsonWithTimeout(`${STONFI_API_BASE}/pools`)) as {
        pool_list?: Array<{
          address: string;
          token0_address: string;
          token1_address: string;
          lp_total_supply_usd?: string;
          apy_1d?: string;
          apy_7d?: string;
          lp_fee?: string;
          protocol_fee?: string;
          deprecated?: boolean;
          volume_24h_usd?: string;
        }>;
      };
      const pools = (data.pool_list || [])
        .filter((p) => !p.deprecated && Number(p.lp_total_supply_usd || 0) > 1000)
        .sort((a, b) => Number(b.lp_total_supply_usd || 0) - Number(a.lp_total_supply_usd || 0))
        .slice(0, 30);
      res.json({ pools });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to load STON.fi pools' });
    }
  });

  // EVM swap quote. Primary: 0x Swap API v2 (needs ZEROX_API_KEY). Fallback: KyberSwap Aggregator.
  // In both cases the platform fee is set here on the server (0x swapFeeRecipient/swapFeeBps,
  // Kyber feeReceiver/feeAmount) and paid on-chain by the router. No CoinGecko or other price feed
  // is used: every number comes from an executable on-chain route.
  const EVM_CHAIN_SLUGS: Record<number, string> = {
    1: 'ethereum',
    10: 'optimism',
    56: 'bsc',
    8453: 'base',
    42161: 'arbitrum',
  };
  const EVM_NATIVE_SENTINEL = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
  const EVM_ZERO_ADDR = '0x0000000000000000000000000000000000000000';
  const kyberRequest = (chainSlug: string, pathAndQuery: string, init?: RequestInit) => {
    const fee = getSwapFeeConfig();
    const base = fee.kyberApiKey ? 'https://api.kyberswap.com/swap' : 'https://aggregator-api.kyberswap.com';
    const headers: Record<string, string> = { 'x-client-id': fee.kyberClientId };
    if (fee.kyberApiKey) headers['X-Api-Key'] = fee.kyberApiKey;
    return fetchJsonWithTimeout(
      `${base}/${encodeURIComponent(chainSlug)}${pathAndQuery}`,
      { ...init, headers: { ...headers, ...((init?.headers as Record<string, string>) || {}) } },
      8000,
    );
  };

  // USD prices for EVM tokens from DEX pools (DexScreener, no key). The native coin is priced through its
  // wrapped token. Each price comes from the token's deepest pool; cached for 60 s per chain+token.
  const EVM_WRAPPED_NATIVE: Record<number, string> = {
    1: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
    10: '0x4200000000000000000000000000000000000006',
    56: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
    8453: '0x4200000000000000000000000000000000000006',
    42161: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
  };
  const evmPriceCache = new Map<string, { price: number | null; at: number }>();
  app.get('/api/swap/evm/prices', async (req: Request, res: Response) => {
    const chainId = Number(req.query.chainId || 56);
    const slug = EVM_CHAIN_SLUGS[chainId];
    const addrs = Array.from(
      new Set(
        String(req.query.addresses || '')
          .split(',')
          .map((a) => a.trim().toLowerCase())
          .filter((a) => /^0x[0-9a-f]{40}$/.test(a)),
      ),
    ).slice(0, 90);
    if (!slug || addrs.length === 0) {
      res.status(400).json({ error: 'chainId and addresses are required' });
      return;
    }
    const wrapped = EVM_WRAPPED_NATIVE[chainId]?.toLowerCase();
    const lookupOf = (a: string) => (a === EVM_ZERO_ADDR || a === EVM_NATIVE_SENTINEL.toLowerCase() ? wrapped || a : a);
    const now = Date.now();
    const prices: Record<string, number | null> = {};
    const missing = new Set<string>();
    for (const a of addrs) {
      const c = evmPriceCache.get(`${chainId}:${lookupOf(a)}`);
      if (c && now - c.at < 60_000) prices[a] = c.price;
      else missing.add(lookupOf(a));
    }
    const todo = Array.from(missing);
    const found = new Map<string, { price: number; liq: number }>();
    await Promise.all(
      Array.from({ length: Math.ceil(todo.length / 30) }, (_, i) => todo.slice(i * 30, i * 30 + 30)).map(async (batch) => {
        try {
          const pairs = (await fetchJsonWithTimeout(
            `https://api.dexscreener.com/tokens/v1/${slug}/${batch.join(',')}`,
            undefined,
            6000,
          )) as Array<{ baseToken?: { address?: string }; priceUsd?: string; liquidity?: { usd?: number } }>;
          for (const pair of Array.isArray(pairs) ? pairs : []) {
            const addr = pair.baseToken?.address?.toLowerCase();
            const p = Number(pair.priceUsd || 0);
            const liq = Number(pair.liquidity?.usd || 0);
            if (!addr || !(p > 0) || !missing.has(addr)) continue;
            const prev = found.get(addr);
            if (!prev || liq > prev.liq) found.set(addr, { price: p, liq });
          }
        } catch (err) {
          console.warn('[swap] DexScreener EVM prices failed:', err instanceof Error ? err.message : err);
        }
      }),
    );
    for (const t of todo) evmPriceCache.set(`${chainId}:${t}`, { price: found.get(t)?.price ?? null, at: now });
    for (const a of addrs) if (!(a in prices)) prices[a] = found.get(lookupOf(a))?.price ?? null;
    res.json({ chainId, prices });
  });

  app.get('/api/swap/evm/quote', async (req: Request, res: Response) => {
    const offerAddress = String(req.query.offerAddress || EVM_ZERO_ADDR);
    const askAddress = String(req.query.askAddress || '');
    const units = String(req.query.units || '');
    const askDecimals = Number(req.query.askDecimals || 18);
    const chainId = Number(req.query.chainId || 56);
    const chainSlug = EVM_CHAIN_SLUGS[chainId];

    const isAddr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);
    if (!chainSlug || !isAddr(offerAddress) || !isAddr(askAddress) || !/^\d+$/.test(units) || units === '0') {
      res.status(400).json({ error: 'chainId, offerAddress, askAddress and units are required' });
      return;
    }
    const norm = (a: string) => (a.toLowerCase() === EVM_ZERO_ADDR ? EVM_NATIVE_SENTINEL : a);
    const tokenIn = norm(offerAddress);
    const tokenOut = norm(askAddress);
    if (tokenIn.toLowerCase() === tokenOut.toLowerCase()) {
      res.status(400).json({ error: 'Choose two different tokens' });
      return;
    }

    const fee = getSwapFeeConfig();

    // Primary: 0x Swap API v2 (fee added server-side). Kyber is the fallback when 0x has no key or no route.
    if (fee.zeroXApiKey && ZEROX_CHAINS.has(chainId)) {
      try {
        const taker = String(req.query.taker || '');
        const px = await zeroXPrice({
          chainId,
          sellToken: offerAddress,
          buyToken: askAddress,
          sellAmount: units,
          taker: isAddr(taker) ? taker : undefined,
        });
        if (px.liquidityAvailable && px.buyAmount && px.buyAmount !== '0') {
          res.json({
            engine: '0x',
            provider: zeroXSources(px),
            chainId,
            askUnits: px.buyAmount,
            askAmount: Number(px.buyAmount) / 10 ** askDecimals,
            minAskAmount: px.minBuyAmount ? Number(px.minBuyAmount) / 10 ** askDecimals : undefined,
            priceImpact: null,
            networkFeeNative: px.totalNetworkFee ? Number(px.totalNetworkFee) / 1e18 : null,
          });
          return;
        }
      } catch (err) {
        console.warn('[swap] 0x price failed, falling back to KyberSwap:', err instanceof Error ? err.message : err);
      }
    }

    const qs = new URLSearchParams({ tokenIn, tokenOut, amountIn: units });
    if (fee.evmFeeWallet && fee.evmFeeBps > 0) {
      qs.set('feeAmount', String(fee.evmFeeBps));
      qs.set('isInBps', 'true');
      qs.set('chargeFeeBy', 'currency_in');
      qs.set('feeReceiver', fee.evmFeeWallet);
    }

    try {
      const kyberRes = (await kyberRequest(chainSlug, `/api/v1/routes?${qs.toString()}`)) as {
        code?: number;
        message?: string;
        data?: {
          routerAddress?: string;
          routeSummary?: {
            amountInUsd?: string;
            amountOut?: string;
            amountOutUsd?: string;
            gasUsd?: string;
            route?: Array<Array<{ exchange?: string }>>;
          };
        };
      };
      const rs = kyberRes.data?.routeSummary;
      if (!rs?.amountOut || rs.amountOut === '0') {
        res.status(422).json({ error: kyberRes.message || 'No DEX liquidity route for this pair on the selected network' });
        return;
      }
      const askHuman = Number(rs.amountOut) / 10 ** askDecimals;
      const inUsd = Number(rs.amountInUsd || 0);
      const outUsd = Number(rs.amountOutUsd || 0);
      const exchanges = Array.from(
        new Set((rs.route || []).flat().map((hop) => hop.exchange).filter(Boolean) as string[]),
      ).slice(0, 3);
      res.json({
        engine: 'kyber',
        provider: exchanges.length ? exchanges.join(' + ') : 'KyberSwap',
        chainId,
        chainSlug,
        askUnits: rs.amountOut,
        askAmount: askHuman,
        offerUsd: inUsd || null,
        askUsd: outUsd || null,
        // The fee is in amountInUsd but not amountOutUsd, so take it out before measuring impact.
        priceImpact:
          inUsd > 0 && outUsd > 0
            ? Math.max(0, ((inUsd * (1 - (fee.evmFeeWallet ? fee.evmFeeBps : 0) / 10000) - outUsd) / inUsd) * 100)
            : null,
        networkFeeUsd: Number(rs.gasUsd || 0) || null,
        routerAddress: kyberRes.data?.routerAddress || '',
        routeSummary: rs,
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to fetch EVM route' });
    }
  });

  // 0x: firm quote for the connected wallet. Returns the AllowanceHolder spender when an ERC-20
  // approval is still needed; the client approves it and calls this again for a fresh transaction.
  app.post('/api/swap/evm/0x/build', async (req: Request, res: Response) => {
    const { chainId, offerAddress, askAddress, units, taker, slippageBps = 100 } = req.body as {
      chainId?: number;
      offerAddress?: string;
      askAddress?: string;
      units?: string;
      taker?: string;
      slippageBps?: number;
    };
    const isAddr = (a: unknown) => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a);
    if (!ZEROX_CHAINS.has(Number(chainId)) || !isAddr(offerAddress) || !isAddr(askAddress) || !isAddr(taker) || !/^\d+$/.test(String(units || ''))) {
      res.status(400).json({ error: 'chainId, offerAddress, askAddress, units and taker are required' });
      return;
    }
    try {
      const q = await zeroXQuote({
        chainId: Number(chainId),
        sellToken: offerAddress as string,
        buyToken: askAddress as string,
        sellAmount: String(units),
        taker: taker as string,
        slippageBps: Number(slippageBps) || 100,
      });
      if (!q.liquidityAvailable || !q.transaction?.to || !q.transaction.data) {
        res.status(422).json({ error: 'No liquidity route for this pair right now' });
        return;
      }
      res.json({
        allowanceSpender: q.issues?.allowance?.spender || null,
        to: q.transaction.to,
        data: q.transaction.data,
        value: q.transaction.value || '0',
        gas: q.transaction.gas || undefined,
        buyAmount: q.buyAmount,
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to build 0x swap' });
    }
  });

  // Gasless (0x): the server keeps the quote's EIP-712 payloads and submits those, so the browser only
  // sends signatures and cannot alter the trade or drop the platform fee.
  const gaslessQuotes = new Map<string, { q: GaslessQuote; chainId: number; at: number }>();
  app.post('/api/swap/evm/gasless/quote', async (req: Request, res: Response) => {
    const { chainId, offerAddress, askAddress, units, taker, slippageBps = 100 } = req.body as {
      chainId?: number;
      offerAddress?: string;
      askAddress?: string;
      units?: string;
      taker?: string;
      slippageBps?: number;
    };
    const isAddr = (a: unknown) => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a);
    if (!ZEROX_CHAINS.has(Number(chainId)) || !isAddr(offerAddress) || !isAddr(askAddress) || !isAddr(taker) || !/^\d+$/.test(String(units || ''))) {
      res.status(400).json({ error: 'chainId, offerAddress, askAddress, units and taker are required' });
      return;
    }
    if ((offerAddress as string).toLowerCase() === EVM_ZERO_ADDR) {
      res.status(422).json({ error: 'Gasless does not support selling the native coin' });
      return;
    }
    try {
      const q = await zeroXGaslessQuote({
        chainId: Number(chainId),
        sellToken: offerAddress as string,
        buyToken: askAddress as string,
        sellAmount: String(units),
        taker: taker as string,
        slippageBps: Number(slippageBps) || 100,
      });
      if (!q.liquidityAvailable || !q.trade?.eip712) {
        res.status(422).json({ error: 'No gasless route for this pair right now' });
        return;
      }
      const now = Date.now();
      for (const [k, v] of gaslessQuotes) if (now - v.at > 120_000) gaslessQuotes.delete(k);
      gaslessQuotes.set(q.trade.hash, { q, chainId: Number(chainId), at: now });
      // When the token has no permit, a one-time on-chain approval is needed before the gasless trade.
      const allowance = q.issues?.allowance;
      res.json({
        tradeHash: q.trade.hash,
        trade: q.trade.eip712,
        approval: q.approval ? q.approval.eip712 : null,
        allowanceSpender: !q.approval && allowance?.spender ? allowance.spender : null,
        buyAmount: q.buyAmount,
        minBuyAmount: q.minBuyAmount,
        gasFee: q.fees?.gasFee?.amount || null,
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to get gasless quote' });
    }
  });

  app.post('/api/swap/evm/gasless/submit', async (req: Request, res: Response) => {
    type Sig = { v?: number; r?: string; s?: string };
    const { tradeHash, tradeSignature, approvalSignature } = req.body as {
      tradeHash?: string;
      tradeSignature?: Sig;
      approvalSignature?: Sig;
    };
    const entry = tradeHash ? gaslessQuotes.get(tradeHash) : undefined;
    if (!entry || Date.now() - entry.at > 120_000) {
      res.status(410).json({ error: 'Quote expired, please try again' });
      return;
    }
    const okSig = (s?: Sig) =>
      !!s && (s.v === 27 || s.v === 28) && /^0x[0-9a-fA-F]{64}$/.test(s.r || '') && /^0x[0-9a-fA-F]{64}$/.test(s.s || '');
    if (!okSig(tradeSignature) || (entry.q.approval && !okSig(approvalSignature))) {
      res.status(400).json({ error: 'Invalid signature' });
      return;
    }
    const body: Record<string, unknown> = {
      chainId: entry.chainId,
      trade: {
        type: entry.q.trade!.type,
        eip712: entry.q.trade!.eip712,
        signature: { ...tradeSignature, signatureType: 2 },
      },
    };
    if (entry.q.approval) {
      body.approval = {
        type: entry.q.approval.type,
        eip712: entry.q.approval.eip712,
        signature: { ...approvalSignature, signatureType: 2 },
      };
    }
    try {
      const r = await zeroXGaslessSubmit(body);
      gaslessQuotes.delete(tradeHash!);
      res.json({ tradeHash: r.tradeHash, chainId: entry.chainId });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to submit gasless trade' });
    }
  });

  app.get('/api/swap/evm/gasless/status/:tradeHash', async (req: Request, res: Response) => {
    const chainId = Number(req.query.chainId || 0);
    if (!ZEROX_CHAINS.has(chainId) || !/^0x[0-9a-fA-F]{8,128}$/.test(req.params.tradeHash)) {
      res.status(400).json({ error: 'tradeHash and chainId are required' });
      return;
    }
    try {
      const st = await zeroXGaslessStatus(req.params.tradeHash, chainId);
      res.json({ status: st.status, reason: st.reason || null, txHash: st.transactions?.[0]?.hash || null });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to read gasless status' });
    }
  });

  app.post('/api/swap/evm/build', async (req: Request, res: Response) => {
    const { chainSlug = 'bsc', routeSummary, sender, recipient, slippageBps = 100 } = req.body as {
      chainSlug?: string;
      routeSummary?: { extraFee?: { feeReceiver?: string; feeAmount?: string } };
      sender?: string;
      recipient?: string;
      slippageBps?: number;
    };
    if (!routeSummary || !sender || !Object.values(EVM_CHAIN_SLUGS).includes(chainSlug)) {
      res.status(400).json({ error: 'routeSummary, sender and a supported chain are required' });
      return;
    }
    // The route summary round-trips through the browser; make sure the fee in it is still ours.
    const fee = getSwapFeeConfig();
    if (fee.evmFeeWallet && fee.evmFeeBps > 0) {
      const extra = routeSummary.extraFee;
      if (
        !extra ||
        String(extra.feeReceiver || '').toLowerCase() !== fee.evmFeeWallet.toLowerCase() ||
        String(extra.feeAmount || '') !== String(fee.evmFeeBps)
      ) {
        res.status(409).json({ error: 'Quote expired, please refresh the price' });
        return;
      }
    }
    try {
      const built = (await kyberRequest(chainSlug, '/api/v1/route/build', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          routeSummary,
          sender,
          recipient: recipient || sender,
          slippageTolerance: Math.max(10, Math.min(2000, Number(slippageBps) || 100)),
          source: fee.kyberClientId,
        }),
      })) as {
        message?: string;
        data?: { data?: string; routerAddress?: string; transactionValue?: string; gas?: string };
      };
      if (!built.data?.data || !built.data?.routerAddress) {
        throw new Error(built.message || 'Aggregator failed to build swap calldata');
      }
      res.json({
        to: built.data.routerAddress,
        data: built.data.data,
        value: built.data.transactionValue || '0',
        gas: built.data.gas,
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to build EVM swap transaction' });
    }
  });

  // Build clean standard TEP-74 Jetton Transfer BOC (no comment payload to avoid explorer heuristics)
  app.post('/api/staking/paisa/build-transfer', async (req: Request, res: Response) => {
    const {
      senderAddress,
      recipientAddress,
      masterAddress,
      amountHuman,
      decimals = 9,
    } = req.body as {
      senderAddress?: string;
      recipientAddress?: string;
      masterAddress?: string;
      amountHuman?: string | number;
      decimals?: number;
    };

    if (!senderAddress || !recipientAddress || !masterAddress || !amountHuman || Number(amountHuman) <= 0) {
      res.status(400).json({ error: 'senderAddress, recipientAddress, masterAddress, and positive amountHuman are required' });
      return;
    }

    try {
      Address.parse(senderAddress);
      const destAddr = Address.parse(recipientAddress);
      const respAddr = Address.parse(senderAddress);
      Address.parse(masterAddress);

      const dec = Math.max(0, Math.min(18, Number(decimals) || 9));
      const rawUnits = jvaultToUnits(String(amountHuman), dec);
      if (rawUnits <= 0n) {
        res.status(400).json({ error: 'Amount must be greater than 0' });
        return;
      }

      const userJettonWallet = await resolveUserJettonWallet(senderAddress, masterAddress);

      const body = beginCell()
        .storeUint(0xf8a7ea5, 32)
        .storeUint(BigInt(Date.now()), 64)
        .storeCoins(rawUnits)
        .storeAddress(destAddr)
        .storeAddress(respAddr)
        .storeBit(0)
        .storeCoins(1n)
        .storeBit(0)
        .endCell();

      res.json({
        userJettonWallet,
        destinationFriendly: destAddr.toString({ bounceable: false, urlSafe: true }),
        message: {
          address: userJettonWallet,
          amount: toNano('0.05').toString(),
          payload: body.toBoc().toString('base64'),
        },
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to build TEP-74 Jetton transfer' });
    }
  });

  // Verify on-chain PAISA deposit transaction against Treasury address
  app.post('/api/staking/paisa/verify-deposit', async (req: Request, res: Response) => {
    const { boc, senderAddress, treasuryAddress } = req.body as {
      boc?: string;
      senderAddress?: string;
      treasuryAddress?: string;
    };
    if (!boc || !treasuryAddress) {
      res.status(400).json({ error: 'boc and treasuryAddress are required' });
      return;
    }

    let msgHashHex = '';
    try {
      const cell = Cell.fromBase64(boc);
      msgHashHex = cell.hash().toString('hex');
    } catch {
      res.status(400).json({ error: 'Invalid TON BOC payload' });
      return;
    }

    const treasuryFriendly = toFriendlyTonAddress(treasuryAddress, false);
    const senderFriendly = senderAddress ? toFriendlyTonAddress(senderAddress, false) : '';

    let onChainConfirmed = false;
    let txHash = msgHashHex;

    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const tcMsg = (await fetchJsonWithTimeout(
          `https://toncenter.com/api/v3/transactionsByMessage?msg_hash=${encodeURIComponent(msgHashHex)}&limit=3`,
          undefined,
          5000,
        )) as { transactions?: Array<{ hash?: string; description?: { aborted?: boolean } }> };
        const matched = tcMsg.transactions?.[0];
        if (matched && !matched.description?.aborted) {
          onChainConfirmed = true;
          if (matched.hash) txHash = matched.hash;
          break;
        }
      } catch {
        // retry polling
      }

      try {
        const tcTransfers = (await fetchJsonWithTimeout(
          `https://toncenter.com/api/v3/jetton/transfers?destination=${encodeURIComponent(treasuryFriendly)}&limit=10`,
          undefined,
          5000,
        )) as {
          jetton_transfers?: Array<{
            transaction_hash?: string;
            source?: string;
            transaction_aborted?: boolean;
          }>;
        };
        const hit = (tcTransfers.jetton_transfers || []).find((t) => {
          if (t.transaction_aborted) return false;
          if (t.transaction_hash && t.transaction_hash === txHash) return true;
          if (senderFriendly && t.source) {
            return toFriendlyTonAddress(t.source, false) === senderFriendly;
          }
          return false;
        });
        if (hit?.transaction_hash) {
          onChainConfirmed = true;
          txHash = hit.transaction_hash;
          break;
        }
      } catch {
        // retry
      }

      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 2200));
      }
    }

    res.json({
      verified: onChainConfirmed,
      pendingIndexing: !onChainConfirmed,
      msgHash: msgHashHex,
      txHash,
    });
  });

  // Batch verify PAISA deposits on Treasury address for Admin Epoch inspection
  app.post('/api/staking/paisa/verify-batch', async (req: Request, res: Response) => {
    const { treasuryAddress, txHashes = [] } = req.body as {
      treasuryAddress?: string;
      txHashes?: string[];
    };
    if (!treasuryAddress) {
      res.status(400).json({ error: 'treasuryAddress is required' });
      return;
    }

    const verifiedMap: Record<string, boolean> = {};
    try {
      const treasuryFriendly = toFriendlyTonAddress(treasuryAddress, false);
      const tcTransfers = (await fetchJsonWithTimeout(
        `https://toncenter.com/api/v3/jetton/transfers?destination=${encodeURIComponent(treasuryFriendly)}&limit=100`,
        undefined,
        7000,
      )) as {
        jetton_transfers?: Array<{
          transaction_hash?: string;
          query_id?: string;
          transaction_aborted?: boolean;
        }>;
      };
      const validHashes = new Set(
        (tcTransfers.jetton_transfers || [])
          .filter((t) => !t.transaction_aborted && t.transaction_hash)
          .map((t) => String(t.transaction_hash)),
      );

      for (const h of txHashes.slice(0, 50)) {
        if (validHashes.has(h)) {
          verifiedMap[h] = true;
          continue;
        }
        try {
          const m = (await fetchJsonWithTimeout(
            `https://toncenter.com/api/v3/transactionsByMessage?msg_hash=${encodeURIComponent(h)}&limit=1`,
            undefined,
            4000,
          )) as { transactions?: Array<{ description?: { aborted?: boolean } }> };
          verifiedMap[h] = Boolean(m.transactions?.[0] && !m.transactions[0].description?.aborted);
        } catch {
          verifiedMap[h] = false;
        }
      }
      res.json({ verifiedMap, checked: Object.keys(verifiedMap).length });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Batch verification failed' });
    }
  });

  // JVault Directory Pools List (Live TON Mainnet Staking V2)
  app.get('/api/staking/jvault/pools', async (_req: Request, res: Response) => {
    try {
      const pools = await jvaultClient.getPools({ limit: 12, sort: '-tvl' });
      res.json({
        pools: pools.map((p) => {
          const dec = p.stakedJetton.decimals ?? 9;
          const baseApr = p.indicative?.baseAprBps != null ? Number((p.indicative.baseAprBps / 100).toFixed(2)) : null;
          return {
            address: p.address,
            name: p.name,
            url: p.url,
            image: p.image,
            stakedJetton: p.stakedJetton,
            tvlHuman: jvaultFromUnits(p.tvl, dec),
            tvlUsd: p.indicative?.tvlUsdCapped ?? p.indicative?.tvlUsd ?? null,
            baseAprPercent: baseApr,
            hasActiveRewards: p.hasActiveRewards,
            lockPeriods: p.lockPeriods.map((lp) => ({
              days: lp.days,
              multiplier: Number((lp.rewardMultiplierPerMille / 1000).toFixed(2)),
            })),
          };
        }),
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to load JVault directory pools' });
    }
  });

  // Live JVault On-Chain Pool Detail & User Positions
  app.get('/api/staking/jvault/pool', async (req: Request, res: Response) => {
    const poolAddress = String(req.query.poolAddress || '').trim();
    const owner = String(req.query.owner || '').trim();
    if (!poolAddress) {
      res.status(400).json({ error: 'poolAddress is required' });
      return;
    }

    try {
      const pool = await jvaultClient.getPool(poolAddress);
      const dec = pool.lockJetton.decimals;
      const aprMap = pool.indicative?.aprBpsByLockPeriodSeconds;

      const positions =
        owner && owner.length >= 10
          ? await jvaultClient.getPositions(poolAddress, owner).catch(() => [])
          : [];

      res.json({
        pool: {
          address: pool.address,
          name: pool.listing?.name || `${pool.lockJetton.symbol || 'Jetton'} Staking Pool`,
          url: pool.listing?.url || `https://jvault.xyz/staking/v2/pools/${pool.address}`,
          image: pool.listing?.image || pool.lockJetton.image || null,
          inited: pool.inited,
          stakedJetton: pool.lockJetton,
          tvlHuman: jvaultFromUnits(pool.tvl, dec),
          tvlWeightedHuman: jvaultFromUnits(pool.tvlWithMultipliers, dec),
          minDepositHuman: jvaultFromUnits(pool.minDeposit, dec),
          tvlUsd: pool.indicative?.tvlUsdCapped ?? pool.indicative?.tvlUsd ?? null,
          baseAprPercent:
            pool.indicative?.baseAprBps != null ? Number((pool.indicative.baseAprBps / 100).toFixed(2)) : null,
          lockPeriods: pool.lockPeriods.map((lp) => {
            const periodAprBps = aprMap?.get(lp.seconds);
            return {
              days: lp.days,
              seconds: lp.seconds,
              multiplier: lp.rewardMultiplier,
              curTvlHuman: jvaultFromUnits(lp.curTvl, dec),
              depositCommissionPercent: Number((lp.depositCommissionBps / 100).toFixed(2)),
              unstakeCommissionPercent: Number((lp.unstakeCommissionBps / 100).toFixed(2)),
              aprPercent: periodAprBps != null ? Number((periodAprBps / 100).toFixed(2)) : null,
            };
          }),
          rewardTokens: pool.rewardStreams.map((rs) => ({
            address: rs.minterAddress || rs.jetton?.address || rs.poolJettonWallet,
            symbol: rs.jetton?.symbol || 'REWARD',
            decimals: rs.jetton?.decimals ?? 9,
          })),
        },
        positions: positions
          .filter((pos) => pos.total > 0n)
          .map((pos) => ({
            stakeWalletAddress: pos.stakeWalletAddress,
            lockPeriodDays: pos.lockPeriod.days,
            totalHuman: jvaultFromUnits(pos.total, dec),
            stakedHuman: jvaultFromUnits(pos.staked, dec),
            requestedHuman: jvaultFromUnits(pos.requested, dec),
            maturedHuman: jvaultFromUnits(pos.matured, dec),
            maturingHuman: jvaultFromUnits(pos.maturing, dec),
            availableHuman: jvaultFromUnits(pos.available, dec),
          })),
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to inspect JVault pool' });
    }
  });

  // Prepare Direct JVault TON Connect Transaction (Stake / Request Unstake / Withdraw / Instant Unstake / Claim)
  app.post('/api/staking/jvault/prepare', async (req: Request, res: Response) => {
    const {
      action,
      poolAddress,
      ownerAddress,
      amountHuman,
      decimals = 9,
      lockPeriodDays,
    } = req.body as {
      action?: 'stake' | 'requestUnstake' | 'withdrawUnstaked' | 'unstakeInstantly' | 'claimRewards';
      poolAddress?: string;
      ownerAddress?: string;
      amountHuman?: string | number;
      decimals?: number;
      lockPeriodDays?: number;
    };

    if (!action || !poolAddress || !ownerAddress || lockPeriodDays === undefined) {
      res.status(400).json({ error: 'action, poolAddress, ownerAddress, and lockPeriodDays are required' });
      return;
    }

    try {
      const dec = Math.max(0, Math.min(18, Number(decimals) || 9));
      const amountUnits = amountHuman ? jvaultToUnits(String(amountHuman), dec) : 0n;
      let tx;

      if (action === 'stake') {
        if (amountUnits <= 0n) throw new Error('Positive stake amount required');
        tx = await jvaultClient.stake({
          pool: poolAddress,
          owner: ownerAddress,
          amount: amountUnits,
          lockPeriodDays: Number(lockPeriodDays),
        });
      } else if (action === 'requestUnstake') {
        if (amountUnits <= 0n) throw new Error('Positive unstake amount required');
        tx = await jvaultClient.requestUnstake({
          pool: poolAddress,
          owner: ownerAddress,
          amount: amountUnits,
          lockPeriodDays: Number(lockPeriodDays),
        });
      } else if (action === 'withdrawUnstaked') {
        if (amountUnits <= 0n) throw new Error('Positive withdraw amount required');
        tx = await jvaultClient.withdrawUnstaked({
          pool: poolAddress,
          owner: ownerAddress,
          amount: amountUnits,
          lockPeriodDays: Number(lockPeriodDays),
        });
      } else if (action === 'unstakeInstantly') {
        if (amountUnits <= 0n) throw new Error('Positive unstake amount required');
        tx = await jvaultClient.unstakeInstantly({
          pool: poolAddress,
          owner: ownerAddress,
          amount: amountUnits,
          lockPeriodDays: Number(lockPeriodDays),
        });
      } else if (action === 'claimRewards') {
        tx = await jvaultClient.claimRewards({
          pool: poolAddress,
          owner: ownerAddress,
          lockPeriodDays: Number(lockPeriodDays),
        });
      } else {
        res.status(400).json({ error: `Unsupported JVault action: ${String(action)}` });
        return;
      }

      const tcReq = toTonConnectRequest(tx.messages, {
        validUntil: tx.validUntil,
        network: '-239',
        from: ownerAddress,
      });

      res.json({
        kind: tx.summary.kind,
        validUntil: tcReq.validUntil,
        messages: tcReq.messages,
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to prepare JVault transaction' });
    }
  });

  // Automated Daily Profit Epoch Cron Endpoint (for cron-job.org via CRON_SECRET + Firebase Admin SDK)
  app.all('/api/cron/distribute-epoch', async (req: Request, res: Response) => {
    if (req.method !== 'GET' && req.method !== 'POST') {
      res.status(405).json({ error: 'Method not allowed' });
      return;
    }

    const expectedSecret = (process.env.CRON_SECRET || '').trim();
    if (!expectedSecret) {
      res.status(503).json({
        error: 'CRON_SECRET is not configured on the server. Set CRON_SECRET in Settings -> Secrets first.',
      });
      return;
    }

    const authHeader = String(req.headers.authorization || '');
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const customHeader = String(req.headers['x-cron-secret'] || '').trim();
    const providedSecret = bearerToken || customHeader;

    if (!timingSafeSecretMatch(expectedSecret, providedSecret)) {
      res.status(401).json({ error: 'Unauthorized: invalid or missing CRON_SECRET header' });
      return;
    }

    const requestedDate =
      typeof req.query.date === 'string'
        ? req.query.date.trim()
        : typeof (req.body as { date?: unknown } | undefined)?.date === 'string'
          ? String((req.body as { date?: string }).date).trim()
          : '';
    const epochDate = requestedDate || new Date().toISOString().slice(0, 10);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(epochDate)) {
      res.status(400).json({ error: 'Invalid date format; expected YYYY-MM-DD' });
      return;
    }

    const dateKey = epochDate.replace(/-/g, '_');
    const epochId = `ep_${dateKey}`;

    try {
      const adminDb = getAdminFirestoreDb();
      const configRef = adminDb.doc('staking_config/main');
      const epochRef = adminDb.doc(`staking_epochs/${epochId}`);

      const result = await adminDb.runTransaction(async (tx: Transaction) => {
        const [configSnap, epochSnap] = await Promise.all([tx.get(configRef), tx.get(epochRef)]);
        if (epochSnap.exists) {
          return {
            ok: true,
            alreadyDistributed: true,
            epochDate,
            epochId,
          };
        }

        const configData = configSnap.data() as { dailyEmissionPaisa?: number } | undefined;
        const dailyEmission = Number(configData?.dailyEmissionPaisa ?? 0);
        if (!configSnap.exists || !Number.isFinite(dailyEmission) || dailyEmission <= 0) {
          return {
            ok: false,
            status: 412,
            error: !configSnap.exists
              ? 'staking_config/main does not exist yet. Open Admin Listing -> Profit-Share Staking and click Save Staking Config first.'
              : 'dailyEmissionPaisa must be greater than 0 in staking_config/main',
          };
        }

        const positionsQuery = adminDb.collection('staking_positions').where('status', '==', 'active');
        const positionsSnap = await tx.get(positionsQuery);

        const activeDocs = positionsSnap.docs.filter((d: QueryDocumentSnapshot) => Number(d.data().effectivePower || 0) > 0);
        const totalPower = activeDocs.reduce((sum: number, d: QueryDocumentSnapshot) => sum + Number(d.data().effectivePower || 0), 0);

        if (activeDocs.length === 0 || totalPower <= 0) {
          return {
            ok: true,
            skipped: true,
            epochDate,
            reason: 'No active PAISA staking positions to distribute to',
          };
        }

        const baseDailyRatePercent = Number(((dailyEmission / totalPower) * 100).toFixed(6));

        for (const posDoc of activeDocs) {
          const p = posDoc.data() as {
            uid: string;
            effectivePower: number;
            multiplier?: number;
            accruedRewardPaisa?: number;
          };
          const power = Number(p.effectivePower || 0);
          const mult = Number(p.multiplier ?? 1);
          const share = Number(((power / totalPower) * dailyEmission).toFixed(6));
          const nextAccrued = Number((Number(p.accruedRewardPaisa || 0) + share).toFixed(6));

          tx.update(posDoc.ref, {
            accruedRewardPaisa: nextAccrued,
            lastEpochDate: epochDate,
            updatedAt: FieldValue.serverTimestamp(),
          });

          const logId = `rl_${dateKey}_${posDoc.id}`.slice(0, 128);
          tx.create(adminDb.doc(`staking_reward_logs/${logId}`), {
            id: logId,
            uid: p.uid,
            positionId: posDoc.id,
            epochDate,
            amountPaisa: share,
            effectivePower: power,
            dailyRatePercent: Number((baseDailyRatePercent * mult).toFixed(6)),
            source: 'cron',
            createdAt: FieldValue.serverTimestamp(),
          });
        }

        tx.create(epochRef, {
          id: epochId,
          epochDate,
          dailyEmissionPaisa: dailyEmission,
          networkEffectivePower: Number(totalPower.toFixed(6)),
          dailyRatePercent: baseDailyRatePercent,
          positionsCredited: activeDocs.length,
          executedBy: 'cron_scheduler',
          createdAt: FieldValue.serverTimestamp(),
        });

        tx.set(
          configRef,
          {
            lastEpochDate: epochDate,
            lastEpochRatePercent: baseDailyRatePercent,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );

        return {
          ok: true,
          alreadyDistributed: false,
          epochDate,
          epochId,
          dailyEmissionPaisa: dailyEmission,
          networkEffectivePower: Number(totalPower.toFixed(6)),
          dailyRatePercent: baseDailyRatePercent,
          positionsCredited: activeDocs.length,
        };
      });

      if ('status' in result && typeof result.status === 'number') {
        res.status(result.status).json({ error: result.error });
        return;
      }
      // Pay what is owed into exchange balances (also retries anything a previous run left pending).
      const rewardSettlement = await runStakingSettlement({ getAdminFirestoreDb, fetchJsonWithTimeout }).catch((err: unknown) => ({
        error: err instanceof Error ? err.message : String(err),
      }));
      res.json({ ...result, rewardSettlement });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Cron distribution failed';
      const isPermDenied = msg.includes('PERMISSION_DENIED') || msg.includes('7 PERMISSION_DENIED');
      res.status(isPermDenied ? 403 : 500).json({
        error: isPermDenied
          ? 'Firestore PERMISSION_DENIED: grant roles/datastore.user to the runtime service account on project sepex-one.'
          : msg,
      });
    }
  });

  // Live Orderly Network Futures Markets
  app.get('/api/orderly/markets', async (_req: Request, res: Response) => {
    try {
      const data = (await fetchJsonWithTimeout(`${ORDERLY_API_BASE}/v1/public/futures`)) as {
        success?: boolean;
        data?: { rows?: Array<Record<string, unknown>> };
      };
      const rows = (data.data?.rows || [])
        .sort((a, b) => Number(b['24h_amount'] || 0) - Number(a['24h_amount'] || 0))
        .slice(0, 40);
      res.json({ markets: rows });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to fetch Orderly markets' });
    }
  });

  // Live Orderly Orderbook Snapshot (via Orderly WS request)
  app.get('/api/orderly/orderbook/:symbol', async (req: Request, res: Response) => {
    const { symbol } = req.params;
    const accountId = typeof req.query.accountId === 'string' ? req.query.accountId : undefined;
    try {
      const ob = await fetchOrderlyOrderbookViaWs(symbol, accountId);
      res.json({ success: true, data: ob });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to fetch Orderly orderbook' });
    }
  });

  // Live Orderly Public Market Trades
  app.get('/api/orderly/trades/:symbol', async (req: Request, res: Response) => {
    const { symbol } = req.params;
    try {
      const data = await fetchJsonWithTimeout(
        `${ORDERLY_API_BASE}/v1/public/market_trades?symbol=${encodeURIComponent(symbol)}&limit=25`,
      );
      res.json(data);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to fetch market trades' });
    }
  });

  // Live Orderly TradingView OHLCV History (/v1/tv/history)
  app.get('/api/orderly/klines/:symbol', async (req: Request, res: Response) => {
    const { symbol } = req.params;
    const type = String(req.query.type || '1h');
    const resolutionMap: Record<string, { res: string; sec: number }> = {
      '1m': { res: '1', sec: 60 },
      '5m': { res: '5', sec: 300 },
      '15m': { res: '15', sec: 900 },
      '30m': { res: '30', sec: 1800 },
      '1h': { res: '60', sec: 3600 },
      '4h': { res: '240', sec: 14400 },
      '1d': { res: '1D', sec: 86400 },
    };
    const cfg = resolutionMap[type] || resolutionMap['1h'];
    const nowSec = Math.floor(Date.now() / 1000);
    const fromSec = nowSec - cfg.sec * 160;

    try {
      const data = await fetchJsonWithTimeout(
        `${ORDERLY_API_BASE}/v1/tv/history?symbol=${encodeURIComponent(symbol)}&resolution=${encodeURIComponent(cfg.res)}&from=${fromSec}&to=${nowSec}`,
      );
      res.json(data);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to fetch Orderly klines' });
    }
  });

  // Cross-chain Bridge Quote (TON/USDT on TON -> USDC on Arbitrum/Base for Orderly Futures)
  app.post('/api/bridge/quote', async (req: Request, res: Response) => {
    const { sourceAsset = 'TON', amount = 0, targetChain = 'Arbitrum' } = req.body as {
      sourceAsset?: string;
      amount?: number;
      targetChain?: string;
    };
    if (!amount || amount <= 0) {
      res.status(400).json({ error: 'Positive bridge amount is required' });
      return;
    }
    try {
      let tonUsd = 0;
      if (sourceAsset.toUpperCase() === 'TON') {
        const assetRes = (await fetchJsonWithTimeout(`${STONFI_API_BASE}/assets/EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c`)) as {
          asset?: { dex_usd_price?: string };
        };
        tonUsd = Number(assetRes.asset?.dex_usd_price || 0);
      } else {
        tonUsd = 1;
      }

      if (!tonUsd) {
        const cg = (await fetchJsonWithTimeout(
          'https://api.coingecko.com/api/v3/simple/price?ids=the-open-network&vs_currencies=usd',
        )) as Record<string, { usd?: number }>;
        tonUsd = cg['the-open-network']?.usd || 0;
      }

      if (!tonUsd) {
        res.status(502).json({ error: 'Unable to resolve live TON/USD price for bridge quote' });
        return;
      }

      const grossUsdc = amount * tonUsd;
      const bridgeFeeUsdc = Math.max(0.5, grossUsdc * 0.003);
      const netUsdc = Math.max(0, grossUsdc - bridgeFeeUsdc);

      res.json({
        sourceChain: 'TON',
        sourceAsset: sourceAsset.toUpperCase(),
        targetChain,
        targetAsset: 'USDC',
        spotPriceUsd: tonUsd,
        bridgeFeeUsdc: Number(bridgeFeeUsdc.toFixed(2)),
        estimatedUsdcOut: Number(netUsdc.toFixed(2)),
        estimatedEtaSeconds: 90,
        route: 'TON -> Cross-Chain Bridge -> EVM Wallet -> Orderly Vault',
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to compute bridge quote' });
    }
  });

  if (process.env.NODE_ENV !== 'production' && !process.env.VERCEL) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    // Buildpacks reset file times to 1980, so ETag/Last-Modified of index.html can stay the same across
    // deploys while its content changes. Browsers then keep an old index.html that points at asset
    // files the new build no longer has, and the page loads blank. So: never cache index.html, and
    // cache the hashed /assets files forever (their names change whenever their content does).
    const noStoreHtml = (res: Response) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
    };
    app.use(
      '/assets',
      express.static(path.join(distDir, 'assets'), { immutable: true, maxAge: '1y', fallthrough: true }),
    );
    // A missing hashed asset is a real 404, never the HTML page (which the browser would reject as a script).
    app.use('/assets', (_req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      res.status(404).type('text/plain').send('Not found');
    });
    // TradingView Advanced Charts (licensed, not in git): copied in by the build from a private bucket, or at
    // start when the build could not (scripts/fetch-charting-library.mjs). Served from this origin, as the
    // library requires; a missing file is a 404, never the HTML page.
    const tvDir = path.join(distDir, 'charting_library');
    app.use('/charting_library', express.static(tvDir, { maxAge: '1d', fallthrough: true }));
    app.use('/charting_library', (_req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      res.status(404).type('text/plain').send('Not found');
    });
    if (process.env.TRADINGVIEW_LIBRARY_GCS && !fs.existsSync(path.join(tvDir, 'charting_library.js'))) {
      import('./scripts/fetch-charting-library.mjs')
        .then((m: { fetchChartingLibrary(dest: string): Promise<boolean> }) => m.fetchChartingLibrary(tvDir))
        .catch((err: Error) => console.warn(`[charting_library] not available: ${err.message}`));
    }
    app.use(
      express.static(distDir, {
        index: false,
        etag: false,
        lastModified: false,
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) noStoreHtml(res as unknown as Response);
        },
      }),
    );
    app.get('*', (_req: Request, res: Response) => {
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        noStoreHtml(res);
        res.sendFile(indexHtml, { etag: false, lastModified: false });
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  return app;
}

// On Vercel the app runs as a serverless function (see api/index.ts), which imports createApp()
// and never listens on a port. Everywhere else (Cloud Run, App Hosting, local) start the server.
if (!process.env.VERCEL) {
  createApp()
    .then((app) => {
      app.listen(PORT, '0.0.0.0', () => {
        console.log(`Sepex server listening on http://0.0.0.0:${PORT}`);
      });
    })
    .catch((err) => {
      console.error('Failed to start Sepex server:', err);
      process.exit(1);
    });
}
