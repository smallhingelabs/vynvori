-- 0003_cases (ADR-0027, M8a SA3). Support cases: the case record, its append-only event log, evidence, assignment history and the
-- customer intake-key ledger, plus the narrow SECURITY DEFINER functions that are the ONLY way any of it is written or read.
-- Additive: creates objects in vynvori_support only (schema from 0001; staff tables from 0002). It alters no existing object. The only
-- link outside this schema is a foreign key to vynvori_identity.profiles(id) (verified issuer + subject; never an email). No GRANT,
-- no role, no owner change, no row inserted; the only REVOKEs are function-level FROM PUBLIC. A case NEVER moves money, a slot, a
-- package or a hold (PE6-17): nothing here references the ledger, composition or Medusa, and no function takes an amount.
--
-- Privilege model B (ADR-0021 / SA2 pattern). Every table accepts a write only while current_user is the OWNER of one of the case
-- command functions (compared by name through pg_get_userbyid), so a role that merely holds INSERT/UPDATE, pg_write_all_data or
-- superuser is rejected once the functions are re-owned to the dedicated NOLOGIN owner. UPDATE of a case is limited to
-- state, revision, assignee and updated_at, one revision per event; a closed case never changes again. Events, evidence,
-- assignments and intake keys are append-only (UPDATE, DELETE and TRUNCATE rejected for everyone). All guards are ENABLE ALWAYS.
--
-- Staff authority is resolved INSIDE the database: every staff command calls vynvori_support.staff_authorize (SA2) from the same
-- statement, with the case OWNER read from the case row. No function accepts an owner argument for staff commands, so the SA2 residual
-- "a null resource owner skips the self-resource check" is closed for cases. Authorization and the command are atomic: one grant read,
-- one audit row, one effect, never a separate token that could be replayed. Every staff command returns a result row for ALL outcomes
-- (never an exception), so the audit row written by staff_authorize survives a refused command. Only malformed input raises (22023).
--
-- Decisions (ADR-0027 SA3 section):
--   * support_cases.storefront_id is NOT NULL (SA2 scope has no wildcard, so a case without a brand could never be authorized).
--     Shape copied from the merged ADR-0025: text with CHECK ~ '^[a-z][a-z0-9-]{1,30}$'. The deploy's brand id is passed by server code.
--   * subject_ref is the operation id, or the asset id for a quarantine_review case. For customer_report cases it is an UNVERIFIED claim
--     (the ledger and composition journals are not readable from this journal); only system-opened cases attest it.
--   * Customers can open quality_issue cases only. They carry no free text; a message or attachment reference needs founder limits
--     (message length, attachment count) passed per call, and unset means the capability refuses.
--   * A customer reply on an awaiting_customer case returns it to under_review in the same event.
--   * A new case for a subject whose earlier case is closed links to it (previous_case_id); a closed case is never reopened.
--   * No numeric business value is stored or defaulted anywhere in this migration.

-- ---- pure helpers (IMMUTABLE/STABLE, no table access; PUBLIC EXECUTE on purpose because CHECK constraints evaluate them as the writer) --
CREATE FUNCTION vynvori_support.support_case_kinds() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT ARRAY['bundle_partial','persistence_failure','provider_unknown','quality_issue','quarantine_review','route_revoked']::text[]
$fn$;

CREATE FUNCTION vynvori_support.support_case_states() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT ARRAY['assigned','awaiting_customer','open','reconciling','remedy_pending','resolved_no_action','resolved_not_upheld','resolved_upheld','triaged','under_review']::text[]
$fn$;

CREATE FUNCTION vynvori_support.support_case_terminal_states() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT ARRAY['resolved_no_action','resolved_not_upheld','resolved_upheld']::text[]
$fn$;

CREATE FUNCTION vynvori_support.support_case_source_kinds() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT ARRAY['customer_report','partial_bundle','persistence_failure','route_revoked','scan_timeout','unknown_hold']::text[]
$fn$;

-- The case state graph. Mirrors SUPPORT_CASE_TRANSITIONS in packages/contracts (a test compares every pair). Terminal states have no edge.
CREATE FUNCTION vynvori_support.support_case_transition_allowed(p_from text, p_to text) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT CASE p_from
    WHEN 'open' THEN p_to = ANY (ARRAY['triaged','assigned','under_review','resolved_no_action']::text[])
    WHEN 'triaged' THEN p_to = ANY (ARRAY['assigned','under_review','resolved_no_action']::text[])
    WHEN 'assigned' THEN p_to = ANY (ARRAY['under_review','resolved_no_action']::text[])
    WHEN 'under_review' THEN p_to = ANY (ARRAY['awaiting_customer','reconciling','remedy_pending','resolved_upheld','resolved_not_upheld','resolved_no_action']::text[])
    WHEN 'awaiting_customer' THEN p_to = ANY (ARRAY['under_review','resolved_no_action']::text[])
    WHEN 'reconciling' THEN p_to = ANY (ARRAY['under_review','resolved_upheld','resolved_not_upheld','resolved_no_action']::text[])
    WHEN 'remedy_pending' THEN p_to = ANY (ARRAY['under_review','resolved_upheld']::text[])
    ELSE false
  END
$fn$;

-- Which staff permission a staff-driven move into each state needs. Routing states need case:assign (support may do them); every move
-- that decides, reconciles or closes needs case:decide (support may not). 'assigned' is reached only through the assign command.
CREATE FUNCTION vynvori_support.support_case_transition_permission(p_to text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT CASE p_to
    WHEN 'triaged' THEN 'case:assign'
    WHEN 'assigned' THEN 'case:assign'
    WHEN 'under_review' THEN 'case:assign'
    WHEN 'awaiting_customer' THEN 'case:assign'
    WHEN 'reconciling' THEN 'case:decide'
    WHEN 'remedy_pending' THEN 'case:decide'
    WHEN 'resolved_upheld' THEN 'case:decide'
    WHEN 'resolved_not_upheld' THEN 'case:decide'
    WHEN 'resolved_no_action' THEN 'case:decide'
    ELSE NULL
  END
$fn$;

-- Which fact may open which kind of case (D2: the fact is reported, the component never decides). A customer can only report a quality issue.
CREATE FUNCTION vynvori_support.support_case_kind_source_ok(p_kind text, p_source text) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT (p_kind = 'quality_issue' AND p_source = 'customer_report') OR (p_kind = 'provider_unknown' AND p_source = 'unknown_hold')
      OR (p_kind = 'persistence_failure' AND p_source = 'persistence_failure') OR (p_kind = 'route_revoked' AND p_source = 'route_revoked')
      OR (p_kind = 'bundle_partial' AND p_source = 'partial_bundle') OR (p_kind = 'quarantine_review' AND p_source = 'scan_timeout')
$fn$;

-- quarantine_review has no customer-visible kind (staff-only): customer reads treat it as absent.
CREATE FUNCTION vynvori_support.support_case_kind_is_customer_visible(p_kind text) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT p_kind = ANY (ARRAY['bundle_partial','persistence_failure','provider_unknown','quality_issue','route_revoked']::text[])
$fn$;

CREATE FUNCTION vynvori_support.support_case_command_hash(p_text text) RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_text, 'UTF8')), 'hex')
$fn$;

