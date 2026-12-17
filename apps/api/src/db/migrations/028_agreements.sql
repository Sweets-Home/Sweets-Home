-- P03-01: inquiry headers, quotes, amendments, settlement identity and invoices (cards P03-04 to P03-08).
ALTER TABLE checkout_sessions ADD CONSTRAINT checkout_sessions_customer_scope UNIQUE (id, customer_id);
ALTER TABLE journals ADD CONSTRAINT journals_order_scope UNIQUE (id, seller_order_id, currency);
ALTER TABLE refund_reservations ADD CONSTRAINT refund_reservations_order_scope UNIQUE (id, seller_order_id, currency);

-- An inquiry never holds stock or capacity.
CREATE TABLE inquiries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES persons(id),
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  occasion text,
  portions int CHECK (portions > 0),
  design text,
  flavor text,
  reference_media uuid[] NOT NULL DEFAULT '{}',
  needed_at timestamptz,
  handoff text CHECK (handoff IN ('pickup', 'delivery')),
  notes text,
  allergy_notes text,
  reply_due_at timestamptz NOT NULL,
  first_reply_at timestamptz,
  seller_order_id uuid CONSTRAINT inquiries_one_per_order UNIQUE,
  current_quote_version int,
  version int NOT NULL DEFAULT 1 CHECK (version > 0),
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT inquiries_reply_due CHECK (reply_due_at > created_at),
  CONSTRAINT inquiries_first_reply CHECK (first_reply_at >= created_at),
  CONSTRAINT inquiries_party_scope UNIQUE (id, maker_id, market_id, customer_id),
  CONSTRAINT inquiries_order_key UNIQUE (id, seller_order_id),
  CONSTRAINT inquiries_maker_scope FOREIGN KEY (maker_id, market_id) REFERENCES makers (id, market_id),
  CONSTRAINT inquiries_order_maker FOREIGN KEY (seller_order_id, maker_id, market_id) REFERENCES seller_orders (id, maker_id, market_id),
  CONSTRAINT inquiries_order_customer FOREIGN KEY (seller_order_id, customer_id) REFERENCES seller_orders (id, customer_id)
);
CREATE INDEX inquiries_maker ON inquiries (maker_id, created_at DESC);
CREATE INDEX inquiries_customer ON inquiries (customer_id, created_at DESC);
CREATE INDEX inquiries_reply_pending ON inquiries (reply_due_at) WHERE first_reply_at IS NULL;
CREATE TRIGGER inquiries_identity BEFORE UPDATE ON inquiries FOR EACH ROW EXECUTE FUNCTION plan03_guard_columns(
  '{occasion,portions,design,flavor,reference_media,needed_at,handoff,notes,allergy_notes,current_quote_version,version}',
  '{first_reply_at,seller_order_id}');
CREATE TRIGGER inquiries_retain BEFORE DELETE ON inquiries FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- A published quote never changes. terms_digest is what the buyer consents to.
CREATE TABLE quote_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  inquiry_id uuid NOT NULL,
  version int NOT NULL CHECK (version > 0),
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  slot_id uuid,
  scope jsonb NOT NULL CHECK (jsonb_typeof(scope) = 'object'),
  line_count int NOT NULL CHECK (line_count > 0), -- seals the lines, as posting_count does for journals
  portions int CHECK (portions > 0),
  reference_media uuid[] NOT NULL DEFAULT '{}',
  allergy_snapshot jsonb DEFAULT '{}' CHECK (jsonb_typeof(allergy_snapshot) = 'object'), -- health data: erasable
  handoff text NOT NULL CHECK (handoff IN ('pickup', 'delivery')),
  currency char(3) NOT NULL,
  product_minor int NOT NULL CHECK (product_minor >= 0),
  service_fee_minor int NOT NULL CHECK (service_fee_minor >= 0),
  delivery_minor int NOT NULL CHECK (delivery_minor >= 0),
  tax_minor int NOT NULL CHECK (tax_minor >= 0),
  total_minor int NOT NULL,
  terms_digest text NOT NULL CHECK (terms_digest ~ '^[0-9a-f]{64}$'),
  policy_version text NOT NULL CHECK (btrim(policy_version) <> ''),
  deadline_at timestamptz NOT NULL, -- latest time preparation can start
  expires_at timestamptz NOT NULL,
  erased_at timestamptz,
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT quote_versions_erasure CHECK ((allergy_snapshot IS NULL) = (erased_at IS NOT NULL)),
  CONSTRAINT quote_versions_total CHECK (total_minor = product_minor::bigint + service_fee_minor + delivery_minor + tax_minor),
  CONSTRAINT quote_versions_expiry CHECK (expires_at > created_at),
  CONSTRAINT quote_versions_deadline CHECK (deadline_at > created_at),
  CONSTRAINT quote_versions_number UNIQUE (inquiry_id, version),
  CONSTRAINT quote_versions_party_scope UNIQUE (id, maker_id, market_id),
  CONSTRAINT quote_versions_customer_key UNIQUE (id, customer_id),
  CONSTRAINT quote_versions_market_key UNIQUE (id, market_id),
  CONSTRAINT quote_versions_terms_key UNIQUE (id, terms_digest),
  CONSTRAINT quote_versions_inquiry_scope FOREIGN KEY (inquiry_id, maker_id, market_id, customer_id)
    REFERENCES inquiries (id, maker_id, market_id, customer_id),
  CONSTRAINT quote_versions_market_currency FOREIGN KEY (market_id, currency) REFERENCES markets (id, currency),
  CONSTRAINT quote_versions_slot_scope FOREIGN KEY (slot_id, maker_id) REFERENCES capacity_slots (id, maker_id)
);
CREATE INDEX quote_versions_due ON quote_versions (expires_at);
CREATE TRIGGER quote_versions_identity BEFORE UPDATE ON quote_versions
  FOR EACH ROW EXECUTE FUNCTION plan03_guard_columns('{}', '{erased_at}', '{allergy_snapshot}');
