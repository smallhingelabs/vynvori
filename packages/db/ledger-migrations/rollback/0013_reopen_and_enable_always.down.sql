-- ROLLBACK for 0013_reopen_and_enable_always.sql (ADR-0021, SA6 follow-up). NOT executed by any runner; an operator runs it by hand on a
-- disposable database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It refuses while 0013 is not journaled, while a later migration is journaled (roll those back first, in reverse order) and on schema
-- drift. It is NOT refused by existing ledger data: it changes no row. It restores the body of ledger_package_events_bind() VERBATIM from
-- 0007_refinement_slots.sql (CREATE OR REPLACE keeps the owner and the ACL) and sets every non-internal trigger of vynvori_ledger back to
-- the default firing mode ('O', ENABLE TRIGGER), the mode 0002 to 0012 created them in. No GRANT; no CASCADE; no change to any ledger row (its only
-- DELETE removes its own journal row). It does not compare the current function body with 0013's: a hand-edited body is overwritten, and a trigger an
-- operator deliberately left disabled ('D') is also set to 'O' (re-armed).
-- Consequences to know BEFORE running it: (1) a held first final already resolved by `hold_release` and already reopened stays reopened
-- (history is untouched), but the next such resolution leaves its bundle in closure_pending again (the SA6 F1 lock-out returns); the
-- TypeScript library of the same release must be rolled back with it, or its reopen call fails with a bare database error; (2) the
-- ledger triggers fire again only in origin and local replication roles (session_replication_role = replica bypasses them), the W1 state.
-- One DO block: a failed guard can never be followed by a surviving change even under plain `psql -f` without ON_ERROR_STOP.
DO $rollback$
DECLARE
  t record;
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 7); -- same lock as the runner: never races an apply
  IF pg_catalog.to_regnamespace('vynvori_ledger_migrations') IS NULL OR NOT EXISTS (SELECT 1 FROM vynvori_ledger_migrations.applied WHERE file = '0013_reopen_and_enable_always.sql') THEN
    RAISE EXCEPTION '0013_reopen_and_enable_always is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_ledger_migrations.applied WHERE file > '0013_reopen_and_enable_always.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later ledger migration is applied; roll it back first';
  END IF;
  IF pg_catalog.to_regprocedure('vynvori_ledger.ledger_package_events_bind()') IS NULL OR pg_catalog.to_regclass('vynvori_ledger.ledger_package_events') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger g WHERE g.tgrelid = pg_catalog.to_regclass('vynvori_ledger.ledger_package_events') AND g.tgname = 'ledger_package_events_bind' AND NOT g.tgisinternal) THEN
    RAISE EXCEPTION 'schema drift: 0013 is journaled but an object is missing';
  END IF;
  LOCK TABLE vynvori_ledger.ledger_package_events IN ACCESS EXCLUSIVE MODE;
  -- ---- the 0007 body, verbatim from 0007_refinement_slots.sql ----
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
                   AND e.entry_kind = 'release' AND e.evidence_kind = 'verified_zero_charge_failure') THEN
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
  -- ---- the default firing mode, as 0002 to 0012 created every trigger ----
  FOR t IN SELECT n.nspname::text AS sch, c.relname::text AS tbl, g.tgname::text AS name
             FROM pg_catalog.pg_trigger g JOIN pg_catalog.pg_class c ON c.oid = g.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relnamespace = pg_catalog.to_regnamespace('vynvori_ledger') AND NOT g.tgisinternal
            ORDER BY c.relname, g.tgname LOOP
    EXECUTE pg_catalog.format('ALTER TABLE %I.%I ENABLE TRIGGER %I', t.sch, t.tbl, t.name);
  END LOOP;
  DELETE FROM vynvori_ledger_migrations.applied WHERE file = '0013_reopen_and_enable_always.sql';
END
$rollback$;
