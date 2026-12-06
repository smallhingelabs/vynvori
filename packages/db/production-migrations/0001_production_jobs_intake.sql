-- 0001_production_jobs_intake (ADR-0030 D9, D10; M4 S8 under a one-time grant; reconciliation C-02, R1). Production journal
-- number 0001 and advisory-lock key (742110, 6) were allocated to M4 S8 by Root on 2026-12-06 12:55Z. M5 owns this journal
-- after 0001. Additive: creates schema vynvori_production, two tables, two SECURITY DEFINER functions and their guards. It reads
-- (never alters) vynvori_identity and vynvori_composition through foreign keys. No GRANT, no role, no owner change; the only
-- REVOKE is function-level FROM PUBLIC. No data and no defaulted value.
--
-- Print safety is structural (D9): a job can hold only pending_asset_verification, cancelled_before_release or
-- production_exception, so no row can be released to a partner until M5 relaxes the CHECK by its own migration. The C-09 graph
-- gap stands: no function here moves a job to production_exception (PLANE_E_GRAPH has no edge from pending_asset_verification).
--
-- The runtime role gets no direct write (C-02, R1): a BEFORE trigger admits an INSERT only when current_user is the OWNER of
-- intake_production_job and an UPDATE only when it is the OWNER of cancel_production_jobs_before_release, compared by name and
-- failing CLOSED if the function is missing, so a role mis-granted INSERT or UPDATE still cannot write a job. The rollout re-owns
-- both functions to a dedicated NOLOGIN role and grants EXECUTE to one caller role (founder-executed, never in a migration).
CREATE SCHEMA vynvori_production;

CREATE FUNCTION vynvori_production.reject_mutation() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  RAISE EXCEPTION 'vynvori_production.% is append-only', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END
$fn$;

CREATE TABLE vynvori_production.production_jobs (
  id uuid PRIMARY KEY,
  medusa_order_id text NOT NULL CHECK (medusa_order_id ~ '^[A-Za-z0-9_]{1,128}$'),
  medusa_line_item_id text NOT NULL CHECK (medusa_line_item_id ~ '^[A-Za-z0-9_]{1,128}$'),
  owner_user_id uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  storefront_id text NOT NULL CHECK (storefront_id ~ '^[a-z][a-z0-9-]{1,30}$'),
  -- The verified commerce quote (vynvori_commerce, a separate journal: referenced by id, not by a cross-journal foreign key).
  quote_id uuid NOT NULL,
  composition_id uuid NOT NULL,
  composition_version_id uuid NOT NULL,
  scene_sha256 text NOT NULL CHECK (scene_sha256 ~ '^[a-f0-9]{64}$'),
  print_profile_id text NOT NULL,
  print_profile_version text NOT NULL,
  state text NOT NULL CHECK (state IN ('pending_asset_verification', 'cancelled_before_release', 'production_exception')),
  state_reason text NULL CHECK (state_reason IS NULL OR state_reason ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  state_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT production_jobs_order_line UNIQUE (medusa_order_id, medusa_line_item_id),
  -- A signed quote prices ONE garment: it can never back a second job on another order or line (security review M4).
  CONSTRAINT production_jobs_quote_once UNIQUE (quote_id),
  CONSTRAINT production_jobs_reason CHECK ((state = 'pending_asset_verification') = (state_reason IS NULL)),
  CONSTRAINT production_jobs_version FOREIGN KEY (composition_id, composition_version_id)
    REFERENCES vynvori_composition.composition_versions(composition_id, id) ON DELETE RESTRICT,
  CONSTRAINT production_jobs_profile FOREIGN KEY (print_profile_id, print_profile_version)
    REFERENCES vynvori_composition.print_profiles(profile_id, version) ON DELETE RESTRICT
);
CREATE INDEX production_jobs_pending ON vynvori_production.production_jobs (created_at) WHERE state = 'pending_asset_verification';

-- Append-only history: every job state a job ever held, in order (D10: history is appended, never erased).
CREATE TABLE vynvori_production.production_job_transitions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  production_job_id uuid NOT NULL REFERENCES vynvori_production.production_jobs(id) ON DELETE RESTRICT,
  from_state text NULL,
  to_state text NOT NULL CHECK (to_state IN ('pending_asset_verification', 'cancelled_before_release', 'production_exception')),
  reason text NULL CHECK (reason IS NULL OR reason ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  recorded_at timestamptz NOT NULL DEFAULT now()
);

-- Name of the owner of a function, or NULL when it is missing (the guards then refuse: fail closed).
CREATE FUNCTION vynvori_production.function_owner(signature text) RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT pg_catalog.pg_get_userbyid(p.proowner)::text FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure(signature)
$fn$;

CREATE FUNCTION vynvori_production.check_job_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE owner_name text := vynvori_production.function_owner('vynvori_production.intake_production_job(uuid,text,text,uuid,text,uuid,uuid,uuid,text,text,text)');
BEGIN
  IF owner_name IS NULL OR owner_name <> current_user::text THEN
    RAISE EXCEPTION 'production_jobs: only intake_production_job may create a job' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.state <> 'pending_asset_verification' OR NEW.state_reason IS NOT NULL THEN
    RAISE EXCEPTION 'production_jobs: a job is always born pending_asset_verification' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE FUNCTION vynvori_production.check_job_update() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE owner_name text := vynvori_production.function_owner('vynvori_production.cancel_production_jobs_before_release(text,text)');
BEGIN
  IF owner_name IS NULL OR owner_name <> current_user::text THEN
    RAISE EXCEPTION 'production_jobs: only cancel_production_jobs_before_release may change a job' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.id, NEW.medusa_order_id, NEW.medusa_line_item_id, NEW.owner_user_id, NEW.storefront_id, NEW.quote_id, NEW.composition_id,
      NEW.composition_version_id, NEW.scene_sha256, NEW.print_profile_id, NEW.print_profile_version, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.medusa_order_id, OLD.medusa_line_item_id, OLD.owner_user_id, OLD.storefront_id, OLD.quote_id, OLD.composition_id,
      OLD.composition_version_id, OLD.scene_sha256, OLD.print_profile_id, OLD.print_profile_version, OLD.created_at) THEN
    RAISE EXCEPTION 'production_jobs: only the state may change' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT (OLD.state = 'pending_asset_verification' AND NEW.state = 'cancelled_before_release') THEN
    RAISE EXCEPTION 'production_jobs: illegal transition % -> %', OLD.state, NEW.state USING ERRCODE = 'check_violation';
  END IF;
  NEW.state_at := now();
  RETURN NEW;
