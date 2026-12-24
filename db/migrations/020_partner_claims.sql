-- Partner API: a transfer to a Telegram user without a Sepex account is held ("pending") in the project's own
-- account, locked under 'partner_claim'. It is paid when that Telegram user opens Sepex, or goes back to the
-- project when expires_at passes. expires_at stays set on such rows; it is NULL on transfers that were paid at once.

ALTER TABLE partner_transfers
  ADD COLUMN status      text NOT NULL DEFAULT 'completed' CHECK (status IN ('pending', 'completed', 'expired')),
  ADD COLUMN note        text,
  ADD COLUMN expires_at  timestamptz,
  ADD COLUMN settled_at  timestamptz,
  ALTER COLUMN to_uid DROP NOT NULL,
  ALTER COLUMN payout_batch DROP NOT NULL,
  ADD CONSTRAINT partner_transfers_paid_check CHECK ((status = 'completed') = (to_uid IS NOT NULL AND payout_batch IS NOT NULL)),
  ADD CONSTRAINT partner_transfers_held_check CHECK (status = 'completed' OR (expires_at IS NOT NULL AND recipient_type = 'telegram'));

CREATE INDEX partner_transfers_pending_idx ON partner_transfers (recipient_value) WHERE status = 'pending';
CREATE INDEX partner_transfers_held_idx ON partner_transfers (project_id, created_at) WHERE expires_at IS NOT NULL;
