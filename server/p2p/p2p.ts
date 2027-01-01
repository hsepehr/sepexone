/**
 * P2P trading (like Binance P2P).
 *
 * Fiat never touches the exchange: the buyer pays the seller directly, outside the platform. The exchange
 * only holds the seller's crypto in escrow (a `locked` ledger account) and moves it to the buyer when the
 * seller confirms the payment, or back to the seller when the order is cancelled or an admin refunds it.
 * Every move is one balanced ledger transaction written together with the order's new status, so an order
 * can be released or refunded only once and a sell ad can never offer more than the seller holds.
 * See db/migrations/017_p2p.sql.
 */
import crypto from 'node:crypto';
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { LedgerError, postTransactionInClient, SYSTEM, toLedgerError, userAccount, type Leg } from '../ledger/ledger.ts';
import { formatUnits, parseUnits } from '../../src/lib/units.ts';
import world from '../../src/p2p/countries.json' with { type: 'json' };
import { assertNotBlocked, loadControls, SecurityError } from '../security/controls.ts';
import { canConfirmByCode, guardSale, guardSend, guardSmallRelease, loadSendPrices, type CanConfirm, type Proof } from '../security/guard.ts';
import { miniAppUrl, siteUrl, withLink, withUserLinks, type TextLink } from '../site.ts';

export class P2PError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
const err = (status: number, message: string) => new P2PError(status, message);

type Db = pg.Pool | pg.PoolClient;

/* ------------------------------------------------------------------ */
/* Countries and currencies (CLDR list in src/p2p/countries.json)      */
/* ------------------------------------------------------------------ */

interface CountryInfo {
  code: string;
  name: string;
  nameFa: string;
  flag: string;
  currency: string;
}
interface CurrencyInfo {
  code: string;
  name: string;
  nameFa: string;
  symbol: string;
  decimals: number;
}
const COUNTRIES = new Map<string, CountryInfo>((world.countries as CountryInfo[]).map((c) => [c.code, c]));
const CURRENCIES = new Map<string, CurrencyInfo>((world.currencies as CurrencyInfo[]).map((c) => [c.code, c]));
/** The base fiat everyone can use besides their own country's currency. */
export const BASE_FIAT = 'USD';

export const countryInfo = (code: string) => COUNTRIES.get(code) || null;
export const fiatDecimals = (code: string) => CURRENCIES.get(code)?.decimals ?? 2;

/** Matches the free-text KYC country ("Afghanistan", "af", "افغانستان") to a country code. */
export function matchCountry(text: string | null | undefined): string | null {
  const t = (text || '').trim().toLowerCase();
  if (!t) return null;
  if (/^[a-z]{2}$/.test(t) && COUNTRIES.has(t.toUpperCase())) return t.toUpperCase();
  for (const c of COUNTRIES.values()) if (c.name.toLowerCase() === t || c.nameFa === text?.trim()) return c.code;
  return null;
}

/* ------------------------------------------------------------------ */
/* Amounts                                                              */
/* ------------------------------------------------------------------ */

const PRICE_DECIMALS = 8;
/** Seen within this time counts as online (the app checks in every 20 s while open). */
export const ONLINE_MS = 2 * 60_000;
const E8 = 10n ** 8n;
const pow10 = (n: number) => 10n ** BigInt(n);
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

function parseAmount(v: unknown, decimals: number, field: string): bigint {
  const parsed = parseUnits(String(v ?? ''), decimals);
  if (parsed === null || parsed <= 0n) throw err(400, `Enter a valid ${field}`);
  return parsed;
}

/** Fiat (minor units) the buyer pays for `amount` asset units. Rounded up, so the seller is never short. */
export function fiatFor(amount: bigint, priceE8: bigint, assetDec: number, fiatDec: number): bigint {
  return ceilDiv(amount * priceE8 * pow10(fiatDec), pow10(assetDec) * E8);
}
/** Asset units that `fiat` minor units buy. Rounded down. */
export function amountFor(fiat: bigint, priceE8: bigint, assetDec: number, fiatDec: number): bigint {
  return (fiat * pow10(assetDec) * E8) / (priceE8 * pow10(fiatDec));
}
export const feeFor = (amount: bigint, feeBps: number) => (feeBps > 0 ? ceilDiv(amount * BigInt(feeBps), 10_000n) : 0n);

function text(v: unknown, max: number, field: string, required = false): string | null {
  if (v === undefined || v === null || String(v).trim() === '') {
    if (required) throw err(400, `${field} is required`);
    return null;
  }
  const s = String(v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  if (s.length > max) throw err(400, `${field} is too long (max ${max})`);
  return s;
}

/* ------------------------------------------------------------------ */
/* Settings                                                             */
/* ------------------------------------------------------------------ */

export interface GlobalSettings {
  enabled: boolean;
  kyc_required: boolean;
  advertisers_need_approval: boolean;
  appeal_after_minutes: number;
  max_open_orders: number;
  cancel_limit_per_day: number;
  max_active_ads: number;
  telegram_alerts: boolean;
  floating_prices: boolean;
  updated_by: string;
  updated_at: Date;
}
export interface AssetSetting {
  asset: string;
  decimals: number;
  enabled: boolean;
  min_amount: string;
}
export interface CountrySetting {
  code: string;
  enabled: boolean;
  fee_bps: number;
}

export async function loadSettings(db: Db = getPool()) {
  const [g, a, c] = await Promise.all([
    db.query<GlobalSettings>('SELECT * FROM p2p_settings WHERE id'),
    db.query<AssetSetting>(
      `SELECT p.asset, a.decimals, p.enabled AND a.is_active AS enabled, p.min_amount::text AS min_amount
         FROM p2p_assets p JOIN assets a ON a.code = p.asset ORDER BY p.asset`,
    ),
    db.query<CountrySetting>('SELECT code, enabled, fee_bps FROM p2p_countries ORDER BY code'),
  ]);
  return { global: g.rows[0], assets: a.rows, countries: c.rows };
}

/** Every exchange asset, so an admin can open more of them for P2P later. */
export async function allAssets(db: Db = getPool()) {
  const r = await db.query<{ code: string; name: string; decimals: number; is_active: boolean }>(
    'SELECT code, name, decimals, is_active FROM assets ORDER BY code',
  );
  return r.rows;
}

const GLOBAL_FIELDS: Array<[keyof GlobalSettings, 'bool' | 'int']> = [
  ['enabled', 'bool'],
  ['kyc_required', 'bool'],
  ['advertisers_need_approval', 'bool'],
  ['appeal_after_minutes', 'int'],
  ['max_open_orders', 'int'],
  ['cancel_limit_per_day', 'int'],
  ['max_active_ads', 'int'],
  ['telegram_alerts', 'bool'],
  ['floating_prices', 'bool'],
];

export async function updateGlobal(input: Record<string, unknown>, adminUid: string, pool: pg.Pool = getPool()) {
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const [k, t] of GLOBAL_FIELDS) {
    if (input[k] === undefined) continue;
    const v = t === 'bool' ? input[k] === true : Number(input[k]);
    if (t === 'int' && !Number.isInteger(v)) throw err(400, `${k} must be a whole number`);
    vals.push(v);
    sets.push(`${k} = $${vals.length}`);
  }
  if (!sets.length) return loadSettings(pool);
  vals.push(adminUid);
  await pool
    .query(`UPDATE p2p_settings SET ${sets.join(', ')}, updated_by = $${vals.length}, updated_at = now() WHERE id`, vals)
    .catch((e) => {
      if ((e as { code?: string }).code === '23514') throw err(400, 'A value is out of range');
      throw e;
    });
  return loadSettings(pool);
}

export async function setAsset(asset: string, input: { enabled?: unknown; minAmount?: unknown }, adminUid: string, pool: pg.Pool = getPool()) {
  const a = await pool.query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1', [asset]);
  if (!a.rowCount) throw err(404, 'Unknown asset');
  const min = input.minAmount === undefined ? null : parseUnits(String(input.minAmount), a.rows[0].decimals);
  if (input.minAmount !== undefined && min === null) throw err(400, 'Enter a valid minimum');
  await pool.query(
    `INSERT INTO p2p_assets (asset, enabled, min_amount, updated_by) VALUES ($1, $2, COALESCE($3, 0), $4)
     ON CONFLICT (asset) DO UPDATE SET enabled = COALESCE($5, p2p_assets.enabled),
       min_amount = COALESCE($3, p2p_assets.min_amount), updated_by = $4, updated_at = now()`,
    [asset, input.enabled === true, min?.toString() ?? null, adminUid, input.enabled === undefined ? null : input.enabled === true],
  );
  return loadSettings(pool);
}

export async function setCountry(code: string, input: { enabled?: unknown; feeBps?: unknown }, adminUid: string, pool: pg.Pool = getPool()) {
  if (!COUNTRIES.has(code)) throw err(400, 'Unknown country');
  const fee = input.feeBps === undefined ? null : Number(input.feeBps);
  if (fee !== null && (!Number.isInteger(fee) || fee < 0 || fee > 1000)) throw err(400, 'Fee must be 0 - 1000 basis points (0 - 10 %)');
  await pool.query(
    `INSERT INTO p2p_countries (code, enabled, fee_bps, updated_by) VALUES ($1, COALESCE($2, true), COALESCE($3, 0), $4)
     ON CONFLICT (code) DO UPDATE SET enabled = COALESCE($2, p2p_countries.enabled),
       fee_bps = COALESCE($3, p2p_countries.fee_bps), updated_by = $4, updated_at = now()`,
    [code, input.enabled === undefined ? null : input.enabled === true, fee, adminUid],
  );
  return loadSettings(pool);
}

/* ------------------------------------------------------------------ */
/* Profiles and the trading gate                                       */
/* ------------------------------------------------------------------ */

export interface ProfileRow {
  uid: string;
  nickname: string;
  country: string;
  fiat: string;
  status: 'active' | 'banned';
  ban_reason: string | null;
  advertiser: 'none' | 'requested' | 'approved' | 'rejected';
  merchant: boolean;
  advertiser_note: string | null;
  created_at: Date;
}

async function getProfile(db: Db, uid: string): Promise<ProfileRow | null> {
  const r = await db.query<ProfileRow>('SELECT * FROM p2p_profiles WHERE uid = $1', [uid]);
  return r.rows[0] ?? null;
}

async function getKycLite(db: Db, uid: string) {
  const r = await db.query<{ status: string; full_name: string | null; country: string | null }>(
    'SELECT status, full_name, country FROM user_identity WHERE uid = $1',
    [uid],
  );
  return r.rows[0] ?? { status: 'none', full_name: null, country: null };
}

interface Gate {
  settings: GlobalSettings;
  profile: ProfileRow;
  kycName: string | null;
}

/** Everything that must be true before a user may post ads or trade. */
async function gate(db: Db, uid: string): Promise<Gate> {
  // sequential: `db` may be one transaction client, which runs one query at a time
  const settings = (await db.query<GlobalSettings>('SELECT * FROM p2p_settings WHERE id')).rows[0];
  const profile = await getProfile(db, uid);
  const kyc = await getKycLite(db, uid);
  if (!settings.enabled) throw err(403, 'P2P trading is switched off at the moment');
  if (settings.kyc_required && kyc.status !== 'verified') throw err(403, 'Verify your identity (KYC) before using P2P');
  if (!profile) throw err(409, 'Set up your P2P profile first');
  if (profile.status === 'banned') throw err(403, 'Your P2P account is restricted. Please contact support.');
  const c = await db.query<{ enabled: boolean }>('SELECT enabled FROM p2p_countries WHERE code = $1', [profile.country]);
  if (!c.rows[0]?.enabled) throw err(403, 'P2P is not open in your country yet. You can ask us to add it.');
  return { settings, profile, kycName: kyc.full_name };
}

/** Country hint from the hosting platform's geo header (no external lookup, no cost). */
export function countryFromHeaders(headers: Record<string, unknown>): string | null {
  for (const h of ['x-vercel-ip-country', 'cf-ipcountry', 'x-appengine-country', 'x-country-code']) {
    const v = String(headers[h] || '').toUpperCase();
    if (/^[A-Z]{2}$/.test(v) && COUNTRIES.has(v)) return v;
  }
  return null;
}

/** What the P2P app needs on open: switches, my verification, my profile and a suggested country. */
export async function getMe(uid: string, ipCountry: string | null, pool: pg.Pool = getPool()) {
  const [settings, profile, kyc] = await Promise.all([loadSettings(pool), getProfile(pool, uid), getKycLite(pool, uid)]);
  const kycCountry = matchCountry(kyc.country);
  const country = profile?.country || kycCountry || ipCountry || null;
  const open = settings.countries.find((c) => c.code === country && c.enabled);
  const req = profile
    ? await pool.query<{ country: string; status: string; created_at: Date }>(
        'SELECT country, status, created_at FROM p2p_country_requests WHERE uid = $1 ORDER BY id DESC LIMIT 5',
        [uid],
      )
    : { rows: [] };
  return {
    enabled: settings.global.enabled,
    kycRequired: settings.global.kyc_required,
    advertisersNeedApproval: settings.global.advertisers_need_approval,
    appealAfterMinutes: settings.global.appeal_after_minutes,
    floatingPrices: settings.global.floating_prices,
    kyc: { status: kyc.status, name: kyc.full_name, country: kycCountry },
    suggested: { country, fiat: country ? COUNTRIES.get(country)?.currency || BASE_FIAT : BASE_FIAT },
    countryOpen: Boolean(open),
    profile: profile && {
      nickname: profile.nickname,
      country: profile.country,
      fiat: profile.fiat,
      status: profile.status,
      banReason: profile.ban_reason,
      advertiser: profile.advertiser,
      advertiserNote: profile.advertiser_note,
      merchant: profile.merchant,
      createdAt: profile.created_at,
    },
    countryRequests: req.rows,
    assets: settings.assets.filter((a) => a.enabled).map((a) => ({ code: a.asset, decimals: a.decimals, minAmount: a.min_amount })),
    countries: settings.countries.filter((c) => c.enabled).map((c) => ({ code: c.code, feeBps: c.fee_bps })),
  };
}

