-- P03-07 · The price difference of an agreed change is settled apart from the order's own payment.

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
