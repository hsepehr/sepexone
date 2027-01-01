/**
 * The part of a user's activity list that no other list has: deposits, Spot trades, P2P orders, card orders, staking,
 * and what is left in the ledger (fees, project liquidity, corrections). Withdrawals, transfers, gifts and charity
 * have their own endpoints; do not add their ledger types here, or they show twice.
 */
import type pg from 'pg';
import { getPool } from './db.ts';

export type ActivityWhat =
  | 'deposit' | 'buy' | 'sell' | 'p2p_buy' | 'p2p_sell' | 'card_issue' | 'card_topup' | 'project_hold'
  | 'stake' | 'unstake' | 'staking_reward' | 'fee' | 'project_liquidity' | 'admin_adjustment';

export interface ActivityRow {
  what: ActivityWhat;
  /** the number the user can search for, where there is one */
  id: string;
  direction: 'in' | 'out';
  asset: string;
  decimals: number;
  amount: string;
  /** Spot trades: what was paid (buy) or received (sell) */
  quote: { asset: string; decimals: number; amount: string } | null;
  status: string;
  chain: string | null;
  hash: string | null;
  at: string;
}

/** Ledger types shown straight from the ledger. */
const LEDGER_TYPES = ['stake', 'unstake', 'staking_reward', 'fee', 'project_liquidity', 'admin_adjustment'];

interface Raw {
  what: ActivityWhat; id: string; direction: 'in' | 'out'; asset: string; decimals: number; amount: string;
  quote_asset: string | null; quote_decimals: number | null; quote_amount: string | null;
  status: string; chain: string | null; hash: string | null; at: Date;
}

export async function accountActivity(uid: string, limit = 50, pool: pg.Pool = getPool()): Promise<ActivityRow[]> {
  const r = await pool.query<Raw>(
    `SELECT x.*, a.decimals, q.decimals AS quote_decimals FROM (
       (SELECT 'deposit' AS what, 'D' || id AS id, 'in' AS direction, asset, amount::text, NULL::text AS quote_asset, NULL::text AS quote_amount,
               status, chain, CASE WHEN chain <> 'FUTURES' THEN split_part(tx_hash, ':', 1) END AS hash, created_at AS at
          FROM chain_deposits WHERE uid = $1 ORDER BY id DESC LIMIT $2)
       UNION ALL
       -- one line per order, however many fills it took; the fee is in what the user receives
       (SELECT o.side, o.public_id::text, CASE o.side WHEN 'buy' THEN 'in' ELSE 'out' END, m.base_asset,
               (o.filled_base - CASE o.side WHEN 'buy' THEN o.fee_paid ELSE 0 END)::text, m.quote_asset,
               (o.filled_quote - CASE o.side WHEN 'sell' THEN o.fee_paid ELSE 0 END)::text, 'completed', NULL, NULL, o.updated_at
          FROM orders o JOIN markets m ON m.symbol = o.market
         WHERE o.owner_type = 'user' AND o.owner_id = $1 AND o.filled_base > 0 ORDER BY o.id DESC LIMIT $2)
       UNION ALL
       (SELECT 'p2p_buy', public_id, 'in', asset, amount::text, NULL, NULL, status, NULL, NULL, created_at
          FROM p2p_orders WHERE buyer_uid = $1 ORDER BY created_at DESC LIMIT $2)
       UNION ALL
       (SELECT 'p2p_sell', public_id, 'out', asset, amount::text, NULL, NULL, status, NULL, NULL, created_at
          FROM p2p_orders WHERE seller_uid = $1 ORDER BY created_at DESC LIMIT $2)
       UNION ALL
       (SELECT 'card_' || kind, public_id, 'out', asset, amount::text, NULL, NULL,
               CASE WHEN status IN ('completed', 'refunded') THEN status ELSE 'pending' END, NULL, NULL, created_at
          FROM card_orders WHERE uid = $1 ORDER BY id DESC LIMIT $2)
       UNION ALL
       -- a project's payout to someone who is not on Sepex yet; once received it is one of the transfers
       (SELECT 'project_hold', p.external_id, 'out', p.asset, p.amount::text, NULL, NULL, p.status, NULL, NULL, p.created_at
          FROM partner_transfers p JOIN partner_projects j ON j.id = p.project_id
         WHERE j.sender_uid = $1 AND p.status IN ('pending', 'expired') ORDER BY p.id DESC LIMIT $2)
       UNION ALL
       (SELECT t.type, '#' || t.id, CASE WHEN e.amount > 0 THEN 'in' ELSE 'out' END, e.asset, abs(e.amount)::text, NULL, NULL, 'completed', NULL, NULL, t.created_at
          FROM accounts c JOIN ledger_entries e ON e.account_id = c.id JOIN ledger_transactions t ON t.id = e.tx_id
         WHERE c.owner_type = 'user' AND c.owner_id = $1 AND c.kind = 'available' AND t.type = ANY($3::text[]) ORDER BY e.id DESC LIMIT $2)
     ) x JOIN assets a ON a.code = x.asset LEFT JOIN assets q ON q.code = x.quote_asset ORDER BY x.at DESC`,
    [uid, Math.min(Math.max(Math.trunc(limit) || 50, 1), 200), LEDGER_TYPES],
  );
  return r.rows.map((x) => ({
    what: x.what, id: x.id, direction: x.direction, asset: x.asset, decimals: x.decimals, amount: x.amount,
    quote: x.quote_asset && x.quote_amount ? { asset: x.quote_asset, decimals: x.quote_decimals ?? 0, amount: x.quote_amount } : null,
    status: x.status, chain: x.chain, hash: x.hash, at: x.at.toISOString(),
  }));
}
