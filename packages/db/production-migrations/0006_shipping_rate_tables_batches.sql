-- 0006_shipping_rate_tables_batches (M5 S13; ADR-0031 D2, D16 and the S13 addendum; plan section 7 S13). Production journal number 0006,
-- allocated to M5 S13 by Root on 2026-12-20 (registry row in the S13 PR; the lock key stays (742110, 6); no new key). Numbers 0005
-- (M5 S11) and 0006 may land in either order: the runner applies the plan file's order and refuses a history that is not a prefix of it
-- (see the S13 addendum), so the plan.json entry of whichever lands second is placed after the first. 0006 touches nothing 0005 adds.
--
-- WHAT IT IS. Versioned, admin-verified, MANUAL rate tables for the United States (direct) and Australia (consolidation), and the
-- Australian consolidation batches that keep each customer's line, recipient reference, declared value, customs documents and tracking
-- apart (doc 09 "Shipping", doc 11 "Australia consolidation" and "US direct fulfillment", doc 17). It is additive: five tables, their
-- guards and the functions below. It alters no table of 0001 to 0004 and nothing in vynvori_identity or vynvori_composition; it reads
-- production_jobs and the hold check of 0004. No GRANT, no role, no owner change, no seed and no defaulted value; the only REVOKEs are
-- function-level FROM PUBLIC. NO NUMBER IS STORED HERE: a rate, a fee, a rate of GST, a threshold, a wait ceiling and a delay-risk price
-- are all caller-supplied data inside an immutable table version that a human verified; unset means the region stays closed.
--
-- WHO WRITES IT. Only the SECURITY DEFINER commands below. Every insert and update guard admits a write only while current_user owns
-- one of the functions meant to write that table (compared by name, failing CLOSED when a function is missing), so a role that merely
-- holds INSERT, UPDATE, pg_write_all_data or superuser is refused once the rollout re-owns the functions to a dedicated NOLOGIN role and
-- grants EXECUTE to one caller role (founder-executed, never in a migration). Every guard is ENABLE ALWAYS.
--
-- WHAT A RATE TABLE IS. One immutable row per (storefront, region, version): the payload (validated in full by packages/commerce before
-- it is stored; the database checks only that it is an object of the right schema and region), its SHA-256 (computed HERE from the
-- stored jsonb, so it cannot be forged), source, author, an effective window and an EXPIRY (a table with no expiry is never accepted: a
-- stale rate must stop quoting). Approval is a separate act by an administrator who is not the author (admin-verified): draft -> approved
-- -> revoked, history append-only. A table is ACTIVE at a time T when it is approved and T is inside its window; the active table of a
-- region is the highest NON-DRAFT version that has started (effective_from reached), and only if that version is approved and not yet
-- expired: a newer revoked or expired version CLOSES the region (it never falls back to an older approved table), a version that has not
-- started yet closes nothing, and a draft never closes or opens anything. A draft, a revoked
-- or an expired table is never active, so a region with no
-- active table is CLOSED (no ETA, no batch, no attach, no dispatch).
--
-- WHAT A BATCH IS. An Australian batch is opened only while the feature flag shipping.australia_batch is open (the caller passes the
-- value; only an exact true opens) and an AU table is active. Lines attach only for jobs that are printed or packed, not on hold, of the
-- same storefront, and never by the job's own customer. Settling a batch (threshold or deadline) is checked against the database's own
-- clock and the active table: the threshold needs the table's minimum line count; the deadline needs the earliest wait ceiling to have
-- passed; the decision must name the active table and its hash and account for EVERY attached line exactly once (dispatch, direct or
-- customer decision). The decision's arithmetic is the evaluator's (packages/commerce, pure, tested); the database does not recompute
-- costs and says so in the ADR. A customer who is offered an alternative decides only as the line's own owner.
--
-- NULL SAFETY. A CHECK or IF that evaluates to NULL passes in PostgreSQL, so every comparison below is IS [NOT] DISTINCT FROM or COALESCE.

CREATE TABLE vynvori_production.shipping_rate_tables (
  id uuid PRIMARY KEY,
  storefront_id text NOT NULL CHECK (storefront_id ~ '^[a-z][a-z0-9-]{1,30}$'),
  region text NOT NULL CHECK (region IN ('US', 'AU')),
  table_version integer NOT NULL CHECK (table_version >= 1),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[a-f0-9]{64}$'),
  -- Where the figures came from (a carrier quotation reference, an operations ticket): a reference, never the document.
  source text NOT NULL CHECK (source ~ '^[A-Za-z0-9._:-]{1,160}$'),
  authored_by uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  effective_from timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  approval_status text NOT NULL CHECK (approval_status IN ('draft', 'approved', 'revoked')),
  verified_by uuid NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  verified_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT shipping_rate_tables_version UNIQUE (storefront_id, region, table_version),
  CONSTRAINT shipping_rate_tables_window CHECK (expires_at > effective_from),
  CONSTRAINT shipping_rate_tables_approval CHECK ((approval_status = 'draft') = (verified_by IS NULL) AND (verified_by IS NULL) = (verified_at IS NULL)),
  CONSTRAINT shipping_rate_tables_two_people CHECK (verified_by IS NULL OR verified_by <> authored_by)
);
CREATE INDEX shipping_rate_tables_lookup ON vynvori_production.shipping_rate_tables (storefront_id, region, table_version DESC);

