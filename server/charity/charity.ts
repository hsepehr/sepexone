/**
 * Charity: people give from their Sepex balance to a fund, an admin pays help out of it, and everyone can follow each step.
 *
 * Each fund's money is in a ledger account of its own that cannot go below zero. The tables and the ledger steps are
 * explained in db/migrations/044_charity.sql. What the public reads never holds a user id: an anonymous giver has no
 * name anywhere, and the account that receives a payout is known to admins only.
 *
 * An admin can edit every text and delete every record. Deleting a donation, payout or return moves its money back in the same
 * step, so the sums always match the ledger; the rules are in db/migrations/045_charity_manage.sql.
 *
 * Switching charity off only stops new donations. The page stays readable and payouts go on, so nobody can hide the money.
 */
import crypto from 'node:crypto';
import type pg from 'pg';
import { assertCanSendOut } from '../kyc/kyc.ts';
import { getPool } from '../ledger/db.ts';
import { postTransactionInClient, SYSTEM, toLedgerError, userAccount, type AccountRef } from '../ledger/ledger.ts';
import { human } from '../payments/hotWallet.ts';
import { totalUsd, type UsdPrices } from '../payments/withdrawalRules.ts';
import { parseAmount } from '../payments/withdrawals.ts';
import { photoType } from '../profile/profile.ts';
import { inTx } from '../security/controls.ts';
import { guardPin, guardSend, loadSendPrices, type Proof } from '../security/guard.ts';
import { ensureAccountNo, resolveRecipient, shownProfile, type UserDirectory } from '../transfers/transfers.ts';

export const FUND_KINDS = ['food', 'education', 'health', 'emergency', 'general'] as const;
/** The site's languages (src/i18n/index.ts). */
export const LANGS = ['en', 'fa', 'ps', 'ar', 'ur', 'tr', 'ru', 'fr', 'es', 'id'] as const;
/** A text in the languages an admin wrote it in. */
export type Words = Partial<Record<(typeof LANGS)[number], string>>;
export const MAX_PHOTOS = 12;
export const PHOTO_BYTES = 450_000;
const PAGE = 20;

type Db = pg.Pool | pg.PoolClient;

/** `reason` is what the website translates. */
export class CharityError extends Error {
  status: number;
  info: Record<string, unknown>;
  constructor(status: number, message: string, reason?: string, more: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.info = { ...(reason && { reason }), ...more };
  }
}

