-- 0003_render_artifact_manifests (M5 S5; ADR-0031 D2, D6, D7 and the S5 addendum; plan section 7 S5). Production journal number 0003,
-- allocated to M5 S5 by Root on 2026-12-20 (registry row owed; the lock key stays (742110, 6); no new key). Additive: four tables, the
-- guards that make them append-only, and five SECURITY DEFINER functions. It alters no table of 0001 or 0002 and nothing in
-- vynvori_identity or vynvori_composition (it reads them through foreign keys and inside its functions). No GRANT, no role, no owner
-- change, no seed and no defaulted value; the only REVOKEs are function-level FROM PUBLIC.
--
-- WHAT IT IS. render_artifact_manifests holds one immutable row per (production job, render idempotency key): the measured facts of one
-- rendered artifact (print master or QA proof), the bindings the approval will later compare (scene, profile definition and preflight
-- report hashes) and the artifact's SHA-256 and size. The bytes live in a private write-once object whose key is a pure function of
-- the variant and the SHA-256 (packages/commerce/src/production-storage.ts); no key, user id or URL is stored here. Lineage rows link a
-- manifest to the customer originals and derivatives it was built from; a pair row links a QA proof to its print master. Proof grants
-- are owner-checked, single-use and short-lived (the M3 C6 pattern, ADR-0022 D4): only the SHA-256 of the token is stored.
--
-- WHO WRITES IT. Only the definers below. Every insert guard admits a row only while current_user owns the function that is meant to
-- write that table (compared by name, failing CLOSED when the function is missing), so a role that merely holds INSERT, UPDATE,
-- pg_write_all_data or superuser is refused once the rollout re-owns the functions to a dedicated NOLOGIN role and grants EXECUTE to
-- one caller role (founder-executed, never in a migration). Each guard is ENABLE ALWAYS: it fires under session_replication_role = replica.
--
-- WHAT IT REFUSES. A manifest whose storefront, composition version, scene hash, profile version or profile definition hash is not the
-- job's own; one whose original hashes are not exactly the frozen version's source assets; a job already cancelled before release; a
-- replay under the same key with a different artifact hash (REPLAY_HASH_MISMATCH) or any other different content. A grant is issued
-- only for a rendered QA proof of a job the caller owns (anything else is simply "no row": no cross-owner oracle); a print master can
-- never be granted. Every comparison is NULL-safe: a CHECK or IF that evaluates to NULL passes in PostgreSQL, so each one uses
-- IS DISTINCT FROM or COALESCE.
CREATE TABLE vynvori_production.render_artifact_manifests (
  id uuid PRIMARY KEY,
  production_job_id uuid NOT NULL REFERENCES vynvori_production.production_jobs(id) ON DELETE RESTRICT,
  storefront_id text NOT NULL CHECK (storefront_id ~ '^[a-z][a-z0-9-]{1,30}$'),
  output_variant text NOT NULL CHECK (output_variant IN ('print_master', 'qa_proof')),
  composition_version_id uuid NOT NULL,
  scene_sha256 text NOT NULL CHECK (scene_sha256 ~ '^[a-f0-9]{64}$'),
  print_profile_id text NOT NULL,
  print_profile_version text NOT NULL,
  profile_definition_sha256 text NOT NULL CHECK (profile_definition_sha256 ~ '^[a-f0-9]{64}$'),
  preflight_report_sha256 text NOT NULL CHECK (preflight_report_sha256 ~ '^[a-f0-9]{64}$'),
  render_idempotency_key text NOT NULL CHECK (render_idempotency_key ~ '^[a-f0-9]{64}$'),
  engine_version text NOT NULL CHECK (engine_version ~ '^[A-Za-z0-9._+-]{1,64}$'),
  render_state text NOT NULL CHECK (render_state IN ('rendered', 'blocked')),
  artifact_sha256 text NOT NULL CHECK (artifact_sha256 ~ '^[a-f0-9]{64}$'),
  artifact_bytes bigint NOT NULL CHECK (artifact_bytes > 0),
  px_width integer NOT NULL CHECK (px_width > 0),
  px_height integer NOT NULL CHECK (px_height > 0),
  width_mm double precision NOT NULL CHECK (width_mm > 0),
  height_mm double precision NOT NULL CHECK (height_mm > 0),
  has_alpha boolean NOT NULL,
  colour_profile text NOT NULL CHECK (colour_profile IN ('srgb', 'icc')),
  coverage_ppm integer NOT NULL CHECK (coverage_ppm BETWEEN 0 AND 1000000),
  raster_layers jsonb NOT NULL CHECK (jsonb_typeof(raster_layers) = 'array'),
  asset_facts jsonb NOT NULL CHECK (jsonb_typeof(asset_facts) = 'array'),
  warnings jsonb NOT NULL CHECK (jsonb_typeof(warnings) = 'array'),
  hard_errors jsonb NOT NULL CHECK (jsonb_typeof(hard_errors) = 'array'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT render_manifests_job_key UNIQUE (production_job_id, render_idempotency_key),
  -- COALESCE: a jsonb array always has a length here (the column CHECK above), but a NULL must never read as "not false".
  CONSTRAINT render_manifests_state CHECK ((render_state = 'blocked') = COALESCE(jsonb_array_length(hard_errors) > 0, false))
);
CREATE INDEX render_manifests_job ON vynvori_production.render_artifact_manifests (production_job_id, output_variant);
CREATE INDEX render_manifests_artifact ON vynvori_production.render_artifact_manifests (artifact_sha256);

CREATE TABLE vynvori_production.render_artifact_lineage (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  manifest_id uuid NOT NULL REFERENCES vynvori_production.render_artifact_manifests(id) ON DELETE RESTRICT,
  relation text NOT NULL CHECK (relation IN ('original', 'derivative')),
  ref_sha256 text NOT NULL CHECK (ref_sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT render_lineage_once UNIQUE (manifest_id, relation, ref_sha256)
);

CREATE TABLE vynvori_production.render_manifest_pairs (
  proof_manifest_id uuid PRIMARY KEY REFERENCES vynvori_production.render_artifact_manifests(id) ON DELETE RESTRICT,
  master_manifest_id uuid NOT NULL UNIQUE REFERENCES vynvori_production.render_artifact_manifests(id) ON DELETE RESTRICT,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT render_pairs_distinct CHECK (proof_manifest_id <> master_manifest_id)
);

CREATE TABLE vynvori_production.render_proof_grants (
  grant_id uuid PRIMARY KEY,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  manifest_id uuid NOT NULL REFERENCES vynvori_production.render_artifact_manifests(id) ON DELETE RESTRICT,
  owner_user_id uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  redeemed_at timestamptz NULL,
  CONSTRAINT render_proof_grants_expiry CHECK (expires_at > issued_at)
);

-- ---- guards (function_owner and reject_mutation come from 0001) --------------------------------------------------------------------
CREATE FUNCTION vynvori_production.check_render_manifest_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF current_user::text IS DISTINCT FROM vynvori_production.function_owner('vynvori_production.record_render_manifest(uuid,text,text,uuid,text,text,text,text,text,text,text,text,bigint,integer,integer,double precision,double precision,boolean,text,integer,jsonb,jsonb,jsonb,jsonb,text[],text[])') THEN
    RAISE EXCEPTION 'render manifests: only record_render_manifest may write them' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE FUNCTION vynvori_production.check_render_pair_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF current_user::text IS DISTINCT FROM vynvori_production.function_owner('vynvori_production.link_render_manifests(uuid,uuid)') THEN
    RAISE EXCEPTION 'render_manifest_pairs: only link_render_manifests may write them' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE FUNCTION vynvori_production.check_render_grant_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF current_user::text IS DISTINCT FROM vynvori_production.function_owner('vynvori_production.issue_render_proof_grant(uuid,text,uuid,uuid,integer)') THEN
    RAISE EXCEPTION 'render_proof_grants: only issue_render_proof_grant may create a grant' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.redeemed_at IS NOT NULL THEN
    RAISE EXCEPTION 'render_proof_grants: a grant is born unredeemed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE FUNCTION vynvori_production.check_render_grant_update() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF current_user::text IS DISTINCT FROM vynvori_production.function_owner('vynvori_production.consume_render_proof_grant(text,uuid,uuid)') THEN
    RAISE EXCEPTION 'render_proof_grants: only consume_render_proof_grant may redeem a grant' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.grant_id, NEW.token_hash, NEW.manifest_id, NEW.owner_user_id, NEW.issued_at, NEW.expires_at)
     IS DISTINCT FROM (OLD.grant_id, OLD.token_hash, OLD.manifest_id, OLD.owner_user_id, OLD.issued_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'render_proof_grants: only redeemed_at may change' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.redeemed_at IS NOT NULL OR NEW.redeemed_at IS NULL THEN
    RAISE EXCEPTION 'render_proof_grants: redeemed_at moves once, from NULL to a time' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER render_manifests_insert BEFORE INSERT ON vynvori_production.render_artifact_manifests FOR EACH ROW EXECUTE FUNCTION vynvori_production.check_render_manifest_insert();
CREATE TRIGGER render_manifests_immutable BEFORE UPDATE OR DELETE ON vynvori_production.render_artifact_manifests FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER render_manifests_no_truncate BEFORE TRUNCATE ON vynvori_production.render_artifact_manifests FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER render_lineage_insert BEFORE INSERT ON vynvori_production.render_artifact_lineage FOR EACH ROW EXECUTE FUNCTION vynvori_production.check_render_manifest_insert();
CREATE TRIGGER render_lineage_immutable BEFORE UPDATE OR DELETE ON vynvori_production.render_artifact_lineage FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER render_lineage_no_truncate BEFORE TRUNCATE ON vynvori_production.render_artifact_lineage FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER render_pairs_insert BEFORE INSERT ON vynvori_production.render_manifest_pairs FOR EACH ROW EXECUTE FUNCTION vynvori_production.check_render_pair_insert();
CREATE TRIGGER render_pairs_immutable BEFORE UPDATE OR DELETE ON vynvori_production.render_manifest_pairs FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER render_pairs_no_truncate BEFORE TRUNCATE ON vynvori_production.render_manifest_pairs FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER render_grants_insert BEFORE INSERT ON vynvori_production.render_proof_grants FOR EACH ROW EXECUTE FUNCTION vynvori_production.check_render_grant_insert();
CREATE TRIGGER render_grants_update BEFORE UPDATE ON vynvori_production.render_proof_grants FOR EACH ROW EXECUTE FUNCTION vynvori_production.check_render_grant_update();
CREATE TRIGGER render_grants_no_delete BEFORE DELETE ON vynvori_production.render_proof_grants FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER render_grants_no_truncate BEFORE TRUNCATE ON vynvori_production.render_proof_grants FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
ALTER TABLE vynvori_production.render_artifact_manifests ENABLE ALWAYS TRIGGER render_manifests_insert, ENABLE ALWAYS TRIGGER render_manifests_immutable, ENABLE ALWAYS TRIGGER render_manifests_no_truncate;
ALTER TABLE vynvori_production.render_artifact_lineage ENABLE ALWAYS TRIGGER render_lineage_insert, ENABLE ALWAYS TRIGGER render_lineage_immutable, ENABLE ALWAYS TRIGGER render_lineage_no_truncate;
ALTER TABLE vynvori_production.render_manifest_pairs ENABLE ALWAYS TRIGGER render_pairs_insert, ENABLE ALWAYS TRIGGER render_pairs_immutable, ENABLE ALWAYS TRIGGER render_pairs_no_truncate;
ALTER TABLE vynvori_production.render_proof_grants ENABLE ALWAYS TRIGGER render_grants_insert, ENABLE ALWAYS TRIGGER render_grants_update, ENABLE ALWAYS TRIGGER render_grants_no_delete, ENABLE ALWAYS TRIGGER render_grants_no_truncate;

-- ---- the one writer of manifests and lineage ---------------------------------------------------------------------------------------
-- Idempotent on (job, render key): identical content returns the existing manifest with created = false. The same key with a different
-- artifact hash is REPLAY_HASH_MISMATCH and with any other different content REPLAY_CONTENT_MISMATCH, both unique_violation; nothing is
-- ever merged or overwritten. The definer does not trust its caller: the job's own row decides the storefront, version, scene and
-- profile, and the original hashes must be exactly the frozen version's source assets (sorted, unique).
CREATE FUNCTION vynvori_production.record_render_manifest(
  p_job_id uuid, p_output_variant text, p_storefront_id text, p_composition_version_id uuid, p_scene_sha256 text, p_profile_id text,
  p_profile_version text, p_profile_definition_sha256 text, p_preflight_report_sha256 text, p_render_key text, p_engine_version text,
  p_artifact_sha256 text, p_artifact_bytes bigint, p_px_width integer, p_px_height integer, p_width_mm double precision,
  p_height_mm double precision, p_has_alpha boolean, p_colour_profile text, p_coverage_ppm integer, p_raster_layers jsonb,
  p_asset_facts jsonb, p_warnings jsonb, p_hard_errors jsonb, p_originals text[], p_derivatives text[])
RETURNS TABLE (manifest_id uuid, created boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  job vynvori_production.production_jobs%ROWTYPE;
  existing vynvori_production.render_artifact_manifests%ROWTYPE;
  sources text[]; new_id uuid; state text;
BEGIN
  SELECT * INTO job FROM vynvori_production.production_jobs j WHERE j.id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'record_render_manifest: unknown production job' USING ERRCODE = 'foreign_key_violation'; END IF;
  IF job.state = 'cancelled_before_release' THEN
    RAISE EXCEPTION 'record_render_manifest: the job was cancelled before release' USING ERRCODE = 'check_violation';
  END IF;
  IF (job.storefront_id, job.composition_version_id, job.scene_sha256, job.print_profile_id, job.print_profile_version)
     IS DISTINCT FROM (p_storefront_id, p_composition_version_id, p_scene_sha256, p_profile_id, p_profile_version) THEN
    RAISE EXCEPTION 'record_render_manifest: storefront, version, scene or profile is not the job''s own' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vynvori_composition.print_profiles pp
                  WHERE pp.profile_id = job.print_profile_id AND pp.version = job.print_profile_version AND pp.definition_sha256 = p_profile_definition_sha256) THEN
    RAISE EXCEPTION 'record_render_manifest: the profile definition hash is not the stored one' USING ERRCODE = 'check_violation';
  END IF;
  SELECT ARRAY(SELECT d.h FROM (SELECT DISTINCT u AS h FROM unnest(v.source_asset_sha256) AS u) d ORDER BY d.h COLLATE "C") INTO sources
    FROM vynvori_composition.composition_versions v WHERE v.id = job.composition_version_id;
  IF p_originals IS DISTINCT FROM sources THEN
    RAISE EXCEPTION 'record_render_manifest: originals are not the frozen version''s source assets' USING ERRCODE = 'check_violation';
  END IF;
  IF p_derivatives IS NULL OR EXISTS (SELECT 1 FROM unnest(p_derivatives) AS d WHERE d IS NULL OR d !~ '^[a-f0-9]{64}$') THEN
    RAISE EXCEPTION 'record_render_manifest: derivative hashes must be SHA-256 hex' USING ERRCODE = 'check_violation';
  END IF;
  IF p_derivatives IS DISTINCT FROM ARRAY(SELECT d.h FROM (SELECT DISTINCT u AS h FROM unnest(p_derivatives) AS u) d ORDER BY d.h COLLATE "C") THEN
    RAISE EXCEPTION 'record_render_manifest: derivative hashes must be sorted and unique' USING ERRCODE = 'check_violation';
  END IF;
  -- A proof always carries the trim and safe-margin overlay, so its bytes can never equal the master's. The row lock above serialises
  -- concurrent records of one job, so this check cannot be raced by recording the other variant at the same moment.
  IF EXISTS (SELECT 1 FROM vynvori_production.render_artifact_manifests o
              WHERE o.production_job_id = p_job_id AND o.artifact_sha256 = p_artifact_sha256 AND o.output_variant IS DISTINCT FROM p_output_variant) THEN
    RAISE EXCEPTION 'record_render_manifest: a proof and a master of one job cannot share an artifact hash' USING ERRCODE = 'check_violation';
  END IF;
  IF p_hard_errors IS NULL OR jsonb_typeof(p_hard_errors) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'record_render_manifest: hard errors must be an array' USING ERRCODE = 'check_violation';
  END IF;
  state := CASE WHEN jsonb_array_length(p_hard_errors) > 0 THEN 'blocked' ELSE 'rendered' END;

  INSERT INTO vynvori_production.render_artifact_manifests (id, production_job_id, storefront_id, output_variant, composition_version_id, scene_sha256,
    print_profile_id, print_profile_version, profile_definition_sha256, preflight_report_sha256, render_idempotency_key, engine_version, render_state,
    artifact_sha256, artifact_bytes, px_width, px_height, width_mm, height_mm, has_alpha, colour_profile, coverage_ppm, raster_layers, asset_facts,
    warnings, hard_errors)
  VALUES (gen_random_uuid(), p_job_id, job.storefront_id, p_output_variant, job.composition_version_id, job.scene_sha256, job.print_profile_id,
    job.print_profile_version, p_profile_definition_sha256, p_preflight_report_sha256, p_render_key, p_engine_version, state, p_artifact_sha256,
    p_artifact_bytes, p_px_width, p_px_height, p_width_mm, p_height_mm, p_has_alpha, p_colour_profile, p_coverage_ppm, p_raster_layers, p_asset_facts,
    p_warnings, p_hard_errors)
  ON CONFLICT ON CONSTRAINT render_manifests_job_key DO NOTHING
  RETURNING id INTO new_id;
  IF new_id IS NOT NULL THEN
    INSERT INTO vynvori_production.render_artifact_lineage (manifest_id, relation, ref_sha256)
      SELECT new_id, 'original', o FROM unnest(p_originals) AS o
      UNION ALL SELECT new_id, 'derivative', d FROM unnest(p_derivatives) AS d;
    RETURN QUERY SELECT new_id, true;
    RETURN;
  END IF;

  SELECT * INTO existing FROM vynvori_production.render_artifact_manifests m
   WHERE m.production_job_id = p_job_id AND m.render_idempotency_key = p_render_key;
  IF NOT FOUND THEN RAISE EXCEPTION 'record_render_manifest: conflict without a row' USING ERRCODE = 'serialization_failure'; END IF;
  IF existing.artifact_sha256 IS DISTINCT FROM p_artifact_sha256 THEN
    RAISE EXCEPTION 'REPLAY_HASH_MISMATCH: this render key already holds a different artifact' USING ERRCODE = 'unique_violation';
  END IF;
  IF (existing.output_variant, existing.profile_definition_sha256, existing.preflight_report_sha256, existing.engine_version, existing.render_state,
      existing.artifact_bytes, existing.px_width, existing.px_height, existing.width_mm, existing.height_mm, existing.has_alpha, existing.colour_profile,
      existing.coverage_ppm, existing.raster_layers, existing.asset_facts, existing.warnings, existing.hard_errors)
     IS DISTINCT FROM (p_output_variant, p_profile_definition_sha256, p_preflight_report_sha256, p_engine_version, state, p_artifact_bytes, p_px_width,
      p_px_height, p_width_mm, p_height_mm, p_has_alpha, p_colour_profile, p_coverage_ppm, p_raster_layers, p_asset_facts, p_warnings, p_hard_errors)
     OR (SELECT COALESCE(array_agg(l.ref_sha256 ORDER BY l.ref_sha256 COLLATE "C") FILTER (WHERE l.relation = 'original'), ARRAY[]::text[])
           FROM vynvori_production.render_artifact_lineage l WHERE l.manifest_id = existing.id) IS DISTINCT FROM p_originals
     OR (SELECT COALESCE(array_agg(l.ref_sha256 ORDER BY l.ref_sha256 COLLATE "C") FILTER (WHERE l.relation = 'derivative'), ARRAY[]::text[])
           FROM vynvori_production.render_artifact_lineage l WHERE l.manifest_id = existing.id) IS DISTINCT FROM p_derivatives THEN
    RAISE EXCEPTION 'REPLAY_CONTENT_MISMATCH: this render key already holds a different manifest' USING ERRCODE = 'unique_violation';
  END IF;
  RETURN QUERY SELECT existing.id, false;
END
$fn$;

-- Links a QA proof to the print master it was rendered beside: same job, scene, version, profile (and definition hash) and engine, one
-- proof and one master per pair. Idempotent; a proof or master already paired with something else is unique_violation.
CREATE FUNCTION vynvori_production.link_render_manifests(p_proof_id uuid, p_master_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE proof vynvori_production.render_artifact_manifests%ROWTYPE; master vynvori_production.render_artifact_manifests%ROWTYPE; inserted uuid; paired uuid;
BEGIN
  SELECT * INTO proof FROM vynvori_production.render_artifact_manifests m WHERE m.id = p_proof_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'link_render_manifests: unknown proof manifest' USING ERRCODE = 'foreign_key_violation'; END IF;
  SELECT * INTO master FROM vynvori_production.render_artifact_manifests m WHERE m.id = p_master_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'link_render_manifests: unknown master manifest' USING ERRCODE = 'foreign_key_violation'; END IF;
  IF proof.output_variant IS DISTINCT FROM 'qa_proof' OR master.output_variant IS DISTINCT FROM 'print_master'
     OR (proof.production_job_id, proof.composition_version_id, proof.scene_sha256, proof.print_profile_id, proof.print_profile_version,
         proof.profile_definition_sha256, proof.engine_version)
        IS DISTINCT FROM (master.production_job_id, master.composition_version_id, master.scene_sha256, master.print_profile_id,
         master.print_profile_version, master.profile_definition_sha256, master.engine_version) THEN
    RAISE EXCEPTION 'link_render_manifests: not a proof and master of the same job, scene, profile and engine' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO vynvori_production.render_manifest_pairs (proof_manifest_id, master_manifest_id) VALUES (p_proof_id, p_master_id)
  ON CONFLICT (proof_manifest_id) DO NOTHING RETURNING proof_manifest_id INTO inserted;
  IF inserted IS NOT NULL THEN RETURN true; END IF;
  SELECT pr.master_manifest_id INTO paired FROM vynvori_production.render_manifest_pairs pr WHERE pr.proof_manifest_id = p_proof_id;
  IF paired IS DISTINCT FROM p_master_id THEN
    RAISE EXCEPTION 'link_render_manifests: this proof is already paired with another master' USING ERRCODE = 'unique_violation';
  END IF;
  RETURN false;
END
$fn$;

-- ---- proof grants (M3 C6 pattern, ADR-0022 D4) -----------------------------------------------------------------------------------
-- A grant is issued only for a RENDERED QA PROOF of a job the caller owns; any other manifest (a print master, a blocked render, a
-- foreign owner, an unknown id) returns no row, the same answer for all, so nothing here is an oracle. The expiry is the database's
-- clock plus the caller's TTL in whole seconds; the TTL is a founder value and there is no default (unset closes in the caller).
CREATE FUNCTION vynvori_production.issue_render_proof_grant(p_grant_id uuid, p_token_hash text, p_manifest_id uuid, p_owner_user_id uuid, p_ttl_seconds integer)
RETURNS TABLE (grant_id uuid, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE issued timestamptz := clock_timestamp(); new_grant uuid; new_expiry timestamptz;
BEGIN
  IF p_ttl_seconds IS NULL OR p_ttl_seconds < 1 THEN
    RAISE EXCEPTION 'issue_render_proof_grant: a positive TTL in seconds is required' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM vynvori_production.render_artifact_manifests m JOIN vynvori_production.production_jobs j ON j.id = m.production_job_id
     WHERE m.id = p_manifest_id AND m.output_variant = 'qa_proof' AND m.render_state = 'rendered'
       AND j.owner_user_id = p_owner_user_id AND j.state <> 'cancelled_before_release'
       AND NOT EXISTS (SELECT 1 FROM vynvori_production.render_artifact_manifests x WHERE x.artifact_sha256 = m.artifact_sha256 AND x.output_variant = 'print_master')) THEN
    RETURN;
  END IF;
  INSERT INTO vynvori_production.render_proof_grants AS g (grant_id, token_hash, manifest_id, owner_user_id, issued_at, expires_at)
    VALUES (p_grant_id, p_token_hash, p_manifest_id, p_owner_user_id, issued, issued + pg_catalog.make_interval(secs => p_ttl_seconds))
    RETURNING g.grant_id, g.expires_at INTO new_grant, new_expiry;
  RETURN QUERY SELECT new_grant, new_expiry;
END
$fn$;

-- Read-only check of every redeem condition (nothing consumed); consume repeats the SAME conditions in one atomic UPDATE, so a
-- different principal presenting a leaked token gets nothing and leaves the grant spendable, and concurrent redeems have one winner.
CREATE FUNCTION vynvori_production.validate_render_proof_grant(p_token_hash text, p_manifest_id uuid, p_owner_user_id uuid)
RETURNS TABLE (artifact_sha256 text, artifact_bytes bigint)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT m.artifact_sha256, m.artifact_bytes
    FROM vynvori_production.render_proof_grants g
    JOIN vynvori_production.render_artifact_manifests m ON m.id = g.manifest_id
    JOIN vynvori_production.production_jobs j ON j.id = m.production_job_id
   WHERE g.token_hash = p_token_hash AND g.manifest_id = p_manifest_id AND g.owner_user_id = p_owner_user_id
     AND g.redeemed_at IS NULL AND g.expires_at > clock_timestamp()
     AND m.output_variant = 'qa_proof' AND m.render_state = 'rendered' AND j.owner_user_id = p_owner_user_id AND j.state <> 'cancelled_before_release'
$fn$;
CREATE FUNCTION vynvori_production.consume_render_proof_grant(p_token_hash text, p_manifest_id uuid, p_owner_user_id uuid)
RETURNS TABLE (artifact_sha256 text, artifact_bytes bigint)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  UPDATE vynvori_production.render_proof_grants g SET redeemed_at = clock_timestamp()
    FROM vynvori_production.render_artifact_manifests m, vynvori_production.production_jobs j
   WHERE m.id = g.manifest_id AND j.id = m.production_job_id
     AND g.token_hash = p_token_hash AND g.manifest_id = p_manifest_id AND g.owner_user_id = p_owner_user_id
     AND g.redeemed_at IS NULL AND g.expires_at > clock_timestamp()
     AND m.output_variant = 'qa_proof' AND m.render_state = 'rendered' AND j.owner_user_id = p_owner_user_id AND j.state <> 'cancelled_before_release'
  RETURNING m.artifact_sha256, m.artifact_bytes
$fn$;

REVOKE ALL ON FUNCTION vynvori_production.record_render_manifest(uuid,text,text,uuid,text,text,text,text,text,text,text,text,bigint,integer,integer,double precision,double precision,boolean,text,integer,jsonb,jsonb,jsonb,jsonb,text[],text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.link_render_manifests(uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.issue_render_proof_grant(uuid,text,uuid,uuid,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.validate_render_proof_grant(text,uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.consume_render_proof_grant(text,uuid,uuid) FROM PUBLIC;
