-- Order, payment and fulfillment state remain authoritative in their own modules.
CREATE TABLE support_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_order_id uuid NOT NULL REFERENCES seller_orders(id),
  issue text NOT NULL CHECK (issue IN ('missing_item','opening','safety','visible_defect','taste')),
  line_ids uuid[] NOT NULL CHECK (cardinality(line_ids) BETWEEN 1 AND 100),
  policy_version text NOT NULL,
  opened_at timestamptz NOT NULL,
  handoff_at timestamptz,
  intake_due_at timestamptz,
  maker_due_at timestamptz,
  support_due_at timestamptz NOT NULL,
  CHECK (issue = 'safety' OR handoff_at IS NOT NULL),
  CHECK (intake_due_at IS NULL OR intake_due_at > handoff_at)
);
CREATE INDEX support_cases_order ON support_cases (seller_order_id, opened_at, id);

-- The seller-order lock serializes all decisions, including different cases on one order.
-- Each revision retains both the private input and its resulting state.
CREATE TABLE support_case_events (
  case_id uuid NOT NULL REFERENCES support_cases(id),
  version int NOT NULL CHECK (version > 0),
  actor_id uuid NOT NULL REFERENCES persons(id),
  role text NOT NULL CHECK (role IN ('customer','maker','SUP','LEAD','OWN','COMP','FIN')),
  grant_id uuid REFERENCES role_grants(id),
  action text NOT NULL CHECK (action IN ('open','statement','assess_safety','decide','finance_review',
    'accept','object','appeal','review','close','reopen','withdraw','release')),
  at timestamptz NOT NULL,
  details jsonb NOT NULL CHECK (jsonb_typeof(details) = 'object'),
  state jsonb NOT NULL CHECK (jsonb_typeof(state) = 'object' AND state ? 'status'),
  PRIMARY KEY (case_id, version),
  CHECK ((version = 1) = (action = 'open')),
  CHECK ((role IN ('customer','maker')) = (grant_id IS NULL))
);
CREATE TRIGGER support_cases_append_only BEFORE UPDATE OR DELETE ON support_cases
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER support_case_events_append_only BEFORE UPDATE OR DELETE ON support_case_events
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
