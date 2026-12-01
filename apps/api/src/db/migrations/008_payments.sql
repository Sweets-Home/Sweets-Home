-- The attempt table and one-live-attempt index already exist in 006.
ALTER TABLE payment_attempts ADD COLUMN replay_window_ms bigint
  CHECK (replay_window_ms BETWEEN 1 AND 9007199254740991);
ALTER TABLE payment_attempts ADD CONSTRAINT payment_attempts_refund_scope UNIQUE (id, seller_order_id, currency);

CREATE FUNCTION preserve_payment_attempt_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(OLD) - ARRAY['status','provider_object_id','dispatched_at','failure_code','fee_minor','last_error','updated_at','resolved_at'])
     IS DISTINCT FROM
     (to_jsonb(NEW) - ARRAY['status','provider_object_id','dispatched_at','failure_code','fee_minor','last_error','updated_at','resolved_at'])
     OR (OLD.provider_object_id IS NOT NULL AND OLD.provider_object_id IS DISTINCT FROM NEW.provider_object_id)
     OR (OLD.dispatched_at IS NOT NULL AND OLD.dispatched_at IS DISTINCT FROM NEW.dispatched_at) THEN
    RAISE EXCEPTION 'payment attempt identity and original dispatch are immutable';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER payment_attempt_identity BEFORE UPDATE ON payment_attempts
  FOR EACH ROW EXECUTE FUNCTION preserve_payment_attempt_identity();

CREATE TABLE provider_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  provider_account text NOT NULL,
  environment text NOT NULL,
  event_id text NOT NULL,
  type text NOT NULL,
  object_id text NOT NULL,
  received_at timestamptz NOT NULL,
  processed_at timestamptz,
  outcome text,
  UNIQUE (provider, provider_account, environment, event_id)
);

-- A Finance remedy is one reservation of captured cash, regardless of how many sends it needs.
CREATE TABLE refund_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  remedy_key text NOT NULL UNIQUE CHECK (btrim(remedy_key) <> ''),
  seller_order_id uuid NOT NULL,
  payment_attempt_id uuid NOT NULL,
  amount_minor int NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL,
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  created_at timestamptz NOT NULL,
  settled_at timestamptz,
  FOREIGN KEY (payment_attempt_id, seller_order_id, currency) REFERENCES payment_attempts(id, seller_order_id, currency)
);
CREATE INDEX refund_reservations_capture ON refund_reservations (payment_attempt_id);

CREATE TABLE refunds (
  id uuid PRIMARY KEY,
  reservation_id uuid NOT NULL REFERENCES refund_reservations(id),
  attempt_no int NOT NULL CHECK (attempt_no > 0),
  retry_of uuid UNIQUE REFERENCES refunds(id),
  operation_key text NOT NULL UNIQUE,
  provider text NOT NULL,
  provider_account text NOT NULL,
  environment text NOT NULL,
  provider_object_id text,
  status text NOT NULL CHECK (status IN ('due', 'processing', 'settled', 'failed', 'superseded')),
  dispatched_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  settled_at timestamptz,
  UNIQUE (reservation_id, attempt_no),
  UNIQUE (provider, provider_account, environment, provider_object_id),
  CHECK ((attempt_no = 1) = (retry_of IS NULL)),
  CHECK ((status = 'settled') = (settled_at IS NOT NULL))
);
CREATE UNIQUE INDEX refunds_one_live ON refunds (reservation_id)
  WHERE status IN ('due', 'processing', 'settled');

CREATE FUNCTION preserve_refund_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'refund_reservations' THEN
    IF (to_jsonb(OLD) - 'settled_at') IS DISTINCT FROM (to_jsonb(NEW) - 'settled_at')
      OR (OLD.settled_at IS NOT NULL AND OLD.settled_at IS DISTINCT FROM NEW.settled_at) THEN
      RAISE EXCEPTION 'refund reservation identity and settlement are immutable';
    END IF;
  ELSE
    IF (to_jsonb(OLD) - ARRAY['status','provider_object_id','dispatched_at','updated_at','settled_at'])
      IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['status','provider_object_id','dispatched_at','updated_at','settled_at'])
      OR (OLD.provider_object_id IS NOT NULL AND OLD.provider_object_id IS DISTINCT FROM NEW.provider_object_id)
      OR (OLD.dispatched_at IS NOT NULL AND OLD.dispatched_at IS DISTINCT FROM NEW.dispatched_at)
      OR (OLD.settled_at IS NOT NULL AND OLD.settled_at IS DISTINCT FROM NEW.settled_at) THEN
      RAISE EXCEPTION 'refund attempt identity, original dispatch and settlement are immutable';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER refund_reservation_identity BEFORE UPDATE ON refund_reservations
  FOR EACH ROW EXECUTE FUNCTION preserve_refund_identity();
CREATE TRIGGER refund_attempt_identity BEFORE UPDATE ON refunds
  FOR EACH ROW EXECUTE FUNCTION preserve_refund_identity();

-- Event-time mismatches do not belong to a later balance-import run. F6/F7 can surface this inbox.
CREATE TABLE payment_reconciliation_exceptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  exception_key text NOT NULL UNIQUE,
  provider text NOT NULL,
  provider_account text NOT NULL,
  environment text NOT NULL,
  provider_object_id text NOT NULL,
  seller_order_id uuid REFERENCES seller_orders(id),
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  opened_at timestamptz NOT NULL
);
