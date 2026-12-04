-- 0004_policy_versions (ADR-0027, M8a SA4). Support policy versions, the founder-executed approval record, and the report-only deadline and
-- overdue readers. Additive: creates objects in vynvori_support only (schema from 0001; case tables from 0003). It alters no existing
-- object, replaces no function and does not touch support_cases. No GRANT, no role, no owner change, no row inserted: both tables start
-- EMPTY, and the only REVOKEs are function-level FROM PUBLIC.
--
-- NO NUMERIC BUSINESS VALUE exists in this migration. Every numeric column is NULLable with NO default and (when set) must be a positive
-- integer; a version is created and approved only by the founder-run operator functions below (EXECUTE granted to nobody here, like
-- staff_grant_issue). There is NO route, seed or runtime function that creates a version or approves one. With no approved version in
-- force there is no deadline, no "on time" claim and no overdue finding anywhere (ADR-0027 D10).
--
-- Privilege model B (SA2/SA3 pattern). The two tables accept INSERT only while current_user owns the matching operator function (compared
-- by name through pg_get_userbyid); UPDATE, DELETE and TRUNCATE are rejected for everyone; every guard is ENABLE ALWAYS.
--
-- Decisions (ADR-0027 SA4 section):
--   * A version is immutable the moment it exists. An approval is a SEPARATE append-only row (action 'approve' or 'withdraw'); the
--     policy in force at an instant is the version of the LATEST approval row decided at or before it, or none when that row is a
--     withdrawal or no row exists. Approving a new version supersedes the previous one; a withdrawal leaves no policy in force (nothing
--     older resurrects). Rows are numbered by approval_seq (1, 2, 3, ...), their time (decided_at) is the database clock and never goes
--     backwards, so a policy in force is a pure function of two immutable tables.
--   * A case "records the version in force when it opens" WITHOUT a new column: the version bound to a case is the one in force at the
--     case's created_at. support_cases and the SA3 open functions are not touched; the derivation cannot drift because both tables are
--     append-only and both timestamps come from the database clock.
--   * A version with every numeric value NULL cannot be approved (an approval of nothing would look like a policy).
--   * Deadlines are computed ONLY from the bound approved version and only for the two clocks whose start and stop are already recorded
--     by SA3: first_response (case created_at until the first staff event; not for the staff-only quarantine_review kind) and
--     hold_resolution (provider_unknown cases only: case created_at until the case closes). The remedy decision and execution numbers are
--     stored but their clocks belong to SA8 (remedy tables). Escalation is a later record plus a notice; nothing here acts on a finding.
--   * The readers take their clock as a required argument, never read now(), and never write: the overdue finder is report-only.

