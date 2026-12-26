-- A P2P sale is a send too (server/security/guard.ts). Decided when the order is made, so a buyer who has paid never
-- waits for a seller who cannot confirm:
--  true  = the seller had an authenticator or Telegram ready; a large release needs it.
--  false = the seller had none, so the sale had to fit in the 24 hour limit (or the order is older than this rule).
ALTER TABLE p2p_orders ADD COLUMN confirm_release boolean NOT NULL DEFAULT false;
