-- 0009_remedies_hardening (ADR-0027 D7, M8a SA8 follow-up). Additive hardening of support 0007 after an independent review of SA8; 0007 itself is merged
-- and is NOT edited. It creates no table and no function: it REPLACES the bodies of three existing functions of 0007 (same signature, same owner, same
-- REVOKE, so no privilege changes) and REPLACES one CHECK constraint of remedy_decisions. No GRANT, no role, no owner change, no row inserted.
-- Journal number 0009 is allocated by Root; the lock is the support runner's own (742110, 8).
--
-- WHAT IT FIXES.
--   1. refund_minor_units had no upper bound in the database. The readers (TypeScript numbers, JSON) cannot represent a bigint above 2^53 - 1 exactly, so a
--      larger amount could be written by a command that skipped the library. The CHECK constraint and the command now refuse above 9007199254740991.
--   2. Two authorizations for DIFFERENT cases that reuse one idempotency scope and key, or one decision id, each pass the lookups (each holds only its own
--      case lock) and the loser failed on the UNIQUE index with a raw unique_violation (the library showed UNAVAILABLE). The inserts are now inside a
--      sub-block that turns it into IDEMPOTENCY_CONFLICT. The audit row written by the staff gate stays.
--   3. A terms withdrawal stamps decided_at at insert but becomes visible at commit, so an authorization in between could read the terms as still in force.
--      Approvals and withdrawals now take the exclusive half of the runner's advisory lock (742110, 8) to their commit, and authorize takes the shared
--      half first of all (before the staff gate and the case lock, so the order of locks is the same everywhere and cannot deadlock with a rollback
--      that holds the same lock exclusively and then locks the remedy tables).
--      Both waits are bounded (lock_timeout 3 s, then SQLSTATE 55P03 and nothing written; the caller's own setting is restored after the wait), and an
--      authorization refuses to run outside READ COMMITTED (a fixed snapshot would not see a withdrawal that committed during the wait). The terms command
--      must be run in autocommit and an authorization must be the first statement of its transaction (the library uses autocommit on a pool).
--   4. The staff read returned every dry run of a case. It now returns the 1000 NEWEST, oldest first within them.
--
-- NOT FIXED HERE (documented in ADR-0027 "M8a SA8 hardening" as preconditions of any live executor): authorize appends no case event, so a holder of a
-- stale revision can still move a case out of remedy_pending afterwards; there is no void or supersede record; the consent and notice-plan ids are
-- unverifiable text; a SUPPORT POLICY withdrawal (0004) is not covered by the lock of item 3 and can still race an authorization by the same window.
--
-- After a rollout re-own of the three functions, re-own them back to the migration owner (or run this as their owner) first.

ALTER TABLE vynvori_support.remedy_decisions DROP CONSTRAINT remedy_decisions_refund_units, ADD CONSTRAINT remedy_decisions_refund_units CHECK (refund_minor_units IS NULL OR (refund_minor_units >= 1 AND refund_minor_units <= 9007199254740991));

-- Replaces the 0007 body: the bound on the refund, the shared terms lock first, and the unique_violation handler.
CREATE OR REPLACE FUNCTION vynvori_support.support_remedy_authorize(
  p_actor uuid, p_case_id uuid, p_storefront text, p_remedy_decision_id uuid, p_remedy_kind text, p_idempotency_scope text, p_idempotency_key text, p_expected_revision integer,
  p_original_package_id text, p_original_final_version_id text, p_notice_plan_id text, p_consent_id text, p_credit_units integer, p_order_line_id text, p_refund_minor_units bigint,
  p_refund_currency text, p_replacement_source_version_id text, p_replacement_source_sha256 text, p_step_up_at timestamptz, p_step_up_max_age_seconds integer, p_correlation text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_owner uuid;
  v_gate record;
  v_case vynvori_support.support_cases%ROWTYPE;
  v_prior vynvori_support.remedy_decisions%ROWTYPE;
  v_hash text;
  v_ok boolean;
  v_now timestamptz;
  v_policy jsonb;
  v_terms jsonb;
  v_lock_timeout text;
BEGIN
  v_ok := CASE p_remedy_kind
    WHEN 'credit_adjustment' THEN p_credit_units >= 1 AND p_order_line_id IS NULL AND p_refund_minor_units IS NULL AND p_refund_currency IS NULL AND p_replacement_source_version_id IS NULL AND p_replacement_source_sha256 IS NULL
    WHEN 'monetary_refund' THEN p_credit_units IS NULL AND p_order_line_id ~ '^[A-Za-z0-9._:/-]{1,128}$' AND p_refund_minor_units >= 1 AND p_refund_minor_units <= 9007199254740991 AND p_refund_currency ~ '^[A-Z]{3}$' AND p_replacement_source_version_id IS NULL AND p_replacement_source_sha256 IS NULL
    WHEN 'replacement_service' THEN p_credit_units IS NULL AND p_order_line_id IS NULL AND p_refund_minor_units IS NULL AND p_refund_currency IS NULL AND p_replacement_source_version_id ~ '^[A-Za-z0-9._:/-]{1,128}$' AND p_replacement_source_sha256 ~ '^[0-9a-f]{64}$'
    ELSE false END;
  IF p_actor IS NULL OR p_case_id IS NULL OR p_storefront IS NULL OR p_remedy_decision_id IS NULL OR p_remedy_kind IS NULL OR p_idempotency_scope IS NULL OR p_idempotency_key IS NULL
     OR p_expected_revision IS NULL OR p_original_package_id IS NULL OR p_original_final_version_id IS NULL OR p_notice_plan_id IS NULL
     OR p_storefront !~ '^[a-z][a-z0-9-]{1,30}$' OR p_idempotency_scope !~ '^[A-Za-z0-9._:/-]{1,128}$' OR p_idempotency_key !~ '^[A-Za-z0-9._:-]{1,128}$' OR p_expected_revision < 1
     OR p_original_package_id !~ '^[A-Za-z0-9._:/-]{1,128}$' OR p_original_final_version_id !~ '^[A-Za-z0-9._:/-]{1,128}$' OR p_notice_plan_id !~ '^[A-Za-z0-9._:/-]{1,128}$'
     OR (p_consent_id IS NOT NULL AND p_consent_id !~ '^[A-Za-z0-9._:/-]{1,128}$') OR (p_correlation IS NOT NULL AND p_correlation !~ '^[A-Za-z0-9._:-]{1,128}$')
     OR (p_step_up_max_age_seconds IS NOT NULL AND p_step_up_max_age_seconds < 1) OR v_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'malformed remedy authorization' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- 0009: the shared half of the terms lock, taken BEFORE any other lock so every path takes locks in the same order (this one, then the case row).
  -- A terms approval or withdrawal takes the exclusive half and holds it to its commit, so an authorization either finishes before it or reads it.
  -- Key 8 is the support runner's own lock (742110, 8): a migration or a rollback also holds it exclusively, so no decision is written mid-migration.
  -- The wait is bounded (3 s, then SQLSTATE 55P03 and nothing is written) so a stalled holder cannot pile up pool connections; the caller's own lock_timeout is restored
  -- afterwards, so the later case-row wait keeps its previous bound. The fix reads the withdrawal with a fresh snapshot after the wait, which only READ COMMITTED gives.
  v_lock_timeout := pg_catalog.current_setting('lock_timeout');
  PERFORM pg_catalog.set_config('lock_timeout', '3s', true);
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(742110, 8);
  PERFORM pg_catalog.set_config('lock_timeout', v_lock_timeout, true);
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'remedy authorization needs READ COMMITTED' USING ERRCODE = 'invalid_transaction_state';
  END IF;

  SELECT c.owner_profile_id INTO v_owner FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id AND c.storefront_id = p_storefront;
  SELECT a.r_allowed AS g_allowed, a.r_audit_id AS g_audit_id, a.r_grant_id AS g_grant_id INTO v_gate
    FROM vynvori_support.staff_authorize(p_actor, 'remedy:authorize', p_storefront, 'case', p_case_id::text, v_owner, p_step_up_at, p_step_up_max_age_seconds, p_correlation) a;
  IF NOT v_gate.g_allowed THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'DENIED'); END IF;

  SELECT * INTO v_case FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id AND c.storefront_id = p_storefront FOR UPDATE;
  IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_FOUND'); END IF;
  -- The instant for the terms and policy checks is taken AFTER the case lock is held, never before: a call that waited on the lock must not
  -- judge the terms by a clock that predates a withdrawal committed during the wait (security review M1, ADR-0027 "M8a SA8").
  v_now := pg_catalog.clock_timestamp();
  -- The hash covers the whole payload (the idempotency scope and key are the lookup, not the content).
  v_hash := vynvori_support.support_case_command_hash('remedy-authorize|' || p_remedy_kind || '|' || p_remedy_decision_id::text || '|' || p_expected_revision::text || '|' || p_original_package_id
    || '|' || p_original_final_version_id || '|' || p_notice_plan_id || '|' || COALESCE(p_consent_id, '~') || '|' || COALESCE(p_credit_units::text, '~') || '|' || COALESCE(p_order_line_id, '~')
    || '|' || COALESCE(p_refund_minor_units::text, '~') || '|' || COALESCE(p_refund_currency, '~') || '|' || COALESCE(p_replacement_source_version_id, '~') || '|' || COALESCE(p_replacement_source_sha256, '~'));
  SELECT * INTO v_prior FROM vynvori_support.remedy_decisions d WHERE d.idempotency_scope = p_idempotency_scope AND d.idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_prior.case_id <> p_case_id OR v_prior.command_hash <> v_hash OR v_prior.grant_id <> v_gate.g_grant_id OR v_prior.remedy_decision_id <> p_remedy_decision_id THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'IDEMPOTENCY_CONFLICT');
    END IF;
    RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'remedyDecisionId', v_prior.remedy_decision_id, 'remedyKind', v_prior.remedy_kind, 'status', 'authorized', 'replayed', true);
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_support.remedy_decisions d WHERE d.remedy_decision_id = p_remedy_decision_id) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'IDEMPOTENCY_CONFLICT');
  END IF;
  IF v_case.kind NOT IN ('bundle_partial','persistence_failure','quality_issue','route_revoked') THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_REMEDIABLE_CASE'); END IF;
  IF v_case.state = ANY (vynvori_support.support_case_terminal_states()) THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'CASE_CLOSED'); END IF;
  IF v_case.revision <> p_expected_revision THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'STALE_REVISION', 'currentRevision', v_case.revision); END IF;
  IF v_case.state <> 'remedy_pending' THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_REMEDY_PENDING'); END IF;
  IF v_case.package_id IS DISTINCT FROM p_original_package_id THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'PACKAGE_MISMATCH'); END IF;
  IF EXISTS (SELECT 1 FROM vynvori_support.remedy_decisions d WHERE d.case_id = p_case_id) THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'REMEDY_EXISTS'); END IF;
  v_policy := vynvori_support.support_policy_in_force(v_now);
  v_terms := vynvori_support.support_remedy_terms_in_force(v_now);
  IF (v_policy->>'inForce') IS DISTINCT FROM 'true' OR (v_terms->>'inForce') IS DISTINCT FROM 'true'
     OR (v_terms->>'policyVersion') IS DISTINCT FROM (v_policy->'policy'->>'policyVersion') THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'TERMS_NOT_APPROVED');
  END IF;
  IF NOT (v_terms->'allowedKinds') @> pg_catalog.to_jsonb(p_remedy_kind) THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'KIND_NOT_ALLOWED'); END IF;
  IF (v_terms->'consentRequiredKinds') @> pg_catalog.to_jsonb(p_remedy_kind) AND p_consent_id IS NULL THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'CONSENT_REQUIRED'); END IF;

  BEGIN
    INSERT INTO vynvori_support.remedy_decisions(remedy_decision_id, case_id, storefront_id, remedy_kind, original_package_id, original_final_version_id, notice_plan_id, consent_id,
        credit_units, order_line_id, refund_minor_units, refund_currency, replacement_source_version_id, replacement_source_sha256, idempotency_scope, idempotency_key, command_hash,
        expected_revision, policy_version, terms_version, grant_id, audit_id)
      VALUES (p_remedy_decision_id, p_case_id, p_storefront, p_remedy_kind, p_original_package_id, p_original_final_version_id, p_notice_plan_id, p_consent_id,
        p_credit_units, p_order_line_id, p_refund_minor_units, p_refund_currency, p_replacement_source_version_id, p_replacement_source_sha256, p_idempotency_scope, p_idempotency_key, v_hash,
        p_expected_revision, v_policy->'policy'->>'policyVersion', v_terms->>'termsVersion', v_gate.g_grant_id, v_gate.g_audit_id);
    INSERT INTO vynvori_support.remedy_execution_states(state_id, case_id, remedy_decision_id, seq, status, audit_id)
      VALUES (pg_catalog.gen_random_uuid(), p_case_id, p_remedy_decision_id, 1, 'authorized', v_gate.g_audit_id);
  EXCEPTION WHEN unique_violation THEN
    -- 0009: the same (scope, key) or the same decision id committed concurrently for ANOTHER case (each case is locked on its own, so the lookups above
    -- cannot see it): a conflict the caller can act on, never a raw error. The audit row of this command stays; the sub-block's rows roll back.
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'IDEMPOTENCY_CONFLICT');
  END;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'remedyDecisionId', p_remedy_decision_id, 'remedyKind', p_remedy_kind, 'status', 'authorized', 'replayed', false);
