-- Sepex One: live market prices for spot, with the exchange as the counterparty.
--
-- 1. market_price_feeds: where each market's reference price comes from.
--      auto   = from outside markets (CEX for native coins, STON.fi for TON jettons, DexScreener for BSC tokens)
--      manual = a price the admin sets (for a token that trades nowhere else)
--      off    = no reference price (the market shows its own last trade, like before)
--    Prices themselves are NOT stored in the database: the web server keeps them in memory, so live prices
--    never keep the database awake.
--
-- 2. amm_pools.price_mode:
--      curve  = the old free-floating x*y=k pool: its price only moves when someone trades with it.
--      oracle = the house pool: before every trade it is re-centred on the reference price (keeping k, so the
--               depth stays the same), buys at reference - spread/2 and sells at reference + spread/2. A big
--               order still moves the price along the curve (slippage), and the next order starts from the
--               market price again. If the reference price is stale or jumped and is not confirmed yet, the
--               house pool does not trade at all.
--    amm_pools.spread_bps: total spread of the house pool (40 = 0.2% each side).

CREATE TABLE market_price_feeds (
  market        text PRIMARY KEY REFERENCES markets(symbol),
  source        text NOT NULL DEFAULT 'auto' CHECK (source IN ('auto', 'manual', 'off')),
  manual_price  numeric(78, 0) CHECK (manual_price > 0),            -- quote units per 1 whole base
  max_jump_bps  int NOT NULL DEFAULT 1500 CHECK (max_jump_bps BETWEEN 50 AND 10000),
  updated_by    text NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (source <> 'manual' OR manual_price IS NOT NULL)
);

CREATE TABLE market_price_feeds_history (
  id          bigserial PRIMARY KEY,
  market      text NOT NULL,
  old_row     jsonb,
  new_row     jsonb NOT NULL,
  changed_by  text NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION market_price_feeds_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO market_price_feeds_history (market, old_row, new_row, changed_by)
  VALUES (NEW.market, CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END, to_jsonb(NEW), NEW.updated_by);
  RETURN NEW;
END $$;

CREATE TRIGGER market_price_feeds_audit_trg AFTER INSERT OR UPDATE ON market_price_feeds
  FOR EACH ROW EXECUTE FUNCTION market_price_feeds_audit();
CREATE TRIGGER market_price_feeds_no_delete BEFORE DELETE ON market_price_feeds
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();

-- Every existing market follows the outside market by default.
INSERT INTO market_price_feeds (market, source, updated_by)
SELECT symbol, 'auto', 'migration' FROM markets ON CONFLICT DO NOTHING;

ALTER TABLE amm_pools
  ADD COLUMN price_mode text NOT NULL DEFAULT 'curve' CHECK (price_mode IN ('curve', 'oracle')),
  ADD COLUMN spread_bps int NOT NULL DEFAULT 40 CHECK (spread_bps BETWEEN 0 AND 2000);

-- A trade may only move the reserves; the new settings are protected too.
CREATE OR REPLACE FUNCTION amm_pools_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce(current_setting('sepex.amm_trade', true), 'off') = 'on' THEN
    IF NEW.enabled <> OLD.enabled OR NEW.daily_sell_cap_quote <> OLD.daily_sell_cap_quote
       OR NEW.updated_by <> OLD.updated_by OR NEW.price_mode <> OLD.price_mode OR NEW.spread_bps <> OLD.spread_bps THEN
      RAISE EXCEPTION 'amm: a trade cannot change pool settings';
    END IF;
    RETURN NEW;
  END IF;
  INSERT INTO amm_pools_history (market, old_row, new_row, changed_by)
  VALUES (NEW.market, CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END, to_jsonb(NEW), NEW.updated_by);
  RETURN NEW;
END $$;

-- Existing pools follow the market from now on. A free-floating pool drifts away from the outside price and
-- then anyone can buy cheap elsewhere and sell to it (or the other way round).
UPDATE amm_pools SET price_mode = 'oracle', updated_by = 'migration', updated_at = now();
