-- 0009_fulfilment_sync (M5 S12; ADR-0031 D9, D12, D15 and the S12 addendum; plan section 7 S12). Production journal number 0009, allocated
-- to M5 S12 by Root on 2026-12-22 (registry row in the S12 PR; the lock key stays (742110, 6); no new key). 0006 to 0008 belong to other
-- M5 steps: 0009 needs only 0005.
--
-- WHAT IT IS. What happens to a RELEASED job: evidence received from Medusa (observed by an authoritative read) and from the carrier
-- (signed, service mediated), the staff steps from printing to awaiting dispatch, the reversal of released jobs on a refund, a cancel or a
-- dispute, and the two evidence-driven states `shipped` and `delivered`. Additive: two append-only tables, their guards, two read helpers,
-- one extra guard on production_jobs and four definer commands. It replaces no earlier function. No GRANT, no role, no owner change, no
-- seed and no defaulted value; the only REVOKEs are FROM PUBLIC.
--
-- RULES IT ENFORCES.
--  - `shipped` needs carrier evidence AND a Medusa shipment for the same release with the same tracking reference; `delivered` needs the
--    carrier's delivery AND Medusa's. Neither source alone moves a job. The guard on production_jobs re-checks this for every writer.
--  - Evidence is a set, so its arrival order does not matter, and no evidence ever moves a job backwards: a late or stale carrier status
--    is stored and changes nothing.
--  - One source event is stored once. An identical replay is a no-op; the same id with other content is REPLAY_CONTENT_MISMATCH.
--  - One release has one Medusa fulfilment, for ever. A second fulfilment id is FULFILMENT_CONFLICT.
--  - A refund (full or partial), a cancel or an open dispute after release moves the job to production_exception (D9). A delivered job is
--    terminal: it is counted for the caller, never moved. Nothing here refunds, cancels or notifies anyone.
--  - An active hold refuses the staff steps. It does not hide a fact: evidence is still stored, and once
--    Medusa and the carrier both report the parcel as gone, the job is recorded as shipped.
--
-- WHO WRITES IT (D3). Only the commands below; each insert guard compares current_user with the owner of the named command by exact
-- signature and fails CLOSED when the command is missing. Update, delete and truncate are refused. Every guard is ENABLE ALWAYS.
--
-- NULL SAFETY. A CHECK or IF that evaluates to NULL passes in PostgreSQL, so every comparison below is IS [NOT] DISTINCT FROM, COALESCE or
-- an explicit IS NULL test.
DO $guard$
BEGIN
  IF pg_catalog.to_regclass('vynvori_production.partner_evidence') IS NULL THEN
    RAISE EXCEPTION 'production 0009 needs 0005_partner_access first';
  END IF;
END
$guard$;

-- ---- tables (append-only) ----------------------------------------------------------------------------------------------------------
-- The inbox: one row per source event, bound to one release by the content hash of everything the event said.
CREATE TABLE vynvori_production.fulfilment_sync_events (
  source text NOT NULL CHECK (source IN ('medusa', 'carrier')),
  source_event_id text NOT NULL CHECK (source_event_id ~ '^[A-Za-z0-9._:-]{1,160}$'),
  release_id uuid NOT NULL REFERENCES vynvori_production.partner_releases(id) ON DELETE RESTRICT,
  production_job_id uuid NOT NULL REFERENCES vynvori_production.production_jobs(id) ON DELETE RESTRICT,
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (source, source_event_id)
);
CREATE INDEX fulfilment_sync_events_job ON vynvori_production.fulfilment_sync_events (production_job_id);

