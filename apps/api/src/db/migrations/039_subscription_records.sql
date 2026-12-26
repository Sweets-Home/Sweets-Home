-- P06-01. Inert subscription records. No seed, legacy mutation, automatic billing or entitlement inference.
-- Documents are immutable. Versions retain the accepted amounts and terms. Monetary values are integer minor units.
-- grants are approved, dated, zero-value offers for a single maker. A missing market means a currency-wide default.
CREATE TABLE subscription_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  offer_ref uuid NOT NULL,
  version int NOT NULL CHECK (version > 0),
  previous_version int GENERATED ALWAYS AS (NULLIF(version - 1, 0)) STORED,
  kind text NOT NULL CHECK (kind IN ('paid', 'grant')),
  maker_id uuid,
  market_id uuid REFERENCES markets(id),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  regular_minor bigint NOT NULL CHECK (regular_minor BETWEEN 1 AND 9007199254740991),
  intro_minor bigint NOT NULL CHECK (intro_minor BETWEEN 0 AND regular_minor),
  intro_months int NOT NULL CHECK (intro_months >= 0),
  free_months int NOT NULL CHECK (free_months >= 0),
  opens_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  terms jsonb NOT NULL CHECK (jsonb_typeof(terms) = 'object' AND terms <> '{}'),
  author_id uuid NOT NULL REFERENCES persons(id),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (offer_ref, version),
  FOREIGN KEY (offer_ref, previous_version) REFERENCES subscription_offers(offer_ref, version),
  FOREIGN KEY (maker_id, market_id) REFERENCES makers(id, market_id),
  CHECK (maker_id IS NULL OR market_id IS NOT NULL),
  CHECK (opens_at < ends_at AND isfinite(opens_at) AND isfinite(ends_at)),
  CHECK ((kind = 'grant' AND maker_id IS NOT NULL AND free_months > 0 AND intro_months = 0 AND intro_minor = 0)
      OR (kind = 'paid' AND free_months = 0 AND intro_minor > 0))
);

CREATE FUNCTION subscription_check_offer_market() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.market_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM markets WHERE id=NEW.market_id AND currency=NEW.currency
  ) THEN
    RAISE EXCEPTION 'offer currency must match its market' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER subscription_offer_market BEFORE INSERT ON subscription_offers
  FOR EACH ROW EXECUTE FUNCTION subscription_check_offer_market();

CREATE TABLE subscription_publications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  offer_id uuid NOT NULL UNIQUE REFERENCES subscription_offers(id),
  approver_id uuid NOT NULL REFERENCES persons(id),
  approved_at timestamptz NOT NULL,
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  recorded_at timestamptz NOT NULL DEFAULT now()
);

-- The server checks effective authority at publication. No writer may approve their own offer or grant.
CREATE FUNCTION subscription_check_publication() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM subscription_offers WHERE id=NEW.offer_id AND author_id=NEW.approver_id) THEN
    RAISE EXCEPTION 'offer approval requires another person' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER subscription_publications_scope BEFORE INSERT ON subscription_publications
  FOR EACH ROW EXECUTE FUNCTION subscription_check_publication();

CREATE TABLE subscription_agreements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  offer_id uuid NOT NULL REFERENCES subscription_publications(offer_id),
  kind text NOT NULL CHECK (kind IN ('paid','grant')),
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  actor_id uuid NOT NULL,
  locale text NOT NULL CHECK (locale IN ('en','ar')),
  terms jsonb NOT NULL CHECK (jsonb_typeof(terms) = 'object' AND terms <> '{}'),
  anchor_local timestamp NOT NULL CHECK (isfinite(anchor_local)),
  timezone text NOT NULL CHECK (btrim(timezone) <> ''),
  accepted_at timestamptz NOT NULL CHECK (isfinite(accepted_at)),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (maker_id, market_id) REFERENCES makers(id, market_id),
  FOREIGN KEY (maker_id, actor_id) REFERENCES makers(id, person_id),
  UNIQUE (id, maker_id),
  UNIQUE (id, maker_id, market_id, currency, kind)
);
CREATE UNIQUE INDEX subscription_grant_use ON subscription_agreements(offer_id) WHERE kind='grant';
CREATE INDEX subscription_maker_agreements ON subscription_agreements(maker_id, accepted_at);

