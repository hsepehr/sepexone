-- Sepex One phase 2: verified wallets, on-chain deposits and withdrawals.
-- Every balance change still goes through ledger_transactions / ledger_entries (001).

-- Per-asset limits. Deposits and withdrawals start DISABLED; enable per asset after testing.
ALTER TABLE assets
  ADD COLUMN deposits_enabled     boolean NOT NULL DEFAULT false,
  ADD COLUMN withdrawals_enabled  boolean NOT NULL DEFAULT false,
  ADD COLUMN min_deposit          numeric(78, 0) NOT NULL DEFAULT 0 CHECK (min_deposit >= 0),
  ADD COLUMN min_withdrawal       numeric(78, 0) NOT NULL DEFAULT 0 CHECK (min_withdrawal >= 0),
  ADD COLUMN withdrawal_fee       numeric(78, 0) NOT NULL DEFAULT 0 CHECK (withdrawal_fee >= 0),
  -- per user per rolling 24h; 0 = no withdrawals possible
  ADD COLUMN daily_withdrawal_cap numeric(78, 0) NOT NULL DEFAULT 0 CHECK (daily_withdrawal_cap >= 0),
  -- withdrawals above this need an admin approval; 0 = every withdrawal needs approval
  ADD COLUMN auto_approve_max     numeric(78, 0) NOT NULL DEFAULT 0 CHECK (auto_approve_max >= 0);

UPDATE assets SET min_deposit = 100000000, min_withdrawal = 500000000, withdrawal_fee = 50000000,
                  daily_withdrawal_cap = 1000000000000, auto_approve_max = 100000000000
 WHERE code = 'TON';     -- min dep 0.1, min wd 0.5, fee 0.05, cap 1,000 TON/day, auto <= 100 TON
UPDATE assets SET min_deposit = 1000000, min_withdrawal = 5000000, withdrawal_fee = 300000,
                  daily_withdrawal_cap = 5000000000, auto_approve_max = 500000000
 WHERE code = 'USDT';    -- min dep 1, min wd 5, fee 0.3, cap 5,000 USDT/day, auto <= 500 USDT
UPDATE assets SET min_deposit = 100000000000, min_withdrawal = 1000000000000, withdrawal_fee = 50000000000,
                  daily_withdrawal_cap = 5000000000000000, auto_approve_max = 500000000000000
 WHERE code = 'PAISA';   -- min dep 100, min wd 1,000, fee 50, cap 5,000,000/day, auto <= 500,000

-- Wallets proven by signature (TON Connect ton_proof). A wallet belongs to one account only.
CREATE TABLE wallet_links (
  id           bigserial PRIMARY KEY,
  uid          text NOT NULL,
  chain        text NOT NULL CHECK (chain IN ('TON', 'BSC')),
  address      text NOT NULL,                 -- raw form "0:abcd..."
  public_key   text,
  verified_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (chain, address)
);
CREATE INDEX wallet_links_uid_idx ON wallet_links (uid);