const newId = (prefix: string) => `${prefix}${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
const hash = (parts: unknown[]) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
const idOf = (v: unknown) => (/^\d{1,15}$/.test(String(v ?? '')) ? String(v) : '0');

function requestIdOf(v: unknown): string {
  const s = String(v ?? '');
  if (!/^[\w-]{8,64}$/.test(s)) throw new CharityError(400, 'requestId is required');
  return s;
}
function textOf(v: unknown, max: number, what: string): string {
  const s = String(v ?? '').replace(/[^\S\n]+/g, ' ').replace(/[^\P{C}\n\u200c\u200d]/gu, '').replace(/\n{3,}/g, '\n\n').trim();
  if (s.length > max) throw new CharityError(400, `${what}: at most ${max} characters`);
  return s;
}
/** English is a must when the text is required or written in any other language: it is what readers of all the rest see. */
function wordsOf(v: unknown, max: number, what: string, required = true): Words {
  const given = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const out: Words = {};
  for (const l of LANGS) {
    const s = textOf(given[l], max, `${what} (${l})`);
    if (s) out[l] = s;
  }
  if (!out.en && (required || Object.keys(out).length)) throw new CharityError(400, `${what}: write it in English`, 'english');
  return out;
}
function usdInput(v: unknown, what: string): string | null {
  const s = String(v ?? '').replace(/,/g, '').trim();
  if (!s) return null;
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(s) || Number(s) <= 0) throw new CharityError(400, `${what}: enter an amount in US dollars`);
  return s;
}
function countInput(v: unknown, max: number, what: string): number | null {
  const s = String(v ?? '').replace(/,/g, '').trim();
  if (!s) return null;
  if (!/^\d+$/.test(s) || Number(s) < 1 || Number(s) > max) throw new CharityError(400, `${what}: enter a whole number`);
  return Number(s);
}
function units(v: unknown, decimals: number): bigint {
  try {
    return parseAmount(String(v ?? ''), decimals);
  } catch (e) {
    throw new CharityError(400, (e as Error).message, 'amount');
  }
}
/** Value on this day; null when the price is not known. */
function usdOf(asset: string, amount: bigint, prices: UsdPrices): string | null {
  const { usd, unknown } = totalUsd(new Map([[asset, amount]]), prices);
  return unknown ? null : usd.toFixed(6);
}
async function decimalsOf(db: Db, asset: string): Promise<number> {
  const r = await db.query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1', [asset]);
  if (!r.rowCount) throw new CharityError(400, 'Choose a token', 'asset');
  return r.rows[0].decimals;
}

/* ------------------------------------------------------------------ */
/* settings                                                             */
/* ------------------------------------------------------------------ */

const LISTED = 'a.is_active AND a.delisted_at IS NULL';

export async function charityEnabled(db: Db = getPool()): Promise<boolean> {
  return (await db.query<{ enabled: boolean }>('SELECT enabled FROM charity_settings WHERE id')).rows[0]?.enabled ?? false;
}
export async function setCharityEnabled(on: unknown, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  if (typeof on !== 'boolean') throw new CharityError(400, 'enabled must be true or false');
  await pool.query('UPDATE charity_settings SET enabled = $1, updated_by = $2, updated_at = now() WHERE id', [on, adminUid]);
}

export interface CharityAsset {
  code: string;
  name: string;
  decimals: number;
  /** smallest units */
  minAmount: string;
}
export async function charityAssets(db: Db = getPool()): Promise<CharityAsset[]> {
  const r = await db.query<CharityAsset>(
    `SELECT a.code, a.name, a.decimals, t.min_amount::text AS "minAmount" FROM charity_assets t JOIN assets a ON a.code = t.asset
      WHERE ${LISTED} ORDER BY a.code <> 'USDT', a.code`,
  );
  return r.rows;
}
export async function saveCharityAsset(input: { asset?: unknown; minAmount?: unknown }, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  const code = String(input.asset ?? '').trim().toUpperCase();
  const a = await pool.query<{ decimals: number }>(`SELECT a.decimals FROM assets a WHERE a.code = $1 AND ${LISTED}`, [code]);
  if (!a.rowCount) throw new CharityError(400, 'Choose a token that is active on Sepex');
  const least = String(input.minAmount ?? '').trim() ? units(input.minAmount, a.rows[0].decimals) : 1n;
  await pool.query(
    `INSERT INTO charity_assets (asset, min_amount, updated_by) VALUES ($1, $2, $3)
     ON CONFLICT (asset) DO UPDATE SET min_amount = $2, updated_by = $3, updated_at = now()`,
    [code, least.toString(), adminUid],
  );
}
export async function removeCharityAsset(asset: unknown, pool: pg.Pool = getPool()): Promise<void> {
  await pool.query('DELETE FROM charity_assets WHERE asset = $1', [String(asset ?? '')]);
}

/* ------------------------------------------------------------------ */
/* funds                                                                */
/* ------------------------------------------------------------------ */

interface FundRow {
  id: string;
  kind: (typeof FUND_KINDS)[number];
  zakat: boolean;
  title: Words;
  about: Words;
  goal_usd: string | null;
  unit_usd: string | null;
  unit: Words;
  status: 'draft' | 'open' | 'closed';
  created_at: Date;
}
const FUND_COLS = 'id::text, kind, zakat, title, about, goal_usd::text, unit_usd::text, unit, status, created_at';

/** Makes a fund (no id) or changes one. What people gave for stays what they gave for: kind and zakat are fixed after the first donation. */
export async function saveFund(input: Record<string, unknown>, adminUid: string, pool: pg.Pool = getPool()): Promise<string> {
  const kind = FUND_KINDS.find((k) => k === input.kind);
  if (!kind) throw new CharityError(400, 'Choose what the fund is for');
  const zakat = input.zakat === true;
  const goal = usdInput(input.goalUsd, 'Goal');
  const unitUsd = usdInput(input.unitUsd, 'Cost of one package');
  const values = [
    kind, zakat, wordsOf(input.title, 80, 'Title'), wordsOf(input.about, 1500, 'Text', false), goal, unitUsd, wordsOf(input.unit, 80, 'What one package is', unitUsd !== null), adminUid,
  ];
  if (input.id === undefined || input.id === null || input.id === '') {
    const r = await pool.query<{ id: string }>(
      'INSERT INTO charity_funds (kind, zakat, title, about, goal_usd, unit_usd, unit, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id::text', values,
    );
    return r.rows[0].id;
  }
  return inTx(pool, async (c) => {
    const f = await lockFund(c, input.id);
    if ((f.kind !== kind || f.zakat !== zakat) && (await hasDonations(c, f.id))) {
      throw new CharityError(409, 'People already gave to this fund, so its purpose cannot change. Make a new fund.');
    }
    await c.query(
      'UPDATE charity_funds SET kind = $1, zakat = $2, title = $3, about = $4, goal_usd = $5, unit_usd = $6, unit = $7, updated_by = $8, updated_at = now() WHERE id = $9', [...values, f.id],
    );
    await log(c, adminUid, 'edit', 'fund', f.id, f.title);
    return f.id;
  });
}

/** Donations share-lock the fund, so a change here waits for them and the other way round. */
async function lockFund(c: pg.PoolClient, id: unknown, how: 'UPDATE' | 'SHARE' = 'UPDATE'): Promise<FundRow> {
  const r = await c.query<FundRow>(`SELECT ${FUND_COLS} FROM charity_funds WHERE id = $1 AND removed_at IS NULL FOR ${how}`, [idOf(id)]);
  if (!r.rowCount) throw new CharityError(404, 'This fund does not exist', 'fund');
  return r.rows[0];
}
const hasDonations = async (c: pg.PoolClient, fundId: string) => Boolean((await c.query('SELECT 1 FROM charity_donations WHERE fund_id = $1 AND removed_at IS NULL LIMIT 1', [fundId])).rowCount);

/** Who edited or deleted what; only admins read it. `amount` is the money that moved back. */
async function log(c: pg.PoolClient, adminUid: string, action: 'edit' | 'delete', what: LogEntry['what'], ref: string, was: Words = {}, asset: string | null = null, amount: bigint | null = null): Promise<void> {
  await c.query('INSERT INTO charity_log (admin_uid, action, what, ref, was, asset, amount) VALUES ($1, $2, $3, $4, $5, $6, $7)', [adminUid, action, what, ref, was, asset, amount?.toString() ?? null]);
}

export async function setFundStatus(id: unknown, status: unknown, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  if (status !== 'draft' && status !== 'open' && status !== 'closed') throw new CharityError(400, 'Unknown status');
  await inTx(pool, async (c) => {
    const f = await lockFund(c, id);
    if (status === 'draft' && (await hasDonations(c, f.id))) throw new CharityError(409, 'People already gave to this fund, so it stays visible. You can close it.');
    await c.query('UPDATE charity_funds SET status = $2, updated_by = $3, updated_at = now() WHERE id = $1', [f.id, status, adminUid]);
  });
}

/** Only an empty one: with donations in it, each of them is deleted first and goes back to its giver. */
export async function removeFund(id: unknown, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  await inTx(pool, async (c) => {
    const f = await lockFund(c, id);
    if (await hasDonations(c, f.id)) throw new CharityError(409, 'This fund still has donations. Delete its payouts and donations first, or close the fund.', 'fund_used');
    await c.query('UPDATE charity_funds SET removed_at = now(), updated_by = $2, updated_at = now() WHERE id = $1', [f.id, adminUid]);
    await log(c, adminUid, 'delete', 'fund', f.id, f.title);
  });
}

/* ------------------------------------------------------------------ */
/* giving                                                               */
/* ------------------------------------------------------------------ */

export interface Donation {
  id: string;
  asset: string;
  decimals: number;
  amount: string;
  fund: string;
  name: string | null;
  at: Date;
}

export async function donate(
  uid: string, input: { requestId?: unknown; fund?: unknown; asset?: unknown; amount?: unknown; showName?: unknown }, dir: UserDirectory, pool: pg.Pool = getPool(), proof: Proof = {},
): Promise<Donation> {
  const requestId = requestIdOf(input.requestId);
  const existing = async (db: Db) =>
    (await db.query<Donation>(
      `SELECT d.public_id AS id, d.asset, a.decimals, d.amount::text, d.fund_id::text AS fund, d.name, d.created_at AS at
         FROM charity_donations d JOIN assets a ON a.code = d.asset WHERE d.uid = $1 AND d.request_id = $2`, [uid, requestId],
    )).rows[0];
  const before = await existing(pool);
  if (before) return before;

  const asset = String(input.asset ?? '').trim().toUpperCase();
  const decimals = await decimalsOf(pool, asset);
  const amount = units(input.amount, decimals);
  const user = await dir.getUser(uid);
  if (!user || user.disabled) throw new CharityError(403, 'This account cannot send');
  const [prices, shown] = await Promise.all([loadSendPrices(pool, uid, asset), input.showName === true ? shownProfile(user, dir) : null]);

  try {
    return await inTx(pool, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`itx:${uid}`]);
      const again = await existing(c);
      if (again) return again;
      if (!(await charityEnabled(c))) throw new CharityError(403, 'Charity is not open yet', 'off');
      const fund = await lockFund(c, input.fund, 'SHARE');
      if (fund.status !== 'open') throw new CharityError(409, 'This fund does not take donations now', 'closed');
      const a = (await charityAssets(c)).find((x) => x.code === asset);
      if (!a) throw new CharityError(400, 'This token cannot be given', 'asset');
      if (amount < BigInt(a.minAmount)) throw new CharityError(400, `The smallest donation is ${human(a.minAmount, decimals)} ${asset}`, 'min', { min: `${human(a.minAmount, decimals)} ${asset}` });
      await assertCanSendOut(c, uid, (status, m) => new CharityError(status, m));
      await guardSend(
        c, uid,
        { asset, amount, action: `charity:${hash([requestId, fund.id, asset, String(amount), Boolean(shown)])}`, message: `Donation of ${human(amount.toString(), decimals)} ${asset} to "${fund.title.en}". It cannot be taken back.` },
        prices, proof,
      );
      const id = newId('C');
      const tx = await postTransactionInClient(c, {
        idempotencyKey: `charity-donation:${id}`, type: 'charity_donation', createdBy: uid, reference: { donation: id, fund: fund.id },
        legs: [{ account: userAccount(uid, asset), amount: -amount }, { account: SYSTEM.charity(asset, fund.id), amount }],
      });
      await c.query(
        'INSERT INTO charity_donations (public_id, request_id, fund_id, uid, name, asset, amount, usd, ledger_tx_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
        [id, requestId, fund.id, uid, shown?.name ?? null, asset, amount.toString(), usdOf(asset, amount, prices), tx],
      );
      return (await existing(c))!;
    });
  } catch (err) {
    if (toLedgerError(err).code === 'insufficient_funds') throw new CharityError(400, 'Insufficient balance', 'balance');
    throw err;
  }
}

/** For the wallet's activity list: what this user gave, and payouts and returns that went through their account. */
export async function charityHistory(uid: string, limit = 50, pool: pg.Pool = getPool()) {
  // what an admin deleted stays here: the money moved out and back again
  const r = await pool.query<{ id: string; what: 'given' | 'refund' | 'payout' | 'return'; asset: string; decimals: number; amount: string; title: Words; at: Date }>(
    `SELECT x.id, x.what, x.asset, a.decimals, x.amount, f.title, x.at FROM (
       (SELECT public_id AS id, 'given' AS what, asset, amount::text, fund_id, created_at AS at FROM charity_donations WHERE uid = $1 ORDER BY id DESC LIMIT $2)
       UNION ALL
       (SELECT public_id, 'refund', asset, amount::text, fund_id, removed_at FROM charity_donations WHERE uid = $1 AND removed_at IS NOT NULL ORDER BY id DESC LIMIT $2)
       UNION ALL
       (SELECT public_id, 'payout', asset, amount::text, fund_id, created_at FROM charity_payouts WHERE to_uid = $1 ORDER BY id DESC LIMIT $2)
       UNION ALL
       (SELECT r.public_id, 'return', r.asset, r.amount::text, p.fund_id, r.created_at FROM charity_returns r JOIN charity_payouts p ON p.id = r.payout_id WHERE r.uid = $1 ORDER BY r.id DESC LIMIT $2)
       UNION ALL
       (SELECT l.ref, CASE l.what WHEN 'payout' THEN 'return' ELSE 'payout' END, l.asset, l.amount::text, p.fund_id, l.at
          FROM charity_log l LEFT JOIN charity_returns r ON l.what = 'return' AND r.public_id = l.ref JOIN charity_payouts p ON p.id = r.payout_id OR (l.what = 'payout' AND p.public_id = l.ref)
         WHERE l.action = 'delete' AND l.amount > 0 AND ((l.what = 'payout' AND l.admin_uid = $1) OR (l.what = 'return' AND r.uid = $1)) ORDER BY l.id DESC LIMIT $2)
     ) x JOIN assets a ON a.code = x.asset JOIN charity_funds f ON f.id = x.fund_id ORDER BY x.at DESC LIMIT $2`,
    [uid, Math.min(Math.max(limit, 1), 200)],
  );
  return r.rows;
}

/* ------------------------------------------------------------------ */
/* paying out                                                           */
/* ------------------------------------------------------------------ */

/**
 * An admin takes money out of a fund for one purpose. It goes to a Sepex account (the admin's own unless another account
 * number is given), which sells or withdraws it to buy the help. Needs the admin's PIN like any other send.
 */
export async function payOut(adminUid: string, input: Record<string, unknown>, dir: UserDirectory, pool: pg.Pool = getPool(), proof: Proof = {}): Promise<string> {
  const requestId = requestIdOf(input.requestId);
  const existing = async (db: Db) => (await db.query<{ id: string }>('SELECT public_id AS id FROM charity_payouts WHERE admin_uid = $1 AND request_id = $2', [adminUid, requestId])).rows[0]?.id;
  const before = await existing(pool);
  if (before) return before;

  const asset = String(input.asset ?? '').trim().toUpperCase();
  const decimals = await decimalsOf(pool, asset);
  const amount = units(input.amount, decimals);
  const purpose = wordsOf(input.purpose, 300, 'What the money is for');
  const place = textOf(input.place, 80, 'Place');
  if (!place) throw new CharityError(400, 'Write the country or place');
  const account = String(input.toAccount ?? '').trim();
  const to = account ? await resolveRecipient(pool, dir, 'account', account) : { uid: adminUid, accountNo: await ensureAccountNo(pool, adminUid) };
  const prices = await loadSendPrices(pool, adminUid, asset);

  try {
    return await inTx(pool, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`itx:${adminUid}`]);
      const again = await existing(c);
      if (again) return again;
      const fund = await lockFund(c, input.fund, 'SHARE');
      await guardSend(
        c, adminUid,
        {
          asset, amount, action: `charity-pay:${hash([requestId, fund.id, asset, String(amount), to.uid, purpose, place])}`,
          message: `Payout from the charity fund "${fund.title.en}": ${human(amount.toString(), decimals)} ${asset} to account ${to.accountNo}.`,
        },
        prices, proof,
      );
      const id = newId('CP');
      const tx = await postTransactionInClient(c, {
        idempotencyKey: `charity-payout:${id}`, type: 'charity_payout', createdBy: adminUid, reference: { payout: id, fund: fund.id },
        legs: [{ account: SYSTEM.charity(asset, fund.id), amount: -amount }, { account: userAccount(to.uid, asset), amount }],
      });
      await c.query(
        `INSERT INTO charity_payouts (public_id, request_id, fund_id, admin_uid, to_uid, asset, amount, usd, purpose, place, ledger_tx_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [id, requestId, fund.id, adminUid, to.uid, asset, amount.toString(), usdOf(asset, amount, prices), purpose, place, tx],
      );
      return id;
    });
  } catch (err) {
    if (toLedgerError(err).code === 'insufficient_funds') throw new CharityError(400, 'The fund does not have this much', 'fund_balance');
    throw err;
  }
}

