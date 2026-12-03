-- 0008_definer_commands (ADR-0021, M7 S10 "definer-only command path"). The five reservation commands (authorize, dispatch, release,
-- settle, hold) move behind SECURITY DEFINER command functions, and the database itself refuses to record any of those five command
-- kinds, or a dispatch marker, from any role that is not the OWNER of the matching command function.
-- Additive: creates nine functions (five SECURITY DEFINER commands, two invoker-rights internal helpers, two trigger functions) and two
-- triggers in vynvori_ledger. It alters no table, no column and no existing function, constraint or trigger, inserts no row, and
-- references nothing in vynvori_identity or Medusa. No GRANT; the only REVOKE is function-level FROM PUBLIC; no role, no owner change.
-- Its rollback drops exactly these objects and refuses while any command row of the five kinds exists (history is restored from backup,
-- never deleted).
--
-- Why (founder hard gate, 2026-11-28, registry "Definer-only command path"): with raw INSERT on ledger_commands and ledger_entries the
-- runtime role could forge an authorization, set a dispatch marker, release with caller-chosen evidence, or write an applied settle or
-- hold against any user's dispatched reservation, and a forged settle or hold cannot be undone in W1. After this migration the only
-- statement that can record these five kinds is the matching command function, because:
--   1. ledger_commands_definer_kinds_guard (BEFORE INSERT) rejects a command row of kind reservation_authorize, reservation_dispatch,
--      reservation_release, reservation_settle or reservation_hold unless current_user is the OWNER OF THE MATCHING COMMAND FUNCTION,
--      compared by name with pg_get_userbyid (never a regrole cast), and fails CLOSED if that function is missing. 0005/0006 already
--      require every authorization, package, reservation and reserve/release/settle/hold entry to hang off an applied command of the
--      matching kind written in the SAME transaction, so those writes are closed transitively;
--   2. credit_reservations_workflow_ref_guard (BEFORE UPDATE) rejects any change of workflow_ref unless current_user is the owner of
--      ledger_command_dispatch(), because the dispatch marker has no entry or command row that the other guards could hang off;
--   3. the S9 grants proposal (revised in the same PR) then also removes the runtime role's INSERT on entries, authorizations, packages
--      and reservations and its UPDATE (workflow_ref), and gives EXECUTE on each command function to exactly one caller role.
-- The guards are defence in depth for (3): a role that is mis-granted INSERT still cannot write these rows. They are not a substitute for
-- the dedicated owner: the owner of a command function is the only role the guards admit, so the S9 rollout re-owns all seven command
-- and helper functions to a dedicated NOLOGIN, NOSUPERUSER, NOBYPASSRLS, NOCREATEROLE role with no members (founder-executed, never in
-- a migration).
--
-- What the functions DO and DO NOT prove (honest limits, ADR-0021 S10 addendum): inside the transaction each function takes the wallet
-- row FOR UPDATE first (lock order wallet -> reservation, as everywhere), replays or conflicts on (scope, idempotency key) exactly like
-- runLedgerCommand, re-derives every unit from the frozen quote allocations or the locked reservation (never from an argument), checks
-- ownership, state, dispatch and the operation binding of the evidence, and records a terminal business rejection under the key. They do
-- NOT prove the caller's assertions: eligibility, price policy and the injected clock for authorize, and the Plane B truth behind settle,
-- release and hold evidence, stay caller-asserted until M6b/M8a. The point of this step is who can say it, not what is said: after S10 the
-- customer-path role can authorize and nothing else, and the settle, hold, release and dispatch commands need a different role.
--
-- Failure model: a business rejection that the ledger persists under a key is RETURNED (out_outcome = 'rejected'), so its command row
-- commits with the caller's transaction. Everything else (absent or foreign row, not yet dispatched, idempotency conflict, malformed
-- input, invalid evidence) is a RAISE with a stable SQLSTATE and a fixed message that never contains caller text: VY001 NOT_FOUND, VY002
-- IDEMPOTENCY_CONFLICT, VY003 INVALID_TRANSITION, VY004 INVALID_INPUT, VY005 EVIDENCE_INVALID. A raise leaves nothing behind.
-- request_sha256 is computed here from the function's own arguments (SHA-256 over a jsonb object), never accepted from the caller, so the
-- fingerprint stored under a key is exactly the effect that was applied. The injected clock and the policy outcome of authorize are
-- deliberately not part of it (same as S5: a retry with the same key and a later clock replays).
--
-- Every function pins search_path = pg_catalog, pg_temp, schema-qualifies every object, uses no dynamic SQL, and verifies what fired
-- it when it is a trigger function.