-- Every user has one permanent deposit memo (TON comment).
CREATE TABLE deposit_memos (
  uid         text PRIMARY KEY,
  memo        text NOT NULL UNIQUE CHECK (memo ~ '^SX[A-Z2-7]{10}$'),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE chain_cursors (
  name        text PRIMARY KEY,
  value       text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE chain_deposits (
  id             bigserial PRIMARY KEY,
  chain          text NOT NULL,
  tx_hash        text NOT NULL,
  lt             numeric(30, 0),
  asset          text REFERENCES assets(code),
  amount         numeric(78, 0) NOT NULL CHECK (amount >= 0),
  from_address   text,
  memo           text,
  uid            text,
  status         text NOT NULL CHECK (status IN ('credited', 'unmatched', 'below_minimum', 'disabled_asset', 'manual_credited')),
  ledger_tx_id   bigint REFERENCES ledger_transactions(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (chain, tx_hash, asset)
);
CREATE INDEX chain_deposits_uid_idx ON chain_deposits (uid, id DESC);
CREATE INDEX chain_deposits_status_idx ON chain_deposits (status) WHERE status <> 'credited';

CREATE TABLE blocked_addresses (
  address     text PRIMARY KEY,                -- raw form
  reason      text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE withdrawals (
  id             bigserial PRIMARY KEY,
  public_id      text NOT NULL UNIQUE,
  uid            text NOT NULL,
  asset          text NOT NULL REFERENCES assets(code),
  amount         numeric(78, 0) NOT NULL CHECK (amount > 0),     -- gross, locked from the user
  fee            numeric(78, 0) NOT NULL CHECK (fee >= 0),
  net_amount     numeric(78, 0) NOT NULL CHECK (net_amount > 0),
  to_address     text NOT NULL,                                   -- raw form
  to_verified    boolean NOT NULL,                                -- destination is one of the user's proven wallets
  status         text NOT NULL CHECK (status IN (
                   'pending_delay',  -- waiting out the security delay (unverified destination)
                   'review',         -- needs an admin decision
                   'approved',       -- queued for the signer
                   'signing',        -- signed BOC stored, being broadcast / confirmed
                   'completed',
                   'failed',         -- needs an admin decision; funds stay locked
                   'cancelled', 'rejected')),
  available_at   timestamptz NOT NULL DEFAULT now(),
  seqno          bigint,
  valid_until    bigint,
  signed_boc     text,
  ext_msg_hash   text,
  tx_hash        text,
  error          text,
  reviewed_by    text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (net_amount + fee = amount)
);
CREATE INDEX withdrawals_uid_idx ON withdrawals (uid, id DESC);
CREATE INDEX withdrawals_status_idx ON withdrawals (status, id) WHERE status NOT IN ('completed', 'cancelled', 'rejected');
-- Only one withdrawal per hot wallet may be in flight (seqno safety).
CREATE UNIQUE INDEX withdrawals_one_in_flight ON withdrawals ((true)) WHERE status = 'signing';

CREATE TABLE withdrawal_events (
  id             bigserial PRIMARY KEY,
  withdrawal_id  bigint NOT NULL REFERENCES withdrawals(id),
  from_status    text,
  to_status      text NOT NULL,
  actor          text NOT NULL,
  note           text,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION withdrawals_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  allowed boolean;
BEGIN
  IF NEW.uid <> OLD.uid OR NEW.asset <> OLD.asset OR NEW.amount <> OLD.amount OR NEW.fee <> OLD.fee
     OR NEW.net_amount <> OLD.net_amount OR NEW.to_address <> OLD.to_address OR NEW.public_id <> OLD.public_id THEN
    RAISE EXCEPTION 'withdrawals: amount, asset, owner and destination are immutable';
  END IF;
  IF NEW.status <> OLD.status THEN
    allowed := (OLD.status, NEW.status) IN (
      ('pending_delay', 'approved'), ('pending_delay', 'review'), ('pending_delay', 'cancelled'), ('pending_delay', 'rejected'),
      ('review', 'approved'), ('review', 'rejected'), ('review', 'cancelled'),
      ('approved', 'signing'), ('approved', 'rejected'),
      ('signing', 'completed'), ('signing', 'failed'), ('signing', 'approved'),
      ('failed', 'approved'), ('failed', 'rejected'), ('failed', 'completed'));
    IF NOT allowed THEN
      RAISE EXCEPTION 'withdrawals: transition % -> % is not allowed', OLD.status, NEW.status;
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

CREATE TRIGGER withdrawals_guard_trg BEFORE UPDATE ON withdrawals
  FOR EACH ROW EXECUTE FUNCTION withdrawals_guard();
CREATE TRIGGER withdrawals_no_delete BEFORE DELETE ON withdrawals
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();
CREATE TRIGGER withdrawal_events_append_only BEFORE UPDATE OR DELETE ON withdrawal_events
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();
CREATE TRIGGER chain_deposits_no_delete BEFORE DELETE ON chain_deposits
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();
