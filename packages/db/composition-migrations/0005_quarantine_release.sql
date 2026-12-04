-- Quarantine release edge (M8a SA9; ADR-0027 D5 and D8; ADR-0022 section "M8a SA9"). Composition journal number 0005, allocated by
-- Root on 2026-12-04. Additive: one new append-only table, three new functions, their triggers, and ONE replaced function body
-- (check_scan_event from 0002 gains exactly one edge). No column, table, index or constraint of an earlier migration is altered;
-- nothing is granted, seeded or backfilled; the only REVOKEs are function-level FROM PUBLIC.
--
-- WHAT IT IS. A human decision on a QUARANTINED asset, made in the support journal by a staff member who holds
-- asset:release_quarantine on an open quarantine_review case, recorded here through ONE narrow SECURITY DEFINER function
-- (quarantine_decision_record). The only outcomes are:
--   confirmed_threat     the asset stays quarantined for good: no later decision may release it.
--   released_for_rescan  the asset moves quarantined -> pending, and the normal scan boundary (ADR-0022 C5) runs again.
-- There is NO path to clean here. A human can never mark an asset clean: cleanliness is the scan's verdict (AGENTS rule 7, ADR-0022
-- "never auto-released", ACC-07 stays not passed). The new edge quarantined -> pending exists ONLY when:
--   * the inserting role is the owner of quarantine_decision_record (so only the definer path can create it), AND
--   * a released_for_rescan decision row exists for this asset and for the quarantine episode being left (quarantine_seq), AND
--   * the event cites that decision (evidence_ref = 'quarantine-decision:' || record_id) with reason_code 'released_for_rescan'.
-- A release is permitted only for a quarantine whose reason_code is scan_timeout (an unknown outcome, ADR-0022 M3-F2a). A scanner
-- detection can only be confirmed. Founder question in ADR-0022 "M8a SA9".
--
-- ATTESTED-COMMAND PATTERN (ADR-0027 D5). This journal cannot read the support journal (no journal cycle), so it does not trust the
-- caller's say-so about anything it can check itself: it re-reads the asset, its hash, its owner, its storefront tag and its current
-- scan status under the per-asset lock, and it takes NO state, amount or time from the caller. It stores the attested support
-- references (decision, case, staff grant, staff audit) as identifiers on its own append-only record. EXECUTE on the definer is revoked
-- from PUBLIC and granted by the founder-run rollout to ONE dedicated support-definer role and nobody else.
--
-- LOCKS (ADR-0022 D8). The definer, the decision check trigger and check_scan_event each take m3_lock_asset (composition lock, then
-- asset lock) as their first action on the asset, before reading its status.

-- ---------------------------------------------------------------------------------------------------------------
-- The decision record (append-only). One decision per quarantine episode (asset_id, quarantine_seq) and one per support case and
-- per support decision. A confirmed_threat row closes the asset for good (checked below).
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE vynvori_composition.asset_quarantine_decisions (
  record_id uuid PRIMARY KEY,
  asset_id uuid NOT NULL,
  composition_id uuid NOT NULL,
  asset_sha256 text NOT NULL CHECK (asset_sha256 ~ '^[a-f0-9]{64}$'),
  quarantine_seq integer NOT NULL CHECK (quarantine_seq >= 1),
  outcome text NOT NULL CHECK (outcome IN ('confirmed_threat', 'released_for_rescan')),
  decision_ref uuid NOT NULL UNIQUE,
  case_ref uuid NOT NULL UNIQUE,
  staff_grant_ref uuid NOT NULL,
  staff_audit_ref uuid NOT NULL UNIQUE,
  decided_storefront text NOT NULL CHECK (decided_storefront ~ '^[a-z][a-z0-9-]{1,30}$'),
  reason_code text NOT NULL CHECK (reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (composition_id, asset_id) REFERENCES vynvori_composition.assets(composition_id, id) ON DELETE RESTRICT,
  UNIQUE (asset_id, quarantine_seq)
);

-- INSERT only while current_user owns quarantine_decision_record (compared by name), so a role that merely holds INSERT,
-- pg_write_all_data or superuser is refused once the definer is re-owned to its dedicated NOLOGIN owner. Refuses to run from any table
-- but the real one (attaching it to a TEMP table proves nothing).
CREATE FUNCTION vynvori_composition.quarantine_decision_write_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_composition.asset_quarantine_decisions'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF current_user IS DISTINCT FROM pg_catalog.pg_get_userbyid((SELECT p.proowner FROM pg_catalog.pg_proc p
       WHERE p.oid = pg_catalog.to_regprocedure('vynvori_composition.quarantine_decision_record(uuid,uuid,uuid,uuid,uuid,uuid,text,text,text)'))) THEN
    RAISE EXCEPTION 'quarantine decisions are written only by quarantine_decision_record' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;

