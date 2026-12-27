-- Staking pools: one per listed token, on any network, funded from the user's exchange balance.
--
-- A stake moves tokens from the user's 'available' account to their 'staked' account of the same token, so the
-- network the token lives on does not matter here. Rewards are paid in the same token from the system account
-- 'staking_rewards_pool'. The older PAISA positions (Firestore, paid in on-chain) share the PAISA pool's daily
-- reward until they are paid back: see legacy_power / legacy_reward below and server/staking/epoch.ts.
-- Amounts are in the token's smallest units.

CREATE TABLE staking_pools (
  asset         text PRIMARY KEY REFERENCES assets(code) ON DELETE CASCADE,
  active        boolean NOT NULL DEFAULT false,       -- accepts new stakes; running stakes keep earning either way
  daily_reward  numeric(78, 0) NOT NULL DEFAULT 0 CHECK (daily_reward >= 0),
  updated_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE staking_plans (
  id              bigserial PRIMARY KEY,
  asset           text NOT NULL REFERENCES staking_pools(asset) ON DELETE CASCADE,
  label           text NOT NULL CHECK (length(label) BETWEEN 1 AND 64),
  lock_days       int  NOT NULL CHECK (lock_days BETWEEN 0 AND 3650),
  multiplier_bps  int  NOT NULL CHECK (multiplier_bps BETWEEN 1000 AND 100000),   -- 10000 = x1
  min_stake       numeric(78, 0) NOT NULL DEFAULT 0 CHECK (min_stake >= 0),
  active          boolean NOT NULL DEFAULT true,
  updated_by      text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, asset)
);
CREATE INDEX staking_plans_asset_idx ON staking_plans (asset);

-- The plan's terms are copied, so changing a plan never changes a running stake.
CREATE TABLE stakes (
  id              bigserial PRIMARY KEY,
  public_id       text NOT NULL UNIQUE,
  uid             text NOT NULL CHECK (length(uid) BETWEEN 1 AND 128),
  asset           text NOT NULL REFERENCES staking_pools(asset),
  plan_id         bigint NOT NULL,
  plan_label      text NOT NULL,
  amount          numeric(78, 0) NOT NULL CHECK (amount > 0),
  multiplier_bps  int NOT NULL,
  lock_days       int NOT NULL,
  unlock_at       timestamptz NOT NULL,
  earned          numeric(78, 0) NOT NULL DEFAULT 0 CHECK (earned >= 0),
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
  stake_tx_id     bigint NOT NULL REFERENCES ledger_transactions(id),
  unstake_tx_id   bigint REFERENCES ledger_transactions(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  closed_at       timestamptz,
  FOREIGN KEY (plan_id, asset) REFERENCES staking_plans (id, asset),
  CHECK ((status = 'closed') = (unstake_tx_id IS NOT NULL AND closed_at IS NOT NULL))
);
CREATE INDEX stakes_uid_idx ON stakes (uid, id DESC);
CREATE INDEX stakes_active_idx ON stakes (asset) WHERE status = 'active';

-- One distribution per token and day. The split between new stakes and old PAISA positions is fixed here, so a
-- run that stops half way continues with the same numbers and the daily reward is never spent twice.
CREATE TABLE staking_pool_epochs (
  asset          text NOT NULL REFERENCES staking_pools(asset),
  epoch_date     date NOT NULL,
  daily_reward   numeric(78, 0) NOT NULL CHECK (daily_reward > 0),
  total_power    numeric(78, 0) NOT NULL CHECK (total_power > 0),
  legacy_power   numeric(78, 0) NOT NULL DEFAULT 0 CHECK (legacy_power >= 0),
  legacy_reward  numeric(78, 0) NOT NULL DEFAULT 0 CHECK (legacy_reward >= 0),
  executed_by    text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (asset, epoch_date),
  CHECK (legacy_power <= total_power AND legacy_reward <= daily_reward)
);

CREATE TABLE stake_rewards (
  id            bigserial PRIMARY KEY,
  stake_id      bigint NOT NULL REFERENCES stakes(id),
  uid           text NOT NULL,
  asset         text NOT NULL,
  epoch_date    date NOT NULL,
  amount        numeric(78, 0) NOT NULL CHECK (amount > 0),
  ledger_tx_id  bigint REFERENCES ledger_transactions(id),   -- NULL = still owed
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (stake_id, epoch_date),
  FOREIGN KEY (asset, epoch_date) REFERENCES staking_pool_epochs (asset, epoch_date)
);
CREATE INDEX stake_rewards_uid_idx ON stake_rewards (uid, id DESC);
CREATE INDEX stake_rewards_owed_idx ON stake_rewards (asset, id) WHERE ledger_tx_id IS NULL;
