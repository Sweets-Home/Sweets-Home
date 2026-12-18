-- P05-01: qualification, weekly benefits and commission corrections (cards P05-06 to P05-12).
-- These tables move no money. Corrections point at journals and adjustments written by the existing ledger.
-- An order without a commission_snapshots row predates Plan 05: read its stored commission and treat its source as unknown.

CREATE TABLE qualification_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  producer text NOT NULL CHECK (btrim(producer) <> ''),
  producer_event_id text NOT NULL CHECK (btrim(producer_event_id) <> ''),
  payload_digest text NOT NULL CHECK (payload_digest ~ '^[0-9a-f]{64}$'), -- a replay with another payload is a conflict
  source_revision int NOT NULL CHECK (source_revision > 0),
  seller_order_id uuid NOT NULL REFERENCES seller_orders(id),
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  currency char(3) NOT NULL,
  counts boolean NOT NULL,
  retained_product_minor int NOT NULL CHECK (retained_product_minor >= 0),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  completed_at timestamptz,
  occurred_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL,
  CONSTRAINT qualification_events_source UNIQUE (producer, producer_event_id),
  CONSTRAINT qualification_events_verdict UNIQUE (id, seller_order_id, counts),
  CONSTRAINT qualification_events_completion UNIQUE (id, seller_order_id, counts, completed_at),
  CONSTRAINT qualification_events_countable CHECK (NOT counts OR (completed_at IS NOT NULL AND retained_product_minor > 0))
);
CREATE INDEX qualification_events_order ON qualification_events (seller_order_id, occurred_at, id);
CREATE INDEX qualification_events_maker_time ON qualification_events (maker_id, completed_at) WHERE counts;
CREATE TRIGGER qualification_events_scope BEFORE INSERT ON qualification_events
  FOR EACH ROW EXECUTE FUNCTION plan05_order_scope();
CREATE TRIGGER qualification_events_append_only BEFORE UPDATE OR DELETE ON qualification_events
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- A rebuildable projection. It cannot disagree with the event it names.
CREATE TABLE qualification_current (
  seller_order_id uuid PRIMARY KEY REFERENCES seller_orders(id),
  event_id uuid NOT NULL,
  counts boolean NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT qualification_current_event FOREIGN KEY (event_id, seller_order_id, counts)
    REFERENCES qualification_events (id, seller_order_id, counts)
);

-- D2: the first paid, completed order with the acquiring maker. The highest version is in force. The order may belong to any
-- account of the pair, so the original anniversary survives a merge.
CREATE TABLE acquisition_milestones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  acquisition_id uuid NOT NULL,
  version int NOT NULL CHECK (version > 0),
  previous_version int GENERATED ALWAYS AS (NULLIF(version - 1, 0)) STORED,
  acquisition_version int NOT NULL,
  customer_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  seller_order_id uuid NOT NULL REFERENCES seller_orders(id),
  qualification_event_id uuid NOT NULL,
  qualified boolean NOT NULL DEFAULT true CHECK (qualified),
  anchor_at timestamptz NOT NULL,
  timezone text NOT NULL CHECK (btrim(timezone) <> ''),
  anniversary_at timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN ('effective', 'disputed', 'voided')),
  decision_ref text CHECK (btrim(decision_ref) <> ''),
  recorded_at timestamptz NOT NULL,
  CONSTRAINT acquisition_milestones_version UNIQUE (acquisition_id, version),
  CONSTRAINT acquisition_milestones_chain FOREIGN KEY (acquisition_id, previous_version)
    REFERENCES acquisition_milestones (acquisition_id, version),
  CONSTRAINT acquisition_milestones_customer FOREIGN KEY (acquisition_id, customer_id)
    REFERENCES acquisition_accounts (acquisition_id, customer_id),
  CONSTRAINT acquisition_milestones_maker FOREIGN KEY (acquisition_id, acquisition_version, maker_id)
    REFERENCES acquisition_events (acquisition_id, version, maker_id),
  CONSTRAINT acquisition_milestones_event FOREIGN KEY (qualification_event_id, seller_order_id, qualified, anchor_at)
    REFERENCES qualification_events (id, seller_order_id, counts, completed_at),
  CONSTRAINT acquisition_milestones_scope UNIQUE (id, acquisition_id),
  CONSTRAINT acquisition_milestones_year CHECK ( -- one local calendar year; February 29 becomes February 28
    anniversary_at = ((anchor_at AT TIME ZONE timezone) + INTERVAL '1 year') AT TIME ZONE timezone),
  CONSTRAINT acquisition_milestones_decided CHECK (state = 'effective' OR decision_ref IS NOT NULL)
);
CREATE INDEX acquisition_milestones_order ON acquisition_milestones (seller_order_id);
CREATE TRIGGER acquisition_milestones_order_scope BEFORE INSERT ON acquisition_milestones
  FOR EACH ROW EXECUTE FUNCTION plan05_order_scope();
