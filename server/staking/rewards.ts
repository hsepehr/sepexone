/**
 * PAISA staking rewards -> exchange account.
 *
 * The daily epoch cron adds each position's share to `accruedRewardPaisa` in Firestore. This module
 * then pays whatever is owed (accrued - claimed - pending legacy withdrawals) into the user's
 * exchange balance on the double-entry ledger, from the `staking_rewards_pool` system account.
 * The pool is funded by an admin from their own (deposited, on-chain backed) exchange balance, so
 * every credited PAISA is backed by PAISA in the hot wallet.
 *
 * Firestore and Postgres can't commit together, so each payout is a two-phase "credit":
 *   1. Firestore transaction: reserve the owed amount (claimed += owed) and write a pending credit doc.
 *   2. Ledger post with idempotency key `staking_reward:<creditId>` (pool -> user).
 *   3. Mark the credit done. If the pool is short, undo the reservation (claimed -= owed).
 * A crash between steps leaves a pending credit that the next run finishes; the idempotency key
 * makes the ledger post happen at most once.
 */
import crypto from 'node:crypto';
import { FieldValue, type Firestore, type QueryDocumentSnapshot, type Transaction } from 'firebase-admin/firestore';
import type pg from 'pg';
import { getBalance, postTransaction, SYSTEM, toLedgerError, userAccount } from '../ledger/ledger.ts';

export const REWARD_ASSET = (process.env.STAKING_REWARD_ASSET || 'PAISA').trim().toUpperCase();

export interface RewardCredit {
  id: string;
  uid: string;
  positionId: string;
  amountPaisa: number;
}

/** Storage of positions and credits (Firestore in production, in-memory in tests). */
export interface RewardStore {
  /** Positions that may still be owed something (accrued > claimed). */
  positionsWithUnpaid(): Promise<string[]>;
  /** Phase 1: reserve what is owed and create a pending credit. null when nothing is owed. */
  reserve(positionId: string, creditId: string): Promise<RewardCredit | null>;
  pendingCredits(): Promise<RewardCredit[]>;
  markDone(creditId: string, ledgerTxId: string): Promise<void>;
  /** Undo a reservation (pool empty): claimed -= amount, credit -> failed. */
  revert(creditId: string, reason: string): Promise<void>;
}

export interface SettleReport {
  asset: string;
  credited: number;
  creditedPaisa: number;
  failed: number;
  shortPaisa: number;
  poolBalance: string;
  errors: string[];
}

export const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** PAISA (float, 6 dp as stored in Firestore) -> ledger smallest units. */
export function paisaToUnits(amount: number, decimals: number): bigint {
  const micro = BigInt(Math.round(amount * 1e6));
  return decimals >= 6 ? micro * 10n ** BigInt(decimals - 6) : micro / 10n ** BigInt(6 - decimals);
}

export async function assetDecimals(pool: pg.Pool, asset: string): Promise<number> {
  const r = await pool.query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1', [asset]);
  if (!r.rowCount) throw Object.assign(new Error(`${asset} is not listed on the exchange ledger`), { status: 412 });
  return r.rows[0].decimals;
}

async function payCredit(pool: pg.Pool, c: RewardCredit, decimals: number, asset: string) {
  const units = paisaToUnits(c.amountPaisa, decimals);
  if (units <= 0n) return null;
  return postTransaction(
    {
      idempotencyKey: `staking_reward:${c.id}`,
      type: 'staking_reward',
      createdBy: 'cron:staking',
      reference: { positionId: c.positionId, creditId: c.id, amountPaisa: c.amountPaisa },
      legs: [
        { account: SYSTEM.stakingRewardsPool(asset), amount: -units },
        { account: userAccount(c.uid, asset), amount: units },
      ],
    },
    pool,
  );
}

/** Pays every owed staking reward into exchange balances. Safe to run any number of times. */
export async function settleStakingRewards(store: RewardStore, pool: pg.Pool, asset = REWARD_ASSET): Promise<SettleReport> {
  const decimals = await assetDecimals(pool, asset);
  const report: SettleReport = { asset, credited: 0, creditedPaisa: 0, failed: 0, shortPaisa: 0, poolBalance: '0', errors: [] };

  const handle = async (c: RewardCredit) => {
    try {
      const posted = await payCredit(pool, c, decimals, asset);
      await store.markDone(c.id, posted?.txId || '');
      report.credited++;
      report.creditedPaisa = round6(report.creditedPaisa + c.amountPaisa);
    } catch (err) {
      const le = toLedgerError(err);
      if (le.code === 'insufficient_funds') {
        await store.revert(c.id, 'Staking rewards pool is empty');
        report.failed++;
        report.shortPaisa = round6(report.shortPaisa + c.amountPaisa);
      } else {
        // Left pending: the next run retries with the same idempotency key.
        report.errors.push(`${c.id}: ${le.message}`);
      }
    }
  };

  // Finish anything a previous run left half-done first.
  for (const c of await store.pendingCredits()) await handle(c);

  for (const positionId of await store.positionsWithUnpaid()) {
    const credit = await store.reserve(positionId, `src_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`);
    if (credit) await handle(credit);
  }

  report.poolBalance = (await getBalance(SYSTEM.stakingRewardsPool(asset), pool)).toString();
  return report;
}

