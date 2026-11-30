CREATE TABLE journals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  economic_event_key text NOT NULL UNIQUE CHECK (btrim(economic_event_key) <> ''),
  kind text NOT NULL CHECK (btrim(kind) <> ''),
  seller_order_id uuid REFERENCES seller_orders(id),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  memo text,
  provider_ref text,
  posting_count int NOT NULL CHECK (posting_count >= 0),
  posted_at timestamptz NOT NULL
);
CREATE INDEX journals_by_order_kind ON journals (seller_order_id, kind, posted_at, id);

CREATE TABLE postings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  journal_id uuid NOT NULL REFERENCES journals(id),
  account text NOT NULL CHECK (btrim(account) <> ''),
  owner_id uuid,
  amount_minor bigint NOT NULL CHECK (amount_minor <> 0 AND amount_minor BETWEEN -9007199254740991 AND 9007199254740991),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$')
);
CREATE INDEX postings_account ON postings (account, owner_id, currency);
CREATE INDEX postings_journal ON postings (journal_id);

-- Validate even direct inserts. The immutable declared count seals the postings at commit.
CREATE FUNCTION assert_journal_integrity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  journal_key uuid;
  header record;
  ledger record;
BEGIN
  IF TG_TABLE_NAME = 'journals' THEN
    journal_key := NEW.id;
  ELSE
    journal_key := NEW.journal_id;
  END IF;

  SELECT j.posting_count, j.currency, j.seller_order_id, o.currency AS order_currency,
    o.maker_id, o.customer_id INTO STRICT header
  FROM journals j LEFT JOIN seller_orders o ON o.id = j.seller_order_id
  WHERE j.id = journal_key;

  SELECT count(*) AS line_count, COALESCE(sum(p.amount_minor), 0) AS total,
    count(*) FILTER (WHERE p.currency <> header.currency) AS foreign_currency INTO ledger
  FROM postings p WHERE p.journal_id = journal_key;

  IF ledger.line_count <> header.posting_count THEN
    RAISE EXCEPTION 'journal % posting count does not match its immutable header', journal_key;
  END IF;
  IF ledger.foreign_currency <> 0
    OR (header.seller_order_id IS NOT NULL AND header.currency IS DISTINCT FROM header.order_currency) THEN
    RAISE EXCEPTION 'journal % currency must match every posting and its order', journal_key;
  END IF;
  IF ledger.total <> 0 THEN
    RAISE EXCEPTION 'journal % is unbalanced by % minor units', journal_key, ledger.total;
  END IF;

  IF EXISTS (
    SELECT 1 FROM postings p
    LEFT JOIN makers m ON m.id = p.owner_id
    LEFT JOIN persons b ON b.id = p.owner_id
    WHERE p.journal_id = journal_key AND (
      (p.account = 'liability:maker_payable' AND
       (m.id IS NULL OR (header.seller_order_id IS NOT NULL AND p.owner_id IS DISTINCT FROM header.maker_id)))
      OR (p.account = 'liability:customer_credit' AND
       (b.id IS NULL OR (header.seller_order_id IS NOT NULL AND p.owner_id IS DISTINCT FROM header.customer_id)))
    )
  ) THEN
    RAISE EXCEPTION 'journal % maker or customer owner does not match its account or order', journal_key;
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER journals_integrity AFTER INSERT ON journals
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION assert_journal_integrity();
CREATE CONSTRAINT TRIGGER postings_integrity AFTER INSERT ON postings
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION assert_journal_integrity();
CREATE TRIGGER journals_append_only BEFORE UPDATE OR DELETE ON journals FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER postings_append_only BEFORE UPDATE OR DELETE ON postings FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE payables (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_order_id uuid NOT NULL UNIQUE REFERENCES seller_orders(id),
  maker_id uuid NOT NULL REFERENCES makers(id),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount_minor int NOT NULL CHECK (amount_minor >= 0),
  status text NOT NULL CHECK (status IN ('pending', 'earned', 'reversed')),
  created_at timestamptz NOT NULL,
  earned_at timestamptz,
  eligible_at timestamptz,
  reversed_at timestamptz,
  CHECK ((earned_at IS NULL) = (eligible_at IS NULL)),
  CHECK (eligible_at IS NULL OR eligible_at = earned_at + INTERVAL '48 hours'),
  CHECK (earned_at IS NULL OR earned_at >= created_at),
  CHECK (reversed_at IS NULL OR reversed_at >= COALESCE(earned_at, created_at)),
  CHECK ((status = 'pending' AND earned_at IS NULL AND reversed_at IS NULL)
    OR (status = 'earned' AND earned_at IS NOT NULL AND reversed_at IS NULL)
    OR (status = 'reversed' AND reversed_at IS NOT NULL))
);
CREATE INDEX payables_by_maker_currency ON payables (maker_id, currency);