CREATE TRIGGER acquisition_milestones_append_only BEFORE UPDATE OR DELETE ON acquisition_milestones
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- The split bound at confirmation. A later benefit never rewrites it.
CREATE TABLE commission_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_order_id uuid NOT NULL CONSTRAINT commission_snapshots_order UNIQUE REFERENCES seller_orders(id),
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  currency char(3) NOT NULL,
  source text NOT NULL CHECK (source IN ('marketplace', 'acquired')),
  acquisition_id uuid,
  acquisition_version int,
  milestone_id uuid,
  plan text CHECK (plan IN ('basic', 'premium')),
  entitlement_id uuid,
  policy_id uuid REFERENCES tier_policies(id),
  rate_schedule_version text NOT NULL CHECK (btrim(rate_schedule_version) <> ''),
  applied_bps int NOT NULL CHECK (applied_bps BETWEEN 0 AND 10000),
  basis_minor int NOT NULL CHECK (basis_minor >= 0),
  commission_minor int NOT NULL,
  delivery_minor int NOT NULL CHECK (delivery_minor >= 0),
  maker_payable_minor int NOT NULL,
  estimate_bps int NOT NULL CHECK (estimate_bps BETWEEN 0 AND 10000), -- shown before confirmation, kept for explanation
  estimate_commission_minor int NOT NULL CHECK (estimate_commission_minor >= 0),
  decided_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL,
  CONSTRAINT commission_snapshots_split CHECK (commission_minor BETWEEN 0 AND basis_minor
    AND maker_payable_minor = basis_minor - commission_minor + delivery_minor),
  CONSTRAINT commission_snapshots_source CHECK (
    (source = 'acquired' AND num_nonnulls(acquisition_id, acquisition_version) = 2)
    OR (source = 'marketplace' AND num_nonnulls(acquisition_id, acquisition_version, milestone_id) = 0)),
  CONSTRAINT commission_snapshots_plan CHECK ((plan IS NULL) = (entitlement_id IS NULL)),
  CONSTRAINT commission_snapshots_pair FOREIGN KEY (acquisition_id, acquisition_version, maker_id)
    REFERENCES acquisition_events (acquisition_id, version, maker_id),
  CONSTRAINT commission_snapshots_account FOREIGN KEY (acquisition_id, customer_id)
    REFERENCES acquisition_accounts (acquisition_id, customer_id),
  CONSTRAINT commission_snapshots_milestone FOREIGN KEY (milestone_id, acquisition_id)
    REFERENCES acquisition_milestones (id, acquisition_id),
  CONSTRAINT commission_snapshots_entitlement FOREIGN KEY (entitlement_id, maker_id, plan)
    REFERENCES entitlement_facts (id, maker_id, plan),
  CONSTRAINT commission_snapshots_rate UNIQUE (id, seller_order_id, source, applied_bps)
);
CREATE INDEX commission_snapshots_maker_time ON commission_snapshots (maker_id, decided_at);
CREATE TRIGGER commission_snapshots_scope BEFORE INSERT ON commission_snapshots
  FOR EACH ROW EXECUTE FUNCTION plan05_order_scope();
CREATE FUNCTION plan05_snapshot_current_pair() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM acquisition_events e WHERE e.acquisition_id = NEW.acquisition_id
    AND e.version > NEW.acquisition_version AND e.at <= NEW.decided_at) THEN
    RAISE EXCEPTION 'commission snapshot uses a superseded acquisition';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER commission_snapshots_current_pair BEFORE INSERT ON commission_snapshots
  FOR EACH ROW WHEN (NEW.source = 'acquired') EXECUTE FUNCTION plan05_snapshot_current_pair();
