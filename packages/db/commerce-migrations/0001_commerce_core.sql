-- 0001_commerce_core (ADR-0030, M4 S3). Commerce journal number 0001 and advisory-lock key (742110, 5) are allocated in the
-- registry. Additive: creates schema vynvori_commerce and three tables; reads (never alters) vynvori_identity and
-- vynvori_composition through foreign keys and one insert trigger. No grants, no roles, no data. No value (lifetime, lease,
-- retry count or price) has a default here: every one is supplied by the caller from typed configuration.
CREATE SCHEMA vynvori_commerce;

CREATE FUNCTION vynvori_commerce.reject_mutation() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  RAISE EXCEPTION 'vynvori_commerce.% is append-only', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END
$fn$;

-- ---- Signed quotes (D2). Immutable: renewal inserts a new quote; a quote is never edited or deleted. ---------------------
CREATE TABLE vynvori_commerce.commerce_quotes (
  quote_id uuid PRIMARY KEY,
  owner_user_id uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  storefront_id text NOT NULL CHECK (storefront_id ~ '^[a-z][a-z0-9-]{1,30}$'),
  medusa_sales_channel_id text NOT NULL CHECK (medusa_sales_channel_id ~ '^[A-Za-z0-9_]{1,128}$'),
  composition_id uuid NOT NULL,
  composition_version_id uuid NOT NULL,
  scene_sha256 text NOT NULL CHECK (scene_sha256 ~ '^[a-f0-9]{64}$'),
  print_profile_id text NOT NULL,
  print_profile_version text NOT NULL,
  profile_status text NOT NULL CHECK (profile_status IN ('approved', 'sandbox_quote_only')),
  medusa_variant_id text NOT NULL CHECK (medusa_variant_id ~ '^[A-Za-z0-9_]{1,128}$'),
  zones text[] NOT NULL CHECK (cardinality(zones) >= 1 AND array_position(zones, NULL) IS NULL),
  medusa_region_id text NOT NULL CHECK (medusa_region_id ~ '^[A-Za-z0-9_]{1,128}$'),
  currency text NOT NULL CHECK (currency ~ '^[a-z]{3}$'),
  components jsonb NOT NULL CHECK (jsonb_typeof(components) = 'array' AND jsonb_array_length(components) >= 1),
  unit_price_minor bigint NOT NULL CHECK (unit_price_minor >= 0),
  quantity integer NOT NULL CHECK (quantity = 1),
  price_policy_version text NOT NULL CHECK (price_policy_version ~ '^[A-Za-z0-9._:-]{1,64}$'),
  tax_policy_version text NOT NULL CHECK (tax_policy_version ~ '^[A-Za-z0-9._:-]{1,64}$'),
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9._-]{1,64}$'),
  content_sha256 text NOT NULL UNIQUE CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  signature text NOT NULL CHECK (signature ~ '^[a-f0-9]{64}$'),
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  -- SHA-256 of the canonical CREATE request: the same key with a different request is a conflict, never a second quote.
  request_sha256 text NOT NULL CHECK (request_sha256 ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT commerce_quotes_expiry_after_issue CHECK (expires_at > issued_at),
  CONSTRAINT commerce_quotes_owner_idempotency UNIQUE (owner_user_id, idempotency_key),
  CONSTRAINT commerce_quotes_version FOREIGN KEY (composition_id, composition_version_id)
    REFERENCES vynvori_composition.composition_versions(composition_id, id) ON DELETE RESTRICT,
  CONSTRAINT commerce_quotes_profile FOREIGN KEY (print_profile_id, print_profile_version)
    REFERENCES vynvori_composition.print_profiles(profile_id, version) ON DELETE RESTRICT
);
CREATE INDEX commerce_quotes_owner ON vynvori_commerce.commerce_quotes (owner_user_id, created_at DESC);

-- Defence in depth: the quoted owner, brand, scene and print profile must be the frozen version's own (D2, D6, C-08).
CREATE FUNCTION vynvori_commerce.check_quote_matches_version() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE version_row record;
BEGIN
  SELECT v.scene_sha256, v.print_profile_id, v.print_profile_version, c.owner_user_id, c.storefront_id
    INTO version_row
    FROM vynvori_composition.composition_versions v
    JOIN vynvori_composition.compositions c ON c.id = v.composition_id
   WHERE v.composition_id = NEW.composition_id AND v.id = NEW.composition_version_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'quote references no frozen version' USING ERRCODE = 'foreign_key_violation'; END IF;
  IF version_row.owner_user_id IS DISTINCT FROM NEW.owner_user_id THEN RAISE EXCEPTION 'quote owner is not the composition owner' USING ERRCODE = 'check_violation'; END IF;
  IF version_row.storefront_id IS DISTINCT FROM NEW.storefront_id THEN RAISE EXCEPTION 'quote storefront is not the composition storefront' USING ERRCODE = 'check_violation'; END IF;
  IF version_row.scene_sha256 <> NEW.scene_sha256 OR version_row.print_profile_id <> NEW.print_profile_id
     OR version_row.print_profile_version <> NEW.print_profile_version THEN
    RAISE EXCEPTION 'quote does not match the frozen version' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER commerce_quotes_match_version BEFORE INSERT ON vynvori_commerce.commerce_quotes
  FOR EACH ROW EXECUTE FUNCTION vynvori_commerce.check_quote_matches_version();
