-- Sepex One phase 3: generic spot order book and matching engine.
-- Works for any market an admin lists (base/quote are rows in `assets`).
-- Money still moves only through ledger_transactions / ledger_entries (001):
--   order placed   -> 'order_lock'   available -> locked/spot
--   fill           -> 'trade'        locked/spot of both sides -> available of the other side (+ fees)
--   cancel / done  -> 'order_unlock' locked/spot -> available

-- Market parameters -------------------------------------------------------------------------
ALTER TABLE markets
  ADD COLUMN qty_step        numeric(78, 0) NOT NULL DEFAULT 1 CHECK (qty_step > 0),        -- base units lot size
  ADD COLUMN max_order_base  numeric(78, 0) NOT NULL DEFAULT 0 CHECK (max_order_base >= 0), -- 0 = no limit
  ADD COLUMN min_notional    numeric(78, 0) NOT NULL DEFAULT 0 CHECK (min_notional >= 0),   -- quote units
  ADD COLUMN max_open_orders int NOT NULL DEFAULT 200 CHECK (max_open_orders BETWEEN 1 AND 10000),
  ADD COLUMN display_order   int NOT NULL DEFAULT 100,
  ADD COLUMN updated_by      text NOT NULL DEFAULT 'migration',
  ADD COLUMN updated_at      timestamptz NOT NULL DEFAULT now();

ALTER TABLE markets DROP CONSTRAINT markets_status_check;
ALTER TABLE markets ADD CONSTRAINT markets_status_check
  CHECK (status IN ('active', 'cancel_only', 'halted'));

UPDATE markets SET qty_step = 1000000000, min_notional = 100000, display_order = 1
 WHERE symbol = 'PAISA/USDT';   -- lot 1 PAISA, min order value 0.1 USDT
UPDATE markets SET qty_step = 1000000, min_notional = 100000, display_order = 2
 WHERE symbol = 'TON/USDT';     -- lot 0.001 TON, min order value 0.1 USDT

-- Every change to a market is kept.
CREATE TABLE markets_history (
  id          bigserial PRIMARY KEY,
  symbol      text NOT NULL,
  old_row     jsonb,
  new_row     jsonb NOT NULL,
  changed_by  text NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION markets_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.base_asset <> OLD.base_asset OR NEW.quote_asset <> OLD.quote_asset) THEN
    RAISE EXCEPTION 'markets: base/quote asset of a market cannot change';
  END IF;
  INSERT INTO markets_history (symbol, old_row, new_row, changed_by)
  VALUES (NEW.symbol, CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END, to_jsonb(NEW), NEW.updated_by);
  RETURN NEW;
END $$;

CREATE TRIGGER markets_audit_trg AFTER INSERT OR UPDATE ON markets
  FOR EACH ROW EXECUTE FUNCTION markets_audit();
CREATE TRIGGER markets_no_delete BEFORE DELETE ON markets
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();

-- Same for assets (admins can list new tokens).
CREATE TABLE assets_history (
  id          bigserial PRIMARY KEY,
  code        text NOT NULL,
  old_row     jsonb,
  new_row     jsonb NOT NULL,
  changed_by  text NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE assets ADD COLUMN updated_by text NOT NULL DEFAULT 'migration';

CREATE FUNCTION assets_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.decimals <> OLD.decimals OR NEW.chain <> OLD.chain
     OR NEW.contract_address IS DISTINCT FROM OLD.contract_address) THEN
    RAISE EXCEPTION 'assets: decimals, chain and contract of a listed asset cannot change';
  END IF;
  INSERT INTO assets_history (code, old_row, new_row, changed_by)
  VALUES (NEW.code, CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END, to_jsonb(NEW), NEW.updated_by);
  RETURN NEW;
END $$;

CREATE TRIGGER assets_audit_trg AFTER INSERT OR UPDATE ON assets
  FOR EACH ROW EXECUTE FUNCTION assets_audit();
