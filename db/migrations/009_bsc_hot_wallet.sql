-- Sepex One: BNB Smart Chain (BSC, BEP20) deposits and withdrawals with their own hot wallet.
--
-- One ledger asset can be deposited/withdrawn on several networks (e.g. USDT on TON and on BSC: same
-- balance). The TON network keeps using the columns on `assets`; every other network is a row here.
-- Amounts below are in LEDGER units (assets.decimals); onchain_decimals is what the token contract uses.
CREATE TABLE asset_networks (
  asset                text NOT NULL REFERENCES assets(code),
  network              text NOT NULL CHECK (network IN ('BSC')),
  contract_address     text,                    -- lowercase 0x...; NULL = the native coin (BNB)
  onchain_decimals     int  NOT NULL CHECK (onchain_decimals BETWEEN 0 AND 36),
  deposits_enabled     boolean NOT NULL DEFAULT false,
  withdrawals_enabled  boolean NOT NULL DEFAULT false,
  min_deposit          numeric(78, 0) NOT NULL DEFAULT 0 CHECK (min_deposit >= 0),
  min_withdrawal       numeric(78, 0) NOT NULL DEFAULT 0 CHECK (min_withdrawal >= 0),
  withdrawal_fee       numeric(78, 0) NOT NULL DEFAULT 0 CHECK (withdrawal_fee >= 0),
  -- hot wallet: auto-pay each withdrawal up to this; all users together per 24h up to hot_daily_cap.
  -- Both 0 (the default) = every withdrawal waits for an admin.
  auto_approve_max     numeric(78, 0) NOT NULL DEFAULT 0 CHECK (auto_approve_max >= 0),
  hot_daily_cap        numeric(78, 0) NOT NULL DEFAULT 0 CHECK (hot_daily_cap >= 0),
  hot_low_balance      numeric(78, 0) NOT NULL DEFAULT 0 CHECK (hot_low_balance >= 0),
  updated_by           text,
  updated_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (asset, network)
);
-- One listing per token contract (and one native coin) per network.
CREATE UNIQUE INDEX asset_networks_contract_uq ON asset_networks (network, coalesce(contract_address, 'native'));

-- Which network a withdrawal is paid on. Existing rows are TON.
ALTER TABLE withdrawals ADD COLUMN network text NOT NULL DEFAULT 'TON' CHECK (network IN ('TON', 'BSC'));
ALTER TABLE withdrawals ALTER COLUMN network DROP DEFAULT;
ALTER TABLE withdrawals ALTER COLUMN network SET DEFAULT 'TON';
-- One payout in flight per hot wallet (each network has its own wallet and its own seqno / nonce).
DROP INDEX withdrawals_one_in_flight;
CREATE UNIQUE INDEX withdrawals_one_in_flight ON withdrawals (network) WHERE status = 'signing';

-- The network never changes after the request either.
CREATE OR REPLACE FUNCTION withdrawals_network_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.network <> OLD.network THEN
    RAISE EXCEPTION 'withdrawals: network is immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER withdrawals_network_immutable_trg BEFORE UPDATE ON withdrawals
  FOR EACH ROW EXECUTE FUNCTION withdrawals_network_immutable();

-- BSC emergency stop (starts paused) and the BSC deposit address (an address, not a key).
ALTER TABLE hot_wallet_settings
  ADD COLUMN bsc_paused boolean NOT NULL DEFAULT true,
  ADD COLUMN bsc_deposit_address text;

CREATE INDEX withdrawals_network_status_idx ON withdrawals (network, status, id)
  WHERE status NOT IN ('completed', 'cancelled', 'rejected');
