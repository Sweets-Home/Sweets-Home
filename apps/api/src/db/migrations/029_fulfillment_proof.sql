-- P03-01: coverage, delivery terms, departures, replacement windows, cancellation decisions, proof and attempts
-- (cards P03-09 to P03-14). Location is optional on every evidence record. Records carrying location or media refuse
-- edits but allow deletion, so a later retention rule can purge them.
ALTER TABLE support_cases ADD CONSTRAINT support_cases_order_scope UNIQUE (id, seller_order_id);
ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_order_scope UNIQUE (id, seller_order_id);

-- P03-13 completes an authorized door photo through the existing single completion record.
ALTER TABLE handoffs DROP CONSTRAINT handoffs_method_check;
ALTER TABLE handoffs ADD CONSTRAINT handoffs_method_check CHECK (method IN ('code', 'dual_confirmation', 'support_review', 'door_photo'));

-- Versions of a maker's coverage on top of the existing ZIP policy. The dispatch point is private.
CREATE TABLE delivery_zones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  revision int NOT NULL CHECK (revision > 0),
  dispatch_latitude double precision CHECK (dispatch_latitude BETWEEN -90 AND 90),
  dispatch_longitude double precision CHECK (dispatch_longitude BETWEEN -180 AND 180),
  diameter numeric CHECK (diameter > 0 AND diameter < 100000), -- the upper bound also refuses NaN
  diameter_unit text CHECK (diameter_unit IN ('mi', 'km')),
  boundary_policy text NOT NULL CHECK (btrim(boundary_policy) <> ''),
  superseded_at timestamptz,
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT delivery_zones_point CHECK ((dispatch_latitude IS NULL) = (dispatch_longitude IS NULL)),
  CONSTRAINT delivery_zones_circle_unit CHECK ((diameter IS NULL) = (diameter_unit IS NULL)),
  CONSTRAINT delivery_zones_circle_needs_point CHECK (diameter IS NULL OR dispatch_latitude IS NOT NULL),
  CONSTRAINT delivery_zones_revision UNIQUE (maker_id, revision),
  CONSTRAINT delivery_zones_zip_policy FOREIGN KEY (maker_id) REFERENCES maker_delivery_settings (maker_id),
  CONSTRAINT delivery_zones_maker_scope FOREIGN KEY (maker_id, market_id) REFERENCES makers (id, market_id)
);
CREATE UNIQUE INDEX delivery_zones_one_current ON delivery_zones (maker_id) WHERE superseded_at IS NULL;
CREATE TRIGGER delivery_zones_identity BEFORE UPDATE ON delivery_zones
  FOR EACH ROW EXECUTE FUNCTION plan03_guard_columns('{}', '{superseded_at}');
CREATE TRIGGER delivery_zones_retain BEFORE DELETE ON delivery_zones FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE delivery_terms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_order_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  version int NOT NULL CHECK (version > 0),
  zone_revision int,
  address jsonb NOT NULL CHECK (jsonb_typeof(address) = 'object'),
  address_digest text NOT NULL CHECK (address_digest ~ '^[0-9a-f]{64}$'),
  road_seconds int CHECK (road_seconds >= 0), -- NULL when routing inputs are missing
  road_meters int CHECK (road_meters >= 0),
  handling_category text,
  currency char(3) NOT NULL,
  fee_minor int NOT NULL CHECK (fee_minor >= 0),
  eta_starts_at timestamptz NOT NULL,
  eta_ends_at timestamptz NOT NULL,
  policy_version text NOT NULL CHECK (btrim(policy_version) <> ''),
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT delivery_terms_eta_range CHECK (eta_ends_at > eta_starts_at),
  CONSTRAINT delivery_terms_number UNIQUE (seller_order_id, version),
  CONSTRAINT delivery_terms_maker_scope FOREIGN KEY (seller_order_id, maker_id, market_id)
    REFERENCES seller_orders (id, maker_id, market_id),
  CONSTRAINT delivery_terms_customer_scope FOREIGN KEY (seller_order_id, customer_id) REFERENCES seller_orders (id, customer_id),
  CONSTRAINT delivery_terms_order_currency FOREIGN KEY (seller_order_id, currency) REFERENCES seller_orders (id, currency),
  CONSTRAINT delivery_terms_zone FOREIGN KEY (maker_id, zone_revision) REFERENCES delivery_zones (maker_id, revision)
);
CREATE TRIGGER delivery_terms_append_only BEFORE UPDATE OR DELETE ON delivery_terms
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- History per attempt. seller_orders.dispatched_at stays the authoritative first departure.
CREATE TABLE delivery_departures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_order_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  attempt int NOT NULL CHECK (attempt > 0),
  departed_at timestamptz NOT NULL,
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT delivery_departures_attempt UNIQUE (seller_order_id, attempt),
  CONSTRAINT delivery_departures_order_key UNIQUE (id, seller_order_id),
  CONSTRAINT delivery_departures_market_key UNIQUE (id, market_id),
  CONSTRAINT delivery_departures_maker_scope FOREIGN KEY (seller_order_id, maker_id, market_id)
    REFERENCES seller_orders (id, maker_id, market_id)
);
CREATE TRIGGER delivery_departures_party BEFORE INSERT ON delivery_departures
  FOR EACH ROW EXECUTE FUNCTION plan03_require_party('maker');