/** What was left after the buying goes back to the fund, from the account that received the payout. Only that account's owner can do it. */
export async function returnMoney(uid: string, input: { requestId?: unknown; payout?: unknown; amount?: unknown }, pool: pg.Pool = getPool(), proof: Proof = {}): Promise<void> {
  const requestId = requestIdOf(input.requestId);
  const p0 = (await pool.query<{ asset: string }>('SELECT asset FROM charity_payouts WHERE public_id = $1', [String(input.payout ?? '')])).rows[0];
  if (!p0) throw new CharityError(404, 'This payout does not exist');
  const decimals = await decimalsOf(pool, p0.asset);
  const amount = units(input.amount, decimals);
  const prices = await loadSendPrices(pool, uid, p0.asset);
  try {
    await inTx(pool, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`itx:${uid}`]);
      const p = (await c.query<{ id: string; fund_id: string; to_uid: string; asset: string; amount: string }>(
        'SELECT id::text, fund_id::text, to_uid, asset, amount::text FROM charity_payouts WHERE public_id = $1 AND removed_at IS NULL FOR UPDATE', [String(input.payout)],
      )).rows[0];
      if ((await c.query('SELECT 1 FROM charity_returns WHERE uid = $1 AND request_id = $2', [uid, requestId])).rowCount) return;
      if (!p) throw new CharityError(404, 'This payout does not exist');
      if (p.to_uid !== uid) throw new CharityError(403, 'Only the account that received this payout can give money back');
      const back = (await c.query<{ s: string }>('SELECT coalesce(sum(amount), 0)::text AS s FROM charity_returns WHERE payout_id = $1 AND removed_at IS NULL', [p.id])).rows[0].s;
      if (amount > BigInt(p.amount) - BigInt(back)) throw new CharityError(400, 'This is more than what was paid out');
      await guardSend(
        c, uid,
        { asset: p.asset, amount, action: `charity-return:${hash([requestId, p.id, String(amount)])}`, message: `${human(amount.toString(), decimals)} ${p.asset} back to the charity fund.` },
        prices, proof,
      );
      const id = newId('CR');
      const tx = await postTransactionInClient(c, {
        idempotencyKey: `charity-return:${id}`, type: 'charity_return', createdBy: uid, reference: { return: id, payout: String(input.payout), fund: p.fund_id },
        legs: [{ account: userAccount(uid, p.asset), amount: -amount }, { account: SYSTEM.charity(p.asset, p.fund_id), amount }],
      });
      await c.query('INSERT INTO charity_returns (public_id, request_id, payout_id, uid, asset, amount, ledger_tx_id) VALUES ($1, $2, $3, $4, $5, $6, $7)', [id, requestId, p.id, uid, p.asset, amount.toString(), tx]);
    });
  } catch (err) {
    if (toLedgerError(err).code === 'insufficient_funds') throw new CharityError(400, 'Insufficient balance', 'balance');
    throw err;
  }
}

