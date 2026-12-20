-- ROLLBACK for 0003_render_artifact_manifests.sql (M5 S5, ADR-0031 S5 addendum). NOT executed by any runner; an operator runs it by hand on a
-- disposable database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It drops only the objects 0003 created and removes only its own journal row, so 0001 and 0002 and their data are untouched and 0003
-- stays re-appliable (up, down, up). It refuses while a later production migration is applied (roll that back first) and while ANY
-- manifest row exists: a manifest names a stored artifact and its bindings, evidence that is restored from backup and never dropped here
-- (the private objects are never touched by SQL). Guard and DROPs are ONE statement, so a failed guard can never be followed by a
-- surviving DROP even under plain `psql -f`. Explicit drops, no CASCADE: an object this file does not name makes the last DROP fail loudly.
DO $rollback$
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'refusing rollback: run it under READ COMMITTED';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 6); -- same lock as the runner: never races an apply
  IF pg_catalog.to_regnamespace('vynvori_production_migrations') IS NULL
     OR NOT EXISTS (SELECT 1 FROM vynvori_production_migrations.applied WHERE file = '0003_render_artifact_manifests.sql') THEN
    RAISE EXCEPTION 'refusing rollback: 0003_render_artifact_manifests.sql is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_production_migrations.applied WHERE file > '0003_render_artifact_manifests.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later production migration is still applied; roll it back first';
  END IF;
  LOCK TABLE vynvori_production.render_artifact_manifests, vynvori_production.render_artifact_lineage,
             vynvori_production.render_manifest_pairs, vynvori_production.render_proof_grants IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_production.render_artifact_manifests) THEN
    RAISE EXCEPTION 'refusing rollback: render artifact manifests exist; they are restored from backup, never dropped';
  END IF;
  DROP FUNCTION vynvori_production.consume_render_proof_grant(text, uuid, uuid);
  DROP FUNCTION vynvori_production.validate_render_proof_grant(text, uuid, uuid);
  DROP FUNCTION vynvori_production.issue_render_proof_grant(uuid, text, uuid, uuid, integer);
  DROP FUNCTION vynvori_production.link_render_manifests(uuid, uuid);
  DROP FUNCTION vynvori_production.record_render_manifest(uuid, text, text, uuid, text, text, text, text, text, text, text, text, bigint, integer, integer, double precision, double precision, boolean, text, integer, jsonb, jsonb, jsonb, jsonb, text[], text[]);
  DROP TABLE vynvori_production.render_proof_grants; -- its triggers go with it
  DROP TABLE vynvori_production.render_manifest_pairs;
  DROP TABLE vynvori_production.render_artifact_lineage;
  DROP TABLE vynvori_production.render_artifact_manifests;
  DROP FUNCTION vynvori_production.check_render_grant_update();
  DROP FUNCTION vynvori_production.check_render_grant_insert();
  DROP FUNCTION vynvori_production.check_render_pair_insert();
  DROP FUNCTION vynvori_production.check_render_manifest_insert();
  DELETE FROM vynvori_production_migrations.applied WHERE file = '0003_render_artifact_manifests.sql';
END
$rollback$;