CREATE TRIGGER delivery_departures_append_only BEFORE UPDATE OR DELETE ON delivery_departures
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Any number of location captures for a departure, including one recorded as missing.
CREATE TABLE departure_locations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  departure_id uuid NOT NULL,
  seller_order_id uuid NOT NULL,
  market_id uuid NOT NULL,
  captured_at timestamptz NOT NULL,
  latitude double precision CHECK (latitude BETWEEN -90 AND 90),
  longitude double precision CHECK (longitude BETWEEN -180 AND 180),
  accuracy_meters double precision CHECK (accuracy_meters >= 0),
  missing_reason text CHECK (btrim(missing_reason) <> ''),
  actor_id uuid REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT departure_locations_point CHECK ((latitude IS NULL) = (longitude IS NULL)),
  CONSTRAINT departure_locations_capture UNIQUE (departure_id, captured_at),
  CONSTRAINT departure_locations_departure FOREIGN KEY (departure_id, seller_order_id)
    REFERENCES delivery_departures (id, seller_order_id),
  CONSTRAINT departure_locations_market FOREIGN KEY (departure_id, market_id) REFERENCES delivery_departures (id, market_id)
);
CREATE TRIGGER departure_locations_no_edit BEFORE UPDATE ON departure_locations
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE window_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_order_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  sequence int NOT NULL CHECK (sequence > 0),
  old_starts_at timestamptz NOT NULL,
  old_ends_at timestamptz NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  slot_id uuid,
  expires_at timestamptz NOT NULL,
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT window_proposals_old_range CHECK (old_ends_at > old_starts_at),
  CONSTRAINT window_proposals_time_range CHECK (ends_at > starts_at),
  CONSTRAINT window_proposals_expiry CHECK (expires_at > created_at),
  CONSTRAINT window_proposals_sequence UNIQUE (seller_order_id, sequence),
  CONSTRAINT window_proposals_order_key UNIQUE (id, seller_order_id),
  CONSTRAINT window_proposals_market_key UNIQUE (id, market_id),
  CONSTRAINT window_proposals_maker_scope FOREIGN KEY (seller_order_id, maker_id, market_id)
    REFERENCES seller_orders (id, maker_id, market_id),
  CONSTRAINT window_proposals_slot_scope FOREIGN KEY (slot_id, maker_id) REFERENCES capacity_slots (id, maker_id)
);
CREATE INDEX window_proposals_due ON window_proposals (expires_at);
CREATE TRIGGER window_proposals_party BEFORE INSERT ON window_proposals
  FOR EACH ROW EXECUTE FUNCTION plan03_require_party('maker');
CREATE TRIGGER window_proposals_append_only BEFORE UPDATE OR DELETE ON window_proposals
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE window_responses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  proposal_id uuid NOT NULL CONSTRAINT window_responses_one_per_proposal UNIQUE,
  seller_order_id uuid NOT NULL,
  market_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('accept', 'reject')),
  decided_at timestamptz NOT NULL,
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT window_responses_buyer_acts CHECK (actor_id = customer_id),
  CONSTRAINT window_responses_order_key UNIQUE (id, seller_order_id),
  CONSTRAINT window_responses_proposal FOREIGN KEY (proposal_id, seller_order_id) REFERENCES window_proposals (id, seller_order_id),
  CONSTRAINT window_responses_market FOREIGN KEY (proposal_id, market_id) REFERENCES window_proposals (id, market_id),
  CONSTRAINT window_responses_customer_scope FOREIGN KEY (seller_order_id, customer_id) REFERENCES seller_orders (id, customer_id)
);
CREATE TRIGGER window_responses_append_only BEFORE UPDATE OR DELETE ON window_responses
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- The window in force (NULL means the original terms). The first refusal and the rule that governs it never change.
ALTER TABLE order_agreements
  ADD COLUMN current_window_id uuid,
  ADD CONSTRAINT order_agreements_current_window FOREIGN KEY (current_window_id, seller_order_id)
    REFERENCES window_proposals (id, seller_order_id);
