-- Explicit fixture inputs only. There is no rate, market default or HTTP write path.
CREATE TABLE synthetic_order_taxes (
  seller_order_id uuid PRIMARY KEY REFERENCES seller_orders(id),
  policy_version text NOT NULL CHECK (btrim(policy_version) <> ''),
  delivery_tax_minor int NOT NULL CHECK (delivery_tax_minor >= 0)
);
CREATE TABLE synthetic_line_taxes (
  seller_order_id uuid NOT NULL REFERENCES synthetic_order_taxes(seller_order_id),
  line_id uuid PRIMARY KEY REFERENCES item_snapshots(id),
  product_tax_minor int NOT NULL CHECK (product_tax_minor >= 0),
  fee_tax_minor int NOT NULL CHECK (fee_tax_minor >= 0)
);
CREATE INDEX synthetic_line_taxes_order ON synthetic_line_taxes(seller_order_id);
CREATE TRIGGER synthetic_order_taxes_append_only BEFORE UPDATE OR DELETE ON synthetic_order_taxes
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER synthetic_line_taxes_append_only BEFORE UPDATE OR DELETE ON synthetic_line_taxes
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Null components on pre-018 rows mean that the entire immutable line was refunded.
-- Preserve these rows, their IDs, and all F3 reservation and retry references.
ALTER TABLE owed_remedies
  ADD COLUMN event_id uuid,
  ADD COLUMN quantity int,
  ADD COLUMN product_minor int,
  ADD COLUMN discount_minor int,
  ADD COLUMN service_fee_minor int,
  ADD COLUMN product_tax_minor int,
  ADD COLUMN fee_tax_minor int,
  ADD COLUMN commission_minor int,
  ADD CONSTRAINT owed_remedy_components CHECK (
    (event_id IS NULL AND num_nonnulls(quantity,product_minor,discount_minor,service_fee_minor,
      product_tax_minor,fee_tax_minor,commission_minor) = 0)
    OR (num_nonnulls(quantity,product_minor,discount_minor,service_fee_minor,
      product_tax_minor,fee_tax_minor,commission_minor) = 7
      AND quantity > 0 AND product_minor >= 0 AND discount_minor >= 0 AND service_fee_minor >= 0
      AND product_tax_minor >= 0 AND fee_tax_minor >= 0 AND commission_minor BETWEEN 0 AND product_minor
      AND amount_minor = product_minor::bigint + service_fee_minor + product_tax_minor + fee_tax_minor)
  );
CREATE UNIQUE INDEX owed_remedies_whole_line ON owed_remedies (seller_order_id, line_id) WHERE event_id IS NULL;
CREATE UNIQUE INDEX owed_remedies_event ON owed_remedies (event_id) WHERE event_id IS NOT NULL;
CREATE INDEX owed_remedies_order_line ON owed_remedies (seller_order_id, line_id);
ALTER TABLE owed_remedies DROP CONSTRAINT owed_remedies_seller_order_id_line_id_key;

-- Serialize even callers outside the API. Legacy writes count as full quantity.
CREATE FUNCTION guard_owed_quantity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  line item_snapshots%ROWTYPE;
  used record;
  product_tax int;
  fee_tax int;
BEGIN
  PERFORM 1 FROM seller_orders WHERE id = NEW.seller_order_id FOR UPDATE;
  SELECT * INTO STRICT line FROM item_snapshots WHERE id = NEW.line_id AND seller_order_id = NEW.seller_order_id;
  SELECT sum(COALESCE(m.quantity,line.quantity)) AS units, sum(m.product_minor) AS products,
    sum(m.discount_minor) AS discounts, sum(m.service_fee_minor) AS fees,
    sum(m.product_tax_minor) AS product_tax, sum(m.fee_tax_minor) AS fee_tax
    INTO used FROM owed_remedies m WHERE m.seller_order_id = NEW.seller_order_id AND m.line_id = NEW.line_id;
  IF COALESCE(used.units,0) + COALESCE(NEW.quantity,line.quantity) > line.quantity
    OR (NEW.event_id IS NULL AND NEW.quantity IS NOT NULL AND NEW.quantity <> line.quantity) THEN
    RAISE EXCEPTION 'owed quantity exceeds line';
  END IF;
  SELECT product_tax_minor, fee_tax_minor INTO product_tax, fee_tax FROM synthetic_line_taxes
    WHERE line_id = NEW.line_id AND seller_order_id = NEW.seller_order_id;
  IF NEW.quantity IS NOT NULL AND (
      NEW.product_minor::bigint + NEW.discount_minor <> line.unit_price_minor::bigint * NEW.quantity
      OR COALESCE(used.products,0) + NEW.product_minor > line.net_minor
      OR COALESCE(used.discounts,0) + NEW.discount_minor > line.discount_minor
      OR COALESCE(used.fees,0) + NEW.service_fee_minor > line.service_fee_minor
      OR COALESCE(used.product_tax,0) + NEW.product_tax_minor > COALESCE(product_tax,0)
      OR COALESCE(used.fee_tax,0) + NEW.fee_tax_minor > COALESCE(fee_tax,0)) THEN
    RAISE EXCEPTION 'owed components exceed line';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER owed_remedies_quantity BEFORE INSERT ON owed_remedies FOR EACH ROW EXECUTE FUNCTION guard_owed_quantity();