-- A default offer may cover many markets. Bind the exact published version and reject any currency or target drift.
CREATE FUNCTION subscription_check_agreement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM subscription_offers o JOIN subscription_publications p ON p.offer_id=o.id
    JOIN markets m ON m.id=NEW.market_id
    WHERE o.id=NEW.offer_id AND o.kind=NEW.kind AND o.currency=NEW.currency AND m.currency=NEW.currency
      AND (o.maker_id IS NULL OR o.maker_id=NEW.maker_id) AND (o.market_id IS NULL OR o.market_id=NEW.market_id)
      AND p.approved_at<=NEW.accepted_at AND o.opens_at<=NEW.accepted_at AND NEW.accepted_at<o.ends_at
      AND m.timezone=NEW.timezone
  ) THEN
    RAISE EXCEPTION 'agreement requires a matching published offer' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER subscription_agreements_scope BEFORE INSERT ON subscription_agreements
  FOR EACH ROW EXECUTE FUNCTION subscription_check_agreement();

-- A scheduled or unpaid invoice is not proof of actual paid coverage. A grant never carries debt.
CREATE TABLE subscription_invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agreement_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  currency char(3) NOT NULL,
  kind text NOT NULL CHECK (kind IN ('first','renewal','grant')),
  agreement_kind text GENERATED ALWAYS AS (CASE WHEN kind='grant' THEN 'grant' ELSE 'paid' END) STORED,
  amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 0 AND 9007199254740991),
  tax_minor bigint NOT NULL DEFAULT 0 CHECK (tax_minor BETWEEN 0 AND amount_minor),
  terms jsonb NOT NULL CHECK (jsonb_typeof(terms) = 'object' AND terms <> '{}'),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  due_at timestamptz NOT NULL CHECK (isfinite(due_at)),
  deadline_at timestamptz,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CHECK (isfinite(starts_at) AND isfinite(ends_at) AND ends_at > starts_at),
  CHECK ((kind='grant') = (amount_minor=0)),
  CHECK ((kind='renewal' AND due_at=starts_at AND deadline_at IS NOT NULL AND deadline_at=due_at + interval '72 hours')
      OR (kind<>'renewal' AND deadline_at IS NULL)),
  FOREIGN KEY (agreement_id,maker_id,market_id,currency,agreement_kind)
    REFERENCES subscription_agreements(id,maker_id,market_id,currency,kind),
  UNIQUE (maker_id,starts_at),
  UNIQUE (id,agreement_id),
  UNIQUE (id,agreement_id,amount_minor,currency)
);
CREATE UNIQUE INDEX subscription_first_invoice ON subscription_invoices(agreement_id) WHERE kind IN ('first','grant');
CREATE INDEX subscription_due ON subscription_invoices(due_at,id) WHERE kind='renewal';

-- Preserve the original exact deadline even if the scheduler ran late or the billing zone changes.
CREATE FUNCTION subscription_set_deadline() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind='renewal' AND NEW.deadline_at IS NULL THEN
    NEW.deadline_at := NEW.due_at + interval '72 hours';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER subscription_invoice_deadline BEFORE INSERT ON subscription_invoices
  FOR EACH ROW EXECUTE FUNCTION subscription_set_deadline();

-- Each revision records a choice (including revocation). A nullable invoice scopes a one-off choice.
CREATE TABLE subscription_consents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agreement_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  version int NOT NULL CHECK (version > 0),
  previous_version int GENERATED ALWAYS AS (NULLIF(version - 1, 0)) STORED,
  route text NOT NULL CHECK (route IN ('website','earnings','cancel')),
  invoice_id uuid,
  terms jsonb NOT NULL CHECK (jsonb_typeof(terms)='object' AND terms <> '{}'),
  effective_at timestamptz NOT NULL CHECK (isfinite(effective_at)),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (maker_id, actor_id) REFERENCES makers(id, person_id),
  FOREIGN KEY (agreement_id,maker_id) REFERENCES subscription_agreements(id,maker_id),
  FOREIGN KEY (invoice_id,agreement_id) REFERENCES subscription_invoices(id,agreement_id),
  UNIQUE (agreement_id,version),
  FOREIGN KEY (agreement_id,previous_version) REFERENCES subscription_consents(agreement_id,version),
  UNIQUE (id,agreement_id,route)
);