-- ---- internal helper 1: wallet lock, then replay / conflict ---------------------------------------------------------------------
-- Invoker rights; callable only by the owner of the command functions (REVOKEd from PUBLIC). Returns zero rows when this is a new
-- command, and one row describing the prior command when the same scope and key were recorded with the same fingerprint.
CREATE FUNCTION vynvori_ledger.ledger_command_begin(p_user_id uuid, p_kind text, p_key text, p_request_sha256 text)
RETURNS TABLE(prior_command_id uuid, prior_outcome text, prior_rejection_code text)
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  prior record;
BEGIN
  IF p_user_id IS NULL OR p_kind IS NULL OR p_key IS NULL OR p_request_sha256 IS NULL OR p_key !~ '^[A-Za-z0-9._:-]{16,128}$' OR p_request_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_INPUT' USING ERRCODE = 'VY004';
  END IF;
  PERFORM 1 FROM vynvori_ledger.wallets w WHERE w.user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'VY001'; END IF;
  SELECT c.command_id, c.request_sha256, c.outcome, c.rejection_code INTO prior FROM vynvori_ledger.ledger_commands c
    WHERE c.scope = p_user_id::text || ':' || p_kind AND c.idempotency_key = p_key;
  IF FOUND THEN
    IF prior.request_sha256::text IS DISTINCT FROM p_request_sha256 THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE = 'VY002'; END IF;
    prior_command_id := prior.command_id; prior_outcome := prior.outcome; prior_rejection_code := prior.rejection_code;
    RETURN NEXT;
  END IF;
  RETURN;
END
$fn$;

-- ---- internal helper 2: record the command row ---------------------------------------------------------------------------------
CREATE FUNCTION vynvori_ledger.ledger_command_record(p_command_id uuid, p_user_id uuid, p_kind text, p_key text, p_request_sha256 text, p_outcome text, p_rejection_code text)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  INSERT INTO vynvori_ledger.ledger_commands(command_id, scope, idempotency_key, request_sha256, user_id, command_kind, outcome, rejection_code)
    VALUES(p_command_id, p_user_id::text || ':' || p_kind, p_key, p_request_sha256, p_user_id, p_kind, p_outcome, p_rejection_code);
END
$fn$;

-- ---- reservation_authorize ------------------------------------------------------------------------------------------------------
-- Customer-path command. p_policy_rejection carries the outcome of the checks that only the application can make (price version,
-- stored-view integrity, allocation shape, the contract guards and the eligibility port); NULL means the application approved. p_now is
-- the application's injected clock (D7: the database clock is never used for expiry). Everything the database can verify is verified
-- here, under the wallet lock: owner, not a promo, lineage not yet authorized, latest version, expiry with p_now (now == expires_at is
-- expired), consent, the original package of a final, enough available units for the whole maximum hold. The authorization, the bundle
-- package, one reservation per frozen allocation and one reserve entry each are then written, with units read from the frozen
-- allocations. A grant never authorizes anything.
CREATE FUNCTION vynvori_ledger.ledger_command_authorize(
  p_user_id uuid, p_idempotency_key text, p_quote_version_id text, p_consent_accepted boolean, p_consent_text_version text,
  p_original_package_id uuid, p_now timestamptz, p_policy_rejection text)
