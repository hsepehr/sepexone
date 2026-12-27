-- A deleted staking plan that was never used is removed. One with stakes stays for them, hidden everywhere.
ALTER TABLE staking_plans ADD COLUMN deleted_at timestamptz;
