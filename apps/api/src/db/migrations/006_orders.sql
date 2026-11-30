CREATE TABLE payment_customers (
  person_id uuid PRIMARY KEY REFERENCES persons(id),
  provider text NOT NULL,
  customer_ref text NOT NULL,
  default_payment_method_ref text,
  created_at timestamptz NOT NULL,
  UNIQUE (provider, customer_ref)
);

CREATE TABLE payment_methods (
  person_id uuid NOT NULL REFERENCES payment_customers(person_id),
  payment_method_ref text NOT NULL,
  PRIMARY KEY (person_id, payment_method_ref)
);

-- Public fake setup IDs outlive a provider instance's internal sequence.
CREATE TABLE fake_payment_setups (
  id text PRIMARY KEY,
  person_id uuid NOT NULL REFERENCES payment_customers(person_id),
  provider_instance_id uuid NOT NULL,
  provider_setup_id text NOT NULL,
  created_at timestamptz NOT NULL,
  UNIQUE (provider_instance_id, provider_setup_id)
);

-- A01: one row per buyer intent. The client saves client_intent_id with its request before sending it.
CREATE TABLE checkout_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES persons(id),
  market_id uuid NOT NULL REFERENCES markets(id),
  client_intent_id uuid NOT NULL,
  body_digest text NOT NULL,
  payment_method_ref text NOT NULL,
  basket_digest text NOT NULL CHECK (basket_digest ~ '^[0-9a-f]{64}$'),
  basket_contents_digest text NOT NULL CHECK (basket_contents_digest ~ '^[0-9a-f]{64}$'),
  terms_digests text[] NOT NULL DEFAULT '{}',
  processing_receipt jsonb,
  revises_session_id uuid REFERENCES checkout_sessions(id),
  revises_maker_id uuid REFERENCES makers(id),
  revises_offer_digest text,
  repeat_of_session_id uuid REFERENCES checkout_sessions(id),
  status text NOT NULL CHECK (status IN ('processing', 'complete', 'needs_attention')),
  UNIQUE (revises_session_id, revises_maker_id),
  CHECK ((revises_session_id IS NULL AND revises_maker_id IS NULL AND revises_offer_digest IS NULL)
    OR (revises_session_id IS NOT NULL AND revises_maker_id IS NOT NULL AND revises_offer_digest IS NOT NULL)),
  CHECK (repeat_of_session_id IS NULL OR revises_session_id IS NULL),
  created_at timestamptz NOT NULL,
  UNIQUE (customer_id, client_intent_id)
);
CREATE INDEX checkout_sessions_by_customer ON checkout_sessions (customer_id, created_at DESC, id DESC);
-- R2, DL-31: the duplicate warning is one indexed lookup over the whole window, never a client-side page scan.
CREATE INDEX checkout_sessions_recent_basket ON checkout_sessions (customer_id, basket_digest, created_at DESC);

-- Serializes every generation of a buyer's market-scoped logical purchase family.
CREATE TABLE purchase_claim_heads (
  customer_id uuid NOT NULL REFERENCES persons(id),
  market_id uuid NOT NULL REFERENCES markets(id),
  basket_contents_digest text NOT NULL CHECK (basket_contents_digest ~ '^[0-9a-f]{64}$'),
  generation int NOT NULL DEFAULT 0 CHECK (generation >= 0),
  PRIMARY KEY (customer_id, market_id, basket_contents_digest)
);

CREATE TABLE purchase_claims (
  customer_id uuid NOT NULL,
  market_id uuid NOT NULL,
  basket_contents_digest text NOT NULL,
  generation int NOT NULL CHECK (generation > 0),
  session_id uuid NOT NULL UNIQUE REFERENCES checkout_sessions(id),
  basket_digest text NOT NULL CHECK (basket_digest ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (customer_id, market_id, basket_contents_digest, generation),
  FOREIGN KEY (customer_id, market_id, basket_contents_digest)
    REFERENCES purchase_claim_heads(customer_id, market_id, basket_contents_digest)
);

-- A07: the exact server-priced terms shown to the buyer for one maker. Admission binds the digest; an offer is used once.
CREATE TABLE checkout_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES persons(id),
  market_id uuid NOT NULL REFERENCES markets(id),
  maker_id uuid NOT NULL REFERENCES makers(id),
  terms jsonb NOT NULL,
  digest text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_session_id uuid REFERENCES checkout_sessions(id),
  created_at timestamptz NOT NULL
);