export async function setupProfile(uid: string, input: Record<string, unknown>, pool: pg.Pool = getPool()) {
  const existing = await getProfile(pool, uid);
  const fiat = String(input.fiat || '').toUpperCase();
  if (fiat && !CURRENCIES.has(fiat)) throw err(400, 'Unknown currency');
  if (existing) {
    // only the preferred display currency can change; country changes go through an admin
    if (!fiat) return existing;
    await pool.query('UPDATE p2p_profiles SET fiat = $2, updated_by = $1, updated_at = now() WHERE uid = $1', [uid, fiat]);
    return getProfile(pool, uid);
  }
  const s = await loadSettings(pool);
  const kyc = await getKycLite(pool, uid);
  if (s.global.kyc_required && kyc.status !== 'verified') throw err(403, 'Verify your identity (KYC) before using P2P');
  const nickname = String(input.nickname || '').trim();
  if (!/^[A-Za-z0-9_.]{3,20}$/.test(nickname)) throw err(400, 'Nickname: 3-20 letters, digits, "_" or "."');
  // Country = the verified KYC country when it can be read; otherwise the user's choice (admin sees both).
  const country = matchCountry(kyc.country) || String(input.country || '').toUpperCase();
  if (!COUNTRIES.has(country)) throw err(400, 'Choose your country');
  try {
    await pool.query(
      `INSERT INTO p2p_profiles (uid, nickname, country, fiat, updated_by) VALUES ($1, $2, $3, $4, $1)`,
      [uid, nickname, country, fiat || COUNTRIES.get(country)!.currency],
    );
  } catch (e) {
    if ((e as { code?: string }).code === '23505') {
      if (await getProfile(pool, uid)) return getProfile(pool, uid);
      throw err(409, 'This nickname is taken');
    }
    throw e;
  }
  return getProfile(pool, uid);
}

export async function requestAdvertiser(uid: string, pool: pg.Pool = getPool()) {
  await gate(pool, uid);
  const r = await pool.query(
    `UPDATE p2p_profiles SET advertiser = 'requested', updated_by = $1, updated_at = now()
      WHERE uid = $1 AND advertiser IN ('none', 'rejected') RETURNING uid`,
    [uid],
  );
  if (!r.rowCount) throw err(409, 'You already asked, or you are already an advertiser');
}

export async function requestCountry(uid: string, country: string, message: unknown, pool: pg.Pool = getPool()) {
  if (!COUNTRIES.has(country)) throw err(400, 'Unknown country');
  const open = await pool.query('SELECT 1 FROM p2p_countries WHERE code = $1 AND enabled', [country]);
  if (open.rowCount) throw err(409, 'P2P is already open in this country');
  const recent = await pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM p2p_country_requests WHERE uid = $1 AND created_at > now() - interval '1 day'`,
    [uid],
  );
  if (Number(recent.rows[0].n) >= 3) throw err(429, 'You have sent enough requests today');
  try {
    await pool.query('INSERT INTO p2p_country_requests (uid, country, message) VALUES ($1, $2, $3)', [uid, country, text(message, 500, 'Message')]);
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw err(409, 'Your request for this country is already waiting for review');
    throw e;
  }
}

/* ------------------------------------------------------------------ */
/* Payment methods                                                      */
/* ------------------------------------------------------------------ */

const METHOD_KINDS = ['bank', 'mobile_wallet', 'cash', 'remittance', 'other'];
const METHOD_COLS = 'id::text, country, name, kind, account_label, website, color, status';

export async function listMethods(country: string | null, pool: pg.Pool = getPool()) {
  const r = await pool.query(
    `SELECT ${METHOD_COLS} FROM p2p_payment_methods WHERE status = 'approved' AND ($1::text IS NULL OR country = $1) ORDER BY country, name`,
    [country],
  );
  return r.rows;
}

/** A user suggests a provider (e.g. "JazzCash" in PK). It stays unusable until an admin approves it. */
export async function proposeMethod(uid: string, input: Record<string, unknown>, pool: pg.Pool = getPool()) {
  await gate(pool, uid);
  const country = String(input.country || '').toUpperCase();
  if (!COUNTRIES.has(country)) throw err(400, 'Unknown country');
  const name = text(input.name, 40, 'Name', true)!;
  if (name.length < 2) throw err(400, 'Name is too short');
  const kind = METHOD_KINDS.includes(String(input.kind)) ? String(input.kind) : 'other';
  const pending = await pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM p2p_payment_methods WHERE proposed_by = $1 AND status = 'pending'`,
    [uid],
  );
  if (Number(pending.rows[0].n) >= 5) throw err(429, 'You already have 5 suggestions waiting for review');
  try {
    const r = await pool.query(
      `INSERT INTO p2p_payment_methods (country, name, kind, account_label, website, proposed_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${METHOD_COLS}`,
      [country, name, kind, text(input.accountLabel, 40, 'Account label') || 'Account number', text(input.website, 200, 'Website'), uid],
    );
    return r.rows[0];
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw err(409, 'This payment method already exists for that country');
    throw e;
  }
}

export async function myMethods(uid: string, pool: pg.Pool = getPool()) {
  const r = await pool.query(
    `SELECT u.id::text, u.method_id::text AS "methodId", m.name, m.kind, m.color, m.country, m.account_label AS "accountLabel",
            m.status AS "methodStatus", u.account_name AS "accountName", u.account_number AS "accountNumber", u.extra
       FROM p2p_user_methods u JOIN p2p_payment_methods m ON m.id = u.method_id
      WHERE u.uid = $1 AND NOT u.deleted ORDER BY u.id`,
    [uid],
  );
  return r.rows;
}

export async function addMyMethod(uid: string, input: Record<string, unknown>, pool: pg.Pool = getPool()) {
  const g = await gate(pool, uid);
  const m = await pool.query<{ status: string; proposed_by: string | null }>('SELECT status, proposed_by FROM p2p_payment_methods WHERE id = $1', [
    String(input.methodId || '0').replace(/\D/g, '') || '0',
  ]);
  const row = m.rows[0];
  if (!row || !(row.status === 'approved' || (row.status === 'pending' && row.proposed_by === uid))) throw err(400, 'Choose an approved payment method');
  const n = await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM p2p_user_methods WHERE uid = $1 AND NOT deleted', [uid]);
  if (Number(n.rows[0].n) >= 20) throw err(429, 'You can save up to 20 payment accounts');
  // The receiving account must be in the user's own verified name (no third-party payments).
  const name = g.kycName || g.profile.nickname;
  const r = await pool.query<{ id: string }>(
    `INSERT INTO p2p_user_methods (uid, method_id, account_name, account_number, extra) VALUES ($1, $2, $3, $4, $5) RETURNING id::text`,
    [uid, String(input.methodId), name, text(input.accountNumber, 80, 'Account number', true), text(input.extra, 200, 'Details')],
  );
  return r.rows[0];
}

export async function deleteMyMethod(uid: string, id: string, pool: pg.Pool = getPool()) {
  const r = await pool.query('UPDATE p2p_user_methods SET deleted = true WHERE uid = $1 AND id = $2 AND NOT deleted', [uid, id.replace(/\D/g, '') || '0']);
  if (!r.rowCount) throw err(404, 'Payment account not found');
}

/* ------------------------------------------------------------------ */
/* Ads                                                                  */
/* ------------------------------------------------------------------ */

export interface AdRow {
  id: string;
  uid: string;
  side: 'buy' | 'sell';
  asset: string;
  fiat: string;
  country: string;
  price_e8: string;
  total_amount: string;
  remaining: string;
  min_fiat: string;
  max_fiat: string;
  pay_window_min: number;
  method_ids: string[];
  terms: string | null;
  auto_reply: string | null;
  status: 'online' | 'offline' | 'closed';
  fee_bps: number;
  price_kind: 'fixed' | 'floating';
  float_bps: number | null;
  created_at: Date;
  updated_at: Date;
}
const adCols = (t = '') =>
  `${t}id::text AS id, ${t}uid, ${t}side, ${t}asset, ${t}fiat, ${t}country, ${t}price_e8::text AS price_e8, ${t}total_amount::text AS total_amount,
   ${t}remaining::text AS remaining, ${t}min_fiat::text AS min_fiat, ${t}max_fiat::text AS max_fiat, ${t}pay_window_min,
   ${t}method_ids::text[] AS method_ids, ${t}terms, ${t}auto_reply, ${t}status, ${t}fee_bps, ${t}price_kind, ${t}float_bps, ${t}created_at, ${t}updated_at`;
const AD_COLS = adCols();
const PAY_WINDOWS = [15, 30, 45, 60, 120, 180];

async function assetInfo(db: Db, asset: string) {
  const r = await db.query<{ decimals: number; enabled: boolean; min_amount: string }>(
    `SELECT a.decimals, p.enabled AND a.is_active AS enabled, p.min_amount::text AS min_amount
       FROM p2p_assets p JOIN assets a ON a.code = p.asset WHERE p.asset = $1`,
    [asset],
  );
  const row = r.rows[0];
  if (!row?.enabled) throw err(400, `${asset} is not available for P2P`);
  return { decimals: row.decimals, minAmount: BigInt(row.min_amount) };
}

async function validMethodIds(db: Db, uid: string, side: 'buy' | 'sell', raw: unknown): Promise<string[]> {
  const ids = [...new Set((Array.isArray(raw) ? raw : []).map((v) => String(v).replace(/\D/g, '')).filter(Boolean))];
  if (ids.length < 1 || ids.length > 5) throw err(400, 'Choose 1 to 5 payment methods');
  const r =
    side === 'sell'
      ? await db.query<{ id: string }>(
          `SELECT u.id::text FROM p2p_user_methods u JOIN p2p_payment_methods m ON m.id = u.method_id
            WHERE u.uid = $1 AND u.id = ANY($2::bigint[]) AND NOT u.deleted AND m.status = 'approved'`,
          [uid, ids],
        )
      : await db.query<{ id: string }>(`SELECT id::text FROM p2p_payment_methods WHERE id = ANY($1::bigint[]) AND status = 'approved'`, [ids]);
  if (r.rowCount !== ids.length) throw err(400, side === 'sell' ? 'Choose your own approved payment accounts' : 'Choose approved payment methods');
  return ids;
}

const adLockAccount = (uid: string, asset: string, adId: string) => userAccount(uid, asset, 'locked', `p2p_ad:${adId}`);
const orderLockAccount = (uid: string, asset: string, orderId: string) => userAccount(uid, asset, 'locked', `p2p_order:${orderId}`);

async function inTx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e instanceof P2PError || e instanceof SecurityError) throw e;
    const le = e instanceof LedgerError ? e : toLedgerError(e);
    if (le.code === 'insufficient_funds') throw err(400, 'Not enough balance in your exchange account');
    if (le.code === 'duplicate') throw err(409, 'This action was already done');
    throw e instanceof LedgerError ? e : le.code === 'db_error' ? e : le;
  } finally {
    client.release();
  }
}

function parseAdTerms(input: Record<string, unknown>, assetDec: number, fiat: string) {
  const fd = fiatDecimals(fiat);
  const out: { priceE8?: bigint; minFiat?: bigint; maxFiat?: bigint; payWindow?: number; priceKind?: 'fixed' | 'floating'; floatBps?: number } = {};
  if (input.priceKind === 'floating') {
    const pct = Number(input.floatPct);
    if (!Number.isFinite(pct) || pct < 50 || pct > 200) throw err(400, 'Floating price must be between 50% and 200% of the market rate');
    out.priceKind = 'floating';
    out.floatBps = Math.round(pct * 100);
  } else if (input.priceKind === 'fixed' || input.price !== undefined) out.priceKind = 'fixed';
  if (input.price !== undefined && out.priceKind !== 'floating') out.priceE8 = parseAmount(input.price, PRICE_DECIMALS, 'price');
  if (input.minFiat !== undefined) out.minFiat = parseAmount(input.minFiat, fd, 'minimum');
  if (input.maxFiat !== undefined) out.maxFiat = parseAmount(input.maxFiat, fd, 'maximum');
  if (input.payWindow !== undefined) {
    const w = Number(input.payWindow);
    if (!PAY_WINDOWS.includes(w)) throw err(400, 'Payment window must be 15, 30, 45, 60, 120 or 180 minutes');
    out.payWindow = w;
  }
  void assetDec;
  return out;
}