CREATE TRIGGER order_agreements_identity BEFORE UPDATE ON order_agreements FOR EACH ROW EXECUTE FUNCTION
  plan03_guard_columns('{active_invoice_version,current_window_id,version,updated_at}', '{first_refusal_at,reschedule_rule_version}');
CREATE TRIGGER order_agreements_retain BEFORE DELETE ON order_agreements FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE cancel_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_order_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  trigger_event_id uuid NOT NULL,
  trigger_kind text NOT NULL CHECK (btrim(trigger_kind) <> ''),
  invoice_id uuid,
  departure_id uuid,
  refusal_response_id uuid,
  support_case_id uuid,
  decided_at timestamptz NOT NULL,
  policy_version text NOT NULL CHECK (btrim(policy_version) <> ''),
  currency char(3) NOT NULL,
  product_minor int NOT NULL CHECK (product_minor >= 0),
  service_fee_minor int NOT NULL CHECK (service_fee_minor >= 0),
  delivery_minor int NOT NULL CHECK (delivery_minor >= 0),
  tax_minor int NOT NULL CHECK (tax_minor >= 0),
  refund_total_minor int NOT NULL,
  journal_id uuid,
  actor_id uuid REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT cancel_decisions_total
    CHECK (refund_total_minor = product_minor::bigint + service_fee_minor + delivery_minor + tax_minor),
  CONSTRAINT cancel_decisions_trigger UNIQUE (seller_order_id, trigger_event_id),
  CONSTRAINT cancel_decisions_link_key UNIQUE (id, seller_order_id, market_id, currency),
  CONSTRAINT cancel_decisions_maker_scope FOREIGN KEY (seller_order_id, maker_id, market_id)
    REFERENCES seller_orders (id, maker_id, market_id),
  CONSTRAINT cancel_decisions_customer_scope FOREIGN KEY (seller_order_id, customer_id) REFERENCES seller_orders (id, customer_id),
  CONSTRAINT cancel_decisions_order_currency FOREIGN KEY (seller_order_id, currency) REFERENCES seller_orders (id, currency),
  CONSTRAINT cancel_decisions_invoice FOREIGN KEY (invoice_id, seller_order_id) REFERENCES order_invoices (id, seller_order_id),
  CONSTRAINT cancel_decisions_departure FOREIGN KEY (departure_id, seller_order_id)
    REFERENCES delivery_departures (id, seller_order_id),
  CONSTRAINT cancel_decisions_refusal FOREIGN KEY (refusal_response_id, seller_order_id)
    REFERENCES window_responses (id, seller_order_id),
  CONSTRAINT cancel_decisions_case FOREIGN KEY (support_case_id, seller_order_id) REFERENCES support_cases (id, seller_order_id),
  CONSTRAINT cancel_decisions_journal FOREIGN KEY (journal_id, seller_order_id, currency)
    REFERENCES journals (id, seller_order_id, currency)
);
CREATE TRIGGER cancel_decisions_append_only BEFORE UPDATE OR DELETE ON cancel_decisions
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE cancel_decision_refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  decision_id uuid NOT NULL,
  seller_order_id uuid NOT NULL,
  market_id uuid NOT NULL,
  currency char(3) NOT NULL,
  refund_reservation_id uuid NOT NULL CONSTRAINT cancel_decision_refunds_reservation UNIQUE,
  actor_id uuid REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT cancel_decision_refunds_decision FOREIGN KEY (decision_id, seller_order_id, market_id, currency)
    REFERENCES cancel_decisions (id, seller_order_id, market_id, currency),
  CONSTRAINT cancel_decision_refunds_reservation_scope FOREIGN KEY (refund_reservation_id, seller_order_id, currency)
    REFERENCES refund_reservations (id, seller_order_id, currency)
);
CREATE TRIGGER cancel_decision_refunds_append_only BEFORE UPDATE OR DELETE ON cancel_decision_refunds
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE door_permissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_order_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  destination_version int NOT NULL CHECK (destination_version > 0),
  granted_at timestamptz NOT NULL,
  revoked_at timestamptz,
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT door_permissions_buyer_acts CHECK (actor_id = customer_id),
  CONSTRAINT door_permissions_revocation CHECK (revoked_at >= granted_at),
  CONSTRAINT door_permissions_order_key UNIQUE (id, seller_order_id),
  CONSTRAINT door_permissions_maker_scope FOREIGN KEY (seller_order_id, maker_id, market_id)
    REFERENCES seller_orders (id, maker_id, market_id),
  CONSTRAINT door_permissions_customer_scope FOREIGN KEY (seller_order_id, customer_id) REFERENCES seller_orders (id, customer_id)
);
CREATE UNIQUE INDEX door_permissions_one_live ON door_permissions (seller_order_id) WHERE revoked_at IS NULL;
CREATE TRIGGER door_permissions_identity BEFORE UPDATE ON door_permissions
  FOR EACH ROW EXECUTE FUNCTION plan03_guard_columns('{}', '{revoked_at}');
