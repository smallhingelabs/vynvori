-- 0011_definer_promo_commands (ADR-0021, M7 S13 "definer-only promo command path"). The two promo commands (promo_claim, promo_outcome) move
-- behind SECURITY DEFINER command functions, and the database itself refuses to record a promo command row, a promo claim row or a promo
-- claim event from any role that is not the OWNER of the matching command function.
-- Additive: creates five functions (two SECURITY DEFINER commands, three invoker-rights trigger functions) and three triggers in
-- vynvori_ledger. It alters no table, no column and no existing function, constraint or trigger, inserts no row, and references nothing in
-- Medusa. No GRANT; the only REVOKE is function-level FROM PUBLIC; no role, no owner change. It reuses the two invoker helpers of 0008
-- (ledger_command_begin, ledger_command_record) and adds none. Its rollback drops exactly these objects, changes no row and is NOT refused
-- by existing promo data (like 0010's: the rows stay valid under the 0004 and 0010 checks, so nothing is emptied or restored from backup).
--
-- Why (ADR-0021 S12 addendum limit 1 and S11 limits 3 and 7): after 0010 a promo event had to cite an applied command of the right KIND,
-- but 'promo_claim' and 'promo_outcome' were not definer-only kinds, so the runtime role (INSERT on ledger_commands, promo_claims and
-- promo_claim_events) could still write a command row of either kind for ANY user_id and then a consistent promo trail on top of it, the
-- reconciled_* evidence kinds included, and could burn another user's one promo. After this migration the only statement that can record a
-- promo command, a promo claim or a promo event is the matching command function, because:
--   1. ledger_commands_promo_kinds_guard (BEFORE INSERT) rejects a command row of kind promo_claim or promo_outcome unless current_user is
--      the OWNER OF THE MATCHING COMMAND FUNCTION, compared by name with pg_get_userbyid (never a regrole cast), failing CLOSED if that
--      function is missing. 0004 and 0010 already require every promo event to hang off an applied command of the matching kind of the
--      same user, so event writes are closed transitively;
--   2. promo_claims_definer_guard (BEFORE INSERT on promo_claims) and promo_claim_events_definer_guard (BEFORE INSERT on promo_claim_events)
--      repeat the owner test on the two promo tables themselves. They are defence in depth for the claim row, which has no command row of
--      its own to hang off (a raw eligible claim row would burn the identity's one promo: the UNIQUE (issuer, subject) index would then
--      refuse the real claim) and for a mis-granted INSERT;
--   3. the S9 grants proposal (revised in the same PR) then removes the runtime role's INSERT on both promo tables and its column UPDATE on
--      promo_claims, and gives EXECUTE on each command function to exactly one caller role.
-- The guards are not a substitute for the dedicated owner: the owner of a command function is the only role they admit, so the S9 rollout
-- re-owns both functions to the two NOLOGIN definer roles that S11 introduced (founder-executed, never in a migration): the customer
-- definer owns ledger_command_promo_claim (the customer path claims, as it authorizes), the system definer owns ledger_command_promo_outcome
-- (the delivery and reconciliation side records outcomes, as it settles and holds).
--
-- What the functions DO and DO NOT prove (ADR-0021 S13 addendum): inside the transaction each function takes the wallet row FOR UPDATE first
-- (through ledger_command_begin; lock order wallet -> claim, as everywhere), replays or conflicts on (scope, idempotency key) exactly like
-- runLedgerCommand did, reads the identity, the claim and its state itself, applies the PLANE_C_PROMO_GRAPH edge and the 0004 evidence
-- matrix, binds the operation id of the evidence to the claim's, and records a terminal business rejection under the key. They do NOT prove
-- the caller's assertions: whether a preview was really delivered or really failed uncharged stays caller-asserted evidence until M6b/M8a,
-- and p_user_id of the claim command is caller-chosen (a caller that can execute it can spend ANOTHER user's one promo claim, but no
-- credit: a promo is an entitlement, never a wallet debit, and it can no longer forge an outcome). The point of this step is who can say
-- it, not what is said.
--
-- SEAM for M6b/M8a: the two reconciled_* evidence kinds (claim_unknown -> consumed / verified_uncharged_failure) are accepted by
-- ledger_command_promo_outcome from the SAME system-path caller as the first-hand kinds. They are the one place where a reconciliation
-- actor or record must be bound, and that binding is deliberately NOT built here (registry "S4 promo follow-ups" (a), second half). The
-- function marks the exact branch (search for "SEAM"); the later step adds the actor or record check there, or moves that branch into a
-- function with its own owner, without touching the claim command, the guards or the library signature of the first-hand outcomes.
--
-- Failure model (as 0008): a business rejection that the ledger persists under a key (PROMO_ALREADY_USED, INVALID_TRANSITION,
-- EVIDENCE_INVALID) is RETURNED (out_outcome = 'rejected'), so its command row commits with the caller's transaction. Everything else is a
-- RAISE with a stable SQLSTATE and a fixed message that never contains caller text: VY001 NOT_FOUND (an absent or foreign claim, a guest
-- with no profile), VY002 IDEMPOTENCY_CONFLICT, VY004 INVALID_INPUT, VY006 DUPLICATE_CAUSE (the operation id is already bound to another
-- claim: a server bug or a replayed operation, never a customer-visible state, nothing is recorded). A raise leaves nothing behind.
-- request_sha256 is computed here from the function's own arguments, never accepted from the caller.
--
-- Every function pins search_path = pg_catalog, pg_temp, schema-qualifies every object, uses no dynamic SQL, and verifies what fired it
-- when it is a trigger function.

-- ---- promo_claim ---------------------------------------------------------------------------------------------------------------
-- Claims the identity's one promo preview. The first claim of an identity inserts the claim (born 'eligible') and its eligible ->
-- claim_reserved event; any other key once the identity has a claim, in ANY state, is the persisted rejection PROMO_ALREADY_USED (a promo is
-- never re-offered, founder ruling Q2). The caller must already have created the (empty) wallet row: the command locks it first.
CREATE FUNCTION vynvori_ledger.ledger_command_promo_claim(p_user_id uuid, p_idempotency_key text, p_operation_id text)
RETURNS TABLE(out_command_id uuid, out_outcome text, out_rejection_code text, out_replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_kind constant text := 'promo_claim';
  v_hash text;
  v_prior record;
  v_command uuid := pg_catalog.gen_random_uuid();
  v_identity record;
  v_claim uuid := pg_catalog.gen_random_uuid();
  v_constraint text;
BEGIN
  IF p_user_id IS NULL OR p_operation_id IS NULL OR p_operation_id !~ '^[A-Za-z0-9._:-]{1,128}$' THEN
    RAISE EXCEPTION 'INVALID_INPUT' USING ERRCODE = 'VY004';
  END IF;
  v_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_object('command', v_kind, 'operationId', p_operation_id)::text, 'UTF8')), 'hex');
  SELECT * INTO v_prior FROM vynvori_ledger.ledger_command_begin(p_user_id, v_kind, p_idempotency_key, v_hash);
  IF FOUND THEN
    out_command_id := v_prior.prior_command_id; out_outcome := v_prior.prior_outcome; out_rejection_code := v_prior.prior_rejection_code; out_replayed := true;
    RETURN NEXT; RETURN;
  END IF;

  SELECT p.issuer, p.subject INTO v_identity FROM vynvori_identity.profiles p WHERE p.id = p_user_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'VY001'; END IF;

  -- The wallet lock is held, so no second claim of this user can slip in between this read and the insert below. One profile owns one
  -- (issuer, subject), so the user check and the identity check name the same row; both are stated, like the 0004 unique indexes do.
  IF EXISTS (SELECT 1 FROM vynvori_ledger.promo_claims c WHERE c.user_id = p_user_id OR (c.issuer = v_identity.issuer AND c.subject = v_identity.subject)) THEN
    PERFORM vynvori_ledger.ledger_command_record(v_command, p_user_id, v_kind, p_idempotency_key, v_hash, 'rejected', 'PROMO_ALREADY_USED');
    out_command_id := v_command; out_outcome := 'rejected'; out_rejection_code := 'PROMO_ALREADY_USED'; out_replayed := false;
    RETURN NEXT; RETURN;
  END IF;

  PERFORM vynvori_ledger.ledger_command_record(v_command, p_user_id, v_kind, p_idempotency_key, v_hash, 'applied', NULL);
  BEGIN
    INSERT INTO vynvori_ledger.promo_claims(claim_id, user_id, issuer, subject, operation_id, state, event_seq)
      VALUES(v_claim, p_user_id, v_identity.issuer, v_identity.subject, p_operation_id, 'eligible', 0);
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint = 'promo_claims_operation_unique' THEN RAISE EXCEPTION 'DUPLICATE_CAUSE' USING ERRCODE = 'VY006'; END IF;
    RAISE;
  END;
  INSERT INTO vynvori_ledger.promo_claim_events(event_id, claim_id, user_id, operation_id, seq, from_state, to_state, evidence_kind, evidence_ref, command_id)
    VALUES(pg_catalog.gen_random_uuid(), v_claim, p_user_id, p_operation_id, 1, 'eligible', 'claim_reserved', 'claim_requested', 'claim:' || p_operation_id, v_command);
  out_command_id := v_command; out_outcome := 'applied'; out_rejection_code := NULL; out_replayed := false;
  RETURN NEXT; RETURN;