/** For guardSale: read before the transaction (network). */
async function saleCheck(pool: pg.Pool, seller: string, asset: string, canConfirm: CanConfirm) {
  const [refusal, prices] = await Promise.all([canConfirm(seller), loadSendPrices(pool, seller, asset)]);
  return { refusal, prices };
}

export async function createAd(uid: string, input: Record<string, unknown>, pool: pg.Pool = getPool(), canConfirm: CanConfirm = canConfirmByCode(pool)) {
  const sale = input.side === 'sell' ? await saleCheck(pool, uid, String(input.asset || '').toUpperCase(), canConfirm) : null;
  return inTx(pool, async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`p2p-ads:${uid}`]);
    const g = await gate(c, uid);
    if (g.settings.advertisers_need_approval && g.profile.advertiser !== 'approved') throw err(403, 'Apply to become an advertiser first');
    const side = input.side === 'buy' ? 'buy' : input.side === 'sell' ? 'sell' : null;
    if (!side) throw err(400, 'Choose buy or sell');
    const asset = String(input.asset || '').toUpperCase();
    const a = await assetInfo(c, asset);
    const fiat = String(input.fiat || '').toUpperCase();
    const ownFiat = COUNTRIES.get(g.profile.country)?.currency;
    if (fiat !== ownFiat && fiat !== BASE_FIAT) throw err(400, `Ads can be in ${ownFiat} or ${BASE_FIAT}`);
    const t = parseAdTerms({ payWindow: 15, ...input }, a.decimals, fiat);
    if (t.priceKind === 'floating') t.priceE8 = await floatingPrice(c, g.settings, asset, fiat, t.floatBps!);
    if (!t.priceE8 || !t.minFiat || !t.maxFiat) throw err(400, 'Price and order limits are required');
    if (t.minFiat > t.maxFiat) throw err(400, 'Minimum must not be above maximum');
    const total = parseAmount(input.amount, a.decimals, 'amount');
    if (total < a.minAmount) throw err(400, `Amount is below the minimum of ${formatUnits(a.minAmount, a.decimals)} ${asset}`);
    if (amountFor(t.minFiat, t.priceE8, a.decimals, fiatDecimals(fiat)) < a.minAmount)
      throw err(400, `The minimum order is below ${formatUnits(a.minAmount, a.decimals)} ${asset}`);
    const methods = await validMethodIds(c, uid, side, input.methodIds);
    const active = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM p2p_ads WHERE uid = $1 AND status <> 'closed'`, [uid]);
    if (Number(active.rows[0].n) >= g.settings.max_active_ads) throw err(429, `You can have up to ${g.settings.max_active_ads} ads`);
    const fee = await c.query<{ fee_bps: number }>('SELECT fee_bps FROM p2p_countries WHERE code = $1', [g.profile.country]);
    const ad = await c.query<AdRow>(
      `INSERT INTO p2p_ads (uid, side, asset, fiat, country, price_e8, total_amount, remaining, min_fiat, max_fiat, pay_window_min,
                            method_ids, terms, auto_reply, fee_bps, price_kind, float_bps)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9, $10, $11::bigint[], $12, $13, $14, $15, $16) RETURNING ${AD_COLS}`,
      [
        uid,
        side,
        asset,
        fiat,
        g.profile.country,
        t.priceE8.toString(),
        total.toString(),
        t.minFiat.toString(),
        t.maxFiat.toString(),
        t.payWindow,
        methods,
        text(input.terms, 1000, 'Terms'),
        text(input.autoReply, 500, 'Auto reply'),
        fee.rows[0]?.fee_bps ?? 0,
        t.priceKind === 'floating' ? 'floating' : 'fixed',
        t.priceKind === 'floating' ? t.floatBps : null,
      ],
    );
    const row = ad.rows[0];
    if (sale) {
      await guardSale(c, uid, { asset, amount: total }, sale.prices, sale.refusal);
      // Only what the seller really has can be advertised: it is locked now, for this ad.
      await postTransactionInClient(c, {
        idempotencyKey: `p2p:adlock:${row.id}:${crypto.randomUUID()}`,
        type: 'p2p_ad_lock',
        createdBy: uid,
        reference: { ad: row.id },
        legs: [
          { account: userAccount(uid, asset), amount: -total },
          { account: adLockAccount(uid, asset, row.id), amount: total },
        ],
      });
    }
    return row;
  });
}

async function lockOwnAd(c: pg.PoolClient, uid: string, id: string): Promise<AdRow> {
  const r = await c.query<AdRow>(`SELECT ${AD_COLS} FROM p2p_ads WHERE id = $1 FOR UPDATE`, [id.replace(/\D/g, '') || '0']);
  const ad = r.rows[0];
  if (!ad || ad.uid !== uid) throw err(404, 'Ad not found');
  if (ad.status === 'closed') throw err(409, 'This ad is closed');
  return ad;
}

/** Edit price, limits, methods, terms, online/offline, or the amount (sell ads lock/unlock the difference). */
export async function updateAd(uid: string, id: string, input: Record<string, unknown>, pool: pg.Pool = getPool(), canConfirm: CanConfirm = canConfirmByCode(pool)) {
  const own =
    input.amount === undefined
      ? null
      : (await pool.query<{ asset: string }>(`SELECT asset FROM p2p_ads WHERE id = $1 AND uid = $2 AND side = 'sell'`, [id.replace(/\D/g, '') || '0', uid])).rows[0];
  const sale = own ? await saleCheck(pool, uid, own.asset, canConfirm) : null;
  return inTx(pool, async (c) => {
    const ad = await lockOwnAd(c, uid, id);
    const g = await gate(c, uid);
    const a = await assetInfo(c, ad.asset);
    const t = parseAdTerms(input, a.decimals, ad.fiat);
    const priceKind = t.priceKind ?? ad.price_kind;
    const floatBps = priceKind === 'floating' ? t.floatBps ?? ad.float_bps : null;
    if (priceKind === 'floating') t.priceE8 = await floatingPrice(c, g.settings, ad.asset, ad.fiat, floatBps!);
    const minFiat = t.minFiat ?? BigInt(ad.min_fiat);
    const maxFiat = t.maxFiat ?? BigInt(ad.max_fiat);
    if (minFiat > maxFiat) throw err(400, 'Minimum must not be above maximum');
    const methods = input.methodIds === undefined ? null : await validMethodIds(c, uid, ad.side, input.methodIds);
    let status = ad.status;
    if (input.status === 'online' || input.status === 'offline') status = input.status;
    if (status === 'online' && g.settings.advertisers_need_approval && g.profile.advertiser !== 'approved') throw err(403, 'Your advertiser access was removed');

    let remaining = BigInt(ad.remaining);
    let total = BigInt(ad.total_amount);
    if (input.amount !== undefined) {
      const target = parseUnits(String(input.amount), a.decimals);
      if (target === null || target < 0n) throw err(400, 'Enter a valid amount');
      const delta = target - remaining;
      if (delta !== 0n && ad.side === 'sell') {
        if (delta > 0n && sale) await guardSale(c, uid, { asset: ad.asset, amount: target }, sale.prices, sale.refusal);
        await postTransactionInClient(c, {
          idempotencyKey: `p2p:adlock:${ad.id}:${crypto.randomUUID()}`,
          type: delta > 0n ? 'p2p_ad_lock' : 'p2p_ad_unlock',
          createdBy: uid,
          reference: { ad: ad.id },
          legs: [
            { account: userAccount(uid, ad.asset), amount: -delta },
            { account: adLockAccount(uid, ad.asset, ad.id), amount: delta },
          ],
        });
      }
      remaining = target;
      total += delta > 0n ? delta : 0n;
    }
    const r = await c.query<AdRow>(
      `UPDATE p2p_ads SET price_e8 = $2, min_fiat = $3, max_fiat = $4, pay_window_min = $5, method_ids = COALESCE($6::bigint[], method_ids),
              terms = $7, auto_reply = $8, status = $9, remaining = $10, total_amount = $11, price_kind = $12, float_bps = $13, updated_at = now()
        WHERE id = $1 RETURNING ${AD_COLS}`,
      [
        ad.id,
        (t.priceE8 ?? BigInt(ad.price_e8)).toString(),
        minFiat.toString(),
        maxFiat.toString(),
        t.payWindow ?? ad.pay_window_min,
        methods,
        input.terms === undefined ? ad.terms : text(input.terms, 1000, 'Terms'),
        input.autoReply === undefined ? ad.auto_reply : text(input.autoReply, 500, 'Auto reply'),
        status,
        remaining.toString(),
        total.toString(),
        priceKind,
        floatBps,
      ],
    );
    return r.rows[0];
  });
}

/** Closes an ad and returns its unsold locked balance. Open orders keep their own escrow. */
export async function closeAd(uid: string, id: string, pool: pg.Pool = getPool(), actor = uid) {
  return inTx(pool, async (c) => {
    const ad = await lockOwnAd(c, uid, id);
    await closeAdIn(c, ad, actor);
  });
}

async function closeAdIn(c: pg.PoolClient, ad: AdRow, actor: string) {
  const remaining = BigInt(ad.remaining);
  if (ad.side === 'sell' && remaining > 0n) {
    await postTransactionInClient(c, {
      idempotencyKey: `p2p:adclose:${ad.id}`,
      type: 'p2p_ad_unlock',
      createdBy: actor,
      reference: { ad: ad.id, close: true },
      legs: [
        { account: adLockAccount(ad.uid, ad.asset, ad.id), amount: -remaining },
        { account: userAccount(ad.uid, ad.asset), amount: remaining },
      ],
    });
  }
  await c.query(`UPDATE p2p_ads SET status = 'closed', remaining = 0, updated_at = now() WHERE id = $1`, [ad.id]);
}

/* ------------------------------------------------------------------ */
/* Stats (completion rate, release time, feedback)                     */
/* ------------------------------------------------------------------ */

export interface TraderStats {
  trades30d: number;
  completion30d: number | null;
  avgReleaseMin: number | null;
  avgPayMin: number | null;
  positive: number | null;
  feedbackCount: number;
  totalTrades: number;
}

export async function statsFor(uids: string[], db: Db = getPool()): Promise<Map<string, TraderStats>> {
  const out = new Map<string, TraderStats>();
  if (!uids.length) return out;
  const [o, f] = await Promise.all([
    db.query<{ uid: string; done30: string; cancelled30: string; total: string; rel: string | null; pay: string | null }>(
      `WITH mine AS (
         SELECT u.uid, o.* FROM unnest($1::text[]) AS u(uid)
           JOIN p2p_orders o ON o.buyer_uid = u.uid OR o.seller_uid = u.uid)
       SELECT uid,
         count(*) FILTER (WHERE status = 'completed' AND created_at > now() - interval '30 days')::text AS done30,
         count(*) FILTER (WHERE status = 'cancelled' AND created_at > now() - interval '30 days'
                            AND NOT (cancel_reason = 'admin') AND buyer_uid = uid)::text AS cancelled30,
         count(*) FILTER (WHERE status = 'completed')::text AS total,
         (avg(extract(epoch FROM finished_at - paid_at)) FILTER (WHERE status = 'completed' AND seller_uid = uid AND paid_at IS NOT NULL
                            AND created_at > now() - interval '30 days'))::text AS rel,
         (avg(extract(epoch FROM paid_at - created_at)) FILTER (WHERE paid_at IS NOT NULL AND buyer_uid = uid
                            AND created_at > now() - interval '30 days'))::text AS pay
       FROM mine GROUP BY uid`,
      [uids],
    ),
    db.query<{ to_uid: string; pos: string; n: string }>(
      `SELECT to_uid, count(*) FILTER (WHERE positive)::text AS pos, count(*)::text AS n FROM p2p_feedback
        WHERE to_uid = ANY($1::text[]) GROUP BY to_uid`,
      [uids],
    ),
  ]);
  for (const uid of uids)
    out.set(uid, { trades30d: 0, completion30d: null, avgReleaseMin: null, avgPayMin: null, positive: null, feedbackCount: 0, totalTrades: 0 });
  for (const r of o.rows) {
    const s = out.get(r.uid)!;
    const done = Number(r.done30);
    const cancelled = Number(r.cancelled30);
    s.trades30d = done;
    s.completion30d = done + cancelled ? Math.round((done / (done + cancelled)) * 1000) / 10 : null;
    s.totalTrades = Number(r.total);
    s.avgReleaseMin = r.rel === null ? null : Math.max(1, Math.round(Number(r.rel) / 60));
    s.avgPayMin = r.pay === null ? null : Math.max(1, Math.round(Number(r.pay) / 60));
  }
  for (const r of f.rows) {
    const s = out.get(r.to_uid)!;
    s.feedbackCount = Number(r.n);
    s.positive = Number(r.n) ? Math.round((Number(r.pos) / Number(r.n)) * 1000) / 10 : null;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Market (public ad list)                                              */
/* ------------------------------------------------------------------ */

async function methodsById(db: Db, ad: { side: string; method_ids: string[] }[]) {
  const userIds = ad.filter((a) => a.side === 'sell').flatMap((a) => a.method_ids);
  const catIds = ad.filter((a) => a.side === 'buy').flatMap((a) => a.method_ids);
  const [u, m] = await Promise.all([
    userIds.length
      ? db.query<{ id: string; method_id: string; name: string; color: string; deleted: boolean; status: string }>(
          `SELECT u.id::text, m.id::text AS method_id, m.name, m.color, u.deleted, m.status FROM p2p_user_methods u
             JOIN p2p_payment_methods m ON m.id = u.method_id WHERE u.id = ANY($1::bigint[])`,
          [userIds],
        )
      : { rows: [] },
    catIds.length
      ? db.query<{ id: string; name: string; color: string; status: string }>(
          'SELECT id::text, name, color, status FROM p2p_payment_methods WHERE id = ANY($1::bigint[])',
          [catIds],
        )
      : { rows: [] },
  ]);
  const user = new Map(u.rows.filter((r) => !r.deleted && r.status === 'approved').map((r) => [r.id, { id: r.method_id, name: r.name, color: r.color }]));
  const cat = new Map(m.rows.filter((r) => r.status === 'approved').map((r) => [r.id, { id: r.id, name: r.name, color: r.color }]));
  return (a: { side: string; method_ids: string[] }) =>
    a.method_ids.map((id) => (a.side === 'sell' ? user.get(id) : cat.get(id))).filter((x): x is { id: string; name: string; color: string } => Boolean(x));
}

export interface MarketQuery {
  /** What the VIEWER wants to do: 'buy' shows sell ads, 'sell' shows buy ads. */
  side: 'buy' | 'sell';
  asset: string;
  fiat: string;
  methodId?: string | null;
  fiatAmount?: string | null;
  merchantOnly?: boolean;
  page?: number;
}

function adPublic(ad: AdRow, decimals: number) {
  const fee = ad.side === 'sell' ? ad.fee_bps : 0;
  // what a buyer can still get from a sell ad, after the maker fee that also comes out of the lock
  const available = fee ? (BigInt(ad.remaining) * 10_000n) / (10_000n + BigInt(fee)) : BigInt(ad.remaining);
  const fd = fiatDecimals(ad.fiat);
  const maxByAmount = fiatFor(available, BigInt(ad.price_e8), decimals, fd);
  const max = maxByAmount < BigInt(ad.max_fiat) ? (amountFor(maxByAmount, BigInt(ad.price_e8), decimals, fd) > 0n ? maxByAmount : 0n) : BigInt(ad.max_fiat);
  return {
    id: ad.id,
    side: ad.side,
    asset: ad.asset,
    fiat: ad.fiat,
    country: ad.country,
    price: formatUnits(ad.price_e8, PRICE_DECIMALS).replace(/,/g, ''),
    priceKind: ad.price_kind,
    floatPct: ad.float_bps === null ? null : ad.float_bps / 100,
    available: available.toString(),
    decimals,
    fiatDecimals: fd,
    minFiat: ad.min_fiat,
    maxFiat: (max < BigInt(ad.min_fiat) ? 0n : max).toString(),
    payWindow: ad.pay_window_min,
    terms: ad.terms,
    status: ad.status,
  };
}

type OpenAd = { ad: AdRow & { nickname: string; merchant: boolean; last_seen_at: Date }; methods: Array<{ id: string; name: string; color: string }>; decimals: number };

/** Ads anyone may see and trade with right now. Everything public (market list, ad links, Telegram cards) goes through here. */
async function openAds(pool: pg.Pool, where: string[], vals: unknown[], order: string): Promise<OpenAd[]> {
  const r = await pool.query<OpenAd['ad'] & { asset_decimals: number }>(
    `SELECT ${adCols('a.')}, p.nickname, p.merchant, p.last_seen_at, s.decimals AS asset_decimals
       FROM p2p_ads a JOIN p2p_profiles p ON p.uid = a.uid JOIN p2p_countries c ON c.code = a.country
       JOIN p2p_assets pa ON pa.asset = a.asset JOIN assets s ON s.code = a.asset
      WHERE ${[...where, `a.status = 'online'`, 'a.remaining > 0', `p.status = 'active'`, 'c.enabled', 'pa.enabled', 's.is_active'].join(' AND ')}
      ORDER BY ${order} LIMIT 200`,
    vals,
  );
  const methodsOf = await methodsById(pool, r.rows);
  return r.rows
    .map((ad) => ({ ad, methods: methodsOf(ad), decimals: ad.asset_decimals }))
    .filter((x) => x.methods.length && BigInt(adPublic(x.ad, x.decimals).maxFiat) > 0n);
}

async function marketAds(rows: OpenAd[], viewerUid: string | null, pool: pg.Pool) {
  const stats = await statsFor([...new Set(rows.map((x) => x.ad.uid))], pool);
  return rows.map(({ ad, methods, decimals }) => ({
    ...adPublic(ad, decimals),
    mine: ad.uid === viewerUid,
    methods,
    advertiser: {
      nickname: ad.nickname,
      merchant: ad.merchant,
      online: Date.now() - new Date(ad.last_seen_at).getTime() < ONLINE_MS,
      lastSeen: ad.last_seen_at,
      ...stats.get(ad.uid)!,
    },
  }));
}
export type MarketAd = Awaited<ReturnType<typeof marketAds>>[number];

/** One ad by its link, as the market list shows it; null when it is not open to everyone. */
export async function publicAd(id: string, viewerUid: string | null, pool: pg.Pool = getPool()): Promise<MarketAd | null> {
  if (!/^\d{1,18}$/.test(id) || !(await loadSettings(pool)).global.enabled) return null;
  return (await marketAds(await openAds(pool, ['a.id = $1'], [id], 'a.id'), viewerUid, pool))[0] ?? null;
}

/** A user's own ads that are open to everyone, newest first: the ones they can share. */
export async function shareableAds(uid: string, pool: pg.Pool = getPool()): Promise<MarketAd[]> {
  if (!(await loadSettings(pool)).global.enabled) return [];
  return marketAds((await openAds(pool, ['a.uid = $1'], [uid], 'a.id DESC')).slice(0, 20), uid, pool);
}

/** The link of an ad: the Mini App where the bot has one, else the website. */
export const adLink = (id: string) => miniAppUrl(`ad_${id}`) || `${siteUrl()}/p2p#/ad/${id}`;

