-- One immutable reservation consumes the balance after the ordered earnings
-- slices. A null list retains 017's original full-payable and adjustment shape.
-- This only establishes conservation. Scheduling policy, holds, refund review
-- and authorization must still be checked by the application before use.
ALTER TABLE payout_items ADD COLUMN subscription_allocation_ids uuid[];

-- The three writers share their last lock, never taking the maker or order
-- lock from a trigger. A separate query after the wait needs a fresh snapshot.
-- PostgreSQL treats READ UNCOMMITTED as READ COMMITTED.
CREATE FUNCTION lock_subscription_payout_source(source_id uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('transaction_isolation') NOT IN ('read committed','read uncommitted') THEN
    RAISE EXCEPTION 'payout evidence needs a fresh read after acquiring the payable lock' USING ERRCODE='25000';
  END IF;
  PERFORM id FROM payables WHERE id=source_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payout payable missing' USING ERRCODE='23514';
  END IF;
END $$;

CREATE FUNCTION subscription_source_already_paid(source_id uuid) RETURNS boolean LANGUAGE sql VOLATILE AS $$
  SELECT EXISTS (SELECT FROM journals WHERE economic_event_key='payout-paid:' || source_id::text)
      OR EXISTS (SELECT FROM payout_recovery_events e JOIN payables p ON p.seller_order_id=e.seller_order_id
                 WHERE p.id=source_id AND e.event->>'kind'='paid')
$$;

-- Keep 039's original scope, journal, total and non-overlap checks. A later
-- allocation cannot consume any part of a scheduled or already paid source.
CREATE FUNCTION check_subscription_source_free() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM lock_subscription_payout_source(NEW.payable_id);
  IF EXISTS(SELECT FROM payout_items WHERE payable_id=NEW.payable_id)
     OR subscription_source_already_paid(NEW.payable_id) THEN
    RAISE EXCEPTION 'subscription source already reserved or paid' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER subscription_allocation_unreserved BEFORE INSERT ON subscription_allocations
  FOR EACH ROW EXECUTE FUNCTION check_subscription_source_free();

-- 041 still blocks paid imports for any consumed slice. A whole-payable
-- reservation can only be discharged through its own 023 settlement.
CREATE FUNCTION check_paid_payout_item() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  source_id uuid := (NEW.event->>'payableId')::uuid;
BEGIN
  PERFORM lock_subscription_payout_source(source_id);
  IF NOT EXISTS(SELECT FROM payables WHERE id=source_id AND seller_order_id=NEW.seller_order_id)
     OR EXISTS (
       SELECT FROM payout_items i
       WHERE i.payable_id=source_id AND NOT EXISTS (
         SELECT FROM payout_settlement_lines l JOIN payout_settlements s USING(batch_id)
         WHERE l.batch_id=i.batch_id AND l.payable_id=i.payable_id AND l.event_id=NEW.event_id
           AND s.payout_ref=NEW.event->>'payoutRef' AND l.proceeds_minor=(NEW.event->>'amountMinor')::bigint
       )
     ) THEN
    RAISE EXCEPTION 'paid import conflicts with payout source' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER subscription_check_paid_item BEFORE INSERT ON payout_recovery_events
  FOR EACH ROW WHEN (NEW.event->>'kind'='paid') EXECUTE FUNCTION check_paid_payout_item();

-- Preserve 017's scope and cutoff checks, unique payable, full original
-- availability signal and deferred batch total. Only the gross payout item
-- changes. Journal-backed adjustments remain separate positions.
CREATE OR REPLACE FUNCTION check_payout_item() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  b payout_batches%ROWTYPE;
  allocation_ids uuid[];
  consumed bigint := 0;
  part record;
BEGIN
  SELECT * INTO STRICT b FROM payout_batches WHERE id=NEW.batch_id;
  IF NEW.position > b.item_count THEN RAISE EXCEPTION 'payout batch sealed'; END IF;
  IF NEW.payable_id IS NOT NULL THEN
    PERFORM lock_subscription_payout_source(NEW.payable_id);
    IF subscription_source_already_paid(NEW.payable_id) THEN
      RAISE EXCEPTION 'payout source already paid' USING ERRCODE='23514';
    END IF;
    FOR part IN
      SELECT a.*, r.decided_at, r.recorded_at AS result_at, r.outcome, t.route
      FROM subscription_allocations a JOIN subscription_results r ON r.id=a.settlement_id
      JOIN subscription_attempts t ON t.id=r.attempt_id
      WHERE a.payable_id=NEW.payable_id ORDER BY a.offset_minor
    LOOP
      IF (part.maker_id,part.market_id,part.currency)<>(b.maker_id,b.market_id,b.currency)
         OR part.offset_minor<>consumed OR part.outcome<>'settled' OR part.route<>'earnings'
         OR part.recorded_at<>part.decided_at OR part.decided_at>b.scheduled_at
         OR part.result_at<part.decided_at OR part.result_at>b.scheduled_at THEN
        RAISE EXCEPTION 'payout subscription evidence mismatch' USING ERRCODE='23514';
      END IF;
      allocation_ids := array_append(allocation_ids,part.id);
      consumed := consumed+part.amount_minor;
    END LOOP;
    IF NEW.amount_minor<=0 OR NOT EXISTS (
      SELECT 1 FROM payables p
      JOIN seller_orders o ON o.id=p.seller_order_id AND o.market_id=b.market_id
      JOIN handoffs h ON h.seller_order_id=o.id AND h.completed_at=p.earned_at
      JOIN payout_signals s ON s.payable_id=p.id AND s.reference=NEW.availability_ref
      WHERE p.id=NEW.payable_id AND p.maker_id=b.maker_id AND p.currency=b.currency
        AND p.status='earned' AND p.eligible_at<b.cutoff_at AND p.amount_minor=consumed+NEW.amount_minor
        AND o.status='completed' AND o.payment_status='succeeded' AND o.completed_at=h.completed_at
        AND s.observed_at>=p.created_at AND s.kind='available' AND s.amount_minor>=p.amount_minor AND s.observed_at<b.cutoff_at
        AND (s.maker_id,s.market_id,s.currency)=(b.maker_id,b.market_id,b.currency)
    ) THEN RAISE EXCEPTION 'payout payable does not match' USING ERRCODE='23514'; END IF;
  END IF;
  IF NEW.subscription_allocation_ids IS DISTINCT FROM allocation_ids THEN
    RAISE EXCEPTION 'payout subscription allocation references mismatch' USING ERRCODE='23514';
  END IF;
  IF NEW.adjustment_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM maker_adjustments a JOIN seller_orders o ON o.id=a.seller_order_id
    WHERE a.id=NEW.adjustment_id AND a.maker_id=b.maker_id AND o.market_id=b.market_id
      AND a.currency=b.currency AND a.amount_minor=NEW.amount_minor AND a.journal_id IS NOT NULL
  ) THEN RAISE EXCEPTION 'payout adjustment does not match'; END IF;
  RETURN NEW;
END $$;