RETURNS TABLE(out_command_id uuid, out_outcome text, out_rejection_code text, out_replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_kind constant text := 'reservation_authorize';
  v_hash text;
  v_prior record;
  v_command uuid := pg_catalog.gen_random_uuid();
  q record;
  v_latest integer;
  v_rejection text := NULL;
  v_package_state text := NULL;
  v_available bigint;
  v_authorization uuid := pg_catalog.gen_random_uuid();
  v_package uuid := NULL;
  a record;
  v_reservation uuid;
BEGIN
  IF p_user_id IS NULL OR p_quote_version_id IS NULL OR p_quote_version_id !~ '^[A-Za-z0-9._:-]{1,128}$' OR p_consent_accepted IS NULL OR p_now IS NULL
     OR p_consent_text_version IS NULL OR pg_catalog.length(p_consent_text_version) NOT BETWEEN 1 AND 256
     OR (p_policy_rejection IS NOT NULL AND p_policy_rejection NOT IN ('QUOTE_STALE', 'QUOTE_EXPIRED', 'ALLOCATION_INVALID', 'TERMS_NOT_APPROVED',
          'CANCELLATION_WINDOW_UNDISCLOSED', 'RIGHTS_INELIGIBLE', 'DOWNSTREAM_USE_UNAVAILABLE')) THEN
    RAISE EXCEPTION 'INVALID_INPUT' USING ERRCODE = 'VY004';
  END IF;
  v_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_object('command', v_kind, 'quoteVersionId', p_quote_version_id,
    'consentAccepted', p_consent_accepted, 'consentTextVersion', p_consent_text_version, 'originalPackageId', p_original_package_id)::text, 'UTF8')), 'hex');
  SELECT * INTO v_prior FROM vynvori_ledger.ledger_command_begin(p_user_id, v_kind, p_idempotency_key, v_hash);
  IF FOUND THEN
    out_command_id := v_prior.prior_command_id; out_outcome := v_prior.prior_outcome; out_rejection_code := v_prior.prior_rejection_code; out_replayed := true;
    RETURN NEXT; RETURN;
  END IF;

  SELECT lq.quote_id, lq.version_no, lq.operation_kind, lq.consent_text_version, lq.expires_at, lq.max_charge_units INTO q
    FROM vynvori_ledger.ledger_quotes lq WHERE lq.quote_version_id = p_quote_version_id AND lq.user_id = p_user_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'VY001'; END IF;

  IF q.operation_kind = 'promo_single_preview' THEN v_rejection := 'INVALID_TRANSITION'; -- promos are S4 claims, never reservations (D8)
  ELSIF EXISTS (SELECT 1 FROM vynvori_ledger.ledger_authorizations la WHERE la.quote_id = q.quote_id) THEN v_rejection := 'QUOTE_STALE';
  ELSE
    SELECT max(lq.version_no) INTO v_latest FROM vynvori_ledger.ledger_quotes lq WHERE lq.quote_id = q.quote_id;
    IF v_latest IS DISTINCT FROM q.version_no THEN v_rejection := 'QUOTE_STALE';
    ELSIF p_now >= q.expires_at THEN v_rejection := 'QUOTE_EXPIRED';
    ELSIF p_policy_rejection IS NOT NULL THEN v_rejection := p_policy_rejection;
    ELSIF NOT p_consent_accepted OR p_consent_text_version IS DISTINCT FROM q.consent_text_version THEN v_rejection := 'TERMS_NOT_APPROVED';
    END IF;
  END IF;

  IF v_rejection IS NULL THEN
    IF q.operation_kind IN ('final_standard', 'final_premium') THEN
      IF p_original_package_id IS NULL THEN RAISE EXCEPTION 'INVALID_INPUT' USING ERRCODE = 'VY004'; END IF;
      SELECT lp.state INTO v_package_state FROM vynvori_ledger.ledger_packages lp WHERE lp.package_id = p_original_package_id AND lp.user_id = p_user_id;
      IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'VY001'; END IF;
    ELSIF p_original_package_id IS NOT NULL THEN RAISE EXCEPTION 'INVALID_INPUT' USING ERRCODE = 'VY004';
    END IF;
    SELECT w.available_units INTO v_available FROM vynvori_ledger.wallets w WHERE w.user_id = p_user_id;
    IF v_available < q.max_charge_units THEN v_rejection := 'INSUFFICIENT_CREDITS'; END IF;
  END IF;

  IF v_rejection IS NOT NULL THEN
    PERFORM vynvori_ledger.ledger_command_record(v_command, p_user_id, v_kind, p_idempotency_key, v_hash, 'rejected', v_rejection);
    out_command_id := v_command; out_outcome := 'rejected'; out_rejection_code := v_rejection; out_replayed := false;
    RETURN NEXT; RETURN;
  END IF;

  PERFORM vynvori_ledger.ledger_command_record(v_command, p_user_id, v_kind, p_idempotency_key, v_hash, 'applied', NULL);
  INSERT INTO vynvori_ledger.ledger_authorizations(authorization_id, user_id, command_id, quote_version_id, quote_id, operation_kind, consent_text_version)
    VALUES(v_authorization, p_user_id, v_command, p_quote_version_id, q.quote_id, q.operation_kind, q.consent_text_version);
  IF q.operation_kind = 'concept_bundle_3x2' THEN
    v_package := pg_catalog.gen_random_uuid();
    INSERT INTO vynvori_ledger.ledger_packages(package_id, user_id, authorization_id, state) VALUES(v_package, p_user_id, v_authorization, 'authorized');
  END IF;
  FOR a IN SELECT qa.operation_index, qa.hold_units, qa.charge_units FROM vynvori_ledger.ledger_quote_allocations qa
           WHERE qa.quote_version_id = p_quote_version_id ORDER BY qa.operation_index LOOP
    v_reservation := pg_catalog.gen_random_uuid();
    INSERT INTO vynvori_ledger.credit_reservations(reservation_id, user_id, authorization_id, quote_version_id, operation_index, operation_kind, operation_id,
        hold_units, charge_units, state, package_id, original_package_id, pre_attempt_package_state)
      VALUES(v_reservation, p_user_id, v_authorization, p_quote_version_id, a.operation_index, q.operation_kind, 'op_' || pg_catalog.gen_random_uuid()::text,
        a.hold_units, a.charge_units, 'authorization_requested', v_package, p_original_package_id, v_package_state);
    INSERT INTO vynvori_ledger.ledger_entries(entry_id, user_id, command_id, entry_kind, delta_available, delta_reserved, delta_held, delta_consumed, delta_external,
        reservation_id, evidence_kind, evidence_ref, cause_kind, cause_ref)
      VALUES(pg_catalog.gen_random_uuid(), p_user_id, v_command, 'reserve', -a.hold_units, a.hold_units, 0, 0, 0,
        v_reservation, 'authorization', v_authorization::text, 'reservation', v_reservation::text || ':reserve');
  END LOOP;
  out_command_id := v_command; out_outcome := 'applied'; out_rejection_code := NULL; out_replayed := false;
  RETURN NEXT; RETURN;
