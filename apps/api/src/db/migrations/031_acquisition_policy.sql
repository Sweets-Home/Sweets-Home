-- P05-01: scoped thresholds, maker links, acquisition and dated plan facts (cards P05-02 to P05-05).
-- Additive only: no existing table, constraint or row is changed, and nothing is inferred for past orders.
-- Version chains use a generated previous_version, so version n cannot exist without version n - 1.

-- Rows that name a seller order must repeat that order's own maker, market, currency and buyer. Only the columns a table
-- has are compared, so one guard serves every Plan 05 table without adding keys to the existing order tables.
CREATE FUNCTION plan05_order_scope() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  data jsonb := to_jsonb(NEW);
  field text;
  actual jsonb;
BEGIN
  SELECT jsonb_build_object('maker_id', o.maker_id, 'market_id', o.market_id, 'currency', o.currency, 'customer_id', o.customer_id)
    INTO actual FROM seller_orders o WHERE o.id = NEW.seller_order_id;
  FOREACH field IN ARRAY ARRAY['maker_id', 'market_id', 'currency', 'customer_id'] LOOP
    IF data ? field AND data -> field IS DISTINCT FROM actual -> field THEN
      RAISE EXCEPTION '% % does not match its order', TG_TABLE_NAME, field;
    END IF;
  END LOOP;
  RETURN NEW;
END $$;

-- The argument lists the columns that may change. Everything else is history.
CREATE FUNCTION plan05_guard_columns() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF to_jsonb(OLD) - TG_ARGV[0]::text[] IS DISTINCT FROM to_jsonb(NEW) - TG_ARGV[0]::text[] THEN
    RAISE EXCEPTION 'immutable history in %', TG_TABLE_NAME;
  END IF;
  RETURN NEW;
END $$;

-- Order counts only. Commission rates are versioned separately and are never editable here.
CREATE TABLE tier_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope_type text NOT NULL CHECK (scope_type IN ('global', 'country', 'region', 'local_area')),
  scope_id text NOT NULL,
  version int NOT NULL CHECK (version > 0),
  previous_version int GENERATED ALWAYS AS (NULLIF(version - 1, 0)) STORED,
  first_threshold int NOT NULL,
  second_threshold int NOT NULL,
  effective_at timestamptz NOT NULL,
  timezone text NOT NULL CHECK (btrim(timezone) <> ''),
  immediate_exception boolean NOT NULL DEFAULT false, -- D3: otherwise a change starts next Monday
  author_id uuid NOT NULL REFERENCES persons(id),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  agreement_version_id uuid REFERENCES agreement_versions(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT tier_policies_version UNIQUE (scope_type, scope_id, version),
  CONSTRAINT tier_policies_effective UNIQUE (scope_type, scope_id, effective_at),
  CONSTRAINT tier_policies_chain FOREIGN KEY (scope_type, scope_id, previous_version)
    REFERENCES tier_policies (scope_type, scope_id, version),
  CONSTRAINT tier_policies_thresholds CHECK (first_threshold > 0 AND second_threshold > first_threshold),
  CONSTRAINT tier_policies_monday CHECK (immediate_exception
    OR (effective_at AT TIME ZONE timezone) = date_trunc('week', effective_at AT TIME ZONE timezone)),
  CONSTRAINT tier_policies_scope CHECK (CASE scope_type
    WHEN 'global' THEN scope_id = 'global'
    WHEN 'country' THEN scope_id ~ '^[A-Z]{2}$'
    WHEN 'region' THEN scope_id ~ '^[A-Z]{2}-.+$'
    ELSE btrim(scope_id) <> '' END)
);
CREATE TRIGGER tier_policies_append_only BEFORE UPDATE OR DELETE ON tier_policies
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Delivery attempts stay on the linked notification, so a failed notice is retried without republishing the policy.
CREATE TABLE policy_notices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_id uuid NOT NULL REFERENCES tier_policies(id),
  maker_id uuid NOT NULL REFERENCES makers(id),
  channel text NOT NULL CHECK (channel IN ('in_app', 'email', 'push')),
  notification_id uuid UNIQUE REFERENCES notifications(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT policy_notices_once UNIQUE (policy_id, maker_id, channel)
);
CREATE INDEX policy_notices_maker ON policy_notices (maker_id, created_at);
CREATE TRIGGER policy_notices_guard BEFORE UPDATE ON policy_notices
  FOR EACH ROW EXECUTE FUNCTION plan05_guard_columns('{notification_id}');
