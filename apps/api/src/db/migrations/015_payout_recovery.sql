-- Ordered facts for one successful, synthetic capture. Order and capture locks
-- serialize append and the existing refund allocator. No event updates a sale.
CREATE TABLE payout_recovery_events (
  sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id text NOT NULL UNIQUE,
  payment_attempt_id uuid NOT NULL,
  seller_order_id uuid NOT NULL,
  currency char(3) NOT NULL,
  actor_id uuid NOT NULL REFERENCES persons(id),
  recorded_at timestamptz NOT NULL,
  event jsonb NOT NULL,
  proof jsonb NOT NULL,
  journal_id uuid UNIQUE REFERENCES journals(id),
  FOREIGN KEY (payment_attempt_id, seller_order_id, currency)
    REFERENCES payment_attempts(id, seller_order_id, currency),
  CHECK (event ?& ARRAY['id','actor','kind'] AND event->>'id' = event_id
    AND event->>'actor' = actor_id::text),
  CHECK (event->>'kind' IN ('paid','receivable','held','released','authorized',
    'reserved','offset','collected','failed','dispute','balance','decision')),
  CHECK (event->>'kind'='decision' OR (event->>'kind' IN ('paid','receivable','collected','balance')) = (journal_id IS NOT NULL))
);
CREATE INDEX payout_recovery_by_attempt ON payout_recovery_events (payment_attempt_id,sequence);
CREATE UNIQUE INDEX payout_recovery_paid_order ON payout_recovery_events (seller_order_id)
  WHERE event->>'kind' = 'paid';
CREATE UNIQUE INDEX payout_recovery_allocation ON payout_recovery_events ((event->>'allocationRef'));
CREATE INDEX payout_recovery_paid_ref ON payout_recovery_events ((event->>'payoutRef'));
CREATE UNIQUE INDEX payout_recovery_debt ON payout_recovery_events ((event->>'refundId'))
  WHERE event->>'kind' = 'receivable';
CREATE UNIQUE INDEX payout_recovery_dispute ON payout_recovery_events ((event->>'disputeRef'))
  WHERE event->>'kind' = 'dispute';
CREATE UNIQUE INDEX payout_recovery_balance ON payout_recovery_events ((event->>'balanceRef'));
CREATE UNIQUE INDEX payout_recovery_batch ON payout_recovery_events ((event->>'batchId'));
CREATE UNIQUE INDEX payout_recovery_authorization ON payout_recovery_events ((event->>'authorizationRef'))
  WHERE event->>'kind' = 'authorized';
CREATE UNIQUE INDEX payout_recovery_use_authorization ON payout_recovery_events ((event->>'authorizationRef'))
  WHERE event->>'kind' IN ('reserved','offset');
CREATE UNIQUE INDEX payout_recovery_claim_result ON payout_recovery_events ((event->>'claimId'));
CREATE TRIGGER payout_recovery_append_only BEFORE UPDATE OR DELETE ON payout_recovery_events
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- A bank payout may cover several orders. Its immutable verified amount and
-- scope belong to the group. Each payable has a different allocation reference.
CREATE TABLE payout_recovery_groups (
  payout_ref text PRIMARY KEY,
  maker_id uuid NOT NULL REFERENCES makers(id),
  market_id uuid NOT NULL REFERENCES markets(id),
  currency char(3) NOT NULL,
  account text NOT NULL,
  paid_at timestamptz NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991)
);
CREATE TRIGGER payout_recovery_groups_append_only BEFORE UPDATE OR DELETE ON payout_recovery_groups
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Block discretionary money on the same charge, including already queued
-- attempts. Never suppress mandatory owed remedies, retrieval or settlement
-- of previously dispatched attempts. A win still requires any recorded
-- principal debit to have been returned. Actual fees are a separate obligation.
-- Both the trigger and the provider dispatch guard evaluate this in a fresh
-- statement after locking the original payment attempt.
CREATE FUNCTION manual_refund_disputed(capture uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM payout_recovery_events d
    WHERE d.payment_attempt_id = capture AND d.event->>'kind' = 'dispute'
      AND ((SELECT x.event->>'outcome' FROM payout_recovery_events x
           WHERE x.payment_attempt_id = capture AND x.event->>'kind' = 'decision'
             AND x.event->>'disputeRef' = d.event->>'disputeRef'
           ORDER BY x.sequence DESC LIMIT 1) IS DISTINCT FROM 'won'
        OR (SELECT COALESCE(sum(CASE x.event->>'type'
               WHEN 'debit' THEN (x.event->>'amountMinor')::numeric
               WHEN 'credit' THEN -(x.event->>'amountMinor')::numeric ELSE 0 END), 0)
            FROM payout_recovery_events x
            WHERE x.payment_attempt_id = capture AND x.event->>'kind' = 'balance'
              AND x.event->>'disputeRef' = d.event->>'disputeRef') <> 0)
  )
$$;

CREATE FUNCTION guard_disputed_manual_refund() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  capture uuid;
BEGIN
  IF TG_TABLE_NAME = 'refund_reservations' THEN
    IF NEW.reason <> 'manual_refund' THEN RETURN NEW; END IF;
    capture := NEW.payment_attempt_id;
  ELSE
    SELECT payment_attempt_id INTO capture FROM refund_reservations
      WHERE id = NEW.reservation_id AND reason = 'manual_refund';
    IF capture IS NULL THEN RETURN NEW; END IF;
  END IF;

  PERFORM 1 FROM payment_attempts WHERE id = capture FOR UPDATE;
  IF manual_refund_disputed(capture) THEN
    RAISE EXCEPTION 'manual refund requires dispute reconciliation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER dispute_manual_reservation BEFORE INSERT ON refund_reservations
  FOR EACH ROW EXECUTE FUNCTION guard_disputed_manual_refund();
CREATE TRIGGER dispute_manual_dispatch BEFORE UPDATE OF dispatched_at ON refunds
  FOR EACH ROW WHEN (OLD.dispatched_at IS NULL AND NEW.dispatched_at IS NOT NULL)
  EXECUTE FUNCTION guard_disputed_manual_refund();