-- ISO-8601 UTC with microseconds, so a keyset cursor round-trips exactly (a JavaScript Date would truncate to milliseconds).
CREATE FUNCTION vynvori_support.support_ts(p_at timestamptz) RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT pg_catalog.to_char(p_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
$fn$;

-- ---- tables ------------------------------------------------------------------------------------------------------------------------
CREATE TABLE vynvori_support.support_cases(
  case_id uuid PRIMARY KEY,
  owner_profile_id uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  storefront_id text NOT NULL CONSTRAINT support_cases_storefront_shape CHECK (storefront_id ~ '^[a-z][a-z0-9-]{1,30}$'),
  kind text NOT NULL CONSTRAINT support_cases_kind CHECK (kind = ANY (vynvori_support.support_case_kinds())),
  state text NOT NULL CONSTRAINT support_cases_state CHECK (state = ANY (vynvori_support.support_case_states())),
  revision integer NOT NULL CONSTRAINT support_cases_revision CHECK (revision >= 1),
  subject_ref text NOT NULL CONSTRAINT support_cases_subject_shape CHECK (subject_ref ~ '^[A-Za-z0-9._:/-]{1,128}$'),
  project_id text NULL CONSTRAINT support_cases_project_shape CHECK (project_id ~ '^[A-Za-z0-9._:/-]{1,128}$'),
  package_id text NULL CONSTRAINT support_cases_package_shape CHECK (package_id ~ '^[A-Za-z0-9._:/-]{1,128}$'),
  source_kind text NOT NULL CONSTRAINT support_cases_source_kind CHECK (source_kind = ANY (vynvori_support.support_case_source_kinds())),
  source_ref text NULL CONSTRAINT support_cases_source_ref_shape CHECK (source_ref ~ '^[A-Za-z0-9._:/-]{1,128}$'),
  previous_case_id uuid NULL REFERENCES vynvori_support.support_cases(case_id) ON DELETE RESTRICT,
  assignee_profile_id uuid NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT support_cases_kind_source CHECK (vynvori_support.support_case_kind_source_ok(kind, source_kind)),
  CONSTRAINT support_cases_source_ref_presence CHECK ((source_kind = 'customer_report') = (source_ref IS NULL)),
  CONSTRAINT support_cases_previous_not_self CHECK (previous_case_id IS NULL OR previous_case_id <> case_id),
  CONSTRAINT support_cases_assignee_not_owner CHECK (assignee_profile_id IS NULL OR assignee_profile_id <> owner_profile_id)
);
-- At most one OPEN case per (owner, subject, kind): a duplicate intake converges on the existing case. A closed case frees the slot.
CREATE UNIQUE INDEX support_cases_one_open ON vynvori_support.support_cases(owner_profile_id, subject_ref, kind)
  WHERE state NOT IN ('resolved_no_action','resolved_not_upheld','resolved_upheld');
-- A system fact occurrence opens at most one case, ever (a replay returns it, closed or not; a new occurrence uses a new source_ref).
CREATE UNIQUE INDEX support_cases_one_per_fact ON vynvori_support.support_cases(source_kind, source_ref) WHERE source_ref IS NOT NULL;
CREATE INDEX support_cases_inbox ON vynvori_support.support_cases(storefront_id, state, created_at, case_id);
CREATE INDEX support_cases_owner_time ON vynvori_support.support_cases(owner_profile_id, created_at, case_id);
CREATE INDEX support_cases_assignee ON vynvori_support.support_cases(assignee_profile_id) WHERE assignee_profile_id IS NOT NULL;

-- Every customer intake key ever used, mapped to its case, so a replay of a key that was deduplicated onto an open case stays stable.
CREATE TABLE vynvori_support.case_intake_keys(
  owner_profile_id uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  intake_key text NOT NULL CONSTRAINT case_intake_keys_key_shape CHECK (intake_key ~ '^[A-Za-z0-9._:-]{1,128}$'),
  intake_hash text NOT NULL CONSTRAINT case_intake_keys_hash_shape CHECK (intake_hash ~ '^[0-9a-f]{64}$'),
  case_id uuid NOT NULL REFERENCES vynvori_support.support_cases(case_id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (owner_profile_id, intake_key)
);
-- System fact occurrences that were deduplicated onto an open case are recorded here too (key 'sys:' + sha256(kind|ref)), looked up by key alone.
CREATE INDEX case_intake_keys_key ON vynvori_support.case_intake_keys(intake_key);

CREATE TABLE vynvori_support.case_events(
  event_id uuid PRIMARY KEY,
  case_id uuid NOT NULL REFERENCES vynvori_support.support_cases(case_id) ON DELETE RESTRICT,
  seq integer NOT NULL CONSTRAINT case_events_seq CHECK (seq >= 1),
  event_kind text NOT NULL CONSTRAINT case_events_kind CHECK (event_kind IN ('opened','state_changed','assigned','evidence_added')),
  from_state text NULL CONSTRAINT case_events_from_state CHECK (from_state = ANY (vynvori_support.support_case_states())),
  to_state text NOT NULL CONSTRAINT case_events_to_state CHECK (to_state = ANY (vynvori_support.support_case_states())),
  actor_kind text NOT NULL CONSTRAINT case_events_actor_kind CHECK (actor_kind IN ('customer','staff','system')),
  actor_ref text NOT NULL CONSTRAINT case_events_actor_ref_shape CHECK (actor_ref ~ '^[A-Za-z0-9._:-]{1,128}$'),
  reason_code text NOT NULL CONSTRAINT case_events_reason_shape CHECK (reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  command_key text NOT NULL CONSTRAINT case_events_command_key_shape CHECK (command_key ~ '^[A-Za-z0-9._:-]{1,128}$'),
  command_hash text NOT NULL CONSTRAINT case_events_command_hash_shape CHECK (command_hash ~ '^[0-9a-f]{64}$'),
  audit_id uuid NULL REFERENCES vynvori_support.staff_audit(audit_id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT case_events_seq_once UNIQUE (case_id, seq),
  CONSTRAINT case_events_key_once UNIQUE (case_id, actor_kind, command_key), -- one key space per actor kind: a customer can never squat a staff key
  CONSTRAINT case_events_audit_once UNIQUE (audit_id),
  CONSTRAINT case_events_event_case UNIQUE (event_id, case_id),
  CONSTRAINT case_events_shape CHECK (
    (event_kind = 'opened' AND from_state IS NULL AND seq = 1 AND actor_kind IN ('customer','system'))
    OR (event_kind = 'state_changed' AND actor_kind = 'staff' AND from_state IS NOT NULL AND from_state <> to_state AND vynvori_support.support_case_transition_allowed(from_state, to_state))
    OR (event_kind = 'assigned' AND actor_kind = 'staff' AND from_state IS NOT NULL AND (from_state = to_state OR vynvori_support.support_case_transition_allowed(from_state, to_state)))
    OR (event_kind = 'evidence_added' AND actor_kind IN ('customer','staff') AND from_state IS NOT NULL AND (from_state = to_state OR vynvori_support.support_case_transition_allowed(from_state, to_state)))),
  CONSTRAINT case_events_staff_has_audit CHECK ((actor_kind = 'staff') = (audit_id IS NOT NULL))
);

CREATE TABLE vynvori_support.case_evidence(
  evidence_id uuid PRIMARY KEY,
  event_id uuid NOT NULL,
  case_id uuid NOT NULL,
  kind text NOT NULL CONSTRAINT case_evidence_kind CHECK (kind IN ('customer_message','customer_attachment_ref','staff_note','staff_evidence_ref')),
  visibility text NOT NULL CONSTRAINT case_evidence_visibility CHECK (visibility IN ('customer','internal')),
  body text NULL CONSTRAINT case_evidence_body_nonblank CHECK (body !~ '^[\s ​-‍  ⁠﻿]*$'),
  reference text NULL CONSTRAINT case_evidence_reference_shape CHECK (reference ~ '^[A-Za-z0-9._:/-]{1,128}$'),
  sha256 text NULL CONSTRAINT case_evidence_sha_shape CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  added_by_kind text NOT NULL CONSTRAINT case_evidence_added_by_kind CHECK (added_by_kind IN ('customer','staff')),
  added_by_ref text NOT NULL CONSTRAINT case_evidence_added_by_ref_shape CHECK (added_by_ref ~ '^[A-Za-z0-9._:-]{1,128}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT case_evidence_event_once UNIQUE (event_id),
  CONSTRAINT case_evidence_event_fk FOREIGN KEY (event_id, case_id) REFERENCES vynvori_support.case_events(event_id, case_id) ON DELETE RESTRICT,
  CONSTRAINT case_evidence_content CHECK (
    (kind IN ('customer_message','staff_note') AND body IS NOT NULL AND reference IS NULL AND sha256 IS NULL)
    OR (kind IN ('customer_attachment_ref','staff_evidence_ref') AND body IS NULL AND reference IS NOT NULL)),
  CONSTRAINT case_evidence_actor_kind CHECK ((kind IN ('customer_message','customer_attachment_ref') AND added_by_kind = 'customer' AND visibility = 'customer')
    OR (kind IN ('staff_note','staff_evidence_ref') AND added_by_kind = 'staff' AND visibility = 'internal'))
);
CREATE INDEX case_evidence_case ON vynvori_support.case_evidence(case_id, kind);

-- One active assignee (denormalized on support_cases.assignee_profile_id); this table is the append-only history.
CREATE TABLE vynvori_support.case_assignments(
  assignment_id uuid PRIMARY KEY,
  event_id uuid NOT NULL,
  case_id uuid NOT NULL,
  assignee_profile_id uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  assigned_by_grant_id uuid NOT NULL REFERENCES vynvori_support.staff_grants(grant_id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT case_assignments_event_once UNIQUE (event_id),
  CONSTRAINT case_assignments_event_fk FOREIGN KEY (event_id, case_id) REFERENCES vynvori_support.case_events(event_id, case_id) ON DELETE RESTRICT
);
CREATE INDEX case_assignments_case ON vynvori_support.case_assignments(case_id, created_at);

-- ---- guards ------------------------------------------------------------------------------------------------------------------------
-- INSERT/UPDATE only while current_user owns one of the case command functions (the SECURITY DEFINER body runs as that owner). Names are
-- compared as names. The trigger refuses to run from any table but the real one (a copy attached to a TEMP table proves nothing).
CREATE FUNCTION vynvori_support.support_case_write_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  writers text[];
BEGIN
  IF TG_OP NOT IN ('INSERT', 'UPDATE') OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' OR TG_TABLE_SCHEMA <> 'vynvori_support'
     OR TG_RELID IS DISTINCT FROM pg_catalog.to_regclass('vynvori_support.' || TG_TABLE_NAME) THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  writers := CASE TG_TABLE_NAME || ':' || TG_OP
    WHEN 'support_cases:INSERT' THEN ARRAY['vynvori_support.support_case_open_customer(uuid,text,text,text,text,text,text)',
                                           'vynvori_support.support_case_open_system(uuid,text,text,text,text,text,text,text,text)']
    WHEN 'support_cases:UPDATE' THEN ARRAY['vynvori_support.support_case_add_evidence_customer(uuid,uuid,text,text,text,text,text,integer,integer)',
                                           'vynvori_support.support_case_assign(uuid,uuid,text,uuid,integer,text,text)',
                                           'vynvori_support.support_case_transition(uuid,uuid,text,text,integer,text,text,text)',
                                           'vynvori_support.support_case_add_evidence_staff(uuid,uuid,text,text,text,text,text,text,integer,text)']
    WHEN 'case_events:INSERT' THEN ARRAY['vynvori_support.support_case_open_customer(uuid,text,text,text,text,text,text)',
                                         'vynvori_support.support_case_open_system(uuid,text,text,text,text,text,text,text,text)',
                                         'vynvori_support.support_case_add_evidence_customer(uuid,uuid,text,text,text,text,text,integer,integer)',
                                         'vynvori_support.support_case_assign(uuid,uuid,text,uuid,integer,text,text)',
                                         'vynvori_support.support_case_transition(uuid,uuid,text,text,integer,text,text,text)',
                                         'vynvori_support.support_case_add_evidence_staff(uuid,uuid,text,text,text,text,text,text,integer,text)']
    WHEN 'case_evidence:INSERT' THEN ARRAY['vynvori_support.support_case_add_evidence_customer(uuid,uuid,text,text,text,text,text,integer,integer)',
                                           'vynvori_support.support_case_add_evidence_staff(uuid,uuid,text,text,text,text,text,text,integer,text)']
    WHEN 'case_assignments:INSERT' THEN ARRAY['vynvori_support.support_case_assign(uuid,uuid,text,uuid,integer,text,text)']
    WHEN 'case_intake_keys:INSERT' THEN ARRAY['vynvori_support.support_case_open_customer(uuid,text,text,text,text,text,text)',
                                              'vynvori_support.support_case_open_system(uuid,text,text,text,text,text,text,text,text)']
    ELSE NULL
  END;
  IF writers IS NULL THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.unnest(writers) AS w(signature)
    WHERE current_user = pg_catalog.pg_get_userbyid((SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure(w.signature)))
  ) THEN
    RAISE EXCEPTION 'case records are written only by the case functions' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;

-- A case changes by exactly one event at a time: one revision, a graph edge or no state change, only four columns, never once closed.
CREATE FUNCTION vynvori_support.support_case_update_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_support.support_cases'::pg_catalog.regclass OR TG_OP <> 'UPDATE' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.state = ANY (vynvori_support.support_case_terminal_states()) THEN
    RAISE EXCEPTION 'a closed case never changes' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.case_id IS DISTINCT FROM OLD.case_id OR NEW.owner_profile_id IS DISTINCT FROM OLD.owner_profile_id OR NEW.storefront_id IS DISTINCT FROM OLD.storefront_id
     OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.subject_ref IS DISTINCT FROM OLD.subject_ref OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.package_id IS DISTINCT FROM OLD.package_id OR NEW.source_kind IS DISTINCT FROM OLD.source_kind OR NEW.source_ref IS DISTINCT FROM OLD.source_ref
     OR NEW.previous_case_id IS DISTINCT FROM OLD.previous_case_id OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'only state, revision, assignee and updated_at of a case may change' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.revision <> OLD.revision + 1 THEN
    RAISE EXCEPTION 'a case advances one revision per event' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.state <> OLD.state AND NOT vynvori_support.support_case_transition_allowed(OLD.state, NEW.state) THEN
    RAISE EXCEPTION 'edge is not in the case state graph' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;

-- An event must describe the case as it now is (seq = revision, to_state = state) and continue the previous event's state.
CREATE FUNCTION vynvori_support.support_case_event_check() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_state text;
  v_revision integer;
  v_previous text;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_support.case_events'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT c.state, c.revision INTO v_state, v_revision FROM vynvori_support.support_cases c WHERE c.case_id = NEW.case_id;
  IF NOT FOUND OR NEW.seq <> v_revision OR NEW.to_state <> v_state THEN
    RAISE EXCEPTION 'a case event must describe the case as it now is' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.seq > 1 THEN
    SELECT e.to_state INTO v_previous FROM vynvori_support.case_events e WHERE e.case_id = NEW.case_id AND e.seq = NEW.seq - 1;
    IF NOT FOUND OR v_previous IS DISTINCT FROM NEW.from_state THEN
      RAISE EXCEPTION 'a case event must continue the previous event' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;

-- Evidence and assignments hang off an event of the matching kind.
CREATE FUNCTION vynvori_support.support_case_child_check() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_kind text;
  v_expected text;
BEGIN
  IF TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' OR TG_TABLE_SCHEMA <> 'vynvori_support' OR TG_TABLE_NAME NOT IN ('case_evidence', 'case_assignments')
     OR TG_RELID IS DISTINCT FROM pg_catalog.to_regclass('vynvori_support.' || TG_TABLE_NAME) THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT e.event_kind INTO v_kind FROM vynvori_support.case_events e WHERE e.event_id = NEW.event_id AND e.case_id = NEW.case_id;
  v_expected := CASE TG_TABLE_NAME WHEN 'case_evidence' THEN 'evidence_added' ELSE 'assigned' END;
  IF v_kind IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'this record needs an event of the matching kind' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER support_cases_write_guard BEFORE INSERT OR UPDATE ON vynvori_support.support_cases FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_case_write_guard();
CREATE TRIGGER support_cases_zz_update_guard BEFORE UPDATE ON vynvori_support.support_cases FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_case_update_guard();
CREATE TRIGGER support_cases_no_delete BEFORE DELETE ON vynvori_support.support_cases FOR EACH ROW EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER support_cases_no_truncate BEFORE TRUNCATE ON vynvori_support.support_cases FOR EACH STATEMENT EXECUTE FUNCTION vynvori_support.reject_mutation();

CREATE TRIGGER case_intake_keys_write_guard BEFORE INSERT ON vynvori_support.case_intake_keys FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_case_write_guard();
CREATE TRIGGER case_intake_keys_immutable BEFORE UPDATE OR DELETE ON vynvori_support.case_intake_keys FOR EACH ROW EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER case_intake_keys_no_truncate BEFORE TRUNCATE ON vynvori_support.case_intake_keys FOR EACH STATEMENT EXECUTE FUNCTION vynvori_support.reject_mutation();

-- Triggers fire in name order: the write guard first (a non-owner is refused before any table is read), checks last (zz_).
CREATE TRIGGER case_events_write_guard BEFORE INSERT ON vynvori_support.case_events FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_case_write_guard();
CREATE TRIGGER case_events_zz_check BEFORE INSERT ON vynvori_support.case_events FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_case_event_check();
CREATE TRIGGER case_events_immutable BEFORE UPDATE OR DELETE ON vynvori_support.case_events FOR EACH ROW EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER case_events_no_truncate BEFORE TRUNCATE ON vynvori_support.case_events FOR EACH STATEMENT EXECUTE FUNCTION vynvori_support.reject_mutation();

CREATE TRIGGER case_evidence_write_guard BEFORE INSERT ON vynvori_support.case_evidence FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_case_write_guard();
CREATE TRIGGER case_evidence_zz_check BEFORE INSERT ON vynvori_support.case_evidence FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_case_child_check();
CREATE TRIGGER case_evidence_immutable BEFORE UPDATE OR DELETE ON vynvori_support.case_evidence FOR EACH ROW EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER case_evidence_no_truncate BEFORE TRUNCATE ON vynvori_support.case_evidence FOR EACH STATEMENT EXECUTE FUNCTION vynvori_support.reject_mutation();

CREATE TRIGGER case_assignments_write_guard BEFORE INSERT ON vynvori_support.case_assignments FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_case_write_guard();
CREATE TRIGGER case_assignments_zz_check BEFORE INSERT ON vynvori_support.case_assignments FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_case_child_check();
CREATE TRIGGER case_assignments_immutable BEFORE UPDATE OR DELETE ON vynvori_support.case_assignments FOR EACH ROW EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER case_assignments_no_truncate BEFORE TRUNCATE ON vynvori_support.case_assignments FOR EACH STATEMENT EXECUTE FUNCTION vynvori_support.reject_mutation();

-- ENABLE ALWAYS: the guards also fire under session_replication_role = replica (a superuser setting that silences ordinary triggers).
ALTER TABLE vynvori_support.support_cases ENABLE ALWAYS TRIGGER support_cases_write_guard;
ALTER TABLE vynvori_support.support_cases ENABLE ALWAYS TRIGGER support_cases_zz_update_guard;
ALTER TABLE vynvori_support.support_cases ENABLE ALWAYS TRIGGER support_cases_no_delete;
ALTER TABLE vynvori_support.support_cases ENABLE ALWAYS TRIGGER support_cases_no_truncate;
ALTER TABLE vynvori_support.case_intake_keys ENABLE ALWAYS TRIGGER case_intake_keys_write_guard;
ALTER TABLE vynvori_support.case_intake_keys ENABLE ALWAYS TRIGGER case_intake_keys_immutable;
ALTER TABLE vynvori_support.case_intake_keys ENABLE ALWAYS TRIGGER case_intake_keys_no_truncate;
ALTER TABLE vynvori_support.case_events ENABLE ALWAYS TRIGGER case_events_write_guard;
ALTER TABLE vynvori_support.case_events ENABLE ALWAYS TRIGGER case_events_zz_check;
ALTER TABLE vynvori_support.case_events ENABLE ALWAYS TRIGGER case_events_immutable;
ALTER TABLE vynvori_support.case_events ENABLE ALWAYS TRIGGER case_events_no_truncate;
ALTER TABLE vynvori_support.case_evidence ENABLE ALWAYS TRIGGER case_evidence_write_guard;
ALTER TABLE vynvori_support.case_evidence ENABLE ALWAYS TRIGGER case_evidence_zz_check;
ALTER TABLE vynvori_support.case_evidence ENABLE ALWAYS TRIGGER case_evidence_immutable;
ALTER TABLE vynvori_support.case_evidence ENABLE ALWAYS TRIGGER case_evidence_no_truncate;
ALTER TABLE vynvori_support.case_assignments ENABLE ALWAYS TRIGGER case_assignments_write_guard;
ALTER TABLE vynvori_support.case_assignments ENABLE ALWAYS TRIGGER case_assignments_zz_check;
ALTER TABLE vynvori_support.case_assignments ENABLE ALWAYS TRIGGER case_assignments_immutable;
ALTER TABLE vynvori_support.case_assignments ENABLE ALWAYS TRIGGER case_assignments_no_truncate;

-- ---- internal helpers (invoker rights, run only inside the definer functions; EXECUTE revoked from PUBLIC) -------------------------
-- Authorize one staff command. The case OWNER comes from the case row (never from the caller): a staff member cannot act on their own
-- case, and a case that is absent or belongs to another storefront is treated as ownerless so that nothing about it is revealed.
-- staff_authorize writes the audit row (allow and deny). The caller's statement must not be inside a transaction that later rolls back.
CREATE FUNCTION vynvori_support.support_case_staff_gate(p_actor uuid, p_permission text, p_resource_kind text, p_resource_id text, p_case_id uuid, p_storefront text, p_correlation text)
RETURNS TABLE(g_allowed boolean, g_audit_id uuid, g_grant_id uuid) LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_owner uuid;
BEGIN
  IF p_case_id IS NOT NULL THEN
    SELECT c.owner_profile_id INTO v_owner FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id AND c.storefront_id = p_storefront;
  END IF;
  RETURN QUERY SELECT a.r_allowed, a.r_audit_id, a.r_grant_id
    FROM vynvori_support.staff_authorize(p_actor, p_permission, p_storefront, p_resource_kind, p_resource_id, v_owner, NULL::timestamptz, NULL::integer, p_correlation) a;
END
$fn$;

-- One event on a case the caller has ALREADY locked FOR UPDATE: advance the revision, move the state (if p_to_state differs), optionally
-- set the assignee, and append the event. Returns the new event id and revision.
CREATE FUNCTION vynvori_support.support_case_apply_event(
  p_case_id uuid, p_event_kind text, p_to_state text, p_actor_kind text, p_actor_ref text, p_reason_code text, p_command_key text,
  p_command_hash text, p_audit_id uuid, p_set_assignee boolean, p_assignee uuid
) RETURNS TABLE(a_event_id uuid, a_revision integer) LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_from text;
  v_revision integer;
  v_event uuid := pg_catalog.gen_random_uuid();
BEGIN
  SELECT c.state INTO v_from FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id;
  UPDATE vynvori_support.support_cases c
     SET state = p_to_state, revision = c.revision + 1, updated_at = pg_catalog.clock_timestamp(),
         assignee_profile_id = CASE WHEN p_set_assignee THEN p_assignee ELSE c.assignee_profile_id END
   WHERE c.case_id = p_case_id RETURNING c.revision INTO v_revision;
  INSERT INTO vynvori_support.case_events(event_id, case_id, seq, event_kind, from_state, to_state, actor_kind, actor_ref, reason_code, command_key, command_hash, audit_id)
    VALUES (v_event, p_case_id, v_revision, p_event_kind, v_from, p_to_state, p_actor_kind, p_actor_ref, p_reason_code, p_command_key, p_command_hash, p_audit_id);
  RETURN QUERY SELECT v_event, v_revision;
END
$fn$;

-- ---- customer intake -----------------------------------------------------------------------------------------------------------------
-- A verified customer (p_owner is the session's profile id; p_storefront is the deploy's brand id read server-side, never from the
-- request) reports a quality issue. Idempotent on (owner, intake key); at most one open case per (owner, subject, kind), so any number
-- of different keys for the same subject converge on one case. A closed case is never reopened: a new case links to it.
CREATE FUNCTION vynvori_support.support_case_open_customer(p_owner uuid, p_storefront text, p_kind text, p_subject_ref text, p_project_id text, p_package_id text, p_intake_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_hash text;
  v_case uuid := pg_catalog.gen_random_uuid();
  v_open uuid;
  v_previous uuid;
  v_key_hash text;
  v_key_case uuid;
  v_attempt integer := 0;
  v_created boolean := false;
  v_row vynvori_support.support_cases%ROWTYPE;
BEGIN
  IF p_owner IS NULL OR p_storefront IS NULL OR p_kind IS NULL OR p_subject_ref IS NULL OR p_intake_key IS NULL
     OR p_storefront !~ '^[a-z][a-z0-9-]{1,30}$' OR p_subject_ref !~ '^[A-Za-z0-9._:/-]{1,128}$' OR p_intake_key !~ '^[A-Za-z0-9._:-]{1,128}$' OR p_intake_key LIKE 'sys:%'
     OR (p_project_id IS NOT NULL AND p_project_id !~ '^[A-Za-z0-9._:/-]{1,128}$') OR (p_package_id IS NOT NULL AND p_package_id !~ '^[A-Za-z0-9._:/-]{1,128}$')
     OR NOT vynvori_support.support_case_kind_source_ok(p_kind, 'customer_report') THEN
    RAISE EXCEPTION 'malformed case intake' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_hash := vynvori_support.support_case_command_hash('customer_report|' || p_storefront || '|' || p_kind || '|' || p_subject_ref || '|' || COALESCE(p_project_id, '~') || '|' || COALESCE(p_package_id, '~'));

  SELECT k.intake_hash, k.case_id INTO v_key_hash, v_key_case FROM vynvori_support.case_intake_keys k WHERE k.owner_profile_id = p_owner AND k.intake_key = p_intake_key;
  IF FOUND THEN
    IF v_key_hash <> v_hash THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'IDEMPOTENCY_CONFLICT'); END IF;
    SELECT * INTO v_row FROM vynvori_support.support_cases c WHERE c.case_id = v_key_case;
    RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', v_row.case_id, 'state', v_row.state, 'revision', v_row.revision, 'replayed', true, 'deduplicated', false);
  END IF;

  BEGIN
    LOOP
      v_attempt := v_attempt + 1;
      SELECT c.case_id INTO v_previous FROM vynvori_support.support_cases c
        WHERE c.owner_profile_id = p_owner AND c.subject_ref = p_subject_ref AND c.kind = p_kind AND c.state = ANY (vynvori_support.support_case_terminal_states())
        ORDER BY c.created_at DESC, c.case_id DESC LIMIT 1;
      INSERT INTO vynvori_support.support_cases(case_id, owner_profile_id, storefront_id, kind, state, revision, subject_ref, project_id, package_id, source_kind, source_ref, previous_case_id)
        VALUES (v_case, p_owner, p_storefront, p_kind, 'open', 1, p_subject_ref, p_project_id, p_package_id, 'customer_report', NULL, v_previous)
        ON CONFLICT DO NOTHING;
      IF FOUND THEN
        INSERT INTO vynvori_support.case_events(event_id, case_id, seq, event_kind, from_state, to_state, actor_kind, actor_ref, reason_code, command_key, command_hash, audit_id)
          VALUES (pg_catalog.gen_random_uuid(), v_case, 1, 'opened', NULL, 'open', 'customer', p_owner::text, 'customer_report', p_intake_key, v_hash, NULL);
        v_created := true;
        EXIT;
      END IF;
      SELECT c.case_id INTO v_open FROM vynvori_support.support_cases c
        WHERE c.owner_profile_id = p_owner AND c.subject_ref = p_subject_ref AND c.kind = p_kind AND NOT (c.state = ANY (vynvori_support.support_case_terminal_states()));
      IF FOUND THEN v_case := v_open; EXIT; END IF;
      IF v_attempt >= 2 THEN RAISE EXCEPTION 'could not settle the case intake' USING ERRCODE = 'serialization_failure'; END IF;
    END LOOP;
    INSERT INTO vynvori_support.case_intake_keys(owner_profile_id, intake_key, intake_hash, case_id) VALUES (p_owner, p_intake_key, v_hash, v_case) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN
      -- the same key was registered concurrently: it must describe the same request and the same case, or this attempt is undone
      SELECT k.intake_hash, k.case_id INTO v_key_hash, v_key_case FROM vynvori_support.case_intake_keys k WHERE k.owner_profile_id = p_owner AND k.intake_key = p_intake_key;
      IF v_key_hash <> v_hash THEN RAISE EXCEPTION 'intake key reused' USING ERRCODE = 'M8A01'; END IF;
      IF v_key_case <> v_case THEN RAISE EXCEPTION 'intake key mapped elsewhere' USING ERRCODE = 'M8A02'; END IF;
    END IF;
  EXCEPTION
    WHEN SQLSTATE 'M8A01' THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'IDEMPOTENCY_CONFLICT');
    WHEN SQLSTATE 'M8A02' THEN
      SELECT * INTO v_row FROM vynvori_support.support_cases c WHERE c.case_id = (SELECT k.case_id FROM vynvori_support.case_intake_keys k WHERE k.owner_profile_id = p_owner AND k.intake_key = p_intake_key);
      RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', v_row.case_id, 'state', v_row.state, 'revision', v_row.revision, 'replayed', true, 'deduplicated', false);
  END;
  SELECT * INTO v_row FROM vynvori_support.support_cases c WHERE c.case_id = v_case;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', v_row.case_id, 'state', v_row.state, 'revision', v_row.revision, 'replayed', false, 'deduplicated', NOT v_created);
END
$fn$;

-- ---- system intake -------------------------------------------------------------------------------------------------------------------
-- A named component reports an observed fact (D2). It supplies the owner, the brand and the subject it ATTESTS, and a source_ref that
-- identifies this occurrence of the fact (a new occurrence uses a new ref). Idempotent on (source_kind, source_ref); at most one open
-- case per (owner, subject, kind). It can decide nothing: the case opens in state open and only staff move it.
CREATE FUNCTION vynvori_support.support_case_open_system(p_owner uuid, p_storefront text, p_kind text, p_source_kind text, p_source_ref text, p_subject_ref text, p_project_id text, p_package_id text, p_actor text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_hash text;
  v_case uuid := pg_catalog.gen_random_uuid();
  v_open uuid;
  v_previous uuid;
  v_attempt integer := 0;
  v_created boolean := false;
  v_row vynvori_support.support_cases%ROWTYPE;
  v_event_hash text;
  v_key text;
BEGIN
  IF p_owner IS NULL OR p_storefront IS NULL OR p_kind IS NULL OR p_source_kind IS NULL OR p_source_ref IS NULL OR p_subject_ref IS NULL OR p_actor IS NULL
     OR p_storefront !~ '^[a-z][a-z0-9-]{1,30}$' OR p_source_ref !~ '^[A-Za-z0-9._:/-]{1,128}$' OR p_subject_ref !~ '^[A-Za-z0-9._:/-]{1,128}$'
     OR p_actor !~ '^[a-z][A-Za-z0-9._:-]{0,127}$'
     OR (p_project_id IS NOT NULL AND p_project_id !~ '^[A-Za-z0-9._:/-]{1,128}$') OR (p_package_id IS NOT NULL AND p_package_id !~ '^[A-Za-z0-9._:/-]{1,128}$')
     OR p_source_kind = 'customer_report' OR NOT vynvori_support.support_case_kind_source_ok(p_kind, p_source_kind) THEN
    RAISE EXCEPTION 'malformed system case intake' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_hash := vynvori_support.support_case_command_hash('system|' || p_storefront || '|' || p_kind || '|' || p_source_kind || '|' || p_source_ref || '|' || p_owner::text || '|' || p_subject_ref
                                                      || '|' || COALESCE(p_project_id, '~') || '|' || COALESCE(p_package_id, '~'));
  v_key := 'sys:' || vynvori_support.support_case_command_hash(p_source_kind || '|' || p_source_ref);
  LOOP
    v_attempt := v_attempt + 1;
    SELECT c.* INTO v_row FROM vynvori_support.support_cases c WHERE c.source_kind = p_source_kind AND c.source_ref = p_source_ref;
    IF FOUND THEN
      SELECT e.command_hash INTO v_event_hash FROM vynvori_support.case_events e WHERE e.case_id = v_row.case_id AND e.seq = 1;
      IF v_event_hash <> v_hash THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'IDEMPOTENCY_CONFLICT'); END IF;
      RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', v_row.case_id, 'state', v_row.state, 'revision', v_row.revision, 'replayed', true, 'deduplicated', false);
    END IF;
    -- an occurrence that an earlier call deduplicated onto an open case is remembered, so a replay after that case closed never opens a second one
    SELECT k.intake_hash, k.case_id INTO v_event_hash, v_open FROM vynvori_support.case_intake_keys k WHERE k.intake_key = v_key LIMIT 1;
    IF FOUND THEN
      IF v_event_hash <> v_hash THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'IDEMPOTENCY_CONFLICT'); END IF;
      SELECT * INTO v_row FROM vynvori_support.support_cases c WHERE c.case_id = v_open;
      RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', v_row.case_id, 'state', v_row.state, 'revision', v_row.revision, 'replayed', true, 'deduplicated', false);
    END IF;
    SELECT c.case_id INTO v_previous FROM vynvori_support.support_cases c
      WHERE c.owner_profile_id = p_owner AND c.subject_ref = p_subject_ref AND c.kind = p_kind AND c.state = ANY (vynvori_support.support_case_terminal_states())
      ORDER BY c.created_at DESC, c.case_id DESC LIMIT 1;
    INSERT INTO vynvori_support.support_cases(case_id, owner_profile_id, storefront_id, kind, state, revision, subject_ref, project_id, package_id, source_kind, source_ref, previous_case_id)
      VALUES (v_case, p_owner, p_storefront, p_kind, 'open', 1, p_subject_ref, p_project_id, p_package_id, p_source_kind, p_source_ref, v_previous)
      ON CONFLICT DO NOTHING;
    IF FOUND THEN
      INSERT INTO vynvori_support.case_events(event_id, case_id, seq, event_kind, from_state, to_state, actor_kind, actor_ref, reason_code, command_key, command_hash, audit_id)
        VALUES (pg_catalog.gen_random_uuid(), v_case, 1, 'opened', NULL, 'open', 'system', p_actor, p_source_kind, 'open', v_hash, NULL);
      v_created := true;
      EXIT;
    END IF;
    SELECT c.case_id INTO v_open FROM vynvori_support.support_cases c
      WHERE c.owner_profile_id = p_owner AND c.subject_ref = p_subject_ref AND c.kind = p_kind AND NOT (c.state = ANY (vynvori_support.support_case_terminal_states()));
    IF FOUND THEN
      v_case := v_open;
      INSERT INTO vynvori_support.case_intake_keys(owner_profile_id, intake_key, intake_hash, case_id) VALUES (p_owner, v_key, v_hash, v_case) ON CONFLICT DO NOTHING;
      EXIT;
    END IF;
    IF v_attempt >= 2 THEN RAISE EXCEPTION 'could not settle the case intake' USING ERRCODE = 'serialization_failure'; END IF;
  END LOOP;
  SELECT * INTO v_row FROM vynvori_support.support_cases c WHERE c.case_id = v_case;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', v_row.case_id, 'state', v_row.state, 'revision', v_row.revision, 'replayed', false, 'deduplicated', NOT v_created);
END
$fn$;

-- ---- customer evidence ---------------------------------------------------------------------------------------------------------------
-- Owner only (the owner predicate is the single access rule; a foreign, absent or staff-only case is the same NOT_FOUND). Free text and
-- attachments need FOUNDER LIMITS passed per call: unset (NULL) refuses, so the capability is closed until the founder sets them.
-- A reply on an awaiting_customer case returns it to under_review in the same event. It never changes a balance, slot or package.
CREATE FUNCTION vynvori_support.support_case_add_evidence_customer(p_owner uuid, p_case_id uuid, p_kind text, p_body text, p_reference text, p_sha256 text, p_command_key text, p_max_chars integer, p_attachment_max integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_case vynvori_support.support_cases%ROWTYPE;
  v_event vynvori_support.case_events%ROWTYPE;
  v_hash text;
  v_to text;
  v_applied record;
BEGIN
  IF p_owner IS NULL OR p_case_id IS NULL OR p_kind IS NULL OR p_command_key IS NULL OR p_command_key !~ '^[A-Za-z0-9._:-]{1,128}$'
     OR p_kind NOT IN ('customer_message', 'customer_attachment_ref')
     OR (p_kind = 'customer_message' AND (p_body IS NULL OR p_reference IS NOT NULL OR p_sha256 IS NOT NULL OR p_body ~ '^[\s ​-‍  ⁠﻿]*$'))
     OR (p_kind = 'customer_attachment_ref' AND (p_body IS NOT NULL OR p_reference IS NULL OR p_reference !~ '^[A-Za-z0-9._:/-]{1,128}$' OR (p_sha256 IS NOT NULL AND p_sha256 !~ '^[0-9a-f]{64}$')))
     OR (p_max_chars IS NOT NULL AND p_max_chars < 1) OR (p_attachment_max IS NOT NULL AND p_attachment_max < 1) THEN
    RAISE EXCEPTION 'malformed customer evidence' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO v_case FROM vynvori_support.support_cases c
    WHERE c.case_id = p_case_id AND c.owner_profile_id = p_owner AND vynvori_support.support_case_kind_is_customer_visible(c.kind) FOR UPDATE;
  IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_FOUND'); END IF;
  v_hash := vynvori_support.support_case_command_hash('customer_evidence|' || p_kind || '|' || COALESCE(p_body, '~') || '|' || COALESCE(p_reference, '~') || '|' || COALESCE(p_sha256, '~'));
  SELECT * INTO v_event FROM vynvori_support.case_events e WHERE e.case_id = p_case_id AND e.actor_kind = 'customer' AND e.command_key = p_command_key;
  IF FOUND THEN
    IF v_event.command_hash <> v_hash THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'IDEMPOTENCY_CONFLICT'); END IF;
    RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'state', v_event.to_state, 'revision', v_event.seq, 'replayed', true);
  END IF;
  IF v_case.state = ANY (vynvori_support.support_case_terminal_states()) THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'CASE_CLOSED'); END IF;
  IF p_kind = 'customer_message' THEN
    IF p_max_chars IS NULL THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'LIMITS_UNSET'); END IF;
    IF pg_catalog.char_length(p_body) > p_max_chars THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'LIMIT_EXCEEDED'); END IF;
  ELSE
    IF p_attachment_max IS NULL THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'LIMITS_UNSET'); END IF;
    IF (SELECT pg_catalog.count(*) FROM vynvori_support.case_evidence ev WHERE ev.case_id = p_case_id AND ev.kind = 'customer_attachment_ref') >= p_attachment_max THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'LIMIT_EXCEEDED');
    END IF;
  END IF;
  v_to := CASE WHEN v_case.state = 'awaiting_customer' THEN 'under_review' ELSE v_case.state END;
  SELECT * INTO v_applied FROM vynvori_support.support_case_apply_event(p_case_id, 'evidence_added', v_to, 'customer', p_owner::text, 'customer_reply', p_command_key, v_hash, NULL, false, NULL);
  INSERT INTO vynvori_support.case_evidence(evidence_id, event_id, case_id, kind, visibility, body, reference, sha256, added_by_kind, added_by_ref)
    VALUES (pg_catalog.gen_random_uuid(), v_applied.a_event_id, p_case_id, p_kind, 'customer', p_body, p_reference, p_sha256, 'customer', p_owner::text);
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'state', v_to, 'revision', v_applied.a_revision, 'replayed', false);
END
$fn$;

