-- 0002_staff_grants (ADR-0027, M8a SA2). The ONE shared staff authorization foundation: grants, append-only grant events, append-only
-- audit, and three SECURITY DEFINER functions. M5 (QA, release) and M8a (support) both consume it; neither builds its own.
-- Additive: creates objects in vynvori_support only (the schema comes from 0001). It alters nothing in vynvori_identity; the only
-- link is a foreign key to vynvori_identity.profiles(id), the verified issuer + subject mapping. No email column exists anywhere in
-- this migration: an email address can never link, grant or prove staff authority. No GRANT, no role, no owner change; the only
-- REVOKE is function-level FROM PUBLIC. No rows are inserted: the staff tables start EMPTY and every staff command denies.
--
-- Staff authority is a Vynvori product grant on a verified profile (issuer + subject), never a central claim, never a browser role,
-- never an email or domain (M1a bridge contract, "Refresh, revocation, logout and staff"). Grants are founder-executed through
-- staff_grant_issue / staff_grant_revoke (EXECUTE is granted to nobody by this migration; the founder attaches one dedicated
-- operator role in the SA13 grants proposal). There is NO HTTP route that creates a grant.
--
-- Privilege model B (ADR-0021 pattern, reused). Exactly three functions are SECURITY DEFINER: staff_authorize (the only function
-- the runtime role will ever execute), staff_grant_issue and staff_grant_revoke (operator only). Every function pins
-- search_path = pg_catalog, pg_temp, schema-qualifies every object and uses no dynamic SQL. The three tables accept INSERT only
-- while current_user is the OWNER OF THE MATCHING DEFINER FUNCTION (compared by name through pg_get_userbyid, never a regrole cast),
-- so a role that merely holds INSERT (for example one in pg_write_all_data) is rejected. UPDATE, DELETE and TRUNCATE are rejected
-- for everyone. Rollout must re-own the three functions to a dedicated NOLOGIN, NOSUPERUSER, NOBYPASSRLS, NOCREATEROLE role.
--
-- Decisions (ADR-0027 SA2 section):
--   * Roles follow doc 11. A role is a CEILING, never an implicit grant: a grant lists explicit permissions, each of which must be
--     inside its role's ceiling (CHECK), so a support grant can never carry qa:approve and a QA grant can never carry production:release.
--   * No permission means "mark an asset clean". Cleanliness stays the scan's verdict (ADR-0022, AGENTS rule 7).
--   * Permissions are prefixed by domain (plans reconciliation C-11). `hold:resolve` of the M8a plan is `reconciliation:resolve`.
--   * Authority is read FRESH on every call from committed rows. Revocation is an append-only event and takes effect on the next call.
--   * A caller can never act on a resource whose owner is its own profile (every permission). Absent input means deny.
--   * Step-up: permissions in staff_step_up_permissions() need a step-up marker no older than a caller-supplied maximum age. An
--     unset maximum age DENIES them. The age is a founder value held outside this migration; no default exists here.
--   * Every allowed AND every denied well-formed request writes one audit row inside staff_authorize. The audit survives only if the
--     caller's statement is not inside a transaction that later rolls back: call staff_authorize on its own connection or in autocommit.

-- ---- helpers (IMMUTABLE, no table access) ----------------------------------------------------------------------------------------
CREATE FUNCTION vynvori_support.reject_mutation() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_WHEN <> 'BEFORE' OR TG_TABLE_SCHEMA <> 'vynvori_support' OR TG_OP NOT IN ('UPDATE', 'DELETE', 'TRUNCATE')
     OR (TG_OP = 'TRUNCATE' AND TG_LEVEL <> 'STATEMENT') OR (TG_OP <> 'TRUNCATE' AND TG_LEVEL <> 'ROW') THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RAISE EXCEPTION 'vynvori_support.% is append-only: % rejected', TG_TABLE_NAME, TG_OP USING ERRCODE = 'integrity_constraint_violation';
END
$fn$;

