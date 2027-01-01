// Withdrawal signer: its own Cloud Run service, the only process with the hot-wallet key.
//
// Two modes:
//  - on demand (SIGNER_ON_DEMAND=1, how scripts/hot-wallet-setup.sh deploys it): the service sleeps at zero
//    cost (Cloud Run min-instances 0, CPU only during a request). Each POST /wake runs ONE pass and answers
//    when it is done: scan the deposit address, promote withdrawals whose security delay passed, pay
//    `approved` withdrawals (TON and BSC), follow a payout in flight for up to ~2 minutes, write the heartbeat.
//    The website sends /wake when a withdrawal is approved, from the admin "Run now" button, and from
//    /api/cron/payments-tick (cron-job.org, e.g. hourly) only when something is waiting in the queue.
//    No migrations and no market-maker loop run here in this mode.
//  - loop (default, local `npm run worker:signer`): a pass once per slot (SIGNER_INTERVAL_MS, default 30
//    minutes, on wall-clock boundaries), plus the optional market-maker loop.
// Build/deploy: Dockerfile.signer, via scripts/hot-wallet-setup.sh in Cloud Shell.
import 'dotenv/config';
import http from 'node:http';
import { TonClient } from '../chain/tonClient.ts';
import { getPool } from '../ledger/db.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { checkLowBalances, telegramNotifier, writeHeartbeat, type SignerHeartbeat } from './hotWallet.ts';
import { loadHotWallet, signerTick, type HotWallet } from './signer.ts';
import { promoteDelayed } from './withdrawals.ts';
import { scanDeposits } from './deposits.ts';
import { Address } from '@ton/core';
import { backgroundIntervalMs, sleepUntilNextSlot } from '../schedule.ts';
import { startMarketMaker } from '../spot/marketMaker.ts';
import { privateKeyToAccount } from 'viem/accounts';
import { createBscClient, normalizeEvmAddress } from '../chain/bscClient.ts';
import { bscSignerTick, checkBscLowBalances, type BscSignerDeps } from './bsc.ts';
import { BSC_HEARTBEAT_KEY } from './hotWallet.ts';
import { OrderlyAccount } from '../chain/orderlyClient.ts';
import { futuresExpected, futuresPass, type FuturesSignerDeps } from './futures.ts';

const VERSION = (process.env.SIGNER_VERSION || 'dev').slice(0, 40);
const startedAt = new Date().toISOString();
const ON_DEMAND = ['1', 'true', 'on', 'yes'].includes((process.env.SIGNER_ON_DEMAND || '').toLowerCase());
/** In on-demand mode: how long one wake keeps following a payout until the network confirms it. */
const FOLLOW_MS = 120_000;
const IN_FLIGHT = ['signed', 'waiting', 'waiting_index', 'resigned'];

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const interval = backgroundIntervalMs();
const pool = getPool(); // throws only when DATABASE_URL is missing: then nothing can be reported anyway
// The signer's own URL (set by scripts/hot-wallet-setup.sh), kept in the heartbeat so the website always wakes the
// signer that really runs, even if its SIGNER_URL setting is stale.
const SELF_URL = (process.env.SIGNER_SELF_URL || '').trim().replace(/\/+$/, '') || undefined;
const beat = (hb: Omit<SignerHeartbeat, 'at' | 'version' | 'startedAt' | 'intervalMs'>) =>
  writeHeartbeat(pool, { ...hb, at: new Date().toISOString(), version: VERSION, startedAt, intervalMs: interval, url: SELF_URL }).catch((err) =>
    console.error('[signer] could not write heartbeat', errText(err)),
  );

let stopping = false;
process.on('SIGTERM', () => (stopping = true));

/* ---------------------------------------------------------------------------------------------- */
/* wallets (loaded once; the keys are removed from the environment right after)                    */
/* ---------------------------------------------------------------------------------------------- */

const mnemonic = process.env.HOT_WALLET_MNEMONIC || '';
delete process.env.HOT_WALLET_MNEMONIC; // keep the secret out of the environment of anything we spawn
let hot: HotWallet | null = null;
let hotText = '';
async function ensureHot(): Promise<HotWallet | null> {
  if (hot) return hot;
  try {
    if (!ON_DEMAND) await runMigrations(pool); // on demand, the website applies migrations
    hot = await loadHotWallet(mnemonic, process.env.HOT_WALLET_ADDRESS || undefined);
    hotText = hot.address.toString({ bounceable: false });
    console.log(`[signer] version ${VERSION}, hot wallet ${hotText}, ${ON_DEMAND ? 'on demand' : `every ${interval} ms`}`);
    await beat({ address: hotText, result: 'started', error: null });
  } catch (err) {
    console.error('[signer] startup failed:', errText(err));
    await beat({ address: process.env.HOT_WALLET_ADDRESS || '', result: 'startup_error', error: errText(err) });
  }
  return hot;
}

