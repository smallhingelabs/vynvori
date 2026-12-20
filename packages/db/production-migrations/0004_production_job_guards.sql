-- 0004_production_job_guards (M5 S6; ADR-0031 D2, D3, D4, D8, D9, D10, D13 and the S6 addendum; plan section 7 S6). Production journal
-- number 0004, allocated to M5 S6 by Root on 2026-12-20 11:04Z (registry row in the S6 PR; the lock key stays (742110, 6); no new key).
--
-- WHAT IT IS. The Plane E job store in the database: every pre-release transition, the binding of a job to its current proof and master,
-- append-only human QA decisions, customer proof approvals, production holds and the release to the print partner. It ALTERs the two
-- tables of 0001 additively and on purpose (the plan's "S6 relaxes the state CHECK by its own migration", ADR-0031 M4 boundary row A2):
-- the state CHECKs widen to the fifteen Plane E states, the reason CHECK follows them, and the history table gains three NULLable
-- columns (command, actor, evidence reference). It replaces three 0001 function bodies under the same signatures (the job and history
-- guards and cancel_production_jobs_before_release) and the rollback restores them byte for byte. It reads, never alters, identity,
-- composition, 0002 and 0003. No GRANT, no role, no owner change, no seed and no defaulted value; the only REVOKEs are FROM PUBLIC.
--
-- WHO WRITES IT (D3). Only SECURITY DEFINER commands. A job's state changes only inside apply_production_transition (an internal definer
-- that no role is ever granted) or the order cancel of 0001. Every guard admits a write only while current_user owns the one function
-- meant to write that table, compared by name and failing CLOSED when the function is missing, so a role that merely holds INSERT,
-- UPDATE, pg_write_all_data or superuser is refused once the rollout re-owns the functions to a dedicated NOLOGIN role and grants EXECUTE
-- on the command set to one caller role (founder-executed, never in a migration). Every guard is ENABLE ALWAYS, including the 0001
-- guards this migration hardens, so session_replication_role = replica does not switch them off.
--
-- DEFENCE IN DEPTH. The job UPDATE guard itself checks the edge against the contract graph (plane_e_edge mirrors PLANE_E_GRAPH, and a test
-- keeps them equal) and the evidence each target state needs: a binding for awaiting_human_qa, the customer's approval of the current
-- proof after a reapproval, enough valid approvals on the current binding for approved_for_print, recorded invalidations for the guarded
-- G2 edge approved_for_print -> awaiting_human_qa, and a partner_releases row for released_to_partner. So even a function owner writing
-- through a TEMP-table trigger at depth 2 (the M7 attack) cannot invent a transition the commands would refuse.
--
-- NULL SAFETY. A CHECK or IF that evaluates to NULL passes in PostgreSQL, so every comparison below is IS [NOT] DISTINCT FROM, COALESCE
-- or an explicit IS NULL test.
--
-- VALUES. None. The payment re-check maximum age and the step-up maximum age are founder values the caller passes in; NULL denies.
-- The two-approver threshold is a per-job snapshot the caller sets; unset means one human decision (plan Q6). The print-release flag
-- is an argument the caller evaluates; only true releases, and no file in this repository sets it true.
DO $guard$
BEGIN
  IF pg_catalog.to_regclass('vynvori_production.render_manifest_pairs') IS NULL THEN
    RAISE EXCEPTION 'production 0004 needs 0003_render_artifact_manifests first';
  END IF;
END
$guard$;

-- ---- 0001 tables, widened additively ---------------------------------------------------------------------------------------------
ALTER TABLE vynvori_production.production_jobs DROP CONSTRAINT production_jobs_state_check;
ALTER TABLE vynvori_production.production_jobs ADD CONSTRAINT production_jobs_state_check CHECK (state IN (
  'pending_asset_verification', 'preflight_pending', 'preflight_blocked', 'awaiting_human_qa', 'needs_customer_reapproval',
  'approved_for_print', 'released_to_partner', 'printing', 'printed', 'packed', 'awaiting_dispatch', 'shipped', 'delivered',
  'cancelled_before_release', 'production_exception'));
-- A reason is carried exactly by the three states that mean "stopped": blocked before QA, cancelled, or an exception.
ALTER TABLE vynvori_production.production_jobs DROP CONSTRAINT production_jobs_reason;
ALTER TABLE vynvori_production.production_jobs ADD CONSTRAINT production_jobs_reason
  CHECK ((state IN ('preflight_blocked', 'cancelled_before_release', 'production_exception')) = (state_reason IS NOT NULL));
ALTER TABLE vynvori_production.production_job_transitions DROP CONSTRAINT production_job_transitions_to_state_check;
ALTER TABLE vynvori_production.production_job_transitions ADD CONSTRAINT production_job_transitions_to_state_check CHECK (to_state IN (
  'pending_asset_verification', 'preflight_pending', 'preflight_blocked', 'awaiting_human_qa', 'needs_customer_reapproval',
  'approved_for_print', 'released_to_partner', 'printing', 'printed', 'packed', 'awaiting_dispatch', 'shipped', 'delivered',
  'cancelled_before_release', 'production_exception'));
ALTER TABLE vynvori_production.production_job_transitions
  ADD COLUMN command text NULL CHECK (command IS NULL OR command ~ '^[a-z][a-z_]{2,63}$'),
  ADD COLUMN actor_user_id uuid NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  ADD COLUMN evidence_ref text NULL CHECK (evidence_ref IS NULL OR evidence_ref ~ '^[A-Za-z0-9._:-]{1,160}$');

-- ---- the contract graph, mirrored (a test keeps it equal to PLANE_E_GRAPH; the guarded G2 edge is deliberately absent) -----------
CREATE FUNCTION vynvori_production.plane_e_edge(p_from text, p_to text) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT EXISTS (SELECT 1 FROM (VALUES
    ('pending_asset_verification', 'preflight_pending'), ('pending_asset_verification', 'cancelled_before_release'),
    ('pending_asset_verification', 'production_exception'),
    ('preflight_pending', 'awaiting_human_qa'), ('preflight_pending', 'preflight_blocked'), ('preflight_pending', 'cancelled_before_release'),
    ('preflight_pending', 'production_exception'),
    ('preflight_blocked', 'preflight_pending'), ('preflight_blocked', 'cancelled_before_release'),
    ('awaiting_human_qa', 'approved_for_print'), ('awaiting_human_qa', 'needs_customer_reapproval'),
    ('awaiting_human_qa', 'cancelled_before_release'), ('awaiting_human_qa', 'production_exception'),
    ('needs_customer_reapproval', 'awaiting_human_qa'), ('needs_customer_reapproval', 'cancelled_before_release'),
    ('needs_customer_reapproval', 'production_exception'),
    ('approved_for_print', 'released_to_partner'), ('approved_for_print', 'cancelled_before_release'),
    ('approved_for_print', 'production_exception'),
    ('released_to_partner', 'printing'), ('released_to_partner', 'production_exception'),
    ('printing', 'printed'), ('printing', 'production_exception'),
    ('printed', 'packed'), ('printed', 'production_exception'),
    ('packed', 'awaiting_dispatch'), ('packed', 'production_exception'),
    ('awaiting_dispatch', 'shipped'), ('awaiting_dispatch', 'production_exception'),
    ('shipped', 'delivered'), ('shipped', 'production_exception'),
    ('production_exception', 'production_exception')) AS e(f, t)
   WHERE e.f = p_from AND e.t = p_to)
$fn$;