/* ------------------------------------------------------------------ */
/* correcting and deleting                                              */
/* ------------------------------------------------------------------ */

/** An admin can take a name out of the public list or fix it, but never put one on an anonymous donation. */
export async function editDonation(id: unknown, name: unknown, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  const next = textOf(name, 60, 'Name').replace(/\n/g, ' ') || null;
  await inTx(pool, async (c) => {
    const d = (await c.query<{ name: string | null }>('SELECT name FROM charity_donations WHERE public_id = $1 AND removed_at IS NULL FOR UPDATE', [String(id ?? '')])).rows[0];
    if (!d) throw new CharityError(404, 'This donation does not exist');
    if (d.name === null && next) throw new CharityError(409, 'This giver chose to stay anonymous');
    await c.query('UPDATE charity_donations SET name = $2 WHERE public_id = $1', [String(id), next]);
    await log(c, adminUid, 'edit', 'donation', String(id), d.name ? { en: d.name } : {});
  });
}

/** Only the words. The amount and the account are where the money went, so those are deleted and paid again. */
export async function editPayout(input: { id?: unknown; purpose?: unknown; place?: unknown }, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  const purpose = wordsOf(input.purpose, 300, 'What the money is for');
  const place = textOf(input.place, 80, 'Place');
  if (!place) throw new CharityError(400, 'Write the country or place');
  await inTx(pool, async (c) => {
    const p = (await c.query<{ purpose: Words }>('SELECT purpose FROM charity_payouts WHERE public_id = $1 AND removed_at IS NULL FOR UPDATE', [String(input.id ?? '')])).rows[0];
    if (!p) throw new CharityError(404, 'This payout does not exist');
    await c.query('UPDATE charity_payouts SET purpose = $2, place = $3 WHERE public_id = $1', [String(input.id), purpose, place]);
    await log(c, adminUid, 'edit', 'payout', String(input.id), p.purpose);
  });
}

