-- Admin console: statistics by period, and search by blockchain hash.
-- BRIN keeps one small entry per block range, so it costs almost nothing to store or write; these tables only grow,
-- in time order, which is the case it is made for.
CREATE INDEX internal_transfers_created_brin ON internal_transfers USING brin (created_at) WITH (pages_per_range = 16);
CREATE INDEX trades_created_brin ON trades USING brin (created_at) WITH (pages_per_range = 16);
CREATE INDEX chain_deposits_created_brin ON chain_deposits USING brin (created_at) WITH (pages_per_range = 16);

-- BSC deposits are stored as "<hash>:<log index>", so one search finds every token in that transaction.
CREATE INDEX chain_deposits_hash_idx ON chain_deposits (split_part(tx_hash, ':', 1));
CREATE INDEX withdrawals_hash_idx ON withdrawals (tx_hash) WHERE tx_hash IS NOT NULL;
CREATE INDEX partner_transfers_external_idx ON partner_transfers (external_id);
CREATE INDEX withdrawal_events_withdrawal_idx ON withdrawal_events (withdrawal_id, id);
