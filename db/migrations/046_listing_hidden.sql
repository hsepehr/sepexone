-- Sepex One: the admin can take an approved project off the public Pools page (and bring it back).
-- Only the public list hides it: its markets, its owner's page and the admin lists are unchanged.
ALTER TABLE project_listings ADD COLUMN IF NOT EXISTS hidden boolean NOT NULL DEFAULT false;