/**
 * Deletes a donation, a payout or a return and moves its money back. Needs the PIN like any other send.
 * A payout's money comes from the admin who deletes it, never out of another user's balance.
 */
export async function removeMove(adminUid: string, what: 'donation' | 'payout' | 'return', publicId: unknown, pool: pg.Pool = getPool(), proof: Proof = {}): Promise<void> {
  const id = String(publicId ?? '');
  const table = { donation: 'charity_donations', payout: 'charity_payouts', return: 'charity_returns' }[what];
  const gone = () => new CharityError(404, 'This record does not exist any more');
  const asset = (await pool.query<{ asset: string }>(`SELECT asset FROM ${table} WHERE public_id = $1 AND removed_at IS NULL`, [id])).rows[0]?.asset;
  if (!asset) throw gone();
  const decimals = await decimalsOf(pool, asset);
  const prices = await loadSendPrices(pool, adminUid, asset);
  try {
    await inTx(pool, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`itx:${adminUid}`]);
      let fund: string, amount: bigint, was: Words, from: AccountRef, to: AccountRef;
      if (what === 'donation') {
        const d = (await c.query<{ fund: string; uid: string; name: string | null; amount: string }>(
          'SELECT fund_id::text AS fund, uid, name, amount::text FROM charity_donations WHERE public_id = $1 AND removed_at IS NULL FOR UPDATE', [id],
        )).rows[0];
        if (!d) throw gone();
        [fund, amount, was] = [d.fund, BigInt(d.amount), d.name ? { en: d.name } : {}];
        [from, to] = [SYSTEM.charity(asset, fund), userAccount(d.uid, asset)];
      } else {
        // a return belongs to its payout, and both change what is still open of it
        const p = (await c.query<{ pid: string; fund: string; amount: string; purpose: Words }>(
          `SELECT id::text AS pid, fund_id::text AS fund, amount::text, purpose FROM charity_payouts
            WHERE removed_at IS NULL AND ${what === 'payout' ? 'public_id = $1' : 'id = (SELECT payout_id FROM charity_returns WHERE public_id = $1)'} FOR UPDATE`, [id],
        )).rows[0];
        if (!p) throw gone();
        [fund, was] = [p.fund, p.purpose];
        const returns = (await c.query<{ id: string; uid: string; amount: string }>('SELECT public_id AS id, uid, amount::text FROM charity_returns WHERE payout_id = $1 AND removed_at IS NULL', [p.pid])).rows;
        if (what === 'payout') {
          amount = returns.reduce((left, r) => left - BigInt(r.amount), BigInt(p.amount));
          [from, to] = [userAccount(adminUid, asset), SYSTEM.charity(asset, fund)];
          await c.query('UPDATE charity_returns SET removed_at = now() WHERE payout_id = $1 AND removed_at IS NULL', [p.pid]);
          await c.query('DELETE FROM charity_photos WHERE report_id IN (SELECT id FROM charity_reports WHERE payout_id = $1)', [p.pid]);
          await c.query('UPDATE charity_reports SET removed_at = now() WHERE payout_id = $1 AND removed_at IS NULL', [p.pid]);
        } else {
          const back = returns.find((r) => r.id === id);
          if (!back) throw gone();
          amount = BigInt(back.amount);
          [from, to] = [SYSTEM.charity(asset, fund), userAccount(back.uid, asset)];
        }
      }
      if (amount > 0n) {
        const sum = `${human(amount.toString(), decimals)} ${asset}`;
        await guardSend(
          c, adminUid,
          {
            asset, amount, action: `charity-delete:${hash([what, id, String(amount)])}`,
            message: `Delete charity ${what} ${id}. ${what === 'donation' ? `${sum} goes back to the giver` : what === 'payout' ? `${sum} goes from your balance back to the fund` : `${sum} goes back to the account that had returned it`}.`,
          },
          prices, proof,
        );
        await postTransactionInClient(c, {
          idempotencyKey: `charity-undo:${id}`, type: 'charity_undo', createdBy: adminUid, reference: { deleted: id, fund }, legs: [{ account: from, amount: -amount }, { account: to, amount }],
        });
      } else await guardPin(c, adminUid, proof);
      await c.query(`UPDATE ${table} SET removed_at = now() WHERE public_id = $1`, [id]);
      await log(c, adminUid, 'delete', what, id, was, asset, amount);
    });
  } catch (err) {
    if (toLedgerError(err).code === 'insufficient_funds') {
      if (what === 'payout') throw new CharityError(400, 'Your balance is not enough to put this money back into the fund', 'own_balance');
      throw new CharityError(409, 'This money has already been paid out of the fund. Delete the payout first, then this one.', 'paid_out');
    }
    throw err;
  }
}

/* ------------------------------------------------------------------ */
/* reports                                                              */
/* ------------------------------------------------------------------ */

const reportValues = (input: Record<string, unknown>) =>
  [wordsOf(input.text, 1500, 'Report'), countInput(input.families, 1_000_000, 'Families'), countInput(input.people, 10_000_000, 'People')] as const;

export async function editReport(input: Record<string, unknown>, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  const values = reportValues(input);
  await inTx(pool, async (c) => {
    const was = await lockReport(c, input.id);
    await c.query('UPDATE charity_reports SET words = $2, families = $3, people = $4 WHERE id = $1', [idOf(input.id), ...values]);
    await log(c, adminUid, 'edit', 'report', idOf(input.id), was);
  });
}
async function lockReport(c: pg.PoolClient, id: unknown): Promise<Words> {
  const r = await c.query<{ words: Words }>('SELECT words FROM charity_reports WHERE id = $1 AND removed_at IS NULL FOR UPDATE', [idOf(id)]);
  if (!r.rowCount) throw new CharityError(404, 'This report does not exist');
  return r.rows[0].words;
}
export async function addReport(input: Record<string, unknown>, adminUid: string, pool: pg.Pool = getPool()): Promise<string> {
  const r = await pool.query<{ id: string }>(
    `INSERT INTO charity_reports (payout_id, words, families, people, created_by)
     SELECT id, $2, $3, $4, $5 FROM charity_payouts WHERE public_id = $1 AND removed_at IS NULL FOR SHARE RETURNING id::text`,
    [String(input.payout ?? ''), ...reportValues(input), adminUid],
  );
  if (!r.rowCount) throw new CharityError(404, 'This payout does not exist');
  return r.rows[0].id;
}

