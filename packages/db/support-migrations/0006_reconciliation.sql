-- 0006_reconciliation (ADR-0027 D5 and D6, M8a SA7). The support side of hold reconciliation: the human proposal, the second approver's
-- decision, the escalation record, and the staff and customer read paths. Additive: creates three tables and seven functions in
-- vynvori_support (schema from 0001; staff tables from 0002; cases from 0003), plus two shared trigger functions. It alters no existing
-- object. No GRANT, no role, no owner change, no row inserted; the only REVOKEs are function-level FROM PUBLIC. Journal number 0006 as
-- the M8a plan section 6 names it (0007 belongs to SA8; the runner requires strictly increasing numbers, not contiguous ones).
--
-- WHAT IT DOES. A held reservation (reconciliation_hold) or an unknown promo claim is resolved by a human, and ONLY by one of the two
-- authoritative outcomes of doc 22: reconciled_delivered (the hold settles at its frozen charge) or reconciled_uncharged_failure (the
-- whole hold is released). The work is two commands on one provider_unknown case that is in the reconciling state:
--   propose  staff A (reconciliation:resolve, step-up) records WHAT is proposed: subject, outcome, the provider-evidence reference the
--            server-side ProviderOutcomeEvidencePort returned. Nothing moves; no ledger function is called.
--   approve  staff B, a DIFFERENT person, re-presents the evidence the port returns NOW. If it still equals the proposal's reference,
--            this ONE statement authorizes B, calls ONE narrow definer function of the ledger journal (D5), closes the case and writes the
--            decision record. The caller names the proposal; it never names an outcome, an amount, a state or a time.
-- Two approvers are ALWAYS required: the plan's Q4 default ("two approvers until a value says otherwise") with no relaxation wired,
-- because the only relaxation (policy two_person_threshold_units) needs the ledger hold size, which this journal cannot read. A
-- relaxation is a later additive change with a founder value. The decision row's second approver is therefore never NULL here.
--
-- ATTESTED COMMAND ACROSS JOURNALS (D5). approve calls vynvori_ledger.ledger_command_resolve_hold (reservation) or
-- ledger_command_record_promo_decision (promo claim), whose EXECUTE the founder-run rollout grants to the ONE support-definer role. The
-- user id passed is the case owner read from the case row, the operation id passed is the case's own subject_ref, the staff reference
-- is the approver's grant id, and the decision id is derived from (case, proposal): the caller supplies none of them. The ledger
-- re-validates owner, state and operation id under its own locks. A ledger refusal (not held, wrong operation, evidence invalid,
-- decision already used) is a RESULT, never an exception, and nothing of ours is written for it; a ledger answer that is not one of
-- the known codes raises and rolls the statement back, ledger included (one transaction).
-- HONEST LIMIT (as ADR-0021 SA6 addendum): provider evidence is read by TypeScript through the port, so this journal records the
-- reference and its kind and cannot re-verify it. It proves who decided (two granted, distinct, step-up-fresh staff), on which case,
-- for which subject and outcome, and that the evidence reference did not change between proposal and approval.
--
-- PRIVILEGE MODEL B (SA2/SA3/SA9 pattern). Each table accepts a write only while current_user owns the matching command function
-- (compared by name), so a role holding plain INSERT, pg_write_all_data or superuser is rejected once the functions are re-owned to the
-- dedicated NOLOGIN owner. The case event is appended through SA3's support_case_apply_event. UPDATE, DELETE and TRUNCATE are rejected
-- for everyone. All guards are ENABLE ALWAYS.
--
-- No numeric business value is stored or defaulted here. The step-up maximum age is founder value 7, passed per call; unset denies.
-- No timer, no sweeper, no provider call, no automatic release or settle: a hold with no approved proposal stays held forever.

