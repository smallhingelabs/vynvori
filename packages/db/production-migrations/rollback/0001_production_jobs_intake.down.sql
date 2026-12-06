-- ROLLBACK for 0001_production_jobs_intake.sql (ADR-0030, M4 S8). NOT executed by any runner; an operator runs it by hand on a
-- disposable database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It refuses while a later production migration is applied (M5 owns the journal after 0001) and while ANY job or job history row
-- exists, so a paid order's production intake is never silently destroyed: real data is restored from backup, not dropped. Guard
-- and DROPs are ONE statement, so a failed guard can never be followed by a surviving DROP even under plain `psql -f`. It reads
-- and alters nothing in vynvori_identity or vynvori_composition (the foreign keys live in vynvori_production and go with its
-- tables). The journal schema is removed too, so up -> down -> up passes the runner's journal-versus-schema drift check.
DO $rollback$
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'refusing rollback: run it under READ COMMITTED';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 6); -- same lock as the runner: never races an apply
  IF pg_catalog.to_regnamespace('vynvori_production') IS NULL THEN RAISE EXCEPTION 'schema not present'; END IF;
  IF EXISTS (SELECT 1 FROM vynvori_production_migrations.applied WHERE file <> '0001_production_jobs_intake.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later production migration is still applied; roll it back first';
  END IF;
  LOCK TABLE vynvori_production.production_job_transitions, vynvori_production.production_jobs IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_production.production_jobs) OR EXISTS (SELECT 1 FROM vynvori_production.production_job_transitions) THEN
    RAISE EXCEPTION 'refusing rollback: production jobs exist; restore from backup instead of dropping paid intake';
  END IF;
  -- Explicit drops, no CASCADE on the data schema: an object this file does not name makes the last DROP fail loudly.
  DROP FUNCTION vynvori_production.cancel_production_jobs_before_release(text, text);
  DROP FUNCTION vynvori_production.intake_production_job(uuid, text, text, uuid, text, uuid, uuid, uuid, text, text, text);
  DROP TABLE vynvori_production.production_job_transitions;
  DROP TABLE vynvori_production.production_jobs;
  DROP FUNCTION vynvori_production.check_transition_insert();
  DROP FUNCTION vynvori_production.check_job_update();
  DROP FUNCTION vynvori_production.check_job_insert();
  DROP FUNCTION vynvori_production.function_owner(text);
  DROP FUNCTION vynvori_production.reject_mutation();
  DROP SCHEMA vynvori_production;
  DROP SCHEMA vynvori_production_migrations CASCADE;
END
$rollback$;