CREATE TRIGGER commission_snapshots_append_only BEFORE UPDATE OR DELETE ON commission_snapshots
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE commission_snapshot_lines (
  snapshot_id uuid NOT NULL REFERENCES commission_snapshots(id),
  line_id uuid NOT NULL UNIQUE REFERENCES item_snapshots(id),
  basis_minor int NOT NULL CHECK (basis_minor >= 0),
  commission_minor int NOT NULL CHECK (commission_minor BETWEEN 0 AND basis_minor),
  PRIMARY KEY (snapshot_id, line_id)
);
CREATE FUNCTION plan05_snapshot_line() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM commission_snapshots s JOIN item_snapshots i ON i.seller_order_id = s.seller_order_id
    WHERE s.id = NEW.snapshot_id AND i.id = NEW.line_id) THEN
    RAISE EXCEPTION 'commission line belongs to another order';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER commission_snapshot_lines_scope BEFORE INSERT ON commission_snapshot_lines
  FOR EACH ROW EXECUTE FUNCTION plan05_snapshot_line();
CREATE TRIGGER commission_snapshot_lines_append_only BEFORE UPDATE OR DELETE ON commission_snapshot_lines
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- At commit the snapshot, its lines and the order's own totals are one split.
CREATE FUNCTION plan05_snapshot_total() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  key uuid := CASE TG_TABLE_NAME WHEN 'commission_snapshots' THEN to_jsonb(NEW) ->> 'id' ELSE to_jsonb(NEW) ->> 'snapshot_id' END;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM commission_snapshots s JOIN seller_orders o ON o.id = s.seller_order_id
    WHERE s.id = key
      AND (s.applied_bps, s.basis_minor, s.commission_minor, s.delivery_minor, s.maker_payable_minor)
        = (o.commission_bps, o.net_product_minor, o.commission_minor, o.delivery_minor, o.maker_payable_minor)
      AND (s.basis_minor, s.commission_minor) = (
        SELECT COALESCE(sum(l.basis_minor), 0), COALESCE(sum(l.commission_minor), 0)
        FROM commission_snapshot_lines l WHERE l.snapshot_id = s.id)
  ) THEN
    RAISE EXCEPTION 'commission snapshot does not agree with its order and lines';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER commission_snapshots_total AFTER INSERT ON commission_snapshots
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION plan05_snapshot_total();
CREATE CONSTRAINT TRIGGER commission_snapshot_lines_total AFTER INSERT ON commission_snapshot_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION plan05_snapshot_total();

-- D3: one local Monday-to-Monday week. Each recalculation is a new version with its own membership proof. The stored
-- market, zone and bounds are the maker's location history for that week: one market per maker and week, even after a move.
CREATE TABLE maker_weeks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  maker_id uuid NOT NULL REFERENCES makers(id),
  market_id uuid NOT NULL REFERENCES markets(id),
  currency char(3) NOT NULL,
  local_start date NOT NULL CONSTRAINT maker_weeks_monday CHECK (EXTRACT(isodow FROM local_start) = 1),
  version int NOT NULL CHECK (version > 0),
  previous_version int GENERATED ALWAYS AS (NULLIF(version - 1, 0)) STORED,
  timezone text NOT NULL CHECK (btrim(timezone) <> ''),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  marketplace_count int NOT NULL CHECK (marketplace_count >= 0),
  acquired_count int NOT NULL CHECK (acquired_count >= 0),
  qualifying_count int NOT NULL,
  state text NOT NULL CHECK (state IN ('provisional', 'closed')),
  watermark_at timestamptz NOT NULL,
  calculated_at timestamptz NOT NULL,
  CONSTRAINT maker_weeks_version UNIQUE (maker_id, local_start, version),
  CONSTRAINT maker_weeks_market UNIQUE (maker_id, local_start, version, market_id, currency),
  CONSTRAINT maker_weeks_chain FOREIGN KEY (maker_id, local_start, previous_version, market_id, currency)
    REFERENCES maker_weeks (maker_id, local_start, version, market_id, currency),
  CONSTRAINT maker_weeks_scope UNIQUE (id, maker_id, currency),
  -- Local midnight to local midnight, so a daylight-saving week is 167 or 169 hours.
  CONSTRAINT maker_weeks_bounds CHECK (starts_at = local_start::timestamp AT TIME ZONE timezone
    AND ends_at = (local_start + 7)::timestamp AT TIME ZONE timezone),
  CONSTRAINT maker_weeks_counts CHECK (qualifying_count = marketplace_count + acquired_count),
  CONSTRAINT maker_weeks_finished CHECK (state = 'provisional' OR watermark_at >= ends_at)
);
CREATE INDEX maker_weeks_due ON maker_weeks (ends_at) WHERE state = 'provisional';
CREATE FUNCTION plan05_week_currency() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM markets m WHERE m.id = NEW.market_id AND m.currency = NEW.currency) THEN
    RAISE EXCEPTION 'maker week currency does not match its market';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER maker_weeks_currency BEFORE INSERT ON maker_weeks
  FOR EACH ROW EXECUTE FUNCTION plan05_week_currency();
