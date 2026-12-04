-- ROLLBACK for 0012_hold_resolution.sql (ADR-0021, M8a SA6). NOT executed by any runner; an operator runs it by hand on a disposable
-- database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It refuses while 0012 is not journaled, while a later migration is journaled (roll those back first, in reverse order), on schema drift,
-- and while ANY resolution row, ANY hold_settle or hold_release entry or ANY command of the two resolution kinds exists. Those rows are
-- append-only or guarded, so removing a real resolution means RESTORE FROM BACKUP, not running this script. With none of them present it
-- is non-destructive: it drops the resolution table (its triggers go with it), the unique index, the three guard triggers and the five
-- functions of 0012, re-adds the two 0002 CHECK constraints (entry kinds and sign shapes) exactly as they were, and restores the three
-- 0006 function bodies VERBATIM (the reservation definer keeps SECURITY DEFINER, its owner and its ACL: CREATE OR REPLACE preserves both).
-- No GRANT; no CASCADE; no DELETE of ledger rows. One DO block: a failed guard can never be followed by a surviving DROP even under plain
-- `psql -f` without ON_ERROR_STOP. 0002's reject_mutation() is owned by 0002 and is NOT dropped here.
-- CREATE OR REPLACE needs the function owner. After an S9 re-own of ledger_entries_apply_to_reservation(), re-own it back to the migration
-- owner first (and re-own it again afterwards), as for 0006. DROP FUNCTION needs ownership of the function OR of its schema.
-- After this script a held reservation again has no exit (the 0006 state) and a claim_unknown promo claim again resolves only through the
-- caller-asserted reconciled_* branch of ledger_command_promo_outcome (the 0011 SEAM): that is the documented W1 state and must be the
-- state in force before any rollout that predates SA6.
DO $rollback$
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 7); -- same lock as the runner: never races an apply
  IF pg_catalog.to_regnamespace('vynvori_ledger_migrations') IS NULL OR NOT EXISTS (SELECT 1 FROM vynvori_ledger_migrations.applied WHERE file = '0012_hold_resolution.sql') THEN
    RAISE EXCEPTION '0012_hold_resolution is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_ledger_migrations.applied WHERE file > '0012_hold_resolution.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later ledger migration is applied; roll it back first';
  END IF;
  IF pg_catalog.to_regclass('vynvori_ledger.ledger_hold_resolutions') IS NULL OR pg_catalog.to_regclass('vynvori_ledger.ledger_entries') IS NULL OR pg_catalog.to_regclass('vynvori_ledger.ledger_commands') IS NULL
     OR pg_catalog.to_regclass('vynvori_ledger.credit_reservations') IS NULL OR pg_catalog.to_regclass('vynvori_ledger.promo_claim_events') IS NULL
     OR pg_catalog.to_regclass('vynvori_ledger.ledger_entries_one_hold_resolution_per_reservation') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_resolve_hold(uuid,text,uuid,text,uuid,text,text,text,boolean,boolean)') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.ledger_command_record_promo_decision(uuid,text,uuid,text,uuid,text,text,text,boolean,boolean)') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.ledger_hold_resolutions_guard()') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.ledger_commands_resolution_kinds_guard()') IS NULL
     OR pg_catalog.to_regprocedure('vynvori_ledger.promo_claim_events_reconciliation_bind()') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = pg_catalog.to_regclass('vynvori_ledger.ledger_commands') AND t.tgname = 'ledger_commands_resolution_kinds_guard' AND NOT t.tgisinternal)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = pg_catalog.to_regclass('vynvori_ledger.promo_claim_events') AND t.tgname = 'promo_claim_events_reconciliation_bind' AND NOT t.tgisinternal) THEN
    RAISE EXCEPTION 'schema drift: 0012 is journaled but an object is missing';
  END IF;
  -- Block writers BEFORE the emptiness check: otherwise a row committed after the check but before the DROP would be destroyed silently.
  LOCK TABLE vynvori_ledger.ledger_entries, vynvori_ledger.credit_reservations, vynvori_ledger.ledger_commands, vynvori_ledger.promo_claim_events, vynvori_ledger.ledger_hold_resolutions IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_ledger.ledger_hold_resolutions) OR EXISTS (SELECT 1 FROM vynvori_ledger.ledger_entries WHERE entry_kind IN ('hold_settle', 'hold_release'))
     OR EXISTS (SELECT 1 FROM vynvori_ledger.ledger_commands WHERE command_kind IN ('reservation_hold_resolve', 'promo_claim_decision')) THEN
    RAISE EXCEPTION 'refusing rollback: hold resolutions exist; ledger data is restored from backup, never deleted';
  END IF;
  DROP TRIGGER promo_claim_events_reconciliation_bind ON vynvori_ledger.promo_claim_events;
  DROP TRIGGER ledger_commands_resolution_kinds_guard ON vynvori_ledger.ledger_commands;
  DROP TABLE vynvori_ledger.ledger_hold_resolutions;
  DROP INDEX vynvori_ledger.ledger_entries_one_hold_resolution_per_reservation;
  DROP FUNCTION vynvori_ledger.promo_claim_events_reconciliation_bind();
  DROP FUNCTION vynvori_ledger.ledger_commands_resolution_kinds_guard();
  DROP FUNCTION vynvori_ledger.ledger_hold_resolutions_guard();
  DROP FUNCTION vynvori_ledger.ledger_command_record_promo_decision(uuid, text, uuid, text, uuid, text, text, text, boolean, boolean);
  DROP FUNCTION vynvori_ledger.ledger_command_resolve_hold(uuid, text, uuid, text, uuid, text, text, text, boolean, boolean);
  -- ---- the two 0002 constraints, exactly as 0002 created them ----
  ALTER TABLE vynvori_ledger.ledger_entries DROP CONSTRAINT ledger_entries_kind;
  ALTER TABLE vynvori_ledger.ledger_entries ADD CONSTRAINT ledger_entries_kind CHECK (entry_kind IN ('grant','reserve','release','settle','hold'));
  ALTER TABLE vynvori_ledger.ledger_entries DROP CONSTRAINT ledger_entries_sign_shape;
  ALTER TABLE vynvori_ledger.ledger_entries ADD CONSTRAINT ledger_entries_sign_shape CHECK (
    (entry_kind = 'grant'   AND delta_available > 0 AND delta_reserved = 0 AND delta_held = 0 AND delta_consumed = 0 AND delta_external = -delta_available)
 OR (entry_kind = 'reserve' AND delta_available < 0 AND delta_reserved = -delta_available AND delta_held = 0 AND delta_consumed = 0 AND delta_external = 0)
 OR (entry_kind = 'release' AND delta_available > 0 AND delta_reserved = -delta_available AND delta_held = 0 AND delta_consumed = 0 AND delta_external = 0)
 OR (entry_kind = 'settle'  AND delta_reserved < 0 AND delta_consumed > 0 AND delta_available >= 0 AND delta_held = 0 AND delta_external = 0 AND delta_available + delta_consumed = -delta_reserved)
 OR (entry_kind = 'hold'    AND delta_reserved < 0 AND delta_held = -delta_reserved AND delta_available = 0 AND delta_consumed = 0 AND delta_external = 0));
  -- ---- the three 0006 bodies, verbatim from 0006_vendor_cost_evidence.sql ----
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
  IF NEW.entry_kind NOT IN ('reserve', 'release', 'settle', 'hold') THEN
    RAISE EXCEPTION 'entry kind % is not available', NEW.entry_kind USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT c.command_kind, c.xmin AS x INTO cmd FROM vynvori_ledger.ledger_commands c
    WHERE c.command_id = NEW.command_id AND c.user_id = NEW.user_id AND c.outcome = 'applied';
  expected_kind := CASE NEW.entry_kind WHEN 'reserve' THEN 'reservation_authorize' WHEN 'release' THEN 'reservation_release'
    WHEN 'settle' THEN 'reservation_settle' ELSE 'reservation_hold' END;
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
  ELSE
    IF r.state <> 'reserved' OR r.workflow_ref IS NULL OR NEW.delta_held IS DISTINCT FROM r.hold_units
       OR NEW.evidence_kind NOT IN ('outcome_unknown', 'persistence_failed_under_review') OR length(NEW.evidence_ref) NOT BETWEEN 1 AND 512 THEN
      RAISE EXCEPTION 'hold entry does not match its reservation' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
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
  ELSE
    RAISE EXCEPTION 'entry kind % is not available', NEW.entry_kind USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'reservation transition did not apply' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  RETURN NULL;
END
$fn$;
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
            OR (OLD.state = 'reserved' AND NEW.state IN ('released', 'settled', 'reconciliation_hold'))) THEN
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
  DELETE FROM vynvori_ledger_migrations.applied WHERE file = '0012_hold_resolution.sql';
END
$rollback$;
