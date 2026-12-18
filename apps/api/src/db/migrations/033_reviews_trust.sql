-- P05-01: verified reviews, scored outcomes and the Recommended badge (cards P05-13 to P05-16).
-- D5 time limits (14 days, 48 hours) are service rules and are not fixed here.

CREATE TABLE verified_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_order_id uuid NOT NULL CONSTRAINT verified_reviews_order UNIQUE REFERENCES seller_orders(id),
  customer_id uuid NOT NULL REFERENCES persons(id),
  maker_id uuid NOT NULL REFERENCES makers(id),
  market_id uuid NOT NULL REFERENCES markets(id),
  version int NOT NULL CHECK (version > 0),
  stars smallint NOT NULL CHECK (stars BETWEEN 1 AND 5),
  taste text CHECK (char_length(btrim(taste)) BETWEEN 1 AND 2000),
  packaging text CHECK (char_length(btrim(packaging)) BETWEEN 1 AND 2000),
  experience text CHECK (char_length(btrim(experience)) BETWEEN 1 AND 2000),
  state text NOT NULL CHECK (state IN ('published', 'hidden', 'removed')),
  submitted_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX verified_reviews_public ON verified_reviews (maker_id, submitted_at DESC, id) WHERE state = 'published';

-- Every version keeps its own text and state. This history is restricted; public reads use verified_reviews.
CREATE TABLE review_versions (
  review_id uuid NOT NULL REFERENCES verified_reviews(id),
  version int NOT NULL CHECK (version > 0),
  previous_version int GENERATED ALWAYS AS (NULLIF(version - 1, 0)) STORED,
  stars smallint NOT NULL CHECK (stars BETWEEN 1 AND 5),
  taste text,
  packaging text,
  experience text,
  state text NOT NULL CHECK (state IN ('published', 'hidden', 'removed')),
  actor_id uuid NOT NULL REFERENCES persons(id),
  at timestamptz NOT NULL,
  PRIMARY KEY (review_id, version),
  CONSTRAINT review_versions_chain FOREIGN KEY (review_id, previous_version) REFERENCES review_versions (review_id, version)
);
CREATE TRIGGER review_versions_append_only BEFORE UPDATE OR DELETE ON review_versions
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE FUNCTION plan05_review_purchase() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM seller_orders o JOIN makers m ON m.id = o.maker_id
    WHERE o.id = NEW.seller_order_id AND o.status = 'completed' AND o.completed_at <= NEW.submitted_at
      AND m.person_id <> NEW.customer_id) THEN
    RAISE EXCEPTION 'a review needs the purchaser of a completed order';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER verified_reviews_a_scope BEFORE INSERT ON verified_reviews
  FOR EACH ROW EXECUTE FUNCTION plan05_order_scope();
CREATE TRIGGER verified_reviews_b_purchase BEFORE INSERT ON verified_reviews
  FOR EACH ROW EXECUTE FUNCTION plan05_review_purchase();
CREATE TRIGGER verified_reviews_guard BEFORE UPDATE ON verified_reviews
  FOR EACH ROW EXECUTE FUNCTION plan05_guard_columns('{version,stars,taste,packaging,experience,state,updated_at}');
CREATE TRIGGER verified_reviews_retain BEFORE DELETE ON verified_reviews
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- The review in force is always its latest recorded version.
CREATE FUNCTION plan05_review_recorded() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  key uuid := CASE TG_TABLE_NAME WHEN 'verified_reviews' THEN to_jsonb(NEW) ->> 'id' ELSE to_jsonb(NEW) ->> 'review_id' END;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM verified_reviews r JOIN review_versions v ON v.review_id = r.id AND v.version = r.version
    WHERE r.id = key
      AND (v.stars, v.taste, v.packaging, v.experience, v.state) IS NOT DISTINCT FROM (r.stars, r.taste, r.packaging, r.experience, r.state)
      AND NOT EXISTS (SELECT 1 FROM review_versions later WHERE later.review_id = r.id AND later.version > r.version)
  ) THEN
    RAISE EXCEPTION 'review does not match its latest recorded version';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER verified_reviews_recorded AFTER INSERT OR UPDATE ON verified_reviews
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION plan05_review_recorded();
CREATE CONSTRAINT TRIGGER review_versions_recorded AFTER INSERT ON review_versions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION plan05_review_recorded();