-- Re-validates the decision against the asset under the per-asset lock (defence in depth: the definer checks the same facts first and
-- answers with a code; this trigger makes an invalid row impossible even for the owner role).
CREATE FUNCTION vynvori_composition.quarantine_decision_check() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_sha text;
  v_status text;
  v_seq integer;
  v_reason text;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_composition.asset_quarantine_decisions'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  PERFORM vynvori_composition.m3_lock_asset(NEW.composition_id, NEW.asset_id);
  SELECT a.sha256 INTO v_sha FROM vynvori_composition.assets a JOIN vynvori_composition.compositions c ON c.id = a.composition_id
    WHERE a.composition_id = NEW.composition_id AND a.id = NEW.asset_id
      AND a.storefront_id IS NOT DISTINCT FROM NEW.decided_storefront AND c.storefront_id IS NOT DISTINCT FROM NEW.decided_storefront;
  IF v_sha IS NULL OR v_sha IS DISTINCT FROM NEW.asset_sha256 THEN
    RAISE EXCEPTION 'quarantine decision does not match the asset row' USING ERRCODE = 'check_violation';
  END IF;
  SELECT e.to_status, e.seq, e.reason_code INTO v_status, v_seq, v_reason FROM vynvori_composition.asset_scan_events e
    WHERE e.asset_id = NEW.asset_id ORDER BY e.seq DESC LIMIT 1;
  IF v_status IS DISTINCT FROM 'quarantined' OR v_seq IS DISTINCT FROM NEW.quarantine_seq THEN
    RAISE EXCEPTION 'a quarantine decision needs the asset to be quarantined at the named episode' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_composition.asset_quarantine_decisions d WHERE d.asset_id = NEW.asset_id AND d.outcome = 'confirmed_threat') THEN
    RAISE EXCEPTION 'a confirmed threat is permanent' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.outcome = 'released_for_rescan' AND v_reason IS DISTINCT FROM 'scan_timeout' THEN
    RAISE EXCEPTION 'only a timed-out scan (an unknown outcome) may be released for a rescan' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;

-- Triggers fire in name order: the write guard first (a non-owner is refused before any table is read), the check last (zz_).
CREATE TRIGGER asset_quarantine_decisions_write_guard BEFORE INSERT ON vynvori_composition.asset_quarantine_decisions
  FOR EACH ROW EXECUTE FUNCTION vynvori_composition.quarantine_decision_write_guard();
CREATE TRIGGER asset_quarantine_decisions_zz_check BEFORE INSERT ON vynvori_composition.asset_quarantine_decisions
  FOR EACH ROW EXECUTE FUNCTION vynvori_composition.quarantine_decision_check();
CREATE TRIGGER asset_quarantine_decisions_immutable BEFORE UPDATE OR DELETE ON vynvori_composition.asset_quarantine_decisions
  FOR EACH ROW EXECUTE FUNCTION vynvori_composition.reject_mutation();
CREATE TRIGGER asset_quarantine_decisions_no_truncate BEFORE TRUNCATE ON vynvori_composition.asset_quarantine_decisions
  FOR EACH STATEMENT EXECUTE FUNCTION vynvori_composition.reject_mutation();
-- ENABLE ALWAYS: the guards also fire under session_replication_role = replica (a superuser setting that silences ordinary triggers).
ALTER TABLE vynvori_composition.asset_quarantine_decisions ENABLE ALWAYS TRIGGER asset_quarantine_decisions_write_guard;
ALTER TABLE vynvori_composition.asset_quarantine_decisions ENABLE ALWAYS TRIGGER asset_quarantine_decisions_zz_check;
ALTER TABLE vynvori_composition.asset_quarantine_decisions ENABLE ALWAYS TRIGGER asset_quarantine_decisions_immutable;
ALTER TABLE vynvori_composition.asset_quarantine_decisions ENABLE ALWAYS TRIGGER asset_quarantine_decisions_no_truncate;

-- ---------------------------------------------------------------------------------------------------------------
-- The scan-event edge check from 0002, replaced. Every 0002 rule is kept word for word; the additions are the guarded edge
-- quarantined -> pending and a pinned search_path (security review: the 0002 function ran its = and <> through the inserting role's
-- search_path, so a role with INSERT and CREATE on any schema could shadow an operator and forge any edge, including -> clean).
-- The rollback restores the 0002 definition exactly.
-- ---------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION vynvori_composition.check_scan_event() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  current_status text;
  previous_seq integer;
  asset_hash text;
