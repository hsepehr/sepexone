-- Support chat through the Telegram bot, and messages from the admin to one user or everyone. See server/messages/.

-- Who answers support: a private Telegram chat with the bot. Empty = ADMIN_TELEGRAM_CHAT_ID of the server.
CREATE TABLE support_settings (
  id          boolean PRIMARY KEY DEFAULT true CHECK (id),
  chat_id     text CHECK (chat_id ~ '^[0-9]{5,20}$'),
  updated_by  text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO support_settings DEFAULT VALUES;

-- Which message in the support chat belongs to which person, so that a reply goes back to them.
-- The words themselves are not kept here: they stay in Telegram.
CREATE TABLE support_messages (
  id                  bigserial PRIMARY KEY,
  tg_id               text NOT NULL,
  user_message_id     bigint NOT NULL,             -- in the person's own chat with the bot
  support_chat_id     text NOT NULL,
  support_message_id  bigint NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (support_chat_id, support_message_id)
);
CREATE INDEX support_messages_person_idx ON support_messages (tg_id, id DESC);

-- Messages from the admin. A message to everyone is one row, not one per user.
CREATE TABLE admin_messages (
  id            bigserial PRIMARY KEY,
  request_id    text NOT NULL UNIQUE CHECK (length(request_id) BETWEEN 8 AND 64),  -- a repeated click sends once
  audience      text NOT NULL CHECK (audience IN ('one', 'all')),
  uid           text CHECK (length(uid) BETWEEN 1 AND 128),
  title         text NOT NULL CHECK (length(title) BETWEEN 1 AND 100),
  body          text NOT NULL CHECK (length(body) BETWEEN 1 AND 3000),
  in_app        boolean NOT NULL,
  telegram      boolean NOT NULL,
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  withdrawn_by  text,
  withdrawn_at  timestamptz,                       -- taken out of the app, and not sent to anyone else
  CHECK ((audience = 'one') = (uid IS NOT NULL)),
  CHECK (in_app OR telegram)
);
CREATE INDEX admin_messages_uid_idx ON admin_messages (uid, id DESC) WHERE uid IS NOT NULL;

-- One row per Telegram account. 'sending' is claimed before the call, so nobody gets a message twice.
CREATE TABLE admin_message_targets (
  message_id  bigint NOT NULL REFERENCES admin_messages (id),
  tg_id       text NOT NULL,
  state       text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sending', 'sent', 'unreachable', 'failed', 'cancelled')),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, tg_id)
);
CREATE INDEX admin_message_targets_open_idx ON admin_message_targets (message_id) WHERE state IN ('pending', 'sending');

CREATE TABLE admin_message_reads (
  uid           text PRIMARY KEY CHECK (length(uid) BETWEEN 1 AND 128),
  last_read_id  bigint NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
