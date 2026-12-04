-- 0009_close_delivery_evidence (ADR-0021, M7 S11). The append-only evidence record for `explicit_close_request` and for delivery counts
-- (founder hard gate, 2026-11-28, registry "Evidence record for closure and delivery").
-- Additive: creates one insert-only table, two SECURITY DEFINER functions, three trigger functions and their triggers, and ONE
-- nullable column with its foreign key, unique constraint and (NOT VALID) check on ledger_package_events. It alters no existing
-- function, trigger, role or owner, inserts no row, and references nothing in Medusa. No GRANT; the only REVOKE is function-level FROM
-- PUBLIC. Its rollback drops exactly these objects and refuses while any evidence row, or any package event that cites one, exists
-- (history is restored from backup, never deleted).
--
-- Why: until now `bundle_record_delivery` took the durable-artifact COUNT and `bundle_begin_closure` took the customer's "explicit close
-- request" as arguments of a caller that runs with the runtime role's raw INSERT on ledger_package_events and ledger_commands. A forged
-- count could complete a bundle (open it for refinements), and a forged request could forfeit a customer's two unused refinement slots.
-- After this migration neither fact is an argument any more; each is a ROW in ledger_evidence_records that only a definer command can
-- write, and the package events are checked against those rows by the database itself:
--   1. ledger_evidence_records is insert-only (update, delete and truncate are rejected by triggers for every role, the owner included;
--      the owner can still DISABLE or drop a trigger, which the S8 invariant checker reports, so this is tamper-EVIDENT, not tamper-proof) and holds
--      the actor, the time and the source event id:
--        kind explicit_close_request: actor_kind customer, the customer's verified actor_issuer + actor_subject (bound to user_id through
--                                    vynvori_identity.profiles, never by email), the source event id of the request. Written by
--                                    ledger_command_record_close_request(), the customer-path definer command.
--        kind delivery_event:         actor_kind system, the named actor_component, the source event id of the system delivery event and
--                                    the opaque artifact_ref it delivered. Written by ledger_command_record_delivery(), the system-path
--                                    definer command. One artifact counts once per package; one source event counts once, ever.
--      recorded_at is the database clock at the transaction, never a caller value.
--   2. ledger_evidence_records_guard (BEFORE INSERT) rejects a row unless current_user OWNS the matching command function (compared by
--      name with pg_get_userbyid, never a regrole cast; a missing function fails CLOSED), the row hangs off an applied command of the
--      matching kind of the same user, the package is in the state that kind needs, the actor is the verified owner of user_id
--      (close request), and a package never gets a fourth delivery event.
--   3. ledger_commands_evidence_kinds_guard (BEFORE INSERT on ledger_commands) admits a command row of kind bundle_close_request or
--      bundle_delivery_event only from the owner of the matching function (same mechanism and same S10 trust boundary as 0008).
--   4. ledger_package_events_evidence_bind (BEFORE INSERT on ledger_package_events) binds the S7 events to the evidence: a
--      partial / delivered_3_of_3 event's artifact_count MUST equal the number of recorded delivery events of the package and its
--      evidence_ref must be the derived `delivery-events:<count>`; a closure_pending event with begin_reason explicit_close_request MUST
--      cite (close_request_evidence_id) an explicit_close_request evidence row of the same user and package, and each request starts at
--      most one closure; a closed event with closure_cause explicit_close needs the package's closure to have begun that way. Because
--      the evidence table is insert-only, the count can only grow and a request can never be edited.
--
-- What this proves and does not (ADR-0021 S11 addendum): the ledger now records WHO said it (a verified customer identity, or a named
-- system component), WHEN (database clock) and WHICH source event, in rows nobody can change; a delivery count is the number of
-- distinct recorded delivery events, never an integer a caller asserts; and the raw-SQL runtime path can no longer write either fact.
-- It does not prove that the delivery system's event is true (M6b/M8a own the delivery side) or that the customer's click happened (the
-- application session owns it): the source event id and the actor are the audit hooks for those later gates. Replaying one source event
-- under any key is an applied replay, never a second count.
--
-- Failure model (as 0008): a terminal business rejection that the ledger persists under a key is RETURNED (out_outcome = 'rejected');
-- everything else is a RAISE with a fixed message and a stable SQLSTATE (VY001 NOT_FOUND, VY002 IDEMPOTENCY_CONFLICT, VY004 INVALID_INPUT,
-- VY005 EVIDENCE_INVALID) that never contains caller text. request_sha256 is computed here from the function's own arguments.
--
-- Every function pins search_path = pg_catalog, pg_temp, schema-qualifies every object, uses no dynamic SQL, and verifies what fired
-- it when it is a trigger function.

