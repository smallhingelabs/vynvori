-- ROLLBACK for 0010_promo_event_command_kinds.sql (ADR-0021, M7 S12). NOT executed by any runner; an operator runs it by hand on a
-- disposable database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It refuses while 0010 is not journaled, while a later migration is journaled (roll those back first, in reverse order) and while an
-- object is missing (schema drift). It drops exactly 0010's two objects (the BEFORE INSERT guard trigger on promo_claim_events and its
-- trigger function) and removes the journal row. It deletes, updates and alters NO row and NO table: it is non-destructive and safe to run
-- on a database that already holds promo claims and events (nothing is emptied or restored from backup). 0004 to 0009 objects are not
-- touched. After this script promo events are bound to "an applied command of the same user" again, exactly as after 0009. No GRANT; no
-- CASCADE. One DO block: a failed guard can never be followed by a surviving DROP even under plain `psql -f` without ON_ERROR_STOP.
-- DROP FUNCTION needs ownership of the function OR of its schema; the guard is an invoker-rights function owned by the migration owner, so
-- this succeeds as the migration owner.
DO $rollback$
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 7); -- same lock as the runner: never races an apply
  IF pg_catalog.to_regnamespace('vynvori_ledger_migrations') IS NULL OR NOT EXISTS (SELECT 1 FROM vynvori_ledger_migrations.applied WHERE file = '0010_promo_event_command_kinds.sql') THEN
    RAISE EXCEPTION '0010_promo_event_command_kinds is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_ledger_migrations.applied WHERE file > '0010_promo_event_command_kinds.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later ledger migration is applied; roll it back first';
  END IF;
  IF pg_catalog.to_regclass('vynvori_ledger.promo_claim_events') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.promo_claim_events_command_kind_bind()') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = pg_catalog.to_regclass('vynvori_ledger.promo_claim_events') AND t.tgname = 'promo_claim_events_command_kind_bind' AND NOT t.tgisinternal) THEN
    RAISE EXCEPTION 'schema drift: 0010 is journaled but an object is missing';
  END IF;
  -- Block writers while the trigger is dropped, so no event can slip in between the check above and the drop.
  LOCK TABLE vynvori_ledger.promo_claim_events IN ACCESS EXCLUSIVE MODE;
  DROP TRIGGER promo_claim_events_command_kind_bind ON vynvori_ledger.promo_claim_events;
  DROP FUNCTION vynvori_ledger.promo_claim_events_command_kind_bind();
  DELETE FROM vynvori_ledger_migrations.applied WHERE file = '0010_promo_event_command_kinds.sql';
END
$rollback$;