CREATE TABLE vynvori_support.reconciliation_proposals(
  proposal_id uuid PRIMARY KEY,
  case_id uuid NOT NULL REFERENCES vynvori_support.support_cases(case_id) ON DELETE RESTRICT,
  storefront_id text NOT NULL CONSTRAINT reconciliation_proposals_storefront_shape CHECK (storefront_id ~ '^[a-z][a-z0-9-]{1,30}$'),
  subject_kind text NOT NULL CONSTRAINT reconciliation_proposals_subject_kind CHECK (subject_kind IN ('reservation', 'promo_claim')),
  subject_id uuid NOT NULL,
  outcome text NOT NULL CONSTRAINT reconciliation_proposals_outcome CHECK (outcome IN ('reconciled_delivered', 'reconciled_uncharged_failure')),
  evidence_kind text NOT NULL CONSTRAINT reconciliation_proposals_evidence_kind CHECK (evidence_kind IN ('persisted_delivered', 'verified_zero_charge_failure')),
  evidence_ref text NOT NULL CONSTRAINT reconciliation_proposals_evidence_ref CHECK (pg_catalog.length(evidence_ref) BETWEEN 1 AND 512),
  operation_id text NOT NULL CONSTRAINT reconciliation_proposals_operation_shape CHECK (operation_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  grant_id uuid NOT NULL REFERENCES vynvori_support.staff_grants(grant_id) ON DELETE RESTRICT,
  audit_id uuid NOT NULL REFERENCES vynvori_support.staff_audit(audit_id) ON DELETE RESTRICT,
  command_key text NOT NULL CONSTRAINT reconciliation_proposals_key_shape CHECK (command_key ~ '^[A-Za-z0-9._:-]{1,128}$'),
  command_hash text NOT NULL CONSTRAINT reconciliation_proposals_hash_shape CHECK (command_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT reconciliation_proposals_outcome_evidence CHECK ((outcome = 'reconciled_delivered') = (evidence_kind = 'persisted_delivered')),
  CONSTRAINT reconciliation_proposals_key_once UNIQUE (case_id, command_key),
  CONSTRAINT reconciliation_proposals_audit_once UNIQUE (audit_id),
  CONSTRAINT reconciliation_proposals_case_once UNIQUE (proposal_id, case_id)
);
CREATE INDEX reconciliation_proposals_case ON vynvori_support.reconciliation_proposals(case_id, created_at);

CREATE TABLE vynvori_support.reconciliation_decisions(
  decision_id uuid PRIMARY KEY,
  case_id uuid NOT NULL REFERENCES vynvori_support.support_cases(case_id) ON DELETE RESTRICT,
  proposal_id uuid NOT NULL,
  event_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  storefront_id text NOT NULL CONSTRAINT reconciliation_decisions_storefront_shape CHECK (storefront_id ~ '^[a-z][a-z0-9-]{1,30}$'),
  subject_kind text NOT NULL CONSTRAINT reconciliation_decisions_subject_kind CHECK (subject_kind IN ('reservation', 'promo_claim')),
  subject_id uuid NOT NULL,
  outcome text NOT NULL CONSTRAINT reconciliation_decisions_outcome CHECK (outcome IN ('reconciled_delivered', 'reconciled_uncharged_failure')),
  evidence_kind text NOT NULL CONSTRAINT reconciliation_decisions_evidence_kind CHECK (evidence_kind IN ('persisted_delivered', 'verified_zero_charge_failure')),
  evidence_ref text NOT NULL CONSTRAINT reconciliation_decisions_evidence_ref CHECK (pg_catalog.length(evidence_ref) BETWEEN 1 AND 512),
  operation_id text NOT NULL CONSTRAINT reconciliation_decisions_operation_shape CHECK (operation_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  proposer_grant_id uuid NOT NULL REFERENCES vynvori_support.staff_grants(grant_id) ON DELETE RESTRICT,
  approver_grant_id uuid NOT NULL REFERENCES vynvori_support.staff_grants(grant_id) ON DELETE RESTRICT,
  audit_id uuid NOT NULL REFERENCES vynvori_support.staff_audit(audit_id) ON DELETE RESTRICT,
  ledger_command_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT reconciliation_decisions_outcome_evidence CHECK ((outcome = 'reconciled_delivered') = (evidence_kind = 'persisted_delivered')),
  CONSTRAINT reconciliation_decisions_distinct_approvers CHECK (proposer_grant_id <> approver_grant_id),
  CONSTRAINT reconciliation_decisions_case_once UNIQUE (case_id),
  CONSTRAINT reconciliation_decisions_proposal_once UNIQUE (proposal_id),
  CONSTRAINT reconciliation_decisions_event_once UNIQUE (event_id),
  CONSTRAINT reconciliation_decisions_audit_once UNIQUE (audit_id),
  CONSTRAINT reconciliation_decisions_subject_once UNIQUE (subject_kind, subject_id),
  CONSTRAINT reconciliation_decisions_proposal_fk FOREIGN KEY (proposal_id, case_id) REFERENCES vynvori_support.reconciliation_proposals(proposal_id, case_id) ON DELETE RESTRICT,
  CONSTRAINT reconciliation_decisions_event_fk FOREIGN KEY (event_id, case_id) REFERENCES vynvori_support.case_events(event_id, case_id) ON DELETE RESTRICT
);

CREATE TABLE vynvori_support.reconciliation_escalations(
  escalation_id uuid PRIMARY KEY,
  case_id uuid NOT NULL REFERENCES vynvori_support.support_cases(case_id) ON DELETE RESTRICT,
  storefront_id text NOT NULL CONSTRAINT reconciliation_escalations_storefront_shape CHECK (storefront_id ~ '^[a-z][a-z0-9-]{1,30}$'),
  reason_code text NOT NULL CONSTRAINT reconciliation_escalations_reason_shape CHECK (reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  grant_id uuid NOT NULL REFERENCES vynvori_support.staff_grants(grant_id) ON DELETE RESTRICT,
  audit_id uuid NOT NULL REFERENCES vynvori_support.staff_audit(audit_id) ON DELETE RESTRICT,
  command_key text NOT NULL CONSTRAINT reconciliation_escalations_key_shape CHECK (command_key ~ '^[A-Za-z0-9._:-]{1,128}$'),
  command_hash text NOT NULL CONSTRAINT reconciliation_escalations_hash_shape CHECK (command_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT reconciliation_escalations_case_once UNIQUE (case_id),
  CONSTRAINT reconciliation_escalations_audit_once UNIQUE (audit_id)
);

-- INSERT only while current_user owns the matching command function. One guard for the three tables; it refuses any other context.
CREATE FUNCTION vynvori_support.support_reconciliation_write_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_signature text;
BEGIN
  IF TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF TG_RELID = 'vynvori_support.reconciliation_proposals'::pg_catalog.regclass THEN
    v_signature := 'vynvori_support.support_reconciliation_propose(uuid,uuid,text,text,uuid,text,text,text,integer,text,timestamptz,integer,text)';
  ELSIF TG_RELID = 'vynvori_support.reconciliation_decisions'::pg_catalog.regclass THEN
    v_signature := 'vynvori_support.support_reconciliation_approve(uuid,uuid,text,uuid,text,text,text,integer,text,timestamptz,integer,text)';
  ELSIF TG_RELID = 'vynvori_support.reconciliation_escalations'::pg_catalog.regclass THEN
    v_signature := 'vynvori_support.support_reconciliation_escalate(uuid,uuid,text,text,integer,text,text)';
  ELSE
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF current_user IS DISTINCT FROM pg_catalog.pg_get_userbyid((SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure(v_signature))) THEN
    RAISE EXCEPTION 'reconciliation records are written only by their command functions' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;

-- Every row must agree with the case, the grant and the audit row it hangs off. IS DISTINCT FROM throughout: a NULL on either side fails.
CREATE FUNCTION vynvori_support.support_reconciliation_check() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_case vynvori_support.support_cases%ROWTYPE;
  v_audit vynvori_support.staff_audit%ROWTYPE;
  v_proposal vynvori_support.reconciliation_proposals%ROWTYPE;
  v_event vynvori_support.case_events%ROWTYPE;
  v_proposer_profile uuid;
BEGIN
  IF TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT * INTO v_case FROM vynvori_support.support_cases c WHERE c.case_id = NEW.case_id;
  SELECT * INTO v_audit FROM vynvori_support.staff_audit a WHERE a.audit_id = NEW.audit_id;
  IF TG_RELID = 'vynvori_support.reconciliation_proposals'::pg_catalog.regclass THEN
    IF v_case.case_id IS NULL OR v_case.kind IS DISTINCT FROM 'provider_unknown' OR v_case.storefront_id IS DISTINCT FROM NEW.storefront_id OR v_case.subject_ref IS DISTINCT FROM NEW.operation_id
       OR v_audit.audit_id IS NULL OR v_audit.decision IS DISTINCT FROM 'allow' OR v_audit.permission IS DISTINCT FROM 'reconciliation:resolve' OR v_audit.grant_id IS DISTINCT FROM NEW.grant_id
       OR v_audit.resource_kind IS DISTINCT FROM 'case' OR v_audit.resource_id IS DISTINCT FROM NEW.case_id::text OR v_audit.storefront_id IS DISTINCT FROM NEW.storefront_id
       OR v_audit.actor_profile_id IS NOT DISTINCT FROM v_case.owner_profile_id THEN
      RAISE EXCEPTION 'a reconciliation proposal must hang off a granted, audited command on its own provider_unknown case' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  ELSIF TG_RELID = 'vynvori_support.reconciliation_escalations'::pg_catalog.regclass THEN
    IF v_case.case_id IS NULL OR v_case.kind IS DISTINCT FROM 'provider_unknown' OR v_case.storefront_id IS DISTINCT FROM NEW.storefront_id
       OR v_audit.audit_id IS NULL OR v_audit.decision IS DISTINCT FROM 'allow' OR v_audit.permission IS DISTINCT FROM 'case:escalate' OR v_audit.grant_id IS DISTINCT FROM NEW.grant_id
       OR v_audit.resource_kind IS DISTINCT FROM 'case' OR v_audit.resource_id IS DISTINCT FROM NEW.case_id::text OR v_audit.storefront_id IS DISTINCT FROM NEW.storefront_id
       OR v_audit.actor_profile_id IS NOT DISTINCT FROM v_case.owner_profile_id THEN
      RAISE EXCEPTION 'a reconciliation escalation must hang off a granted, audited command on its own provider_unknown case' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  ELSIF TG_RELID = 'vynvori_support.reconciliation_decisions'::pg_catalog.regclass THEN
    SELECT * INTO v_proposal FROM vynvori_support.reconciliation_proposals p WHERE p.proposal_id = NEW.proposal_id AND p.case_id = NEW.case_id;
    SELECT * INTO v_event FROM vynvori_support.case_events e WHERE e.event_id = NEW.event_id AND e.case_id = NEW.case_id;
    SELECT g.profile_id INTO v_proposer_profile FROM vynvori_support.staff_grants g WHERE g.grant_id = v_proposal.grant_id;
    IF v_case.case_id IS NULL OR v_case.kind IS DISTINCT FROM 'provider_unknown' OR v_case.storefront_id IS DISTINCT FROM NEW.storefront_id
       OR v_case.owner_profile_id IS DISTINCT FROM NEW.user_id OR v_case.subject_ref IS DISTINCT FROM NEW.operation_id
       OR v_proposal.proposal_id IS NULL OR v_proposal.subject_kind IS DISTINCT FROM NEW.subject_kind OR v_proposal.subject_id IS DISTINCT FROM NEW.subject_id
       OR v_proposal.outcome IS DISTINCT FROM NEW.outcome OR v_proposal.evidence_kind IS DISTINCT FROM NEW.evidence_kind OR v_proposal.evidence_ref IS DISTINCT FROM NEW.evidence_ref
       OR v_proposal.operation_id IS DISTINCT FROM NEW.operation_id OR v_proposal.grant_id IS DISTINCT FROM NEW.proposer_grant_id
       OR v_audit.audit_id IS NULL OR v_audit.decision IS DISTINCT FROM 'allow' OR v_audit.permission IS DISTINCT FROM 'reconciliation:resolve' OR v_audit.grant_id IS DISTINCT FROM NEW.approver_grant_id
       OR v_audit.resource_kind IS DISTINCT FROM 'case' OR v_audit.resource_id IS DISTINCT FROM NEW.case_id::text OR v_audit.storefront_id IS DISTINCT FROM NEW.storefront_id
       OR v_audit.actor_profile_id IS NOT DISTINCT FROM v_case.owner_profile_id
       OR v_audit.actor_profile_id IS NOT DISTINCT FROM v_proposer_profile
       OR v_event.event_id IS NULL OR v_event.event_kind IS DISTINCT FROM 'state_changed' OR v_event.actor_kind IS DISTINCT FROM 'staff' OR v_event.audit_id IS DISTINCT FROM NEW.audit_id
       OR v_event.actor_ref IS DISTINCT FROM NEW.approver_grant_id::text
       OR v_event.to_state IS DISTINCT FROM (CASE NEW.outcome WHEN 'reconciled_delivered' THEN 'resolved_upheld' ELSE 'resolved_not_upheld' END) THEN
      RAISE EXCEPTION 'a reconciliation decision must hang off its proposal, a different approver and the staff event that closed its case' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  ELSE
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER reconciliation_proposals_write_guard BEFORE INSERT ON vynvori_support.reconciliation_proposals FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_reconciliation_write_guard();
CREATE TRIGGER reconciliation_proposals_zz_check BEFORE INSERT ON vynvori_support.reconciliation_proposals FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_reconciliation_check();
CREATE TRIGGER reconciliation_proposals_immutable BEFORE UPDATE OR DELETE ON vynvori_support.reconciliation_proposals FOR EACH ROW EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER reconciliation_proposals_no_truncate BEFORE TRUNCATE ON vynvori_support.reconciliation_proposals FOR EACH STATEMENT EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER reconciliation_decisions_write_guard BEFORE INSERT ON vynvori_support.reconciliation_decisions FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_reconciliation_write_guard();
CREATE TRIGGER reconciliation_decisions_zz_check BEFORE INSERT ON vynvori_support.reconciliation_decisions FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_reconciliation_check();
CREATE TRIGGER reconciliation_decisions_immutable BEFORE UPDATE OR DELETE ON vynvori_support.reconciliation_decisions FOR EACH ROW EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER reconciliation_decisions_no_truncate BEFORE TRUNCATE ON vynvori_support.reconciliation_decisions FOR EACH STATEMENT EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER reconciliation_escalations_write_guard BEFORE INSERT ON vynvori_support.reconciliation_escalations FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_reconciliation_write_guard();
CREATE TRIGGER reconciliation_escalations_zz_check BEFORE INSERT ON vynvori_support.reconciliation_escalations FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_reconciliation_check();
CREATE TRIGGER reconciliation_escalations_immutable BEFORE UPDATE OR DELETE ON vynvori_support.reconciliation_escalations FOR EACH ROW EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER reconciliation_escalations_no_truncate BEFORE TRUNCATE ON vynvori_support.reconciliation_escalations FOR EACH STATEMENT EXECUTE FUNCTION vynvori_support.reject_mutation();
ALTER TABLE vynvori_support.reconciliation_proposals ENABLE ALWAYS TRIGGER reconciliation_proposals_write_guard;
ALTER TABLE vynvori_support.reconciliation_proposals ENABLE ALWAYS TRIGGER reconciliation_proposals_zz_check;
ALTER TABLE vynvori_support.reconciliation_proposals ENABLE ALWAYS TRIGGER reconciliation_proposals_immutable;
ALTER TABLE vynvori_support.reconciliation_proposals ENABLE ALWAYS TRIGGER reconciliation_proposals_no_truncate;
ALTER TABLE vynvori_support.reconciliation_decisions ENABLE ALWAYS TRIGGER reconciliation_decisions_write_guard;
ALTER TABLE vynvori_support.reconciliation_decisions ENABLE ALWAYS TRIGGER reconciliation_decisions_zz_check;
ALTER TABLE vynvori_support.reconciliation_decisions ENABLE ALWAYS TRIGGER reconciliation_decisions_immutable;
ALTER TABLE vynvori_support.reconciliation_decisions ENABLE ALWAYS TRIGGER reconciliation_decisions_no_truncate;
ALTER TABLE vynvori_support.reconciliation_escalations ENABLE ALWAYS TRIGGER reconciliation_escalations_write_guard;
ALTER TABLE vynvori_support.reconciliation_escalations ENABLE ALWAYS TRIGGER reconciliation_escalations_zz_check;
ALTER TABLE vynvori_support.reconciliation_escalations ENABLE ALWAYS TRIGGER reconciliation_escalations_immutable;
ALTER TABLE vynvori_support.reconciliation_escalations ENABLE ALWAYS TRIGGER reconciliation_escalations_no_truncate;

-- ---- propose ---------------------------------------------------------------------------------------------------------------------
-- Shared contract with the SA3 staff commands: (1) staff_authorize with the case owner read from the case row (an absent or other-brand
-- case is ownerless for the call, so nothing is revealed); a denial of any cause answers DENIED; (2) the case is locked FOR UPDATE and
-- must belong to the named storefront, else NOT_FOUND; (3) a repeated command key returns the recorded proposal (replay) or
-- IDEMPOTENCY_CONFLICT; (4) only a provider_unknown case (NOT_RECONCILIATION_CASE); (5) a closed case answers CASE_CLOSED; (6)
-- compare-and-swap on the revision (STALE_REVISION); (7) the case must already be in reconciling (NOT_RECONCILING: a case is routed
-- there first through SA3's transition command, which needs case:decide). A missing evidence reference is EVIDENCE_REQUIRED: the hold
-- stays where it is (the audit row survives). The operation id must be the case's own (OPERATION_MISMATCH).
CREATE FUNCTION vynvori_support.support_reconciliation_propose(
  p_actor uuid, p_case_id uuid, p_storefront text, p_subject_kind text, p_subject_id uuid, p_outcome text, p_operation_id text, p_evidence_ref text,
  p_expected_revision integer, p_command_key text, p_step_up_at timestamptz, p_step_up_max_age_seconds integer, p_correlation text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_owner uuid;
  v_gate record;
  v_case vynvori_support.support_cases%ROWTYPE;
  v_prior vynvori_support.reconciliation_proposals%ROWTYPE;
  v_hash text;
  v_proposal uuid := pg_catalog.gen_random_uuid();
  v_kind text;
BEGIN
  IF p_actor IS NULL OR p_case_id IS NULL OR p_storefront IS NULL OR p_subject_kind IS NULL OR p_subject_id IS NULL OR p_outcome IS NULL OR p_operation_id IS NULL
     OR p_expected_revision IS NULL OR p_command_key IS NULL
     OR p_storefront !~ '^[a-z][a-z0-9-]{1,30}$' OR p_subject_kind NOT IN ('reservation', 'promo_claim') OR p_outcome NOT IN ('reconciled_delivered', 'reconciled_uncharged_failure')
     OR p_operation_id !~ '^[A-Za-z0-9._:-]{1,128}$' OR (p_evidence_ref IS NOT NULL AND pg_catalog.length(p_evidence_ref) NOT BETWEEN 1 AND 512)
     OR p_expected_revision < 1 OR p_command_key !~ '^[A-Za-z0-9._:-]{1,128}$' OR (p_correlation IS NOT NULL AND p_correlation !~ '^[A-Za-z0-9._:-]{1,128}$')
     OR (p_step_up_max_age_seconds IS NOT NULL AND p_step_up_max_age_seconds < 1) THEN
    RAISE EXCEPTION 'malformed reconciliation proposal' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_kind := CASE p_outcome WHEN 'reconciled_delivered' THEN 'persisted_delivered' ELSE 'verified_zero_charge_failure' END;

  SELECT c.owner_profile_id INTO v_owner FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id AND c.storefront_id = p_storefront;
  SELECT a.r_allowed AS g_allowed, a.r_audit_id AS g_audit_id, a.r_grant_id AS g_grant_id INTO v_gate
    FROM vynvori_support.staff_authorize(p_actor, 'reconciliation:resolve', p_storefront, 'case', p_case_id::text, v_owner, p_step_up_at, p_step_up_max_age_seconds, p_correlation) a;
  IF NOT v_gate.g_allowed THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'DENIED'); END IF;

  SELECT * INTO v_case FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id AND c.storefront_id = p_storefront FOR UPDATE;
  IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_FOUND'); END IF;
  -- The hash covers WHAT is proposed, not the evidence presented now (as approve): a retry of a recorded proposal answers from the record even
  -- when the port is unavailable or its reference moved on (security review L4).
  v_hash := vynvori_support.support_case_command_hash('reconcile-propose|' || p_subject_kind || '|' || p_subject_id::text || '|' || p_outcome || '|' || p_operation_id || '|'
                                                     || p_expected_revision::text);
  SELECT * INTO v_prior FROM vynvori_support.reconciliation_proposals p WHERE p.case_id = p_case_id AND p.command_key = p_command_key;
  IF FOUND THEN
    IF v_prior.command_hash <> v_hash OR v_prior.grant_id <> v_gate.g_grant_id THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'IDEMPOTENCY_CONFLICT'); END IF;
    RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'proposalId', v_prior.proposal_id, 'outcome', v_prior.outcome, 'replayed', true);
  END IF;
  IF v_case.kind <> 'provider_unknown' THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_RECONCILIATION_CASE'); END IF;
  IF v_case.state = ANY (vynvori_support.support_case_terminal_states()) THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'CASE_CLOSED'); END IF;
  IF v_case.revision <> p_expected_revision THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'STALE_REVISION', 'currentRevision', v_case.revision); END IF;
  IF v_case.state <> 'reconciling' THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_RECONCILING'); END IF;
  IF v_case.subject_ref <> p_operation_id THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'OPERATION_MISMATCH'); END IF;
  IF p_evidence_ref IS NULL THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'EVIDENCE_REQUIRED'); END IF;

  INSERT INTO vynvori_support.reconciliation_proposals(proposal_id, case_id, storefront_id, subject_kind, subject_id, outcome, evidence_kind, evidence_ref, operation_id, grant_id, audit_id, command_key, command_hash)
    VALUES (v_proposal, p_case_id, p_storefront, p_subject_kind, p_subject_id, p_outcome, v_kind, p_evidence_ref, p_operation_id, v_gate.g_grant_id, v_gate.g_audit_id, p_command_key, v_hash);
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'proposalId', v_proposal, 'outcome', p_outcome, 'replayed', false);
END
$fn$;