-- A report changes nothing and may be repeated; its time starts the moderation target. Every other action names the version it produced.
CREATE TABLE moderation_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  review_id uuid NOT NULL REFERENCES verified_reviews(id),
  action text NOT NULL CHECK (action IN ('report', 'hide', 'reinstate', 'remove')),
  prior_version int NOT NULL,
  version int,
  reason_code text CHECK (btrim(reason_code) <> ''),
  note text CHECK (btrim(note) <> ''),
  actor_id uuid NOT NULL REFERENCES persons(id),
  at timestamptz NOT NULL,
  CONSTRAINT moderation_events_reason CHECK (reason_code IS NOT NULL),
  CONSTRAINT moderation_events_result CHECK ((action = 'report' AND version IS NULL) OR (action <> 'report' AND version IS NOT NULL AND version = prior_version + 1)),
  CONSTRAINT moderation_events_prior FOREIGN KEY (review_id, prior_version) REFERENCES review_versions (review_id, version),
  CONSTRAINT moderation_events_version FOREIGN KEY (review_id, version) REFERENCES review_versions (review_id, version),
  CONSTRAINT moderation_events_once UNIQUE (review_id, version)
);
CREATE INDEX moderation_events_review ON moderation_events (review_id, at);
-- A state change needs a moderation event with a matching action, and moderation never edits the stars or text. Without an
-- event, only the purchaser can add a version, and the state stays the same.
CREATE FUNCTION plan05_review_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  data jsonb := to_jsonb(NEW);
  after_row review_versions%ROWTYPE;
  before_row review_versions%ROWTYPE;
  moderation moderation_events%ROWTYPE;
BEGIN
  IF data ->> 'version' IS NULL THEN RETURN NULL; END IF; -- a report
  SELECT * INTO STRICT after_row FROM review_versions
    WHERE review_id = (data ->> 'review_id')::uuid AND version = (data ->> 'version')::int;
  IF after_row.version = 1 THEN
    IF after_row.state <> 'published' THEN RAISE EXCEPTION 'hiding a review needs a moderation event'; END IF;
    RETURN NULL;
  END IF;
  SELECT * INTO STRICT before_row FROM review_versions WHERE review_id = after_row.review_id AND version = after_row.version - 1;
  SELECT * INTO moderation FROM moderation_events WHERE review_id = after_row.review_id AND version = after_row.version;
  IF FOUND THEN
    IF after_row.state <> (CASE moderation.action WHEN 'hide' THEN 'hidden' WHEN 'remove' THEN 'removed' ELSE 'published' END)
      OR after_row.actor_id <> moderation.actor_id
      OR (after_row.stars, after_row.taste, after_row.packaging, after_row.experience)
        IS DISTINCT FROM (before_row.stars, before_row.taste, before_row.packaging, before_row.experience) THEN
      RAISE EXCEPTION 'review version does not match its moderation event';
    END IF;
  ELSIF after_row.state <> before_row.state
    OR NOT EXISTS (SELECT 1 FROM verified_reviews r WHERE r.id = after_row.review_id AND r.customer_id = after_row.actor_id) THEN
    RAISE EXCEPTION 'review version needs a moderation event';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER review_versions_change AFTER INSERT ON review_versions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION plan05_review_change();
CREATE CONSTRAINT TRIGGER moderation_events_change AFTER INSERT ON moderation_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION plan05_review_change();
CREATE TRIGGER moderation_events_append_only BEFORE UPDATE OR DELETE ON moderation_events
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- D5: the highest version is the order's one effective outcome. An appeal appends and keeps the measurement date, so it
-- cannot move an old outcome back into the rolling window.
CREATE TABLE fulfillment_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_order_id uuid NOT NULL REFERENCES seller_orders(id),
  version int NOT NULL CHECK (version > 0),
  previous_version int GENERATED ALWAYS AS (NULLIF(version - 1, 0)) STORED,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  currency char(3) NOT NULL,
  producer text NOT NULL CHECK (btrim(producer) <> ''),
  producer_event_id text NOT NULL CHECK (btrim(producer_event_id) <> ''),
  evidence_refs text[] NOT NULL DEFAULT '{}',
  window_starts_at timestamptz,
  window_ends_at timestamptz,
  clock_basis text NOT NULL CHECK (btrim(clock_basis) <> ''),
  responsibility text NOT NULL CHECK (responsibility IN ('none', 'maker', 'customer', 'mixed', 'unresolved')),
  outcome text NOT NULL CHECK (outcome IN ('complete', 'agreed_replacement', 'one_missing_item', 'multiple_missing_items',
    'late_usable', 'maker_failure', 'verified_no_show', 'customer_canceled', 'pending_review')),
  eligible boolean NOT NULL,
  point_units int CHECK (point_units IN (0, 5000, 7500, 10000)),
  rule_version text NOT NULL CHECK (btrim(rule_version) <> ''),
  measured_at timestamptz NOT NULL,
  decided_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL,
  CONSTRAINT fulfillment_decisions_source UNIQUE (producer, producer_event_id),
  CONSTRAINT fulfillment_decisions_version UNIQUE (seller_order_id, version),
  CONSTRAINT fulfillment_decisions_measured UNIQUE (seller_order_id, version, measured_at),
  CONSTRAINT fulfillment_decisions_chain FOREIGN KEY (seller_order_id, previous_version, measured_at)
    REFERENCES fulfillment_decisions (seller_order_id, version, measured_at),
  CONSTRAINT fulfillment_decisions_window CHECK ((window_starts_at IS NULL) = (window_ends_at IS NULL) AND (window_ends_at IS NULL OR window_ends_at > window_starts_at)),
  CONSTRAINT fulfillment_decisions_scored CHECK (eligible = (point_units IS NOT NULL)),
  CONSTRAINT fulfillment_decisions_attributed CHECK (NOT eligible OR (responsibility IN ('none', 'maker')
    AND outcome NOT IN ('verified_no_show', 'customer_canceled', 'pending_review')))
);
CREATE INDEX fulfillment_decisions_maker_time ON fulfillment_decisions (maker_id, market_id, measured_at);
CREATE TRIGGER fulfillment_decisions_scope BEFORE INSERT ON fulfillment_decisions
  FOR EACH ROW EXECUTE FUNCTION plan05_order_scope();