CREATE TRIGGER quote_versions_retain BEFORE DELETE ON quote_versions FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE FUNCTION assert_quote_publisher() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM makers WHERE id = NEW.maker_id AND person_id = NEW.actor_id) THEN
    RAISE EXCEPTION 'quote publisher is not the maker';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER quote_versions_publisher BEFORE INSERT ON quote_versions
  FOR EACH ROW EXECUTE FUNCTION assert_quote_publisher();
ALTER TABLE inquiries ADD CONSTRAINT inquiries_current_quote FOREIGN KEY (id, current_quote_version)
  REFERENCES quote_versions (inquiry_id, version) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE quote_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_version_id uuid NOT NULL,
  line_no int NOT NULL CHECK (line_no > 0),
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  listing_id uuid NOT NULL,
  listing_version_id uuid NOT NULL,
  option_id uuid,
  quantity int NOT NULL CHECK (quantity > 0),
  unit_price_minor int CHECK (unit_price_minor >= 0), -- NULL when only the quote total is priced
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT quote_lines_number UNIQUE (quote_version_id, line_no),
  CONSTRAINT quote_lines_quote_scope FOREIGN KEY (quote_version_id, maker_id, market_id)
    REFERENCES quote_versions (id, maker_id, market_id),
  CONSTRAINT quote_lines_listing_scope FOREIGN KEY (listing_id, maker_id, market_id) REFERENCES listings (id, maker_id, market_id),
  CONSTRAINT quote_lines_version_listing FOREIGN KEY (listing_version_id, listing_id) REFERENCES listing_versions (id, listing_id),
  CONSTRAINT quote_lines_option_version FOREIGN KEY (option_id, listing_version_id) REFERENCES listing_options (id, listing_version_id)
);
CREATE TRIGGER quote_lines_append_only BEFORE UPDATE OR DELETE ON quote_lines
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE FUNCTION assert_quote_line_count() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  quote_key uuid := (to_jsonb(NEW) ->> CASE WHEN TG_TABLE_NAME = 'quote_versions' THEN 'id' ELSE 'quote_version_id' END)::uuid;
BEGIN
  IF (SELECT count(*) FROM quote_lines WHERE quote_version_id = quote_key)
     <> (SELECT line_count FROM quote_versions WHERE id = quote_key) THEN
    RAISE EXCEPTION 'quote % line count does not match its immutable header', quote_key;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER quote_versions_line_count AFTER INSERT ON quote_versions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION assert_quote_line_count();
CREATE CONSTRAINT TRIGGER quote_lines_line_count AFTER INSERT ON quote_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION assert_quote_line_count();

-- One buyer consent per quote version; it can be consumed by one checkout intent.
CREATE TABLE quote_consents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_version_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  market_id uuid NOT NULL,
  terms_digest text NOT NULL,
  consented_at timestamptz NOT NULL,
  consumed_session_id uuid,
  consumed_at timestamptz,
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CHECK ((consumed_session_id IS NULL) = (consumed_at IS NULL)),
  CONSTRAINT quote_consents_buyer_acts CHECK (actor_id = customer_id),
  CONSTRAINT quote_consents_one_per_customer UNIQUE (quote_version_id, customer_id),
  CONSTRAINT quote_consents_customer FOREIGN KEY (quote_version_id, customer_id) REFERENCES quote_versions (id, customer_id),
  CONSTRAINT quote_consents_market FOREIGN KEY (quote_version_id, market_id) REFERENCES quote_versions (id, market_id),
  CONSTRAINT quote_consents_terms FOREIGN KEY (quote_version_id, terms_digest) REFERENCES quote_versions (id, terms_digest),
  CONSTRAINT quote_consents_session FOREIGN KEY (consumed_session_id, customer_id) REFERENCES checkout_sessions (id, customer_id)
);
CREATE TRIGGER quote_consents_identity BEFORE UPDATE ON quote_consents
  FOR EACH ROW EXECUTE FUNCTION plan03_guard_columns('{}', '{consumed_session_id,consumed_at}');
