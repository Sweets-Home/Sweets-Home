CREATE TABLE guide_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  market_id uuid NOT NULL REFERENCES markets(id),
  jurisdiction text NOT NULL,
  authority text NOT NULL,
  title text NOT NULL,
  url text NOT NULL,
  effective_date date,
  version text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  retired_at timestamptz
);
CREATE INDEX guide_entries_current_market ON guide_entries (market_id) WHERE retired_at IS NULL;

CREATE TABLE agreement_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  market_id uuid NOT NULL REFERENCES markets(id),
  version text NOT NULL,
  body text NOT NULL,
  published_at timestamptz NOT NULL,
  UNIQUE (market_id, version),
  UNIQUE (id, market_id)
);

CREATE TABLE makers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  person_id uuid NOT NULL UNIQUE REFERENCES persons(id),
  market_id uuid NOT NULL REFERENCES markets(id),
  public_name text NOT NULL,
  locality text NOT NULL,
  kitchen_type text,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'restricted')),
  provider_status text NOT NULL DEFAULT 'not_started' CHECK (provider_status IN ('not_started', 'pending', 'enabled')),
  version int NOT NULL DEFAULT 1 CHECK (version > 0),
  guidance_context_revision int NOT NULL DEFAULT 1 CHECK (guidance_context_revision > 0),
  created_at timestamptz NOT NULL,
  activated_at timestamptz,
  UNIQUE (id, market_id),
  UNIQUE (id, person_id)
);

-- Exact address and pickup instructions are served only by the owner read.
CREATE TABLE maker_private_details (
  maker_id uuid PRIMARY KEY REFERENCES makers(id),
  kitchen_address jsonb,
  pickup_instructions text,
  updated_at timestamptz NOT NULL
);

CREATE TABLE guidance_acknowledgments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ordinal bigint GENERATED ALWAYS AS IDENTITY,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  guide_entry_ids uuid[] NOT NULL CHECK (cardinality(guide_entry_ids) > 0),
  guide_versions jsonb NOT NULL,
  agreement_version_id uuid NOT NULL,
  agreement_version text NOT NULL,
  terms_shown text NOT NULL,
  location_context jsonb NOT NULL,
  guidance_digest text NOT NULL CHECK (guidance_digest ~ '^[0-9a-f]{64}$'),
  actor_id uuid NOT NULL,
  acknowledged_at timestamptz NOT NULL,
  FOREIGN KEY (maker_id, market_id) REFERENCES makers (id, market_id),
  FOREIGN KEY (maker_id, actor_id) REFERENCES makers (id, person_id),
  FOREIGN KEY (agreement_version_id, market_id) REFERENCES agreement_versions (id, market_id)
);
CREATE UNIQUE INDEX guidance_acknowledgments_latest ON guidance_acknowledgments (maker_id, ordinal DESC);
CREATE TRIGGER guidance_ack_append_only BEFORE UPDATE OR DELETE ON guidance_acknowledgments FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE listings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('draft', 'incomplete', 'active', 'paused', 'archived', 'restricted')),
  current_version int NOT NULL CHECK (current_version > 0),
  published_version int CHECK (published_version > 0 AND published_version <= current_version),
  created_at timestamptz NOT NULL,
  FOREIGN KEY (maker_id, market_id) REFERENCES makers (id, market_id),
  CHECK (status <> 'active' OR published_version IS NOT NULL)
);
CREATE INDEX listings_maker ON listings (maker_id);

CREATE TABLE listing_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id uuid NOT NULL REFERENCES listings(id),
  version int NOT NULL CHECK (version > 0),
  title text,
  description text,
  price_minor int CHECK (price_minor >= 0),
  currency char(3) NOT NULL,
  portion text,
  ingredients text[] NOT NULL DEFAULT '{}',
  -- NULL means the maker has not answered. An explicit empty array records a declaration.
  allergens_declared text[],
  cross_contact text[],
  allergen_info_complete boolean NOT NULL DEFAULT false,
  storage text,
  methods text[] NOT NULL DEFAULT '{pickup}',
  order_types text[] NOT NULL DEFAULT '{ready}',
  created_by uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  UNIQUE (listing_id, version)
);
CREATE TRIGGER listing_versions_append_only BEFORE UPDATE OR DELETE ON listing_versions FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

ALTER TABLE listings
  ADD FOREIGN KEY (id, current_version) REFERENCES listing_versions (listing_id, version) DEFERRABLE INITIALLY DEFERRED,
  ADD FOREIGN KEY (id, published_version) REFERENCES listing_versions (listing_id, version) DEFERRABLE INITIALLY DEFERRED;