-- ---- the append-only evidence table ----------------------------------------------------------------------------------------------
CREATE TABLE vynvori_ledger.ledger_evidence_records(
  evidence_id uuid PRIMARY KEY,
  evidence_kind text NOT NULL CONSTRAINT ledger_evidence_records_kind CHECK (evidence_kind IN ('explicit_close_request', 'delivery_event')),
  user_id uuid NOT NULL,
  package_id uuid NOT NULL,
  command_id uuid NOT NULL,
  actor_kind text NOT NULL CONSTRAINT ledger_evidence_records_actor_kind CHECK (actor_kind IN ('customer', 'system')),
  actor_issuer text NULL CONSTRAINT ledger_evidence_records_issuer_shape CHECK (length(actor_issuer) BETWEEN 1 AND 2048 AND actor_issuer ~ '^[ -~]+$'),
  actor_subject text NULL CONSTRAINT ledger_evidence_records_subject_shape CHECK (length(actor_subject) BETWEEN 1 AND 2048 AND actor_subject ~ '^[ -~]+$'),
  actor_component text NULL CONSTRAINT ledger_evidence_records_component_shape CHECK (actor_component ~ '^[a-z][a-z0-9_-]{0,63}$'),
  source_event_id text NOT NULL CONSTRAINT ledger_evidence_records_source_shape CHECK (source_event_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  artifact_ref text NULL CONSTRAINT ledger_evidence_records_artifact_shape CHECK (artifact_ref ~ '^[A-Za-z0-9._:-]{1,128}$'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT ledger_evidence_records_package_fk FOREIGN KEY (package_id, user_id) REFERENCES vynvori_ledger.ledger_packages(package_id, user_id) ON DELETE RESTRICT,
  CONSTRAINT ledger_evidence_records_command_fk FOREIGN KEY (command_id, user_id) REFERENCES vynvori_ledger.ledger_commands(command_id, user_id) ON DELETE RESTRICT,
  CONSTRAINT ledger_evidence_records_actor_fk FOREIGN KEY (actor_issuer, actor_subject) REFERENCES vynvori_identity.profiles(issuer, subject) ON DELETE RESTRICT,
  CONSTRAINT ledger_evidence_records_command_unique UNIQUE (command_id),
  CONSTRAINT ledger_evidence_records_source_unique UNIQUE (evidence_kind, source_event_id),
  CONSTRAINT ledger_evidence_records_binding UNIQUE (evidence_id, user_id, package_id),
  -- Typed evidence per kind: a customer actor carries the verified identity and no component or artifact; a system actor carries the
  -- component and the artifact and no identity.
  CONSTRAINT ledger_evidence_records_shape CHECK (
    (evidence_kind = 'explicit_close_request' AND actor_kind = 'customer' AND actor_issuer IS NOT NULL AND actor_subject IS NOT NULL AND actor_component IS NULL AND artifact_ref IS NULL)
 OR (evidence_kind = 'delivery_event' AND actor_kind = 'system' AND actor_issuer IS NULL AND actor_subject IS NULL AND actor_component IS NOT NULL AND artifact_ref IS NOT NULL))
);
-- One artifact counts once per package (the delivery count is the number of distinct artifacts).
CREATE UNIQUE INDEX ledger_evidence_records_artifact_unique ON vynvori_ledger.ledger_evidence_records(package_id, artifact_ref) WHERE artifact_ref IS NOT NULL;
CREATE TRIGGER ledger_evidence_records_immutable BEFORE UPDATE OR DELETE ON vynvori_ledger.ledger_evidence_records FOR EACH ROW EXECUTE FUNCTION vynvori_ledger.reject_mutation();
CREATE TRIGGER ledger_evidence_records_no_truncate BEFORE TRUNCATE ON vynvori_ledger.ledger_evidence_records FOR EACH STATEMENT EXECUTE FUNCTION vynvori_ledger.reject_mutation();

-- ---- the S7 package events cite the evidence (the one ALTER: a nullable column, no default, no rewrite) -------------------------------
ALTER TABLE vynvori_ledger.ledger_package_events ADD COLUMN close_request_evidence_id uuid NULL;
ALTER TABLE vynvori_ledger.ledger_package_events ADD CONSTRAINT ledger_package_events_close_request_fk
  FOREIGN KEY (close_request_evidence_id, user_id, package_id) REFERENCES vynvori_ledger.ledger_evidence_records(evidence_id, user_id, package_id) ON DELETE RESTRICT;
ALTER TABLE vynvori_ledger.ledger_package_events ADD CONSTRAINT ledger_package_events_close_request_unique UNIQUE (close_request_evidence_id);
-- NOT VALID: rows written before this migration (synthetic only in W1) are not re-checked; every new row is.
ALTER TABLE vynvori_ledger.ledger_package_events ADD CONSTRAINT ledger_package_events_close_request_shape
  CHECK (COALESCE(begin_reason = 'explicit_close_request', false) = (close_request_evidence_id IS NOT NULL)) NOT VALID;
-- Validated here when no older row violates it (every fresh database); a database that holds a pre-0009 explicit begin with no evidence keeps the
-- constraint NOT VALID on purpose, and the S8 checker keeps reporting CONSTRAINT_NOT_VALIDATED for it until that history is reviewed by a human.
DO $validate$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vynvori_ledger.ledger_package_events WHERE COALESCE(begin_reason = 'explicit_close_request', false) <> (close_request_evidence_id IS NOT NULL)) THEN
    ALTER TABLE vynvori_ledger.ledger_package_events VALIDATE CONSTRAINT ledger_package_events_close_request_shape;
  END IF;
END
$validate$;

-- ---- guard 1: a row of the evidence table is written only by its own command function ---------------------------------------------
CREATE FUNCTION vynvori_ledger.ledger_evidence_records_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  owner_name name;
  pkg_state text;
  delivered integer;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_ledger.ledger_evidence_records'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT pg_catalog.pg_get_userbyid(p.proowner) INTO owner_name FROM pg_catalog.pg_proc p WHERE p.oid = CASE NEW.evidence_kind
    WHEN 'explicit_close_request' THEN pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_record_close_request(uuid,text,uuid,text,text,text)')
    ELSE pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_record_delivery(uuid,text,uuid,text,text,text)') END;
  IF owner_name IS NULL OR current_user IS DISTINCT FROM owner_name THEN
    RAISE EXCEPTION 'an evidence row is recorded only by its definer command function' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vynvori_ledger.ledger_commands c WHERE c.command_id = NEW.command_id AND c.user_id = NEW.user_id AND c.outcome = 'applied'
                 AND c.command_kind = CASE NEW.evidence_kind WHEN 'explicit_close_request' THEN 'bundle_close_request' ELSE 'bundle_delivery_event' END) THEN
    RAISE EXCEPTION 'an evidence row hangs off an applied command of its own kind and user' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT lp.state INTO pkg_state FROM vynvori_ledger.ledger_packages lp WHERE lp.package_id = NEW.package_id AND lp.user_id = NEW.user_id;
  IF NEW.evidence_kind = 'explicit_close_request' THEN
    IF pkg_state IS DISTINCT FROM 'open_for_refinements' THEN
      RAISE EXCEPTION 'a close request needs a package open for refinements' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM vynvori_identity.profiles p WHERE p.id = NEW.user_id AND p.issuer = NEW.actor_issuer AND p.subject = NEW.actor_subject) THEN
      RAISE EXCEPTION 'the actor of a close request must be the verified identity that owns the user' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  ELSE
    IF pkg_state IS NULL OR pkg_state NOT IN ('authorized', 'partial') THEN
      RAISE EXCEPTION 'a delivery event needs an authorized or partial package' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    SELECT count(*) INTO delivered FROM vynvori_ledger.ledger_evidence_records e WHERE e.evidence_kind = 'delivery_event' AND e.package_id = NEW.package_id;
    IF delivered >= 3 THEN
      RAISE EXCEPTION 'a bundle has at most three delivery events' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER ledger_evidence_records_guard BEFORE INSERT ON vynvori_ledger.ledger_evidence_records FOR EACH ROW EXECUTE FUNCTION vynvori_ledger.ledger_evidence_records_guard();

