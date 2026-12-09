-- P2P round 2: alerts for both sides of an order, Telegram alerts, and floating prices.

-- Admin switches ---------------------------------------------------------------------------------------
ALTER TABLE p2p_settings
  ADD COLUMN telegram_alerts  boolean NOT NULL DEFAULT true,   -- also send order alerts to the user's linked Telegram
  ADD COLUMN floating_prices  boolean NOT NULL DEFAULT true;   -- advertisers may price as a % of the market rate

-- Alerts: one row per person per event. Read when the person opens the order. ------------------------
CREATE TABLE p2p_notifications (
  id          bigserial PRIMARY KEY,
  uid         text NOT NULL,
  order_id    bigint NOT NULL REFERENCES p2p_orders (id),
  kind        text NOT NULL CHECK (kind IN ('order_new', 'paid', 'released', 'cancelled', 'appeal', 'resolved', 'message')),
  data        jsonb NOT NULL DEFAULT '{}'::jsonb,
  read_at     timestamptz,
  tg_state    text NOT NULL DEFAULT 'pending' CHECK (tg_state IN ('pending', 'sent', 'skipped', 'failed')),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX p2p_notifications_uid_idx ON p2p_notifications (uid, id DESC);
CREATE INDEX p2p_notifications_unread_idx ON p2p_notifications (uid, order_id) WHERE read_at IS NULL;
CREATE INDEX p2p_notifications_tg_idx ON p2p_notifications (id) WHERE tg_state = 'pending';

-- Floating prices: fiat per 1 USD, refreshed a few times a day from a free public source -------------
CREATE TABLE p2p_rates (
  fiat        text PRIMARY KEY CHECK (fiat ~ '^[A-Z]{3}$'),
  rate_e8     bigint NOT NULL CHECK (rate_e8 > 0),
  source      text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE p2p_ads
  ADD COLUMN price_kind text NOT NULL DEFAULT 'fixed' CHECK (price_kind IN ('fixed', 'floating')),
  ADD COLUMN float_bps  int CHECK (float_bps IS NULL OR float_bps BETWEEN 5000 AND 20000);  -- 10150 = 101.5 % of the rate
ALTER TABLE p2p_ads ADD CONSTRAINT p2p_ads_float_chk CHECK (price_kind = 'fixed' OR float_bps IS NOT NULL);