END
$fn$;
CREATE FUNCTION vynvori_production.check_transition_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  -- Birth rows (from_state NULL) only from intake; every other row only from cancel (security review L3: two owners never forge
  -- each other's history). A NULL owner (function missing) never matches, so the guard fails closed.
  IF (NEW.from_state IS NULL AND current_user::text IS DISTINCT FROM vynvori_production.function_owner('vynvori_production.intake_production_job(uuid,text,text,uuid,text,uuid,uuid,uuid,text,text,text)'))
     OR (NEW.from_state IS NOT NULL AND current_user::text IS DISTINCT FROM vynvori_production.function_owner('vynvori_production.cancel_production_jobs_before_release(text,text)')) THEN
    RAISE EXCEPTION 'production_job_transitions: only the production functions record history' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER production_jobs_insert BEFORE INSERT ON vynvori_production.production_jobs
  FOR EACH ROW EXECUTE FUNCTION vynvori_production.check_job_insert();
CREATE TRIGGER production_jobs_update BEFORE UPDATE ON vynvori_production.production_jobs
  FOR EACH ROW EXECUTE FUNCTION vynvori_production.check_job_update();
CREATE TRIGGER production_jobs_no_delete BEFORE DELETE ON vynvori_production.production_jobs
  FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER production_jobs_no_truncate BEFORE TRUNCATE ON vynvori_production.production_jobs
  FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER production_job_transitions_insert BEFORE INSERT ON vynvori_production.production_job_transitions
  FOR EACH ROW EXECUTE FUNCTION vynvori_production.check_transition_insert();
CREATE TRIGGER production_job_transitions_immutable BEFORE UPDATE OR DELETE ON vynvori_production.production_job_transitions
  FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER production_job_transitions_no_truncate BEFORE TRUNCATE ON vynvori_production.production_job_transitions
  FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();

-- The one way to create a job (D9). Idempotent on (order, line): a replay with identical content returns the existing job with
-- created = false; the same (order, line) with ANY different content is refused, never merged.
CREATE FUNCTION vynvori_production.intake_production_job(
  p_job_id uuid, p_medusa_order_id text, p_medusa_line_item_id text, p_owner_user_id uuid, p_storefront_id text, p_quote_id uuid,
  p_composition_id uuid, p_composition_version_id uuid, p_scene_sha256 text, p_print_profile_id text, p_print_profile_version text)
RETURNS TABLE (job_id uuid, created boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE inserted uuid; existing vynvori_production.production_jobs%ROWTYPE;
BEGIN
  -- The definer does not trust its caller (security review M1): the frozen version must belong to this owner and brand, and the
  -- scene hash must be the version's own. A mismatch is a caller bug or forgery, never a job.
  IF NOT EXISTS (
    SELECT 1 FROM vynvori_composition.composition_versions v JOIN vynvori_composition.compositions c ON c.id = v.composition_id
     WHERE v.id = p_composition_version_id AND v.composition_id = p_composition_id AND v.scene_sha256 = p_scene_sha256
       AND c.owner_user_id = p_owner_user_id AND c.storefront_id = p_storefront_id
       AND v.print_profile_id = p_print_profile_id AND v.print_profile_version = p_print_profile_version) THEN
    RAISE EXCEPTION 'intake_production_job: version, owner, brand, scene or profile does not match' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO vynvori_production.production_jobs (id, medusa_order_id, medusa_line_item_id, owner_user_id, storefront_id, quote_id,
    composition_id, composition_version_id, scene_sha256, print_profile_id, print_profile_version, state)
  VALUES (p_job_id, p_medusa_order_id, p_medusa_line_item_id, p_owner_user_id, p_storefront_id, p_quote_id, p_composition_id,
    p_composition_version_id, p_scene_sha256, p_print_profile_id, p_print_profile_version, 'pending_asset_verification')
  ON CONFLICT ON CONSTRAINT production_jobs_order_line DO NOTHING
  RETURNING id INTO inserted;
  IF inserted IS NOT NULL THEN
    INSERT INTO vynvori_production.production_job_transitions (production_job_id, from_state, to_state, reason)
    VALUES (inserted, NULL, 'pending_asset_verification', NULL);
    RETURN QUERY SELECT inserted, true;
    RETURN;
  END IF;
  SELECT * INTO existing FROM vynvori_production.production_jobs j
   WHERE j.medusa_order_id = p_medusa_order_id AND j.medusa_line_item_id = p_medusa_line_item_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'intake_production_job: conflict without a row' USING ERRCODE = 'serialization_failure'; END IF;
  IF (existing.owner_user_id, existing.storefront_id, existing.quote_id, existing.composition_id, existing.composition_version_id,
      existing.scene_sha256, existing.print_profile_id, existing.print_profile_version)
     IS DISTINCT FROM (p_owner_user_id, p_storefront_id, p_quote_id, p_composition_id, p_composition_version_id, p_scene_sha256,
      p_print_profile_id, p_print_profile_version) THEN
    RAISE EXCEPTION 'intake_production_job: this order line already has a different job' USING ERRCODE = 'unique_violation';
  END IF;
  RETURN QUERY SELECT existing.id, false;
END
$fn$;

-- D10: an order canceled or refunded before release cancels every still-pending job of that order, with a coarse reason, and
-- appends the history. Returns the number of jobs it moved; a job already cancelled is left as it is (a late event is a no-op).
CREATE FUNCTION vynvori_production.cancel_production_jobs_before_release(p_medusa_order_id text, p_reason text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE moved integer;
BEGIN
  IF p_reason IS NULL OR p_reason !~ '^[A-Z][A-Z0-9_]{1,63}$' THEN
    RAISE EXCEPTION 'cancel_production_jobs_before_release: a coarse reason is required' USING ERRCODE = 'check_violation';
  END IF;
  WITH changed AS (
    UPDATE vynvori_production.production_jobs j SET state = 'cancelled_before_release', state_reason = p_reason
     WHERE j.medusa_order_id = p_medusa_order_id AND j.state = 'pending_asset_verification'
    RETURNING j.id
  ), logged AS (
    INSERT INTO vynvori_production.production_job_transitions (production_job_id, from_state, to_state, reason)
    SELECT c.id, 'pending_asset_verification', 'cancelled_before_release', p_reason FROM changed c
    RETURNING 1
  )
  SELECT count(*)::integer INTO moved FROM logged;
  RETURN moved;
END
$fn$;

REVOKE ALL ON FUNCTION vynvori_production.intake_production_job(uuid,text,text,uuid,text,uuid,uuid,uuid,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.cancel_production_jobs_before_release(text,text) FROM PUBLIC;