END
$fn$;

-- ---- promo_outcome -------------------------------------------------------------------------------------------------------------
-- Records the outcome of the promo preview operation: consumed, verified_uncharged_failure or claim_unknown. Evidence-gated like D6: the
-- operation id must be the claim's own, the evidence kind must be the one the 0004 matrix allows for that edge, and a delivery needs a
-- verified manifest hash and verified owner and rights. An illegal edge (including any move out of a terminal state) is a persisted
-- INVALID_TRANSITION; wrong evidence is a persisted EVIDENCE_INVALID; an absent or foreign claim is NOT_FOUND and is never persisted.
CREATE FUNCTION vynvori_ledger.ledger_command_promo_outcome(p_user_id uuid, p_idempotency_key text, p_claim_id uuid, p_outcome text, p_operation_id text,
  p_evidence_kind text, p_evidence_ref text, p_has_verified_manifest_hash boolean, p_owner_and_rights_verified boolean)
RETURNS TABLE(out_command_id uuid, out_outcome text, out_rejection_code text, out_replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_kind constant text := 'promo_outcome';
  v_hash text;
  v_prior record;
  v_command uuid := pg_catalog.gen_random_uuid();
  c record;
  v_rejection text := NULL;
  v_evidence_ok boolean;
BEGIN
  IF p_user_id IS NULL OR p_claim_id IS NULL OR p_has_verified_manifest_hash IS NULL OR p_owner_and_rights_verified IS NULL
     OR p_outcome IS NULL OR p_outcome NOT IN ('consumed', 'verified_uncharged_failure', 'claim_unknown')
     OR p_operation_id IS NULL OR p_operation_id !~ '^[A-Za-z0-9._:-]{1,128}$'
     OR p_evidence_kind IS NULL OR p_evidence_kind NOT IN ('persisted_delivered', 'verified_zero_charge_failure', 'outcome_unknown', 'persistence_failed_under_review', 'reconciled_delivered', 'reconciled_uncharged_failure')
     OR p_evidence_ref IS NULL OR p_evidence_ref !~ '^[A-Za-z0-9._:-]{1,255}$' THEN
    RAISE EXCEPTION 'INVALID_INPUT' USING ERRCODE = 'VY004';
  END IF;
  v_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_object('command', v_kind, 'claimId', p_claim_id, 'outcome', p_outcome,
    'evidence', pg_catalog.jsonb_build_object('operationId', p_operation_id, 'evidenceRef', p_evidence_ref, 'evidenceKind', p_evidence_kind,
      'hasVerifiedManifestHash', p_has_verified_manifest_hash, 'ownerAndRightsVerified', p_owner_and_rights_verified))::text, 'UTF8')), 'hex');
  SELECT * INTO v_prior FROM vynvori_ledger.ledger_command_begin(p_user_id, v_kind, p_idempotency_key, v_hash);
  IF FOUND THEN
    out_command_id := v_prior.prior_command_id; out_outcome := v_prior.prior_outcome; out_rejection_code := v_prior.prior_rejection_code; out_replayed := true;
    RETURN NEXT; RETURN;
  END IF;

  SELECT pc.claim_id, pc.operation_id, pc.state, pc.event_seq INTO c FROM vynvori_ledger.promo_claims pc WHERE pc.claim_id = p_claim_id AND pc.user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'VY001'; END IF; -- absent and foreign are the same answer, and are never persisted

  IF NOT vynvori_ledger.promo_claim_edge_allowed(c.state, p_outcome) THEN
    v_rejection := 'INVALID_TRANSITION';
  ELSE
    IF c.state = 'claim_reserved' THEN
      -- first-hand evidence: the delivery or provider side saw the outcome itself
      v_evidence_ok := (p_outcome = 'consumed' AND p_evidence_kind = 'persisted_delivered')
        OR (p_outcome = 'verified_uncharged_failure' AND p_evidence_kind = 'verified_zero_charge_failure')
        OR (p_outcome = 'claim_unknown' AND p_evidence_kind IN ('outcome_unknown', 'persistence_failed_under_review'));
    ELSE
      -- SEAM (M6b/M8a, registry "S4 promo follow-ups" (a), second half): claim_unknown is resolved only by the two reconciled_* kinds, and
      -- this is the ONE branch that accepts them. They are caller-asserted here, from the same system-path role as the first-hand kinds. The
      -- later step binds a reconciliation actor or record at this point (or gives this branch its own function and owner).
      v_evidence_ok := (p_outcome = 'consumed' AND p_evidence_kind = 'reconciled_delivered')
        OR (p_outcome = 'verified_uncharged_failure' AND p_evidence_kind = 'reconciled_uncharged_failure');
    END IF;
    IF p_operation_id IS DISTINCT FROM c.operation_id OR NOT v_evidence_ok THEN v_rejection := 'EVIDENCE_INVALID';
    ELSIF p_outcome = 'consumed' AND NOT (p_has_verified_manifest_hash AND p_owner_and_rights_verified) THEN v_rejection := 'EVIDENCE_INVALID';
    END IF;
  END IF;
  IF v_rejection IS NOT NULL THEN
    PERFORM vynvori_ledger.ledger_command_record(v_command, p_user_id, v_kind, p_idempotency_key, v_hash, 'rejected', v_rejection);
    out_command_id := v_command; out_outcome := 'rejected'; out_rejection_code := v_rejection; out_replayed := false;
    RETURN NEXT; RETURN;
  END IF;

  PERFORM vynvori_ledger.ledger_command_record(v_command, p_user_id, v_kind, p_idempotency_key, v_hash, 'applied', NULL);
  INSERT INTO vynvori_ledger.promo_claim_events(event_id, claim_id, user_id, operation_id, seq, from_state, to_state, evidence_kind, evidence_ref, command_id)
    VALUES(pg_catalog.gen_random_uuid(), p_claim_id, p_user_id, c.operation_id, c.event_seq + 1, c.state, p_outcome, p_evidence_kind, p_evidence_ref, v_command);
  out_command_id := v_command; out_outcome := 'applied'; out_rejection_code := NULL; out_replayed := false;
  RETURN NEXT; RETURN;
