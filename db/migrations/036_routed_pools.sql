-- Sepex One: a project's second pair trades from the SAME project pool (stage 4 of the listing plan).
--
-- A routed pool has no money of its own. TOKEN/GRAM routes every pool fill through two pools in one
-- database transaction: the project's pool TOKEN/USDT (route_market) and the exchange's GRAM/USDT pool
-- (bridge_market). A buy: the user's GRAM goes to the GRAM/USDT pool, its USDT buys the token from the project
-- pool. A sell is the reverse. Both legs happen together or not at all, and each pool's own inventory and guards
-- limit the fill. Its reserves are not used (kept positive for the table checks).
ALTER TABLE amm_pools
  ADD COLUMN route_market  text REFERENCES markets(symbol),
  ADD COLUMN bridge_market text REFERENCES markets(symbol),
  ADD CONSTRAINT amm_pools_route_pair CHECK ((route_market IS NULL) = (bridge_market IS NULL)),
  ADD CONSTRAINT amm_pools_route_not_self CHECK (route_market IS DISTINCT FROM market AND bridge_market IS DISTINCT FROM market);

-- A trade may only move the reserves; the routing is protected like the other settings.
CREATE OR REPLACE FUNCTION amm_pools_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce(current_setting('sepex.amm_trade', true), 'off') = 'on' THEN
    IF NEW.enabled <> OLD.enabled OR NEW.daily_sell_cap_quote <> OLD.daily_sell_cap_quote
       OR NEW.updated_by <> OLD.updated_by OR NEW.price_mode <> OLD.price_mode OR NEW.spread_bps <> OLD.spread_bps
       OR NEW.owner_id IS DISTINCT FROM OLD.owner_id OR NEW.auto_mode <> OLD.auto_mode
       OR NEW.min_dex_liquidity_usd IS DISTINCT FROM OLD.min_dex_liquidity_usd
       OR NEW.max_trade_bps <> OLD.max_trade_bps OR NEW.daily_cap_bps <> OLD.daily_cap_bps
       OR NEW.guard_action <> OLD.guard_action OR NEW.jump_guard <> OLD.jump_guard
       OR NEW.route_market IS DISTINCT FROM OLD.route_market OR NEW.bridge_market IS DISTINCT FROM OLD.bridge_market THEN
      RAISE EXCEPTION 'amm: a trade cannot change pool settings';
    END IF;
    RETURN NEW;
  END IF;
  INSERT INTO amm_pools_history (market, old_row, new_row, changed_by)
  VALUES (NEW.market, CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END, to_jsonb(NEW), NEW.updated_by);
  RETURN NEW;
END $$;
