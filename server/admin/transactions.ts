/**
 * One shape for everything that moves money, so lists and search work the same for all of it.
 *
 * Lists read newest first by primary key and page with "older than the last row" (no OFFSET, no total count), so
 * page 500 costs the same as page 1. Every search is an index lookup.
 */
import { Address } from '@ton/core';
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { fullNames, type UserDirectory } from '../transfers/transfers.ts';

export class ConsoleError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const KINDS = ['all', 'transfer', 'deposit', 'withdrawal', 'project', 'return', 'trade', 'p2p', 'gift'] as const;
export type Kind = (typeof KINDS)[number];
type SourceKind = Exclude<Kind, 'all'>;

export interface Party {
  uid: string;
  accountNo: string | null;
  name: string | null;
  /** the exchange itself (fees, pool, bot ...), not a user */
  system?: boolean;
}

export interface Tx {
  kind: Kind;
  /** row number inside its table: the cursor for the next page */
  row: string;
  /** the number people see and search for */
  id: string;
  status: string;
  asset: string;
  decimals: number;
  amount: string;
  fee: string | null;
  /** trades: the other side of the exchange */
  quote: { asset: string; decimals: number; amount: string } | null;
  from: Party | null;
  to: Party | null;
  chain: string | null;
  hash: string | null;
  address: string | null;
  note: string | null;
  ledgerTx: string | null;
  createdAt: string;
}

interface Raw {
  row: string;
  id: string;
  status: string;
  asset: string;
  amount: string;
  fee: string | null;
  from_uid: string | null;
  to_uid: string | null;
  from_name: string | null;
  to_name: string | null;
  from_system: boolean;
  to_system: boolean;
  chain: string | null;
  hash: string | null;
  address: string | null;
  note: string | null;
  ledger_tx: string | null;
  quote_asset: string | null;
  quote_amount: string | null;
  created_at: Date;
}

interface Source {
  select: string;
  /** SQL of the row number */
  row: string;
  asset: string;
  status: string | null;
  /** condition "this user is a party"; $U is replaced by the parameter */
  party: string;
}

const NONE = {
  fee: 'NULL::text', from_uid: 'NULL::text', to_uid: 'NULL::text', from_name: 'NULL::text', to_name: 'NULL::text', from_system: 'false', to_system: 'false',
  chain: 'NULL::text', hash: 'NULL::text', address: 'NULL::text', note: 'NULL::text', ledger_tx: 'NULL::text', quote_asset: 'NULL::text', quote_amount: 'NULL::text',
};
type Cols = Partial<typeof NONE> & { row: string; id: string; status: string; asset: string; amount: string; created_at: string };
const select = (cols: Cols, from: string) =>
  `SELECT ${Object.entries({ ...NONE, ...cols }).map(([name, sql]) => `${sql} AS ${name}`).join(', ')} FROM ${from}`;

