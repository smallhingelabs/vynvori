-- 0012_hold_resolution (ADR-0021 addendum for M8a SA6, ADR-0027 D5 and D6). The ONE path out of a reconciliation hold: an attested hold
-- resolution, plus the record that binds the promo reconciled_* evidence kinds to a reconciliation decision.
-- Additive in effect (nothing is removed from any existing row or guard): creates one table, one unique index, five functions (two
-- SECURITY DEFINER commands, three invoker-rights guards) and five triggers in vynvori_ledger; replaces two CHECK constraints on
-- ledger_entries with strict supersets; replaces three 0006 function bodies (ledger_entries_bind_reservation,
-- ledger_entries_apply_to_reservation, credit_reservations_update_guard) with strict supersets. It inserts no row, creates no role,
-- changes no owner, references nothing in Medusa and issues no GRANT; its only REVOKEs are function-level FROM PUBLIC. Its rollback
-- restores the old constraints and the three 0006 bodies verbatim and refuses while any resolution row, resolution entry or resolution
-- command exists (ledger history is restored from backup, never deleted).
--
-- Why (M8a plan D5 and D6; registry S4 follow-up (a), second half): through 0011 NOTHING leaves reconciliation_hold. A held reservation keeps
-- its full hold in held_for_review and a claim_unknown promo claim waits for a reconciled_* evidence kind that the system path could assert
-- on its own. M7 deferred both to "the remedy milestone". This is that milestone's ledger half. It builds only what is safe to build
-- synthetic and closed: the database can now say who may resolve a hold, and what a resolution may do.
--
-- What a resolution may do (doc 22; only two outcomes exist):
--   reconciled_delivered           -> new entry kind hold_settle : the held units are consumed at EXACTLY the frozen charge_units and the
--                                     remainder (hold_units - charge_units) returns to available, in the same entry; state reconciliation_hold -> settled.
--   reconciled_uncharged_failure   -> new entry kind hold_release: the FULL hold returns to available; state reconciliation_hold -> released.
-- Nothing else leaves the hold. The amount is read from the locked reservation row, never from the caller; a caller supplies no amount, no
-- state and no time. A reservation resolves at most once (one unique index), and siblings are untouched.
--
-- The attested-command pattern (ADR-0027 D5). The ledger cannot read the support journal (a journal cycle), so it does not pretend to
-- verify a staff grant. Instead:
--   1. the two command functions below are the ONLY writers of a resolution row, of the two new command kinds and of the two new entry
--      kinds, because ledger_hold_resolutions_guard, ledger_commands_resolution_kinds_guard and the replaced entry binding refuse every
--      write whose current_user is not the OWNER of the matching function (compared by name with pg_get_userbyid, never a regrole cast;
--      a missing function fails CLOSED);
--   2. EXECUTE on those functions is granted, by the founder-executed rollout (never in a migration), to ONE caller role, the support
--      definer role of ADR-0027, and to nobody else; the runtime and system roles have none;
--   3. the support journal verifies the staff grant, writes its decision and audit rows, and only then calls the function. The ledger
--      stores the support decision id and the attested staff reference as opaque text on its own append-only record, together with the
--      evidence kind and reference, and re-validates every domain precondition itself (owner, state, operation, units).
-- HONEST LIMIT: the ledger proves WHO can say it and WHAT it can do, not that the decision id names a real support decision. A caller that
-- holds EXECUTE can still cite a decision id the support journal never recorded; what the database does refuse is a malformed id, an id
-- cited twice, a second resolution of one subject, evidence for another operation, an evidence kind that does not match the outcome, and
-- any write from a role without EXECUTE. Linking the id to the support journal's own record is SA7's side (the decision row exists before
-- the call and is joined by id in the staff read model), and the evidence port (ProviderOutcomeEvidencePort, absent means deny) is
-- consulted by the library, not by SQL.
--
-- The promo half (S4 follow-up (a), second half). 0011 left one branch open: the system-path ledger_command_promo_outcome accepted the two
-- reconciled_* evidence kinds on a caller's say-so (the "SEAM"). Rather than replace that definer, 0012 binds the DATABASE: a new
-- BEFORE INSERT trigger on promo_claim_events (promo_claim_events_reconciliation_bind) refuses a reconciled_* event unless a resolution
-- decision exists for THIS claim and user whose outcome matches the evidence kind and whose decision id is the event's evidence_ref.
-- The decision itself is recorded only by ledger_command_record_promo_decision, the attested function (it moves no state). The system path
-- then applies the outcome the decision names; it can no longer invent one. The 0011 function and guards are unchanged.
--
-- Failure model (as 0008): a business rejection the ledger persists under a key (EVIDENCE_INVALID, INVALID_TRANSITION) is RETURNED
-- (out_outcome = 'rejected'); everything else is a RAISE with a stable SQLSTATE and a fixed message that never contains caller text: VY001
-- NOT_FOUND, VY002 IDEMPOTENCY_CONFLICT, VY004 INVALID_INPUT, VY005 EVIDENCE_INVALID (malformed or wrong-kind evidence), VY006
-- DUPLICATE_CAUSE (a decision id already used). request_sha256 is computed here from the function's own arguments.
--
-- CREATE OR REPLACE needs the function owner. After the S9 rollout re-owned ledger_entries_apply_to_reservation(), this migration (and its
-- rollback) must run under the re-own procedure (re-own to the migration owner first, re-own back after), exactly as 0006 and 0007 did.
-- The two CHECK constraints are dropped and re-added in the same transaction; the new constraints are strict supersets, so no existing row
-- can violate them (the re-add scans ledger_entries once under ACCESS EXCLUSIVE; run it in a quiet window on a large ledger).
--
-- Every function pins search_path = pg_catalog, pg_temp, schema-qualifies every object, uses no dynamic SQL, and verifies what fired it
-- when it is a trigger function.