CREATE TRIGGER commerce_quotes_immutable BEFORE UPDATE OR DELETE ON vynvori_commerce.commerce_quotes
  FOR EACH ROW EXECUTE FUNCTION vynvori_commerce.reject_mutation();
CREATE TRIGGER commerce_quotes_no_truncate BEFORE TRUNCATE ON vynvori_commerce.commerce_quotes
  FOR EACH STATEMENT EXECUTE FUNCTION vynvori_commerce.reject_mutation();

-- ---- Inbox (D8): every received event once per producer, deduplicated on event id and on nonce. ------------------------
CREATE TABLE vynvori_commerce.integration_inbox (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  producer text NOT NULL CHECK (producer ~ '^[a-z][a-z0-9-]{1,40}$'),
  event_id text NOT NULL CHECK (event_id ~ '^[A-Za-z0-9._:-]{1,160}$'),
  nonce text NOT NULL CHECK (nonce ~ '^[A-Za-z0-9._:-]{8,160}$'),
  event_type text NOT NULL CHECK (event_type ~ '^[a-z][a-z0-9_.]{1,80}$'),
  envelope jsonb NOT NULL CHECK (jsonb_typeof(envelope) = 'object'),
  payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[a-f0-9]{64}$'),
  status text NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'processed', 'quarantined', 'parked')),
  status_reason text NULL CHECK (status_reason IS NULL OR status_reason ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  received_at timestamptz NOT NULL DEFAULT now(),
  status_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT integration_inbox_event UNIQUE (producer, event_id),
  CONSTRAINT integration_inbox_nonce UNIQUE (producer, nonce),
  CONSTRAINT integration_inbox_reason CHECK ((status IN ('quarantined', 'parked')) = (status_reason IS NOT NULL))
);
CREATE INDEX integration_inbox_open ON vynvori_commerce.integration_inbox (id) WHERE status = 'received';

-- Only the status moves, and only forward: received -> processed | quarantined | parked; parked -> processed | quarantined.
CREATE FUNCTION vynvori_commerce.check_inbox_transition() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF (NEW.id, NEW.producer, NEW.event_id, NEW.nonce, NEW.event_type, NEW.envelope, NEW.payload_sha256, NEW.received_at)
     IS DISTINCT FROM (OLD.id, OLD.producer, OLD.event_id, OLD.nonce, OLD.event_type, OLD.envelope, OLD.payload_sha256, OLD.received_at) THEN
    RAISE EXCEPTION 'integration_inbox: only the status may change' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT ((OLD.status = 'received' AND NEW.status IN ('processed', 'quarantined', 'parked'))
          OR (OLD.status = 'parked' AND NEW.status IN ('processed', 'quarantined'))) THEN
    RAISE EXCEPTION 'integration_inbox: illegal transition % -> %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  NEW.status_at := now();
  RETURN NEW;
END
$fn$;
-- A row is born received: nothing can insert an already processed, quarantined or parked event.
CREATE FUNCTION vynvori_commerce.check_inbox_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF NEW.status <> 'received' OR NEW.status_reason IS NOT NULL THEN
    RAISE EXCEPTION 'integration_inbox: a new event is always received' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER integration_inbox_insert BEFORE INSERT ON vynvori_commerce.integration_inbox
  FOR EACH ROW EXECUTE FUNCTION vynvori_commerce.check_inbox_insert();
CREATE TRIGGER integration_inbox_transition BEFORE UPDATE ON vynvori_commerce.integration_inbox
  FOR EACH ROW EXECUTE FUNCTION vynvori_commerce.check_inbox_transition();
CREATE TRIGGER integration_inbox_no_delete BEFORE DELETE ON vynvori_commerce.integration_inbox
  FOR EACH ROW EXECUTE FUNCTION vynvori_commerce.reject_mutation();
CREATE TRIGGER integration_inbox_no_truncate BEFORE TRUNCATE ON vynvori_commerce.integration_inbox
  FOR EACH STATEMENT EXECUTE FUNCTION vynvori_commerce.reject_mutation();