const SOURCES: Record<SourceKind, Source> = {
  transfer: {
    row: 't.id', asset: 't.asset', status: null, party: '(t.from_uid = $U OR t.to_uid = $U)',
    select: select(
      {
        row: 't.id::text', id: 't.public_id', status: `'completed'`, asset: 't.asset', amount: 't.amount::text', from_uid: 't.from_uid', to_uid: 't.to_uid',
        from_name: 't.from_label', to_name: 't.to_label', note: 't.note', ledger_tx: 't.ledger_tx_id::text', created_at: 't.created_at',
      },
      'internal_transfers t',
    ),
  },
  deposit: {
    row: 'd.id', asset: 'd.asset', status: 'd.status', party: 'd.uid = $U',
    select: select(
      {
        row: 'd.id::text', id: `'D' || d.id`, status: 'd.status', asset: 'd.asset', amount: 'd.amount::text', to_uid: 'd.uid', chain: 'd.chain',
        hash: `CASE WHEN d.chain <> 'FUTURES' THEN split_part(d.tx_hash, ':', 1) END`, address: 'd.from_address', ledger_tx: 'd.ledger_tx_id::text', created_at: 'd.created_at',
      },
      'chain_deposits d',
    ),
  },
  withdrawal: {
    row: 'w.id', asset: 'w.asset', status: 'w.status', party: 'w.uid = $U',
    select: select(
      {
        row: 'w.id::text', id: 'w.public_id', status: 'w.status', asset: 'w.asset', amount: 'w.amount::text', fee: 'w.fee::text', from_uid: 'w.uid',
        chain: 'w.network', hash: `CASE WHEN w.network <> 'FUTURES' THEN w.tx_hash END`, address: 'w.to_address', note: 'w.error', created_at: 'w.created_at',
      },
      'withdrawals w',
    ),
  },
  project: {
    row: 'p.id', asset: 'p.asset', status: 'p.status', party: '(p.to_uid = $U OR j.sender_uid = $U)',
    select: select(
      {
        row: 'p.id::text', id: 'p.external_id', status: 'p.status', asset: 'p.asset', amount: 'p.amount::text', from_uid: 'j.sender_uid', to_uid: 'p.to_uid',
        from_name: 'p.project_id', to_name: `coalesce(nullif(p.recipient_label, ''), p.recipient_value)`, note: 'p.payout_batch', created_at: 'p.created_at',
      },
      'partner_transfers p JOIN partner_projects j ON j.id = p.project_id',
    ),
  },
  return: {
    row: 'r.id', asset: 'r.asset', status: 'r.status', party: '(r.from_uid = $U OR j.sender_uid = $U)',
    select: select(
      {
        row: 'r.id::text', id: 'r.public_id', status: 'r.status', asset: 'r.asset', amount: 'r.amount::text', from_uid: 'r.from_uid', to_uid: 'j.sender_uid',
        to_name: 'r.project_id', address: 'r.telegram_id', note: 'r.reason', created_at: 'r.created_at',
      },
      'partner_returns r JOIN partner_projects j ON j.id = r.project_id',
    ),
  },
  trade: {
    // from = who sold the base token, to = who bought it
    row: 'x.id', asset: 'm.base_asset', status: null,
    party: `((k.owner_type = 'user' AND k.owner_id = $U) OR (h.owner_type = 'user' AND h.owner_id = $U))`,
    select: select(
      {
        row: 'x.id::text', id: `'S' || x.id`, status: `'completed'`, asset: 'm.base_asset', amount: 'x.base_amount::text', quote_asset: 'm.quote_asset',
        quote_amount: 'x.quote_amount::text',
        from_uid: `CASE WHEN x.taker_side = 'sell' THEN k.owner_id ELSE coalesce(h.owner_id, 'amm:' || x.market) END`,
        to_uid: `CASE WHEN x.taker_side = 'buy' THEN k.owner_id ELSE coalesce(h.owner_id, 'amm:' || x.market) END`,
        from_system: `CASE WHEN x.taker_side = 'sell' THEN k.owner_type ELSE coalesce(h.owner_type, 'system') END = 'system'`,
        to_system: `CASE WHEN x.taker_side = 'buy' THEN k.owner_type ELSE coalesce(h.owner_type, 'system') END = 'system'`,
        note: 'x.market', ledger_tx: 'x.ledger_tx_id::text', created_at: 'x.created_at',
      },
      'trades x JOIN markets m ON m.symbol = x.market JOIN orders k ON k.id = x.taker_order_id LEFT JOIN orders h ON h.id = x.maker_order_id',
    ),
  },
  p2p: {
    row: 'o.id', asset: 'o.asset', status: 'o.status', party: '(o.buyer_uid = $U OR o.seller_uid = $U)',
    select: select(
      {
        row: 'o.id::text', id: 'o.public_id', status: 'o.status', asset: 'o.asset', amount: 'o.amount::text', fee: 'o.fee::text', from_uid: 'o.seller_uid',
        to_uid: 'o.buyer_uid', note: 'o.fiat', created_at: 'o.created_at',
      },
      'p2p_orders o',
    ),
  },
  gift: {
    row: 'v.id', asset: 'g.asset', status: null, party: '(v.uid = $U OR g.uid = $U)',
    select: select(
      {
        row: 'v.id::text', id: 'v.public_id', status: `'completed'`, asset: 'g.asset', amount: 'v.amount::text', from_uid: 'g.uid', to_uid: 'v.uid',
        from_name: 'g.sender_name', to_name: 'v.name', note: 'g.title', ledger_tx: 'v.ledger_tx_id::text', created_at: 'v.created_at',
      },
      'gift_claims v JOIN gifts g ON g.id = v.gift_id',
    ),
  },
};