-- ---- approve ---------------------------------------------------------------------------------------------------------------------
-- The command hash covers the proposal, the operation and the revision, NOT the evidence presented now: evidence is checked against the proposal
-- AFTER the replay lookup, so a retry of a finished approval answers from the record even when the port is unavailable at retry time.
-- Same contract as propose for (1) to (6). Then: the proposal is named by the caller and must belong to this case (PROPOSAL_NOT_FOUND);
-- the approver must be a different PERSON from the proposer (SAME_APPROVER: compared by profile, so a second grant of the same person
-- does not count); the evidence kind and reference presented now must equal the proposal's (EVIDENCE_REQUIRED when absent,
-- EVIDENCE_CHANGED when different); the ledger journal must be at 0012 or later (UNAVAILABLE). Then ONE ledger call, the case event, the decision row.
-- Ledger idempotency key and decision id are derived here from (case, command key) and (case, proposal), so a refused attempt repeated
-- under the same key converges on the ledger's recorded answer instead of conflicting with a fresh random id.
CREATE FUNCTION vynvori_support.support_reconciliation_approve(
  p_actor uuid, p_case_id uuid, p_storefront text, p_proposal_id uuid, p_operation_id text, p_evidence_kind text, p_evidence_ref text, p_expected_revision integer, p_command_key text,
  p_step_up_at timestamptz, p_step_up_max_age_seconds integer, p_correlation text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_owner uuid;
  v_gate record;
  v_case vynvori_support.support_cases%ROWTYPE;
  v_event vynvori_support.case_events%ROWTYPE;
  v_prior vynvori_support.reconciliation_decisions%ROWTYPE;
  v_proposal vynvori_support.reconciliation_proposals%ROWTYPE;
  v_proposer_profile uuid;
  v_hash text;
  v_to text;
  v_decision uuid;
  v_ledger_key text;
  v_ledger record;
  v_code text := NULL;
  v_delivered boolean;
  v_applied record;
BEGIN
  IF p_actor IS NULL OR p_case_id IS NULL OR p_storefront IS NULL OR p_proposal_id IS NULL OR p_operation_id IS NULL OR p_expected_revision IS NULL OR p_command_key IS NULL
     OR p_storefront !~ '^[a-z][a-z0-9-]{1,30}$' OR p_operation_id !~ '^[A-Za-z0-9._:-]{1,128}$' OR (p_evidence_ref IS NOT NULL AND pg_catalog.length(p_evidence_ref) NOT BETWEEN 1 AND 512)
     OR (p_evidence_kind IS NOT NULL AND p_evidence_kind NOT IN ('persisted_delivered', 'verified_zero_charge_failure'))
     OR p_expected_revision < 1 OR p_command_key !~ '^[A-Za-z0-9._:-]{1,128}$' OR (p_correlation IS NOT NULL AND p_correlation !~ '^[A-Za-z0-9._:-]{1,128}$')
     OR (p_step_up_max_age_seconds IS NOT NULL AND p_step_up_max_age_seconds < 1) THEN
    RAISE EXCEPTION 'malformed reconciliation approval' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- The ledger journal must be at 0012 or later; without it nothing is authorized and nothing is written.
  IF pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_resolve_hold(uuid,text,uuid,text,uuid,text,text,text,boolean,boolean)') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_record_promo_decision(uuid,text,uuid,text,uuid,text,text,text,boolean,boolean)') IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'UNAVAILABLE');
  END IF;

  SELECT c.owner_profile_id INTO v_owner FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id AND c.storefront_id = p_storefront;
  SELECT a.r_allowed AS g_allowed, a.r_audit_id AS g_audit_id, a.r_grant_id AS g_grant_id INTO v_gate
    FROM vynvori_support.staff_authorize(p_actor, 'reconciliation:resolve', p_storefront, 'case', p_case_id::text, v_owner, p_step_up_at, p_step_up_max_age_seconds, p_correlation) a;
  IF NOT v_gate.g_allowed THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'DENIED'); END IF;

  SELECT * INTO v_case FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id AND c.storefront_id = p_storefront FOR UPDATE;
  IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_FOUND'); END IF;
  v_hash := vynvori_support.support_case_command_hash('reconcile-approve|' || p_proposal_id::text || '|' || p_operation_id || '|' || p_expected_revision::text);
  SELECT * INTO v_event FROM vynvori_support.case_events e WHERE e.case_id = p_case_id AND e.actor_kind = 'staff' AND e.command_key = p_command_key;
  IF FOUND THEN
    SELECT * INTO v_prior FROM vynvori_support.reconciliation_decisions d WHERE d.event_id = v_event.event_id;
    IF v_event.command_hash <> v_hash OR v_event.actor_ref <> v_gate.g_grant_id::text OR v_prior.decision_id IS NULL THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'IDEMPOTENCY_CONFLICT');
    END IF;
    RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'state', v_event.to_state, 'revision', v_event.seq,
      'decisionId', v_prior.decision_id, 'outcome', v_prior.outcome, 'replayed', true);
  END IF;
  IF v_case.kind <> 'provider_unknown' THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_RECONCILIATION_CASE'); END IF;
  IF v_case.state = ANY (vynvori_support.support_case_terminal_states()) THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'CASE_CLOSED'); END IF;
  IF v_case.revision <> p_expected_revision THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'STALE_REVISION', 'currentRevision', v_case.revision); END IF;
  IF v_case.state <> 'reconciling' THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_RECONCILING'); END IF;
  SELECT * INTO v_proposal FROM vynvori_support.reconciliation_proposals p WHERE p.proposal_id = p_proposal_id AND p.case_id = p_case_id;
  IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'PROPOSAL_NOT_FOUND'); END IF;
  SELECT g.profile_id INTO v_proposer_profile FROM vynvori_support.staff_grants g WHERE g.grant_id = v_proposal.grant_id;
  IF v_proposer_profile IS NOT DISTINCT FROM p_actor THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'SAME_APPROVER'); END IF;
  -- Two live humans decide: the proposer must STILL hold an unrevoked, in-window grant of this permission in this storefront, otherwise a
  -- proposal outlives the authority of the person who made it and the decision would rest on one person (security review L1).
  IF NOT EXISTS (SELECT 1 FROM vynvori_support.staff_grants sg
                  WHERE sg.profile_id = v_proposer_profile AND 'reconciliation:resolve' = ANY (sg.permissions) AND p_storefront = ANY (sg.storefront_scope)
                    AND sg.valid_from <= pg_catalog.clock_timestamp() AND pg_catalog.clock_timestamp() < sg.valid_until
                    AND NOT EXISTS (SELECT 1 FROM vynvori_support.staff_grant_events e WHERE e.grant_id = sg.grant_id AND e.event_kind = 'revoked')) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'PROPOSER_NOT_ACTIVE');
  END IF;
  IF v_case.subject_ref <> p_operation_id THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'OPERATION_MISMATCH'); END IF;
  IF p_evidence_ref IS NULL OR p_evidence_kind IS NULL THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'EVIDENCE_REQUIRED'); END IF;
  IF p_evidence_ref <> v_proposal.evidence_ref OR p_evidence_kind <> v_proposal.evidence_kind THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'EVIDENCE_CHANGED'); END IF;

  v_to := CASE v_proposal.outcome WHEN 'reconciled_delivered' THEN 'resolved_upheld' ELSE 'resolved_not_upheld' END;
  v_delivered := v_proposal.outcome = 'reconciled_delivered';
  v_decision := pg_catalog.md5('sa7-decision|' || p_case_id::text || '|' || p_proposal_id::text)::uuid;
  v_ledger_key := 'sa7:' || pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_case_id::text || '|' || p_command_key, 'UTF8')), 'hex');
  BEGIN
    IF v_proposal.subject_kind = 'reservation' THEN
      SELECT * INTO v_ledger FROM vynvori_ledger.ledger_command_resolve_hold(v_case.owner_profile_id, v_ledger_key, v_proposal.subject_id, v_proposal.outcome, v_decision,
        v_gate.g_grant_id::text, v_case.subject_ref, v_proposal.evidence_ref, v_delivered, v_delivered);
    ELSE
      SELECT * INTO v_ledger FROM vynvori_ledger.ledger_command_record_promo_decision(v_case.owner_profile_id, v_ledger_key, v_proposal.subject_id, v_proposal.outcome, v_decision,
        v_gate.g_grant_id::text, v_case.subject_ref, v_proposal.evidence_ref, v_delivered, v_delivered);
    END IF;
  EXCEPTION
    WHEN SQLSTATE 'VY001' THEN v_code := 'SUBJECT_NOT_FOUND';
    WHEN SQLSTATE 'VY002' THEN v_code := 'LEDGER_IDEMPOTENCY_CONFLICT';
    WHEN SQLSTATE 'VY003' THEN v_code := 'INVALID_TRANSITION';
    WHEN SQLSTATE 'VY005' THEN v_code := 'EVIDENCE_INVALID';
    WHEN SQLSTATE 'VY006' THEN v_code := 'DUPLICATE_CAUSE';
  END;
  IF v_code IS NOT NULL THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', v_code); END IF;
  IF v_ledger.out_outcome IS DISTINCT FROM 'applied' THEN
    -- a recorded refusal (replayed or fresh): relay the ledger's own code and write nothing here
    IF v_ledger.out_rejection_code IN ('EVIDENCE_INVALID', 'INVALID_TRANSITION') THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', v_ledger.out_rejection_code); END IF;
    RAISE EXCEPTION 'unexpected ledger answer' USING ERRCODE = 'internal_error';
  END IF;
  IF v_ledger.out_replayed THEN RAISE EXCEPTION 'a fresh approval cannot be a ledger replay' USING ERRCODE = 'internal_error'; END IF;

  SELECT * INTO v_applied FROM vynvori_support.support_case_apply_event(p_case_id, 'state_changed', v_to, 'staff', v_gate.g_grant_id::text, 'reconciled', p_command_key, v_hash, v_gate.g_audit_id, false, NULL);
  INSERT INTO vynvori_support.reconciliation_decisions(decision_id, case_id, proposal_id, event_id, user_id, storefront_id, subject_kind, subject_id, outcome, evidence_kind, evidence_ref,
      operation_id, proposer_grant_id, approver_grant_id, audit_id, ledger_command_id)
    VALUES (v_decision, p_case_id, p_proposal_id, v_applied.a_event_id, v_case.owner_profile_id, p_storefront, v_proposal.subject_kind, v_proposal.subject_id, v_proposal.outcome,
      v_proposal.evidence_kind, v_proposal.evidence_ref, v_case.subject_ref, v_proposal.grant_id, v_gate.g_grant_id, v_gate.g_audit_id, v_ledger.out_command_id);
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'state', v_to, 'revision', v_applied.a_revision,
    'decisionId', v_decision, 'outcome', v_proposal.outcome, 'replayed', false);
