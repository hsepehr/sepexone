-- A project's liquidity account can move to another market of the same token (e.g. ANTS/USDT -> ANTS/GRAM,
-- since most TON projects hold their liquidity in GRAM). Its money-in/out history stays with the project:
-- each move now names its project, and keeps the market it was made in.
ALTER TABLE project_liquidity_moves ADD COLUMN listing_id text REFERENCES project_listings(public_id);

ALTER TABLE project_liquidity_moves DISABLE TRIGGER project_liquidity_moves_append_only;
UPDATE project_liquidity_moves mv SET listing_id = pl.listing_id FROM project_liquidity pl WHERE pl.market = mv.market;
ALTER TABLE project_liquidity_moves ENABLE TRIGGER project_liquidity_moves_append_only;

ALTER TABLE project_liquidity_moves ALTER COLUMN listing_id SET NOT NULL;
ALTER TABLE project_liquidity_moves DROP CONSTRAINT project_liquidity_moves_market_fkey;
ALTER TABLE project_liquidity_moves
  ADD CONSTRAINT project_liquidity_moves_market_fkey FOREIGN KEY (market) REFERENCES markets(symbol);
CREATE INDEX project_liquidity_moves_listing_idx ON project_liquidity_moves (listing_id, id DESC);
