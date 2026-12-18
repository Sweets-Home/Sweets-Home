-- P03-01: dated availability, variants and capacity holds (cards P03-02 and P03-03).
-- Additive only. Policy values (cutoffs, expiry, deadlines, versions) are stored as data, never as constants.
CREATE EXTENSION IF NOT EXISTS btree_gist; -- lets exclusion constraints compare ids and text

-- Shared guards for the Plan 03 tables. The first argument lists columns that may always change; the second lists columns
-- that may be filled once and then never change. An optional third lists sensitive columns that may only be blanked, and only
-- on a row that records erased_at, so a later retention rule can purge them. Every other column is history.
CREATE FUNCTION plan03_guard_columns() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  open_columns text[] := TG_ARGV[0]::text[];
  once_columns text[] := TG_ARGV[1]::text[];
  erasable_columns text[] := COALESCE(TG_ARGV[2], '{}')::text[];
  before_row jsonb := to_jsonb(OLD);
  after_row jsonb := to_jsonb(NEW);
  name text;
BEGIN
  IF before_row - (open_columns || once_columns || erasable_columns)
     IS DISTINCT FROM after_row - (open_columns || once_columns || erasable_columns) THEN
    RAISE EXCEPTION 'immutable history in %', TG_TABLE_NAME;
  END IF;
  FOREACH name IN ARRAY once_columns LOOP
    IF before_row -> name <> 'null'::jsonb AND before_row -> name IS DISTINCT FROM after_row -> name THEN
      RAISE EXCEPTION '% of % can be set only once', name, TG_TABLE_NAME;
    END IF;
  END LOOP;
  FOREACH name IN ARRAY erasable_columns LOOP
    IF before_row -> name IS DISTINCT FROM after_row -> name
       AND (after_row -> name <> 'null'::jsonb OR after_row ->> 'erased_at' IS NULL) THEN
      RAISE EXCEPTION '% of % can only be erased', name, TG_TABLE_NAME;
    END IF;
  END LOOP;
  RETURN NEW;
END $$;

-- The acting person must be a party to the order. The argument is 'maker', 'customer', 'either', or 'row' to read the
-- row's own party column.
CREATE FUNCTION plan03_require_party() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  data jsonb := to_jsonb(NEW);
  party text := CASE WHEN TG_ARGV[0] = 'row' THEN data ->> 'party' ELSE TG_ARGV[0] END;
  actor uuid := (data ->> 'actor_id')::uuid;
BEGIN
  IF actor IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM seller_orders o JOIN makers m ON m.id = o.maker_id
    WHERE o.id = (data ->> 'seller_order_id')::uuid
      AND ((party IN ('maker', 'either') AND actor = m.person_id) OR (party IN ('customer', 'either') AND actor = o.customer_id))
  ) THEN
    RAISE EXCEPTION '% actor is not % on this order', TG_TABLE_NAME,
      CASE party WHEN 'either' THEN 'a party' ELSE 'the ' || party END;
  END IF;
  RETURN NEW;
END $$;

-- Owner and currency keys on existing tables, so new links cannot cross makers, buyers or currencies.
ALTER TABLE markets ADD CONSTRAINT markets_currency_scope UNIQUE (id, currency);
ALTER TABLE listings ADD CONSTRAINT listings_maker_scope UNIQUE (id, maker_id, market_id);
ALTER TABLE listing_versions
  ADD CONSTRAINT listing_versions_listing_scope UNIQUE (id, listing_id),
  ADD CONSTRAINT listing_versions_currency_scope UNIQUE (id, currency);
ALTER TABLE stock_items ADD CONSTRAINT stock_items_maker_scope UNIQUE (id, maker_id);
ALTER TABLE reservations ADD CONSTRAINT reservations_order_scope UNIQUE (id, seller_order_id);
ALTER TABLE seller_orders
  ADD CONSTRAINT seller_orders_maker_scope UNIQUE (id, maker_id, market_id),
  ADD CONSTRAINT seller_orders_customer_scope UNIQUE (id, customer_id),
  ADD CONSTRAINT seller_orders_currency_scope UNIQUE (id, currency);
ALTER TABLE item_snapshots
  ADD CONSTRAINT item_snapshots_version_scope UNIQUE (id, listing_version_id),
  ADD CONSTRAINT item_snapshots_order_scope UNIQUE (id, seller_order_id);

-- Widening only: existing rows are all 'ready'. Preorder (P03-03) and custom quote (P03-05) orders use the same table.
ALTER TABLE seller_orders DROP CONSTRAINT seller_orders_order_type_check;
ALTER TABLE seller_orders ADD CONSTRAINT seller_orders_order_type_check CHECK (order_type IN ('ready', 'preorder', 'custom'));