CREATE TABLE vynvori_production.shipping_rate_table_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  rate_table_id uuid NOT NULL REFERENCES vynvori_production.shipping_rate_tables(id) ON DELETE RESTRICT,
  event text NOT NULL CHECK (event IN ('approve', 'revoke')),
  actor_user_id uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  actor_role text NOT NULL CHECK (actor_role = 'administrator'),
  reason_code text NULL CHECK (reason_code IS NULL OR reason_code ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  evidence_ref text NOT NULL CHECK (evidence_ref ~ '^[A-Za-z0-9._:-]{1,160}$'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT shipping_rate_table_events_once UNIQUE (rate_table_id, event),
  CONSTRAINT shipping_rate_table_events_reason CHECK ((event = 'revoke') = (reason_code IS NOT NULL))
);

CREATE TABLE vynvori_production.shipping_batches (
  id uuid PRIMARY KEY,
  storefront_id text NOT NULL CHECK (storefront_id ~ '^[a-z][a-z0-9-]{1,30}$'),
  region text NOT NULL CHECK (region = 'AU'),
  state text NOT NULL CHECK (state IN ('open', 'dispatched', 'closed')),
  opened_by uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  settled_by uuid NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  settled_at timestamptz NULL,
  settle_trigger text NULL CHECK (settle_trigger IN ('threshold', 'deadline')),
  rate_table_id uuid NULL REFERENCES vynvori_production.shipping_rate_tables(id) ON DELETE RESTRICT,
  decision jsonb NULL CHECK (decision IS NULL OR jsonb_typeof(decision) = 'object'),
  decision_sha256 text NULL CHECK (decision_sha256 IS NULL OR decision_sha256 ~ '^[a-f0-9]{64}$'),
  manifest jsonb NULL CHECK (manifest IS NULL OR jsonb_typeof(manifest) = 'array'),
  manifest_sha256 text NULL CHECK (manifest_sha256 IS NULL OR manifest_sha256 ~ '^[a-f0-9]{64}$'),
  bundle_tracking_ref text NULL CHECK (bundle_tracking_ref IS NULL OR bundle_tracking_ref ~ '^[A-Za-z0-9._:-]{1,160}$'),
  CONSTRAINT shipping_batches_settled CHECK (num_nulls(settled_by, settled_at, settle_trigger, rate_table_id, decision, decision_sha256, manifest, manifest_sha256) IN (0, 8)
    AND (num_nulls(settled_by, settled_at, settle_trigger, rate_table_id, decision, decision_sha256, manifest, manifest_sha256) = 8) = (state = 'open')),
  CONSTRAINT shipping_batches_tracking CHECK (bundle_tracking_ref IS NULL OR state = 'dispatched')
);
-- One collecting batch per brand at a time: lines never scatter across parallel open batches.
CREATE UNIQUE INDEX shipping_batches_one_open ON vynvori_production.shipping_batches (storefront_id) WHERE state = 'open';

CREATE TABLE vynvori_production.shipping_batch_lines (
  id uuid PRIMARY KEY,
  batch_id uuid NOT NULL REFERENCES vynvori_production.shipping_batches(id) ON DELETE RESTRICT,
  -- A job has at most one line, ever: a line that leaves the batch keeps its row and its history (chain of custody).
  production_job_id uuid NOT NULL UNIQUE REFERENCES vynvori_production.production_jobs(id) ON DELETE RESTRICT,
  medusa_order_id text NOT NULL,
  medusa_line_item_id text NOT NULL,
  owner_user_id uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  storefront_id text NOT NULL,
  -- Opaque reference to the recipient's shipping address held in Medusa (the system of record). No name or address is stored here.
  recipient_ref text NOT NULL CHECK (recipient_ref ~ '^[A-Za-z0-9._:-]{1,160}$'),
  declared_value_minor bigint NOT NULL CHECK (declared_value_minor > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  weight_grams integer NOT NULL CHECK (weight_grams > 0),
  length_mm integer NOT NULL CHECK (length_mm > 0),
  width_mm integer NOT NULL CHECK (width_mm > 0),
  height_mm integer NOT NULL CHECK (height_mm > 0),
  customs_document_refs jsonb NOT NULL CHECK (jsonb_typeof(customs_document_refs) = 'array' AND jsonb_array_length(customs_document_refs) >= 1),
  -- The earliest the customer's contractual wait ends and the delivery date they were promised, both from the order as it was sold.
  wait_ceiling_at timestamptz NOT NULL,
  promised_delivery_by timestamptz NOT NULL,
  -- The table version the customer's ETA was grounded in at checkout.
  quoted_rate_table_id uuid NOT NULL REFERENCES vynvori_production.shipping_rate_tables(id) ON DELETE RESTRICT,
  line_state text NOT NULL CHECK (line_state IN ('attached', 'removed', 'dispatched', 'direct_selected', 'awaiting_customer_decision', 'alternative_accepted', 'cancelled_for_refund')),
  offered_alternatives jsonb NULL CHECK (offered_alternatives IS NULL OR jsonb_typeof(offered_alternatives) = 'array'),
  tracking_ref text NULL CHECK (tracking_ref IS NULL OR tracking_ref ~ '^[A-Za-z0-9._:-]{1,160}$'),
  attached_by uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  attached_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  line_state_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT shipping_batch_lines_promise CHECK (wait_ceiling_at <= promised_delivery_by),
  CONSTRAINT shipping_batch_lines_offers CHECK ((line_state IN ('awaiting_customer_decision', 'alternative_accepted', 'cancelled_for_refund')) = (offered_alternatives IS NOT NULL)),
  CONSTRAINT shipping_batch_lines_tracking CHECK (tracking_ref IS NULL OR line_state IN ('dispatched', 'direct_selected'))
);
CREATE INDEX shipping_batch_lines_batch ON vynvori_production.shipping_batch_lines (batch_id, line_state);

CREATE TABLE vynvori_production.shipping_batch_line_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  line_id uuid NOT NULL REFERENCES vynvori_production.shipping_batch_lines(id) ON DELETE RESTRICT,
  event text NOT NULL CHECK (event IN ('attached', 'removed', 'dispatched', 'direct_selected', 'awaiting_customer_decision', 'alternative_accepted', 'cancelled_for_refund', 'tracking_recorded')),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  actor_user_id uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX shipping_batch_line_events_line ON vynvori_production.shipping_batch_line_events (line_id, id);

-- ---- guards (function_owner, reject_mutation and check_production_writer come from 0001 and 0004) -------------------------------------
CREATE FUNCTION vynvori_production.check_shipping_rate_table_update() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  approve_owner text := vynvori_production.function_owner('vynvori_production.approve_shipping_rate_table(uuid,uuid,text,text)');
  revoke_owner text := vynvori_production.function_owner('vynvori_production.revoke_shipping_rate_table(uuid,uuid,text,text,text)');
BEGIN
  IF (NEW.id, NEW.storefront_id, NEW.region, NEW.table_version, NEW.payload, NEW.payload_sha256, NEW.source, NEW.authored_by, NEW.effective_from, NEW.expires_at, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.storefront_id, OLD.region, OLD.table_version, OLD.payload, OLD.payload_sha256, OLD.source, OLD.authored_by, OLD.effective_from, OLD.expires_at, OLD.created_at) THEN
    RAISE EXCEPTION 'shipping_rate_tables: a table version is immutable; only its approval may move' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.approval_status = 'draft' AND NEW.approval_status = 'approved' AND approve_owner IS NOT NULL AND approve_owner = current_user::text THEN
    RETURN NEW;
  END IF;
  IF OLD.approval_status = 'approved' AND NEW.approval_status = 'revoked' AND revoke_owner IS NOT NULL AND revoke_owner = current_user::text
     AND (NEW.verified_by, NEW.verified_at) IS NOT DISTINCT FROM (OLD.verified_by, OLD.verified_at) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'shipping_rate_tables: only approve (draft to approved) and revoke (approved to revoked) may change a table' USING ERRCODE = 'insufficient_privilege';
END
$fn$;

CREATE FUNCTION vynvori_production.check_shipping_batch_update() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  settle_owner text := vynvori_production.function_owner('vynvori_production.settle_shipping_batch(uuid,jsonb,uuid,text,boolean)');
  track_owner text := vynvori_production.function_owner('vynvori_production.record_shipping_tracking(uuid,uuid,text,uuid,text)');
BEGIN
  IF (NEW.id, NEW.storefront_id, NEW.region, NEW.opened_by, NEW.opened_at) IS DISTINCT FROM (OLD.id, OLD.storefront_id, OLD.region, OLD.opened_by, OLD.opened_at) THEN
    RAISE EXCEPTION 'shipping_batches: identity columns are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.state = 'open' AND NEW.state IN ('dispatched', 'closed') AND settle_owner IS NOT NULL AND settle_owner = current_user::text
     AND NEW.bundle_tracking_ref IS NULL THEN
    RETURN NEW;
  END IF;
  IF OLD.state = 'dispatched' AND NEW.state = 'dispatched' AND OLD.bundle_tracking_ref IS NULL AND NEW.bundle_tracking_ref IS NOT NULL
     AND track_owner IS NOT NULL AND track_owner = current_user::text
     AND (NEW.settled_by, NEW.settled_at, NEW.settle_trigger, NEW.rate_table_id, NEW.decision, NEW.decision_sha256, NEW.manifest, NEW.manifest_sha256)
         IS NOT DISTINCT FROM (OLD.settled_by, OLD.settled_at, OLD.settle_trigger, OLD.rate_table_id, OLD.decision, OLD.decision_sha256, OLD.manifest, OLD.manifest_sha256) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'shipping_batches: illegal change (a batch settles once and its tracking is set once)' USING ERRCODE = 'insufficient_privilege';
END
$fn$;

CREATE FUNCTION vynvori_production.check_shipping_line_update() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  detach_owner text := vynvori_production.function_owner('vynvori_production.detach_shipping_batch_line(uuid,uuid,text,text,text)');
  settle_owner text := vynvori_production.function_owner('vynvori_production.settle_shipping_batch(uuid,jsonb,uuid,text,boolean)');
  track_owner text := vynvori_production.function_owner('vynvori_production.record_shipping_tracking(uuid,uuid,text,uuid,text)');
  decide_owner text := vynvori_production.function_owner('vynvori_production.record_shipping_customer_decision(uuid,text,text,uuid)');
BEGIN
  IF (NEW.id, NEW.batch_id, NEW.production_job_id, NEW.medusa_order_id, NEW.medusa_line_item_id, NEW.owner_user_id, NEW.storefront_id, NEW.recipient_ref,
      NEW.declared_value_minor, NEW.currency, NEW.weight_grams, NEW.length_mm, NEW.width_mm, NEW.height_mm, NEW.customs_document_refs, NEW.wait_ceiling_at,
      NEW.promised_delivery_by, NEW.quoted_rate_table_id, NEW.attached_by, NEW.attached_at)
     IS DISTINCT FROM
     (OLD.id, OLD.batch_id, OLD.production_job_id, OLD.medusa_order_id, OLD.medusa_line_item_id, OLD.owner_user_id, OLD.storefront_id, OLD.recipient_ref,
      OLD.declared_value_minor, OLD.currency, OLD.weight_grams, OLD.length_mm, OLD.width_mm, OLD.height_mm, OLD.customs_document_refs, OLD.wait_ceiling_at,
      OLD.promised_delivery_by, OLD.quoted_rate_table_id, OLD.attached_by, OLD.attached_at) THEN
    RAISE EXCEPTION 'shipping_batch_lines: what was attached is immutable (chain of custody)' USING ERRCODE = 'restrict_violation';
  END IF;
  -- tracking: set once, by the tracking command only, state unchanged
  IF OLD.tracking_ref IS NULL AND NEW.tracking_ref IS NOT NULL AND NEW.line_state = OLD.line_state AND track_owner IS NOT NULL AND track_owner = current_user::text
     AND NEW.offered_alternatives IS NOT DISTINCT FROM OLD.offered_alternatives THEN
    RETURN NEW;
  END IF;
  IF NEW.tracking_ref IS DISTINCT FROM OLD.tracking_ref THEN
    RAISE EXCEPTION 'shipping_batch_lines: tracking is set once, by its command' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.line_state = 'attached' AND NEW.line_state = 'removed' AND detach_owner IS NOT NULL AND detach_owner = current_user::text THEN RETURN NEW; END IF;
  IF OLD.line_state = 'attached' AND NEW.line_state IN ('dispatched', 'direct_selected', 'awaiting_customer_decision') AND settle_owner IS NOT NULL AND settle_owner = current_user::text THEN RETURN NEW; END IF;
  IF OLD.line_state = 'awaiting_customer_decision' AND NEW.line_state IN ('alternative_accepted', 'cancelled_for_refund') AND decide_owner IS NOT NULL AND decide_owner = current_user::text
     AND NEW.offered_alternatives IS NOT DISTINCT FROM OLD.offered_alternatives THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'shipping_batch_lines: illegal line transition % -> %', OLD.line_state, NEW.line_state USING ERRCODE = 'check_violation';
END
$fn$;

CREATE TRIGGER shipping_rate_tables_insert BEFORE INSERT ON vynvori_production.shipping_rate_tables
  FOR EACH ROW EXECUTE FUNCTION vynvori_production.check_production_writer('vynvori_production.create_shipping_rate_table(uuid,text,text,jsonb,text,timestamptz,timestamptz,uuid,text)');
CREATE TRIGGER shipping_rate_tables_update BEFORE UPDATE ON vynvori_production.shipping_rate_tables FOR EACH ROW EXECUTE FUNCTION vynvori_production.check_shipping_rate_table_update();
CREATE TRIGGER shipping_rate_tables_no_delete BEFORE DELETE ON vynvori_production.shipping_rate_tables FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER shipping_rate_tables_no_truncate BEFORE TRUNCATE ON vynvori_production.shipping_rate_tables FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER shipping_rate_table_events_insert BEFORE INSERT ON vynvori_production.shipping_rate_table_events
  FOR EACH ROW EXECUTE FUNCTION vynvori_production.check_production_writer('vynvori_production.approve_shipping_rate_table(uuid,uuid,text,text)', 'vynvori_production.revoke_shipping_rate_table(uuid,uuid,text,text,text)');
CREATE TRIGGER shipping_rate_table_events_immutable BEFORE UPDATE OR DELETE ON vynvori_production.shipping_rate_table_events FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER shipping_rate_table_events_no_truncate BEFORE TRUNCATE ON vynvori_production.shipping_rate_table_events FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER shipping_batches_insert BEFORE INSERT ON vynvori_production.shipping_batches
  FOR EACH ROW EXECUTE FUNCTION vynvori_production.check_production_writer('vynvori_production.open_shipping_batch(uuid,text,uuid,text,boolean)');
CREATE TRIGGER shipping_batches_update BEFORE UPDATE ON vynvori_production.shipping_batches FOR EACH ROW EXECUTE FUNCTION vynvori_production.check_shipping_batch_update();
CREATE TRIGGER shipping_batches_no_delete BEFORE DELETE ON vynvori_production.shipping_batches FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER shipping_batches_no_truncate BEFORE TRUNCATE ON vynvori_production.shipping_batches FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER shipping_batch_lines_insert BEFORE INSERT ON vynvori_production.shipping_batch_lines
  FOR EACH ROW EXECUTE FUNCTION vynvori_production.check_production_writer('vynvori_production.attach_shipping_batch_line(uuid,uuid,uuid,text,bigint,text,integer,integer,integer,integer,jsonb,timestamptz,timestamptz,uuid,uuid,text,boolean)');
CREATE TRIGGER shipping_batch_lines_update BEFORE UPDATE ON vynvori_production.shipping_batch_lines FOR EACH ROW EXECUTE FUNCTION vynvori_production.check_shipping_line_update();
CREATE TRIGGER shipping_batch_lines_no_delete BEFORE DELETE ON vynvori_production.shipping_batch_lines FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER shipping_batch_lines_no_truncate BEFORE TRUNCATE ON vynvori_production.shipping_batch_lines FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER shipping_batch_line_events_insert BEFORE INSERT ON vynvori_production.shipping_batch_line_events
  FOR EACH ROW EXECUTE FUNCTION vynvori_production.check_production_writer(
    'vynvori_production.attach_shipping_batch_line(uuid,uuid,uuid,text,bigint,text,integer,integer,integer,integer,jsonb,timestamptz,timestamptz,uuid,uuid,text,boolean)',
    'vynvori_production.detach_shipping_batch_line(uuid,uuid,text,text,text)', 'vynvori_production.settle_shipping_batch(uuid,jsonb,uuid,text,boolean)',
    'vynvori_production.record_shipping_tracking(uuid,uuid,text,uuid,text)', 'vynvori_production.record_shipping_customer_decision(uuid,text,text,uuid)');
CREATE TRIGGER shipping_batch_line_events_immutable BEFORE UPDATE OR DELETE ON vynvori_production.shipping_batch_line_events FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER shipping_batch_line_events_no_truncate BEFORE TRUNCATE ON vynvori_production.shipping_batch_line_events FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();

ALTER TABLE vynvori_production.shipping_rate_tables ENABLE ALWAYS TRIGGER shipping_rate_tables_insert, ENABLE ALWAYS TRIGGER shipping_rate_tables_update,
  ENABLE ALWAYS TRIGGER shipping_rate_tables_no_delete, ENABLE ALWAYS TRIGGER shipping_rate_tables_no_truncate;
ALTER TABLE vynvori_production.shipping_rate_table_events ENABLE ALWAYS TRIGGER shipping_rate_table_events_insert, ENABLE ALWAYS TRIGGER shipping_rate_table_events_immutable,
  ENABLE ALWAYS TRIGGER shipping_rate_table_events_no_truncate;
ALTER TABLE vynvori_production.shipping_batches ENABLE ALWAYS TRIGGER shipping_batches_insert, ENABLE ALWAYS TRIGGER shipping_batches_update,
  ENABLE ALWAYS TRIGGER shipping_batches_no_delete, ENABLE ALWAYS TRIGGER shipping_batches_no_truncate;
ALTER TABLE vynvori_production.shipping_batch_lines ENABLE ALWAYS TRIGGER shipping_batch_lines_insert, ENABLE ALWAYS TRIGGER shipping_batch_lines_update,
  ENABLE ALWAYS TRIGGER shipping_batch_lines_no_delete, ENABLE ALWAYS TRIGGER shipping_batch_lines_no_truncate;
ALTER TABLE vynvori_production.shipping_batch_line_events ENABLE ALWAYS TRIGGER shipping_batch_line_events_insert, ENABLE ALWAYS TRIGGER shipping_batch_line_events_immutable,
  ENABLE ALWAYS TRIGGER shipping_batch_line_events_no_truncate;

-- ---- rate tables --------------------------------------------------------------------------------------------------------------------
-- SHA-256 of the stored jsonb text (jsonb prints keys in a fixed order and numbers in a fixed form), computed here so it cannot be forged.
CREATE FUNCTION vynvori_production.shipping_jsonb_sha256(p_value jsonb) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_value::text, 'UTF8')), 'hex')
$fn$;