CREATE TRIGGER maker_weeks_append_only BEFORE UPDATE OR DELETE ON maker_weeks
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- The rate this week's count earns under each policy that governed orders in it. An immediate exception adds a second policy
-- to the same week and count (D3), so orders on each side of the change keep their own terms.
CREATE TABLE week_rates (
  week_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  currency char(3) NOT NULL,
  policy_id uuid NOT NULL REFERENCES tier_policies(id),
  plan text NOT NULL CHECK (plan IN ('basic', 'premium')),
  bps int NOT NULL CHECK (bps BETWEEN 0 AND 10000),
  PRIMARY KEY (week_id, policy_id, plan),
  CONSTRAINT week_rates_week FOREIGN KEY (week_id, maker_id, currency) REFERENCES maker_weeks (id, maker_id, currency),
  CONSTRAINT week_rates_value UNIQUE (week_id, maker_id, currency, policy_id, plan, bps)
);
CREATE TRIGGER week_rates_append_only BEFORE UPDATE OR DELETE ON week_rates
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- The order's market is not repeated here: after a midweek move the old market's week still governs (D3).
CREATE TABLE week_members (
  week_id uuid NOT NULL,
  seller_order_id uuid NOT NULL REFERENCES seller_orders(id),
  maker_id uuid NOT NULL,
  currency char(3) NOT NULL,
  qualification_event_id uuid NOT NULL,
  counts boolean NOT NULL DEFAULT true CHECK (counts),
  source text NOT NULL CHECK (source IN ('marketplace', 'acquired')),
  PRIMARY KEY (week_id, seller_order_id),
  CONSTRAINT week_members_week FOREIGN KEY (week_id, maker_id, currency) REFERENCES maker_weeks (id, maker_id, currency),
  CONSTRAINT week_members_event FOREIGN KEY (qualification_event_id, seller_order_id, counts)
    REFERENCES qualification_events (id, seller_order_id, counts)
);
CREATE INDEX week_members_order ON week_members (seller_order_id);
CREATE TRIGGER week_members_scope BEFORE INSERT ON week_members
  FOR EACH ROW EXECUTE FUNCTION plan05_order_scope();
CREATE FUNCTION plan05_week_member() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM maker_weeks w, qualification_events q WHERE w.id = NEW.week_id AND q.id = NEW.qualification_event_id
    AND (q.completed_at < w.starts_at OR q.completed_at >= w.ends_at)) THEN
    RAISE EXCEPTION 'order completed outside its week';
  END IF;
  -- An order from before Plan 05 has no snapshot and therefore no recorded source to compare.
  IF EXISTS (SELECT 1 FROM commission_snapshots s WHERE s.seller_order_id = NEW.seller_order_id AND s.source <> NEW.source) THEN
    RAISE EXCEPTION 'week member differs from its commission source';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER week_members_verified BEFORE INSERT ON week_members
  FOR EACH ROW EXECUTE FUNCTION plan05_week_member();
