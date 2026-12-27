-- Virtual cards (Ferro): a user pays for a card, or for a top-up, from the exchange balance.
-- The whole amount (card + fee) leaves 'available' and is locked under 'virtual_card'. An admin sends the order to Ferro
-- and pays the address Ferro answers with. When Ferro reports the card (or the top-up), the locked amount goes to the
-- payer account, which is the Sepex account of whoever pays Ferro. A rejected order goes back to the user.
-- Card numbers, CVVs and expiry dates are never stored here: they are read from Ferro each time the owner asks.
-- Off until an admin turns it on.

CREATE TABLE card_settings (
  id             boolean PRIMARY KEY DEFAULT true CHECK (id),
  enabled        boolean NOT NULL DEFAULT false,
  payer_uid      text,                                                          -- receives what users paid
  -- The fees of Kabuli Paisa: a share of the card amount, and a fixed part that only a new card pays.
  -- Ferro's own fee is paid out of the 'ferro' half; the other half is Sepex's.
  ferro_percent  numeric(5, 2) NOT NULL DEFAULT 2 CHECK (ferro_percent BETWEEN 0 AND 50),
  ferro_fixed    numeric(8, 2) NOT NULL DEFAULT 0.5 CHECK (ferro_fixed >= 0),
  sepex_percent  numeric(5, 2) NOT NULL DEFAULT 2 CHECK (sepex_percent BETWEEN 0 AND 50),
  sepex_fixed    numeric(8, 2) NOT NULL DEFAULT 0.5 CHECK (sepex_fixed >= 0),
  min_usd        numeric(8, 2) NOT NULL DEFAULT 1 CHECK (min_usd >= 1),
  updated_by     text NOT NULL DEFAULT 'migration',
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT enabled OR payer_uid IS NOT NULL)
);
INSERT INTO card_settings DEFAULT VALUES;

CREATE TABLE cards (
  id             bigserial PRIMARY KEY,
  public_id      text NOT NULL UNIQUE,
  uid            text NOT NULL,
  ferro_ref      text NOT NULL UNIQUE,
  last4          text CHECK (last4 ~ '^[0-9]{4}$'),
  network        text,                                                          -- visa, mastercard ...
  status         text NOT NULL DEFAULT 'active',                                -- as Ferro says it
  balance_cents  numeric(14, 5) NOT NULL DEFAULT 0,                             -- Ferro reports parts of a cent
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX cards_uid_idx ON cards (uid);

CREATE TABLE card_orders (
  id               bigserial PRIMARY KEY,
  public_id        text NOT NULL UNIQUE,
  request_key      text NOT NULL CHECK (length(request_key) BETWEEN 8 AND 64),
  uid              text NOT NULL,
  card_id          bigint REFERENCES cards (id),                                -- NULL = a new card, not made yet
  kind             text NOT NULL CHECK (kind IN ('issue', 'topup')),
  asset            text NOT NULL REFERENCES assets (code) ON UPDATE CASCADE,
  amount           numeric(78, 0) NOT NULL CHECK (amount > 0),                  -- locked: card amount + fee
  card_cents       integer NOT NULL CHECK (card_cents > 0),
  fee_cents        integer NOT NULL CHECK (fee_cents >= 0),
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN
                     ('pending',            -- waits for the admin
                      'submitting',         -- the request to Ferro is under way
                      'awaiting_payment',   -- Ferro gave an address; the admin pays it
                      'paid',               -- Ferro saw the payment
                      'completed', 'refunded')),
  ferro_ref        text,
  deposit_address  text,
  deposit_asset    text,
  deposit_cents    numeric(14, 5),
  deposit_note     text,
  error            text,                                                        -- Ferro's last answer when it refused
  reason           text CHECK (reason IS NULL OR length(reason) <= 300),        -- why it was refunded
  reviewed_by      text,
  submitted_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  settled_at       timestamptz,
  UNIQUE (uid, request_key),
  CHECK (kind = 'issue' OR card_id IS NOT NULL),
  CHECK ((status IN ('completed', 'refunded')) = (settled_at IS NOT NULL))
);
CREATE INDEX card_orders_uid_idx ON card_orders (uid, id DESC);
CREATE INDEX card_orders_ref_idx ON card_orders (ferro_ref);
CREATE INDEX card_orders_open_idx ON card_orders (id) WHERE status NOT IN ('completed', 'refunded');
-- Ferro gives a top-up the same reference as its card, so two open top-ups of one card could not be told apart.
CREATE UNIQUE INDEX card_orders_one_topup ON card_orders (card_id) WHERE kind = 'topup' AND status NOT IN ('completed', 'refunded');
CREATE TRIGGER card_orders_no_delete BEFORE DELETE ON card_orders FOR EACH ROW EXECUTE FUNCTION ledger_forbid_change();

-- Every message from Ferro, once. No card data is in them.
CREATE TABLE card_events (
  event_id     text PRIMARY KEY CHECK (length(event_id) BETWEEN 1 AND 100),
  type         text NOT NULL,
  card_id      bigint REFERENCES cards (id),
  order_id     bigint REFERENCES card_orders (id),
  amount_cents numeric(14, 5),
  currency     text,
  merchant     text,
  ferro_ref    text,                                                            -- the card's own id at Ferro, when the message names it
  operation_ref text,                                                           -- 'reference' of the message: this charge or payment
  deposit_address text,
  ferro_time   text,                                                            -- as Ferro wrote it
  problem      text,                                                            -- needs a person: no order fits, or it was refunded before
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX card_events_card_idx ON card_events (card_id, created_at DESC);
CREATE INDEX card_events_problem_idx ON card_events (created_at DESC) WHERE problem IS NOT NULL;
