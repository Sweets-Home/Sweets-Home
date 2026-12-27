-- Current standalone paid imports can discharge only a complete payable.
-- Reject the entire import (including its journal) if a subscription already
-- consumed any part. Payout and subscription writers lock the same payable
-- after the order and capture. Never acquire the maker lock in reverse here.
-- Existing immutable historical rows are untouched.
CREATE FUNCTION subscription_check_paid_import() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  source_payable uuid := (NEW.event->>'payableId')::uuid;
BEGIN
  PERFORM id FROM payables WHERE id=source_payable FOR UPDATE;
  IF EXISTS(SELECT FROM subscription_allocations WHERE payable_id=source_payable) THEN
    RAISE EXCEPTION 'payable already allocated to subscription' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER subscription_check_paid_import BEFORE INSERT ON payout_recovery_events
  FOR EACH ROW WHEN (NEW.event->>'kind'='paid') EXECUTE FUNCTION subscription_check_paid_import();

-- A reservation has a single immutable maker, currency, version and timestamp
-- in payout_batches. Bind its provider account without writing a second
-- Finance command receipt or inferring anything about prior reservations.
CREATE TABLE payout_subscription_checks (
  batch_id uuid PRIMARY KEY REFERENCES payout_batches(id),
  account text NOT NULL CHECK (btrim(account)<>'')
);
CREATE TRIGGER payout_subscription_checks_append_only BEFORE UPDATE OR DELETE
  ON payout_subscription_checks FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
