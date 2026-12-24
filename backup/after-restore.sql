-- Runs in the SAME transaction as a restore, so a restored database can never pay anyone by itself.
-- A withdrawal that was still open when the copy was taken may have been paid afterwards. Paying it again would lose
-- money, so automatic payouts are stopped and every open withdrawal waits for the admin as 'failed': there the user
-- can't cancel it, and the admin can pay it, refund it, or mark it as already paid (with its transaction hash).
-- 'signing' rows stay: the signer looks them up on the chain and never sends the same payout twice.
INSERT INTO public.hot_wallet_settings (id, paused, bsc_paused, updated_by) VALUES (true, true, true, 'restore')
  ON CONFLICT (id) DO UPDATE SET paused = true, bsc_paused = true, updated_by = 'restore', updated_at = now();

INSERT INTO public.withdrawal_events (withdrawal_id, from_status, to_status, actor, note)
  SELECT id, status, 'failed', 'restore', 'restored from a backup' FROM public.withdrawals
   WHERE status IN ('pending_delay', 'review', 'approved');
-- The guard does not allow approved -> failed; this is the one place where that step is right.
ALTER TABLE public.withdrawals DISABLE TRIGGER withdrawals_guard_trg;
UPDATE public.withdrawals SET status = 'failed', updated_at = now(),
    error = 'Restored from a backup: check the hot wallet history first, it may already be paid'
  WHERE status IN ('pending_delay', 'review', 'approved');
ALTER TABLE public.withdrawals ENABLE TRIGGER withdrawals_guard_trg;
