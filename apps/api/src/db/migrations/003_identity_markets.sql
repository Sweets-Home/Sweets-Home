CREATE TABLE markets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  country char(2) NOT NULL,
  region text NOT NULL,
  currency char(3) NOT NULL,
  currency_exponent smallint NOT NULL,
  timezone text NOT NULL,
  distance_unit text NOT NULL CHECK (distance_unit IN ('mi', 'km')),
  languages text[] NOT NULL,
  state text NOT NULL CHECK (state IN ('interest', 'preparing', 'active', 'paused')),
  browsing_enabled boolean NOT NULL DEFAULT true,
  checkout_enabled boolean NOT NULL DEFAULT false,
  postal_codes text[] NOT NULL DEFAULT '{}',
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE role_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  person_id uuid NOT NULL REFERENCES persons(id),
  role text NOT NULL CHECK (role IN ('OWN', 'ADM', 'OPS', 'SUP', 'LEAD', 'COMP', 'FIN')),
  market_id uuid REFERENCES markets(id),
  granted_by uuid REFERENCES persons(id),
  granted_at timestamptz NOT NULL,
  expires_at timestamptz,
  revoked_at timestamptz,
  revoked_by uuid REFERENCES persons(id),
  revoke_reason text,
  CHECK (role <> 'OWN' OR market_id IS NULL),
  CHECK (expires_at IS NULL OR expires_at > granted_at),
  CHECK (revoked_at IS NULL OR revoked_at >= granted_at),
  CHECK ((revoked_at IS NULL AND revoked_by IS NULL AND revoke_reason IS NULL)
      OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL AND btrim(revoke_reason) <> '' AND revoke_reason IS NOT NULL))
);
CREATE INDEX role_grants_person ON role_grants (person_id) WHERE revoked_at IS NULL;
