-- P03-07 · The price difference of an agreed change is settled apart from the order's own payment.
SET LOCAL lock_timeout = '5s'; -- as in 036: give up and change nothing rather than queue in front of live traffic

-- When the customer's time to pay the difference ends. It is set by the last approval.
ALTER TABLE revision_settlements ADD COLUMN retry_deadline_at timestamptz;
DROP TRIGGER revision_settlements_identity ON revision_settlements;
CREATE TRIGGER revision_settlements_identity BEFORE UPDATE ON revision_settlements FOR EACH ROW EXECUTE FUNCTION
  plan03_guard_columns('{state,evidence,updated_at,provider,provider_account,environment,provider_ref,journal_id,retry_deadline_at}',
    '{operation_id,settled_at}');

-- An extra payment names its settlement from the moment it is created. NULL is a payment for the order itself.
ALTER TABLE payment_attempts ADD COLUMN revision_settlement_id uuid REFERENCES revision_settlements(id);
CREATE INDEX payment_attempts_revision ON payment_attempts (revision_settlement_id) WHERE revision_settlement_id IS NOT NULL;

-- An extra payment is exactly the difference of the change the order is waiting for, and never takes store credit. Every other payment
-- keeps the rule of migration 025, unchanged.
DROP TRIGGER credit_tender_guard ON payment_attempts;
CREATE TRIGGER credit_tender_guard BEFORE INSERT ON payment_attempts
  FOR EACH ROW WHEN (NEW.revision_settlement_id IS NULL) EXECUTE FUNCTION protect_credit_tender();

CREATE FUNCTION protect_revision_payment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM seller_orders WHERE id = NEW.seller_order_id FOR NO KEY UPDATE;
  IF NEW.credit_reservation_id IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM revision_settlements s
    JOIN order_revisions r ON r.id = s.revision_id AND r.state = 'settling'
    JOIN seller_orders o ON o.id = s.seller_order_id AND o.status IN ('confirmed', 'completed')
    WHERE s.id = NEW.revision_settlement_id AND s.seller_order_id = NEW.seller_order_id AND s.currency = NEW.currency
      AND s.amount_minor = NEW.amount_minor AND s.operation_id = NEW.operation_id AND s.state NOT IN ('succeeded', 'failed')
  ) THEN
    RAISE EXCEPTION 'extra payment does not match an agreed change';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER revision_payment_guard BEFORE INSERT ON payment_attempts
  FOR EACH ROW WHEN (NEW.revision_settlement_id IS NOT NULL) EXECUTE FUNCTION protect_revision_payment();

-- A refund for less food that failed at the bank, after the original food was handed over or had left, is no longer owed. It takes
-- nothing from the payment, unless the bank reports later that it was paid after all.
CREATE FUNCTION refund_dropped(reservation uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM revision_settlement_links l
    JOIN revision_settlements s ON s.id = l.settlement_id AND s.state = 'failed'
    JOIN journals j ON j.economic_event_key = 'revision-dropped:' || s.revision_id AND j.kind = 'revision_reduction_dropped'
    WHERE l.refund_reservation_id = reservation)
  AND NOT EXISTS (
    SELECT 1 FROM refunds r JOIN payment_reconciliation_exceptions e ON e.reason = 'refund_success_after_failure'
      AND (e.provider, e.provider_account, e.environment, e.provider_object_id) = (r.provider, r.provider_account, r.environment, r.provider_object_id)
    WHERE r.reservation_id = reservation)
$$;

-- Migration 025, with one difference: a dropped refund is left out. The card part is counted by itself, because a refund made while a
-- dropped one still counted may have used store credit first. Without a dropped refund both ways give the same result.
CREATE OR REPLACE FUNCTION protect_refund_tender() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  card int;
  claim uuid;
  credit int := 0;
  reserved bigint;
  card_reserved bigint;
