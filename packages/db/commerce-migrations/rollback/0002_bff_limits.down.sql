-- ROLLBACK for 0002_bff_limits.sql (ADR-0030, M4 S7). NOT executed by any runner; an operator runs it by hand on a disposable
-- database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It refuses while a later commerce migration is applied, and while any idempotency row exists, so a stored checkout response is
-- never silently destroyed. Rate-limit buckets are counters only (no customer data) and go with their table. Guard and DROPs are
-- ONE statement, so a failed guard can never be followed by a surviving DROP even under plain `psql -f`. It reads and alters
-- nothing outside the two tables and three functions 0002 created, and removes the 0002 journal row so the runner's history
-- check stays consistent (0001 stays applied).
DO $rollback$
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'refusing rollback: run it under READ COMMITTED';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 5); -- same lock as the runner: never races an apply
  IF NOT EXISTS (SELECT 1 FROM vynvori_commerce_migrations.applied WHERE file = '0002_bff_limits.sql') THEN
    RAISE EXCEPTION '0002_bff_limits is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_commerce_migrations.applied WHERE file > '0002_bff_limits.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later commerce migration is still applied; roll it back first';
  END IF;
  LOCK TABLE vynvori_commerce.bff_idempotency, vynvori_commerce.rate_limit_buckets IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_commerce.bff_idempotency) THEN
    RAISE EXCEPTION 'refusing rollback: idempotency rows exist; restore from backup instead of dropping stored responses';
  END IF;
  DROP TABLE vynvori_commerce.bff_idempotency;
  DROP TABLE vynvori_commerce.rate_limit_buckets;
  DROP FUNCTION vynvori_commerce.check_bff_idempotency_delete();
  DROP FUNCTION vynvori_commerce.check_bff_idempotency_update();
  DROP FUNCTION vynvori_commerce.check_bff_idempotency_insert();
  DELETE FROM vynvori_commerce_migrations.applied WHERE file = '0002_bff_limits.sql';
END
$rollback$;
