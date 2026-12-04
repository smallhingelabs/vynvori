-- ROLLBACK for 0011_definer_promo_commands.sql (ADR-0021, M7 S13). NOT executed by any runner; an operator runs it by hand on a disposable
-- database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It refuses while 0011 is not journaled, while a later migration is journaled (roll those back first, in reverse order) and while an
-- object is missing (schema drift). It drops exactly 0011's own objects: the three guard triggers (on ledger_commands, promo_claims and
-- promo_claim_events), the three trigger functions and the two SECURITY DEFINER command functions, and removes the journal row. It deletes,
-- updates and alters NO row and NO table: it is non-destructive and safe to run on a database that already holds promo claims, promo
-- events and promo command rows (those rows stay valid under the 0004 and 0010 checks, and nothing is emptied or restored from backup).
-- 0004 to 0010 objects, including the two helpers ledger_command_begin and ledger_command_record that 0008 owns, are not touched. After this
-- script the promo command kinds, the promo claim rows and the promo events can again be written by any role that holds INSERT on those
-- tables, exactly as after 0010, so the library must be the pre-S13 one (runLedgerCommand) and the S9 grants proposal as it stood for 0001
-- to 0010 (runtime role with INSERT on both promo tables and UPDATE (state, event_seq)) must be in force before any rollout. No GRANT; no
-- CASCADE. One DO block: a failed guard can never be followed by a surviving DROP even under plain `psql -f` without ON_ERROR_STOP.
-- DROP FUNCTION needs ownership of the function OR of its schema, so this succeeds as the schema owner even after the S9 re-own of the two
-- command functions; re-owning them back first is still the documented order.
DO $rollback$
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 7); -- same lock as the runner: never races an apply
  IF pg_catalog.to_regnamespace('vynvori_ledger_migrations') IS NULL OR NOT EXISTS (SELECT 1 FROM vynvori_ledger_migrations.applied WHERE file = '0011_definer_promo_commands.sql') THEN
    RAISE EXCEPTION '0011_definer_promo_commands is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_ledger_migrations.applied WHERE file > '0011_definer_promo_commands.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later ledger migration is applied; roll it back first';
  END IF;
  IF pg_catalog.to_regclass('vynvori_ledger.ledger_commands') IS NULL OR pg_catalog.to_regclass('vynvori_ledger.promo_claims') IS NULL OR pg_catalog.to_regclass('vynvori_ledger.promo_claim_events') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_promo_claim(uuid,text,text)') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_promo_outcome(uuid,text,uuid,text,text,text,text,boolean,boolean)') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.ledger_commands_promo_kinds_guard()') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.promo_claims_definer_guard()') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.promo_claim_events_definer_guard()') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = pg_catalog.to_regclass('vynvori_ledger.ledger_commands') AND t.tgname = 'ledger_commands_promo_kinds_guard' AND NOT t.tgisinternal)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = pg_catalog.to_regclass('vynvori_ledger.promo_claims') AND t.tgname = 'promo_claims_definer_guard' AND NOT t.tgisinternal)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = pg_catalog.to_regclass('vynvori_ledger.promo_claim_events') AND t.tgname = 'promo_claim_events_definer_guard' AND NOT t.tgisinternal) THEN
    RAISE EXCEPTION 'schema drift: 0011 is journaled but an object is missing';
  END IF;
  -- Block writers while the guards are dropped, so no promo row can slip in between the check above and the drops.
  LOCK TABLE vynvori_ledger.ledger_commands, vynvori_ledger.promo_claims, vynvori_ledger.promo_claim_events IN ACCESS EXCLUSIVE MODE;
  DROP TRIGGER promo_claim_events_definer_guard ON vynvori_ledger.promo_claim_events;
  DROP TRIGGER promo_claims_definer_guard ON vynvori_ledger.promo_claims;
  DROP TRIGGER ledger_commands_promo_kinds_guard ON vynvori_ledger.ledger_commands;
  DROP FUNCTION vynvori_ledger.promo_claim_events_definer_guard();
  DROP FUNCTION vynvori_ledger.promo_claims_definer_guard();
  DROP FUNCTION vynvori_ledger.ledger_commands_promo_kinds_guard();
  DROP FUNCTION vynvori_ledger.ledger_command_promo_outcome(uuid, text, uuid, text, text, text, text, boolean, boolean);
  DROP FUNCTION vynvori_ledger.ledger_command_promo_claim(uuid, text, text);
  DELETE FROM vynvori_ledger_migrations.applied WHERE file = '0011_definer_promo_commands.sql';
END
$rollback$;