/** One picture for each call: the request size is limited. */
export async function addPhoto(reportId: unknown, dataUrl: unknown, adminUid: string, pool: pg.Pool = getPool()): Promise<string> {
  const m = /^data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl ?? ''));
  const image = m && Buffer.from(m[1], 'base64');
  const mime = image && photoType(image);
  if (!image || !mime) throw new CharityError(400, 'Pictures must be JPEG, PNG or WebP');
  if (image.length > PHOTO_BYTES) throw new CharityError(400, 'The picture is too large');
  return inTx(pool, async (c) => {
    await lockReport(c, reportId);
    const n = await c.query<{ n: number }>('SELECT count(*)::int AS n FROM charity_photos WHERE report_id = $1', [idOf(reportId)]);
    if (n.rows[0].n >= MAX_PHOTOS) throw new CharityError(400, `Up to ${MAX_PHOTOS} pictures in one report`);
    const id = crypto.randomBytes(12).toString('hex');
    await c.query('INSERT INTO charity_photos (public_id, report_id, image, mime, created_by) VALUES ($1, $2, $3, $4, $5)', [id, idOf(reportId), image, mime, adminUid]);
    return id;
  });
}
export async function removePhoto(photoId: unknown, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  await inTx(pool, async (c) => {
    const r = await c.query('DELETE FROM charity_photos WHERE public_id = $1', [String(photoId ?? '')]);
    if (r.rowCount) await log(c, adminUid, 'delete', 'photo', String(photoId));
  });
}
/** Its pictures are deleted for good: they may show somebody's face. */
export async function removeReport(reportId: unknown, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  await inTx(pool, async (c) => {
    const was = await lockReport(c, reportId);
    await c.query('DELETE FROM charity_photos WHERE report_id = $1', [idOf(reportId)]);
    await c.query('UPDATE charity_reports SET removed_at = now() WHERE id = $1', [idOf(reportId)]);
    await log(c, adminUid, 'delete', 'report', idOf(reportId), was);
  });
}
export async function photoFile(photoId: string, pool: pg.Pool = getPool()): Promise<{ image: Buffer; mime: string } | null> {
  const r = await pool.query<{ image: Buffer; mime: string }>('SELECT image, mime FROM charity_photos WHERE public_id = $1', [photoId]);
  return r.rows[0] ?? null;
}

/* ------------------------------------------------------------------ */
/* what everyone sees                                                   */
/* ------------------------------------------------------------------ */

export interface FundAsset {
  asset: string;
  decimals: number;
  raised: string;
  /** paid out, without what came back */
  paid: string;
  /** in the fund's ledger account now */
  left: string;
}
export interface Fund {
  id: string;
  kind: FundRow['kind'];
  zakat: boolean;
  title: Words;
  about: Words;
  goalUsd: number | null;
  /** what one package costs; null = packages are not shown */
  unitUsd: number | null;
  /** what a package is, also while it has no price yet */
  unit: Words;
  status: FundRow['status'];
  assets: FundAsset[];
  /** values on the day of each donation and payout */
  raisedUsd: number;
  paidUsd: number;
  donations: number;
  donors: number;
  payouts: number;
  families: number;
  people: number;
  /** raised - paid = what the ledger account holds, for every token */
  matches: boolean;
}

/** All funds with their totals; drafts only for admins. */
export async function loadFunds(drafts = false, pool: pg.Pool = getPool()): Promise<Fund[]> {
  // one snapshot, so a donation of this moment cannot make the sums differ
  const { funds, sums, balances, counts, helped } = await inTx(pool, async (c) => {
    await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    return {
      funds: (await c.query<FundRow>(`SELECT ${FUND_COLS} FROM charity_funds WHERE removed_at IS NULL ${drafts ? '' : "AND status <> 'draft'"} ORDER BY status = 'closed', id`)).rows,
      sums: (await c.query<{ fund: string; asset: string; decimals: number; raised: string; paid: string; raised_usd: string; paid_usd: string }>(
        `SELECT x.fund, x.asset, a.decimals, sum(x.raised)::text AS raised, sum(x.paid)::text AS paid, sum(x.raised_usd)::text AS raised_usd, sum(x.paid_usd)::text AS paid_usd FROM (
           SELECT fund_id::text AS fund, asset, sum(amount) AS raised, 0::numeric AS paid, coalesce(sum(usd), 0) AS raised_usd, 0::numeric AS paid_usd FROM charity_donations WHERE removed_at IS NULL GROUP BY 1, 2
           UNION ALL
           SELECT fund_id::text, asset, 0, sum(amount), 0, coalesce(sum(usd), 0) FROM charity_payouts WHERE removed_at IS NULL GROUP BY 1, 2
           UNION ALL
           SELECT p.fund_id::text, r.asset, 0, -sum(r.amount), 0, -coalesce(sum(p.usd * r.amount / p.amount), 0) FROM charity_returns r JOIN charity_payouts p ON p.id = r.payout_id WHERE r.removed_at IS NULL GROUP BY 1, 2
         ) x JOIN assets a ON a.code = x.asset GROUP BY 1, 2, 3 ORDER BY x.asset <> 'USDT', x.asset`,
      )).rows,
      balances: (await c.query<{ sub: string; asset: string; balance: string }>("SELECT sub, asset, balance::text FROM accounts WHERE owner_type = 'system' AND owner_id = 'charity'")).rows,
      counts: (await c.query<{ fund: string; donations: number; donors: number; payouts: number }>(
        `SELECT f.id::text AS fund, (SELECT count(*)::int FROM charity_donations d WHERE d.fund_id = f.id AND d.removed_at IS NULL) AS donations,
                (SELECT count(DISTINCT uid)::int FROM charity_donations d WHERE d.fund_id = f.id AND d.removed_at IS NULL) AS donors,
                (SELECT count(*)::int FROM charity_payouts p WHERE p.fund_id = f.id AND p.removed_at IS NULL) AS payouts FROM charity_funds f`,
      )).rows,
      helped: (await c.query<{ fund: string; families: number; people: number }>(
        `SELECT p.fund_id::text AS fund, coalesce(sum(r.families), 0)::int AS families, coalesce(sum(r.people), 0)::int AS people
           FROM charity_reports r JOIN charity_payouts p ON p.id = r.payout_id WHERE r.removed_at IS NULL GROUP BY 1`,
      )).rows,
    };
  });
  return funds.map((f) => {
    const mine = sums.filter((s) => s.fund === f.id);
    const held = new Map(balances.filter((b) => b.sub === `fund:${f.id}`).map((b) => [b.asset, b.balance]));
    const n = counts.find((x) => x.fund === f.id)!;
    const h = helped.find((x) => x.fund === f.id);
    return {
      id: f.id, kind: f.kind, zakat: f.zakat, title: f.title, about: f.about,
      goalUsd: f.goal_usd === null ? null : Number(f.goal_usd), unitUsd: f.unit_usd === null ? null : Number(f.unit_usd), unit: f.unit, status: f.status,
      assets: mine.map((s) => ({ asset: s.asset, decimals: s.decimals, raised: s.raised, paid: s.paid, left: held.get(s.asset) ?? '0' })),
      raisedUsd: mine.reduce((t, s) => t + Number(s.raised_usd), 0), paidUsd: mine.reduce((t, s) => t + Number(s.paid_usd), 0),
      donations: n.donations, donors: n.donors, payouts: n.payouts, families: h?.families ?? 0, people: h?.people ?? 0,
      matches: mine.every((s) => BigInt(s.raised) - BigInt(s.paid) === BigInt(held.get(s.asset) ?? '0')) && [...held].every(([asset, b]) => b === '0' || mine.some((s) => s.asset === asset)),
    };
  });
}

