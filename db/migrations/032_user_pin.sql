-- Every withdrawal, transfer and P2P release needs the account's 6-digit PIN (server/security/pin.ts, guard.ts).
CREATE TABLE user_pins (
  uid           text PRIMARY KEY CHECK (length(uid) BETWEEN 1 AND 128),
  key_id        smallint NOT NULL,               -- which server secret the hash was made with
  salt          bytea NOT NULL,
  hash          bytea NOT NULL,                  -- cannot be guessed from the database alone
  failures      int NOT NULL DEFAULT 0,
  locked_until  timestamptz,
  set_at        timestamptz NOT NULL DEFAULT now()
);

-- The first withdrawal of 24 hours asks for the authenticator code too; the next small ones only for the PIN.
ALTER TABLE user_security ADD COLUMN withdrawal_code_at timestamptz;
