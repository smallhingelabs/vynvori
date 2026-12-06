-- 0013_reopen_and_enable_always (ADR-0021 addendum for the SA6 follow-up; founder decision 2026-12-04, registry
-- decisions log "SA6 F1 and F2"). Two independent fixes in one migration, both strict tightenings of what the database already allows:
--   F1  a held first final that support resolves with the attested `hold_release` (0012) now reopens its bundle, like a verified
--       `release` always did; and
--   F2  every trigger on a vynvori_ledger table is ENABLE ALWAYS, so a session that sets session_replication_role = replica (a logical
--       replication apply worker, or a superuser's SET) can no longer switch the ledger guards off by that route.
-- Additive in effect: it creates no table, column, index, function, role or grant, inserts no row and changes no owner. It restates ONE
-- invoker-rights function (CREATE OR REPLACE keeps its owner and its ACL; the function is not a definer, so the S9 re-own procedure
-- does not apply to it) and flips the firing mode of the existing triggers. Its rollback restores the 0007 body byte for byte and the
-- default firing mode, changes no row, and is NOT refused by existing data.
--
-- F1 (SA6 security review F1, MEDIUM): the S7 reopen guard (ledger_package_events_bind, 0007) accepted only a durable `release` entry
-- with verified_zero_charge_failure. A reconciliation hold on the first final ends, if support resolves it as an uncharged failure, in
-- a `hold_release` entry of the same evidence kind (0012). The credits came back but the bundle stayed in closure_pending and the
-- customer could not use the two paid refinements. The ONLY change to the function body is that one predicate:
--     e.entry_kind = 'release'   ->   e.entry_kind IN ('release', 'hold_release')
-- Everything else a reopen needs is unchanged and still enforced: the final is the package's FIRST (it began on an open package), it is
-- `released`, closure began because of THIS final, and no final of the package is settled or unresolved. A `hold_release` entry exists
-- only beside its attested resolution record (0012 binds the entry to the resolution of the same command), so this edge adds no path for a
-- caller to assert an uncharged outcome. The `hold_settle` direction needed no change (closure by delivery needs only state = 'settled').
-- The TypeScript twin (reopenBundleAfterUnchargedFinal in ledger-entitlements.ts) is changed in the same PR to the same predicate.
--
-- F2 (SA6 security review F2): the triggers are the ledger's guards, and a trigger created with the default firing mode ('O') does not
-- fire when session_replication_role = replica. Under 0013 EVERY non-internal trigger of every table of vynvori_ledger is 'A'. The
-- migration enumerates them from pg_trigger rather than from a hand-kept list, so none is missed, then fails the whole migration unless
-- every one of them reads 'A'. The invariant checker (ledger-invariants.ts) now reports a trigger that is not 'A' (TRIGGER_NOT_ALWAYS),
-- so an operator who runs DISABLE TRIGGER and ENABLE TRIGGER during a correction (which restores 'O') is told to use ENABLE ALWAYS.
-- Every later migration that creates a ledger trigger must ENABLE ALWAYS it in the same file (maintenance rule, ADR-0021 SA6 follow-up).
-- Break-glass is unchanged: the table owner's DISABLE TRIGGER (and an ENABLE ALWAYS afterwards) or a backup restore.
-- Locks: each ALTER TABLE takes SHARE ROW EXCLUSIVE on its table until the migration commits; the runner's 4 s lock_timeout fails the
-- whole transaction (nothing applied) if a writer holds a table. Run it in a quiet window.
--
-- The function pins search_path = pg_catalog, pg_temp, schema-qualifies every object, uses no dynamic SQL and verifies what fired it.

-- ---- F1: the reopen guard (0007 body, one predicate widened) ----------------------------------------------------------------------
CREATE OR REPLACE FUNCTION vynvori_ledger.ledger_package_events_bind() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  expected_kind text;
  cmd record;
  ref8 bigint;
  full8 bigint;
  p record;
  r record;
  quote_version text;
  notice text;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_ledger.ledger_package_events'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  expected_kind := CASE
    WHEN NEW.to_state IN ('partial', 'delivered_3_of_3') THEN 'bundle_record_delivery'
    WHEN NEW.from_state = 'delivered_3_of_3' AND NEW.to_state = 'open_for_refinements' THEN 'bundle_open_refinements'
    WHEN NEW.to_state = 'closure_pending' THEN 'bundle_begin_closure'
    WHEN NEW.to_state = 'closed' THEN 'bundle_close'
    ELSE 'bundle_reopen' END;
  -- The command is an applied command of this user, of the matching kind, written by THE CURRENT TRANSACTION (xid8 widening as in 0005).
  SELECT c.command_kind, c.xmin AS x INTO cmd FROM vynvori_ledger.ledger_commands c
    WHERE c.command_id = NEW.command_id AND c.user_id = NEW.user_id AND c.outcome = 'applied';
  IF NOT FOUND OR cmd.command_kind IS DISTINCT FROM expected_kind THEN
    RAISE EXCEPTION 'a package event must reference an applied % command', expected_kind USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  ref8 := pg_catalog.pg_current_xact_id()::text::bigint;
  full8 := ((ref8 >> 32) << 32) | cmd.x::text::bigint;
  IF full8 > ref8 + 2147483648 THEN full8 := full8 - 4294967296; ELSIF full8 < ref8 - 2147483648 THEN full8 := full8 + 4294967296; END IF;
  IF pg_catalog.pg_xact_status(full8::text::xid8) IS DISTINCT FROM 'in progress' THEN
    RAISE EXCEPTION 'a package event must reference a command written in the same transaction' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  PERFORM 1 FROM vynvori_ledger.wallets w WHERE w.user_id = NEW.user_id FOR UPDATE;
  SELECT lp.state, lp.authorization_id INTO p FROM vynvori_ledger.ledger_packages lp WHERE lp.package_id = NEW.package_id AND lp.user_id = NEW.user_id FOR UPDATE;
  IF NOT FOUND OR p.state IS DISTINCT FROM NEW.from_state THEN
    RAISE EXCEPTION 'package not found for this user in the stated state' USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  IF NEW.to_state = 'closure_pending' THEN
    PERFORM 1 FROM vynvori_ledger.refinement_slots s WHERE s.package_id = NEW.package_id AND s.user_id = NEW.user_id ORDER BY s.ordinal FOR UPDATE;
    IF EXISTS (SELECT 1 FROM vynvori_ledger.refinement_slots s WHERE s.package_id = NEW.package_id AND s.state IN ('pending', 'unknown')) THEN
      RAISE EXCEPTION 'closure cannot begin while a refinement is pending or unknown' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NEW.begin_reason = 'final_authorized' THEN
      SELECT cr.state, cr.pre_attempt_package_state INTO r FROM vynvori_ledger.credit_reservations cr
        WHERE cr.reservation_id = NEW.final_reservation_id AND cr.user_id = NEW.user_id AND cr.original_package_id = NEW.package_id
          AND cr.operation_kind IN ('final_standard', 'final_premium') FOR UPDATE;
      IF NOT FOUND OR r.state <> 'reserved' OR r.pre_attempt_package_state IS DISTINCT FROM 'open_for_refinements' THEN
        RAISE EXCEPTION 'closure by final authorization needs a reserved final of this package that began on an open package' USING ERRCODE = 'integrity_constraint_violation';
      END IF;
    END IF;

  ELSIF NEW.to_state = 'closed' THEN
    PERFORM 1 FROM vynvori_ledger.refinement_slots s WHERE s.package_id = NEW.package_id AND s.user_id = NEW.user_id ORDER BY s.ordinal FOR UPDATE;
    IF EXISTS (SELECT 1 FROM vynvori_ledger.credit_reservations cr WHERE cr.original_package_id = NEW.package_id AND cr.user_id = NEW.user_id
               AND cr.state IN ('authorization_requested', 'reserved', 'reconciliation_hold', 'operator_remedy')) THEN
      RAISE EXCEPTION 'a package cannot close while a final of it is unresolved' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NEW.closure_cause = 'final_delivered' THEN
      SELECT cr.quote_version_id INTO quote_version FROM vynvori_ledger.credit_reservations cr
        WHERE cr.reservation_id = NEW.final_reservation_id AND cr.user_id = NEW.user_id AND cr.original_package_id = NEW.package_id
          AND cr.operation_kind IN ('final_standard', 'final_premium') AND cr.state = 'settled';
      IF NOT FOUND THEN
        RAISE EXCEPTION 'closure by final delivery needs a settled final of this package' USING ERRCODE = 'integrity_constraint_violation';
      END IF;
    ELSE
      IF EXISTS (SELECT 1 FROM vynvori_ledger.credit_reservations cr WHERE cr.original_package_id = NEW.package_id AND cr.user_id = NEW.user_id AND cr.state = 'settled') THEN
        RAISE EXCEPTION 'a package with a settled final closes by final delivery, not explicit close' USING ERRCODE = 'integrity_constraint_violation';
      END IF;
      SELECT la.quote_version_id INTO quote_version FROM vynvori_ledger.ledger_authorizations la WHERE la.authorization_id = p.authorization_id AND la.user_id = NEW.user_id;
    END IF;
    -- The forfeiture notice must be the one the customer was shown: the stored paid terms of the disclosing quote (the settled final's
    -- quote, or the bundle's own quote for an explicit close). A quote without that notice cannot close a package: the feature stays closed.
    SELECT lq.quote_view -> 'paidTerms' ->> 'refinementClosureNoticeVersion' INTO notice FROM vynvori_ledger.ledger_quotes lq WHERE lq.quote_version_id = quote_version AND lq.user_id = NEW.user_id;
    IF notice IS NULL OR notice IS DISTINCT FROM NEW.closure_notice_version THEN
      RAISE EXCEPTION 'the closure notice version must equal the disclosed refinement closure notice of the quote' USING ERRCODE = 'integrity_constraint_violation';
    END IF;

  ELSIF NEW.from_state = 'closure_pending' AND NEW.to_state = 'open_for_refinements' THEN
    -- doc 06 C-02 via contracts mayReopenBundleAfterUnchargedFinal: first final attempt (it began on an OPEN package), verified uncharged,
    -- release receipt durable (the release entry is visible here: committed earlier, or written by this very transaction), and no final settled.
    -- 0013: the receipt is a 'release' entry (system path) OR a 'hold_release' entry (the attested hold resolution of 0012); both carry verified_zero_charge_failure.
    SELECT cr.state, cr.pre_attempt_package_state INTO r FROM vynvori_ledger.credit_reservations cr
      WHERE cr.reservation_id = NEW.final_reservation_id AND cr.user_id = NEW.user_id AND cr.original_package_id = NEW.package_id
        AND cr.operation_kind IN ('final_standard', 'final_premium') FOR UPDATE;
    IF NOT FOUND OR r.state <> 'released' OR r.pre_attempt_package_state IS DISTINCT FROM 'open_for_refinements' THEN
      RAISE EXCEPTION 'reopening needs the released first final of this package that began on an open package' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    -- Closure must have BEGUN because of this very final (the package's latest closure_pending event is final_authorized for it): a
    -- customer's explicit close request is never reversed by an unrelated, earlier released final.
    IF NOT EXISTS (SELECT 1 FROM vynvori_ledger.ledger_package_events pe WHERE pe.package_id = NEW.package_id AND pe.user_id = NEW.user_id
                   AND pe.to_state = 'closure_pending' AND pe.begin_reason = 'final_authorized' AND pe.final_reservation_id = NEW.final_reservation_id
                   AND NOT EXISTS (SELECT 1 FROM vynvori_ledger.ledger_package_events pl WHERE pl.package_id = pe.package_id AND pl.user_id = pe.user_id
                                   AND pl.to_state = 'closure_pending' AND pl.created_at > pe.created_at)) THEN
      RAISE EXCEPTION 'reopening needs closure to have begun because of this final' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM vynvori_ledger.ledger_entries e WHERE e.reservation_id = NEW.final_reservation_id AND e.user_id = NEW.user_id
                   AND e.entry_kind IN ('release', 'hold_release') AND e.evidence_kind = 'verified_zero_charge_failure') THEN
      RAISE EXCEPTION 'reopening needs the durable verified-zero-charge release entry of the final' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM vynvori_ledger.credit_reservations cr WHERE cr.original_package_id = NEW.package_id AND cr.user_id = NEW.user_id
               AND cr.state IN ('authorization_requested', 'reserved', 'settled', 'reconciliation_hold', 'operator_remedy')) THEN
      RAISE EXCEPTION 'reopening needs every final of the package released: none settled and none unresolved' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;

-- ---- F2: every trigger of vynvori_ledger fires in every replication role ----------------------------------------------------------
DO $always$
DECLARE
  t record;
  not_always integer;
  total integer;
BEGIN
  -- No set_config here: the runner applies every pending migration in one transaction, and a transaction-local search_path would leak into the next file.
  -- Every name below is schema-qualified (pg_catalog.*) and the target is built with %I.%I, so the caller's search_path cannot redirect it.
  FOR t IN SELECT n.nspname::text AS sch, c.relname::text AS tbl, g.tgname::text AS name
             FROM pg_catalog.pg_trigger g JOIN pg_catalog.pg_class c ON c.oid = g.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relnamespace = pg_catalog.to_regnamespace('vynvori_ledger') AND NOT g.tgisinternal
            ORDER BY c.relname, g.tgname LOOP
    EXECUTE pg_catalog.format('ALTER TABLE %I.%I ENABLE ALWAYS TRIGGER %I', t.sch, t.tbl, t.name);
  END LOOP;
  SELECT pg_catalog.count(*)::integer, pg_catalog.count(*) FILTER (WHERE g.tgenabled <> 'A')::integer INTO total, not_always
    FROM pg_catalog.pg_trigger g JOIN pg_catalog.pg_class c ON c.oid = g.tgrelid
   WHERE c.relnamespace = pg_catalog.to_regnamespace('vynvori_ledger') AND NOT g.tgisinternal;
  IF total = 0 OR not_always <> 0 THEN
    RAISE EXCEPTION 'every ledger trigger must be ENABLE ALWAYS after 0013' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
END
$always$;