END
$fn$;

-- ---- reservation_dispatch -------------------------------------------------------------------------------------------------------
-- Records, once, the workflow reference of a reserved reservation (the marker D6 release, settle and hold require). The same reference
-- again is an applied no-op; a different one, or a reservation that is not reserved, is a persisted INVALID_TRANSITION.
CREATE FUNCTION vynvori_ledger.ledger_command_dispatch(p_user_id uuid, p_idempotency_key text, p_reservation_id uuid, p_workflow_ref text)
RETURNS TABLE(out_command_id uuid, out_outcome text, out_rejection_code text, out_replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_kind constant text := 'reservation_dispatch';
  v_hash text;
  v_prior record;
  v_command uuid := pg_catalog.gen_random_uuid();
  r record;
BEGIN
  IF p_user_id IS NULL OR p_reservation_id IS NULL OR p_workflow_ref IS NULL OR pg_catalog.length(p_workflow_ref) NOT BETWEEN 1 AND 256 OR p_workflow_ref !~ '^[A-Za-z0-9._:/-]+$' THEN
    RAISE EXCEPTION 'INVALID_INPUT' USING ERRCODE = 'VY004';
  END IF;
  v_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_object('command', v_kind, 'reservationId', p_reservation_id, 'workflowRef', p_workflow_ref)::text, 'UTF8')), 'hex');
  SELECT * INTO v_prior FROM vynvori_ledger.ledger_command_begin(p_user_id, v_kind, p_idempotency_key, v_hash);
  IF FOUND THEN
    out_command_id := v_prior.prior_command_id; out_outcome := v_prior.prior_outcome; out_rejection_code := v_prior.prior_rejection_code; out_replayed := true;
    RETURN NEXT; RETURN;
  END IF;
  SELECT cr.state, cr.workflow_ref INTO r FROM vynvori_ledger.credit_reservations cr WHERE cr.reservation_id = p_reservation_id AND cr.user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'VY001'; END IF;
  IF r.workflow_ref IS DISTINCT FROM p_workflow_ref AND (r.workflow_ref IS NOT NULL OR r.state <> 'reserved') THEN
    PERFORM vynvori_ledger.ledger_command_record(v_command, p_user_id, v_kind, p_idempotency_key, v_hash, 'rejected', 'INVALID_TRANSITION');
    out_command_id := v_command; out_outcome := 'rejected'; out_rejection_code := 'INVALID_TRANSITION'; out_replayed := false;
    RETURN NEXT; RETURN;
  END IF;
  PERFORM vynvori_ledger.ledger_command_record(v_command, p_user_id, v_kind, p_idempotency_key, v_hash, 'applied', NULL);
  IF r.workflow_ref IS NULL THEN
    UPDATE vynvori_ledger.credit_reservations cr SET workflow_ref = p_workflow_ref
      WHERE cr.reservation_id = p_reservation_id AND cr.user_id = p_user_id AND cr.workflow_ref IS NULL AND cr.state = 'reserved';
  END IF;
  out_command_id := v_command; out_outcome := 'applied'; out_rejection_code := NULL; out_replayed := false;
  RETURN NEXT; RETURN;
