-- Internal synthetic evidence only. No bank credentials, balances or settlement instructions.
CREATE TABLE bank_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  market_id uuid NOT NULL REFERENCES markets(id),
  provider text NOT NULL CHECK (provider = 'fake'),
  provider_account text NOT NULL,
  environment text NOT NULL CHECK (environment = 'test'),
  batch_ref text NOT NULL CHECK (btrim(batch_ref) <> ''),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  processor_batch_minor bigint NOT NULL,
  manifest_digest text NOT NULL,
  imported_by uuid NOT NULL REFERENCES persons(id),
  imported_at timestamptz NOT NULL,
  UNIQUE (provider_account, batch_ref),
  UNIQUE (id, provider_account, currency)
);

-- A provider balance transaction and the underlying charge/refund can each belong to only one group.
CREATE TABLE bank_batch_items (
  batch_id uuid NOT NULL,
  provider_account text NOT NULL,
  currency char(3) NOT NULL,
  seller_order_id uuid NOT NULL REFERENCES seller_orders(id),
  kind text NOT NULL CHECK (kind IN ('charge','refund')),
  provider_object_id text NOT NULL,
  transaction_id text NOT NULL,
  provider_created_at timestamptz NOT NULL,
  PRIMARY KEY (batch_id, transaction_id),
  UNIQUE (provider_account, currency, transaction_id),
  UNIQUE (provider_account, kind, provider_object_id),
  FOREIGN KEY (batch_id, provider_account, currency) REFERENCES bank_batches(id, provider_account, currency)
);

CREATE TABLE bank_receipts (
  batch_id uuid PRIMARY KEY,
  provider_account text NOT NULL,
  currency char(3) NOT NULL,
  reference text NOT NULL CHECK (btrim(reference) <> ''),
  amount_minor bigint NOT NULL,
  posted_at timestamptz NOT NULL,
  imported_by uuid NOT NULL REFERENCES persons(id),
  imported_at timestamptz NOT NULL,
  UNIQUE (provider_account, reference),
  FOREIGN KEY (batch_id, provider_account, currency) REFERENCES bank_batches(id, provider_account, currency)
);

-- Each review snapshots the actual journal, payable, observation and exception IDs.
-- Never update a historical match when a newer provider revision changes the result.
CREATE TABLE bank_batch_reviews (
  batch_id uuid NOT NULL REFERENCES bank_batches(id),
  revision integer NOT NULL CHECK (revision > 0),
  status text NOT NULL CHECK (status IN ('matched','quarantined')),
  owner_role text CHECK (owner_role = 'FIN'),
  owner_id uuid REFERENCES persons(id),
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object'),
  reviewed_by uuid NOT NULL REFERENCES persons(id),
  reviewed_at timestamptz NOT NULL,
  PRIMARY KEY (batch_id, revision),
  CHECK ((status = 'matched' AND owner_role IS NULL AND owner_id IS NULL)
    OR (status = 'quarantined' AND owner_role IS NOT NULL AND owner_id IS NOT NULL))
);
CREATE INDEX bank_batches_market ON bank_batches(market_id, imported_at);
CREATE INDEX bank_items_order ON bank_batch_items(seller_order_id);

CREATE TRIGGER bank_batches_append_only BEFORE UPDATE OR DELETE ON bank_batches
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER bank_batch_items_append_only BEFORE UPDATE OR DELETE ON bank_batch_items
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER bank_receipts_append_only BEFORE UPDATE OR DELETE ON bank_receipts
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER bank_batch_reviews_append_only BEFORE UPDATE OR DELETE ON bank_batch_reviews
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
