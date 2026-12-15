-- 0002_print_profile_approvals (M5 S2; ADR-0031 D2 and the S2 addendum; plan section 7 S2). Production journal number 0002, reserved for
-- M5 S2 by Root on 2026-12-10 (the lock key stays (742110, 6); no new key). Additive: one append-only table, two guard functions, one
-- SECURITY DEFINER command and one read function. It alters no table of 0001 and nothing in vynvori_identity or vynvori_composition (it
-- reads composition.print_profiles through a foreign key and in its functions). No GRANT, no role, no owner change, no seed and no
-- default value; the only REVOKEs are function-level FROM PUBLIC. It needs composition 0006 (approval_ref, approval_sha256); the first
-- statement refuses to run without it.
--
-- WHAT IT IS. A stored print profile version is immutable (composition print_profiles_immutable), so supplier approval is NOT a flag on
-- that row. It is an append-only fact here: ONE 'approve' row (seq 1) and at most ONE later 'revoke' row (seq 2) per profile version,
-- each bound to the SHA-256 of the exact stored definition. A revoked version stays revoked: re-approving needs a new profile version
-- and a new supplier sign-off. Editing a profile is impossible (new version), and a different hash can never reuse an approval.
--
-- WHO WRITES IT. Only record_print_profile_approval, a founder-executed command that takes the supplier sign-off evidence (a reference
-- and the SHA-256 of the signed document). It is never a migration seed and no migration or test fixture inserts an approval. The
-- insert guard admits a row only while current_user owns that function (compared by name, failing CLOSED when the function is missing),
-- so a role that merely holds INSERT, pg_write_all_data or superuser is refused once the rollout re-owns the function to its dedicated
-- NOLOGIN owner and grants EXECUTE to one caller role (founder-executed, never in a migration). The guard also re-reads the stored
-- profile and refuses an approval whose hash, status or approval references do not match it, an approval of an incomplete definition
-- (every required key, all twelve check classes), and a revoke without an approve. All guards are ENABLE ALWAYS: they fire under
-- session_replication_role = replica too.
--
-- WHAT IT MEANS. print_profile_release_eligible(profile_id, version) is true only when the stored version is supplier_approved and
-- complete, an approve row bound to its exact hash and references exists, and no revoke row exists. Production release (S6) and the
-- quote gate must call it; the composition print_release_eligible column stays false for ever (see composition 0006).
DO $guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                  WHERE attrelid = 'vynvori_composition.print_profiles'::pg_catalog.regclass AND attname = 'approval_sha256' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'production 0002 needs composition 0006_print_profile_approval_refs (print_profiles.approval_ref and approval_sha256) first';
  END IF;
END
$guard$;

CREATE TABLE vynvori_production.print_profile_approvals (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  profile_id text NOT NULL,
  version text NOT NULL,
  seq integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('approve', 'revoke')),
  definition_sha256 text NOT NULL CHECK (definition_sha256 ~ '^[a-f0-9]{64}$'),
  supplier_ref text NOT NULL CHECK (supplier_ref ~ '^[A-Za-z0-9._:-]{1,128}$'),
  approval_ref text NOT NULL CHECK (approval_ref ~ '^[A-Za-z0-9._:-]{1,128}$'),
  approval_sha256 text NOT NULL CHECK (approval_sha256 ~ '^[a-f0-9]{64}$'),
  actor_user_id uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  reason text NULL CHECK (reason IS NULL OR (char_length(reason) BETWEEN 1 AND 500)),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT print_profile_approvals_seq_kind CHECK ((seq = 1 AND kind = 'approve') OR (seq = 2 AND kind = 'revoke')),
  CONSTRAINT print_profile_approvals_reason CHECK ((kind = 'revoke') = (reason IS NOT NULL)),
  CONSTRAINT print_profile_approvals_once UNIQUE (profile_id, version, seq),
  CONSTRAINT print_profile_approvals_profile FOREIGN KEY (profile_id, version)
    REFERENCES vynvori_composition.print_profiles(profile_id, version) ON DELETE RESTRICT
);

