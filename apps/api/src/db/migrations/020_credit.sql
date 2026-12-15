-- F7 issues immutable, platform-funded USD credit. A reservation consumes
-- availability only. Application and restoration have balanced journals.
CREATE TABLE credit_movements (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('reserve', 'apply', 'release', 'refund')),
  reservation_id uuid REFERENCES credit_movements(id),
  customer_id uuid NOT NULL REFERENCES persons(id),
  seller_order_id uuid NOT NULL REFERENCES seller_orders(id),
  market_id uuid NOT NULL REFERENCES markets(id),
  currency char(3) NOT NULL CHECK (currency = 'USD'),
  amount_minor int NOT NULL CHECK (amount_minor > 0),
  cash_due_minor int NOT NULL CHECK (cash_due_minor >= 0),
  actor_id uuid NOT NULL REFERENCES persons(id),
  finance_grant_id uuid REFERENCES role_grants(id),
  journal_id uuid UNIQUE REFERENCES journals(id),
  recorded_at timestamptz NOT NULL,
  CHECK ((kind = 'reserve') = (reservation_id IS NULL)),
  CHECK ((kind IN ('apply','refund')) = (finance_grant_id IS NOT NULL)),
  CHECK ((kind IN ('apply','refund')) = (journal_id IS NOT NULL)),
  CHECK ((kind IN ('reserve','release')) = (actor_id = customer_id)),
  UNIQUE (reservation_id, kind)
);
CREATE UNIQUE INDEX credit_one_resolution ON credit_movements (reservation_id) WHERE kind IN ('apply','release');
CREATE UNIQUE INDEX credit_one_application ON credit_movements (seller_order_id) WHERE kind = 'apply';
CREATE INDEX credit_movements_owner ON credit_movements (customer_id,market_id,currency);
CREATE INDEX credit_movements_order ON credit_movements (seller_order_id);
CREATE INDEX customer_credit_balance ON customer_credits (customer_id,market_id,currency);
CREATE TRIGGER credit_movements_append_only BEFORE UPDATE OR DELETE ON credit_movements
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE VIEW committed_order_credit AS
  SELECT r.id, r.seller_order_id, r.amount_minor, r.cash_due_minor,
         EXISTS (SELECT 1 FROM credit_movements a WHERE a.reservation_id=r.id AND a.kind='apply') AS applied
  FROM credit_movements r WHERE r.kind='reserve'
    AND NOT EXISTS (SELECT 1 FROM credit_movements x WHERE x.reservation_id=r.id AND x.kind IN ('release','refund'));

-- Existing checkout always prepares the full card amount. Fail closed until a
-- separately reviewed checkout supports split tender and net capture journals.
-- Both credit movement and payment preparation take the same order lock first.
CREATE FUNCTION protect_credit_tender() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM seller_orders WHERE id=NEW.seller_order_id FOR NO KEY UPDATE;
  IF EXISTS (SELECT 1 FROM committed_order_credit WHERE seller_order_id=NEW.seller_order_id) THEN
    RAISE EXCEPTION 'credit tender requires checkout integration';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER credit_tender_guard BEFORE INSERT ON payment_attempts
  FOR EACH ROW EXECUTE FUNCTION protect_credit_tender();

-- Approval evidence only. No rule, action or execution job is installed.
CREATE TABLE sandbox_rule_reviews (
  rule_id text NOT NULL,
  revision int NOT NULL CHECK (revision > 0),
  market_id uuid NOT NULL REFERENCES markets(id),
  terms_hash text NOT NULL CHECK (terms_hash ~ '^[a-f0-9]{64}$'),
  terms jsonb NOT NULL,
  person_id uuid NOT NULL REFERENCES persons(id),
  grant_id uuid NOT NULL REFERENCES role_grants(id),
  grant_expires_at timestamptz,
  decision text NOT NULL CHECK (decision IN ('approve','revoke')),
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (market_id,rule_id,revision,person_id,decision)
);
CREATE TRIGGER sandbox_rule_reviews_append_only BEFORE UPDATE OR DELETE ON sandbox_rule_reviews
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