CREATE TRIGGER quote_consents_retain BEFORE DELETE ON quote_consents FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Either party asks for a change; only the maker's revision carries a price.
CREATE TABLE order_change_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_order_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  note text NOT NULL CHECK (btrim(note) <> ''),
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT order_change_requests_order_key UNIQUE (id, seller_order_id),
  CONSTRAINT order_change_requests_maker_scope FOREIGN KEY (seller_order_id, maker_id, market_id)
    REFERENCES seller_orders (id, maker_id, market_id),
  CONSTRAINT order_change_requests_customer_scope FOREIGN KEY (seller_order_id, customer_id) REFERENCES seller_orders (id, customer_id)
);
CREATE INDEX order_change_requests_order ON order_change_requests (seller_order_id, created_at);
CREATE TRIGGER order_change_requests_party BEFORE INSERT ON order_change_requests
  FOR EACH ROW EXECUTE FUNCTION plan03_require_party('either');
CREATE TRIGGER order_change_requests_append_only BEFORE UPDATE OR DELETE ON order_change_requests
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Proposed terms are immutable; an edit is a new version. Only the state moves.
CREATE TABLE order_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_order_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  version int NOT NULL CHECK (version > 1),
  base_version int NOT NULL CHECK (base_version > 0), -- the invoice version these terms amend
  change_request_id uuid,
  base_agreement jsonb NOT NULL CHECK (jsonb_typeof(base_agreement) = 'object'),
  proposed_snapshot jsonb NOT NULL CHECK (jsonb_typeof(proposed_snapshot) = 'object'),
  currency char(3) NOT NULL,
  delta_minor int NOT NULL, -- signed
  terms_digest text NOT NULL CHECK (terms_digest ~ '^[0-9a-f]{64}$'),
  policy_version text NOT NULL CHECK (btrim(policy_version) <> ''),
  deadline_at timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN ('proposed', 'settling', 'activated', 'rejected', 'expired', 'superseded', 'canceled', 'failed')),
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  resolved_at timestamptz,
  CONSTRAINT order_revisions_base CHECK (base_version < version),
  CONSTRAINT order_revisions_deadline CHECK (deadline_at > created_at),
  CONSTRAINT order_revisions_number UNIQUE (seller_order_id, version),
  CONSTRAINT order_revisions_order_key UNIQUE (id, seller_order_id),
  CONSTRAINT order_revisions_market_key UNIQUE (id, market_id),
  CONSTRAINT order_revisions_terms_key UNIQUE (id, terms_digest),
  CONSTRAINT order_revisions_amount_key UNIQUE (id, seller_order_id, currency, delta_minor),
  CONSTRAINT order_revisions_maker_scope FOREIGN KEY (seller_order_id, maker_id, market_id)
    REFERENCES seller_orders (id, maker_id, market_id),
  CONSTRAINT order_revisions_customer_scope FOREIGN KEY (seller_order_id, customer_id) REFERENCES seller_orders (id, customer_id),
  CONSTRAINT order_revisions_order_currency FOREIGN KEY (seller_order_id, currency) REFERENCES seller_orders (id, currency),
  CONSTRAINT order_revisions_change_request FOREIGN KEY (change_request_id, seller_order_id)
    REFERENCES order_change_requests (id, seller_order_id)
);
CREATE TRIGGER order_revisions_party BEFORE INSERT ON order_revisions
  FOR EACH ROW EXECUTE FUNCTION plan03_require_party('maker'); -- only the maker prices a change
CREATE UNIQUE INDEX order_revisions_one_settling ON order_revisions (seller_order_id) WHERE state = 'settling';
CREATE INDEX order_revisions_due ON order_revisions (state, deadline_at);
CREATE TRIGGER order_revisions_identity BEFORE UPDATE ON order_revisions
  FOR EACH ROW EXECUTE FUNCTION plan03_guard_columns('{state,resolved_at}', '{}');
CREATE TRIGGER order_revisions_retain BEFORE DELETE ON order_revisions FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- 'expired' and 'failed' are left to their owning services, which may still learn of a late or retried payment.
CREATE FUNCTION assert_revision_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state IN ('activated', 'rejected', 'superseded', 'canceled') AND NEW.state <> OLD.state THEN
    RAISE EXCEPTION 'a % revision is final', OLD.state;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER order_revisions_final BEFORE UPDATE ON order_revisions FOR EACH ROW EXECUTE FUNCTION assert_revision_final();

-- A vote is bound to the exact terms digest it saw.
CREATE TABLE revision_votes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  revision_id uuid NOT NULL,
  seller_order_id uuid NOT NULL,
  market_id uuid NOT NULL,
  party text NOT NULL CHECK (party IN ('customer', 'maker')),
  decision text NOT NULL CHECK (decision IN ('approve', 'reject')),
  terms_digest text NOT NULL,
  decided_at timestamptz NOT NULL,
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT revision_votes_one_per_party UNIQUE (revision_id, party),
  CONSTRAINT revision_votes_order FOREIGN KEY (revision_id, seller_order_id) REFERENCES order_revisions (id, seller_order_id),
  CONSTRAINT revision_votes_market FOREIGN KEY (revision_id, market_id) REFERENCES order_revisions (id, market_id),
  CONSTRAINT revision_votes_terms FOREIGN KEY (revision_id, terms_digest) REFERENCES order_revisions (id, terms_digest)
);
CREATE TRIGGER revision_votes_party BEFORE INSERT ON revision_votes
  FOR EACH ROW EXECUTE FUNCTION plan03_require_party('row');
