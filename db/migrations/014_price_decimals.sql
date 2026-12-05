-- Sepex One: prices with more decimals than the quote token.
--
-- Until now a price was stored in the quote token's smallest units per 1 whole base token. USDT on TON has
-- 6 decimals, so the smallest price was 0.000001 USDT and a token at $0.00000099 could not be priced.
-- markets.price_decimals sets the price unit per market: price = value * 10^price_decimals (quote tokens
-- per 1 whole base). It starts equal to the quote decimals, so every existing market is unchanged.
-- Balances and order amounts stay in each token's own smallest units; only the price unit changes.
--
-- An admin can raise a market's price decimals while it is halted. Every stored price of that market
-- (orders, trades, manual prices, bot state) is multiplied by 10^(new - old) in the same transaction, so
-- history stays consistent. trades stays append-only except for exactly that rescale.

ALTER TABLE markets ADD COLUMN price_decimals int;
UPDATE markets m SET price_decimals = a.decimals FROM assets a WHERE a.code = m.quote_asset;

-- a market created without price_decimals gets the quote token's decimals
CREATE FUNCTION markets_price_decimals_default() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.price_decimals IS NULL THEN
    SELECT decimals INTO NEW.price_decimals FROM assets WHERE code = NEW.quote_asset;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER markets_price_decimals_default_trg BEFORE INSERT ON markets
  FOR EACH ROW EXECUTE FUNCTION markets_price_decimals_default();

ALTER TABLE markets ALTER COLUMN price_decimals SET NOT NULL;
ALTER TABLE markets ADD CONSTRAINT markets_price_decimals_check CHECK (price_decimals BETWEEN 0 AND 30);

-- trades: append-only, except a price rescale of one market that the admin function announces with
-- set_config('sepex.price_rescale', '<market>', true) in its own transaction. Only the price may change.
CREATE FUNCTION trades_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND coalesce(current_setting('sepex.price_rescale', true), '') = OLD.market
     AND (to_jsonb(NEW) - 'price') = (to_jsonb(OLD) - 'price') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'ledger: % on % is not allowed (append-only)', TG_OP, TG_TABLE_NAME;
END $$;
DROP TRIGGER trades_append_only ON trades;
CREATE TRIGGER trades_append_only BEFORE UPDATE OR DELETE ON trades
  FOR EACH ROW EXECUTE FUNCTION trades_guard();

-- orders: the same exception (only the price, only for the announced market; finished orders included).
CREATE OR REPLACE FUNCTION orders_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce(current_setting('sepex.price_rescale', true), '') = OLD.market
     AND (to_jsonb(NEW) - 'price' - 'updated_at') = (to_jsonb(OLD) - 'price' - 'updated_at') THEN
    RETURN NEW;
  END IF;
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
