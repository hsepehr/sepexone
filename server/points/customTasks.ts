/**
 * Tasks an admin writes, and their rewards. The tables are explained in db/migrations/038_points.sql.
 *
 * A token reward is a normal transfer from the payer's exchange balance to the user, so both see it in their history.
 * The payer is the admin who set the reward: they confirm it once with their PIN, like any other send, for everything it
 * can cost. Better terms for users need a new confirmation. The task stops by itself when that balance is empty.
 */
import crypto from 'node:crypto';
import type pg from 'pg';
import { assertCanSendOut, getKyc, userView } from '../kyc/kyc.ts';
import { getPool } from '../ledger/db.ts';
import { getBalance, toLedgerError, userAccount } from '../ledger/ledger.ts';
import { human } from '../payments/hotWallet.ts';
import { parseAmount } from '../payments/withdrawals.ts';
import { assertNotBlocked } from '../security/controls.ts';
import { guardSend, loadSendPrices, type Proof } from '../security/guard.ts';
import { postPayoutLines } from '../transfers/payouts.ts';
import { labelOf, type UserDirectory } from '../transfers/transfers.ts';
import { addEvent, currentSeason, isRunning, PointsError } from './points.ts';

type Db = pg.Pool | pg.PoolClient;

const HOUR = 3_600_000;
/** Between opening the link and asking for the reward. */
export const MIN_VISIT_MS = 10_000;
/** The name on the transfer the user receives. */
const SENDER = 'Sepex Rewards';
export const KYC_FIRST = 'Verify your identity first';

interface TaskRow {
  id: number;
  title: string;
  description: string;
  title_en: string | null;
  description_en: string | null;
  url: string | null;
  button: string | null;
  repeat_hours: number | null;
  verify: 'click' | 'manual';
  points: number | null;
  asset: string | null;
  amount: string | null;
  payer_uid: string | null;
  max_people: number | null;
  enabled: boolean;
}
const COLS = 'id, title, description, title_en, description_en, url, button, repeat_hours, verify, points, asset, amount::text, payer_uid, max_people, enabled';
/** people who have a reward, or wait for one */
const USED = "(SELECT count(DISTINCT c.uid)::int FROM points_task_claims c WHERE c.task_id = t.id AND c.status IN ('pending', 'paid'))";