/** Bookkeeping steps that only lock or unlock a user's own balance; the feed of everything leaves them out. */
const QUIET_TYPES = ['order_lock', 'order_unlock', 'p2p_ad_lock', 'p2p_ad_unlock', 'gift_lock', 'gift_refund', 'test'];

/* ------------------------------------------------------------------ */
/* names and tokens                                                     */
/* ------------------------------------------------------------------ */

export async function loadParties(uids: Array<string | null>, pool: pg.Pool = getPool()): Promise<Map<string, Party>> {
  const list = [...new Set(uids.filter((u): u is string => Boolean(u)))];
  if (!list.length) return new Map();
  const r = await pool.query<{ uid: string; account_no: string | null; name: string | null }>(
    `SELECT u.uid, n.account_no, coalesce(k.full_name, p.nickname) AS name
       FROM unnest($1::text[]) AS u(uid)
       LEFT JOIN user_account_numbers n ON n.uid = u.uid
       LEFT JOIN user_identity k ON k.uid = u.uid
       LEFT JOIN p2p_profiles p ON p.uid = u.uid`,
    [list],
  );
  return new Map(r.rows.map((x) => [x.uid, { uid: x.uid, accountNo: x.account_no, name: x.name }]));
}

export async function loadDecimals(pool: pg.Pool = getPool()): Promise<Map<string, number>> {
  const r = await pool.query<{ code: string; decimals: number }>('SELECT code, decimals FROM assets');
  return new Map(r.rows.map((a) => [a.code, a.decimals]));
}

async function toTx(kind: SourceKind, rows: Raw[], pool: pg.Pool): Promise<Tx[]> {
  if (!rows.length) return [];
  const [people, decimals] = await Promise.all([loadParties(rows.flatMap((r) => [r.from_system ? null : r.from_uid, r.to_system ? null : r.to_uid]), pool), loadDecimals(pool)]);
  const party = (uid: string | null, name: string | null, system: boolean): Party | null => {
    if (!uid) return name ? { uid: '', accountNo: null, name } : null;
    if (system) return { uid, accountNo: null, name: null, system: true };
    const known = people.get(uid);
    return { uid, accountNo: known?.accountNo ?? null, name: name || known?.name || null };
  };
  return rows.map((r) => ({
    kind,
    row: r.row,
    id: r.id,
    status: r.status,
    asset: r.asset,
    decimals: decimals.get(r.asset) ?? 0,
    amount: r.amount,
    fee: r.fee && r.fee !== '0' ? r.fee : null,
    quote: r.quote_asset && r.quote_amount ? { asset: r.quote_asset, decimals: decimals.get(r.quote_asset) ?? 0, amount: r.quote_amount } : null,
    from: party(r.from_uid, r.from_name, r.from_system),
    to: party(r.to_uid, r.to_name, r.to_system),
    chain: r.chain,
    hash: r.hash,
    address: r.address,
    note: r.note,
    ledgerTx: r.ledger_tx,
    createdAt: r.created_at.toISOString(),
  }));
}

/* ------------------------------------------------------------------ */
/* the ledger itself                                                    */
/* ------------------------------------------------------------------ */

export interface Leg {
  owner: Party;
  asset: string;
  decimals: number;
  amount: string;
  balanceAfter: string | null;
  /** available, locked ... and what it is locked for */
  kind: string;
  sub: string;
}
export interface LedgerTx {
  id: string;
  type: string;
  reference: Record<string, unknown>;
  createdAt: string;
  legs: Leg[];
}