-- ---- guard 2: the two evidence command kinds are recorded only by their own command function ----------------------------------------
CREATE FUNCTION vynvori_ledger.ledger_commands_evidence_kinds_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  owner_name name;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_ledger.ledger_commands'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.command_kind NOT IN ('bundle_close_request', 'bundle_delivery_event') THEN RETURN NEW; END IF;
  SELECT pg_catalog.pg_get_userbyid(p.proowner) INTO owner_name FROM pg_catalog.pg_proc p WHERE p.oid = CASE NEW.command_kind
    WHEN 'bundle_close_request' THEN pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_record_close_request(uuid,text,uuid,text,text,text)')
    ELSE pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_record_delivery(uuid,text,uuid,text,text,text)') END;
  IF owner_name IS NULL OR current_user IS DISTINCT FROM owner_name THEN
    RAISE EXCEPTION 'a % command is recorded only by its definer command function', NEW.command_kind USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER ledger_commands_evidence_kinds_guard BEFORE INSERT ON vynvori_ledger.ledger_commands FOR EACH ROW EXECUTE FUNCTION vynvori_ledger.ledger_commands_evidence_kinds_guard();

-- ---- guard 3: the S7 package events are bound to the evidence ---------------------------------------------------------------------
-- Invoker rights. Runs after 0007's ledger_package_events_bind (alphabetical order), so the package row is already locked and in the
-- stated from_state when this trigger reads.
CREATE FUNCTION vynvori_ledger.ledger_package_events_evidence_bind() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  delivered integer;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_ledger.ledger_package_events'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.to_state IN ('partial', 'delivered_3_of_3') THEN
    SELECT count(*) INTO delivered FROM vynvori_ledger.ledger_evidence_records e
      WHERE e.evidence_kind = 'delivery_event' AND e.package_id = NEW.package_id AND e.user_id = NEW.user_id;
    IF NEW.artifact_count IS DISTINCT FROM delivered OR NEW.evidence_ref IS DISTINCT FROM 'delivery-events:' || delivered::text THEN
      RAISE EXCEPTION 'the delivery count must equal the recorded delivery events of the package' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  ELSIF NEW.to_state = 'closure_pending' AND NEW.begin_reason = 'explicit_close_request' THEN
    IF NOT EXISTS (SELECT 1 FROM vynvori_ledger.ledger_evidence_records e WHERE e.evidence_id = NEW.close_request_evidence_id AND e.user_id = NEW.user_id
                   AND e.package_id = NEW.package_id AND e.evidence_kind = 'explicit_close_request'
                   AND e.recorded_at > COALESCE((SELECT pg_catalog.max(pe.created_at) FROM vynvori_ledger.ledger_package_events pe
                                                 WHERE pe.package_id = NEW.package_id AND pe.user_id = NEW.user_id AND pe.to_state = 'open_for_refinements'), '-infinity'::timestamptz)) THEN
      RAISE EXCEPTION 'an explicit close request is a recorded close request of this package made since it last opened for refinements' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  ELSIF NEW.to_state = 'closed' AND NEW.closure_cause = 'explicit_close' THEN
    IF NOT EXISTS (SELECT 1 FROM vynvori_ledger.ledger_package_events pe WHERE pe.package_id = NEW.package_id AND pe.user_id = NEW.user_id
                   AND pe.to_state = 'closure_pending' AND pe.begin_reason = 'explicit_close_request' AND pe.close_request_evidence_id IS NOT NULL) THEN
      RAISE EXCEPTION 'an explicit close follows a recorded explicit close request' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER ledger_package_events_evidence_bind BEFORE INSERT ON vynvori_ledger.ledger_package_events FOR EACH ROW EXECUTE FUNCTION vynvori_ledger.ledger_package_events_evidence_bind();

