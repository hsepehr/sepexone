-- Sepex One: double-entry ledger (phase 1)
--
-- Invariants enforced by the database itself, not only by application code:
--   1. Every ledger transaction balances: for each asset, the sum of its entries is exactly 0
--      (deferred constraint trigger, checked at COMMIT).
--   2. An account's balance only ever changes through a ledger entry
--      (balance is maintained by a trigger; direct UPDATEs of balance are rejected).
--   3. User accounts can never go negative (CHECK constraint).
--   4. Ledger history is append-only (UPDATE / DELETE on entries and transactions are rejected).
--   5. Each business event is recorded at most once (UNIQUE idempotency_key).
-- Amounts are integers in the asset's smallest unit (nano, wei). Never floats.

CREATE TABLE assets (
  code              text PRIMARY KEY CHECK (code ~ '^[A-Z0-9]{2,16}$'),
  name              text NOT NULL,
  chain             text NOT NULL CHECK (chain IN ('TON', 'BSC', 'INTERNAL')),
  decimals          int  NOT NULL CHECK (decimals BETWEEN 0 AND 18),
  contract_address  text,
  is_active         boolean NOT NULL DEFAULT true,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE accounts (
  id              bigserial PRIMARY KEY,
  owner_type      text NOT NULL CHECK (owner_type IN ('user', 'system')),
  owner_id        text NOT NULL CHECK (length(owner_id) BETWEEN 1 AND 128),
  asset           text NOT NULL REFERENCES assets(code),
  kind            text NOT NULL CHECK (kind IN ('available', 'locked', 'staked', 'system')),
  sub             text NOT NULL DEFAULT '',          -- e.g. staking plan id
  balance         numeric(78, 0) NOT NULL DEFAULT 0,
  allow_negative  boolean NOT NULL DEFAULT false,    -- only system "external world" accounts
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_type, owner_id, asset, kind, sub),
  CHECK (allow_negative OR balance >= 0),
  CHECK (NOT allow_negative OR owner_type = 'system')
);

