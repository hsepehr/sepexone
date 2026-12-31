import type { Express, Request, Response } from 'express';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import { fail, requireAdmin } from '../payments/routes.ts';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import { SpotError } from '../spot/engine.ts';
import { checkToken, type CheckDeps, defaultCheckDeps } from './checks.ts';
import {
  addProjectMarket,
  listLiquiditySummaries,
  liquidityView,
  moveLiquidity,
  setAllocation,
  setExit,
  setupLiquidity,
  switchProjectMarket,
} from './liquidity.ts';
import { listProjectOverviews } from './overview.ts';
import {
  approveListing,
  cancelListing,
  defaultQuoteUsd,
  getListingSettings,
  LISTING_QUOTES,
  LISTING_QUOTES_BY_CHAIN,
  ListingCheckError,
  listListingsAdmin,
  listMyListings,
  listPublicListings,
  recheckListing,
  rejectListing,
  setListingFee,
  setListingHidden,
  submitListing,
  suggestMarketParams,
  toWhole,
  updateListingSettings,
  type ListingRow,
} from './listings.ts';

/** Per-key request limit (per instance): bursts of `burst`, refilling `perMin` per minute. */
const buckets = new Map<string, { tokens: number; at: number }>();
function rateLimit(key: string, perMin: number, burst: number) {
  const now = Date.now();
  const b = buckets.get(key) || { tokens: burst, at: now };
  b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 60000) * perMin);
  b.at = now;
  if (b.tokens < 1) throw new SpotError(429, 'Too many requests, try again in a minute');
  b.tokens -= 1;
  buckets.set(key, b);
  if (buckets.size > 50000) buckets.clear();
}

function clientIp(req: Request): string {
  const xff = String(req.headers['x-forwarded-for'] || '');
  const parts = xff.split(',').map((x) => x.trim()).filter(Boolean);
  return parts[parts.length - 1] || req.socket.remoteAddress || 'unknown';
}

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

const feeWhole = (l: ListingRow, decimals: number) => toWhole(BigInt(l.listing_fee), decimals);

/** What anyone may see of an approved project. */
function publicView(l: ListingRow & { market_status?: string | null }) {
  return {
    id: l.public_id,
    symbol: l.symbol,
    name: l.name,
    imageUrl: l.image_url,
    tokenAddress: l.token_address,
    poolAddress: l.pool_address,
    quote: l.quote_asset,
    assetCode: l.asset_code,
    market: l.market_symbol,
    marketStatus: l.market_status ?? null,
    website: l.website,
    telegram: l.telegram,
    twitter: l.twitter,
    description: l.description,
    liquidityUsd: l.checks?.pool?.liquidityUsd ?? null,
    chain: l.chain,
    listedAt: l.reviewed_at,
  };
}

/** What the applicant sees of their own application. */
function ownerView(l: ListingRow, feeDecimals: number) {
  return {
    ...publicView(l),
    status: l.status,
    contact: l.contact,
    fee: feeWhole(l, feeDecimals),
    feeAsset: l.fee_asset,
    reviewNote: l.review_note,
    createdAt: l.created_at,
    mode: l.listing_mode,
    initialPrice: l.initial_price,
    // safety findings: only the project owner and the admin see them, never other users
    warnings: l.checks?.warnings ?? [],
    checks: l.checks,
  };
}

function adminSettings(s: Awaited<ReturnType<typeof getListingSettings>>) {
  const { feeDecimals: _d, defaultFee: _f, updatedAt: _a, ...rest } = s;
  return { ...rest, defaultFee: s.defaultFeeWhole };
}

function adminView(l: ListingRow, feeDecimals: number) {
  return { ...ownerView(l, feeDecimals), applicantUid: l.applicant_uid, reviewedBy: l.reviewed_by, reviewedAt: l.reviewed_at, hidden: l.hidden };
}

async function isOwner(uid: string, listingId: string): Promise<boolean> {
  const r = await getPool().query('SELECT 1 FROM project_liquidity WHERE listing_id = $1 AND owner_uid = $2', [listingId, uid]);
  return (r.rowCount || 0) > 0;
}