CREATE TABLE seller_orders (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES checkout_sessions(id),
  market_id uuid NOT NULL REFERENCES markets(id),
  maker_id uuid NOT NULL REFERENCES makers(id),
  customer_id uuid NOT NULL REFERENCES persons(id),
  order_type text NOT NULL DEFAULT 'ready' CHECK (order_type IN ('ready')),
  method text NOT NULL DEFAULT 'pickup' CHECK (method IN ('pickup')),
  status text NOT NULL CHECK (status IN ('held', 'maker_pending', 'accepted', 'confirmed', 'completed', 'canceled', 'declined', 'expired')),
  payment_status text NOT NULL DEFAULT 'none' CHECK (payment_status IN ('none', 'processing', 'succeeded', 'definite_failure', 'unknown', 'action_required')),
  cancel_requested_at timestamptz,
  cancel_reason text,
  currency char(3) NOT NULL,
  net_product_minor int NOT NULL,
  service_fee_minor int NOT NULL,
  delivery_minor int NOT NULL DEFAULT 0,
  tax_minor int NOT NULL DEFAULT 0,
  total_minor int NOT NULL,
  service_fee_bps int NOT NULL,
  commission_bps int NOT NULL,
  commission_minor int NOT NULL,
  maker_payable_minor int NOT NULL,
  pricing_policy_version text NOT NULL,
  terms jsonb NOT NULL,
  buffer_ends_at timestamptz NOT NULL,
  response_deadline_at timestamptz,
  retry_deadline_at timestamptz,
  payment_operation_id uuid REFERENCES operations(id),
  accepted_at timestamptz,
  confirmed_at timestamptz,
  completed_at timestamptz,
  terminal_at timestamptz,
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL,
  CHECK (total_minor = net_product_minor + service_fee_minor + delivery_minor + tax_minor),
  CHECK (maker_payable_minor = net_product_minor - commission_minor + delivery_minor)
);
CREATE INDEX seller_orders_customer ON seller_orders (customer_id, created_at DESC);
CREATE INDEX seller_orders_maker_queue ON seller_orders (maker_id, status, response_deadline_at);

CREATE TABLE item_snapshots (
  id uuid PRIMARY KEY,
  seller_order_id uuid NOT NULL REFERENCES seller_orders(id),
  listing_id uuid NOT NULL REFERENCES listings(id),
  listing_version_id uuid NOT NULL REFERENCES listing_versions(id),
  stock_item_id uuid NOT NULL REFERENCES stock_items(id),
  title text NOT NULL,
  quantity int NOT NULL CHECK (quantity > 0),
  unit_price_minor int NOT NULL,
  gross_minor int NOT NULL,
  discount_minor int NOT NULL,
  net_minor int NOT NULL,
  service_fee_minor int NOT NULL,
  commission_minor int NOT NULL,
  ingredients text[] NOT NULL,
  allergens_declared text[] NOT NULL,
  cross_contact text[] NOT NULL
);
CREATE TRIGGER item_snapshots_append_only BEFORE UPDATE OR DELETE ON item_snapshots FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- A01, DL-34: one row per maker of an intent. Admitted or rejected once; the outcome never changes afterwards.
CREATE TABLE checkout_children (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES checkout_sessions(id),
  child_key text NOT NULL UNIQUE,
  maker_id uuid REFERENCES makers(id),
  offer_id uuid REFERENCES checkout_offers(id),
  status text NOT NULL CHECK (status IN ('pending', 'admitted', 'rejected', 'needs_attention')),
  outcome jsonb,
  seller_order_id uuid UNIQUE REFERENCES seller_orders(id),
  created_at timestamptz NOT NULL,
  decided_at timestamptz,
  CHECK ((status = 'admitted') = (seller_order_id IS NOT NULL)),
  CHECK ((status = 'pending') = (decided_at IS NULL)),
  CHECK ((status IN ('admitted', 'rejected')) = (outcome IS NOT NULL)),
  CHECK (status NOT IN ('pending', 'needs_attention', 'admitted') OR (maker_id IS NOT NULL AND offer_id IS NOT NULL))
);
CREATE INDEX checkout_children_pending ON checkout_children (session_id) WHERE status = 'pending';
CREATE UNIQUE INDEX checkout_children_one_maker ON checkout_children (session_id, maker_id) WHERE maker_id IS NOT NULL;

