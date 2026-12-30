-- P03-12, decision 2: when a preorder policy was really recorded. `created_at` is what its author entered, and the checks of 034 compare
-- only what was entered. From here on the database writes its own time next to it, whatever the statement says.
-- This shows a policy that was dated back. It does not prevent one: `created_at` and `effective_at` are accepted as before.
-- Rows that already exist keep NULL, which means unknown. Nothing here is read by the application.
-- 045 was merged first and shares nothing with this file, so the order of the two makes no difference.
SET LOCAL lock_timeout = '5s';

ALTER TABLE preorder_policies ADD COLUMN recorded_at timestamptz;

CREATE FUNCTION record_preorder_policy_time() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.recorded_at := clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER preorder_policies_recorded BEFORE INSERT ON preorder_policies
  FOR EACH ROW EXECUTE FUNCTION record_preorder_policy_time();
