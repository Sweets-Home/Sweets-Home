-- Preserve the old action set and add a separately signed execution receipt.
ALTER TABLE support_case_events DROP CONSTRAINT support_case_events_action_check,
  ADD CONSTRAINT support_case_events_action_check CHECK (action IN
    ('open','statement','assess_safety','decide','finance_review','accept','object',
     'appeal','review','close','reopen','withdraw','release','execute')),
  ADD CONSTRAINT support_case_executor CHECK (action <> 'execute' OR role = 'FIN');

-- A decided whole-line claim consumes the same immutable quantity record as an
-- objectively confirmed one. Its funding, decision and executor remain distinct.
CREATE TABLE support_case_executions (
  case_id uuid PRIMARY KEY REFERENCES support_cases(id),
  version int NOT NULL,
  owed_remedy_id uuid NOT NULL UNIQUE REFERENCES owed_remedies(id),
  journal_id uuid NOT NULL UNIQUE REFERENCES journals(id),
  FOREIGN KEY (case_id,version) REFERENCES support_case_events(case_id,version)
    DEFERRABLE INITIALLY DEFERRED
);
CREATE TRIGGER support_case_executions_append_only BEFORE UPDATE OR DELETE ON support_case_executions
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE FUNCTION verify_case_execution() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM support_cases c
    JOIN support_case_events e ON e.case_id=c.id AND e.version=NEW.version
    JOIN owed_remedies m ON m.id=NEW.owed_remedy_id AND m.seller_order_id=c.seller_order_id
    JOIN refund_reservations rr ON rr.id=m.reservation_id AND rr.seller_order_id=c.seller_order_id
    JOIN refunds r ON r.id=m.refund_id AND r.reservation_id=rr.id
    JOIN journals j ON j.id=NEW.journal_id AND j.seller_order_id=c.seller_order_id
    JOIN maker_adjustments a ON a.journal_id=j.id AND a.adjustment_key=j.economic_event_key
    WHERE c.id=NEW.case_id AND c.issue='missing_item' AND c.line_ids=ARRAY[m.line_id]
      AND e.action='execute' AND e.actor_id=m.confirmed_by AND e.state->>'status'='verifying'
      AND e.state->'decision'->>'outcome'='maker_debit'
      AND e.state->'decision'->>'owedRemedyId'=m.id::text
      AND e.state->'decision'->'executor'->>'grantId'=e.grant_id::text
      AND (e.state->'decision'->>'amountMinor')::int=m.amount_minor
      AND m.remedy_key='case-debit:' || c.id::text AND m.remedy_key=rr.remedy_key AND m.event_id IS NULL
      AND m.amount_minor=rr.amount_minor AND rr.reason='manual_refund' AND rr.currency='USD'
      AND r.attempt_no=1 AND r.provider='fake' AND r.environment='test'
      AND j.economic_event_key=m.remedy_key AND j.kind='missing_item_refund'
      AND a.amount_minor=-(m.product_minor-m.commission_minor) AND a.reason='missing_item'
  ) THEN RAISE EXCEPTION 'inconsistent case execution evidence'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER support_case_execution_scope AFTER INSERT ON support_case_executions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_case_execution();

-- A maker can independently attest to the exact whole line already charged
-- by a case. Keep the original reservation, finding and executor unchanged.
CREATE TABLE case_maker_confirmations (
  owed_remedy_id uuid PRIMARY KEY REFERENCES support_case_executions(owed_remedy_id),
  confirmed_by uuid NOT NULL REFERENCES persons(id),
  confirmed_at timestamptz NOT NULL
);
CREATE TRIGGER case_maker_confirmations_append_only BEFORE UPDATE OR DELETE ON case_maker_confirmations
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE FUNCTION verify_case_maker_confirmation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM owed_remedies m
    JOIN seller_orders o ON o.id=m.seller_order_id AND o.status='completed'
    JOIN makers k ON k.id=o.maker_id AND k.market_id=o.market_id AND k.person_id=NEW.confirmed_by
    JOIN item_snapshots i ON i.seller_order_id=o.id AND i.id=m.line_id
    WHERE m.id=NEW.owed_remedy_id AND m.kind='missing_item' AND m.event_id IS NULL
      AND m.quantity=i.quantity AND m.product_minor=i.net_minor AND m.service_fee_minor=i.service_fee_minor
      AND m.amount_minor=i.net_minor+i.service_fee_minor AND m.created_at<=NEW.confirmed_at
      AND o.tax_minor=0 AND o.customer_id<>NEW.confirmed_by AND m.confirmed_by<>NEW.confirmed_by
  ) THEN RAISE EXCEPTION 'invalid maker confirmation for case obligation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER case_maker_confirmation_scope BEFORE INSERT ON case_maker_confirmations
  FOR EACH ROW EXECUTE FUNCTION verify_case_maker_confirmation();
