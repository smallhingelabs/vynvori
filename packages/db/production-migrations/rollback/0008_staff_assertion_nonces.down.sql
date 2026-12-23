-- ROLLBACK for 0008_staff_assertion_nonces.sql (M5 S8, ADR-0031 S8 addendum). NOT executed by any runner; an operator runs it by hand on a
-- disposable database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It drops only the objects 0008 created and removes only its own journal row, so earlier migrations and their data are untouched and 0008
-- stays re-appliable (up, down, up). It refuses while a later production migration is applied (roll that back first) and while any
-- UNEXPIRED nonce exists: dropping one would reopen the replay window of an assertion still in flight. Expired rows carry no authority and
-- no evidence (the staff audit row is the evidence), so they go with the table. Guard and DROPs are ONE statement, so a failed guard can
-- never be followed by a surviving DROP even under plain `psql -f`. Explicit drops, no CASCADE.
DO $rollback$
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'refusing rollback: run it under READ COMMITTED';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 6); -- same lock as the runner: never races an apply
  IF pg_catalog.to_regnamespace('vynvori_production_migrations') IS NULL
     OR NOT EXISTS (SELECT 1 FROM vynvori_production_migrations.applied WHERE file = '0008_staff_assertion_nonces.sql') THEN
    RAISE EXCEPTION 'refusing rollback: 0008_staff_assertion_nonces.sql is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_production_migrations.applied WHERE file > '0008_staff_assertion_nonces.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later production migration is still applied; roll it back first';
  END IF;
  LOCK TABLE vynvori_production.staff_assertion_nonces IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_production.staff_assertion_nonces WHERE expires_at >= pg_catalog.clock_timestamp()) THEN
    RAISE EXCEPTION 'refusing rollback: unexpired staff assertion nonces exist; wait until they expire';
  END IF;
  DROP TABLE vynvori_production.staff_assertion_nonces; -- its triggers go with it
  DROP FUNCTION vynvori_production.prune_staff_assertion_nonces(timestamptz);
  DROP FUNCTION vynvori_production.consume_staff_assertion_nonce(text, uuid, timestamptz, integer);
  DROP FUNCTION vynvori_production.check_staff_nonce_delete();
  DELETE FROM vynvori_production_migrations.applied WHERE file = '0008_staff_assertion_nonces.sql';
END
$rollback$;
