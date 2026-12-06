-- 0003_order_intake (ADR-0030 D9, D10; M4 S8). Commerce journal number 0003 (Root swap 2026-12-06 09:53Z: S7 took 0002) and
-- advisory-lock key (742110, 5) are allocated in the registry. Additive: four new tables in vynvori_commerce and their guard
-- functions. It reads (never alters) vynvori_identity through one foreign key and the 0001 inbox through another. No grants, no
-- roles, no data, and no value (amount, lifetime, limit) has a default. Medusa stays the system of record: every Medusa id is
-- text with a format CHECK and a unique index, never a foreign key into Medusa.

-- ---- Order mirror (D9): one row per Medusa order whose capture was fetched and verified. Immutable once written. ----------
CREATE TABLE vynvori_commerce.commerce_orders (
  medusa_order_id text PRIMARY KEY CHECK (medusa_order_id ~ '^[A-Za-z0-9_]{1,128}$'),
  owner_user_id uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  medusa_customer_id text NOT NULL CHECK (medusa_customer_id ~ '^[A-Za-z0-9_]{1,128}$'),
  storefront_id text NOT NULL CHECK (storefront_id ~ '^[a-z][a-z0-9-]{1,30}$'),
  medusa_sales_channel_id text NOT NULL CHECK (medusa_sales_channel_id ~ '^[A-Za-z0-9_]{1,128}$'),
  medusa_region_id text NOT NULL CHECK (medusa_region_id ~ '^[A-Za-z0-9_]{1,128}$'),
  -- The (mock) shipping method, so M5 has the ship method without re-reading Medusa (reconciliation G-09).
  shipping_option_ids text[] NOT NULL CHECK (cardinality(shipping_option_ids) >= 1 AND array_position(shipping_option_ids, NULL) IS NULL),
  currency text NOT NULL CHECK (currency ~ '^[a-z]{3}$'),
  total_minor bigint NOT NULL CHECK (total_minor >= 0),
  captured_minor bigint NOT NULL CHECK (captured_minor >= 0),
  medusa_capture_id text NOT NULL CHECK (medusa_capture_id ~ '^[A-Za-z0-9_]{1,128}$'),
  -- Dispute state as fetched at intake. No processor source exists yet, so it is normally 'unknown' (G-02); 'open' never intakes.
  dispute_status_at_intake text NOT NULL CHECK (dispute_status_at_intake IN ('none', 'unknown')),
  sandbox boolean NOT NULL,
  inbox_id bigint NOT NULL UNIQUE REFERENCES vynvori_commerce.integration_inbox(id) ON DELETE RESTRICT,
  placed_at timestamptz NOT NULL,
  verified_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- D9: only a fully captured order is mirrored ("paid" is captured == total; Medusa's order status is not read, fact 8).
  CONSTRAINT commerce_orders_fully_captured CHECK (captured_minor = total_minor)
);
CREATE INDEX commerce_orders_owner ON vynvori_commerce.commerce_orders (owner_user_id, created_at DESC);
CREATE TRIGGER commerce_orders_immutable BEFORE UPDATE OR DELETE ON vynvori_commerce.commerce_orders
  FOR EACH ROW EXECUTE FUNCTION vynvori_commerce.reject_mutation();
CREATE TRIGGER commerce_orders_no_truncate BEFORE TRUNCATE ON vynvori_commerce.commerce_orders
  FOR EACH STATEMENT EXECUTE FUNCTION vynvori_commerce.reject_mutation();

-- ---- Order history (D10): payment and order movements, appended once per Medusa reference, never edited or erased. -----------
CREATE TABLE vynvori_commerce.commerce_order_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  medusa_order_id text NOT NULL REFERENCES vynvori_commerce.commerce_orders(medusa_order_id) ON DELETE RESTRICT,
  kind text NOT NULL CHECK (kind IN ('payment_captured', 'payment_refunded', 'order_canceled')),
  -- The capture or refund id; the order id itself for a cancel (one cancel per order).
  medusa_ref_id text NOT NULL CHECK (medusa_ref_id ~ '^[A-Za-z0-9_]{1,128}$'),
  amount_minor bigint NULL CHECK (amount_minor IS NULL OR amount_minor >= 0),
  inbox_id bigint NULL REFERENCES vynvori_commerce.integration_inbox(id) ON DELETE RESTRICT,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT commerce_order_events_once UNIQUE (medusa_order_id, kind, medusa_ref_id),
  CONSTRAINT commerce_order_events_amount CHECK ((kind = 'order_canceled') = (amount_minor IS NULL))
);
CREATE TRIGGER commerce_order_events_immutable BEFORE UPDATE OR DELETE ON vynvori_commerce.commerce_order_events
  FOR EACH ROW EXECUTE FUNCTION vynvori_commerce.reject_mutation();