async function inTx<T>(pool: pg.Pool, run: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await run(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/* ------------------------------------------------------------------ */
/* what users see                                                       */
/* ------------------------------------------------------------------ */

export interface CustomTask {
  id: number;
  title: string;
  text: string;
  titleEn: string | null;
  textEn: string | null;
  url: string | null;
  button: string | null;
  repeatHours: number | null;
  verify: 'click' | 'manual';
  points: number | null;
  token: { asset: string; amount: string } | null;
  /** how many more people can do it; null = no limit */
  left: number | null;
  /** the account that pays has too little left */
  empty: boolean;
}

/** Tasks that are on, tokens first. Without points a season is not needed, so token tasks work at any time. */
export async function listCustomTasks(db: Db = getPool()): Promise<CustomTask[]> {
  const r = await db.query<TaskRow & { used: number; decimals: number | null; funded: boolean }>(
    `SELECT ${COLS.replace('id,', 't.id,').replace('amount::text', 't.amount::text')}, ${USED} AS used, a.decimals,
            t.asset IS NULL OR EXISTS (SELECT 1 FROM accounts x WHERE x.owner_type = 'user' AND x.owner_id = t.payer_uid AND x.asset = t.asset
                                          AND x.kind = 'available' AND x.sub = '' AND x.balance >= t.amount) AS funded
       FROM points_custom_tasks t LEFT JOIN assets a ON a.code = t.asset
      WHERE t.enabled AND t.deleted_at IS NULL AND a.delisted_at IS NULL ORDER BY t.asset IS NULL, t.id DESC`,
  );
  return r.rows.map((t) => ({
    id: t.id, title: t.title, text: t.description, titleEn: t.title_en, textEn: t.description_en, url: t.url, button: t.button,
    repeatHours: t.repeat_hours, verify: t.verify, points: t.points,
    token: t.asset ? { asset: t.asset, amount: human(t.amount!, t.decimals!) } : null,
    left: t.max_people === null ? null : Math.max(0, t.max_people - t.used),
    empty: !t.funded,
  }));
}

/** started = opened the link; wait = again at `nextAt`; done = no second time. */
export interface ClaimState {
  id: number;
  state: 'open' | 'started' | 'pending' | 'wait' | 'done';
  nextAt?: Date;
  /** why the last one was refused */
  refused?: string;
  /** already one of the people counted by `left`, so a full task stays open for them */
  joined: boolean;
}

interface Last {
  task_id: number;
  status: 'started' | 'pending' | 'paid' | 'rejected';
  note: string | null;
  started_at: Date;
}
/** The last claim, and the last one that was paid, of each task. */
async function history(db: Db, uid: string, taskId?: number) {
  const only = taskId === undefined ? '' : 'AND task_id = $2';
  const args = taskId === undefined ? [uid] : [uid, taskId];
  const last = await db.query<Last>(`SELECT DISTINCT ON (task_id) task_id, status, note, started_at FROM points_task_claims WHERE uid = $1 ${only} ORDER BY task_id, id DESC`, args);
  const paid = await db.query<{ task_id: number; at: Date }>(`SELECT task_id, max(claimed_at) AS at FROM points_task_claims WHERE uid = $1 AND status = 'paid' ${only} GROUP BY task_id`, args);
  return { last: new Map(last.rows.map((r) => [r.task_id, r])), paid: new Map(paid.rows.map((r) => [r.task_id, r.at])) };
}

function stateOf(t: { id: number; repeatHours: number | null }, h: Awaited<ReturnType<typeof history>>): ClaimState {
  const last = h.last.get(t.id);
  const paidAt = h.paid.get(t.id);
  const me = { id: t.id, joined: Boolean(paidAt) || last?.status === 'pending' };
  if (last?.status === 'pending') return { ...me, state: 'pending' };
  if (paidAt) {
    if (t.repeatHours === null) return { ...me, state: 'done' };
    const nextAt = new Date(paidAt.getTime() + t.repeatHours * HOUR);
    if (nextAt.getTime() > Date.now()) return { ...me, state: 'wait', nextAt };
  }
  if (last?.status === 'started') return { ...me, state: 'started' };
  return { ...me, state: 'open', ...(last?.status === 'rejected' && { refused: last.note ?? '' }) };
}

export async function claimStates(uid: string, tasks: CustomTask[], db: Db = getPool()): Promise<ClaimState[]> {
  if (!tasks.length) return [];
  const h = await history(db, uid);
  return tasks.map((t) => stateOf(t, h));
}

/** Tokens this user got from tasks, all together. */
export async function tokenRewards(uid: string, db: Db = getPool()): Promise<Array<{ asset: string; amount: string }>> {
  const r = await db.query<{ asset: string; decimals: number; total: string }>(
    `SELECT c.asset, a.decimals, sum(c.amount)::text AS total FROM points_task_claims c JOIN assets a ON a.code = c.asset
      WHERE c.uid = $1 AND c.status = 'paid' GROUP BY c.asset, a.decimals ORDER BY c.asset`,
    [uid],
  );
  return r.rows.map((x) => ({ asset: x.asset, amount: human(x.total, x.decimals) }));
}

/* ------------------------------------------------------------------ */
/* doing a task                                                         */
/* ------------------------------------------------------------------ */

const taskId = (v: unknown): number => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 2_147_483_647) throw new PointsError(400, 'This task does not exist');
  return v;
};

/** Locks the task, so the number of people can never go over its limit. */
async function lockTask(c: pg.PoolClient, id: number) {
  const r = await c.query<TaskRow & { used: number; deleted: boolean }>(
    `SELECT ${COLS}, deleted_at IS NOT NULL AS deleted FROM points_custom_tasks WHERE id = $1 FOR UPDATE`, [id],
  );
  if (!r.rowCount) throw new PointsError(404, 'This task does not exist');
  // counted after the lock, or it would miss the claim that held it
  const used = await c.query<{ used: number }>(`SELECT ${USED} AS used FROM points_custom_tasks t WHERE id = $1`, [id]);
  return { ...r.rows[0], used: used.rows[0].used };
}