-- ---- bundle_close_request (customer path) -------------------------------------------------------------------------------------------
-- Records, as evidence, that the verified identity (p_actor_issuer, p_actor_subject) that owns p_user_id asked to close the bundle
-- package p_package_id while it is open for refinements. It does NOT begin the closure (bundle_begin_closure does, citing the row).
-- Business rejection (persisted): the package is not open for refinements (INVALID_TRANSITION). RAISE: unknown wallet or package, a
-- foreign package (VY001), a key conflict or a source event id already used for a different fact (VY002), malformed input (VY004), an
-- actor that is not the verified owner of the user (VY005).
CREATE FUNCTION vynvori_ledger.ledger_command_record_close_request(p_user_id uuid, p_idempotency_key text, p_package_id uuid, p_actor_issuer text, p_actor_subject text, p_source_event_id text)
RETURNS TABLE(out_command_id uuid, out_outcome text, out_rejection_code text, out_replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_kind constant text := 'bundle_close_request';
  v_hash text;
  v_prior record;
  v_ev record;
  v_command uuid := pg_catalog.gen_random_uuid();
  v_state text;
BEGIN
  IF p_user_id IS NULL OR p_package_id IS NULL OR p_actor_issuer IS NULL OR pg_catalog.length(p_actor_issuer) NOT BETWEEN 1 AND 2048 OR p_actor_issuer !~ '^[ -~]+$'
     OR p_actor_subject IS NULL OR pg_catalog.length(p_actor_subject) NOT BETWEEN 1 AND 2048 OR p_actor_subject !~ '^[ -~]+$'
     OR p_source_event_id IS NULL OR p_source_event_id !~ '^[A-Za-z0-9._:-]{1,128}$' THEN
    RAISE EXCEPTION 'INVALID_INPUT' USING ERRCODE = 'VY004';
  END IF;
  v_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_object('command', v_kind, 'packageId', p_package_id,
    'actorIssuer', p_actor_issuer, 'actorSubject', p_actor_subject, 'sourceEventId', p_source_event_id)::text, 'UTF8')), 'hex');
  SELECT * INTO v_prior FROM vynvori_ledger.ledger_command_begin(p_user_id, v_kind, p_idempotency_key, v_hash);
  IF FOUND THEN
    out_command_id := v_prior.prior_command_id; out_outcome := v_prior.prior_outcome; out_rejection_code := v_prior.prior_rejection_code; out_replayed := true;
    RETURN NEXT; RETURN;
  END IF;
  -- The same source event again (under another key) is an applied replay of the same fact; for a different fact it is a conflict.
  SELECT e.user_id, e.package_id, e.actor_issuer, e.actor_subject, e.command_id INTO v_ev FROM vynvori_ledger.ledger_evidence_records e
    WHERE e.evidence_kind = 'explicit_close_request' AND e.source_event_id = p_source_event_id;
  IF FOUND THEN
    IF v_ev.user_id = p_user_id AND v_ev.package_id = p_package_id AND v_ev.actor_issuer = p_actor_issuer AND v_ev.actor_subject = p_actor_subject THEN
      out_command_id := v_ev.command_id; out_outcome := 'applied'; out_rejection_code := NULL; out_replayed := true;
      RETURN NEXT; RETURN;
    END IF;
    RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE = 'VY002';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vynvori_identity.profiles p WHERE p.id = p_user_id AND p.issuer = p_actor_issuer AND p.subject = p_actor_subject) THEN
    RAISE EXCEPTION 'EVIDENCE_INVALID' USING ERRCODE = 'VY005';
  END IF;
  SELECT lp.state INTO v_state FROM vynvori_ledger.ledger_packages lp WHERE lp.package_id = p_package_id AND lp.user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'VY001'; END IF;
  IF v_state <> 'open_for_refinements' THEN
    PERFORM vynvori_ledger.ledger_command_record(v_command, p_user_id, v_kind, p_idempotency_key, v_hash, 'rejected', 'INVALID_TRANSITION');
    out_command_id := v_command; out_outcome := 'rejected'; out_rejection_code := 'INVALID_TRANSITION'; out_replayed := false;
    RETURN NEXT; RETURN;
  END IF;
  PERFORM vynvori_ledger.ledger_command_record(v_command, p_user_id, v_kind, p_idempotency_key, v_hash, 'applied', NULL);
  BEGIN
    INSERT INTO vynvori_ledger.ledger_evidence_records(evidence_id, evidence_kind, user_id, package_id, command_id, actor_kind, actor_issuer, actor_subject, source_event_id)
      VALUES(pg_catalog.gen_random_uuid(), 'explicit_close_request', p_user_id, p_package_id, v_command, 'customer', p_actor_issuer, p_actor_subject, p_source_event_id);
  EXCEPTION WHEN unique_violation THEN
    -- A concurrent command (possibly of another wallet) won the source event id between the check above and this insert.
    RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE = 'VY002';
  END;
  out_command_id := v_command; out_outcome := 'applied'; out_rejection_code := NULL; out_replayed := false;
  RETURN NEXT; RETURN;
