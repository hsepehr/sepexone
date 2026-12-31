/**
 * Charity: people give from their Sepex balance to a fund, an admin pays help out of it, and everyone can follow each step.
 *
 * Each fund's money is in a ledger account of its own that cannot go below zero. The tables and the ledger steps are
 * explained in db/migrations/044_charity.sql. What the public reads never holds a user id: an anonymous giver has no
 * name anywhere, and the account that receives a payout is known to admins only.
 *
 * Switching charity off only stops new donations. The page stays readable and payouts go on, so nobody can hide the money.
 */
import crypto from 'node:crypto';
import type pg from 'pg';
import { assertCanSendOut } from '../kyc/kyc.ts';
import { getPool } from '../ledger/db.ts';
import { postTransactionInClient, SYSTEM, toLedgerError, userAccount } from '../ledger/ledger.ts';
import { human } from '../payments/hotWallet.ts';
import { totalUsd, type UsdPrices } from '../payments/withdrawalRules.ts';
import { parseAmount } from '../payments/withdrawals.ts';
import { photoType } from '../profile/profile.ts';
import { inTx } from '../security/controls.ts';
import { guardSend, loadSendPrices, type Proof } from '../security/guard.ts';
import { ensureAccountNo, resolveRecipient, shownProfile, type UserDirectory } from '../transfers/transfers.ts';

export const FUND_KINDS = ['food', 'education', 'health', 'emergency', 'general'] as const;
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
  title_fa: string;
  title_en: string;
  about_fa: string;
  about_en: string;
  goal_usd: string | null;
  unit_usd: string | null;
  unit_fa: string;
  unit_en: string;
  status: 'draft' | 'open' | 'closed';
  created_at: Date;
}
const FUND_COLS = 'id::text, kind, zakat, title_fa, title_en, about_fa, about_en, goal_usd::text, unit_usd::text, unit_fa, unit_en, status, created_at';

/** Makes a fund (no id) or changes one. What people gave for stays what they gave for: kind and zakat are fixed after the first donation. */
export async function saveFund(input: Record<string, unknown>, adminUid: string, pool: pg.Pool = getPool()): Promise<string> {
  const kind = FUND_KINDS.find((k) => k === input.kind);
  if (!kind) throw new CharityError(400, 'Choose what the fund is for');
  const zakat = input.zakat === true;
  const v = {
    titleFa: textOf(input.titleFa, 80, 'Persian title'), titleEn: textOf(input.titleEn, 80, 'English title'),
    aboutFa: textOf(input.aboutFa, 1500, 'Persian text'), aboutEn: textOf(input.aboutEn, 1500, 'English text'),
    goal: usdInput(input.goalUsd, 'Goal'), unit: usdInput(input.unitUsd, 'Cost of one package'),
    unitFa: textOf(input.unitFa, 80, 'Package in Persian'), unitEn: textOf(input.unitEn, 80, 'Package in English'),
  };
  if (!v.titleFa || !v.titleEn) throw new CharityError(400, 'Write the title in Persian and in English');
  if (v.unit && (!v.unitFa || !v.unitEn)) throw new CharityError(400, 'Write in Persian and in English what the package is');
  const values = [kind, zakat, v.titleFa, v.titleEn, v.aboutFa, v.aboutEn, v.goal, v.unit, v.unitFa, v.unitEn, adminUid];
  if (input.id === undefined || input.id === null || input.id === '') {
    const r = await pool.query<{ id: string }>(
      `INSERT INTO charity_funds (kind, zakat, title_fa, title_en, about_fa, about_en, goal_usd, unit_usd, unit_fa, unit_en, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id::text`, values,
    );
    return r.rows[0].id;
  }
  return inTx(pool, async (c) => {
    const f = await lockFund(c, input.id);
    if ((f.kind !== kind || f.zakat !== zakat) && (await hasDonations(c, f.id))) {
      throw new CharityError(409, 'People already gave to this fund, so its purpose cannot change. Make a new fund.');
    }
    await c.query(
      `UPDATE charity_funds SET kind = $1, zakat = $2, title_fa = $3, title_en = $4, about_fa = $5, about_en = $6, goal_usd = $7, unit_usd = $8,
              unit_fa = $9, unit_en = $10, updated_by = $11, updated_at = now() WHERE id = $12`, [...values, f.id],
    );
    return f.id;
  });
}

