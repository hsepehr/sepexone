-- Sepex One: optional identity verification (KYC) and fee-free project payouts.
--
-- KYC is OPTIONAL, like DeFi: nobody must verify to trade, deposit or withdraw. A user may verify
-- whenever they like. When it becomes necessary for one user (a large sum, a report, a legal request),
-- an admin marks that user "required": from then on that user cannot withdraw or send funds out of
-- their exchange account until an admin verifies them. Trading and deposits keep working.
--
-- Payouts: an admin lets a user (normally a listed project's owner) send from their own exchange
-- balance to many users at once, fee-free, with their own daily limits (separate from the normal
-- internal-transfer limits). Each payout line is an ordinary internal transfer, so recipients see it
-- in their transfer history with the project's name.

CREATE TABLE user_kyc (
  uid             text PRIMARY KEY CHECK (length(uid) BETWEEN 1 AND 128),
  status          text NOT NULL DEFAULT 'none' CHECK (status IN ('none', 'submitted', 'verified', 'rejected')),
  required        boolean NOT NULL DEFAULT false,          -- admin asked: sending out is blocked until verified
  required_reason text CHECK (required_reason IS NULL OR length(required_reason) <= 300),
  full_name       text CHECK (full_name IS NULL OR length(full_name) <= 120),
  country         text CHECK (country IS NULL OR length(country) <= 60),
  id_type         text CHECK (id_type IS NULL OR id_type IN ('national_id', 'passport', 'driving_license', 'other')),
  id_number       text CHECK (id_number IS NULL OR length(id_number) <= 60),
  birth_date      date,
  contact         text CHECK (contact IS NULL OR length(contact) <= 200),   -- phone / Telegram for a video check
  submitted_at    timestamptz,
  review_note     text CHECK (review_note IS NULL OR length(review_note) <= 300),
  reviewed_by     text,
  reviewed_at     timestamptz,
  updated_by      text NOT NULL,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX user_kyc_queue_idx ON user_kyc (status, required) WHERE status = 'submitted' OR required;

CREATE TABLE user_kyc_history (
  id          bigserial PRIMARY KEY,
  uid         text NOT NULL,
  old_row     jsonb,
  new_row     jsonb NOT NULL,
  changed_by  text NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION user_kyc_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO user_kyc_history (uid, old_row, new_row, changed_by)
  VALUES (NEW.uid, CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END, to_jsonb(NEW), NEW.updated_by);
  RETURN NEW;
END $$;
CREATE TRIGGER user_kyc_audit_trg AFTER INSERT OR UPDATE ON user_kyc FOR EACH ROW EXECUTE FUNCTION user_kyc_audit();
CREATE TRIGGER user_kyc_no_delete BEFORE DELETE ON user_kyc FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();

-- Who may send payouts, and how much.
CREATE TABLE payout_senders (
  uid          text PRIMARY KEY CHECK (length(uid) BETWEEN 1 AND 128),
  enabled      boolean NOT NULL DEFAULT true,
  label        text NOT NULL CHECK (length(label) BETWEEN 1 AND 40),   -- shown to recipients, e.g. "ANTS Project"
  max_per_day  int NOT NULL DEFAULT 1000 CHECK (max_per_day BETWEEN 1 AND 100000),  -- payout lines per rolling 24h
  updated_by   text NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE payout_sender_caps (
  uid        text NOT NULL REFERENCES payout_senders(uid),
  asset      text NOT NULL REFERENCES assets(code) ON UPDATE CASCADE,
  daily_cap  numeric(78, 0) NOT NULL CHECK (daily_cap >= 0),           -- per rolling 24h; 0 = not allowed
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (uid, asset)
);

CREATE TABLE payout_senders_history (
  id          bigserial PRIMARY KEY,
  scope       text NOT NULL,
  old_row     jsonb,
  new_row     jsonb NOT NULL,
  changed_by  text NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION payout_senders_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO payout_senders_history (scope, old_row, new_row, changed_by)
  VALUES (NEW.uid || coalesce(':' || (to_jsonb(NEW) ->> 'asset'), ''),
          CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END, to_jsonb(NEW), NEW.updated_by);
  RETURN NEW;
END $$;
CREATE TRIGGER payout_senders_audit_trg AFTER INSERT OR UPDATE ON payout_senders FOR EACH ROW EXECUTE FUNCTION payout_senders_audit();
CREATE TRIGGER payout_sender_caps_audit_trg AFTER INSERT OR UPDATE ON payout_sender_caps FOR EACH ROW EXECUTE FUNCTION payout_senders_audit();
CREATE TRIGGER payout_senders_no_delete BEFORE DELETE ON payout_senders FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();

-- One confirmed batch (a single send is a batch of one).
CREATE TABLE payout_batches (
  id          bigserial PRIMARY KEY,
  public_id   text NOT NULL UNIQUE,
  nonce       text NOT NULL UNIQUE,            -- from the confirmation token: a batch can never be sent twice
  sender_uid  text NOT NULL,
  asset       text NOT NULL REFERENCES assets(code) ON UPDATE CASCADE,
  lines       int NOT NULL CHECK (lines > 0),
  total       numeric(78, 0) NOT NULL CHECK (total > 0),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payout_batches_sender_idx ON payout_batches (sender_uid, created_at DESC);
CREATE TRIGGER payout_batches_append_only BEFORE UPDATE OR DELETE ON payout_batches
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();

-- Payout lines are internal transfers that belong to a batch (they do not count against the
-- sender's normal internal-transfer limits).
ALTER TABLE internal_transfers ADD COLUMN payout_batch text REFERENCES payout_batches(public_id);
CREATE INDEX internal_transfers_payout_idx ON internal_transfers (from_uid, created_at DESC) WHERE payout_batch IS NOT NULL;