export interface Report {
  id: string;
  text: Words;
  families: number | null;
  people: number | null;
  photos: string[];
  at: Date;
}
export interface Move {
  /** number in the ledger; also the cursor of the next page */
  tx: string;
  what: 'donation' | 'payout' | 'return';
  id: string;
  fund: string;
  asset: string;
  decimals: number;
  amount: string;
  usd: number | null;
  /** donations: null = anonymous */
  name: string | null;
  purpose: Words | null;
  place: string | null;
  /** return: the payout it belongs to */
  payout: string | null;
  returned: string;
  reports: Report[];
  at: Date;
}

/** Every step of the money, newest first. */
export async function loadMoves(q: { fund?: unknown; what?: unknown; before?: unknown; mine?: string } = {}, pool: pg.Pool = getPool()): Promise<{ moves: Move[]; next: string | null }> {
  const params: unknown[] = [];
  const p = (v: unknown) => `$${params.push(v)}`;
  const before = idOf(q.before);
  const cond = (row: string, fund: string, tx: string) => [
    `${row}.removed_at IS NULL`, `${fund} IN (SELECT id FROM charity_funds WHERE status <> 'draft')`, q.fund ? `${fund} = ${p(idOf(q.fund))}` : '', before !== '0' ? `${tx} < ${p(before)}` : '',
  ].filter(Boolean).join(' AND ');
  const parts: string[] = [];
  if (q.what !== 'out') {
    parts.push(`(SELECT d.ledger_tx_id AS tx, 'donation' AS what, d.public_id AS id, d.fund_id AS fund, d.asset, d.amount, d.usd, d.name, NULL::jsonb AS purpose, NULL::text AS place,
      NULL::text AS payout, 0::numeric AS returned, NULL::bigint AS payout_id, d.created_at AS at
      FROM charity_donations d WHERE ${cond('d', 'd.fund_id', 'd.ledger_tx_id')}${q.mine ? ` AND d.uid = ${p(q.mine)}` : ''} ORDER BY d.ledger_tx_id DESC LIMIT ${PAGE + 1})`);
  }
  if (q.what !== 'in' && !q.mine) {
    parts.push(`(SELECT o.ledger_tx_id, 'payout', o.public_id, o.fund_id, o.asset, o.amount, o.usd, NULL, o.purpose, o.place, NULL,
      (SELECT coalesce(sum(r.amount), 0) FROM charity_returns r WHERE r.payout_id = o.id AND r.removed_at IS NULL), o.id, o.created_at
      FROM charity_payouts o WHERE ${cond('o', 'o.fund_id', 'o.ledger_tx_id')} ORDER BY o.ledger_tx_id DESC LIMIT ${PAGE + 1})`);
    parts.push(`(SELECT r.ledger_tx_id, 'return', r.public_id, o.fund_id, r.asset, r.amount, o.usd * r.amount / o.amount, NULL, o.purpose, o.place, o.public_id, 0, NULL, r.created_at
      FROM charity_returns r JOIN charity_payouts o ON o.id = r.payout_id WHERE ${cond('r', 'o.fund_id', 'r.ledger_tx_id')} ORDER BY r.ledger_tx_id DESC LIMIT ${PAGE + 1})`);
  }
  const r = await pool.query<{
    tx: string; what: Move['what']; id: string; fund: string; asset: string; decimals: number; amount: string; usd: string | null; name: string | null; purpose: Words | null;
    place: string | null; payout: string | null; returned: string; payout_id: string | null; at: Date;
  }>(
    `SELECT x.tx::text, x.what, x.id, x.fund::text, x.asset, a.decimals, x.amount::text, x.usd::text, x.name, x.purpose, x.place, x.payout, x.returned::text, x.payout_id::text, x.at
       FROM (${parts.join(' UNION ALL ')}) x(tx, what, id, fund, asset, amount, usd, name, purpose, place, payout, returned, payout_id, at) JOIN assets a ON a.code = x.asset ORDER BY x.tx DESC LIMIT ${PAGE + 1}`, params,
  );
  const rows = r.rows.slice(0, PAGE);
  const reports = await loadReports(rows.flatMap((x) => (x.payout_id ? [x.payout_id] : [])), pool);
  return {
    moves: rows.map((x) => ({
      tx: x.tx, what: x.what, id: x.id, fund: x.fund, asset: x.asset, decimals: x.decimals, amount: x.amount, usd: x.usd === null ? null : Number(x.usd), name: x.name,
      purpose: x.purpose, place: x.place, payout: x.payout, returned: x.returned,
      reports: (x.payout_id && reports.get(x.payout_id)) || [], at: x.at,
    })),
    next: r.rows.length > PAGE ? rows[rows.length - 1].tx : null,
  };
}