CREATE TRIGGER commerce_order_events_no_truncate BEFORE TRUNCATE ON vynvori_commerce.commerce_order_events
  FOR EACH STATEMENT EXECUTE FUNCTION vynvori_commerce.reject_mutation();

-- ---- Digital entitlements (doc 04; contract DigitalExportEntitlementV1). S8 creates the table; S12 writes export lines. -----
CREATE TABLE vynvori_commerce.digital_entitlements (
  id uuid PRIMARY KEY,
  owner_user_id uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  storefront_id text NOT NULL CHECK (storefront_id ~ '^[a-z][a-z0-9-]{1,30}$'),
  medusa_order_id text NOT NULL REFERENCES vynvori_commerce.commerce_orders(medusa_order_id) ON DELETE RESTRICT,
  medusa_order_line_id text NOT NULL CHECK (medusa_order_line_id ~ '^[A-Za-z0-9_]{1,128}$'),
  export_kind text NOT NULL CHECK (export_kind IN ('artwork_export', 'composition_export')),
  source_version_id uuid NOT NULL,
  source_version_sha256 text NOT NULL CHECK (source_version_sha256 ~ '^[a-f0-9]{64}$'),
  export_profile_version text NOT NULL CHECK (export_profile_version ~ '^[A-Za-z0-9._:@-]{1,128}$'),
  verified_capture_id text NOT NULL CHECK (verified_capture_id ~ '^[A-Za-z0-9_]{1,128}$'),
  rights_policy_version text NOT NULL CHECK (rights_policy_version ~ '^[A-Za-z0-9._:-]{1,64}$'),
  terms_version text NOT NULL CHECK (terms_version ~ '^[A-Za-z0-9._:-]{1,64}$'),
  status text NOT NULL CHECK (status IN ('paid_pending_artifact', 'under_review', 'ready', 'revoked', 'refunded')),
  artifact_id text NULL CHECK (artifact_id IS NULL OR artifact_id ~ '^[A-Za-z0-9._:-]{1,160}$'),
  artifact_sha256 text NULL CHECK (artifact_sha256 IS NULL OR artifact_sha256 ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  status_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT digital_entitlements_once UNIQUE (medusa_order_line_id, export_kind, source_version_id, export_profile_version),
  -- Artifact and its hash travel together; none before ready, both at ready, and a revoked or refunded entitlement keeps whatever
  -- it had (the ready artifact is immutable, so revoking or refunding a ready entitlement must not need to clear it).
  CONSTRAINT digital_entitlements_artifact CHECK ((artifact_id IS NULL) = (artifact_sha256 IS NULL)
    AND (status <> 'ready' OR artifact_id IS NOT NULL)
    AND (status NOT IN ('paid_pending_artifact', 'under_review') OR artifact_id IS NULL))
);
CREATE INDEX digital_entitlements_owner ON vynvori_commerce.digital_entitlements (owner_user_id, created_at DESC);

-- Born paid_pending_artifact with no artifact; only status (and the artifact when it becomes ready) moves, and only forward.
CREATE FUNCTION vynvori_commerce.check_entitlement_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF NEW.status <> 'paid_pending_artifact' OR NEW.artifact_id IS NOT NULL OR NEW.artifact_sha256 IS NOT NULL THEN
    RAISE EXCEPTION 'digital_entitlements: a new entitlement is always paid_pending_artifact' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE FUNCTION vynvori_commerce.check_entitlement_transition() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF (NEW.id, NEW.owner_user_id, NEW.storefront_id, NEW.medusa_order_id, NEW.medusa_order_line_id, NEW.export_kind, NEW.source_version_id,
      NEW.source_version_sha256, NEW.export_profile_version, NEW.verified_capture_id, NEW.rights_policy_version, NEW.terms_version, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.owner_user_id, OLD.storefront_id, OLD.medusa_order_id, OLD.medusa_order_line_id, OLD.export_kind, OLD.source_version_id,
      OLD.source_version_sha256, OLD.export_profile_version, OLD.verified_capture_id, OLD.rights_policy_version, OLD.terms_version, OLD.created_at) THEN
    RAISE EXCEPTION 'digital_entitlements: only the status and the artifact may change' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status = 'ready' AND (NEW.artifact_id, NEW.artifact_sha256) IS DISTINCT FROM (OLD.artifact_id, OLD.artifact_sha256) THEN
    RAISE EXCEPTION 'digital_entitlements: a ready artifact is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT ((OLD.status = 'paid_pending_artifact' AND NEW.status IN ('under_review', 'ready', 'revoked', 'refunded'))
       OR (OLD.status = 'under_review' AND NEW.status IN ('paid_pending_artifact', 'ready', 'revoked', 'refunded'))
       OR (OLD.status = 'ready' AND NEW.status IN ('revoked', 'refunded'))) THEN
    RAISE EXCEPTION 'digital_entitlements: illegal transition % -> %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  NEW.status_at := now();
  RETURN NEW;