BEGIN
  -- Serializes every scan-event insert for this asset (and, by construction, for its composition) against
  -- concurrent writers before any read below, so "current status" is read under the lock that protects it.
  PERFORM vynvori_composition.m3_lock_asset(NEW.composition_id, NEW.asset_id);

  SELECT sha256 INTO asset_hash FROM vynvori_composition.assets WHERE composition_id = NEW.composition_id AND id = NEW.asset_id;
  IF asset_hash IS NULL THEN
    RAISE EXCEPTION 'asset_scan_events references an unknown asset' USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF asset_hash <> NEW.asset_sha256 THEN
    RAISE EXCEPTION 'asset_scan_events.asset_sha256 does not match the asset row' USING ERRCODE = 'check_violation';
  END IF;

  SELECT to_status, seq INTO current_status, previous_seq FROM vynvori_composition.asset_scan_events
   WHERE asset_id = NEW.asset_id ORDER BY seq DESC LIMIT 1;
  IF current_status IS NULL THEN
    current_status := 'pending';
    previous_seq := 0;
  END IF;

  IF NEW.from_status <> current_status THEN
    RAISE EXCEPTION 'asset_scan_events.from_status (%) does not match the current status (%)', NEW.from_status, current_status USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.seq <> previous_seq + 1 THEN
    RAISE EXCEPTION 'asset_scan_events.seq must be gap-free (expected %, got %)', previous_seq + 1, NEW.seq USING ERRCODE = 'check_violation';
  END IF;

  -- M8a SA9: quarantined -> pending only through quarantine_decision_record, citing its released_for_rescan decision for the
  -- episode being left. Never to clean: a human permits a re-scan, the scan decides (ADR-0027 D8).
  IF NEW.from_status = 'quarantined' AND NEW.to_status = 'pending' THEN
    IF current_user IS DISTINCT FROM pg_catalog.pg_get_userbyid((SELECT p.proowner FROM pg_catalog.pg_proc p
         WHERE p.oid = pg_catalog.to_regprocedure('vynvori_composition.quarantine_decision_record(uuid,uuid,uuid,uuid,uuid,uuid,text,text,text)')))
       OR NEW.attempt_id IS NOT NULL OR NEW.scanner_id IS NOT NULL OR NEW.engine_version IS NOT NULL OR NEW.definitions_version IS NOT NULL
       OR NEW.reason_code IS DISTINCT FROM 'released_for_rescan'
       OR NOT EXISTS (SELECT 1 FROM vynvori_composition.asset_quarantine_decisions d
                       WHERE d.asset_id = NEW.asset_id AND d.composition_id = NEW.composition_id AND d.quarantine_seq = previous_seq
                         AND d.outcome = 'released_for_rescan' AND NEW.evidence_ref = 'quarantine-decision:' || d.record_id::text) THEN
      RAISE EXCEPTION 'asset_scan_events edge quarantined -> pending is not allowed without a recorded release decision' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NOT (
    (NEW.from_status = 'pending' AND NEW.to_status IN ('clean', 'quarantined', 'unknown'))
    OR (NEW.from_status = 'unknown' AND NEW.to_status = 'pending')
    OR (NEW.from_status = 'clean' AND NEW.to_status = 'quarantined')
  ) THEN
    RAISE EXCEPTION 'asset_scan_events edge % -> % is not allowed', NEW.from_status, NEW.to_status USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END
$fn$;