-- ---- staff commands ------------------------------------------------------------------------------------------------------------------
-- Shared contract of every staff command: (1) staff_authorize with the case owner read here; a denial of any kind answers DENIED and
-- nothing else (the precise reason is in the audit row); (2) the case is locked FOR UPDATE and must belong to the named storefront, else
-- NOT_FOUND (identical for an absent case); (3) a repeated command key returns the recorded effect (replay) or IDEMPOTENCY_CONFLICT when
-- the payload differs; (4) a closed case answers CASE_CLOSED; (5) the expected revision must match (compare-and-swap) else STALE_REVISION.
CREATE FUNCTION vynvori_support.support_case_transition(p_actor uuid, p_case_id uuid, p_storefront text, p_to_state text, p_expected_revision integer, p_reason_code text, p_command_key text, p_correlation text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_gate record;
  v_case vynvori_support.support_cases%ROWTYPE;
  v_event vynvori_support.case_events%ROWTYPE;
  v_hash text;
  v_applied record;
BEGIN
  IF p_actor IS NULL OR p_case_id IS NULL OR p_storefront IS NULL OR p_to_state IS NULL OR p_expected_revision IS NULL OR p_reason_code IS NULL OR p_command_key IS NULL
     OR p_storefront !~ '^[a-z][a-z0-9-]{1,30}$' OR NOT (p_to_state = ANY (vynvori_support.support_case_states())) OR p_expected_revision < 1
     OR p_reason_code !~ '^[a-z][a-z0-9_]{0,63}$' OR p_command_key !~ '^[A-Za-z0-9._:-]{1,128}$' OR (p_correlation IS NOT NULL AND p_correlation !~ '^[A-Za-z0-9._:-]{1,128}$') THEN
    RAISE EXCEPTION 'malformed case command' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO v_gate FROM vynvori_support.support_case_staff_gate(p_actor, vynvori_support.support_case_transition_permission(p_to_state), 'case', p_case_id::text, p_case_id, p_storefront, p_correlation);
  IF NOT v_gate.g_allowed THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'DENIED'); END IF;
  SELECT * INTO v_case FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id AND c.storefront_id = p_storefront FOR UPDATE;
  IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_FOUND'); END IF;
  v_hash := vynvori_support.support_case_command_hash('transition|' || p_to_state || '|' || p_expected_revision::text || '|' || p_reason_code);
  SELECT * INTO v_event FROM vynvori_support.case_events e WHERE e.case_id = p_case_id AND e.actor_kind = 'staff' AND e.command_key = p_command_key;
  IF FOUND THEN
    IF v_event.command_hash <> v_hash OR v_event.actor_ref <> v_gate.g_grant_id::text THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'IDEMPOTENCY_CONFLICT'); END IF;
    RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'state', v_event.to_state, 'revision', v_event.seq, 'replayed', true);
  END IF;
  IF v_case.state = ANY (vynvori_support.support_case_terminal_states()) THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'CASE_CLOSED'); END IF;
  IF v_case.revision <> p_expected_revision THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'STALE_REVISION', 'currentRevision', v_case.revision); END IF;
  IF p_to_state = 'assigned' THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'USE_ASSIGN'); END IF;
  IF NOT vynvori_support.support_case_transition_allowed(v_case.state, p_to_state) THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'ILLEGAL_TRANSITION'); END IF;
  SELECT * INTO v_applied FROM vynvori_support.support_case_apply_event(p_case_id, 'state_changed', p_to_state, 'staff', v_gate.g_grant_id::text, p_reason_code, p_command_key, v_hash, v_gate.g_audit_id, false, NULL);
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'state', p_to_state, 'revision', v_applied.a_revision, 'replayed', false);
END
$fn$;

