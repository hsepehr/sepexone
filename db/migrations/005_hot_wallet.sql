-- Sepex One: hot wallet for automatic user withdrawals (TON + jettons).
-- The hot wallet key lives ONLY in Secret Manager for the signer service, never in this database.

-- Per asset, the hot wallet may pay out automatically at most this much in a rolling 24h,
-- summed over ALL users. Withdrawals beyond it wait for an admin. 0 = nothing automatic.
ALTER TABLE assets
  ADD COLUMN hot_daily_cap    numeric(78, 0) NOT NULL DEFAULT 0 CHECK (hot_daily_cap >= 0),
  -- Telegram alert to the admin when the hot wallet holds less than this. 0 = no alert.
  ADD COLUMN hot_low_balance  numeric(78, 0) NOT NULL DEFAULT 0 CHECK (hot_low_balance >= 0);

-- A small hot wallet (~$100-200) must not auto-approve large payouts. Only ever LOWER the limits.
UPDATE assets SET auto_approve_max = LEAST(auto_approve_max, 5000000000),          -- 5 TON
                  hot_daily_cap = 30000000000, hot_low_balance = 5000000000         -- 30 TON/day, alert < 5 TON
 WHERE code = 'TON';
UPDATE assets SET auto_approve_max = LEAST(auto_approve_max, 20000000),            -- 20 USDT
                  hot_daily_cap = 100000000, hot_low_balance = 20000000             -- 100 USDT/day, alert < 20 USDT
 WHERE code = 'USDT';
-- PAISA price is set by the admin: every PAISA withdrawal needs approval until limits are set.
UPDATE assets SET auto_approve_max = 0, hot_daily_cap = 0 WHERE code = 'PAISA';

-- One row: the emergency stop. Starts PAUSED; the admin turns payouts on after funding the wallet.
CREATE TABLE hot_wallet_settings (
  id          boolean PRIMARY KEY DEFAULT true CHECK (id),
  paused      boolean NOT NULL DEFAULT true,
  updated_by  text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO hot_wallet_settings (id, paused, updated_by) VALUES (true, true, 'migration');

-- When the system (not an admin) approved a withdrawal; counts toward hot_daily_cap.
ALTER TABLE withdrawals ADD COLUMN auto_approved_at timestamptz;
CREATE INDEX withdrawals_auto_approved_idx ON withdrawals (asset, auto_approved_at) WHERE auto_approved_at IS NOT NULL;