END
$fn$;

-- Replaces the 0007 body: the exclusive terms lock.
CREATE OR REPLACE FUNCTION vynvori_support.support_remedy_terms_decide(p_approval_id uuid, p_terms_version text, p_action text, p_actor_ref text, p_reason_code text)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_existing vynvori_support.remedy_terms_approvals%ROWTYPE;
  v_seq bigint;
  v_lock_timeout text;
BEGIN
  IF p_approval_id IS NULL OR p_terms_version IS NULL OR p_action IS NULL OR p_actor_ref IS NULL OR p_reason_code IS NULL OR p_action NOT IN ('approve','withdraw') THEN
    RAISE EXCEPTION 'every argument is required and the action is approve or withdraw' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- 0009: the exclusive half of the terms lock (see support_remedy_authorize). Held to the commit of this statement, so a decision that reads the terms
  -- after a withdrawal's timestamp also sees the withdrawal. Run in autocommit; a caller that holds a transaction open holds every authorization back.
  v_lock_timeout := pg_catalog.current_setting('lock_timeout');
  PERFORM pg_catalog.set_config('lock_timeout', '3s', true);
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 8);
  PERFORM pg_catalog.set_config('lock_timeout', v_lock_timeout, true);
  SELECT * INTO v_existing FROM vynvori_support.remedy_terms_approvals a WHERE a.approval_id = p_approval_id;
  IF FOUND THEN
    IF v_existing.terms_version = p_terms_version AND v_existing.action = p_action AND v_existing.approved_by = p_actor_ref AND v_existing.reason_code = p_reason_code THEN
      RETURN v_existing.approval_seq;
    END IF;
    RAISE EXCEPTION 'approval id already used with different content' USING ERRCODE = 'unique_violation';
  END IF;
  SELECT COALESCE(pg_catalog.max(a.approval_seq), 0) + 1 INTO v_seq FROM vynvori_support.remedy_terms_approvals a;
  INSERT INTO vynvori_support.remedy_terms_approvals(approval_id, approval_seq, terms_version, action, approved_by, reason_code)
    VALUES (p_approval_id, v_seq, p_terms_version, p_action, p_actor_ref, p_reason_code);
  RETURN v_seq;