CREATE TRIGGER policy_notices_retain BEFORE DELETE ON policy_notices
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Only a digest of the public token is stored, never the token.
CREATE TABLE maker_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  maker_id uuid NOT NULL REFERENCES makers(id),
  purpose text NOT NULL CHECK (purpose = 'storefront'),
  token_digest text NOT NULL CONSTRAINT maker_links_token UNIQUE CHECK (token_digest ~ '^[0-9a-f]{64}$'),
  key_version int NOT NULL CHECK (key_version > 0),
  status text NOT NULL CHECK (status IN ('active', 'revoked')),
  issued_by uuid NOT NULL REFERENCES persons(id),
  issued_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CONSTRAINT maker_links_owner UNIQUE (id, maker_id),
  CONSTRAINT maker_links_revocation CHECK ((status = 'revoked') = (revoked_at IS NOT NULL) AND (revoked_at IS NULL OR revoked_at >= issued_at))
);
CREATE INDEX maker_links_maker ON maker_links (maker_id) WHERE status = 'active';
CREATE FUNCTION plan05_link_revoked_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'revoked' THEN RAISE EXCEPTION 'maker link is already revoked'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER maker_links_guard BEFORE UPDATE ON maker_links
  FOR EACH ROW EXECUTE FUNCTION plan05_guard_columns('{status,revoked_at}');
CREATE TRIGGER maker_links_once BEFORE UPDATE ON maker_links
  FOR EACH ROW EXECUTE FUNCTION plan05_link_revoked_once();
CREATE TRIGGER maker_links_retain BEFORE DELETE ON maker_links
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE maker_link_events (
  link_id uuid NOT NULL REFERENCES maker_links(id),
  kind text NOT NULL CHECK (kind IN ('issued', 'revoked', 'replaced')),
  actor_id uuid NOT NULL REFERENCES persons(id),
  reason text CHECK (btrim(reason) <> ''),
  at timestamptz NOT NULL,
  PRIMARY KEY (link_id, kind)
);
CREATE TRIGGER maker_link_events_append_only BEFORE UPDATE OR DELETE ON maker_link_events
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- D1: one open context per browsing session, so the first valid link wins until it is used, discarded or 30 days old.
CREATE TABLE referral_contexts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  link_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  token_digest text NOT NULL UNIQUE CHECK (token_digest ~ '^[0-9a-f]{64}$'),
  session_digest text NOT NULL CHECK (session_digest ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK (state IN ('open', 'consumed', 'discarded', 'expired')),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  closed_at timestamptz,
  CONSTRAINT referral_contexts_link FOREIGN KEY (link_id, maker_id) REFERENCES maker_links (id, maker_id),
  CONSTRAINT referral_contexts_owner UNIQUE (id, link_id, maker_id),
  CONSTRAINT referral_contexts_window CHECK (expires_at = created_at + INTERVAL '720 hours'),
  CONSTRAINT referral_contexts_closed CHECK ((state = 'open') = (closed_at IS NULL))
);
CREATE UNIQUE INDEX referral_contexts_first_wins ON referral_contexts (session_digest) WHERE state = 'open';
CREATE INDEX referral_contexts_due ON referral_contexts (expires_at) WHERE state = 'open';
-- The lock makes a context and a concurrent revocation take turns.
CREATE FUNCTION plan05_context_link_live() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM maker_links l WHERE l.id = NEW.link_id AND l.status = 'active' AND l.issued_at <= NEW.created_at FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'referral link is not active'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER referral_contexts_link_live BEFORE INSERT ON referral_contexts
  FOR EACH ROW EXECUTE FUNCTION plan05_context_link_live();
