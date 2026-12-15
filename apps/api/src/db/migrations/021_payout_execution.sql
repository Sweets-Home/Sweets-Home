-- Sandbox-only execution. The trusted scheduler supplies a sealed batch identity.
-- An execution is the batch net, not an individual payable or a bank receipt.
CREATE TABLE payout_executions (
  allocation_id uuid PRIMARY KEY,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
  items_digest text NOT NULL CHECK (items_digest ~ '^[0-9a-f]{64}$'),
  run_at timestamptz NOT NULL,
  provider text NOT NULL CHECK (provider='fake'),
  environment text NOT NULL CHECK (environment='test'),
  account text NOT NULL CHECK (btrim(account)<>''),
  FOREIGN KEY (maker_id,market_id) REFERENCES makers(id,market_id)
);

-- Reserve the first attempt, and at most one successor for each prior attempt.
-- A queued command is not evidence of dispatch.
CREATE TABLE payout_execution_commands (
  attempt_id uuid PRIMARY KEY,
  allocation_id uuid NOT NULL REFERENCES payout_executions(allocation_id),
  replaces uuid CHECK (replaces <> attempt_id),
  operation_key text NOT NULL UNIQUE CHECK (operation_key='payout.send:' || attempt_id::text),
  destination text NOT NULL CHECK (btrim(destination)<>''),
  person_id uuid NOT NULL REFERENCES persons(id),
  grant_id uuid NOT NULL REFERENCES role_grants(id),
  queued_at timestamptz NOT NULL,
  UNIQUE (allocation_id,attempt_id),
  UNIQUE NULLS NOT DISTINCT (allocation_id,replaces),
  FOREIGN KEY (allocation_id,replaces) REFERENCES payout_execution_commands(allocation_id,attempt_id)
);

-- Lock the parent, then replay in append order. Wall-clock times can tie.
CREATE TABLE payout_execution_events (
  ordinal bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  allocation_id uuid NOT NULL REFERENCES payout_executions(allocation_id),
  attempt_id uuid,
  payout_ref text,
  event jsonb NOT NULL,
  recorded_at timestamptz NOT NULL,
  FOREIGN KEY (allocation_id,attempt_id) REFERENCES payout_execution_commands(allocation_id,attempt_id),
  CHECK (jsonb_typeof(event)='object' AND event ?& ARRAY['id','actor','allocationId','amountMinor','currency','kind']),
  CHECK (event->>'kind' IN ('sent','returned','failed','paid','destinationVerified','held','released')),
  CHECK ((event->>'allocationId')=allocation_id::text),
  CHECK ((event->>'attemptId') IS NOT DISTINCT FROM attempt_id::text),
  CHECK ((event->>'kind' IN ('held','released'))=(attempt_id IS NULL)),
  CHECK (payout_ref IS NOT DISTINCT FROM ('fake_payout:' || attempt_id::text)),
  CHECK ((event->>'kind'='returned')=(event->>'balanceRef' IS NOT NULL))
);
CREATE INDEX payout_execution_order ON payout_execution_events(allocation_id,ordinal);
CREATE UNIQUE INDEX payout_execution_event_id ON payout_execution_events((event->>'id'));
CREATE UNIQUE INDEX payout_execution_send ON payout_execution_events(attempt_id) WHERE event->>'kind'='sent';
CREATE UNIQUE INDEX payout_execution_balance ON payout_execution_events((event->>'balanceRef'))
  WHERE event->>'kind'='returned';
CREATE TRIGGER payout_executions_immutable BEFORE UPDATE OR DELETE ON payout_executions
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER payout_execution_commands_immutable BEFORE UPDATE OR DELETE ON payout_execution_commands
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER payout_execution_events_immutable BEFORE UPDATE OR DELETE ON payout_execution_events
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
