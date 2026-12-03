-- Sepex One: GRAM is the native coin of the TON network (Toncoin was renamed GRAM).
--
-- 1. Tokens can be removed from the listing (admin "Delete"). A token that was never used is
--    really deleted; a token with history is "delisted" (delisted_at set): hidden everywhere,
--    deposits / withdrawals / trading off, while its ledger history stays intact.
-- 2. A GRAM listing (native coin, no jetton contract) exists on every install.
-- 3. Balances held in the legacy TON listing are moved to GRAM through the ledger (same coin,
--    same 9 decimals), so nobody loses anything and every asset still sums to zero.

ALTER TABLE assets ADD COLUMN delisted_at timestamptz;

-- Deleting an asset row is still refused, except inside the admin delete flow, which sets
-- sepex.asset_delete = on for its own transaction after checking the token was never used.
-- Foreign keys (accounts, ledger entries, markets, deposits, withdrawals) still block it anyway.
CREATE FUNCTION assets_guard_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce(current_setting('sepex.asset_delete', true), 'off') = 'on' THEN
    INSERT INTO assets_history (code, old_row, new_row, changed_by)
    VALUES (OLD.code, to_jsonb(OLD), jsonb_build_object('deleted', true), coalesce(current_setting('sepex.actor', true), 'unknown'));
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'ledger: DELETE on assets is not allowed (append-only)';
END $$;

DROP TRIGGER assets_no_delete ON assets;
CREATE TRIGGER assets_no_delete BEFORE DELETE ON assets
  FOR EACH ROW EXECUTE FUNCTION assets_guard_delete();

-- Moves every non-locked balance of p_from to the same owner's p_to account in ONE ledger
-- transaction. Locked balances (open orders, withdrawals in flight) and virtual-pool inventory
-- (amm:*) stay where they are; run it again once they are released. Returns accounts moved.
CREATE FUNCTION merge_asset_balances(p_from text, p_to text, p_by text) RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  r         record;
  v_tx      bigint;
  v_to_acc  bigint;
  v_clear   bigint;
  v_sum     numeric(78, 0) := 0;
  v_n       int := 0;
BEGIN
  IF p_from = p_to THEN RAISE EXCEPTION 'merge: same asset'; END IF;
  IF (SELECT decimals FROM assets WHERE code = p_from) IS DISTINCT FROM (SELECT decimals FROM assets WHERE code = p_to) THEN
    RAISE EXCEPTION 'merge: % and % must both exist with the same decimals', p_from, p_to;
  END IF;

  -- Not-yet-credited deposits of the same coin follow it to the new code.
  UPDATE chain_deposits d SET asset = p_to
   WHERE d.asset = p_from AND d.status = 'unmatched'
     AND NOT EXISTS (SELECT 1 FROM chain_deposits x WHERE x.chain = d.chain AND x.tx_hash = d.tx_hash AND x.asset = p_to);

  FOR r IN
    SELECT * FROM accounts
     WHERE asset = p_from AND balance <> 0 AND kind <> 'locked'
       AND NOT (owner_type = 'system' AND (owner_id LIKE 'amm:%' OR owner_id = 'asset_migration'))
     ORDER BY id FOR UPDATE
  LOOP
    IF v_tx IS NULL THEN
      INSERT INTO ledger_transactions (idempotency_key, type, reference, created_by)
      VALUES ('asset_merge:' || p_from || ':' || p_to || ':' || txid_current() || ':' || clock_timestamp(),
              'admin_adjustment', jsonb_build_object('merge_from', p_from, 'merge_to', p_to), p_by)
      RETURNING id INTO v_tx;
    END IF;
    INSERT INTO accounts (owner_type, owner_id, asset, kind, sub, allow_negative)
    VALUES (r.owner_type, r.owner_id, p_to, r.kind, r.sub, r.allow_negative)
    ON CONFLICT (owner_type, owner_id, asset, kind, sub) DO NOTHING;
    SELECT id INTO v_to_acc FROM accounts
     WHERE owner_type = r.owner_type AND owner_id = r.owner_id AND asset = p_to AND kind = r.kind AND sub = r.sub;
    INSERT INTO ledger_entries (tx_id, account_id, asset, amount) VALUES (v_tx, r.id, p_from, -r.balance);
    INSERT INTO ledger_entries (tx_id, account_id, asset, amount) VALUES (v_tx, v_to_acc, p_to, r.balance);
    v_sum := v_sum + r.balance;
    v_n := v_n + 1;
  END LOOP;

  -- Per asset a transaction must sum to zero: a clearing pair records the conversion.
  IF v_sum <> 0 THEN
    INSERT INTO accounts (owner_type, owner_id, asset, kind, allow_negative)
    VALUES ('system', 'asset_migration', p_from, 'system', true), ('system', 'asset_migration', p_to, 'system', true)
    ON CONFLICT (owner_type, owner_id, asset, kind, sub) DO NOTHING;
    SELECT id INTO v_clear FROM accounts WHERE owner_type = 'system' AND owner_id = 'asset_migration' AND asset = p_from AND kind = 'system' AND sub = '';
    INSERT INTO ledger_entries (tx_id, account_id, asset, amount) VALUES (v_tx, v_clear, p_from, v_sum);
    SELECT id INTO v_clear FROM accounts WHERE owner_type = 'system' AND owner_id = 'asset_migration' AND asset = p_to AND kind = 'system' AND sub = '';
    INSERT INTO ledger_entries (tx_id, account_id, asset, amount) VALUES (v_tx, v_clear, p_to, -v_sum);
  END IF;
  RETURN v_n;