async function ledgerByIds(ids: string[], pool: pg.Pool): Promise<LedgerTx[]> {
  if (!ids.length) return [];
  const [txs, legs, decimals] = await Promise.all([
    pool.query<{ id: string; type: string; reference: Record<string, unknown>; created_at: Date }>(
      'SELECT t.id::text, t.type, t.reference, t.created_at FROM ledger_transactions t WHERE t.id = ANY($1::bigint[]) ORDER BY t.id DESC',
      [ids],
    ),
    pool.query<{ tx_id: string; owner_type: string; owner_id: string; asset: string; amount: string; balance_after: string | null; kind: string; sub: string }>(
      `SELECT e.tx_id::text, a.owner_type, a.owner_id, e.asset, e.amount::text, e.balance_after::text, a.kind, a.sub
         FROM ledger_entries e JOIN accounts a ON a.id = e.account_id WHERE e.tx_id = ANY($1::bigint[]) ORDER BY e.id`,
      [ids],
    ),
    loadDecimals(pool),
  ]);
  const people = await loadParties(legs.rows.filter((l) => l.owner_type === 'user').map((l) => l.owner_id), pool);
  const byTx = new Map<string, Leg[]>();
  for (const l of legs.rows) {
    const list = byTx.get(l.tx_id) ?? [];
    list.push({
      owner: l.owner_type === 'system' ? { uid: l.owner_id, accountNo: null, name: null, system: true } : (people.get(l.owner_id) ?? { uid: l.owner_id, accountNo: null, name: null }),
      asset: l.asset, decimals: decimals.get(l.asset) ?? 0, amount: l.amount, balanceAfter: l.balance_after, kind: l.kind, sub: l.sub,
    });
    byTx.set(l.tx_id, list);
  }
  return txs.rows.map((t) => ({ id: t.id, type: t.type, reference: t.reference, createdAt: t.created_at.toISOString(), legs: byTx.get(t.id) ?? [] }));
}

/** A ledger transaction as one line: the largest credit that is not a fee, and who paid it. */
function ledgerLine(t: LedgerTx): Tx {
  const credits = t.legs.filter((l) => !l.amount.startsWith('-') && !(l.owner.system && l.owner.uid === 'fees'));
  const main = credits[0] ?? t.legs.find((l) => !l.amount.startsWith('-')) ?? t.legs[0];
  const other = credits.find((l) => l.asset !== main?.asset);
  const payer = t.legs.find((l) => l.asset === main?.asset && l.amount.startsWith('-'));
  return {
    kind: 'all', row: t.id, id: `#${t.id}`, status: t.type, asset: main?.asset ?? '', decimals: main?.decimals ?? 0, amount: main?.amount ?? '0', fee: null,
    quote: other ? { asset: other.asset, decimals: other.decimals, amount: other.amount } : null, from: payer?.owner ?? null, to: main?.owner ?? null,
    chain: null, hash: null, address: null, note: null, ledgerTx: t.id, createdAt: t.createdAt,
  };
}

/* ------------------------------------------------------------------ */
/* lists                                                                */
/* ------------------------------------------------------------------ */

export interface ListInput {
  kind: Kind;
  asset?: string;
  status?: string;
  uid?: string;
  /** partner project, for kinds project and return */
  project?: string;
  before?: string;
  limit?: number;
}