-- Assign (or reassign) the case. The assignee must hold a current, unrevoked grant with case:read for the case's storefront and must
-- not be the case owner. open and triaged cases become assigned; later states keep their state.
CREATE FUNCTION vynvori_support.support_case_assign(p_actor uuid, p_case_id uuid, p_storefront text, p_assignee uuid, p_expected_revision integer, p_command_key text, p_correlation text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_gate record;
  v_case vynvori_support.support_cases%ROWTYPE;
  v_event vynvori_support.case_events%ROWTYPE;
  v_hash text;
  v_to text;
  v_applied record;
  v_now timestamptz := pg_catalog.clock_timestamp();
BEGIN
  IF p_actor IS NULL OR p_case_id IS NULL OR p_storefront IS NULL OR p_assignee IS NULL OR p_expected_revision IS NULL OR p_command_key IS NULL
     OR p_storefront !~ '^[a-z][a-z0-9-]{1,30}$' OR p_expected_revision < 1 OR p_command_key !~ '^[A-Za-z0-9._:-]{1,128}$'
     OR (p_correlation IS NOT NULL AND p_correlation !~ '^[A-Za-z0-9._:-]{1,128}$') THEN
    RAISE EXCEPTION 'malformed case command' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO v_gate FROM vynvori_support.support_case_staff_gate(p_actor, 'case:assign', 'case', p_case_id::text, p_case_id, p_storefront, p_correlation);
  IF NOT v_gate.g_allowed THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'DENIED'); END IF;
  SELECT * INTO v_case FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id AND c.storefront_id = p_storefront FOR UPDATE;
  IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_FOUND'); END IF;
  v_hash := vynvori_support.support_case_command_hash('assign|' || p_assignee::text || '|' || p_expected_revision::text);
  SELECT * INTO v_event FROM vynvori_support.case_events e WHERE e.case_id = p_case_id AND e.actor_kind = 'staff' AND e.command_key = p_command_key;
  IF FOUND THEN
    IF v_event.command_hash <> v_hash OR v_event.actor_ref <> v_gate.g_grant_id::text THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'IDEMPOTENCY_CONFLICT'); END IF;
    RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'state', v_event.to_state, 'revision', v_event.seq, 'replayed', true);
  END IF;
  IF v_case.state = ANY (vynvori_support.support_case_terminal_states()) THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'CASE_CLOSED'); END IF;
  IF v_case.revision <> p_expected_revision THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'STALE_REVISION', 'currentRevision', v_case.revision); END IF;
  IF v_case.assignee_profile_id IS NOT DISTINCT FROM p_assignee THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'ALREADY_ASSIGNED'); END IF;
  -- Eligibility of the assignee: the same fresh-grant rule as staff_authorize (unrevoked, inside its window, permission and storefront listed), no audit row.
  IF p_assignee = v_case.owner_profile_id OR NOT EXISTS (
    SELECT 1 FROM vynvori_support.staff_grants g
    WHERE g.profile_id = p_assignee AND NOT EXISTS (SELECT 1 FROM vynvori_support.staff_grant_events e WHERE e.grant_id = g.grant_id AND e.event_kind = 'revoked')
      AND g.valid_from <= v_now AND v_now < g.valid_until AND 'case:read' = ANY (g.permissions) AND p_storefront = ANY (g.storefront_scope)
  ) THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'INVALID_ASSIGNEE'); END IF;
  v_to := CASE WHEN v_case.state IN ('open', 'triaged') THEN 'assigned' ELSE v_case.state END;
  SELECT * INTO v_applied FROM vynvori_support.support_case_apply_event(p_case_id, 'assigned', v_to, 'staff', v_gate.g_grant_id::text, 'assigned', p_command_key, v_hash, v_gate.g_audit_id, true, p_assignee);
  INSERT INTO vynvori_support.case_assignments(assignment_id, event_id, case_id, assignee_profile_id, assigned_by_grant_id)
    VALUES (pg_catalog.gen_random_uuid(), v_applied.a_event_id, p_case_id, p_assignee, v_gate.g_grant_id);
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'state', v_to, 'revision', v_applied.a_revision, 'replayed', false);
END
$fn$;