-- ---- entry kinds: hold_settle and hold_release, strict supersets of the 0002 constraints ----------------------------------------
ALTER TABLE vynvori_ledger.ledger_entries DROP CONSTRAINT ledger_entries_kind;
ALTER TABLE vynvori_ledger.ledger_entries ADD CONSTRAINT ledger_entries_kind CHECK (entry_kind IN ('grant','reserve','release','settle','hold','hold_settle','hold_release'));
ALTER TABLE vynvori_ledger.ledger_entries DROP CONSTRAINT ledger_entries_sign_shape;
ALTER TABLE vynvori_ledger.ledger_entries ADD CONSTRAINT ledger_entries_sign_shape CHECK (
    (entry_kind = 'grant'   AND delta_available > 0 AND delta_reserved = 0 AND delta_held = 0 AND delta_consumed = 0 AND delta_external = -delta_available)
 OR (entry_kind = 'reserve' AND delta_available < 0 AND delta_reserved = -delta_available AND delta_held = 0 AND delta_consumed = 0 AND delta_external = 0)
 OR (entry_kind = 'release' AND delta_available > 0 AND delta_reserved = -delta_available AND delta_held = 0 AND delta_consumed = 0 AND delta_external = 0)
 OR (entry_kind = 'settle'  AND delta_reserved < 0 AND delta_consumed > 0 AND delta_available >= 0 AND delta_held = 0 AND delta_external = 0 AND delta_available + delta_consumed = -delta_reserved)
 OR (entry_kind = 'hold'    AND delta_reserved < 0 AND delta_held = -delta_reserved AND delta_available = 0 AND delta_consumed = 0 AND delta_external = 0)
 OR (entry_kind = 'hold_settle'  AND delta_held < 0 AND delta_consumed > 0 AND delta_available >= 0 AND delta_reserved = 0 AND delta_external = 0 AND delta_available + delta_consumed = -delta_held)
 OR (entry_kind = 'hold_release' AND delta_held < 0 AND delta_available = -delta_held AND delta_reserved = 0 AND delta_consumed = 0 AND delta_external = 0));

-- A held reservation resolves at most once. The 0005 index covers release, settle and hold only, so the new kinds need their own.
CREATE UNIQUE INDEX ledger_entries_one_hold_resolution_per_reservation ON vynvori_ledger.ledger_entries(reservation_id) WHERE entry_kind IN ('hold_settle', 'hold_release');

