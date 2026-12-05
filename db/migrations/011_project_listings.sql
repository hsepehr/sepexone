-- Sepex One: token projects apply to be listed (phase 1 of "project pools").
--
-- A project builds its own pool on STON.fi from its own wallet (that pool gives the live price), then
-- applies here. The server checks the token automatically (STON.fi flags, a STON.fi pool exists, not
-- listed yet) and an admin approves or rejects. Approving adds the token and opens a TOKEN/quote spot
-- market in ONE database transaction; both start switched off / halted like every admin listing.
--
-- Listing fee: optional. The default comes from project_listing_settings (0 = free). The admin can change
-- the fee of a pending application. A fee > 0 is charged from the applicant's exchange balance at approval
-- (ledger 'fee' transaction into system:fees), so a failed charge means no listing.

CREATE TABLE project_listing_settings (
  id            boolean PRIMARY KEY DEFAULT true CHECK (id),
  fee_asset     text NOT NULL DEFAULT 'USDT',
  default_fee   numeric(78, 0) NOT NULL DEFAULT 0 CHECK (default_fee >= 0),   -- smallest units of fee_asset
  max_pending_per_user int NOT NULL DEFAULT 3 CHECK (max_pending_per_user BETWEEN 1 AND 50),
  updated_by    text NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
INSERT INTO project_listing_settings (id, updated_by) VALUES (true, 'migration');

CREATE TABLE project_listings (
  id              bigserial PRIMARY KEY,
  public_id       text NOT NULL UNIQUE,
  applicant_uid   text NOT NULL CHECK (length(applicant_uid) BETWEEN 1 AND 128),
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  chain           text NOT NULL DEFAULT 'TON' CHECK (chain IN ('TON')),
  token_address   text NOT NULL,                 -- jetton master, bounceable url-safe form
  token_raw       text NOT NULL,                 -- 0:<hex>, for duplicate checks
  symbol          text NOT NULL CHECK (length(symbol) BETWEEN 1 AND 32),
  name            text NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  decimals        int  NOT NULL CHECK (decimals BETWEEN 0 AND 18),
  image_url       text,
  pool_address    text NOT NULL,                 -- the STON.fi pool that gives the live price
  quote_asset     text NOT NULL DEFAULT 'USDT',
  website         text,
  telegram        text,
  twitter         text,
  description     text CHECK (description IS NULL OR length(description) <= 1000),
  contact         text CHECK (contact IS NULL OR length(contact) <= 200),
  checks          jsonb NOT NULL,                -- the automatic check result at submission
  fee_asset       text NOT NULL,
  listing_fee     numeric(78, 0) NOT NULL CHECK (listing_fee >= 0),
  fee_tx_id       bigint,                        -- ledger transaction that charged the fee
  asset_code      text,                          -- set on approval
  market_symbol   text,                          -- set on approval
  review_note     text CHECK (review_note IS NULL OR length(review_note) <= 500),
  reviewed_by     text,
  reviewed_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_by      text NOT NULL,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'approved' OR (asset_code IS NOT NULL AND market_symbol IS NOT NULL))
);

-- one open (pending or approved) application per token
CREATE UNIQUE INDEX project_listings_one_open ON project_listings (token_raw) WHERE status IN ('pending', 'approved');
CREATE INDEX project_listings_by_user ON project_listings (applicant_uid, created_at DESC);
CREATE INDEX project_listings_by_status ON project_listings (status, created_at DESC);

CREATE TABLE project_listings_history (
  id          bigserial PRIMARY KEY,
  scope       text NOT NULL,                 -- 'settings' or the listing public_id
  old_row     jsonb,
  new_row     jsonb NOT NULL,
  changed_by  text NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION project_listings_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'project_listing_settings' THEN
    INSERT INTO project_listings_history (scope, old_row, new_row, changed_by)
    VALUES ('settings', CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END, to_jsonb(NEW), NEW.updated_by);
  ELSE
    INSERT INTO project_listings_history (scope, old_row, new_row, changed_by)
    VALUES (NEW.public_id, CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END, to_jsonb(NEW), NEW.updated_by);
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER project_listing_settings_audit_trg AFTER INSERT OR UPDATE ON project_listing_settings
  FOR EACH ROW EXECUTE FUNCTION project_listings_audit();
CREATE TRIGGER project_listings_audit_trg AFTER INSERT OR UPDATE ON project_listings
  FOR EACH ROW EXECUTE FUNCTION project_listings_audit();
CREATE TRIGGER project_listings_no_delete BEFORE DELETE ON project_listings
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();
CREATE TRIGGER project_listing_settings_no_delete BEFORE DELETE ON project_listing_settings
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();
