-- Sepex One: market-maker bot for the internal spot order book.
--
-- The bot is ONE internal ledger owner, ('system', 'market_maker'). An admin funds it from their own
-- exchange balance (admin_adjustment), exactly like the virtual pool's inventory. The bot then rests
-- real POST_ONLY limit orders around a reference price. It never sends market / IOC orders, so it
-- never takes liquidity and never trades with itself: every bot trade has a real user on the other side.
-- No on-chain funds are touched.

-- Settings per market. Starts switched off; amounts are smallest units like everywhere else.
CREATE TABLE mm_markets (
  market              text PRIMARY KEY REFERENCES markets(symbol),
  enabled             boolean NOT NULL DEFAULT false,
  price_source        text NOT NULL DEFAULT 'stonfi' CHECK (price_source IN ('stonfi', 'amm', 'manual')),
  manual_price        numeric(78, 0) CHECK (manual_price > 0),        -- quote units per 1 whole base
  spread_bps          int NOT NULL DEFAULT 100 CHECK (spread_bps BETWEEN 2 AND 5000),      -- best ask - best bid
  level_step_bps      int NOT NULL DEFAULT 50  CHECK (level_step_bps BETWEEN 1 AND 5000),  -- gap between levels
  levels              int NOT NULL DEFAULT 5   CHECK (levels BETWEEN 1 AND 20),            -- per side
  order_size          numeric(78, 0) NOT NULL DEFAULT 0 CHECK (order_size >= 0),          -- base units per level
  bid_budget_quote    numeric(78, 0) NOT NULL DEFAULT 0 CHECK (bid_budget_quote >= 0),    -- max quote in bids; 0 = no bids
  ask_budget_base     numeric(78, 0) NOT NULL DEFAULT 0 CHECK (ask_budget_base >= 0),     -- max base in asks; 0 = no asks
  max_base_inventory  numeric(78, 0) NOT NULL DEFAULT 0 CHECK (max_base_inventory >= 0),  -- stop buying at/above; 0 = no limit
  min_base_inventory  numeric(78, 0) NOT NULL DEFAULT 0 CHECK (min_base_inventory >= 0),  -- stop selling at/below
  requote_bps         int NOT NULL DEFAULT 30  CHECK (requote_bps BETWEEN 1 AND 5000),   -- move orders when the price moved this much
  max_jump_bps        int NOT NULL DEFAULT 1000 CHECK (max_jump_bps BETWEEN 10 AND 10000), -- bigger jumps pull the orders until confirmed
  updated_by          text NOT NULL,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (price_source <> 'manual' OR manual_price IS NOT NULL),
  CHECK (NOT enabled OR order_size > 0)
);

CREATE TABLE mm_markets_history (
  id          bigserial PRIMARY KEY,
  market      text NOT NULL,
  old_row     jsonb,
  new_row     jsonb NOT NULL,
  changed_by  text NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION mm_markets_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO mm_markets_history (market, old_row, new_row, changed_by)
  VALUES (NEW.market, CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END, to_jsonb(NEW), NEW.updated_by);
  RETURN NEW;
END $$;

CREATE TRIGGER mm_markets_audit_trg AFTER INSERT OR UPDATE ON mm_markets
  FOR EACH ROW EXECUTE FUNCTION mm_markets_audit();
CREATE TRIGGER mm_markets_no_delete BEFORE DELETE ON mm_markets
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();

-- What the bot is doing now, per market (written by the bot, read by the admin panel).
CREATE TABLE mm_status (
  market            text PRIMARY KEY REFERENCES markets(symbol),
  state             text NOT NULL,          -- off | quoting | stale | no_price | price_jump | market_closed | error
  message           text,
  ref_price         numeric(78, 0),         -- last accepted reference price
  ref_at            timestamptz,
  quoted_price      numeric(78, 0),         -- price the current ladder is built around
  pending_price     numeric(78, 0),         -- a big jump waiting for confirmation
  pending_count     int NOT NULL DEFAULT 0,
  bids              int NOT NULL DEFAULT 0,
  asks              int NOT NULL DEFAULT 0,
  updated_at        timestamptz NOT NULL DEFAULT now()
);

-- Only one bot process quotes at a time, even if two signer instances run during a deploy.
CREATE TABLE mm_runner (
  id           boolean PRIMARY KEY DEFAULT true CHECK (id),
  holder       text NOT NULL,
  lease_until  timestamptz NOT NULL,
  heartbeat_at timestamptz NOT NULL DEFAULT now(),
  version      text
);