-- What the event proved. occurred_at is the source's own claim: it is evidence and never decides an order of states.
CREATE TABLE vynvori_production.shipment_evidence (
  source text NOT NULL,
  source_event_id text NOT NULL,
  release_id uuid NOT NULL REFERENCES vynvori_production.partner_releases(id) ON DELETE RESTRICT,
  status text NOT NULL,
  medusa_fulfillment_id text NULL CHECK (medusa_fulfillment_id IS NULL OR medusa_fulfillment_id ~ '^[A-Za-z0-9_]{1,128}$'),
  tracking_ref text NULL CHECK (tracking_ref IS NULL OR tracking_ref ~ '^[A-Za-z0-9-]{1,64}$'),
  occurred_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (source, source_event_id),
  CONSTRAINT shipment_evidence_event FOREIGN KEY (source, source_event_id)
    REFERENCES vynvori_production.fulfilment_sync_events(source, source_event_id) ON DELETE RESTRICT,
  CONSTRAINT shipment_evidence_shape CHECK (
       (source = 'medusa' AND medusa_fulfillment_id IS NOT NULL AND (
             (status IN ('created', 'canceled', 'delivered') AND tracking_ref IS NULL) OR (status = 'shipped' AND tracking_ref IS NOT NULL)))
    OR (source = 'carrier' AND medusa_fulfillment_id IS NULL AND tracking_ref IS NOT NULL
        AND status IN ('handed_over', 'in_transit', 'delivery_problem', 'delivered')))
);
CREATE INDEX shipment_evidence_release ON vynvori_production.shipment_evidence (release_id, source, status);

-- ---- guards (check_production_writer comes from 0004, reject_mutation from 0001) ----------------------------------------------------
CREATE TRIGGER fulfilment_sync_events_insert BEFORE INSERT ON vynvori_production.fulfilment_sync_events FOR EACH ROW EXECUTE FUNCTION
  vynvori_production.check_production_writer('vynvori_production.record_shipment_evidence(text,text,text,uuid,text,text,text,timestamptz)');
CREATE TRIGGER shipment_evidence_insert BEFORE INSERT ON vynvori_production.shipment_evidence FOR EACH ROW EXECUTE FUNCTION
  vynvori_production.check_production_writer('vynvori_production.record_shipment_evidence(text,text,text,uuid,text,text,text,timestamptz)');
CREATE TRIGGER fulfilment_sync_events_immutable BEFORE UPDATE OR DELETE ON vynvori_production.fulfilment_sync_events FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER shipment_evidence_immutable BEFORE UPDATE OR DELETE ON vynvori_production.shipment_evidence FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER fulfilment_sync_events_no_truncate BEFORE TRUNCATE ON vynvori_production.fulfilment_sync_events FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER shipment_evidence_no_truncate BEFORE TRUNCATE ON vynvori_production.shipment_evidence FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
ALTER TABLE vynvori_production.fulfilment_sync_events ENABLE ALWAYS TRIGGER fulfilment_sync_events_insert, ENABLE ALWAYS TRIGGER fulfilment_sync_events_immutable, ENABLE ALWAYS TRIGGER fulfilment_sync_events_no_truncate;
ALTER TABLE vynvori_production.shipment_evidence ENABLE ALWAYS TRIGGER shipment_evidence_insert, ENABLE ALWAYS TRIGGER shipment_evidence_immutable, ENABLE ALWAYS TRIGGER shipment_evidence_no_truncate;

