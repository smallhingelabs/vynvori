-- ROLLBACK for 0002_print_profile_approvals.sql (M5 S2, ADR-0031 S2 addendum). NOT executed by any runner; an operator runs it by hand on a
-- disposable database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It drops only the objects 0002 created and removes only its own journal row, so 0001 and its data are untouched and 0002 stays
-- re-appliable (up, down, up). It refuses while a later production migration is applied (roll that back first) and while ANY approval
-- row exists: a supplier approval or revoke is evidence a human recorded and is restored from backup, never dropped here. Guard and
-- DROPs are ONE statement, so a failed guard can never be followed by a surviving DROP even under plain `psql -f`. Explicit drops, no
-- CASCADE: an object this file does not name makes the last DROP fail loudly.
-- Roll back production 0002 BEFORE composition 0006 (0002 reads the columns 0006 adds).
DO $rollback$
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'refusing rollback: run it under READ COMMITTED';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 6); -- same lock as the runner: never races an apply
  IF pg_catalog.to_regnamespace('vynvori_production_migrations') IS NULL
     OR NOT EXISTS (SELECT 1 FROM vynvori_production_migrations.applied WHERE file = '0002_print_profile_approvals.sql') THEN
    RAISE EXCEPTION 'refusing rollback: 0002_print_profile_approvals.sql is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_production_migrations.applied WHERE file > '0002_print_profile_approvals.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later production migration is still applied; roll it back first';
  END IF;
  LOCK TABLE vynvori_production.print_profile_approvals IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_production.print_profile_approvals) THEN
    RAISE EXCEPTION 'refusing rollback: print profile approvals exist; they are restored from backup, never dropped';
  END IF;
  DROP FUNCTION vynvori_production.print_profile_release_eligible(text, text);
  DROP FUNCTION vynvori_production.record_print_profile_approval(text, text, text, text, text, text, text, uuid, text);
  DROP TABLE vynvori_production.print_profile_approvals; -- its triggers go with it
  DROP FUNCTION vynvori_production.print_profile_approval_check();
  DROP FUNCTION vynvori_production.print_profile_definition_complete(jsonb);
  DELETE FROM vynvori_production_migrations.applied WHERE file = '0002_print_profile_approvals.sql';
END
$rollback$;