-- ---- new append-only tables ------------------------------------------------------------------------------------------------------
-- The proof and master a job is currently bound to. seq 1 is written when preflight passes; every material re-render appends seq + 1.
-- The current binding is the highest seq. D8: any change of the proof or master SHA-256 is material.
CREATE TABLE vynvori_production.production_job_bindings (
  production_job_id uuid NOT NULL REFERENCES vynvori_production.production_jobs(id) ON DELETE RESTRICT,
  seq integer NOT NULL CHECK (seq >= 1),
  proof_manifest_id uuid NOT NULL REFERENCES vynvori_production.render_artifact_manifests(id) ON DELETE RESTRICT,
  master_manifest_id uuid NOT NULL REFERENCES vynvori_production.render_artifact_manifests(id) ON DELETE RESTRICT,
  proof_sha256 text NOT NULL CHECK (proof_sha256 ~ '^[a-f0-9]{64}$'),
  master_sha256 text NOT NULL CHECK (master_sha256 ~ '^[a-f0-9]{64}$'),
  preflight_report_sha256 text NOT NULL CHECK (preflight_report_sha256 ~ '^[a-f0-9]{64}$'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (production_job_id, seq),
  CONSTRAINT production_job_bindings_distinct CHECK (proof_sha256 <> master_sha256 AND proof_manifest_id <> master_manifest_id)
);

-- D4 two-person mechanism: a per-job policy snapshot, written once before any decision. No row means one human decision.
CREATE TABLE vynvori_production.production_qa_policies (
  production_job_id uuid PRIMARY KEY REFERENCES vynvori_production.production_jobs(id) ON DELETE RESTRICT,
  required_approvals integer NOT NULL CHECK (required_approvals BETWEEN 1 AND 2),
  actor_user_id uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- D4: one append-only human decision, bound to the exact binding and hashes it was made on.
CREATE TABLE vynvori_production.qa_decisions (
  id uuid PRIMARY KEY,
  production_job_id uuid NOT NULL REFERENCES vynvori_production.production_jobs(id) ON DELETE RESTRICT,
  binding_seq integer NOT NULL,
  storefront_id text NOT NULL CHECK (storefront_id ~ '^[a-z][a-z0-9-]{1,30}$'),
  actor_user_id uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  role_snapshot text NOT NULL CHECK (role_snapshot IN ('qa_reviewer', 'administrator')),
  step_up_at timestamptz NULL,
  proof_sha256 text NOT NULL CHECK (proof_sha256 ~ '^[a-f0-9]{64}$'),
  master_sha256 text NOT NULL CHECK (master_sha256 ~ '^[a-f0-9]{64}$'),
  print_profile_id text NOT NULL,
  print_profile_version text NOT NULL,
  composition_version_id uuid NOT NULL,
  scene_sha256 text NOT NULL CHECK (scene_sha256 ~ '^[a-f0-9]{64}$'),
  rights_outcome text NOT NULL CHECK (rights_outcome IN ('cleared', 'not_cleared')),
  rights_storefront_shown text NOT NULL,
  decision text NOT NULL CHECK (decision IN ('approved', 'rejected', 'request_customer_reapproval', 'hold')),
  reason text NULL CHECK (reason IS NULL OR char_length(reason) BETWEEN 1 AND 500),
  evidence_refs text[] NOT NULL CHECK (cardinality(evidence_refs) <= 20),
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT qa_decisions_binding FOREIGN KEY (production_job_id, binding_seq)
    REFERENCES vynvori_production.production_job_bindings(production_job_id, seq) ON DELETE RESTRICT,
  CONSTRAINT qa_decisions_reason CHECK ((decision = 'approved') = (reason IS NULL)),
  CONSTRAINT qa_decisions_rights CHECK (decision <> 'approved' OR rights_outcome = 'cleared'),
  CONSTRAINT qa_decisions_storefront_shown CHECK (rights_storefront_shown = storefront_id),
  CONSTRAINT qa_decisions_step_up CHECK (decision <> 'approved' OR step_up_at IS NOT NULL)
);
-- One approval per reviewer per binding: the two-person rule counts distinct people, never the same person twice.
CREATE UNIQUE INDEX qa_decisions_one_approval ON vynvori_production.qa_decisions (production_job_id, binding_seq, actor_user_id) WHERE decision = 'approved';
CREATE INDEX qa_decisions_job ON vynvori_production.qa_decisions (production_job_id, binding_seq);

-- D8: an approval made unusable by a material re-render, recorded durably BEFORE the job moves (contract QaApprovalInvalidationContextV1).
CREATE TABLE vynvori_production.qa_approval_invalidations (
  qa_decision_id uuid PRIMARY KEY REFERENCES vynvori_production.qa_decisions(id) ON DELETE RESTRICT,
  production_job_id uuid NOT NULL REFERENCES vynvori_production.production_jobs(id) ON DELETE RESTRICT,
  superseded_by_seq integer NOT NULL CHECK (superseded_by_seq >= 2),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- D8: the customer's explicit approval of one exact proof. Not QA, and QA is not this.
CREATE TABLE vynvori_production.customer_proof_approvals (
  id uuid PRIMARY KEY,
  production_job_id uuid NOT NULL REFERENCES vynvori_production.production_jobs(id) ON DELETE RESTRICT,
  binding_seq integer NOT NULL,
  owner_user_id uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  proof_sha256 text NOT NULL CHECK (proof_sha256 ~ '^[a-f0-9]{64}$'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT customer_proof_approvals_once UNIQUE (production_job_id, binding_seq),
  CONSTRAINT customer_proof_approvals_binding FOREIGN KEY (production_job_id, binding_seq)
    REFERENCES vynvori_production.production_job_bindings(production_job_id, seq) ON DELETE RESTRICT
);

-- D13: stop a job, an order line or a whole storefront (the IP-complaint path). Append-only: a lift is a separate row.
CREATE TABLE vynvori_production.production_holds (
  id uuid PRIMARY KEY,
  scope text NOT NULL CHECK (scope IN ('job', 'line_item', 'storefront')),
  production_job_id uuid NULL REFERENCES vynvori_production.production_jobs(id) ON DELETE RESTRICT,
  medusa_order_id text NULL CHECK (medusa_order_id IS NULL OR medusa_order_id ~ '^[A-Za-z0-9_]{1,128}$'),
  medusa_line_item_id text NULL CHECK (medusa_line_item_id IS NULL OR medusa_line_item_id ~ '^[A-Za-z0-9_]{1,128}$'),
  storefront_id text NULL CHECK (storefront_id IS NULL OR storefront_id ~ '^[a-z][a-z0-9-]{1,30}$'),
  reason_code text NOT NULL CHECK (reason_code ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  evidence_ref text NOT NULL CHECK (evidence_ref ~ '^[A-Za-z0-9._:-]{1,160}$'),
  placed_by uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  placed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT production_holds_shape CHECK (
       (scope = 'job' AND production_job_id IS NOT NULL AND medusa_order_id IS NULL AND medusa_line_item_id IS NULL AND storefront_id IS NULL)
    OR (scope = 'line_item' AND production_job_id IS NULL AND medusa_order_id IS NOT NULL AND medusa_line_item_id IS NOT NULL AND storefront_id IS NULL)
    OR (scope = 'storefront' AND production_job_id IS NULL AND medusa_order_id IS NULL AND medusa_line_item_id IS NULL AND storefront_id IS NOT NULL))
);
CREATE INDEX production_holds_job ON vynvori_production.production_holds (production_job_id) WHERE scope = 'job';
CREATE INDEX production_holds_line ON vynvori_production.production_holds (medusa_order_id, medusa_line_item_id) WHERE scope = 'line_item';
CREATE INDEX production_holds_storefront ON vynvori_production.production_holds (storefront_id) WHERE scope = 'storefront';

CREATE TABLE vynvori_production.production_hold_lifts (
  hold_id uuid PRIMARY KEY REFERENCES vynvori_production.production_holds(id) ON DELETE RESTRICT,
  reason_code text NOT NULL CHECK (reason_code ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  evidence_ref text NOT NULL CHECK (evidence_ref ~ '^[A-Za-z0-9._:-]{1,160}$'),
  lifted_by uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  lifted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- D9, D15: the one release of a job, with the evidence every check used. At most one per job; a replay returns it (double-send ignored).
CREATE TABLE vynvori_production.partner_releases (
  id uuid PRIMARY KEY,
  production_job_id uuid NOT NULL UNIQUE REFERENCES vynvori_production.production_jobs(id) ON DELETE RESTRICT,
  storefront_id text NOT NULL CHECK (storefront_id ~ '^[a-z][a-z0-9-]{1,30}$'),
  binding_seq integer NOT NULL,
  proof_sha256 text NOT NULL CHECK (proof_sha256 ~ '^[a-f0-9]{64}$'),
  master_sha256 text NOT NULL CHECK (master_sha256 ~ '^[a-f0-9]{64}$'),
  qa_decision_ids uuid[] NOT NULL CHECK (cardinality(qa_decision_ids) BETWEEN 1 AND 2),
  partner_ref text NOT NULL CHECK (partner_ref ~ '^[A-Za-z0-9._:-]{1,128}$'),
  idempotency_key text NOT NULL UNIQUE CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,200}$'),
  released_by uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  released_by_role text NOT NULL CHECK (released_by_role IN ('fulfilment_operator', 'administrator')),
  payment_evidence jsonb NOT NULL CHECK (jsonb_typeof(payment_evidence) = 'object'),
  rights_evidence jsonb NOT NULL CHECK (jsonb_typeof(rights_evidence) = 'array'),
  released_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT partner_releases_binding FOREIGN KEY (production_job_id, binding_seq)
    REFERENCES vynvori_production.production_job_bindings(production_job_id, seq) ON DELETE RESTRICT
);

-- ---- read helpers (STABLE, no writes) -------------------------------------------------------------------------------------------
CREATE FUNCTION vynvori_production.production_current_binding_seq(p_job_id uuid) RETURNS integer LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT max(b.seq) FROM vynvori_production.production_job_bindings b WHERE b.production_job_id = p_job_id
$fn$;
CREATE FUNCTION vynvori_production.production_required_approvals(p_job_id uuid) RETURNS integer LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT COALESCE((SELECT p.required_approvals FROM vynvori_production.production_qa_policies p WHERE p.production_job_id = p_job_id), 1)
$fn$;
-- Distinct reviewers whose approval is bound to the CURRENT binding, with its exact hashes, and was never invalidated.
CREATE FUNCTION vynvori_production.production_valid_approvals(p_job_id uuid) RETURNS integer LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT pg_catalog.count(DISTINCT d.actor_user_id)::integer
    FROM vynvori_production.qa_decisions d
    JOIN vynvori_production.production_job_bindings b ON b.production_job_id = d.production_job_id AND b.seq = d.binding_seq
    JOIN vynvori_production.production_jobs j ON j.id = d.production_job_id
   WHERE d.production_job_id = p_job_id AND d.decision = 'approved'
     AND d.binding_seq = vynvori_production.production_current_binding_seq(p_job_id)
     AND d.proof_sha256 = b.proof_sha256 AND d.master_sha256 = b.master_sha256
     AND d.scene_sha256 = j.scene_sha256 AND d.composition_version_id = j.composition_version_id
     AND d.print_profile_id = j.print_profile_id AND d.print_profile_version = j.print_profile_version
     AND d.actor_user_id <> j.owner_user_id
     AND NOT EXISTS (SELECT 1 FROM vynvori_production.qa_approval_invalidations i WHERE i.qa_decision_id = d.id)
$fn$;
-- The customer must approve the current proof when it is not the first binding (a material re-render) or when QA asked for it.
CREATE FUNCTION vynvori_production.production_customer_approval_missing(p_job_id uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT COALESCE((
    SELECT (s.seq > 1 OR EXISTS (SELECT 1 FROM vynvori_production.qa_decisions d
                                  WHERE d.production_job_id = p_job_id AND d.binding_seq = s.seq AND d.decision = 'request_customer_reapproval'))
       AND NOT EXISTS (SELECT 1 FROM vynvori_production.customer_proof_approvals c WHERE c.production_job_id = p_job_id AND c.binding_seq = s.seq)
      FROM (SELECT vynvori_production.production_current_binding_seq(p_job_id) AS seq) s WHERE s.seq IS NOT NULL), true)
$fn$;
-- An active hold of any scope that covers the job (no lift row).
CREATE FUNCTION vynvori_production.production_job_on_hold(p_job_id uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM vynvori_production.production_holds h JOIN vynvori_production.production_jobs j ON j.id = p_job_id
     WHERE ((h.scope = 'job' AND h.production_job_id = j.id)
         OR (h.scope = 'line_item' AND h.medusa_order_id = j.medusa_order_id AND h.medusa_line_item_id = j.medusa_line_item_id)
         OR (h.scope = 'storefront' AND h.storefront_id = j.storefront_id))
       AND NOT EXISTS (SELECT 1 FROM vynvori_production.production_hold_lifts l WHERE l.hold_id = h.id))
$fn$;

-- ---- guards ------------------------------------------------------------------------------------------------------------------------
-- Generic owner guard: the trigger arguments are the exact signatures of the functions allowed to write the table. A missing function
-- has a NULL owner and never matches, so the guard fails closed.
CREATE FUNCTION vynvori_production.check_production_writer() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE allowed boolean := false; i integer; owner_name text;
BEGIN
  IF TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' OR TG_OP <> 'INSERT' OR TG_NARGS < 1 THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  FOR i IN 0 .. TG_NARGS - 1 LOOP
    owner_name := vynvori_production.function_owner(TG_ARGV[i]);
    IF owner_name IS NOT NULL AND owner_name = current_user::text THEN allowed := true; END IF;
  END LOOP;
  IF NOT allowed THEN
    RAISE EXCEPTION 'vynvori_production.%: only its production command may write it', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$fn$;

-- The job UPDATE guard of 0001, replaced under the same signature (the rollback restores the 0001 body). Writers: the transition core
-- and the order cancel of 0001. Then the edge and its evidence are checked HERE, for every writer.
CREATE OR REPLACE FUNCTION vynvori_production.check_job_update() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  core_owner text := vynvori_production.function_owner('vynvori_production.apply_production_transition(uuid,text,text,text,uuid,text)');
  cancel_owner text := vynvori_production.function_owner('vynvori_production.cancel_production_jobs_before_release(text,text)');
  cur integer;
BEGIN
  IF NOT ((core_owner IS NOT NULL AND core_owner = current_user::text) OR (cancel_owner IS NOT NULL AND cancel_owner = current_user::text)) THEN
    RAISE EXCEPTION 'production_jobs: only cancel_production_jobs_before_release may change a job (or the M5 transition core)' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.id, NEW.medusa_order_id, NEW.medusa_line_item_id, NEW.owner_user_id, NEW.storefront_id, NEW.quote_id, NEW.composition_id,
      NEW.composition_version_id, NEW.scene_sha256, NEW.print_profile_id, NEW.print_profile_version, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.medusa_order_id, OLD.medusa_line_item_id, OLD.owner_user_id, OLD.storefront_id, OLD.quote_id, OLD.composition_id,
      OLD.composition_version_id, OLD.scene_sha256, OLD.print_profile_id, OLD.print_profile_version, OLD.created_at) THEN
    RAISE EXCEPTION 'production_jobs: only the state may change' USING ERRCODE = 'restrict_violation';
  END IF;
  cur := vynvori_production.production_current_binding_seq(NEW.id);
  IF OLD.state = 'approved_for_print' AND NEW.state = 'awaiting_human_qa' THEN
    -- G2: allowed only when the current binding has a different proof or master than the one before it, at least one approval was
    -- recorded as invalidated by it, and no approval on an older binding is left un-invalidated (mayReturnApprovedJobToQa).
    IF cur IS NULL OR cur < 2
       OR NOT EXISTS (SELECT 1 FROM vynvori_production.qa_approval_invalidations i WHERE i.production_job_id = NEW.id AND i.superseded_by_seq = cur)
       OR EXISTS (SELECT 1 FROM vynvori_production.qa_decisions d
                   WHERE d.production_job_id = NEW.id AND d.decision = 'approved' AND d.binding_seq < cur
                     AND NOT EXISTS (SELECT 1 FROM vynvori_production.qa_approval_invalidations i WHERE i.qa_decision_id = d.id))
       OR EXISTS (SELECT 1 FROM vynvori_production.production_job_bindings b JOIN vynvori_production.production_job_bindings p
                    ON p.production_job_id = b.production_job_id AND p.seq = b.seq - 1
                   WHERE b.production_job_id = NEW.id AND b.seq = cur AND b.proof_sha256 = p.proof_sha256 AND b.master_sha256 = p.master_sha256) THEN
      RAISE EXCEPTION 'production_jobs: approved_for_print -> awaiting_human_qa needs a recorded invalidation by a different proof' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NOT vynvori_production.plane_e_edge(OLD.state, NEW.state) THEN
    RAISE EXCEPTION 'production_jobs: illegal transition % -> %', OLD.state, NEW.state USING ERRCODE = 'check_violation';
  ELSIF NEW.state = 'awaiting_human_qa' AND cur IS NULL THEN
    RAISE EXCEPTION 'production_jobs: awaiting_human_qa needs a proof and master binding' USING ERRCODE = 'check_violation';
  ELSIF OLD.state = 'needs_customer_reapproval' AND NEW.state = 'awaiting_human_qa'
        AND NOT EXISTS (SELECT 1 FROM vynvori_production.customer_proof_approvals c WHERE c.production_job_id = NEW.id AND c.binding_seq = cur) THEN
    RAISE EXCEPTION 'production_jobs: the customer has not approved the current proof' USING ERRCODE = 'check_violation';
  ELSIF NEW.state = 'approved_for_print'
        AND (cur IS NULL OR vynvori_production.production_valid_approvals(NEW.id) < vynvori_production.production_required_approvals(NEW.id)
             OR vynvori_production.production_customer_approval_missing(NEW.id)) THEN
    RAISE EXCEPTION 'production_jobs: approved_for_print needs the required human approvals of the current proof' USING ERRCODE = 'check_violation';
  ELSIF NEW.state = 'released_to_partner'
        AND NOT EXISTS (SELECT 1 FROM vynvori_production.partner_releases r WHERE r.production_job_id = NEW.id AND r.binding_seq = cur) THEN
    RAISE EXCEPTION 'production_jobs: released_to_partner needs the release record' USING ERRCODE = 'check_violation';
  END IF;
  NEW.state_at := now();
  RETURN NEW;
END
$fn$;

-- History guard of 0001, replaced under the same signature: birth rows only from intake; every other row from the transition core or
-- the order cancel (security review L3 of 0001 still holds: an owner never forges another writer's birth rows).
CREATE OR REPLACE FUNCTION vynvori_production.check_transition_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  core_owner text := vynvori_production.function_owner('vynvori_production.apply_production_transition(uuid,text,text,text,uuid,text)');
  cancel_owner text := vynvori_production.function_owner('vynvori_production.cancel_production_jobs_before_release(text,text)');
BEGIN
  IF (NEW.from_state IS NULL AND current_user::text IS DISTINCT FROM vynvori_production.function_owner('vynvori_production.intake_production_job(uuid,text,text,uuid,text,uuid,uuid,uuid,text,text,text)'))
     OR (NEW.from_state IS NOT NULL AND NOT ((core_owner IS NOT NULL AND core_owner = current_user::text) OR (cancel_owner IS NOT NULL AND cancel_owner = current_user::text))) THEN
    RAISE EXCEPTION 'production_job_transitions: only the production functions record history' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$fn$;

ALTER TABLE vynvori_production.production_jobs ENABLE ALWAYS TRIGGER production_jobs_insert, ENABLE ALWAYS TRIGGER production_jobs_update,
  ENABLE ALWAYS TRIGGER production_jobs_no_delete, ENABLE ALWAYS TRIGGER production_jobs_no_truncate;
ALTER TABLE vynvori_production.production_job_transitions ENABLE ALWAYS TRIGGER production_job_transitions_insert,
  ENABLE ALWAYS TRIGGER production_job_transitions_immutable, ENABLE ALWAYS TRIGGER production_job_transitions_no_truncate;

CREATE TRIGGER production_job_bindings_insert BEFORE INSERT ON vynvori_production.production_job_bindings FOR EACH ROW EXECUTE FUNCTION
  vynvori_production.check_production_writer('vynvori_production.record_production_preflight(uuid,text,text,uuid,uuid,text,text)',
                                             'vynvori_production.record_production_rerender(uuid,uuid,uuid,text)');
CREATE TRIGGER production_qa_policies_insert BEFORE INSERT ON vynvori_production.production_qa_policies FOR EACH ROW EXECUTE FUNCTION
  vynvori_production.check_production_writer('vynvori_production.set_production_qa_policy(uuid,integer,uuid)');
CREATE TRIGGER qa_decisions_insert BEFORE INSERT ON vynvori_production.qa_decisions FOR EACH ROW EXECUTE FUNCTION
  vynvori_production.check_production_writer('vynvori_production.record_qa_decision(uuid,uuid,uuid,text,timestamptz,integer,text,text,text,text,uuid,text,text,text,text,text,text[])');
CREATE TRIGGER qa_approval_invalidations_insert BEFORE INSERT ON vynvori_production.qa_approval_invalidations FOR EACH ROW EXECUTE FUNCTION
  vynvori_production.check_production_writer('vynvori_production.record_production_rerender(uuid,uuid,uuid,text)');
CREATE TRIGGER customer_proof_approvals_insert BEFORE INSERT ON vynvori_production.customer_proof_approvals FOR EACH ROW EXECUTE FUNCTION
  vynvori_production.check_production_writer('vynvori_production.record_customer_proof_approval(uuid,uuid,uuid,text)');
CREATE TRIGGER production_holds_insert BEFORE INSERT ON vynvori_production.production_holds FOR EACH ROW EXECUTE FUNCTION
  vynvori_production.check_production_writer('vynvori_production.place_production_hold(uuid,text,uuid,text,text,text,text,text,uuid,text)');
CREATE TRIGGER production_hold_lifts_insert BEFORE INSERT ON vynvori_production.production_hold_lifts FOR EACH ROW EXECUTE FUNCTION
  vynvori_production.check_production_writer('vynvori_production.lift_production_hold(uuid,uuid,text,text,text)');
CREATE TRIGGER partner_releases_insert BEFORE INSERT ON vynvori_production.partner_releases FOR EACH ROW EXECUTE FUNCTION
  vynvori_production.check_production_writer('vynvori_production.release_production_job_to_partner(uuid,uuid,text,text,uuid,text,timestamptz,integer,jsonb,integer,jsonb,boolean)');
CREATE TRIGGER production_job_bindings_immutable BEFORE UPDATE OR DELETE ON vynvori_production.production_job_bindings FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER production_qa_policies_immutable BEFORE UPDATE OR DELETE ON vynvori_production.production_qa_policies FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER qa_decisions_immutable BEFORE UPDATE OR DELETE ON vynvori_production.qa_decisions FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER qa_approval_invalidations_immutable BEFORE UPDATE OR DELETE ON vynvori_production.qa_approval_invalidations FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER customer_proof_approvals_immutable BEFORE UPDATE OR DELETE ON vynvori_production.customer_proof_approvals FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER production_holds_immutable BEFORE UPDATE OR DELETE ON vynvori_production.production_holds FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER production_hold_lifts_immutable BEFORE UPDATE OR DELETE ON vynvori_production.production_hold_lifts FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER partner_releases_immutable BEFORE UPDATE OR DELETE ON vynvori_production.partner_releases FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER production_job_bindings_no_truncate BEFORE TRUNCATE ON vynvori_production.production_job_bindings FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER production_qa_policies_no_truncate BEFORE TRUNCATE ON vynvori_production.production_qa_policies FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER qa_decisions_no_truncate BEFORE TRUNCATE ON vynvori_production.qa_decisions FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER qa_approval_invalidations_no_truncate BEFORE TRUNCATE ON vynvori_production.qa_approval_invalidations FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER customer_proof_approvals_no_truncate BEFORE TRUNCATE ON vynvori_production.customer_proof_approvals FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER production_holds_no_truncate BEFORE TRUNCATE ON vynvori_production.production_holds FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER production_hold_lifts_no_truncate BEFORE TRUNCATE ON vynvori_production.production_hold_lifts FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER partner_releases_no_truncate BEFORE TRUNCATE ON vynvori_production.partner_releases FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
ALTER TABLE vynvori_production.production_job_bindings ENABLE ALWAYS TRIGGER production_job_bindings_insert, ENABLE ALWAYS TRIGGER production_job_bindings_immutable, ENABLE ALWAYS TRIGGER production_job_bindings_no_truncate;
ALTER TABLE vynvori_production.production_qa_policies ENABLE ALWAYS TRIGGER production_qa_policies_insert, ENABLE ALWAYS TRIGGER production_qa_policies_immutable, ENABLE ALWAYS TRIGGER production_qa_policies_no_truncate;
ALTER TABLE vynvori_production.qa_decisions ENABLE ALWAYS TRIGGER qa_decisions_insert, ENABLE ALWAYS TRIGGER qa_decisions_immutable, ENABLE ALWAYS TRIGGER qa_decisions_no_truncate;
ALTER TABLE vynvori_production.qa_approval_invalidations ENABLE ALWAYS TRIGGER qa_approval_invalidations_insert, ENABLE ALWAYS TRIGGER qa_approval_invalidations_immutable, ENABLE ALWAYS TRIGGER qa_approval_invalidations_no_truncate;
ALTER TABLE vynvori_production.customer_proof_approvals ENABLE ALWAYS TRIGGER customer_proof_approvals_insert, ENABLE ALWAYS TRIGGER customer_proof_approvals_immutable, ENABLE ALWAYS TRIGGER customer_proof_approvals_no_truncate;
ALTER TABLE vynvori_production.production_holds ENABLE ALWAYS TRIGGER production_holds_insert, ENABLE ALWAYS TRIGGER production_holds_immutable, ENABLE ALWAYS TRIGGER production_holds_no_truncate;
ALTER TABLE vynvori_production.production_hold_lifts ENABLE ALWAYS TRIGGER production_hold_lifts_insert, ENABLE ALWAYS TRIGGER production_hold_lifts_immutable, ENABLE ALWAYS TRIGGER production_hold_lifts_no_truncate;
ALTER TABLE vynvori_production.partner_releases ENABLE ALWAYS TRIGGER partner_releases_insert, ENABLE ALWAYS TRIGGER partner_releases_immutable, ENABLE ALWAYS TRIGGER partner_releases_no_truncate;

-- ---- the transition core (internal: REVOKEd from PUBLIC and never granted; only the commands below call it) ----------------------
-- The caller has already locked the job FOR UPDATE. The UPDATE guard above re-checks the edge and its evidence.
CREATE FUNCTION vynvori_production.apply_production_transition(p_job_id uuid, p_to text, p_reason text, p_command text, p_actor_user_id uuid, p_evidence_ref text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE from_state text;
BEGIN
  SELECT j.state INTO from_state FROM vynvori_production.production_jobs j WHERE j.id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'no_data_found'; END IF;
  UPDATE vynvori_production.production_jobs j SET state = p_to,
         state_reason = CASE WHEN p_to IN ('preflight_blocked', 'cancelled_before_release', 'production_exception') THEN p_reason ELSE NULL END
   WHERE j.id = p_job_id;
  INSERT INTO vynvori_production.production_job_transitions (production_job_id, from_state, to_state, reason, command, actor_user_id, evidence_ref)
  VALUES (p_job_id, from_state, p_to, p_reason, p_command, p_actor_user_id, p_evidence_ref);
  RETURN p_to;
END
$fn$;

-- Lock helper shared by every command: the job row FOR UPDATE, or the uniform NOT_FOUND.
CREATE FUNCTION vynvori_production.lock_production_job(p_job_id uuid) RETURNS vynvori_production.production_jobs
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE job vynvori_production.production_jobs%ROWTYPE;
BEGIN
  SELECT * INTO job FROM vynvori_production.production_jobs j WHERE j.id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'no_data_found'; END IF;
  RETURN job;
END
$fn$;

-- Typed refusal: check_violation whose message is exactly the code (the TypeScript modules map it).
CREATE FUNCTION vynvori_production.check_code(p_code text) RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  RAISE EXCEPTION '%', p_code USING ERRCODE = 'check_violation';
END
$fn$;

-- ---- pre-release commands ---------------------------------------------------------------------------------------------------------
-- pending_asset_verification -> preflight_pending (assets verified, S7) and preflight_blocked -> preflight_pending (a retry).
CREATE FUNCTION vynvori_production.start_production_preflight(p_job_id uuid, p_evidence_ref text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE job vynvori_production.production_jobs%ROWTYPE;
BEGIN
  job := vynvori_production.lock_production_job(p_job_id);
  IF p_evidence_ref IS NULL OR p_evidence_ref !~ '^[A-Za-z0-9._:-]{1,160}$' THEN PERFORM vynvori_production.check_code('EVIDENCE_REQUIRED'); END IF;
  IF job.state NOT IN ('pending_asset_verification', 'preflight_blocked') THEN PERFORM vynvori_production.check_code('STATE_CONFLICT'); END IF;
  RETURN vynvori_production.apply_production_transition(p_job_id, 'preflight_pending', NULL, 'start_production_preflight', NULL, p_evidence_ref);
END
$fn$;

-- The binding a passed preflight or a re-render proposes: a rendered QA proof and its paired rendered print master, both of THIS job,
-- both from the same preflight report and profile definition. Returns the hashes or raises BINDING_INVALID.
CREATE FUNCTION vynvori_production.production_binding_check(p_job_id uuid, p_proof uuid, p_master uuid, OUT proof_sha256 text, OUT master_sha256 text, OUT report_sha256 text)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  SELECT p.artifact_sha256, m.artifact_sha256, p.preflight_report_sha256 INTO proof_sha256, master_sha256, report_sha256
    FROM vynvori_production.render_artifact_manifests p
    JOIN vynvori_production.render_manifest_pairs r ON r.proof_manifest_id = p.id
    JOIN vynvori_production.render_artifact_manifests m ON m.id = r.master_manifest_id
   WHERE p.id = p_proof AND m.id = p_master AND p.production_job_id = p_job_id AND m.production_job_id = p_job_id
     AND p.output_variant = 'qa_proof' AND m.output_variant = 'print_master' AND p.render_state = 'rendered' AND m.render_state = 'rendered'
     AND p.preflight_report_sha256 = m.preflight_report_sha256 AND p.profile_definition_sha256 = m.profile_definition_sha256
     AND p.artifact_sha256 <> m.artifact_sha256;
  IF proof_sha256 IS NULL THEN PERFORM vynvori_production.check_code('BINDING_INVALID'); END IF;
END
$fn$;

-- preflight_pending -> awaiting_human_qa (passed: binds the next seq) or -> preflight_blocked (blocked, with a reason).
CREATE FUNCTION vynvori_production.record_production_preflight(p_job_id uuid, p_outcome text, p_preflight_report_sha256 text,
  p_proof_manifest_id uuid, p_master_manifest_id uuid, p_reason text, p_evidence_ref text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE job vynvori_production.production_jobs%ROWTYPE; bound record; next_seq integer;
BEGIN
  job := vynvori_production.lock_production_job(p_job_id);
  IF job.state IS DISTINCT FROM 'preflight_pending' THEN PERFORM vynvori_production.check_code('STATE_CONFLICT'); END IF;
  IF p_preflight_report_sha256 IS NULL OR p_preflight_report_sha256 !~ '^[a-f0-9]{64}$' THEN PERFORM vynvori_production.check_code('EVIDENCE_REQUIRED'); END IF;
  IF p_outcome IS NOT DISTINCT FROM 'blocked' THEN
    IF p_reason IS NULL OR p_reason !~ '^[A-Z][A-Z0-9_]{1,63}$' THEN PERFORM vynvori_production.check_code('REASON_REQUIRED'); END IF;
    RETURN vynvori_production.apply_production_transition(p_job_id, 'preflight_blocked', p_reason, 'record_production_preflight', NULL, p_preflight_report_sha256);
  ELSIF p_outcome IS DISTINCT FROM 'passed' OR p_reason IS NOT NULL THEN
    PERFORM vynvori_production.check_code('OUTCOME_INVALID');
  END IF;
  SELECT * INTO bound FROM vynvori_production.production_binding_check(p_job_id, p_proof_manifest_id, p_master_manifest_id);
  IF bound.report_sha256 IS DISTINCT FROM p_preflight_report_sha256 THEN PERFORM vynvori_production.check_code('BINDING_INVALID'); END IF;
  next_seq := COALESCE(vynvori_production.production_current_binding_seq(p_job_id), 0) + 1;
  INSERT INTO vynvori_production.production_job_bindings (production_job_id, seq, proof_manifest_id, master_manifest_id, proof_sha256, master_sha256, preflight_report_sha256)
  VALUES (p_job_id, next_seq, p_proof_manifest_id, p_master_manifest_id, bound.proof_sha256, bound.master_sha256, bound.report_sha256);
  RETURN vynvori_production.apply_production_transition(p_job_id, 'awaiting_human_qa', NULL, 'record_production_preflight', NULL, p_evidence_ref);
END
$fn$;

-- D8 material change. Same proof and master hashes: 'unchanged', nothing moves. Otherwise a new binding, every earlier approval recorded
-- as invalidated, then: awaiting_human_qa -> needs_customer_reapproval; approved_for_print -> awaiting_human_qa (guarded G2 edge);
-- needs_customer_reapproval stays (its pending customer approval now refers to an older proof and no longer counts).
CREATE FUNCTION vynvori_production.record_production_rerender(p_job_id uuid, p_proof_manifest_id uuid, p_master_manifest_id uuid, p_evidence_ref text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE job vynvori_production.production_jobs%ROWTYPE; bound record; cur vynvori_production.production_job_bindings%ROWTYPE;
BEGIN
  job := vynvori_production.lock_production_job(p_job_id);
  IF job.state NOT IN ('awaiting_human_qa', 'needs_customer_reapproval', 'approved_for_print') THEN PERFORM vynvori_production.check_code('STATE_CONFLICT'); END IF;
  SELECT * INTO cur FROM vynvori_production.production_job_bindings b
   WHERE b.production_job_id = p_job_id AND b.seq = vynvori_production.production_current_binding_seq(p_job_id);
  IF NOT FOUND THEN PERFORM vynvori_production.check_code('BINDING_INVALID'); END IF;
  SELECT * INTO bound FROM vynvori_production.production_binding_check(p_job_id, p_proof_manifest_id, p_master_manifest_id);
  IF bound.proof_sha256 = cur.proof_sha256 AND bound.master_sha256 = cur.master_sha256 THEN RETURN 'unchanged'; END IF;
  INSERT INTO vynvori_production.production_job_bindings (production_job_id, seq, proof_manifest_id, master_manifest_id, proof_sha256, master_sha256, preflight_report_sha256)
  VALUES (p_job_id, cur.seq + 1, p_proof_manifest_id, p_master_manifest_id, bound.proof_sha256, bound.master_sha256, bound.report_sha256);
  INSERT INTO vynvori_production.qa_approval_invalidations (qa_decision_id, production_job_id, superseded_by_seq)
  SELECT d.id, p_job_id, cur.seq + 1 FROM vynvori_production.qa_decisions d
   WHERE d.production_job_id = p_job_id AND d.decision = 'approved'
     AND NOT EXISTS (SELECT 1 FROM vynvori_production.qa_approval_invalidations i WHERE i.qa_decision_id = d.id);
  IF job.state = 'awaiting_human_qa' THEN
    RETURN vynvori_production.apply_production_transition(p_job_id, 'needs_customer_reapproval', NULL, 'record_production_rerender', NULL, p_evidence_ref);
  ELSIF job.state = 'approved_for_print' THEN
    RETURN vynvori_production.apply_production_transition(p_job_id, 'awaiting_human_qa', NULL, 'record_production_rerender', NULL, p_evidence_ref);
  END IF;
  RETURN 'rebound';
END
$fn$;

-- needs_customer_reapproval -> awaiting_human_qa on the owner's explicit approval of the exact current proof. A foreign owner, an unknown
-- job and a job in another state are the same NOT_FOUND (no oracle). Idempotent on the approval id.
CREATE FUNCTION vynvori_production.record_customer_proof_approval(p_approval_id uuid, p_job_id uuid, p_owner_user_id uuid, p_proof_sha256 text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE job vynvori_production.production_jobs%ROWTYPE; cur vynvori_production.production_job_bindings%ROWTYPE; existing vynvori_production.customer_proof_approvals%ROWTYPE;
BEGIN
  job := vynvori_production.lock_production_job(p_job_id);
  IF job.owner_user_id IS DISTINCT FROM p_owner_user_id THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'no_data_found'; END IF;
  SELECT * INTO existing FROM vynvori_production.customer_proof_approvals c WHERE c.id = p_approval_id;
  IF FOUND THEN
    IF (existing.production_job_id, existing.owner_user_id, existing.proof_sha256) IS DISTINCT FROM (p_job_id, p_owner_user_id, p_proof_sha256) THEN
      RAISE EXCEPTION 'REPLAY_CONTENT_MISMATCH' USING ERRCODE = 'unique_violation';
    END IF;
    RETURN false;
  END IF;
  IF job.state IS DISTINCT FROM 'needs_customer_reapproval' THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'no_data_found'; END IF;
  SELECT * INTO cur FROM vynvori_production.production_job_bindings b
   WHERE b.production_job_id = p_job_id AND b.seq = vynvori_production.production_current_binding_seq(p_job_id);
  IF NOT FOUND OR cur.proof_sha256 IS DISTINCT FROM p_proof_sha256 THEN PERFORM vynvori_production.check_code('PROOF_NOT_CURRENT'); END IF;
  INSERT INTO vynvori_production.customer_proof_approvals (id, production_job_id, binding_seq, owner_user_id, proof_sha256)
  VALUES (p_approval_id, p_job_id, cur.seq, p_owner_user_id, p_proof_sha256);
  PERFORM vynvori_production.apply_production_transition(p_job_id, 'awaiting_human_qa', NULL, 'record_customer_proof_approval', p_owner_user_id, NULL);
  RETURN true;
END
$fn$;

-- D4 two-person mechanism: written once, before any QA decision and before approval, never lowered or raised later.
CREATE FUNCTION vynvori_production.set_production_qa_policy(p_job_id uuid, p_required_approvals integer, p_actor_user_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE job vynvori_production.production_jobs%ROWTYPE; existing integer;
BEGIN
  job := vynvori_production.lock_production_job(p_job_id);
  SELECT p.required_approvals INTO existing FROM vynvori_production.production_qa_policies p WHERE p.production_job_id = p_job_id;
  IF FOUND THEN
    IF existing IS DISTINCT FROM p_required_approvals THEN RAISE EXCEPTION 'POLICY_ALREADY_SET' USING ERRCODE = 'unique_violation'; END IF;
    RETURN false;
  END IF;
  IF job.state NOT IN ('pending_asset_verification', 'preflight_pending', 'preflight_blocked', 'awaiting_human_qa')
     OR EXISTS (SELECT 1 FROM vynvori_production.qa_decisions d WHERE d.production_job_id = p_job_id) THEN
    PERFORM vynvori_production.check_code('STATE_CONFLICT');
  END IF;
  IF p_actor_user_id IS NULL OR p_actor_user_id = job.owner_user_id THEN PERFORM vynvori_production.check_code('ACTOR_NOT_ALLOWED'); END IF;
  INSERT INTO vynvori_production.production_qa_policies (production_job_id, required_approvals, actor_user_id) VALUES (p_job_id, p_required_approvals, p_actor_user_id);
  RETURN true;
END
$fn$;

-- ---- holds (D13) ------------------------------------------------------------------------------------------------------------------
-- Idempotent on the hold id. A job-scope hold names a job that exists; the shape CHECK refuses every other combination.
CREATE FUNCTION vynvori_production.place_production_hold(p_hold_id uuid, p_scope text, p_job_id uuid, p_medusa_order_id text, p_medusa_line_item_id text,
  p_storefront_id text, p_reason_code text, p_evidence_ref text, p_actor_user_id uuid, p_actor_role text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE existing vynvori_production.production_holds%ROWTYPE; job_owner uuid;
BEGIN
  IF p_actor_role IS NULL OR p_actor_role NOT IN ('qa_reviewer', 'fulfilment_operator', 'administrator') THEN PERFORM vynvori_production.check_code('ACTOR_NOT_ALLOWED'); END IF;
  SELECT * INTO existing FROM vynvori_production.production_holds h WHERE h.id = p_hold_id;
  IF FOUND THEN
    IF (existing.scope, existing.production_job_id, existing.medusa_order_id, existing.medusa_line_item_id, existing.storefront_id, existing.reason_code, existing.evidence_ref, existing.placed_by)
       IS DISTINCT FROM (p_scope, p_job_id, p_medusa_order_id, p_medusa_line_item_id, p_storefront_id, p_reason_code, p_evidence_ref, p_actor_user_id) THEN
      RAISE EXCEPTION 'REPLAY_CONTENT_MISMATCH' USING ERRCODE = 'unique_violation';
    END IF;
    RETURN false;
  END IF;
  IF p_scope IS NOT DISTINCT FROM 'job' THEN
    SELECT j.owner_user_id INTO job_owner FROM vynvori_production.production_jobs j WHERE j.id = p_job_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'no_data_found'; END IF;
    IF job_owner IS NOT DISTINCT FROM p_actor_user_id THEN PERFORM vynvori_production.check_code('ACTOR_NOT_ALLOWED'); END IF;
  END IF;
  -- Serialise with a release in flight: take a share lock on every job the hold covers (in id order). A release holds its job's row lock
  -- from the payment fetch to COMMIT, so the hold either waits for it (and lands after the release) or commits first (and the release,
  -- whose definer runs in a later statement, sees it). Without this a hold could commit between the release's hold check and its COMMIT.
  PERFORM 1 FROM vynvori_production.production_jobs j
   WHERE (p_scope = 'job' AND j.id = p_job_id)
      OR (p_scope = 'line_item' AND j.medusa_order_id = p_medusa_order_id AND j.medusa_line_item_id = p_medusa_line_item_id)
      OR (p_scope = 'storefront' AND j.storefront_id = p_storefront_id)
   ORDER BY j.id FOR SHARE;
  INSERT INTO vynvori_production.production_holds (id, scope, production_job_id, medusa_order_id, medusa_line_item_id, storefront_id, reason_code, evidence_ref, placed_by)
  VALUES (p_hold_id, p_scope, p_job_id, p_medusa_order_id, p_medusa_line_item_id, p_storefront_id, p_reason_code, p_evidence_ref, p_actor_user_id);
  RETURN true;
END
$fn$;

CREATE FUNCTION vynvori_production.lift_production_hold(p_hold_id uuid, p_actor_user_id uuid, p_actor_role text, p_reason_code text, p_evidence_ref text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE existing vynvori_production.production_hold_lifts%ROWTYPE; hold vynvori_production.production_holds%ROWTYPE;
BEGIN
  IF p_actor_role IS NULL OR p_actor_role NOT IN ('qa_reviewer', 'fulfilment_operator', 'administrator') THEN PERFORM vynvori_production.check_code('ACTOR_NOT_ALLOWED'); END IF;
  SELECT * INTO hold FROM vynvori_production.production_holds h WHERE h.id = p_hold_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'no_data_found'; END IF;
  -- Whatever the scope, nobody lifts a hold that covers a job they own as a customer.
  IF p_actor_user_id IS NULL OR EXISTS (SELECT 1 FROM vynvori_production.production_jobs j
      WHERE j.owner_user_id = p_actor_user_id
        AND ((hold.scope = 'job' AND j.id = hold.production_job_id)
          OR (hold.scope = 'line_item' AND j.medusa_order_id = hold.medusa_order_id AND j.medusa_line_item_id = hold.medusa_line_item_id)
          OR (hold.scope = 'storefront' AND j.storefront_id = hold.storefront_id))) THEN
    PERFORM vynvori_production.check_code('ACTOR_NOT_ALLOWED');
  END IF;
  SELECT * INTO existing FROM vynvori_production.production_hold_lifts l WHERE l.hold_id = p_hold_id;
  IF FOUND THEN
    IF (existing.lifted_by, existing.reason_code, existing.evidence_ref) IS DISTINCT FROM (p_actor_user_id, p_reason_code, p_evidence_ref) THEN
      RAISE EXCEPTION 'REPLAY_CONTENT_MISMATCH' USING ERRCODE = 'unique_violation';
    END IF;
    RETURN false;
  END IF;
  -- Two lifts racing for one hold collide on the primary key; the loser fails and never double-records.
  INSERT INTO vynvori_production.production_hold_lifts (hold_id, reason_code, evidence_ref, lifted_by) VALUES (p_hold_id, p_reason_code, p_evidence_ref, p_actor_user_id);
  RETURN true;
END
$fn$;

-- ---- the human QA decision (D4) ---------------------------------------------------------------------------------------------------
-- Only from awaiting_human_qa, only on the current binding and the job's own bindings, never by the order's own customer, only by a QA
-- reviewer or administrator; an approval also needs a step-up marker no older than the caller-supplied founder value (NULL denies) and,
-- where one is due, the customer's approval of the current proof. Outcomes: approved -> approved_for_print once enough distinct reviewers
-- approved; rejected -> production_exception (QA_REJECTED); request_customer_reapproval -> needs_customer_reapproval; hold -> a job-scope
-- hold with the decision's id, the state stays.
CREATE FUNCTION vynvori_production.record_qa_decision(p_decision_id uuid, p_job_id uuid, p_actor_user_id uuid, p_role_snapshot text,
  p_step_up_at timestamptz, p_step_up_max_age_seconds integer, p_proof_sha256 text, p_master_sha256 text, p_print_profile_id text,
  p_print_profile_version text, p_composition_version_id uuid, p_scene_sha256 text, p_rights_outcome text, p_rights_storefront_shown text,
  p_decision text, p_reason text, p_evidence_refs text[])
RETURNS TABLE (decision_id uuid, created boolean, job_state text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE job vynvori_production.production_jobs%ROWTYPE; cur vynvori_production.production_job_bindings%ROWTYPE; existing vynvori_production.qa_decisions%ROWTYPE; next_state text;
BEGIN
  job := vynvori_production.lock_production_job(p_job_id);
  SELECT * INTO existing FROM vynvori_production.qa_decisions d WHERE d.id = p_decision_id;
  IF FOUND THEN
    IF (existing.production_job_id, existing.actor_user_id, existing.role_snapshot, existing.step_up_at, existing.proof_sha256, existing.master_sha256,
        existing.print_profile_id, existing.print_profile_version, existing.composition_version_id, existing.scene_sha256, existing.rights_outcome,
        existing.rights_storefront_shown, existing.decision, existing.reason, existing.evidence_refs)
       IS DISTINCT FROM (p_job_id, p_actor_user_id, p_role_snapshot, p_step_up_at, p_proof_sha256, p_master_sha256, p_print_profile_id,
        p_print_profile_version, p_composition_version_id, p_scene_sha256, p_rights_outcome, p_rights_storefront_shown, p_decision, p_reason,
        COALESCE(p_evidence_refs, ARRAY[]::text[])) THEN
      RAISE EXCEPTION 'REPLAY_CONTENT_MISMATCH' USING ERRCODE = 'unique_violation';
    END IF;
    RETURN QUERY SELECT existing.id, false, job.state;
    RETURN;
  END IF;
  IF job.state IS DISTINCT FROM 'awaiting_human_qa' THEN PERFORM vynvori_production.check_code('STATE_CONFLICT'); END IF;
  IF p_actor_user_id IS NULL OR p_actor_user_id = job.owner_user_id THEN PERFORM vynvori_production.check_code('ACTOR_NOT_ALLOWED'); END IF;
  IF p_role_snapshot IS NULL OR p_role_snapshot NOT IN ('qa_reviewer', 'administrator') THEN PERFORM vynvori_production.check_code('ACTOR_NOT_ALLOWED'); END IF;
  SELECT * INTO cur FROM vynvori_production.production_job_bindings b
   WHERE b.production_job_id = p_job_id AND b.seq = vynvori_production.production_current_binding_seq(p_job_id);
  IF NOT FOUND OR (cur.proof_sha256, cur.master_sha256, job.print_profile_id, job.print_profile_version, job.composition_version_id, job.scene_sha256, job.storefront_id)
     IS DISTINCT FROM (p_proof_sha256, p_master_sha256, p_print_profile_id, p_print_profile_version, p_composition_version_id, p_scene_sha256, p_rights_storefront_shown) THEN
    PERFORM vynvori_production.check_code('HASH_MISMATCH');
  END IF;
  IF p_decision IS NOT DISTINCT FROM 'approved' THEN
    IF p_step_up_max_age_seconds IS NULL OR p_step_up_max_age_seconds < 1 THEN PERFORM vynvori_production.check_code('STEP_UP_UNCONFIGURED'); END IF;
    IF p_step_up_at IS NULL OR p_step_up_at > clock_timestamp()
       OR p_step_up_at < clock_timestamp() - pg_catalog.make_interval(secs => p_step_up_max_age_seconds) THEN
      PERFORM vynvori_production.check_code('STEP_UP_REQUIRED');
    END IF;
    IF vynvori_production.production_customer_approval_missing(p_job_id) THEN PERFORM vynvori_production.check_code('CUSTOMER_APPROVAL_MISSING'); END IF;
  END IF;
  -- The table CHECKs refuse the rest (a reason on an approval, none on a refusal, an approval with rights not cleared, a second approval by
  -- the same reviewer on this binding).
  INSERT INTO vynvori_production.qa_decisions (id, production_job_id, binding_seq, storefront_id, actor_user_id, role_snapshot, step_up_at, proof_sha256,
    master_sha256, print_profile_id, print_profile_version, composition_version_id, scene_sha256, rights_outcome, rights_storefront_shown, decision, reason, evidence_refs)
  VALUES (p_decision_id, p_job_id, cur.seq, job.storefront_id, p_actor_user_id, p_role_snapshot, p_step_up_at, p_proof_sha256, p_master_sha256,
    p_print_profile_id, p_print_profile_version, p_composition_version_id, p_scene_sha256, p_rights_outcome, p_rights_storefront_shown, p_decision, p_reason,
    COALESCE(p_evidence_refs, ARRAY[]::text[]));
  next_state := job.state;
  IF p_decision = 'approved' THEN
    IF vynvori_production.production_valid_approvals(p_job_id) >= vynvori_production.production_required_approvals(p_job_id) THEN
      next_state := vynvori_production.apply_production_transition(p_job_id, 'approved_for_print', NULL, 'record_qa_decision', p_actor_user_id, p_decision_id::text);
    END IF;
  ELSIF p_decision = 'rejected' THEN
    next_state := vynvori_production.apply_production_transition(p_job_id, 'production_exception', 'QA_REJECTED', 'record_qa_decision', p_actor_user_id, p_decision_id::text);
  ELSIF p_decision = 'request_customer_reapproval' THEN
    next_state := vynvori_production.apply_production_transition(p_job_id, 'needs_customer_reapproval', NULL, 'record_qa_decision', p_actor_user_id, p_decision_id::text);
  ELSE
    PERFORM vynvori_production.place_production_hold(p_decision_id, 'job', p_job_id, NULL, NULL, NULL, 'QA_HOLD', p_decision_id::text, p_actor_user_id, p_role_snapshot);
  END IF;
  RETURN QUERY SELECT p_decision_id, true, next_state;
END
$fn$;

-- ---- exceptions and cancellation ---------------------------------------------------------------------------------------------------
-- Any state with an edge to production_exception (G1 included; the exception self-loop records a new reason). A reason and evidence.
CREATE FUNCTION vynvori_production.mark_production_exception(p_job_id uuid, p_reason text, p_actor_user_id uuid, p_evidence_ref text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE job vynvori_production.production_jobs%ROWTYPE;
BEGIN
  job := vynvori_production.lock_production_job(p_job_id);
  IF p_reason IS NULL OR p_reason !~ '^[A-Z][A-Z0-9_]{1,63}$' THEN PERFORM vynvori_production.check_code('REASON_REQUIRED'); END IF;
  IF p_evidence_ref IS NULL OR p_evidence_ref !~ '^[A-Za-z0-9._:-]{1,160}$' THEN PERFORM vynvori_production.check_code('EVIDENCE_REQUIRED'); END IF;
  IF NOT vynvori_production.plane_e_edge(job.state, 'production_exception') THEN PERFORM vynvori_production.check_code('STATE_CONFLICT'); END IF;
  RETURN vynvori_production.apply_production_transition(p_job_id, 'production_exception', p_reason, 'mark_production_exception', p_actor_user_id, p_evidence_ref);
END
$fn$;

CREATE FUNCTION vynvori_production.cancel_production_job_before_release(p_job_id uuid, p_reason text, p_actor_user_id uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE job vynvori_production.production_jobs%ROWTYPE;
BEGIN
  job := vynvori_production.lock_production_job(p_job_id);
  IF p_reason IS NULL OR p_reason !~ '^[A-Z][A-Z0-9_]{1,63}$' THEN PERFORM vynvori_production.check_code('REASON_REQUIRED'); END IF;
  IF job.state = 'cancelled_before_release' THEN RETURN job.state; END IF;
  IF NOT vynvori_production.plane_e_edge(job.state, 'cancelled_before_release') THEN PERFORM vynvori_production.check_code('STATE_CONFLICT'); END IF;
  RETURN vynvori_production.apply_production_transition(p_job_id, 'cancelled_before_release', p_reason, 'cancel_production_job_before_release', p_actor_user_id, NULL);
END
$fn$;

-- The order cancel of 0001, replaced under the same signature: every job of the order that can still be cancelled (every pre-release
-- state and approved_for_print) moves, one by one in id order under its row lock, through the transition core. Released jobs are left
-- for the fulfilment sync (S12: production_exception, never a silent cancel). A job already cancelled is a no-op. Returns the count.
CREATE OR REPLACE FUNCTION vynvori_production.cancel_production_jobs_before_release(p_medusa_order_id text, p_reason text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE moved integer := 0; target uuid;
BEGIN
  IF p_reason IS NULL OR p_reason !~ '^[A-Z][A-Z0-9_]{1,63}$' THEN
    RAISE EXCEPTION 'cancel_production_jobs_before_release: a coarse reason is required' USING ERRCODE = 'check_violation';
  END IF;
  FOR target IN SELECT j.id FROM vynvori_production.production_jobs j
                 WHERE j.medusa_order_id = p_medusa_order_id
                   AND j.state IN ('pending_asset_verification', 'preflight_pending', 'preflight_blocked', 'awaiting_human_qa', 'needs_customer_reapproval', 'approved_for_print')
                 ORDER BY j.id FOR UPDATE LOOP
    PERFORM vynvori_production.apply_production_transition(target, 'cancelled_before_release', p_reason, 'cancel_production_jobs_before_release', NULL, NULL);
    moved := moved + 1;
  END LOOP;
  RETURN moved;
END
$fn$;

-- ---- release (D9) -----------------------------------------------------------------------------------------------------------------
-- Step 1 of a release, in the caller's transaction: lock the job and return what the server needs to fetch payment and rights truth
-- (the order id and the rights subjects of the frozen version). The lock is held until the caller's COMMIT or ROLLBACK, so the fresh
-- payment fetch and the release itself happen inside one job lock.
CREATE FUNCTION vynvori_production.lock_production_job_for_release(p_job_id uuid)
RETURNS TABLE (medusa_order_id text, storefront_id text, state text, asset_subjects jsonb, font_subjects jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE job vynvori_production.production_jobs%ROWTYPE;
BEGIN
  job := vynvori_production.lock_production_job(p_job_id);
  RETURN QUERY
  SELECT job.medusa_order_id, job.storefront_id, job.state,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('assetId', a.id::text, 'sha256', a.sha256) ORDER BY a.sha256 COLLATE "C")
                FROM (SELECT DISTINCT ON (x.sha256) x.id, x.sha256 FROM vynvori_composition.assets x
                       WHERE x.composition_id = job.composition_id AND x.sha256 = ANY (v.source_asset_sha256) ORDER BY x.sha256, x.id) a), '[]'::jsonb),
    COALESCE((SELECT jsonb_agg(jsonb_build_object('fontId', f.font_id, 'fontSha256', f.sha256) ORDER BY f.sha256 COLLATE "C")
                FROM (SELECT DISTINCT ON (l ->> 'fontFileSha256') l ->> 'fontAssetId' AS font_id, l ->> 'fontFileSha256' AS sha256
                        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v.scene -> 'pages') = 'array' THEN v.scene -> 'pages' ELSE '[]'::jsonb END) pg,
                             jsonb_array_elements(CASE WHEN jsonb_typeof(pg -> 'layers') = 'array' THEN pg -> 'layers' ELSE '[]'::jsonb END) l
                       WHERE l ->> 'fontFileSha256' = ANY (v.source_font_sha256) ORDER BY l ->> 'fontFileSha256', l ->> 'fontAssetId') f), '[]'::jsonb)
    FROM vynvori_composition.composition_versions v WHERE v.id = job.composition_version_id;
END
$fn$;

-- Step 2: the release. Refusals raise check_violation with a code; the order of the checks is D9's: actor, then payment fetched now,
-- refund and dispute, hashes current, supplier profile approval, rights, hold, human approval, flag. A replay with the same release id,
-- idempotency key, partner and actor returns the stored release (a double send is ignored); any other release of a released job is
-- ALREADY_RELEASED. HONEST LIMIT (as in M7): the database binds and stores the payment and rights evidence the server passes in; the
-- authority for payment truth is the server-side Medusa fetch, and for rights the RightsDecisionPort.
CREATE FUNCTION vynvori_production.release_production_job_to_partner(p_release_id uuid, p_job_id uuid, p_idempotency_key text, p_partner_ref text,
  p_actor_user_id uuid, p_actor_role text, p_step_up_at timestamptz, p_step_up_max_age_seconds integer, p_payment jsonb,
  p_payment_max_age_seconds integer, p_rights jsonb, p_print_release_enabled boolean)
RETURNS TABLE (release_id uuid, created boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  job vynvori_production.production_jobs%ROWTYPE; cur vynvori_production.production_job_bindings%ROWTYPE;
  existing vynvori_production.partner_releases%ROWTYPE; v vynvori_composition.composition_versions%ROWTYPE;
  fetched timestamptz; approvals uuid[]; required text;
BEGIN
  job := vynvori_production.lock_production_job(p_job_id);
  SELECT * INTO existing FROM vynvori_production.partner_releases r WHERE r.production_job_id = p_job_id;
  IF FOUND THEN
    IF existing.idempotency_key IS NOT DISTINCT FROM p_idempotency_key AND existing.id IS NOT DISTINCT FROM p_release_id
       AND existing.partner_ref IS NOT DISTINCT FROM p_partner_ref AND existing.released_by IS NOT DISTINCT FROM p_actor_user_id THEN
      RETURN QUERY SELECT existing.id, false;
      RETURN;
    END IF;
    RAISE EXCEPTION 'ALREADY_RELEASED' USING ERRCODE = 'unique_violation';
  END IF;
  IF job.state IS DISTINCT FROM 'approved_for_print' THEN PERFORM vynvori_production.check_code('STATE_CONFLICT'); END IF;
  -- actor: a release operator, never the customer, with a recent step-up (founder max age; NULL denies)
  IF p_actor_user_id IS NULL OR p_actor_user_id = job.owner_user_id OR p_actor_role IS NULL OR p_actor_role NOT IN ('fulfilment_operator', 'administrator') THEN
    PERFORM vynvori_production.check_code('ACTOR_NOT_ALLOWED');
  END IF;
  IF p_step_up_max_age_seconds IS NULL OR p_step_up_max_age_seconds < 1 THEN PERFORM vynvori_production.check_code('STEP_UP_UNCONFIGURED'); END IF;
  IF p_step_up_at IS NULL OR p_step_up_at > clock_timestamp() OR p_step_up_at < clock_timestamp() - pg_catalog.make_interval(secs => p_step_up_max_age_seconds) THEN
    PERFORM vynvori_production.check_code('STEP_UP_REQUIRED');
  END IF;
  -- payment fetched now (MedusaPaymentStateV1, validated by the server before it gets here)
  IF p_payment IS NULL OR jsonb_typeof(p_payment) IS DISTINCT FROM 'object' THEN PERFORM vynvori_production.check_code('PAYMENT_UNVERIFIED'); END IF;
  IF p_payment_max_age_seconds IS NULL OR p_payment_max_age_seconds < 1 THEN PERFORM vynvori_production.check_code('PAYMENT_MAX_AGE_UNCONFIGURED'); END IF;
  IF p_payment ->> 'medusaOrderId' IS DISTINCT FROM job.medusa_order_id THEN PERFORM vynvori_production.check_code('PAYMENT_UNVERIFIED'); END IF;
  IF COALESCE(p_payment ->> 'fetchedAt' !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$', true) THEN PERFORM vynvori_production.check_code('PAYMENT_UNVERIFIED'); END IF;
  fetched := (p_payment ->> 'fetchedAt')::timestamptz;
  IF fetched > clock_timestamp() OR fetched < clock_timestamp() - pg_catalog.make_interval(secs => p_payment_max_age_seconds) THEN
    PERFORM vynvori_production.check_code('PAYMENT_STALE');
  END IF;
  IF jsonb_typeof(p_payment -> 'capturedMinor') IS DISTINCT FROM 'number' OR jsonb_typeof(p_payment -> 'orderTotalMinor') IS DISTINCT FROM 'number'
     OR jsonb_typeof(p_payment -> 'refundedMinor') IS DISTINCT FROM 'number' OR jsonb_typeof(p_payment -> 'orderCanceled') IS DISTINCT FROM 'boolean' THEN
    PERFORM vynvori_production.check_code('PAYMENT_UNVERIFIED');
  END IF;
  IF (p_payment -> 'orderCanceled') IS DISTINCT FROM 'false'::jsonb THEN PERFORM vynvori_production.check_code('ORDER_CANCELED'); END IF;
  IF (p_payment ->> 'orderTotalMinor')::numeric <= 0 OR (p_payment ->> 'capturedMinor')::numeric IS DISTINCT FROM (p_payment ->> 'orderTotalMinor')::numeric THEN
    PERFORM vynvori_production.check_code('PAYMENT_NOT_CAPTURED');
  END IF;
  -- refund and dispute: any refund blocks (a partial refund is a support case, never a silent print); 'open' and 'unknown' both deny
  IF (p_payment ->> 'refundedMinor')::numeric IS DISTINCT FROM 0::numeric THEN PERFORM vynvori_production.check_code('PAYMENT_REFUNDED'); END IF;
  IF p_payment ->> 'disputeStatus' IS DISTINCT FROM 'none' THEN PERFORM vynvori_production.check_code('DISPUTE_NOT_CLEAR'); END IF;
  -- hashes current: the binding is the job's own pair of rendered manifests, from the job's own scene and the stored profile definition
  SELECT * INTO cur FROM vynvori_production.production_job_bindings b
   WHERE b.production_job_id = p_job_id AND b.seq = vynvori_production.production_current_binding_seq(p_job_id);
  IF NOT FOUND OR NOT EXISTS (
       SELECT 1 FROM vynvori_production.render_artifact_manifests p JOIN vynvori_production.render_artifact_manifests m ON m.id = cur.master_manifest_id
         JOIN vynvori_composition.print_profiles pp ON pp.profile_id = job.print_profile_id AND pp.version = job.print_profile_version
        WHERE p.id = cur.proof_manifest_id AND p.artifact_sha256 = cur.proof_sha256 AND m.artifact_sha256 = cur.master_sha256
          AND p.scene_sha256 = job.scene_sha256 AND m.scene_sha256 = job.scene_sha256
          AND p.composition_version_id = job.composition_version_id AND m.composition_version_id = job.composition_version_id
          AND m.profile_definition_sha256 = pp.definition_sha256 AND p.profile_definition_sha256 = pp.definition_sha256) THEN
    PERFORM vynvori_production.check_code('HASH_MISMATCH');
  END IF;
  -- supplier profile approval: the live S2 authority, never the composition column
  IF NOT COALESCE(vynvori_production.print_profile_release_eligible(job.print_profile_id, job.print_profile_version), false) THEN
    PERFORM vynvori_production.check_code('PROFILE_NOT_APPROVED');
  END IF;
  -- rights (D10): every source asset and every font of the frozen version has an approved print decision for THIS storefront, and no
  -- decision passed in denies anything
  SELECT * INTO v FROM vynvori_composition.composition_versions x WHERE x.id = job.composition_version_id;
  IF p_rights IS NULL OR jsonb_typeof(p_rights) IS DISTINCT FROM 'array'
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_rights) e WHERE jsonb_typeof(e) IS DISTINCT FROM 'object'
                  OR e ->> 'decision' IS DISTINCT FROM 'approved' OR e ->> 'storefrontId' IS DISTINCT FROM job.storefront_id
                  OR e ->> 'use' IS DISTINCT FROM 'print' OR COALESCE(e ->> 'policyVersion' !~ '^[A-Za-z0-9._:-]{1,64}$', true)) THEN
    PERFORM vynvori_production.check_code('RIGHTS_NOT_APPROVED');
  END IF;
  FOR required IN SELECT DISTINCT u FROM unnest(v.source_asset_sha256) AS u LOOP
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_rights) e WHERE e ->> 'kind' = 'asset' AND e ->> 'sha256' = required) THEN
      PERFORM vynvori_production.check_code('RIGHTS_NOT_APPROVED');
    END IF;
  END LOOP;
  FOR required IN SELECT DISTINCT u FROM unnest(v.source_font_sha256) AS u LOOP
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_rights) e WHERE e ->> 'kind' = 'font' AND e ->> 'sha256' = required) THEN
      PERFORM vynvori_production.check_code('RIGHTS_NOT_APPROVED');
    END IF;
  END LOOP;
  -- hold
  IF vynvori_production.production_job_on_hold(p_job_id) THEN PERFORM vynvori_production.check_code('ON_HOLD'); END IF;
  -- human approval: enough distinct reviewers on the current binding, and the customer's approval where one is due
  IF vynvori_production.production_valid_approvals(p_job_id) < vynvori_production.production_required_approvals(p_job_id)
     OR vynvori_production.production_customer_approval_missing(p_job_id) THEN
    PERFORM vynvori_production.check_code('APPROVAL_MISSING');
  END IF;
  -- flag: only an explicit true from the caller's evaluator
  IF p_print_release_enabled IS NOT TRUE THEN PERFORM vynvori_production.check_code('FLAG_CLOSED'); END IF;
  IF p_idempotency_key IS NULL OR p_idempotency_key !~ '^[A-Za-z0-9._:-]{8,200}$' THEN PERFORM vynvori_production.check_code('IDEMPOTENCY_KEY_INVALID'); END IF;
  SELECT array_agg(d.id ORDER BY d.decided_at, d.id) INTO approvals FROM vynvori_production.qa_decisions d
   WHERE d.production_job_id = p_job_id AND d.binding_seq = cur.seq AND d.decision = 'approved'
     AND NOT EXISTS (SELECT 1 FROM vynvori_production.qa_approval_invalidations i WHERE i.qa_decision_id = d.id);
  INSERT INTO vynvori_production.partner_releases (id, production_job_id, storefront_id, binding_seq, proof_sha256, master_sha256, qa_decision_ids, partner_ref,
    idempotency_key, released_by, released_by_role, payment_evidence, rights_evidence)
  VALUES (p_release_id, p_job_id, job.storefront_id, cur.seq, cur.proof_sha256, cur.master_sha256, approvals, p_partner_ref, p_idempotency_key,
    p_actor_user_id, p_actor_role, p_payment, p_rights);
  PERFORM vynvori_production.apply_production_transition(p_job_id, 'released_to_partner', NULL, 'release_production_job_to_partner', p_actor_user_id, p_release_id::text);
  RETURN QUERY SELECT p_release_id, true;
END
$fn$;

REVOKE ALL ON FUNCTION vynvori_production.apply_production_transition(uuid,text,text,text,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.lock_production_job(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.start_production_preflight(uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.record_production_preflight(uuid,text,text,uuid,uuid,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.record_production_rerender(uuid,uuid,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.record_customer_proof_approval(uuid,uuid,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.set_production_qa_policy(uuid,integer,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.place_production_hold(uuid,text,uuid,text,text,text,text,text,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.lift_production_hold(uuid,uuid,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.record_qa_decision(uuid,uuid,uuid,text,timestamptz,integer,text,text,text,text,uuid,text,text,text,text,text,text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.mark_production_exception(uuid,text,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.cancel_production_job_before_release(uuid,text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.lock_production_job_for_release(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.release_production_job_to_partner(uuid,uuid,text,text,uuid,text,timestamptz,integer,jsonb,integer,jsonb,boolean) FROM PUBLIC;
