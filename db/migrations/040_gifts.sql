-- Lema Gift: a user puts tokens in a gift and shares its code, for example in their channel. See server/gifts/gifts.ts.
--
-- The money, in the ledger:
--   gift made      sender available            -> sender locked, sub 'gift:<id>'   (gift_lock)
--   code entered   sender locked 'gift:<id>'  -> receiver available               (gift_claim)
--   after 24 hours sender locked 'gift:<id>'  -> sender available, what is left   (gift_refund)
-- Every gift has a locked account of its own, which cannot go below zero, so a gift can never pay more than it holds.
--
-- Starts SWITCHED OFF and without tokens: an admin opens it and adds the tokens that can be given away.

ALTER TABLE ledger_transactions DROP CONSTRAINT ledger_transactions_type_check;
ALTER TABLE ledger_transactions ADD CONSTRAINT ledger_transactions_type_check CHECK (type IN (
  'deposit', 'withdrawal_request', 'withdrawal_complete', 'withdrawal_cancel',
  'order_lock', 'order_unlock', 'trade', 'fee',
  'stake', 'unstake', 'staking_reward', 'admin_adjustment', 'test',
  'internal_transfer', 'project_liquidity',
  'p2p_ad_lock', 'p2p_ad_unlock', 'p2p_escrow', 'p2p_release', 'p2p_refund',
  'gift_lock', 'gift_claim', 'gift_refund'));

CREATE TABLE gift_settings (
  id          boolean PRIMARY KEY DEFAULT true CHECK (id),
  enabled     boolean NOT NULL DEFAULT false,
  max_people  int NOT NULL DEFAULT 1000 CHECK (max_people BETWEEN 1 AND 10000),   -- in one gift
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO gift_settings (updated_by) VALUES ('migration');

-- The tokens gifts can be made of. Taking one out ends nothing: open gifts of it go on.
CREATE TABLE gift_assets (
  asset       text PRIMARY KEY REFERENCES assets(code) ON UPDATE CASCADE ON DELETE CASCADE,
  min_amount  numeric(78, 0) NOT NULL DEFAULT 0 CHECK (min_amount >= 0),   -- the smallest gift
  daily_cap   numeric(78, 0) CHECK (daily_cap > 0),                        -- of one sender in 24 hours; NULL = no limit
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE gifts (
  id           bigserial PRIMARY KEY,
  public_id    text NOT NULL UNIQUE,
  request_id   text NOT NULL,                       -- made by the sender's page: a second click makes no second gift
  code         text NOT NULL UNIQUE CHECK (code ~ '^[2-9A-HJ-NP-Z]{8}$'),
  uid          text NOT NULL CHECK (length(uid) BETWEEN 1 AND 128),
  sender_name  text NOT NULL,
  title        text NOT NULL CHECK (length(title) BETWEEN 1 AND 60),
  asset        text NOT NULL REFERENCES assets(code) ON UPDATE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('fixed', 'random')),
  people       int NOT NULL CHECK (people > 0),
  total        numeric(78, 0) NOT NULL CHECK (total > 0),
  share_min    numeric(78, 0) NOT NULL CHECK (share_min > 0),
  share_max    numeric(78, 0) NOT NULL,
  kyc_only     boolean NOT NULL DEFAULT false,
  claimed      int NOT NULL DEFAULT 0,
  claimed_sum  numeric(78, 0) NOT NULL DEFAULT 0,
  refunded     numeric(78, 0) NOT NULL DEFAULT 0 CHECK (refunded >= 0),
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'finished', 'expired', 'stopped')),
  stopped_by   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  closed_at    timestamptz,
  UNIQUE (uid, request_id),
  CHECK (claimed BETWEEN 0 AND people),
  CHECK (claimed_sum + refunded <= total),
  CHECK (share_max >= share_min AND share_min * people <= total AND total <= share_max * people),
  CHECK ((status = 'open') = (closed_at IS NULL)),
  CHECK (status = 'open' OR claimed_sum + refunded = total)
);
CREATE INDEX gifts_uid_idx ON gifts (uid, id DESC);
CREATE INDEX gifts_open_idx ON gifts (expires_at) WHERE status = 'open';

CREATE TABLE gift_claims (
  id            bigserial PRIMARY KEY,
  public_id     text NOT NULL UNIQUE,
  gift_id       bigint NOT NULL REFERENCES gifts(id),
  uid           text NOT NULL,
  name          text NOT NULL,                      -- masked, for the sender's list
  device        text NOT NULL,                      -- hash of an id the browser keeps: one person, several accounts
  amount        numeric(78, 0) NOT NULL CHECK (amount > 0),
  ledger_tx_id  bigint NOT NULL UNIQUE REFERENCES ledger_transactions(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (gift_id, uid),
  UNIQUE (gift_id, device)
);
CREATE INDEX gift_claims_uid_idx ON gift_claims (uid, id DESC);

-- wrong codes in a row
CREATE TABLE gift_guesses (
  uid           text PRIMARY KEY,
  wrong         int NOT NULL DEFAULT 0,
  locked_until  timestamptz
);