-- The complete permission catalogue. Sorted. Mirrored by STAFF_PERMISSIONS in packages/contracts (a test compares them).
CREATE FUNCTION vynvori_support.staff_permission_catalogue() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT ARRAY['asset:release_quarantine','asset:view_private','billing:view_vendor_cost','case:assign','case:decide','case:escalate',
               'case:read','case:read_evidence','gallery:moderate','production:hold','production:release','qa:approve','qa:review',
               'reconciliation:resolve','remedy:authorize','remedy:execute','shipping:edit_rate_table','staff:admin','support:read']::text[]
$fn$;

-- The maximum permission set a grant of each role may carry. Unknown role -> empty set (nothing may be granted).
CREATE FUNCTION vynvori_support.staff_role_ceiling(p_role text) RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT CASE p_role
    WHEN 'support' THEN ARRAY['case:assign','case:escalate','case:read','case:read_evidence','support:read']::text[]
    WHEN 'qa_reviewer' THEN ARRAY['asset:release_quarantine','asset:view_private','case:decide','case:read','case:read_evidence','production:hold','qa:approve','qa:review']::text[]
    WHEN 'fulfilment_operator' THEN ARRAY['case:read','production:hold','production:release','shipping:edit_rate_table']::text[]
    WHEN 'finance_analyst' THEN ARRAY['billing:view_vendor_cost','case:decide','case:read','case:read_evidence','reconciliation:resolve','remedy:authorize','remedy:execute']::text[]
    WHEN 'administrator' THEN vynvori_support.staff_permission_catalogue()
    ELSE ARRAY[]::text[]
  END
$fn$;

-- Permissions that need a recent step-up marker. A classification, not a number: the maximum age is a founder value.
CREATE FUNCTION vynvori_support.staff_step_up_permissions() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT ARRAY['asset:release_quarantine','production:release','qa:approve','reconciliation:resolve','remedy:authorize','remedy:execute',
               'shipping:edit_rate_table','staff:admin']::text[]
$fn$;

CREATE FUNCTION vynvori_support.staff_text_array_is_set(p_values text[]) RETURNS boolean LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT pg_catalog.array_ndims(p_values) = 1 AND pg_catalog.array_position(p_values, NULL::text) IS NULL
     AND pg_catalog.cardinality(p_values) = (SELECT pg_catalog.count(DISTINCT v) FROM pg_catalog.unnest(p_values) AS v)
$fn$;

-- Same shape as the composition journal's storefront CHECK (ADR-0025): lowercase brand ids only. Never a wildcard.
CREATE FUNCTION vynvori_support.staff_storefronts_valid(p_values text[]) RETURNS boolean LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(p_values) AS v WHERE v !~ '^[a-z][a-z0-9-]{1,30}$')
$fn$;