-- No mutable "in flight" flag. Claim n+1 requires definitive failure of n. Uncertainty stays an observation.
CREATE TABLE subscription_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL,
  agreement_id uuid NOT NULL,
  consent_id uuid NOT NULL,
  number int NOT NULL CHECK (number > 0),
  previous_number int GENERATED ALWAYS AS (NULLIF(number - 1, 0)) STORED,
  route text NOT NULL CHECK (route IN ('website','earnings')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL,
  request_ref text NOT NULL UNIQUE CHECK (btrim(request_ref) <> ''),
  started_at timestamptz NOT NULL CHECK (isfinite(started_at)),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (invoice_id,number),
  FOREIGN KEY (invoice_id,agreement_id,amount_minor,currency)
    REFERENCES subscription_invoices(id,agreement_id,amount_minor,currency),
  FOREIGN KEY (consent_id,agreement_id,route) REFERENCES subscription_consents(id,agreement_id,route)
);

CREATE FUNCTION subscription_check_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  bill subscription_invoices;
  choice subscription_consents;
BEGIN
  SELECT * INTO STRICT bill FROM subscription_invoices WHERE id=NEW.invoice_id;
  SELECT * INTO STRICT choice FROM subscription_consents WHERE id=NEW.consent_id;
  NEW.agreement_id := bill.agreement_id;
  IF bill.kind='grant' OR (bill.kind='first' AND NEW.route<>'website')
    OR (bill.kind='renewal' AND (NEW.started_at<bill.due_at OR NEW.started_at>=bill.deadline_at))
    OR choice.effective_at>NEW.started_at OR (choice.invoice_id IS NOT NULL AND NEW.invoice_id<>choice.invoice_id) THEN
    RAISE EXCEPTION 'claim outside authorized invoice, route or time' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER subscription_attempt_scope BEFORE INSERT ON subscription_attempts
  FOR EACH ROW EXECUTE FUNCTION subscription_check_attempt();

-- A settled result is the settlement record. A second result cannot replace a prior conclusive decision.
CREATE TABLE subscription_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id uuid NOT NULL UNIQUE REFERENCES subscription_attempts(id),
  invoice_id uuid NOT NULL REFERENCES subscription_invoices(id),
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  currency char(3) NOT NULL,
  number int NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('failed','settled')),
  retry_number int GENERATED ALWAYS AS (CASE WHEN outcome='failed' THEN number END) STORED,
  journal_id uuid UNIQUE REFERENCES journals(id),
  evidence_ref text NOT NULL UNIQUE CHECK (btrim(evidence_ref)<>''),
  decided_at timestamptz NOT NULL CHECK (isfinite(decided_at)),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((outcome='settled') = (journal_id IS NOT NULL)),
  UNIQUE (invoice_id,retry_number),
  UNIQUE (id,maker_id,market_id,currency)
);
CREATE UNIQUE INDEX subscription_paid_once ON subscription_results(invoice_id) WHERE outcome='settled';
ALTER TABLE subscription_attempts ADD CONSTRAINT subscription_retry_after_failure
  FOREIGN KEY (invoice_id,previous_number) REFERENCES subscription_results(invoice_id,retry_number);

CREATE FUNCTION subscription_result_scope() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  claim subscription_attempts;
  bill subscription_invoices;
BEGIN
  SELECT * INTO STRICT claim FROM subscription_attempts WHERE id=NEW.attempt_id;
  SELECT * INTO STRICT bill FROM subscription_invoices WHERE id=claim.invoice_id;
  NEW.invoice_id := claim.invoice_id;
  NEW.number := claim.number;
  NEW.maker_id := bill.maker_id;
  NEW.market_id := bill.market_id;
  NEW.currency := bill.currency;
  IF NEW.decided_at<claim.started_at OR
     (NEW.outcome='settled' AND bill.deadline_at IS NOT NULL AND NEW.decided_at>=bill.deadline_at) THEN
    RAISE EXCEPTION 'invalid effective result time' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER subscription_result_scope BEFORE INSERT ON subscription_results
  FOR EACH ROW EXECUTE FUNCTION subscription_result_scope();

-- Allocations describe a settlement, never a pending reservation. Record half-open slices of each payable
-- so disjoint portions can be used in separate months without reusing a cent, even under concurrent inserts.
CREATE TABLE subscription_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  settlement_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  currency char(3) NOT NULL,
  payable_id uuid NOT NULL REFERENCES payables(id),
  offset_minor bigint NOT NULL CHECK (offset_minor BETWEEN 0 AND 9007199254740991),
  amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (settlement_id,maker_id,market_id,currency)
    REFERENCES subscription_results(id,maker_id,market_id,currency),
  EXCLUDE USING gist (payable_id WITH =, int8range(offset_minor,offset_minor+amount_minor,'[)') WITH &&)
);
CREATE INDEX subscription_allocations_result ON subscription_allocations(settlement_id);