async function loadReports(payoutIds: string[], pool: pg.Pool): Promise<Map<string, Report[]>> {
  const out = new Map<string, Report[]>();
  if (!payoutIds.length) return out;
  const r = await pool.query<Report & { payout_id: string }>(
    `SELECT r.payout_id::text, r.id::text, r.words AS text, r.families, r.people, ARRAY(SELECT f.public_id FROM charity_photos f WHERE f.report_id = r.id ORDER BY f.id) AS photos, r.created_at AS at
       FROM charity_reports r WHERE r.payout_id = ANY($1::bigint[]) AND r.removed_at IS NULL ORDER BY r.id`, [payoutIds],
  );
  for (const { payout_id, ...report } of r.rows) out.set(payout_id, [...(out.get(payout_id) ?? []), report]);
  return out;
}

/* ------------------------------------------------------------------ */
/* admin                                                                */
/* ------------------------------------------------------------------ */

export interface LogEntry {
  id: string;
  /** account number */
  admin: string | null;
  action: 'edit' | 'delete';
  what: 'fund' | 'donation' | 'payout' | 'return' | 'report' | 'photo';
  ref: string;
  was: Words;
  asset: string | null;
  decimals: number | null;
  amount: string | null;
  at: Date;
}
const loadLog = async (pool: pg.Pool): Promise<LogEntry[]> =>
  (await pool.query<LogEntry>(
    `SELECT l.id::text, n.account_no AS admin, l.action, l.what, l.ref, l.was, l.asset, a.decimals, l.amount::text, l.at
       FROM charity_log l LEFT JOIN user_account_numbers n ON n.uid = l.admin_uid LEFT JOIN assets a ON a.code = l.asset ORDER BY l.id DESC LIMIT 200`,
  )).rows;

/** Donations with the giver's account, newest first; `q` = a donation number or an account number. */
export async function adminDonations(input: { q?: unknown; before?: unknown } = {}, pool: pg.Pool = getPool()) {
  const before = idOf(input.before);
  const r = await pool.query<{ n: string; id: string; fund: string; asset: string; decimals: number; amount: string; name: string | null; account: string | null; at: Date }>(
    `SELECT d.id::text AS n, d.public_id AS id, d.fund_id::text AS fund, d.asset, a.decimals, d.amount::text, d.name, n.account_no AS account, d.created_at AS at
       FROM charity_donations d JOIN assets a ON a.code = d.asset LEFT JOIN user_account_numbers n ON n.uid = d.uid
      WHERE d.removed_at IS NULL AND ($1::bigint = 0 OR d.id < $1) AND ($2 = '' OR d.public_id = $2 OR n.account_no = $2) ORDER BY d.id DESC LIMIT ${PAGE + 1}`,
    [before, String(input.q ?? '').trim().replace(/^#/, '').toUpperCase()],
  );
  const rows = r.rows.slice(0, PAGE);
  return { donations: rows, next: r.rows.length > PAGE ? rows[rows.length - 1].n : null };
}

export async function adminCharity(adminUid: string, pool: pg.Pool = getPool()) {
  const [enabled, assets, choices, funds, list, myAccount, history] = await Promise.all([
    charityEnabled(pool),
    charityAssets(pool),
    pool.query<{ code: string; name: string }>(`SELECT a.code, a.name FROM assets a WHERE ${LISTED} AND NOT EXISTS (SELECT 1 FROM charity_assets t WHERE t.asset = a.code) ORDER BY a.code`),
    loadFunds(true, pool),
    pool.query<{ pid: string; id: string; fund: string; asset: string; decimals: number; amount: string; returns: Array<{ id: string; amount: string }>; purpose: Words; place: string; to_uid: string; account_no: string | null; at: Date }>(
      `SELECT o.id::text AS pid, o.public_id AS id, o.fund_id::text AS fund, o.asset, a.decimals, o.amount::text, o.purpose, o.place, o.to_uid, n.account_no, o.created_at AS at,
              (SELECT coalesce(jsonb_agg(jsonb_build_object('id', r.public_id, 'amount', r.amount::text) ORDER BY r.id), '[]') FROM charity_returns r WHERE r.payout_id = o.id AND r.removed_at IS NULL) AS returns
         FROM charity_payouts o JOIN assets a ON a.code = o.asset LEFT JOIN user_account_numbers n ON n.uid = o.to_uid WHERE o.removed_at IS NULL ORDER BY o.id DESC LIMIT 200`,
    ),
    ensureAccountNo(pool, adminUid),
    loadLog(pool),
  ]);
  const reports = await loadReports(list.rows.map((x) => x.pid), pool);
  return {
    enabled, assets, choices: choices.rows, funds, myAccount, log: history,
    payouts: list.rows.map((x) => ({
      id: x.id, fund: x.fund, asset: x.asset, decimals: x.decimals, amount: x.amount, returned: x.returns.reduce((t, b) => t + BigInt(b.amount), 0n).toString(), returns: x.returns, purpose: x.purpose, place: x.place,
      toAccount: x.account_no, mine: x.to_uid === adminUid, reports: reports.get(x.pid) ?? [], at: x.at,
    })),
  };
}

/** A Telegram-only account folded into another one takes its donations and payouts along. */
export async function moveCharity(fromUid: string, toUid: string, pool: pg.Pool = getPool()): Promise<void> {
  await pool.query('UPDATE charity_donations SET uid = $2 WHERE uid = $1', [fromUid, toUid]);
  await pool.query('UPDATE charity_payouts SET to_uid = $2 WHERE to_uid = $1', [fromUid, toUid]);
  await pool.query('UPDATE charity_returns SET uid = $2 WHERE uid = $1', [fromUid, toUid]);
}
