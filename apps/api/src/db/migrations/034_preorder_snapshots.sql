-- P03-03: a dated order sells work from a capacity slot, not ready-sale stock (founder decision, 21 December 2026), so its
-- item lines need no stock item. A ready order still must name one. Relaxing a column rewrites no row.
ALTER TABLE item_snapshots ALTER COLUMN stock_item_id DROP NOT NULL;

CREATE FUNCTION assert_snapshot_stock_by_type() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.stock_item_id IS NULL AND NOT EXISTS (
    SELECT 1 FROM seller_orders o WHERE o.id = NEW.seller_order_id AND o.order_type <> 'ready'
  ) THEN
    RAISE EXCEPTION 'a ready order line must name its stock item';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER item_snapshots_stock_by_type BEFORE INSERT ON item_snapshots
  FOR EACH ROW EXECUTE FUNCTION assert_snapshot_stock_by_type();

-- Preorder policy is configured data with a version, never a code default. A market with no row in force sells no preorders.
-- Append-only and versioned like Plan 05's tier_policies: a change is the next version in the market's chain with its own start,
-- an author and a reason. An admitted order keeps the terms it was admitted under.
CREATE TABLE preorder_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  market_id uuid NOT NULL REFERENCES markets(id),
  version int NOT NULL CHECK (version > 0),
  previous_version int GENERATED ALWAYS AS (NULLIF(version - 1, 0)) STORED,
  effective_at timestamptz NOT NULL,
  -- How long a maker has to answer, in elapsed time from when the request reaches them, capped at the latest preparation start.
  manual_response_minutes int NOT NULL CHECK (manual_response_minutes > 0),
  -- When payment must be complete. One rule exists today: the latest preparation start of the order's slot.
  payment_cutoff text NOT NULL CHECK (payment_cutoff IN ('latest_preparation_start')),
  -- How many preorders one customer may have that are not yet paid, declined, cancelled or expired.
  max_unpaid_total int NOT NULL,
  max_unpaid_per_maker int NOT NULL,
  author_id uuid NOT NULL REFERENCES persons(id),
  reason text NOT NULL CHECK (btrim(reason) <> ''), -- who decided, when, and whether confirmed; or that it is a sandbox fixture
  created_at timestamptz NOT NULL,
  CONSTRAINT preorder_policies_version UNIQUE (market_id, version),
  CONSTRAINT preorder_policies_effective UNIQUE (market_id, effective_at),
  CONSTRAINT preorder_policies_chain FOREIGN KEY (market_id, previous_version) REFERENCES preorder_policies (market_id, version),
  CONSTRAINT preorder_policies_unpaid CHECK (max_unpaid_total > 0 AND max_unpaid_per_maker > 0 AND max_unpaid_per_maker <= max_unpaid_total)
);
CREATE TRIGGER preorder_policies_append_only BEFORE UPDATE OR DELETE ON preorder_policies
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