-- Existing payables and journals have no composite keys for these shapes. Verify them without altering legacy tables.
-- P06-08/12 additionally own live hold, availability, payout and retry serialization under the shared scope lock.
CREATE FUNCTION subscription_check_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM payables p JOIN seller_orders o ON o.id=p.seller_order_id
    JOIN subscription_results r ON r.id=NEW.settlement_id
    WHERE p.id=NEW.payable_id AND p.maker_id=r.maker_id AND p.currency=r.currency
      AND o.market_id=r.market_id AND o.maker_id=r.maker_id AND o.currency=r.currency
      AND p.status='earned' AND p.eligible_at<=r.decided_at
      AND NEW.offset_minor+NEW.amount_minor<=p.amount_minor
  ) THEN
    RAISE EXCEPTION 'allocation outside payable scope or amount' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER subscription_allocation_scope BEFORE INSERT ON subscription_allocations
  FOR EACH ROW EXECUTE FUNCTION subscription_check_allocation();

-- Check the finished transaction. Only earnings consumes payables, in full. A separate check on inserts
-- into allocations forbids adding slices after the settlement transaction has committed.
CREATE FUNCTION subscription_check_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  settlement uuid;
  receipt record;
  total numeric;
  debit_account text;
BEGIN
  IF TG_TABLE_NAME='subscription_results' THEN
    IF NEW.outcome='failed' THEN RETURN NULL; END IF;
    settlement := NEW.id;
  ELSE
    settlement := NEW.settlement_id;
  END IF;
  SELECT r.*,a.route,a.amount_minor,i.tax_minor INTO STRICT receipt FROM subscription_results r
    JOIN subscription_attempts a ON a.id=r.attempt_id
    JOIN subscription_invoices i ON i.id=r.invoice_id WHERE r.id=settlement;
  SELECT COALESCE(sum(amount_minor),0) INTO total FROM subscription_allocations WHERE settlement_id=settlement;
  IF receipt.outcome<>'settled' OR total<>(CASE WHEN receipt.route='earnings' THEN receipt.amount_minor ELSE 0 END) THEN
    RAISE EXCEPTION 'settlement funding mismatch' USING ERRCODE='23514';
  END IF;
  debit_account := CASE WHEN receipt.route='earnings' THEN 'liability:maker_payable' ELSE 'asset:processor_clearing' END;
  IF NOT EXISTS (
    SELECT 1 FROM journals j JOIN postings p ON p.journal_id=j.id
    WHERE j.id=receipt.journal_id AND j.seller_order_id IS NULL AND j.kind='subscription_collection'
      AND j.economic_event_key='subscription:' || receipt.invoice_id::text AND j.currency=receipt.currency
    GROUP BY j.id
    HAVING sum(p.amount_minor) FILTER (WHERE p.amount_minor>0)=receipt.amount_minor
      AND COALESCE(sum(-p.amount_minor) FILTER (WHERE p.account='liability:tax_payable'),0)=receipt.tax_minor
      AND COALESCE(sum(-p.amount_minor) FILTER (WHERE p.account='revenue:subscription'),0)
        =receipt.amount_minor-receipt.tax_minor
      AND bool_and(CASE WHEN p.amount_minor>0 THEN p.account=debit_account AND
        (CASE WHEN receipt.route='earnings' THEN p.owner_id IS NOT DISTINCT FROM receipt.maker_id
              ELSE p.owner_id IS NULL END)
        ELSE p.account IN ('revenue:subscription','liability:tax_payable')
          AND p.owner_id IS NULL END)
  ) THEN
    RAISE EXCEPTION 'subscription journal does not match settlement' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER subscription_settlement_totals AFTER INSERT ON subscription_results
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION subscription_check_settlement();
CREATE CONSTRAINT TRIGGER subscription_allocation_totals AFTER INSERT ON subscription_allocations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION subscription_check_settlement();

-- Only actual coverage participates in exclusion. A pending, failed or unpaid invoice cannot confer paid access.
CREATE TABLE subscription_periods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL UNIQUE REFERENCES subscription_invoices(id),
  settlement_id uuid UNIQUE REFERENCES subscription_results(id),
  maker_id uuid NOT NULL REFERENCES makers(id),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  closed_at timestamptz,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CHECK (closed_at IS NULL OR (starts_at<closed_at AND closed_at<ends_at)),
  EXCLUDE USING gist (maker_id WITH =, tstzrange(starts_at,COALESCE(closed_at,ends_at),'[)') WITH &&)
);

