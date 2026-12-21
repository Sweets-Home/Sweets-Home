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