CREATE FUNCTION protect_payable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' OR NOT EXISTS (
      SELECT 1 FROM seller_orders o WHERE o.id = NEW.seller_order_id
        AND o.maker_id = NEW.maker_id AND o.currency = NEW.currency AND o.maker_payable_minor = NEW.amount_minor
    ) THEN
      RAISE EXCEPTION 'new payable must be pending and match its order maker, currency and amount';
    END IF;
    RETURN NEW;
  END IF;

  IF (OLD.id, OLD.seller_order_id, OLD.maker_id, OLD.currency, OLD.amount_minor, OLD.created_at)
      IS DISTINCT FROM
     (NEW.id, NEW.seller_order_id, NEW.maker_id, NEW.currency, NEW.amount_minor, NEW.created_at) THEN
    RAISE EXCEPTION 'payable order, maker, currency, amount and creation time are immutable';
  END IF;
  IF OLD.status = 'pending' AND NEW.status = 'earned' THEN
    RETURN NEW;
  END IF;
  IF OLD.status IN ('pending', 'earned') AND NEW.status = 'reversed'
    AND (OLD.earned_at, OLD.eligible_at) IS NOT DISTINCT FROM (NEW.earned_at, NEW.eligible_at) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'invalid payable transition';
END $$;

CREATE TRIGGER payables_guard BEFORE INSERT OR UPDATE ON payables FOR EACH ROW EXECUTE FUNCTION protect_payable();
CREATE TRIGGER payables_retain_history BEFORE DELETE ON payables FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE maker_adjustments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  adjustment_key text NOT NULL UNIQUE,
  maker_id uuid NOT NULL REFERENCES makers(id),
  seller_order_id uuid REFERENCES seller_orders(id),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount_minor int NOT NULL,
  reason text NOT NULL,
  journal_id uuid REFERENCES journals(id),
  created_at timestamptz NOT NULL
);
CREATE INDEX maker_adjustments_scope ON maker_adjustments (maker_id, currency, created_at, id);

CREATE FUNCTION assert_maker_adjustment_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.seller_order_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM seller_orders o WHERE o.id = NEW.seller_order_id AND o.maker_id = NEW.maker_id AND o.currency = NEW.currency
  ) THEN
    RAISE EXCEPTION 'maker adjustment order, maker and currency must agree';
  END IF;
  IF NEW.journal_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM journals j WHERE j.id = NEW.journal_id
      AND j.currency = NEW.currency AND j.seller_order_id IS NOT DISTINCT FROM NEW.seller_order_id
  ) THEN
    RAISE EXCEPTION 'maker adjustment journal must belong to the same order and currency';
  END IF;
  -- An orderless link cannot borrow the journal evidence of a different maker.
  IF NEW.journal_id IS NOT NULL AND NEW.seller_order_id IS NULL AND NOT EXISTS (
    SELECT 1 FROM postings p WHERE p.journal_id = NEW.journal_id
      AND p.account = 'liability:maker_payable' AND p.owner_id = NEW.maker_id
  ) THEN
    RAISE EXCEPTION 'orderless adjustment journal must include a payable posting for this maker';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER maker_adjustments_scope BEFORE INSERT ON maker_adjustments
  FOR EACH ROW EXECUTE FUNCTION assert_maker_adjustment_scope();
CREATE TRIGGER maker_adjustments_append_only BEFORE UPDATE OR DELETE ON maker_adjustments
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