export async function listTransactions(input: ListInput, pool: pg.Pool = getPool()): Promise<{ rows: Tx[]; next: string | null }> {
  const limit = Math.min(Math.max(Math.trunc(input.limit || 25), 1), 100);
  if (input.before && !/^\d{1,18}$/.test(input.before)) throw new ConsoleError(400, 'Bad page');
  const params: unknown[] = [];
  const p = (v: unknown) => `$${params.push(v)}`;
  const where: string[] = [];
  const page = <T extends { row: string }>(rows: T[]) => ({ rows: rows.slice(0, limit), next: rows.length > limit ? rows[limit - 1].row : null });

  if (input.kind === 'all') {
    where.push(`t.type <> ALL(${p(QUIET_TYPES)}::text[])`);
    if (input.before) where.push(`t.id < ${p(input.before)}::bigint`);
    if (input.uid || input.asset) {
      const acc = [input.uid && `a.owner_type = 'user' AND a.owner_id = ${p(input.uid)}`, input.asset && `a.asset = ${p(input.asset)}`].filter(Boolean).join(' AND ');
      where.push(`EXISTS (SELECT 1 FROM ledger_entries e JOIN accounts a ON a.id = e.account_id WHERE e.tx_id = t.id AND ${acc})`);
    }
    const ids = await pool.query<{ row: string }>(
      `SELECT t.id::text AS row FROM ledger_transactions t WHERE ${where.join(' AND ')} ORDER BY t.id DESC LIMIT ${limit + 1}`,
      params,
    );
    const { rows, next } = page(ids.rows);
    return { rows: (await ledgerByIds(rows.map((r) => r.row), pool)).map(ledgerLine), next };
  }

  const s = SOURCES[input.kind];
  if (input.before) where.push(`${s.row} < ${p(input.before)}::bigint`);
  if (input.asset) where.push(`${s.asset} = ${p(input.asset)}`);
  if (input.status && s.status) where.push(`${s.status} = ${p(input.status)}`);
  if (input.uid) where.push(s.party.replaceAll('$U', p(input.uid)));
  if (input.project && (input.kind === 'project' || input.kind === 'return')) where.push(`j.id = ${p(input.project)}`);
  const r = await pool.query<Raw>(`${s.select} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${s.row} DESC LIMIT ${limit + 1}`, params);
  const { rows, next } = page(r.rows);
  return { rows: await toTx(input.kind, rows, pool), next };
}

/* ------------------------------------------------------------------ */
/* search                                                               */
/* ------------------------------------------------------------------ */

/** A pasted explorer link (tonviewer, tonscan, bscscan ...) becomes the hash in it; anything else stays as typed. */
export function searchText(input: unknown): string {
  let q = String(input ?? '').trim();
  if (/^https?:\/\//i.test(q)) {
    try {
      const u = new URL(q);
      // https://tonviewer.com/transaction/<hash>, https://tonscan.org/tx/<hash>, https://bscscan.com/tx/0x...
      const after = (path: string) => {
        const parts = path.split('/').filter(Boolean);
        const at = parts.findIndex((x) => /^(tx|transaction)$/i.test(x));
        // an unescaped base64 hash can itself hold a "/"
        return at >= 0 ? parts.slice(at + 1).join('/') : '';
      };
      q = decodeURIComponent(after(u.pathname) || after(u.hash.slice(1)) || (u.pathname.split('/').filter(Boolean).at(-1) ?? ''));
    } catch {
      return '';
    }
  }
  return q.slice(0, 200);
}

