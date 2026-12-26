-- P06-02. Each stage has one append-only fact per immutable offer version.
CREATE UNIQUE INDEX subscription_offer_action_once ON audit_events (subject_id, action)
  WHERE subject_type = 'subscription_offer'
    AND action IN ('subscription_offer.draft','subscription_offer.approve','subscription_offer.publish','subscription_offer.retire');

-- The command takes the exclusive side before writing any catalog changes.
-- Even an agreement INSERT after a stale preview must wait for retirement.
CREATE FUNCTION subscription_guard_retired_offer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('subscription_offer_catalog', 0));
  IF EXISTS (SELECT 1 FROM audit_events WHERE subject_type='subscription_offer'
             AND subject_id=NEW.offer_id AND action='subscription_offer.retire') THEN
    RAISE EXCEPTION 'retired subscription offer' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER subscription_guard_retired_offer BEFORE INSERT ON subscription_agreements
  FOR EACH ROW EXECUTE FUNCTION subscription_guard_retired_offer();
