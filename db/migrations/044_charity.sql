-- Charity: people give from their Sepex balance to a fund; everyone can follow where the money goes. See server/charity/charity.ts.
--
-- The money, in the ledger. Every fund has an account of its own, ('system', 'charity', sub 'fund:<id>'), apart from the
-- exchange's money. It cannot go below zero, so a fund can never pay more than people gave to it.
--   donation   giver available       -> fund                 (charity_donation)
--   payout     fund                  -> who does the buying   (charity_payout)
--   return     who does the buying   -> fund, what was not spent (charity_return)
-- Donations, payouts and returns cannot be changed or deleted, also not by an admin.
--
-- Starts SWITCHED OFF with two drafts, which only admins see until they open them.

ALTER TABLE ledger_transactions DROP CONSTRAINT ledger_transactions_type_check;
ALTER TABLE ledger_transactions ADD CONSTRAINT ledger_transactions_type_check CHECK (type IN (
  'deposit', 'withdrawal_request', 'withdrawal_complete', 'withdrawal_cancel',
  'order_lock', 'order_unlock', 'trade', 'fee',
  'stake', 'unstake', 'staking_reward', 'admin_adjustment', 'test',
  'internal_transfer', 'project_liquidity',
  'p2p_ad_lock', 'p2p_ad_unlock', 'p2p_escrow', 'p2p_release', 'p2p_refund',
  'gift_lock', 'gift_claim', 'gift_refund',
  'charity_donation', 'charity_payout', 'charity_return'));

