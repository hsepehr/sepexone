-- Sepex One: an admin can correct, revoke or reset a verification after it was approved.
-- true while an admin has taken a verification back and the user has not sent a new request (or was approved again).
ALTER TABLE user_kyc ADD COLUMN revoked boolean NOT NULL DEFAULT false;
