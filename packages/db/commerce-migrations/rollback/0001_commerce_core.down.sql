-- ROLLBACK for 0001_commerce_core.sql (ADR-0030, M4 S3). NOT executed by any runner; an operator runs it by hand on a
-- disposable database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It refuses while a later commerce migration is applied, and while ANY quote, inbox or outbox row exists, so a rollback can
-- never silently destroy a signed quote or an undelivered event: real commerce data is restored from backup, not dropped.
-- The guard and the DROPs are ONE statement, so a failed guard can never be followed by a surviving DROP even under plain
-- `psql -f` without ON_ERROR_STOP. It reads and alters nothing in vynvori_identity or vynvori_composition (the foreign keys
-- and the trigger live in vynvori_commerce and go with its tables). The journal schema is removed too, so up -> down -> up passes the
-- runner's journal-versus-schema drift check.
DO $rollback$
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  -- The emptiness check must see rows committed after the transaction began: refuse a snapshot isolation level.
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'refusing rollback: run it under READ COMMITTED';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 5); -- same lock as the runner: never races an apply
  IF pg_catalog.to_regnamespace('vynvori_commerce') IS NULL THEN RAISE EXCEPTION 'schema not present'; END IF;
  IF EXISTS (SELECT 1 FROM vynvori_commerce_migrations.applied WHERE file <> '0001_commerce_core.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later commerce migration is still applied; roll it back first';
  END IF;
  -- Block writers BEFORE the emptiness check: otherwise a row committed after the check but before the DROP would be destroyed.
  LOCK TABLE vynvori_commerce.commerce_quotes, vynvori_commerce.integration_inbox, vynvori_commerce.integration_outbox IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_commerce.commerce_quotes) OR EXISTS (SELECT 1 FROM vynvori_commerce.integration_inbox)
     OR EXISTS (SELECT 1 FROM vynvori_commerce.integration_outbox) THEN
    RAISE EXCEPTION 'refusing rollback: commerce rows exist; restore from backup instead of dropping signed quotes or events';
  END IF;
  -- Explicit drops, no CASCADE on the data schema: an object this file does not name makes the last DROP fail loudly.
  DROP TABLE vynvori_commerce.integration_outbox;
  DROP TABLE vynvori_commerce.integration_inbox;
  DROP TABLE vynvori_commerce.commerce_quotes;
  DROP FUNCTION vynvori_commerce.check_outbox_insert();
  DROP FUNCTION vynvori_commerce.check_outbox_transition();
  DROP FUNCTION vynvori_commerce.check_inbox_insert();
  DROP FUNCTION vynvori_commerce.check_inbox_transition();
  DROP FUNCTION vynvori_commerce.check_quote_matches_version();
  DROP FUNCTION vynvori_commerce.reject_mutation();
  DROP SCHEMA vynvori_commerce;
  DROP SCHEMA vynvori_commerce_migrations CASCADE;
END
$rollback$;