CREATE TRIGGER week_members_append_only BEFORE UPDATE OR DELETE ON week_members
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE FUNCTION plan05_week_total() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  key uuid := CASE TG_TABLE_NAME WHEN 'maker_weeks' THEN to_jsonb(NEW) ->> 'id' ELSE to_jsonb(NEW) ->> 'week_id' END;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM maker_weeks w WHERE w.id = key AND (w.marketplace_count, w.acquired_count) = (
      SELECT count(*) FILTER (WHERE m.source = 'marketplace'), count(*) FILTER (WHERE m.source = 'acquired')
      FROM week_members m WHERE m.week_id = w.id)
  ) THEN
    RAISE EXCEPTION 'maker week counts do not match its membership';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM week_rates r WHERE r.week_id = key) OR EXISTS (
    SELECT 1 FROM week_rates r WHERE r.week_id = key GROUP BY r.policy_id HAVING count(*) <> 2) THEN
    RAISE EXCEPTION 'maker week has no rates for both plans';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER maker_weeks_total AFTER INSERT ON maker_weeks
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION plan05_week_total();
CREATE CONSTRAINT TRIGGER week_members_total AFTER INSERT ON week_members
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION plan05_week_total();

-- D4: Basic benefits the following week, Premium the qualifying week.
CREATE TABLE tier_benefits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  qualifying_week_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  currency char(3) NOT NULL,
  policy_id uuid NOT NULL,
  plan text NOT NULL CHECK (plan IN ('basic', 'premium')),
  entitlement_id uuid,
  bps int NOT NULL CHECK (bps BETWEEN 0 AND 10000),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  CONSTRAINT tier_benefits_once UNIQUE (qualifying_week_id, policy_id, plan, starts_at),
  CONSTRAINT tier_benefits_rate FOREIGN KEY (qualifying_week_id, maker_id, currency, policy_id, plan, bps)
    REFERENCES week_rates (week_id, maker_id, currency, policy_id, plan, bps),
  CONSTRAINT tier_benefits_entitlement FOREIGN KEY (entitlement_id, maker_id, plan)
    REFERENCES entitlement_facts (id, maker_id, plan),
  CONSTRAINT tier_benefits_scope UNIQUE (id, maker_id, currency, bps),
  CONSTRAINT tier_benefits_interval CHECK (ends_at > starts_at)
);
CREATE INDEX tier_benefits_maker_time ON tier_benefits (maker_id, starts_at);
CREATE TRIGGER tier_benefits_append_only BEFORE UPDATE OR DELETE ON tier_benefits
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- One selected rate per marketplace sale and revision. Acquired sales cannot be referenced. candidates keeps every eligible
-- benefit considered, including ties, and why the others were not used.
CREATE TABLE benefit_applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_order_id uuid NOT NULL REFERENCES seller_orders(id),
  version int NOT NULL CHECK (version > 0),
  previous_version int GENERATED ALWAYS AS (NULLIF(version - 1, 0)) STORED,
  snapshot_id uuid NOT NULL,
  source text NOT NULL DEFAULT 'marketplace' CONSTRAINT benefit_applications_marketplace CHECK (source = 'marketplace'),
  maker_id uuid NOT NULL,
  currency char(3) NOT NULL,
  benefit_id uuid,
  retained_basis_minor int NOT NULL CHECK (retained_basis_minor >= 0),
  original_bps int NOT NULL CHECK (original_bps BETWEEN 0 AND 10000),
  applied_bps int NOT NULL CHECK (applied_bps >= 0),
  candidates jsonb NOT NULL CHECK (jsonb_typeof(candidates) = 'array'),
  created_at timestamptz NOT NULL,
  CONSTRAINT benefit_applications_version UNIQUE (seller_order_id, version),
  CONSTRAINT benefit_applications_chain FOREIGN KEY (seller_order_id, previous_version)
    REFERENCES benefit_applications (seller_order_id, version),
  CONSTRAINT benefit_applications_snapshot FOREIGN KEY (snapshot_id, seller_order_id, source, original_bps)
    REFERENCES commission_snapshots (id, seller_order_id, source, applied_bps),
  CONSTRAINT benefit_applications_benefit FOREIGN KEY (benefit_id, maker_id, currency, applied_bps)
    REFERENCES tier_benefits (id, maker_id, currency, bps),
  CONSTRAINT benefit_applications_outcome UNIQUE (id, seller_order_id, applied_bps),
  CONSTRAINT benefit_applications_basis UNIQUE (id, seller_order_id, applied_bps, retained_basis_minor),
  CONSTRAINT benefit_applications_rate CHECK (applied_bps <= original_bps AND (benefit_id IS NOT NULL OR applied_bps = original_bps))
);
CREATE INDEX benefit_applications_by_benefit ON benefit_applications (benefit_id);
CREATE TRIGGER benefit_applications_scope BEFORE INSERT ON benefit_applications
  FOR EACH ROW EXECUTE FUNCTION plan05_order_scope();