CREATE TABLE maker_calendars (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  maker_id uuid NOT NULL CONSTRAINT maker_calendars_one_per_maker UNIQUE,
  market_id uuid NOT NULL,
  zone text NOT NULL CHECK (btrim(zone) <> ''),
  weekly_hours jsonb NOT NULL CHECK (jsonb_typeof(weekly_hours) = 'object'),
  date_overrides jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(date_overrides) = 'array'),
  blackout_dates date[] NOT NULL DEFAULT '{}',
  lead_minutes int NOT NULL CHECK (lead_minutes >= 0),
  cutoff_rule jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(cutoff_rule) = 'object'),
  version int NOT NULL DEFAULT 1 CHECK (version > 0),
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT maker_calendars_maker_scope FOREIGN KEY (maker_id, market_id) REFERENCES makers (id, market_id)
);

-- Variants belong to one immutable listing version; a changed or disabled variant is a new version.
CREATE TABLE listing_options (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id uuid NOT NULL,
  listing_version_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  option_key text NOT NULL CHECK (btrim(option_key) <> ''),
  label text NOT NULL CHECK (btrim(label) <> ''),
  price_minor int NOT NULL CHECK (price_minor >= 0), -- full unit price of this variant
  currency char(3) NOT NULL,
  disclosure_version int NOT NULL CHECK (disclosure_version > 0),
  ingredients text[] NOT NULL DEFAULT '{}',
  allergens_declared text[], -- NULL means unanswered, as on listing_versions
  cross_contact text[],
  allergen_info_complete boolean NOT NULL DEFAULT false,
  enabled boolean NOT NULL DEFAULT true,
  methods text[] NOT NULL CHECK (cardinality(methods) > 0 AND methods <@ ARRAY['pickup', 'delivery']),
  order_types text[] NOT NULL CHECK (cardinality(order_types) > 0 AND order_types <@ ARRAY['ready', 'preorder', 'custom']),
  work_units int NOT NULL CHECK (work_units >= 0),
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT listing_options_key UNIQUE (listing_version_id, option_key),
  CONSTRAINT listing_options_version_scope UNIQUE (id, listing_version_id),
  CONSTRAINT listing_options_maker_key UNIQUE (id, maker_id),
  CONSTRAINT listing_options_listing_scope FOREIGN KEY (listing_id, maker_id, market_id) REFERENCES listings (id, maker_id, market_id),
  CONSTRAINT listing_options_version_listing FOREIGN KEY (listing_version_id, listing_id) REFERENCES listing_versions (id, listing_id),
  CONSTRAINT listing_options_currency FOREIGN KEY (listing_version_id, currency) REFERENCES listing_versions (id, currency)
);
CREATE TRIGGER listing_options_append_only BEFORE UPDATE OR DELETE ON listing_options
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE FUNCTION assert_listing_version_unsold() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM item_snapshots WHERE listing_version_id = NEW.listing_version_id) THEN
    RAISE EXCEPTION 'listing version % has already sold; publish a new version to add variants', NEW.listing_version_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER listing_options_unsold BEFORE INSERT ON listing_options
  FOR EACH ROW EXECUTE FUNCTION assert_listing_version_unsold();

-- One dated bucket of shared work. Buckets of one resource never overlap, so capacity cannot be counted twice.
CREATE TABLE capacity_slots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  resource text NOT NULL CHECK (btrim(resource) <> ''),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  limit_units int NOT NULL CHECK (limit_units >= 0),
  held int NOT NULL DEFAULT 0 CHECK (held >= 0),
  committed int NOT NULL DEFAULT 0 CHECK (committed >= 0),
  version int NOT NULL DEFAULT 1 CHECK (version > 0),
  actor_id uuid REFERENCES persons(id), -- NULL when expanded from weekly hours by the system
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT capacity_slots_time_range CHECK (ends_at > starts_at),
  CONSTRAINT capacity_slots_not_overcommitted CHECK (held::bigint + committed <= limit_units),
  CONSTRAINT capacity_slots_start UNIQUE (maker_id, resource, starts_at),
  CONSTRAINT capacity_slots_maker_key UNIQUE (id, maker_id),
  CONSTRAINT capacity_slots_maker_scope FOREIGN KEY (maker_id, market_id) REFERENCES makers (id, market_id),
  CONSTRAINT capacity_slots_no_overlap EXCLUDE USING gist (
    maker_id WITH =, resource WITH =, tstzrange(starts_at, ends_at) WITH &&
  )
);