-- Staff note or evidence reference (internal only). Needs case:read_evidence. A note needs the founder's length limit (NULL refuses).
CREATE FUNCTION vynvori_support.support_case_add_evidence_staff(p_actor uuid, p_case_id uuid, p_storefront text, p_kind text, p_body text, p_reference text, p_sha256 text, p_command_key text, p_max_chars integer, p_correlation text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_gate record;
  v_case vynvori_support.support_cases%ROWTYPE;
  v_event vynvori_support.case_events%ROWTYPE;
  v_hash text;
  v_applied record;
BEGIN
  IF p_actor IS NULL OR p_case_id IS NULL OR p_storefront IS NULL OR p_kind IS NULL OR p_command_key IS NULL
     OR p_storefront !~ '^[a-z][a-z0-9-]{1,30}$' OR p_command_key !~ '^[A-Za-z0-9._:-]{1,128}$' OR (p_correlation IS NOT NULL AND p_correlation !~ '^[A-Za-z0-9._:-]{1,128}$')
     OR p_kind NOT IN ('staff_note', 'staff_evidence_ref')
     OR (p_kind = 'staff_note' AND (p_body IS NULL OR p_reference IS NOT NULL OR p_sha256 IS NOT NULL OR p_body ~ '^[\s ​-‍  ⁠﻿]*$'))
     OR (p_kind = 'staff_evidence_ref' AND (p_body IS NOT NULL OR p_reference IS NULL OR p_reference !~ '^[A-Za-z0-9._:/-]{1,128}$' OR (p_sha256 IS NOT NULL AND p_sha256 !~ '^[0-9a-f]{64}$')))
     OR (p_max_chars IS NOT NULL AND p_max_chars < 1) THEN
    RAISE EXCEPTION 'malformed case command' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO v_gate FROM vynvori_support.support_case_staff_gate(p_actor, 'case:read_evidence', 'case', p_case_id::text, p_case_id, p_storefront, p_correlation);
  IF NOT v_gate.g_allowed THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'DENIED'); END IF;
  SELECT * INTO v_case FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id AND c.storefront_id = p_storefront FOR UPDATE;
  IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_FOUND'); END IF;
  v_hash := vynvori_support.support_case_command_hash('staff_evidence|' || p_kind || '|' || COALESCE(p_body, '~') || '|' || COALESCE(p_reference, '~') || '|' || COALESCE(p_sha256, '~'));
  SELECT * INTO v_event FROM vynvori_support.case_events e WHERE e.case_id = p_case_id AND e.actor_kind = 'staff' AND e.command_key = p_command_key;
  IF FOUND THEN
    IF v_event.command_hash <> v_hash OR v_event.actor_ref <> v_gate.g_grant_id::text THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'IDEMPOTENCY_CONFLICT'); END IF;
    RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'state', v_event.to_state, 'revision', v_event.seq, 'replayed', true);
  END IF;
  IF v_case.state = ANY (vynvori_support.support_case_terminal_states()) THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'CASE_CLOSED'); END IF;
  IF p_kind = 'staff_note' THEN
    IF p_max_chars IS NULL THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'LIMITS_UNSET'); END IF;
    IF pg_catalog.char_length(p_body) > p_max_chars THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'LIMIT_EXCEEDED'); END IF;
  END IF;
  SELECT * INTO v_applied FROM vynvori_support.support_case_apply_event(p_case_id, 'evidence_added', v_case.state, 'staff', v_gate.g_grant_id::text, 'staff_evidence', p_command_key, v_hash, v_gate.g_audit_id, false, NULL);
  INSERT INTO vynvori_support.case_evidence(evidence_id, event_id, case_id, kind, visibility, body, reference, sha256, added_by_kind, added_by_ref)
    VALUES (pg_catalog.gen_random_uuid(), v_applied.a_event_id, p_case_id, p_kind, 'internal', p_body, p_reference, p_sha256, 'staff', v_gate.g_grant_id::text);
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'caseId', p_case_id, 'state', v_case.state, 'revision', v_applied.a_revision, 'replayed', false);
END
$fn$;