CREATE FUNCTION plan05_context_closes_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state <> 'open' THEN RAISE EXCEPTION 'referral context is already closed'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER referral_contexts_guard BEFORE UPDATE ON referral_contexts
  FOR EACH ROW EXECUTE FUNCTION plan05_guard_columns('{state,closed_at}');
CREATE TRIGGER referral_contexts_once BEFORE UPDATE ON referral_contexts
  FOR EACH ROW EXECUTE FUNCTION plan05_context_closes_once();

-- The original pair. identity_digest is a keyed digest of the verified identity, so a re-created account earns no second one.
CREATE TABLE customer_acquisitions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL CONSTRAINT customer_acquisitions_customer UNIQUE REFERENCES persons(id),
  maker_id uuid NOT NULL REFERENCES makers(id),
  link_id uuid NOT NULL,
  context_id uuid NOT NULL CONSTRAINT customer_acquisitions_context UNIQUE,
  identity_digest text NOT NULL CONSTRAINT customer_acquisitions_identity UNIQUE CHECK (identity_digest ~ '^[0-9a-f]{64}$'),
  signup_ref text NOT NULL CHECK (btrim(signup_ref) <> ''),
  created_at timestamptz NOT NULL,
  CONSTRAINT customer_acquisitions_source FOREIGN KEY (context_id, link_id, maker_id)
    REFERENCES referral_contexts (id, link_id, maker_id),
  CONSTRAINT customer_acquisitions_owner UNIQUE (id, customer_id)
);
CREATE INDEX customer_acquisitions_maker ON customer_acquisitions (maker_id, created_at);
CREATE TRIGGER customer_acquisitions_append_only BEFORE UPDATE OR DELETE ON customer_acquisitions
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- The highest version is the pair in force: its maker and the account that holds it. An authorized correction appends. A
-- merge moves the pair to the surviving account. A void leaves no maker.
CREATE TABLE acquisition_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  acquisition_id uuid NOT NULL REFERENCES customer_acquisitions(id),
  version int NOT NULL CHECK (version > 0),
  previous_version int GENERATED ALWAYS AS (NULLIF(version - 1, 0)) STORED,
  kind text NOT NULL CHECK (kind IN ('acquired', 'corrected', 'merged', 'voided')),
  maker_id uuid REFERENCES makers(id),
  customer_id uuid NOT NULL REFERENCES persons(id),
  actor_id uuid REFERENCES persons(id),
  reason text CHECK (btrim(reason) <> ''),
  evidence_ref text CHECK (btrim(evidence_ref) <> ''),
  at timestamptz NOT NULL,
  CONSTRAINT acquisition_events_version UNIQUE (acquisition_id, version),
  CONSTRAINT acquisition_events_maker UNIQUE (acquisition_id, version, maker_id),
  CONSTRAINT acquisition_events_chain FOREIGN KEY (acquisition_id, previous_version)
    REFERENCES acquisition_events (acquisition_id, version),
  CONSTRAINT acquisition_events_opening CHECK ((version = 1) = (kind = 'acquired')),
  CONSTRAINT acquisition_events_void CHECK ((kind = 'voided') = (maker_id IS NULL)),
  CONSTRAINT acquisition_events_authority CHECK (kind = 'acquired' OR num_nonnulls(actor_id, reason, evidence_ref) = 3)
);
CREATE INDEX acquisition_events_customer ON acquisition_events (customer_id);
CREATE TRIGGER acquisition_events_append_only BEFORE UPDATE OR DELETE ON acquisition_events
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Every account whose orders belong to the pair: the original one and any joined by a merge. An order keeps the account that
-- placed it, so an order in progress during a merge still finds its pair, and so does the first order's anniversary.
CREATE TABLE acquisition_accounts (
  acquisition_id uuid NOT NULL,
  customer_id uuid NOT NULL REFERENCES persons(id),
  added_version int NOT NULL,
  PRIMARY KEY (acquisition_id, customer_id),
  CONSTRAINT acquisition_accounts_event FOREIGN KEY (acquisition_id, added_version) REFERENCES acquisition_events (acquisition_id, version)
);
CREATE FUNCTION plan05_account_added() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM acquisition_events e WHERE e.acquisition_id = NEW.acquisition_id AND e.version = NEW.added_version
    AND (e.kind = 'merged' OR (e.kind = 'acquired' AND e.customer_id = NEW.customer_id))) THEN
    RAISE EXCEPTION 'an account joins a pair only at signup or by a merge';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER acquisition_accounts_added BEFORE INSERT ON acquisition_accounts
  FOR EACH ROW EXECUTE FUNCTION plan05_account_added();