-- ---- Outbox (D11): committed in the same transaction as the change it announces; leased delivery; dead letter. ----------
CREATE TABLE vynvori_commerce.integration_outbox (
  id uuid PRIMARY KEY,
  topic text NOT NULL CHECK (topic ~ '^[a-z][a-z0-9_.]{1,80}$'),
  aggregate_id text NOT NULL CHECK (aggregate_id ~ '^[A-Za-z0-9._:-]{1,160}$'),
  idempotency_key text NOT NULL UNIQUE CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,200}$'),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[a-f0-9]{64}$'),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'in_flight', 'delivered', 'dead')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz NULL,
  claim_token uuid NULL,
  last_error text NULL CHECK (last_error IS NULL OR last_error ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz NULL,
  CONSTRAINT integration_outbox_lease CHECK ((state = 'in_flight') = (lease_until IS NOT NULL AND claim_token IS NOT NULL)),
  CONSTRAINT integration_outbox_delivered CHECK ((state = 'delivered') = (delivered_at IS NOT NULL))
);
CREATE INDEX integration_outbox_due ON vynvori_commerce.integration_outbox (next_attempt_at) WHERE state IN ('pending', 'in_flight');

-- The message itself never changes; only delivery bookkeeping moves. delivered and dead are final (a dead letter is replayed
-- by enqueuing a new row with a new key, so history is never rewritten).
CREATE FUNCTION vynvori_commerce.check_outbox_transition() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF (NEW.id, NEW.topic, NEW.aggregate_id, NEW.idempotency_key, NEW.payload, NEW.payload_sha256, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.topic, OLD.aggregate_id, OLD.idempotency_key, OLD.payload, OLD.payload_sha256, OLD.created_at) THEN
    RAISE EXCEPTION 'integration_outbox: the message is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.state IN ('delivered', 'dead') THEN
    RAISE EXCEPTION 'integration_outbox: % is final', OLD.state USING ERRCODE = 'check_violation';
  END IF;
  -- Allowed moves. A claim (pending -> in_flight, or re-claim of an EXPIRED lease under a new token) counts exactly one
  -- attempt; every other move keeps the count. A live lease can only be extended under its own token, never taken over.
  IF NOT (
       (OLD.state = 'pending'   AND NEW.state = 'pending'   AND NEW.attempts = OLD.attempts)
    OR (OLD.state = 'pending'   AND NEW.state = 'in_flight' AND NEW.attempts = OLD.attempts + 1)
    OR (OLD.state = 'pending'   AND NEW.state = 'dead'      AND NEW.attempts = OLD.attempts)
    OR (OLD.state = 'in_flight' AND NEW.state = 'in_flight' AND NEW.claim_token = OLD.claim_token AND NEW.attempts = OLD.attempts)
    OR (OLD.state = 'in_flight' AND NEW.state = 'in_flight' AND NEW.claim_token <> OLD.claim_token AND OLD.lease_until <= now()
        AND NEW.attempts = OLD.attempts + 1)
    OR (OLD.state = 'in_flight' AND NEW.state IN ('pending', 'delivered', 'dead') AND NEW.attempts = OLD.attempts)
  ) THEN
    RAISE EXCEPTION 'integration_outbox: illegal move % -> % (attempts % -> %)', OLD.state, NEW.state, OLD.attempts, NEW.attempts
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
-- A message is born pending with no attempt, no lease and no error.
CREATE FUNCTION vynvori_commerce.check_outbox_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF NEW.state <> 'pending' OR NEW.attempts <> 0 OR NEW.lease_until IS NOT NULL OR NEW.claim_token IS NOT NULL
     OR NEW.last_error IS NOT NULL OR NEW.delivered_at IS NOT NULL THEN
    RAISE EXCEPTION 'integration_outbox: a new message is always pending with no attempt' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER integration_outbox_insert BEFORE INSERT ON vynvori_commerce.integration_outbox
  FOR EACH ROW EXECUTE FUNCTION vynvori_commerce.check_outbox_insert();
CREATE TRIGGER integration_outbox_transition BEFORE UPDATE ON vynvori_commerce.integration_outbox
  FOR EACH ROW EXECUTE FUNCTION vynvori_commerce.check_outbox_transition();
CREATE TRIGGER integration_outbox_no_delete BEFORE DELETE ON vynvori_commerce.integration_outbox
  FOR EACH ROW EXECUTE FUNCTION vynvori_commerce.reject_mutation();
CREATE TRIGGER integration_outbox_no_truncate BEFORE TRUNCATE ON vynvori_commerce.integration_outbox
  FOR EACH STATEMENT EXECUTE FUNCTION vynvori_commerce.reject_mutation();
