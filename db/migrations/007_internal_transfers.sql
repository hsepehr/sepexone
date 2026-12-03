-- Sepex One: internal transfers between users (like Binance "internal transfer").
--
-- A transfer moves an asset from one user's `available` balance to another user's `available`
-- balance in ONE balanced ledger transaction (type 'internal_transfer'). Nothing touches the chain:
-- it is instant and has no network fee. The rules of 001 still hold (sum to zero, no negatives,
-- append-only history).
--
-- Everything starts SWITCHED OFF: the admin turns transfers on globally and per asset.

ALTER TABLE ledger_transactions DROP CONSTRAINT ledger_transactions_type_check;
ALTER TABLE ledger_transactions ADD CONSTRAINT ledger_transactions_type_check CHECK (type IN (
  'deposit', 'withdrawal_request', 'withdrawal_complete', 'withdrawal_cancel',
  'order_lock', 'order_unlock', 'trade', 'fee',
  'stake', 'unstake', 'staking_reward', 'admin_adjustment', 'test',
  'internal_transfer'));

-- Short public account number a user can share instead of an email or a wallet address.
-- Random 8 digits (not sequential, so it does not reveal how many users exist).
CREATE TABLE user_account_numbers (
  uid         text PRIMARY KEY CHECK (length(uid) BETWEEN 1 AND 128),
  account_no  text NOT NULL UNIQUE CHECK (account_no ~ '^[1-9][0-9]{7}$'),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER user_account_numbers_append_only BEFORE UPDATE OR DELETE ON user_account_numbers
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();

-- One row: the global switch and the per-user count limit.
CREATE TABLE internal_transfer_settings (
  id                  boolean PRIMARY KEY DEFAULT true CHECK (id),
  enabled             boolean NOT NULL DEFAULT false,
  max_per_day         int NOT NULL DEFAULT 20 CHECK (max_per_day BETWEEN 1 AND 1000),  -- per sender, rolling 24h
  updated_by          text NOT NULL,
  updated_at          timestamptz NOT NULL DEFAULT now()
);
INSERT INTO internal_transfer_settings (id, enabled, updated_by) VALUES (true, false, 'migration');

-- Per-asset limits, kept apart from `assets` so listing / renaming tokens never collides with it.
CREATE TABLE internal_transfer_assets (
  asset       text PRIMARY KEY REFERENCES assets(code) ON UPDATE CASCADE ON DELETE CASCADE,
  enabled     boolean NOT NULL DEFAULT false,
  min_amount  numeric(78, 0) NOT NULL DEFAULT 0 CHECK (min_amount >= 0),
  daily_cap   numeric(78, 0) NOT NULL DEFAULT 0 CHECK (daily_cap >= 0),   -- per sender, rolling 24h; 0 = none allowed
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Start every listed asset with the same daily cap as its withdrawals; still switched off.
INSERT INTO internal_transfer_assets (asset, enabled, min_amount, daily_cap, updated_by)
SELECT code, false, min_deposit, daily_withdrawal_cap, 'migration' FROM assets;

CREATE TABLE internal_transfer_settings_history (
  id          bigserial PRIMARY KEY,
  scope       text NOT NULL,                 -- 'global' or the asset code
  old_row     jsonb,
  new_row     jsonb NOT NULL,
  changed_by  text NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION internal_transfer_settings_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO internal_transfer_settings_history (scope, old_row, new_row, changed_by)
  VALUES (coalesce(to_jsonb(NEW) ->> 'asset', 'global'),
          CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END, to_jsonb(NEW), NEW.updated_by);
  RETURN NEW;
END $$;

CREATE TRIGGER internal_transfer_settings_audit_trg AFTER UPDATE ON internal_transfer_settings
  FOR EACH ROW EXECUTE FUNCTION internal_transfer_settings_audit();
CREATE TRIGGER internal_transfer_assets_audit_trg AFTER INSERT OR UPDATE ON internal_transfer_assets
  FOR EACH ROW EXECUTE FUNCTION internal_transfer_settings_audit();

-- The transfers themselves. Append-only; the money is in ledger_entries (ledger_tx_id).
CREATE TABLE internal_transfers (
  id              bigserial PRIMARY KEY,
  public_id       text NOT NULL UNIQUE,
  from_uid        text NOT NULL,
  to_uid          text NOT NULL,
  asset           text NOT NULL REFERENCES assets(code) ON UPDATE CASCADE,
  amount          numeric(78, 0) NOT NULL CHECK (amount > 0),
  recipient_via   text NOT NULL CHECK (recipient_via IN ('account', 'email', 'telegram', 'wallet')),
  from_label      text NOT NULL,             -- masked names shown in history, e.g. "Mu***l"
  to_label        text NOT NULL,
  from_account_no text NOT NULL,
  to_account_no   text NOT NULL,
  note            text CHECK (note IS NULL OR length(note) <= 140),
  ledger_tx_id    bigint NOT NULL UNIQUE REFERENCES ledger_transactions(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (from_uid <> to_uid)
);
CREATE INDEX internal_transfers_from_idx ON internal_transfers (from_uid, created_at DESC);
CREATE INDEX internal_transfers_to_idx ON internal_transfers (to_uid, created_at DESC);
CREATE TRIGGER internal_transfers_append_only BEFORE UPDATE OR DELETE ON internal_transfers
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();
