/**
 * Hot wallet helpers shared by the signer worker and the admin API. Nothing here touches the key:
 * balances are read from the chain by ADDRESS only.
 */
import { Address, toNano } from '@ton/core';
import type pg from 'pg';
import type { TonClient } from '../chain/tonClient.ts';
import { isNativeTon } from './deposits.ts';

/** TON kept aside for network fees when paying out TON. */
export const TON_FEE_RESERVE = toNano('0.05');
/**
 * What one payout costs the hot wallet, in nano GRAM, for the admin who sets the withdrawal fee. Measured on its own
 * payouts: 0.0006 for GRAM, 0.0028 for a token. A receiver who never had the token also needs a token wallet, paid
 * from the 0.05 sent along, so that case can cost up to all of it.
 */
export const PAYOUT_COST = { native: toNano('0.001').toString(), token: toNano('0.003').toString(), tokenMax: toNano('0.051').toString() };
/** TON the hot wallet needs for one jetton payout (0.05 attached + fees; the excess comes back). */
export const TON_FOR_JETTON_PAYOUT = toNano('0.1');

export interface HotAsset {
  code: string;
  decimals: number;
  contract_address: string | null;
  withdrawals_enabled: boolean;
  hot_low_balance: string;
}

export async function hotAssets(db: pg.Pool | pg.PoolClient): Promise<HotAsset[]> {
  const r = await db.query<HotAsset>(
    `SELECT code, decimals, contract_address, withdrawals_enabled, hot_low_balance::text
       FROM assets WHERE chain = 'TON' AND is_active ORDER BY code`,
  );
  return r.rows;
}

/** Balance of one asset in the hot wallet, smallest units. Cached per call site through `cache`. */
export async function hotBalance(
  client: TonClient,
  hot: Address,
  asset: { code: string; contract_address: string | null },
  cache: Map<string, bigint> = new Map(),
): Promise<bigint> {
  // One slot for the native coin (GRAM; legacy listings called TON share it).
  const key = isNativeTon(asset) ? '#native' : asset.code;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  let v: bigint;
  if (isNativeTon(asset)) v = await client.getTonBalance(hot);
  else if (asset.contract_address) v = await client.getJettonBalance(Address.parse(asset.contract_address), hot);
  else v = 0n;
  cache.set(key, v);
  return v;
}

/** Whether the hot wallet holds enough for this payout right now (asset + TON for fees). */
export async function canAfford(
  client: TonClient,
  hot: Address,
  asset: { code: string; contract_address: string | null },
  net: bigint,
  cache: Map<string, bigint> = new Map(),
): Promise<boolean> {
  const ton = await hotBalance(client, hot, { code: 'GRAM', contract_address: null }, cache);
  if (isNativeTon(asset)) return ton >= net + TON_FEE_RESERVE;
  if (ton < TON_FOR_JETTON_PAYOUT) return false;
  return (await hotBalance(client, hot, asset, cache)) >= net;
}

/* ---------------- emergency stop ---------------- */

export async function isPaused(db: pg.Pool | pg.PoolClient): Promise<boolean> {
  const r = await db.query<{ paused: boolean }>('SELECT paused FROM hot_wallet_settings WHERE id');
  return r.rows[0]?.paused ?? true;
}