export function registerListingRoutes(app: Express, deps: SecureRouteDeps, checkDeps: CheckDeps = defaultCheckDeps): void {
  const needLedger = (res: Response) => {
    if (isLedgerConfigured()) return true;
    res.status(503).json({ error: 'Exchange is not configured yet' });
    return false;
  };
  const failListing = (res: Response, err: unknown, fallback: string) => {
    if (err instanceof ListingCheckError) {
      res.status(400).json({ error: err.message, check: err.check });
      return;
    }
    fail(res, err, fallback);
  };

  /* ---------- public ---------- */
  app.get('/api/listings', async (_req, res) => {
    try {
      if (!needLedger(res)) return;
      const rows = await listPublicListings();
      res.json({ listings: rows.map(publicView) });
    } catch (err) {
      fail(res, err, 'Could not load listed projects');
    }
  });

  // transparency: a project's liquidity account (balances, reserve, every move in or out)
  app.get('/api/listings/liquidity', async (_req, res) => {
    try {
      if (!needLedger(res)) return;
      res.json({ accounts: await listLiquiditySummaries() });
    } catch (err) {
      fail(res, err, 'Could not load project liquidity');
    }
  });

  // market overview of every listed project (price, volume, supply, what it holds on the exchange)
  app.get('/api/listings/overview', async (_req, res) => {
    try {
      if (!needLedger(res)) return;
      res.set('Cache-Control', 'public, max-age=15');
      res.json({ projects: await listProjectOverviews() });
    } catch (err) {
      fail(res, err, 'Could not load project overview');
    }
  });

  app.get('/api/listings/:id/liquidity', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const view = await liquidityView(String(req.params.id), getPool(), { market: req.query.market });
      if (!view) {
        res.status(404).json({ error: 'This project has no liquidity account' });
        return;
      }
      res.json({ liquidity: view });
    } catch (err) {
      fail(res, err, 'Could not load project liquidity');
    }
  });

  app.get('/api/listings/settings', async (_req, res) => {
    try {
      if (!needLedger(res)) return;
      const s = await getListingSettings();
      res.json({
        feeAsset: s.feeAsset,
        defaultFee: s.defaultFeeWhole,
        maxPendingPerUser: s.maxPendingPerUser,
        quotes: LISTING_QUOTES,
        quotesByChain: LISTING_QUOTES_BY_CHAIN,
        // what the applicant needs to know up front
        minDexLiquidityUsd: s.minDexLiquidityUsd,
        minInitialDepositUsd: s.minInitialDepositUsd,
      });
    } catch (err) {
      fail(res, err, 'Could not load listing settings');
    }
  });

  /* ---------- applicant ---------- */
  // check a token before applying (signed in, so the checks cannot be used as a free scanner)
  app.post('/api/listings/check', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      rateLimit(`check:${user.uid}`, 20, 10);
      rateLimit(`check-ip:${clientIp(req)}`, 40, 20);
      const body = req.body || {};
      const str = (v: unknown) => (v === undefined || v === null ? null : String(v));
      res.json(
        await checkToken(
          {
            tokenAddress: String(body.tokenAddress || ''),
            poolAddress: str(body.poolAddress) || null,
            chain: str(body.chain),
            mode: str(body.mode),
            initialPrice: str(body.initialPrice),
            quote: str(body.quote),
          },
          getPool(),
          checkDeps,
          { quoteUsd: (code) => defaultQuoteUsd(code, getPool()) },
        ),
      );
    } catch (err) {
      fail(res, err, 'Could not check the token');
    }
  });

  app.post('/api/listings', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      rateLimit(`apply:${user.uid}`, 5, 5);
      const row = await submitListing(user.uid, req.body || {}, checkDeps);
      const s = await getListingSettings();
      res.status(201).json({ listing: ownerView(row, s.feeDecimals) });
    } catch (err) {
      failListing(res, err, 'Could not submit the application');
    }
  });

  app.get('/api/listings/mine', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const [rows, s] = await Promise.all([listMyListings(user.uid), getListingSettings()]);
      res.json({ listings: rows.map((l) => ownerView(l, s.feeDecimals)) });
    } catch (err) {
      fail(res, err, 'Could not load your applications');
    }
  });

  app.post('/api/listings/:id/cancel', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const row = await cancelListing(user.uid, String(req.params.id));
      const s = await getListingSettings();
      res.json({ listing: ownerView(row, s.feeDecimals) });
    } catch (err) {
      fail(res, err, 'Could not cancel the application');
    }
  });

  app.get('/api/listings/:id/liquidity/owner', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const id = String(req.params.id);
      const view = (await isOwner(user.uid, id)) ? await liquidityView(id, getPool(), { owner: true, market: req.query.market }) : null;
      if (!view) {
        res.status(404).json({ error: 'This project has no liquidity account of yours' });
        return;
      }
      res.json({ liquidity: view });
    } catch (err) {
      fail(res, err, 'Could not load project liquidity');
    }
  });

  app.post('/api/listings/:id/liquidity/move', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      rateLimit(`plmove:${user.uid}`, 20, 10);
      res.json({ liquidity: await moveLiquidity(user.uid, String(req.params.id), req.body || {}) });
    } catch (err) {
      fail(res, err, 'Could not move the funds');
    }
  });

  app.post('/api/listings/:id/liquidity/exit', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const start = (req.body || {}).cancel !== true;
      res.json({ liquidity: await setExit(user.uid, String(req.params.id), start, getPool(), (req.body || {}).market) });
    } catch (err) {
      fail(res, err, 'Could not change the exit');
    }
  });

  // the owner adds a second market of the token to the same project account (GRAM and/or USDT)
  app.post('/api/listings/:id/liquidity/markets', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      rateLimit(`plmarket:${user.uid}`, 5, 3);
      res.json({ liquidity: await addProjectMarket(user.uid, String(req.params.id), req.body || {}, `user:${user.uid}`) });
    } catch (err) {
      fail(res, err, 'Could not add the market');
    }
  });

  // the owner splits the project's funds between its markets (the bot's budgets per market)
  app.post('/api/listings/:id/liquidity/allocation', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      res.json({ liquidity: await setAllocation(user.uid, String(req.params.id), req.body || {}) });
    } catch (err) {
      fail(res, err, 'Could not save the split');
    }
  });

  /* ---------- admin ---------- */
  app.post('/api/admin/listings/:id/liquidity', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      res.json({ liquidity: await setupLiquidity(String(req.params.id), req.body || {}, admin.uid) });
    } catch (err) {
      fail(res, err, 'Could not set up the liquidity account');
    }
  });

  app.post('/api/admin/listings/:id/liquidity/markets', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      res.json({ liquidity: await addProjectMarket(null, String(req.params.id), req.body || {}, admin.uid) });
    } catch (err) {
      fail(res, err, 'Could not add the market');
    }
  });

  // move a project (and its liquidity account) to another market of its token, e.g. ANTS/USDT -> ANTS/GRAM
  app.post('/api/admin/listings/:id/market', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      res.json(await switchProjectMarket(String(req.params.id), req.body || {}, admin.uid));
    } catch (err) {
      fail(res, err, 'Could not switch the project market');
    }
  });

  app.get('/api/admin/listings', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      await requireAdmin(req, deps);
      const status = req.query.status ? String(req.query.status) : null;
      const [rows, s] = await Promise.all([listListingsAdmin(status), getListingSettings()]);
      // each quote token's USD price and decimals, for the suggested market parameters
      const quotes = new Map<string, { usd: number; decimals: number }>();
      for (const code of LISTING_QUOTES) {
        const d = await getPool().query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1', [code]);
        if (!d.rowCount) continue;
        quotes.set(code, { usd: await withTimeout(defaultQuoteUsd(code, getPool()), 4000).catch(() => NaN), decimals: d.rows[0].decimals });
      }
      const suggest = (l: ListingRow, quote: string) => {
        const q = quotes.get(quote);
        try {
          return q ? suggestMarketParams(Number(l.checks?.usdPrice), l.decimals, q.decimals, q.usd) : null;
        } catch {
          return null;
        }
      };
      res.json({
        settings: adminSettings(s),
        quotes: [...quotes.keys()],
        listings: rows.map((l) => ({
          ...adminView(l, s.feeDecimals),
          suggested: suggest(l, l.quote_asset),
          suggestedByQuote: Object.fromEntries([...quotes.keys()].map((q) => [q, suggest(l, q)])),
        })),
      });
    } catch (err) {
      fail(res, err, 'Could not load applications');
    }
  });

  app.patch('/api/admin/listings/settings', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      const s = await updateListingSettings(req.body || {}, admin.uid);
      res.json(adminSettings(s));
    } catch (err) {
      fail(res, err, 'Could not save listing settings');
    }
  });

  app.post('/api/admin/listings/:id/recheck', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      await requireAdmin(req, deps);
      res.json(await recheckListing(String(req.params.id), checkDeps));
    } catch (err) {
      fail(res, err, 'Could not re-check the token');
    }
  });

  // take an approved project off the public Pools page, or show it again (its markets are not touched)
  app.patch('/api/admin/listings/:id/visibility', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      const row = await setListingHidden(String(req.params.id), (req.body || {}).hidden, admin.uid);
      const s = await getListingSettings();
      res.json({ listing: adminView(row, s.feeDecimals) });
    } catch (err) {
      fail(res, err, 'Could not change the visibility');
    }
  });

  app.patch('/api/admin/listings/:id/fee', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      const row = await setListingFee(String(req.params.id), (req.body || {}).fee, admin.uid);
      const s = await getListingSettings();
      res.json({ listing: adminView(row, s.feeDecimals) });
    } catch (err) {
      fail(res, err, 'Could not change the fee');
    }
  });

  app.post('/api/admin/listings/:id/approve', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      const out = await approveListing(String(req.params.id), req.body || {}, admin.uid);
      const s = await getListingSettings();
      res.json({ listing: adminView(out.listing, s.feeDecimals), market: out.market, params: out.params });
    } catch (err) {
      fail(res, err, 'Could not approve the application');
    }
  });

  app.post('/api/admin/listings/:id/reject', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      const row = await rejectListing(String(req.params.id), (req.body || {}).note, admin.uid);
      const s = await getListingSettings();
      res.json({ listing: adminView(row, s.feeDecimals) });
    } catch (err) {
      fail(res, err, 'Could not reject the application');
    }
  });
}