-- ---- reads ---------------------------------------------------------------------------------------------------------------------------
-- Staff read of one case. Without evidence it needs case:read; with evidence it needs case:read_evidence (the read is itself audited:
-- resource kind case_evidence). Returns events and, if asked, evidence; never a command key or hash.
CREATE FUNCTION vynvori_support.support_case_staff_get(p_actor uuid, p_case_id uuid, p_storefront text, p_include_evidence boolean, p_correlation text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_gate record;
  v_case vynvori_support.support_cases%ROWTYPE;
  v_events jsonb;
  v_evidence jsonb := NULL;
BEGIN
  IF p_actor IS NULL OR p_case_id IS NULL OR p_storefront IS NULL OR p_include_evidence IS NULL OR p_storefront !~ '^[a-z][a-z0-9-]{1,30}$'
     OR (p_correlation IS NOT NULL AND p_correlation !~ '^[A-Za-z0-9._:-]{1,128}$') THEN
    RAISE EXCEPTION 'malformed case command' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO v_gate FROM vynvori_support.support_case_staff_gate(p_actor, CASE WHEN p_include_evidence THEN 'case:read_evidence' ELSE 'case:read' END,
    CASE WHEN p_include_evidence THEN 'case_evidence' ELSE 'case' END, p_case_id::text, p_case_id, p_storefront, p_correlation);
  IF NOT v_gate.g_allowed THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'DENIED'); END IF;
  SELECT * INTO v_case FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id AND c.storefront_id = p_storefront;
  IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_FOUND'); END IF;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('seq', e.seq, 'eventKind', e.event_kind, 'fromState', e.from_state, 'toState', e.to_state,
      'actorKind', e.actor_kind, 'actorRef', e.actor_ref, 'reasonCode', e.reason_code, 'at', vynvori_support.support_ts(e.created_at)) ORDER BY e.seq), '[]'::jsonb)
    INTO v_events FROM vynvori_support.case_events e WHERE e.case_id = p_case_id;
  IF p_include_evidence THEN
    SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('evidenceId', ev.evidence_id, 'eventSeq', e.seq, 'kind', ev.kind, 'visibility', ev.visibility, 'body', ev.body,
        'reference', ev.reference, 'sha256', ev.sha256, 'addedByKind', ev.added_by_kind, 'addedByRef', ev.added_by_ref, 'at', vynvori_support.support_ts(ev.created_at)) ORDER BY e.seq), '[]'::jsonb)
      INTO v_evidence FROM vynvori_support.case_evidence ev JOIN vynvori_support.case_events e ON e.event_id = ev.event_id WHERE ev.case_id = p_case_id;
  END IF;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'case', pg_catalog.jsonb_build_object(
    'caseId', v_case.case_id, 'ownerProfileId', v_case.owner_profile_id, 'storefrontId', v_case.storefront_id, 'kind', v_case.kind, 'state', v_case.state, 'revision', v_case.revision,
    'subjectRef', v_case.subject_ref, 'projectId', v_case.project_id, 'packageId', v_case.package_id, 'sourceKind', v_case.source_kind, 'sourceRef', v_case.source_ref,
    'previousCaseId', v_case.previous_case_id, 'assigneeProfileId', v_case.assignee_profile_id,
    'createdAt', vynvori_support.support_ts(v_case.created_at), 'updatedAt', vynvori_support.support_ts(v_case.updated_at)),
    'events', v_events, 'evidence', v_evidence);
