-- Security alerts (PIN, authenticator, new wallet, held withdrawal) also show behind the bell, next to the admin's messages.
-- alert: which one, so the site can say it in the user's language. NULL = written by an admin.
ALTER TABLE admin_messages
  ADD COLUMN alert       text,
  ADD COLUMN alert_vars  text[];
