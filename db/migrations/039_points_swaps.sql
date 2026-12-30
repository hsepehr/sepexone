-- Points for swaps (season stage 2).
--
-- A swap happens in the user's own wallet, so the browser only tells us about it. A row is made BEFORE the wallet is
-- asked to sign (open), gets the transaction after it (pending), and earns points only when the server has found the
-- transaction on the chain, sent after that moment, with a fee that reached the Sepex fee wallet (counted).
-- See server/points/swaps.ts.

ALTER TABLE points_events DROP CONSTRAINT points_events_kind_check;
ALTER TABLE points_events ADD CONSTRAINT points_events_kind_check CHECK (kind IN ('spot', 'p2p', 'swap', 'task', 'adjust'));

CREATE TABLE points_swaps (
  id          bigserial PRIMARY KEY,
  uid         text NOT NULL CHECK (length(uid) BETWEEN 1 AND 128),
  network     text NOT NULL CHECK (network ~ '^(ton|[0-9]{1,9})$'),      -- 'ton' or the EVM chain id
  wallet      text NOT NULL CHECK (length(wallet) BETWEEN 10 AND 100),   -- raw TON address, or 0x in lower case
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'pending', 'counted', 'rejected')),
  ref         text CHECK (length(ref) = 66 OR length(ref) = 64),         -- EVM transaction hash, or hash of the signed TON message
  reason      text CHECK (length(reason) <= 200),                        -- why it is still waiting, or was refused
  fee_token   text,
  fee_units   numeric(78, 0),
  block       text,
  tx_at       timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  sent_at     timestamptz,
  checked_at  timestamptz,
  UNIQUE (network, ref),
  CHECK ((status = 'open') = (ref IS NULL)),
  CHECK (status <> 'counted' OR (fee_token IS NOT NULL AND fee_units > 0 AND tx_at IS NOT NULL))
);
CREATE INDEX points_swaps_uid_idx ON points_swaps (uid, created_at DESC);
CREATE INDEX points_swaps_pending_idx ON points_swaps (uid, id) WHERE status = 'pending';
CREATE INDEX points_swaps_block_idx ON points_swaps (network, block) WHERE status = 'counted';