export async function listMarket(q: MarketQuery, viewerUid: string | null, pool: pg.Pool = getPool()) {
  const adSide = q.side === 'buy' ? 'sell' : 'buy';
  const asset = q.asset.toUpperCase();
  const fiat = q.fiat.toUpperCase();
  await assetInfo(pool, asset); // refuses a token P2P does not have
  void refreshRates(pool).catch((e) => console.error('[p2p] rates', e));
  const page = Math.max(0, Math.min(50, q.page || 0));
  const vals: unknown[] = [asset, fiat, adSide];
  const where = ['a.asset = $1', 'a.fiat = $2', 'a.side = $3'];
  if (q.fiatAmount) {
    const f = parseUnits(q.fiatAmount, fiatDecimals(fiat));
    if (f && f > 0n) {
      vals.push(f.toString());
      where.push(`a.min_fiat <= $${vals.length} AND a.max_fiat >= $${vals.length}`);
    }
  }
  if (q.merchantOnly) where.push('p.merchant');
  const order = adSide === 'sell' ? 'a.price_e8 ASC' : 'a.price_e8 DESC';
  let rows = await openAds(pool, where, vals, `${order}, a.updated_at DESC`);
  if (q.methodId) rows = rows.filter((x) => x.methods.some((m) => m.id === q.methodId));
  return { total: rows.length, ads: await marketAds(rows.slice(page * 20, page * 20 + 20), viewerUid, pool) };
}

export async function myAds(uid: string, pool: pg.Pool = getPool()) {
  const r = await pool.query<AdRow>(`SELECT ${AD_COLS} FROM p2p_ads WHERE uid = $1 AND status <> 'closed' ORDER BY id DESC`, [uid]);
  const dec = await pool.query<{ code: string; decimals: number }>('SELECT code, decimals FROM assets');
  const decOf = new Map(dec.rows.map((d) => [d.code, d.decimals]));
  const methodsOf = await methodsById(pool, r.rows);
  const open = await pool.query<{ ad_id: string; n: string }>(
    `SELECT ad_id::text, count(*)::text AS n FROM p2p_orders
      WHERE maker_uid = $1 AND status IN ('pending_payment', 'paid', 'appeal') GROUP BY ad_id`,
    [uid],
  );
  const openOf = new Map(open.rows.map((o) => [o.ad_id, Number(o.n)]));
  return r.rows.map((ad) => ({
    ...adPublic(ad, decOf.get(ad.asset) ?? 6),
    link: adLink(ad.id),
    remaining: ad.remaining,
    totalAmount: ad.total_amount,
    maxFiatSet: ad.max_fiat,
    methodIds: ad.method_ids,
    methods: methodsOf(ad),
    autoReply: ad.auto_reply,
    feeBps: ad.fee_bps,
    openOrders: openOf.get(ad.id) || 0,
    createdAt: ad.created_at,
  }));
}

/* ------------------------------------------------------------------ */
/* Orders                                                               */
/* ------------------------------------------------------------------ */

export interface OrderRow {
  id: string;
  public_id: string;
  ad_id: string;
  ad_side: 'buy' | 'sell';
  maker_uid: string;
  taker_uid: string;
  buyer_uid: string;
  seller_uid: string;
  asset: string;
  fiat: string;
  country: string;
  price_e8: string;
  amount: string;
  fee: string;
  escrow: string;
  fiat_amount: string;
  pay_methods: Array<{ name: string; color: string; accountLabel: string; accountName: string; accountNumber: string; extra: string | null }>;
  paid_method: string | null;
  status: 'pending_payment' | 'paid' | 'appeal' | 'completed' | 'cancelled';
  cancel_reason: string | null;
  resolution: string | null;
  pay_deadline: Date;
  paid_at: Date | null;
  appeal_at: Date | null;
  appeal_by: string | null;
  appeal_reason: string | null;
  resolved_by: string | null;
  resolve_note: string | null;
  finished_at: Date | null;
  created_at: Date;
  confirm_release: boolean;
}
const ORDER_COLS = `id::text, public_id, ad_id::text, ad_side, maker_uid, taker_uid, buyer_uid, seller_uid, asset, fiat, country,
  price_e8::text, amount::text, fee::text, escrow::text, fiat_amount::text, pay_methods, paid_method, status, cancel_reason,
  resolution, pay_deadline, paid_at, appeal_at, appeal_by, appeal_reason, resolved_by, resolve_note, finished_at, created_at, confirm_release`;
const OPEN = ['pending_payment', 'paid', 'appeal'];

async function sysMessage(c: Db, orderId: string, body: string) {
  await c.query(`INSERT INTO p2p_messages (order_id, sender, body) VALUES ($1, 'system', $2)`, [orderId, body]);
}