CREATE TRIGGER assets_no_delete BEFORE DELETE ON assets
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();
CREATE UNIQUE INDEX assets_contract_unique ON assets (chain, contract_address) WHERE contract_address IS NOT NULL;

-- Orders ------------------------------------------------------------------------------------
CREATE TABLE orders (
  id               bigserial PRIMARY KEY,
  public_id        uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  owner_type       text NOT NULL DEFAULT 'user' CHECK (owner_type IN ('user', 'system')),
  owner_id         text NOT NULL CHECK (length(owner_id) BETWEEN 1 AND 128),
  client_order_id  text CHECK (client_order_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  market           text NOT NULL REFERENCES markets(symbol),
  side             text NOT NULL CHECK (side IN ('buy', 'sell')),
  type             text NOT NULL CHECK (type IN ('limit', 'market')),
  tif              text NOT NULL DEFAULT 'GTC' CHECK (tif IN ('GTC', 'IOC', 'POST_ONLY')),
  price            numeric(78, 0) CHECK (price > 0),          -- quote units per 1 whole base; NULL for market
  base_qty         numeric(78, 0) CHECK (base_qty > 0),        -- NULL only for a market buy by quote
  quote_budget     numeric(78, 0) CHECK (quote_budget > 0),    -- market buy: max quote to spend
  filled_base      numeric(78, 0) NOT NULL DEFAULT 0 CHECK (filled_base >= 0),
  filled_quote     numeric(78, 0) NOT NULL DEFAULT 0 CHECK (filled_quote >= 0),
  fee_paid         numeric(78, 0) NOT NULL DEFAULT 0 CHECK (fee_paid >= 0),
  locked_asset     text NOT NULL REFERENCES assets(code),
  locked_total     numeric(78, 0) NOT NULL CHECK (locked_total > 0),
  locked_remaining numeric(78, 0) NOT NULL CHECK (locked_remaining >= 0),
  status           text NOT NULL DEFAULT 'open'
                   CHECK (status IN ('open', 'partially_filled', 'filled', 'cancelled')),
  cancel_reason    text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK ((type = 'limit') = (price IS NOT NULL)),
  CHECK (base_qty IS NOT NULL OR (type = 'market' AND side = 'buy' AND quote_budget IS NOT NULL)),
  CHECK (base_qty IS NULL OR filled_base <= base_qty),
  CHECK (locked_remaining <= locked_total),
  CHECK (type = 'limit' OR tif = 'IOC'),
  -- a finished order holds nothing
  CHECK (status IN ('open', 'partially_filled') OR locked_remaining = 0)
);
CREATE UNIQUE INDEX orders_client_id_unique ON orders (owner_type, owner_id, client_order_id)
  WHERE client_order_id IS NOT NULL;
-- the book: resting orders by price-time priority
CREATE INDEX orders_book_bids ON orders (market, price DESC, id) WHERE status IN ('open', 'partially_filled') AND side = 'buy';
CREATE INDEX orders_book_asks ON orders (market, price ASC, id) WHERE status IN ('open', 'partially_filled') AND side = 'sell';
CREATE INDEX orders_owner_idx ON orders (owner_type, owner_id, id DESC);

-- Orders can only move forward; identity fields never change; fills only grow.
CREATE FUNCTION orders_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.owner_type <> OLD.owner_type OR NEW.owner_id <> OLD.owner_id OR NEW.market <> OLD.market
     OR NEW.side <> OLD.side OR NEW.type <> OLD.type OR NEW.price IS DISTINCT FROM OLD.price
     OR NEW.base_qty IS DISTINCT FROM OLD.base_qty OR NEW.quote_budget IS DISTINCT FROM OLD.quote_budget
     OR NEW.locked_asset <> OLD.locked_asset OR NEW.locked_total <> OLD.locked_total
     OR NEW.public_id <> OLD.public_id OR NEW.tif <> OLD.tif THEN
    RAISE EXCEPTION 'orders: order terms are immutable';
  END IF;
  IF NEW.filled_base < OLD.filled_base OR NEW.filled_quote < OLD.filled_quote OR NEW.fee_paid < OLD.fee_paid
     OR NEW.locked_remaining > OLD.locked_remaining THEN
    RAISE EXCEPTION 'orders: fills cannot go backwards';
  END IF;
  IF OLD.status IN ('filled', 'cancelled') THEN
    RAISE EXCEPTION 'orders: order % is final', OLD.id;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

CREATE TRIGGER orders_guard_trg BEFORE UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION orders_guard();
CREATE TRIGGER orders_no_delete BEFORE DELETE ON orders FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();

-- Trades ------------------------------------------------------------------------------------
CREATE TABLE trades (
  id               bigserial PRIMARY KEY,
  market           text NOT NULL REFERENCES markets(symbol),
  price            numeric(78, 0) NOT NULL CHECK (price > 0),
  base_amount      numeric(78, 0) NOT NULL CHECK (base_amount > 0),
  quote_amount     numeric(78, 0) NOT NULL CHECK (quote_amount > 0),
  taker_side       text NOT NULL CHECK (taker_side IN ('buy', 'sell')),
  maker_order_id   bigint NOT NULL REFERENCES orders(id),
  taker_order_id   bigint NOT NULL REFERENCES orders(id),
  buyer_fee        numeric(78, 0) NOT NULL CHECK (buyer_fee >= 0),   -- in base
  seller_fee       numeric(78, 0) NOT NULL CHECK (seller_fee >= 0),  -- in quote
  ledger_tx_id     bigint NOT NULL REFERENCES ledger_transactions(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (maker_order_id <> taker_order_id)
);
CREATE INDEX trades_market_idx ON trades (market, id DESC);
CREATE INDEX trades_maker_idx ON trades (maker_order_id);
CREATE INDEX trades_taker_idx ON trades (taker_order_id);

CREATE TRIGGER trades_append_only BEFORE UPDATE OR DELETE ON trades
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();
CREATE TRIGGER trades_no_truncate BEFORE TRUNCATE ON trades
  FOR EACH STATEMENT EXECUTE FUNCTION ledger_forbid_change();

-- Reconciliation: each owner's locked/spot balance equals what their live orders still hold.
-- Must always return zero rows.
CREATE VIEW spot_lock_drift AS
  WITH want AS (
    SELECT owner_type, owner_id, locked_asset AS asset, sum(locked_remaining) AS held
      FROM orders WHERE status IN ('open', 'partially_filled')
     GROUP BY owner_type, owner_id, locked_asset
  ), have AS (
    SELECT owner_type, owner_id, asset, balance FROM accounts WHERE kind = 'locked' AND sub = 'spot'
  )
  SELECT coalesce(w.owner_type, h.owner_type) AS owner_type, coalesce(w.owner_id, h.owner_id) AS owner_id,
         coalesce(w.asset, h.asset) AS asset, coalesce(w.held, 0) AS orders_hold, coalesce(h.balance, 0) AS locked_balance
    FROM want w FULL JOIN have h
      ON h.owner_type = w.owner_type AND h.owner_id = w.owner_id AND h.asset = w.asset
   WHERE coalesce(w.held, 0) <> coalesce(h.balance, 0);

-- Must always return zero rows: the book is never crossed.
CREATE VIEW spot_crossed_books AS
  SELECT b.market, b.best_bid, a.best_ask
    FROM (SELECT market, max(price) AS best_bid FROM orders
           WHERE side = 'buy' AND status IN ('open', 'partially_filled') GROUP BY market) b
    JOIN (SELECT market, min(price) AS best_ask FROM orders
           WHERE side = 'sell' AND status IN ('open', 'partially_filled') GROUP BY market) a
      ON a.market = b.market
   WHERE b.best_bid >= a.best_ask;