CREATE TABLE subscription_closures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  period_id uuid NOT NULL UNIQUE REFERENCES subscription_periods(id),
  closed_at timestamptz NOT NULL,
  reviewer_id uuid NOT NULL REFERENCES persons(id),
  reason text NOT NULL CHECK (btrim(reason)<>''),
  evidence_ref text NOT NULL UNIQUE CHECK (btrim(evidence_ref)<>''),
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION subscription_guard_period() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  bill subscription_invoices;
BEGIN
  IF TG_OP='UPDATE' THEN
    -- Only project an appended closure onto the exclusion range. Original bounds and evidence never change.
    IF OLD.closed_at IS NOT NULL OR (to_jsonb(NEW)-'closed_at') IS DISTINCT FROM (to_jsonb(OLD)-'closed_at')
       OR NOT EXISTS (SELECT 1 FROM subscription_closures WHERE period_id=OLD.id AND closed_at=NEW.closed_at) THEN
      RAISE EXCEPTION 'coverage requires an immutable reviewed closure';
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO STRICT bill FROM subscription_invoices WHERE id=NEW.invoice_id;
  IF NEW.closed_at IS NOT NULL OR (bill.kind='grant' AND NEW.settlement_id IS NOT NULL)
    OR (bill.kind<>'grant' AND NOT EXISTS (SELECT 1 FROM subscription_results
        WHERE id=NEW.settlement_id AND invoice_id=bill.id AND outcome='settled')) THEN
    RAISE EXCEPTION 'coverage without a matching grant or settlement' USING ERRCODE='23514';
  END IF;
  NEW.maker_id := bill.maker_id;
  NEW.starts_at := bill.starts_at;
  NEW.ends_at := bill.ends_at;
  RETURN NEW;
END $$;

CREATE TRIGGER subscription_guard_period BEFORE INSERT OR UPDATE ON subscription_periods
  FOR EACH ROW EXECUTE FUNCTION subscription_guard_period();
CREATE TRIGGER subscription_keep_period BEFORE DELETE ON subscription_periods
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE FUNCTION subscription_apply_closure() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE subscription_periods SET closed_at=NEW.closed_at WHERE id=NEW.period_id;
  RETURN NULL;
END $$;
CREATE TRIGGER subscription_apply_closure AFTER INSERT ON subscription_closures
  FOR EACH ROW EXECUTE FUNCTION subscription_apply_closure();

-- Deduplicate observations independently of command keys. A timeout is an event, never a terminal result.
CREATE TABLE subscription_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source text NOT NULL CHECK (btrim(source)<>''),
  event_ref text NOT NULL CHECK (btrim(event_ref)<>''),
  agreement_id uuid REFERENCES subscription_agreements(id),
  invoice_id uuid REFERENCES subscription_invoices(id),
  actor_id uuid REFERENCES persons(id),
  kind text NOT NULL CHECK (btrim(kind)<>''),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload)='object'),
  occurred_at timestamptz NOT NULL CHECK (isfinite(occurred_at)),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CHECK (agreement_id IS NOT NULL OR invoice_id IS NOT NULL),
  FOREIGN KEY (invoice_id,agreement_id) REFERENCES subscription_invoices(id,agreement_id),
  UNIQUE (source,event_ref)
);
CREATE INDEX subscription_invoice_events ON subscription_events(invoice_id,occurred_at);
CREATE INDEX subscription_agreement_events ON subscription_events(agreement_id,occurred_at);

CREATE TABLE subscription_exceptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES subscription_events(id),
  actor_id uuid NOT NULL REFERENCES persons(id),
  reason text NOT NULL CHECK (btrim(reason)<>''),
  state text NOT NULL CHECK (state IN ('open','investigating','resolved')),
  version int NOT NULL DEFAULT 1 CHECK (version>0),
  previous_version int GENERATED ALWAYS AS (NULLIF(version - 1, 0)) STORED,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id,version),
  FOREIGN KEY (event_id,previous_version) REFERENCES subscription_exceptions(event_id,version),
  CHECK ((version=1)=(state='open'))
);

DO $$
DECLARE
  relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY[
    'subscription_offers','subscription_publications','subscription_agreements','subscription_consents',
    'subscription_invoices','subscription_attempts','subscription_results','subscription_allocations',
    'subscription_closures','subscription_events','subscription_exceptions'
  ] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION forbid_mutation()',
      relation || '_append_only', relation);
  END LOOP;
END $$;
