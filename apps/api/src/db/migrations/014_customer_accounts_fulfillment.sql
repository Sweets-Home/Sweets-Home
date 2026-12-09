-- Additive test-environment customer accounts. Signup never creates a role grant.
CREATE TABLE customer_credentials (
  person_id uuid PRIMARY KEY REFERENCES persons(id),
  email_normalized text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE TABLE customer_sessions (
  token_hash text PRIMARY KEY,
  person_id uuid NOT NULL REFERENCES persons(id),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX customer_sessions_person ON customer_sessions(person_id);
CREATE TABLE account_rate_limits (
  bucket text PRIMARY KEY,
  attempts int NOT NULL,
  window_start timestamptz NOT NULL
);
CREATE TABLE maker_delivery_settings (
  maker_id uuid PRIMARY KEY REFERENCES makers(id),
  enabled boolean NOT NULL DEFAULT false,
  listing_ids uuid[] NOT NULL DEFAULT '{}',
  postal_codes text[] NOT NULL DEFAULT '{}',
  fee_minor int NOT NULL CHECK (fee_minor >= 0 AND fee_minor <= 100000),
  eta_minutes int NOT NULL CHECK (eta_minutes BETWEEN 1 AND 1440),
  revision int NOT NULL DEFAULT 1
);
ALTER TABLE seller_orders DROP CONSTRAINT seller_orders_method_check;
ALTER TABLE seller_orders ADD CONSTRAINT seller_orders_method_check CHECK (method IN ('pickup', 'delivery'));
