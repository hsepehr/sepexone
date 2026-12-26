-- Sepex One: a second step before money leaves an account, and an admin switch per account.
--
-- Large sends (withdrawals, internal transfers, payouts and returns to a project, of 24 hours together) above
-- second_factor_above_usd need a code from an authenticator app, or a tap in the user's own Telegram.
-- With an authenticator, every withdrawal and every new wallet needs a code too. See server/security/guard.ts.
ALTER TABLE hot_wallet_settings
  ADD COLUMN second_factor_above_usd numeric(12, 2) DEFAULT 100 CHECK (second_factor_above_usd >= 0);  -- NULL = off, 0 = every send

-- blocked: an admin closed withdrawals and sends of this account, apart from its KYC.
-- hold_until: closed for a while by itself, after an admin removed a lost authenticator.
CREATE TABLE user_security (
  uid           text PRIMARY KEY CHECK (length(uid) BETWEEN 1 AND 128),
  blocked       boolean NOT NULL DEFAULT false,
  block_reason  text CHECK (length(block_reason) <= 300),
  hold_until    timestamptz,
  confirmed_at  timestamptz,                     -- last large send the user confirmed; the 24 hour total starts again there
  updated_by    text NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT blocked OR block_reason IS NOT NULL)
);
CREATE INDEX user_security_blocked_idx ON user_security (updated_at DESC) WHERE blocked;

-- The authenticator secret, encrypted by the server; the database alone is not enough to make codes.
CREATE TABLE user_totp (
  uid           text PRIMARY KEY CHECK (length(uid) BETWEEN 1 AND 128),
  secret        bytea NOT NULL,
  enabled_at    timestamptz,                     -- NULL while the user has not entered a first code
  last_step     bigint NOT NULL DEFAULT 0,       -- a code works once
  failures      int NOT NULL DEFAULT 0,
  locked_until  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE user_backup_codes (
  uid        text NOT NULL REFERENCES user_totp(uid) ON DELETE CASCADE,
  code_hash  bytea NOT NULL,
  used_at    timestamptz,
  PRIMARY KEY (uid, code_hash)
);

-- One question sent to the user's Telegram. It confirms exactly one action, once.
CREATE TABLE send_confirmations (
  id            text PRIMARY KEY,
  uid           text NOT NULL,
  action        text NOT NULL,
  message       text NOT NULL,
  telegram_ids  text[] NOT NULL,                 -- who may answer
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'used')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  decided_by    text,
  decided_at    timestamptz
);
CREATE INDEX send_confirmations_uid_idx ON send_confirmations (uid, created_at DESC);

CREATE TABLE user_security_events (
  id          bigserial PRIMARY KEY,
  uid         text NOT NULL,
  action      text NOT NULL,
  actor       text NOT NULL,
  note        text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX user_security_events_uid_idx ON user_security_events (uid, id DESC);
CREATE TRIGGER user_security_events_append_only BEFORE UPDATE OR DELETE ON user_security_events
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();

-- A closed account's withdrawals are never paid by themselves. In the database, because the signer is deployed
-- separately and promotes delayed withdrawals too. An admin's own approval passes (auto_approved_at is empty).
CREATE FUNCTION withdrawals_blocked_account() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'approved' AND NEW.auto_approved_at IS NOT NULL
     AND EXISTS (SELECT 1 FROM user_security s WHERE s.uid = NEW.uid AND (s.blocked OR s.hold_until > now()))
  THEN
    NEW.status := 'review';
    NEW.auto_approved_at := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER withdrawals_b_blocked_account BEFORE INSERT OR UPDATE OF status ON withdrawals
  FOR EACH ROW EXECUTE FUNCTION withdrawals_blocked_account();

-- approved -> review: closing an account takes its queued payouts back to the admin.
CREATE OR REPLACE FUNCTION withdrawals_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  allowed boolean;
BEGIN
  IF NEW.uid <> OLD.uid OR NEW.asset <> OLD.asset OR NEW.amount <> OLD.amount OR NEW.fee <> OLD.fee
     OR NEW.net_amount <> OLD.net_amount OR NEW.to_address <> OLD.to_address OR NEW.public_id <> OLD.public_id THEN
    RAISE EXCEPTION 'withdrawals: amount, asset, owner and destination are immutable';
  END IF;
  IF NEW.status <> OLD.status THEN
    allowed := (OLD.status, NEW.status) IN (
      ('pending_delay', 'approved'), ('pending_delay', 'review'), ('pending_delay', 'cancelled'), ('pending_delay', 'rejected'),
      ('review', 'approved'), ('review', 'rejected'), ('review', 'cancelled'),
      ('approved', 'signing'), ('approved', 'rejected'), ('approved', 'review'),
      ('signing', 'completed'), ('signing', 'failed'), ('signing', 'approved'),
      ('failed', 'approved'), ('failed', 'rejected'), ('failed', 'completed'));
    IF NOT allowed THEN
      RAISE EXCEPTION 'withdrawals: transition % -> % is not allowed', OLD.status, NEW.status;
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