CREATE TRIGGER door_permissions_retain BEFORE DELETE ON door_permissions FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- One row per handoff try. A departure or permission serves one attempt only.
CREATE TABLE handoff_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_order_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  sequence int NOT NULL CHECK (sequence > 0),
  window_proposal_id uuid, -- the agreed window version; NULL means the original terms
  agreed_starts_at timestamptz,
  agreed_ends_at timestamptz,
  departure_id uuid CONSTRAINT handoff_attempts_departure_once UNIQUE,
  door_permission_id uuid CONSTRAINT handoff_attempts_permission_once UNIQUE,
  arrived_at timestamptz,
  notified_at timestamptz,
  contacted_at timestamptz,
  site_verified boolean,
  site_note text,
  reason text,
  eligible_at timestamptz,
  result text CHECK (result IN ('completed', 'failed', 'refused', 'no_show')),
  resolved_at timestamptz,
  support_case_id uuid,
  stock_movement_id uuid,
  disposition text,
  actor_id uuid REFERENCES persons(id), -- NULL when created at confirmation by the worker
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CHECK ((result IS NULL) = (resolved_at IS NULL)),
  CONSTRAINT handoff_attempts_window_range CHECK (agreed_ends_at > agreed_starts_at),
  CONSTRAINT handoff_attempts_sequence UNIQUE (seller_order_id, sequence),
  CONSTRAINT handoff_attempts_order_key UNIQUE (id, seller_order_id),
  CONSTRAINT handoff_attempts_market_key UNIQUE (id, market_id),
  CONSTRAINT handoff_attempts_maker_scope FOREIGN KEY (seller_order_id, maker_id, market_id)
    REFERENCES seller_orders (id, maker_id, market_id),
  CONSTRAINT handoff_attempts_window FOREIGN KEY (window_proposal_id, seller_order_id)
    REFERENCES window_proposals (id, seller_order_id),
  CONSTRAINT handoff_attempts_departure FOREIGN KEY (departure_id, seller_order_id)
    REFERENCES delivery_departures (id, seller_order_id),
  CONSTRAINT handoff_attempts_permission FOREIGN KEY (door_permission_id, seller_order_id)
    REFERENCES door_permissions (id, seller_order_id),
  CONSTRAINT handoff_attempts_case FOREIGN KEY (support_case_id, seller_order_id) REFERENCES support_cases (id, seller_order_id),
  CONSTRAINT handoff_attempts_stock_movement FOREIGN KEY (stock_movement_id, seller_order_id)
    REFERENCES stock_movements (id, seller_order_id)
);
CREATE INDEX handoff_attempts_due ON handoff_attempts (eligible_at) WHERE result IS NULL;
CREATE TRIGGER handoff_attempts_identity BEFORE UPDATE ON handoff_attempts FOR EACH ROW EXECUTE FUNCTION plan03_guard_columns(
  '{window_proposal_id,agreed_starts_at,agreed_ends_at,door_permission_id,site_verified,site_note,reason,eligible_at,disposition,updated_at}',
  '{departure_id,arrived_at,notified_at,contacted_at,result,resolved_at,support_case_id,stock_movement_id}');
