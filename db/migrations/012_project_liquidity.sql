-- Sepex One: project liquidity accounts (phase 2 of "project pools").
--
-- A listed project keeps its own token + USDT inside the exchange in a SEPARATE ledger owner,
-- ('system', 'pl:<listing public_id>'), one per market. The market-maker bot quotes that market from this
-- account only, so the project's money never mixes with the exchange's or another project's.
--
--   * The project owner moves funds in and out from their own exchange balance (ledger 'project_liquidity').
--   * reserve_quote: USDT the owner cannot take out while the market runs. It is there so users can always
--     sell back to the bot. The bot itself may spend it on buy orders; that is its purpose.
--   * Exit: the owner asks to leave. The market then runs "sell only" for exit_notice_days (default 7):
--     the bot only buys, so holders can still sell. After that the bot stops and the owner may take out
--     everything, the reserve included.
--   * daily_buy_cap_quote: optional limit on how much USDT the bot spends buying in 24 hours (0 = none).
--   * skew_max_bps: optional price lean (0 = off). When the account holds mostly token the bot quotes a
--     little lower, mostly USDT a little higher, at most this many bps away from the reference price.
-- Every move is public (project_liquidity_moves), optionally with the on-chain deposit it came from.

ALTER TABLE ledger_transactions DROP CONSTRAINT ledger_transactions_type_check;
ALTER TABLE ledger_transactions ADD CONSTRAINT ledger_transactions_type_check CHECK (type IN (
  'deposit', 'withdrawal_request', 'withdrawal_complete', 'withdrawal_cancel',
  'order_lock', 'order_unlock', 'trade', 'fee',
  'stake', 'unstake', 'staking_reward', 'admin_adjustment', 'test',
  'internal_transfer', 'project_liquidity'));

-- Which ledger owner the bot quotes a market from. 'market_maker' = the exchange's own bot account.
ALTER TABLE mm_markets ADD COLUMN owner_id text NOT NULL DEFAULT 'market_maker'
  CHECK (owner_id = 'market_maker' OR owner_id ~ '^pl:[A-Za-z0-9_-]{1,64}$');

CREATE TABLE project_liquidity (
  market               text PRIMARY KEY REFERENCES markets(symbol),
  listing_id           text NOT NULL UNIQUE REFERENCES project_listings(public_id),
  owner_uid            text NOT NULL CHECK (length(owner_uid) BETWEEN 1 AND 128),
  account_id           text NOT NULL UNIQUE CHECK (account_id ~ '^pl:[A-Za-z0-9_-]{1,64}$'),
  reserve_quote        numeric(78, 0) NOT NULL DEFAULT 0 CHECK (reserve_quote >= 0),
  daily_buy_cap_quote  numeric(78, 0) NOT NULL DEFAULT 0 CHECK (daily_buy_cap_quote >= 0),
  skew_max_bps         int NOT NULL DEFAULT 0 CHECK (skew_max_bps BETWEEN 0 AND 2000),
  exit_notice_days     int NOT NULL DEFAULT 7 CHECK (exit_notice_days BETWEEN 1 AND 90),
  exit_requested_at    timestamptz,
  sell_only_until      timestamptz,            -- set while an exit runs; after it the bot stops
  updated_by           text NOT NULL,
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CHECK ((exit_requested_at IS NULL) = (sell_only_until IS NULL))
);
CREATE INDEX project_liquidity_owner_idx ON project_liquidity (owner_uid);

CREATE TABLE project_liquidity_history (
  id          bigserial PRIMARY KEY,
  market      text NOT NULL,
  old_row     jsonb,
  new_row     jsonb NOT NULL,
  changed_by  text NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION project_liquidity_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO project_liquidity_history (market, old_row, new_row, changed_by)
  VALUES (NEW.market, CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END, to_jsonb(NEW), NEW.updated_by);
  RETURN NEW;
END $$;

CREATE TRIGGER project_liquidity_audit_trg AFTER INSERT OR UPDATE ON project_liquidity
  FOR EACH ROW EXECUTE FUNCTION project_liquidity_audit();
CREATE TRIGGER project_liquidity_no_delete BEFORE DELETE ON project_liquidity
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();

-- Public log of money in and out of a project account.
CREATE TABLE project_liquidity_moves (
  id                bigserial PRIMARY KEY,
  market            text NOT NULL REFERENCES project_liquidity(market),
  direction         text NOT NULL CHECK (direction IN ('in', 'out')),
  asset             text NOT NULL REFERENCES assets(code),
  amount            numeric(78, 0) NOT NULL CHECK (amount > 0),
  chain_deposit_id  bigint REFERENCES chain_deposits(id),   -- the on-chain deposit the owner points to as proof
  ledger_tx_id      bigint NOT NULL REFERENCES ledger_transactions(id),
  by_uid            text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX project_liquidity_moves_market_idx ON project_liquidity_moves (market, id DESC);
CREATE TRIGGER project_liquidity_moves_append_only BEFORE UPDATE OR DELETE ON project_liquidity_moves
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();
-- one on-chain deposit can back only one move
CREATE UNIQUE INDEX project_liquidity_moves_proof_idx ON project_liquidity_moves (chain_deposit_id) WHERE chain_deposit_id IS NOT NULL;