END
$fn$;

-- Staff inbox: cases of ONE storefront, newest first, keyset-paged. p_limit is required (no default: a page size is the caller's value).
-- Optional filters: state, assignee. The cursor is the (created_at, case_id) of the last item of the previous page.
CREATE FUNCTION vynvori_support.support_case_staff_list(p_actor uuid, p_storefront text, p_state text, p_assignee uuid, p_after_created text, p_after_id uuid, p_limit integer, p_correlation text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_gate record;
  v_after timestamptz;
  v_items jsonb;
  v_next jsonb := NULL;
  v_count integer;
BEGIN
  IF p_actor IS NULL OR p_storefront IS NULL OR p_limit IS NULL OR p_limit < 1 OR p_limit > 2147483646 OR p_storefront !~ '^[a-z][a-z0-9-]{1,30}$'
     OR (p_state IS NOT NULL AND NOT (p_state = ANY (vynvori_support.support_case_states()))) OR ((p_after_created IS NULL) <> (p_after_id IS NULL))
     OR (p_correlation IS NOT NULL AND p_correlation !~ '^[A-Za-z0-9._:-]{1,128}$') THEN
    RAISE EXCEPTION 'malformed case query' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_after_created IS NOT NULL THEN
    BEGIN
      v_after := p_after_created::timestamptz;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'malformed case cursor' USING ERRCODE = 'invalid_parameter_value';
    END;
  END IF;
  SELECT * INTO v_gate FROM vynvori_support.support_case_staff_gate(p_actor, 'case:read', 'case_queue', 'queue:' || p_storefront, NULL, p_storefront, p_correlation);
  IF NOT v_gate.g_allowed THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'DENIED'); END IF;
  SELECT pg_catalog.jsonb_agg(row_json ORDER BY created_at DESC, case_id DESC), pg_catalog.count(*) INTO v_items, v_count FROM (
    SELECT c.created_at, c.case_id, pg_catalog.jsonb_build_object('caseId', c.case_id, 'kind', c.kind, 'state', c.state, 'revision', c.revision,
             'assigneeProfileId', c.assignee_profile_id, 'createdAt', vynvori_support.support_ts(c.created_at), 'updatedAt', vynvori_support.support_ts(c.updated_at)) AS row_json
      FROM vynvori_support.support_cases c
     WHERE c.storefront_id = p_storefront AND (p_state IS NULL OR c.state = p_state) AND (p_assignee IS NULL OR c.assignee_profile_id = p_assignee)
       AND (v_after IS NULL OR (c.created_at, c.case_id) < (v_after, p_after_id))
     ORDER BY c.created_at DESC, c.case_id DESC LIMIT p_limit + 1) page;
  v_items := COALESCE(v_items, '[]'::jsonb);
  IF v_count > p_limit THEN
    v_items := v_items - p_limit;
    v_next := pg_catalog.jsonb_build_object('createdAt', v_items -> (p_limit - 1) ->> 'createdAt', 'caseId', v_items -> (p_limit - 1) ->> 'caseId');
  END IF;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'items', v_items, 'next', v_next);
