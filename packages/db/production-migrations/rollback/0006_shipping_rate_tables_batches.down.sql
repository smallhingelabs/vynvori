-- ROLLBACK for 0006_shipping_rate_tables_batches.sql (M5 S13, ADR-0031 S13 addendum). NOT executed by any runner; an operator runs it by hand on a
-- disposable database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It drops only the objects 0006 created and removes only its own journal row, so 0001 to 0004 and their data are untouched and 0006
-- stays re-appliable (up, down, up). It refuses while a later production migration is applied (roll that back first) and while ANY
-- rate table or batch row exists: those rows are verified pricing evidence and per-customer chain of custody, restored from backup and
-- never dropped here. Guard and DROPs are ONE statement, so a failed guard can never be followed by a surviving DROP even under plain
-- `psql -f`. Explicit drops, no CASCADE: an object this file does not name makes the last DROP fail loudly.
DO $rollback$
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'refusing rollback: run it under READ COMMITTED';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 6); -- same lock as the runner: never races an apply
  IF pg_catalog.to_regnamespace('vynvori_production_migrations') IS NULL
     OR NOT EXISTS (SELECT 1 FROM vynvori_production_migrations.applied WHERE file = '0006_shipping_rate_tables_batches.sql') THEN
    RAISE EXCEPTION 'refusing rollback: 0006_shipping_rate_tables_batches.sql is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_production_migrations.applied WHERE file > '0006_shipping_rate_tables_batches.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later production migration is still applied; roll it back first';
  END IF;
  LOCK TABLE vynvori_production.shipping_batch_line_events, vynvori_production.shipping_batch_lines, vynvori_production.shipping_batches,
             vynvori_production.shipping_rate_table_events, vynvori_production.shipping_rate_tables IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_production.shipping_rate_tables) OR EXISTS (SELECT 1 FROM vynvori_production.shipping_batches) THEN
    RAISE EXCEPTION 'refusing rollback: shipping rate tables or batches exist; they are restored from backup, never dropped';
  END IF;
  DROP FUNCTION vynvori_production.shipping_batch_manifest(uuid);
  DROP FUNCTION vynvori_production.record_shipping_customer_decision(uuid, text, text, uuid);
  DROP FUNCTION vynvori_production.record_shipping_tracking(uuid, uuid, text, uuid, text);
  DROP FUNCTION vynvori_production.settle_shipping_batch(uuid, jsonb, uuid, text, boolean);
  DROP FUNCTION vynvori_production.detach_shipping_batch_line(uuid, uuid, text, text, text);
  DROP FUNCTION vynvori_production.attach_shipping_batch_line(uuid, uuid, uuid, text, bigint, text, integer, integer, integer, integer, jsonb, timestamptz, timestamptz, uuid, uuid, text, boolean);
  DROP FUNCTION vynvori_production.open_shipping_batch(uuid, text, uuid, text, boolean);
  DROP FUNCTION vynvori_production.revoke_shipping_rate_table(uuid, uuid, text, text, text);
  DROP FUNCTION vynvori_production.approve_shipping_rate_table(uuid, uuid, text, text);
  DROP FUNCTION vynvori_production.create_shipping_rate_table(uuid, text, text, jsonb, text, timestamptz, timestamptz, uuid, text);
  DROP FUNCTION vynvori_production.active_shipping_rate_table(text, text, timestamptz);
  DROP FUNCTION vynvori_production.shipping_jsonb_sha256(jsonb);
  DROP TABLE vynvori_production.shipping_batch_line_events; -- its triggers go with it
  DROP TABLE vynvori_production.shipping_batch_lines;
  DROP TABLE vynvori_production.shipping_batches;
  DROP TABLE vynvori_production.shipping_rate_table_events;
  DROP TABLE vynvori_production.shipping_rate_tables;
  DROP FUNCTION vynvori_production.check_shipping_line_update();
  DROP FUNCTION vynvori_production.check_shipping_batch_update();
  DROP FUNCTION vynvori_production.check_shipping_rate_table_update();
  DELETE FROM vynvori_production_migrations.applied WHERE file = '0006_shipping_rate_tables_batches.sql';
END
$rollback$;
