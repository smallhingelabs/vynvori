-- ROLLBACK for 0009_close_delivery_evidence.sql (ADR-0021, M7 S11). NOT executed by any runner; an operator runs it by hand on a
-- disposable database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It refuses while 0009 is not journaled, while a later migration is journaled (roll those back first, in reverse order), while an
-- object is missing (schema drift), while ANY row exists in ledger_evidence_records, while ANY package event cites an evidence row
-- (close_request_evidence_id), and while any command row of the two evidence kinds exists: the evidence table is append-only (triggers
-- reject UPDATE, DELETE and TRUNCATE), so removing real evidence means RESTORE FROM BACKUP, not running this script. Otherwise it drops
-- only 0009's own objects: the two guard triggers on existing tables, the evidence table, the one added column with its constraints on
-- ledger_package_events, and the five functions. 0005 to 0008 objects are not touched. After this script the S7 commands take a
-- caller-asserted count and an uncited explicit close request again, exactly as after 0008. No GRANT; no CASCADE; no DELETE of ledger
-- rows. One DO block: a failed guard can never be followed by a surviving DROP even under plain `psql -f` without ON_ERROR_STOP.
-- DROP FUNCTION needs ownership of the function OR of its schema, so this succeeds as the schema owner even after the S9 re-own of the
-- command functions; re-owning them back first is still the documented order. The package-events column and the evidence table belong
-- to the migration owner (tables are never re-owned).
DO $rollback$
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 7); -- same lock as the runner: never races an apply
  IF pg_catalog.to_regnamespace('vynvori_ledger_migrations') IS NULL OR NOT EXISTS (SELECT 1 FROM vynvori_ledger_migrations.applied WHERE file = '0009_close_delivery_evidence.sql') THEN
    RAISE EXCEPTION '0009_close_delivery_evidence is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_ledger_migrations.applied WHERE file > '0009_close_delivery_evidence.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later ledger migration is applied; roll it back first';
  END IF;
  IF pg_catalog.to_regclass('vynvori_ledger.ledger_evidence_records') IS NULL OR pg_catalog.to_regclass('vynvori_ledger.ledger_package_events') IS NULL
     OR pg_catalog.to_regclass('vynvori_ledger.ledger_commands') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = pg_catalog.to_regclass('vynvori_ledger.ledger_package_events') AND a.attname = 'close_request_evidence_id' AND NOT a.attisdropped)
     OR pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_record_close_request(uuid,text,uuid,text,text,text)') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_record_delivery(uuid,text,uuid,text,text,text)') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.ledger_evidence_records_guard()') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.ledger_commands_evidence_kinds_guard()') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.ledger_package_events_evidence_bind()') IS NULL THEN
    RAISE EXCEPTION 'schema drift: 0009 is journaled but an object is missing';
  END IF;
  -- Block writers BEFORE the emptiness check: otherwise a row committed after the check but before the DROP would be destroyed silently.
  LOCK TABLE vynvori_ledger.ledger_evidence_records, vynvori_ledger.ledger_package_events, vynvori_ledger.ledger_commands IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_ledger.ledger_evidence_records) OR EXISTS (SELECT 1 FROM vynvori_ledger.ledger_package_events WHERE close_request_evidence_id IS NOT NULL)
     OR EXISTS (SELECT 1 FROM vynvori_ledger.ledger_commands WHERE command_kind IN ('bundle_close_request', 'bundle_delivery_event')) THEN
    RAISE EXCEPTION 'refusing rollback: evidence rows or the commands that wrote them exist; this history is restored from backup, never deleted';
  END IF;
  DROP TRIGGER ledger_package_events_evidence_bind ON vynvori_ledger.ledger_package_events;
  DROP TRIGGER ledger_commands_evidence_kinds_guard ON vynvori_ledger.ledger_commands;
  ALTER TABLE vynvori_ledger.ledger_package_events DROP CONSTRAINT ledger_package_events_close_request_shape;
  ALTER TABLE vynvori_ledger.ledger_package_events DROP CONSTRAINT ledger_package_events_close_request_unique;
  ALTER TABLE vynvori_ledger.ledger_package_events DROP CONSTRAINT ledger_package_events_close_request_fk;
  ALTER TABLE vynvori_ledger.ledger_package_events DROP COLUMN close_request_evidence_id;
  DROP TABLE vynvori_ledger.ledger_evidence_records;
  DROP FUNCTION vynvori_ledger.ledger_package_events_evidence_bind();
  DROP FUNCTION vynvori_ledger.ledger_commands_evidence_kinds_guard();
  DROP FUNCTION vynvori_ledger.ledger_evidence_records_guard();
  DROP FUNCTION vynvori_ledger.ledger_command_record_delivery(uuid, text, uuid, text, text, text);
  DROP FUNCTION vynvori_ledger.ledger_command_record_close_request(uuid, text, uuid, text, text, text);
  DELETE FROM vynvori_ledger_migrations.applied WHERE file = '0009_close_delivery_evidence.sql';
END
$rollback$;
