-- Sepex One phase 4: virtual constant-product pool (x * y = k) inside the spot market.
--
-- The pool is a second source of liquidity next to the order book. Every taker order trades with
-- whichever is cheaper (book or pool) and moves the pool price exactly like STON.fi/Uniswap v2:
-- buying the base token raises the price, selling lowers it.
--
-- The reserves are VIRTUAL: they only set the price curve (start price = y / x). The tokens the pool
-- actually hands out come from its REAL inventory, the ledger accounts owned by
-- ('system', 'amm:<symbol>'), which an admin funds from their own exchange balance. The pool can never
-- give out more than that inventory (the ledger refuses negative balances), and the quote it pays to
-- sellers is limited by a daily cap.

DROP TABLE market_maker_config_history;
DROP TABLE market_maker_config;
DROP FUNCTION market_maker_config_audit();

CREATE TABLE amm_pools (
  market                text PRIMARY KEY REFERENCES markets(symbol),
  enabled               boolean NOT NULL DEFAULT false,
  base_reserve          numeric(78, 0) NOT NULL CHECK (base_reserve > 0),    -- x, virtual, base units
  quote_reserve         numeric(78, 0) NOT NULL CHECK (quote_reserve > 0),   -- y, virtual, quote units
  daily_sell_cap_quote  numeric(78, 0) NOT NULL DEFAULT 0 CHECK (daily_sell_cap_quote >= 0),
  -- max quote the pool pays out per UTC day to users who sell to it; 0 = the pool does not buy
  updated_by            text NOT NULL,
  updated_at            timestamptz NOT NULL DEFAULT now()
);

-- Admin changes only (trades update the reserves through amm_apply_trade and are recorded in trades).
CREATE TABLE amm_pools_history (
  id          bigserial PRIMARY KEY,
  market      text NOT NULL,
  old_row     jsonb,
  new_row     jsonb NOT NULL,
  changed_by  text NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION amm_pools_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce(current_setting('sepex.amm_trade', true), 'off') = 'on' THEN
    -- a trade may only move the reserves, nothing else
    IF NEW.enabled <> OLD.enabled OR NEW.daily_sell_cap_quote <> OLD.daily_sell_cap_quote
       OR NEW.updated_by <> OLD.updated_by THEN
      RAISE EXCEPTION 'amm: a trade cannot change pool settings';
    END IF;
    RETURN NEW;
  END IF;
  INSERT INTO amm_pools_history (market, old_row, new_row, changed_by)
  VALUES (NEW.market, CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END, to_jsonb(NEW), NEW.updated_by);
  RETURN NEW;
END $$;

CREATE TRIGGER amm_pools_audit_trg BEFORE INSERT OR UPDATE ON amm_pools
  FOR EACH ROW EXECUTE FUNCTION amm_pools_audit();
CREATE TRIGGER amm_pools_no_delete BEFORE DELETE ON amm_pools
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();

-- Quote paid out to sellers per pool per UTC day (enforces daily_sell_cap_quote).
CREATE TABLE amm_daily_payout (
  market  text NOT NULL REFERENCES markets(symbol),
  day     date NOT NULL,
  quote_paid numeric(78, 0) NOT NULL DEFAULT 0 CHECK (quote_paid >= 0),
  PRIMARY KEY (market, day)
);

-- Pool fills have no maker order.
ALTER TABLE trades ALTER COLUMN maker_order_id DROP NOT NULL;
ALTER TABLE trades ADD COLUMN maker_kind text NOT NULL DEFAULT 'order' CHECK (maker_kind IN ('order', 'amm'));
ALTER TABLE trades ADD CONSTRAINT trades_maker_kind_matches CHECK ((maker_kind = 'amm') = (maker_order_id IS NULL));

-- PAISA/USDT pool: x = 10,000,000 PAISA, y = 10,000 USDT  => start price 0.001 USDT. Starts disabled:
-- fund the pool's inventory and enable it in the admin panel.
INSERT INTO amm_pools (market, enabled, base_reserve, quote_reserve, daily_sell_cap_quote, updated_by)
VALUES ('PAISA/USDT', false, 10000000000000000, 10000000000, 500000000, 'migration');

-- Small orders are fine on PAISA/USDT: min 100 PAISA (0.1 USDT at the start price).
UPDATE markets SET min_order_base = 100000000000, updated_by = 'migration', updated_at = now()
 WHERE symbol = 'PAISA/USDT';