END $$;

DO $$
DECLARE
  ton_native boolean := EXISTS (
    SELECT 1 FROM assets WHERE code = 'TON' AND chain = 'TON' AND decimals = 9
       AND (contract_address IS NULL OR contract_address IN ('EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c',
                                                             '0:0000000000000000000000000000000000000000000000000000000000000000')));
BEGIN
  -- GRAM listing: copy the limits of the legacy TON row when there is one.
  IF NOT EXISTS (SELECT 1 FROM assets WHERE code = 'GRAM') THEN
    IF ton_native THEN
      INSERT INTO assets (code, name, chain, decimals, contract_address, is_active, deposits_enabled, withdrawals_enabled,
                          min_deposit, min_withdrawal, withdrawal_fee, daily_withdrawal_cap, auto_approve_max,
                          hot_daily_cap, hot_low_balance, updated_by)
      SELECT 'GRAM', 'Gram (TON network coin)', chain, decimals, NULL, is_active, deposits_enabled, withdrawals_enabled,
             min_deposit, min_withdrawal, withdrawal_fee, daily_withdrawal_cap, auto_approve_max,
             hot_daily_cap, hot_low_balance, 'migration'
        FROM assets WHERE code = 'TON';
    ELSE
      INSERT INTO assets (code, name, chain, decimals, contract_address, updated_by)
      VALUES ('GRAM', 'Gram (TON network coin)', 'TON', 9, NULL, 'migration');
    END IF;
  END IF;

  IF NOT ton_native OR (SELECT decimals FROM assets WHERE code = 'GRAM') <> 9 THEN
    RETURN;
  END IF;

  -- GRAM/USDT market with the TON/USDT parameters, when only the legacy market exists.
  IF EXISTS (SELECT 1 FROM markets WHERE symbol = 'TON/USDT') AND NOT EXISTS (SELECT 1 FROM markets WHERE symbol = 'GRAM/USDT') THEN
    INSERT INTO markets (symbol, base_asset, quote_asset, price_tick, min_order_base, maker_fee_bps, taker_fee_bps, status,
                         qty_step, max_order_base, min_notional, max_open_orders, display_order, updated_by)
    SELECT 'GRAM/USDT', 'GRAM', quote_asset, price_tick, min_order_base, maker_fee_bps, taker_fee_bps, 'halted',
           qty_step, max_order_base, min_notional, max_open_orders, display_order, 'migration'
      FROM markets WHERE symbol = 'TON/USDT';
  END IF;

  PERFORM merge_asset_balances('TON', 'GRAM', 'migration:TON->GRAM');

  -- Legacy TON: off everywhere. Delisted (hidden) once nothing is left in it for users.
  UPDATE assets SET is_active = false, deposits_enabled = false, withdrawals_enabled = false,
                    name = 'Toncoin (legacy, now GRAM)', updated_by = 'migration'
   WHERE code = 'TON';
  -- No new TON orders; resting ones can still be cancelled (admin "halt" cancels them all).
  UPDATE markets SET status = 'cancel_only', updated_by = 'migration', updated_at = now()
   WHERE 'TON' IN (base_asset, quote_asset) AND status = 'active';
  IF NOT EXISTS (SELECT 1 FROM accounts WHERE asset = 'TON' AND balance <> 0 AND owner_type = 'user')
     AND NOT EXISTS (SELECT 1 FROM orders o JOIN markets m ON m.symbol = o.market
                      WHERE o.status IN ('open', 'partially_filled') AND 'TON' IN (m.base_asset, m.quote_asset))
     AND NOT EXISTS (SELECT 1 FROM withdrawals WHERE asset = 'TON' AND status NOT IN ('completed', 'cancelled', 'rejected')) THEN
    UPDATE assets SET delisted_at = now() WHERE code = 'TON';
    UPDATE markets SET status = 'halted', updated_by = 'migration', updated_at = now()
     WHERE 'TON' IN (base_asset, quote_asset) AND status <> 'halted';
  END IF;
END $$;
