-- ROLLBACK for 0008_quarantine_releases.sql (ADR-0027, M8a SA9). NOT executed by any runner; an operator runs it by hand on a
-- disposable database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It refuses while 0008 is not journaled, while a later support migration is journaled (roll those back first, in reverse order), and
-- while ANY row exists in quarantine_decisions. That table is append-only and each row records a human act on a customer asset, so
-- removing real decisions means RESTORE FROM BACKUP, never running this script. It drops the table (its triggers go with it) and the
-- three functions this migration created, then removes the 0008 journal row so up -> down -> up passes the drift check. It leaves
-- 0001 to 0003 (and any of 0004 to 0007 that are applied) untouched, and it never touches the composition journal: roll back
-- composition 0005 separately, AFTER this one (0005's decisions mirror these). No GRANT, no CASCADE, no removal of decision rows.
-- One DO block: a failed guard can never be followed by a surviving DROP even under plain `psql -f` without ON_ERROR_STOP.
-- After a rollout re-own of the quarantine functions, re-own them back to the migration owner (or run this as their owner) first.
DO $rollback$
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'run this rollback at READ COMMITTED: a snapshot taken before the table lock could miss a late row';
  END IF;
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 8); -- same lock as the runner: never races an apply
  IF pg_catalog.to_regnamespace('vynvori_support_migrations') IS NULL OR NOT EXISTS (SELECT 1 FROM vynvori_support_migrations.applied WHERE file = '0008_quarantine_releases.sql') THEN
    RAISE EXCEPTION '0008_quarantine_releases is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_support_migrations.applied WHERE file > '0008_quarantine_releases.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later support migration is applied; roll it back first';
  END IF;
  IF pg_catalog.to_regclass('vynvori_support.quarantine_decisions') IS NULL THEN
    RAISE EXCEPTION 'schema drift: 0008 is journaled but quarantine_decisions is missing';
  END IF;
  -- Block writers BEFORE the emptiness check: otherwise a row committed after the check but before the DROP would be destroyed silently.
  LOCK TABLE vynvori_support.quarantine_decisions IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_support.quarantine_decisions) THEN
    RAISE EXCEPTION 'refusing rollback: rows exist in quarantine_decisions; decisions are restored from backup, never deleted';
  END IF;
  DROP FUNCTION vynvori_support.support_quarantine_decide(uuid,uuid,text,text,text,integer,text,timestamptz,integer,text);
  DROP TABLE vynvori_support.quarantine_decisions;
  DROP FUNCTION vynvori_support.support_quarantine_check();
  DROP FUNCTION vynvori_support.support_quarantine_write_guard();
  DELETE FROM vynvori_support_migrations.applied WHERE file = '0008_quarantine_releases.sql';
END
$rollback$;
