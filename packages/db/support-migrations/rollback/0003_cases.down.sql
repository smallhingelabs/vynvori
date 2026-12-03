-- ROLLBACK for 0003_cases.sql (ADR-0027, M8a SA3). NOT executed by any runner; an operator runs it by hand on a
-- disposable database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It refuses while 0003 is not journaled, while a later support migration is journaled (roll those back first, in reverse order),
-- and while ANY row exists in support_cases, case_events, case_evidence, case_assignments or case_intake_keys. Those tables are
-- append-only, so removing real case data means RESTORE FROM BACKUP, never running this script. It drops the five tables (their
-- triggers go with them) and the 27 functions this migration created, then removes the 0003 journal row so up -> down -> up passes
-- the drift check. It leaves 0002 (staff tables, reject_mutation and the staff functions) untouched. No GRANT, no CASCADE, no
-- removal of case rows. One DO block: a failed guard can never be followed by a surviving DROP even under plain `psql -f` without
-- ON_ERROR_STOP. After a rollout re-own of the case functions, re-own them back to the migration owner (or run this as their owner) first.
DO $rollback$
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'run this rollback at READ COMMITTED: a snapshot taken before the table locks could miss a late row';
  END IF;
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 8); -- same lock as the runner: never races an apply
  IF pg_catalog.to_regnamespace('vynvori_support_migrations') IS NULL OR NOT EXISTS (SELECT 1 FROM vynvori_support_migrations.applied WHERE file = '0003_cases.sql') THEN
    RAISE EXCEPTION '0003_cases is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_support_migrations.applied WHERE file > '0003_cases.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later support migration is applied; roll it back first';
  END IF;
  IF pg_catalog.to_regclass('vynvori_support.support_cases') IS NULL OR pg_catalog.to_regclass('vynvori_support.case_events') IS NULL OR pg_catalog.to_regclass('vynvori_support.case_evidence') IS NULL
     OR pg_catalog.to_regclass('vynvori_support.case_assignments') IS NULL OR pg_catalog.to_regclass('vynvori_support.case_intake_keys') IS NULL THEN
    RAISE EXCEPTION 'schema drift: 0003 is journaled but a table is missing';
  END IF;
  -- Block writers BEFORE the emptiness check: otherwise a row committed after the check but before the DROP would be destroyed silently.
  LOCK TABLE vynvori_support.support_cases, vynvori_support.case_events, vynvori_support.case_evidence, vynvori_support.case_assignments, vynvori_support.case_intake_keys IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_support.support_cases) OR EXISTS (SELECT 1 FROM vynvori_support.case_events) OR EXISTS (SELECT 1 FROM vynvori_support.case_evidence)
     OR EXISTS (SELECT 1 FROM vynvori_support.case_assignments) OR EXISTS (SELECT 1 FROM vynvori_support.case_intake_keys) THEN
    RAISE EXCEPTION 'refusing rollback: rows exist in the case tables; case data is restored from backup, never deleted';
  END IF;
  DROP TABLE vynvori_support.case_assignments;
  DROP TABLE vynvori_support.case_evidence;
  DROP TABLE vynvori_support.case_intake_keys;
  DROP TABLE vynvori_support.case_events;
  DROP TABLE vynvori_support.support_cases;
  DROP FUNCTION vynvori_support.support_case_invariant_violations();
  DROP FUNCTION vynvori_support.support_case_customer_list(uuid,text,uuid,integer);
  DROP FUNCTION vynvori_support.support_case_customer_get(uuid,uuid);
  DROP FUNCTION vynvori_support.support_case_staff_list(uuid,text,text,uuid,text,uuid,integer,text);
  DROP FUNCTION vynvori_support.support_case_staff_get(uuid,uuid,text,boolean,text);
  DROP FUNCTION vynvori_support.support_case_add_evidence_staff(uuid,uuid,text,text,text,text,text,text,integer,text);
  DROP FUNCTION vynvori_support.support_case_assign(uuid,uuid,text,uuid,integer,text,text);
  DROP FUNCTION vynvori_support.support_case_transition(uuid,uuid,text,text,integer,text,text,text);
  DROP FUNCTION vynvori_support.support_case_add_evidence_customer(uuid,uuid,text,text,text,text,text,integer,integer);
  DROP FUNCTION vynvori_support.support_case_open_system(uuid,text,text,text,text,text,text,text,text);
  DROP FUNCTION vynvori_support.support_case_open_customer(uuid,text,text,text,text,text,text);
  DROP FUNCTION vynvori_support.support_case_apply_event(uuid,text,text,text,text,text,text,text,uuid,boolean,uuid);
  DROP FUNCTION vynvori_support.support_case_staff_gate(uuid,text,text,text,uuid,text,text);
  DROP FUNCTION vynvori_support.support_case_child_check();
  DROP FUNCTION vynvori_support.support_case_event_check();
  DROP FUNCTION vynvori_support.support_case_update_guard();
  DROP FUNCTION vynvori_support.support_case_write_guard();
  DROP FUNCTION vynvori_support.support_ts(timestamptz);
  DROP FUNCTION vynvori_support.support_case_command_hash(text);
  DROP FUNCTION vynvori_support.support_case_kind_is_customer_visible(text);
  DROP FUNCTION vynvori_support.support_case_kind_source_ok(text,text);
  DROP FUNCTION vynvori_support.support_case_transition_permission(text);
  DROP FUNCTION vynvori_support.support_case_transition_allowed(text,text);
  DROP FUNCTION vynvori_support.support_case_source_kinds();
  DROP FUNCTION vynvori_support.support_case_terminal_states();
  DROP FUNCTION vynvori_support.support_case_states();
  DROP FUNCTION vynvori_support.support_case_kinds();
  DELETE FROM vynvori_support_migrations.applied WHERE file = '0003_cases.sql';
END
$rollback$;
