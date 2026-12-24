-- Sepex One: full identity verification: document photos, a selfie video, address and phone, on the web or in the
-- Telegram bot.
--
-- The files themselves are NOT in this database. They are encrypted by the server and kept in a private bucket
-- (server/kyc/files.ts); this table only knows which file belongs to whom. Every time an admin opens a file it is
-- written to kyc_file_views.

ALTER TABLE user_kyc
  ADD COLUMN residence_country text CHECK (residence_country IS NULL OR length(residence_country) = 2),
  ADD COLUMN address           text CHECK (address IS NULL OR length(address) <= 300),
  ADD COLUMN phone             text CHECK (phone IS NULL OR length(phone) <= 20),
  ADD COLUMN email             text CHECK (email IS NULL OR length(email) <= 254),
  ADD COLUMN email_verified    boolean NOT NULL DEFAULT false,   -- the address the person signs in with (confirmed by Google)
  ADD COLUMN nationality       text CHECK (nationality IS NULL OR length(nationality) = 2),
  ADD COLUMN id_expiry         date,
  ADD COLUMN submission        uuid,                    -- the files of the last submission; NULL = sent before this version
  ADD COLUMN submitted_via     text CHECK (submitted_via IS NULL OR submitted_via IN ('web', 'telegram')),
  ADD COLUMN user_note         text CHECK (user_note IS NULL OR length(user_note) <= 300),  -- the user to the reviewer
  -- The last verification that was accepted. It stays valid while a renewal is under review, and ends with the document.
  ADD COLUMN verified_at         timestamptz,
  ADD COLUMN verified_until      date,                    -- last valid day; NULL = no end
  ADD COLUMN verified_submission uuid,
  ADD COLUMN verified_name       text,
  ADD COLUMN verified_country    text;

UPDATE user_kyc SET verified_at = COALESCE(reviewed_at, updated_at), verified_name = full_name, verified_country = country,
       updated_by = 'migration:023'
 WHERE status = 'verified';

ALTER TABLE user_kyc DROP CONSTRAINT user_kyc_id_type_check;
ALTER TABLE user_kyc ADD CONSTRAINT user_kyc_id_type_check
  CHECK (id_type IS NULL OR id_type IN ('national_id', 'passport', 'driving_license', 'residence_permit', 'refugee_document', 'other'));

-- What the rest of the exchange asks: is this person verified TODAY, and under which name?
--   verified   accepted and not ended (also while a renewal waits for review or was refused)
--   submitted  waiting for review, no valid verification
--   rejected   refused, no valid verification
--   expired    was verified, the document has ended
--   none       nothing sent
CREATE VIEW user_identity AS
SELECT uid, required, required_reason,
       CASE WHEN (verified_at IS NOT NULL OR status = 'verified') AND (verified_until IS NULL OR verified_until >= current_date) THEN 'verified'
            WHEN status IN ('submitted', 'rejected') THEN status
            WHEN status = 'verified' OR verified_at IS NOT NULL THEN 'expired'
            ELSE 'none' END AS status,
       COALESCE(verified_name, full_name) AS full_name,
       COALESCE(verified_country, country) AS country,
       verified_until,
       COALESCE(verified_until < current_date, false) AS ended  -- was verified, and the document has ended since
  FROM user_kyc;

-- finds the same document number used by another account
CREATE INDEX user_kyc_id_number_idx ON user_kyc ((regexp_replace(upper(id_number), '[^[:alnum:]]', '', 'g'))) WHERE id_number IS NOT NULL;

CREATE TABLE kyc_files (
  id          uuid PRIMARY KEY,
  uid         text NOT NULL CHECK (length(uid) BETWEEN 1 AND 128),
  kind        text NOT NULL CHECK (kind IN ('id_front', 'id_back', 'selfie')),
  mime        text NOT NULL,
  size        int NOT NULL CHECK (size > 0),
  code        text,                                     -- selfie: the digits the person had to say
  via         text NOT NULL CHECK (via IN ('web', 'telegram')),
  submission  uuid,                                     -- NULL = uploaded, not sent for review yet
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX kyc_files_draft_idx ON kyc_files (uid, kind) WHERE submission IS NULL;
CREATE UNIQUE INDEX kyc_files_submission_idx ON kyc_files (submission, kind) WHERE submission IS NOT NULL;
CREATE INDEX kyc_files_stale_idx ON kyc_files (created_at) WHERE submission IS NULL;

CREATE TABLE kyc_file_views (
  id         bigserial PRIMARY KEY,
  file_id    uuid NOT NULL,
  uid        text NOT NULL,
  kind       text NOT NULL,
  admin_uid  text NOT NULL,
  viewed_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX kyc_file_views_uid_idx ON kyc_file_views (uid, viewed_at DESC);
CREATE TRIGGER kyc_file_views_append_only BEFORE UPDATE OR DELETE ON kyc_file_views
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();

-- Where a person is in the Telegram bot's questions. `data` holds the answers until they are sent, then it is emptied.
CREATE TABLE kyc_bot_sessions (
  tg_id        text PRIMARY KEY CHECK (tg_id ~ '^[0-9]{1,20}$'),
  lang         text NOT NULL DEFAULT 'en' CHECK (lang IN ('fa', 'en')),
  step         text,
  data         jsonb NOT NULL DEFAULT '{}',
  updated_at   timestamptz NOT NULL DEFAULT now()
);