-- Approved Task 11 read substrate, available before the finance workers.
CREATE TABLE payment_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_order_id uuid NOT NULL REFERENCES seller_orders(id),
  attempt_no int NOT NULL,
  predecessor_id uuid REFERENCES payment_attempts(id),
  operation_key text NOT NULL UNIQUE,
  operation_id uuid REFERENCES operations(id),
  provider text NOT NULL,
  provider_account text NOT NULL,
  environment text NOT NULL,
  provider_object_id text,
  customer_ref text NOT NULL,
  payment_method_ref text NOT NULL,
  amount_minor int NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL,
  status text NOT NULL CHECK (status IN ('processing', 'succeeded', 'definite_failure', 'unknown', 'action_required', 'suppressed')), -- suppressed: canceled before it was ever sent (A02)
  dispatched_at timestamptz, -- A02: set by the single dispatch decision; after this the request may have reached the provider
  failure_code text,
  fee_minor int,
  last_error text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  resolved_at timestamptz,
  UNIQUE (seller_order_id, attempt_no),
  UNIQUE (provider, provider_account, environment, provider_object_id)
);
-- Never two live attempts for one order (p.10: no new charge while one is unresolved).
-- The client secret for bank verification is never stored; it is fetched from the provider when the customer asks for it.
CREATE UNIQUE INDEX payment_attempts_one_live ON payment_attempts (seller_order_id) WHERE status IN ('processing', 'unknown', 'action_required');

-- Offer inputs and sealed per-maker outcomes are retained as consent evidence.
CREATE FUNCTION checkout_offer_preserve_terms() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF to_jsonb(OLD) - 'consumed_session_id' IS DISTINCT FROM to_jsonb(NEW) - 'consumed_session_id'
     OR (OLD.consumed_session_id IS NOT NULL AND OLD.consumed_session_id IS DISTINCT FROM NEW.consumed_session_id) THEN
    RAISE EXCEPTION 'checkout offer terms and consumption are immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER checkout_offers_preserve_terms BEFORE UPDATE ON checkout_offers
  FOR EACH ROW EXECUTE FUNCTION checkout_offer_preserve_terms();
CREATE TRIGGER checkout_offers_preserve_evidence BEFORE DELETE ON checkout_offers
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE FUNCTION checkout_child_preserve_outcome() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('admitted', 'rejected') THEN
    RAISE EXCEPTION 'checkout child outcome is immutable';
  END IF;
  IF OLD.status = 'needs_attention' AND NEW.status NOT IN ('admitted', 'rejected') THEN
    RAISE EXCEPTION 'checkout attention may only be resolved';
  END IF;
  IF to_jsonb(OLD) - ARRAY['status', 'outcome', 'seller_order_id', 'decided_at']
     IS DISTINCT FROM to_jsonb(NEW) - ARRAY['status', 'outcome', 'seller_order_id', 'decided_at'] THEN
    RAISE EXCEPTION 'checkout child identity is immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER checkout_children_preserve_outcome BEFORE UPDATE ON checkout_children
  FOR EACH ROW EXECUTE FUNCTION checkout_child_preserve_outcome();
CREATE TRIGGER checkout_children_preserve_evidence BEFORE DELETE ON checkout_children
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