/** The user opened the link of the task. */
export async function startTask(uid: string, rawId: unknown, pool: pg.Pool = getPool()): Promise<void> {
  const id = taskId(rawId);
  await inTx(pool, async (c) => {
    const t = await lockTask(c, id);
    if (!t.enabled || t.deleted) throw new PointsError(409, 'This task is closed');
    const s = stateOf({ id, repeatHours: t.repeat_hours }, await history(c, uid, id));
    if (s.state === 'open') await c.query("INSERT INTO points_task_claims (task_id, uid, status) VALUES ($1, $2, 'started')", [id, uid]);
  });
}

interface ClaimRow {
  id: string;
  task_id: number;
  uid: string;
  status: string;
  points: number | null;
  asset: string | null;
  amount: string | null;
  payer_uid: string | null;
  claimed_at: Date;
}
const CLAIM = 'id::text, task_id, uid, status, points, asset, amount::text, payer_uid, claimed_at';

/** Gives the reward of a claim inside the caller's transaction, which also locks the claim. */
async function pay(c: pg.PoolClient, claim: ClaimRow, title: string, dir: UserDirectory, by: string): Promise<void> {
  let batch: string | null = null;
  if (claim.points !== null) {
    const s = await currentSeason(c);
    if (!s) throw new PointsError(409, 'No season has started yet');
    await addEvent(c, s.id, { uid: claim.uid, kind: 'task', points: claim.points, key: `custom:${claim.id}`, customTask: claim.task_id, at: claim.claimed_at, by });
  } else {
    const user = await dir.getUser(claim.uid);
    if (!user || user.disabled) throw new PointsError(409, 'This account cannot receive transfers');
    const refused = () => new PointsError(409, 'This reward cannot be paid right now. Please try again later.');
    await assertCanSendOut(c, claim.payer_uid!, refused);
    batch = await postPayoutLines(c, {
      from: claim.payer_uid!, senderLabel: SENDER, asset: claim.asset!, nonce: `task:${claim.id}`,
      lines: [{ to: claim.uid, via: 'account', amount: claim.amount!, note: title, label: labelOf(user) }],
    }).catch((e: unknown) => {
      throw toLedgerError(e).code === 'insufficient_funds' ? new PointsError(409, by === 'system' ? 'The rewards of this task are finished for now' : 'The exchange balance that pays this reward is too low') : e;
    });
  }
  await c.query("UPDATE points_task_claims SET status = 'paid', payout_batch = $2, decided_at = now(), decided_by = $3 WHERE id = $1", [claim.id, batch, by]);
}

/** The user says the task is done: pays at once (click), or puts it in front of an admin (manual). */
export async function claimTask(uid: string, input: { id?: unknown; proof?: unknown }, dir: UserDirectory, pool: pg.Pool = getPool()): Promise<'paid' | 'pending'> {
  const id = taskId(input.id);
  if (userView(await getKyc(uid, pool)).status !== 'verified') throw Object.assign(new PointsError(403, KYC_FIRST), { info: { need: 'kyc' } });
  return inTx(pool, async (c) => {
    await assertNotBlocked(c, uid, (status, m) => new PointsError(status, m));
    const t = await lockTask(c, id);
    if (!t.enabled || t.deleted) throw new PointsError(409, 'This task is closed');
    const h = await history(c, uid, id);
    const s = stateOf({ id, repeatHours: t.repeat_hours }, h);
    if (s.state === 'pending') return 'pending';
    if (s.state === 'done') throw new PointsError(409, 'You already have this reward');
    if (s.state === 'wait') throw new PointsError(409, 'It is too early for this task. Please come back later.');
    if (t.url && (s.state !== 'started' || Date.now() - h.last.get(id)!.started_at.getTime() < MIN_VISIT_MS)) throw new PointsError(409, 'Open the link and finish the task first');
    if (!s.joined && t.max_people !== null && t.used >= t.max_people) throw new PointsError(409, 'The rewards of this task are finished');
    if (t.points !== null && !isRunning(await currentSeason(c))) throw new PointsError(409, 'Points can be collected when the season starts');
    if (t.payer_uid === uid) throw new PointsError(409, 'This reward is paid from your own account, so you cannot collect it');
    const proof = String(input.proof ?? '').trim();
    if (t.verify === 'manual' && (proof.length < 2 || proof.length > 300)) throw new PointsError(400, 'Write your username or a link, so we can check it');

    const values = [t.verify === 'manual' ? proof : null, t.points, t.asset, t.amount, t.payer_uid];
    const r = s.state === 'started'
      ? await c.query<ClaimRow>(
          `UPDATE points_task_claims SET status = 'pending', claimed_at = now(), proof = $3, points = $4, asset = $5, amount = $6, payer_uid = $7
            WHERE task_id = $1 AND uid = $2 AND status = 'started' RETURNING ${CLAIM}`, [id, uid, ...values])
      : await c.query<ClaimRow>(
          `INSERT INTO points_task_claims (task_id, uid, status, claimed_at, proof, points, asset, amount, payer_uid)
           VALUES ($1, $2, 'pending', now(), $3, $4, $5, $6, $7) RETURNING ${CLAIM}`, [id, uid, ...values]);
    if (t.verify === 'manual') return 'pending';
    await pay(c, r.rows[0], t.title, dir, 'system');
    return 'paid';
  });
}

