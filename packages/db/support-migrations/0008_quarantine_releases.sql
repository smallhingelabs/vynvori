-- 0008_quarantine_releases (ADR-0027 D5 and D8, M8a SA9). The staff decision on a quarantined asset: the decision record and the ONE
-- command that makes it. Additive: creates one table and three functions in vynvori_support (schema from 0001; staff tables from 0002;
-- cases from 0003). It alters no existing object. No GRANT, no role, no owner change, no row inserted; the only REVOKEs are
-- function-level FROM PUBLIC. Journal number 0008 as the M8a plan section 6 names it; 0004 to 0007 belong to SA4, SA5, SA7 and SA8 and
-- this migration needs none of their objects (the runner requires strictly increasing numbers, not contiguous ones).
--
-- WHAT IT DOES. A staff member who holds asset:release_quarantine (a step-up permission, held only by qa_reviewer and administrator
-- per the SA2 ceilings) decides an open quarantine_review case (a system case opened from a scan_timeout fact; subject_ref is the asset
-- id, attested by the system component). Two outcomes, and NO clean outcome (a human can never declare an asset clean):
--   confirmed_threat     -> the case resolves resolved_upheld (the quarantine is upheld) and the asset stays quarantined for good.
--   released_for_rescan  -> the case resolves resolved_not_upheld and the asset moves quarantined -> pending, so the normal scan runs
--                           again. Its verdict, not the human's, decides whether the asset is ever served.
--
-- ATTESTED COMMAND ACROSS JOURNALS (D5). Authorization, the case move, the decision record and the composition effect happen in ONE
-- statement: staff_authorize (SA2) with the case owner read from the case row (no owner argument exists, so a staff member cannot decide
-- a case about their own asset), the case locked FOR UPDATE with compare-and-swap on its revision, then ONE call to
-- vynvori_composition.quarantine_decision_record (composition 0005), which re-validates the asset itself (owner, storefront tag, hash,
-- current quarantine, permanence of a confirmed threat, timeout-only release) under the per-asset lock and stores the support references
-- on its own append-only record. This function never writes a composition table. Every outcome is a result row (never an exception), so
-- the audit row staff_authorize wrote survives a refused command; only malformed input raises (22023).
--
-- PRIVILEGE MODEL B (SA2/SA3 pattern). The decision table accepts a write only while current_user owns support_quarantine_decide
-- (compared by name). The case event is appended through SA3's support_case_apply_event, whose write guard admits the owner of the
-- SA3 case commands: the rollout therefore re-owns this command to the SAME dedicated NOLOGIN owner as every other support function
-- (ADR-0027 SA3 rollout), and a test shows a differently owned copy is refused. UPDATE, DELETE and TRUNCATE are rejected for everyone.
-- All guards are ENABLE ALWAYS.
--
-- No numeric business value is stored or defaulted here. The step-up maximum age is founder value 7, passed per call; unset denies.