export async function createOrder(uid: string, input: Record<string, unknown>, pool: pg.Pool = getPool(), canConfirm: CanConfirm = canConfirmByCode(pool)) {
  await expireDue(pool);
  const adId = String(input.adId || '0').replace(/\D/g, '') || '0';
  const target = (await pool.query<{ uid: string; side: string; asset: string }>('SELECT uid, side, asset FROM p2p_ads WHERE id = $1', [adId])).rows[0];
  const sale = target ? await saleCheck(pool, target.side === 'sell' ? target.uid : uid, target.asset, canConfirm) : null;
  return inTx(pool, async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`p2p-orders:${uid}`]);
    const g = await gate(c, uid);
    const adRes = await c.query<AdRow>(`SELECT ${AD_COLS} FROM p2p_ads WHERE id = $1 FOR UPDATE`, [adId]);
    const ad = adRes.rows[0];
    if (!ad || !sale || ad.status !== 'online') throw err(404, 'This ad is not available any more');
    if (ad.uid === uid) throw err(400, 'You cannot trade with your own ad');
    const maker = await getProfile(c, ad.uid);
    if (!maker || maker.status !== 'active') throw err(404, 'This ad is not available any more');
    const ctry = await c.query('SELECT 1 FROM p2p_countries WHERE code = $1 AND enabled', [ad.country]);
    if (!ctry.rowCount) throw err(404, 'This ad is not available any more');

    const open = await c.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM p2p_orders WHERE taker_uid = $1 AND status = ANY($2::text[])`,
      [uid, OPEN],
    );
    if (Number(open.rows[0].n) >= g.settings.max_open_orders) throw err(429, `You can have up to ${g.settings.max_open_orders} open orders`);
    const cancels = await c.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM p2p_orders WHERE buyer_uid = $1 AND status = 'cancelled'
         AND cancel_reason IN ('buyer', 'timeout') AND finished_at > now() - interval '1 day'`,
      [uid],
    );
    const takerBuys = ad.side === 'sell';
    if (takerBuys && Number(cancels.rows[0].n) >= g.settings.cancel_limit_per_day)
      throw err(429, `You cancelled ${g.settings.cancel_limit_per_day} orders in the last 24 hours. Buying is paused for a day.`);

    const a = await assetInfo(c, ad.asset);
    const fd = fiatDecimals(ad.fiat);
    const price = BigInt(ad.price_e8);
    let amount: bigint;
    if (input.fiatAmount !== undefined && input.fiatAmount !== '') {
      amount = amountFor(parseAmount(input.fiatAmount, fd, 'amount'), price, a.decimals, fd);
    } else {
      amount = parseAmount(input.amount, a.decimals, 'amount');
    }
    if (amount <= 0n) throw err(400, 'Amount is too small');
    const fiatAmount = fiatFor(amount, price, a.decimals, fd);
    if (fiatAmount < BigInt(ad.min_fiat) || fiatAmount > BigInt(ad.max_fiat))
      throw err(400, `Order must be between ${formatUnits(ad.min_fiat, fd)} and ${formatUnits(ad.max_fiat, fd)} ${ad.fiat}`);
    if (amount < a.minAmount) throw err(400, `Minimum order is ${formatUnits(a.minAmount, a.decimals)} ${ad.asset}`);

    const fee = feeFor(amount, ad.fee_bps);
    const escrow = takerBuys ? amount + fee : amount;
    if (fee >= amount) throw err(400, 'Amount is too small');
    if (BigInt(ad.remaining) < escrow) throw err(400, 'The ad does not have enough left for this amount');

    const buyer = takerBuys ? uid : ad.uid;
    const seller = takerBuys ? ad.uid : uid;
    // an account an admin closed must not send its crypto away through a sale either
    if (!takerBuys) await assertNotBlocked(c, seller, err);
    else {
      const s = await loadControls(c, seller); // the buyer is not told why
      if (s.blocked || s.holdUntil) throw err(409, 'This seller cannot sell right now. Choose another ad.');
    }
    await guardSale(c, seller, { asset: ad.asset, amount: escrow }, sale.prices, sale.refusal).catch((e) => {
      throw takerBuys && e instanceof SecurityError ? err(409, 'This seller cannot sell this amount right now. Choose a smaller amount or another ad.') : e;
    });
    // The buyer will see the seller's receiving accounts (always in the seller's verified name).
    let methods;
    if (takerBuys) {
      const m = await c.query(
        `SELECT m.name, m.color, m.account_label AS "accountLabel", u.account_name AS "accountName", u.account_number AS "accountNumber", u.extra
           FROM p2p_user_methods u JOIN p2p_payment_methods m ON m.id = u.method_id
          WHERE u.id = ANY($1::bigint[]) AND NOT u.deleted AND m.status = 'approved' ORDER BY u.id`,
        [ad.method_ids],
      );
      methods = m.rows;
    } else {
      const m = await c.query(
        `SELECT m.name, m.color, m.account_label AS "accountLabel", u.account_name AS "accountName", u.account_number AS "accountNumber", u.extra
           FROM p2p_user_methods u JOIN p2p_payment_methods m ON m.id = u.method_id
          WHERE u.uid = $1 AND NOT u.deleted AND m.status = 'approved' AND m.id = ANY($2::bigint[]) ORDER BY u.id`,
        [uid, ad.method_ids],
      );
      methods = m.rows;
    }
    if (!methods.length) throw err(400, takerBuys ? 'The seller has no payment account for this ad' : 'Add one of this ad’s payment methods to your profile first');

    const publicId = String(crypto.randomInt(1, 10 ** 6)).padStart(6, '0') + String(crypto.randomInt(0, 10 ** 6)).padStart(6, '0');
    const ins = await c.query<OrderRow>(
      `INSERT INTO p2p_orders (public_id, ad_id, ad_side, maker_uid, taker_uid, buyer_uid, seller_uid, asset, fiat, country, price_e8,
                               amount, fee, escrow, fiat_amount, pay_methods, confirm_release, pay_deadline)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, now() + make_interval(mins => $18))
       RETURNING ${ORDER_COLS}`,
      [
        publicId,
        ad.id,
        ad.side,
        ad.uid,
        uid,
        buyer,
        seller,
        ad.asset,
        ad.fiat,
        ad.country,
        ad.price_e8,
        amount.toString(),
        fee.toString(),
        escrow.toString(),
        fiatAmount.toString(),
        JSON.stringify(methods),
        !sale.refusal,
        ad.pay_window_min,
      ],
    );
    const order = ins.rows[0];
    const legs: Leg[] = takerBuys
      ? [
          { account: adLockAccount(seller, ad.asset, ad.id), amount: -escrow },
          { account: orderLockAccount(seller, ad.asset, order.id), amount: escrow },
        ]
      : [
          { account: userAccount(seller, ad.asset), amount: -escrow },
          { account: orderLockAccount(seller, ad.asset, order.id), amount: escrow },
        ];
    await postTransactionInClient(c, {
      idempotencyKey: `p2p:escrow:${order.id}`,
      type: 'p2p_escrow',
      createdBy: uid,
      reference: { order: publicId, ad: ad.id },
      legs,
    });
    await c.query('UPDATE p2p_ads SET remaining = remaining - $2, updated_at = now() WHERE id = $1', [ad.id, escrow.toString()]);
    await sysMessage(c, order.id, `escrow_locked:${formatUnits(escrow, a.decimals)} ${ad.asset}`);
    await alertIn(c, order, [takerBuys ? 'seller' : 'buyer'], 'order_new', { window: String(ad.pay_window_min) });
    if (ad.auto_reply) await c.query(`INSERT INTO p2p_messages (order_id, sender, uid, body) VALUES ($1, $2, $3, $4)`, [order.id, takerBuys ? 'seller' : 'buyer', ad.uid, ad.auto_reply]);
    return order;
  });
}

async function lockOrder(c: pg.PoolClient, publicId: string): Promise<OrderRow> {
  const r = await c.query<OrderRow>(`SELECT ${ORDER_COLS} FROM p2p_orders WHERE public_id = $1 FOR UPDATE`, [String(publicId).replace(/\D/g, '')]);
  if (!r.rowCount) throw err(404, 'Order not found');
  return r.rows[0];
}

/** Escrow back to the seller: to the ad (if a sell ad is still open) or to the seller's balance. */
async function refundIn(c: pg.PoolClient, o: OrderRow, actor: string, reason: 'buyer' | 'timeout' | 'admin', note?: string | null) {
  const escrow = BigInt(o.escrow);
  const ad = (await c.query<{ status: string }>('SELECT status FROM p2p_ads WHERE id = $1 FOR UPDATE', [o.ad_id])).rows[0];
  const backToAd = o.ad_side === 'sell' && ad.status !== 'closed';
  await postTransactionInClient(c, {
    idempotencyKey: `p2p:refund:${o.id}`,
    type: 'p2p_refund',
    createdBy: actor,
    reference: { order: o.public_id, reason },
    legs: [
      { account: orderLockAccount(o.seller_uid, o.asset, o.id), amount: -escrow },
      { account: backToAd ? adLockAccount(o.seller_uid, o.asset, o.ad_id) : userAccount(o.seller_uid, o.asset), amount: escrow },
    ],
  });
  if (o.ad_side === 'buy' || backToAd) {
    // a buy ad wants the amount again; a sell ad gets its locked amount back
    if (ad.status !== 'closed') await c.query('UPDATE p2p_ads SET remaining = remaining + $2, updated_at = now() WHERE id = $1', [o.ad_id, (o.ad_side === 'buy' ? BigInt(o.amount) : escrow).toString()]);
  }
  await c.query(
    `UPDATE p2p_orders SET status = 'cancelled', cancel_reason = $2, resolution = CASE WHEN status = 'appeal' THEN 'refunded' ELSE resolution END,
            resolved_by = CASE WHEN $2 = 'admin' THEN $3 ELSE resolved_by END, resolve_note = COALESCE($4, resolve_note), finished_at = now()
      WHERE id = $1`,
    [o.id, reason, actor, note ?? null],
  );
  await sysMessage(c, o.id, `cancelled:${reason}`);
  if (reason === 'buyer') await alertIn(c, o, ['seller'], 'cancelled', { reason });
  else if (reason === 'timeout') await alertIn(c, o, ['buyer', 'seller'], 'cancelled', { reason });
  else await alertIn(c, o, ['buyer', 'seller'], 'resolved', { decision: 'refund' });
}

async function releaseIn(c: pg.PoolClient, o: OrderRow, actor: string, byAdmin: boolean, note?: string | null) {
  const escrow = BigInt(o.escrow);
  const fee = BigInt(o.fee);
  const toBuyer = o.ad_side === 'buy' ? BigInt(o.amount) - fee : BigInt(o.amount); // the maker pays the fee
  const legs: Leg[] = [
    { account: orderLockAccount(o.seller_uid, o.asset, o.id), amount: -escrow },
    { account: userAccount(o.buyer_uid, o.asset), amount: toBuyer },
  ];
  if (escrow - toBuyer > 0n) legs.push({ account: SYSTEM.fees(o.asset), amount: escrow - toBuyer });
  await postTransactionInClient(c, {
    idempotencyKey: `p2p:release:${o.id}`,
    type: 'p2p_release',
    createdBy: actor,
    reference: { order: o.public_id, admin: byAdmin },
    legs,
  });
  await c.query(
    `UPDATE p2p_orders SET status = 'completed', resolution = CASE WHEN status = 'appeal' THEN 'released' ELSE resolution END,
            resolved_by = CASE WHEN $2 THEN $3 ELSE resolved_by END, resolve_note = COALESCE($4, resolve_note), finished_at = now()
      WHERE id = $1`,
    [o.id, byAdmin, actor, note ?? null],
  );
  await sysMessage(c, o.id, byAdmin ? 'released:admin' : 'released');
  if (byAdmin) await alertIn(c, o, ['buyer', 'seller'], 'resolved', { decision: 'release' });
  else await alertIn(c, o, ['buyer'], 'released');
}

export async function markPaid(uid: string, publicId: string, input: Record<string, unknown>, pool: pg.Pool = getPool()) {
  return inTx(pool, async (c) => {
    const o = await lockOrder(c, publicId);
    if (o.buyer_uid !== uid) throw err(403, 'Only the buyer can do this');
    if (o.status !== 'pending_payment') throw err(409, 'This order is not waiting for payment');
    if (new Date(o.pay_deadline).getTime() < Date.now()) {
      await refundIn(c, o, 'system', 'timeout');
      return { expired: true };
    }
    const method = text(input.method, 40, 'Payment method') || o.pay_methods[0]?.name || null;
    if (method && !o.pay_methods.some((m) => m.name === method)) throw err(400, 'Choose one of the seller’s payment methods');
    await c.query(`UPDATE p2p_orders SET status = 'paid', paid_at = now(), paid_method = $2 WHERE id = $1`, [o.id, method]);
    await sysMessage(c, o.id, `paid:${method || ''}`);
    await alertIn(c, o, ['seller'], 'paid', { method: method || '' });
    return { expired: false };
  });
}

export async function cancelOrder(uid: string, publicId: string, pool: pg.Pool = getPool()) {
  return inTx(pool, async (c) => {
    const o = await lockOrder(c, publicId);
    if (o.buyer_uid !== uid) throw err(403, 'Only the buyer can cancel. Sellers can open an appeal instead.');
    if (o.status !== 'pending_payment' && o.status !== 'paid') throw err(409, 'This order cannot be cancelled now');
    await refundIn(c, o, uid, 'buyer');
  });
}