/* ------------------------------------------------------------------ */
/* admin                                                                */
/* ------------------------------------------------------------------ */

const text = (v: unknown, max: number, name: string): string | null => {
  const s = String(v ?? '').trim();
  if (s.length > max) throw new PointsError(400, `${name} can have at most ${max} characters`);
  return s || null;
};
const whole = (v: unknown, min: number, max: number, name: string): number => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new PointsError(400, `${name} must be a whole number from ${min} to ${max}`);
  return v;
};
function link(v: unknown): string | null {
  const s = text(v, 500, 'The link');
  if (!s) return null;
  // a page of this site ("/p2p"), never "//other.site"
  if (/^\/(?![/\\])\S*$/.test(s)) return s;
  if (/^[/\\]/.test(s)) throw new PointsError(400, 'Enter a full link that starts with https://');
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`);
    if (u.protocol === 'https:' && u.hostname.includes('.') && !u.username && u.href.length <= 500) return u.href;
  } catch {
    /* below */
  }
  throw new PointsError(400, 'Enter a full link that starts with https://');
}

/** Creates a task, or changes one (`id`). New money terms of a token task need the PIN of the admin, who then pays it. */
export async function saveCustomTask(input: Record<string, unknown>, adminUid: string, proof: Proof = {}, pool: pg.Pool = getPool()): Promise<number> {
  const id = input.id === undefined ? null : taskId(input.id);
  const title = text(input.title, 80, 'The title');
  if (!title) throw new PointsError(400, 'Write a title');
  const url = link(input.url);
  const repeat = input.repeatHours === null || input.repeatHours === undefined ? null : whole(input.repeatHours, 1, 8760, 'The hours');
  if (input.verify !== 'click' && input.verify !== 'manual') throw new PointsError(400, 'Choose how the task is checked');
  const verify = input.verify;
  const token = input.reward === 'token';
  if (!token && input.reward !== 'points') throw new PointsError(400, 'Choose points or a token');
  const max = input.maxPeople === null || input.maxPeople === undefined ? null : whole(input.maxPeople, 1, 1_000_000, 'The number of people');
  const points = token ? null : whole(input.points, 1, 10_000, 'Points');

  let asset: string | null = null;
  let amount: bigint | null = null;
  let decimals = 0;
  if (token) {
    const a = await pool.query<{ code: string; decimals: number }>('SELECT code, decimals FROM assets WHERE code = $1 AND delisted_at IS NULL', [String(input.asset ?? '').trim().toUpperCase()]);
    if (!a.rowCount) throw new PointsError(400, 'Choose a token');
    asset = a.rows[0].code;
    decimals = a.rows[0].decimals;
    amount = parseAmount(String(input.amount ?? ''), decimals);
    if (amount <= 0n) throw new PointsError(400, 'The amount must be greater than 0');
  }
  const prices = asset ? await loadSendPrices(pool, adminUid, asset) : null;

  return inTx(pool, async (c) => {
    const old = id === null ? null : await lockTask(c, id);
    if (old?.deleted) throw new PointsError(404, 'This task does not exist');
    if (old && max !== null && max < old.used) throw new PointsError(400, `${old.used} people already have this reward or are waiting`);
    let payer = asset ? (old?.payer_uid ?? null) : null;
    if (asset) {
      const same = old && old.asset === asset && old.amount === amount!.toString() && (old.max_people === null || (max !== null && max <= old.max_people)) && repeat === old.repeat_hours && (verify === old.verify || verify === 'manual');
      if (!same) {
        await assertCanSendOut(c, adminUid, (status, m) => new PointsError(status, m));
        // without a limit of people, or when it repeats, it can go on until the balance is empty
        const known = max !== null && repeat === null ? amount! * BigInt(max - (old?.used ?? 0)) : null;
        const balance = await getBalance(userAccount(adminUid, asset), pool);
        const budget = [known ?? balance, amount!].reduce((x, y) => (x > y ? x : y));
        const terms = crypto.createHash('sha256').update(JSON.stringify([id, title, asset, amount!.toString(), max, repeat, verify])).digest('hex').slice(0, 32);
        const each = `${human(amount!.toString(), decimals)} ${asset}`;
        await guardSend(
          c, adminUid,
          {
            asset, amount: budget, action: `task:${terms}`,
            message: `Task "${title}": every user who does it gets ${each} from your account${repeat ? `, again every ${repeat} hours` : ''}. ${known === null ? `This goes on until you stop it or your ${asset} balance is empty.` : `At most ${human(budget.toString(), decimals)} ${asset} in total.`}`,
          },
          prices!, proof,
        );
        payer = adminUid;
      }
    }
    const v = [title, text(input.text, 240, 'The description') ?? '', text(input.titleEn, 80, 'The English title'), text(input.textEn, 240, 'The English description'), url, text(input.button, 24, 'The button'), repeat, verify, points, asset, amount?.toString() ?? null, payer, max, adminUid];
    const r = await c.query<{ id: number }>(
      old
        ? `UPDATE points_custom_tasks SET title = $1, description = $2, title_en = $3, description_en = $4, url = $5, button = $6, repeat_hours = $7, verify = $8, points = $9,
                  asset = $10, amount = $11, payer_uid = $12, max_people = $13, updated_by = $14, updated_at = now() WHERE id = $15 RETURNING id`
        : `INSERT INTO points_custom_tasks (title, description, title_en, description_en, url, button, repeat_hours, verify, points, asset, amount, payer_uid, max_people, updated_by, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $14) RETURNING id`,
      old ? [...v, id] : v,
    );
    return r.rows[0].id;
  });
}

export async function setCustomTask(input: { id?: unknown; enabled?: unknown; deleted?: unknown }, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  const r = await pool.query(
    `UPDATE points_custom_tasks SET enabled = $2, deleted_at = CASE WHEN $3 THEN now() END, updated_by = $4, updated_at = now() WHERE id = $1 AND deleted_at IS NULL`,
    [taskId(input.id), input.enabled === true && input.deleted !== true, input.deleted === true, adminUid],
  );
  if (!r.rowCount) throw new PointsError(404, 'This task does not exist');
}

/** An admin accepts (and pays) or refuses a claim. Returns who to tell. */
export async function decideClaim(input: { id?: unknown; approve?: unknown; note?: unknown }, adminUid: string, dir: UserDirectory, pool: pg.Pool = getPool()) {
  const id = String(input.id ?? '');
  if (!/^\d{1,18}$/.test(id)) throw new PointsError(404, 'This request does not exist');
  const note = text(input.note, 200, 'The reason');
  return inTx(pool, async (c) => {
    const r = await c.query<ClaimRow>(`SELECT ${CLAIM} FROM points_task_claims WHERE id = $1 FOR UPDATE`, [id]);
    if (!r.rowCount) throw new PointsError(404, 'This request does not exist');
    const claim = r.rows[0];
    if (claim.status !== 'pending') throw new PointsError(409, 'This request was already decided');
    const { title } = (await c.query<{ title: string }>('SELECT title FROM points_custom_tasks WHERE id = $1', [claim.task_id])).rows[0];
    if (input.approve === true) await pay(c, claim, title, dir, adminUid);
    else await c.query("UPDATE points_task_claims SET status = 'rejected', note = $2, decided_at = now(), decided_by = $3 WHERE id = $1", [id, note, adminUid]);
    const dec = claim.asset ? (await c.query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1', [claim.asset])).rows[0].decimals : 0;
    return { uid: claim.uid, title, note, approved: input.approve === true, reward: claim.asset ? `${human(claim.amount!, dec)} ${claim.asset}` : `${claim.points} points` };
  });
}

export async function adminCustom(adminUid: string, pool: pg.Pool = getPool()) {
  const [tasks, waiting, count, assets] = await Promise.all([
    pool.query<TaskRow & { decimals: number | null; used: number; paid: number; pending: number; payer_balance: string | null; payer_no: string | null }>(
      `SELECT ${COLS.replace('id,', 't.id,').replace('amount::text', 't.amount::text')}, a.decimals,
              ${USED} AS used,
              (SELECT count(*)::int FROM points_task_claims c WHERE c.task_id = t.id AND c.status = 'paid') AS paid,
              (SELECT count(*)::int FROM points_task_claims c WHERE c.task_id = t.id AND c.status = 'pending') AS pending,
              (SELECT sum(x.balance)::text FROM accounts x WHERE x.owner_type = 'user' AND x.owner_id = t.payer_uid AND x.asset = t.asset AND x.kind = 'available' AND x.sub = '') AS payer_balance,
              (SELECT n.account_no FROM user_account_numbers n WHERE n.uid = t.payer_uid) AS payer_no
         FROM points_custom_tasks t LEFT JOIN assets a ON a.code = t.asset WHERE t.deleted_at IS NULL ORDER BY t.id DESC`,
    ),
    pool.query<{ id: string; uid: string; nickname: string | null; title: string; url: string | null; proof: string | null; points: number | null; asset: string | null; amount: string | null; decimals: number | null; claimed_at: Date; same: number }>(
      // `same`: how many other accounts gave the same username or link for this task
      `SELECT c.id::text, c.uid, p.nickname, t.title, t.url, c.proof, c.points, c.asset, c.amount::text, a.decimals, c.claimed_at,
              (SELECT count(DISTINCT o.uid)::int FROM points_task_claims o WHERE o.task_id = c.task_id AND o.uid <> c.uid AND lower(o.proof) = lower(c.proof)) AS same
         FROM points_task_claims c JOIN points_custom_tasks t ON t.id = c.task_id LEFT JOIN assets a ON a.code = c.asset LEFT JOIN p2p_profiles p ON p.uid = c.uid
        WHERE c.status = 'pending' ORDER BY c.id LIMIT 100`,
    ),
    pool.query<{ n: number }>("SELECT count(*)::int AS n FROM points_task_claims WHERE status = 'pending'"),
    pool.query<{ code: string; decimals: number; balance: string }>(
      `SELECT a.code, a.decimals, coalesce((SELECT x.balance FROM accounts x WHERE x.owner_type = 'user' AND x.owner_id = $1 AND x.asset = a.code AND x.kind = 'available' AND x.sub = ''), 0)::text AS balance
         FROM assets a WHERE a.delisted_at IS NULL ORDER BY a.code`, [adminUid],
    ),
  ]);
  const token = (asset: string | null, amount: string | null, decimals: number | null) => (asset ? { asset, amount: human(amount!, decimals!) } : null);
  return {
    tasks: tasks.rows.map((t) => ({
      id: t.id, title: t.title, text: t.description, titleEn: t.title_en, textEn: t.description_en, url: t.url, button: t.button, repeatHours: t.repeat_hours, verify: t.verify,
      points: t.points, token: token(t.asset, t.amount, t.decimals), maxPeople: t.max_people, enabled: t.enabled, people: t.used, paid: t.paid, pending: t.pending,
      payer: t.payer_uid && { mine: t.payer_uid === adminUid, accountNo: t.payer_no, balance: human(t.payer_balance ?? '0', t.decimals!), short: BigInt(t.payer_balance ?? 0) < BigInt(t.amount!) },
    })),
    waiting: waiting.rows.map((w) => ({ id: w.id, uid: w.uid, nickname: w.nickname, title: w.title, url: w.url, proof: w.proof, points: w.points, token: token(w.asset, w.amount, w.decimals), at: w.claimed_at, same: w.same })),
    waitingCount: count.rows[0].n,
    assets: assets.rows.map((a) => ({ code: a.code, decimals: a.decimals, balance: human(a.balance, a.decimals) })),
  };
}
