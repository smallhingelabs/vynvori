-- ROLLBACK for 0005_quarantine_release.sql (M8a SA9, ADR-0022 section "M8a SA9"). NOT executed by any runner; an operator runs it by
-- hand on a disposable database, or on a real one only after a verified pg_dump of schema vynvori_composition and after confirming
-- `SELECT current_database()`. It removes only what 0005 added and restores the 0002 body of check_scan_event word for word, so the
-- edge quarantined -> pending is gone again. 0001 to 0004 and all their data are untouched and 0005 stays re-appliable.
--
-- Guards, all checked before anything changes (one DO block: a failed guard can never be followed by a surviving DROP, even under
-- plain `psql -f` without ON_ERROR_STOP):
--   1. READ COMMITTED only (a snapshot taken before the table lock could miss a late row).
--   2. The composition journal lock (742110, 3) is held, so the rollback never races an apply.
--   3. 0005 must be applied and no later composition migration may be (roll that back first).
--   4. The decision table is locked, then must be EMPTY. A decision is a human act on a customer asset and is append-only: removing
--      real decisions means RESTORE FROM BACKUP, never this script. (A release event always has a decision row, so an empty table
--      also means no quarantined -> pending event exists.)
-- After a rollout re-own of quarantine_decision_record, re-own it back to the migration owner (or run this as its owner) first.
DO $rollback$
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'run this rollback at READ COMMITTED: a snapshot taken before the table lock could miss a late row';
  END IF;
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 3); -- same lock as the composition runner
  IF pg_catalog.to_regnamespace('vynvori_composition_migrations') IS NULL
     OR NOT EXISTS (SELECT 1 FROM vynvori_composition_migrations.applied WHERE file = '0005_quarantine_release.sql') THEN
    RAISE EXCEPTION 'refusing rollback: 0005_quarantine_release.sql is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_composition_migrations.applied WHERE file > '0005_quarantine_release.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later migration is still applied; roll it back first';
  END IF;
  IF pg_catalog.to_regclass('vynvori_composition.asset_quarantine_decisions') IS NULL THEN
    RAISE EXCEPTION 'schema drift: 0005 is journaled but asset_quarantine_decisions is missing';
  END IF;
  LOCK TABLE vynvori_composition.asset_quarantine_decisions IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_composition.asset_quarantine_decisions) THEN
    RAISE EXCEPTION 'refusing rollback: quarantine decisions exist; they are restored from backup, never deleted';
  END IF;
  -- The 0002 body, restored exactly (no quarantined -> pending edge). A test compares it with the 0002 file.
  EXECUTE $ddl$
CREATE OR REPLACE FUNCTION vynvori_composition.check_scan_event() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  current_status text;
  previous_seq integer;
  asset_hash text;
BEGIN
  -- Serializes every scan-event insert for this asset (and, by construction, for its composition) against
  -- concurrent writers before any read below, so "current status" is read under the lock that protects it.
  PERFORM vynvori_composition.m3_lock_asset(NEW.composition_id, NEW.asset_id);

  SELECT sha256 INTO asset_hash FROM vynvori_composition.assets WHERE composition_id = NEW.composition_id AND id = NEW.asset_id;
  IF asset_hash IS NULL THEN
    RAISE EXCEPTION 'asset_scan_events references an unknown asset' USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF asset_hash <> NEW.asset_sha256 THEN
    RAISE EXCEPTION 'asset_scan_events.asset_sha256 does not match the asset row' USING ERRCODE = 'check_violation';
  END IF;

  SELECT to_status, seq INTO current_status, previous_seq FROM vynvori_composition.asset_scan_events
   WHERE asset_id = NEW.asset_id ORDER BY seq DESC LIMIT 1;
  IF current_status IS NULL THEN
    current_status := 'pending';
    previous_seq := 0;
  END IF;

  IF NEW.from_status <> current_status THEN
    RAISE EXCEPTION 'asset_scan_events.from_status (%) does not match the current status (%)', NEW.from_status, current_status USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.seq <> previous_seq + 1 THEN
    RAISE EXCEPTION 'asset_scan_events.seq must be gap-free (expected %, got %)', previous_seq + 1, NEW.seq USING ERRCODE = 'check_violation';
  END IF;

  IF NOT (
    (NEW.from_status = 'pending' AND NEW.to_status IN ('clean', 'quarantined', 'unknown'))
    OR (NEW.from_status = 'unknown' AND NEW.to_status = 'pending')
    OR (NEW.from_status = 'clean' AND NEW.to_status = 'quarantined')
  ) THEN
    RAISE EXCEPTION 'asset_scan_events edge % -> % is not allowed', NEW.from_status, NEW.to_status USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END
$fn$
$ddl$;
  DROP FUNCTION vynvori_composition.quarantine_decision_record(uuid,uuid,uuid,uuid,uuid,uuid,text,text,text);
  DROP TABLE vynvori_composition.asset_quarantine_decisions; -- its triggers go with it
  DROP FUNCTION vynvori_composition.quarantine_decision_check();
  DROP FUNCTION vynvori_composition.quarantine_decision_write_guard();
  DELETE FROM vynvori_composition_migrations.applied WHERE file = '0005_quarantine_release.sql';
END
$rollback$;
