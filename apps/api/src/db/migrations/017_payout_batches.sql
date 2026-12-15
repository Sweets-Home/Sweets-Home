-- Internal, inert scheduling records only. No backfill, activation, journal or send.
CREATE TABLE payout_cycles (
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  version text NOT NULL CHECK (btrim(version) <> ''),
  effective_at timestamptz NOT NULL,
  timezone text NOT NULL,
  plan text NOT NULL CHECK (plan IN ('basic','premium')),
  cadence text NOT NULL CHECK (cadence IN ('weekly','fortnightly')),
  anchor date NOT NULL,
  cutoff_days_before int NOT NULL CHECK (cutoff_days_before BETWEEN 0 AND CASE cadence WHEN 'weekly' THEN 6 ELSE 13 END),
  cutoff_time text NOT NULL CHECK (cutoff_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  run_time text NOT NULL CHECK (run_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  minimum_minor bigint NOT NULL CHECK (minimum_minor BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (maker_id,market_id,currency,version),
  UNIQUE (maker_id,market_id,currency,effective_at),
  FOREIGN KEY (maker_id,market_id) REFERENCES makers(id,market_id),
  CHECK (cutoff_days_before > 0 OR cutoff_time < run_time)
);

-- One observation per evidence reference. Holds coexist and a release names one hold.
CREATE TABLE payout_signals (
  reference text PRIMARY KEY CHECK (btrim(reference) <> ''),
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  observed_at timestamptz NOT NULL,
  kind text NOT NULL CHECK (kind IN ('available','unavailable','hold','release')),
  payable_id uuid REFERENCES payables(id),
  amount_minor bigint CHECK (amount_minor BETWEEN 0 AND 9007199254740991),
  hold_ref text UNIQUE REFERENCES payout_signals(reference),
  reason text CHECK (btrim(reason) <> ''),
  review_at timestamptz,
  FOREIGN KEY (maker_id,market_id) REFERENCES makers(id,market_id),
  CHECK ((kind IN ('available','unavailable')) = (amount_minor IS NOT NULL)),
  CHECK (amount_minor IS NULL OR payable_id IS NOT NULL),
  CHECK ((kind IN ('hold','release')) = (reason IS NOT NULL)),
  CHECK ((kind = 'release') = (hold_ref IS NOT NULL)),
  CHECK (review_at IS NULL OR (kind = 'hold' AND review_at > observed_at))
);
CREATE UNIQUE INDEX payout_availability ON payout_signals(payable_id,observed_at) WHERE kind IN ('available','unavailable');
CREATE INDEX payout_holds ON payout_signals(maker_id,market_id,currency) WHERE kind = 'hold';

CREATE TABLE payout_batches (
  id uuid PRIMARY KEY,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  currency char(3) NOT NULL,
  version text NOT NULL,
  run_date date NOT NULL,
  cutoff_at timestamptz NOT NULL,
  scheduled_at timestamptz NOT NULL,
  run_at timestamptz NOT NULL,
  item_count int NOT NULL CHECK (item_count > 0),
  offset_ref text UNIQUE CHECK (btrim(offset_ref) <> ''),
  offset_minor bigint NOT NULL CHECK (offset_minor BETWEEN 0 AND 9007199254740991),
  net_minor bigint NOT NULL CHECK (net_minor BETWEEN 1 AND 9007199254740991),
  UNIQUE (maker_id,market_id,currency,run_date),
  FOREIGN KEY (maker_id,market_id,currency,version) REFERENCES payout_cycles(maker_id,market_id,currency,version),
  CHECK (cutoff_at <= scheduled_at AND scheduled_at <= run_at),
  CHECK ((offset_ref IS NULL) = (offset_minor = 0)),
  CHECK (net_minor + offset_minor <= 9007199254740991)
);

-- Each full source can enter at most one allocation, across cycles and across plan changes.
CREATE TABLE payout_items (
  batch_id uuid NOT NULL REFERENCES payout_batches(id),
  position int NOT NULL CHECK (position > 0),
  payable_id uuid UNIQUE REFERENCES payables(id),
  availability_ref text UNIQUE REFERENCES payout_signals(reference),
  adjustment_id uuid UNIQUE REFERENCES maker_adjustments(id),
  amount_minor int NOT NULL CHECK (amount_minor <> 0),
  PRIMARY KEY (batch_id,position),
  CHECK (num_nonnulls(payable_id,adjustment_id) = 1),
  CHECK ((payable_id IS NULL) = (availability_ref IS NULL))
);

CREATE FUNCTION check_payout_item() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  b payout_batches%ROWTYPE;
BEGIN
  SELECT * INTO STRICT b FROM payout_batches WHERE id=NEW.batch_id;
  IF NEW.position > b.item_count THEN RAISE EXCEPTION 'payout batch sealed'; END IF;
  IF NEW.payable_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM payables p
    JOIN seller_orders o ON o.id=p.seller_order_id AND o.market_id=b.market_id
    JOIN handoffs h ON h.seller_order_id=o.id AND h.completed_at=p.earned_at
    JOIN payout_signals s ON s.payable_id=p.id AND s.reference=NEW.availability_ref
    WHERE p.id=NEW.payable_id AND p.maker_id=b.maker_id AND p.currency=b.currency
      AND p.status='earned' AND p.eligible_at<b.cutoff_at AND p.amount_minor=NEW.amount_minor
      AND o.status='completed' AND o.payment_status='succeeded' AND o.completed_at=h.completed_at
      AND s.observed_at>=p.created_at AND s.kind='available' AND s.amount_minor>=p.amount_minor AND s.observed_at<b.cutoff_at
      AND (s.maker_id,s.market_id,s.currency)=(b.maker_id,b.market_id,b.currency)
  ) THEN RAISE EXCEPTION 'payout payable does not match'; END IF;
  IF NEW.adjustment_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM maker_adjustments a JOIN seller_orders o ON o.id=a.seller_order_id
    WHERE a.id=NEW.adjustment_id AND a.maker_id=b.maker_id AND o.market_id=b.market_id
      AND a.currency=b.currency AND a.amount_minor=NEW.amount_minor AND a.journal_id IS NOT NULL
  ) THEN RAISE EXCEPTION 'payout adjustment does not match'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payout_item_scope BEFORE INSERT ON payout_items FOR EACH ROW EXECUTE FUNCTION check_payout_item();

-- Complete at commit. All positive positions through item_count are then occupied forever.
CREATE FUNCTION check_payout_batch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM payout_items WHERE batch_id=NEW.id
    HAVING count(*)=NEW.item_count AND count(payable_id)>0
      AND sum(amount_minor)=NEW.net_minor+NEW.offset_minor
  ) THEN RAISE EXCEPTION 'payout batch incomplete or unbalanced'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER payout_batch_total AFTER INSERT ON payout_batches
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_payout_batch();

CREATE TRIGGER payout_cycles_append_only BEFORE UPDATE OR DELETE ON payout_cycles FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER payout_signals_append_only BEFORE UPDATE OR DELETE ON payout_signals FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER payout_batches_append_only BEFORE UPDATE OR DELETE ON payout_batches FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER payout_items_append_only BEFORE UPDATE OR DELETE ON payout_items FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