CREATE TRIGGER revision_votes_append_only BEFORE UPDATE OR DELETE ON revision_votes
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Extra capacity or stock reserved for a proposed change, one row per resource.
CREATE TABLE revision_holds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  revision_id uuid NOT NULL,
  seller_order_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  resource text NOT NULL CHECK (btrim(resource) <> ''),
  slot_id uuid,
  stock_item_id uuid,
  units int NOT NULL CHECK (units > 0),
  state text NOT NULL CHECK (state IN ('held', 'committed', 'released')),
  expires_at timestamptz, -- NULL while a payment result keeps the hold open
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  resolved_at timestamptz,
  CHECK ((state = 'held') = (resolved_at IS NULL)),
  CONSTRAINT revision_holds_one_target CHECK (num_nonnulls(slot_id, stock_item_id) = 1),
  CONSTRAINT revision_holds_resource UNIQUE (revision_id, resource),
  CONSTRAINT revision_holds_revision FOREIGN KEY (revision_id, seller_order_id) REFERENCES order_revisions (id, seller_order_id),
  CONSTRAINT revision_holds_order_scope FOREIGN KEY (seller_order_id, maker_id, market_id)
    REFERENCES seller_orders (id, maker_id, market_id),
  CONSTRAINT revision_holds_slot_scope FOREIGN KEY (slot_id, maker_id) REFERENCES capacity_slots (id, maker_id),
  CONSTRAINT revision_holds_stock_scope FOREIGN KEY (stock_item_id, maker_id) REFERENCES stock_items (id, maker_id)
);
CREATE INDEX revision_holds_due ON revision_holds (expires_at) WHERE state = 'held';
CREATE TRIGGER revision_holds_identity BEFORE UPDATE ON revision_holds
  FOR EACH ROW EXECUTE FUNCTION plan03_guard_columns('{state,expires_at,resolved_at}', '{}');
CREATE TRIGGER revision_holds_retain BEFORE DELETE ON revision_holds FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE INDEX revision_holds_slot ON revision_holds (slot_id, state) WHERE slot_id IS NOT NULL;

-- A slot's counters are exactly its live holds, from orders and from proposed changes. Checked at commit, so a writer may
-- change the hold and the counter in either order inside one transaction.
CREATE FUNCTION assert_slot_counters() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  slot_key uuid := (to_jsonb(NEW) ->> CASE WHEN TG_TABLE_NAME = 'capacity_slots' THEN 'id' ELSE 'slot_id' END)::uuid;
BEGIN
  IF slot_key IS NOT NULL AND EXISTS (
    SELECT 1 FROM capacity_slots c
    CROSS JOIN LATERAL (
      SELECT COALESCE(sum(units) FILTER (WHERE state = 'held'), 0) AS held,
             COALESCE(sum(units) FILTER (WHERE state = 'committed'), 0) AS committed
      FROM (
        SELECT units, state FROM slot_holds WHERE slot_id = c.id
        UNION ALL
        SELECT units, state FROM revision_holds WHERE slot_id = c.id
      ) AS holds
    ) AS live
    WHERE c.id = slot_key AND (c.held <> live.held OR c.committed <> live.committed)
  ) THEN
    RAISE EXCEPTION 'capacity slot % counters do not match its holds', slot_key;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER capacity_slots_counters AFTER INSERT OR UPDATE ON capacity_slots
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION assert_slot_counters();
CREATE CONSTRAINT TRIGGER slot_holds_counters AFTER INSERT OR UPDATE ON slot_holds
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION assert_slot_counters();
CREATE CONSTRAINT TRIGGER revision_holds_counters AFTER INSERT OR UPDATE ON revision_holds
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION assert_slot_counters();

CREATE FUNCTION assert_slot_unmoved() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.maker_id, OLD.market_id, OLD.resource, OLD.starts_at, OLD.ends_at)
       IS DISTINCT FROM (NEW.maker_id, NEW.market_id, NEW.resource, NEW.starts_at, NEW.ends_at)
     AND (OLD.held > 0 OR OLD.committed > 0
       OR EXISTS (SELECT 1 FROM slot_holds WHERE slot_id = OLD.id AND state <> 'released')
       OR EXISTS (SELECT 1 FROM revision_holds WHERE slot_id = OLD.id AND state <> 'released')) THEN
    RAISE EXCEPTION 'capacity slot % has live holds and cannot be moved or renamed', OLD.id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER capacity_slots_unmoved BEFORE UPDATE ON capacity_slots
  FOR EACH ROW EXECUTE FUNCTION assert_slot_unmoved();