BEGIN
  SELECT amount_minor,credit_reservation_id INTO card,claim FROM payment_attempts
    WHERE id=NEW.payment_attempt_id;
  IF claim IS NULL THEN
    IF NEW.credit_minor<>0 THEN RAISE EXCEPTION 'no credit contribution'; END IF;
    RETURN NEW;
  END IF;
  PERFORM 1 FROM payment_attempts WHERE id=NEW.payment_attempt_id AND status='succeeded' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'mixed capture not settled'; END IF;
  SELECT COALESCE(sum(amount_minor),0),COALESCE(sum(amount_minor-credit_minor),0) INTO reserved,card_reserved FROM refund_reservations
    WHERE payment_attempt_id=NEW.payment_attempt_id AND NOT refund_dropped(id);
  IF EXISTS (SELECT 1 FROM journals WHERE economic_event_key='capture:'||NEW.payment_attempt_id
      AND kind='capture' AND seller_order_id=NEW.seller_order_id) THEN
    SELECT amount_minor INTO STRICT credit FROM mixed_order_credit WHERE id=claim AND seller_order_id=NEW.seller_order_id;
  END IF;
  IF reserved+NEW.amount_minor>card::bigint+credit
     OR NEW.credit_minor<>GREATEST(0,NEW.amount_minor-GREATEST(0,card-card_reserved)) THEN
    RAISE EXCEPTION 'invalid mixed refund allocation';
  END IF;
  RETURN NEW;
END $$;

-- Migration 025, with the same difference: returned store credit waits for every card refund that is still owed, not for a dropped one.
CREATE OR REPLACE FUNCTION protect_credit_return() RETURNS trigger LANGUAGE plpgsql AS $$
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
        SELECT 1 FROM refund_reservations x WHERE x.payment_attempt_id=a.id AND x.amount_minor>x.credit_minor AND NOT refund_dropped(x.id)
          AND NOT EXISTS (SELECT 1 FROM refunds r JOIN journals s ON s.economic_event_key='refund:'||x.id
            AND s.kind='refund_settled' AND s.provider_ref=r.provider_object_id
            WHERE r.reservation_id=x.id AND r.status='settled' AND r.provider='fake'
              AND r.provider_account=claim.mixed_account AND r.environment='test')
      )
  ) THEN RAISE EXCEPTION 'invalid credit return settlement'; END IF;
  RETURN NEW;
END $$;

-- Checked at commit: an extra payment without its settlement link could never be found, returned or counted.
CREATE FUNCTION assert_revision_payment_linked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM revision_settlement_links
      WHERE settlement_id = NEW.revision_settlement_id AND payment_attempt_id = NEW.id) THEN
    RAISE EXCEPTION 'extra payment % is not linked to its settlement', NEW.id;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER revision_payment_linked AFTER INSERT ON payment_attempts
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.revision_settlement_id IS NOT NULL)
  EXECUTE FUNCTION assert_revision_payment_linked();

-- A change agreed before this migration has no settlement, so nothing would ever finish it. It gets one whose time ended when it was
-- agreed. The worker then ends the change in the usual way: nothing is charged or refunded, the extra food is released and both sides
-- are told. Both can agree on a new change.
WITH unfinished AS (
  SELECT r.id, r.seller_order_id, r.market_id, r.currency, r.delta_minor, ARRAY[r.customer_id, m.person_id] AS people,
    v.actor_id, COALESCE(v.decided_at, r.created_at) AS agreed_at, gen_random_uuid() AS operation_id, gen_random_uuid() AS settlement_id
  FROM order_revisions r JOIN makers m ON m.id = r.maker_id
  LEFT JOIN LATERAL (SELECT actor_id, decided_at FROM revision_votes WHERE revision_id = r.id ORDER BY decided_at DESC LIMIT 1) v ON true
  WHERE r.state = 'settling' AND NOT EXISTS (SELECT 1 FROM revision_settlements WHERE revision_id = r.id)
), operation AS (
  INSERT INTO operations (id, kind, subject_id, visible_to, status, created_at, updated_at)
  SELECT operation_id, 'order.change_settlement', seller_order_id, people, 'pending', agreed_at, agreed_at FROM unfinished
), settlement AS (
  INSERT INTO revision_settlements (id, revision_id, seller_order_id, market_id, currency, amount_minor, operation_key, operation_id, state, actor_id,
    created_at, updated_at, retry_deadline_at)
  SELECT settlement_id, id, seller_order_id, market_id, currency, delta_minor, 'revision:' || id, operation_id, 'pending', actor_id, agreed_at, agreed_at, agreed_at FROM unfinished
)
INSERT INTO jobs (kind, operation_key, payload, status, due_at, max_attempts, created_at, updated_at)
SELECT 'revision.settle', 'revision.settle:' || settlement_id || ':start', jsonb_build_object('orderId', seller_order_id, 'settlementId', settlement_id),
  'ready', agreed_at, 20, agreed_at, agreed_at FROM unfinished;
