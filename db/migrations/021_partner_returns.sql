-- Partner API: a user sends tokens from Sepex back to a project ("return").
-- The amount leaves the user's available balance and is locked under 'partner_return'. The project's server then
-- accepts it (it moves to the project's own Sepex account, which is what backs the credit there) or rejects it, or
-- expires_at passes; in both of those cases it goes back to the user.
-- Off until an admin sets a daily limit for a token, and only for the users an admin allowed: nobody else sees it.

CREATE TABLE partner_return_limits (
  project_id  text NOT NULL REFERENCES partner_projects (id),
  asset       text NOT NULL REFERENCES assets (code) ON UPDATE CASCADE,
  daily_cap   numeric(78, 0) NOT NULL CHECK (daily_cap >= 0),        -- all users together, rolling 24 hours; 0 = off
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, asset)
);

CREATE TABLE partner_return_users (
  project_id  text NOT NULL REFERENCES partner_projects (id),
  uid         text NOT NULL,
  allowed     boolean NOT NULL,                                      -- false = permission taken back (kept as a record)
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, uid)
);
CREATE INDEX partner_return_users_uid_idx ON partner_return_users (uid) WHERE allowed;

CREATE TABLE partner_returns (
  id           bigserial PRIMARY KEY,
  public_id    text NOT NULL UNIQUE,                                 -- the project credits each public_id once
  request_key  text NOT NULL CHECK (length(request_key) BETWEEN 8 AND 64),
  project_id   text NOT NULL REFERENCES partner_projects (id),
  from_uid     text NOT NULL,
  telegram_id  text NOT NULL CHECK (telegram_id ~ '^[1-9][0-9]{4,19}$'),  -- proved by a Telegram sign-in
  asset        text NOT NULL REFERENCES assets (code) ON UPDATE CASCADE,
  amount       numeric(78, 0) NOT NULL CHECK (amount > 0),
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'refunded')),
  reason       text CHECK (reason IS NULL OR length(reason) <= 60),  -- why it was refunded
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  settled_at   timestamptz,
  UNIQUE (from_uid, request_key),
  CHECK ((status = 'pending') = (settled_at IS NULL))
);
CREATE INDEX partner_returns_project_idx ON partner_returns (project_id, created_at);
CREATE INDEX partner_returns_user_idx ON partner_returns (from_uid, created_at DESC);
CREATE INDEX partner_returns_pending_idx ON partner_returns (expires_at) WHERE status = 'pending';
CREATE TRIGGER partner_returns_no_delete BEFORE DELETE ON partner_returns
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();