// ---- BSC (BEP20) hot wallet: optional, its own key, limits and emergency stop ----
let bsc: BscSignerDeps | null = null;
let bscStartupError: string | null = null;
// Sepex's Futures account belongs to the same wallet: free transfers to and from users' Futures accounts
let futures: FuturesSignerDeps | null = null;
{
  const key = (process.env.BSC_HOT_WALLET_KEY || '').trim();
  delete process.env.BSC_HOT_WALLET_KEY;
  if (key) {
    try {
      const hex = (key.startsWith('0x') ? key : `0x${key}`) as `0x${string}`;
      const account = privateKeyToAccount(hex);
      const expected = normalizeEvmAddress(process.env.BSC_HOT_WALLET_ADDRESS || '');
      if (expected && expected !== account.address.toLowerCase()) throw new Error('BSC_HOT_WALLET_KEY does not match BSC_HOT_WALLET_ADDRESS');
      bsc = { pool, client: createBscClient(), account, notify: telegramNotifier() };
      futures = { pool, account: new OrderlyAccount(account, OrderlyAccount.apiSeedOf(hex)), notify: telegramNotifier() };
      console.log(`[signer] BSC hot wallet ${account.address}`);
    } catch (err) {
      bscStartupError = errText(err);
      console.error('[signer] BSC hot wallet not loaded:', bscStartupError);
    }
  } else {
    console.log('[signer] no BSC_HOT_WALLET_KEY: BSC payouts are off');
  }
}
const bscBeat = (result: string, error: string | null) =>
  writeHeartbeat(
    pool,
    { address: bsc?.account.address.toLowerCase() || '', result, error, at: new Date().toISOString(), version: VERSION, startedAt, intervalMs: interval, url: SELF_URL },
    BSC_HEARTBEAT_KEY,
  ).catch((err) => console.error('[signer] could not write BSC heartbeat', errText(err)));

const client = new TonClient({ apiKey: process.env.TONCENTER_API_KEY || undefined });
const depositText = (process.env.DEPOSIT_TON_ADDRESS || '').trim();
let depositAddress: Address | null = null;
try {
  depositAddress = depositText ? Address.parse(depositText) : null;
} catch (err) {
  console.error('[signer] DEPOSIT_TON_ADDRESS is not a TON address; deposits are not scanned here:', errText(err));
}
if (!depositAddress) console.warn('[signer] no DEPOSIT_TON_ADDRESS: deposits are only scanned by /api/cron/payments-tick');
const notify = telegramNotifier();
const LOW_BALANCE_CHECK_MS = 10 * 60_000;
let lastLowCheck = 0;
let lastResult = '';
let lastErrorLogged = '';
let bscLastResult = '';
let bscLastError = '';
let bscLastLowCheck = 0;

/* ---------------------------------------------------------------------------------------------- */
/* one pass                                                                                        */
/* ---------------------------------------------------------------------------------------------- */

interface PassResult {
  ton: string;
  bsc: string | null;
  futures: string | null;
  deposits: Record<string, number> | null;
  inFlight: boolean;
}