-- The active table of a region at a time, or no row. Read-only; an invoker function (it reads the table the caller may read anyway).
CREATE FUNCTION vynvori_production.active_shipping_rate_table(p_storefront_id text, p_region text, p_at timestamptz)
RETURNS TABLE (table_id uuid, table_version integer, payload jsonb, payload_sha256 text, source text, effective_from timestamptz, expires_at timestamptz, verified_by uuid, verified_at timestamptz)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT c.id, c.table_version, c.payload, c.payload_sha256, c.source, c.effective_from, c.expires_at, c.verified_by, c.verified_at
    FROM (SELECT t.* FROM vynvori_production.shipping_rate_tables t
           WHERE t.storefront_id = p_storefront_id AND t.region = p_region AND t.approval_status IN ('approved', 'revoked') AND p_at >= t.effective_from
           ORDER BY t.table_version DESC LIMIT 1) c
   WHERE c.approval_status = 'approved' AND p_at < c.expires_at
$fn$;

CREATE FUNCTION vynvori_production.create_shipping_rate_table(p_id uuid, p_storefront_id text, p_region text, p_payload jsonb, p_source text,
  p_effective_from timestamptz, p_expires_at timestamptz, p_actor_user_id uuid, p_actor_role text)
RETURNS TABLE (out_table_id uuid, out_table_version integer, out_payload_sha256 text, out_created boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE existing vynvori_production.shipping_rate_tables%ROWTYPE; next_version integer; sha text;
BEGIN
  IF p_actor_role IS NULL OR p_actor_role NOT IN ('fulfilment_operator', 'administrator') OR p_actor_user_id IS NULL THEN PERFORM vynvori_production.check_code('ACTOR_NOT_ALLOWED'); END IF;
  IF p_region IS NULL OR p_region NOT IN ('US', 'AU') OR p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object'
     OR p_payload->>'schemaVersion' IS DISTINCT FROM 'shipping-rate-table.v1' OR p_payload->>'region' IS DISTINCT FROM p_region
     OR p_effective_from IS NULL OR p_expires_at IS NULL OR p_expires_at <= p_effective_from OR p_expires_at <= clock_timestamp() THEN
    PERFORM vynvori_production.check_code('INPUT_INVALID');
  END IF;
  -- One writer per (brand, region) at a time, so versions are gapless and a replay finds its row.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('vynvori_production.shipping_rate_tables:' || COALESCE(p_storefront_id, '') || ':' || p_region, 0));
  sha := vynvori_production.shipping_jsonb_sha256(p_payload);
  SELECT * INTO existing FROM vynvori_production.shipping_rate_tables t WHERE t.id = p_id;
  IF FOUND THEN
    IF (existing.storefront_id, existing.region, existing.payload_sha256, existing.source, existing.authored_by, existing.effective_from, existing.expires_at)
       IS DISTINCT FROM (p_storefront_id, p_region, sha, p_source, p_actor_user_id, p_effective_from, p_expires_at) THEN
      RAISE EXCEPTION 'REPLAY_CONTENT_MISMATCH' USING ERRCODE = 'unique_violation';
    END IF;
    RETURN QUERY SELECT existing.id, existing.table_version, existing.payload_sha256, false;
    RETURN;
  END IF;
  SELECT COALESCE(max(t.table_version), 0) + 1 INTO next_version FROM vynvori_production.shipping_rate_tables t WHERE t.storefront_id = p_storefront_id AND t.region = p_region;
  INSERT INTO vynvori_production.shipping_rate_tables (id, storefront_id, region, table_version, payload, payload_sha256, source, authored_by, effective_from, expires_at, approval_status)
  VALUES (p_id, p_storefront_id, p_region, next_version, p_payload, sha, p_source, p_actor_user_id, p_effective_from, p_expires_at, 'draft');
  RETURN QUERY SELECT p_id, next_version, sha, true;