-- ---- the resolution record: append-only, one row per resolved subject ------------------------------------------------------------
-- subject_kind 'reservation': a ledger hold resolved by ledger_command_resolve_hold (the money moves in the same transaction).
-- subject_kind 'promo_claim': a claim_unknown claim; the row records the decision only and the system path applies the outcome by citing
-- decision_id as the evidence_ref of the reconciled_* event (promo_claim_events_reconciliation_bind).
-- decision_id is the support journal's decision id and attested_staff_ref its opaque staff-grant reference: both are text-shaped ids the
-- ledger stores and never interprets. No customer, staff or provider detail beyond those two ids is stored here.
CREATE TABLE vynvori_ledger.ledger_hold_resolutions(
  resolution_id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  subject_kind text NOT NULL CONSTRAINT ledger_hold_resolutions_subject_kind CHECK (subject_kind IN ('reservation', 'promo_claim')),
  reservation_id uuid NULL,
  claim_id uuid NULL,
  outcome text NOT NULL CONSTRAINT ledger_hold_resolutions_outcome CHECK (outcome IN ('reconciled_delivered', 'reconciled_uncharged_failure')),
  decision_id uuid NOT NULL,
  attested_staff_ref text NOT NULL CONSTRAINT ledger_hold_resolutions_staff_ref_shape CHECK (attested_staff_ref ~ '^[A-Za-z0-9._:-]{1,128}$'),
  operation_id text NOT NULL CONSTRAINT ledger_hold_resolutions_operation_id_shape CHECK (operation_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  evidence_kind text NOT NULL CONSTRAINT ledger_hold_resolutions_evidence_kind CHECK (evidence_kind IN ('persisted_delivered', 'verified_zero_charge_failure')),
  evidence_ref text NOT NULL CONSTRAINT ledger_hold_resolutions_evidence_ref_shape CHECK (length(evidence_ref) BETWEEN 1 AND 512),
  command_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT ledger_hold_resolutions_subject_shape CHECK (
    (subject_kind = 'reservation' AND reservation_id IS NOT NULL AND claim_id IS NULL) OR (subject_kind = 'promo_claim' AND claim_id IS NOT NULL AND reservation_id IS NULL)),
  -- an outcome is backed by exactly one kind of Plane B evidence, never by an invoice, a cost message or an assertion (doc 22)
  CONSTRAINT ledger_hold_resolutions_outcome_evidence CHECK ((outcome = 'reconciled_delivered') = (evidence_kind = 'persisted_delivered')),
  CONSTRAINT ledger_hold_resolutions_command_fk FOREIGN KEY (command_id, user_id) REFERENCES vynvori_ledger.ledger_commands(command_id, user_id) ON DELETE RESTRICT,
  CONSTRAINT ledger_hold_resolutions_reservation_fk FOREIGN KEY (reservation_id, user_id) REFERENCES vynvori_ledger.credit_reservations(reservation_id, user_id) ON DELETE RESTRICT,
  CONSTRAINT ledger_hold_resolutions_claim_fk FOREIGN KEY (claim_id, user_id) REFERENCES vynvori_ledger.promo_claims(claim_id, user_id) ON DELETE RESTRICT,
  CONSTRAINT ledger_hold_resolutions_decision_unique UNIQUE (decision_id),
  CONSTRAINT ledger_hold_resolutions_command_unique UNIQUE (command_id),
  CONSTRAINT ledger_hold_resolutions_reservation_unique UNIQUE (reservation_id),
  CONSTRAINT ledger_hold_resolutions_claim_unique UNIQUE (claim_id)
);
CREATE TRIGGER ledger_hold_resolutions_immutable BEFORE UPDATE OR DELETE ON vynvori_ledger.ledger_hold_resolutions FOR EACH ROW EXECUTE FUNCTION vynvori_ledger.reject_mutation();
CREATE TRIGGER ledger_hold_resolutions_no_truncate BEFORE TRUNCATE ON vynvori_ledger.ledger_hold_resolutions FOR EACH STATEMENT EXECUTE FUNCTION vynvori_ledger.reject_mutation();

-- ---- guard 1: a resolution row is written only by its own command function, for a subject that is still held ----------------------
CREATE FUNCTION vynvori_ledger.ledger_hold_resolutions_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  owner_name name;
  expected_kind text;
  cmd record;
  subject record;
  ref8 bigint;
  full8 bigint;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_ledger.ledger_hold_resolutions'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT pg_catalog.pg_get_userbyid(p.proowner) INTO owner_name FROM pg_catalog.pg_proc p WHERE p.oid = CASE NEW.subject_kind
    WHEN 'reservation' THEN pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_resolve_hold(uuid,text,uuid,text,uuid,text,text,text,boolean,boolean)')
    ELSE pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_record_promo_decision(uuid,text,uuid,text,uuid,text,text,text,boolean,boolean)') END;
  IF owner_name IS NULL OR current_user IS DISTINCT FROM owner_name THEN
    RAISE EXCEPTION 'a hold resolution is recorded only by its attested command function' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT c.command_kind, c.xmin AS x INTO cmd FROM vynvori_ledger.ledger_commands c WHERE c.command_id = NEW.command_id AND c.user_id = NEW.user_id AND c.outcome = 'applied';
  expected_kind := CASE NEW.subject_kind WHEN 'reservation' THEN 'reservation_hold_resolve' ELSE 'promo_claim_decision' END;
  IF NOT FOUND OR cmd.command_kind IS DISTINCT FROM expected_kind THEN
    RAISE EXCEPTION 'a hold resolution must reference an applied command of the matching kind' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  ref8 := pg_catalog.pg_current_xact_id()::text::bigint;
  full8 := ((ref8 >> 32) << 32) | cmd.x::text::bigint;
  IF full8 > ref8 + 2147483648 THEN full8 := full8 - 4294967296; ELSIF full8 < ref8 - 2147483648 THEN full8 := full8 + 4294967296; END IF;
  IF pg_catalog.pg_xact_status(full8::text::xid8) IS DISTINCT FROM 'in progress' THEN
    RAISE EXCEPTION 'a hold resolution must reference a command written in the same transaction' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.subject_kind = 'reservation' THEN
    SELECT cr.state, cr.operation_id INTO subject FROM vynvori_ledger.credit_reservations cr WHERE cr.reservation_id = NEW.reservation_id AND cr.user_id = NEW.user_id;
    IF NOT FOUND OR subject.state <> 'reconciliation_hold' OR subject.operation_id IS DISTINCT FROM NEW.operation_id THEN
      RAISE EXCEPTION 'a reservation resolution needs a held reservation and its own operation id' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  ELSE
    SELECT pc.state, pc.operation_id INTO subject FROM vynvori_ledger.promo_claims pc WHERE pc.claim_id = NEW.claim_id AND pc.user_id = NEW.user_id;
    IF NOT FOUND OR subject.state <> 'claim_unknown' OR subject.operation_id IS DISTINCT FROM NEW.operation_id THEN
      RAISE EXCEPTION 'a promo resolution needs a claim_unknown claim and its own operation id' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER ledger_hold_resolutions_guard BEFORE INSERT ON vynvori_ledger.ledger_hold_resolutions FOR EACH ROW EXECUTE FUNCTION vynvori_ledger.ledger_hold_resolutions_guard();

-- ---- guard 2: the two resolution command kinds are recorded only by their own command function ------------------------------------
CREATE FUNCTION vynvori_ledger.ledger_commands_resolution_kinds_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  owner_name name;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_ledger.ledger_commands'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.command_kind NOT IN ('reservation_hold_resolve', 'promo_claim_decision') THEN RETURN NEW; END IF;
  SELECT pg_catalog.pg_get_userbyid(p.proowner) INTO owner_name FROM pg_catalog.pg_proc p WHERE p.oid = CASE NEW.command_kind
    WHEN 'reservation_hold_resolve' THEN pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_resolve_hold(uuid,text,uuid,text,uuid,text,text,text,boolean,boolean)')
    ELSE pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_record_promo_decision(uuid,text,uuid,text,uuid,text,text,text,boolean,boolean)') END;
  IF owner_name IS NULL OR current_user IS DISTINCT FROM owner_name THEN
    RAISE EXCEPTION 'a % command is recorded only by its attested command function', NEW.command_kind USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER ledger_commands_resolution_kinds_guard BEFORE INSERT ON vynvori_ledger.ledger_commands FOR EACH ROW EXECUTE FUNCTION vynvori_ledger.ledger_commands_resolution_kinds_guard();

-- ---- guard 3: a reconciled_* promo event needs a resolution decision for THIS claim -------------------------------------------------
-- Defence in depth for the 0011 SEAM: whatever role writes the event, a reconciled_* kind is refused unless the decision exists, belongs to
-- this user and claim, names the matching outcome, and is the event's evidence_ref. First-hand evidence kinds are not affected.
CREATE FUNCTION vynvori_ledger.promo_claim_events_reconciliation_bind() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_ledger.promo_claim_events'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.evidence_kind NOT IN ('reconciled_delivered', 'reconciled_uncharged_failure') THEN RETURN NEW; END IF;
  IF NOT EXISTS (SELECT 1 FROM vynvori_ledger.ledger_hold_resolutions h
                  WHERE h.subject_kind = 'promo_claim' AND h.claim_id = NEW.claim_id AND h.user_id = NEW.user_id AND h.operation_id = NEW.operation_id
                    AND h.outcome = NEW.evidence_kind AND h.decision_id::text = NEW.evidence_ref) THEN
    RAISE EXCEPTION 'a reconciled promo event must cite the reconciliation decision recorded for this claim' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER promo_claim_events_reconciliation_bind BEFORE INSERT ON vynvori_ledger.promo_claim_events FOR EACH ROW EXECUTE FUNCTION vynvori_ledger.promo_claim_events_reconciliation_bind();

-- ---- entry <-> reservation binding, now with hold_settle and hold_release (0006 body plus two branches) -------------------------
CREATE OR REPLACE FUNCTION vynvori_ledger.ledger_entries_bind_reservation() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  cmd record;
  r record;
  expected_kind text;
  ref8 bigint;
  full8 bigint;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_ledger.ledger_entries'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.entry_kind = 'grant' THEN RETURN NEW; END IF;
  IF NEW.entry_kind NOT IN ('reserve', 'release', 'settle', 'hold', 'hold_settle', 'hold_release') THEN
    RAISE EXCEPTION 'entry kind % is not available', NEW.entry_kind USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT c.command_kind, c.xmin AS x INTO cmd FROM vynvori_ledger.ledger_commands c
    WHERE c.command_id = NEW.command_id AND c.user_id = NEW.user_id AND c.outcome = 'applied';
  expected_kind := CASE NEW.entry_kind WHEN 'reserve' THEN 'reservation_authorize' WHEN 'release' THEN 'reservation_release'
    WHEN 'settle' THEN 'reservation_settle' WHEN 'hold' THEN 'reservation_hold' ELSE 'reservation_hold_resolve' END;
  IF NOT FOUND OR cmd.command_kind IS DISTINCT FROM expected_kind THEN
    RAISE EXCEPTION 'a % entry must reference an applied command of the matching kind', NEW.entry_kind USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  ref8 := pg_catalog.pg_current_xact_id()::text::bigint;
  full8 := ((ref8 >> 32) << 32) | cmd.x::text::bigint;
  IF full8 > ref8 + 2147483648 THEN full8 := full8 - 4294967296; ELSIF full8 < ref8 - 2147483648 THEN full8 := full8 + 4294967296; END IF;
  IF pg_catalog.pg_xact_status(full8::text::xid8) IS DISTINCT FROM 'in progress' THEN
    RAISE EXCEPTION 'a reservation entry must reference a command written in the same transaction' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- Lock order is always wallet -> reservation, as in every TypeScript command (A4), so raw-SQL writers cannot deadlock with them.
  PERFORM 1 FROM vynvori_ledger.wallets w WHERE w.user_id = NEW.user_id FOR UPDATE;
  SELECT cr.state, cr.hold_units, cr.charge_units, cr.authorization_id, cr.workflow_ref INTO r FROM vynvori_ledger.credit_reservations cr
    WHERE cr.reservation_id = NEW.reservation_id AND cr.user_id = NEW.user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'reservation not found for this user' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.entry_kind = 'reserve' THEN
    IF r.state <> 'authorization_requested' OR NEW.delta_reserved IS DISTINCT FROM r.hold_units
       OR NEW.evidence_kind <> 'authorization' OR NEW.evidence_ref IS DISTINCT FROM r.authorization_id::text
       OR NOT EXISTS (SELECT 1 FROM vynvori_ledger.ledger_authorizations la WHERE la.authorization_id = r.authorization_id AND la.command_id = NEW.command_id) THEN
      RAISE EXCEPTION 'reserve entry does not match its reservation' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  ELSIF NEW.entry_kind = 'release' THEN
    IF r.state <> 'reserved' OR r.workflow_ref IS NULL OR NEW.delta_available IS DISTINCT FROM r.hold_units
       OR NEW.evidence_kind <> 'verified_zero_charge_failure' OR length(NEW.evidence_ref) NOT BETWEEN 1 AND 512 THEN
      RAISE EXCEPTION 'release entry does not match its reservation' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  ELSIF NEW.entry_kind = 'settle' THEN
    -- The shape CHECK already forces delta_available + delta_consumed = -delta_reserved; all three are pinned here anyway.
    IF r.state <> 'reserved' OR r.workflow_ref IS NULL OR NEW.delta_reserved IS DISTINCT FROM -r.hold_units
       OR NEW.delta_consumed IS DISTINCT FROM r.charge_units OR NEW.delta_available IS DISTINCT FROM r.hold_units - r.charge_units
       OR NEW.evidence_kind <> 'persisted_delivered' OR length(NEW.evidence_ref) NOT BETWEEN 1 AND 512 THEN
      RAISE EXCEPTION 'settle entry does not match its reservation' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  ELSIF NEW.entry_kind = 'hold' THEN
    IF r.state <> 'reserved' OR r.workflow_ref IS NULL OR NEW.delta_held IS DISTINCT FROM r.hold_units
       OR NEW.evidence_kind NOT IN ('outcome_unknown', 'persistence_failed_under_review') OR length(NEW.evidence_ref) NOT BETWEEN 1 AND 512 THEN
      RAISE EXCEPTION 'hold entry does not match its reservation' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  ELSIF NEW.entry_kind = 'hold_settle' THEN
    -- A resolution: the held units are consumed at exactly the frozen charge and the remainder returns to available, in this one entry. The
    -- resolution record of THIS command (same user, reservation, outcome, evidence) must exist: no entry without its attested decision.
    IF r.state <> 'reconciliation_hold' OR r.workflow_ref IS NULL OR NEW.delta_held IS DISTINCT FROM -r.hold_units OR NEW.delta_reserved <> 0
       OR NEW.delta_consumed IS DISTINCT FROM r.charge_units OR NEW.delta_available IS DISTINCT FROM r.hold_units - r.charge_units
       OR NEW.evidence_kind <> 'persisted_delivered' OR length(NEW.evidence_ref) NOT BETWEEN 1 AND 512
       OR NOT EXISTS (SELECT 1 FROM vynvori_ledger.ledger_hold_resolutions h WHERE h.command_id = NEW.command_id AND h.user_id = NEW.user_id AND h.subject_kind = 'reservation'
            AND h.reservation_id = NEW.reservation_id AND h.outcome = 'reconciled_delivered' AND h.evidence_kind = NEW.evidence_kind AND h.evidence_ref = NEW.evidence_ref) THEN
      RAISE EXCEPTION 'hold_settle entry does not match its reservation and resolution' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  ELSE
    IF r.state <> 'reconciliation_hold' OR r.workflow_ref IS NULL OR NEW.delta_held IS DISTINCT FROM -r.hold_units OR NEW.delta_available IS DISTINCT FROM r.hold_units
       OR NEW.evidence_kind <> 'verified_zero_charge_failure' OR length(NEW.evidence_ref) NOT BETWEEN 1 AND 512
       OR NOT EXISTS (SELECT 1 FROM vynvori_ledger.ledger_hold_resolutions h WHERE h.command_id = NEW.command_id AND h.user_id = NEW.user_id AND h.subject_kind = 'reservation'
            AND h.reservation_id = NEW.reservation_id AND h.outcome = 'reconciled_uncharged_failure' AND h.evidence_kind = NEW.evidence_kind AND h.evidence_ref = NEW.evidence_ref) THEN
      RAISE EXCEPTION 'hold_release entry does not match its reservation and resolution' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;

-- The ONLY writer of reservation state (0006 body plus the two resolution edges). SECURITY DEFINER is restated: CREATE OR REPLACE keeps the
-- owner and the ACL but would otherwise reset the security attribute.
CREATE OR REPLACE FUNCTION vynvori_ledger.ledger_entries_apply_to_reservation() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_ledger.ledger_entries'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'AFTER' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.entry_kind = 'grant' THEN RETURN NULL; END IF;
  IF NEW.entry_kind = 'reserve' THEN
    UPDATE vynvori_ledger.credit_reservations r SET state = 'reserved'
      WHERE r.reservation_id = NEW.reservation_id AND r.user_id = NEW.user_id AND r.state = 'authorization_requested' AND r.hold_units = NEW.delta_reserved;
  ELSIF NEW.entry_kind = 'release' THEN
    UPDATE vynvori_ledger.credit_reservations r SET state = 'released'
      WHERE r.reservation_id = NEW.reservation_id AND r.user_id = NEW.user_id AND r.state = 'reserved' AND r.workflow_ref IS NOT NULL AND r.hold_units = NEW.delta_available;
  ELSIF NEW.entry_kind = 'settle' THEN
    UPDATE vynvori_ledger.credit_reservations r SET state = 'settled'
      WHERE r.reservation_id = NEW.reservation_id AND r.user_id = NEW.user_id AND r.state = 'reserved' AND r.workflow_ref IS NOT NULL
        AND r.hold_units = -NEW.delta_reserved AND r.charge_units = NEW.delta_consumed;
  ELSIF NEW.entry_kind = 'hold' THEN
    UPDATE vynvori_ledger.credit_reservations r SET state = 'reconciliation_hold'
      WHERE r.reservation_id = NEW.reservation_id AND r.user_id = NEW.user_id AND r.state = 'reserved' AND r.workflow_ref IS NOT NULL AND r.hold_units = NEW.delta_held;
  ELSIF NEW.entry_kind = 'hold_settle' THEN
    UPDATE vynvori_ledger.credit_reservations r SET state = 'settled'
      WHERE r.reservation_id = NEW.reservation_id AND r.user_id = NEW.user_id AND r.state = 'reconciliation_hold' AND r.workflow_ref IS NOT NULL
        AND r.hold_units = -NEW.delta_held AND r.charge_units = NEW.delta_consumed;
  ELSIF NEW.entry_kind = 'hold_release' THEN
    UPDATE vynvori_ledger.credit_reservations r SET state = 'released'
      WHERE r.reservation_id = NEW.reservation_id AND r.user_id = NEW.user_id AND r.state = 'reconciliation_hold' AND r.workflow_ref IS NOT NULL
        AND r.hold_units = -NEW.delta_held AND r.hold_units = NEW.delta_available;
  ELSE
    RAISE EXCEPTION 'entry kind % is not available', NEW.entry_kind USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'reservation transition did not apply' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  RETURN NULL;
END
$fn$;

-- BEFORE UPDATE (0006 body plus the two resolution edges): identity and units stay immutable; a STATE change only through the SECURITY
-- DEFINER apply function (depth > 1 AND current_user = owner of ledger_entries_apply_to_reservation()), and only along the edges
-- authorization_requested -> reserved, reserved -> released | settled | reconciliation_hold, reconciliation_hold -> settled | released.
-- Nothing leaves released or settled and nothing enters operator_remedy.
CREATE OR REPLACE FUNCTION vynvori_ledger.credit_reservations_update_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_ledger.credit_reservations'::pg_catalog.regclass OR TG_OP <> 'UPDATE' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (NEW.reservation_id, NEW.user_id, NEW.authorization_id, NEW.quote_version_id, NEW.operation_index, NEW.operation_kind, NEW.operation_id,
      NEW.hold_units, NEW.charge_units, NEW.package_id, NEW.original_package_id, NEW.pre_attempt_package_state, NEW.created_at)
     IS DISTINCT FROM
     (OLD.reservation_id, OLD.user_id, OLD.authorization_id, OLD.quote_version_id, OLD.operation_index, OLD.operation_kind, OLD.operation_id,
      OLD.hold_units, OLD.charge_units, OLD.package_id, OLD.original_package_id, OLD.pre_attempt_package_state, OLD.created_at) THEN
    RAISE EXCEPTION 'reservation identity and units are immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    IF pg_trigger_depth() <= 1 OR current_user IS DISTINCT FROM pg_catalog.pg_get_userbyid((SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure('vynvori_ledger.ledger_entries_apply_to_reservation()'))) THEN
      RAISE EXCEPTION 'reservation state changes only through ledger entries' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NEW.workflow_ref IS DISTINCT FROM OLD.workflow_ref
       OR NOT ((OLD.state = 'authorization_requested' AND NEW.state = 'reserved')
            OR (OLD.state = 'reserved' AND NEW.state IN ('released', 'settled', 'reconciliation_hold'))
            OR (OLD.state = 'reconciliation_hold' AND NEW.state IN ('settled', 'released'))) THEN
      RAISE EXCEPTION 'illegal reservation transition' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.workflow_ref IS NOT NULL OR NEW.workflow_ref IS NULL OR OLD.state <> 'reserved' THEN
    RAISE EXCEPTION 'the workflow reference is recorded once, on a reserved reservation' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;