CREATE TRIGGER benefit_applications_append_only BEFORE UPDATE OR DELETE ON benefit_applications
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE tier_recalculations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  qualifying_week_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  currency char(3) NOT NULL,
  trigger_event text NOT NULL CHECK (btrim(trigger_event) <> ''),
  input_version int NOT NULL CHECK (input_version > 0),
  created_at timestamptz NOT NULL,
  CONSTRAINT tier_recalculations_once UNIQUE (qualifying_week_id, trigger_event, input_version),
  CONSTRAINT tier_recalculations_week FOREIGN KEY (qualifying_week_id, maker_id, currency)
    REFERENCES maker_weeks (id, maker_id, currency),
  CONSTRAINT tier_recalculations_scope UNIQUE (id, maker_id, currency)
);
CREATE TRIGGER tier_recalculations_append_only BEFORE UPDATE OR DELETE ON tier_recalculations
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- recognized_commission is what the ledger holds after refunds, without tier corrections. prior_adjustment is the signed
-- commission change of every earlier correction line for the sale, so a stale or repeated calculation cannot pay twice. A higher commission lowers the maker by exactly the same amount.
CREATE TABLE correction_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recalculation_id uuid NOT NULL,
  seller_order_id uuid NOT NULL REFERENCES seller_orders(id),
  maker_id uuid NOT NULL,
  currency char(3) NOT NULL,
  original_application_id uuid,
  replacement_application_id uuid NOT NULL,
  retained_basis_minor int NOT NULL CHECK (retained_basis_minor >= 0),
  previous_bps int NOT NULL CHECK (previous_bps BETWEEN 0 AND 10000),
  target_bps int NOT NULL CHECK (target_bps BETWEEN 0 AND 10000),
  recognized_commission_minor int NOT NULL CHECK (recognized_commission_minor >= 0),
  prior_adjustment_minor int NOT NULL,
  target_commission_minor int NOT NULL,
  commission_delta_minor int NOT NULL,
  maker_delta_minor int NOT NULL,
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  created_at timestamptz NOT NULL,
  CONSTRAINT correction_lines_once UNIQUE (recalculation_id, seller_order_id),
  -- One application revision is corrected once, whichever trigger asked for it.
  CONSTRAINT correction_lines_application_once UNIQUE (replacement_application_id),
  CONSTRAINT correction_lines_recalculation FOREIGN KEY (recalculation_id, maker_id, currency)
    REFERENCES tier_recalculations (id, maker_id, currency),
  CONSTRAINT correction_lines_original FOREIGN KEY (original_application_id, seller_order_id, previous_bps)
    REFERENCES benefit_applications (id, seller_order_id, applied_bps),
  CONSTRAINT correction_lines_replacement FOREIGN KEY (replacement_application_id, seller_order_id, target_bps, retained_basis_minor)
    REFERENCES benefit_applications (id, seller_order_id, applied_bps, retained_basis_minor),
  CONSTRAINT correction_lines_target CHECK (target_commission_minor BETWEEN 0 AND retained_basis_minor),
  -- The order's total is rounded once, to the nearest minor unit.
  CONSTRAINT correction_lines_rate CHECK (abs(target_commission_minor::bigint * 10000 - retained_basis_minor::bigint * target_bps) <= 5000),
  CONSTRAINT correction_lines_difference CHECK (commission_delta_minor::bigint
    = target_commission_minor::bigint - recognized_commission_minor - prior_adjustment_minor),
  CONSTRAINT correction_lines_opposite CHECK (maker_delta_minor = -commission_delta_minor)
);
CREATE INDEX correction_lines_order ON correction_lines (seller_order_id, created_at);
CREATE TRIGGER correction_lines_scope BEFORE INSERT ON correction_lines
  FOR EACH ROW EXECUTE FUNCTION plan05_order_scope();
