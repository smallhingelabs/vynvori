-- ROLLBACK for 0005_partner_access.sql (M5 S11, ADR-0031 S11 addendum). NOT executed by any runner; an operator runs it by hand on a
-- disposable database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It refuses while a later production migration is applied and while ANY row exists in a table 0005 created (transport attempts and
-- their outcomes, reconciliations, partner grants and their use, and partner evidence are evidence: restored from backup, never dropped).
-- Otherwise it drops exactly what 0005 created and removes only its own journal row, so 0001 to 0004 and their data are untouched and
-- 0005 stays re-appliable (up, down, up). Guard and DDL are ONE statement, so a failed guard can never be followed by a surviving DROP
-- even under plain `psql -f`. Explicit drops, no CASCADE.
DO $rollback$
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'refusing rollback: run it under READ COMMITTED';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 6); -- same lock as the runner: never races an apply
  IF pg_catalog.to_regnamespace('vynvori_production_migrations') IS NULL
     OR NOT EXISTS (SELECT 1 FROM vynvori_production_migrations.applied WHERE file = '0005_partner_access.sql') THEN
    RAISE EXCEPTION 'refusing rollback: 0005_partner_access.sql is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_production_migrations.applied WHERE file > '0005_partner_access.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later production migration is still applied; roll it back first';
  END IF;
  LOCK TABLE vynvori_production.partner_dispatches, vynvori_production.partner_dispatch_outcomes, vynvori_production.partner_dispatch_resolutions,
             vynvori_production.partner_access_grants, vynvori_production.partner_access_redemptions, vynvori_production.partner_evidence
          IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_production.partner_dispatches) OR EXISTS (SELECT 1 FROM vynvori_production.partner_dispatch_outcomes)
     OR EXISTS (SELECT 1 FROM vynvori_production.partner_dispatch_resolutions) OR EXISTS (SELECT 1 FROM vynvori_production.partner_access_grants)
     OR EXISTS (SELECT 1 FROM vynvori_production.partner_access_redemptions) OR EXISTS (SELECT 1 FROM vynvori_production.partner_evidence) THEN
    RAISE EXCEPTION 'refusing rollback: partner dispatch, grant or evidence rows exist; restore from backup instead of dropping them';
  END IF;
  DROP FUNCTION vynvori_production.record_partner_evidence(uuid, uuid, text, text, text, uuid, text, text);
  DROP FUNCTION vynvori_production.consume_partner_artifact_grant(text, uuid);
  DROP FUNCTION vynvori_production.validate_partner_access_grant(text, uuid, text);
  DROP FUNCTION vynvori_production.issue_partner_access_grant(uuid, text, uuid, text, uuid, text, integer);
  DROP FUNCTION vynvori_production.resolve_partner_dispatch(uuid, text, text, uuid, text, text);
  DROP FUNCTION vynvori_production.record_partner_dispatch_outcome(uuid, text, text, text);
  DROP FUNCTION vynvori_production.begin_partner_dispatch(uuid, uuid);
  DROP FUNCTION vynvori_production.partner_dispatch_sendable(uuid);
  DROP FUNCTION vynvori_production.partner_release_acknowledged(uuid);
  DROP FUNCTION vynvori_production.partner_grant_usable(text, uuid, text);
  DROP TABLE vynvori_production.partner_evidence;
  DROP TABLE vynvori_production.partner_access_redemptions;
  DROP TABLE vynvori_production.partner_access_grants;
  DROP TABLE vynvori_production.partner_dispatch_resolutions;
  DROP TABLE vynvori_production.partner_dispatch_outcomes;
  DROP TABLE vynvori_production.partner_dispatches;
  DELETE FROM vynvori_production_migrations.applied WHERE file = '0005_partner_access.sql';
END
$rollback$;
