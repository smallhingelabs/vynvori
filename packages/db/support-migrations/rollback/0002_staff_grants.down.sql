-- ROLLBACK for 0002_staff_grants.sql (ADR-0027, M8a SA2). NOT executed by any runner; an operator runs it by hand on a
-- disposable database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It refuses while 0002 is not journaled, while a later support migration is journaled (roll those back first, in reverse order),
-- and while ANY row exists in staff_grants, staff_grant_events or staff_audit. Those tables are append-only, so removing real
-- grant or audit data means RESTORE FROM BACKUP, never running this script. It drops the three tables (their triggers go with
-- them) and the eleven functions this migration created, then removes the 0002 journal row so up -> down -> up passes the drift
-- check. 0002 owns vynvori_support.reject_mutation(): a later migration that reuses it must be rolled back first. No GRANT, no
-- CASCADE, no DELETE of staff rows. One DO block: a failed guard can never be followed by a surviving DROP even under plain
-- `psql -f` without ON_ERROR_STOP. After a rollout re-own of the three definer functions, re-own them back to the migration
-- owner (or run this as their owner) first.
DO $rollback$
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'run this rollback at READ COMMITTED: a snapshot taken before the table locks could miss a late row';
  END IF;
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 8); -- same lock as the runner: never races an apply
  IF pg_catalog.to_regnamespace('vynvori_support_migrations') IS NULL OR NOT EXISTS (SELECT 1 FROM vynvori_support_migrations.applied WHERE file = '0002_staff_grants.sql') THEN
    RAISE EXCEPTION '0002_staff_grants is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_support_migrations.applied WHERE file > '0002_staff_grants.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later support migration is applied; roll it back first';
  END IF;
  IF pg_catalog.to_regclass('vynvori_support.staff_grants') IS NULL OR pg_catalog.to_regclass('vynvori_support.staff_grant_events') IS NULL OR pg_catalog.to_regclass('vynvori_support.staff_audit') IS NULL THEN
    RAISE EXCEPTION 'schema drift: 0002 is journaled but a table is missing';
  END IF;
  -- Block writers BEFORE the emptiness check: otherwise a row committed after the check but before the DROP would be destroyed silently.
  LOCK TABLE vynvori_support.staff_grants, vynvori_support.staff_grant_events, vynvori_support.staff_audit IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_support.staff_grants) OR EXISTS (SELECT 1 FROM vynvori_support.staff_grant_events) OR EXISTS (SELECT 1 FROM vynvori_support.staff_audit) THEN
    RAISE EXCEPTION 'refusing rollback: rows exist in the staff tables; grants and audit are restored from backup, never deleted';
  END IF;
  DROP TABLE vynvori_support.staff_audit;
  DROP TABLE vynvori_support.staff_grant_events;
  DROP TABLE vynvori_support.staff_grants;
  DROP FUNCTION vynvori_support.staff_authorize(uuid,text,text,text,text,uuid,timestamptz,integer,text);
  DROP FUNCTION vynvori_support.staff_grant_revoke(uuid,text,text);
  DROP FUNCTION vynvori_support.staff_grant_issue(uuid,uuid,text,text[],text[],text,boolean,timestamptz,timestamptz,text);
  DROP FUNCTION vynvori_support.staff_grant_events_check();
  DROP FUNCTION vynvori_support.staff_write_guard();
  DROP FUNCTION vynvori_support.reject_mutation();
  DROP FUNCTION vynvori_support.staff_storefronts_valid(text[]);
  DROP FUNCTION vynvori_support.staff_text_array_is_set(text[]);
  DROP FUNCTION vynvori_support.staff_step_up_permissions();
  DROP FUNCTION vynvori_support.staff_role_ceiling(text);
  DROP FUNCTION vynvori_support.staff_permission_catalogue();
  DELETE FROM vynvori_support_migrations.applied WHERE file = '0002_staff_grants.sql';
END
$rollback$;
