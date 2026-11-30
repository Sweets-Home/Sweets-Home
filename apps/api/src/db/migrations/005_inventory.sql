CREATE TABLE stock_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id uuid NOT NULL UNIQUE REFERENCES listings(id),
  maker_id uuid NOT NULL REFERENCES makers(id),
  on_hand int NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
  held int NOT NULL DEFAULT 0 CHECK (held >= 0),
  updated_at timestamptz NOT NULL,
  CHECK (held <= on_hand)
);

CREATE TABLE stock_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stock_item_id uuid NOT NULL REFERENCES stock_items(id),
  kind text NOT NULL CHECK (kind IN ('batch_add', 'correction_add', 'correction_remove', 'sale_commit', 'return_to_stock', 'waste')),
  quantity int NOT NULL CHECK (quantity > 0),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  seller_order_id uuid,
  actor_id uuid REFERENCES persons(id),
  at timestamptz NOT NULL,
  CHECK (kind NOT IN ('sale_commit', 'return_to_stock', 'waste') OR seller_order_id IS NOT NULL)
);
CREATE INDEX stock_movements_item ON stock_movements (stock_item_id, at);
CREATE UNIQUE INDEX stock_movements_one_sale ON stock_movements (seller_order_id, stock_item_id) WHERE kind = 'sale_commit';
CREATE UNIQUE INDEX stock_movements_one_disposition ON stock_movements (seller_order_id, stock_item_id) WHERE kind IN ('return_to_stock', 'waste');
CREATE TRIGGER stock_movements_append_only BEFORE UPDATE OR DELETE ON stock_movements FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- The order module will own the referenced IDs. Inventory works before that table exists.
CREATE TABLE reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stock_item_id uuid NOT NULL REFERENCES stock_items(id),
  seller_order_id uuid NOT NULL,
  quantity int NOT NULL CHECK (quantity > 0),
  status text NOT NULL CHECK (status IN ('held', 'committed', 'released')),
  created_at timestamptz NOT NULL,
  resolved_at timestamptz,
  release_reason text,
  UNIQUE (seller_order_id, stock_item_id),
  CHECK ((status = 'held') = (resolved_at IS NULL)),
  CHECK ((status = 'released') = (release_reason IS NOT NULL)),
  CHECK (release_reason IS NULL OR btrim(release_reason) <> '')
);
CREATE INDEX reservations_held ON reservations (stock_item_id) WHERE status = 'held';
