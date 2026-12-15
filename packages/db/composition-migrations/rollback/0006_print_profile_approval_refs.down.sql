-- ROLLBACK for 0006_print_profile_approval_refs.sql (M5 S2, ADR-0031 S2 addendum). NOT executed by any runner; an operator runs it by hand on a
-- disposable database, or on a real one only after a verified pg_dump of schema vynvori_composition and after confirming
-- `SELECT current_database()`. It removes only what 0006 added and restores the 0001 column CHECKs under their original names, so
-- 0001 to 0005 and all their data are untouched and 0006 stays re-appliable.
--
-- Guards, all checked before anything changes (one DO block: a failed guard can never be followed by a surviving DDL statement, even
-- under plain `psql -f` without ON_ERROR_STOP):
--   1. READ COMMITTED only (a snapshot taken before the table lock could miss a late row).
--   2. The composition journal lock (742110, 3) is held, so the rollback never races an apply.
--   3. 0006 must be applied and no later composition migration may be (roll that back first).
--   4. print_profiles is locked, then NO row may be supplier_approved or carry an approval reference. A supplier approval is evidence a
--      human supplied and it is immutable: removing it means RESTORE FROM BACKUP, never this script. Draft v2 rows stay (they satisfy
--      the restored CHECKs; only the two approval columns, which are all NULL by then, go away).
-- The production journal's 0002 reads these columns inside a function body, so roll production 0002 back first (its own guard
-- refuses while an approval row exists).
DO $rollback$
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'run this rollback at READ COMMITTED: a snapshot taken before the table lock could miss a late row';
  END IF;
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 3); -- same lock as the composition runner
  IF pg_catalog.to_regnamespace('vynvori_composition_migrations') IS NULL
     OR NOT EXISTS (SELECT 1 FROM vynvori_composition_migrations.applied WHERE file = '0006_print_profile_approval_refs.sql') THEN
    RAISE EXCEPTION 'refusing rollback: 0006_print_profile_approval_refs.sql is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_composition_migrations.applied WHERE file > '0006_print_profile_approval_refs.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later migration is still applied; roll it back first';
  END IF;
  LOCK TABLE vynvori_composition.print_profiles IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_composition.print_profiles
              WHERE supplier_approved OR status = 'supplier_approved' OR approval_ref IS NOT NULL OR approval_sha256 IS NOT NULL) THEN
    RAISE EXCEPTION 'refusing rollback: a supplier-approved profile version exists; approvals are restored from backup, never deleted';
  END IF;
  ALTER TABLE vynvori_composition.print_profiles
    DROP CONSTRAINT print_profiles_v2_definition_agrees,
    DROP CONSTRAINT print_profiles_approved_is_v2,
    DROP CONSTRAINT print_profiles_approval_evidence,
    DROP CONSTRAINT print_profiles_approval_agrees,
    DROP CONSTRAINT print_profiles_status_v2;
  ALTER TABLE vynvori_composition.print_profiles
    DROP COLUMN approval_sha256,
    DROP COLUMN approval_ref;
  -- The 0001 checks, word for word, under the names PostgreSQL gave the inline column CHECKs.
  ALTER TABLE vynvori_composition.print_profiles
    ADD CONSTRAINT print_profiles_status_check CHECK (status IN ('synthetic_unapproved', 'draft_unapproved')),
    ADD CONSTRAINT print_profiles_supplier_approved_check CHECK (supplier_approved = false);
  DELETE FROM vynvori_composition_migrations.applied WHERE file = '0006_print_profile_approval_refs.sql';
END
$rollback$;
