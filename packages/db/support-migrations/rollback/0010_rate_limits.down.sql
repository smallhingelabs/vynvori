-- ROLLBACK for 0010_rate_limits.sql (ADR-0027, M8a SA10a). NOT executed by any runner; an operator runs it by hand on a disposable database,
-- or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It refuses while 0010 is not journaled and while a later support migration is journaled (roll those back first, in reverse order). It drops the
-- table and the three functions this migration created, then removes the 0010 journal row so up -> down -> up passes the drift check. The table holds
-- only throw-away request counters (no customer data, no decision, no evidence), so it needs no emptiness check; losing the counters only resets the
-- current windows. It leaves 0001 to 0009 untouched. No GRANT, no CASCADE, no removal of any case, audit or decision row.
-- One DO block: a failed guard can never be followed by a surviving DROP even under plain `psql -f` without ON_ERROR_STOP.
-- After a rollout re-own of the rate functions, re-own them back to the migration owner (or run this as their owner) first.
DO $rollback$
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'run this rollback at READ COMMITTED';
  END IF;
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 8); -- same lock as the runner: never races an apply
  IF pg_catalog.to_regnamespace('vynvori_support_migrations') IS NULL OR NOT EXISTS (SELECT 1 FROM vynvori_support_migrations.applied WHERE file = '0010_rate_limits.sql') THEN
    RAISE EXCEPTION '0010_rate_limits is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_support_migrations.applied WHERE file > '0010_rate_limits.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later support migration is applied; roll it back first';
  END IF;
  IF pg_catalog.to_regclass('vynvori_support.rate_limit_buckets') IS NULL THEN
    RAISE EXCEPTION 'schema drift: 0010 is journaled but rate_limit_buckets is missing';
  END IF;
  LOCK TABLE vynvori_support.rate_limit_buckets IN ACCESS EXCLUSIVE MODE;
  DROP FUNCTION vynvori_support.support_rate_prune(timestamptz,integer);
  DROP FUNCTION vynvori_support.support_rate_consume(text,uuid,integer,integer);
  DROP TABLE vynvori_support.rate_limit_buckets;
  DROP FUNCTION vynvori_support.support_rate_operations();
  DELETE FROM vynvori_support_migrations.applied WHERE file = '0010_rate_limits.sql';
END
$rollback$;
