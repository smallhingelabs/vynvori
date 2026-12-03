-- ROLLBACK for 0008_definer_commands.sql (ADR-0021, M7 S10). NOT executed by any runner; an operator runs it by hand on a disposable
-- database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It refuses while 0008 is not journaled, while a later migration is journaled (roll those back first, in reverse order), while a
-- command function or guard is missing (schema drift), and while ANY ledger_commands row of the five definer kinds
-- (reservation_authorize, reservation_dispatch, reservation_release, reservation_settle, reservation_hold) exists: those rows are
-- append-only, the entries, authorizations and reservations they produced would lose their command's guard, and removing real
-- settlement history means RESTORE FROM BACKUP, not running this script. It drops only 0008's own objects: the two guard triggers and
-- the nine functions. 0005/0006/0007 objects are not touched, so after this script a role holding INSERT on ledger_commands, ledger_entries,
-- ledger_authorizations, ledger_packages and credit_reservations can write the S5/S6 rows again exactly as it could after 0007: re-run the
-- S9 grants proposal as it stood for 0001 to 0007 (or keep the revoked privileges) before any rollout. No GRANT; no CASCADE; no DELETE of
-- ledger rows. One DO block: a failed guard can never be followed by a surviving DROP even under plain `psql -f` without ON_ERROR_STOP.
-- DROP FUNCTION needs ownership of the function OR of its schema, so this succeeds as the schema owner even after the S9 re-own of the
-- seven command and helper functions; re-owning them back first is still the documented order.
DO $rollback$
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 7); -- same lock as the runner: never races an apply
  IF pg_catalog.to_regnamespace('vynvori_ledger_migrations') IS NULL OR NOT EXISTS (SELECT 1 FROM vynvori_ledger_migrations.applied WHERE file = '0008_definer_commands.sql') THEN
    RAISE EXCEPTION '0008_definer_commands is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_ledger_migrations.applied WHERE file > '0008_definer_commands.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later ledger migration is applied; roll it back first';
  END IF;
  IF pg_catalog.to_regclass('vynvori_ledger.ledger_commands') IS NULL OR pg_catalog.to_regclass('vynvori_ledger.credit_reservations') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_begin(uuid,text,text,text)') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_record(uuid,uuid,text,text,text,text,text)') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_authorize(uuid,text,text,boolean,text,uuid,timestamp with time zone,text)') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_dispatch(uuid,text,uuid,text)') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_release(uuid,text,uuid,text,text,text)') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_settle(uuid,text,uuid,text,text,text,boolean,boolean)') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_hold(uuid,text,uuid,text,text,text,text)') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.ledger_commands_definer_kinds_guard()') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.credit_reservations_workflow_ref_guard()') IS NULL THEN
    RAISE EXCEPTION 'schema drift: 0008 is journaled but an object is missing';
  END IF;
  -- Block writers BEFORE the emptiness check: otherwise a row committed after the check but before the DROP would lose its guard silently.
  LOCK TABLE vynvori_ledger.ledger_commands, vynvori_ledger.credit_reservations IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_ledger.ledger_commands WHERE command_kind IN ('reservation_authorize', 'reservation_dispatch', 'reservation_release', 'reservation_settle', 'reservation_hold')) THEN
    RAISE EXCEPTION 'refusing rollback: command rows of the five definer kinds exist; ledger history is restored from backup, never deleted';
  END IF;
  DROP TRIGGER credit_reservations_workflow_ref_guard ON vynvori_ledger.credit_reservations;
  DROP TRIGGER ledger_commands_definer_kinds_guard ON vynvori_ledger.ledger_commands;
  DROP FUNCTION vynvori_ledger.credit_reservations_workflow_ref_guard();
  DROP FUNCTION vynvori_ledger.ledger_commands_definer_kinds_guard();
  DROP FUNCTION vynvori_ledger.ledger_command_hold(uuid, text, uuid, text, text, text, text);
  DROP FUNCTION vynvori_ledger.ledger_command_settle(uuid, text, uuid, text, text, text, boolean, boolean);
  DROP FUNCTION vynvori_ledger.ledger_command_release(uuid, text, uuid, text, text, text);
  DROP FUNCTION vynvori_ledger.ledger_command_dispatch(uuid, text, uuid, text);
  DROP FUNCTION vynvori_ledger.ledger_command_authorize(uuid, text, text, boolean, text, uuid, timestamptz, text);
  DROP FUNCTION vynvori_ledger.ledger_command_record(uuid, uuid, text, text, text, text, text);
  DROP FUNCTION vynvori_ledger.ledger_command_begin(uuid, text, text, text);
  DELETE FROM vynvori_ledger_migrations.applied WHERE file = '0008_definer_commands.sql';
END
$rollback$;