END
$fn$;

-- ---- guard 1: the two promo command kinds are recorded only by their own command function -------------------------------------------
-- Other kinds are unrestricted here (quote and S7 kinds stay on the runtime role until a later step moves them). The owner is looked up by
-- name on every insert and a missing function fails CLOSED (owner IS NULL rejects).
CREATE FUNCTION vynvori_ledger.ledger_commands_promo_kinds_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  owner_name name;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_ledger.ledger_commands'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.command_kind NOT IN ('promo_claim', 'promo_outcome') THEN RETURN NEW; END IF;
  SELECT pg_catalog.pg_get_userbyid(p.proowner) INTO owner_name FROM pg_catalog.pg_proc p WHERE p.oid = CASE NEW.command_kind
    WHEN 'promo_claim' THEN pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_promo_claim(uuid,text,text)')
    ELSE pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_promo_outcome(uuid,text,uuid,text,text,text,text,boolean,boolean)') END;
  IF owner_name IS NULL OR current_user IS DISTINCT FROM owner_name THEN
    RAISE EXCEPTION 'a % command is recorded only by its definer command function', NEW.command_kind USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER ledger_commands_promo_kinds_guard BEFORE INSERT ON vynvori_ledger.ledger_commands FOR EACH ROW EXECUTE FUNCTION vynvori_ledger.ledger_commands_promo_kinds_guard();

