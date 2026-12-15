-- Trusted synthetic observations. No destination, approval or balance is seeded.
CREATE TABLE payout_destinations (
  reference text PRIMARY KEY CHECK (btrim(reference)<>''),
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  currency char(3) NOT NULL,
  account text NOT NULL CHECK (btrim(account)<>''),
  destination text NOT NULL CHECK (btrim(destination)<>''),
  verified boolean NOT NULL,
  observed_at timestamptz NOT NULL,
  FOREIGN KEY (maker_id,market_id) REFERENCES makers(id,market_id),
  UNIQUE (maker_id,market_id,currency,observed_at)
);

-- Bind as soon as the reservation exists, including before it has a job.
-- A standalone scheduled batch is bound when first queued through this adapter.
CREATE TABLE payout_batch_bindings (
  batch_id uuid PRIMARY KEY REFERENCES payout_batches(id)
);

-- One verified provider outcome per batch. Bank reconciliation is separate.
CREATE TABLE payout_settlements (
  batch_id uuid PRIMARY KEY REFERENCES payout_batch_bindings(batch_id),
  attempt_id uuid NOT NULL UNIQUE,
  payout_ref text NOT NULL UNIQUE REFERENCES payout_recovery_groups(payout_ref) DEFERRABLE INITIALLY DEFERRED,
  paid_event bigint NOT NULL UNIQUE REFERENCES payout_execution_events(ordinal),
  observed_at timestamptz NOT NULL,
  FOREIGN KEY (batch_id,attempt_id) REFERENCES payout_execution_commands(allocation_id,attempt_id)
);

-- Proceeds already include sealed pre-payout adjustments. Only the cash
-- portion leaves processor clearing. The offset pays an older receivable.
CREATE TABLE payout_settlement_lines (
  batch_id uuid NOT NULL REFERENCES payout_settlements(batch_id),
  payable_id uuid PRIMARY KEY REFERENCES payables(id),
  event_id text NOT NULL UNIQUE REFERENCES payout_recovery_events(event_id) DEFERRABLE INITIALLY DEFERRED,
  proceeds_minor bigint NOT NULL CHECK (proceeds_minor > 0),
  offset_minor bigint NOT NULL CHECK (offset_minor BETWEEN 0 AND proceeds_minor)
);
CREATE INDEX payout_settlement_batch ON payout_settlement_lines(batch_id);

CREATE FUNCTION assert_payout_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM payout_batches b
    JOIN payout_executions x ON x.allocation_id=b.id
    JOIN payout_execution_events e ON e.ordinal=NEW.paid_event AND e.allocation_id=b.id
    JOIN payout_recovery_groups g ON g.payout_ref=NEW.payout_ref
    WHERE b.id=NEW.batch_id AND e.event->>'kind'='paid' AND e.attempt_id=NEW.attempt_id
      AND e.payout_ref=g.payout_ref AND e.recorded_at=NEW.observed_at AND g.paid_at=NEW.observed_at
      AND (g.maker_id,g.market_id,g.currency,g.account,g.amount_minor)=(b.maker_id,b.market_id,b.currency,x.account,b.net_minor)
      AND (x.maker_id,x.market_id,x.currency,x.amount_minor)=(b.maker_id,b.market_id,b.currency,b.net_minor)
      AND (b.offset_ref IS NULL OR EXISTS (
        SELECT 1 FROM payout_recovery_events r WHERE r.event->>'claimId'=b.offset_ref
          AND r.event->>'kind'='collected' AND (r.event->>'amountMinor')::bigint=b.offset_minor
          AND r.event->>'balanceRef'='offset:' || NEW.payout_ref))
      AND NOT EXISTS (
        SELECT FROM payout_items i WHERE i.batch_id=b.id AND i.payable_id IS NOT NULL
          AND NOT EXISTS (SELECT FROM payout_settlement_lines l WHERE l.batch_id=b.id AND l.payable_id=i.payable_id))
      AND EXISTS (
        SELECT FROM payout_settlement_lines l
        JOIN payout_items i ON i.batch_id=b.id AND i.payable_id=l.payable_id
        JOIN payout_recovery_events r ON r.event_id=l.event_id AND r.event->>'payoutRef'=NEW.payout_ref
          AND r.event->>'payableId'=l.payable_id::text
        JOIN journals j ON j.id=r.journal_id AND j.economic_event_key='payout-paid:' || l.payable_id::text
        WHERE l.batch_id=b.id HAVING count(*)=(SELECT count(*) FROM payout_settlement_lines WHERE batch_id=b.id)
          AND sum(l.proceeds_minor-l.offset_minor)=b.net_minor AND sum(l.offset_minor)=b.offset_minor)
  ) THEN RAISE EXCEPTION 'unverified or incomplete payout settlement'; END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER payout_settlement_complete AFTER INSERT ON payout_settlements
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION assert_payout_settlement();

-- A line must refer to one of the group's sealed payables. All positions are
-- occupied after the deferred completeness check, including on later inserts.
CREATE FUNCTION assert_settlement_item() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM payout_items WHERE batch_id=NEW.batch_id AND payable_id=NEW.payable_id)
    THEN RAISE EXCEPTION 'invalid payout settlement payable'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payout_settlement_member BEFORE INSERT ON payout_settlement_lines
  FOR EACH ROW EXECUTE FUNCTION assert_settlement_item();
CREATE TRIGGER payout_destinations_immutable BEFORE UPDATE OR DELETE ON payout_destinations
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER payout_batch_bindings_immutable BEFORE UPDATE OR DELETE ON payout_batch_bindings
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER payout_settlements_immutable BEFORE UPDATE OR DELETE ON payout_settlements
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER payout_settlement_lines_immutable BEFORE UPDATE OR DELETE ON payout_settlement_lines
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
