-- Sepex One: project listing like STON.fi, and a project pool inside Sepex.
--
-- 1. A project answers "does the token have liquidity on a DEX?":
--      'dex'   -> the DEX price is the start price; the Sepex pool follows the live DEX price (mode B)
--      'sepex' -> the owner sets the start price; the Sepex pool prices itself from its reserves (mode A)
--    Tokens on TON or BSC. A DEX pool address is optional.
-- 2. Every number is an admin setting (project_listing_settings for the defaults, amm_pools per pool).
-- 3. A project pool trades straight from the project's liquidity account (amm_pools.owner_id = pl:<listing>),
--    so the money stays where the owner moved it and the reserve / exit rules keep working.
-- 4. Guards are optional per pool: 'warn' = trade on and alert the admin, 'stop' = the guard limits the pool.

-- ---- admin defaults ------------------------------------------------------------------------------
ALTER TABLE project_listing_settings
  ADD COLUMN min_dex_liquidity_usd   numeric NOT NULL DEFAULT 100 CHECK (min_dex_liquidity_usd >= 0),
  ADD COLUMN min_initial_deposit_usd numeric NOT NULL DEFAULT 200 CHECK (min_initial_deposit_usd >= 0),
  ADD COLUMN max_price_deviation_bps int NOT NULL DEFAULT 500 CHECK (max_price_deviation_bps BETWEEN 0 AND 100000),
  ADD COLUMN max_tax_bps             int NOT NULL DEFAULT 500 CHECK (max_tax_bps BETWEEN 0 AND 10000),
  ADD COLUMN pool_spread_bps         int NOT NULL DEFAULT 100 CHECK (pool_spread_bps BETWEEN 0 AND 5000),
  ADD COLUMN pool_max_trade_bps      int NOT NULL DEFAULT 200 CHECK (pool_max_trade_bps BETWEEN 0 AND 10000),
  ADD COLUMN pool_daily_cap_bps      int NOT NULL DEFAULT 1000 CHECK (pool_daily_cap_bps BETWEEN 0 AND 10000),
  ADD COLUMN pool_guard_action       text NOT NULL DEFAULT 'warn' CHECK (pool_guard_action IN ('warn', 'stop')),
  ADD COLUMN pool_jump_guard         boolean NOT NULL DEFAULT false;

-- ---- applications --------------------------------------------------------------------------------
ALTER TABLE project_listings DROP CONSTRAINT project_listings_chain_check;
ALTER TABLE project_listings ADD CONSTRAINT project_listings_chain_check CHECK (chain IN ('TON', 'BSC'));
ALTER TABLE project_listings ALTER COLUMN pool_address DROP NOT NULL;
ALTER TABLE project_listings
  ADD COLUMN listing_mode  text NOT NULL DEFAULT 'dex' CHECK (listing_mode IN ('dex', 'sepex')),
  -- start price in whole quote tokens per whole token, as the owner typed it ('sepex') or from the DEX ('dex')
  ADD COLUMN initial_price text CHECK (initial_price IS NULL OR initial_price ~ '^[0-9]+(\.[0-9]+)?$');

-- ---- pools ---------------------------------------------------------------------------------------
ALTER TABLE amm_pools
  -- ledger owner the pool trades from; NULL = the exchange's own pool account amm:<market>
  ADD COLUMN owner_id              text CHECK (owner_id IS NULL OR owner_id ~ '^pl:[A-Za-z0-9_-]{1,64}$'),
  -- true: follow the DEX price while its liquidity is at least min_dex_liquidity_usd, else price from reserves
  ADD COLUMN auto_mode             boolean NOT NULL DEFAULT false,
  ADD COLUMN min_dex_liquidity_usd numeric CHECK (min_dex_liquidity_usd IS NULL OR min_dex_liquidity_usd >= 0),
  -- largest single fill, in bps of the pool's inventory on the side it gives away (0 = off)
  ADD COLUMN max_trade_bps         int NOT NULL DEFAULT 0 CHECK (max_trade_bps BETWEEN 0 AND 10000),
  -- most the pool pays sellers per UTC day, in bps of its quote inventory; when > 0 it replaces daily_sell_cap_quote
  ADD COLUMN daily_cap_bps         int NOT NULL DEFAULT 0 CHECK (daily_cap_bps BETWEEN 0 AND 10000),
  -- what a guard does: 'stop' limits the pool, 'warn' lets it trade and alerts the admin
  ADD COLUMN guard_action          text NOT NULL DEFAULT 'stop' CHECK (guard_action IN ('warn', 'stop')),
  -- true: a sudden price jump waits for confirmation before the pool trades at it (existing behaviour)
  ADD COLUMN jump_guard            boolean NOT NULL DEFAULT true;

-- A trade may only move the reserves; the new settings are protected too.
CREATE OR REPLACE FUNCTION amm_pools_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce(current_setting('sepex.amm_trade', true), 'off') = 'on' THEN
    IF NEW.enabled <> OLD.enabled OR NEW.daily_sell_cap_quote <> OLD.daily_sell_cap_quote
       OR NEW.updated_by <> OLD.updated_by OR NEW.price_mode <> OLD.price_mode OR NEW.spread_bps <> OLD.spread_bps
       OR NEW.owner_id IS DISTINCT FROM OLD.owner_id OR NEW.auto_mode <> OLD.auto_mode
       OR NEW.min_dex_liquidity_usd IS DISTINCT FROM OLD.min_dex_liquidity_usd
       OR NEW.max_trade_bps <> OLD.max_trade_bps OR NEW.daily_cap_bps <> OLD.daily_cap_bps
       OR NEW.guard_action <> OLD.guard_action OR NEW.jump_guard <> OLD.jump_guard THEN
      RAISE EXCEPTION 'amm: a trade cannot change pool settings';
    END IF;
    RETURN NEW;
  END IF;
  INSERT INTO amm_pools_history (market, old_row, new_row, changed_by)
  VALUES (NEW.market, CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END, to_jsonb(NEW), NEW.updated_by);
  RETURN NEW;
END $$;