CREATE TRIGGER acquisition_accounts_append_only BEFORE UPDATE OR DELETE ON acquisition_accounts
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
ALTER TABLE acquisition_events ADD CONSTRAINT acquisition_events_account FOREIGN KEY (acquisition_id, customer_id)
  REFERENCES acquisition_accounts (acquisition_id, customer_id) DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION plan05_acquisition_opened() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM acquisition_events e
    WHERE e.acquisition_id = NEW.id AND e.version = 1 AND (e.maker_id, e.customer_id) = (NEW.maker_id, NEW.customer_id)) THEN
    RAISE EXCEPTION 'acquisition has no matching opening event';
  END IF;
  PERFORM 1 FROM referral_contexts c JOIN maker_links l ON l.id = c.link_id
    WHERE c.id = NEW.context_id AND c.state = 'consumed' AND NEW.created_at >= c.created_at AND NEW.created_at < c.expires_at
      AND (l.revoked_at IS NULL OR l.revoked_at > NEW.created_at)
    FOR SHARE OF l;
  IF NOT FOUND THEN RAISE EXCEPTION 'acquisition has no verified referral at signup'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER customer_acquisitions_opened AFTER INSERT ON customer_acquisitions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION plan05_acquisition_opened();

-- One current maker per account, across merges. The lock makes concurrent writers for one account take turns.
CREATE FUNCTION plan05_lock_account() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('plan05-acquisition:' || NEW.customer_id, 0));
  RETURN NEW;
END $$;
CREATE TRIGGER acquisition_events_lock BEFORE INSERT ON acquisition_events
  FOR EACH ROW EXECUTE FUNCTION plan05_lock_account();
CREATE FUNCTION plan05_one_current_pair() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT count(*) FROM acquisition_events e WHERE e.customer_id = NEW.customer_id AND e.maker_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM acquisition_events later WHERE later.acquisition_id = e.acquisition_id AND later.version > e.version)) > 1 THEN
    RAISE EXCEPTION 'account already has a current maker';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER acquisition_events_one_pair AFTER INSERT ON acquisition_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION plan05_one_current_pair();

-- Dated plan facts. Plan 06 owns billing. Overlapping or contradictory facts are kept, for review before a money decision.
CREATE TABLE entitlement_facts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source text NOT NULL CHECK (btrim(source) <> ''),
  source_event_id text NOT NULL CHECK (btrim(source_event_id) <> ''),
  entitlement_ref text NOT NULL CHECK (btrim(entitlement_ref) <> ''),
  revision int NOT NULL CHECK (revision > 0),
  previous_revision int GENERATED ALWAYS AS (NULLIF(revision - 1, 0)) STORED,
  maker_id uuid NOT NULL REFERENCES makers(id),
  plan text NOT NULL CHECK (plan IN ('basic', 'premium')),
  effective_from timestamptz NOT NULL,
  effective_to timestamptz,
  recorded_at timestamptz NOT NULL,
  CONSTRAINT entitlement_facts_source UNIQUE (source, source_event_id),
  CONSTRAINT entitlement_facts_revision UNIQUE (maker_id, source, entitlement_ref, revision),
  CONSTRAINT entitlement_facts_chain FOREIGN KEY (maker_id, source, entitlement_ref, previous_revision)
    REFERENCES entitlement_facts (maker_id, source, entitlement_ref, revision),
  CONSTRAINT entitlement_facts_plan UNIQUE (id, maker_id, plan),
  CONSTRAINT entitlement_facts_interval CHECK (effective_to > effective_from)
);
CREATE INDEX entitlement_facts_maker_time ON entitlement_facts (maker_id, effective_from);
CREATE TRIGGER entitlement_facts_append_only BEFORE UPDATE OR DELETE ON entitlement_facts
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