-- One settlement identity per revision. Its amount and currency are the revision's.
CREATE TABLE revision_settlements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  revision_id uuid NOT NULL CONSTRAINT revision_settlements_one_per_revision UNIQUE,
  seller_order_id uuid NOT NULL,
  market_id uuid NOT NULL,
  currency char(3) NOT NULL,
  amount_minor int NOT NULL,
  operation_key text NOT NULL CONSTRAINT revision_settlements_operation_key UNIQUE CHECK (btrim(operation_key) <> ''),
  operation_id uuid REFERENCES operations(id),
  state text NOT NULL CHECK (state IN ('pending', 'processing', 'action_required', 'succeeded', 'failed', 'unknown')),
  provider text,
  provider_account text,
  environment text,
  provider_ref text,
  evidence jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(evidence) = 'object'),
  journal_id uuid CONSTRAINT revision_settlements_one_journal UNIQUE,
  actor_id uuid REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  settled_at timestamptz,
  CONSTRAINT revision_settlements_settled_at CHECK ((state = 'succeeded') = (settled_at IS NOT NULL)),
  CONSTRAINT revision_settlements_provider_scope
    CHECK (provider_ref IS NULL OR num_nonnulls(provider, provider_account, environment) = 3),
  CONSTRAINT revision_settlements_zero_has_no_provider
    CHECK (amount_minor <> 0 OR num_nonnulls(provider, provider_account, environment, provider_ref, journal_id) = 0),
  CONSTRAINT revision_settlements_provider_ref UNIQUE (provider, provider_account, environment, provider_ref),
  CONSTRAINT revision_settlements_link_key UNIQUE (id, seller_order_id, market_id, currency),
  CONSTRAINT revision_settlements_revision_amount FOREIGN KEY (revision_id, seller_order_id, currency, amount_minor)
    REFERENCES order_revisions (id, seller_order_id, currency, delta_minor),
  CONSTRAINT revision_settlements_market FOREIGN KEY (revision_id, market_id) REFERENCES order_revisions (id, market_id),
  CONSTRAINT revision_settlements_journal FOREIGN KEY (journal_id, seller_order_id, currency)
    REFERENCES journals (id, seller_order_id, currency)
);
CREATE INDEX revision_settlements_due ON revision_settlements (state, updated_at);
-- Provider and journal references may be corrected until success is verified. After that only evidence is added.
CREATE TRIGGER revision_settlements_identity BEFORE UPDATE ON revision_settlements FOR EACH ROW EXECUTE FUNCTION
  plan03_guard_columns('{state,evidence,updated_at,provider,provider_account,environment,provider_ref,journal_id}',
    '{operation_id,settled_at}');
CREATE FUNCTION preserve_settled_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state = 'succeeded' AND to_jsonb(OLD) - ARRAY['evidence', 'updated_at']
       IS DISTINCT FROM to_jsonb(NEW) - ARRAY['evidence', 'updated_at'] THEN
    RAISE EXCEPTION 'a succeeded settlement is final';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER revision_settlements_final BEFORE UPDATE ON revision_settlements
  FOR EACH ROW EXECUTE FUNCTION preserve_settled_settlement();
CREATE TRIGGER revision_settlements_retain BEFORE DELETE ON revision_settlements
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Every extra payment attempt or refund reservation that serves a settlement, apart from the original capture.
CREATE TABLE revision_settlement_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  settlement_id uuid NOT NULL,
  seller_order_id uuid NOT NULL,
  market_id uuid NOT NULL,
  currency char(3) NOT NULL,
  payment_attempt_id uuid CONSTRAINT revision_settlement_links_attempt UNIQUE,
  refund_reservation_id uuid CONSTRAINT revision_settlement_links_refund UNIQUE,
  actor_id uuid REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT revision_settlement_links_topup_key UNIQUE (settlement_id, payment_attempt_id),
  CONSTRAINT revision_settlement_links_one_target CHECK (num_nonnulls(payment_attempt_id, refund_reservation_id) = 1),
  CONSTRAINT revision_settlement_links_settlement FOREIGN KEY (settlement_id, seller_order_id, market_id, currency)
    REFERENCES revision_settlements (id, seller_order_id, market_id, currency),
  CONSTRAINT revision_settlement_links_attempt_scope FOREIGN KEY (payment_attempt_id, seller_order_id, currency)
    REFERENCES payment_attempts (id, seller_order_id, currency),
  CONSTRAINT revision_settlement_links_refund_scope FOREIGN KEY (refund_reservation_id, seller_order_id, currency)
    REFERENCES refund_reservations (id, seller_order_id, currency)
);