-- ---- policy versions (immutable rows; every number is NULL until the founder sets it) -----------------------------------------------
CREATE TABLE vynvori_support.support_policy_versions(
  policy_version text PRIMARY KEY CONSTRAINT support_policy_versions_shape CHECK (policy_version ~ '^[A-Za-z0-9._:-]{1,64}$'),
  max_hold_seconds integer NULL CONSTRAINT support_policy_versions_max_hold CHECK (max_hold_seconds IS NULL OR max_hold_seconds > 0),
  first_response_seconds integer NULL CONSTRAINT support_policy_versions_first_response CHECK (first_response_seconds IS NULL OR first_response_seconds > 0),
  remedy_decision_seconds integer NULL CONSTRAINT support_policy_versions_remedy_decision CHECK (remedy_decision_seconds IS NULL OR remedy_decision_seconds > 0),
  remedy_execution_seconds integer NULL CONSTRAINT support_policy_versions_remedy_execution CHECK (remedy_execution_seconds IS NULL OR remedy_execution_seconds > 0),
  step_up_max_age_seconds integer NULL CONSTRAINT support_policy_versions_step_up CHECK (step_up_max_age_seconds IS NULL OR step_up_max_age_seconds > 0),
  two_person_threshold_units integer NULL CONSTRAINT support_policy_versions_two_person CHECK (two_person_threshold_units IS NULL OR two_person_threshold_units > 0),
  notification_retry_count integer NULL CONSTRAINT support_policy_versions_retry CHECK (notification_retry_count IS NULL OR notification_retry_count > 0),
  stale_notice_seconds integer NULL CONSTRAINT support_policy_versions_stale_notice CHECK (stale_notice_seconds IS NULL OR stale_notice_seconds > 0),
  case_message_max_chars integer NULL CONSTRAINT support_policy_versions_message_max CHECK (case_message_max_chars IS NULL OR case_message_max_chars > 0),
  case_attachment_max integer NULL CONSTRAINT support_policy_versions_attachment_max CHECK (case_attachment_max IS NULL OR case_attachment_max > 0),
  created_by text NOT NULL CONSTRAINT support_policy_versions_created_by_shape CHECK (created_by ~ '^[A-Za-z0-9._:-]{1,128}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- ---- approvals (append-only): the only thing that makes a version usable ---------------------------------------------------------------
CREATE TABLE vynvori_support.policy_approvals(
  approval_id uuid PRIMARY KEY,
  approval_seq bigint NOT NULL CONSTRAINT policy_approvals_seq CHECK (approval_seq >= 1),
  policy_version text NOT NULL REFERENCES vynvori_support.support_policy_versions(policy_version) ON DELETE RESTRICT,
  action text NOT NULL CONSTRAINT policy_approvals_action CHECK (action IN ('approve','withdraw')),
  approved_by text NOT NULL CONSTRAINT policy_approvals_actor_shape CHECK (approved_by ~ '^[A-Za-z0-9._:-]{1,128}$'),
  reason_code text NOT NULL CONSTRAINT policy_approvals_reason_shape CHECK (reason_code ~ '^[a-z][a-z0-9_]{1,63}$'),
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT policy_approvals_seq_once UNIQUE (approval_seq),
  CONSTRAINT policy_approvals_time CHECK (decided_at > '-infinity'::timestamptz AND decided_at < 'infinity'::timestamptz)
);
CREATE INDEX policy_approvals_time ON vynvori_support.policy_approvals(decided_at, approval_seq);

-- ---- guards ------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION vynvori_support.support_policy_write_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  writers text[];
BEGIN
  IF TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' OR TG_TABLE_SCHEMA <> 'vynvori_support'
     OR TG_RELID IS DISTINCT FROM pg_catalog.to_regclass('vynvori_support.' || TG_TABLE_NAME) THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  writers := CASE TG_TABLE_NAME
    WHEN 'support_policy_versions' THEN ARRAY['vynvori_support.support_policy_version_create(text,integer,integer,integer,integer,integer,integer,integer,integer,integer,integer,text)']
    WHEN 'policy_approvals' THEN ARRAY['vynvori_support.support_policy_decide(uuid,text,text,text,text)']
    ELSE NULL
  END;
  IF writers IS NULL THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.unnest(writers) AS w(signature)
    WHERE current_user = pg_catalog.pg_get_userbyid((SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure(w.signature)))
  ) THEN
    RAISE EXCEPTION 'policy records are written only by the policy functions' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;

-- The approval chain is a state machine: the sequence continues, time never goes backwards, only a version with at least one value set can
-- be approved, a version already in force is not approved again, and only the version in force can be withdrawn.
CREATE FUNCTION vynvori_support.support_policy_approval_check() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_prev_seq bigint;
  v_prev_at timestamptz;
  v_prev_action text;
  v_prev_version text;
  v_has_value boolean;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_support.policy_approvals'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT a.approval_seq, a.decided_at, a.action, a.policy_version INTO v_prev_seq, v_prev_at, v_prev_action, v_prev_version
    FROM vynvori_support.policy_approvals a ORDER BY a.approval_seq DESC LIMIT 1;
  IF NEW.approval_seq IS DISTINCT FROM COALESCE(v_prev_seq, 0) + 1 THEN
    RAISE EXCEPTION 'the approval sequence must continue from the previous approval' USING ERRCODE = 'check_violation';
  END IF;
  IF v_prev_at IS NOT NULL AND NEW.decided_at < v_prev_at THEN
    RAISE EXCEPTION 'approval time must not go backwards' USING ERRCODE = 'check_violation';
  END IF;
  -- decided_at is the database clock of THIS statement: never back-dated to rebind a case, never future-dated to brick the chain.
  IF NEW.decided_at < pg_catalog.statement_timestamp() OR NEW.decided_at > pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'approval time must be the time of this statement' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.action = 'approve' THEN
    SELECT (v.max_hold_seconds IS NOT NULL OR v.first_response_seconds IS NOT NULL OR v.remedy_decision_seconds IS NOT NULL
         OR v.remedy_execution_seconds IS NOT NULL OR v.step_up_max_age_seconds IS NOT NULL OR v.two_person_threshold_units IS NOT NULL
         OR v.notification_retry_count IS NOT NULL OR v.stale_notice_seconds IS NOT NULL OR v.case_message_max_chars IS NOT NULL
         OR v.case_attachment_max IS NOT NULL) INTO v_has_value
      FROM vynvori_support.support_policy_versions v WHERE v.policy_version = NEW.policy_version;
    IF v_has_value IS NOT TRUE THEN
      RAISE EXCEPTION 'a policy version with no value set cannot be approved' USING ERRCODE = 'check_violation';
    END IF;
    IF v_prev_action = 'approve' AND v_prev_version = NEW.policy_version THEN
      RAISE EXCEPTION 'this policy version is already in force' USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF v_prev_action IS DISTINCT FROM 'approve' OR v_prev_version IS DISTINCT FROM NEW.policy_version THEN -- NULL-safe: a withdrawal can never be the first row
      RAISE EXCEPTION 'only the policy version in force can be withdrawn' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER support_policy_versions_write_guard BEFORE INSERT ON vynvori_support.support_policy_versions FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_policy_write_guard();
CREATE TRIGGER support_policy_versions_immutable BEFORE UPDATE OR DELETE ON vynvori_support.support_policy_versions FOR EACH ROW EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER support_policy_versions_no_truncate BEFORE TRUNCATE ON vynvori_support.support_policy_versions FOR EACH STATEMENT EXECUTE FUNCTION vynvori_support.reject_mutation();

CREATE TRIGGER policy_approvals_write_guard BEFORE INSERT ON vynvori_support.policy_approvals FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_policy_write_guard();
-- Triggers fire in name order: the write guard first (a non-owner is refused before any table is read), the chain check last (zz_).
CREATE TRIGGER policy_approvals_zz_check BEFORE INSERT ON vynvori_support.policy_approvals FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_policy_approval_check();
CREATE TRIGGER policy_approvals_immutable BEFORE UPDATE OR DELETE ON vynvori_support.policy_approvals FOR EACH ROW EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER policy_approvals_no_truncate BEFORE TRUNCATE ON vynvori_support.policy_approvals FOR EACH STATEMENT EXECUTE FUNCTION vynvori_support.reject_mutation();

-- ENABLE ALWAYS: the guards also fire under session_replication_role = replica (a superuser setting that silences ordinary triggers).
ALTER TABLE vynvori_support.support_policy_versions ENABLE ALWAYS TRIGGER support_policy_versions_write_guard;
ALTER TABLE vynvori_support.support_policy_versions ENABLE ALWAYS TRIGGER support_policy_versions_immutable;
ALTER TABLE vynvori_support.support_policy_versions ENABLE ALWAYS TRIGGER support_policy_versions_no_truncate;
ALTER TABLE vynvori_support.policy_approvals ENABLE ALWAYS TRIGGER policy_approvals_write_guard;
ALTER TABLE vynvori_support.policy_approvals ENABLE ALWAYS TRIGGER policy_approvals_zz_check;
ALTER TABLE vynvori_support.policy_approvals ENABLE ALWAYS TRIGGER policy_approvals_immutable;
ALTER TABLE vynvori_support.policy_approvals ENABLE ALWAYS TRIGGER policy_approvals_no_truncate;

-- ---- operator functions (founder-executed; EXECUTE granted to nobody here) --------------------------------------------------------------
-- Idempotent on policy_version: the same arguments again return the same version and write nothing; different arguments for an
-- existing version raise unique_violation. Every number may be NULL (unset); a supplied number must be a positive integer (CHECK).
CREATE FUNCTION vynvori_support.support_policy_version_create(
  p_policy_version text, p_max_hold_seconds integer, p_first_response_seconds integer, p_remedy_decision_seconds integer,
  p_remedy_execution_seconds integer, p_step_up_max_age_seconds integer, p_two_person_threshold_units integer, p_notification_retry_count integer,
  p_stale_notice_seconds integer, p_case_message_max_chars integer, p_case_attachment_max integer, p_actor_ref text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_existing vynvori_support.support_policy_versions%ROWTYPE;
BEGIN
  IF p_policy_version IS NULL OR p_actor_ref IS NULL THEN
    RAISE EXCEPTION 'the policy version and the actor are required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO vynvori_support.support_policy_versions(policy_version, max_hold_seconds, first_response_seconds, remedy_decision_seconds, remedy_execution_seconds,
      step_up_max_age_seconds, two_person_threshold_units, notification_retry_count, stale_notice_seconds, case_message_max_chars, case_attachment_max, created_by)
    VALUES (p_policy_version, p_max_hold_seconds, p_first_response_seconds, p_remedy_decision_seconds, p_remedy_execution_seconds,
      p_step_up_max_age_seconds, p_two_person_threshold_units, p_notification_retry_count, p_stale_notice_seconds, p_case_message_max_chars, p_case_attachment_max, p_actor_ref)
    ON CONFLICT (policy_version) DO NOTHING;
  IF FOUND THEN RETURN p_policy_version; END IF;
  SELECT * INTO v_existing FROM vynvori_support.support_policy_versions v WHERE v.policy_version = p_policy_version;
  IF v_existing.max_hold_seconds IS DISTINCT FROM p_max_hold_seconds OR v_existing.first_response_seconds IS DISTINCT FROM p_first_response_seconds
     OR v_existing.remedy_decision_seconds IS DISTINCT FROM p_remedy_decision_seconds OR v_existing.remedy_execution_seconds IS DISTINCT FROM p_remedy_execution_seconds
     OR v_existing.step_up_max_age_seconds IS DISTINCT FROM p_step_up_max_age_seconds OR v_existing.two_person_threshold_units IS DISTINCT FROM p_two_person_threshold_units
     OR v_existing.notification_retry_count IS DISTINCT FROM p_notification_retry_count OR v_existing.stale_notice_seconds IS DISTINCT FROM p_stale_notice_seconds
     OR v_existing.case_message_max_chars IS DISTINCT FROM p_case_message_max_chars OR v_existing.case_attachment_max IS DISTINCT FROM p_case_attachment_max
     OR v_existing.created_by IS DISTINCT FROM p_actor_ref THEN
    RAISE EXCEPTION 'policy version already exists with different content' USING ERRCODE = 'unique_violation';
  END IF;
  RETURN p_policy_version;
END
$fn$;

-- Records one approval or withdrawal and returns its sequence number. Idempotent on approval_id: the same arguments again return the
-- same number; a different payload under the same id raises unique_violation. Decisions are serialised by a table lock on support_cases
-- (see below); if two still collide the loser fails loudly and the operator retries; nothing is silently reordered. Run in autocommit.
CREATE FUNCTION vynvori_support.support_policy_decide(p_approval_id uuid, p_policy_version text, p_action text, p_actor_ref text, p_reason_code text)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_existing vynvori_support.policy_approvals%ROWTYPE;
  v_seq bigint;
BEGIN
  IF p_approval_id IS NULL OR p_policy_version IS NULL OR p_action IS NULL OR p_actor_ref IS NULL OR p_reason_code IS NULL OR p_action NOT IN ('approve','withdraw') THEN
    RAISE EXCEPTION 'every argument is required and the action is approve or withdraw' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- Commit-order guard: wait for every in-flight case write and hold new ones until this transaction ends, so decided_at (the insert time) is
  -- also after the creation of every case that could not yet see this decision. It also serialises concurrent decisions. Run it in autocommit.
  LOCK TABLE vynvori_support.support_cases IN SHARE ROW EXCLUSIVE MODE;
  SELECT * INTO v_existing FROM vynvori_support.policy_approvals a WHERE a.approval_id = p_approval_id;
  IF FOUND THEN
    IF v_existing.policy_version = p_policy_version AND v_existing.action = p_action AND v_existing.approved_by = p_actor_ref AND v_existing.reason_code = p_reason_code THEN
      RETURN v_existing.approval_seq;
    END IF;
    RAISE EXCEPTION 'approval id already used with different content' USING ERRCODE = 'unique_violation';
  END IF;
  SELECT COALESCE(pg_catalog.max(a.approval_seq), 0) + 1 INTO v_seq FROM vynvori_support.policy_approvals a;
  BEGIN
    INSERT INTO vynvori_support.policy_approvals(approval_id, approval_seq, policy_version, action, approved_by, reason_code)
      VALUES (p_approval_id, v_seq, p_policy_version, p_action, p_actor_ref, p_reason_code);
  EXCEPTION WHEN unique_violation OR check_violation THEN
    -- A concurrent identical replay committed first (the chain check may see its row before the unique index does): converge on it.
    -- A concurrent DIFFERENT decision took the number, or the decision itself is invalid: re-raise the original error.
    SELECT * INTO v_existing FROM vynvori_support.policy_approvals a WHERE a.approval_id = p_approval_id;
    IF FOUND AND v_existing.policy_version = p_policy_version AND v_existing.action = p_action AND v_existing.approved_by = p_actor_ref AND v_existing.reason_code = p_reason_code THEN
      RETURN v_existing.approval_seq;
    END IF;
    RAISE;
  END;
  RETURN v_seq;
END
$fn$;

-- ---- readers ---------------------------------------------------------------------------------------------------------------------------
-- The policy in force at an instant. p_at is REQUIRED (no default clock). Reads only the two immutable tables; writes nothing. Returns
-- {"inForce":false} when no version was approved by then or the latest decision was a withdrawal. Never an error for "no policy": that
-- is the normal closed state, and every caller must treat it as "no deadline, no on-time claim, capability closed".
CREATE FUNCTION vynvori_support.support_policy_in_force(p_at timestamptz)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_approval vynvori_support.policy_approvals%ROWTYPE;
  v vynvori_support.support_policy_versions%ROWTYPE;
BEGIN
  IF p_at IS NULL OR NOT pg_catalog.isfinite(p_at) THEN
    RAISE EXCEPTION 'a finite instant is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO v_approval FROM vynvori_support.policy_approvals a WHERE a.decided_at <= p_at ORDER BY a.approval_seq DESC LIMIT 1;
  IF NOT FOUND OR v_approval.action <> 'approve' THEN
    RETURN pg_catalog.jsonb_build_object('inForce', false);
  END IF;
  SELECT * INTO v FROM vynvori_support.support_policy_versions s WHERE s.policy_version = v_approval.policy_version;
  RETURN pg_catalog.jsonb_build_object('inForce', true, 'approvedAt', vynvori_support.support_ts(v_approval.decided_at), 'approvalSeq', v_approval.approval_seq,
    'policy', pg_catalog.jsonb_build_object('policyVersion', v.policy_version, 'maxHoldSeconds', v.max_hold_seconds, 'firstResponseSeconds', v.first_response_seconds,
      'remedyDecisionSeconds', v.remedy_decision_seconds, 'remedyExecutionSeconds', v.remedy_execution_seconds, 'stepUpMaxAgeSeconds', v.step_up_max_age_seconds,
      'twoPersonThresholdUnits', v.two_person_threshold_units, 'notificationRetryCount', v.notification_retry_count, 'staleNoticeSeconds', v.stale_notice_seconds,
      'caseMessageMaxChars', v.case_message_max_chars, 'caseAttachmentMax', v.case_attachment_max));
END
$fn$;

-- Deadlines of cases, as they stand at p_as_of. REPORT ONLY: invoker rights (the caller needs SELECT on the support tables, like
-- support_case_invariant_violations), STABLE, no write, no now(). A case has a deadline of a kind only when the version bound to it (the
-- version in force at the case's created_at) is approved AND sets that kind's number; otherwise it has NO row. Status, with met_at the
-- first stop event recorded at or before p_as_of: pending (unmet, p_as_of <= due), overdue (unmet, p_as_of > due), met (met_at <= due),
-- missed (met_at > due). Optional filters: one case, one storefront, overdue only. p_limit is REQUIRED (no default page size).
CREATE FUNCTION vynvori_support.support_case_deadlines(p_as_of timestamptz, p_case_id uuid, p_storefront_id text, p_overdue_only boolean, p_limit integer)
RETURNS TABLE(d_case_id uuid, d_storefront_id text, d_case_kind text, d_case_state text, d_deadline_kind text, d_policy_version text,
              d_started_at timestamptz, d_due_at timestamptz, d_met_at timestamptz, d_status text)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF p_as_of IS NULL OR NOT pg_catalog.isfinite(p_as_of) OR p_overdue_only IS NULL OR p_limit IS NULL OR p_limit < 1
     OR (p_storefront_id IS NOT NULL AND p_storefront_id !~ '^[a-z][a-z0-9-]{1,30}$') THEN
    RAISE EXCEPTION 'malformed deadline query' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
  WITH bound AS (
    SELECT c.case_id AS b_case_id, c.storefront_id AS b_storefront_id, c.kind AS b_kind, c.state AS b_state, c.created_at AS b_created_at, a.policy_version AS b_version
    FROM vynvori_support.support_cases c
    CROSS JOIN LATERAL (
      SELECT x.policy_version, x.action FROM vynvori_support.policy_approvals x WHERE x.decided_at <= c.created_at ORDER BY x.approval_seq DESC LIMIT 1
    ) a
    WHERE a.action = 'approve' AND c.created_at <= p_as_of AND (p_case_id IS NULL OR c.case_id = p_case_id) AND (p_storefront_id IS NULL OR c.storefront_id = p_storefront_id)
  ),
  clocks AS (
    SELECT b.b_case_id, b.b_storefront_id, b.b_kind, b.b_state, 'first_response'::text AS k, b.b_version, b.b_created_at AS started,
           b.b_created_at + pg_catalog.make_interval(secs => v.first_response_seconds) AS due,
           (SELECT pg_catalog.min(e.created_at) FROM vynvori_support.case_events e WHERE e.case_id = b.b_case_id AND e.actor_kind = 'staff' AND e.created_at <= p_as_of) AS met
    FROM bound b JOIN vynvori_support.support_policy_versions v ON v.policy_version = b.b_version
    WHERE v.first_response_seconds IS NOT NULL AND b.b_kind <> 'quarantine_review'
    UNION ALL
    SELECT b.b_case_id, b.b_storefront_id, b.b_kind, b.b_state, 'hold_resolution'::text, b.b_version, b.b_created_at,
           b.b_created_at + pg_catalog.make_interval(secs => v.max_hold_seconds),
           (SELECT pg_catalog.min(e.created_at) FROM vynvori_support.case_events e WHERE e.case_id = b.b_case_id AND e.to_state = ANY (vynvori_support.support_case_terminal_states()) AND e.created_at <= p_as_of)
    FROM bound b JOIN vynvori_support.support_policy_versions v ON v.policy_version = b.b_version
    WHERE v.max_hold_seconds IS NOT NULL AND b.b_kind = 'provider_unknown'
  ),
  graded AS (
    SELECT k2.b_case_id, k2.b_storefront_id, k2.b_kind, k2.b_state, k2.k, k2.b_version, k2.started, k2.due, k2.met,
           CASE WHEN k2.met IS NULL THEN CASE WHEN p_as_of > k2.due THEN 'overdue' ELSE 'pending' END
                WHEN k2.met <= k2.due THEN 'met' ELSE 'missed' END AS status
    FROM clocks k2
  )
  SELECT g.b_case_id, g.b_storefront_id, g.b_kind, g.b_state, g.k, g.b_version, g.started, g.due, g.met, g.status
  FROM graded g WHERE NOT p_overdue_only OR g.status = 'overdue'
  ORDER BY g.due, g.b_case_id, g.k LIMIT p_limit;
END
$fn$;

-- Invariant checker (report only; never mutates). One row per violated invariant. Needs SELECT on the two tables. Used by the tests and,
-- later, SA12's monitors. A healthy database returns no rows.
CREATE FUNCTION vynvori_support.support_policy_invariant_violations() RETURNS TABLE(v_ref text, v_invariant text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  WITH o AS (
    SELECT a.approval_id, a.approval_seq, a.policy_version, a.action, a.decided_at,
           pg_catalog.row_number() OVER w AS rn, pg_catalog.lag(a.action) OVER w AS prev_action, pg_catalog.lag(a.policy_version) OVER w AS prev_version,
           pg_catalog.lag(a.decided_at) OVER w AS prev_at
    FROM vynvori_support.policy_approvals a WINDOW w AS (ORDER BY a.approval_seq)
  )
  SELECT o.approval_id::text, 'approval_seq_contiguous' FROM o WHERE o.approval_seq <> o.rn
  UNION ALL
  SELECT o.approval_id::text, 'approval_time_monotonic' FROM o WHERE o.prev_at IS NOT NULL AND o.decided_at < o.prev_at
  UNION ALL
  SELECT o.approval_id::text, 'approved_version_has_a_value' FROM o JOIN vynvori_support.support_policy_versions v ON v.policy_version = o.policy_version
    WHERE o.action = 'approve' AND v.max_hold_seconds IS NULL AND v.first_response_seconds IS NULL AND v.remedy_decision_seconds IS NULL AND v.remedy_execution_seconds IS NULL
      AND v.step_up_max_age_seconds IS NULL AND v.two_person_threshold_units IS NULL AND v.notification_retry_count IS NULL AND v.stale_notice_seconds IS NULL
      AND v.case_message_max_chars IS NULL AND v.case_attachment_max IS NULL
  UNION ALL
  SELECT o.approval_id::text, 'approve_is_not_a_repeat' FROM o WHERE o.action = 'approve' AND o.prev_action = 'approve' AND o.prev_version = o.policy_version
  UNION ALL
  SELECT o.approval_id::text, 'withdraw_matches_version_in_force' FROM o WHERE o.action = 'withdraw' AND NOT COALESCE(o.prev_action = 'approve' AND o.prev_version = o.policy_version, false)
$fn$;

-- Everything that reads a table, runs a trigger or decides is revoked from PUBLIC. EXECUTE on support_policy_in_force is granted by the
-- founder-run rollout to the runtime role, and on the two reports to a monitor role, in the SA13 proposal; this migration grants nothing.
REVOKE ALL ON FUNCTION vynvori_support.support_policy_write_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_policy_approval_check() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_policy_version_create(text,integer,integer,integer,integer,integer,integer,integer,integer,integer,integer,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_policy_decide(uuid,text,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_policy_in_force(timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_case_deadlines(timestamptz,uuid,text,boolean,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_policy_invariant_violations() FROM PUBLIC;