END
$fn$;

-- Customer reads: the owner predicate is the only access rule (never a host header, never a storefront). A foreign, absent or
-- staff-only (quarantine_review) case is the same NOT_FOUND. Only the allow-listed columns leave the database.
CREATE FUNCTION vynvori_support.support_case_customer_get(p_owner uuid, p_case_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_case vynvori_support.support_cases%ROWTYPE;
BEGIN
  IF p_owner IS NULL OR p_case_id IS NULL THEN RAISE EXCEPTION 'malformed case query' USING ERRCODE = 'invalid_parameter_value'; END IF;
  SELECT * INTO v_case FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id AND c.owner_profile_id = p_owner AND vynvori_support.support_case_kind_is_customer_visible(c.kind);
  IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_FOUND'); END IF;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'case', pg_catalog.jsonb_build_object('caseId', v_case.case_id, 'kind', v_case.kind, 'state', v_case.state,
    'storefrontId', v_case.storefront_id, 'createdAt', vynvori_support.support_ts(v_case.created_at)));
END
$fn$;

CREATE FUNCTION vynvori_support.support_case_customer_list(p_owner uuid, p_after_created text, p_after_id uuid, p_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_after timestamptz;
  v_items jsonb;
  v_next jsonb := NULL;
  v_count integer;
BEGIN
  IF p_owner IS NULL OR p_limit IS NULL OR p_limit < 1 OR p_limit > 2147483646 OR ((p_after_created IS NULL) <> (p_after_id IS NULL)) THEN
    RAISE EXCEPTION 'malformed case query' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_after_created IS NOT NULL THEN
    BEGIN
      v_after := p_after_created::timestamptz;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'malformed case cursor' USING ERRCODE = 'invalid_parameter_value';
    END;
  END IF;
  SELECT pg_catalog.jsonb_agg(row_json ORDER BY created_at DESC, case_id DESC), pg_catalog.count(*) INTO v_items, v_count FROM (
    SELECT c.created_at, c.case_id, pg_catalog.jsonb_build_object('caseId', c.case_id, 'kind', c.kind, 'state', c.state, 'storefrontId', c.storefront_id,
             'createdAt', vynvori_support.support_ts(c.created_at)) AS row_json
      FROM vynvori_support.support_cases c
     WHERE c.owner_profile_id = p_owner AND vynvori_support.support_case_kind_is_customer_visible(c.kind) AND (v_after IS NULL OR (c.created_at, c.case_id) < (v_after, p_after_id))
     ORDER BY c.created_at DESC, c.case_id DESC LIMIT p_limit + 1) page;
  v_items := COALESCE(v_items, '[]'::jsonb);
  IF v_count > p_limit THEN
    v_items := v_items - p_limit;
    v_next := pg_catalog.jsonb_build_object('createdAt', v_items -> (p_limit - 1) ->> 'createdAt', 'caseId', v_items -> (p_limit - 1) ->> 'caseId');
  END IF;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'items', v_items, 'next', v_next);
END
$fn$;

-- ---- invariant checker (report only; never mutates) ---------------------------------------------------------------------------------
-- Returns one row per violated invariant. Used by the tests and, later, by SA12's monitors. Needs SELECT on the support tables.
CREATE FUNCTION vynvori_support.support_case_invariant_violations() RETURNS TABLE(v_case_id uuid, v_invariant text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT c.case_id, 'state_matches_last_event' FROM vynvori_support.support_cases c
    WHERE c.state IS DISTINCT FROM (SELECT e.to_state FROM vynvori_support.case_events e WHERE e.case_id = c.case_id ORDER BY e.seq DESC LIMIT 1)
  UNION ALL
  SELECT c.case_id, 'revision_equals_event_count' FROM vynvori_support.support_cases c
    WHERE c.revision <> (SELECT pg_catalog.count(*) FROM vynvori_support.case_events e WHERE e.case_id = c.case_id)
       OR c.revision <> COALESCE((SELECT pg_catalog.max(e.seq) FROM vynvori_support.case_events e WHERE e.case_id = c.case_id), 0)
  UNION ALL
  SELECT e.case_id, 'event_chain_continues' FROM vynvori_support.case_events e
    WHERE e.seq > 1 AND e.from_state IS DISTINCT FROM (SELECT p.to_state FROM vynvori_support.case_events p WHERE p.case_id = e.case_id AND p.seq = e.seq - 1)
  UNION ALL
  SELECT c.case_id, 'first_event_is_opened' FROM vynvori_support.support_cases c
    WHERE NOT EXISTS (SELECT 1 FROM vynvori_support.case_events e WHERE e.case_id = c.case_id AND e.seq = 1 AND e.event_kind = 'opened')
  UNION ALL
  SELECT c.case_id, 'assignee_matches_last_assignment' FROM vynvori_support.support_cases c
    WHERE c.assignee_profile_id IS DISTINCT FROM (SELECT a.assignee_profile_id FROM vynvori_support.case_assignments a JOIN vynvori_support.case_events e ON e.event_id = a.event_id
                                                   WHERE a.case_id = c.case_id ORDER BY e.seq DESC LIMIT 1)
  UNION ALL
  SELECT e.case_id, 'staff_event_has_allow_audit' FROM vynvori_support.case_events e
    WHERE e.actor_kind = 'staff' AND NOT EXISTS (SELECT 1 FROM vynvori_support.staff_audit a WHERE a.audit_id = e.audit_id AND a.decision = 'allow'
                                                  AND a.grant_id::text = e.actor_ref AND a.resource_id = e.case_id::text)
  UNION ALL
  SELECT c.case_id, 'nothing_after_closure' FROM vynvori_support.support_cases c
    WHERE c.state = ANY (vynvori_support.support_case_terminal_states())
      AND EXISTS (SELECT 1 FROM vynvori_support.case_events e WHERE e.case_id = c.case_id AND e.seq > (SELECT pg_catalog.min(t.seq) FROM vynvori_support.case_events t WHERE t.case_id = c.case_id AND t.to_state = ANY (vynvori_support.support_case_terminal_states())))
$fn$;

-- Pure helpers keep PUBLIC EXECUTE on purpose (CHECK constraints evaluate them as the writing role; they read no table). Everything that
-- reads a table, runs a trigger or decides is revoked from PUBLIC. EXECUTE on the ten command functions is granted by the founder-run
-- rollout to ONE runtime role (SA13 proposal); this migration grants nothing.
REVOKE ALL ON FUNCTION vynvori_support.support_case_write_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_case_update_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_case_event_check() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_case_child_check() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_case_staff_gate(uuid,text,text,text,uuid,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_case_apply_event(uuid,text,text,text,text,text,text,text,uuid,boolean,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_case_open_customer(uuid,text,text,text,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_case_open_system(uuid,text,text,text,text,text,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_case_add_evidence_customer(uuid,uuid,text,text,text,text,text,integer,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_case_transition(uuid,uuid,text,text,integer,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_case_assign(uuid,uuid,text,uuid,integer,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_case_add_evidence_staff(uuid,uuid,text,text,text,text,text,text,integer,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_case_staff_get(uuid,uuid,text,boolean,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_case_staff_list(uuid,text,text,uuid,text,uuid,integer,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_case_customer_get(uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_case_customer_list(uuid,text,uuid,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_case_invariant_violations() FROM PUBLIC;
