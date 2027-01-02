-- Spot opens on the first market of the list. Sepex is its own exchange, so that is GRAM/USDT, not one project's token.
UPDATE markets SET display_order = CASE symbol WHEN 'GRAM/USDT' THEN 1 ELSE 2 END
 WHERE symbol IN ('GRAM/USDT', 'PAISA/USDT');
