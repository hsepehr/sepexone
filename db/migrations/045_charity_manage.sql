-- Charity: admins can edit and delete everything, and write in any of the site's languages. See server/charity/charity.ts.
--
-- Deleting never makes money vanish. It moves back with the record (ledger type 'charity_undo'), or the delete is refused:
--   donation   fund -> giver
--   payout     the admin who deletes it -> fund, as much as had not come back yet
--   return     fund -> who had given it back
-- So donations minus payouts still equal what each fund holds. A deleted row keeps its place here with removed_at, is shown
-- nowhere on the public page, and charity_log (admins only) says who deleted or edited what.

ALTER TABLE ledger_transactions DROP CONSTRAINT ledger_transactions_type_check;
ALTER TABLE ledger_transactions ADD CONSTRAINT ledger_transactions_type_check CHECK (type IN (
  'deposit', 'withdrawal_request', 'withdrawal_complete', 'withdrawal_cancel',
  'order_lock', 'order_unlock', 'trade', 'fee',
  'stake', 'unstake', 'staking_reward', 'admin_adjustment', 'test',
  'internal_transfer', 'project_liquidity',
  'p2p_ad_lock', 'p2p_ad_unlock', 'p2p_escrow', 'p2p_release', 'p2p_refund',
  'gift_lock', 'gift_claim', 'gift_refund',
  'charity_donation', 'charity_payout', 'charity_return', 'charity_undo'));

-- Amounts, dates and ledger numbers stay fixed: a wrong amount is deleted, which moves the money back, and made again.
CREATE OR REPLACE FUNCTION charity_keep() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE free text[] := '{uid,to_uid,asset,name,purpose,place,removed_at}';
BEGIN
  IF TG_OP = 'UPDATE' AND to_jsonb(NEW) - free = to_jsonb(OLD) - free THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'charity: % on % is not allowed', TG_OP, TG_TABLE_NAME;
END $$;

CREATE TABLE charity_log (
  id         bigserial PRIMARY KEY,
  admin_uid  text NOT NULL,
  action     text NOT NULL CHECK (action IN ('edit', 'delete')),
  what       text NOT NULL CHECK (what IN ('fund', 'donation', 'payout', 'return', 'report', 'photo')),
  ref        text NOT NULL,                 -- public_id, or id where there is none
  was        jsonb NOT NULL DEFAULT '{}',   -- its text before, {"en": "...", ...}
  asset      text REFERENCES assets(code) ON UPDATE CASCADE,
  amount     numeric(78, 0),                -- the money that moved back
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX charity_log_admin_idx ON charity_log (admin_uid, id DESC);
CREATE TRIGGER charity_log_keep BEFORE UPDATE OR DELETE ON charity_log FOR EACH ROW EXECUTE FUNCTION charity_keep();

INSERT INTO charity_log (admin_uid, action, what, ref, was, at)
  SELECT removed_by, 'delete', 'report', id::text, jsonb_strip_nulls(jsonb_build_object('en', nullif(text_en, ''), 'fa', nullif(text_fa, ''))), removed_at
    FROM charity_reports WHERE removed_at IS NOT NULL AND removed_by IS NOT NULL;

ALTER TABLE charity_donations ADD COLUMN removed_at timestamptz;
ALTER TABLE charity_payouts ADD COLUMN removed_at timestamptz;
ALTER TABLE charity_returns ADD COLUMN removed_at timestamptz;

-- Texts: {"en": "...", "fa": "..."}, one key for each language the admin wrote. A reader without one sees English.
ALTER TABLE charity_funds ADD COLUMN title jsonb, ADD COLUMN about jsonb NOT NULL DEFAULT '{}', ADD COLUMN unit jsonb NOT NULL DEFAULT '{}', ADD COLUMN removed_at timestamptz;
UPDATE charity_funds SET
  title = jsonb_build_object('en', title_en, 'fa', title_fa),
  about = jsonb_strip_nulls(jsonb_build_object('en', nullif(about_en, ''), 'fa', nullif(about_fa, ''))),
  unit = jsonb_strip_nulls(jsonb_build_object('en', nullif(unit_en, ''), 'fa', nullif(unit_fa, '')));
ALTER TABLE charity_funds ALTER COLUMN title SET NOT NULL, ADD CHECK (title ? 'en'),
  DROP COLUMN title_fa, DROP COLUMN title_en, DROP COLUMN about_fa, DROP COLUMN about_en, DROP COLUMN unit_fa, DROP COLUMN unit_en;

ALTER TABLE charity_payouts ADD COLUMN purpose jsonb;
UPDATE charity_payouts SET purpose = jsonb_strip_nulls(jsonb_build_object('en', nullif(purpose_en, ''), 'fa', nullif(purpose_fa, '')));
ALTER TABLE charity_payouts ALTER COLUMN purpose SET NOT NULL, DROP COLUMN purpose_fa, DROP COLUMN purpose_en;

ALTER TABLE charity_reports ADD COLUMN words jsonb;
UPDATE charity_reports SET words = jsonb_strip_nulls(jsonb_build_object('en', nullif(text_en, ''), 'fa', nullif(text_fa, '')));
ALTER TABLE charity_reports ALTER COLUMN words SET NOT NULL, DROP COLUMN text_fa, DROP COLUMN text_en, DROP COLUMN removed_by, DROP COLUMN removed_reason;
