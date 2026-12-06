-- ROLLBACK for 0004_reconcile_cursor.sql (ADR-0030, M4 S9). NOT executed by any runner; an operator runs it by hand on a disposable
-- database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- The cursor is derived state (a re-run re-reads orders and every ingestion is idempotent), so existing cursor rows do not block
-- the rollback; a LIVE lease does, because a reconciler run is in progress. Guard and DROPs are ONE statement. It alters nothing
-- outside the table and function 0004 created, and removes only the 0004 journal row.
DO $rollback$
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'refusing rollback: run it under READ COMMITTED';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 5); -- same lock as the runner: never races an apply
  IF NOT EXISTS (SELECT 1 FROM vynvori_commerce_migrations.applied WHERE file = '0004_reconcile_cursor.sql') THEN
    RAISE EXCEPTION '0004_reconcile_cursor is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_commerce_migrations.applied WHERE file > '0004_reconcile_cursor.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later commerce migration is still applied; roll it back first';
  END IF;
  LOCK TABLE vynvori_commerce.reconcile_cursors IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_commerce.reconcile_cursors WHERE lease_until > pg_catalog.now()) THEN
    RAISE EXCEPTION 'refusing rollback: a reconciler run holds a live lease; stop it first';
  END IF;
  DROP TABLE vynvori_commerce.reconcile_cursors;
  DROP FUNCTION vynvori_commerce.check_cursor_update();
  DELETE FROM vynvori_commerce_migrations.applied WHERE file = '0004_reconcile_cursor.sql';
END
$rollback$;
