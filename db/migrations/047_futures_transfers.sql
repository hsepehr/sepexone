-- Free transfers between a user's Sepex balance and their own Futures account, both ways.
--
-- Sepex has a Futures account of its own (same key as the BSC hot wallet). Money to a user's Futures account is an
-- internal transfer from it, so there is no gas; in the ledger it is a withdrawal on the "network" FUTURES, with the
-- same locks, limits, first-withdrawal check, KYC and emergency stop as the others. Money back is a transfer from the
-- user's Futures account to ours, credited like a deposit to the owner of the sending wallet (wallet_links).
ALTER TABLE asset_networks DROP CONSTRAINT asset_networks_network_check;
ALTER TABLE asset_networks ADD CONSTRAINT asset_networks_network_check CHECK (network IN ('BSC', 'FUTURES'));
ALTER TABLE withdrawals DROP CONSTRAINT withdrawals_network_check;
ALTER TABLE withdrawals ADD CONSTRAINT withdrawals_network_check CHECK (network IN ('TON', 'BSC', 'FUTURES'));

-- Starts switched off, like the other hot wallets.
ALTER TABLE hot_wallet_settings ADD COLUMN futures_paused boolean NOT NULL DEFAULT true;

-- contract_address holds the token's name in Futures. Both directions start off; the admin sets the limits.
INSERT INTO asset_networks (asset, network, contract_address, onchain_decimals, min_deposit, min_withdrawal, auto_approve_max, hot_daily_cap, hot_low_balance, updated_by)
SELECT code, 'FUTURES', code, 6, 10::numeric ^ greatest(decimals - 2, 0), 10::numeric ^ decimals, 100 * 10::numeric ^ decimals, 1000 * 10::numeric ^ decimals,
       50 * 10::numeric ^ decimals, 'migration'
  FROM assets WHERE code IN ('USDT', 'USDC');
