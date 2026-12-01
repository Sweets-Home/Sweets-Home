CREATE TABLE handoff_code_attempts (
  seller_order_id uuid PRIMARY KEY REFERENCES seller_orders(id),
  failed_attempts int NOT NULL CHECK (failed_attempts >= 0),
  locked_until timestamptz,
  CHECK (locked_until IS NULL OR failed_attempts > 0)
);

CREATE TABLE handoff_confirmations (
  seller_order_id uuid NOT NULL REFERENCES seller_orders(id),
  party text NOT NULL CHECK (party IN ('customer', 'maker')),
  actor_id uuid NOT NULL REFERENCES persons(id),
  confirmed_at timestamptz NOT NULL,
  PRIMARY KEY (seller_order_id, party),
  UNIQUE (seller_order_id, actor_id)
);
CREATE TRIGGER handoff_confirmations_append_only BEFORE UPDATE OR DELETE ON handoff_confirmations
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE handoffs (
  seller_order_id uuid PRIMARY KEY REFERENCES seller_orders(id),
  method text NOT NULL CHECK (method IN ('code', 'dual_confirmation', 'support_review')),
  actor_id uuid NOT NULL REFERENCES persons(id),
  evidence_note text CHECK (char_length(btrim(evidence_note)) BETWEEN 1 AND 1000),
  completed_at timestamptz NOT NULL,
  CHECK ((method = 'support_review') = (evidence_note IS NOT NULL))
);
CREATE TRIGGER handoffs_append_only BEFORE UPDATE OR DELETE ON handoffs
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE handoff_review_requests (
  seller_order_id uuid PRIMARY KEY REFERENCES seller_orders(id),
  requested_by uuid NOT NULL REFERENCES persons(id),
  reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 3 AND 500),
  requested_at timestamptz NOT NULL,
  resolved_at timestamptz,
  resolved_by uuid REFERENCES persons(id),
  CHECK ((resolved_at IS NULL) = (resolved_by IS NULL)),
  CHECK (resolved_at >= requested_at)
);