CREATE TABLE vynvori_support.quarantine_decisions(
  decision_id uuid PRIMARY KEY,
  case_id uuid NOT NULL REFERENCES vynvori_support.support_cases(case_id) ON DELETE RESTRICT,
  event_id uuid NOT NULL,
  asset_ref uuid NOT NULL,
  storefront_id text NOT NULL CONSTRAINT quarantine_decisions_storefront_shape CHECK (storefront_id ~ '^[a-z][a-z0-9-]{1,30}$'),
  outcome text NOT NULL CONSTRAINT quarantine_decisions_outcome CHECK (outcome IN ('confirmed_threat', 'released_for_rescan')),
  reason_code text NOT NULL CONSTRAINT quarantine_decisions_reason_shape CHECK (reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  grant_id uuid NOT NULL REFERENCES vynvori_support.staff_grants(grant_id) ON DELETE RESTRICT,
  audit_id uuid NOT NULL REFERENCES vynvori_support.staff_audit(audit_id) ON DELETE RESTRICT,
  composition_record_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT quarantine_decisions_case_once UNIQUE (case_id),
  CONSTRAINT quarantine_decisions_event_once UNIQUE (event_id),
  CONSTRAINT quarantine_decisions_audit_once UNIQUE (audit_id),
  CONSTRAINT quarantine_decisions_record_once UNIQUE (composition_record_id),
  CONSTRAINT quarantine_decisions_event_fk FOREIGN KEY (event_id, case_id) REFERENCES vynvori_support.case_events(event_id, case_id) ON DELETE RESTRICT
);
CREATE INDEX quarantine_decisions_asset ON vynvori_support.quarantine_decisions(asset_ref, created_at);

-- INSERT only while current_user owns support_quarantine_decide. Refuses to run from any table but the real one.
CREATE FUNCTION vynvori_support.support_quarantine_write_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_support.quarantine_decisions'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF current_user IS DISTINCT FROM pg_catalog.pg_get_userbyid((SELECT p.proowner FROM pg_catalog.pg_proc p
       WHERE p.oid = pg_catalog.to_regprocedure('vynvori_support.support_quarantine_decide(uuid,uuid,text,text,text,integer,text,timestamptz,integer,text)'))) THEN
    RAISE EXCEPTION 'quarantine decisions are written only by support_quarantine_decide' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;

-- A decision hangs off the staff event that closed its quarantine_review case: same case, same grant, same allow audit, and the closing
-- state that matches the outcome. So a decision can never exist without the case move, and never disagree with it.
CREATE FUNCTION vynvori_support.support_quarantine_check() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_event vynvori_support.case_events%ROWTYPE;
  v_case vynvori_support.support_cases%ROWTYPE;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_support.quarantine_decisions'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT * INTO v_event FROM vynvori_support.case_events e WHERE e.event_id = NEW.event_id AND e.case_id = NEW.case_id;
  SELECT * INTO v_case FROM vynvori_support.support_cases c WHERE c.case_id = NEW.case_id;
  -- IS DISTINCT FROM throughout (security review): a NULL on either side must fail the check, never pass it.
  IF v_event.event_id IS NULL OR v_case.case_id IS NULL OR v_case.kind IS DISTINCT FROM 'quarantine_review' OR v_case.storefront_id IS DISTINCT FROM NEW.storefront_id
     OR v_case.subject_ref IS DISTINCT FROM NEW.asset_ref::text OR v_event.event_kind IS DISTINCT FROM 'state_changed' OR v_event.actor_kind IS DISTINCT FROM 'staff'
     OR v_event.audit_id IS DISTINCT FROM NEW.audit_id OR v_event.actor_ref IS DISTINCT FROM NEW.grant_id::text OR v_event.reason_code IS DISTINCT FROM NEW.reason_code
     OR v_event.to_state IS DISTINCT FROM (CASE NEW.outcome WHEN 'confirmed_threat' THEN 'resolved_upheld' ELSE 'resolved_not_upheld' END) THEN
    RAISE EXCEPTION 'a quarantine decision must hang off the staff event that closed its quarantine_review case' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER quarantine_decisions_write_guard BEFORE INSERT ON vynvori_support.quarantine_decisions FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_quarantine_write_guard();
CREATE TRIGGER quarantine_decisions_zz_check BEFORE INSERT ON vynvori_support.quarantine_decisions FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_quarantine_check();
CREATE TRIGGER quarantine_decisions_immutable BEFORE UPDATE OR DELETE ON vynvori_support.quarantine_decisions FOR EACH ROW EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER quarantine_decisions_no_truncate BEFORE TRUNCATE ON vynvori_support.quarantine_decisions FOR EACH STATEMENT EXECUTE FUNCTION vynvori_support.reject_mutation();
ALTER TABLE vynvori_support.quarantine_decisions ENABLE ALWAYS TRIGGER quarantine_decisions_write_guard;
ALTER TABLE vynvori_support.quarantine_decisions ENABLE ALWAYS TRIGGER quarantine_decisions_zz_check;
ALTER TABLE vynvori_support.quarantine_decisions ENABLE ALWAYS TRIGGER quarantine_decisions_immutable;
ALTER TABLE vynvori_support.quarantine_decisions ENABLE ALWAYS TRIGGER quarantine_decisions_no_truncate;

