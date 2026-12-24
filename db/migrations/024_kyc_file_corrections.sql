-- Sepex One: before the decision an admin can correct a request (some people can only send a photo by chat), ask the user
-- for one photo again, or delete a stored document. Everything an admin changes is marked and logged.

-- Which files the user was asked to send again when the last request was rejected; NULL = the whole form again.
ALTER TABLE user_kyc
  ADD COLUMN resend text[] CHECK (resend IS NULL OR (cardinality(resend) > 0 AND resend <@ ARRAY['id_front', 'id_back', 'selfie']));

-- Every document an admin deleted: who, when and why. The document itself is not kept.
CREATE TABLE kyc_file_deletions (
  id          bigserial PRIMARY KEY,
  file_id     uuid NOT NULL,
  uid         text NOT NULL,
  kind        text NOT NULL,
  admin_uid   text NOT NULL,
  reason      text NOT NULL CHECK (length(reason) BETWEEN 1 AND 300),
  deleted_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX kyc_file_deletions_uid_idx ON kyc_file_deletions (uid, deleted_at DESC);
CREATE TRIGGER kyc_file_deletions_append_only BEFORE UPDATE OR DELETE ON kyc_file_deletions
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();

-- Files an admin put in for the user. The user's own file is kept next to it until the decision.
ALTER TABLE kyc_files
  ADD COLUMN added_by      text,             -- the admin; NULL = sent by the user
  ADD COLUMN superseded_at timestamptz;      -- replaced by a file an admin added
DROP INDEX kyc_files_submission_idx;
CREATE UNIQUE INDEX kyc_files_submission_idx ON kyc_files (submission, kind) WHERE submission IS NOT NULL AND superseded_at IS NULL;

-- Every correction an admin made to a request: which field or file, before and after, who, when and why.
CREATE TABLE kyc_admin_edits (
  id          bigserial PRIMARY KEY,
  uid         text NOT NULL,
  submission  uuid NOT NULL,
  field       text NOT NULL,
  old_value   text,                          -- for a file: its id
  new_value   text,
  admin_uid   text NOT NULL,
  reason      text NOT NULL CHECK (length(reason) BETWEEN 1 AND 300),
  edited_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX kyc_admin_edits_uid_idx ON kyc_admin_edits (uid, edited_at DESC);
CREATE TRIGGER kyc_admin_edits_append_only BEFORE UPDATE OR DELETE ON kyc_admin_edits
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();