END
$fn$;

-- ---- escalate --------------------------------------------------------------------------------------------------------------------
-- Records that a human decided this hold cannot be resolved from authoritative evidence and an operator must look. It moves NO case state
-- (the case stays where it is), touches no hold and calls nothing: the hold stays held. At most one escalation per case; a second
-- request under another key answers ALREADY_ESCALATED with the existing id. A notice to a named operator is the D9 outbox's job (a later
-- step; no template key exists for it here).
CREATE FUNCTION vynvori_support.support_reconciliation_escalate(
  p_actor uuid, p_case_id uuid, p_storefront text, p_reason_code text, p_expected_revision integer, p_command_key text, p_correlation text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_gate record;
  v_case vynvori_support.support_cases%ROWTYPE;
  v_prior vynvori_support.reconciliation_escalations%ROWTYPE;
  v_hash text;
  v_escalation uuid := pg_catalog.gen_random_uuid();
BEGIN
  IF p_actor IS NULL OR p_case_id IS NULL OR p_storefront IS NULL OR p_reason_code IS NULL OR p_expected_revision IS NULL OR p_command_key IS NULL
     OR p_storefront !~ '^[a-z][a-z0-9-]{1,30}$' OR p_reason_code !~ '^[a-z][a-z0-9_]{0,63}$' OR p_expected_revision < 1 OR p_command_key !~ '^[A-Za-z0-9._:-]{1,128}$'
     OR (p_correlation IS NOT NULL AND p_correlation !~ '^[A-Za-z0-9._:-]{1,128}$') THEN
    RAISE EXCEPTION 'malformed reconciliation escalation' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO v_gate FROM vynvori_support.support_case_staff_gate(p_actor, 'case:escalate', 'case', p_case_id::text, p_case_id, p_storefront, p_correlation);
  IF NOT v_gate.g_allowed THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'DENIED'); END IF;
  SELECT * INTO v_case FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id AND c.storefront_id = p_storefront FOR UPDATE;
  IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_FOUND'); END IF;
  v_hash := vynvori_support.support_case_command_hash('reconcile-escalate|' || p_reason_code || '|' || p_expected_revision::text);
  SELECT * INTO v_prior FROM vynvori_support.reconciliation_escalations x WHERE x.case_id = p_case_id;
  IF FOUND THEN
    IF v_prior.command_key = p_command_key AND v_prior.command_hash = v_hash AND v_prior.grant_id = v_gate.g_grant_id THEN
      RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'escalationId', v_prior.escalation_id, 'replayed', true);
    END IF;
    IF v_prior.command_key = p_command_key THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'IDEMPOTENCY_CONFLICT'); END IF;
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'ALREADY_ESCALATED', 'escalationId', v_prior.escalation_id);
  END IF;
  IF v_case.kind <> 'provider_unknown' THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_RECONCILIATION_CASE'); END IF;
  IF v_case.state = ANY (vynvori_support.support_case_terminal_states()) THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'CASE_CLOSED'); END IF;
  IF v_case.revision <> p_expected_revision THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'STALE_REVISION', 'currentRevision', v_case.revision); END IF;
  INSERT INTO vynvori_support.reconciliation_escalations(escalation_id, case_id, storefront_id, reason_code, grant_id, audit_id, command_key, command_hash)
    VALUES (v_escalation, p_case_id, p_storefront, p_reason_code, v_gate.g_grant_id, v_gate.g_audit_id, p_command_key, v_hash);
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'escalationId', v_escalation, 'replayed', false);
END
$fn$;

