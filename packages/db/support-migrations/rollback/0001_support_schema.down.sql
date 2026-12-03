-- ROLLBACK for 0001_support_schema.sql (ADR-0027). NOT executed by any runner; an operator runs it by hand on a
-- disposable database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It refuses while ANY relation or function exists in vynvori_support, so a rollback can never silently destroy support
-- data. Later support tables are append-only (triggers reject DELETE), so removing real support data means RESTORE FROM
-- BACKUP, not running this script; later migrations must be rolled back first, in reverse order. The guard and both DROPs are
-- ONE statement, so a failed guard can never be followed by a surviving DROP even under plain `psql -f` without
-- ON_ERROR_STOP. No CASCADE on vynvori_support: any object there also makes the DROP fail. The journal schema is removed so
-- up -> down -> up passes the drift check.
DO $rollback$
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 8); -- same lock as the runner: never races an apply
  IF to_regnamespace('vynvori_support') IS NULL THEN RAISE EXCEPTION 'schema not present'; END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'vynvori_support')
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support') THEN
    RAISE EXCEPTION 'refusing rollback: objects exist in vynvori_support; later migrations must be rolled back first, and support data is restored from backup';
  END IF;
  DROP SCHEMA vynvori_support;
  DROP SCHEMA vynvori_support_migrations CASCADE;
END
$rollback$;