-- A link must move money the right way, and only money raised or reserved for this revision: no original capture, earlier
-- remedy or failed attempt, never more in total than the settlement, and nothing after success.
CREATE FUNCTION assert_settlement_link() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  settlement record;
BEGIN
  -- The lock makes concurrent links for one settlement count each other.
  SELECT s.amount_minor, s.state, r.created_at AS proposed_at, o.payment_operation_id INTO STRICT settlement
  FROM revision_settlements s
  JOIN order_revisions r ON r.id = s.revision_id
  JOIN seller_orders o ON o.id = s.seller_order_id
  WHERE s.id = NEW.settlement_id
  FOR NO KEY UPDATE OF s;
  IF settlement.state = 'succeeded' THEN
    RAISE EXCEPTION 'settlement has already succeeded';
  END IF;
  IF (NEW.payment_attempt_id IS NOT NULL AND settlement.amount_minor <= 0)
     OR (NEW.refund_reservation_id IS NOT NULL AND settlement.amount_minor >= 0) THEN
    RAISE EXCEPTION 'settlement link does not match the sign of its amount';
  END IF;
  IF EXISTS (
    SELECT 1 FROM payment_attempts a WHERE a.id = NEW.payment_attempt_id
      AND (a.created_at < settlement.proposed_at OR a.operation_id = settlement.payment_operation_id)
  ) THEN
    RAISE EXCEPTION 'an original capture cannot settle a revision';
  END IF;
  IF EXISTS (
    SELECT 1 FROM refund_reservations f WHERE f.id = NEW.refund_reservation_id AND f.created_at < settlement.proposed_at
  ) THEN
    RAISE EXCEPTION 'an older remedy cannot settle a revision';
  END IF;
  IF EXISTS (SELECT 1 FROM payment_attempts WHERE id = NEW.payment_attempt_id AND status IN ('definite_failure', 'suppressed')) THEN
    RAISE EXCEPTION 'a failed attempt is not settlement evidence';
  END IF;
  IF COALESCE((
       SELECT sum(COALESCE(a.amount_minor, f.amount_minor))
       FROM revision_settlement_links l
       LEFT JOIN payment_attempts a ON a.id = l.payment_attempt_id
       LEFT JOIN refund_reservations f ON f.id = l.refund_reservation_id
       WHERE l.settlement_id = NEW.settlement_id AND COALESCE(a.status, '') NOT IN ('definite_failure', 'suppressed')
     ), 0)
     + COALESCE((SELECT amount_minor FROM payment_attempts WHERE id = NEW.payment_attempt_id), 0)
     + COALESCE((SELECT amount_minor FROM refund_reservations WHERE id = NEW.refund_reservation_id), 0)
     > abs(settlement.amount_minor) THEN
    RAISE EXCEPTION 'linked money exceeds the settlement amount';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER revision_settlement_links_check BEFORE INSERT ON revision_settlement_links
  FOR EACH ROW EXECUTE FUNCTION assert_settlement_link();
CREATE TRIGGER revision_settlement_links_append_only BEFORE UPDATE OR DELETE ON revision_settlement_links
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Success needs the whole amount in linked money that has actually moved and has not been compensated. A provider reference
-- must be one of that money's, and a journal must name the revision or such a movement in its event key ('capture:<attempt>',
-- 'refund:<reservation>', 'revision:<revision>'). A zero change needs none of these. This is judged once, on the change to
-- succeeded: a capture that surfaces later must not block evidence about a settlement that is already final.
CREATE FUNCTION assert_settlement_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  s revision_settlements%ROWTYPE;
  moved bigint;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.state = 'succeeded' THEN
      RETURN NULL;
    END IF;
  END IF;
  SELECT * INTO STRICT s FROM revision_settlements WHERE id = NEW.id;
  IF s.state <> 'succeeded' OR s.amount_minor = 0 THEN
    RETURN NULL;
  END IF;
  SELECT COALESCE(sum(COALESCE(a.amount_minor, f.amount_minor)), 0) INTO moved
  FROM revision_settlement_links l
  LEFT JOIN payment_attempts a ON a.id = l.payment_attempt_id AND a.status = 'succeeded'
  LEFT JOIN refund_reservations f ON f.id = l.refund_reservation_id AND f.settled_at IS NOT NULL
  WHERE l.settlement_id = s.id
    AND NOT EXISTS (SELECT 1 FROM revision_settlement_compensations c WHERE c.payment_attempt_id = l.payment_attempt_id);
  IF moved <> abs(s.amount_minor) THEN
    RAISE EXCEPTION 'settlement % has no evidence for its full amount', s.id;
  END IF;
  IF s.provider_ref IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM revision_settlement_links l JOIN payment_attempts a ON a.id = l.payment_attempt_id
    WHERE l.settlement_id = s.id AND a.status = 'succeeded'
      AND NOT EXISTS (SELECT 1 FROM revision_settlement_compensations c WHERE c.payment_attempt_id = a.id)
      AND (a.provider, a.provider_account, a.environment, a.provider_object_id)
        = (s.provider, s.provider_account, s.environment, s.provider_ref)
    UNION ALL
    SELECT 1 FROM revision_settlement_links l JOIN refunds f ON f.reservation_id = l.refund_reservation_id
    WHERE l.settlement_id = s.id AND f.status = 'settled'
      AND (f.provider, f.provider_account, f.environment, f.provider_object_id)
        = (s.provider, s.provider_account, s.environment, s.provider_ref)
  ) THEN
    RAISE EXCEPTION 'provider reference does not belong to settlement %', s.id;
  END IF;
  IF s.journal_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM journals j WHERE j.id = s.journal_id AND (
      split_part(j.economic_event_key, ':', 2) = s.revision_id::text
      OR EXISTS (SELECT 1 FROM revision_settlement_links l WHERE l.settlement_id = s.id
        AND split_part(j.economic_event_key, ':', 2) IN (l.payment_attempt_id::text, l.refund_reservation_id::text)
        AND NOT EXISTS (SELECT 1 FROM revision_settlement_compensations c WHERE c.payment_attempt_id = l.payment_attempt_id)))
  ) THEN
    RAISE EXCEPTION 'journal does not belong to settlement %', s.id;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER revision_settlements_evidence AFTER INSERT OR UPDATE ON revision_settlements
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION assert_settlement_evidence();

