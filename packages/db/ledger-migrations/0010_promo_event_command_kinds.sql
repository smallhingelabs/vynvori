-- 0010_promo_event_command_kinds (ADR-0021, M7 S12). Binds every promo_claim_events row to the KIND of the ledger command that wrote it.
-- Additive: creates ONE trigger function and ONE trigger on vynvori_ledger.promo_claim_events, and nothing else. It alters no table, column,
-- constraint, existing function, existing trigger, role or owner, inserts no row, and references nothing in Medusa or vynvori_identity.
-- No GRANT; the only REVOKE is function-level FROM PUBLIC. No SECURITY DEFINER function is added: the guard runs with the invoker's rights
-- and reads ledger_commands, which the existing 0004 check function already needs (so the S9 grants proposal does not change).
--
-- Why (S4 follow-up (a), ADR-0021 S4 addendum: "events are not yet bound to the command kind"): promo_claim_events_check (0004) only
-- required that an event hang off AN applied ledger command of the same user. Any applied command row of that user would do: a raw writer
-- that holds INSERT on ledger_commands and promo_claim_events (the runtime role in the S9 proposal) could cite an old authorize, settle or
-- close-request command, or a row of a made-up kind, as the "command" behind a promo claim or outcome. After this migration:
--     seq 1 (eligible -> claim_reserved)           must cite an applied command of kind 'promo_claim' of the same user;
--     seq >= 2 (every later event, including the
--       reconciled_* evidence kinds)               must cite an applied command of kind 'promo_outcome' of the same user.
-- ledger_commands rows are immutable (0002 triggers), so a command's kind can never change after an event cites it, and UNIQUE
-- (command_id) on promo_claim_events (0004) still lets one command back at most one event.
--
-- What this proves and does not (ADR-0021 S12 addendum): it ties each promo event to a command of the right KIND, so a promo transition can
-- no longer be backed by an unrelated command. It does NOT prove who ran the command: ledger_commands has no actor column, and the
-- 'promo_claim' / 'promo_outcome' kinds are not definer-only (a raw runtime INSERT can still write a command row of either kind). So the
-- reconciled_* evidence kinds are still caller-asserted labels; binding them to a reconciliation actor or record stays with M6b/M8a
-- (registry "S4 promo follow-ups" (a), second half). It also does not make promo a definer-only path (S11 limits 3 and 7 remain).
--
-- Trigger order: BEFORE INSERT triggers fire in name order, so promo_claim_events_check (0004, trail continuity, applied command of the same
-- user) runs first and this guard only ever sees an event that already continues its claim's trail.
--
-- Failure model: a violation raises integrity_constraint_violation (SQLSTATE 23000) with a fixed message that contains no caller text.
-- Pre-existing rows are not re-checked (a trigger, not a CHECK); the S8 checker reports any existing or later row whose command kind does
-- not match (PROMO_EVENT_COMMAND_KIND_MISMATCH), which also covers a trigger that was disabled.

CREATE FUNCTION vynvori_ledger.promo_claim_events_command_kind_bind() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  cmd_kind text;
  expected_kind text;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_ledger.promo_claim_events'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- The first event of a claim (seq 1) is the claim itself; every later event is an outcome. 0004 already ties seq 1 to from_state
  -- 'eligible' through trail continuity; stating both here keeps this guard correct on its own.
  IF (NEW.seq = 1) IS DISTINCT FROM (NEW.from_state = 'eligible') THEN
    RAISE EXCEPTION 'a promo claim event is the first event if and only if it leaves the eligible state' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  expected_kind := CASE WHEN NEW.seq = 1 THEN 'promo_claim' ELSE 'promo_outcome' END;
  SELECT lc.command_kind INTO cmd_kind FROM vynvori_ledger.ledger_commands lc
   WHERE lc.command_id = NEW.command_id AND lc.user_id = NEW.user_id AND lc.outcome = 'applied';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a promo claim event must reference an applied command of the same user' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF cmd_kind IS DISTINCT FROM expected_kind THEN
    RAISE EXCEPTION 'a promo claim event must be written by a promo_claim command (first event) or a promo_outcome command (later events)' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER promo_claim_events_command_kind_bind BEFORE INSERT ON vynvori_ledger.promo_claim_events FOR EACH ROW EXECUTE FUNCTION vynvori_ledger.promo_claim_events_command_kind_bind();

REVOKE ALL ON FUNCTION vynvori_ledger.promo_claim_events_command_kind_bind() FROM PUBLIC;
