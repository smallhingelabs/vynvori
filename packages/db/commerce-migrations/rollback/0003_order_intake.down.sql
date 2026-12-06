-- ROLLBACK for 0003_order_intake.sql (ADR-0030, M4 S8). NOT executed by any runner; an operator runs it by hand on a disposable
-- database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It refuses while a later commerce migration is applied, and while ANY order mirror, order event, entitlement or finding row
-- exists, so a verified order, a paid entitlement or a finding a human has not seen is never silently destroyed: real data is
-- restored from backup, not dropped. Guard and DROPs are ONE statement, so a failed guard can never be followed by a surviving
-- DROP even under plain `psql -f`. It alters nothing outside the four tables and four functions 0003 created, and removes the
-- 0003 journal row so the runner's history check stays consistent (0001 and 0002 stay applied). The production journal is
-- separate: if production 0001 holds jobs, roll that back (or restore) first, because jobs name these orders.
DO $rollback$
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'refusing rollback: run it under READ COMMITTED';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 5); -- same lock as the runner: never races an apply
  IF NOT EXISTS (SELECT 1 FROM vynvori_commerce_migrations.applied WHERE file = '0003_order_intake.sql') THEN
    RAISE EXCEPTION '0003_order_intake is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_commerce_migrations.applied WHERE file > '0003_order_intake.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later commerce migration is still applied; roll it back first';
  END IF;
  -- Block writers BEFORE the emptiness check: a row committed between the check and the DROP would otherwise be destroyed.
  LOCK TABLE vynvori_commerce.reconciliation_findings, vynvori_commerce.digital_entitlements, vynvori_commerce.commerce_order_events,
    vynvori_commerce.commerce_orders IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_commerce.commerce_orders) OR EXISTS (SELECT 1 FROM vynvori_commerce.commerce_order_events)
     OR EXISTS (SELECT 1 FROM vynvori_commerce.digital_entitlements) OR EXISTS (SELECT 1 FROM vynvori_commerce.reconciliation_findings) THEN
    RAISE EXCEPTION 'refusing rollback: intake rows exist; restore from backup instead of dropping orders, entitlements or findings';
  END IF;
  -- Explicit drops, no CASCADE: an object this file does not name makes a DROP fail loudly.
  DROP TABLE vynvori_commerce.reconciliation_findings;
  DROP TABLE vynvori_commerce.digital_entitlements;
  DROP TABLE vynvori_commerce.commerce_order_events;
  DROP TABLE vynvori_commerce.commerce_orders;
  DROP FUNCTION vynvori_commerce.check_finding_transition();
  DROP FUNCTION vynvori_commerce.check_finding_insert();
  DROP FUNCTION vynvori_commerce.check_entitlement_transition();
  DROP FUNCTION vynvori_commerce.check_entitlement_insert();
  DELETE FROM vynvori_commerce_migrations.applied WHERE file = '0003_order_intake.sql';
END
$rollback$;