-- A captured top-up that must be returned, whether or not its change ever took effect. It is apart from the settlement's
-- own links, so it never counts as settlement money.
ALTER TABLE refund_reservations ADD CONSTRAINT refund_reservations_attempt_scope UNIQUE (id, payment_attempt_id);
CREATE TABLE revision_settlement_compensations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  settlement_id uuid NOT NULL,
  seller_order_id uuid NOT NULL,
  market_id uuid NOT NULL,
  currency char(3) NOT NULL,
  payment_attempt_id uuid NOT NULL CONSTRAINT revision_settlement_compensations_once UNIQUE,
  refund_reservation_id uuid NOT NULL CONSTRAINT revision_settlement_compensations_refund_used UNIQUE,
  actor_id uuid REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT revision_settlement_compensations_settlement FOREIGN KEY (settlement_id, seller_order_id, market_id, currency)
    REFERENCES revision_settlements (id, seller_order_id, market_id, currency),
  CONSTRAINT revision_settlement_compensations_topup FOREIGN KEY (settlement_id, payment_attempt_id)
    REFERENCES revision_settlement_links (settlement_id, payment_attempt_id),
  CONSTRAINT revision_settlement_compensations_refund FOREIGN KEY (refund_reservation_id, payment_attempt_id)
    REFERENCES refund_reservations (id, payment_attempt_id),
  CONSTRAINT revision_settlement_compensations_refund_scope FOREIGN KEY (refund_reservation_id, seller_order_id, currency)
    REFERENCES refund_reservations (id, seller_order_id, currency)
);
CREATE FUNCTION assert_captured_topup() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- A settlement turning succeeded at the same moment waits here, and then sees this compensation.
  PERFORM 1 FROM revision_settlements WHERE id = NEW.settlement_id FOR NO KEY UPDATE;
  IF NOT EXISTS (SELECT 1 FROM payment_attempts WHERE id = NEW.payment_attempt_id AND status = 'succeeded') THEN
    RAISE EXCEPTION 'only a captured top-up is compensated';
  END IF;
  IF (SELECT amount_minor FROM refund_reservations WHERE id = NEW.refund_reservation_id)
       > (SELECT amount_minor FROM payment_attempts WHERE id = NEW.payment_attempt_id) THEN
    RAISE EXCEPTION 'a compensation cannot return more than the top-up';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER revision_settlement_compensations_captured BEFORE INSERT ON revision_settlement_compensations
  FOR EACH ROW EXECUTE FUNCTION assert_captured_topup();