-- ---- staff read model --------------------------------------------------------------------------------------------------------------
-- One authorized read, three views. 'overview' (no case): the open provider_unknown cases of this storefront (operation ids only, capped),
-- so the TypeScript layer can intersect them with the ledger finders. 'case': this case's proposals, decision and escalation. 'cost':
-- only the case's operation id and owner, so the TypeScript layer can read vendor cost over its OWN dedicated connection; this journal
-- never touches vendor_cost_evidence. Permissions: case:read_evidence for overview and case, billing:view_vendor_cost for vendor_cost
-- (a separate permission and a separate grant; support holds the first, finance_analyst and administrator the second). The case owner is
-- the resource owner, so a staff member can read nothing about a case on their own wallet. Every call is audited, allowed or not.
CREATE FUNCTION vynvori_support.support_reconciliation_staff_read(p_actor uuid, p_case_id uuid, p_storefront text, p_view text, p_correlation text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_gate record;
  v_case vynvori_support.support_cases%ROWTYPE;
  v_ops jsonb;
  v_truncated boolean;
BEGIN
  IF p_actor IS NULL OR p_storefront IS NULL OR p_view IS NULL OR p_storefront !~ '^[a-z][a-z0-9-]{1,30}$' OR p_view NOT IN ('overview', 'case', 'cost')
     OR ((p_view = 'overview') <> (p_case_id IS NULL)) OR (p_correlation IS NOT NULL AND p_correlation !~ '^[A-Za-z0-9._:-]{1,128}$') THEN
    RAISE EXCEPTION 'malformed reconciliation read' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_view = 'overview' THEN
    SELECT a.r_allowed AS g_allowed INTO v_gate FROM vynvori_support.staff_authorize(p_actor, 'case:read_evidence', p_storefront, 'reconciliation', 'overview', NULL, NULL, NULL, p_correlation) a;
    IF NOT v_gate.g_allowed THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'DENIED'); END IF;
    -- The staff member's own cases are excluded (nothing about one's own wallet), and the cap is reported (501st row) instead of silent.
    SELECT COALESCE(pg_catalog.jsonb_agg(x.op ORDER BY x.created_at, x.case_id) FILTER (WHERE x.rn <= 500), '[]'::jsonb), COALESCE(pg_catalog.bool_or(x.rn > 500), false) INTO v_ops, v_truncated FROM (
      SELECT c.subject_ref AS op, c.created_at, c.case_id, pg_catalog.row_number() OVER (ORDER BY c.created_at, c.case_id) AS rn FROM vynvori_support.support_cases c
       WHERE c.storefront_id = p_storefront AND c.kind = 'provider_unknown' AND NOT (c.state = ANY (vynvori_support.support_case_terminal_states()))
         AND c.owner_profile_id IS DISTINCT FROM p_actor
       ORDER BY c.created_at, c.case_id LIMIT 501) x;
    RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'operationIds', v_ops, 'truncated', v_truncated);
  END IF;
  SELECT * INTO v_gate FROM vynvori_support.support_case_staff_gate(p_actor, CASE p_view WHEN 'case' THEN 'case:read_evidence' ELSE 'billing:view_vendor_cost' END, 'case', p_case_id::text, p_case_id, p_storefront, p_correlation);
  IF NOT v_gate.g_allowed THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'DENIED'); END IF;
  SELECT * INTO v_case FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id AND c.storefront_id = p_storefront AND c.kind = 'provider_unknown';
  IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_FOUND'); END IF;
  IF p_view = 'cost' THEN
    RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', v_case.case_id, 'operationId', v_case.subject_ref, 'ownerProfileId', v_case.owner_profile_id);
  END IF;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', v_case.case_id, 'state', v_case.state, 'revision', v_case.revision, 'operationId', v_case.subject_ref,
    'ownerProfileId', v_case.owner_profile_id,
    'proposals', (SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('proposalId', p.proposal_id, 'subjectKind', p.subject_kind, 'subjectId', p.subject_id, 'outcome', p.outcome,
        'evidenceKind', p.evidence_kind, 'evidenceRef', p.evidence_ref, 'proposerGrantId', p.grant_id, 'createdAt', vynvori_support.support_ts(p.created_at)) ORDER BY p.created_at, p.proposal_id), '[]'::jsonb)
      FROM vynvori_support.reconciliation_proposals p WHERE p.case_id = v_case.case_id),
    'decision', (SELECT pg_catalog.jsonb_build_object('decisionId', d.decision_id, 'proposalId', d.proposal_id, 'outcome', d.outcome, 'subjectKind', d.subject_kind, 'subjectId', d.subject_id,
        'evidenceKind', d.evidence_kind, 'evidenceRef', d.evidence_ref, 'proposerGrantId', d.proposer_grant_id, 'approverGrantId', d.approver_grant_id, 'createdAt', vynvori_support.support_ts(d.created_at))
      FROM vynvori_support.reconciliation_decisions d WHERE d.case_id = v_case.case_id),
    'escalation', (SELECT pg_catalog.jsonb_build_object('escalationId', x.escalation_id, 'reasonCode', x.reason_code, 'grantId', x.grant_id, 'createdAt', vynvori_support.support_ts(x.created_at))
      FROM vynvori_support.reconciliation_escalations x WHERE x.case_id = v_case.case_id));
