-- Only a new, explicit buyer election can enable mixed payment. Existing
-- reservations keep their no-card guard, including already applied ones.
ALTER TABLE credit_movements
  ADD COLUMN mixed_account text CHECK (mixed_account IS NULL OR
    (kind='reserve' AND cash_due_minor>0 AND btrim(mixed_account)<>'')),
  ADD COLUMN resume_operation_id uuid UNIQUE REFERENCES operations(id)
    CHECK (resume_operation_id IS NULL OR kind IN ('apply','release'));
ALTER TABLE payment_attempts ADD COLUMN credit_reservation_id uuid REFERENCES credit_movements(id);

-- Keep the gross remedy for CASE, owed units and authority aggregation.
-- Only amount_minor - credit_minor may ever reach a payment provider.
ALTER TABLE refund_reservations ADD COLUMN credit_minor int NOT NULL DEFAULT 0
  CHECK (credit_minor BETWEEN 0 AND amount_minor);

-- Cancellations and split refunds are deterministic returns, never new F7
-- awards or signatures by the original buyer or Finance approver.
CREATE TABLE credit_tender_returns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reservation_id uuid NOT NULL REFERENCES credit_movements(id),
  refund_reservation_id uuid UNIQUE REFERENCES refund_reservations(id),
  kind text NOT NULL CHECK (kind IN ('release','cancel','refund')),
  amount_minor int NOT NULL CHECK (amount_minor>0),
  journal_id uuid UNIQUE REFERENCES journals(id),
  recorded_at timestamptz NOT NULL,
  CHECK ((kind='refund')=(refund_reservation_id IS NOT NULL)),
  CHECK ((kind='release')=(journal_id IS NULL))
);
CREATE UNIQUE INDEX credit_one_unwind ON credit_tender_returns(reservation_id) WHERE kind<>'refund';
CREATE INDEX credit_return_reservation ON credit_tender_returns(reservation_id);
CREATE TRIGGER credit_tender_returns_append_only BEFORE UPDATE OR DELETE ON credit_tender_returns
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Keep this evidence after cancellation so an eventual late card capture can
-- still be recognized and returned without funding a sale a second time.
CREATE VIEW mixed_order_credit AS
  SELECT r.id, r.seller_order_id, r.amount_minor, r.cash_due_minor, r.mixed_account, r.customer_id
  FROM credit_movements r
  JOIN credit_movements a ON a.reservation_id=r.id AND a.kind='apply'
    AND (a.seller_order_id,a.customer_id,a.market_id,a.currency,a.amount_minor,a.cash_due_minor)=
        (r.seller_order_id,r.customer_id,r.market_id,r.currency,r.amount_minor,r.cash_due_minor)
  JOIN seller_orders o ON o.id=r.seller_order_id AND o.customer_id=r.customer_id
    AND o.market_id=r.market_id AND o.currency=r.currency AND o.total_minor=r.amount_minor+r.cash_due_minor
  JOIN journals j ON j.id=a.journal_id AND j.kind='credit_apply' AND j.seller_order_id=o.id AND j.currency=o.currency
  WHERE r.kind='reserve' AND r.mixed_account IS NOT NULL
    AND EXISTS (SELECT 1 FROM postings p WHERE p.journal_id=j.id AND p.owner_id=r.customer_id
      AND p.account='liability:platform_purchase_credit' AND p.amount_minor=-r.amount_minor)
    AND EXISTS (SELECT 1 FROM postings p WHERE p.journal_id=j.id AND p.owner_id=r.customer_id
      AND p.account='liability:customer_credit' AND p.amount_minor=r.amount_minor);

CREATE OR REPLACE FUNCTION protect_credit_tender() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM seller_orders WHERE id=NEW.seller_order_id FOR NO KEY UPDATE;
  IF NEW.credit_reservation_id IS NULL THEN
    IF EXISTS (SELECT 1 FROM committed_order_credit WHERE seller_order_id=NEW.seller_order_id) THEN
      RAISE EXCEPTION 'credit tender requires checkout integration';
    END IF;
  ELSIF NEW.provider<>'fake' OR NEW.environment<>'test' OR NEW.currency<>'USD' OR NOT EXISTS (
    SELECT 1 FROM mixed_order_credit m
      JOIN seller_orders o ON o.id=m.seller_order_id AND o.status='accepted'
        AND o.payment_operation_id=NEW.operation_id AND o.cancel_requested_at IS NULL
      JOIN payment_customers pc ON pc.person_id=m.customer_id AND pc.provider='fake' AND pc.customer_ref=NEW.customer_ref
      JOIN payment_methods pm ON pm.person_id=m.customer_id AND pm.payment_method_ref=NEW.payment_method_ref
      WHERE m.id=NEW.credit_reservation_id AND m.seller_order_id=NEW.seller_order_id
        AND m.cash_due_minor=NEW.amount_minor AND m.mixed_account=NEW.provider_account
        AND NOT EXISTS (SELECT 1 FROM credit_tender_returns t WHERE t.reservation_id=m.id)
  ) THEN
    RAISE EXCEPTION 'invalid mixed credit attempt';
  END IF;
  RETURN NEW;
END $$;

-- Defense in depth under the same capture lock as the allocator. A late
-- capture to return never funded the sale and has no credit component.
CREATE FUNCTION protect_refund_tender() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  card int;
  claim uuid;
  credit int := 0;
  reserved bigint;
