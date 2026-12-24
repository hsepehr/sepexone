-- Who may withdraw from the hot wallet without a person looking:
--  * an account's first withdrawal always needs an admin. "Trusted" = one of its withdrawals was approved by an
--    admin and paid. Until then nothing of that account is approved automatically.
--  * above kyc_above_usd (all of a user's withdrawals of 30 days together) the user must be verified (user_kyc).
ALTER TABLE hot_wallet_settings
  ADD COLUMN first_needs_admin boolean NOT NULL DEFAULT true,
  ADD COLUMN kyc_above_usd     numeric(12, 2) DEFAULT 100 CHECK (kyc_above_usd >= 0);   -- NULL = off, 0 = every withdrawal

-- When the admin chat was told that this withdrawal waits for a decision.
ALTER TABLE withdrawals ADD COLUMN admin_alerted_at timestamptz;

-- In the database, not only in the website: the signer is deployed separately, promotes delayed withdrawals too,
-- and an older copy of it must not skip the rule. An admin's own approval leaves auto_approved_at empty and passes.
CREATE FUNCTION withdrawals_first_needs_admin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'approved' AND NEW.auto_approved_at IS NOT NULL
     AND (TG_OP = 'INSERT' OR OLD.status IN ('pending_delay', 'review'))
     AND (SELECT first_needs_admin FROM hot_wallet_settings WHERE id)
     AND NOT EXISTS (SELECT 1 FROM withdrawals w WHERE w.uid = NEW.uid AND w.status = 'completed' AND w.reviewed_by IS NOT NULL)
  THEN
    NEW.status := 'review';
    NEW.auto_approved_at := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER withdrawals_a_first_needs_admin BEFORE INSERT OR UPDATE OF status ON withdrawals
  FOR EACH ROW EXECUTE FUNCTION withdrawals_first_needs_admin();
