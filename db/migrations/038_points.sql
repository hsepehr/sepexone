-- Sepex points (season 1: Spot, P2P and tasks).
--
-- Points are not money: they are not in the ledger, cannot be sent or sold, and nothing here promises a value.
-- Base points come from fees that Sepex really received (points_per_usd for each US dollar), whether the trade won
-- or lost. Task points are small, and only for accounts with a verified identity. Futures points stay with Orderly.
-- A row of points_events never changes; an admin corrects with another row. See server/points/points.ts.

CREATE TABLE points_settings (
  id                boolean PRIMARY KEY DEFAULT true CHECK (id),
  points_per_usd    int NOT NULL DEFAULT 100 CHECK (points_per_usd BETWEEN 1 AND 10000),
  telegram_channel  text CHECK (telegram_channel ~ '^@[A-Za-z][A-Za-z0-9_]{4,31}$'),   -- the bot must be an admin of it
  updated_by        text NOT NULL,
  updated_at        timestamptz NOT NULL DEFAULT now()
);
INSERT INTO points_settings (updated_by) VALUES ('migration');

-- No season = nobody earns yet. An admin starts it; what happened before does not count.
CREATE TABLE points_seasons (
  id          serial PRIMARY KEY,
  starts_at   timestamptz NOT NULL,
  ends_at     timestamptz NOT NULL,
  synced_at   timestamptz,          -- every trade and P2P order up to then has its points
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);

CREATE TABLE points_tasks (
  code        text PRIMARY KEY,
  points      int NOT NULL CHECK (points BETWEEN 1 AND 10000),
  enabled     boolean NOT NULL DEFAULT true,
  position    int NOT NULL,
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO points_tasks (code, points, position, updated_by) VALUES
  ('kyc', 100, 1, 'migration'),
  ('authenticator', 50, 2, 'migration'),
  ('first_deposit', 50, 3, 'migration'),
  ('first_spot', 30, 4, 'migration'),
  ('first_p2p', 50, 5, 'migration'),
  ('telegram', 10, 6, 'migration'),
  ('weekly_trader', 30, 7, 'migration'),
  ('staking_30d', 50, 8, 'migration');

-- Tasks that an admin writes: a post to share, a page to visit, a daily visit. The reward is points, or a token that is
-- transferred from the exchange balance of the admin who confirmed it (payer_uid) with their PIN.
-- See server/points/customTasks.ts.
CREATE TABLE points_custom_tasks (
  id            serial PRIMARY KEY,
  title         text NOT NULL CHECK (length(title) BETWEEN 1 AND 80),
  description   text NOT NULL DEFAULT '' CHECK (length(description) <= 240),
  title_en      text CHECK (length(title_en) BETWEEN 1 AND 80),
  description_en text CHECK (length(description_en) BETWEEN 1 AND 240),
  url           text CHECK (length(url) <= 500 AND url ~ '^(https://|/)'),
  button        text CHECK (length(button) BETWEEN 1 AND 24),
  repeat_hours  int CHECK (repeat_hours BETWEEN 1 AND 8760),            -- NULL = once
  verify        text NOT NULL CHECK (verify IN ('click', 'manual')),    -- manual: an admin looks at every one
  points        int CHECK (points BETWEEN 1 AND 10000),
  asset         text REFERENCES assets(code) ON UPDATE CASCADE,
  amount        numeric(78, 0) CHECK (amount > 0),                      -- smallest units
  payer_uid     text,
  max_people    int CHECK (max_people BETWEEN 1 AND 1000000),          -- how many users can do it; NULL = everyone
  enabled       boolean NOT NULL DEFAULT true,
  deleted_at    timestamptz,
  created_by    text NOT NULL,
  updated_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((points IS NULL) = (asset IS NOT NULL)),
  CHECK (num_nonnulls(asset, amount, payer_uid) IN (0, 3))
);

-- started: opened the link; pending: waits for an admin; paid: has the reward. The reward is copied from the task when
-- it is claimed, so a later edit does not change what someone already did.
CREATE TABLE points_task_claims (
  id            bigserial PRIMARY KEY,
  task_id       int NOT NULL REFERENCES points_custom_tasks(id),
  uid           text NOT NULL CHECK (length(uid) BETWEEN 1 AND 128),
  status        text NOT NULL CHECK (status IN ('started', 'pending', 'paid', 'rejected')),
  proof         text CHECK (length(proof) <= 300),
  points        int,
  asset         text REFERENCES assets(code) ON UPDATE CASCADE,
  amount        numeric(78, 0),
  payer_uid     text,
  payout_batch  text REFERENCES payout_batches(public_id),
  note          text CHECK (length(note) <= 200),
  started_at    timestamptz NOT NULL DEFAULT now(),
  claimed_at    timestamptz,                                            -- the hours until the next time count from here
  decided_at    timestamptz,
  decided_by    text,
  CHECK (status = 'started' OR (claimed_at IS NOT NULL AND num_nonnulls(points, asset) = 1))
);
CREATE UNIQUE INDEX points_task_claims_open_idx ON points_task_claims (task_id, uid) WHERE status IN ('started', 'pending');
CREATE INDEX points_task_claims_uid_idx ON points_task_claims (uid, task_id, id DESC);
CREATE INDEX points_task_claims_task_idx ON points_task_claims (task_id, status, uid);
CREATE INDEX points_task_claims_pending_idx ON points_task_claims (id) WHERE status = 'pending';

CREATE TABLE points_events (
  id           bigserial PRIMARY KEY,
  season_id    int NOT NULL REFERENCES points_seasons(id),
  uid          text NOT NULL CHECK (length(uid) BETWEEN 1 AND 128),
  kind         text NOT NULL CHECK (kind IN ('spot', 'p2p', 'task', 'adjust')),
  points       numeric(20, 4) NOT NULL CHECK (points >= 0 OR kind = 'adjust'),
  fee_usd      numeric(24, 8) NOT NULL DEFAULT 0 CHECK (fee_usd >= 0),
  volume_usd   numeric(24, 8) NOT NULL DEFAULT 0 CHECK (volume_usd >= 0),
  source_key   text NOT NULL UNIQUE,   -- what it is for, so nothing is ever counted twice
  task         text REFERENCES points_tasks(code),
  custom_task  int REFERENCES points_custom_tasks(id),
  note         text CHECK (length(note) <= 300),
  occurred_at  timestamptz NOT NULL,
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(task, custom_task) = CASE WHEN kind = 'task' THEN 1 ELSE 0 END),
  CHECK (kind <> 'adjust' OR note IS NOT NULL)
);
CREATE INDEX points_events_uid_idx ON points_events (season_id, uid, id DESC);
CREATE TRIGGER points_events_append_only BEFORE UPDATE OR DELETE ON points_events
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();
CREATE TRIGGER points_events_no_truncate BEFORE TRUNCATE ON points_events
  FOR EACH STATEMENT EXECUTE FUNCTION ledger_forbid_change();

-- One Telegram account counts for one Sepex account.
CREATE TABLE points_telegram_members (
  uid          text PRIMARY KEY,
  telegram_id  text NOT NULL UNIQUE,
  checked_at   timestamptz NOT NULL DEFAULT now()
);

-- New trades and finished P2P orders are looked up by time.
CREATE INDEX trades_created_idx ON trades (created_at);
CREATE INDEX p2p_orders_finished_idx ON p2p_orders (finished_at) WHERE status = 'completed';
