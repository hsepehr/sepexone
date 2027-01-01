/**
 * Free transfers between the Sepex balance and the user's own Futures account (see migration 047).
 *
 *  - Sepex -> Futures is a withdrawal on network FUTURES to one of the user's linked EVM wallets. The signer sends it
 *    from Sepex's Futures account, so the user signs nothing. The receiving account number is always computed from the
 *    linked wallet, never taken from the user's profile, which they can edit.
 *  - Futures -> Sepex: the user sends to Sepex's account and the signer, the only one who can read that account's
 *    history, credits the owner of the sending wallet.
 */
import type pg from 'pg';
import { futuresAccountId, OrderlyRefused, toUnits, walletOfAccount, type OrderlyAccount, type Refill, type TransferRow } from '../chain/orderlyClient.ts';
import { postTransactionInClient, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { loadListings, toLedger, toOnchain, type BscListing } from './bsc.ts';
import { alertOnce, human, type Notify } from './hotWallet.ts';
import { completeWithdrawal, failWithdrawal, type WithdrawalRow } from './withdrawals.ts';

export const FUTURES = 'FUTURES';
/** Tokens the exchange can move between accounts and that Sepex may list. */
export const FUTURES_TOKENS = ['USDT', 'USDC'];

type Db = pg.Pool | pg.PoolClient;

export const loadFuturesListings = (db: Db, opts: { includeInactive?: boolean } = {}): Promise<BscListing[]> => loadListings(db, FUTURES, opts);

/** Lists USDT / USDC that were added to Sepex later. Switched off, with the same limits as migration 047. */
export async function addMissingFuturesListings(db: pg.Pool): Promise<void> {
  // A newly listed token has a daily limit per user of 0, which would refuse every transfer: give it that of USDT.
  await db.query(
    `WITH added AS (
       INSERT INTO asset_networks (asset, network, contract_address, onchain_decimals, min_deposit, min_withdrawal, auto_approve_max, hot_daily_cap, updated_by)
       SELECT code, 'FUTURES', code, 6, 10::numeric ^ greatest(decimals - 2, 0), 10::numeric ^ greatest(decimals - 2, 0), 100 * 10::numeric ^ decimals, 1000 * 10::numeric ^ decimals, 'system'
         FROM assets WHERE code = ANY($1::text[])
       ON CONFLICT DO NOTHING RETURNING asset)
     UPDATE assets SET daily_withdrawal_cap = 5000 * 10::numeric ^ decimals, updated_by = 'system'
      WHERE code IN (SELECT asset FROM added) AND daily_withdrawal_cap = 0`,
    [FUTURES_TOKENS],
  );
}

export async function futuresPaused(db: Db): Promise<boolean> {
  return (await db.query<{ p: boolean }>('SELECT futures_paused AS p FROM hot_wallet_settings WHERE id')).rows[0]?.p ?? true;
}

export async function setFuturesPaused(db: pg.Pool, paused: boolean, adminUid: string): Promise<void> {
  await db.query(
    `INSERT INTO hot_wallet_settings (id, paused, futures_paused, updated_by, updated_at) VALUES (true, true, $1, $2, now())
     ON CONFLICT (id) DO UPDATE SET futures_paused = EXCLUDED.futures_paused, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [paused, adminUid],
  );
}

/* ---------------- notes between the website and the signer (chain_cursors) ---------------- */

const STATUS = 'futures:status';
const WANTED = 'futures:wanted';
const SCANNED = 'futures:scanned';

/** What the signer last saw in Sepex's Futures account. Only the signer can read it. */
export interface FuturesStatus {
  at: string;
  address: string;
  accountId: string;
  /** units of 6 decimals */
  balances: Record<string, string>;
  refill: Record<string, Refill>;
  result: string;
  error: string | null;
}

async function save(db: Db, name: string, value: string) {
  await db.query(
    `INSERT INTO chain_cursors (name, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [name, value],
  );
}
const read = async (db: Db, name: string): Promise<string | null> =>
  (await db.query<{ value: string }>('SELECT value FROM chain_cursors WHERE name = $1', [name])).rows[0]?.value ?? null;

export async function futuresStatus(db: Db): Promise<FuturesStatus | null> {
  const v = await read(db, STATUS);
  return v ? (JSON.parse(v) as FuturesStatus) : null;
}

/** A user is about to send (or has just sent) money from Futures: the signer should look for it. */
export const wantFuturesScan = (db: Db, now = Date.now()) => save(db, WANTED, String(now));

/** A transfer shows in the history some seconds after it was sent, so one look right away is not enough. */
const SETTLE_MS = 120_000;
const IDLE_SCAN_MS = 24 * 3600_000;

/** Should the signer be woken to look for transfers? (For the hourly cron, in case the user's page was closed.) */
export async function futuresScanDue(db: Db, now = Date.now()): Promise<boolean> {
  const scanned = Number((await read(db, SCANNED)) || 0);
  if (!scanned) return false; // the account is not set up yet
  return scanned < Number((await read(db, WANTED)) || 0) + SETTLE_MS || now - scanned > IDLE_SCAN_MS;
}

/** True for a short time after a user said that money is on its way. */
export const futuresExpected = async (db: Db, now = Date.now()): Promise<boolean> => now - Number((await read(db, WANTED)) || 0) < 90_000;

/* ---------------- Futures -> Sepex ---------------- */

/** Transfers are looked up again this far back, so one that took long to complete is not missed. */
const LOOK_BACK_MS = 2 * 24 * 3600_000;

type Outcome = 'credited' | 'unmatched' | 'below_minimum' | 'disabled_asset';

/** Records one completed transfer to Sepex's account and credits it, in one transaction. null = recorded before. */
async function recordTransfer(pool: pg.Pool, row: TransferRow, from: string | null, listings: BscListing[]): Promise<Outcome | null> {
  const listing = listings.find((l) => l.contract_address === row.token);
  if (!listing) return null; // a token Sepex does not list: nothing to record it under
  const amount = toLedger(toUnits(row.amount), listing);
  const key = `F${row.id}`;
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const uid = from ? (await c.query<{ uid: string }>(`SELECT uid FROM wallet_links WHERE chain = 'BSC' AND address = $1`, [from])).rows[0]?.uid || null : null;
    const status: Outcome = !listing.deposits_enabled ? 'disabled_asset' : !uid ? 'unmatched' : amount <= 0n || amount < BigInt(listing.min_deposit) ? 'below_minimum' : 'credited';
    const ins = await c.query<{ id: string }>(
      `INSERT INTO chain_deposits (chain, tx_hash, asset, amount, from_address, uid, status)
       VALUES ('FUTURES', $1, $2, $3, $4, $5, $6) ON CONFLICT (chain, tx_hash, asset) DO NOTHING RETURNING id`,
      [key, listing.asset, amount.toString(), from ?? row.from_account_id, uid, status],
    );
    if (!ins.rowCount) {
      await c.query('ROLLBACK');
      return null;
    }
    if (status === 'credited') await credit(c, ins.rows[0].id, key, listing.asset, amount, uid!, 'futures-deposit');
    await c.query('COMMIT');
    return status;
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

async function credit(c: pg.PoolClient, id: string, key: string, asset: string, amount: bigint, uid: string, by: string) {
  const tx = await postTransactionInClient(c, {
    idempotencyKey: `deposit:FUTURES:${asset}:${key}`,
    type: 'deposit',
    createdBy: by,
    reference: { chain: FUTURES, txHash: key },
    legs: [
      { account: SYSTEM.deposits(asset), amount: -amount },
      { account: userAccount(uid, asset), amount },
    ],
  });
  await c.query(`UPDATE chain_deposits SET status = 'credited', uid = $2, ledger_tx_id = $3 WHERE id = $1`, [id, uid, tx]);
}

/** Credits transfers that came from `address` before its owner linked that wallet. */
export async function claimUnmatchedFuturesDeposits(pool: pg.Pool, uid: string, address: string): Promise<number> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const rows = await c.query<{ id: string; tx_hash: string; asset: string; amount: string }>(
      `SELECT d.id, d.tx_hash, d.asset, d.amount::text FROM chain_deposits d JOIN asset_networks n ON n.asset = d.asset AND n.network = 'FUTURES'
        WHERE d.chain = 'FUTURES' AND d.status = 'unmatched' AND d.from_address = $1 AND n.deposits_enabled AND d.amount > 0 AND d.amount >= n.min_deposit
        ORDER BY d.id FOR UPDATE OF d`,
      [address],
    );
    for (const r of rows.rows) await credit(c, r.id, r.tx_hash, r.asset, BigInt(r.amount), uid, 'wallet-verification');
    await c.query('COMMIT');
    return rows.rows.length;
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

/** Credits every transfer to Sepex's account that is not recorded yet. Returns how many had which outcome. */
export async function scanFuturesDeposits(pool: pg.Pool, account: OrderlyAccount, notify?: Notify, resolve = walletOfAccount): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const started = Date.now();
  const last = Number((await read(pool, SCANNED)) || 0);
  // The first look comes right after the signer opened the account, so nothing can be older than that.
  const rows = (await account.transfers('IN', (last || started) - LOOK_BACK_MS)).filter((r) => r.status === 'COMPLETED' && r.to_account_id.toLowerCase() === account.accountId);
  const listings = await loadFuturesListings(pool, { includeInactive: true });
  const seen = new Set(
    (await pool.query<{ tx_hash: string }>(`SELECT tx_hash FROM chain_deposits WHERE chain = 'FUTURES' AND tx_hash = ANY($1::text[])`, [rows.map((r) => `F${r.id}`)])).rows.map((r) => r.tx_hash),
  );
  for (const r of rows) {
    if (seen.has(`F${r.id}`)) continue;
    const outcome = await recordTransfer(pool, r, await resolve(r.from_account_id), listings);
    if (outcome) out[outcome] = (out[outcome] || 0) + 1;
    // money that no balance shows: a person should know
    if (notify && outcome !== 'credited') {
      await alertOnce(pool, notify, `futures-in:${r.id}`,
        `⚠️ Sepex Futures account: ${r.amount} ${r.token} arrived from account ${r.from_account_id} and was not credited (${outcome ?? 'token not listed'}).`, Math.floor(started / 1000));
    }
  }
  await save(pool, SCANNED, String(started));
  return out;
}

/* ---------------- Sepex -> Futures ---------------- */

export interface FuturesSignerDeps {
  pool: pg.Pool;
  account: OrderlyAccount;
  now?: () => number; // seconds
  log?: (msg: string) => void;
  notify?: Notify;
}

/** How long a transfer whose answer got lost may take to show in the history before it is sent again. */
const LOST_ANSWER_SECONDS = 60;
const STUCK_ALERT_SECONDS = 1800;
/** "A transfer is in progress", "a withdrawal is in progress": the same transfer can go out a moment later. */
const BUSY_CODES = new Set([34, 17]);

/** One step of the Futures signer: at most one transfer in flight, signed and stored before it is sent. */
export async function futuresSignerTick(deps: FuturesSignerDeps): Promise<string> {
  const { pool, account } = deps;
  const now = deps.now || (() => Math.floor(Date.now() / 1000));
  const log = deps.log || ((m: string) => console.log(`[signer:futures] ${m}`));

  const send = async (w: Pick<WithdrawalRow, 'id' | 'public_id'>, body: string, again: boolean): Promise<string> => {
    try {
      const requestId = await account.sendTransfer(body);
      await pool.query('UPDATE withdrawals SET ext_msg_hash = $2 WHERE id = $1', [w.id, requestId]);
      log(`sent ${w.public_id} request ${requestId}`);
      return 'signed';
    } catch (err) {
      if (!(err instanceof OrderlyRefused) || BUSY_CODES.has(err.code)) {
        log(`${w.public_id}: no clear answer, will look again: ${String(err)}`);
        return 'waiting';
      }
      // Refused the first time: it did not happen. Refused when repeated: the first one may have gone through after all.
      await failWithdrawal(w.id, `Futures refused the transfer (${err.code}): ${err.message}${again ? '. It was sent twice; check the transfer history before retrying' : ''}`, pool);
      log(`FAILED ${w.public_id}: ${err.code} ${err.message}`);
      return 'failed';
    }
  };

  // 1) Follow the transfer in flight, if any.
  const w = (await pool.query<WithdrawalRow>(`SELECT * FROM withdrawals WHERE status = 'signing' AND network = 'FUTURES' LIMIT 1`)).rows[0];
  if (w) {
    const signedAt = Number(w.valid_until || 0);
    const sent = JSON.parse(w.signed_boc!) as { message: { receiver: string; token: string; amount: string } };
    const history = await account.transfers('OUT', (signedAt - 600) * 1000);
    let row = w.ext_msg_hash ? history.find((r) => String(r.internal_transfer_request_id) === w.ext_msg_hash) : undefined;
    if (!w.ext_msg_hash) {
      // The answer got lost: the same transfer in the history that belongs to no other withdrawal is this one.
      const same = history.filter(
        (r) => r.created_time >= (signedAt - 30) * 1000 && r.to_account_id.toLowerCase() === sent.message.receiver && r.token === sent.message.token && toUnits(r.amount) === BigInt(sent.message.amount),
      );
      const taken = new Set(
        (await pool.query<{ h: string }>(`SELECT ext_msg_hash AS h FROM withdrawals WHERE network = 'FUTURES' AND ext_msg_hash = ANY($1::text[])`, [same.map((r) => String(r.internal_transfer_request_id))])).rows.map((r) => r.h),
      );
      row = same.find((r) => !taken.has(String(r.internal_transfer_request_id)));
      if (row) await pool.query('UPDATE withdrawals SET ext_msg_hash = $2 WHERE id = $1', [w.id, String(row.internal_transfer_request_id)]);
      else if (now() > signedAt + LOST_ANSWER_SECONDS) return send(w, w.signed_boc!, true); // one nonce, so it can only happen once
    }
    if (row?.status === 'COMPLETED') {
      await completeWithdrawal(w.id, `F${row.id}`, pool);
      log(`completed ${w.public_id} transfer ${row.id}`);
      return 'completed';
    }
    if (row?.status === 'FAILED') {
      await failWithdrawal(w.id, `Futures transfer ${row.id} failed`, pool);
      log(`FAILED ${w.public_id}: transfer ${row.id}`);
      return 'failed';
    }
    if (deps.notify && now() > signedAt + STUCK_ALERT_SECONDS) {
      await alertOnce(pool, deps.notify, `futures-stuck:${w.public_id}`, `⚠️ Sepex Futures account: transfer ${w.public_id} is not confirmed after 30 minutes.`, now());
    }
    return 'waiting';
  }

  // 2) Start the next approved one, unless the emergency stop is on.
  if (await futuresPaused(pool)) return 'paused';
  const listings = await loadFuturesListings(pool, { includeInactive: true });
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const queue = await c.query<WithdrawalRow>(`SELECT * FROM withdrawals WHERE status = 'approved' AND network = 'FUTURES' ORDER BY id LIMIT 25 FOR UPDATE SKIP LOCKED`);
    if (!queue.rowCount) {
      await c.query('ROLLBACK');
      return 'idle';
    }
    const holdings = await account.holdings();
    const payable = queue.rows.flatMap((q) => {
      const l = listings.find((x) => x.asset === q.asset);
      const units = l && toOnchain(BigInt(q.net_amount), l);
      return l && units && (holdings.get(l.contract_address!) ?? 0n) >= units ? [{ q, token: l.contract_address!, units }] : [];
    });
    if (!payable.length) {
      await c.query('ROLLBACK');
      const assets = [...new Set(queue.rows.map((q) => q.asset))].sort().join(', ');
      log(`waiting for a refill: not enough ${assets}`);
      if (deps.notify) {
        await alertOnce(pool, deps.notify, `futures-short:${assets}`,
          `⚠️ Sepex Futures account: ${queue.rowCount} transfer(s) to users' Futures accounts are waiting because there is not enough ${assets}. Please refill it (admin panel → Wallets).`, now());
      }
      return 'insufficient_funds';
    }
    const { q, token, units } = payable[0];
    const { nonce, body } = await account.signTransfer(futuresAccountId(q.to_address), token, units);
    // Stored BEFORE sending (the unique index allows one 'signing' row per network).
    await c.query(`UPDATE withdrawals SET status = 'signing', seqno = $2, valid_until = $3, signed_boc = $4, ext_msg_hash = NULL WHERE id = $1`, [q.id, nonce, now(), body]);
    await c.query(
      `INSERT INTO withdrawal_events (withdrawal_id, from_status, to_status, actor, note) VALUES ($1, 'approved', 'signing', 'signer', $2)`,
      [q.id, `Futures nonce ${nonce}`],
    );
    await c.query('COMMIT');
    return await send(q, body, false);
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

/** One pass of the signer over the Futures account: credit what came in, pay what is approved, note the balances. */
export async function futuresPass(deps: FuturesSignerDeps, stopping: () => boolean = () => false): Promise<{ result: string; deposits: Record<string, number> } | null> {
  const { pool, account } = deps;
  const before = await futuresStatus(pool);
  // Until the admin turns it on once, no account is opened.
  if (!before && (await futuresPaused(pool))) return null;
  const status: FuturesStatus = {
    at: new Date().toISOString(), address: account.address, accountId: account.accountId,
    balances: before?.balances ?? {}, refill: before?.refill ?? {}, result: 'error', error: null,
  };
  let deposits: Record<string, number> = {};
  // Each step on its own: one that fails does not hold up the others, and the admin sees every problem at once.
  const errors: string[] = [];
  const step = async (run: () => Promise<void>) => {
    try {
      await run();
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      if (!errors.includes(text)) errors.push(text);
    }
  };
  await step(async () => {
    deposits = await scanFuturesDeposits(pool, account, deps.notify);
  });
  await step(async () => {
    status.result = await futuresSignerTick(deps);
    while (!stopping() && (status.result === 'completed' || status.result === 'failed')) status.result = await futuresSignerTick(deps);
  });
  await step(async () => {
    const listings = await loadFuturesListings(pool, { includeInactive: true });
    const holdings = await account.holdings();
    for (const l of listings) {
      const token = l.contract_address!;
      const units = holdings.get(token) ?? 0n;
      status.balances[token] = units.toString();
      if (!status.refill[token]) {
        await step(async () => {
          status.refill[token] = await account.refillAddress(token);
        });
      }
      const have = toLedger(units, l);
      if (deps.notify && l.withdrawals_enabled && have < BigInt(l.hot_low_balance)) {
        await alertOnce(pool, deps.notify, `futures-low:${token}`,
          `⚠️ Sepex Futures account: ${l.asset} balance is low (${human(have, l.decimals)}, alert below ${human(l.hot_low_balance, l.decimals)}). Please refill it (admin panel → Wallets).`,
          Math.floor(Date.now() / 1000));
      }
    }
  });
  if (errors.length) {
    status.error = errors.join(' | ').slice(0, 300);
    console.error('[signer:futures]', status.error);
  }
  await save(pool, STATUS, JSON.stringify(status));
  return { result: status.result, deposits };
}
