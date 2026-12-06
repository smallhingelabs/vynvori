-- 0007_remedies (ADR-0027 D7, M8a SA8). Remedy authority, execution state and dry runs, plus the provider_unknown kind rule of the case
-- state machine (the M1 residual left by SA3 and SA7). Additive: creates five tables and ten functions in vynvori_support (schema from 0001;
-- staff tables from 0002; cases from 0003; policy versions from 0004): seven commands, reads and operator functions, and three trigger functions. It REPLACES exactly one existing
-- function body, support_case_transition (same signature, same owner, same REVOKE), and nothing else. No GRANT, no role, no owner change,
-- no row inserted; the only REVOKEs are function-level FROM PUBLIC. Journal number 0007 as the registry allocates it to SA8 (0008 is SA9,
-- already in this journal; the runner requires strictly increasing numbers, not contiguous ones).
--
-- WHAT IT DOES.
--   1. KIND RULE. A provider_unknown case holds a ledger reservation or promo claim. The generic transition command can no longer close it
--      (USE_RECONCILIATION for resolved_upheld, resolved_not_upheld and resolved_no_action alike): it closes only through SA7's
--      support_reconciliation_approve, which resolves the hold in the same statement.
--   2. TERMS. The approved remedy terms are a version of their own (remedy_terms_versions), made usable only by a separate append-only
--      approval row (remedy_terms_approvals), exactly as SA4 does for the support policy. Both tables start EMPTY and no function creates
--      a version except the founder-run operator functions (EXECUTE granted to nobody here). A version names which remedy kinds the
--      terms allow, which of them need customer consent, a reference to the approved text, and the SA4 policy version it belongs to.
--   3. AUTHORIZE. One staff command (remedy:authorize, step-up) records ONE remedy decision for a case that is in remedy_pending: the
--      payload of InternalRemedyAuthorizationCommandV1, its canonical hash and the scoped idempotency key. It fails closed with
--      TERMS_NOT_APPROVED while no policy version AND no terms version is in force (today: always). At most one remedy per case. The
--      authorization changes no ledger, entitlement, package or Medusa state and does not move the case: execution is live work that
--      this journal does not have.
--   4. EXECUTION STATE. An append-only record per decision. In this journal the only state that can exist is 'authorized'. There is NO
--      execute function: execution is denied by absence (ADR-0027 D7, SUPPORT_DEFERRED_CAPABILITIES live_remedy_executor).
--   5. DRY RUN. One staff command records, for an authorized decision, the effect a live executor WOULD have, computed here from the
--      decision row and nothing else. It writes one remedy_dry_runs row and touches no other table.
--   6. READS. A staff read (case:read_evidence, audited) and an owner-scoped customer read that carries only what
--      CustomerRemedyStatusV1 may show: no staff id, refund id, approval evidence, idempotency key or invoice.
--
-- PRIVILEGE MODEL B (SA2/SA3/SA4/SA7 pattern). Each table accepts a write only while current_user owns the matching command function
-- (compared by name), so a role holding plain INSERT, pg_write_all_data or superuser is rejected once the functions are re-owned to the
-- dedicated NOLOGIN owner. UPDATE, DELETE and TRUNCATE are rejected for everyone. All guards are ENABLE ALWAYS. A row-level check
-- trigger re-derives, from the case, the grant, the audit row and the approvals, that the row could only have come from an allowed command.
--
-- HONEST LIMITS. The customer notice plan and the customer consent are recorded as text references: this journal has no table for either
-- and cannot verify that they exist (SA5 owns notice intents; consent capture is a later route step). The original package and final
-- version ids are recorded and the package id is compared with the case's own. The refund order line, amount and currency are recorded
-- and never checked against Medusa (M4 owns that adapter). No numeric business value is stored or defaulted here: credit units and refund
-- amounts are staff input of one decision, never a default, a cap or a policy.

-- Replaces the 0003 body of support_case_transition: the only change is the provider_unknown kind rule (marked 0007 below). Same signature,
-- so the owner and the REVOKE FROM PUBLIC of 0003 stay as they are.
CREATE OR REPLACE FUNCTION vynvori_support.support_case_transition(p_actor uuid, p_case_id uuid, p_storefront text, p_to_state text, p_expected_revision integer, p_reason_code text, p_command_key text, p_correlation text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_gate record;
  v_case vynvori_support.support_cases%ROWTYPE;
  v_event vynvori_support.case_events%ROWTYPE;
  v_hash text;
  v_applied record;
BEGIN
  IF p_actor IS NULL OR p_case_id IS NULL OR p_storefront IS NULL OR p_to_state IS NULL OR p_expected_revision IS NULL OR p_reason_code IS NULL OR p_command_key IS NULL
     OR p_storefront !~ '^[a-z][a-z0-9-]{1,30}$' OR NOT (p_to_state = ANY (vynvori_support.support_case_states())) OR p_expected_revision < 1
     OR p_reason_code !~ '^[a-z][a-z0-9_]{0,63}$' OR p_command_key !~ '^[A-Za-z0-9._:-]{1,128}$' OR (p_correlation IS NOT NULL AND p_correlation !~ '^[A-Za-z0-9._:-]{1,128}$') THEN
    RAISE EXCEPTION 'malformed case command' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO v_gate FROM vynvori_support.support_case_staff_gate(p_actor, vynvori_support.support_case_transition_permission(p_to_state), 'case', p_case_id::text, p_case_id, p_storefront, p_correlation);
  IF NOT v_gate.g_allowed THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'DENIED'); END IF;
  SELECT * INTO v_case FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id AND c.storefront_id = p_storefront FOR UPDATE;
  IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_FOUND'); END IF;
  v_hash := vynvori_support.support_case_command_hash('transition|' || p_to_state || '|' || p_expected_revision::text || '|' || p_reason_code);
  SELECT * INTO v_event FROM vynvori_support.case_events e WHERE e.case_id = p_case_id AND e.actor_kind = 'staff' AND e.command_key = p_command_key;
  IF FOUND THEN
    IF v_event.command_hash <> v_hash OR v_event.actor_ref <> v_gate.g_grant_id::text THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'IDEMPOTENCY_CONFLICT'); END IF;
    RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'state', v_event.to_state, 'revision', v_event.seq, 'replayed', true);
  END IF;
  IF v_case.state = ANY (vynvori_support.support_case_terminal_states()) THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'CASE_CLOSED'); END IF;
  IF v_case.revision <> p_expected_revision THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'STALE_REVISION', 'currentRevision', v_case.revision); END IF;
  IF p_to_state = 'assigned' THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'USE_ASSIGN'); END IF;
  -- 0007 (SA8, M1 residual): a provider_unknown case holds a ledger reservation or promo claim; it closes ONLY through support_reconciliation_approve (which resolves the
  -- hold in the same statement), never through this generic command, whichever terminal state is asked for.
  IF v_case.kind = 'provider_unknown' AND p_to_state = ANY (vynvori_support.support_case_terminal_states()) THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'USE_RECONCILIATION'); END IF;
  IF NOT vynvori_support.support_case_transition_allowed(v_case.state, p_to_state) THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'ILLEGAL_TRANSITION'); END IF;
  SELECT * INTO v_applied FROM vynvori_support.support_case_apply_event(p_case_id, 'state_changed', p_to_state, 'staff', v_gate.g_grant_id::text, p_reason_code, p_command_key, v_hash, v_gate.g_audit_id, false, NULL);
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'state', p_to_state, 'revision', v_applied.a_revision, 'replayed', false);
END
$fn$;