export async function setPaused(db: pg.Pool, paused: boolean, adminUid: string): Promise<void> {
  await db.query(
    `INSERT INTO hot_wallet_settings (id, paused, updated_by, updated_at) VALUES (true, $1, $2, now())
     ON CONFLICT (id) DO UPDATE SET paused = EXCLUDED.paused, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [paused, adminUid],
  );
}

/* ---------------- signer heartbeat ---------------- */

export interface SignerHeartbeat {
  at: string; // ISO time of the last loop
  address: string; // hot wallet the signer is using
  result: string; // last tick result: idle, signed, paused, insufficient_funds, error, ...
  error: string | null; // last error message, if the last loop failed
  version?: string; // git commit the signer was built from
  startedAt?: string; // when this signer process started
  intervalMs?: number; // how often the signer runs a pass (the admin panel judges "offline" from it)
  url?: string; // the signer's own Cloud Run URL (SIGNER_SELF_URL): the website wakes it there
}

/** Written by /api/cron/payments-tick each time it runs, so the admin panel can tell "asleep" from "broken". */
export const CRON_HEARTBEAT_KEY = 'cron:payments-tick';

const HEARTBEAT_KEY = 'signer:heartbeat';
export const BSC_HEARTBEAT_KEY = 'signer:bsc-heartbeat';

/** Written by the signer after every loop, so the admin panel can show whether it runs and why it is stuck. */
export async function writeHeartbeat(pool: pg.Pool, hb: SignerHeartbeat, key = HEARTBEAT_KEY): Promise<void> {
  await pool.query(
    `INSERT INTO chain_cursors (name, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, JSON.stringify({ ...hb, error: hb.error ? hb.error.slice(0, 300) : null })],
  );
}

export async function readHeartbeat(db: pg.Pool | pg.PoolClient, key = HEARTBEAT_KEY): Promise<SignerHeartbeat | null> {
  const r = await db.query<{ value: string }>('SELECT value FROM chain_cursors WHERE name = $1', [key]);
  if (!r.rowCount) return null;
  try {
    return JSON.parse(r.rows[0].value) as SignerHeartbeat;
  } catch {
    return null;
  }
}

/* ---------------- admin alerts ---------------- */

export type Notify = (text: string) => Promise<void>;

/** Telegram message to the admin chat. Without TELEGRAM_BOT_TOKEN / ADMIN_TELEGRAM_CHAT_ID it only logs. */
export function telegramNotifier(token = process.env.TELEGRAM_BOT_TOKEN || '', chatId = process.env.ADMIN_TELEGRAM_CHAT_ID || ''): Notify {
  return async (text: string) => {
    if (!token.trim() || !chatId.trim()) {
      console.warn(`[hot-wallet] ALERT (Telegram not configured): ${text}`);
      return;
    }
    try {
      const res = await fetch(`https://api.telegram.org/bot${token.trim()}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId.trim(), text }),
      });
      if (!res.ok) console.error(`[hot-wallet] Telegram alert failed: ${res.status}`);
    } catch (err) {
      console.error('[hot-wallet] Telegram alert failed', err);
    }
  };
}

const ALERT_EVERY_SECONDS = 6 * 3600;

/** Sends `text` at most once every 6 hours per `key` (remembered in chain_cursors). */
export async function alertOnce(pool: pg.Pool, notify: Notify, key: string, text: string, nowSec: number): Promise<boolean> {
  const r = await pool.query(
    `INSERT INTO chain_cursors (name, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
       WHERE chain_cursors.value::bigint <= $3
     RETURNING name`,
    [`alert:${key}`, String(nowSec), nowSec - ALERT_EVERY_SECONDS],
  );
  if (!r.rowCount) return false;
  await notify(text);
  return true;
}

export function human(units: bigint | string, decimals: number): string {
  const v = BigInt(units);
  const base = 10n ** BigInt(decimals);
  const frac = (v % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  return frac ? `${v / base}.${frac}` : `${v / base}`;
}

/** Alerts the admin about every enabled asset whose hot-wallet balance is under its threshold. */
export async function checkLowBalances(pool: pg.Pool, client: TonClient, hot: Address, notify: Notify, nowSec: number): Promise<string[]> {
  const low: string[] = [];
  const cache = new Map<string, bigint>();
  for (const a of await hotAssets(pool)) {
    if (!a.withdrawals_enabled || BigInt(a.hot_low_balance) <= 0n) continue;
    const bal = await hotBalance(client, hot, a, cache);
    if (bal >= BigInt(a.hot_low_balance)) continue;
    low.push(a.code);
    await alertOnce(
      pool,
      notify,
      `low:${a.code}`,
      `⚠️ Sepex hot wallet: ${a.code} balance is low (${human(bal, a.decimals)}, alert below ${human(a.hot_low_balance, a.decimals)}). ` +
        `Please refill from the cold wallet: ${hot.toString({ bounceable: false })}`,
      nowSec,
    );
  }
  return low;
}