CREATE TRIGGER fulfillment_decisions_append_only BEFORE UPDATE OR DELETE ON fulfillment_decisions
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE trust_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version int NOT NULL UNIQUE CHECK (version > 0),
  previous_version int GENERATED ALWAYS AS (NULLIF(version - 1, 0)) STORED REFERENCES trust_policies (version),
  min_orders int NOT NULL CHECK (min_orders > 0),
  min_reviews int NOT NULL CHECK (min_reviews > 0),
  min_success_bps int NOT NULL CHECK (min_success_bps BETWEEN 0 AND 10000),
  min_rating_tenths int NOT NULL CHECK (min_rating_tenths BETWEEN 10 AND 50),
  window_days int NOT NULL CHECK (window_days > 0),
  valid_from timestamptz NOT NULL UNIQUE,
  author_id uuid NOT NULL REFERENCES persons(id),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  created_at timestamptz NOT NULL
);
CREATE TRIGGER trust_policies_append_only BEFORE UPDATE OR DELETE ON trust_policies
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Sums and counts, never a rounded score. Zero eligible orders means no history, not 0%.
CREATE TABLE trust_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  maker_id uuid NOT NULL REFERENCES makers(id),
  market_id uuid NOT NULL REFERENCES markets(id),
  policy_id uuid NOT NULL REFERENCES trust_policies(id),
  input_version int NOT NULL CHECK (input_version > 0),
  window_starts_at timestamptz NOT NULL,
  as_of timestamptz NOT NULL,
  eligible_orders int NOT NULL CHECK (eligible_orders >= 0),
  point_units bigint NOT NULL,
  verified_reviews int NOT NULL CHECK (verified_reviews >= 0),
  star_sum int NOT NULL,
  restricted boolean NOT NULL,
  restriction_ref text CHECK (btrim(restriction_ref) <> ''), -- the governance or store-state record relied on
  recommended boolean NOT NULL,
  reasons text[] NOT NULL,
  computed_at timestamptz NOT NULL,
  next_expiry_at timestamptz,
  CONSTRAINT trust_snapshots_once UNIQUE (maker_id, market_id, policy_id, as_of, input_version),
  CONSTRAINT trust_snapshots_window CHECK (window_starts_at < as_of AND (next_expiry_at IS NULL OR next_expiry_at > as_of)),
  CONSTRAINT trust_snapshots_restriction CHECK (restricted = (restriction_ref IS NOT NULL)),
  CONSTRAINT trust_snapshots_points CHECK (point_units BETWEEN 0 AND eligible_orders::bigint * 10000),
  CONSTRAINT trust_snapshots_stars CHECK (star_sum BETWEEN verified_reviews AND verified_reviews::bigint * 5),
  -- No badge while restricted, and a reason whenever there is no badge.
  CONSTRAINT trust_snapshots_badge CHECK (recommended = (cardinality(reasons) = 0) AND NOT (recommended AND restricted))
);
CREATE INDEX trust_snapshots_expiry ON trust_snapshots (next_expiry_at) WHERE next_expiry_at IS NOT NULL;
CREATE FUNCTION plan05_badge_policy() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM trust_policies p WHERE p.id = NEW.policy_id AND NEW.as_of >= p.valid_from
    AND NEW.window_starts_at = NEW.as_of - p.window_days * INTERVAL '24 hours') THEN
    RAISE EXCEPTION 'trust snapshot is outside its policy window';
  END IF;
  -- Exact integer products, so 4.79 never rounds up to 4.8.
  IF NEW.recommended AND NOT EXISTS (SELECT 1 FROM trust_policies p WHERE p.id = NEW.policy_id
    AND NEW.eligible_orders >= p.min_orders AND NEW.verified_reviews >= p.min_reviews
    AND NEW.point_units >= p.min_success_bps::bigint * NEW.eligible_orders
    AND NEW.star_sum::bigint * 10 >= p.min_rating_tenths::bigint * NEW.verified_reviews) THEN
    RAISE EXCEPTION 'badge does not meet its policy';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER trust_snapshots_policy AFTER INSERT ON trust_snapshots
  FOR EACH ROW EXECUTE FUNCTION plan05_badge_policy();
CREATE TRIGGER trust_snapshots_append_only BEFORE UPDATE OR DELETE ON trust_snapshots
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
