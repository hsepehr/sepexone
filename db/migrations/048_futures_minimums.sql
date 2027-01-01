-- Transfers to Futures are free, so the minimum only keeps dust out: 0.01 instead of 1, where an admin has not changed it.
UPDATE asset_networks n SET min_withdrawal = 10::numeric ^ greatest(a.decimals - 2, 0), updated_by = 'migration', updated_at = now()
  FROM assets a WHERE a.code = n.asset AND n.network = 'FUTURES' AND n.min_withdrawal = 10::numeric ^ a.decimals;