/** The same 32 bytes are written as hex by one explorer and as base64 by another. We store what the chain API gave. */
export function hashForms(q: string): string[] {
  let bytes: Buffer | null = null;
  if (/^(0x)?[0-9a-f]{64}$/i.test(q)) bytes = Buffer.from(q.replace(/^0x/i, ''), 'hex');
  else if (/^[A-Za-z0-9+/_-]{43}=?$/.test(q)) bytes = Buffer.from(q.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (!bytes || bytes.length !== 32) return [];
  const hex = bytes.toString('hex');
  return [...new Set([q, hex, hex.toUpperCase(), `0x${hex}`, bytes.toString('base64'), bytes.toString('base64url')])];
}

/**
 * Finds transactions by number, link or blockchain hash. With `onlyUid`, only that user's own transactions are
 * found: the condition is part of the query, so a stranger's number answers exactly like one that does not exist.
 */
export async function findTransactions(text: unknown, opts: { onlyUid?: string } = {}, pool: pg.Pool = getPool()): Promise<Tx[]> {
  const q = searchText(text);
  if (!q) return [];
  const find = async (kind: SourceKind, condition: string, value: unknown): Promise<Tx[]> => {
    const s = SOURCES[kind];
    const params: unknown[] = [value];
    const mine = opts.onlyUid ? ` AND ${s.party.replaceAll('$U', `$${params.push(opts.onlyUid)}`)}` : '';
    const r = await pool.query<Raw>(`${s.select} WHERE ${condition}${mine} ORDER BY ${s.row} DESC LIMIT 20`, params);
    return toTx(kind, r.rows, pool);
  };
  const upper = q.toUpperCase();
  const jobs: Array<Promise<Tx[]>> = [];
  const hashes = hashForms(q);
  if (hashes.length) {
    jobs.push(find('deposit', `split_part(d.tx_hash, ':', 1) = ANY($1::text[])`, hashes), find('withdrawal', 'w.tx_hash = ANY($1::text[])', hashes));
  } else {
    if (/^T[0-9A-Z]{10,30}$/.test(upper)) jobs.push(find('transfer', 't.public_id = $1', upper));
    if (/^P[0-9A-Z]{10,30}-\d{1,5}$/.test(upper)) jobs.push(find('transfer', 't.public_id = $1', upper));
    // a payout has a line for each receiver
    if (/^P[0-9A-Z]{10,30}$/.test(upper)) jobs.push(find('transfer', 't.public_id = ANY($1::text[])', Array.from({ length: 20 }, (_, i) => `${upper}-${i + 1}`)));
    if (/^G[0-9A-Z]{10,30}-\d{1,5}$/.test(upper)) jobs.push(find('gift', 'v.public_id = $1', upper));
    if (/^W[0-9A-Z]{10,30}$/.test(upper)) jobs.push(find('withdrawal', 'w.public_id = $1', upper));
    if (/^R[0-9A-Z]{10,30}$/.test(upper)) jobs.push(find('return', 'r.public_id = $1', upper));
    if (/^D\d{1,15}$/.test(upper)) jobs.push(find('deposit', 'd.id = $1::bigint', upper.slice(1)));
    if (/^S\d{1,15}$/.test(upper)) jobs.push(find('trade', 'x.id = $1::bigint', upper.slice(1)));
    if (/^\d{12}$/.test(q)) jobs.push(find('p2p', 'o.public_id = $1', q));
    if (/^[A-Za-z0-9._:-]{1,160}$/.test(q)) jobs.push(find('project', 'p.external_id = $1', q));
    if (!opts.onlyUid && /^#?\d{1,15}$/.test(q)) jobs.push(ledgerByIds([q.replace('#', '')], pool).then((l) => l.map(ledgerLine)));
  }
  return (await Promise.all(jobs)).flat();
}

/* ------------------------------------------------------------------ */
/* one transaction in full (admin)                                      */
/* ------------------------------------------------------------------ */

export interface TxDetail {
  ledger: LedgerTx[];
  /** withdrawals: who moved it to which status */
  events: Array<{ status: string; actor: string; note: string | null; at: string }>;
}

export async function transactionDetail(kind: Kind, row: string, pool: pg.Pool = getPool()): Promise<TxDetail> {
  if (!/^\d{1,18}$/.test(row)) throw new ConsoleError(400, 'Unknown transaction');
  if (kind === 'all') return { ledger: await ledgerByIds([row], pool), events: [] };
  const s = SOURCES[kind];
  const tx = (await pool.query<Raw>(`${s.select} WHERE ${s.row} = $1::bigint`, [row])).rows[0];
  if (!tx) throw new ConsoleError(404, 'Transaction not found');
  const keys: Record<string, string[]> = {
    withdrawal: [`wd_lock:${tx.id}`, `wd_refund:${tx.id}`, `wd_done:${tx.id}`],
    return: [`return-hold:${tx.id}`, `return-settle:${tx.id}`],
    p2p: [`p2p:escrow:${row}`, `p2p:refund:${row}`, `p2p:release:${row}`],
  };
  const ids = tx.ledger_tx
    ? [tx.ledger_tx]
    : kind === 'project'
      ? (await pool.query<{ id: string }>('SELECT ledger_tx_id::text AS id FROM internal_transfers WHERE public_id = $1', [`${tx.note}-1`])).rows.map((r) => r.id)
      : keys[kind]
        ? (await pool.query<{ id: string }>('SELECT id::text FROM ledger_transactions WHERE idempotency_key = ANY($1::text[])', [keys[kind]])).rows.map((r) => r.id)
        : [];
  const events =
    kind === 'withdrawal'
      ? (
          await pool.query<{ status: string; actor: string; note: string | null; at: Date }>(
            'SELECT to_status AS status, actor, note, created_at AS at FROM withdrawal_events WHERE withdrawal_id = $1::bigint ORDER BY id LIMIT 50',
            [row],
          )
        ).rows
      : [];
  return { ledger: await ledgerByIds(ids, pool), events: events.map((e) => ({ ...e, at: e.at.toISOString() })) };
}

/* ------------------------------------------------------------------ */
/* what the user sees of their own transactions                         */
/* ------------------------------------------------------------------ */

/** A TON address the way wallets write it (UQ…). */
const walletForm = (address: string) => (Address.isRaw(address) ? Address.parseRaw(address).toString({ bounceable: false, urlSafe: true }) : address);

/** The user's own transfers with the other side's full name instead of "Mo***r". */
export async function withFullNames(rows: Tx[], uid: string, dir: UserDirectory): Promise<Tx[]> {
  const other = (t: Tx) => (t.from?.uid === uid ? ('to' as const) : ('from' as const));
  const side = (t: Tx) => (t.kind === 'transfer' ? t[other(t)] : null);
  const nameOf = await fullNames(rows.flatMap((t) => { const p = side(t); return p?.name ? [{ id: t.id, uid: p.uid, label: p.name }] : []; }), dir);
  return rows.map((t) => {
    const p = side(t);
    return p?.name ? { ...t, [other(t)]: { ...p, name: nameOf(t.id, p.uid, p.name) } } : t;
  });
}

/** Built field by field: no user ids, legal names or internal notes of the other side can slip through. */
export function forUser(tx: Tx, uid: string) {
  const out = tx.from?.uid === uid;
  const other = tx.kind === 'transfer' ? (out ? tx.to : tx.from) : null;
  // the project's name; its owner does not get the user's
  const project = (tx.kind === 'project' && !out && tx.from) || (tx.kind === 'return' && out && tx.to) || (tx.kind === 'gift' && (out ? tx.to : tx.from)) || null;
  return {
    kind: tx.kind,
    id: tx.id,
    status: tx.status,
    direction: out ? ('out' as const) : ('in' as const),
    asset: tx.asset,
    decimals: tx.decimals,
    amount: tx.amount,
    fee: tx.kind === 'withdrawal' ? tx.fee : null,
    quote: tx.quote,
    counterparty: other ? { label: other.name, accountNo: other.accountNo } : project ? { label: project.name, accountNo: null } : null,
    chain: tx.chain,
    hash: tx.hash,
    address: tx.address && (tx.kind === 'deposit' || tx.kind === 'withdrawal') ? walletForm(tx.address) : null,
    note: tx.kind === 'transfer' || tx.kind === 'gift' ? tx.note : null,
    createdAt: tx.createdAt,
  };
}

/** One of the user's own transactions with its steps and what it did to their own balance; null when it is not theirs. */
export async function userTransaction(uid: string, input: { id: string; kind?: string; at?: string }, pool: pg.Pool = getPool(), dir?: UserDirectory) {
  // two projects can use the same number, so the time picks the right one
  const tx = (await findTransactions(input.id, { onlyUid: uid }, pool)).find((t) => (!input.kind || t.kind === input.kind) && (!input.at || t.createdAt === input.at));
  if (!tx) return null;
  const { ledger, events } = await transactionDetail(tx.kind, tx.row, pool);
  // for these the lock is only a step on the way; in a trade or P2P order it is where the money comes from
  const showLocked = tx.kind === 'trade' || tx.kind === 'p2p';
  return {
    tx: forUser(dir ? (await withFullNames([tx], uid, dir))[0] : tx, uid),
    steps: events.map((e) => ({ status: e.status, at: e.at })),
    changes: [...ledger]
      .reverse()
      .flatMap((l) => l.legs.map((g) => ({ ...g, at: l.createdAt })))
      .filter((g) => !g.owner.system && g.owner.uid === uid && (showLocked || g.kind === 'available'))
      .map((g) => ({ asset: g.asset, decimals: g.decimals, amount: g.amount, balanceAfter: g.balanceAfter, locked: g.kind !== 'available', at: g.at })),
  };
}