CREATE TABLE ledger_transactions (
  id               bigserial PRIMARY KEY,
  idempotency_key  text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 8 AND 200),
  type             text NOT NULL CHECK (type IN (
                     'deposit', 'withdrawal_request', 'withdrawal_complete', 'withdrawal_cancel',
                     'order_lock', 'order_unlock', 'trade', 'fee',
                     'stake', 'unstake', 'staking_reward', 'admin_adjustment', 'test')),
  reference        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by       text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ledger_entries (
  id             bigserial PRIMARY KEY,
  tx_id          bigint NOT NULL REFERENCES ledger_transactions(id),
  account_id     bigint NOT NULL REFERENCES accounts(id),
  asset          text NOT NULL REFERENCES assets(code),
  amount         numeric(78, 0) NOT NULL CHECK (amount <> 0),
  balance_after  numeric(78, 0),
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ledger_entries_tx_idx ON ledger_entries (tx_id);
CREATE INDEX ledger_entries_account_idx ON ledger_entries (account_id, id);

-- (2) Balance moves only through entries --------------------------------------------------
CREATE FUNCTION ledger_apply_entry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  acc_asset text;
BEGIN
  SELECT asset INTO acc_asset FROM accounts WHERE id = NEW.account_id FOR UPDATE;
  IF acc_asset IS NULL THEN
    RAISE EXCEPTION 'ledger: account % does not exist', NEW.account_id;
  END IF;
  IF acc_asset <> NEW.asset THEN
    RAISE EXCEPTION 'ledger: entry asset % does not match account asset %', NEW.asset, acc_asset;
  END IF;

  PERFORM set_config('sepex.ledger_apply', 'on', true);
  UPDATE accounts
     SET balance = balance + NEW.amount, updated_at = now()
   WHERE id = NEW.account_id
  RETURNING balance INTO NEW.balance_after;
  PERFORM set_config('sepex.ledger_apply', 'off', true);
  RETURN NEW;
END $$;

CREATE TRIGGER ledger_entries_apply
  BEFORE INSERT ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_apply_entry();

CREATE FUNCTION accounts_guard_balance() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.balance <> 0 THEN
      RAISE EXCEPTION 'ledger: accounts must be created with balance 0';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.balance IS DISTINCT FROM OLD.balance
     AND coalesce(current_setting('sepex.ledger_apply', true), 'off') <> 'on' THEN
    RAISE EXCEPTION 'ledger: balance can only change through ledger entries';
  END IF;
  IF NEW.asset <> OLD.asset OR NEW.owner_type <> OLD.owner_type OR NEW.owner_id <> OLD.owner_id
     OR NEW.kind <> OLD.kind OR NEW.sub <> OLD.sub OR NEW.allow_negative <> OLD.allow_negative THEN
    RAISE EXCEPTION 'ledger: account identity is immutable';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER accounts_guard
  BEFORE INSERT OR UPDATE ON accounts
  FOR EACH ROW EXECUTE FUNCTION accounts_guard_balance();

CREATE FUNCTION ledger_forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger: % on % is not allowed (append-only)', TG_OP, TG_TABLE_NAME;
END $$;

CREATE TRIGGER accounts_no_delete BEFORE DELETE ON accounts
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();
CREATE TRIGGER ledger_entries_append_only BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();
CREATE TRIGGER ledger_transactions_append_only BEFORE UPDATE OR DELETE ON ledger_transactions
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();
CREATE TRIGGER ledger_entries_no_truncate BEFORE TRUNCATE ON ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION ledger_forbid_change();
CREATE TRIGGER ledger_transactions_no_truncate BEFORE TRUNCATE ON ledger_transactions
  FOR EACH STATEMENT EXECUTE FUNCTION ledger_forbid_change();

-- (1) Every transaction sums to zero per asset, checked at COMMIT ---------------------------
CREATE FUNCTION ledger_check_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  bad record;
  entry_count int;
BEGIN
  SELECT count(*) INTO entry_count FROM ledger_entries WHERE tx_id = NEW.tx_id;
  IF entry_count < 2 THEN
    RAISE EXCEPTION 'ledger: transaction % has fewer than 2 entries', NEW.tx_id;
  END IF;
  SELECT asset, sum(amount) AS total INTO bad
    FROM ledger_entries
   WHERE tx_id = NEW.tx_id
   GROUP BY asset
  HAVING sum(amount) <> 0
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'ledger: transaction % is unbalanced for % (sum %)', NEW.tx_id, bad.asset, bad.total;
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER ledger_entries_balanced
  AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_check_balanced();

-- Reconciliation views ---------------------------------------------------------------------
-- Must always return zero rows.
CREATE VIEW ledger_unbalanced_assets AS
  SELECT asset, sum(balance) AS total FROM accounts GROUP BY asset HAVING sum(balance) <> 0;

-- Must always return zero rows: stored balance equals the sum of the account's entries.
CREATE VIEW ledger_balance_drift AS
  SELECT a.id, a.balance, coalesce(sum(e.amount), 0) AS entries_total
    FROM accounts a LEFT JOIN ledger_entries e ON e.account_id = a.id
   GROUP BY a.id, a.balance
  HAVING a.balance <> coalesce(sum(e.amount), 0);

-- Markets and virtual-pool (market maker) configuration --------------------------------------
CREATE TABLE markets (
  symbol          text PRIMARY KEY CHECK (symbol ~ '^[A-Z0-9]{2,16}/[A-Z0-9]{2,16}$'),
  base_asset      text NOT NULL REFERENCES assets(code),
  quote_asset     text NOT NULL REFERENCES assets(code),
  price_tick      numeric(78, 0) NOT NULL CHECK (price_tick > 0),   -- quote units per base unit step
  min_order_base  numeric(78, 0) NOT NULL CHECK (min_order_base > 0),
  maker_fee_bps   int NOT NULL DEFAULT 10 CHECK (maker_fee_bps BETWEEN 0 AND 1000),
  taker_fee_bps   int NOT NULL DEFAULT 20 CHECK (taker_fee_bps BETWEEN 0 AND 1000),
  status          text NOT NULL DEFAULT 'halted' CHECK (status IN ('active', 'halted')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (base_asset <> quote_asset)
);

CREATE TABLE market_maker_config (
  market                  text PRIMARY KEY REFERENCES markets(symbol),
  enabled                 boolean NOT NULL DEFAULT false,
  virtual_base_reserve    numeric(78, 0) NOT NULL CHECK (virtual_base_reserve > 0),   -- x, smallest units
  virtual_quote_reserve   numeric(78, 0) NOT NULL CHECK (virtual_quote_reserve > 0),  -- y, smallest units
  spread_bps              int NOT NULL DEFAULT 50 CHECK (spread_bps BETWEEN 0 AND 5000),
  levels_per_side         int NOT NULL DEFAULT 10 CHECK (levels_per_side BETWEEN 1 AND 50),
  daily_sell_cap_quote    numeric(78, 0) NOT NULL DEFAULT 0 CHECK (daily_sell_cap_quote >= 0),
  -- max quote the bot may pay out per UTC day when users sell to it; 0 = bot does not buy
  updated_by              text NOT NULL,
  updated_at              timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE market_maker_config_history (
  id          bigserial PRIMARY KEY,
  market      text NOT NULL,
  old_config  jsonb,
  new_config  jsonb NOT NULL,
  changed_by  text NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION market_maker_config_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO market_maker_config_history (market, old_config, new_config, changed_by)
  VALUES (NEW.market,
          CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END,
          to_jsonb(NEW), NEW.updated_by);
  RETURN NEW;
END $$;

CREATE TRIGGER market_maker_config_audit_trg
  AFTER INSERT OR UPDATE ON market_maker_config
  FOR EACH ROW EXECUTE FUNCTION market_maker_config_audit();

-- Seed data ----------------------------------------------------------------------------------
-- Verify contract addresses before enabling anything on mainnet.
INSERT INTO assets (code, name, chain, decimals, contract_address) VALUES
  ('TON',   'Toncoin',        'TON', 9, NULL),
  ('USDT',  'Tether USD (TON)', 'TON', 6, 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs'),
  ('PAISA', 'PAISA',          'TON', 9, 'EQAu7zBy4Th0fZ5qe8jRZhFn0bh_XV1CFEdUQqEhUfwKy9LY');

-- Prices are quote smallest-units per 1 whole base token. Markets start halted.
INSERT INTO markets (symbol, base_asset, quote_asset, price_tick, min_order_base) VALUES
  ('PAISA/USDT', 'PAISA', 'USDT', 1, 1000000000000),   -- tick 0.000001 USDT, min 1,000 PAISA
  ('TON/USDT',   'TON',   'USDT', 100, 100000000);     -- tick 0.0001 USDT, min 0.1 TON

-- Virtual pool for PAISA/USDT: x = 10,000,000 PAISA, y = 10,000 USDT  => start price 0.001 USDT.
INSERT INTO market_maker_config
  (market, enabled, virtual_base_reserve, virtual_quote_reserve, daily_sell_cap_quote, updated_by)
VALUES
  ('PAISA/USDT', false, 10000000000000000, 10000000000, 500000000, 'migration');
  -- 10,000,000 * 1e9 PAISA units, 10,000 * 1e6 USDT units, daily cap 500 USDT (adjust in admin panel)