-- ---- grants (immutable rows) -----------------------------------------------------------------------------------------------------
CREATE TABLE vynvori_support.staff_grants(
  grant_id uuid PRIMARY KEY,
  profile_id uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  role text NOT NULL CONSTRAINT staff_grants_role CHECK (role IN ('support','qa_reviewer','fulfilment_operator','finance_analyst','administrator')),
  permissions text[] NOT NULL,
  storefront_scope text[] NOT NULL,
  policy_version text NOT NULL CONSTRAINT staff_grants_policy_shape CHECK (policy_version ~ '^[A-Za-z0-9._:-]{1,64}$'),
  escalation_contact boolean NOT NULL DEFAULT false,
  valid_from timestamptz NOT NULL,
  valid_until timestamptz NOT NULL,
  issued_by text NOT NULL CONSTRAINT staff_grants_issued_by_shape CHECK (issued_by ~ '^[A-Za-z0-9._:-]{1,128}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT staff_grants_window CHECK (valid_until > valid_from AND valid_from > '-infinity'::timestamptz AND valid_until < 'infinity'::timestamptz),
  CONSTRAINT staff_grants_permissions_shape CHECK (vynvori_support.staff_text_array_is_set(permissions) AND cardinality(permissions) BETWEEN 1 AND 32),
  CONSTRAINT staff_grants_permissions_in_ceiling CHECK (permissions <@ vynvori_support.staff_role_ceiling(role)),
  CONSTRAINT staff_grants_scope_shape CHECK (vynvori_support.staff_text_array_is_set(storefront_scope) AND cardinality(storefront_scope) BETWEEN 1 AND 16
    AND vynvori_support.staff_storefronts_valid(storefront_scope))
);
CREATE INDEX staff_grants_profile ON vynvori_support.staff_grants(profile_id);

-- ---- grant events (append-only): the only way a grant changes state --------------------------------------------------------------
CREATE TABLE vynvori_support.staff_grant_events(
  event_id uuid PRIMARY KEY,
  grant_id uuid NOT NULL REFERENCES vynvori_support.staff_grants(grant_id) ON DELETE RESTRICT,
  event_kind text NOT NULL CONSTRAINT staff_grant_events_kind CHECK (event_kind IN ('granted','revoked')),
  actor_ref text NOT NULL CONSTRAINT staff_grant_events_actor_shape CHECK (actor_ref ~ '^[A-Za-z0-9._:-]{1,128}$'),
  reason_code text NOT NULL CONSTRAINT staff_grant_events_reason_shape CHECK (reason_code ~ '^[a-z][a-z0-9_]{1,63}$'),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT staff_grant_events_once UNIQUE (grant_id, event_kind)
);

-- ---- audit (append-only): one row per allow and per deny -------------------------------------------------------------------------
-- actor_profile_id has NO foreign key on purpose: an attempt by an unknown profile must still be recorded, and audit must never be
-- blocked or cascaded by identity housekeeping. resource_id is an opaque caller reference, never artwork, a secret or an email.
CREATE TABLE vynvori_support.staff_audit(
  audit_id uuid PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_profile_id uuid NOT NULL,
  permission text NOT NULL CONSTRAINT staff_audit_permission_shape CHECK (permission ~ '^[a-z_]{1,32}:[a-z_]{1,48}$'),
  storefront_id text NOT NULL CONSTRAINT staff_audit_storefront_shape CHECK (storefront_id ~ '^[a-z][a-z0-9-]{1,30}$'),
  resource_kind text NOT NULL CONSTRAINT staff_audit_resource_kind_shape CHECK (resource_kind ~ '^[a-z][a-z0-9_]{0,47}$'),
  resource_id text NOT NULL CONSTRAINT staff_audit_resource_id_shape CHECK (resource_id ~ '^[A-Za-z0-9._:/-]{1,128}$'),
  decision text NOT NULL CONSTRAINT staff_audit_decision CHECK (decision IN ('allow','deny')),
  reason_code text NOT NULL CONSTRAINT staff_audit_reason CHECK (reason_code IN ('allowed','no_grant','revoked','not_yet_valid','expired',
    'permission_not_granted','storefront_out_of_scope','self_resource','step_up_unconfigured','step_up_required','step_up_invalid','step_up_stale')),
  grant_id uuid NULL REFERENCES vynvori_support.staff_grants(grant_id) ON DELETE RESTRICT,
  policy_version text NULL CONSTRAINT staff_audit_policy_shape CHECK (policy_version ~ '^[A-Za-z0-9._:-]{1,64}$'),
  correlation_id text NULL CONSTRAINT staff_audit_correlation_shape CHECK (correlation_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT staff_audit_decision_reason CHECK ((decision = 'allow') = (reason_code = 'allowed')),
  CONSTRAINT staff_audit_allow_has_grant CHECK (decision = 'deny' OR (grant_id IS NOT NULL AND policy_version IS NOT NULL)),
  CONSTRAINT staff_audit_grant_policy_pair CHECK ((grant_id IS NULL) = (policy_version IS NULL))
);
CREATE INDEX staff_audit_actor_time ON vynvori_support.staff_audit(actor_profile_id, occurred_at);

-- ---- guards ------------------------------------------------------------------------------------------------------------------------
-- INSERT only while current_user owns the matching definer function (the SECURITY DEFINER body runs as that owner). Names are
-- compared as names. A role holding plain INSERT, or pg_write_all_data, runs as itself and is rejected.
CREATE FUNCTION vynvori_support.staff_write_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  writers text[];
BEGIN
  IF TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' OR TG_TABLE_SCHEMA <> 'vynvori_support' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  writers := CASE TG_TABLE_NAME
    WHEN 'staff_grants' THEN ARRAY['vynvori_support.staff_grant_issue(uuid,uuid,text,text[],text[],text,boolean,timestamptz,timestamptz,text)']
    WHEN 'staff_grant_events' THEN ARRAY['vynvori_support.staff_grant_issue(uuid,uuid,text,text[],text[],text,boolean,timestamptz,timestamptz,text)',
                                         'vynvori_support.staff_grant_revoke(uuid,text,text)']
    WHEN 'staff_audit' THEN ARRAY['vynvori_support.staff_authorize(uuid,text,text,text,text,uuid,timestamptz,integer,text)']
    ELSE NULL
  END;
  IF writers IS NULL THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.unnest(writers) AS w(signature)
    WHERE current_user = pg_catalog.pg_get_userbyid((SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure(w.signature)))
  ) THEN
    RAISE EXCEPTION 'staff records are written only by the staff functions' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;

-- A revoked event needs the granted event of the same grant; a granted event's actor must be the grant's issuer.
CREATE FUNCTION vynvori_support.staff_grant_events_check() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_support.staff_grant_events'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.event_kind = 'granted' AND NOT EXISTS (SELECT 1 FROM vynvori_support.staff_grants g WHERE g.grant_id = NEW.grant_id AND g.issued_by = NEW.actor_ref) THEN
    RAISE EXCEPTION 'a granted event must name the grant issuer' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.event_kind = 'revoked' AND NOT EXISTS (SELECT 1 FROM vynvori_support.staff_grant_events e WHERE e.grant_id = NEW.grant_id AND e.event_kind = 'granted') THEN
    RAISE EXCEPTION 'a revoked event needs a granted event' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER staff_grants_write_guard BEFORE INSERT ON vynvori_support.staff_grants FOR EACH ROW EXECUTE FUNCTION vynvori_support.staff_write_guard();
CREATE TRIGGER staff_grants_immutable BEFORE UPDATE OR DELETE ON vynvori_support.staff_grants FOR EACH ROW EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER staff_grants_no_truncate BEFORE TRUNCATE ON vynvori_support.staff_grants FOR EACH STATEMENT EXECUTE FUNCTION vynvori_support.reject_mutation();

CREATE TRIGGER staff_grant_events_write_guard BEFORE INSERT ON vynvori_support.staff_grant_events FOR EACH ROW EXECUTE FUNCTION vynvori_support.staff_write_guard();
-- Triggers fire in name order: the write guard must run first so a non-owner is refused before the check reads any table (zz_ sorts last).
CREATE TRIGGER staff_grant_events_zz_check BEFORE INSERT ON vynvori_support.staff_grant_events FOR EACH ROW EXECUTE FUNCTION vynvori_support.staff_grant_events_check();
CREATE TRIGGER staff_grant_events_immutable BEFORE UPDATE OR DELETE ON vynvori_support.staff_grant_events FOR EACH ROW EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER staff_grant_events_no_truncate BEFORE TRUNCATE ON vynvori_support.staff_grant_events FOR EACH STATEMENT EXECUTE FUNCTION vynvori_support.reject_mutation();

CREATE TRIGGER staff_audit_write_guard BEFORE INSERT ON vynvori_support.staff_audit FOR EACH ROW EXECUTE FUNCTION vynvori_support.staff_write_guard();
CREATE TRIGGER staff_audit_immutable BEFORE UPDATE OR DELETE ON vynvori_support.staff_audit FOR EACH ROW EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER staff_audit_no_truncate BEFORE TRUNCATE ON vynvori_support.staff_audit FOR EACH STATEMENT EXECUTE FUNCTION vynvori_support.reject_mutation();
-- ENABLE ALWAYS: the guards also fire under session_replication_role = replica (a superuser setting that silences ordinary triggers).
ALTER TABLE vynvori_support.staff_grants ENABLE ALWAYS TRIGGER staff_grants_write_guard;
ALTER TABLE vynvori_support.staff_grants ENABLE ALWAYS TRIGGER staff_grants_immutable;
ALTER TABLE vynvori_support.staff_grants ENABLE ALWAYS TRIGGER staff_grants_no_truncate;
ALTER TABLE vynvori_support.staff_grant_events ENABLE ALWAYS TRIGGER staff_grant_events_write_guard;
ALTER TABLE vynvori_support.staff_grant_events ENABLE ALWAYS TRIGGER staff_grant_events_zz_check;
ALTER TABLE vynvori_support.staff_grant_events ENABLE ALWAYS TRIGGER staff_grant_events_immutable;
ALTER TABLE vynvori_support.staff_grant_events ENABLE ALWAYS TRIGGER staff_grant_events_no_truncate;
ALTER TABLE vynvori_support.staff_audit ENABLE ALWAYS TRIGGER staff_audit_write_guard;
ALTER TABLE vynvori_support.staff_audit ENABLE ALWAYS TRIGGER staff_audit_immutable;
ALTER TABLE vynvori_support.staff_audit ENABLE ALWAYS TRIGGER staff_audit_no_truncate;

-- ---- operator functions (founder-executed; EXECUTE granted to nobody here) ---------------------------------------------------------
-- Idempotent on grant_id: the same arguments again return the same id and write nothing; different arguments for an existing id
-- raise unique_violation. Arrays are stored sorted so equal sets compare equal.
CREATE FUNCTION vynvori_support.staff_grant_issue(
  p_grant_id uuid, p_profile_id uuid, p_role text, p_permissions text[], p_storefront_scope text[], p_policy_version text,
  p_escalation_contact boolean, p_valid_from timestamptz, p_valid_until timestamptz, p_actor_ref text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_permissions text[];
  v_scope text[];
  v_existing vynvori_support.staff_grants%ROWTYPE;
BEGIN
  IF p_grant_id IS NULL OR p_profile_id IS NULL OR p_role IS NULL OR p_permissions IS NULL OR p_storefront_scope IS NULL OR p_policy_version IS NULL
     OR p_escalation_contact IS NULL OR p_valid_from IS NULL OR p_valid_until IS NULL OR p_actor_ref IS NULL THEN
    RAISE EXCEPTION 'every argument is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_permissions := ARRAY(SELECT x FROM pg_catalog.unnest(p_permissions) AS x ORDER BY x);
  v_scope := ARRAY(SELECT x FROM pg_catalog.unnest(p_storefront_scope) AS x ORDER BY x);
  INSERT INTO vynvori_support.staff_grants(grant_id, profile_id, role, permissions, storefront_scope, policy_version, escalation_contact, valid_from, valid_until, issued_by)
    VALUES (p_grant_id, p_profile_id, p_role, v_permissions, v_scope, p_policy_version, p_escalation_contact, p_valid_from, p_valid_until, p_actor_ref)
    ON CONFLICT (grant_id) DO NOTHING;
  IF FOUND THEN
    INSERT INTO vynvori_support.staff_grant_events(event_id, grant_id, event_kind, actor_ref, reason_code)
      VALUES (pg_catalog.gen_random_uuid(), p_grant_id, 'granted', p_actor_ref, 'founder_issued');
    RETURN p_grant_id;
  END IF;
  SELECT * INTO v_existing FROM vynvori_support.staff_grants g WHERE g.grant_id = p_grant_id;
  IF v_existing.profile_id IS DISTINCT FROM p_profile_id OR v_existing.role IS DISTINCT FROM p_role OR v_existing.permissions IS DISTINCT FROM v_permissions
     OR v_existing.storefront_scope IS DISTINCT FROM v_scope OR v_existing.policy_version IS DISTINCT FROM p_policy_version
     OR v_existing.escalation_contact IS DISTINCT FROM p_escalation_contact OR v_existing.valid_from IS DISTINCT FROM p_valid_from
     OR v_existing.valid_until IS DISTINCT FROM p_valid_until OR v_existing.issued_by IS DISTINCT FROM p_actor_ref THEN
    RAISE EXCEPTION 'staff grant id already used with different content' USING ERRCODE = 'unique_violation';
  END IF;
  RETURN p_grant_id;
END
$fn$;

-- Returns true when this call revoked the grant, false when it was already revoked (replay converges). An unknown grant raises.
CREATE FUNCTION vynvori_support.staff_grant_revoke(p_grant_id uuid, p_reason_code text, p_actor_ref text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF p_grant_id IS NULL OR p_reason_code IS NULL OR p_actor_ref IS NULL THEN
    RAISE EXCEPTION 'every argument is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM 1 FROM vynvori_support.staff_grants g WHERE g.grant_id = p_grant_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown staff grant' USING ERRCODE = 'no_data_found'; END IF;
  INSERT INTO vynvori_support.staff_grant_events(event_id, grant_id, event_kind, actor_ref, reason_code)
    VALUES (pg_catalog.gen_random_uuid(), p_grant_id, 'revoked', p_actor_ref, p_reason_code)
    ON CONFLICT (grant_id, event_kind) DO NOTHING;
  RETURN FOUND;
END
$fn$;

-- ---- the runtime entry point -------------------------------------------------------------------------------------------------------
-- Reads the committed grants fresh, decides, writes ONE audit row, returns the decision. Malformed input raises (callers validate
-- first); every well-formed request, allowed or denied, is audited. The precise reason lives in the audit row; the TypeScript layer
-- shows callers only a coarse denial.
CREATE FUNCTION vynvori_support.staff_authorize(
  p_profile_id uuid, p_permission text, p_storefront_id text, p_resource_kind text, p_resource_id text, p_resource_owner_id uuid,
  p_step_up_at timestamptz, p_step_up_max_age_seconds integer, p_correlation_id text
) RETURNS TABLE(r_allowed boolean, r_reason_code text, r_audit_id uuid, r_grant_id uuid, r_policy_version text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_audit uuid := pg_catalog.gen_random_uuid();
  v_grant uuid;
  v_policy text;
  v_reason text;
BEGIN
  IF p_profile_id IS NULL OR p_permission IS NULL OR p_storefront_id IS NULL OR p_resource_kind IS NULL OR p_resource_id IS NULL
     OR p_permission !~ '^[a-z_]{1,32}:[a-z_]{1,48}$' OR p_storefront_id !~ '^[a-z][a-z0-9-]{1,30}$' OR p_resource_kind !~ '^[a-z][a-z0-9_]{0,47}$'
     OR p_resource_id !~ '^[A-Za-z0-9._:/-]{1,128}$' OR (p_correlation_id IS NOT NULL AND p_correlation_id !~ '^[A-Za-z0-9._:-]{1,128}$')
     OR (p_step_up_max_age_seconds IS NOT NULL AND p_step_up_max_age_seconds <= 0) THEN
    RAISE EXCEPTION 'malformed staff authorization request' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT sg.grant_id, sg.policy_version INTO v_grant, v_policy FROM vynvori_support.staff_grants sg
    WHERE sg.profile_id = p_profile_id
      AND NOT EXISTS (SELECT 1 FROM vynvori_support.staff_grant_events e WHERE e.grant_id = sg.grant_id AND e.event_kind = 'revoked')
      AND sg.valid_from <= v_now AND v_now < sg.valid_until
      AND p_permission = ANY (sg.permissions) AND p_storefront_id = ANY (sg.storefront_scope)
    ORDER BY sg.valid_until DESC, sg.grant_id LIMIT 1;

  IF FOUND THEN
    IF p_resource_owner_id IS NOT NULL AND p_resource_owner_id = p_profile_id THEN
      v_reason := 'self_resource';
    ELSIF p_permission = ANY (vynvori_support.staff_step_up_permissions()) THEN
      IF p_step_up_max_age_seconds IS NULL THEN v_reason := 'step_up_unconfigured';
      ELSIF p_step_up_at IS NULL THEN v_reason := 'step_up_required';
      ELSIF p_step_up_at > v_now THEN v_reason := 'step_up_invalid';
      ELSIF v_now - p_step_up_at > pg_catalog.make_interval(secs => p_step_up_max_age_seconds) THEN v_reason := 'step_up_stale';
      ELSE v_reason := 'allowed';
      END IF;
    ELSE
      v_reason := 'allowed';
    END IF;
  ELSE
    -- Precise reason for the audit row, in a fixed precedence. None of this is shown to the caller.
    IF NOT EXISTS (SELECT 1 FROM vynvori_support.staff_grants sg WHERE sg.profile_id = p_profile_id) THEN v_reason := 'no_grant';
    ELSIF NOT EXISTS (SELECT 1 FROM vynvori_support.staff_grants sg WHERE sg.profile_id = p_profile_id
                      AND NOT EXISTS (SELECT 1 FROM vynvori_support.staff_grant_events e WHERE e.grant_id = sg.grant_id AND e.event_kind = 'revoked')) THEN v_reason := 'revoked';
    ELSIF NOT EXISTS (SELECT 1 FROM vynvori_support.staff_grants sg WHERE sg.profile_id = p_profile_id AND sg.valid_from <= v_now AND v_now < sg.valid_until
                      AND NOT EXISTS (SELECT 1 FROM vynvori_support.staff_grant_events e WHERE e.grant_id = sg.grant_id AND e.event_kind = 'revoked')) THEN
      IF EXISTS (SELECT 1 FROM vynvori_support.staff_grants sg WHERE sg.profile_id = p_profile_id AND sg.valid_from > v_now
                 AND NOT EXISTS (SELECT 1 FROM vynvori_support.staff_grant_events e WHERE e.grant_id = sg.grant_id AND e.event_kind = 'revoked')) THEN v_reason := 'not_yet_valid';
      ELSE v_reason := 'expired';
      END IF;
    ELSIF NOT EXISTS (SELECT 1 FROM vynvori_support.staff_grants sg WHERE sg.profile_id = p_profile_id AND sg.valid_from <= v_now AND v_now < sg.valid_until
                      AND p_permission = ANY (sg.permissions)
                      AND NOT EXISTS (SELECT 1 FROM vynvori_support.staff_grant_events e WHERE e.grant_id = sg.grant_id AND e.event_kind = 'revoked')) THEN v_reason := 'permission_not_granted';
    ELSE v_reason := 'storefront_out_of_scope';
    END IF;
    v_grant := NULL; v_policy := NULL;
  END IF;

  INSERT INTO vynvori_support.staff_audit(audit_id, actor_profile_id, permission, storefront_id, resource_kind, resource_id, decision, reason_code, grant_id, policy_version, correlation_id)
    VALUES (v_audit, p_profile_id, p_permission, p_storefront_id, p_resource_kind, p_resource_id,
            CASE WHEN v_reason = 'allowed' THEN 'allow' ELSE 'deny' END, v_reason, v_grant, v_policy, p_correlation_id);
  RETURN QUERY SELECT v_reason = 'allowed', v_reason, v_audit, v_grant, v_policy;
END
$fn$;

-- The five pure helpers (catalogue, ceiling, step-up list, two CHECK helpers) keep PUBLIC EXECUTE on purpose: they read no table, hold only
-- constants and shape tests, and the CHECK constraints on staff_grants evaluate them as whichever role inserts (a re-owned definer
-- owner included). Everything that touches a table, a trigger or a decision is revoked from PUBLIC below.
REVOKE ALL ON FUNCTION vynvori_support.reject_mutation() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.staff_write_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.staff_grant_events_check() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.staff_grant_issue(uuid,uuid,text,text[],text[],text,boolean,timestamptz,timestamptz,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.staff_grant_revoke(uuid,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.staff_authorize(uuid,text,text,text,text,uuid,timestamptz,integer,text) FROM PUBLIC;