CREATE TRIGGER revision_settlement_compensations_append_only BEFORE UPDATE OR DELETE ON revision_settlement_compensations
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Immutable invoice chain. Version 1 is the confirmed agreement; later versions link back to it.
CREATE TABLE order_invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_order_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  version int NOT NULL CHECK (version > 0),
  revision_id uuid CONSTRAINT order_invoices_one_per_revision UNIQUE,
  previous_invoice_id uuid CONSTRAINT order_invoices_one_successor UNIQUE,
  previous_version int GENERATED ALWAYS AS (version - 1) STORED,
  original_invoice_id uuid,
  original_version int GENERATED ALWAYS AS (1) STORED,
  lines jsonb NOT NULL CHECK (jsonb_typeof(lines) = 'array'),
  customer_approved_by uuid REFERENCES persons(id),
  maker_approved_by uuid REFERENCES persons(id),
  currency char(3) NOT NULL,
  net_product_minor int NOT NULL CHECK (net_product_minor >= 0),
  service_fee_minor int NOT NULL CHECK (service_fee_minor >= 0),
  delivery_minor int NOT NULL CHECK (delivery_minor >= 0),
  tax_minor int NOT NULL CHECK (tax_minor >= 0),
  total_minor int NOT NULL,
  old_total_minor int,
  delta_minor int NOT NULL,
  breakdown jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(breakdown) = 'object'), -- fee and tax detail
  actor_id uuid REFERENCES persons(id),
  issued_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  CONSTRAINT order_invoices_total CHECK (total_minor = net_product_minor::bigint + service_fee_minor + delivery_minor + tax_minor),
  CONSTRAINT order_invoices_chain CHECK (
    (version = 1 AND revision_id IS NULL AND previous_invoice_id IS NULL AND original_invoice_id IS NULL
      AND old_total_minor IS NULL AND delta_minor = 0)
    OR (version > 1 AND num_nonnulls(revision_id, previous_invoice_id, original_invoice_id, old_total_minor) = 4
      AND delta_minor = total_minor - old_total_minor)
  ),
  CONSTRAINT order_invoices_number UNIQUE (seller_order_id, version),
  CONSTRAINT order_invoices_version_key UNIQUE (id, seller_order_id, version),
  CONSTRAINT order_invoices_order_key UNIQUE (id, seller_order_id),
  CONSTRAINT order_invoices_total_key UNIQUE (id, total_minor),
  CONSTRAINT order_invoices_maker_scope FOREIGN KEY (seller_order_id, maker_id, market_id)
    REFERENCES seller_orders (id, maker_id, market_id),
  CONSTRAINT order_invoices_customer_scope FOREIGN KEY (seller_order_id, customer_id) REFERENCES seller_orders (id, customer_id),
  CONSTRAINT order_invoices_order_currency FOREIGN KEY (seller_order_id, currency) REFERENCES seller_orders (id, currency),
  CONSTRAINT order_invoices_previous FOREIGN KEY (previous_invoice_id, seller_order_id, previous_version)
    REFERENCES order_invoices (id, seller_order_id, version),
  CONSTRAINT order_invoices_previous_total FOREIGN KEY (previous_invoice_id, old_total_minor)
    REFERENCES order_invoices (id, total_minor),
  CONSTRAINT order_invoices_original FOREIGN KEY (original_invoice_id, seller_order_id, original_version)
    REFERENCES order_invoices (id, seller_order_id, version),
  -- The invoiced difference is exactly the revision's, and its settlement identity exists.
  CONSTRAINT order_invoices_revision FOREIGN KEY (revision_id, seller_order_id, currency, delta_minor)
    REFERENCES order_revisions (id, seller_order_id, currency, delta_minor),
  CONSTRAINT order_invoices_settlement FOREIGN KEY (revision_id) REFERENCES revision_settlements (revision_id)
);
CREATE TRIGGER order_invoices_append_only BEFORE UPDATE OR DELETE ON order_invoices
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- The agreement in force: one row per order, pointing at exactly one invoice version.
CREATE TABLE order_agreements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_order_id uuid NOT NULL CONSTRAINT order_agreements_one_per_order UNIQUE,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  active_invoice_version int NOT NULL,
  first_refusal_at timestamptz,
  reschedule_rule_version text,
  version int NOT NULL DEFAULT 1 CHECK (version > 0),
  actor_id uuid REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT order_agreements_maker_scope FOREIGN KEY (seller_order_id, maker_id, market_id)
    REFERENCES seller_orders (id, maker_id, market_id),
  CONSTRAINT order_agreements_customer_scope FOREIGN KEY (seller_order_id, customer_id) REFERENCES seller_orders (id, customer_id),
  CONSTRAINT order_agreements_active_invoice FOREIGN KEY (seller_order_id, active_invoice_version)
    REFERENCES order_invoices (seller_order_id, version) DEFERRABLE INITIALLY DEFERRED
);
CREATE FUNCTION assert_agreement_forward() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.active_invoice_version < OLD.active_invoice_version THEN
    RAISE EXCEPTION 'the invoice in force cannot go back';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER order_agreements_forward BEFORE UPDATE ON order_agreements
  FOR EACH ROW EXECUTE FUNCTION assert_agreement_forward();

-- Stock moved by a change to a paid order has its own kinds and keys, so the one sale and one disposition per order and item
-- (and the conflict target inventory relies on) stay exactly as they were.
ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_kind_check;
ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_kind_check CHECK (kind IN (
  'batch_add', 'correction_add', 'correction_remove', 'sale_commit', 'return_to_stock', 'waste',
  'revision_sale_commit', 'revision_return_to_stock', 'revision_waste'));
ALTER TABLE stock_movements
  ADD COLUMN revision_id uuid,
  ADD CONSTRAINT stock_movements_revision_link CHECK (
    (kind IN ('revision_sale_commit', 'revision_return_to_stock', 'revision_waste')) = (revision_id IS NOT NULL)
    AND (revision_id IS NULL OR seller_order_id IS NOT NULL)),
  ADD CONSTRAINT stock_movements_revision_order FOREIGN KEY (revision_id, seller_order_id)
    REFERENCES order_revisions (id, seller_order_id);
CREATE UNIQUE INDEX stock_movements_one_revision_sale ON stock_movements (revision_id, stock_item_id)
  WHERE kind = 'revision_sale_commit';
CREATE UNIQUE INDEX stock_movements_one_revision_disposition ON stock_movements (revision_id, stock_item_id)
  WHERE kind IN ('revision_return_to_stock', 'revision_waste');
CREATE FUNCTION assert_revision_stock_maker() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.revision_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM stock_items s JOIN order_revisions r ON r.maker_id = s.maker_id
    WHERE s.id = NEW.stock_item_id AND r.id = NEW.revision_id
  ) THEN
    RAISE EXCEPTION 'stock item belongs to another maker';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER stock_movements_revision_maker BEFORE INSERT ON stock_movements
  FOR EACH ROW EXECUTE FUNCTION assert_revision_stock_maker();
