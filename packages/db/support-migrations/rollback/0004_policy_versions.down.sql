-- ROLLBACK for 0004_policy_versions.sql (ADR-0027, M8a SA4). NOT executed by any runner; an operator runs it by hand on a
-- disposable database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It refuses while 0004 is not journaled, while a later support migration is journaled (roll those back first, in reverse order),
-- and while ANY row exists in support_policy_versions or policy_approvals. Those tables are append-only, so removing a real policy
-- version or approval means RESTORE FROM BACKUP, never running this script. It drops the two tables (their triggers go with them) and
-- the seven functions this migration created, then removes the 0004 journal row so up -> down -> up passes the drift check. It leaves
-- 0001 to 0003 untouched (support_cases was never altered by 0004). No GRANT, no CASCADE, no removal of policy rows. One DO block: a
-- failed guard can never be followed by a surviving DROP even under plain `psql -f` without ON_ERROR_STOP. After a rollout re-own of
-- the policy functions, re-own them back to the migration owner (or run this as their owner) first.
DO $rollback$
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'run this rollback at READ COMMITTED: a snapshot taken before the table locks could miss a late row';
  END IF;
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 8); -- same lock as the runner: never races an apply
  IF pg_catalog.to_regnamespace('vynvori_support_migrations') IS NULL OR NOT EXISTS (SELECT 1 FROM vynvori_support_migrations.applied WHERE file = '0004_policy_versions.sql') THEN
    RAISE EXCEPTION '0004_policy_versions is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_support_migrations.applied WHERE file > '0004_policy_versions.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later support migration is applied; roll it back first';
  END IF;
  IF pg_catalog.to_regclass('vynvori_support.support_policy_versions') IS NULL OR pg_catalog.to_regclass('vynvori_support.policy_approvals') IS NULL THEN
    RAISE EXCEPTION 'schema drift: 0004 is journaled but a table is missing';
  END IF;
  -- Block writers BEFORE the emptiness check: otherwise a row committed after the check but before the DROP would be destroyed silently.
  LOCK TABLE vynvori_support.support_policy_versions, vynvori_support.policy_approvals IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_support.support_policy_versions) OR EXISTS (SELECT 1 FROM vynvori_support.policy_approvals) THEN
    RAISE EXCEPTION 'refusing rollback: rows exist in the policy tables; policy data is restored from backup, never deleted';
  END IF;
  DROP TABLE vynvori_support.policy_approvals;
  DROP TABLE vynvori_support.support_policy_versions;
  DROP FUNCTION vynvori_support.support_policy_invariant_violations();
  DROP FUNCTION vynvori_support.support_case_deadlines(timestamptz,uuid,text,boolean,integer);
  DROP FUNCTION vynvori_support.support_policy_in_force(timestamptz);
  DROP FUNCTION vynvori_support.support_policy_decide(uuid,text,text,text,text);
  DROP FUNCTION vynvori_support.support_policy_version_create(text,integer,integer,integer,integer,integer,integer,integer,integer,integer,integer,text);
  DROP FUNCTION vynvori_support.support_policy_approval_check();
  DROP FUNCTION vynvori_support.support_policy_write_guard();
  DELETE FROM vynvori_support_migrations.applied WHERE file = '0004_policy_versions.sql';
END
$rollback$;