-- ---------------------------------------------------------------------------------------------------------------
-- The ONE entry point (ADR-0027 D5). Called only from the support journal's quarantine command, which has already authorized the staff
-- member (asset:release_quarantine, storefront scope, step-up, not the asset owner) and locked the case. Every outcome is a result row;
-- only malformed input raises (22023). The caller supplies identifiers and a decision kind, never a state, an amount or a time.
-- p_owner is the case owner read by the support journal from the case row: the asset's composition must belong to that profile.
-- ---------------------------------------------------------------------------------------------------------------
CREATE FUNCTION vynvori_composition.quarantine_decision_record(
  p_decision_ref uuid, p_case_ref uuid, p_staff_grant_ref uuid, p_staff_audit_ref uuid, p_asset_id uuid, p_owner uuid,
  p_storefront text, p_outcome text, p_reason_code text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_composition uuid;
  v_prior vynvori_composition.asset_quarantine_decisions%ROWTYPE;
  v_sha text;
  v_status text;
  v_seq integer;
  v_reason text;
  v_record uuid := pg_catalog.gen_random_uuid();
BEGIN
  IF p_decision_ref IS NULL OR p_case_ref IS NULL OR p_staff_grant_ref IS NULL OR p_staff_audit_ref IS NULL OR p_asset_id IS NULL OR p_owner IS NULL
     OR p_storefront IS NULL OR p_outcome IS NULL OR p_reason_code IS NULL
     OR p_storefront !~ '^[a-z][a-z0-9-]{1,30}$' OR p_outcome NOT IN ('confirmed_threat', 'released_for_rescan') OR p_reason_code !~ '^[a-z][a-z0-9_]{0,63}$' THEN
    RAISE EXCEPTION 'malformed quarantine decision' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- composition_id of an asset never changes (assets are immutable), so it may be read before the lock that it names.
  SELECT a.composition_id INTO v_composition FROM vynvori_composition.assets a WHERE a.id = p_asset_id;
  IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_FOUND'); END IF;
  PERFORM vynvori_composition.m3_lock_asset(v_composition, p_asset_id);

  -- Replay of the same support decision: the same facts return the recorded effect; anything else conflicts.
  SELECT * INTO v_prior FROM vynvori_composition.asset_quarantine_decisions d WHERE d.decision_ref = p_decision_ref;
  IF FOUND THEN
    IF v_prior.asset_id <> p_asset_id OR v_prior.case_ref <> p_case_ref OR v_prior.outcome <> p_outcome OR v_prior.staff_grant_ref <> p_staff_grant_ref
       OR v_prior.decided_storefront <> p_storefront OR v_prior.reason_code <> p_reason_code THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'IDEMPOTENCY_CONFLICT');
    END IF;
    RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'recordId', v_prior.record_id, 'outcome', v_prior.outcome, 'replayed', true);
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_composition.asset_quarantine_decisions d WHERE d.case_ref = p_case_ref) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'ALREADY_DECIDED');
  END IF;

  -- Absent, foreign owner, other storefront and untagged are the same NOT_FOUND: nothing about the asset is revealed.
  SELECT a.sha256 INTO v_sha FROM vynvori_composition.assets a JOIN vynvori_composition.compositions c ON c.id = a.composition_id
    WHERE a.id = p_asset_id AND a.composition_id = v_composition AND c.owner_user_id = p_owner AND a.storefront_id = p_storefront AND c.storefront_id = p_storefront;
  IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_FOUND'); END IF;

  SELECT e.to_status, e.seq, e.reason_code INTO v_status, v_seq, v_reason FROM vynvori_composition.asset_scan_events e
    WHERE e.asset_id = p_asset_id ORDER BY e.seq DESC LIMIT 1;
  IF EXISTS (SELECT 1 FROM vynvori_composition.asset_quarantine_decisions d WHERE d.asset_id = p_asset_id AND d.outcome = 'confirmed_threat') THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'CONFIRMED_THREAT');
  END IF;
  IF v_status IS DISTINCT FROM 'quarantined' THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_QUARANTINED'); END IF;
  IF EXISTS (SELECT 1 FROM vynvori_composition.asset_quarantine_decisions d WHERE d.asset_id = p_asset_id AND d.quarantine_seq = v_seq) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'ALREADY_DECIDED');
  END IF;
  IF p_outcome = 'released_for_rescan' AND v_reason IS DISTINCT FROM 'scan_timeout' THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'RELEASE_NOT_PERMITTED');
  END IF;

  INSERT INTO vynvori_composition.asset_quarantine_decisions(record_id, asset_id, composition_id, asset_sha256, quarantine_seq, outcome, decision_ref, case_ref,
                                                             staff_grant_ref, staff_audit_ref, decided_storefront, reason_code)
    VALUES (v_record, p_asset_id, v_composition, v_sha, v_seq, p_outcome, p_decision_ref, p_case_ref, p_staff_grant_ref, p_staff_audit_ref, p_storefront, p_reason_code);
  IF p_outcome = 'released_for_rescan' THEN
    INSERT INTO vynvori_composition.asset_scan_events(asset_id, composition_id, seq, from_status, to_status, asset_sha256, evidence_ref, reason_code, recorded_at)
      VALUES (p_asset_id, v_composition, v_seq + 1, 'quarantined', 'pending', v_sha, 'quarantine-decision:' || v_record::text, 'released_for_rescan', pg_catalog.clock_timestamp());
  END IF;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'recordId', v_record, 'outcome', p_outcome, 'replayed', false);
END
$fn$;

-- Nothing here is executable by PUBLIC. EXECUTE on quarantine_decision_record is granted by the founder-run rollout to ONE dedicated
-- support-definer role only (ADR-0022 "M8a SA9" rollout); the trigger functions need no grant (triggers run without EXECUTE checks).
REVOKE ALL ON FUNCTION vynvori_composition.quarantine_decision_record(uuid,uuid,uuid,uuid,uuid,uuid,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_composition.quarantine_decision_write_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_composition.quarantine_decision_check() FROM PUBLIC;