-- The command. Shared contract with the SA3 staff commands: (1) staff_authorize with the case owner read here (absent or other-brand
-- case is ownerless for the call, so nothing is revealed); a denial of any cause answers DENIED; (2) the case is locked FOR UPDATE and
-- must belong to the named storefront, else NOT_FOUND; (3) a repeated command key returns the recorded decision (replay) or
-- IDEMPOTENCY_CONFLICT when the payload or the actor differs; (4) only a quarantine_review case (NOT_QUARANTINE_CASE); (5) a closed case
-- answers CASE_CLOSED; (6) compare-and-swap on the revision (STALE_REVISION); (7) the closing edge must be in the case graph from the
-- current state (ILLEGAL_TRANSITION: a case is routed to under_review or reconciling first, through SA3's transition command).
CREATE FUNCTION vynvori_support.support_quarantine_decide(
  p_actor uuid, p_case_id uuid, p_storefront text, p_outcome text, p_reason_code text, p_expected_revision integer, p_command_key text,
  p_step_up_at timestamptz, p_step_up_max_age_seconds integer, p_correlation text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_owner uuid;
  v_gate record;
  v_case vynvori_support.support_cases%ROWTYPE;
  v_event vynvori_support.case_events%ROWTYPE;
  v_prior vynvori_support.quarantine_decisions%ROWTYPE;
  v_hash text;
  v_to text;
  v_asset uuid;
  v_decision uuid := pg_catalog.gen_random_uuid();
  v_effect jsonb;
  v_applied record;
BEGIN
  IF p_actor IS NULL OR p_case_id IS NULL OR p_storefront IS NULL OR p_outcome IS NULL OR p_reason_code IS NULL OR p_expected_revision IS NULL OR p_command_key IS NULL
     OR p_storefront !~ '^[a-z][a-z0-9-]{1,30}$' OR p_outcome NOT IN ('confirmed_threat', 'released_for_rescan') OR p_reason_code !~ '^[a-z][a-z0-9_]{0,63}$'
     OR p_expected_revision < 1 OR p_command_key !~ '^[A-Za-z0-9._:-]{1,128}$' OR (p_correlation IS NOT NULL AND p_correlation !~ '^[A-Za-z0-9._:-]{1,128}$')
     OR (p_step_up_max_age_seconds IS NOT NULL AND p_step_up_max_age_seconds < 1) THEN
    RAISE EXCEPTION 'malformed quarantine decision' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- The composition journal must be at 0005 or later; without it nothing is authorized and nothing is written.
  IF pg_catalog.to_regprocedure('vynvori_composition.quarantine_decision_record(uuid,uuid,uuid,uuid,uuid,uuid,text,text,text)') IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'UNAVAILABLE');
  END IF;

  SELECT c.owner_profile_id INTO v_owner FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id AND c.storefront_id = p_storefront;
  SELECT a.r_allowed AS g_allowed, a.r_audit_id AS g_audit_id, a.r_grant_id AS g_grant_id INTO v_gate
    FROM vynvori_support.staff_authorize(p_actor, 'asset:release_quarantine', p_storefront, 'case', p_case_id::text, v_owner, p_step_up_at, p_step_up_max_age_seconds, p_correlation) a;
  IF NOT v_gate.g_allowed THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'DENIED'); END IF;

  SELECT * INTO v_case FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id AND c.storefront_id = p_storefront FOR UPDATE;
  IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_FOUND'); END IF;
  v_hash := vynvori_support.support_case_command_hash('quarantine|' || p_outcome || '|' || p_expected_revision::text || '|' || p_reason_code);
  SELECT * INTO v_event FROM vynvori_support.case_events e WHERE e.case_id = p_case_id AND e.actor_kind = 'staff' AND e.command_key = p_command_key;
  IF FOUND THEN
    SELECT * INTO v_prior FROM vynvori_support.quarantine_decisions d WHERE d.event_id = v_event.event_id;
    IF v_event.command_hash <> v_hash OR v_event.actor_ref <> v_gate.g_grant_id::text OR v_prior.decision_id IS NULL THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'IDEMPOTENCY_CONFLICT');
    END IF;
    RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'state', v_event.to_state, 'revision', v_event.seq,
      'decisionId', v_prior.decision_id, 'outcome', v_prior.outcome, 'replayed', true);
  END IF;
  IF v_case.kind <> 'quarantine_review' THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_QUARANTINE_CASE'); END IF;
  IF v_case.state = ANY (vynvori_support.support_case_terminal_states()) THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'CASE_CLOSED'); END IF;
  IF v_case.revision <> p_expected_revision THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'STALE_REVISION', 'currentRevision', v_case.revision); END IF;
  v_to := CASE p_outcome WHEN 'confirmed_threat' THEN 'resolved_upheld' ELSE 'resolved_not_upheld' END;
  IF NOT vynvori_support.support_case_transition_allowed(v_case.state, v_to) THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'ILLEGAL_TRANSITION'); END IF;
  -- subject_ref of a quarantine_review case is the asset id the system component attested; anything else cannot name an asset.
  IF v_case.subject_ref !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'ASSET_NOT_FOUND');
  END IF;
  v_asset := v_case.subject_ref::uuid;

  v_effect := vynvori_composition.quarantine_decision_record(v_decision, p_case_id, v_gate.g_grant_id, v_gate.g_audit_id, v_asset, v_case.owner_profile_id,
                                                             p_storefront, p_outcome, p_reason_code);
  IF NOT COALESCE((v_effect ->> 'ok')::boolean, false) THEN
    IF v_effect ->> 'code' = 'NOT_FOUND' THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'ASSET_NOT_FOUND'); END IF;
    IF v_effect ->> 'code' IN ('NOT_QUARANTINED', 'CONFIRMED_THREAT', 'ALREADY_DECIDED', 'RELEASE_NOT_PERMITTED') THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'code', v_effect ->> 'code');
    END IF;
    RAISE EXCEPTION 'unexpected composition answer' USING ERRCODE = 'internal_error';
  END IF;
  IF (v_effect ->> 'replayed')::boolean OR v_effect ->> 'outcome' IS DISTINCT FROM p_outcome THEN
    RAISE EXCEPTION 'a fresh decision id cannot be a replay' USING ERRCODE = 'internal_error';
  END IF;

  SELECT * INTO v_applied FROM vynvori_support.support_case_apply_event(p_case_id, 'state_changed', v_to, 'staff', v_gate.g_grant_id::text, p_reason_code, p_command_key, v_hash, v_gate.g_audit_id, false, NULL);
  INSERT INTO vynvori_support.quarantine_decisions(decision_id, case_id, event_id, asset_ref, storefront_id, outcome, reason_code, grant_id, audit_id, composition_record_id)
    VALUES (v_decision, p_case_id, v_applied.a_event_id, v_asset, p_storefront, p_outcome, p_reason_code, v_gate.g_grant_id, v_gate.g_audit_id, (v_effect ->> 'recordId')::uuid);
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'state', v_to, 'revision', v_applied.a_revision,
    'decisionId', v_decision, 'outcome', p_outcome, 'replayed', false);
END
$fn$;

-- EXECUTE on the command is granted by the founder-run rollout to the ONE runtime role (SA13 proposal); this migration grants nothing.
REVOKE ALL ON FUNCTION vynvori_support.support_quarantine_write_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_quarantine_check() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_quarantine_decide(uuid,uuid,text,text,text,integer,text,timestamptz,integer,text) FROM PUBLIC;