-- ---- guard 2: a promo claim row is inserted only by ledger_command_promo_claim() ------------------------------------------------------
CREATE FUNCTION vynvori_ledger.promo_claims_definer_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  owner_name name;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_ledger.promo_claims'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT pg_catalog.pg_get_userbyid(p.proowner) INTO owner_name FROM pg_catalog.pg_proc p
    WHERE p.oid = pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_promo_claim(uuid,text,text)');
  IF owner_name IS NULL OR current_user IS DISTINCT FROM owner_name THEN
    RAISE EXCEPTION 'a promo claim is created only by its definer command function' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER promo_claims_definer_guard BEFORE INSERT ON vynvori_ledger.promo_claims FOR EACH ROW EXECUTE FUNCTION vynvori_ledger.promo_claims_definer_guard();

-- ---- guard 3: a promo claim event is inserted only by the command function of its kind --------------------------------------------------
-- seq 1 is the claim itself (promo_claim), every later event an outcome (promo_outcome): the same split as 0010. Trigger order (name order)
-- runs the 0004 trail check and the 0010 kind bind first, so this guard only sees an event that already continues its claim's trail and
-- cites an applied command of the right kind.
CREATE FUNCTION vynvori_ledger.promo_claim_events_definer_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  owner_name name;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_ledger.promo_claim_events'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT pg_catalog.pg_get_userbyid(p.proowner) INTO owner_name FROM pg_catalog.pg_proc p WHERE p.oid = CASE WHEN NEW.seq = 1
    THEN pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_promo_claim(uuid,text,text)')
    ELSE pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_promo_outcome(uuid,text,uuid,text,text,text,text,boolean,boolean)') END;
  IF owner_name IS NULL OR current_user IS DISTINCT FROM owner_name THEN
    RAISE EXCEPTION 'a promo claim event is recorded only by the definer command function of its kind' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER promo_claim_events_definer_guard BEFORE INSERT ON vynvori_ledger.promo_claim_events FOR EACH ROW EXECUTE FUNCTION vynvori_ledger.promo_claim_events_definer_guard();

REVOKE ALL ON FUNCTION vynvori_ledger.ledger_command_promo_claim(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_ledger.ledger_command_promo_outcome(uuid, text, uuid, text, text, text, text, boolean, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_ledger.ledger_commands_promo_kinds_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_ledger.promo_claims_definer_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_ledger.promo_claim_events_definer_guard() FROM PUBLIC;
