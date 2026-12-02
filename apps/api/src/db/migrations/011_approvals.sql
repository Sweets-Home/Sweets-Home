CREATE TABLE approval_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  action text NOT NULL CHECK (action IN ('manual_refund', 'goodwill_credit')),
  market_id uuid NOT NULL REFERENCES markets(id),
  subject_id uuid NOT NULL REFERENCES seller_orders(id),
  amount_minor int NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL CHECK (currency = 'USD'),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  proposed_by uuid NOT NULL REFERENCES persons(id),
  current_revision int NOT NULL DEFAULT 1 CHECK (current_revision > 0),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at timestamptz NOT NULL,
  decided_at timestamptz,
  executed_at timestamptz,
  CHECK ((status = 'pending') = (decided_at IS NULL)),
  CHECK (executed_at IS NULL OR status = 'approved')
);
CREATE INDEX approval_requests_market ON approval_requests (market_id, status, created_at, id);
CREATE INDEX approval_requests_order ON approval_requests (subject_id, status, id);

CREATE TABLE approval_terms_revisions (
  request_id uuid NOT NULL REFERENCES approval_requests(id),
  revision int NOT NULL CHECK (revision > 0),
  terms_hash text NOT NULL CHECK (terms_hash ~ '^[a-f0-9]{64}$'),
  aggregate_minor bigint NOT NULL CHECK (aggregate_minor BETWEEN 1 AND 9007199254740991),
  tier int NOT NULL CHECK (tier BETWEEN 1 AND 4),
  required_slots jsonb NOT NULL,
  terms jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (request_id, revision),
  UNIQUE (request_id, terms_hash)
);
ALTER TABLE approval_requests ADD CONSTRAINT approval_requests_current_terms
  FOREIGN KEY (id, current_revision) REFERENCES approval_terms_revisions(request_id, revision)
  DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE approval_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL,
  revision int NOT NULL,
  person_id uuid NOT NULL REFERENCES persons(id),
  slot_index int NOT NULL CHECK (slot_index >= 0),
  role text NOT NULL CHECK (role IN ('SUP', 'LEAD', 'OWN', 'FIN')),
  grant_id uuid NOT NULL REFERENCES role_grants(id),
  grant_market_id uuid REFERENCES markets(id),
  grant_expires_at timestamptz,
  CHECK (grant_expires_at IS NULL OR grant_expires_at > decided_at),
  decision text NOT NULL CHECK (decision IN ('approve', 'reject')),
  decided_at timestamptz NOT NULL,
  FOREIGN KEY (request_id, revision) REFERENCES approval_terms_revisions(request_id, revision),
  UNIQUE (request_id, revision, person_id),
  UNIQUE (request_id, revision, slot_index)
);
CREATE FUNCTION preserve_approval_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(OLD) - ARRAY['current_revision', 'status', 'decided_at', 'executed_at'])
       IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['current_revision', 'status', 'decided_at', 'executed_at'])
     OR OLD.status = 'rejected' OR OLD.executed_at IS NOT NULL
     OR NEW.current_revision NOT BETWEEN OLD.current_revision AND OLD.current_revision + 1
     OR (NEW.current_revision <> OLD.current_revision AND NEW.status <> 'pending')
     OR (OLD.status = 'approved' AND NEW.status = 'pending' AND NEW.current_revision = OLD.current_revision) THEN
    RAISE EXCEPTION 'approval request identity and terms history must be retained';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER approval_requests_preserve_identity BEFORE UPDATE ON approval_requests
  FOR EACH ROW EXECUTE FUNCTION preserve_approval_request();
CREATE TRIGGER approval_requests_retain_history BEFORE DELETE ON approval_requests
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER approval_terms_revisions_append_only BEFORE UPDATE OR DELETE ON approval_terms_revisions
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER approval_decisions_append_only BEFORE UPDATE OR DELETE ON approval_decisions
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