END
$fn$;
CREATE TRIGGER digital_entitlements_insert BEFORE INSERT ON vynvori_commerce.digital_entitlements
  FOR EACH ROW EXECUTE FUNCTION vynvori_commerce.check_entitlement_insert();
CREATE TRIGGER digital_entitlements_transition BEFORE UPDATE ON vynvori_commerce.digital_entitlements
  FOR EACH ROW EXECUTE FUNCTION vynvori_commerce.check_entitlement_transition();
CREATE TRIGGER digital_entitlements_no_delete BEFORE DELETE ON vynvori_commerce.digital_entitlements
  FOR EACH ROW EXECUTE FUNCTION vynvori_commerce.reject_mutation();
CREATE TRIGGER digital_entitlements_no_truncate BEFORE TRUNCATE ON vynvori_commerce.digital_entitlements
  FOR EACH STATEMENT EXECUTE FUNCTION vynvori_commerce.reject_mutation();

-- ---- Reconciliation findings (D9): a human looks at each one. Raised once per key; only resolution moves. -------------------
CREATE TABLE vynvori_commerce.reconciliation_findings (
  id uuid PRIMARY KEY,
  finding_key text NOT NULL UNIQUE CHECK (finding_key ~ '^[A-Za-z0-9._:-]{8,240}$'),
  code text NOT NULL CHECK (code ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  medusa_order_id text NULL CHECK (medusa_order_id IS NULL OR medusa_order_id ~ '^[A-Za-z0-9_]{1,128}$'),
  inbox_id bigint NULL REFERENCES vynvori_commerce.integration_inbox(id) ON DELETE RESTRICT,
  -- Coarse, ids-only detail: never an address, payment detail, artwork or prompt (doc 10).
  detail jsonb NOT NULL CHECK (jsonb_typeof(detail) = 'object' AND pg_column_size(detail) <= 4096),
  state text NOT NULL CHECK (state IN ('open', 'resolved')),
  resolved_by text NULL CHECK (resolved_by IS NULL OR resolved_by ~ '^[A-Za-z0-9._:@-]{1,128}$'),
  resolution_code text NULL CHECK (resolution_code IS NULL OR resolution_code ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz NULL,
  CONSTRAINT reconciliation_findings_resolution CHECK ((state = 'resolved') = (resolved_at IS NOT NULL AND resolved_by IS NOT NULL AND resolution_code IS NOT NULL))
);
CREATE INDEX reconciliation_findings_open ON vynvori_commerce.reconciliation_findings (created_at) WHERE state = 'open';

CREATE FUNCTION vynvori_commerce.check_finding_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF NEW.state <> 'open' OR NEW.resolved_at IS NOT NULL OR NEW.resolved_by IS NOT NULL OR NEW.resolution_code IS NOT NULL THEN
    RAISE EXCEPTION 'reconciliation_findings: a finding is always raised open' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE FUNCTION vynvori_commerce.check_finding_transition() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF (NEW.id, NEW.finding_key, NEW.code, NEW.medusa_order_id, NEW.inbox_id, NEW.detail, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.finding_key, OLD.code, OLD.medusa_order_id, OLD.inbox_id, OLD.detail, OLD.created_at) THEN
    RAISE EXCEPTION 'reconciliation_findings: the finding itself is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT (OLD.state = 'open' AND NEW.state = 'resolved') THEN
    RAISE EXCEPTION 'reconciliation_findings: illegal transition % -> %', OLD.state, NEW.state USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER reconciliation_findings_insert BEFORE INSERT ON vynvori_commerce.reconciliation_findings
  FOR EACH ROW EXECUTE FUNCTION vynvori_commerce.check_finding_insert();
CREATE TRIGGER reconciliation_findings_transition BEFORE UPDATE ON vynvori_commerce.reconciliation_findings
  FOR EACH ROW EXECUTE FUNCTION vynvori_commerce.check_finding_transition();
CREATE TRIGGER reconciliation_findings_no_delete BEFORE DELETE ON vynvori_commerce.reconciliation_findings
  FOR EACH ROW EXECUTE FUNCTION vynvori_commerce.reject_mutation();
CREATE TRIGGER reconciliation_findings_no_truncate BEFORE TRUNCATE ON vynvori_commerce.reconciliation_findings
  FOR EACH STATEMENT EXECUTE FUNCTION vynvori_commerce.reject_mutation();
