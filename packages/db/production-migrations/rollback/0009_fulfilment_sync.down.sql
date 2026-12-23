-- ROLLBACK for 0009_fulfilment_sync.sql (M5 S12, ADR-0031 S12 addendum). NOT executed by any runner; an operator runs it by hand on a
-- disposable database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It refuses while a later production migration is applied, while ANY fulfilment or shipment evidence exists, and while any job was moved by
-- a 0009 command. Otherwise it drops exactly what 0009 created and removes only its own journal row, so earlier migrations and their data
-- are untouched and 0009 stays re-appliable (up, down, up). Guard and DDL are ONE statement, so a failed guard can never be followed by a
-- surviving DROP even under plain `psql -f`. Explicit drops, no CASCADE.
DO $rollback$
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'refusing rollback: run it under READ COMMITTED';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 6); -- same lock as the runner: never races an apply
  IF pg_catalog.to_regnamespace('vynvori_production_migrations') IS NULL
     OR NOT EXISTS (SELECT 1 FROM vynvori_production_migrations.applied WHERE file = '0009_fulfilment_sync.sql') THEN
    RAISE EXCEPTION 'refusing rollback: 0009_fulfilment_sync.sql is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_production_migrations.applied WHERE file > '0009_fulfilment_sync.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later production migration is still applied; roll it back first';
  END IF;
  LOCK TABLE vynvori_production.production_jobs, vynvori_production.fulfilment_sync_events, vynvori_production.shipment_evidence IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_production.fulfilment_sync_events) OR EXISTS (SELECT 1 FROM vynvori_production.shipment_evidence) THEN
    RAISE EXCEPTION 'refusing rollback: fulfilment evidence rows exist; restore from backup instead of dropping them';
  END IF;
  -- A job moved by one of these commands has history that names it: while that history exists, the commands stay.
  IF EXISTS (SELECT 1 FROM vynvori_production.production_job_transitions t
              WHERE t.command IN ('record_shipment_evidence', 'advance_production_fulfilment', 'reverse_released_jobs')) THEN
    RAISE EXCEPTION 'refusing rollback: jobs were moved by 0009 commands; restore from backup instead of dropping them';
  END IF;
  DROP TRIGGER production_jobs_update_fulfilment ON vynvori_production.production_jobs;
  DROP FUNCTION vynvori_production.reverse_released_jobs(text, text, text);
  DROP FUNCTION vynvori_production.advance_production_fulfilment(uuid, text, uuid, text, text);
  DROP FUNCTION vynvori_production.settle_shipment_state(uuid, text);
  DROP FUNCTION vynvori_production.check_fulfilment_state();
  DROP FUNCTION vynvori_production.shipment_reconciled(uuid, boolean);
  DROP FUNCTION vynvori_production.medusa_fulfilment_active(uuid);
  DROP TABLE vynvori_production.shipment_evidence;
  DROP TABLE vynvori_production.fulfilment_sync_events;
  DROP FUNCTION vynvori_production.record_shipment_evidence(text, text, text, uuid, text, text, text, timestamptz);
  DELETE FROM vynvori_production_migrations.applied WHERE file = '0009_fulfilment_sync.sql';
END
$rollback$;
