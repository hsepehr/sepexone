-- Sepex One: P2P trading (like Binance P2P).
--
-- Fiat NEVER enters the exchange. Buyers pay sellers directly (bank, mobile wallet, hawala ...) outside
-- the platform. Only crypto moves, and only between users' exchange balances, through the ledger:
--
--   sell ad published   seller available            -> seller locked  sub 'p2p_ad:<ad id>'      (p2p_ad_lock)
--   order on a sell ad  seller locked 'p2p_ad:<id>' -> seller locked  sub 'p2p_order:<order id>' (p2p_escrow)
--   order on a buy ad   seller (taker) available    -> seller locked  sub 'p2p_order:<order id>' (p2p_escrow)
--   seller releases     seller locked 'p2p_order'   -> buyer available (+ maker fee to system fees) (p2p_release)
--   cancel / timeout    seller locked 'p2p_order'   -> back to the ad lock, or seller available     (p2p_refund)
--   ad reduced/closed   seller locked 'p2p_ad'      -> seller available                            (p2p_ad_unlock)
--
-- The rules of 001 still hold: every transaction sums to zero, balances never go negative, history is
-- append-only and each event is written once (idempotency key). So a sell ad can never offer more than
-- the seller really has.
--
-- Everything starts SWITCHED OFF. An admin turns P2P on, enables assets and countries, and approves
-- payment methods. Only countries an admin added can trade.

ALTER TABLE ledger_transactions DROP CONSTRAINT ledger_transactions_type_check;
ALTER TABLE ledger_transactions ADD CONSTRAINT ledger_transactions_type_check CHECK (type IN (
  'deposit', 'withdrawal_request', 'withdrawal_complete', 'withdrawal_cancel',
  'order_lock', 'order_unlock', 'trade', 'fee',
  'stake', 'unstake', 'staking_reward', 'admin_adjustment', 'test',
  'internal_transfer', 'project_liquidity',
  'p2p_ad_lock', 'p2p_ad_unlock', 'p2p_escrow', 'p2p_release', 'p2p_refund'));

-- Global switch and rules (one row) ------------------------------------------------------------------
CREATE TABLE p2p_settings (
  id                     boolean PRIMARY KEY DEFAULT true CHECK (id),
  enabled                boolean NOT NULL DEFAULT false,
  kyc_required           boolean NOT NULL DEFAULT true,
  advertisers_need_approval boolean NOT NULL DEFAULT true,
  appeal_after_minutes   int NOT NULL DEFAULT 15 CHECK (appeal_after_minutes BETWEEN 1 AND 240),
  max_open_orders        int NOT NULL DEFAULT 3 CHECK (max_open_orders BETWEEN 1 AND 50),
  cancel_limit_per_day   int NOT NULL DEFAULT 3 CHECK (cancel_limit_per_day BETWEEN 1 AND 50),
  max_active_ads         int NOT NULL DEFAULT 10 CHECK (max_active_ads BETWEEN 1 AND 100),
  updated_by             text NOT NULL,
  updated_at             timestamptz NOT NULL DEFAULT now()
);
INSERT INTO p2p_settings (id, updated_by) VALUES (true, 'migration');