END
$fn$;

-- ---- bundle_delivery_event (system path) --------------------------------------------------------------------------------------------
-- Records one system delivery event: the named component p_component reports that the durable artifact p_artifact_ref of the bundle was
-- delivered, as the source event p_source_event_id. The count is the number of these rows; bundle_record_delivery reads it.
-- Business rejection (persisted INVALID_TRANSITION): the package is not authorized or partial, already has three delivery events, or
-- already counted this artifact. RAISE: unknown wallet or package, foreign package (VY001), key conflict or a source event id already used
-- for a different fact (VY002), malformed input (VY004).
CREATE FUNCTION vynvori_ledger.ledger_command_record_delivery(p_user_id uuid, p_idempotency_key text, p_package_id uuid, p_component text, p_source_event_id text, p_artifact_ref text)
RETURNS TABLE(out_command_id uuid, out_outcome text, out_rejection_code text, out_replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_kind constant text := 'bundle_delivery_event';
  v_hash text;
  v_prior record;
  v_ev record;
  v_command uuid := pg_catalog.gen_random_uuid();
  v_state text;
  v_rejection text := NULL;
BEGIN
  IF p_user_id IS NULL OR p_package_id IS NULL OR p_component IS NULL OR p_component !~ '^[a-z][a-z0-9_-]{0,63}$'
     OR p_source_event_id IS NULL OR p_source_event_id !~ '^[A-Za-z0-9._:-]{1,128}$' OR p_artifact_ref IS NULL OR p_artifact_ref !~ '^[A-Za-z0-9._:-]{1,128}$' THEN
    RAISE EXCEPTION 'INVALID_INPUT' USING ERRCODE = 'VY004';
  END IF;
  v_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_object('command', v_kind, 'packageId', p_package_id,
    'component', p_component, 'sourceEventId', p_source_event_id, 'artifactRef', p_artifact_ref)::text, 'UTF8')), 'hex');
  SELECT * INTO v_prior FROM vynvori_ledger.ledger_command_begin(p_user_id, v_kind, p_idempotency_key, v_hash);
  IF FOUND THEN
    out_command_id := v_prior.prior_command_id; out_outcome := v_prior.prior_outcome; out_rejection_code := v_prior.prior_rejection_code; out_replayed := true;
    RETURN NEXT; RETURN;
  END IF;
  SELECT e.user_id, e.package_id, e.artifact_ref, e.actor_component, e.command_id INTO v_ev FROM vynvori_ledger.ledger_evidence_records e
    WHERE e.evidence_kind = 'delivery_event' AND e.source_event_id = p_source_event_id;
  IF FOUND THEN
    IF v_ev.user_id = p_user_id AND v_ev.package_id = p_package_id AND v_ev.artifact_ref = p_artifact_ref AND v_ev.actor_component = p_component THEN
      out_command_id := v_ev.command_id; out_outcome := 'applied'; out_rejection_code := NULL; out_replayed := true;
      RETURN NEXT; RETURN;
    END IF;
    RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE = 'VY002';
  END IF;
  SELECT lp.state INTO v_state FROM vynvori_ledger.ledger_packages lp WHERE lp.package_id = p_package_id AND lp.user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'VY001'; END IF;
  IF v_state NOT IN ('authorized', 'partial')
     OR (SELECT pg_catalog.count(*) FROM vynvori_ledger.ledger_evidence_records e WHERE e.evidence_kind = 'delivery_event' AND e.package_id = p_package_id) >= 3
     OR EXISTS (SELECT 1 FROM vynvori_ledger.ledger_evidence_records e WHERE e.package_id = p_package_id AND e.artifact_ref = p_artifact_ref) THEN
    v_rejection := 'INVALID_TRANSITION';
  END IF;
  IF v_rejection IS NOT NULL THEN
    PERFORM vynvori_ledger.ledger_command_record(v_command, p_user_id, v_kind, p_idempotency_key, v_hash, 'rejected', v_rejection);
    out_command_id := v_command; out_outcome := 'rejected'; out_rejection_code := v_rejection; out_replayed := false;
    RETURN NEXT; RETURN;
  END IF;
  PERFORM vynvori_ledger.ledger_command_record(v_command, p_user_id, v_kind, p_idempotency_key, v_hash, 'applied', NULL);
  BEGIN
    INSERT INTO vynvori_ledger.ledger_evidence_records(evidence_id, evidence_kind, user_id, package_id, command_id, actor_kind, actor_component, source_event_id, artifact_ref)
      VALUES(pg_catalog.gen_random_uuid(), 'delivery_event', p_user_id, p_package_id, v_command, 'system', p_component, p_source_event_id, p_artifact_ref);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE = 'VY002';
  END;
  out_command_id := v_command; out_outcome := 'applied'; out_rejection_code := NULL; out_replayed := false;
  RETURN NEXT; RETURN;
END
$fn$;

REVOKE ALL ON FUNCTION vynvori_ledger.ledger_command_record_close_request(uuid, text, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_ledger.ledger_command_record_delivery(uuid, text, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_ledger.ledger_evidence_records_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_ledger.ledger_commands_evidence_kinds_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_ledger.ledger_package_events_evidence_bind() FROM PUBLIC;
