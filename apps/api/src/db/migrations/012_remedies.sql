-- Each whole-line remedy owns one previously allocated F3 cash obligation.
CREATE TABLE owed_remedies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  remedy_key text NOT NULL UNIQUE,
  seller_order_id uuid NOT NULL REFERENCES seller_orders(id),
  line_id uuid NOT NULL REFERENCES item_snapshots(id),
  kind text NOT NULL CHECK (kind = 'missing_item'),
  amount_minor int NOT NULL CHECK (amount_minor > 0),
  confirmed_by uuid NOT NULL REFERENCES persons(id),
  reservation_id uuid NOT NULL UNIQUE REFERENCES refund_reservations(id),
  refund_id uuid NOT NULL UNIQUE REFERENCES refunds(id),
  created_at timestamptz NOT NULL,
  UNIQUE (seller_order_id, line_id)
);

CREATE TABLE customer_credits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES persons(id),
  market_id uuid NOT NULL REFERENCES markets(id),
  seller_order_id uuid NOT NULL REFERENCES seller_orders(id),
  source_request_id uuid NOT NULL UNIQUE REFERENCES approval_requests(id),
  currency char(3) NOT NULL CHECK (currency = 'USD'),
  amount_minor int NOT NULL CHECK (amount_minor > 0),
  created_at timestamptz NOT NULL
);

CREATE TRIGGER owed_remedies_append_only BEFORE UPDATE OR DELETE ON owed_remedies
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER customer_credits_append_only BEFORE UPDATE OR DELETE ON customer_credits
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
