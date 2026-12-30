-- A project may read what its own Telegram users hold (balance and stake) of the project's token.
-- Off for every project until an admin turns it on.
ALTER TABLE partner_projects ADD COLUMN read_holdings boolean NOT NULL DEFAULT false;