async function pass(opts: { deposits: boolean }): Promise<PassResult> {
  const out: PassResult = { ton: 'not_loaded', bsc: null, futures: null, deposits: null, inFlight: false };
  const w = await ensureHot();
  // Deposits first and on their own: a TON API hiccup must not hold up payouts (and the other way round).
  if (opts.deposits && depositAddress) {
    try {
      const scan = await scanDeposits(pool, client, depositAddress);
      out.deposits = scan.outcomes as Record<string, number>;
      if (Object.keys(scan.outcomes).length) console.log(`[signer] deposits ${JSON.stringify(scan.outcomes)}`);
    } catch (err) {
      console.error('[signer] deposit scan failed:', errText(err));
    }
  }
  if (w) {
    try {
      await promoteDelayed(pool);
      let result = await signerTick({ pool, client, hot: w, notify });
      // Drain quickly while there is work, but one payout in flight at a time.
      while (!stopping && (result === 'completed' || result === 'failed')) result = await signerTick({ pool, client, hot: w, notify });
      if (result !== lastResult) console.log(`[signer] ${result}`);
      lastResult = result;
      await beat({ address: hotText, result, error: null });
      lastErrorLogged = '';
      if (Date.now() - lastLowCheck > LOW_BALANCE_CHECK_MS) {
        lastLowCheck = Date.now();
        await checkLowBalances(pool, client, w.address, notify, Math.floor(Date.now() / 1000));
      }
    } catch (err) {
      const message = errText(err);
      if (message !== lastErrorLogged) console.error('[signer] tick error', err);
      lastErrorLogged = message;
      lastResult = 'error';
      await beat({ address: hotText, result: 'error', error: message });
    }
    out.ton = lastResult;
  }
  // BSC payouts: same pass, separate wallet, so a problem on one network never holds up the other.
  if (bscStartupError) await bscBeat('startup_error', bscStartupError);
  else if (bsc) {
    try {
      let result = await bscSignerTick(bsc);
      while (!stopping && (result === 'completed' || result === 'failed')) result = await bscSignerTick(bsc);
      if (result !== bscLastResult) console.log(`[signer:bsc] ${result}`);
      bscLastResult = result;
      bscLastError = '';
      await bscBeat(result, null);
      if (Date.now() - bscLastLowCheck > LOW_BALANCE_CHECK_MS) {
        bscLastLowCheck = Date.now();
        await checkBscLowBalances(pool, bsc.client, bsc.account.address.toLowerCase(), bsc.notify!, Math.floor(Date.now() / 1000));
      }
    } catch (err) {
      const message = errText(err);
      if (message !== bscLastError) console.error('[signer:bsc] tick error', err);
      bscLastError = message;
      bscLastResult = 'error';
      await bscBeat('error', message);
    }
    out.bsc = bscLastResult;
  }
  // Futures: reads the account's history on every pass, since a user may be waiting for money from there.
  let futuresComing = false;
  if (futures) {
    try {
      const r = await futuresPass(futures, () => stopping);
      out.futures = r?.result ?? null;
      for (const [k, n] of Object.entries(r?.deposits ?? {})) out.deposits = { ...out.deposits, [k]: (out.deposits?.[k] || 0) + n };
      futuresComing = Boolean(r) && !r!.deposits.credited && (await futuresExpected(pool));
    } catch (err) {
      console.error('[signer:futures] pass failed:', errText(err));
    }
  }
  out.inFlight = futuresComing || [lastResult, bscLastResult, out.futures ?? ''].some((r) => IN_FLIGHT.includes(r));
  return out;
}

/* ---------------------------------------------------------------------------------------------- */
/* on demand: one pass per POST /wake, then back to sleep                                          */
/* ---------------------------------------------------------------------------------------------- */

let running: Promise<PassResult> | null = null;
/** One pass (and follow-ups while a payout is in flight). Concurrent wakes share the pass that is running. */
function wakePass(): Promise<PassResult> {
  if (running) return running;
  running = (async () => {
    const until = Date.now() + FOLLOW_MS;
    let r = await pass({ deposits: true });
    while (r.inFlight && !stopping && Date.now() < until) {
      await new Promise((res) => setTimeout(res, 10_000));
      r = await pass({ deposits: false });
    }
    return r;
  })().finally(() => {
    running = null;
  });
  return running;
}

let wakeRequested = false;
// Answer Cloud Run's health checks right away, before anything that can fail or take time.
// Cloud Run only lets callers with roles/run.invoker through (--no-allow-unauthenticated), and a wake can
// only make the signer look now, never change what it pays (only `approved` withdrawals in the ledger).
if (process.env.PORT) {
  http
    .createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/wake') {
        if (!ON_DEMAND) {
          wakeRequested = true;
          res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
          return;
        }
        wakePass().then(
          (r) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, ...r })),
          (err) => res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: false, error: errText(err) })),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok');
    })
    .listen(Number(process.env.PORT));
}

/* ---------------------------------------------------------------------------------------------- */
/* loop mode                                                                                       */
/* ---------------------------------------------------------------------------------------------- */

if (!ON_DEMAND) {
  // Spot market-maker bot: its own loop, independent of the hot wallet (it touches no on-chain funds).
  const marketMaker =
    (process.env.MARKET_MAKER || 'on').toLowerCase() === 'off' ? null : startMarketMaker(pool, { version: VERSION, idleMs: interval });
  // startup: retried at most every 10 minutes, never exits on a config error
  while (!stopping && !(await ensureHot())) await sleepUntilNextSlot(Math.min(interval, 10 * 60_000), () => stopping);
  while (!stopping) {
    const r = await pass({ deposits: true });
    // A payout in flight is followed up every 20 s until the network confirms it; otherwise sleep to the next slot.
    if (!wakeRequested) await sleepUntilNextSlot(r.inFlight ? 20_000 : interval, () => stopping || wakeRequested);
    if (wakeRequested) console.log('[signer] woken by the website');
    wakeRequested = false;
  }
  await marketMaker?.stop();
  await pool.end();
  process.exit(0);
} else {
  console.log(`[signer] version ${VERSION}: on demand, waiting for POST /wake`);
  process.on('SIGTERM', () => {
    void (running ?? Promise.resolve()).finally(() => pool.end().finally(() => process.exit(0)));
  });
}
