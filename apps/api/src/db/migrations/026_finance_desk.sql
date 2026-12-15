-- Staff attestations link to scheduler facts. Never store bank details or provider credentials.
CREATE TABLE finance_desk_actions (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('cycle','hold','release')),
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  currency char(3) NOT NULL,
  actor_id uuid NOT NULL REFERENCES persons(id),
  grant_id uuid NOT NULL REFERENCES role_grants(id),
  at timestamptz NOT NULL,
  version text,
  payable_id uuid REFERENCES payables(id),
  signal_ref text UNIQUE REFERENCES payout_signals(reference),
  hold_id uuid UNIQUE,
  risk text CHECK (risk = 'imminent_financial_risk'),
  evidence_ref uuid,
  reason text CHECK (btrim(reason) <> ''),
  review_at timestamptz CHECK (review_at > at),
  FOREIGN KEY (maker_id,market_id) REFERENCES makers(id,market_id),
  FOREIGN KEY (maker_id,market_id,currency,version)
    REFERENCES payout_cycles(maker_id,market_id,currency,version),
  UNIQUE (maker_id,market_id,currency,version),
  UNIQUE (id,maker_id,market_id,currency,payable_id),
  FOREIGN KEY (hold_id,maker_id,market_id,currency,payable_id)
    REFERENCES finance_desk_actions(id,maker_id,market_id,currency,payable_id),
  UNIQUE (payable_id,evidence_ref),
  CHECK ((kind='cycle') = (version IS NOT NULL)),
  CHECK ((kind='release') = (hold_id IS NOT NULL)),
  CHECK ((kind='hold') = (risk IS NOT NULL)),
  CHECK ((kind='hold') = (evidence_ref IS NOT NULL)),
  CHECK ((kind='hold') = (review_at IS NOT NULL)),
  CHECK ((kind<>'cycle') = (reason IS NOT NULL)),
  CHECK ((kind<>'cycle') = (payable_id IS NOT NULL)),
  CHECK ((kind<>'cycle') = (signal_ref IS NOT NULL)),
  CHECK (signal_ref = 'desk:' || id::text)
);
CREATE TRIGGER finance_desk_immutable BEFORE UPDATE OR DELETE ON finance_desk_actions
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