END
$fn$;

-- ---- customer read ----------------------------------------------------------------------------------------------------------------
-- Owner-scoped, provider_unknown cases only. Returns the case id, its coarse state and the operation id, nothing else: no proposal, no
-- evidence, no staff, no grant. The TypeScript layer joins the owner's OWN ledger reservation to show held, settled and released amounts.
CREATE FUNCTION vynvori_support.support_reconciliation_customer_get(p_owner uuid, p_case_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_case vynvori_support.support_cases%ROWTYPE;
BEGIN
  IF p_owner IS NULL OR p_case_id IS NULL THEN RAISE EXCEPTION 'malformed reconciliation query' USING ERRCODE = 'invalid_parameter_value'; END IF;
  SELECT * INTO v_case FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id AND c.owner_profile_id = p_owner AND c.kind = 'provider_unknown';
  IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_FOUND'); END IF;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', v_case.case_id, 'state', v_case.state, 'operationId', v_case.subject_ref);
END
$fn$;

-- EXECUTE on the commands is granted by the founder-run rollout to the ONE runtime role (SA13 proposal); this migration grants nothing.
REVOKE ALL ON FUNCTION vynvori_support.support_reconciliation_write_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_reconciliation_check() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_reconciliation_propose(uuid,uuid,text,text,uuid,text,text,text,integer,text,timestamptz,integer,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_reconciliation_approve(uuid,uuid,text,uuid,text,text,text,integer,text,timestamptz,integer,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_reconciliation_escalate(uuid,uuid,text,text,integer,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_reconciliation_staff_read(uuid,uuid,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_reconciliation_customer_get(uuid,uuid) FROM PUBLIC;