CREATE FUNCTION plan05_prior_corrections() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM seller_orders WHERE id = NEW.seller_order_id FOR NO KEY UPDATE; -- serialize corrections of one sale
  IF NEW.prior_adjustment_minor <> (SELECT COALESCE(sum(l.commission_delta_minor), 0) FROM correction_lines l
    WHERE l.seller_order_id = NEW.seller_order_id) THEN
    RAISE EXCEPTION 'prior adjustment does not equal the earlier corrections of this sale';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER correction_lines_prior BEFORE INSERT ON correction_lines
  FOR EACH ROW EXECUTE FUNCTION plan05_prior_corrections();
CREATE TRIGGER correction_lines_append_only BEFORE UPDATE OR DELETE ON correction_lines
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- A line without a row here is not posted yet. The payout allocation is found through payout_items.adjustment_id.
CREATE TABLE correction_postings (
  correction_line_id uuid PRIMARY KEY REFERENCES correction_lines(id),
  adjustment_id uuid NOT NULL UNIQUE REFERENCES maker_adjustments(id),
  journal_id uuid NOT NULL UNIQUE REFERENCES journals(id),
  posted_at timestamptz NOT NULL
);
CREATE FUNCTION plan05_correction_posting() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM correction_lines l
    JOIN maker_adjustments a ON a.id = NEW.adjustment_id AND a.journal_id = NEW.journal_id
      AND (a.maker_id, a.seller_order_id, a.currency, a.amount_minor) = (l.maker_id, l.seller_order_id, l.currency, l.maker_delta_minor)
    WHERE l.id = NEW.correction_line_id AND l.maker_delta_minor <> 0
      -- Liabilities are credited with negative amounts, so a maker credit is the negated posting.
      AND l.maker_delta_minor = -(SELECT COALESCE(sum(p.amount_minor), 0) FROM postings p
        WHERE p.journal_id = NEW.journal_id AND p.account = 'liability:maker_payable' AND p.owner_id = l.maker_id)
      AND l.commission_delta_minor = -(SELECT COALESCE(sum(p.amount_minor), 0) FROM postings p
        WHERE p.journal_id = NEW.journal_id AND p.account = 'revenue:commission')
  ) THEN
    RAISE EXCEPTION 'correction posting does not equal its correction line';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER correction_postings_match BEFORE INSERT ON correction_postings
  FOR EACH ROW EXECUTE FUNCTION plan05_correction_posting();
CREATE TRIGGER correction_postings_append_only BEFORE UPDATE OR DELETE ON correction_postings
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE economics_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issue text NOT NULL CHECK (btrim(issue) <> ''),
  reference text NOT NULL CHECK (btrim(reference) <> ''),
  version int NOT NULL CHECK (version > 0),
  previous_version int GENERATED ALWAYS AS (NULLIF(version - 1, 0)) STORED,
  maker_id uuid NOT NULL REFERENCES makers(id),
  market_id uuid NOT NULL REFERENCES markets(id),
  status text NOT NULL CHECK (status IN ('open', 'rechecking', 'resolved')),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  evidence_ref text CHECK (btrim(evidence_ref) <> ''),
  action text CHECK (btrim(action) <> ''),
  actor_id uuid REFERENCES persons(id), -- null when the system raised it
  recorded_at timestamptz NOT NULL,
  CONSTRAINT economics_reviews_version UNIQUE (issue, reference, version),
  CONSTRAINT economics_reviews_chain FOREIGN KEY (issue, reference, previous_version)
    REFERENCES economics_reviews (issue, reference, version)
);
CREATE INDEX economics_reviews_scope ON economics_reviews (market_id, status, recorded_at);
CREATE TRIGGER economics_reviews_append_only BEFORE UPDATE OR DELETE ON economics_reviews
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