END
$fn$;

-- ---- reservation_release --------------------------------------------------------------------------------------------------------
-- Only Plane B verified_zero_charge_failure evidence whose operation id equals THIS reservation's own, and only for a dispatched,
-- reserved reservation. The full hold returns to available in one entry.
CREATE FUNCTION vynvori_ledger.ledger_command_release(p_user_id uuid, p_idempotency_key text, p_reservation_id uuid, p_operation_id text, p_evidence_kind text, p_evidence_ref text)
RETURNS TABLE(out_command_id uuid, out_outcome text, out_rejection_code text, out_replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_kind constant text := 'reservation_release';
  v_hash text;
  v_prior record;
  v_command uuid := pg_catalog.gen_random_uuid();
  r record;
  v_rejection text := NULL;
BEGIN
  IF p_user_id IS NULL OR p_reservation_id IS NULL THEN RAISE EXCEPTION 'INVALID_INPUT' USING ERRCODE = 'VY004'; END IF;
  IF p_operation_id IS NULL OR p_operation_id !~ '^[A-Za-z0-9._:-]{1,128}$' OR p_evidence_kind IS DISTINCT FROM 'verified_zero_charge_failure'
     OR p_evidence_ref IS NULL OR pg_catalog.length(p_evidence_ref) NOT BETWEEN 1 AND 512 THEN
    RAISE EXCEPTION 'EVIDENCE_INVALID' USING ERRCODE = 'VY005';
  END IF;
  v_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_object('command', v_kind, 'reservationId', p_reservation_id,
    'evidence', pg_catalog.jsonb_build_object('transition', 'release', 'operationId', p_operation_id, 'evidenceKind', p_evidence_kind, 'evidenceRef', p_evidence_ref))::text, 'UTF8')), 'hex');
  SELECT * INTO v_prior FROM vynvori_ledger.ledger_command_begin(p_user_id, v_kind, p_idempotency_key, v_hash);
  IF FOUND THEN
    out_command_id := v_prior.prior_command_id; out_outcome := v_prior.prior_outcome; out_rejection_code := v_prior.prior_rejection_code; out_replayed := true;
    RETURN NEXT; RETURN;
  END IF;
  SELECT cr.operation_id, cr.state, cr.workflow_ref, cr.hold_units INTO r FROM vynvori_ledger.credit_reservations cr
    WHERE cr.reservation_id = p_reservation_id AND cr.user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'VY001'; END IF;
  IF p_operation_id IS DISTINCT FROM r.operation_id THEN v_rejection := 'EVIDENCE_INVALID';
  ELSIF r.state <> 'reserved' OR r.workflow_ref IS NULL THEN v_rejection := 'INVALID_TRANSITION';
  END IF;
  IF v_rejection IS NOT NULL THEN
    PERFORM vynvori_ledger.ledger_command_record(v_command, p_user_id, v_kind, p_idempotency_key, v_hash, 'rejected', v_rejection);
    out_command_id := v_command; out_outcome := 'rejected'; out_rejection_code := v_rejection; out_replayed := false;
    RETURN NEXT; RETURN;
  END IF;
  PERFORM vynvori_ledger.ledger_command_record(v_command, p_user_id, v_kind, p_idempotency_key, v_hash, 'applied', NULL);
  INSERT INTO vynvori_ledger.ledger_entries(entry_id, user_id, command_id, entry_kind, delta_available, delta_reserved, delta_held, delta_consumed, delta_external,
      reservation_id, evidence_kind, evidence_ref, cause_kind, cause_ref)
    VALUES(pg_catalog.gen_random_uuid(), p_user_id, v_command, 'release', r.hold_units, -r.hold_units, 0, 0, 0,
      p_reservation_id, 'verified_zero_charge_failure', p_evidence_ref, 'reservation', p_reservation_id::text || ':release');
  out_command_id := v_command; out_outcome := 'applied'; out_rejection_code := NULL; out_replayed := false;
  RETURN NEXT; RETURN;