CREATE TABLE charity_settings (
  id          boolean PRIMARY KEY DEFAULT true CHECK (id),
  enabled     boolean NOT NULL DEFAULT false,
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO charity_settings (updated_by) VALUES ('migration');

-- The tokens people can give. Taking one out changes nothing for what was given.
CREATE TABLE charity_assets (
  asset       text PRIMARY KEY REFERENCES assets(code) ON UPDATE CASCADE ON DELETE CASCADE,
  min_amount  numeric(78, 0) NOT NULL DEFAULT 1 CHECK (min_amount > 0),
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO charity_assets (asset, min_amount, updated_by)
  SELECT code, 10::numeric ^ decimals, 'migration' FROM assets WHERE code IN ('USDT', 'PAISA') AND delisted_at IS NULL;

CREATE TABLE charity_funds (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL CHECK (kind IN ('food', 'education', 'health', 'emergency', 'general')),
  zakat       boolean NOT NULL DEFAULT false,       -- zakat has rules of its own, so it never shares a fund with other gifts
  title_fa    text NOT NULL CHECK (length(title_fa) BETWEEN 1 AND 80),
  title_en    text NOT NULL CHECK (length(title_en) BETWEEN 1 AND 80),
  about_fa    text NOT NULL DEFAULT '' CHECK (length(about_fa) <= 1500),
  about_en    text NOT NULL DEFAULT '' CHECK (length(about_en) <= 1500),
  goal_usd    numeric(14, 2) CHECK (goal_usd > 0),
  -- what one unit of help costs, "one family's food for a month"; NULL = not shown
  unit_usd    numeric(14, 2) CHECK (unit_usd > 0),
  unit_fa     text NOT NULL DEFAULT '' CHECK (length(unit_fa) <= 80),
  unit_en     text NOT NULL DEFAULT '' CHECK (length(unit_en) <= 80),
  status      text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'open', 'closed')),
  updated_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE charity_donations (
  id            bigserial PRIMARY KEY,
  public_id     text NOT NULL UNIQUE,
  request_id    text NOT NULL,                      -- made by the giver's page: a second click gives nothing twice
  fund_id       bigint NOT NULL REFERENCES charity_funds(id),
  uid           text NOT NULL CHECK (length(uid) BETWEEN 1 AND 128),
  name          text,                               -- shown to everyone; NULL = anonymous
  asset         text NOT NULL REFERENCES assets(code) ON UPDATE CASCADE,
  amount        numeric(78, 0) NOT NULL CHECK (amount > 0),
  usd           numeric(20, 6),                     -- value on that day; NULL = no price known
  ledger_tx_id  bigint NOT NULL UNIQUE REFERENCES ledger_transactions(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (uid, request_id)
);
CREATE INDEX charity_donations_fund_idx ON charity_donations (fund_id, ledger_tx_id DESC);
CREATE INDEX charity_donations_uid_idx ON charity_donations (uid, id DESC);

CREATE TABLE charity_payouts (
  id            bigserial PRIMARY KEY,
  public_id     text NOT NULL UNIQUE,
  request_id    text NOT NULL,
  fund_id       bigint NOT NULL REFERENCES charity_funds(id),
  admin_uid     text NOT NULL,
  to_uid        text NOT NULL,                      -- the Sepex account that buys and hands out the help
  asset         text NOT NULL REFERENCES assets(code) ON UPDATE CASCADE,
  amount        numeric(78, 0) NOT NULL CHECK (amount > 0),
  usd           numeric(20, 6),
  purpose_fa    text NOT NULL CHECK (length(purpose_fa) <= 300),
  purpose_en    text NOT NULL CHECK (length(purpose_en) <= 300),
  place         text NOT NULL CHECK (length(place) BETWEEN 1 AND 80),
  ledger_tx_id  bigint NOT NULL UNIQUE REFERENCES ledger_transactions(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (admin_uid, request_id),
  CHECK (purpose_fa <> '' OR purpose_en <> '')
);
CREATE INDEX charity_payouts_fund_idx ON charity_payouts (fund_id, ledger_tx_id DESC);
CREATE INDEX charity_payouts_admin_idx ON charity_payouts (admin_uid, id DESC);
CREATE INDEX charity_payouts_to_idx ON charity_payouts (to_uid, id DESC);

CREATE TABLE charity_returns (
  id            bigserial PRIMARY KEY,
  public_id     text NOT NULL UNIQUE,
  request_id    text NOT NULL,
  payout_id     bigint NOT NULL REFERENCES charity_payouts(id),
  uid           text NOT NULL,
  asset         text NOT NULL REFERENCES assets(code) ON UPDATE CASCADE,
  amount        numeric(78, 0) NOT NULL CHECK (amount > 0),
  ledger_tx_id  bigint NOT NULL UNIQUE REFERENCES ledger_transactions(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (uid, request_id)
);
CREATE INDEX charity_returns_payout_idx ON charity_returns (payout_id);

-- What was done with a payout. A mistake is taken down (everyone sees that and why) and written again, not edited.
CREATE TABLE charity_reports (
  id              bigserial PRIMARY KEY,
  payout_id       bigint NOT NULL REFERENCES charity_payouts(id),
  text_fa         text NOT NULL CHECK (length(text_fa) <= 1500),
  text_en         text NOT NULL CHECK (length(text_en) <= 1500),
  families        int CHECK (families BETWEEN 1 AND 1000000),
  people          int CHECK (people BETWEEN 1 AND 10000000),
  created_by      text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  removed_at      timestamptz,
  removed_by      text,
  removed_reason  text,
  CHECK (text_fa <> '' OR text_en <> ''),
  CHECK ((removed_at IS NULL) = (removed_reason IS NULL))
);
CREATE INDEX charity_reports_payout_idx ON charity_reports (payout_id);

-- Receipts and photos of the help. Taking one down deletes the picture itself: it may show somebody's face.
CREATE TABLE charity_photos (
  id          bigserial PRIMARY KEY,
  public_id   text NOT NULL UNIQUE,
  report_id   bigint NOT NULL REFERENCES charity_reports(id),
  image       bytea NOT NULL CHECK (octet_length(image) <= 450000),
  mime        text NOT NULL CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp')),
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX charity_photos_report_idx ON charity_photos (report_id, id);

-- Only the owner of a row (two accounts of one person become one) and a token's code (it is renamed) may change.
CREATE FUNCTION charity_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND to_jsonb(NEW) - '{uid,to_uid,asset}'::text[] = to_jsonb(OLD) - '{uid,to_uid,asset}'::text[] THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'charity: % on % is not allowed', TG_OP, TG_TABLE_NAME;
END $$;
CREATE TRIGGER charity_donations_keep BEFORE UPDATE OR DELETE ON charity_donations FOR EACH ROW EXECUTE FUNCTION charity_keep();
CREATE TRIGGER charity_payouts_keep BEFORE UPDATE OR DELETE ON charity_payouts FOR EACH ROW EXECUTE FUNCTION charity_keep();
CREATE TRIGGER charity_returns_keep BEFORE UPDATE OR DELETE ON charity_returns FOR EACH ROW EXECUTE FUNCTION charity_keep();

INSERT INTO charity_funds (kind, title_fa, title_en, about_fa, about_en, unit_fa, unit_en, updated_by) VALUES
  ('food', 'بستهٔ غذایی رمضان', 'Ramadan food packages',
   'با کمک شما بسته‌های غذایی یک‌ماهه می‌خریم: برنج، آرد، روغن و حبوبات. هر بسته مصرف یک ماه یک فامیل است و به نیازمندان در هر کشوری که ضرورت باشد می‌رسد.',
   'Your help buys food packages for a month: rice, flour, oil and beans. One package feeds one family for a month, and goes wherever people need it, in any country.',
   'غذای یک ماه یک فامیل', 'one family''s food for a month', 'migration'),
  ('education', 'تعلیم و تربیه', 'Education',
   'کتاب، قرطاسیه، فیس و وسایل درسی برای شاگردانی که توان مالی ندارند.',
   'Books, stationery, fees and learning materials for students whose families cannot pay for them.',
   '', '', 'migration');