/** Donations share-lock the fund, so a change here waits for them and the other way round. */
async function lockFund(c: pg.PoolClient, id: unknown, how: 'UPDATE' | 'SHARE' = 'UPDATE'): Promise<FundRow> {
  const r = await c.query<FundRow>(`SELECT ${FUND_COLS} FROM charity_funds WHERE id = $1 FOR ${how}`, [idOf(id)]);
  if (!r.rowCount) throw new CharityError(404, 'This fund does not exist', 'fund');
  return r.rows[0];
}
const hasDonations = async (c: pg.PoolClient, fundId: string) => Boolean((await c.query('SELECT 1 FROM charity_donations WHERE fund_id = $1 LIMIT 1', [fundId])).rowCount);

export async function setFundStatus(id: unknown, status: unknown, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  if (status !== 'draft' && status !== 'open' && status !== 'closed') throw new CharityError(400, 'Unknown status');
  await inTx(pool, async (c) => {
    const f = await lockFund(c, id);
    if (status === 'draft' && (await hasDonations(c, f.id))) throw new CharityError(409, 'People already gave to this fund, so it stays visible. You can close it.');
    await c.query('UPDATE charity_funds SET status = $2, updated_by = $3, updated_at = now() WHERE id = $1', [f.id, status, adminUid]);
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
        { asset, amount, action: `charity:${hash([requestId, fund.id, asset, String(amount), Boolean(shown)])}`, message: `Donation of ${human(amount.toString(), decimals)} ${asset} to "${fund.title_en}". It cannot be taken back.` },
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
  const r = await pool.query<{ id: string; what: 'given' | 'payout' | 'return'; asset: string; decimals: number; amount: string; titleFa: string; titleEn: string; at: Date }>(
    `SELECT x.id, x.what, x.asset, a.decimals, x.amount, f.title_fa AS "titleFa", f.title_en AS "titleEn", x.at FROM (
       (SELECT public_id AS id, 'given' AS what, asset, amount::text, fund_id, created_at AS at FROM charity_donations WHERE uid = $1 ORDER BY id DESC LIMIT $2)
       UNION ALL
       (SELECT public_id, 'payout', asset, amount::text, fund_id, created_at FROM charity_payouts WHERE to_uid = $1 ORDER BY id DESC LIMIT $2)
       UNION ALL
       (SELECT r.public_id, 'return', r.asset, r.amount::text, p.fund_id, r.created_at FROM charity_returns r JOIN charity_payouts p ON p.id = r.payout_id WHERE r.uid = $1 ORDER BY r.id DESC LIMIT $2)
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
  const purposeFa = textOf(input.purposeFa, 300, 'Purpose');
  const purposeEn = textOf(input.purposeEn, 300, 'Purpose');
  const place = textOf(input.place, 80, 'Place');
  if (!purposeFa && !purposeEn) throw new CharityError(400, 'Write what the money is for');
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
          asset, amount, action: `charity-pay:${hash([requestId, fund.id, asset, String(amount), to.uid, purposeFa, purposeEn, place])}`,
          message: `Payout from the charity fund "${fund.title_en}": ${human(amount.toString(), decimals)} ${asset} to account ${to.accountNo}.`,
        },
        prices, proof,
      );
      const id = newId('CP');
      const tx = await postTransactionInClient(c, {
        idempotencyKey: `charity-payout:${id}`, type: 'charity_payout', createdBy: adminUid, reference: { payout: id, fund: fund.id },
        legs: [{ account: SYSTEM.charity(asset, fund.id), amount: -amount }, { account: userAccount(to.uid, asset), amount }],
      });
      await c.query(
        `INSERT INTO charity_payouts (public_id, request_id, fund_id, admin_uid, to_uid, asset, amount, usd, purpose_fa, purpose_en, place, ledger_tx_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [id, requestId, fund.id, adminUid, to.uid, asset, amount.toString(), usdOf(asset, amount, prices), purposeFa, purposeEn, place, tx],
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
        'SELECT id::text, fund_id::text, to_uid, asset, amount::text FROM charity_payouts WHERE public_id = $1 FOR UPDATE', [String(input.payout)],
      )).rows[0];
      if ((await c.query('SELECT 1 FROM charity_returns WHERE uid = $1 AND request_id = $2', [uid, requestId])).rowCount) return;
      if (p.to_uid !== uid) throw new CharityError(403, 'Only the account that received this payout can give money back');
      const back = (await c.query<{ s: string }>('SELECT coalesce(sum(amount), 0)::text AS s FROM charity_returns WHERE payout_id = $1', [p.id])).rows[0].s;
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
/* reports                                                              */
/* ------------------------------------------------------------------ */

export async function addReport(input: Record<string, unknown>, adminUid: string, pool: pg.Pool = getPool()): Promise<string> {
  const fa = textOf(input.textFa, 1500, 'Report');
  const en = textOf(input.textEn, 1500, 'Report');
  if (!fa && !en) throw new CharityError(400, 'Write what was done with the money');
  const r = await pool.query<{ id: string }>(
    `INSERT INTO charity_reports (payout_id, text_fa, text_en, families, people, created_by)
     SELECT id, $2, $3, $4, $5, $6 FROM charity_payouts WHERE public_id = $1 RETURNING id::text`,
    [String(input.payout ?? ''), fa, en, countInput(input.families, 1_000_000, 'Families'), countInput(input.people, 10_000_000, 'People'), adminUid],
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
    const r = await c.query<{ removed: boolean }>('SELECT removed_at IS NOT NULL AS removed FROM charity_reports WHERE id = $1 FOR UPDATE', [idOf(reportId)]);
    if (!r.rowCount || r.rows[0].removed) throw new CharityError(404, 'This report does not exist');
    const n = await c.query<{ n: number }>('SELECT count(*)::int AS n FROM charity_photos WHERE report_id = $1', [idOf(reportId)]);
    if (n.rows[0].n >= MAX_PHOTOS) throw new CharityError(400, `Up to ${MAX_PHOTOS} pictures in one report`);
    const id = crypto.randomBytes(12).toString('hex');
    await c.query('INSERT INTO charity_photos (public_id, report_id, image, mime, created_by) VALUES ($1, $2, $3, $4, $5)', [id, idOf(reportId), image, mime, adminUid]);
    return id;
  });
}
export async function removePhoto(photoId: unknown, pool: pg.Pool = getPool()): Promise<void> {
  await pool.query('DELETE FROM charity_photos WHERE public_id = $1', [String(photoId ?? '')]);
}
/** Everyone sees that a report was here and why it was taken down. Its pictures are deleted. */
export async function removeReport(reportId: unknown, reason: unknown, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  const why = textOf(reason, 200, 'Reason');
  if (!why) throw new CharityError(400, 'Write why the report is taken down. Everyone will see it.');
  await inTx(pool, async (c) => {
    const r = await c.query('UPDATE charity_reports SET removed_at = now(), removed_by = $2, removed_reason = $3 WHERE id = $1 AND removed_at IS NULL', [idOf(reportId), adminUid, why]);
    if (!r.rowCount) throw new CharityError(404, 'This report does not exist');
    await c.query('DELETE FROM charity_photos WHERE report_id = $1', [idOf(reportId)]);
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
  title: { fa: string; en: string };
  about: { fa: string; en: string };
  goalUsd: number | null;
  unit: { usd: number; fa: string; en: string } | null;
  /** what a package is, also while it has no price yet */
  unitWords: { fa: string; en: string };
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
      funds: (await c.query<FundRow>(`SELECT ${FUND_COLS} FROM charity_funds ${drafts ? '' : "WHERE status <> 'draft'"} ORDER BY status = 'closed', id`)).rows,
      sums: (await c.query<{ fund: string; asset: string; decimals: number; raised: string; paid: string; raised_usd: string; paid_usd: string }>(
        `SELECT x.fund, x.asset, a.decimals, sum(x.raised)::text AS raised, sum(x.paid)::text AS paid, sum(x.raised_usd)::text AS raised_usd, sum(x.paid_usd)::text AS paid_usd FROM (
           SELECT fund_id::text AS fund, asset, sum(amount) AS raised, 0::numeric AS paid, coalesce(sum(usd), 0) AS raised_usd, 0::numeric AS paid_usd FROM charity_donations GROUP BY 1, 2
           UNION ALL
           SELECT fund_id::text, asset, 0, sum(amount), 0, coalesce(sum(usd), 0) FROM charity_payouts GROUP BY 1, 2
           UNION ALL
           SELECT p.fund_id::text, r.asset, 0, -sum(r.amount), 0, -coalesce(sum(p.usd * r.amount / p.amount), 0) FROM charity_returns r JOIN charity_payouts p ON p.id = r.payout_id GROUP BY 1, 2
         ) x JOIN assets a ON a.code = x.asset GROUP BY 1, 2, 3 ORDER BY x.asset <> 'USDT', x.asset`,
      )).rows,
      balances: (await c.query<{ sub: string; asset: string; balance: string }>("SELECT sub, asset, balance::text FROM accounts WHERE owner_type = 'system' AND owner_id = 'charity'")).rows,
      counts: (await c.query<{ fund: string; donations: number; donors: number; payouts: number }>(
        `SELECT f.id::text AS fund, (SELECT count(*)::int FROM charity_donations d WHERE d.fund_id = f.id) AS donations,
                (SELECT count(DISTINCT uid)::int FROM charity_donations d WHERE d.fund_id = f.id) AS donors,
                (SELECT count(*)::int FROM charity_payouts p WHERE p.fund_id = f.id) AS payouts FROM charity_funds f`,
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
      id: f.id, kind: f.kind, zakat: f.zakat, title: { fa: f.title_fa, en: f.title_en }, about: { fa: f.about_fa, en: f.about_en },
      goalUsd: f.goal_usd === null ? null : Number(f.goal_usd), unit: f.unit_usd === null ? null : { usd: Number(f.unit_usd), fa: f.unit_fa, en: f.unit_en }, unitWords: { fa: f.unit_fa, en: f.unit_en }, status: f.status,
      assets: mine.map((s) => ({ asset: s.asset, decimals: s.decimals, raised: s.raised, paid: s.paid, left: held.get(s.asset) ?? '0' })),
      raisedUsd: mine.reduce((t, s) => t + Number(s.raised_usd), 0), paidUsd: mine.reduce((t, s) => t + Number(s.paid_usd), 0),
      donations: n.donations, donors: n.donors, payouts: n.payouts, families: h?.families ?? 0, people: h?.people ?? 0,
      matches: mine.every((s) => BigInt(s.raised) - BigInt(s.paid) === BigInt(held.get(s.asset) ?? '0')) && [...held].every(([asset, b]) => b === '0' || mine.some((s) => s.asset === asset)),
    };
  });
}

export interface Report {
  id: string;
  text: { fa: string; en: string };
  families: number | null;
  people: number | null;
  photos: string[];
  at: Date;
  /** set when it was taken down; the text and pictures are gone then */
  removed: string | null;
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
  purpose: { fa: string; en: string } | null;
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
  const cond = (fund: string, tx: string) => [
    `${fund} IN (SELECT id FROM charity_funds WHERE status <> 'draft')`, q.fund ? `${fund} = ${p(idOf(q.fund))}` : '', before !== '0' ? `${tx} < ${p(before)}` : '',
  ].filter(Boolean).join(' AND ');
  const parts: string[] = [];
  if (q.what !== 'out') {
    parts.push(`(SELECT d.ledger_tx_id AS tx, 'donation' AS what, d.public_id AS id, d.fund_id AS fund, d.asset, d.amount, d.usd, d.name, NULL::text AS fa, NULL::text AS en, NULL::text AS place,
      NULL::text AS payout, 0::numeric AS returned, NULL::bigint AS payout_id, d.created_at AS at
      FROM charity_donations d WHERE ${cond('d.fund_id', 'd.ledger_tx_id')}${q.mine ? ` AND d.uid = ${p(q.mine)}` : ''} ORDER BY d.ledger_tx_id DESC LIMIT ${PAGE + 1})`);
  }
  if (q.what !== 'in' && !q.mine) {
    parts.push(`(SELECT o.ledger_tx_id, 'payout', o.public_id, o.fund_id, o.asset, o.amount, o.usd, NULL, o.purpose_fa, o.purpose_en, o.place, NULL,
      (SELECT coalesce(sum(r.amount), 0) FROM charity_returns r WHERE r.payout_id = o.id), o.id, o.created_at
      FROM charity_payouts o WHERE ${cond('o.fund_id', 'o.ledger_tx_id')} ORDER BY o.ledger_tx_id DESC LIMIT ${PAGE + 1})`);
    parts.push(`(SELECT r.ledger_tx_id, 'return', r.public_id, o.fund_id, r.asset, r.amount, o.usd * r.amount / o.amount, NULL, o.purpose_fa, o.purpose_en, o.place, o.public_id, 0, NULL, r.created_at
      FROM charity_returns r JOIN charity_payouts o ON o.id = r.payout_id WHERE ${cond('o.fund_id', 'r.ledger_tx_id')} ORDER BY r.ledger_tx_id DESC LIMIT ${PAGE + 1})`);
  }
  const r = await pool.query<{
    tx: string; what: Move['what']; id: string; fund: string; asset: string; decimals: number; amount: string; usd: string | null; name: string | null; fa: string | null; en: string | null;
    place: string | null; payout: string | null; returned: string; payout_id: string | null; at: Date;
  }>(
    `SELECT x.tx::text, x.what, x.id, x.fund::text, x.asset, a.decimals, x.amount::text, x.usd::text, x.name, x.fa, x.en, x.place, x.payout, x.returned::text, x.payout_id::text, x.at
       FROM (${parts.join(' UNION ALL ')}) x(tx, what, id, fund, asset, amount, usd, name, fa, en, place, payout, returned, payout_id, at) JOIN assets a ON a.code = x.asset ORDER BY x.tx DESC LIMIT ${PAGE + 1}`, params,
  );
  const rows = r.rows.slice(0, PAGE);
  const reports = await loadReports(rows.flatMap((x) => (x.payout_id ? [x.payout_id] : [])), pool);
  return {
    moves: rows.map((x) => ({
      tx: x.tx, what: x.what, id: x.id, fund: x.fund, asset: x.asset, decimals: x.decimals, amount: x.amount, usd: x.usd === null ? null : Number(x.usd), name: x.name,
      purpose: x.what === 'donation' ? null : { fa: x.fa ?? '', en: x.en ?? '' }, place: x.place, payout: x.payout, returned: x.returned,
      reports: (x.payout_id && reports.get(x.payout_id)) || [], at: x.at,
    })),
    next: r.rows.length > PAGE ? rows[rows.length - 1].tx : null,
  };
}

async function loadReports(payoutIds: string[], pool: pg.Pool): Promise<Map<string, Report[]>> {
  const out = new Map<string, Report[]>();
  if (!payoutIds.length) return out;
  const r = await pool.query<{ payout_id: string; id: string; text_fa: string; text_en: string; families: number | null; people: number | null; removed_reason: string | null; photos: string[]; at: Date }>(
    `SELECT r.payout_id::text, r.id::text, r.text_fa, r.text_en, r.families, r.people, r.removed_reason, r.created_at AS at,
            ARRAY(SELECT f.public_id FROM charity_photos f WHERE f.report_id = r.id ORDER BY f.id) AS photos
       FROM charity_reports r WHERE r.payout_id = ANY($1::bigint[]) ORDER BY r.id`, [payoutIds],
  );
  for (const x of r.rows) {
    const gone = x.removed_reason !== null;
    const report: Report = {
      id: x.id, text: gone ? { fa: '', en: '' } : { fa: x.text_fa, en: x.text_en }, families: gone ? null : x.families, people: gone ? null : x.people,
      photos: gone ? [] : x.photos, at: x.at, removed: x.removed_reason,
    };
    out.set(x.payout_id, [...(out.get(x.payout_id) ?? []), report]);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* admin                                                                */
/* ------------------------------------------------------------------ */

export async function adminCharity(adminUid: string, pool: pg.Pool = getPool()) {
  const [enabled, assets, choices, funds, list, myAccount] = await Promise.all([
    charityEnabled(pool),
    charityAssets(pool),
    pool.query<{ code: string; name: string }>(`SELECT a.code, a.name FROM assets a WHERE ${LISTED} AND NOT EXISTS (SELECT 1 FROM charity_assets t WHERE t.asset = a.code) ORDER BY a.code`),
    loadFunds(true, pool),
    pool.query<{ pid: string; id: string; fund: string; asset: string; decimals: number; amount: string; returned: string; fa: string; en: string; place: string; to_uid: string; account_no: string | null; at: Date }>(
      `SELECT o.id::text AS pid, o.public_id AS id, o.fund_id::text AS fund, o.asset, a.decimals, o.amount::text, o.purpose_fa AS fa, o.purpose_en AS en, o.place, o.to_uid, n.account_no, o.created_at AS at,
              (SELECT coalesce(sum(r.amount), 0)::text FROM charity_returns r WHERE r.payout_id = o.id) AS returned
         FROM charity_payouts o JOIN assets a ON a.code = o.asset LEFT JOIN user_account_numbers n ON n.uid = o.to_uid ORDER BY o.id DESC LIMIT 200`,
    ),
    ensureAccountNo(pool, adminUid),
  ]);
  const reports = await loadReports(list.rows.map((x) => x.pid), pool);
  return {
    enabled, assets, choices: choices.rows, funds, myAccount,
    payouts: list.rows.map((x) => ({
      id: x.id, fund: x.fund, asset: x.asset, decimals: x.decimals, amount: x.amount, returned: x.returned, purpose: { fa: x.fa, en: x.en }, place: x.place,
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
