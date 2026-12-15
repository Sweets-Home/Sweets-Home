-- Immutable proposals and events. A vote is bound to one person, grant, phase and digest.
CREATE TABLE governance_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_key text NOT NULL,
  proposed_by uuid NOT NULL REFERENCES persons(id),
  grant_id uuid NOT NULL REFERENCES role_grants(id),
  market_id uuid REFERENCES markets(id),
  subject_person_id uuid REFERENCES persons(id),
  previous_request_id uuid REFERENCES governance_requests(id),
  terms jsonb NOT NULL CHECK (jsonb_typeof(terms)='object'
    AND terms ? 'action' AND terms->>'action' IN ('grant','revoke','platform_bank','refund_limit','suspend')),
  proposed_at timestamptz NOT NULL,
  CHECK (subject_person_id IS DISTINCT FROM proposed_by)
);
CREATE INDEX governance_subject ON governance_requests(subject_key);
CREATE TRIGGER governance_requests_retain BEFORE UPDATE OR DELETE ON governance_requests
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE governance_events (
  sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id uuid NOT NULL REFERENCES governance_requests(id),
  phase text NOT NULL CHECK (phase IN ('initial','joint_reconsideration')),
  kind text NOT NULL CHECK (kind IN ('response','appeal','vote','execution')),
  actor_id uuid REFERENCES persons(id),
  grant_id uuid REFERENCES role_grants(id),
  grant_expires_at timestamptz,
  terms_hash text NOT NULL CHECK (terms_hash ~ '^[0-9a-f]{64}$'),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload)='object'),
  occurred_at timestamptz NOT NULL,
  CHECK ((kind='execution')=(actor_id IS NULL)),
  CHECK ((kind='vote')=(grant_id IS NOT NULL)),
  CHECK ((kind<>'response' OR phase='initial') AND (kind<>'appeal' OR phase='joint_reconsideration'))
);
CREATE UNIQUE INDEX governance_one_signature ON governance_events(request_id,phase,actor_id) WHERE kind='vote';
CREATE UNIQUE INDEX governance_one_effect ON governance_events(request_id,phase,kind) WHERE kind<>'vote';
CREATE TRIGGER governance_events_retain BEFORE UPDATE OR DELETE ON governance_events
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- A reversal may release only the restriction that its original decision placed.
ALTER TABLE makers ADD COLUMN suspension_request_id uuid REFERENCES governance_requests(id);
ALTER TABLE makers ADD CONSTRAINT governance_restriction CHECK (suspension_request_id IS NULL OR status='restricted');