-- One order's claim on a slot. reservation_id links item stock only where it applies.
CREATE TABLE slot_holds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slot_id uuid NOT NULL,
  seller_order_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  reservation_id uuid,
  units int NOT NULL CHECK (units > 0),
  state text NOT NULL CHECK (state IN ('held', 'committed', 'released')),
  expires_at timestamptz, -- NULL while a payment result keeps the hold open
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  resolved_at timestamptz,
  CHECK ((state = 'held') = (resolved_at IS NULL)),
  CONSTRAINT slot_holds_slot_scope FOREIGN KEY (slot_id, maker_id) REFERENCES capacity_slots (id, maker_id),
  -- Deferred so checkout may reserve before it inserts the order row in the same transaction.
  CONSTRAINT slot_holds_order_scope FOREIGN KEY (seller_order_id, maker_id, market_id)
    REFERENCES seller_orders (id, maker_id, market_id) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT slot_holds_reservation_scope FOREIGN KEY (reservation_id, seller_order_id) REFERENCES reservations (id, seller_order_id)
);
CREATE UNIQUE INDEX slot_holds_live_order ON slot_holds (seller_order_id, slot_id, reservation_id) NULLS NOT DISTINCT
  WHERE state <> 'released';
CREATE UNIQUE INDEX slot_holds_live_reservation ON slot_holds (reservation_id, slot_id)
  WHERE state <> 'released' AND reservation_id IS NOT NULL;
CREATE INDEX slot_holds_slot ON slot_holds (slot_id, state);
CREATE INDEX slot_holds_due ON slot_holds (expires_at) WHERE state = 'held';
CREATE TRIGGER slot_holds_identity BEFORE UPDATE ON slot_holds
  FOR EACH ROW EXECUTE FUNCTION plan03_guard_columns('{state,expires_at,resolved_at}', '{}');
CREATE TRIGGER slot_holds_retain BEFORE DELETE ON slot_holds FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- The dated terms an order was admitted under.
CREATE TABLE order_schedule_terms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_order_id uuid NOT NULL CONSTRAINT order_schedule_terms_one_per_order UNIQUE,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  slot_id uuid,
  policy_version text NOT NULL CHECK (btrim(policy_version) <> ''),
  cutoff_at timestamptz,
  receiving_starts_at timestamptz,
  receiving_ends_at timestamptz,
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  actor_id uuid REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT order_schedule_terms_receiving_range CHECK (receiving_ends_at > receiving_starts_at),
  CONSTRAINT order_schedule_terms_order_scope FOREIGN KEY (seller_order_id, maker_id, market_id)
    REFERENCES seller_orders (id, maker_id, market_id) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT order_schedule_terms_slot_scope FOREIGN KEY (slot_id, maker_id) REFERENCES capacity_slots (id, maker_id)
);
CREATE TRIGGER order_schedule_terms_append_only BEFORE UPDATE OR DELETE ON order_schedule_terms
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Chosen variants and their quantities for one order line.
CREATE TABLE order_line_options (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_order_id uuid NOT NULL,
  line_id uuid NOT NULL,
  listing_version_id uuid NOT NULL,
  option_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  option_key text NOT NULL CHECK (btrim(option_key) <> ''),
  quantity int NOT NULL CHECK (quantity > 0),
  unit_price_minor int NOT NULL CHECK (unit_price_minor >= 0),
  currency char(3) NOT NULL,
  work_units int NOT NULL CHECK (work_units >= 0),
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT order_line_options_choice UNIQUE (line_id, option_id),
  CONSTRAINT order_line_options_line_version FOREIGN KEY (line_id, listing_version_id) REFERENCES item_snapshots (id, listing_version_id),
  CONSTRAINT order_line_options_line_order FOREIGN KEY (line_id, seller_order_id) REFERENCES item_snapshots (id, seller_order_id),
  CONSTRAINT order_line_options_option_version FOREIGN KEY (option_id, listing_version_id) REFERENCES listing_options (id, listing_version_id),
  CONSTRAINT order_line_options_option_maker FOREIGN KEY (option_id, maker_id) REFERENCES listing_options (id, maker_id),
  CONSTRAINT order_line_options_order_scope FOREIGN KEY (seller_order_id, maker_id, market_id)
    REFERENCES seller_orders (id, maker_id, market_id),
  CONSTRAINT order_line_options_order_currency FOREIGN KEY (seller_order_id, currency) REFERENCES seller_orders (id, currency)
);
CREATE INDEX order_line_options_order ON order_line_options (seller_order_id);
CREATE TRIGGER order_line_options_append_only BEFORE UPDATE OR DELETE ON order_line_options
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
