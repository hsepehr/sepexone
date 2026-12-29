-- Sepex One: the price impact limit of market orders is an admin setting per market (it was a fixed 10%).
--
-- A market order stops when it has moved the price this far from the best price it started at. A user may pick a
-- smaller limit of their own in the Spot page, never a larger one. A project's second pair (routed pool) uses the
-- limit of the project's own market. Changes are written to markets_history by the existing trigger.
ALTER TABLE markets
  ADD COLUMN max_impact_bps int NOT NULL DEFAULT 1000 CHECK (max_impact_bps BETWEEN 10 AND 9000);

-- what a newly approved project's market starts with
ALTER TABLE project_listing_settings
  ADD COLUMN pool_max_impact_bps int NOT NULL DEFAULT 1000 CHECK (pool_max_impact_bps BETWEEN 10 AND 9000);