END
$fn$;

-- ---- reservation_settle ---------------------------------------------------------------------------------------------------------
-- Only persisted_delivered evidence with a verified manifest hash and verified owner and rights, for THIS reservation's operation, on a
-- reserved reservation that is dispatched. One entry consumes exactly the frozen charge_units and returns hold_units - charge_units to
-- available; the amount is never taken from the caller. A reservation that is not yet dispatched raises (nothing is recorded), so the
-- same key succeeds once the dispatch marker commits.
CREATE FUNCTION vynvori_ledger.ledger_command_settle(p_user_id uuid, p_idempotency_key text, p_reservation_id uuid, p_operation_id text, p_evidence_kind text, p_evidence_ref text,
  p_has_verified_manifest_hash boolean, p_owner_and_rights_verified boolean)
RETURNS TABLE(out_command_id uuid, out_outcome text, out_rejection_code text, out_replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_kind constant text := 'reservation_settle';
  v_hash text;
  v_prior record;
  v_command uuid := pg_catalog.gen_random_uuid();
  r record;
  v_rejection text := NULL;
BEGIN
  IF p_user_id IS NULL OR p_reservation_id IS NULL THEN RAISE EXCEPTION 'INVALID_INPUT' USING ERRCODE = 'VY004'; END IF;
  IF p_operation_id IS NULL OR p_operation_id !~ '^[A-Za-z0-9._:-]{1,128}$' OR p_evidence_kind IS DISTINCT FROM 'persisted_delivered'
     OR p_has_verified_manifest_hash IS DISTINCT FROM true OR p_owner_and_rights_verified IS DISTINCT FROM true
     OR p_evidence_ref IS NULL OR pg_catalog.length(p_evidence_ref) NOT BETWEEN 1 AND 512 THEN
    RAISE EXCEPTION 'EVIDENCE_INVALID' USING ERRCODE = 'VY005';
  END IF;
  v_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_object('command', v_kind, 'reservationId', p_reservation_id,
    'evidence', pg_catalog.jsonb_build_object('transition', 'settle', 'operationId', p_operation_id, 'evidenceKind', p_evidence_kind, 'evidenceRef', p_evidence_ref,
      'hasVerifiedManifestHash', p_has_verified_manifest_hash, 'ownerAndRightsVerified', p_owner_and_rights_verified))::text, 'UTF8')), 'hex');
  SELECT * INTO v_prior FROM vynvori_ledger.ledger_command_begin(p_user_id, v_kind, p_idempotency_key, v_hash);
  IF FOUND THEN
    out_command_id := v_prior.prior_command_id; out_outcome := v_prior.prior_outcome; out_rejection_code := v_prior.prior_rejection_code; out_replayed := true;
    RETURN NEXT; RETURN;
  END IF;
  SELECT cr.operation_id, cr.state, cr.workflow_ref, cr.hold_units, cr.charge_units INTO r FROM vynvori_ledger.credit_reservations cr
    WHERE cr.reservation_id = p_reservation_id AND cr.user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'VY001'; END IF;
  IF p_operation_id IS DISTINCT FROM r.operation_id THEN v_rejection := 'EVIDENCE_INVALID';
  ELSIF r.state <> 'reserved' THEN v_rejection := 'INVALID_TRANSITION';
  END IF;
  IF v_rejection IS NOT NULL THEN
    PERFORM vynvori_ledger.ledger_command_record(v_command, p_user_id, v_kind, p_idempotency_key, v_hash, 'rejected', v_rejection);
    out_command_id := v_command; out_outcome := 'rejected'; out_rejection_code := v_rejection; out_replayed := false;
    RETURN NEXT; RETURN;
  END IF;
  IF r.workflow_ref IS NULL THEN RAISE EXCEPTION 'INVALID_TRANSITION' USING ERRCODE = 'VY003'; END IF; -- not dispatched YET: nothing is recorded
  PERFORM vynvori_ledger.ledger_command_record(v_command, p_user_id, v_kind, p_idempotency_key, v_hash, 'applied', NULL);
  INSERT INTO vynvori_ledger.ledger_entries(entry_id, user_id, command_id, entry_kind, delta_available, delta_reserved, delta_held, delta_consumed, delta_external,
      reservation_id, evidence_kind, evidence_ref, cause_kind, cause_ref)
    VALUES(pg_catalog.gen_random_uuid(), p_user_id, v_command, 'settle', r.hold_units - r.charge_units, -r.hold_units, 0, r.charge_units, 0,
      p_reservation_id, 'persisted_delivered', p_evidence_ref, 'reservation', p_reservation_id::text || ':settle');
  out_command_id := v_command; out_outcome := 'applied'; out_rejection_code := NULL; out_replayed := false;
  RETURN NEXT; RETURN;
