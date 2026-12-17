-- P03-01: message threads, support read log, approved store copy, allergy sharing and disclosure reads
-- (cards P03-04 and P03-15). Notifications reuse the existing tables. Only masked message text is stored here.
ALTER TABLE role_grants ADD CONSTRAINT role_grants_person_scope UNIQUE (id, person_id);

CREATE TABLE order_threads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  inquiry_id uuid CONSTRAINT order_threads_inquiry UNIQUE,
  seller_order_id uuid CONSTRAINT order_threads_order UNIQUE,
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT order_threads_has_parent CHECK (num_nonnulls(inquiry_id, seller_order_id) >= 1),
  CONSTRAINT order_threads_market_key UNIQUE (id, market_id),
  CONSTRAINT order_threads_inquiry_scope FOREIGN KEY (inquiry_id, maker_id, market_id, customer_id)
    REFERENCES inquiries (id, maker_id, market_id, customer_id),
  CONSTRAINT order_threads_maker_scope FOREIGN KEY (seller_order_id, maker_id, market_id)
    REFERENCES seller_orders (id, maker_id, market_id),
  CONSTRAINT order_threads_customer_scope FOREIGN KEY (seller_order_id, customer_id) REFERENCES seller_orders (id, customer_id),
  -- When a thread carries both links, the inquiry must have become that same order.
  CONSTRAINT order_threads_converted FOREIGN KEY (inquiry_id, seller_order_id) REFERENCES inquiries (id, seller_order_id)
);
CREATE INDEX order_threads_maker ON order_threads (maker_id, created_at DESC);
CREATE INDEX order_threads_customer ON order_threads (customer_id, created_at DESC);
CREATE TRIGGER order_threads_identity BEFORE UPDATE ON order_threads
  FOR EACH ROW EXECUTE FUNCTION plan03_guard_columns('{}', '{inquiry_id,seller_order_id}');
CREATE TRIGGER order_threads_retain BEFORE DELETE ON order_threads FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE thread_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id uuid NOT NULL,
  market_id uuid NOT NULL,
  sender_id uuid NOT NULL REFERENCES persons(id),
  client_message_id uuid NOT NULL,
  body text NOT NULL, -- sanitized before it is stored
  media_ids uuid[] NOT NULL DEFAULT '{}',
  masked boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL,
  CONSTRAINT thread_messages_content CHECK (btrim(body) <> '' OR cardinality(media_ids) > 0),
  CONSTRAINT thread_messages_client_id UNIQUE (sender_id, thread_id, client_message_id),
  CONSTRAINT thread_messages_thread FOREIGN KEY (thread_id, market_id) REFERENCES order_threads (id, market_id)
);
CREATE INDEX thread_messages_history ON thread_messages (thread_id, created_at, id);

CREATE FUNCTION assert_thread_participant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM order_threads t JOIN makers m ON m.id = t.maker_id
    WHERE t.id = NEW.thread_id AND NEW.sender_id IN (t.customer_id, m.person_id)
  ) THEN
    RAISE EXCEPTION 'message sender is not a participant of the thread';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER thread_messages_participant BEFORE INSERT ON thread_messages
  FOR EACH ROW EXECUTE FUNCTION assert_thread_participant();
CREATE TRIGGER thread_messages_no_edit BEFORE UPDATE ON thread_messages FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE thread_support_reads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id uuid NOT NULL,
  market_id uuid NOT NULL,
  actor_id uuid NOT NULL REFERENCES persons(id),
  grant_id uuid NOT NULL,
  support_case_id uuid REFERENCES support_cases(id),
  purpose text NOT NULL CHECK (btrim(purpose) <> ''),
  read_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  CONSTRAINT thread_support_reads_thread FOREIGN KEY (thread_id, market_id) REFERENCES order_threads (id, market_id),
  CONSTRAINT thread_support_reads_grant FOREIGN KEY (grant_id, actor_id) REFERENCES role_grants (id, person_id)
);
CREATE INDEX thread_support_reads_thread ON thread_support_reads (thread_id, read_at);
CREATE FUNCTION assert_support_read_case() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.support_case_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM order_threads t LEFT JOIN inquiries i ON i.id = t.inquiry_id
    JOIN support_cases c ON c.seller_order_id = COALESCE(t.seller_order_id, i.seller_order_id)
    WHERE t.id = NEW.thread_id AND c.id = NEW.support_case_id
  ) THEN
    RAISE EXCEPTION 'support case belongs to another order than the thread';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER thread_support_reads_case BEFORE INSERT ON thread_support_reads
  FOR EACH ROW EXECUTE FUNCTION assert_support_read_case();
CREATE TRIGGER thread_support_reads_append_only BEFORE UPDATE OR DELETE ON thread_support_reads
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- A row without approval is a private draft. Content never changes; an edit is a new version.
CREATE TABLE store_copy (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  locale text NOT NULL CHECK (locale ~ '^[a-z]{2}$'),
  version int NOT NULL CHECK (version > 0),
  content jsonb NOT NULL CHECK (jsonb_typeof(content) = 'object'),
  approved_by uuid REFERENCES persons(id),
  approved_at timestamptz,
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CHECK ((approved_by IS NULL) = (approved_at IS NULL)),
  CONSTRAINT store_copy_number UNIQUE (maker_id, locale, version),
  CONSTRAINT store_copy_maker_scope FOREIGN KEY (maker_id, market_id) REFERENCES makers (id, market_id)
);