export async function releaseOrder(uid: string, publicId: string, input: Record<string, unknown>, pool: pg.Pool = getPool(), proof: Proof = {}) {
  if (input.confirm !== true) throw err(400, 'Confirm that you received the payment in your own account');
  const sold = (await pool.query<{ asset: string }>('SELECT asset FROM p2p_orders WHERE public_id = $1 AND seller_uid = $2', [String(publicId).replace(/\D/g, ''), uid])).rows[0];
  const prices = await loadSendPrices(pool, uid, sold?.asset ?? '');
  return inTx(pool, async (c) => {
    const o = await lockOrder(c, publicId);
    if (o.seller_uid !== uid) throw err(403, 'Only the seller can release');
    if (!OPEN.includes(o.status)) throw err(409, 'This order is already finished');
    await assertNotBlocked(c, uid, (status, msg) => err(status, `${msg} Support decides this order: open an appeal.`));
    if (o.confirm_release) {
      const buyer = (await getProfile(c, o.buyer_uid))?.nickname ?? '';
      const { decimals } = (await c.query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1', [o.asset])).rows[0];
      const sum = `${formatUnits(BigInt(o.amount), decimals)} ${o.asset}`;
      await guardSend(
        c,
        uid,
        {
          asset: o.asset,
          amount: BigInt(o.escrow),
          action: `p2p:${o.public_id}`,
          message: `Release of ${sum} to ${buyer}, P2P order ${o.public_id}`,
        },
        prices,
        proof,
      );
    } else await guardSmallRelease(c, uid, o.asset, prices, proof);
    await releaseIn(c, o, uid, false);
  });
}

export async function appealOrder(uid: string, publicId: string, reason: unknown, pool: pg.Pool = getPool()) {
  const why = text(reason, 500, 'Reason', true);
  return inTx(pool, async (c) => {
    const o = await lockOrder(c, publicId);
    if (o.buyer_uid !== uid && o.seller_uid !== uid) throw err(404, 'Order not found');
    if (o.status !== 'paid') throw err(409, o.status === 'appeal' ? 'An appeal is already open' : 'You can appeal after the buyer marks the order as paid');
    const s = (await c.query<{ appeal_after_minutes: number }>('SELECT appeal_after_minutes FROM p2p_settings WHERE id')).rows[0];
    const opensAt = new Date(o.paid_at!).getTime() + s.appeal_after_minutes * 60_000;
    if (Date.now() < opensAt) throw err(409, `You can appeal ${s.appeal_after_minutes} minutes after payment`);
    await c.query(`UPDATE p2p_orders SET status = 'appeal', appeal_at = now(), appeal_by = $2, appeal_reason = $3 WHERE id = $1`, [o.id, uid, why]);
    await sysMessage(c, o.id, `appeal:${o.buyer_uid === uid ? 'buyer' : 'seller'}`);
    await alertIn(c, o, [o.buyer_uid === uid ? 'seller' : 'buyer'], 'appeal');
    return o.public_id;
  }).then((id) => {
    void alertAdminChat(`⚠️ New P2P appeal on order #${id}: ${why}`);
  });
}

/** Admin decision on an appeal (or any open order): release to the buyer or refund to the seller. */
export async function adminResolve(adminUid: string, publicId: string, decision: unknown, note: unknown, pool: pg.Pool = getPool()) {
  const n = text(note, 500, 'Note', true);
  return inTx(pool, async (c) => {
    const o = await lockOrder(c, publicId);
    if (!OPEN.includes(o.status)) throw err(409, 'This order is already finished');
    if (decision === 'release') await releaseIn(c, o, adminUid, true, n);
    else if (decision === 'refund') await refundIn(c, o, adminUid, 'admin', n);
    else throw err(400, 'Decision must be release or refund');
  });
}

/** Cancels orders whose payment time ran out. Cheap: runs at most every 20 s per server instance. */
let lastSweep = 0;
export async function expireDue(pool: pg.Pool = getPool(), force = false): Promise<number> {
  if (!force && Date.now() - lastSweep < 20_000) return 0;
  lastSweep = Date.now();
  const due = await pool.query<{ public_id: string }>(
    `SELECT public_id FROM p2p_orders WHERE status = 'pending_payment' AND pay_deadline < now() ORDER BY pay_deadline LIMIT 50`,
  );
  let n = 0;
  for (const { public_id } of due.rows) {
    await inTx(pool, async (c) => {
      const o = await lockOrder(c, public_id);
      if (o.status === 'pending_payment' && new Date(o.pay_deadline).getTime() < Date.now()) {
        await refundIn(c, o, 'system', 'timeout');
        n++;
      }
    }).catch((e) => console.error('[p2p] expire failed', public_id, e));
  }
  return n;
}

/* ------------------------------------------------------------------ */
/* Order views, chat and feedback                                      */
/* ------------------------------------------------------------------ */

async function nicknames(db: Db, uids: string[]) {
  const r = await db.query<{ uid: string; nickname: string; merchant: boolean; last_seen_at: Date; created_at: Date }>(
    'SELECT uid, nickname, merchant, last_seen_at, created_at FROM p2p_profiles WHERE uid = ANY($1::text[])',
    [uids],
  );
  return new Map(r.rows.map((p) => [p.uid, p]));
}

function orderView(o: OrderRow, me: string | null, decimals: number, names: Map<string, { nickname: string; merchant: boolean; last_seen_at: Date }>) {
  const role = me === o.buyer_uid ? 'buyer' : me === o.seller_uid ? 'seller' : 'admin';
  const other = role === 'buyer' ? o.seller_uid : o.buyer_uid;
  const showAccounts = role !== 'seller' && (o.status === 'pending_payment' || o.status === 'paid' || o.status === 'appeal' || role === 'admin');
  return {
    id: o.public_id,
    role,
    side: role === 'admin' ? null : role === 'buyer' ? 'buy' : 'sell',
    adSide: o.ad_side,
    asset: o.asset,
    decimals,
    fiat: o.fiat,
    fiatDecimals: fiatDecimals(o.fiat),
    price: formatUnits(o.price_e8, PRICE_DECIMALS).replace(/,/g, ''),
    amount: o.amount,
    fee: o.fee,
    escrow: o.escrow,
    receive: o.ad_side === 'buy' ? (BigInt(o.amount) - BigInt(o.fee)).toString() : o.amount,
    fiatAmount: o.fiat_amount,
    payMethods: showAccounts ? o.pay_methods : o.pay_methods.map((m) => ({ name: m.name, color: m.color })),
    paidMethod: o.paid_method,
    status: o.status,
    cancelReason: o.cancel_reason,
    resolution: o.resolution,
    payDeadline: o.pay_deadline,
    paidAt: o.paid_at,
    appealAt: o.appeal_at,
    appealBy: o.appeal_by ? (o.appeal_by === o.buyer_uid ? 'buyer' : 'seller') : null,
    appealReason: o.appeal_reason,
    resolveNote: o.resolve_note,
    finishedAt: o.finished_at,
    createdAt: o.created_at,
    counterparty: role === 'admin' ? null : { nickname: names.get(other)?.nickname || '—', merchant: Boolean(names.get(other)?.merchant), online: names.get(other) ? Date.now() - new Date(names.get(other)!.last_seen_at).getTime() < ONLINE_MS : false, lastSeen: names.get(other)?.last_seen_at ?? null },
    buyer: names.get(o.buyer_uid)?.nickname || '—',
    seller: names.get(o.seller_uid)?.nickname || '—',
  };
}

export async function myOrders(uid: string, filter: string, pool: pg.Pool = getPool()) {
  await expireDue(pool);
  const statuses = filter === 'open' ? OPEN : filter === 'done' ? ['completed', 'cancelled'] : [...OPEN, 'completed', 'cancelled'];
  const r = await pool.query<OrderRow>(
    `SELECT ${ORDER_COLS} FROM p2p_orders WHERE (buyer_uid = $1 OR seller_uid = $1) AND status = ANY($2::text[]) ORDER BY id DESC LIMIT 100`,
    [uid, statuses],
  );
  const names = await nicknames(pool, [...new Set(r.rows.flatMap((o) => [o.buyer_uid, o.seller_uid]))]);
  const dec = await decimalsMap(pool);
  return r.rows.map((o) => orderView(o, uid, dec.get(o.asset) ?? 6, names));
}

async function decimalsMap(db: Db) {
  const r = await db.query<{ code: string; decimals: number }>('SELECT code, decimals FROM assets');
  return new Map(r.rows.map((d) => [d.code, d.decimals]));
}

async function loadOrderFor(pool: pg.Pool, uid: string | null, publicId: string) {
  const r = await pool.query<OrderRow>(`SELECT ${ORDER_COLS} FROM p2p_orders WHERE public_id = $1`, [String(publicId).replace(/\D/g, '')]);
  const o = r.rows[0];
  if (!o || (uid !== null && o.buyer_uid !== uid && o.seller_uid !== uid)) throw err(404, 'Order not found');
  return o;
}

export async function getOrder(uid: string | null, publicId: string, pool: pg.Pool = getPool()) {
  await expireDue(pool);
  const o = await loadOrderFor(pool, uid, publicId);
  if (uid) await readAlerts(uid, o.public_id, pool);
  const names = await nicknames(pool, [o.buyer_uid, o.seller_uid]);
  const dec = await decimalsMap(pool);
  const s = (await pool.query<{ appeal_after_minutes: number }>('SELECT appeal_after_minutes FROM p2p_settings WHERE id')).rows[0];
  const view = orderView(o, uid, dec.get(o.asset) ?? 6, names);
  // the seller sees the buyer's verified name, to check the payment came from the buyer's own account
  const kyc = await pool.query<{ uid: string; full_name: string | null; status: string }>('SELECT uid, full_name, status FROM user_identity WHERE uid = ANY($1::text[])', [
    [o.buyer_uid, o.seller_uid],
  ]);
  const nameOf = new Map(kyc.rows.map((k) => [k.uid, k.status === 'verified' || k.status === 'expired' ? k.full_name : null]));
  const feedback = await pool.query<{ from_uid: string; positive: boolean; comment: string | null }>('SELECT from_uid, positive, comment FROM p2p_feedback WHERE order_id = $1', [o.id]);
  return {
    ...view,
    buyerVerifiedName: view.role === 'seller' || view.role === 'admin' ? nameOf.get(o.buyer_uid) ?? null : undefined,
    sellerVerifiedName: view.role === 'admin' ? nameOf.get(o.seller_uid) ?? null : undefined,
    appealOpensAt: o.paid_at ? new Date(new Date(o.paid_at).getTime() + s.appeal_after_minutes * 60_000) : null,
    myFeedback: uid ? feedback.rows.find((f) => f.from_uid === uid) ?? null : null,
    feedback: uid === null ? feedback.rows.map((f) => ({ from: f.from_uid === o.buyer_uid ? 'buyer' : 'seller', positive: f.positive, comment: f.comment })) : undefined,
  };
}

export async function listMessages(uid: string | null, publicId: string, afterId: string, pool: pg.Pool = getPool()) {
  const o = await loadOrderFor(pool, uid, publicId);
  if (uid) await readAlerts(uid, o.public_id, pool);
  const r = await pool.query<{ id: string; sender: string; body: string | null; has_image: boolean; created_at: Date }>(
    `SELECT id::text, sender, body, image IS NOT NULL AS has_image, created_at FROM p2p_messages
      WHERE order_id = $1 AND id > $2 ORDER BY id LIMIT 200`,
    [o.id, afterId.replace(/\D/g, '') || '0'],
  );
  return r.rows.map((m) => ({ id: m.id, sender: m.sender, body: m.body, image: m.has_image, createdAt: m.created_at }));
}

const IMAGE_TYPES: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

export async function sendMessage(uid: string, publicId: string, input: Record<string, unknown>, asAdmin = false, pool: pg.Pool = getPool()) {
  const o = await loadOrderFor(pool, asAdmin ? null : uid, publicId);
  if (!asAdmin && o.finished_at && Date.now() - new Date(o.finished_at).getTime() > 3 * 86_400_000) throw err(409, 'This chat is closed');
  const body = text(input.body, 1000, 'Message');
  let image: Buffer | null = null;
  let mime: string | null = null;
  if (input.image) {
    const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(input.image));
    if (!m || !IMAGE_TYPES[m[1]]) throw err(400, 'Images must be JPEG, PNG or WebP');
    image = Buffer.from(m[2], 'base64');
    mime = m[1];
    if (image.length > 450_000) throw err(400, 'Image is too large (max 450 KB)');
    const imgs = await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM p2p_messages WHERE order_id = $1 AND uid = $2 AND image IS NOT NULL', [o.id, uid]);
    if (Number(imgs.rows[0].n) >= 10) throw err(429, 'Up to 10 images per order');
  }
  if (!body && !image) throw err(400, 'Write a message');
  const recent = await pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM p2p_messages WHERE order_id = $1 AND uid = $2 AND created_at > now() - interval '1 minute'`,
    [o.id, uid],
  );
  if (Number(recent.rows[0].n) >= 20) throw err(429, 'Slow down a little');
  const sender = asAdmin ? 'admin' : o.buyer_uid === uid ? 'buyer' : 'seller';
  const r = await pool.query<{ id: string }>(
    'INSERT INTO p2p_messages (order_id, sender, uid, body, image, image_mime) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id::text',
    [o.id, sender, uid, body, image, mime],
  );
  const to: Array<'buyer' | 'seller'> = sender === 'admin' ? ['buyer', 'seller'] : [sender === 'buyer' ? 'seller' : 'buyer'];
  await alertIn(pool, o, to, 'message', { text: (body || '').slice(0, 120), image: image ? '1' : '', ...(sender === 'admin' ? { from: 'Support' } : {}) });
  return { id: r.rows[0].id };
}

export async function getImage(uid: string | null, publicId: string, messageId: string, pool: pg.Pool = getPool()) {
  const o = await loadOrderFor(pool, uid, publicId);
  const r = await pool.query<{ image: Buffer; image_mime: string }>('SELECT image, image_mime FROM p2p_messages WHERE order_id = $1 AND id = $2 AND image IS NOT NULL', [
    o.id,
    messageId.replace(/\D/g, '') || '0',
  ]);
  if (!r.rowCount) throw err(404, 'Image not found');
  return { data: r.rows[0].image, mime: r.rows[0].image_mime };
}

export async function leaveFeedback(uid: string, publicId: string, input: Record<string, unknown>, pool: pg.Pool = getPool()) {
  const o = await loadOrderFor(pool, uid, publicId);
  if (o.status !== 'completed') throw err(409, 'You can rate only completed orders');
  try {
    await pool.query('INSERT INTO p2p_feedback (order_id, from_uid, to_uid, positive, comment) VALUES ($1, $2, $3, $4, $5)', [
      o.id,
      uid,
      o.buyer_uid === uid ? o.seller_uid : o.buyer_uid,
      input.positive === true,
      text(input.comment, 200, 'Comment'),
    ]);
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw err(409, 'You already rated this order');
    throw e;
  }
}

export async function touch(uid: string, pool: pg.Pool = getPool()) {
  await pool.query(`UPDATE p2p_profiles SET last_seen_at = now() WHERE uid = $1 AND last_seen_at < now() - interval '30 seconds'`, [uid]);
}

/** Public profile of an advertiser (by nickname). */
export async function publicProfile(nickname: string, pool: pg.Pool = getPool()) {
  const p = await pool.query<ProfileRow & { last_seen_at: Date }>('SELECT * FROM p2p_profiles WHERE lower(nickname) = lower($1)', [nickname]);
  const row = p.rows[0];
  if (!row || row.status !== 'active') throw err(404, 'Advertiser not found');
  const [stats, fb] = await Promise.all([
    statsFor([row.uid], pool),
    pool.query<{ positive: boolean; comment: string | null; created_at: Date; nickname: string | null }>(
      `SELECT f.positive, f.comment, f.created_at, p.nickname FROM p2p_feedback f LEFT JOIN p2p_profiles p ON p.uid = f.from_uid
        WHERE f.to_uid = $1 ORDER BY f.created_at DESC LIMIT 20`,
      [row.uid],
    ),
  ]);
  return {
    nickname: row.nickname,
    country: row.country,
    merchant: row.merchant,
    since: row.created_at,
    online: Date.now() - new Date(row.last_seen_at).getTime() < ONLINE_MS,
    lastSeen: row.last_seen_at,
    stats: stats.get(row.uid),
    feedback: fb.rows,
  };
}

/* ------------------------------------------------------------------ */
/* Admin                                                                */
/* ------------------------------------------------------------------ */

export async function adminOverview(pool: pg.Pool = getPool()) {
  await expireDue(pool);
  const r = await pool.query<Record<string, string>>(
    `SELECT
       (SELECT count(*) FROM p2p_orders WHERE status = 'appeal')::text AS appeals,
       (SELECT count(*) FROM p2p_orders WHERE status IN ('pending_payment', 'paid'))::text AS open_orders,
       (SELECT count(*) FROM p2p_orders WHERE status = 'completed' AND finished_at > now() - interval '1 day')::text AS completed_24h,
       (SELECT count(*) FROM p2p_payment_methods WHERE status = 'pending')::text AS pending_methods,
       (SELECT count(*) FROM p2p_country_requests WHERE status = 'open')::text AS country_requests,
       (SELECT count(*) FROM p2p_profiles WHERE advertiser = 'requested')::text AS advertiser_requests,
       (SELECT count(*) FROM p2p_ads WHERE status = 'online')::text AS online_ads,
       (SELECT count(*) FROM p2p_profiles)::text AS profiles`,
  );
  const vol = await pool.query<{ asset: string; volume: string }>(
    `SELECT asset, sum(amount)::text AS volume FROM p2p_orders WHERE status = 'completed' AND finished_at > now() - interval '1 day' GROUP BY asset`,
  );
  return { counts: Object.fromEntries(Object.entries(r.rows[0]).map(([k, v]) => [k, Number(v)])), volume24h: vol.rows };
}

export async function adminOrders(filter: { status?: string; q?: string }, pool: pg.Pool = getPool()) {
  const vals: unknown[] = [];
  const where: string[] = [];
  if (filter.status && [...OPEN, 'completed', 'cancelled'].includes(filter.status)) {
    vals.push(filter.status);
    where.push(`o.status = $${vals.length}`);
  }
  if (filter.q) {
    vals.push(filter.q.trim());
    where.push(`(o.public_id = $${vals.length} OR lower(pb.nickname) = lower($${vals.length}) OR lower(ps.nickname) = lower($${vals.length}))`);
  }
  const r = await pool.query<OrderRow>(
    `SELECT o.*, o.id::text AS id, o.ad_id::text AS ad_id, o.price_e8::text AS price_e8, o.amount::text AS amount, o.fee::text AS fee,
            o.escrow::text AS escrow, o.fiat_amount::text AS fiat_amount
       FROM p2p_orders o LEFT JOIN p2p_profiles pb ON pb.uid = o.buyer_uid LEFT JOIN p2p_profiles ps ON ps.uid = o.seller_uid
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY CASE WHEN o.status = 'appeal' THEN 0 ELSE 1 END, o.id DESC LIMIT 200`,
    vals,
  );
  const names = await nicknames(pool, [...new Set(r.rows.flatMap((o) => [o.buyer_uid, o.seller_uid]))]);
  const dec = await decimalsMap(pool);
  return r.rows.map((o) => orderView(o, null, dec.get(o.asset) ?? 6, names));
}

export async function adminProfiles(filter: { which?: string; q?: string }, pool: pg.Pool = getPool()) {
  const vals: unknown[] = [];
  const where: string[] = [];
  if (filter.which === 'requested') where.push(`p.advertiser = 'requested'`);
  if (filter.which === 'advertisers') where.push(`p.advertiser = 'approved'`);
  if (filter.which === 'banned') where.push(`p.status = 'banned'`);
  if (filter.q) {
    vals.push(`%${filter.q.trim().toLowerCase()}%`);
    where.push(`(lower(p.nickname) LIKE $${vals.length} OR p.uid = $${vals.length} OR lower(k.full_name) LIKE $${vals.length})`);
  }
  const r = await pool.query<ProfileRow & { kyc_status: string | null; kyc_name: string | null; kyc_country: string | null }>(
    `SELECT p.*, k.status AS kyc_status, k.full_name AS kyc_name, k.country AS kyc_country
       FROM p2p_profiles p LEFT JOIN user_identity k ON k.uid = p.uid
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY p.updated_at DESC LIMIT 200`,
    vals,
  );
  const stats = await statsFor(r.rows.map((p) => p.uid), pool);
  return r.rows.map((p) => ({
    uid: p.uid,
    nickname: p.nickname,
    country: p.country,
    fiat: p.fiat,
    status: p.status,
    banReason: p.ban_reason,
    advertiser: p.advertiser,
    merchant: p.merchant,
    advertiserNote: p.advertiser_note,
    kyc: { status: p.kyc_status || 'none', name: p.kyc_name, country: p.kyc_country },
    stats: stats.get(p.uid),
    createdAt: p.created_at,
  }));
}

export async function adminSetProfile(adminUid: string, uid: string, input: Record<string, unknown>, pool: pg.Pool = getPool()) {
  return inTx(pool, async (c) => {
    const p = (await c.query<ProfileRow>('SELECT * FROM p2p_profiles WHERE uid = $1 FOR UPDATE', [uid])).rows[0];
    if (!p) throw err(404, 'Profile not found');
    const next = { ...p };
    if (['none', 'approved', 'rejected'].includes(String(input.advertiser))) next.advertiser = input.advertiser as ProfileRow['advertiser'];
    if (input.merchant !== undefined) next.merchant = input.merchant === true;
    if (input.status === 'active' || input.status === 'banned') next.status = input.status;
    if (input.country !== undefined) {
      const cc = String(input.country).toUpperCase();
      if (!COUNTRIES.has(cc)) throw err(400, 'Unknown country');
      next.country = cc;
    }
    const note = input.note === undefined ? p.advertiser_note : text(input.note, 300, 'Note');
    const banReason = next.status === 'banned' ? text(input.banReason, 300, 'Reason') || p.ban_reason || 'Restricted by admin' : null;
    await c.query(
      `UPDATE p2p_profiles SET advertiser = $2, merchant = $3, status = $4, country = $5, advertiser_note = $6, ban_reason = $7,
              updated_by = $8, updated_at = now() WHERE uid = $1`,
      [uid, next.advertiser, next.merchant, next.status, next.country, note, banReason, adminUid],
    );
    // A banned user or removed advertiser has their ads taken offline (open orders continue normally).
    if (next.status === 'banned' || (p.advertiser === 'approved' && next.advertiser !== 'approved')) {
      await c.query(`UPDATE p2p_ads SET status = 'offline', updated_at = now() WHERE uid = $1 AND status = 'online'`, [uid]);
    }
  });
}

export async function adminCountryRequests(pool: pg.Pool = getPool()) {
  const r = await pool.query(
    `SELECT r.id::text, r.uid, r.country, r.message, r.status, r.admin_note, r.created_at, p.nickname,
            (SELECT count(*) FROM p2p_country_requests x WHERE x.country = r.country AND x.status = 'open')::int AS votes
       FROM p2p_country_requests r LEFT JOIN p2p_profiles p ON p.uid = r.uid
      ORDER BY (r.status = 'open') DESC, r.id DESC LIMIT 200`,
  );
  return r.rows;
}

export async function adminReviewCountryRequest(adminUid: string, id: string, approve: boolean, note: unknown, pool: pg.Pool = getPool()) {
  const r = await pool.query<{ country: string }>(
    `UPDATE p2p_country_requests SET status = $2, admin_note = $3, reviewed_by = $4, reviewed_at = now()
      WHERE id = $1 AND status = 'open' RETURNING country`,
    [id.replace(/\D/g, '') || '0', approve ? 'approved' : 'rejected', text(note, 300, 'Note'), adminUid],
  );
  if (!r.rowCount) throw err(404, 'Request not found');
  if (approve) {
    await setCountry(r.rows[0].country, { enabled: true }, adminUid, pool);
    // approving one request answers every open request for the same country
    await pool.query(
      `UPDATE p2p_country_requests SET status = 'approved', reviewed_by = $2, reviewed_at = now() WHERE country = $1 AND status = 'open'`,
      [r.rows[0].country, adminUid],
    );
  }
}

export async function adminMethods(status: string | null, pool: pg.Pool = getPool()) {
  const r = await pool.query(
    `SELECT ${METHOD_COLS}, proposed_by, admin_note, created_at,
            (SELECT nickname FROM p2p_profiles WHERE uid = m.proposed_by) AS proposer
       FROM p2p_payment_methods m WHERE ($1::text IS NULL OR status = $1) ORDER BY (status = 'pending') DESC, country, name LIMIT 500`,
    [status],
  );
  return r.rows;
}

export async function adminSaveMethod(adminUid: string, input: Record<string, unknown>, pool: pg.Pool = getPool()) {
  const status = ['approved', 'rejected', 'disabled', 'pending'].includes(String(input.status)) ? String(input.status) : 'approved';
  const kind = METHOD_KINDS.includes(String(input.kind)) ? String(input.kind) : null;
  const color = /^#[0-9a-fA-F]{6}$/.test(String(input.color || '')) ? String(input.color) : null;
  try {
    if (input.id) {
      const r = await pool.query(
        `UPDATE p2p_payment_methods SET status = $2, name = COALESCE($3, name), kind = COALESCE($4, kind), account_label = COALESCE($5, account_label),
                website = COALESCE($6, website), color = COALESCE($7, color), admin_note = $8, reviewed_by = $9, reviewed_at = now()
          WHERE id = $1 RETURNING ${METHOD_COLS}`,
        [
          String(input.id).replace(/\D/g, '') || '0',
          status,
          text(input.name, 40, 'Name'),
          kind,
          text(input.accountLabel, 40, 'Account label'),
          text(input.website, 200, 'Website'),
          color,
          text(input.note, 300, 'Note'),
          adminUid,
        ],
      );
      if (!r.rowCount) throw err(404, 'Payment method not found');
      return r.rows[0];
    }
    const country = String(input.country || '').toUpperCase();
    if (!COUNTRIES.has(country)) throw err(400, 'Unknown country');
    const r = await pool.query(
      `INSERT INTO p2p_payment_methods (country, name, kind, account_label, website, color, status, reviewed_by, reviewed_at)
       VALUES ($1, $2, COALESCE($3, 'mobile_wallet'), COALESCE($4, 'Account number'), $5, COALESCE($6, '#60a5fa'), $7, $8, now())
       RETURNING ${METHOD_COLS}`,
      [country, text(input.name, 40, 'Name', true), kind, text(input.accountLabel, 40, 'Account label'), text(input.website, 200, 'Website'), color, status, adminUid],
    );
    return r.rows[0];
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw err(409, 'This payment method already exists for that country');
    if ((e as { code?: string }).code === '23514') throw err(400, 'A value is not valid');
    throw e;
  }
}

/** Admin takes an ad offline or closes it (unsold locked balance goes back to the seller). */
export async function adminAd(adminUid: string, id: string, action: unknown, pool: pg.Pool = getPool()) {
  return inTx(pool, async (c) => {
    const r = await c.query<AdRow>(`SELECT ${AD_COLS} FROM p2p_ads WHERE id = $1 FOR UPDATE`, [id.replace(/\D/g, '') || '0']);
    const ad = r.rows[0];
    if (!ad || ad.status === 'closed') throw err(404, 'Ad not found');
    if (action === 'close') await closeAdIn(c, ad, adminUid);
    else if (action === 'offline') await c.query(`UPDATE p2p_ads SET status = 'offline', updated_at = now() WHERE id = $1`, [ad.id]);
    else throw err(400, 'Action must be offline or close');
  });
}

export async function adminAds(q: string | null, pool: pg.Pool = getPool()) {
  const r = await pool.query<AdRow & { nickname: string }>(
    `SELECT ${adCols('a.')}, p.nickname FROM p2p_ads a JOIN p2p_profiles p ON p.uid = a.uid
      WHERE a.status <> 'closed' AND ($1::text IS NULL OR lower(p.nickname) = lower($1)) ORDER BY a.id DESC LIMIT 200`,
    [q],
  );
  const dec = await decimalsMap(pool);
  return r.rows.map((ad) => ({ ...adPublic(ad, dec.get(ad.asset) ?? 6), nickname: ad.nickname, remaining: ad.remaining, feeBps: ad.fee_bps }));
}

/* ------------------------------------------------------------------ */
/* Floating prices                                                      */
/* ------------------------------------------------------------------ */

/** Assets that track the US dollar, so "fiat per USD" is their market rate. */
const USD_PEGGED = new Set(['USDT', 'USDC']);
const RATE_MAX_AGE_MS = 6 * 3600_000;
let lastRateCheck = 0;

/** Current price of a floating ad: `floatBps` / 100 % of the market rate. */
async function floatingPrice(db: Db, settings: GlobalSettings, asset: string, fiat: string, floatBps: number): Promise<bigint> {
  if (!settings.floating_prices) throw err(403, 'Floating prices are switched off. Use a fixed price.');
  if (!USD_PEGGED.has(asset)) throw err(400, `Floating prices are available for ${[...USD_PEGGED].join(' and ')} only`);
  const r = await db.query<{ rate_e8: string }>('SELECT rate_e8::text FROM p2p_rates WHERE fiat = $1', [fiat]);
  if (!r.rowCount) throw err(409, `No market rate for ${fiat} yet. Use a fixed price for now.`);
  return roundPrice((BigInt(r.rows[0].rate_e8) * BigInt(floatBps)) / 10_000n);
}

/** Floating prices are shown like normal ones: 2 decimals (4 below 10). */
function roundPrice(e8: bigint): bigint {
  const step = e8 >= 10n * 10n ** 8n ? 10n ** 6n : 10n ** 4n;
  return (e8 / step) * step;
}

/** Saves rates (fiat per 1 USD) and moves every floating ad in those currencies to its new price. */
export async function saveRates(rates: Record<string, number>, source: string, pool: pg.Pool = getPool()) {
  const known = new Set((world.currencies as Array<{ code: string }>).map((c) => c.code));
  const rows = Object.entries(rates).filter(([k, v]) => known.has(k) && Number.isFinite(v) && v > 0);
  if (!rows.length) return 0;
  await inTx(pool, async (c) => {
    await c.query(
      `INSERT INTO p2p_rates (fiat, rate_e8, source, updated_at)
       SELECT f, r, $3, now() FROM unnest($1::text[], $2::bigint[]) AS t(f, r)
       ON CONFLICT (fiat) DO UPDATE SET rate_e8 = EXCLUDED.rate_e8, source = EXCLUDED.source, updated_at = now()`,
      [rows.map(([k]) => k), rows.map(([, v]) => Math.round(v * 1e8).toString()), source],
    );
    await c.query(
      `UPDATE p2p_ads a SET price_e8 = CASE WHEN r.rate_e8 * a.float_bps / 10000 >= 1000000000
                                            THEN (r.rate_e8 * a.float_bps / 10000 / 1000000) * 1000000
                                            ELSE (r.rate_e8 * a.float_bps / 10000 / 10000) * 10000 END, updated_at = now()
         FROM p2p_rates r WHERE r.fiat = a.fiat AND a.price_kind = 'floating' AND a.status <> 'closed'`,
    );
  });
  return rows.length;
}

/** Lazy refresh from a free public source (no key, no cost): at most every 10 min per instance, only when stale. */
export async function refreshRates(pool: pg.Pool = getPool(), fetcher: typeof fetch = fetch, force = false) {
  if (!force && Date.now() - lastRateCheck < 10 * 60_000) return;
  lastRateCheck = Date.now();
  const last = await pool.query<{ at: Date | null }>('SELECT max(updated_at) AS at FROM p2p_rates');
  if (!force && last.rows[0].at && Date.now() - new Date(last.rows[0].at).getTime() < RATE_MAX_AGE_MS) return;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await fetcher('https://open.er-api.com/v6/latest/USD', { signal: ctrl.signal });
    const j = (await res.json()) as { result?: string; rates?: Record<string, number> };
    if (j.result === 'success' && j.rates) await saveRates(j.rates, 'open.er-api.com', pool);
  } finally {
    clearTimeout(timer);
  }
}

export async function ratesFor(fiats: string[], db: Db = getPool()) {
  const r = await db.query<{ fiat: string; rate_e8: string; updated_at: Date }>(
    'SELECT fiat, rate_e8::text, updated_at FROM p2p_rates WHERE fiat = ANY($1::text[])',
    [fiats],
  );
  return Object.fromEntries(r.rows.map((x) => [x.fiat, { rate: formatUnits(x.rate_e8, PRICE_DECIMALS).replace(/,/g, ''), updatedAt: x.updated_at }]));
}

/* ------------------------------------------------------------------ */
/* Alerts                                                               */
/* ------------------------------------------------------------------ */

export type AlertKind = 'order_new' | 'paid' | 'released' | 'cancelled' | 'appeal' | 'resolved' | 'message';

/** One alert per person, written in the same transaction as the event. */
async function alertIn(c: Db, o: OrderRow, to: Array<'buyer' | 'seller'>, kind: AlertKind, extra: Record<string, unknown> = {}) {
  const dec = (await c.query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1', [o.asset])).rows[0]?.decimals ?? 6;
  const nick = await c.query<{ uid: string; nickname: string }>('SELECT uid, nickname FROM p2p_profiles WHERE uid = ANY($1::text[])', [[o.buyer_uid, o.seller_uid]]);
  const nameOf = new Map(nick.rows.map((n) => [n.uid, n.nickname]));
  for (const who of to) {
    const uid = who === 'buyer' ? o.buyer_uid : o.seller_uid;
    const other = who === 'buyer' ? o.seller_uid : o.buyer_uid;
    const data = {
      order: o.public_id,
      role: who,
      from: nameOf.get(other) || '',
      amount: formatUnits(o.amount, dec).replace(/,/g, ''),
      asset: o.asset,
      fiatAmount: formatUnits(o.fiat_amount, fiatDecimals(o.fiat)).replace(/,/g, ''),
      fiat: o.fiat,
      ...extra,
    };
    await c.query('INSERT INTO p2p_notifications (uid, order_id, kind, data) VALUES ($1, $2, $3, $4)', [uid, o.id, kind, JSON.stringify(data)]);
  }
}

export interface AlertRow {
  id: string;
  order: string;
  kind: AlertKind;
  data: Record<string, string>;
  read: boolean;
  createdAt: Date;
}

/** Unread count, unread per order and the latest alerts. Also the app's "I am online" check-in. */
export async function myAlerts(uid: string, pool: pg.Pool = getPool()) {
  await expireDue(pool);
  const [unread, latest] = await Promise.all([
    pool.query<{ public_id: string; n: string }>(
      `SELECT o.public_id, count(*)::text AS n FROM p2p_notifications n JOIN p2p_orders o ON o.id = n.order_id
        WHERE n.uid = $1 AND n.read_at IS NULL GROUP BY o.public_id`,
      [uid],
    ),
    pool.query<{ id: string; public_id: string; kind: AlertKind; data: Record<string, string>; read_at: Date | null; created_at: Date }>(
      `SELECT n.id::text, o.public_id, n.kind, n.data, n.read_at, n.created_at FROM p2p_notifications n JOIN p2p_orders o ON o.id = n.order_id
        WHERE n.uid = $1 ORDER BY n.id DESC LIMIT 20`,
      [uid],
    ),
  ]);
  const byOrder = Object.fromEntries(unread.rows.map((r) => [r.public_id, Number(r.n)]));
  return {
    unread: Object.values(byOrder).reduce((a, b) => a + b, 0),
    byOrder,
    items: latest.rows.map((r): AlertRow => ({ id: r.id, order: r.public_id, kind: r.kind, data: r.data, read: Boolean(r.read_at), createdAt: r.created_at })),
  };
}

export async function readAlerts(uid: string, publicId: string | null, pool: pg.Pool = getPool()) {
  if (publicId) {
    await pool.query(
      `UPDATE p2p_notifications SET read_at = now() WHERE uid = $1 AND read_at IS NULL
          AND order_id = (SELECT id FROM p2p_orders WHERE public_id = $2)`,
      [uid, publicId.replace(/\D/g, '')],
    );
  } else {
    await pool.query('UPDATE p2p_notifications SET read_at = now() WHERE uid = $1 AND read_at IS NULL', [uid]);
  }
}

/** Text for Telegram. The app has its own shorter one, also in English: src/p2p/alertsCore.ts. */
export function alertText(kind: AlertKind, d: Record<string, string>): string {
  const trade = `${d.amount} ${d.asset} for ${d.fiatAmount} ${d.fiat}`;
  switch (kind) {
    case 'order_new':
      return d.role === 'seller'
        ? `🟢 New P2P order #${d.order}: ${d.from} is buying ${trade} from your ad. Stay online: release the crypto once the money is in your account.`
        : `🟢 New P2P order #${d.order}: ${d.from} is selling you ${trade}. Pay before the timer ends, then mark the order as paid.`;
    case 'paid':
      return `💸 ${d.from} marked order #${d.order} as paid (${d.fiatAmount} ${d.fiat}${d.method ? ` via ${d.method}` : ''}). Check your own account, then release ${d.amount} ${d.asset}.`;
    case 'released':
      return `✅ Order #${d.order} is complete: ${d.amount} ${d.asset} is in your Sepex wallet.`;
    case 'cancelled':
      return d.reason === 'timeout'
        ? `⏱ Order #${d.order} was cancelled: the payment time ran out.`
        : `❌ Order #${d.order} was cancelled${d.reason === 'admin' ? ' by support' : ` by ${d.from}`}.`;
    case 'appeal':
      return `⚠️ ${d.from} opened an appeal on order #${d.order}. Support will review the chat. Add any proof there.`;
    case 'resolved':
      return `⚖️ Support decided order #${d.order}: ${d.decision === 'release' ? `crypto released to the buyer` : 'crypto returned to the seller'}.`;
    case 'message':
      return `💬 ${d.from === 'Support' ? 'Support' : d.from} on order #${d.order}: ${d.text || '📷 image'}`;
  }
}