-- ---- tables ----------------------------------------------------------------------------------------------------------------------------
CREATE TABLE vynvori_support.remedy_terms_versions(
  terms_version text PRIMARY KEY CONSTRAINT remedy_terms_versions_shape CHECK (terms_version ~ '^[A-Za-z0-9._:-]{1,64}$'),
  policy_version text NOT NULL REFERENCES vynvori_support.support_policy_versions(policy_version) ON DELETE RESTRICT,
  allowed_kinds text[] NOT NULL CONSTRAINT remedy_terms_versions_allowed CHECK (pg_catalog.cardinality(allowed_kinds) >= 1 AND allowed_kinds <@ ARRAY['credit_adjustment','monetary_refund','replacement_service']::text[]),
  consent_required_kinds text[] NOT NULL CONSTRAINT remedy_terms_versions_consent CHECK (consent_required_kinds <@ allowed_kinds),
  terms_ref text NOT NULL CONSTRAINT remedy_terms_versions_ref CHECK (pg_catalog.length(terms_ref) BETWEEN 1 AND 256),
  created_by text NOT NULL CONSTRAINT remedy_terms_versions_created_by_shape CHECK (created_by ~ '^[A-Za-z0-9._:-]{1,128}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE vynvori_support.remedy_terms_approvals(
  approval_id uuid PRIMARY KEY,
  approval_seq bigint NOT NULL CONSTRAINT remedy_terms_approvals_seq CHECK (approval_seq >= 1),
  terms_version text NOT NULL REFERENCES vynvori_support.remedy_terms_versions(terms_version) ON DELETE RESTRICT,
  action text NOT NULL CONSTRAINT remedy_terms_approvals_action CHECK (action IN ('approve','withdraw')),
  approved_by text NOT NULL CONSTRAINT remedy_terms_approvals_actor_shape CHECK (approved_by ~ '^[A-Za-z0-9._:-]{1,128}$'),
  reason_code text NOT NULL CONSTRAINT remedy_terms_approvals_reason_shape CHECK (reason_code ~ '^[a-z][a-z0-9_]{1,63}$'),
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT remedy_terms_approvals_seq_once UNIQUE (approval_seq),
  CONSTRAINT remedy_terms_approvals_time CHECK (decided_at > '-infinity'::timestamptz AND decided_at < 'infinity'::timestamptz)
);
CREATE INDEX remedy_terms_approvals_time ON vynvori_support.remedy_terms_approvals(decided_at, approval_seq);

CREATE TABLE vynvori_support.remedy_decisions(
  remedy_decision_id uuid PRIMARY KEY,
  case_id uuid NOT NULL REFERENCES vynvori_support.support_cases(case_id) ON DELETE RESTRICT,
  storefront_id text NOT NULL CONSTRAINT remedy_decisions_storefront_shape CHECK (storefront_id ~ '^[a-z][a-z0-9-]{1,30}$'),
  remedy_kind text NOT NULL CONSTRAINT remedy_decisions_kind CHECK (remedy_kind IN ('credit_adjustment','monetary_refund','replacement_service')),
  original_package_id text NOT NULL CONSTRAINT remedy_decisions_package_shape CHECK (original_package_id ~ '^[A-Za-z0-9._:/-]{1,128}$'),
  original_final_version_id text NOT NULL CONSTRAINT remedy_decisions_final_shape CHECK (original_final_version_id ~ '^[A-Za-z0-9._:/-]{1,128}$'),
  notice_plan_id text NOT NULL CONSTRAINT remedy_decisions_notice_shape CHECK (notice_plan_id ~ '^[A-Za-z0-9._:/-]{1,128}$'),
  consent_id text NULL CONSTRAINT remedy_decisions_consent_shape CHECK (consent_id IS NULL OR consent_id ~ '^[A-Za-z0-9._:/-]{1,128}$'),
  credit_units integer NULL CONSTRAINT remedy_decisions_credit_units CHECK (credit_units IS NULL OR credit_units >= 1),
  order_line_id text NULL CONSTRAINT remedy_decisions_line_shape CHECK (order_line_id IS NULL OR order_line_id ~ '^[A-Za-z0-9._:/-]{1,128}$'),
  refund_minor_units bigint NULL CONSTRAINT remedy_decisions_refund_units CHECK (refund_minor_units IS NULL OR refund_minor_units >= 1),
  refund_currency text NULL CONSTRAINT remedy_decisions_currency_shape CHECK (refund_currency IS NULL OR refund_currency ~ '^[A-Z]{3}$'),
  replacement_source_version_id text NULL CONSTRAINT remedy_decisions_source_shape CHECK (replacement_source_version_id IS NULL OR replacement_source_version_id ~ '^[A-Za-z0-9._:/-]{1,128}$'),
  replacement_source_sha256 text NULL CONSTRAINT remedy_decisions_sha_shape CHECK (replacement_source_sha256 IS NULL OR replacement_source_sha256 ~ '^[0-9a-f]{64}$'),
  idempotency_scope text NOT NULL CONSTRAINT remedy_decisions_scope_shape CHECK (idempotency_scope ~ '^[A-Za-z0-9._:/-]{1,128}$'),
  idempotency_key text NOT NULL CONSTRAINT remedy_decisions_key_shape CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{1,128}$'),
  command_hash text NOT NULL CONSTRAINT remedy_decisions_hash_shape CHECK (command_hash ~ '^[0-9a-f]{64}$'),
  expected_revision integer NOT NULL CONSTRAINT remedy_decisions_revision CHECK (expected_revision >= 1),
  policy_version text NOT NULL REFERENCES vynvori_support.support_policy_versions(policy_version) ON DELETE RESTRICT,
  terms_version text NOT NULL REFERENCES vynvori_support.remedy_terms_versions(terms_version) ON DELETE RESTRICT,
  grant_id uuid NOT NULL REFERENCES vynvori_support.staff_grants(grant_id) ON DELETE RESTRICT,
  audit_id uuid NOT NULL REFERENCES vynvori_support.staff_audit(audit_id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT remedy_decisions_kind_fields CHECK (
    (remedy_kind = 'credit_adjustment' AND credit_units IS NOT NULL AND order_line_id IS NULL AND refund_minor_units IS NULL AND refund_currency IS NULL AND replacement_source_version_id IS NULL AND replacement_source_sha256 IS NULL)
    OR (remedy_kind = 'monetary_refund' AND credit_units IS NULL AND order_line_id IS NOT NULL AND refund_minor_units IS NOT NULL AND refund_currency IS NOT NULL AND replacement_source_version_id IS NULL AND replacement_source_sha256 IS NULL)
    OR (remedy_kind = 'replacement_service' AND credit_units IS NULL AND order_line_id IS NULL AND refund_minor_units IS NULL AND refund_currency IS NULL AND replacement_source_version_id IS NOT NULL AND replacement_source_sha256 IS NOT NULL)),
  CONSTRAINT remedy_decisions_case_once UNIQUE (case_id),
  CONSTRAINT remedy_decisions_case_decision UNIQUE (case_id, remedy_decision_id),
  CONSTRAINT remedy_decisions_scope_key_once UNIQUE (idempotency_scope, idempotency_key),
  CONSTRAINT remedy_decisions_audit_once UNIQUE (audit_id)
);

-- Only 'authorized' can exist in this journal: a later additive journal widens the CHECK together with a live executor.
CREATE TABLE vynvori_support.remedy_execution_states(
  state_id uuid PRIMARY KEY,
  case_id uuid NOT NULL,
  remedy_decision_id uuid NOT NULL,
  seq integer NOT NULL CONSTRAINT remedy_execution_states_seq CHECK (seq >= 1),
  status text NOT NULL CONSTRAINT remedy_execution_states_status CHECK (status = 'authorized'),
  audit_id uuid NOT NULL REFERENCES vynvori_support.staff_audit(audit_id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT remedy_execution_states_seq_once UNIQUE (remedy_decision_id, seq),
  CONSTRAINT remedy_execution_states_decision_fk FOREIGN KEY (case_id, remedy_decision_id) REFERENCES vynvori_support.remedy_decisions(case_id, remedy_decision_id) ON DELETE RESTRICT
);

CREATE TABLE vynvori_support.remedy_dry_runs(
  dry_run_id uuid PRIMARY KEY,
  case_id uuid NOT NULL,
  remedy_decision_id uuid NOT NULL,
  intended_effect jsonb NOT NULL,
  effect_hash text NOT NULL CONSTRAINT remedy_dry_runs_hash_shape CHECK (effect_hash ~ '^[0-9a-f]{64}$'),
  grant_id uuid NOT NULL REFERENCES vynvori_support.staff_grants(grant_id) ON DELETE RESTRICT,
  audit_id uuid NOT NULL REFERENCES vynvori_support.staff_audit(audit_id) ON DELETE RESTRICT,
  command_key text NOT NULL CONSTRAINT remedy_dry_runs_key_shape CHECK (command_key ~ '^[A-Za-z0-9._:-]{1,128}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT remedy_dry_runs_key_once UNIQUE (case_id, command_key),
  CONSTRAINT remedy_dry_runs_audit_once UNIQUE (audit_id),
  CONSTRAINT remedy_dry_runs_decision_fk FOREIGN KEY (case_id, remedy_decision_id) REFERENCES vynvori_support.remedy_decisions(case_id, remedy_decision_id) ON DELETE RESTRICT
);
CREATE INDEX remedy_dry_runs_decision ON vynvori_support.remedy_dry_runs(remedy_decision_id, created_at);

-- ---- guards ----------------------------------------------------------------------------------------------------------------------------
-- INSERT only while current_user owns the matching command function. One guard for the five tables; it refuses any other context.
CREATE FUNCTION vynvori_support.support_remedy_write_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_signature text;
BEGIN
  IF TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' OR TG_TABLE_SCHEMA <> 'vynvori_support'
     OR TG_RELID IS DISTINCT FROM pg_catalog.to_regclass('vynvori_support.' || TG_TABLE_NAME) THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  v_signature := CASE TG_TABLE_NAME
    WHEN 'remedy_terms_versions' THEN 'vynvori_support.support_remedy_terms_create(text,text,text[],text[],text,text)'
    WHEN 'remedy_terms_approvals' THEN 'vynvori_support.support_remedy_terms_decide(uuid,text,text,text,text)'
    WHEN 'remedy_decisions' THEN 'vynvori_support.support_remedy_authorize(uuid,uuid,text,uuid,text,text,text,integer,text,text,text,text,integer,text,bigint,text,text,text,timestamptz,integer,text)'
    WHEN 'remedy_execution_states' THEN 'vynvori_support.support_remedy_authorize(uuid,uuid,text,uuid,text,text,text,integer,text,text,text,text,integer,text,bigint,text,text,text,timestamptz,integer,text)'
    WHEN 'remedy_dry_runs' THEN 'vynvori_support.support_remedy_dry_run(uuid,uuid,text,uuid,text,timestamptz,integer,text)'
    ELSE NULL
  END;
  IF v_signature IS NULL THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF current_user IS DISTINCT FROM pg_catalog.pg_get_userbyid((SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure(v_signature))) THEN
    RAISE EXCEPTION 'remedy records are written only by their command functions' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;

-- The terms approval chain is a state machine, as SA4's: the sequence continues, time never goes backwards and is the time of this
-- statement, a version already in force is not approved again, and only the version in force can be withdrawn.
CREATE FUNCTION vynvori_support.support_remedy_terms_approval_check() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_prev_seq bigint;
  v_prev_at timestamptz;
  v_prev_action text;
  v_prev_version text;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_support.remedy_terms_approvals'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT a.approval_seq, a.decided_at, a.action, a.terms_version INTO v_prev_seq, v_prev_at, v_prev_action, v_prev_version
    FROM vynvori_support.remedy_terms_approvals a ORDER BY a.approval_seq DESC LIMIT 1;
  IF NEW.approval_seq IS DISTINCT FROM COALESCE(v_prev_seq, 0) + 1 THEN
    RAISE EXCEPTION 'the approval sequence must continue from the previous approval' USING ERRCODE = 'check_violation';
  END IF;
  IF v_prev_at IS NOT NULL AND NEW.decided_at < v_prev_at THEN
    RAISE EXCEPTION 'approval time must not go backwards' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.decided_at < pg_catalog.statement_timestamp() OR NEW.decided_at > pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'approval time must be the time of this statement' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.action = 'approve' THEN
    IF v_prev_action = 'approve' AND v_prev_version = NEW.terms_version THEN
      RAISE EXCEPTION 'these remedy terms are already in force' USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF v_prev_action IS DISTINCT FROM 'approve' OR v_prev_version IS DISTINCT FROM NEW.terms_version THEN
      RAISE EXCEPTION 'only the remedy terms in force can be withdrawn' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;

-- The remedy terms in force at an instant: {"inForce":false} or the latest approved version with its policy version and kind lists.
-- Pure read of two immutable tables. An unset (never approved, or withdrawn) state is the normal closed state, never an error.
CREATE FUNCTION vynvori_support.support_remedy_terms_in_force(p_at timestamptz)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_approval vynvori_support.remedy_terms_approvals%ROWTYPE;
  v vynvori_support.remedy_terms_versions%ROWTYPE;
BEGIN
  IF p_at IS NULL OR NOT pg_catalog.isfinite(p_at) THEN
    RAISE EXCEPTION 'a finite instant is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO v_approval FROM vynvori_support.remedy_terms_approvals a WHERE a.decided_at <= p_at ORDER BY a.approval_seq DESC LIMIT 1;
  IF NOT FOUND OR v_approval.action <> 'approve' THEN
    RETURN pg_catalog.jsonb_build_object('inForce', false);
  END IF;
  SELECT * INTO v FROM vynvori_support.remedy_terms_versions t WHERE t.terms_version = v_approval.terms_version;
  RETURN pg_catalog.jsonb_build_object('inForce', true, 'termsVersion', v.terms_version, 'policyVersion', v.policy_version,
    'allowedKinds', pg_catalog.to_jsonb(v.allowed_kinds), 'consentRequiredKinds', pg_catalog.to_jsonb(v.consent_required_kinds), 'approvalSeq', v_approval.approval_seq);
END
$fn$;

-- Every remedy row must agree with the case, the grant, the audit row and the approvals it hangs off. IS DISTINCT FROM throughout: a NULL
-- on either side fails. A decision is re-checked against the terms and policy in force at ITS OWN insert (defence in depth: the command
-- checks first and answers a code; this trigger makes a row that skipped the command impossible).
CREATE FUNCTION vynvori_support.support_remedy_check() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_case vynvori_support.support_cases%ROWTYPE;
  v_audit vynvori_support.staff_audit%ROWTYPE;
  v_decision vynvori_support.remedy_decisions%ROWTYPE;
  v_policy jsonb;
  v_terms jsonb;
  v_now timestamptz := pg_catalog.clock_timestamp();
BEGIN
  IF TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT * INTO v_case FROM vynvori_support.support_cases c WHERE c.case_id = NEW.case_id;
  SELECT * INTO v_audit FROM vynvori_support.staff_audit a WHERE a.audit_id = NEW.audit_id;
  IF TG_RELID = 'vynvori_support.remedy_decisions'::pg_catalog.regclass THEN
    v_policy := vynvori_support.support_policy_in_force(v_now);
    v_terms := vynvori_support.support_remedy_terms_in_force(v_now);
    IF v_case.case_id IS NULL OR v_case.kind NOT IN ('bundle_partial','persistence_failure','quality_issue','route_revoked') OR v_case.state IS DISTINCT FROM 'remedy_pending'
       OR v_case.storefront_id IS DISTINCT FROM NEW.storefront_id OR v_case.package_id IS DISTINCT FROM NEW.original_package_id
       OR v_audit.audit_id IS NULL OR v_audit.decision IS DISTINCT FROM 'allow' OR v_audit.permission IS DISTINCT FROM 'remedy:authorize' OR v_audit.grant_id IS DISTINCT FROM NEW.grant_id
       OR v_audit.resource_kind IS DISTINCT FROM 'case' OR v_audit.resource_id IS DISTINCT FROM NEW.case_id::text OR v_audit.storefront_id IS DISTINCT FROM NEW.storefront_id
       OR v_audit.actor_profile_id IS NOT DISTINCT FROM v_case.owner_profile_id
       OR (v_policy->>'inForce') IS DISTINCT FROM 'true' OR (v_policy->'policy'->>'policyVersion') IS DISTINCT FROM NEW.policy_version
       OR (v_terms->>'inForce') IS DISTINCT FROM 'true' OR (v_terms->>'termsVersion') IS DISTINCT FROM NEW.terms_version OR (v_terms->>'policyVersion') IS DISTINCT FROM NEW.policy_version
       OR NOT (v_terms->'allowedKinds') @> pg_catalog.to_jsonb(NEW.remedy_kind)
       OR ((v_terms->'consentRequiredKinds') @> pg_catalog.to_jsonb(NEW.remedy_kind) AND NEW.consent_id IS NULL) THEN
      RAISE EXCEPTION 'a remedy decision must hang off a granted, audited command on a remediable case under approved policy and terms' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  ELSIF TG_RELID = 'vynvori_support.remedy_execution_states'::pg_catalog.regclass THEN
    SELECT * INTO v_decision FROM vynvori_support.remedy_decisions d WHERE d.remedy_decision_id = NEW.remedy_decision_id AND d.case_id = NEW.case_id;
    IF v_decision.remedy_decision_id IS NULL OR v_decision.audit_id IS DISTINCT FROM NEW.audit_id OR NEW.seq IS DISTINCT FROM 1 THEN
      RAISE EXCEPTION 'the first execution state must hang off its decision and share its audit row' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  ELSIF TG_RELID = 'vynvori_support.remedy_dry_runs'::pg_catalog.regclass THEN
    SELECT * INTO v_decision FROM vynvori_support.remedy_decisions d WHERE d.remedy_decision_id = NEW.remedy_decision_id AND d.case_id = NEW.case_id;
    IF v_decision.remedy_decision_id IS NULL OR v_case.case_id IS NULL OR v_case.storefront_id IS DISTINCT FROM v_decision.storefront_id
       OR v_audit.audit_id IS NULL OR v_audit.decision IS DISTINCT FROM 'allow' OR v_audit.permission IS DISTINCT FROM 'remedy:authorize' OR v_audit.grant_id IS DISTINCT FROM NEW.grant_id
       OR v_audit.resource_kind IS DISTINCT FROM 'case' OR v_audit.resource_id IS DISTINCT FROM NEW.case_id::text OR v_audit.storefront_id IS DISTINCT FROM v_decision.storefront_id
       OR v_audit.actor_profile_id IS NOT DISTINCT FROM v_case.owner_profile_id
       OR NEW.effect_hash IS DISTINCT FROM pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(NEW.intended_effect::text, 'UTF8')), 'hex') THEN
      RAISE EXCEPTION 'a remedy dry run must hang off its decision and a granted, audited command, and carry the hash of its effect' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  ELSE
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER remedy_terms_versions_write_guard BEFORE INSERT ON vynvori_support.remedy_terms_versions FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_remedy_write_guard();
CREATE TRIGGER remedy_terms_versions_immutable BEFORE UPDATE OR DELETE ON vynvori_support.remedy_terms_versions FOR EACH ROW EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER remedy_terms_versions_no_truncate BEFORE TRUNCATE ON vynvori_support.remedy_terms_versions FOR EACH STATEMENT EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER remedy_terms_approvals_write_guard BEFORE INSERT ON vynvori_support.remedy_terms_approvals FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_remedy_write_guard();
CREATE TRIGGER remedy_terms_approvals_zz_check BEFORE INSERT ON vynvori_support.remedy_terms_approvals FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_remedy_terms_approval_check();
CREATE TRIGGER remedy_terms_approvals_immutable BEFORE UPDATE OR DELETE ON vynvori_support.remedy_terms_approvals FOR EACH ROW EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER remedy_terms_approvals_no_truncate BEFORE TRUNCATE ON vynvori_support.remedy_terms_approvals FOR EACH STATEMENT EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER remedy_decisions_write_guard BEFORE INSERT ON vynvori_support.remedy_decisions FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_remedy_write_guard();
CREATE TRIGGER remedy_decisions_zz_check BEFORE INSERT ON vynvori_support.remedy_decisions FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_remedy_check();
CREATE TRIGGER remedy_decisions_immutable BEFORE UPDATE OR DELETE ON vynvori_support.remedy_decisions FOR EACH ROW EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER remedy_decisions_no_truncate BEFORE TRUNCATE ON vynvori_support.remedy_decisions FOR EACH STATEMENT EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER remedy_execution_states_write_guard BEFORE INSERT ON vynvori_support.remedy_execution_states FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_remedy_write_guard();
CREATE TRIGGER remedy_execution_states_zz_check BEFORE INSERT ON vynvori_support.remedy_execution_states FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_remedy_check();
CREATE TRIGGER remedy_execution_states_immutable BEFORE UPDATE OR DELETE ON vynvori_support.remedy_execution_states FOR EACH ROW EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER remedy_execution_states_no_truncate BEFORE TRUNCATE ON vynvori_support.remedy_execution_states FOR EACH STATEMENT EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER remedy_dry_runs_write_guard BEFORE INSERT ON vynvori_support.remedy_dry_runs FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_remedy_write_guard();
CREATE TRIGGER remedy_dry_runs_zz_check BEFORE INSERT ON vynvori_support.remedy_dry_runs FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_remedy_check();
CREATE TRIGGER remedy_dry_runs_immutable BEFORE UPDATE OR DELETE ON vynvori_support.remedy_dry_runs FOR EACH ROW EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER remedy_dry_runs_no_truncate BEFORE TRUNCATE ON vynvori_support.remedy_dry_runs FOR EACH STATEMENT EXECUTE FUNCTION vynvori_support.reject_mutation();

-- ENABLE ALWAYS: the guards also fire under session_replication_role = replica (a superuser setting that silences ordinary triggers).
ALTER TABLE vynvori_support.remedy_terms_versions ENABLE ALWAYS TRIGGER remedy_terms_versions_write_guard;
ALTER TABLE vynvori_support.remedy_terms_versions ENABLE ALWAYS TRIGGER remedy_terms_versions_immutable;
ALTER TABLE vynvori_support.remedy_terms_versions ENABLE ALWAYS TRIGGER remedy_terms_versions_no_truncate;
ALTER TABLE vynvori_support.remedy_terms_approvals ENABLE ALWAYS TRIGGER remedy_terms_approvals_write_guard;
ALTER TABLE vynvori_support.remedy_terms_approvals ENABLE ALWAYS TRIGGER remedy_terms_approvals_zz_check;
ALTER TABLE vynvori_support.remedy_terms_approvals ENABLE ALWAYS TRIGGER remedy_terms_approvals_immutable;
ALTER TABLE vynvori_support.remedy_terms_approvals ENABLE ALWAYS TRIGGER remedy_terms_approvals_no_truncate;
ALTER TABLE vynvori_support.remedy_decisions ENABLE ALWAYS TRIGGER remedy_decisions_write_guard;
ALTER TABLE vynvori_support.remedy_decisions ENABLE ALWAYS TRIGGER remedy_decisions_zz_check;
ALTER TABLE vynvori_support.remedy_decisions ENABLE ALWAYS TRIGGER remedy_decisions_immutable;
ALTER TABLE vynvori_support.remedy_decisions ENABLE ALWAYS TRIGGER remedy_decisions_no_truncate;
ALTER TABLE vynvori_support.remedy_execution_states ENABLE ALWAYS TRIGGER remedy_execution_states_write_guard;
ALTER TABLE vynvori_support.remedy_execution_states ENABLE ALWAYS TRIGGER remedy_execution_states_zz_check;
ALTER TABLE vynvori_support.remedy_execution_states ENABLE ALWAYS TRIGGER remedy_execution_states_immutable;
ALTER TABLE vynvori_support.remedy_execution_states ENABLE ALWAYS TRIGGER remedy_execution_states_no_truncate;
ALTER TABLE vynvori_support.remedy_dry_runs ENABLE ALWAYS TRIGGER remedy_dry_runs_write_guard;
ALTER TABLE vynvori_support.remedy_dry_runs ENABLE ALWAYS TRIGGER remedy_dry_runs_zz_check;
ALTER TABLE vynvori_support.remedy_dry_runs ENABLE ALWAYS TRIGGER remedy_dry_runs_immutable;
ALTER TABLE vynvori_support.remedy_dry_runs ENABLE ALWAYS TRIGGER remedy_dry_runs_no_truncate;

-- ---- operator functions (founder-executed; EXECUTE granted to nobody here) -------------------------------------------------------------
-- Idempotent on terms_version: the same arguments again return the same version and write nothing; different arguments for an existing
-- version raise unique_violation. The policy version must already exist (FK); that it is approved is checked at authorization time.
CREATE FUNCTION vynvori_support.support_remedy_terms_create(p_terms_version text, p_policy_version text, p_allowed_kinds text[], p_consent_required_kinds text[], p_terms_ref text, p_actor_ref text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_existing vynvori_support.remedy_terms_versions%ROWTYPE;
BEGIN
  IF p_terms_version IS NULL OR p_policy_version IS NULL OR p_allowed_kinds IS NULL OR p_consent_required_kinds IS NULL OR p_terms_ref IS NULL OR p_actor_ref IS NULL THEN
    RAISE EXCEPTION 'every argument is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO vynvori_support.remedy_terms_versions(terms_version, policy_version, allowed_kinds, consent_required_kinds, terms_ref, created_by)
    VALUES (p_terms_version, p_policy_version, p_allowed_kinds, p_consent_required_kinds, p_terms_ref, p_actor_ref)
    ON CONFLICT (terms_version) DO NOTHING;
  IF FOUND THEN RETURN p_terms_version; END IF;
  SELECT * INTO v_existing FROM vynvori_support.remedy_terms_versions t WHERE t.terms_version = p_terms_version;
  IF v_existing.policy_version IS DISTINCT FROM p_policy_version OR v_existing.allowed_kinds IS DISTINCT FROM p_allowed_kinds
     OR v_existing.consent_required_kinds IS DISTINCT FROM p_consent_required_kinds OR v_existing.terms_ref IS DISTINCT FROM p_terms_ref OR v_existing.created_by IS DISTINCT FROM p_actor_ref THEN
    RAISE EXCEPTION 'remedy terms version already exists with different content' USING ERRCODE = 'unique_violation';
  END IF;
  RETURN p_terms_version;
END
$fn$;

-- Records one approval or withdrawal and returns its sequence number; idempotent on approval_id. No lock is taken: the unique sequence
-- number and the chain check serialise concurrent decisions, and a loser fails loudly (unique_violation or check_violation) so the
-- operator retries; nothing is silently reordered. Run in autocommit.
CREATE FUNCTION vynvori_support.support_remedy_terms_decide(p_approval_id uuid, p_terms_version text, p_action text, p_actor_ref text, p_reason_code text)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_existing vynvori_support.remedy_terms_approvals%ROWTYPE;
  v_seq bigint;
BEGIN
  IF p_approval_id IS NULL OR p_terms_version IS NULL OR p_action IS NULL OR p_actor_ref IS NULL OR p_reason_code IS NULL OR p_action NOT IN ('approve','withdraw') THEN
    RAISE EXCEPTION 'every argument is required and the action is approve or withdraw' USING ERRCODE = 'invalid_parameter_value';
  END IF;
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

-- ---- authorize -------------------------------------------------------------------------------------------------------------------------
-- Shared contract with the SA3 and SA7 staff commands: (1) staff_authorize with the case owner read from the case row; a denial of any
-- cause answers DENIED (remedy:authorize needs a fresh step-up; the owner of the case is never an allowed actor); (2) the case is locked
-- FOR UPDATE and must belong to the named storefront, else NOT_FOUND; (3) a repeated (scope, key) returns the recorded decision (replay)
-- or IDEMPOTENCY_CONFLICT when the payload, the case or the granted staff differ (a decision id already used under another key is also a
-- conflict); (4) only a bundle_partial, persistence_failure, quality_issue or route_revoked case (NOT_REMEDIABLE_CASE: provider_unknown
-- cases resolve through reconciliation, quarantine_review cases through SA9); (5) a closed case answers CASE_CLOSED; (6) compare-and-swap
-- on the revision (STALE_REVISION; the command appends no case event, so the revision does not move); (7) the case must be in
-- remedy_pending; (8) the original package must be the case's own (PACKAGE_MISMATCH); (9) at most one remedy per case (REMEDY_EXISTS);
-- (10) a support policy version AND remedy terms of that policy must be approved and in force, else TERMS_NOT_APPROVED (today always);
-- (11) the kind must be one the terms allow (KIND_NOT_ALLOWED) and consent must be present where the terms require it (CONSENT_REQUIRED).
CREATE FUNCTION vynvori_support.support_remedy_authorize(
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
BEGIN
  v_ok := CASE p_remedy_kind
    WHEN 'credit_adjustment' THEN p_credit_units >= 1 AND p_order_line_id IS NULL AND p_refund_minor_units IS NULL AND p_refund_currency IS NULL AND p_replacement_source_version_id IS NULL AND p_replacement_source_sha256 IS NULL
    WHEN 'monetary_refund' THEN p_credit_units IS NULL AND p_order_line_id ~ '^[A-Za-z0-9._:/-]{1,128}$' AND p_refund_minor_units >= 1 AND p_refund_currency ~ '^[A-Z]{3}$' AND p_replacement_source_version_id IS NULL AND p_replacement_source_sha256 IS NULL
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

  INSERT INTO vynvori_support.remedy_decisions(remedy_decision_id, case_id, storefront_id, remedy_kind, original_package_id, original_final_version_id, notice_plan_id, consent_id,
      credit_units, order_line_id, refund_minor_units, refund_currency, replacement_source_version_id, replacement_source_sha256, idempotency_scope, idempotency_key, command_hash,
      expected_revision, policy_version, terms_version, grant_id, audit_id)
    VALUES (p_remedy_decision_id, p_case_id, p_storefront, p_remedy_kind, p_original_package_id, p_original_final_version_id, p_notice_plan_id, p_consent_id,
      p_credit_units, p_order_line_id, p_refund_minor_units, p_refund_currency, p_replacement_source_version_id, p_replacement_source_sha256, p_idempotency_scope, p_idempotency_key, v_hash,
      p_expected_revision, v_policy->'policy'->>'policyVersion', v_terms->>'termsVersion', v_gate.g_grant_id, v_gate.g_audit_id);
  INSERT INTO vynvori_support.remedy_execution_states(state_id, case_id, remedy_decision_id, seq, status, audit_id)
    VALUES (pg_catalog.gen_random_uuid(), p_case_id, p_remedy_decision_id, 1, 'authorized', v_gate.g_audit_id);
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'remedyDecisionId', p_remedy_decision_id, 'remedyKind', p_remedy_kind, 'status', 'authorized', 'replayed', false);
END
$fn$;

-- ---- dry run ---------------------------------------------------------------------------------------------------------------------------
-- Records the effect a live executor WOULD have for an authorized decision. The effect is computed HERE from the decision row only: the
-- caller names the decision, never an effect. The three kinds are all blocked today; the effect names the blocker so a reader sees why.
-- It writes one remedy_dry_runs row and no other row anywhere: no ledger entry, no entitlement, no Medusa call, no case event. A repeated
-- command key returns the recorded dry run (replay) or IDEMPOTENCY_CONFLICT for another decision. Needs remedy:authorize and a fresh
-- step-up (the permission is a step-up permission); the case owner is never an allowed actor.
CREATE FUNCTION vynvori_support.support_remedy_dry_run(p_actor uuid, p_case_id uuid, p_storefront text, p_remedy_decision_id uuid, p_command_key text, p_step_up_at timestamptz, p_step_up_max_age_seconds integer, p_correlation text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_owner uuid;
  v_gate record;
  v_case vynvori_support.support_cases%ROWTYPE;
  v_decision vynvori_support.remedy_decisions%ROWTYPE;
  v_prior vynvori_support.remedy_dry_runs%ROWTYPE;
  v_effect jsonb;
  v_dry uuid := pg_catalog.gen_random_uuid();
BEGIN
  IF p_actor IS NULL OR p_case_id IS NULL OR p_storefront IS NULL OR p_remedy_decision_id IS NULL OR p_command_key IS NULL
     OR p_storefront !~ '^[a-z][a-z0-9-]{1,30}$' OR p_command_key !~ '^[A-Za-z0-9._:-]{1,128}$' OR (p_correlation IS NOT NULL AND p_correlation !~ '^[A-Za-z0-9._:-]{1,128}$')
     OR (p_step_up_max_age_seconds IS NOT NULL AND p_step_up_max_age_seconds < 1) THEN
    RAISE EXCEPTION 'malformed remedy dry run' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT c.owner_profile_id INTO v_owner FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id AND c.storefront_id = p_storefront;
  SELECT a.r_allowed AS g_allowed, a.r_audit_id AS g_audit_id, a.r_grant_id AS g_grant_id INTO v_gate
    FROM vynvori_support.staff_authorize(p_actor, 'remedy:authorize', p_storefront, 'case', p_case_id::text, v_owner, p_step_up_at, p_step_up_max_age_seconds, p_correlation) a;
  IF NOT v_gate.g_allowed THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'DENIED'); END IF;
  SELECT * INTO v_case FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id AND c.storefront_id = p_storefront FOR UPDATE;
  IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_FOUND'); END IF;
  SELECT * INTO v_prior FROM vynvori_support.remedy_dry_runs r WHERE r.case_id = p_case_id AND r.command_key = p_command_key;
  IF FOUND THEN
    IF v_prior.remedy_decision_id <> p_remedy_decision_id OR v_prior.grant_id <> v_gate.g_grant_id THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'IDEMPOTENCY_CONFLICT'); END IF;
    RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'remedyDecisionId', v_prior.remedy_decision_id, 'dryRunId', v_prior.dry_run_id,
      'intendedEffect', v_prior.intended_effect::text, 'replayed', true);
  END IF;
  SELECT * INTO v_decision FROM vynvori_support.remedy_decisions d WHERE d.remedy_decision_id = p_remedy_decision_id AND d.case_id = p_case_id;
  IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'REMEDY_NOT_FOUND'); END IF;
  v_effect := CASE v_decision.remedy_kind
    WHEN 'credit_adjustment' THEN pg_catalog.jsonb_build_object('dryRun', true, 'remedyKind', 'credit_adjustment', 'wouldAdjustCreditUnits', v_decision.credit_units,
      'blockedBy', pg_catalog.jsonb_build_array('ledger_grant_source_remedy_adjustment_not_registered'))
    WHEN 'monetary_refund' THEN pg_catalog.jsonb_build_object('dryRun', true, 'remedyKind', 'monetary_refund', 'wouldRefundMinorUnits', v_decision.refund_minor_units,
      'currency', v_decision.refund_currency, 'blockedBy', pg_catalog.jsonb_build_array('medusa_refund_adapter_not_available'))
    ELSE pg_catalog.jsonb_build_object('dryRun', true, 'remedyKind', 'replacement_service', 'blockedBy', pg_catalog.jsonb_build_array('replacement_entitlement_owner_unassigned'))
  END;
  v_effect := v_effect || pg_catalog.jsonb_build_object('changesLedger', false, 'changesEntitlement', false, 'changesMedusa', false, 'originalPackageRemainsClosed', true);
  INSERT INTO vynvori_support.remedy_dry_runs(dry_run_id, case_id, remedy_decision_id, intended_effect, effect_hash, grant_id, audit_id, command_key)
    VALUES (v_dry, p_case_id, p_remedy_decision_id, v_effect, pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_effect::text, 'UTF8')), 'hex'), v_gate.g_grant_id, v_gate.g_audit_id, p_command_key);
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'remedyDecisionId', p_remedy_decision_id, 'dryRunId', v_dry, 'intendedEffect', v_effect::text, 'replayed', false);
END
$fn$;

