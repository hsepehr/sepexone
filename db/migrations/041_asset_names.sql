-- One Sepex balance holds a token whatever network it came in on, so its name must not say a network: people read
-- "Tether USD (TON)" as "not for BEP20". Where the network matters (deposit, withdrawal) the pages show it themselves.
UPDATE assets SET name = 'Tether USDT', updated_by = 'migration' WHERE code = 'USDT';
UPDATE assets SET name = regexp_replace(name, '\s*\((TON|BSC|BEP-?20)\)\s*$', '', 'i'), updated_by = 'migration'
 WHERE name ~* '\S\s*\((TON|BSC|BEP-?20)\)\s*$';