CREATE TABLE store_publications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  locale text NOT NULL,
  published_version int NOT NULL,
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL,
  CONSTRAINT store_publications_one_per_locale UNIQUE (maker_id, locale),
  CONSTRAINT store_publications_copy FOREIGN KEY (maker_id, locale, published_version) REFERENCES store_copy (maker_id, locale, version),
  CONSTRAINT store_publications_maker_scope FOREIGN KEY (maker_id, market_id) REFERENCES makers (id, market_id)
);

CREATE FUNCTION assert_store_approval() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'store_copy' THEN
    IF NEW.approved_by IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM makers WHERE id = NEW.maker_id AND person_id = NEW.approved_by) THEN
      RAISE EXCEPTION 'store copy approver is not the maker';
    END IF;
  ELSIF NOT EXISTS (
    SELECT 1 FROM store_copy WHERE maker_id = NEW.maker_id AND locale = NEW.locale AND version = NEW.published_version
      AND approved_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'published store copy is not approved';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER store_copy_approval BEFORE INSERT OR UPDATE ON store_copy FOR EACH ROW EXECUTE FUNCTION assert_store_approval();
CREATE TRIGGER store_publications_approved BEFORE INSERT OR UPDATE ON store_publications
  FOR EACH ROW EXECUTE FUNCTION assert_store_approval();
CREATE TRIGGER store_copy_identity BEFORE UPDATE ON store_copy
  FOR EACH ROW EXECUTE FUNCTION plan03_guard_columns('{}', '{approved_by,approved_at}');
CREATE TRIGGER store_copy_retain BEFORE DELETE ON store_copy FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Private to the customer. A saved version is never rewritten, but it can be erased.
CREATE TABLE allergy_preferences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES persons(id),
  market_id uuid NOT NULL REFERENCES markets(id),
  version int NOT NULL CHECK (version > 0),
  preferences jsonb CHECK (jsonb_typeof(preferences) = 'object'),
  consented_at timestamptz NOT NULL,
  erased_at timestamptz,
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT allergy_preferences_owner_acts CHECK (actor_id = customer_id),
  CONSTRAINT allergy_preferences_erasure CHECK ((preferences IS NULL) = (erased_at IS NOT NULL)),
  CONSTRAINT allergy_preferences_number UNIQUE (customer_id, version)
);

CREATE FUNCTION preserve_allergy_preference() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.preferences IS NOT NULL OR OLD.erased_at IS NOT NULL
     OR to_jsonb(OLD) - ARRAY['preferences', 'erased_at'] IS DISTINCT FROM to_jsonb(NEW) - ARRAY['preferences', 'erased_at'] THEN
    RAISE EXCEPTION 'a saved allergy preference allows only erasure';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER allergy_preferences_identity BEFORE UPDATE ON allergy_preferences
  FOR EACH ROW EXECUTE FUNCTION preserve_allergy_preference();

-- Sharing is per inquiry or order, for that maker only, until revoked.
CREATE TABLE allergy_shares (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL,
  maker_id uuid NOT NULL,
  market_id uuid NOT NULL,
  inquiry_id uuid,
  seller_order_id uuid,
  preference_version int NOT NULL,
  consented_at timestamptz NOT NULL,
  revoked_at timestamptz,
  actor_id uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  CONSTRAINT allergy_shares_owner_acts CHECK (actor_id = customer_id),
  CONSTRAINT allergy_shares_one_parent CHECK (num_nonnulls(inquiry_id, seller_order_id) = 1),
  CONSTRAINT allergy_shares_revocation CHECK (revoked_at >= consented_at),
  CONSTRAINT allergy_shares_preference FOREIGN KEY (customer_id, preference_version)
    REFERENCES allergy_preferences (customer_id, version),
  CONSTRAINT allergy_shares_inquiry_scope FOREIGN KEY (inquiry_id, maker_id, market_id, customer_id)
    REFERENCES inquiries (id, maker_id, market_id, customer_id),
  CONSTRAINT allergy_shares_maker_scope FOREIGN KEY (seller_order_id, maker_id, market_id)
    REFERENCES seller_orders (id, maker_id, market_id),
  CONSTRAINT allergy_shares_customer_scope FOREIGN KEY (seller_order_id, customer_id) REFERENCES seller_orders (id, customer_id)
);
CREATE UNIQUE INDEX allergy_shares_one_live_inquiry ON allergy_shares (inquiry_id) WHERE revoked_at IS NULL;
CREATE UNIQUE INDEX allergy_shares_one_live_order ON allergy_shares (seller_order_id) WHERE revoked_at IS NULL;
CREATE TRIGGER allergy_shares_identity BEFORE UPDATE ON allergy_shares
  FOR EACH ROW EXECUTE FUNCTION plan03_guard_columns('{}', '{revoked_at}');
CREATE TRIGGER allergy_shares_retain BEFORE DELETE ON allergy_shares FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE disclosure_reads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid NOT NULL REFERENCES persons(id),
  market_id uuid NOT NULL REFERENCES markets(id),
  selection_digest text NOT NULL CHECK (selection_digest ~ '^[0-9a-f]{64}$'),
  selection jsonb NOT NULL CHECK (jsonb_typeof(selection) = 'object'),
  terms_digest text NOT NULL CHECK (terms_digest ~ '^[0-9a-f]{64}$'),
  read_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT disclosure_reads_once UNIQUE (actor_id, selection_digest, terms_digest)
);
CREATE TRIGGER disclosure_reads_append_only BEFORE UPDATE OR DELETE ON disclosure_reads
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
