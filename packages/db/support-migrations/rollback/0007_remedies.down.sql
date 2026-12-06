-- ROLLBACK for 0007_remedies.sql (ADR-0027, M8a SA8). NOT executed by any runner; an operator runs it by hand on a
-- disposable database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It refuses while 0007 is not journaled, while a later support migration is journaled (roll those back first, in reverse order: 0008 is
-- applied after 0007 in this journal, so 0008's rollback comes first), and while ANY row exists in remedy_terms_versions,
-- remedy_terms_approvals, remedy_decisions, remedy_execution_states or remedy_dry_runs. Those tables are append-only and each row records
-- an approved term, a human authorization of a remedy or a dry run, so removing real records means RESTORE FROM BACKUP, never running
-- this script. It drops the five tables (their triggers go with them), the ten functions this migration created and its three trigger
-- functions, RESTORES the 0003 body of support_case_transition (the provider_unknown kind rule goes away), then removes the 0007 journal row so
-- up -> down -> up passes the drift check. It leaves 0001 to 0006 and every other applied support migration untouched, and it never
-- touches the ledger journal. No GRANT, no CASCADE, no removal of any record.
-- One DO block: a failed guard can never be followed by a surviving DROP even under plain `psql -f` without ON_ERROR_STOP.
-- After a rollout re-own of the remedy functions or of support_case_transition, re-own them back to the migration owner (or run this as
-- their owner) first.
DO $rollback$
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'run this rollback at READ COMMITTED: a snapshot taken before the table lock could miss a late row';
  END IF;
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 8); -- same lock as the runner: never races an apply
  IF pg_catalog.to_regnamespace('vynvori_support_migrations') IS NULL OR NOT EXISTS (SELECT 1 FROM vynvori_support_migrations.applied WHERE file = '0007_remedies.sql') THEN
    RAISE EXCEPTION '0007_remedies is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_support_migrations.applied WHERE file > '0007_remedies.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later support migration is applied; roll it back first';
  END IF;
  IF pg_catalog.to_regclass('vynvori_support.remedy_terms_versions') IS NULL OR pg_catalog.to_regclass('vynvori_support.remedy_terms_approvals') IS NULL
     OR pg_catalog.to_regclass('vynvori_support.remedy_decisions') IS NULL OR pg_catalog.to_regclass('vynvori_support.remedy_execution_states') IS NULL
     OR pg_catalog.to_regclass('vynvori_support.remedy_dry_runs') IS NULL THEN
    RAISE EXCEPTION 'schema drift: 0007 is journaled but a remedy table is missing';
  END IF;
  -- Block writers BEFORE the emptiness check: otherwise a row committed after the check but before the DROP would be destroyed silently.
  LOCK TABLE vynvori_support.remedy_dry_runs, vynvori_support.remedy_execution_states, vynvori_support.remedy_decisions, vynvori_support.remedy_terms_approvals,
    vynvori_support.remedy_terms_versions IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_support.remedy_terms_versions) OR EXISTS (SELECT 1 FROM vynvori_support.remedy_terms_approvals)
     OR EXISTS (SELECT 1 FROM vynvori_support.remedy_decisions) OR EXISTS (SELECT 1 FROM vynvori_support.remedy_execution_states)
     OR EXISTS (SELECT 1 FROM vynvori_support.remedy_dry_runs) THEN
    RAISE EXCEPTION 'refusing rollback: remedy records exist; they are restored from backup, never deleted';
  END IF;
  DROP FUNCTION vynvori_support.support_remedy_authorize(uuid,uuid,text,uuid,text,text,text,integer,text,text,text,text,integer,text,bigint,text,text,text,timestamptz,integer,text);
  DROP FUNCTION vynvori_support.support_remedy_dry_run(uuid,uuid,text,uuid,text,timestamptz,integer,text);
  DROP FUNCTION vynvori_support.support_remedy_staff_get(uuid,uuid,text,text);
  DROP FUNCTION vynvori_support.support_remedy_customer_get(uuid,uuid);
  DROP FUNCTION vynvori_support.support_remedy_terms_create(text,text,text[],text[],text,text);
  DROP FUNCTION vynvori_support.support_remedy_terms_decide(uuid,text,text,text,text);
  DROP TABLE vynvori_support.remedy_dry_runs;
  DROP TABLE vynvori_support.remedy_execution_states;
  DROP TABLE vynvori_support.remedy_decisions;
  DROP TABLE vynvori_support.remedy_terms_approvals;
  DROP TABLE vynvori_support.remedy_terms_versions;
  DROP FUNCTION vynvori_support.support_remedy_terms_in_force(timestamptz);
  DROP FUNCTION vynvori_support.support_remedy_check();
  DROP FUNCTION vynvori_support.support_remedy_terms_approval_check();
  DROP FUNCTION vynvori_support.support_remedy_write_guard();
  -- Restore the 0003 body of the transition command (same signature; owner and privileges are unchanged by CREATE OR REPLACE).
  EXECUTE $restore$CREATE OR REPLACE FUNCTION vynvori_support.support_case_transition(p_actor uuid, p_case_id uuid, p_storefront text, p_to_state text, p_expected_revision integer, p_reason_code text, p_command_key text, p_correlation text)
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
  IF NOT vynvori_support.support_case_transition_allowed(v_case.state, p_to_state) THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'ILLEGAL_TRANSITION'); END IF;
  SELECT * INTO v_applied FROM vynvori_support.support_case_apply_event(p_case_id, 'state_changed', p_to_state, 'staff', v_gate.g_grant_id::text, p_reason_code, p_command_key, v_hash, v_gate.g_audit_id, false, NULL);
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'state', p_to_state, 'revision', v_applied.a_revision, 'replayed', false);
END
$fn$;$restore$;
  DELETE FROM vynvori_support_migrations.applied WHERE file = '0007_remedies.sql';
END
$rollback$;