END
$fn$;

-- Replaces the 0007 body: at most the 1000 newest dry runs.
CREATE OR REPLACE FUNCTION vynvori_support.support_remedy_staff_get(p_actor uuid, p_case_id uuid, p_storefront text, p_correlation text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_gate record;
  v_case vynvori_support.support_cases%ROWTYPE;
  v_decision vynvori_support.remedy_decisions%ROWTYPE;
  v_runs jsonb;
  v_terms jsonb;
  v_policy jsonb;
BEGIN
  IF p_actor IS NULL OR p_case_id IS NULL OR p_storefront IS NULL OR p_storefront !~ '^[a-z][a-z0-9-]{1,30}$' OR (p_correlation IS NOT NULL AND p_correlation !~ '^[A-Za-z0-9._:-]{1,128}$') THEN
    RAISE EXCEPTION 'malformed remedy read' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO v_gate FROM vynvori_support.support_case_staff_gate(p_actor, 'case:read_evidence', 'case_evidence', p_case_id::text, p_case_id, p_storefront, p_correlation);
  IF NOT v_gate.g_allowed THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'DENIED'); END IF;
  SELECT * INTO v_case FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id AND c.storefront_id = p_storefront;
  IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_FOUND'); END IF;
  v_policy := vynvori_support.support_policy_in_force(pg_catalog.clock_timestamp());
  v_terms := vynvori_support.support_remedy_terms_in_force(pg_catalog.clock_timestamp());
  SELECT * INTO v_decision FROM vynvori_support.remedy_decisions d WHERE d.case_id = p_case_id;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('dryRunId', r.dry_run_id, 'intendedEffect', r.intended_effect::text, 'recordedAt', vynvori_support.support_ts(r.created_at)) ORDER BY r.created_at, r.dry_run_id), '[]'::jsonb)
    INTO v_runs FROM (SELECT x.* FROM vynvori_support.remedy_dry_runs x WHERE x.case_id = p_case_id ORDER BY x.created_at DESC, x.dry_run_id LIMIT 1000) r;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'caseState', v_case.state, 'caseRevision', v_case.revision,
    'termsInForce', (v_policy->>'inForce') = 'true' AND (v_terms->>'inForce') = 'true' AND (v_terms->>'policyVersion') IS NOT DISTINCT FROM (v_policy->'policy'->>'policyVersion'),
    'decision', CASE WHEN v_decision.remedy_decision_id IS NULL THEN NULL ELSE pg_catalog.jsonb_build_object(
      'remedyDecisionId', v_decision.remedy_decision_id, 'remedyKind', v_decision.remedy_kind, 'status', 'authorized', 'originalPackageId', v_decision.original_package_id,
      'originalFinalVersionId', v_decision.original_final_version_id, 'noticePlanId', v_decision.notice_plan_id, 'consentId', v_decision.consent_id,
      'creditUnits', v_decision.credit_units, 'orderLineId', v_decision.order_line_id, 'refundMinorUnits', v_decision.refund_minor_units, 'refundCurrency', v_decision.refund_currency,
      'replacementSourceVersionId', v_decision.replacement_source_version_id, 'replacementSourceSha256', v_decision.replacement_source_sha256,
      'policyVersion', v_decision.policy_version, 'termsVersion', v_decision.terms_version, 'authorizedAt', vynvori_support.support_ts(v_decision.created_at)) END,
    'dryRuns', v_runs);
END
$fn$;
