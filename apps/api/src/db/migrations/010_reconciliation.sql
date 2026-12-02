-- A report request takes its sequence before the adapter read, so delayed responses cannot outrank newer requests.
CREATE SEQUENCE reconciliation_import_seq AS bigint NO CYCLE;

CREATE TABLE reconciliation_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  import_seq bigint UNIQUE,
  provider text NOT NULL,
  provider_account text NOT NULL,
  environment text NOT NULL,
  market_id uuid NOT NULL REFERENCES markets(id),
  local_date date NOT NULL,
  time_zone text NOT NULL,
  range_from timestamptz NOT NULL,
  range_to timestamptz NOT NULL,
  imported_from timestamptz,
  imported_to timestamptz,
  started_by uuid NOT NULL REFERENCES persons(id),
  started_at timestamptz NOT NULL,
  finished_at timestamptz,
  matched_count int,
  exception_count int,
  imported_new int,
  UNIQUE (id, import_seq),
  CHECK (range_from < range_to),
  CHECK ((import_seq IS NULL) = (imported_from IS NULL)),
  CHECK ((import_seq IS NULL) = (imported_to IS NULL)),
  CHECK (imported_from <= range_from AND range_to <= imported_to)
);

-- The adapter supplies the balance ID. The internal provider object is looked up by its separate scoped identity.
CREATE TABLE provider_balance_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  provider_account text NOT NULL,
  environment text NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  transaction_id text NOT NULL CHECK (btrim(transaction_id) <> ''),
  latest_import_seq bigint,
  effective_import_seq bigint,
  payment_attempt_id uuid UNIQUE REFERENCES payment_attempts(id),
  refund_attempt_id uuid UNIQUE REFERENCES refunds(id),
  UNIQUE (provider, provider_account, environment, currency, transaction_id),
  CHECK (num_nonnulls(payment_attempt_id, refund_attempt_id) <= 1),
  CHECK ((latest_import_seq IS NULL) = (effective_import_seq IS NULL))
);

CREATE TABLE provider_balance_observations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  movement_id uuid NOT NULL REFERENCES provider_balance_movements(id),
  object_id text NOT NULL CHECK (btrim(object_id) <> ''),
  kind text NOT NULL CHECK (kind IN ('charge', 'refund')),
  amount_minor int NOT NULL,
  fee_minor int NOT NULL CHECK (fee_minor >= 0),
  net_minor bigint NOT NULL,
  provider_created_at timestamptz NOT NULL,
  observation_digest text NOT NULL,
  first_run_id uuid NOT NULL REFERENCES reconciliation_runs(id),
  UNIQUE (movement_id, observation_digest),
  UNIQUE (movement_id, id),
  CHECK ((kind = 'charge' AND amount_minor > 0) OR (kind = 'refund' AND amount_minor < 0)),
  CHECK (amount_minor::bigint = fee_minor + net_minor)
);
CREATE INDEX provider_balance_observations_day ON provider_balance_observations (provider_created_at, movement_id);
CREATE INDEX provider_balance_observations_object ON provider_balance_observations (object_id, kind, movement_id);

CREATE TABLE provider_observation_confirmations (
  movement_id uuid NOT NULL REFERENCES provider_balance_movements(id),
  observation_id uuid NOT NULL,
  import_id uuid NOT NULL,
  reported_at timestamptz NOT NULL,
  import_seq bigint NOT NULL,
  PRIMARY KEY (movement_id, import_seq),
  UNIQUE (movement_id, import_seq, observation_id),
  FOREIGN KEY (movement_id, observation_id) REFERENCES provider_balance_observations(movement_id, id),
  FOREIGN KEY (import_id, import_seq) REFERENCES reconciliation_runs(id, import_seq)
);
ALTER TABLE provider_balance_movements
  ADD FOREIGN KEY (id, latest_import_seq) REFERENCES provider_observation_confirmations(movement_id, import_seq),
  ADD FOREIGN KEY (id, effective_import_seq) REFERENCES provider_observation_confirmations(movement_id, import_seq);

CREATE TABLE reconciliation_exceptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  exception_key text NOT NULL UNIQUE,
  first_run_id uuid NOT NULL REFERENCES reconciliation_runs(id),
  last_seen_run_id uuid NOT NULL REFERENCES reconciliation_runs(id),
  kind text NOT NULL CHECK (kind IN ('missing_internal', 'missing_provider', 'currency_mismatch',
    'amount_mismatch', 'net_mismatch', 'movement_identity_conflict')),
  market_id uuid REFERENCES markets(id),
  provider text NOT NULL,
  provider_account text NOT NULL,
  environment text NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  provider_object_id text NOT NULL,
  movement_kind text NOT NULL CHECK (movement_kind IN ('charge', 'refund')),
  movement_id uuid REFERENCES provider_balance_movements(id),
  revision_seq bigint,
  seller_order_id uuid REFERENCES seller_orders(id),
  payment_attempt_id uuid REFERENCES payment_attempts(id),
  refund_attempt_id uuid REFERENCES refunds(id),
  expected_minor bigint,
  actual_minor bigint,
  owner_role text NOT NULL DEFAULT 'FIN' CHECK (owner_role = 'FIN'),
  owner_id uuid REFERENCES persons(id),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'explained', 'resolved')),
  explanation text,
  correction_journal_id uuid UNIQUE REFERENCES journals(id),
  opened_at timestamptz NOT NULL,
  resolved_at timestamptz,
  resolved_by uuid REFERENCES persons(id),
  FOREIGN KEY (movement_id, revision_seq) REFERENCES provider_observation_confirmations(movement_id, import_seq),
  CHECK ((movement_id IS NULL) = (revision_seq IS NULL)),
  CHECK (num_nonnulls(payment_attempt_id, refund_attempt_id) <= 1)
);
CREATE INDEX reconciliation_exceptions_inbox ON reconciliation_exceptions (market_id, status, opened_at);
CREATE INDEX reconciliation_exceptions_movement ON reconciliation_exceptions (movement_id, revision_seq) WHERE status = 'open';
CREATE INDEX reconciliation_exceptions_fee ON reconciliation_exceptions (payment_attempt_id) WHERE correction_journal_id IS NOT NULL;

CREATE TABLE reconciliation_matches (
  run_id uuid NOT NULL REFERENCES reconciliation_runs(id),
  movement_id uuid NOT NULL REFERENCES provider_balance_movements(id),
  observation_id uuid NOT NULL,
  import_seq bigint NOT NULL,
  seller_order_id uuid REFERENCES seller_orders(id),
  outcome text NOT NULL CHECK (outcome IN ('matched', 'missing_internal', 'currency_mismatch',
    'amount_mismatch', 'net_mismatch', 'movement_identity_conflict')),
  matched_at timestamptz NOT NULL,
  PRIMARY KEY (run_id, movement_id),
  FOREIGN KEY (movement_id, import_seq, observation_id)
    REFERENCES provider_observation_confirmations(movement_id, import_seq, observation_id)
);
CREATE INDEX reconciliation_matches_order ON reconciliation_matches (seller_order_id, run_id);
CREATE TRIGGER provider_balance_observations_append_only BEFORE UPDATE OR DELETE ON provider_balance_observations
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER provider_observation_confirmations_append_only BEFORE UPDATE OR DELETE ON provider_observation_confirmations
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER reconciliation_matches_append_only BEFORE UPDATE OR DELETE ON reconciliation_matches
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