-- ---- reservation_hold_resolve: the attested command -----------------------------------------------------------------------------
-- Resolves ONE held reservation with one of the two authoritative outcomes. Every domain precondition is re-read here under the wallet
-- lock: the reservation is the caller's user's, it is in reconciliation_hold, the operation id is its own, and the evidence kind is the
-- one the outcome needs (delivered needs both verification flags, an uncharged failure asserts none). The amounts are read from the
-- locked row and the entry carries them; nothing numeric, no state and no time is accepted from the caller. A reservation that is not held
-- is the persisted INVALID_TRANSITION (so a resolved hold cannot be resolved again, and a decision id cannot be re-aimed at a sibling).
CREATE FUNCTION vynvori_ledger.ledger_command_resolve_hold(p_user_id uuid, p_idempotency_key text, p_reservation_id uuid, p_outcome text, p_decision_id uuid, p_attested_staff_ref text,
  p_operation_id text, p_evidence_ref text, p_has_verified_manifest_hash boolean, p_owner_and_rights_verified boolean)
RETURNS TABLE(out_command_id uuid, out_outcome text, out_rejection_code text, out_replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_kind constant text := 'reservation_hold_resolve';
  v_hash text;
  v_prior record;
  v_command uuid := pg_catalog.gen_random_uuid();
  r record;
  v_rejection text := NULL;
  v_evidence_kind text;
  v_entry_kind text;
  v_constraint text;
BEGIN
  IF p_user_id IS NULL OR p_reservation_id IS NULL OR p_decision_id IS NULL OR p_has_verified_manifest_hash IS NULL OR p_owner_and_rights_verified IS NULL
     OR p_outcome IS NULL OR p_outcome NOT IN ('reconciled_delivered', 'reconciled_uncharged_failure')
     OR p_attested_staff_ref IS NULL OR p_attested_staff_ref !~ '^[A-Za-z0-9._:-]{1,128}$' THEN
    RAISE EXCEPTION 'INVALID_INPUT' USING ERRCODE = 'VY004';
  END IF;
  IF p_operation_id IS NULL OR p_operation_id !~ '^[A-Za-z0-9._:-]{1,128}$' OR p_evidence_ref IS NULL OR pg_catalog.length(p_evidence_ref) NOT BETWEEN 1 AND 512
     OR (p_outcome = 'reconciled_delivered' AND NOT (p_has_verified_manifest_hash AND p_owner_and_rights_verified))
     OR (p_outcome = 'reconciled_uncharged_failure' AND (p_has_verified_manifest_hash OR p_owner_and_rights_verified)) THEN
    RAISE EXCEPTION 'EVIDENCE_INVALID' USING ERRCODE = 'VY005';
  END IF;
  v_evidence_kind := CASE p_outcome WHEN 'reconciled_delivered' THEN 'persisted_delivered' ELSE 'verified_zero_charge_failure' END;
  v_entry_kind := CASE p_outcome WHEN 'reconciled_delivered' THEN 'hold_settle' ELSE 'hold_release' END;
  v_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_object('command', v_kind, 'reservationId', p_reservation_id, 'outcome', p_outcome,
    'decisionId', p_decision_id, 'attestedStaffRef', p_attested_staff_ref,
    'evidence', pg_catalog.jsonb_build_object('operationId', p_operation_id, 'evidenceKind', v_evidence_kind, 'evidenceRef', p_evidence_ref,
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
  ELSIF r.state <> 'reconciliation_hold' OR r.workflow_ref IS NULL THEN v_rejection := 'INVALID_TRANSITION';
  END IF;
  IF v_rejection IS NOT NULL THEN
    PERFORM vynvori_ledger.ledger_command_record(v_command, p_user_id, v_kind, p_idempotency_key, v_hash, 'rejected', v_rejection);
    out_command_id := v_command; out_outcome := 'rejected'; out_rejection_code := v_rejection; out_replayed := false;
    RETURN NEXT; RETURN;
  END IF;
  PERFORM vynvori_ledger.ledger_command_record(v_command, p_user_id, v_kind, p_idempotency_key, v_hash, 'applied', NULL);
  BEGIN
    INSERT INTO vynvori_ledger.ledger_hold_resolutions(resolution_id, user_id, subject_kind, reservation_id, outcome, decision_id, attested_staff_ref, operation_id, evidence_kind, evidence_ref, command_id)
      VALUES(pg_catalog.gen_random_uuid(), p_user_id, 'reservation', p_reservation_id, p_outcome, p_decision_id, p_attested_staff_ref, p_operation_id, v_evidence_kind, p_evidence_ref, v_command);
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint = 'ledger_hold_resolutions_decision_unique' THEN RAISE EXCEPTION 'DUPLICATE_CAUSE' USING ERRCODE = 'VY006'; END IF; -- a decision resolves one subject, once; nothing is recorded
    RAISE;
  END;
  INSERT INTO vynvori_ledger.ledger_entries(entry_id, user_id, command_id, entry_kind, delta_available, delta_reserved, delta_held, delta_consumed, delta_external,
      reservation_id, evidence_kind, evidence_ref, cause_kind, cause_ref)
    VALUES(pg_catalog.gen_random_uuid(), p_user_id, v_command, v_entry_kind,
      CASE p_outcome WHEN 'reconciled_delivered' THEN r.hold_units - r.charge_units ELSE r.hold_units END, 0, -r.hold_units,
      CASE p_outcome WHEN 'reconciled_delivered' THEN r.charge_units ELSE 0 END, 0,
      p_reservation_id, v_evidence_kind, p_evidence_ref, 'reservation', p_reservation_id::text || ':' || v_entry_kind);
  out_command_id := v_command; out_outcome := 'applied'; out_rejection_code := NULL; out_replayed := false;
  RETURN NEXT; RETURN;
END
$fn$;

-- ---- promo_claim_decision: the attested decision record for a claim_unknown promo claim ----------------------------------------------
-- Records the reconciliation decision ONLY. It moves no claim state and writes no promo event: the system path applies the outcome by
-- citing decision_id as the evidence_ref of the reconciled_* event, and promo_claim_events_reconciliation_bind checks the citation. The
-- claim must be claim_unknown and the operation id its own; a claim has at most one decision (a second one is the persisted
-- INVALID_TRANSITION). The outcome names are the reconciliation outcomes (reconciled_delivered = the claim is consumed,
-- reconciled_uncharged_failure = verified_uncharged_failure), the same two as for a reservation.
CREATE FUNCTION vynvori_ledger.ledger_command_record_promo_decision(p_user_id uuid, p_idempotency_key text, p_claim_id uuid, p_outcome text, p_decision_id uuid, p_attested_staff_ref text,
  p_operation_id text, p_evidence_ref text, p_has_verified_manifest_hash boolean, p_owner_and_rights_verified boolean)
RETURNS TABLE(out_command_id uuid, out_outcome text, out_rejection_code text, out_replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_kind constant text := 'promo_claim_decision';
  v_hash text;
  v_prior record;
  v_command uuid := pg_catalog.gen_random_uuid();
  c record;
  v_rejection text := NULL;
  v_evidence_kind text;
  v_constraint text;
BEGIN
  IF p_user_id IS NULL OR p_claim_id IS NULL OR p_decision_id IS NULL OR p_has_verified_manifest_hash IS NULL OR p_owner_and_rights_verified IS NULL
     OR p_outcome IS NULL OR p_outcome NOT IN ('reconciled_delivered', 'reconciled_uncharged_failure')
     OR p_attested_staff_ref IS NULL OR p_attested_staff_ref !~ '^[A-Za-z0-9._:-]{1,128}$' THEN
    RAISE EXCEPTION 'INVALID_INPUT' USING ERRCODE = 'VY004';
  END IF;
  IF p_operation_id IS NULL OR p_operation_id !~ '^[A-Za-z0-9._:-]{1,128}$' OR p_evidence_ref IS NULL OR pg_catalog.length(p_evidence_ref) NOT BETWEEN 1 AND 512
     OR (p_outcome = 'reconciled_delivered' AND NOT (p_has_verified_manifest_hash AND p_owner_and_rights_verified))
     OR (p_outcome = 'reconciled_uncharged_failure' AND (p_has_verified_manifest_hash OR p_owner_and_rights_verified)) THEN
    RAISE EXCEPTION 'EVIDENCE_INVALID' USING ERRCODE = 'VY005';
  END IF;
  v_evidence_kind := CASE p_outcome WHEN 'reconciled_delivered' THEN 'persisted_delivered' ELSE 'verified_zero_charge_failure' END;
  v_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_object('command', v_kind, 'claimId', p_claim_id, 'outcome', p_outcome,
    'decisionId', p_decision_id, 'attestedStaffRef', p_attested_staff_ref,
    'evidence', pg_catalog.jsonb_build_object('operationId', p_operation_id, 'evidenceKind', v_evidence_kind, 'evidenceRef', p_evidence_ref,
      'hasVerifiedManifestHash', p_has_verified_manifest_hash, 'ownerAndRightsVerified', p_owner_and_rights_verified))::text, 'UTF8')), 'hex');
  SELECT * INTO v_prior FROM vynvori_ledger.ledger_command_begin(p_user_id, v_kind, p_idempotency_key, v_hash);
  IF FOUND THEN
    out_command_id := v_prior.prior_command_id; out_outcome := v_prior.prior_outcome; out_rejection_code := v_prior.prior_rejection_code; out_replayed := true;
    RETURN NEXT; RETURN;
  END IF;
  SELECT pc.operation_id, pc.state INTO c FROM vynvori_ledger.promo_claims pc WHERE pc.claim_id = p_claim_id AND pc.user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'VY001'; END IF; -- absent and foreign are the same answer, never persisted
  IF p_operation_id IS DISTINCT FROM c.operation_id THEN v_rejection := 'EVIDENCE_INVALID';
  ELSIF c.state <> 'claim_unknown' OR EXISTS (SELECT 1 FROM vynvori_ledger.ledger_hold_resolutions h WHERE h.claim_id = p_claim_id) THEN v_rejection := 'INVALID_TRANSITION';
  END IF;
  IF v_rejection IS NOT NULL THEN
    PERFORM vynvori_ledger.ledger_command_record(v_command, p_user_id, v_kind, p_idempotency_key, v_hash, 'rejected', v_rejection);
    out_command_id := v_command; out_outcome := 'rejected'; out_rejection_code := v_rejection; out_replayed := false;
    RETURN NEXT; RETURN;
  END IF;
  PERFORM vynvori_ledger.ledger_command_record(v_command, p_user_id, v_kind, p_idempotency_key, v_hash, 'applied', NULL);
  BEGIN
    INSERT INTO vynvori_ledger.ledger_hold_resolutions(resolution_id, user_id, subject_kind, claim_id, outcome, decision_id, attested_staff_ref, operation_id, evidence_kind, evidence_ref, command_id)
      VALUES(pg_catalog.gen_random_uuid(), p_user_id, 'promo_claim', p_claim_id, p_outcome, p_decision_id, p_attested_staff_ref, p_operation_id, v_evidence_kind, p_evidence_ref, v_command);
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint = 'ledger_hold_resolutions_decision_unique' THEN RAISE EXCEPTION 'DUPLICATE_CAUSE' USING ERRCODE = 'VY006'; END IF;
    RAISE;
  END;
  out_command_id := v_command; out_outcome := 'applied'; out_rejection_code := NULL; out_replayed := false;
  RETURN NEXT; RETURN;
END
$fn$;

REVOKE ALL ON FUNCTION vynvori_ledger.ledger_command_resolve_hold(uuid, text, uuid, text, uuid, text, text, text, boolean, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_ledger.ledger_command_record_promo_decision(uuid, text, uuid, text, uuid, text, text, text, boolean, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_ledger.ledger_hold_resolutions_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_ledger.ledger_commands_resolution_kinds_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_ledger.promo_claim_events_reconciliation_bind() FROM PUBLIC;
-- CREATE OR REPLACE keeps the existing ACL (0005 already revoked these from PUBLIC); repeated here so the file states it itself.
REVOKE ALL ON FUNCTION vynvori_ledger.ledger_entries_bind_reservation() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_ledger.ledger_entries_apply_to_reservation() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_ledger.credit_reservations_update_guard() FROM PUBLIC;