END
$fn$;

-- ---- reservation_hold -----------------------------------------------------------------------------------------------------------
-- An unknown provider outcome (outcome_unknown) or an artifact whose persistence is unconfirmed (persistence_failed_under_review) moves
-- the FULL hold of exactly this reservation from reserved to held_for_review. The hold reason must agree with the evidence kind (the
-- contract refinement). Nothing here, or anywhere in W1, leaves reconciliation_hold.
CREATE FUNCTION vynvori_ledger.ledger_command_hold(p_user_id uuid, p_idempotency_key text, p_reservation_id uuid, p_operation_id text, p_evidence_kind text, p_evidence_ref text, p_hold_reason text)
RETURNS TABLE(out_command_id uuid, out_outcome text, out_rejection_code text, out_replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_kind constant text := 'reservation_hold';
  v_hash text;
  v_prior record;
  v_command uuid := pg_catalog.gen_random_uuid();
  r record;
  v_rejection text := NULL;
BEGIN
  IF p_user_id IS NULL OR p_reservation_id IS NULL THEN RAISE EXCEPTION 'INVALID_INPUT' USING ERRCODE = 'VY004'; END IF;
  IF p_operation_id IS NULL OR p_operation_id !~ '^[A-Za-z0-9._:-]{1,128}$' OR p_evidence_kind IS NULL OR p_evidence_kind NOT IN ('outcome_unknown', 'persistence_failed_under_review')
     OR p_hold_reason IS NULL OR p_hold_reason NOT IN ('outcome_unknown', 'persistence_unconfirmed') OR (p_evidence_kind = 'outcome_unknown') IS DISTINCT FROM (p_hold_reason = 'outcome_unknown')
     OR p_evidence_ref IS NULL OR pg_catalog.length(p_evidence_ref) NOT BETWEEN 1 AND 512 THEN
    RAISE EXCEPTION 'EVIDENCE_INVALID' USING ERRCODE = 'VY005';
  END IF;
  v_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_object('command', v_kind, 'reservationId', p_reservation_id,
    'evidence', pg_catalog.jsonb_build_object('transition', 'hold', 'operationId', p_operation_id, 'evidenceKind', p_evidence_kind, 'evidenceRef', p_evidence_ref, 'reason', p_hold_reason))::text, 'UTF8')), 'hex');
  SELECT * INTO v_prior FROM vynvori_ledger.ledger_command_begin(p_user_id, v_kind, p_idempotency_key, v_hash);
  IF FOUND THEN
    out_command_id := v_prior.prior_command_id; out_outcome := v_prior.prior_outcome; out_rejection_code := v_prior.prior_rejection_code; out_replayed := true;
    RETURN NEXT; RETURN;
  END IF;
  SELECT cr.operation_id, cr.state, cr.workflow_ref, cr.hold_units INTO r FROM vynvori_ledger.credit_reservations cr
    WHERE cr.reservation_id = p_reservation_id AND cr.user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'VY001'; END IF;
  IF p_operation_id IS DISTINCT FROM r.operation_id THEN v_rejection := 'EVIDENCE_INVALID';
  ELSIF r.state <> 'reserved' THEN v_rejection := 'INVALID_TRANSITION';
  END IF;
  IF v_rejection IS NOT NULL THEN
    PERFORM vynvori_ledger.ledger_command_record(v_command, p_user_id, v_kind, p_idempotency_key, v_hash, 'rejected', v_rejection);
    out_command_id := v_command; out_outcome := 'rejected'; out_rejection_code := v_rejection; out_replayed := false;
    RETURN NEXT; RETURN;
  END IF;
  IF r.workflow_ref IS NULL THEN RAISE EXCEPTION 'INVALID_TRANSITION' USING ERRCODE = 'VY003'; END IF; -- not dispatched YET: nothing is recorded
  PERFORM vynvori_ledger.ledger_command_record(v_command, p_user_id, v_kind, p_idempotency_key, v_hash, 'applied', NULL);
  INSERT INTO vynvori_ledger.ledger_entries(entry_id, user_id, command_id, entry_kind, delta_available, delta_reserved, delta_held, delta_consumed, delta_external,
      reservation_id, evidence_kind, evidence_ref, cause_kind, cause_ref)
    VALUES(pg_catalog.gen_random_uuid(), p_user_id, v_command, 'hold', 0, -r.hold_units, r.hold_units, 0, 0,
      p_reservation_id, p_evidence_kind, p_evidence_ref, 'reservation', p_reservation_id::text || ':hold');
  out_command_id := v_command; out_outcome := 'applied'; out_rejection_code := NULL; out_replayed := false;
  RETURN NEXT; RETURN;