BEGIN
  SELECT amount_minor,credit_reservation_id INTO card,claim FROM payment_attempts
    WHERE id=NEW.payment_attempt_id;
  IF claim IS NULL THEN
    IF NEW.credit_minor<>0 THEN RAISE EXCEPTION 'no credit contribution'; END IF;
    RETURN NEW;
  END IF;
  PERFORM 1 FROM payment_attempts WHERE id=NEW.payment_attempt_id AND status='succeeded' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'mixed capture not settled'; END IF;
  SELECT COALESCE(sum(amount_minor),0) INTO reserved FROM refund_reservations
    WHERE payment_attempt_id=NEW.payment_attempt_id;
  IF EXISTS (SELECT 1 FROM journals WHERE economic_event_key='capture:'||NEW.payment_attempt_id
      AND kind='capture' AND seller_order_id=NEW.seller_order_id) THEN
    SELECT amount_minor INTO STRICT credit FROM mixed_order_credit WHERE id=claim AND seller_order_id=NEW.seller_order_id;
  END IF;
  IF reserved+NEW.amount_minor>card::bigint+credit
     OR NEW.credit_minor<>GREATEST(0,NEW.amount_minor-GREATEST(0,card-reserved)) THEN
    RAISE EXCEPTION 'invalid mixed refund allocation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER refund_tender_guard BEFORE INSERT ON refund_reservations
  FOR EACH ROW EXECUTE FUNCTION protect_refund_tender();

-- A return must belong to the same mixed order, its buyer and the exact
-- credit portion. Check after obtaining the order lock, including direct
-- writes, so two different obligations cannot overdraw one application.
CREATE FUNCTION protect_credit_return() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  claim credit_movements%ROWTYPE;
  state text;
  prior bigint;
BEGIN
  SELECT * INTO STRICT claim FROM credit_movements WHERE id=NEW.reservation_id;
  SELECT status INTO state FROM seller_orders WHERE id=claim.seller_order_id
    AND customer_id=claim.customer_id AND market_id=claim.market_id AND currency=claim.currency
    AND total_minor=claim.amount_minor+claim.cash_due_minor FOR NO KEY UPDATE;
  IF NOT FOUND OR claim.kind<>'reserve' OR claim.mixed_account IS NULL
    OR EXISTS (SELECT 1 FROM credit_movements WHERE reservation_id=claim.id AND kind IN ('release','refund')) THEN
    RAISE EXCEPTION 'invalid credit return scope';
  END IF;
  SELECT COALESCE(sum(amount_minor),0) INTO prior FROM credit_tender_returns WHERE reservation_id=claim.id;
  IF prior+NEW.amount_minor>claim.amount_minor THEN RAISE EXCEPTION 'invalid credit return amount'; END IF;
  IF NEW.kind<>'refund' AND (state NOT IN ('declined','expired','canceled')
      OR NEW.amount_minor<>claim.amount_minor
      OR EXISTS (SELECT 1 FROM journals WHERE seller_order_id=claim.seller_order_id AND kind='capture')) THEN
    RAISE EXCEPTION 'invalid credit return before fulfillment';
  END IF;
  IF NEW.kind='release' THEN
    IF EXISTS (SELECT 1 FROM credit_movements WHERE reservation_id=claim.id AND kind='apply') THEN
      RAISE EXCEPTION 'invalid credit return of an application';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM mixed_order_credit WHERE id=claim.id) OR NOT EXISTS (
    SELECT 1 FROM journals j JOIN postings p ON p.journal_id=j.id
    WHERE j.id=NEW.journal_id AND j.kind='credit_tender_return' AND j.seller_order_id=claim.seller_order_id
      AND j.currency=claim.currency AND j.economic_event_key='credit-return:'||coalesce(NEW.refund_reservation_id,claim.id)
      AND p.account='liability:customer_credit' AND p.owner_id=claim.customer_id AND p.amount_minor=-NEW.amount_minor
  ) THEN RAISE EXCEPTION 'invalid credit return journal'; END IF;
  IF NEW.kind='refund' AND NOT EXISTS (
    SELECT 1 FROM refund_reservations rr JOIN payment_attempts a ON a.id=rr.payment_attempt_id
      JOIN journals j ON j.economic_event_key='capture:'||a.id AND j.kind='capture'
    WHERE rr.id=NEW.refund_reservation_id AND rr.seller_order_id=claim.seller_order_id
      AND a.credit_reservation_id=claim.id AND rr.credit_minor=NEW.amount_minor
      AND NOT EXISTS (
        SELECT 1 FROM refund_reservations x WHERE x.payment_attempt_id=a.id AND x.amount_minor>x.credit_minor
          AND NOT EXISTS (SELECT 1 FROM refunds r JOIN journals s ON s.economic_event_key='refund:'||x.id
            AND s.kind='refund_settled' AND s.provider_ref=r.provider_object_id
            WHERE r.reservation_id=x.id AND r.status='settled' AND r.provider='fake'
              AND r.provider_account=claim.mixed_account AND r.environment='test')
      )
  ) THEN RAISE EXCEPTION 'invalid credit return settlement'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER credit_return_guard BEFORE INSERT ON credit_tender_returns
  FOR EACH ROW EXECUTE FUNCTION protect_credit_return();
