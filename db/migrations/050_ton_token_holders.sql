-- How many holders a token of the TON tokens page had on a day, for the small line on its page. No outside source gives the past
-- for free, so it starts on the day this runs. One row a day for each token, written when the chain is checked. See server/tokens/tokens.ts.
CREATE TABLE ton_token_holders (
  address  text NOT NULL REFERENCES ton_tokens (address) ON DELETE CASCADE,
  day      date NOT NULL,
  holders  int  NOT NULL CHECK (holders >= 0),
  PRIMARY KEY (address, day)
);