type TelegramLookup = (uid: string) => Promise<string | null>;
let tgLookup: TelegramLookup = async (uid) => (uid.startsWith('tg_') ? uid.slice(3) : null);
export function setTelegramLookup(fn: TelegramLookup) {
  tgLookup = fn;
}
let lastFlush = 0;

/**
 * Sends waiting alerts to Telegram (free Bot API, only when TELEGRAM_BOT_TOKEN is set and the admin switch is on).
 * Chat messages go only to people who are offline, at most one per order every 5 minutes.
 * Called after every P2P action and every alert check; runs at most every 5 s per instance.
 */
export async function flushTelegram(pool: pg.Pool = getPool(), send: typeof sendTelegram = sendTelegram, force = false) {
  if (!force && Date.now() - lastFlush < 5000) return 0;
  lastFlush = Date.now();
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const s = (await pool.query<{ telegram_alerts: boolean }>('SELECT telegram_alerts FROM p2p_settings WHERE id')).rows[0];
  if (!s?.telegram_alerts || (!token && send === sendTelegram)) {
    await pool.query(`UPDATE p2p_notifications SET tg_state = 'skipped' WHERE tg_state = 'pending'`);
    return 0;
  }
  const r = await pool.query<{ id: string; uid: string; order_id: string; kind: AlertKind; data: Record<string, string>; read_at: Date | null; created_at: Date; last_seen_at: Date | null }>(
    `SELECT n.id::text, n.uid, n.order_id::text, n.kind, n.data, n.read_at, n.created_at, p.last_seen_at
       FROM p2p_notifications n LEFT JOIN p2p_profiles p ON p.uid = n.uid
      WHERE n.tg_state = 'pending' ORDER BY n.id LIMIT 50`,
  );
  let sent = 0;
  for (const n of r.rows) {
    let state: 'sent' | 'skipped' | 'failed' | null = null;
    const age = Date.now() - new Date(n.created_at).getTime();
    if (n.read_at || age > 30 * 60_000) state = 'skipped';
    else if (n.kind === 'message') {
      const online = n.last_seen_at && Date.now() - new Date(n.last_seen_at).getTime() < 60_000;
      if (online) state = 'skipped';
      else {
        const recent = await pool.query(
          `SELECT 1 FROM p2p_notifications WHERE uid = $1 AND order_id = $2 AND kind = 'message' AND tg_state = 'sent' AND created_at > now() - interval '5 minutes'`,
          [n.uid, n.order_id],
        );
        if (recent.rowCount) state = 'skipped';
      }
    }
    if (!state) {
      const chat = await tgLookup(n.uid).catch(() => null);
      if (!chat) state = 'skipped';
      else {
        const m = withUserLinks(alertText(n.kind, n.data), `p2p_${n.data.order}`);
        state = (await send(chat, m.text, m.entities).catch(() => false)) ? 'sent' : 'failed';
        if (state === 'sent') sent++;
      }
    }
    await pool.query('UPDATE p2p_notifications SET tg_state = $2 WHERE id = $1', [n.id, state]);
  }
  return sent;
}

export async function sendTelegram(chatId: string, text: string, entities?: TextLink[]): Promise<boolean> {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!token) return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, entities, disable_web_page_preview: true }),
      signal: ctrl.signal,
    });
    return res.ok;
  } finally {
    clearTimeout(timer);
  }
}

/** Admin chat alert for a new appeal (same bot and admin chat the hot wallet alerts use). */
export async function alertAdminChat(text: string, page = '/p2p/admin') {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chat = (process.env.ADMIN_TELEGRAM_CHAT_ID || '').trim();
  if (!token || !chat) return;
  await sendTelegram(chat, withLink(text, page)).catch(() => false);
}