-- Structural completeness of a stored v2 definition (the TypeScript store validates the full schema before it writes; this is the
-- database-side floor, so a row written around the store still cannot be approved while a required key or a check class is missing).
-- NULL-safe by construction (a NULL here would read as "not false" in an IF and let an incomplete definition through): the whole
-- expression is COALESCEd to false and every set-returning or length helper sits behind a CASE on the JSON type, so a scalar where an
-- array or object belongs is a plain false, never an error and never a NULL.
CREATE FUNCTION vynvori_production.print_profile_definition_complete(def jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT COALESCE(
     def ->> 'schemaVersion' IS NOT DISTINCT FROM 'print-profile.v2'
     AND def ?& ARRAY['profileId', 'version', 'status', 'supplierRef', 'label', 'productFamily', 'zones', 'minEffectivePpi',
                      'minEffectivePpiBasis', 'acceptedFormats', 'colour', 'transparentBackground', 'whiteUnderbase', 'checks',
                      'smallStrokeMinMm', 'approvalRef', 'approvalSha256']
     AND CASE WHEN pg_catalog.jsonb_typeof(def -> 'zones') = 'array' THEN pg_catalog.jsonb_array_length(def -> 'zones') >= 1 ELSE false END
     AND CASE WHEN pg_catalog.jsonb_typeof(def -> 'acceptedFormats') = 'array' THEN pg_catalog.jsonb_array_length(def -> 'acceptedFormats') >= 1 ELSE false END
     AND CASE WHEN pg_catalog.jsonb_typeof(def -> 'checks') = 'object' THEN
           (SELECT pg_catalog.count(*) FROM pg_catalog.jsonb_object_keys(def -> 'checks')) = 12
           AND (SELECT pg_catalog.count(*) FROM pg_catalog.jsonb_object_keys(def -> 'checks') AS k(code)
                 WHERE k.code IN ('ALPHA_MISSING', 'ASSET_HASH_MISSING', 'FONT_UNLICENSED', 'FORMAT_UNSUPPORTED', 'GRADIENT_RISK',
                                  'LAYER_FORBIDDEN_OVERLAP', 'LAYER_OUT_OF_BOUNDS', 'LOW_EFFECTIVE_PPI', 'MISSING_PIXELS', 'OVERSIZE',
                                  'SMALL_STROKE', 'UNDERBASE_NOTE')) = 12
         ELSE false END
     AND pg_catalog.jsonb_typeof(def -> 'minEffectivePpi') = 'number' AND pg_catalog.jsonb_typeof(def -> 'smallStrokeMinMm') = 'number',
     false)
$fn$;

-- INSERT guard (security-critical). Concurrency needs no lock: two writers racing for the same seq collide on the UNIQUE constraint and
-- the loser fails, so an approval is never recorded twice and a revoke is never interleaved with a second approve.
CREATE FUNCTION vynvori_production.print_profile_approval_check() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  owner_name text := vynvori_production.function_owner('vynvori_production.record_print_profile_approval(text,text,text,text,text,text,text,uuid,text)');
  stored vynvori_composition.print_profiles%ROWTYPE;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_production.print_profile_approvals'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF owner_name IS NULL OR owner_name <> current_user::text THEN
    RAISE EXCEPTION 'print_profile_approvals: only record_print_profile_approval may write an approval' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO stored FROM vynvori_composition.print_profiles p WHERE p.profile_id = NEW.profile_id AND p.version = NEW.version;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'print_profile_approvals: unknown profile version' USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF stored.definition_sha256 IS DISTINCT FROM NEW.definition_sha256 THEN
    RAISE EXCEPTION 'print_profile_approvals: the hash is not the stored definition''s' USING ERRCODE = 'check_violation';
  END IF;
  IF stored.status <> 'supplier_approved' OR NOT stored.supplier_approved
     OR stored.approval_ref IS DISTINCT FROM NEW.approval_ref OR stored.approval_sha256 IS DISTINCT FROM NEW.approval_sha256
     OR stored.definition ->> 'supplierRef' IS DISTINCT FROM NEW.supplier_ref THEN
    RAISE EXCEPTION 'print_profile_approvals: the stored version is not supplier_approved with these references' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT vynvori_production.print_profile_definition_complete(stored.definition) THEN
    RAISE EXCEPTION 'print_profile_approvals: the stored definition is incomplete' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.kind = 'revoke' AND NOT EXISTS (
       SELECT 1 FROM vynvori_production.print_profile_approvals a
        WHERE a.profile_id = NEW.profile_id AND a.version = NEW.version AND a.seq = 1 AND a.kind = 'approve'
          AND a.definition_sha256 = NEW.definition_sha256) THEN
    RAISE EXCEPTION 'print_profile_approvals: a revoke needs the approval it revokes' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER print_profile_approvals_insert BEFORE INSERT ON vynvori_production.print_profile_approvals
  FOR EACH ROW EXECUTE FUNCTION vynvori_production.print_profile_approval_check();
CREATE TRIGGER print_profile_approvals_immutable BEFORE UPDATE OR DELETE ON vynvori_production.print_profile_approvals
  FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER print_profile_approvals_no_truncate BEFORE TRUNCATE ON vynvori_production.print_profile_approvals
  FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
ALTER TABLE vynvori_production.print_profile_approvals ENABLE ALWAYS TRIGGER print_profile_approvals_insert;
ALTER TABLE vynvori_production.print_profile_approvals ENABLE ALWAYS TRIGGER print_profile_approvals_immutable;
ALTER TABLE vynvori_production.print_profile_approvals ENABLE ALWAYS TRIGGER print_profile_approvals_no_truncate;

-- The one way to approve or revoke. Idempotent: a replay with identical content returns the existing row with created = false; the same
-- version and kind with ANY different content is refused (unique_violation), never merged. Takes no state, hash or time from the caller
-- that it can read itself: the guard trigger re-reads the stored profile and compares. p_kind 'approve' carries no reason; 'revoke' needs one.
CREATE FUNCTION vynvori_production.record_print_profile_approval(
  p_profile_id text, p_version text, p_kind text, p_definition_sha256 text, p_supplier_ref text, p_approval_ref text,
  p_approval_sha256 text, p_actor_user_id uuid, p_reason text)
RETURNS TABLE (approval_id bigint, created boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE new_seq integer; inserted bigint; existing vynvori_production.print_profile_approvals%ROWTYPE;
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('approve', 'revoke') THEN
    RAISE EXCEPTION 'record_print_profile_approval: kind must be approve or revoke' USING ERRCODE = 'check_violation';
  END IF;
  new_seq := CASE p_kind WHEN 'approve' THEN 1 ELSE 2 END;
  INSERT INTO vynvori_production.print_profile_approvals (profile_id, version, seq, kind, definition_sha256, supplier_ref, approval_ref,
    approval_sha256, actor_user_id, reason)
  VALUES (p_profile_id, p_version, new_seq, p_kind, p_definition_sha256, p_supplier_ref, p_approval_ref, p_approval_sha256, p_actor_user_id, p_reason)
  ON CONFLICT ON CONSTRAINT print_profile_approvals_once DO NOTHING
  RETURNING id INTO inserted;
  IF inserted IS NOT NULL THEN
    RETURN QUERY SELECT inserted, true;
    RETURN;
  END IF;
  SELECT * INTO existing FROM vynvori_production.print_profile_approvals a
   WHERE a.profile_id = p_profile_id AND a.version = p_version AND a.seq = new_seq;
  IF NOT FOUND THEN RAISE EXCEPTION 'record_print_profile_approval: conflict without a row' USING ERRCODE = 'serialization_failure'; END IF;
  IF (existing.kind, existing.definition_sha256, existing.supplier_ref, existing.approval_ref, existing.approval_sha256, existing.actor_user_id, existing.reason)
     IS DISTINCT FROM (p_kind, p_definition_sha256, p_supplier_ref, p_approval_ref, p_approval_sha256, p_actor_user_id, p_reason) THEN
    RAISE EXCEPTION 'record_print_profile_approval: this version already has a different % record', p_kind USING ERRCODE = 'unique_violation';
  END IF;
  RETURN QUERY SELECT existing.id, false;
END
$fn$;

-- The eligibility answer (D2): true only for a supplier-approved, complete version with an approve row bound to its exact hash and
-- references and no revoke row. Anything else, including an unknown version, is false (fail closed).
CREATE FUNCTION vynvori_production.print_profile_release_eligible(p_profile_id text, p_version text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT COALESCE((
    SELECT p.status = 'supplier_approved' AND p.supplier_approved
       AND vynvori_production.print_profile_definition_complete(p.definition)
       AND EXISTS (SELECT 1 FROM vynvori_production.print_profile_approvals a
                    WHERE a.profile_id = p.profile_id AND a.version = p.version AND a.seq = 1 AND a.kind = 'approve'
                      AND a.definition_sha256 = p.definition_sha256 AND a.approval_ref = p.approval_ref AND a.approval_sha256 = p.approval_sha256)
       AND NOT EXISTS (SELECT 1 FROM vynvori_production.print_profile_approvals r
                        WHERE r.profile_id = p.profile_id AND r.version = p.version AND r.seq = 2 AND r.kind = 'revoke')
      FROM vynvori_composition.print_profiles p WHERE p.profile_id = p_profile_id AND p.version = p_version), false)
$fn$;

REVOKE ALL ON FUNCTION vynvori_production.record_print_profile_approval(text,text,text,text,text,text,text,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.print_profile_release_eligible(text,text) FROM PUBLIC;