/* ------------------------------------------------------------------ */
/* Firestore store                                                     */
/* ------------------------------------------------------------------ */

type Db = Firestore;

export function firestoreRewardStore(db: Db): RewardStore {
  return {
    async positionsWithUnpaid() {
      const snap = await db.collection('staking_positions').where('accruedRewardPaisa', '>', 0).get();
      return snap.docs
        .filter((d: QueryDocumentSnapshot) => round6(Number(d.data().accruedRewardPaisa || 0) - Number(d.data().claimedRewardPaisa || 0)) > 0)
        .map((d: QueryDocumentSnapshot) => d.id);
    },
    async reserve(positionId, creditId) {
      const posRef = db.doc(`staking_positions/${positionId}`);
      return db.runTransaction(async (tx: Transaction) => {
        const [posSnap, pendingSnap] = await Promise.all([
          tx.get(posRef),
          tx.get(db.collection('staking_withdrawals').where('positionId', '==', positionId).where('status', '==', 'pending')),
        ]);
        const p = posSnap.data() as { uid?: string; accruedRewardPaisa?: number; claimedRewardPaisa?: number } | undefined;
        if (!posSnap.exists || !p?.uid) return null;
        // Reward withdrawals requested under the old manual flow are still paid by an admin.
        const legacyPending = pendingSnap.docs
          .filter((d: QueryDocumentSnapshot) => d.data().kind === 'reward')
          .reduce((s: number, d: QueryDocumentSnapshot) => s + Number(d.data().grossAmountPaisa ?? d.data().amountPaisa ?? 0), 0);
        const claimed = Number(p.claimedRewardPaisa || 0);
        const owed = round6(Number(p.accruedRewardPaisa || 0) - claimed - legacyPending);
        if (owed < 0.000001) return null;
        tx.update(posRef, {
          claimedRewardPaisa: round6(claimed + owed),
          lastRewardCreditAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        tx.create(db.doc(`staking_reward_credits/${creditId}`), {
          id: creditId,
          uid: p.uid,
          positionId,
          amountPaisa: owed,
          asset: REWARD_ASSET,
          status: 'pending',
          createdAt: FieldValue.serverTimestamp(),
        });
        return { id: creditId, uid: p.uid, positionId, amountPaisa: owed };
      });
    },
    async pendingCredits() {
      const snap = await db.collection('staking_reward_credits').where('status', '==', 'pending').get();
      return snap.docs.map((d: QueryDocumentSnapshot) => {
        const x = d.data();
        return { id: d.id, uid: String(x.uid), positionId: String(x.positionId), amountPaisa: Number(x.amountPaisa) };
      });
    },
    async markDone(creditId, ledgerTxId) {
      await db.doc(`staking_reward_credits/${creditId}`).update({
        status: 'credited',
        ledgerTxId,
        creditedAt: FieldValue.serverTimestamp(),
      });
    },
    async revert(creditId, reason) {
      const ref = db.doc(`staking_reward_credits/${creditId}`);
      await db.runTransaction(async (tx: Transaction) => {
        const snap = await tx.get(ref);
        const c = snap.data();
        if (!snap.exists || !c || c.status !== 'pending') return;
        const posRef = db.doc(`staking_positions/${c.positionId}`);
        const pos = await tx.get(posRef);
        const claimed = Number(pos.data()?.claimedRewardPaisa || 0);
        tx.update(posRef, { claimedRewardPaisa: round6(Math.max(0, claimed - Number(c.amountPaisa))) });
        tx.update(ref, { status: 'failed', reason, failedAt: FieldValue.serverTimestamp() });
      });
    },
  };
}

/** What all positions are still owed, in PAISA (for the admin pool view). */
export async function totalOwedPaisa(db: Db): Promise<number> {
  const snap = await db.collection('staking_positions').where('accruedRewardPaisa', '>', 0).get();
  return round6(
    snap.docs.reduce((s: number, d: QueryDocumentSnapshot) => s + Math.max(0, Number(d.data().accruedRewardPaisa || 0) - Number(d.data().claimedRewardPaisa || 0)), 0),
  );
}
