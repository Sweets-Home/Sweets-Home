-- P03-FIX-2: a slot that only expired or replaced quotes refer to can be retired. It stays on record, because those quotes keep naming it,
-- but it no longer occupies its time: the maker can open other hours there, or the same ones again as a new slot.
-- Only the schema changes. No stored row is rewritten, and no slot is retired here. Servers from before this migration keep working on it.
SET LOCAL lock_timeout = '5s'; -- give up and change nothing rather than queue in front of live traffic

ALTER TABLE capacity_slots ADD COLUMN retired_at timestamptz;
-- No room, so no hold: the counters must equal the live holds and may not exceed the limit.
ALTER TABLE capacity_slots ADD CONSTRAINT capacity_slots_retired_empty CHECK (retired_at IS NULL OR limit_units = 0);

-- The same two rules as in 027, now for slots in use only.
ALTER TABLE capacity_slots DROP CONSTRAINT capacity_slots_start;
CREATE UNIQUE INDEX capacity_slots_start ON capacity_slots (maker_id, resource, starts_at) WHERE retired_at IS NULL;
ALTER TABLE capacity_slots DROP CONSTRAINT capacity_slots_no_overlap;
ALTER TABLE capacity_slots ADD CONSTRAINT capacity_slots_no_overlap EXCLUDE USING gist (
  maker_id WITH =, resource WITH =, tstzrange(starts_at, ends_at) WITH &&
) WHERE (retired_at IS NULL);

-- Retiring is final, and refused while anything but a dead quote refers to the slot. A quote is dead when its inquiry has a newer version
-- or its time has run out. A plain UPDATE does not wait for a reference that is being written, so this takes the stronger lock itself: it
-- waits for such a writer, then sees its row, and no other can arrive before the commit. The API already holds that lock.
CREATE FUNCTION guard_slot_retirement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.retired_at IS NOT NULL THEN
    RAISE EXCEPTION 'capacity slot % is retired and cannot change', OLD.id;
  END IF;
  PERFORM 1 FROM capacity_slots WHERE id = OLD.id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM slot_holds WHERE slot_id = OLD.id)
     OR EXISTS (SELECT 1 FROM revision_holds WHERE slot_id = OLD.id)
     OR EXISTS (SELECT 1 FROM order_schedule_terms WHERE slot_id = OLD.id)
     OR EXISTS (SELECT 1 FROM window_proposals WHERE slot_id = OLD.id)
     OR EXISTS (SELECT 1 FROM redelivery_terms WHERE slot_id = OLD.id)
     OR EXISTS (SELECT 1 FROM quote_versions q JOIN inquiries i ON i.id = q.inquiry_id
                WHERE q.slot_id = OLD.id AND q.version >= COALESCE(i.current_quote_version, 0) AND q.expires_at > NEW.retired_at) THEN
    RAISE EXCEPTION 'capacity slot % is still in use and cannot be retired', OLD.id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER capacity_slots_retirement BEFORE UPDATE ON capacity_slots
  FOR EACH ROW WHEN (OLD.retired_at IS NOT NULL OR NEW.retired_at IS NOT NULL) EXECUTE FUNCTION guard_slot_retirement();

-- Nothing new may refer to a retired slot. The row lock is the one the foreign key takes anyway; it waits for a calendar being saved.
CREATE FUNCTION refuse_retired_slot() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  retired timestamptz;
BEGIN
  SELECT retired_at INTO retired FROM capacity_slots WHERE id = NEW.slot_id FOR KEY SHARE;
  IF retired IS NOT NULL THEN
    RAISE EXCEPTION 'capacity slot % is retired', NEW.slot_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER slot_holds_slot_in_use BEFORE INSERT ON slot_holds
  FOR EACH ROW EXECUTE FUNCTION refuse_retired_slot();
CREATE TRIGGER revision_holds_slot_in_use BEFORE INSERT ON revision_holds
  FOR EACH ROW WHEN (NEW.slot_id IS NOT NULL) EXECUTE FUNCTION refuse_retired_slot();
CREATE TRIGGER order_schedule_terms_slot_in_use BEFORE INSERT ON order_schedule_terms
  FOR EACH ROW WHEN (NEW.slot_id IS NOT NULL) EXECUTE FUNCTION refuse_retired_slot();
CREATE TRIGGER quote_versions_slot_in_use BEFORE INSERT ON quote_versions
  FOR EACH ROW WHEN (NEW.slot_id IS NOT NULL) EXECUTE FUNCTION refuse_retired_slot();
CREATE TRIGGER window_proposals_slot_in_use BEFORE INSERT ON window_proposals
  FOR EACH ROW WHEN (NEW.slot_id IS NOT NULL) EXECUTE FUNCTION refuse_retired_slot();
CREATE TRIGGER redelivery_terms_slot_in_use BEFORE INSERT ON redelivery_terms
  FOR EACH ROW WHEN (NEW.slot_id IS NOT NULL) EXECUTE FUNCTION refuse_retired_slot();
