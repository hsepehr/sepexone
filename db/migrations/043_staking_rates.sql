-- Staking pays a yearly rate on each stake instead of a share of one daily reward.
--
-- What a stake still earns until its lock ends (amount x rate x time / 365 days) is set aside when it is made: it
-- moves from the token's 'staking_rewards_pool' to its 'staking_reserved' account and is paid from there day by day.
-- So a pool can never promise more than it holds. An admin can change a plan's rate; that recalculates `reward_left`
-- of its running stakes and moves the difference between the two accounts.

ALTER TABLE staking_plans
  ADD COLUMN rate_bps int NOT NULL DEFAULT 0 CHECK (rate_bps BETWEEN 0 AND 100000),   -- 2000 = 20% a year
  ALTER COLUMN multiplier_bps SET DEFAULT 10000,                                      -- no longer used
  ADD CHECK (rate_bps = 0 OR lock_days > 0);   -- without a lock there is no end to set aside for

ALTER TABLE stakes
  ADD COLUMN rate_bps int,                                                            -- the plan's rate; NULL = ended before there were rates
  ADD COLUMN reward_left numeric(78, 0) NOT NULL DEFAULT 0 CHECK (reward_left >= 0),  -- set aside, not booked yet
  ADD COLUMN accrued_to timestamptz,                                                  -- booked up to here
  ALTER COLUMN multiplier_bps SET DEFAULT 10000,                                      -- no longer used
  ADD CHECK ((rate_bps IS NULL) = (accrued_to IS NULL)),
  ADD CHECK (rate_bps IS NOT NULL OR reward_left = 0);
CREATE INDEX stakes_due_idx ON stakes (asset) WHERE reward_left > 0;

-- No plan has a rate yet: an admin sets it and opens the plan again. Running stakes then follow their plan.
UPDATE staking_plans SET active = false, updated_by = 'migration', updated_at = now() WHERE active;
UPDATE stakes SET rate_bps = 0, accrued_to = now() WHERE status = 'active';

-- One row per token and daily run: daily_reward is what was booked, also when that is nothing. The power and legacy
-- columns, and staking_pools.daily_reward, are only history now.
ALTER TABLE staking_pool_epochs
  DROP CONSTRAINT staking_pool_epochs_daily_reward_check, ADD CHECK (daily_reward >= 0),
  DROP CONSTRAINT staking_pool_epochs_total_power_check, ADD CHECK (total_power >= 0),
  ALTER COLUMN total_power SET DEFAULT 0;
