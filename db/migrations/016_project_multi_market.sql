-- One project, several markets of its token (e.g. ANTS/GRAM and ANTS/USDT) from ONE project account.
-- Each market keeps its own row: its own minimum reserve (in that market's quote), daily buy limit and
-- 7-day exit. The token is shared by the markets; how much each market may sell or spend is the bot's
-- per-market budget, which the project owner sets.
--
-- is_primary: the market the project was approved with. Its price leads; a second market's bot can use the
-- 'linked' price source = the primary market's price converted at the live rate between the two quotes.

ALTER TABLE project_liquidity DROP CONSTRAINT project_liquidity_listing_id_key;
ALTER TABLE project_liquidity DROP CONSTRAINT project_liquidity_account_id_key;
ALTER TABLE project_liquidity ADD COLUMN is_primary boolean NOT NULL DEFAULT true;
CREATE UNIQUE INDEX project_liquidity_one_primary ON project_liquidity (listing_id) WHERE is_primary;
CREATE INDEX project_liquidity_listing_idx ON project_liquidity (listing_id);
-- one account per project: every market of a project uses 'pl:<listing id>'
ALTER TABLE project_liquidity ADD CONSTRAINT project_liquidity_account_matches CHECK (account_id = 'pl:' || listing_id);

ALTER TABLE mm_markets DROP CONSTRAINT mm_markets_price_source_check;
ALTER TABLE mm_markets ADD CONSTRAINT mm_markets_price_source_check CHECK (price_source IN ('stonfi', 'amm', 'manual', 'linked'));