END
$fn$;

-- ---- guard 1: the five command kinds are recorded only by their own command function -------------------------------------------
-- Other kinds (grant_credits, quote and promo and package commands) are unrestricted here: S11 and S12 move the remaining paths. The
-- owner is looked up by name on every insert and a missing function fails CLOSED (owner IS NULL rejects).
CREATE FUNCTION vynvori_ledger.ledger_commands_definer_kinds_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  owner_name name;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_ledger.ledger_commands'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.command_kind NOT IN ('reservation_authorize', 'reservation_dispatch', 'reservation_release', 'reservation_settle', 'reservation_hold') THEN RETURN NEW; END IF;
  SELECT pg_catalog.pg_get_userbyid(p.proowner) INTO owner_name FROM pg_catalog.pg_proc p WHERE p.oid = CASE NEW.command_kind
    WHEN 'reservation_authorize' THEN pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_authorize(uuid,text,text,boolean,text,uuid,timestamp with time zone,text)')
    WHEN 'reservation_dispatch' THEN pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_dispatch(uuid,text,uuid,text)')
    WHEN 'reservation_release' THEN pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_release(uuid,text,uuid,text,text,text)')
    WHEN 'reservation_settle' THEN pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_settle(uuid,text,uuid,text,text,text,boolean,boolean)')
    ELSE pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_hold(uuid,text,uuid,text,text,text,text)') END;
  IF owner_name IS NULL OR current_user IS DISTINCT FROM owner_name THEN
    RAISE EXCEPTION 'a % command is recorded only by its definer command function', NEW.command_kind USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER ledger_commands_definer_kinds_guard BEFORE INSERT ON vynvori_ledger.ledger_commands FOR EACH ROW EXECUTE FUNCTION vynvori_ledger.ledger_commands_definer_kinds_guard();

-- ---- guard 2: the dispatch marker is written only by ledger_command_dispatch() ----------------------------------------------------
-- A separate trigger (0005's update guard is untouched): 0005/0006 let ANY role set workflow_ref once NULL -> value on a reserved
-- reservation, and no command row hangs off that write, so guard 1 cannot cover it.
CREATE FUNCTION vynvori_ledger.credit_reservations_workflow_ref_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  owner_name name;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_ledger.credit_reservations'::pg_catalog.regclass OR TG_OP <> 'UPDATE' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.workflow_ref IS NOT DISTINCT FROM OLD.workflow_ref THEN RETURN NEW; END IF;
  SELECT pg_catalog.pg_get_userbyid(p.proowner) INTO owner_name FROM pg_catalog.pg_proc p
    WHERE p.oid = pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_dispatch(uuid,text,uuid,text)');
  IF owner_name IS NULL OR current_user IS DISTINCT FROM owner_name THEN
    RAISE EXCEPTION 'the dispatch marker is written only by its definer command function' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER credit_reservations_workflow_ref_guard BEFORE UPDATE ON vynvori_ledger.credit_reservations FOR EACH ROW EXECUTE FUNCTION vynvori_ledger.credit_reservations_workflow_ref_guard();

REVOKE ALL ON FUNCTION vynvori_ledger.ledger_command_begin(uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_ledger.ledger_command_record(uuid, uuid, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_ledger.ledger_command_authorize(uuid, text, text, boolean, text, uuid, timestamptz, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_ledger.ledger_command_dispatch(uuid, text, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_ledger.ledger_command_release(uuid, text, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_ledger.ledger_command_settle(uuid, text, uuid, text, text, text, boolean, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_ledger.ledger_command_hold(uuid, text, uuid, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_ledger.ledger_commands_definer_kinds_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_ledger.credit_reservations_workflow_ref_guard() FROM PUBLIC;
