-- TON tokens: the page that shows the TON jettons an admin chose, and one information page for each. See server/tokens/tokens.ts.
-- Being here changes nothing for trading, deposits or the ledger; it has nothing to do with the tables assets and project_listings.
--
-- `facts` is what the chain says (supply, admin, biggest holders, who holds the liquidity). It is kept so that a server that
-- just started does not ask for all of them again. Prices are never stored.
CREATE TABLE ton_tokens (
  address     text PRIMARY KEY,                     -- jetton master, bounceable url-safe form (EQ…)
  symbol      text NOT NULL CHECK (length(symbol) BETWEEN 1 AND 32),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  decimals    int  NOT NULL CHECK (decimals BETWEEN 0 AND 30),
  image_url   text NOT NULL DEFAULT '',
  about_fa    text NOT NULL DEFAULT '' CHECK (length(about_fa) <= 1000),
  about_en    text NOT NULL DEFAULT '' CHECK (length(about_en) <= 1000),
  website     text NOT NULL DEFAULT '' CHECK (length(website) <= 200),
  telegram    text NOT NULL DEFAULT '' CHECK (length(telegram) <= 200),
  twitter     text NOT NULL DEFAULT '' CHECK (length(twitter) <= 200),
  visible     boolean NOT NULL DEFAULT true,
  position    int NOT NULL DEFAULT 0,               -- smaller comes first
  facts       jsonb,
  facts_at    timestamptz,
  updated_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

INSERT INTO ton_tokens (address, symbol, name, decimals, position, updated_by) VALUES
  ('EQAu7zBy4Th0fZ5qe8jRZhFn0bh_XV1CFEdUQqEhUfwKy9LY', 'PAISA', 'Paisa', 9, 1, 'migration'),
  ('EQBLdaOp-5bWALvVYR4YqeGeRtrcLVK4q1UNltuUlJ2RXuXb', 'ANTS', 'AntsCoin', 9, 2, 'migration');