-- Which crypto assets can be traded P2P (start: USDT, switched off) --------------------------------------
CREATE TABLE p2p_assets (
  asset       text PRIMARY KEY REFERENCES assets(code) ON UPDATE CASCADE ON DELETE CASCADE,
  enabled     boolean NOT NULL DEFAULT false,
  min_amount  numeric(78, 0) NOT NULL DEFAULT 0 CHECK (min_amount >= 0),   -- smallest order, asset units
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO p2p_assets (asset, enabled, min_amount, updated_by)
SELECT code, false, (10::numeric ^ decimals)::numeric(78, 0), 'migration' FROM assets WHERE code = 'USDT';

-- Countries an admin opened for P2P. A country that has no row (or enabled = false) cannot trade.
-- fee_bps: maker (advertiser) fee for ads of this country, 100 = 1 %. 0 = free.
CREATE TABLE p2p_countries (
  code        text PRIMARY KEY CHECK (code ~ '^[A-Z]{2}$'),
  enabled     boolean NOT NULL DEFAULT true,
  fee_bps     int NOT NULL DEFAULT 0 CHECK (fee_bps BETWEEN 0 AND 1000),
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE p2p_settings_history (
  id          bigserial PRIMARY KEY,
  scope       text NOT NULL,          -- 'global', 'asset:USDT', 'country:AF'
  old_row     jsonb,
  new_row     jsonb NOT NULL,
  changed_by  text NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION p2p_settings_audit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE scope text;
BEGIN
  scope := CASE TG_TABLE_NAME
    WHEN 'p2p_settings' THEN 'global'
    WHEN 'p2p_assets' THEN 'asset:' || (to_jsonb(NEW) ->> 'asset')
    ELSE 'country:' || (to_jsonb(NEW) ->> 'code') END;
  INSERT INTO p2p_settings_history (scope, old_row, new_row, changed_by)
  VALUES (scope, CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END, to_jsonb(NEW), NEW.updated_by);
  RETURN NEW;
END $$;
CREATE TRIGGER p2p_settings_audit_trg AFTER INSERT OR UPDATE ON p2p_settings FOR EACH ROW EXECUTE FUNCTION p2p_settings_audit();
CREATE TRIGGER p2p_assets_audit_trg AFTER INSERT OR UPDATE ON p2p_assets FOR EACH ROW EXECUTE FUNCTION p2p_settings_audit();
CREATE TRIGGER p2p_countries_audit_trg AFTER INSERT OR UPDATE ON p2p_countries FOR EACH ROW EXECUTE FUNCTION p2p_settings_audit();
CREATE TRIGGER p2p_settings_history_append_only BEFORE UPDATE OR DELETE ON p2p_settings_history
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();

-- Users ask the admin to open their country -------------------------------------------------------------
CREATE TABLE p2p_country_requests (
  id           bigserial PRIMARY KEY,
  uid          text NOT NULL CHECK (length(uid) BETWEEN 1 AND 128),
  country      text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  message      text CHECK (message IS NULL OR length(message) <= 500),
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'approved', 'rejected')),
  admin_note   text CHECK (admin_note IS NULL OR length(admin_note) <= 300),
  reviewed_by  text,
  reviewed_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX p2p_country_requests_open_uq ON p2p_country_requests (uid, country) WHERE status = 'open';
CREATE INDEX p2p_country_requests_queue_idx ON p2p_country_requests (status, created_at);

-- Payment methods per country. Users propose; an admin approves only real, known providers.
CREATE TABLE p2p_payment_methods (
  id           bigserial PRIMARY KEY,
  country      text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  name         text NOT NULL CHECK (length(name) BETWEEN 2 AND 40),
  kind         text NOT NULL DEFAULT 'mobile_wallet' CHECK (kind IN ('bank', 'mobile_wallet', 'cash', 'remittance', 'other')),
  account_label text NOT NULL DEFAULT 'Account number' CHECK (length(account_label) BETWEEN 2 AND 40),
  website      text CHECK (website IS NULL OR length(website) <= 200),
  color        text NOT NULL DEFAULT '#60a5fa' CHECK (color ~ '^#[0-9a-fA-F]{6}$'),
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'disabled')),
  proposed_by  text,
  admin_note   text CHECK (admin_note IS NULL OR length(admin_note) <= 300),
  reviewed_by  text,
  reviewed_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX p2p_payment_methods_name_uq ON p2p_payment_methods (country, lower(name));

-- A user's own receiving accounts. The account holder name must be the user's verified name.
CREATE TABLE p2p_user_methods (
  id              bigserial PRIMARY KEY,
  uid             text NOT NULL CHECK (length(uid) BETWEEN 1 AND 128),
  method_id       bigint NOT NULL REFERENCES p2p_payment_methods(id),
  account_name    text NOT NULL CHECK (length(account_name) BETWEEN 2 AND 120),
  account_number  text NOT NULL CHECK (length(account_number) BETWEEN 2 AND 80),
  extra           text CHECK (extra IS NULL OR length(extra) <= 200),
  deleted         boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX p2p_user_methods_uid_idx ON p2p_user_methods (uid) WHERE NOT deleted;

-- P2P profile -------------------------------------------------------------------------------------------
CREATE TABLE p2p_profiles (
  uid               text PRIMARY KEY CHECK (length(uid) BETWEEN 1 AND 128),
  nickname          text NOT NULL CHECK (nickname ~ '^[A-Za-z0-9_.]{3,20}$'),
  country           text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  fiat              text NOT NULL CHECK (fiat ~ '^[A-Z]{3}$'),
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'banned')),
  ban_reason        text CHECK (ban_reason IS NULL OR length(ban_reason) <= 300),
  advertiser        text NOT NULL DEFAULT 'none' CHECK (advertiser IN ('none', 'requested', 'approved', 'rejected')),
  merchant          boolean NOT NULL DEFAULT false,   -- "verified merchant" badge
  advertiser_note   text CHECK (advertiser_note IS NULL OR length(advertiser_note) <= 300),
  last_seen_at      timestamptz NOT NULL DEFAULT now(),
  updated_by        text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX p2p_profiles_nickname_uq ON p2p_profiles (lower(nickname));
CREATE INDEX p2p_profiles_advertiser_idx ON p2p_profiles (advertiser) WHERE advertiser = 'requested';

CREATE TABLE p2p_profiles_history (
  id          bigserial PRIMARY KEY,
  uid         text NOT NULL,
  old_row     jsonb,
  new_row     jsonb NOT NULL,
  changed_by  text NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION p2p_profiles_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- last_seen_at alone changes often; do not log it
  IF TG_OP = 'UPDATE' AND (to_jsonb(OLD) - 'last_seen_at' - 'updated_at') = (to_jsonb(NEW) - 'last_seen_at' - 'updated_at') THEN
    RETURN NEW;
  END IF;
  INSERT INTO p2p_profiles_history (uid, old_row, new_row, changed_by)
  VALUES (NEW.uid, CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END, to_jsonb(NEW), NEW.updated_by);
  RETURN NEW;
END $$;
CREATE TRIGGER p2p_profiles_audit_trg AFTER INSERT OR UPDATE ON p2p_profiles FOR EACH ROW EXECUTE FUNCTION p2p_profiles_audit();
CREATE TRIGGER p2p_profiles_no_delete BEFORE DELETE ON p2p_profiles FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();

-- Ads -----------------------------------------------------------------------------------------------------
-- side = what the ADVERTISER does. price_e8 = fiat per 1 whole asset x 10^8.
-- remaining: sell ad = asset units still locked for it; buy ad = asset units still wanted.
CREATE TABLE p2p_ads (
  id                 bigserial PRIMARY KEY,
  uid                text NOT NULL CHECK (length(uid) BETWEEN 1 AND 128),
  side               text NOT NULL CHECK (side IN ('buy', 'sell')),
  asset              text NOT NULL REFERENCES assets(code) ON UPDATE CASCADE,
  fiat               text NOT NULL CHECK (fiat ~ '^[A-Z]{3}$'),
  country            text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  price_e8           numeric(38, 0) NOT NULL CHECK (price_e8 > 0),
  total_amount       numeric(78, 0) NOT NULL CHECK (total_amount > 0),
  remaining          numeric(78, 0) NOT NULL CHECK (remaining >= 0),
  min_fiat           numeric(38, 0) NOT NULL CHECK (min_fiat > 0),       -- fiat minor units (cents, ...)
  max_fiat           numeric(38, 0) NOT NULL CHECK (max_fiat >= min_fiat),
  pay_window_min     int NOT NULL DEFAULT 15 CHECK (pay_window_min IN (15, 30, 45, 60, 120, 180)),
  method_ids         bigint[] NOT NULL,      -- sell ad: p2p_user_methods ids; buy ad: p2p_payment_methods ids
  terms              text CHECK (terms IS NULL OR length(terms) <= 1000),
  auto_reply         text CHECK (auto_reply IS NULL OR length(auto_reply) <= 500),
  status             text NOT NULL DEFAULT 'online' CHECK (status IN ('online', 'offline', 'closed')),
  fee_bps            int NOT NULL DEFAULT 0 CHECK (fee_bps BETWEEN 0 AND 1000),   -- copied from the country when published
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (cardinality(method_ids) BETWEEN 1 AND 5)
);
CREATE INDEX p2p_ads_market_idx ON p2p_ads (asset, fiat, side, price_e8) WHERE status = 'online';
CREATE INDEX p2p_ads_uid_idx ON p2p_ads (uid, status);

-- Orders --------------------------------------------------------------------------------------------------
CREATE TABLE p2p_orders (
  id               bigserial PRIMARY KEY,
  public_id        text NOT NULL UNIQUE CHECK (public_id ~ '^[0-9]{12}$'),
  ad_id            bigint NOT NULL REFERENCES p2p_ads(id),
  ad_side          text NOT NULL CHECK (ad_side IN ('buy', 'sell')),
  maker_uid        text NOT NULL,
  taker_uid        text NOT NULL CHECK (taker_uid <> maker_uid),
  buyer_uid        text NOT NULL,
  seller_uid       text NOT NULL CHECK (seller_uid <> buyer_uid),
  asset            text NOT NULL REFERENCES assets(code) ON UPDATE CASCADE,
  fiat             text NOT NULL,
  country          text NOT NULL,
  price_e8         numeric(38, 0) NOT NULL CHECK (price_e8 > 0),
  amount           numeric(78, 0) NOT NULL CHECK (amount > 0),        -- asset units the buyer is buying
  fee              numeric(78, 0) NOT NULL DEFAULT 0 CHECK (fee >= 0), -- maker fee, asset units
  escrow           numeric(78, 0) NOT NULL CHECK (escrow > 0),        -- locked from the seller (amount, + fee if the seller is the maker)
  fiat_amount      numeric(38, 0) NOT NULL CHECK (fiat_amount > 0),   -- fiat minor units the buyer pays
  pay_methods      jsonb NOT NULL,         -- snapshot of the seller's receiving accounts
  paid_method      text,
  status           text NOT NULL DEFAULT 'pending_payment'
                   CHECK (status IN ('pending_payment', 'paid', 'appeal', 'completed', 'cancelled')),
  cancel_reason    text CHECK (cancel_reason IS NULL OR cancel_reason IN ('buyer', 'timeout', 'admin')),
  resolution       text CHECK (resolution IS NULL OR resolution IN ('released', 'refunded')),
  pay_deadline     timestamptz NOT NULL,
  paid_at          timestamptz,
  appeal_at        timestamptz,
  appeal_by        text,
  appeal_reason    text CHECK (appeal_reason IS NULL OR length(appeal_reason) <= 500),
  resolved_by      text,
  resolve_note     text CHECK (resolve_note IS NULL OR length(resolve_note) <= 500),
  finished_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (buyer_uid IN (maker_uid, taker_uid) AND seller_uid IN (maker_uid, taker_uid))
);
CREATE INDEX p2p_orders_buyer_idx ON p2p_orders (buyer_uid, created_at DESC);
CREATE INDEX p2p_orders_seller_idx ON p2p_orders (seller_uid, created_at DESC);
CREATE INDEX p2p_orders_open_idx ON p2p_orders (status, pay_deadline) WHERE status IN ('pending_payment', 'paid', 'appeal');
CREATE INDEX p2p_orders_ad_idx ON p2p_orders (ad_id);

-- Order chat (append-only; kept as evidence for appeals). Images are small (compressed in the browser).
CREATE TABLE p2p_messages (
  id          bigserial PRIMARY KEY,
  order_id    bigint NOT NULL REFERENCES p2p_orders(id),
  sender      text NOT NULL CHECK (sender IN ('buyer', 'seller', 'admin', 'system')),
  uid         text,
  body        text CHECK (body IS NULL OR length(body) <= 1000),
  image       bytea CHECK (image IS NULL OR octet_length(image) <= 450000),
  image_mime  text CHECK (image_mime IS NULL OR image_mime IN ('image/jpeg', 'image/png', 'image/webp')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (body IS NOT NULL OR image IS NOT NULL)
);
CREATE INDEX p2p_messages_order_idx ON p2p_messages (order_id, id);
CREATE TRIGGER p2p_messages_append_only BEFORE UPDATE OR DELETE ON p2p_messages
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();

-- Feedback after a completed order ----------------------------------------------------------------------
CREATE TABLE p2p_feedback (
  order_id    bigint NOT NULL REFERENCES p2p_orders(id),
  from_uid    text NOT NULL,
  to_uid      text NOT NULL,
  positive    boolean NOT NULL,
  comment     text CHECK (comment IS NULL OR length(comment) <= 200),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, from_uid)
);
CREATE INDEX p2p_feedback_to_idx ON p2p_feedback (to_uid, created_at DESC);