CREATE TRIGGER handoff_attempts_retain BEFORE DELETE ON handoff_attempts FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE handoff_proofs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id uuid NOT NULL,
  seller_order_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  media_id uuid NOT NULL,
  purpose text NOT NULL CHECK (btrim(purpose) <> ''),
  media_ref text NOT NULL CHECK (btrim(media_ref) <> ''), -- private, scoped reference; never a public URL
  latitude double precision CHECK (latitude BETWEEN -90 AND 90),
  longitude double precision CHECK (longitude BETWEEN -180 AND 180),
  accuracy_meters double precision CHECK (accuracy_meters >= 0),
  actor_id uuid NOT NULL REFERENCES persons(id), -- uploader
  created_at timestamptz NOT NULL,
  CONSTRAINT handoff_proofs_point CHECK ((latitude IS NULL) = (longitude IS NULL)),
  CONSTRAINT handoff_proofs_media UNIQUE (seller_order_id, attempt_id, media_id),
  CONSTRAINT handoff_proofs_media_one_attempt EXCLUDE USING gist (media_id WITH =, attempt_id WITH <>),
  CONSTRAINT handoff_proofs_attempt_scope FOREIGN KEY (attempt_id, seller_order_id) REFERENCES handoff_attempts (id, seller_order_id),
  CONSTRAINT handoff_proofs_maker_scope FOREIGN KEY (seller_order_id, maker_id, market_id)
    REFERENCES seller_orders (id, maker_id, market_id)
);
CREATE TRIGGER handoff_proofs_no_edit BEFORE UPDATE ON handoff_proofs FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE attempt_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id uuid NOT NULL,
  seller_order_id uuid NOT NULL,
  market_id uuid NOT NULL,
  kind text NOT NULL CHECK (btrim(kind) <> ''),
  evidence_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL,
  details jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(details) = 'object'),
  actor_id uuid REFERENCES persons(id), -- NULL for a timer
  created_at timestamptz NOT NULL,
  CONSTRAINT attempt_events_evidence UNIQUE (attempt_id, evidence_id),
  CONSTRAINT attempt_events_attempt FOREIGN KEY (attempt_id, seller_order_id) REFERENCES handoff_attempts (id, seller_order_id),
  CONSTRAINT attempt_events_market FOREIGN KEY (attempt_id, market_id) REFERENCES handoff_attempts (id, market_id)
);
CREATE TRIGGER attempt_events_append_only BEFORE UPDATE OR DELETE ON attempt_events
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- The fee and window both parties vote on before another attempt.
CREATE TABLE redelivery_terms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id uuid NOT NULL,
  seller_order_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  version int NOT NULL CHECK (version > 0),
  currency char(3) NOT NULL,
  fee_minor int NOT NULL CHECK (fee_minor >= 0),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  slot_id uuid,
  revision_id uuid, -- the amendment that collects a new fee
  terms_digest text NOT NULL CHECK (terms_digest ~ '^[0-9a-f]{64}$'),
  policy_version text NOT NULL CHECK (btrim(policy_version) <> ''),
  expires_at timestamptz,
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT redelivery_terms_time_range CHECK (ends_at > starts_at),
  CONSTRAINT redelivery_terms_number UNIQUE (attempt_id, version),
  CONSTRAINT redelivery_terms_attempt FOREIGN KEY (attempt_id, seller_order_id) REFERENCES handoff_attempts (id, seller_order_id),
  CONSTRAINT redelivery_terms_maker_scope FOREIGN KEY (seller_order_id, maker_id, market_id)
    REFERENCES seller_orders (id, maker_id, market_id),
  CONSTRAINT redelivery_terms_order_currency FOREIGN KEY (seller_order_id, currency) REFERENCES seller_orders (id, currency),
  CONSTRAINT redelivery_terms_slot_scope FOREIGN KEY (slot_id, maker_id) REFERENCES capacity_slots (id, maker_id),
  CONSTRAINT redelivery_terms_revision FOREIGN KEY (revision_id, seller_order_id) REFERENCES order_revisions (id, seller_order_id)
);
CREATE TRIGGER redelivery_terms_append_only BEFORE UPDATE OR DELETE ON redelivery_terms
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE redelivery_votes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id uuid NOT NULL,
  seller_order_id uuid NOT NULL,
  market_id uuid NOT NULL,
  terms_version int NOT NULL,
  party text NOT NULL CHECK (party IN ('customer', 'maker')),
  decision text NOT NULL CHECK (decision IN ('approve', 'reject')),
  decided_at timestamptz NOT NULL,
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT redelivery_votes_one_per_party UNIQUE (attempt_id, terms_version, party),
  CONSTRAINT redelivery_votes_terms FOREIGN KEY (attempt_id, terms_version) REFERENCES redelivery_terms (attempt_id, version),
  CONSTRAINT redelivery_votes_attempt FOREIGN KEY (attempt_id, seller_order_id) REFERENCES handoff_attempts (id, seller_order_id),
  CONSTRAINT redelivery_votes_market FOREIGN KEY (attempt_id, market_id) REFERENCES handoff_attempts (id, market_id)
);
CREATE TRIGGER redelivery_votes_party BEFORE INSERT ON redelivery_votes
  FOR EACH ROW EXECUTE FUNCTION plan03_require_party('row');
CREATE TRIGGER redelivery_votes_append_only BEFORE UPDATE OR DELETE ON redelivery_votes
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