-- ---- read helpers (no writes) --------------------------------------------------------------------------------------------------------
-- The Medusa fulfilment of the job's release exists and was not cancelled there.
CREATE FUNCTION vynvori_production.medusa_fulfilment_active(p_job_id uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT EXISTS (SELECT 1 FROM vynvori_production.shipment_evidence e JOIN vynvori_production.partner_releases r ON r.id = e.release_id
                  WHERE r.production_job_id = p_job_id AND e.source = 'medusa' AND e.status = 'created')
     AND NOT EXISTS (SELECT 1 FROM vynvori_production.shipment_evidence e JOIN vynvori_production.partner_releases r ON r.id = e.release_id
                  WHERE r.production_job_id = p_job_id AND e.source = 'medusa' AND e.status = 'canceled')
$fn$;

-- Both sources agree that the release's parcel was shipped (p_delivered false) or delivered (true), on one tracking reference.
CREATE FUNCTION vynvori_production.shipment_reconciled(p_job_id uuid, p_delivered boolean) RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT COALESCE(p_delivered IS NOT NULL AND EXISTS (
    SELECT 1 FROM vynvori_production.partner_releases r
      JOIN vynvori_production.shipment_evidence m ON m.release_id = r.id AND m.source = 'medusa' AND m.status = 'shipped'
      JOIN vynvori_production.shipment_evidence c ON c.release_id = r.id AND c.source = 'carrier' AND c.tracking_ref = m.tracking_ref
     WHERE r.production_job_id = p_job_id
       AND ((NOT p_delivered AND c.status IN ('handed_over', 'in_transit', 'delivered'))
         OR (p_delivered AND c.status = 'delivered' AND EXISTS (
               SELECT 1 FROM vynvori_production.shipment_evidence d
                WHERE d.release_id = r.id AND d.source = 'medusa' AND d.status = 'delivered')))), false)
$fn$;

-- Extra guard on production_jobs, beside the 0004 guard (which checks the writer and the edge). It checks the evidence of every state after
-- the release, for every writer, so a function owner that bypasses the commands still cannot invent a shipment.
-- Triggers fire in name order: this one sorts after production_jobs_update, so 0004's writer and edge checks still answer first.
CREATE FUNCTION vynvori_production.check_fulfilment_state() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE rel uuid; ok boolean;
BEGIN
  IF NEW.state IS NOT DISTINCT FROM OLD.state OR NEW.state NOT IN ('printing', 'printed', 'packed', 'awaiting_dispatch', 'shipped', 'delivered') THEN
    RETURN NEW;
  END IF;
  SELECT r.id INTO rel FROM vynvori_production.partner_releases r WHERE r.production_job_id = NEW.id;
  IF rel IS NULL THEN ok := false;
  ELSIF NEW.state = 'printing' THEN ok := vynvori_production.partner_release_acknowledged(rel);
  ELSIF NEW.state = 'printed' THEN ok := EXISTS (SELECT 1 FROM vynvori_production.partner_evidence e WHERE e.release_id = rel AND e.kind = 'printed_proof_photo');
  ELSIF NEW.state = 'packed' THEN ok := EXISTS (SELECT 1 FROM vynvori_production.partner_evidence e WHERE e.release_id = rel AND e.kind = 'packing');
  ELSIF NEW.state = 'awaiting_dispatch' THEN ok := vynvori_production.medusa_fulfilment_active(NEW.id);
  ELSIF NEW.state = 'shipped' THEN ok := vynvori_production.shipment_reconciled(NEW.id, false);
  ELSE ok := vynvori_production.shipment_reconciled(NEW.id, true);
  END IF;
  IF NEW.state IN ('printing', 'printed', 'packed', 'awaiting_dispatch') AND vynvori_production.production_job_on_hold(NEW.id) IS NOT FALSE THEN ok := false; END IF;
  IF ok IS NOT TRUE THEN
    RAISE EXCEPTION 'production_jobs: % needs its recorded evidence and, for a staff step, no active hold', NEW.state USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER production_jobs_update_fulfilment BEFORE UPDATE ON vynvori_production.production_jobs FOR EACH ROW EXECUTE FUNCTION vynvori_production.check_fulfilment_state();
ALTER TABLE vynvori_production.production_jobs ENABLE ALWAYS TRIGGER production_jobs_update_fulfilment;

-- ---- commands ------------------------------------------------------------------------------------------------------------------------
-- INTERNAL: moves a job as far forward as its evidence allows, under its lock. Never backwards.
CREATE FUNCTION vynvori_production.settle_shipment_state(p_job_id uuid, p_evidence_ref text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE s text;
BEGIN
  s := (vynvori_production.lock_production_job(p_job_id)).state;
  IF s IN ('released_to_partner', 'printing', 'printed', 'packed', 'awaiting_dispatch', 'shipped') AND EXISTS (
       SELECT 1 FROM vynvori_production.shipment_evidence e JOIN vynvori_production.partner_releases r ON r.id = e.release_id
        WHERE r.production_job_id = p_job_id AND e.source = 'medusa' AND e.status = 'canceled') THEN
    RETURN vynvori_production.apply_production_transition(p_job_id, 'production_exception', 'MEDUSA_FULFILMENT_CANCELED', 'record_shipment_evidence', NULL, p_evidence_ref);
  END IF;
  IF s = 'awaiting_dispatch' AND vynvori_production.shipment_reconciled(p_job_id, false) THEN
    s := vynvori_production.apply_production_transition(p_job_id, 'shipped', NULL, 'record_shipment_evidence', NULL, p_evidence_ref);
  END IF;
  IF s = 'shipped' AND vynvori_production.shipment_reconciled(p_job_id, true) THEN
    s := vynvori_production.apply_production_transition(p_job_id, 'delivered', NULL, 'record_shipment_evidence', NULL, p_evidence_ref);
  END IF;
  RETURN s;
END
$fn$;

-- One source event, once. The storefront is part of the lookup, so another brand's deployment gets NOT_FOUND.
CREATE FUNCTION vynvori_production.record_shipment_evidence(p_source text, p_source_event_id text, p_storefront_id text, p_release_id uuid, p_status text,
  p_medusa_fulfillment_id text, p_tracking_ref text, p_occurred_at timestamptz)
RETURNS TABLE (created boolean, job_state text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE rel vynvori_production.partner_releases%ROWTYPE; prior vynvori_production.fulfilment_sync_events%ROWTYPE; content text;
BEGIN
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN PERFORM vynvori_production.check_code('READ_COMMITTED_REQUIRED'); END IF;
  IF p_source IS NULL OR p_source_event_id IS NULL OR p_status IS NULL OR p_occurred_at IS NULL THEN PERFORM vynvori_production.check_code('INPUT_INVALID'); END IF;
  SELECT * INTO rel FROM vynvori_production.partner_releases r WHERE r.id = p_release_id AND r.storefront_id = p_storefront_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'no_data_found'; END IF;
  PERFORM vynvori_production.lock_production_job(rel.production_job_id);
  content := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_array(p_release_id, p_status, p_medusa_fulfillment_id, p_tracking_ref,
               pg_catalog.to_char(p_occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'))::text, 'UTF8')), 'hex');
  -- The insert decides the winner when one event id arrives twice at once for two releases (two different job locks).
  INSERT INTO vynvori_production.fulfilment_sync_events (source, source_event_id, release_id, production_job_id, content_sha256)
  VALUES (p_source, p_source_event_id, rel.id, rel.production_job_id, content) ON CONFLICT ON CONSTRAINT fulfilment_sync_events_pkey DO NOTHING;
  IF NOT FOUND THEN
    SELECT * INTO prior FROM vynvori_production.fulfilment_sync_events x WHERE x.source = p_source AND x.source_event_id = p_source_event_id;
    IF prior.content_sha256 IS DISTINCT FROM content THEN PERFORM vynvori_production.check_code('REPLAY_CONTENT_MISMATCH'); END IF;
    RETURN QUERY SELECT false, j.state FROM vynvori_production.production_jobs j WHERE j.id = rel.production_job_id;
    RETURN;
  END IF;
  IF p_source = 'medusa' AND EXISTS (SELECT 1 FROM vynvori_production.shipment_evidence e WHERE e.source = 'medusa'
       AND ((e.release_id = rel.id AND e.medusa_fulfillment_id IS DISTINCT FROM p_medusa_fulfillment_id)
         OR (e.release_id <> rel.id AND e.medusa_fulfillment_id IS NOT DISTINCT FROM p_medusa_fulfillment_id))) THEN
    PERFORM vynvori_production.check_code('FULFILMENT_CONFLICT');
  END IF;
  INSERT INTO vynvori_production.shipment_evidence (source, source_event_id, release_id, status, medusa_fulfillment_id, tracking_ref, occurred_at)
  VALUES (p_source, p_source_event_id, rel.id, p_status, p_medusa_fulfillment_id, p_tracking_ref, p_occurred_at);
  RETURN QUERY SELECT true, vynvori_production.settle_shipment_state(rel.production_job_id, p_source_event_id);
END
$fn$;

-- The four staff steps. Each needs its evidence (the guard above checks it again), no active hold, and a fulfilment operator or
-- administrator who is not the job's owner. A replay of the state the job is already in returns it unchanged, and so does a replay of the
-- last step after the evidence carried the job further.
CREATE FUNCTION vynvori_production.advance_production_fulfilment(p_job_id uuid, p_to text, p_actor_user_id uuid, p_actor_role text, p_evidence_ref text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE job vynvori_production.production_jobs%ROWTYPE; rel uuid; ok boolean;
BEGIN
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN PERFORM vynvori_production.check_code('READ_COMMITTED_REQUIRED'); END IF;
  job := vynvori_production.lock_production_job(p_job_id);
  IF p_actor_user_id IS NULL OR p_actor_user_id = job.owner_user_id OR p_actor_role IS NULL OR p_actor_role NOT IN ('fulfilment_operator', 'administrator') THEN
    PERFORM vynvori_production.check_code('ACTOR_NOT_ALLOWED');
  END IF;
  IF p_to IS NULL OR p_to NOT IN ('printing', 'printed', 'packed', 'awaiting_dispatch') THEN PERFORM vynvori_production.check_code('INPUT_INVALID'); END IF;
  IF p_evidence_ref IS NULL OR p_evidence_ref !~ '^[A-Za-z0-9._:-]{1,160}$' THEN PERFORM vynvori_production.check_code('EVIDENCE_REQUIRED'); END IF;
  IF job.state = p_to OR (p_to = 'awaiting_dispatch' AND job.state IN ('shipped', 'delivered')) THEN RETURN job.state; END IF;
  IF NOT vynvori_production.plane_e_edge(job.state, p_to) THEN PERFORM vynvori_production.check_code('STATE_CONFLICT'); END IF;
  IF vynvori_production.production_job_on_hold(p_job_id) THEN PERFORM vynvori_production.check_code('ON_HOLD'); END IF;
  SELECT r.id INTO rel FROM vynvori_production.partner_releases r WHERE r.production_job_id = p_job_id;
  ok := CASE p_to
    WHEN 'printing' THEN vynvori_production.partner_release_acknowledged(rel)
    WHEN 'printed' THEN EXISTS (SELECT 1 FROM vynvori_production.partner_evidence e WHERE e.release_id = rel AND e.kind = 'printed_proof_photo')
    WHEN 'packed' THEN EXISTS (SELECT 1 FROM vynvori_production.partner_evidence e WHERE e.release_id = rel AND e.kind = 'packing')
    ELSE vynvori_production.medusa_fulfilment_active(p_job_id) END;
  IF ok IS NOT TRUE THEN PERFORM vynvori_production.check_code('EVIDENCE_REQUIRED'); END IF;
  PERFORM vynvori_production.apply_production_transition(p_job_id, p_to, NULL, 'advance_production_fulfilment', p_actor_user_id, p_evidence_ref);
  -- The carrier and Medusa may have reported the parcel before staff recorded the last step.
  RETURN vynvori_production.settle_shipment_state(p_job_id, p_evidence_ref);
END
$fn$;

-- D9 after release. Every released, undelivered job of the order goes to production_exception; the caller learns how many moved, how many
-- were already stopped and how many were delivered (a human's case). Pre-release jobs belong to M4's cancel and are not touched.
CREATE FUNCTION vynvori_production.reverse_released_jobs(p_medusa_order_id text, p_reason text, p_evidence_ref text)
RETURNS TABLE (moved integer, already_stopped integer, already_delivered integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE target record; m integer := 0; x integer := 0; d integer := 0; s text;
BEGIN
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN PERFORM vynvori_production.check_code('READ_COMMITTED_REQUIRED'); END IF;
  IF p_reason IS NULL OR p_reason NOT IN ('ORDER_CANCELED', 'PAYMENT_REFUNDED', 'PAYMENT_PARTIALLY_REFUNDED', 'PAYMENT_DISPUTED') THEN
    PERFORM vynvori_production.check_code('REASON_REQUIRED');
  END IF;
  IF p_medusa_order_id IS NULL THEN PERFORM vynvori_production.check_code('INPUT_INVALID'); END IF;
  IF p_evidence_ref IS NULL OR p_evidence_ref !~ '^[A-Za-z0-9._:-]{1,160}$' THEN PERFORM vynvori_production.check_code('EVIDENCE_REQUIRED'); END IF;
  FOR target IN SELECT j.id FROM vynvori_production.production_jobs j JOIN vynvori_production.partner_releases r ON r.production_job_id = j.id
                 WHERE j.medusa_order_id = p_medusa_order_id ORDER BY j.id LOOP
    s := (vynvori_production.lock_production_job(target.id)).state;
    IF s = 'delivered' THEN d := d + 1;
    ELSIF s = 'production_exception' THEN x := x + 1;
    ELSE
      PERFORM vynvori_production.apply_production_transition(target.id, 'production_exception', p_reason, 'reverse_released_jobs', NULL, p_evidence_ref);
      m := m + 1;
    END IF;
  END LOOP;
  RETURN QUERY SELECT m, x, d;
END
$fn$;

REVOKE ALL ON FUNCTION vynvori_production.medusa_fulfilment_active(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.shipment_reconciled(uuid,boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.settle_shipment_state(uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.record_shipment_evidence(text,text,text,uuid,text,text,text,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.advance_production_fulfilment(uuid,text,uuid,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.reverse_released_jobs(text,text,text) FROM PUBLIC;
