-- Partner API: a project (a payout sender, 013) sends from its own exchange balance to Sepex accounts from its
-- own server, with an API key, and is told about each transfer by a signed webhook.
-- Off by default: an admin creates the project, turns it on and hands over the key.

CREATE TABLE partner_projects (
  id              text PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9-]{1,30}$'),       -- e.g. "kabuli-paisa-3fa91c"
  sender_uid      text NOT NULL UNIQUE REFERENCES payout_senders (uid),                   -- pays; its limits and name apply
  enabled         boolean NOT NULL DEFAULT false,
  key_hash        text UNIQUE CHECK (key_hash IS NULL OR key_hash ~ '^[0-9a-f]{64}$'),  -- sha256; the key itself is never stored
  key_hint        text,                                                             -- last 4 characters, to recognise a key
  secret_version  int NOT NULL DEFAULT 1,                                           -- the webhook secret is derived from this
  webhook_url     text CHECK (webhook_url IS NULL OR (webhook_url ~ '^https://' AND length(webhook_url) <= 500)),
  updated_by      text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- One row per completed API transfer. (project_id, external_id) is the project's own withdrawal id:
-- the same withdrawal can never be paid twice.
CREATE TABLE partner_transfers (
  id               bigserial PRIMARY KEY,
  project_id       text NOT NULL REFERENCES partner_projects (id),
  external_id      text NOT NULL CHECK (length(external_id) BETWEEN 1 AND 160),
  asset            text NOT NULL REFERENCES assets (code) ON UPDATE CASCADE,
  amount           numeric(78, 0) NOT NULL CHECK (amount > 0),
  recipient_type   text NOT NULL CHECK (recipient_type IN ('telegram', 'account')),
  recipient_value  text NOT NULL,
  recipient_label  text NOT NULL,
  to_uid           text NOT NULL,
  payout_batch     text NOT NULL UNIQUE REFERENCES payout_batches (public_id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, external_id)
);
CREATE TRIGGER partner_transfers_no_delete BEFORE DELETE ON partner_transfers
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();

-- Webhooks waiting to be delivered (written in the same transaction as the transfer).
CREATE TABLE partner_webhooks (
  id            bigserial PRIMARY KEY,
  event_id      text NOT NULL UNIQUE,
  project_id    text NOT NULL REFERENCES partner_projects (id),
  payload       jsonb NOT NULL,
  state         text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'delivered', 'failed')),
  attempts      int NOT NULL DEFAULT 0,
  next_at       timestamptz NOT NULL DEFAULT now(),
  last_error    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  delivered_at  timestamptz
);
CREATE INDEX partner_webhooks_due_idx ON partner_webhooks (next_at) WHERE state = 'pending';
CREATE INDEX partner_webhooks_project_idx ON partner_webhooks (project_id, id DESC);