END
$fn$;

-- Admin verification: an administrator who is not the author, before the table's expiry. Replay by the same verifier returns false.
CREATE FUNCTION vynvori_production.approve_shipping_rate_table(p_table_id uuid, p_actor_user_id uuid, p_actor_role text, p_evidence_ref text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE t vynvori_production.shipping_rate_tables%ROWTYPE;
BEGIN
  IF p_actor_role IS DISTINCT FROM 'administrator' OR p_actor_user_id IS NULL THEN PERFORM vynvori_production.check_code('ACTOR_NOT_ALLOWED'); END IF;
  IF p_evidence_ref IS NULL OR p_evidence_ref !~ '^[A-Za-z0-9._:-]{1,160}$' THEN PERFORM vynvori_production.check_code('EVIDENCE_REQUIRED'); END IF;
  SELECT * INTO t FROM vynvori_production.shipping_rate_tables x WHERE x.id = p_table_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'no_data_found'; END IF;
  IF t.approval_status <> 'draft' THEN
    IF t.verified_by IS NOT DISTINCT FROM p_actor_user_id AND t.approval_status = 'approved' THEN RETURN false; END IF;
    PERFORM vynvori_production.check_code('STATE_CONFLICT');
  END IF;
  IF t.authored_by = p_actor_user_id THEN PERFORM vynvori_production.check_code('ACTOR_NOT_ALLOWED'); END IF;
  IF t.expires_at <= clock_timestamp() THEN PERFORM vynvori_production.check_code('TABLE_EXPIRED'); END IF;
  UPDATE vynvori_production.shipping_rate_tables SET approval_status = 'approved', verified_by = p_actor_user_id, verified_at = clock_timestamp() WHERE id = p_table_id;
  INSERT INTO vynvori_production.shipping_rate_table_events (rate_table_id, event, actor_user_id, actor_role, reason_code, evidence_ref)
  VALUES (p_table_id, 'approve', p_actor_user_id, p_actor_role, NULL, p_evidence_ref);
  RETURN true;
END
$fn$;

CREATE FUNCTION vynvori_production.revoke_shipping_rate_table(p_table_id uuid, p_actor_user_id uuid, p_actor_role text, p_reason_code text, p_evidence_ref text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE t vynvori_production.shipping_rate_tables%ROWTYPE;
BEGIN
  IF p_actor_role IS DISTINCT FROM 'administrator' OR p_actor_user_id IS NULL THEN PERFORM vynvori_production.check_code('ACTOR_NOT_ALLOWED'); END IF;
  IF p_evidence_ref IS NULL OR p_evidence_ref !~ '^[A-Za-z0-9._:-]{1,160}$' THEN PERFORM vynvori_production.check_code('EVIDENCE_REQUIRED'); END IF;
  IF p_reason_code IS NULL OR p_reason_code !~ '^[A-Z][A-Z0-9_]{1,63}$' THEN PERFORM vynvori_production.check_code('REASON_REQUIRED'); END IF;
  SELECT * INTO t FROM vynvori_production.shipping_rate_tables x WHERE x.id = p_table_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'no_data_found'; END IF;
  IF t.approval_status = 'revoked' THEN RETURN false; END IF;
  IF t.approval_status <> 'approved' THEN PERFORM vynvori_production.check_code('STATE_CONFLICT'); END IF;
  UPDATE vynvori_production.shipping_rate_tables SET approval_status = 'revoked' WHERE id = p_table_id;
  INSERT INTO vynvori_production.shipping_rate_table_events (rate_table_id, event, actor_user_id, actor_role, reason_code, evidence_ref)
  VALUES (p_table_id, 'revoke', p_actor_user_id, p_actor_role, p_reason_code, p_evidence_ref);
  RETURN true;
END
$fn$;

-- ---- Australian batches -------------------------------------------------------------------------------------------------------------
CREATE FUNCTION vynvori_production.open_shipping_batch(p_batch_id uuid, p_storefront_id text, p_actor_user_id uuid, p_actor_role text, p_flag_open boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE existing vynvori_production.shipping_batches%ROWTYPE; active_id uuid;
BEGIN
  IF p_actor_role IS NULL OR p_actor_role NOT IN ('fulfilment_operator', 'administrator') OR p_actor_user_id IS NULL THEN PERFORM vynvori_production.check_code('ACTOR_NOT_ALLOWED'); END IF;
  SELECT * INTO existing FROM vynvori_production.shipping_batches b WHERE b.id = p_batch_id;
  IF FOUND THEN
    IF (existing.storefront_id, existing.opened_by) IS DISTINCT FROM (p_storefront_id, p_actor_user_id) THEN RAISE EXCEPTION 'REPLAY_CONTENT_MISMATCH' USING ERRCODE = 'unique_violation'; END IF;
    RETURN false;
  END IF;
  IF p_flag_open IS NOT TRUE THEN PERFORM vynvori_production.check_code('FLAG_CLOSED'); END IF;
  IF p_storefront_id IS NULL THEN PERFORM vynvori_production.check_code('REGION_CLOSED'); END IF;
  SELECT a.table_id INTO active_id FROM vynvori_production.active_shipping_rate_table(p_storefront_id, 'AU', clock_timestamp()) a;
  IF active_id IS NULL THEN PERFORM vynvori_production.check_code('REGION_CLOSED'); END IF;
  PERFORM 1 FROM vynvori_production.shipping_rate_tables x WHERE x.id = active_id AND x.approval_status = 'approved' FOR SHARE;
  IF NOT FOUND THEN PERFORM vynvori_production.check_code('REGION_CLOSED'); END IF;
  IF EXISTS (SELECT 1 FROM vynvori_production.shipping_batches b WHERE b.storefront_id = p_storefront_id AND b.state = 'open') THEN PERFORM vynvori_production.check_code('STATE_CONFLICT'); END IF;
  BEGIN
    INSERT INTO vynvori_production.shipping_batches (id, storefront_id, region, state, opened_by) VALUES (p_batch_id, p_storefront_id, 'AU', 'open', p_actor_user_id);
  EXCEPTION WHEN unique_violation THEN
    PERFORM vynvori_production.check_code('STATE_CONFLICT'); -- a concurrent open of the same brand (or the same id) lost the unique index
  END;
  RETURN true;
END
$fn$;

CREATE FUNCTION vynvori_production.attach_shipping_batch_line(p_line_id uuid, p_batch_id uuid, p_job_id uuid, p_recipient_ref text, p_declared_value_minor bigint,
  p_currency text, p_weight_grams integer, p_length_mm integer, p_width_mm integer, p_height_mm integer, p_customs_document_refs jsonb,
  p_wait_ceiling_at timestamptz, p_promised_delivery_by timestamptz, p_quoted_rate_table_id uuid, p_actor_user_id uuid, p_actor_role text, p_flag_open boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE batch vynvori_production.shipping_batches%ROWTYPE; job vynvori_production.production_jobs%ROWTYPE; existing vynvori_production.shipping_batch_lines%ROWTYPE;
        active_table record; quoted vynvori_production.shipping_rate_tables%ROWTYPE;
BEGIN
  IF p_actor_role IS NULL OR p_actor_role NOT IN ('fulfilment_operator', 'administrator') OR p_actor_user_id IS NULL THEN PERFORM vynvori_production.check_code('ACTOR_NOT_ALLOWED'); END IF;
  SELECT * INTO existing FROM vynvori_production.shipping_batch_lines l WHERE l.id = p_line_id;
  IF FOUND THEN
    IF (existing.batch_id, existing.production_job_id, existing.recipient_ref, existing.declared_value_minor, existing.currency, existing.weight_grams, existing.length_mm, existing.width_mm,
        existing.height_mm, existing.customs_document_refs, existing.wait_ceiling_at, existing.promised_delivery_by, existing.quoted_rate_table_id, existing.attached_by)
       IS DISTINCT FROM (p_batch_id, p_job_id, p_recipient_ref, p_declared_value_minor, p_currency, p_weight_grams, p_length_mm, p_width_mm, p_height_mm, p_customs_document_refs,
        p_wait_ceiling_at, p_promised_delivery_by, p_quoted_rate_table_id, p_actor_user_id) THEN
      RAISE EXCEPTION 'REPLAY_CONTENT_MISMATCH' USING ERRCODE = 'unique_violation';
    END IF;
    RETURN false;
  END IF;
  IF p_flag_open IS NOT TRUE THEN PERFORM vynvori_production.check_code('FLAG_CLOSED'); END IF;
  SELECT * INTO batch FROM vynvori_production.shipping_batches b WHERE b.id = p_batch_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'no_data_found'; END IF;
  IF batch.state <> 'open' THEN PERFORM vynvori_production.check_code('STATE_CONFLICT'); END IF;
  SELECT * INTO job FROM vynvori_production.production_jobs j WHERE j.id = p_job_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'no_data_found'; END IF;
  -- The customer never moves their own parcel; a job of another brand never joins this brand's batch.
  IF job.owner_user_id = p_actor_user_id THEN PERFORM vynvori_production.check_code('ACTOR_NOT_ALLOWED'); END IF;
  IF job.storefront_id <> batch.storefront_id THEN PERFORM vynvori_production.check_code('BINDING_INVALID'); END IF;
  IF job.state NOT IN ('printed', 'packed') THEN PERFORM vynvori_production.check_code('JOB_STATE_INVALID'); END IF;
  IF vynvori_production.production_job_on_hold(p_job_id) THEN PERFORM vynvori_production.check_code('ON_HOLD'); END IF;
  SELECT * INTO active_table FROM vynvori_production.active_shipping_rate_table(batch.storefront_id, 'AU', clock_timestamp());
  IF NOT FOUND THEN PERFORM vynvori_production.check_code('REGION_CLOSED'); END IF;
  PERFORM 1 FROM vynvori_production.shipping_rate_tables x WHERE x.id = active_table.table_id AND x.approval_status = 'approved' FOR SHARE;
  IF NOT FOUND THEN PERFORM vynvori_production.check_code('REGION_CLOSED'); END IF;
  IF p_currency IS DISTINCT FROM active_table.payload->>'currency' THEN PERFORM vynvori_production.check_code('BINDING_INVALID'); END IF;
  SELECT * INTO quoted FROM vynvori_production.shipping_rate_tables q WHERE q.id = p_quoted_rate_table_id;
  IF NOT FOUND OR quoted.storefront_id <> batch.storefront_id OR quoted.region <> 'AU' OR quoted.approval_status = 'draft' THEN PERFORM vynvori_production.check_code('BINDING_INVALID'); END IF;
  IF p_recipient_ref IS NULL OR p_wait_ceiling_at IS NULL OR p_promised_delivery_by IS NULL OR p_wait_ceiling_at > p_promised_delivery_by
     OR p_customs_document_refs IS NULL OR jsonb_typeof(p_customs_document_refs) <> 'array' OR jsonb_array_length(p_customs_document_refs) < 1
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_customs_document_refs) e WHERE jsonb_typeof(e) <> 'string' OR (e #>> '{}') !~ '^[A-Za-z0-9._:-]{1,160}$') THEN
    PERFORM vynvori_production.check_code('INPUT_INVALID');
  END IF;
  INSERT INTO vynvori_production.shipping_batch_lines (id, batch_id, production_job_id, medusa_order_id, medusa_line_item_id, owner_user_id, storefront_id, recipient_ref,
    declared_value_minor, currency, weight_grams, length_mm, width_mm, height_mm, customs_document_refs, wait_ceiling_at, promised_delivery_by, quoted_rate_table_id,
    line_state, attached_by)
  VALUES (p_line_id, p_batch_id, p_job_id, job.medusa_order_id, job.medusa_line_item_id, job.owner_user_id, job.storefront_id, p_recipient_ref,
    p_declared_value_minor, p_currency, p_weight_grams, p_length_mm, p_width_mm, p_height_mm, p_customs_document_refs, p_wait_ceiling_at, p_promised_delivery_by,
    p_quoted_rate_table_id, 'attached', p_actor_user_id);
  INSERT INTO vynvori_production.shipping_batch_line_events (line_id, event, payload, actor_user_id)
  VALUES (p_line_id, 'attached', jsonb_build_object('batchId', p_batch_id, 'rateTableId', active_table.table_id, 'rateTableSha256', active_table.payload_sha256), p_actor_user_id);
  RETURN true;
END
$fn$;

CREATE FUNCTION vynvori_production.detach_shipping_batch_line(p_line_id uuid, p_actor_user_id uuid, p_actor_role text, p_reason_code text, p_evidence_ref text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE line vynvori_production.shipping_batch_lines%ROWTYPE; v_batch uuid; batch_state text;
BEGIN
  IF p_actor_role IS NULL OR p_actor_role NOT IN ('fulfilment_operator', 'administrator') OR p_actor_user_id IS NULL THEN PERFORM vynvori_production.check_code('ACTOR_NOT_ALLOWED'); END IF;
  IF p_reason_code IS NULL OR p_reason_code !~ '^[A-Z][A-Z0-9_]{1,63}$' THEN PERFORM vynvori_production.check_code('REASON_REQUIRED'); END IF;
  IF p_evidence_ref IS NULL OR p_evidence_ref !~ '^[A-Za-z0-9._:-]{1,160}$' THEN PERFORM vynvori_production.check_code('EVIDENCE_REQUIRED'); END IF;
  SELECT l.batch_id INTO v_batch FROM vynvori_production.shipping_batch_lines l WHERE l.id = p_line_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'no_data_found'; END IF;
  -- Lock order everywhere: batch, then line (settle does the same).
  PERFORM 1 FROM vynvori_production.shipping_batches b WHERE b.id = v_batch FOR UPDATE;
  SELECT * INTO line FROM vynvori_production.shipping_batch_lines l WHERE l.id = p_line_id FOR UPDATE;
  SELECT b.state INTO batch_state FROM vynvori_production.shipping_batches b WHERE b.id = v_batch;
  IF line.line_state = 'removed' THEN RETURN false; END IF;
  IF line.line_state <> 'attached' OR batch_state <> 'open' THEN PERFORM vynvori_production.check_code('STATE_CONFLICT'); END IF;
  UPDATE vynvori_production.shipping_batch_lines SET line_state = 'removed', line_state_at = clock_timestamp() WHERE id = p_line_id;
  INSERT INTO vynvori_production.shipping_batch_line_events (line_id, event, payload, actor_user_id)
  VALUES (p_line_id, 'removed', jsonb_build_object('reasonCode', p_reason_code, 'evidenceRef', p_evidence_ref), p_actor_user_id);
  RETURN true;
END
$fn$;

-- Settle a batch: the decision (shipping-batch-decision.v1, built by the pure evaluator) is checked against the active table, the
-- database clock and the exact set of attached lines, then every line moves once and the manifest of the dispatched lines is frozen.
CREATE FUNCTION vynvori_production.settle_shipping_batch(p_batch_id uuid, p_decision jsonb, p_actor_user_id uuid, p_actor_role text, p_flag_open boolean)
RETURNS TABLE (out_state text, out_manifest_sha256 text, out_replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  batch vynvori_production.shipping_batches%ROWTYPE; active_table record; now_ts timestamptz; decision_sha text;
  dispatch_ids uuid[]; direct_ids uuid[]; consent_ids uuid[]; all_ids uuid[]; attached_ids uuid[]; trig text; earliest timestamptz;
  new_state text; man jsonb; man_sha text; job_row record; elem jsonb; one_id uuid;
BEGIN
  IF p_actor_role IS NULL OR p_actor_role NOT IN ('fulfilment_operator', 'administrator') OR p_actor_user_id IS NULL THEN PERFORM vynvori_production.check_code('ACTOR_NOT_ALLOWED'); END IF;
  IF p_decision IS NULL OR jsonb_typeof(p_decision) <> 'object' THEN PERFORM vynvori_production.check_code('INPUT_INVALID'); END IF;
  SELECT * INTO batch FROM vynvori_production.shipping_batches b WHERE b.id = p_batch_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'no_data_found'; END IF;
  now_ts := clock_timestamp(); -- taken after the batch lock, so a wait on it never leaves a stale clock
  decision_sha := vynvori_production.shipping_jsonb_sha256(p_decision);
  IF batch.state <> 'open' THEN
    IF batch.decision_sha256 IS NOT DISTINCT FROM decision_sha THEN RETURN QUERY SELECT batch.state, batch.manifest_sha256, true; RETURN; END IF;
    PERFORM vynvori_production.check_code('STATE_CONFLICT');
  END IF;
  IF p_flag_open IS NOT TRUE THEN PERFORM vynvori_production.check_code('FLAG_CLOSED'); END IF;
  trig := p_decision->>'trigger';
  IF p_decision->>'schemaVersion' IS DISTINCT FROM 'shipping-batch-decision.v1' OR trig IS NULL OR trig NOT IN ('threshold', 'deadline')
     OR jsonb_typeof(p_decision->'dispatchLineIds') IS DISTINCT FROM 'array' OR jsonb_typeof(p_decision->'directLines') IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_decision->'consentLines') IS DISTINCT FROM 'array' THEN
    PERFORM vynvori_production.check_code('INPUT_INVALID');
  END IF;
  SELECT * INTO active_table FROM vynvori_production.active_shipping_rate_table(batch.storefront_id, 'AU', now_ts);
  IF NOT FOUND THEN PERFORM vynvori_production.check_code('REGION_CLOSED'); END IF;
  -- A revoke that commits after the read above must not let this settle through: share-lock the row and re-check it (READ COMMITTED re-evaluates after a wait).
  PERFORM 1 FROM vynvori_production.shipping_rate_tables x WHERE x.id = active_table.table_id AND x.approval_status = 'approved' FOR SHARE;
  IF NOT FOUND THEN PERFORM vynvori_production.check_code('REGION_CLOSED'); END IF;
  IF active_table.table_id IS DISTINCT FROM (p_decision->>'tableId')::uuid OR active_table.payload_sha256 IS DISTINCT FROM p_decision->>'tableSha256' THEN
    PERFORM vynvori_production.check_code('TABLE_MISMATCH');
  END IF;
  -- Lock every line of the batch (batch first, then lines in id order) and compare the set.
  PERFORM 1 FROM vynvori_production.shipping_batch_lines l WHERE l.batch_id = p_batch_id ORDER BY l.id FOR UPDATE;
  SELECT COALESCE(array_agg(l.id ORDER BY l.id), ARRAY[]::uuid[]), min(l.wait_ceiling_at) INTO attached_ids, earliest
    FROM vynvori_production.shipping_batch_lines l WHERE l.batch_id = p_batch_id AND l.line_state = 'attached';
  SELECT COALESCE(array_agg(e::uuid), ARRAY[]::uuid[]) INTO dispatch_ids FROM jsonb_array_elements_text(p_decision->'dispatchLineIds') e;
  SELECT COALESCE(array_agg((e->>'lineId')::uuid), ARRAY[]::uuid[]) INTO direct_ids FROM jsonb_array_elements(p_decision->'directLines') e;
  SELECT COALESCE(array_agg((e->>'lineId')::uuid), ARRAY[]::uuid[]) INTO consent_ids FROM jsonb_array_elements(p_decision->'consentLines') e;
  all_ids := dispatch_ids || direct_ids || consent_ids;
  IF cardinality(attached_ids) = 0 OR cardinality(all_ids) <> cardinality(attached_ids)
     OR ARRAY(SELECT x FROM unnest(all_ids) x ORDER BY x) IS DISTINCT FROM attached_ids THEN
    PERFORM vynvori_production.check_code('LINE_SET_MISMATCH');
  END IF;
  -- The threshold needs the table's own minimum line count; the deadline needs the earliest contractual wait ceiling to have passed.
  IF trig = 'threshold' THEN
    IF COALESCE((active_table.payload->>'minimumBatchLines')::integer, 0) < 1 OR cardinality(attached_ids) < (active_table.payload->>'minimumBatchLines')::integer THEN PERFORM vynvori_production.check_code('TRIGGER_NOT_MET'); END IF;
  ELSIF earliest IS NULL OR earliest > now_ts THEN
    PERFORM vynvori_production.check_code('TRIGGER_NOT_MET');
  END IF;
  -- Every attached line's job must still be in a shippable state and not on hold. A hold or a cancel means detach first.
  FOR job_row IN SELECT j.state AS state, j.id AS job_id FROM vynvori_production.shipping_batch_lines l JOIN vynvori_production.production_jobs j ON j.id = l.production_job_id
                  WHERE l.batch_id = p_batch_id AND l.line_state = 'attached' ORDER BY j.id FOR NO KEY UPDATE OF j LOOP
    IF job_row.state NOT IN ('printed', 'packed') THEN PERFORM vynvori_production.check_code('JOB_STATE_INVALID'); END IF;
    IF vynvori_production.production_job_on_hold(job_row.job_id) THEN PERFORM vynvori_production.check_code('ON_HOLD'); END IF;
  END LOOP;
  FOREACH one_id IN ARRAY dispatch_ids LOOP
    UPDATE vynvori_production.shipping_batch_lines SET line_state = 'dispatched', line_state_at = now_ts WHERE id = one_id;
    INSERT INTO vynvori_production.shipping_batch_line_events (line_id, event, payload, actor_user_id) VALUES (one_id, 'dispatched', jsonb_build_object('batchId', p_batch_id, 'trigger', trig), p_actor_user_id);
  END LOOP;
  FOR elem IN SELECT e FROM jsonb_array_elements(p_decision->'directLines') e LOOP
    UPDATE vynvori_production.shipping_batch_lines SET line_state = 'direct_selected', line_state_at = now_ts WHERE id = (elem->>'lineId')::uuid;
    INSERT INTO vynvori_production.shipping_batch_line_events (line_id, event, payload, actor_user_id) VALUES ((elem->>'lineId')::uuid, 'direct_selected', elem, p_actor_user_id);
  END LOOP;
  FOR elem IN SELECT e FROM jsonb_array_elements(p_decision->'consentLines') e LOOP
    IF jsonb_typeof(elem->'alternatives') IS DISTINCT FROM 'array' THEN PERFORM vynvori_production.check_code('INPUT_INVALID'); END IF;
    UPDATE vynvori_production.shipping_batch_lines SET line_state = 'awaiting_customer_decision', line_state_at = now_ts, offered_alternatives = elem->'alternatives' WHERE id = (elem->>'lineId')::uuid;
    INSERT INTO vynvori_production.shipping_batch_line_events (line_id, event, payload, actor_user_id) VALUES ((elem->>'lineId')::uuid, 'awaiting_customer_decision', elem, p_actor_user_id);
  END LOOP;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('lineId', l.id, 'productionJobId', l.production_job_id, 'medusaOrderId', l.medusa_order_id, 'medusaLineItemId', l.medusa_line_item_id,
           'recipientRef', l.recipient_ref, 'declaredValueMinor', l.declared_value_minor, 'currency', l.currency, 'customsDocumentRefs', l.customs_document_refs) ORDER BY l.id), '[]'::jsonb)
    INTO man FROM vynvori_production.shipping_batch_lines l WHERE l.batch_id = p_batch_id AND l.line_state = 'dispatched';
  man_sha := vynvori_production.shipping_jsonb_sha256(man);
  new_state := CASE WHEN cardinality(dispatch_ids) > 0 THEN 'dispatched' ELSE 'closed' END;
  UPDATE vynvori_production.shipping_batches SET state = new_state, settled_by = p_actor_user_id, settled_at = now_ts, settle_trigger = trig, rate_table_id = active_table.table_id,
    decision = p_decision, decision_sha256 = decision_sha, manifest = man, manifest_sha256 = man_sha WHERE id = p_batch_id;
  RETURN QUERY SELECT new_state, man_sha, false;
END
$fn$;

-- Tracking is set once. A NULL line id sets the batch's international bundle tracking; otherwise it is the line's own carrier tracking.
CREATE FUNCTION vynvori_production.record_shipping_tracking(p_batch_id uuid, p_line_id uuid, p_tracking_ref text, p_actor_user_id uuid, p_actor_role text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE batch vynvori_production.shipping_batches%ROWTYPE; line vynvori_production.shipping_batch_lines%ROWTYPE;
BEGIN
  IF p_actor_role IS NULL OR p_actor_role NOT IN ('fulfilment_operator', 'administrator') OR p_actor_user_id IS NULL THEN PERFORM vynvori_production.check_code('ACTOR_NOT_ALLOWED'); END IF;
  IF p_tracking_ref IS NULL OR p_tracking_ref !~ '^[A-Za-z0-9._:-]{1,160}$' THEN PERFORM vynvori_production.check_code('INPUT_INVALID'); END IF;
  SELECT * INTO batch FROM vynvori_production.shipping_batches b WHERE b.id = p_batch_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'no_data_found'; END IF;
  IF p_line_id IS NULL THEN
    IF batch.state <> 'dispatched' THEN PERFORM vynvori_production.check_code('STATE_CONFLICT'); END IF;
    IF batch.bundle_tracking_ref IS NOT NULL THEN
      IF batch.bundle_tracking_ref = p_tracking_ref THEN RETURN false; END IF;
      RAISE EXCEPTION 'REPLAY_CONTENT_MISMATCH' USING ERRCODE = 'unique_violation';
    END IF;
    UPDATE vynvori_production.shipping_batches SET bundle_tracking_ref = p_tracking_ref WHERE id = p_batch_id;
    RETURN true;
  END IF;
  SELECT * INTO line FROM vynvori_production.shipping_batch_lines l WHERE l.id = p_line_id AND l.batch_id = p_batch_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'no_data_found'; END IF;
  IF line.line_state NOT IN ('dispatched', 'direct_selected') THEN PERFORM vynvori_production.check_code('STATE_CONFLICT'); END IF;
  IF line.tracking_ref IS NOT NULL THEN
    IF line.tracking_ref = p_tracking_ref THEN RETURN false; END IF;
    RAISE EXCEPTION 'REPLAY_CONTENT_MISMATCH' USING ERRCODE = 'unique_violation';
  END IF;
  UPDATE vynvori_production.shipping_batch_lines SET tracking_ref = p_tracking_ref WHERE id = p_line_id;
  INSERT INTO vynvori_production.shipping_batch_line_events (line_id, event, payload, actor_user_id) VALUES (p_line_id, 'tracking_recorded', jsonb_build_object('trackingRef', p_tracking_ref), p_actor_user_id);
  RETURN true;
END
$fn$;

-- The customer's own answer to an offered alternative. Only the line's owner can give it; anyone else gets NOT_FOUND (no oracle).
CREATE FUNCTION vynvori_production.record_shipping_customer_decision(p_line_id uuid, p_decision text, p_method text, p_owner_user_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE line vynvori_production.shipping_batch_lines%ROWTYPE; target text; offered jsonb; prior jsonb;
BEGIN
  IF p_decision IS NULL OR p_decision NOT IN ('accept_alternative', 'cancel_and_refund') OR (p_decision = 'accept_alternative') <> (p_method IS NOT NULL) THEN PERFORM vynvori_production.check_code('INPUT_INVALID'); END IF;
  SELECT * INTO line FROM vynvori_production.shipping_batch_lines l WHERE l.id = p_line_id AND l.owner_user_id = p_owner_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'no_data_found'; END IF;
  target := CASE WHEN p_decision = 'accept_alternative' THEN 'alternative_accepted' ELSE 'cancelled_for_refund' END;
  IF line.line_state = target THEN
    SELECT e.payload INTO prior FROM vynvori_production.shipping_batch_line_events e WHERE e.line_id = p_line_id AND e.event = target ORDER BY e.id DESC LIMIT 1;
    IF prior->>'method' IS NOT DISTINCT FROM p_method THEN RETURN false; END IF;
    PERFORM vynvori_production.check_code('STATE_CONFLICT');
  END IF;
  IF line.line_state <> 'awaiting_customer_decision' THEN PERFORM vynvori_production.check_code('STATE_CONFLICT'); END IF;
  IF p_decision = 'accept_alternative' THEN
    SELECT a.value INTO offered FROM jsonb_array_elements(line.offered_alternatives) a WHERE a.value->>'method' = p_method LIMIT 1;
    IF offered IS NULL THEN PERFORM vynvori_production.check_code('CONSENT_INVALID'); END IF;
  END IF;
  UPDATE vynvori_production.shipping_batch_lines SET line_state = target, line_state_at = clock_timestamp() WHERE id = p_line_id;
  INSERT INTO vynvori_production.shipping_batch_line_events (line_id, event, payload, actor_user_id)
  VALUES (p_line_id, target, CASE WHEN p_decision = 'accept_alternative' THEN jsonb_build_object('method', p_method, 'offer', offered) ELSE '{}'::jsonb END, p_owner_user_id);
  RETURN true;
END
$fn$;

-- The per-customer chain of custody of a batch: the frozen manifest plus the tracking recorded since. Read-only.
CREATE FUNCTION vynvori_production.shipping_batch_manifest(p_batch_id uuid) RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT jsonb_build_object('batchId', b.id, 'state', b.state, 'manifestSha256', b.manifest_sha256, 'bundleTrackingRef', b.bundle_tracking_ref,
    'lines', COALESCE((SELECT jsonb_agg(m.elem || jsonb_build_object('trackingRef', l.tracking_ref) ORDER BY l.id)
                         FROM jsonb_array_elements(b.manifest) m(elem) JOIN vynvori_production.shipping_batch_lines l ON l.id = (m.elem->>'lineId')::uuid), '[]'::jsonb))
    FROM vynvori_production.shipping_batches b WHERE b.id = p_batch_id AND b.manifest IS NOT NULL
$fn$;

REVOKE ALL ON FUNCTION vynvori_production.create_shipping_rate_table(uuid,text,text,jsonb,text,timestamptz,timestamptz,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.approve_shipping_rate_table(uuid,uuid,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.revoke_shipping_rate_table(uuid,uuid,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.open_shipping_batch(uuid,text,uuid,text,boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.attach_shipping_batch_line(uuid,uuid,uuid,text,bigint,text,integer,integer,integer,integer,jsonb,timestamptz,timestamptz,uuid,uuid,text,boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.detach_shipping_batch_line(uuid,uuid,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.settle_shipping_batch(uuid,jsonb,uuid,text,boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.record_shipping_tracking(uuid,uuid,text,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.record_shipping_customer_decision(uuid,text,text,uuid) FROM PUBLIC;