-- ---- reads -----------------------------------------------------------------------------------------------------------------------------
-- Staff read of one case's remedy: the decision (kind, parameters, versions, status), its dry runs and whether terms are in force now.
-- Needs case:read_evidence and is audited like the SA3 evidence read. Never a staff id, grant id, audit id, idempotency key or hash.
CREATE FUNCTION vynvori_support.support_remedy_staff_get(p_actor uuid, p_case_id uuid, p_storefront text, p_correlation text)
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
    INTO v_runs FROM vynvori_support.remedy_dry_runs r WHERE r.case_id = p_case_id;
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

-- Owner-scoped (a foreign, absent or staff-only case is the same NOT_FOUND). Returns the case id, its coarse state and, when a remedy was
-- authorized, ONLY its kind: nothing else. The TypeScript layer turns this into CustomerRemedyStatusV1 (the contract's own strict schema
-- is the last gate). No notice has been sent by anything in this journal, so the notice status is fixed there.
CREATE FUNCTION vynvori_support.support_remedy_customer_get(p_owner uuid, p_case_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_case vynvori_support.support_cases%ROWTYPE;
  v_kind text;
BEGIN
  IF p_owner IS NULL OR p_case_id IS NULL THEN
    RAISE EXCEPTION 'malformed remedy read' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO v_case FROM vynvori_support.support_cases c
    WHERE c.case_id = p_case_id AND c.owner_profile_id = p_owner AND vynvori_support.support_case_kind_is_customer_visible(c.kind);
  IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_FOUND'); END IF;
  SELECT d.remedy_kind INTO v_kind FROM vynvori_support.remedy_decisions d WHERE d.case_id = p_case_id;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', v_case.case_id, 'caseState', v_case.state, 'remedyKind', v_kind);
END
$fn$;

-- ---- privileges ------------------------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION vynvori_support.support_remedy_write_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_remedy_terms_approval_check() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_remedy_check() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_remedy_terms_in_force(timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_remedy_terms_create(text,text,text[],text[],text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_remedy_terms_decide(uuid,text,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_remedy_authorize(uuid,uuid,text,uuid,text,text,text,integer,text,text,text,text,integer,text,bigint,text,text,text,timestamptz,integer,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_remedy_dry_run(uuid,uuid,text,uuid,text,timestamptz,integer,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_remedy_staff_get(uuid,uuid,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_remedy_customer_get(uuid,uuid) FROM PUBLIC;
