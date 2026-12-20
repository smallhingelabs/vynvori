-- ROLLBACK for 0004_production_job_guards.sql (M5 S6, ADR-0031 S6 addendum). NOT executed by any runner; an operator runs it by hand on a
-- disposable database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It refuses while a later production migration is applied, while ANY row exists in a table 0004 created (QA decisions, holds, releases
-- and bindings are evidence: restored from backup, never dropped), while any job is in a state 0001 does not allow, and while any history
-- row carries a 0004 column. Otherwise it drops exactly what 0004 created, restores the three 0001 function bodies byte for byte, restores
-- the 0001 CHECKs, drops the three added history columns, returns the 0001 triggers to ENABLE (origin) and removes only its own journal row,
-- so 0001 to 0003 and their data are untouched and 0004 stays re-appliable (up, down, up). Guard and DDL are ONE statement, so a failed
-- guard can never be followed by a surviving DROP even under plain `psql -f`. Explicit drops, no CASCADE.
DO $rollback$
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'refusing rollback: run it under READ COMMITTED';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 6); -- same lock as the runner: never races an apply
  IF pg_catalog.to_regnamespace('vynvori_production_migrations') IS NULL
     OR NOT EXISTS (SELECT 1 FROM vynvori_production_migrations.applied WHERE file = '0004_production_job_guards.sql') THEN
    RAISE EXCEPTION 'refusing rollback: 0004_production_job_guards.sql is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_production_migrations.applied WHERE file > '0004_production_job_guards.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later production migration is still applied; roll it back first';
  END IF;
  LOCK TABLE vynvori_production.production_jobs, vynvori_production.production_job_transitions, vynvori_production.production_job_bindings,
             vynvori_production.production_qa_policies, vynvori_production.qa_decisions, vynvori_production.qa_approval_invalidations,
             vynvori_production.customer_proof_approvals, vynvori_production.production_holds, vynvori_production.production_hold_lifts,
             vynvori_production.partner_releases IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_production.production_job_bindings) OR EXISTS (SELECT 1 FROM vynvori_production.production_qa_policies)
     OR EXISTS (SELECT 1 FROM vynvori_production.qa_decisions) OR EXISTS (SELECT 1 FROM vynvori_production.qa_approval_invalidations)
     OR EXISTS (SELECT 1 FROM vynvori_production.customer_proof_approvals) OR EXISTS (SELECT 1 FROM vynvori_production.production_holds)
     OR EXISTS (SELECT 1 FROM vynvori_production.production_hold_lifts) OR EXISTS (SELECT 1 FROM vynvori_production.partner_releases) THEN
    RAISE EXCEPTION 'refusing rollback: production QA, hold or release evidence exists; restore from backup instead of dropping it';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_production.production_jobs WHERE state NOT IN ('pending_asset_verification', 'cancelled_before_release', 'production_exception'))
     OR EXISTS (SELECT 1 FROM vynvori_production.production_job_transitions
                 WHERE command IS NOT NULL OR actor_user_id IS NOT NULL OR evidence_ref IS NOT NULL
                    OR to_state NOT IN ('pending_asset_verification', 'cancelled_before_release', 'production_exception')) THEN
    RAISE EXCEPTION 'refusing rollback: a job or its history uses a 0004 state or column; restore from backup instead';
  END IF;
  DROP FUNCTION vynvori_production.release_production_job_to_partner(uuid, uuid, text, text, uuid, text, timestamptz, integer, jsonb, integer, jsonb, boolean);
  DROP FUNCTION vynvori_production.lock_production_job_for_release(uuid);
  DROP FUNCTION vynvori_production.cancel_production_job_before_release(uuid, text, uuid);
  DROP FUNCTION vynvori_production.mark_production_exception(uuid, text, uuid, text);
  DROP FUNCTION vynvori_production.record_qa_decision(uuid, uuid, uuid, text, timestamptz, integer, text, text, text, text, uuid, text, text, text, text, text, text[]);
  DROP FUNCTION vynvori_production.lift_production_hold(uuid, uuid, text, text, text);
  DROP FUNCTION vynvori_production.place_production_hold(uuid, text, uuid, text, text, text, text, text, uuid, text);
  DROP FUNCTION vynvori_production.set_production_qa_policy(uuid, integer, uuid);
  DROP FUNCTION vynvori_production.record_customer_proof_approval(uuid, uuid, uuid, text);
  DROP FUNCTION vynvori_production.record_production_rerender(uuid, uuid, uuid, text);
  DROP FUNCTION vynvori_production.record_production_preflight(uuid, text, text, uuid, uuid, text, text);
  DROP FUNCTION vynvori_production.production_binding_check(uuid, uuid, uuid);
  DROP FUNCTION vynvori_production.start_production_preflight(uuid, text);
  -- restore the three 0001 bodies BEFORE dropping the core they no longer call (0001's cancel writes the history itself)
  EXECUTE $restore$CREATE OR REPLACE FUNCTION vynvori_production.check_job_update() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE owner_name text := vynvori_production.function_owner('vynvori_production.cancel_production_jobs_before_release(text,text)');
BEGIN
  IF owner_name IS NULL OR owner_name <> current_user::text THEN
    RAISE EXCEPTION 'production_jobs: only cancel_production_jobs_before_release may change a job' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.id, NEW.medusa_order_id, NEW.medusa_line_item_id, NEW.owner_user_id, NEW.storefront_id, NEW.quote_id, NEW.composition_id,
      NEW.composition_version_id, NEW.scene_sha256, NEW.print_profile_id, NEW.print_profile_version, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.medusa_order_id, OLD.medusa_line_item_id, OLD.owner_user_id, OLD.storefront_id, OLD.quote_id, OLD.composition_id,
      OLD.composition_version_id, OLD.scene_sha256, OLD.print_profile_id, OLD.print_profile_version, OLD.created_at) THEN
    RAISE EXCEPTION 'production_jobs: only the state may change' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT (OLD.state = 'pending_asset_verification' AND NEW.state = 'cancelled_before_release') THEN
    RAISE EXCEPTION 'production_jobs: illegal transition % -> %', OLD.state, NEW.state USING ERRCODE = 'check_violation';
  END IF;
  NEW.state_at := now();
  RETURN NEW;
END
$fn$;
$restore$;
  EXECUTE $restore$CREATE OR REPLACE FUNCTION vynvori_production.check_transition_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  -- Birth rows (from_state NULL) only from intake; every other row only from cancel (security review L3: two owners never forge
  -- each other's history). A NULL owner (function missing) never matches, so the guard fails closed.
  IF (NEW.from_state IS NULL AND current_user::text IS DISTINCT FROM vynvori_production.function_owner('vynvori_production.intake_production_job(uuid,text,text,uuid,text,uuid,uuid,uuid,text,text,text)'))
     OR (NEW.from_state IS NOT NULL AND current_user::text IS DISTINCT FROM vynvori_production.function_owner('vynvori_production.cancel_production_jobs_before_release(text,text)')) THEN
    RAISE EXCEPTION 'production_job_transitions: only the production functions record history' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$fn$;
$restore$;
  EXECUTE $restore$CREATE OR REPLACE FUNCTION vynvori_production.cancel_production_jobs_before_release(p_medusa_order_id text, p_reason text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE moved integer;
BEGIN
  IF p_reason IS NULL OR p_reason !~ '^[A-Z][A-Z0-9_]{1,63}$' THEN
    RAISE EXCEPTION 'cancel_production_jobs_before_release: a coarse reason is required' USING ERRCODE = 'check_violation';
  END IF;
  WITH changed AS (
    UPDATE vynvori_production.production_jobs j SET state = 'cancelled_before_release', state_reason = p_reason
     WHERE j.medusa_order_id = p_medusa_order_id AND j.state = 'pending_asset_verification'
    RETURNING j.id
  ), logged AS (
    INSERT INTO vynvori_production.production_job_transitions (production_job_id, from_state, to_state, reason)
    SELECT c.id, 'pending_asset_verification', 'cancelled_before_release', p_reason FROM changed c
    RETURNING 1
  )
  SELECT count(*)::integer INTO moved FROM logged;
  RETURN moved;
END
$fn$;
$restore$;
  DROP FUNCTION vynvori_production.check_code(text);
  DROP FUNCTION vynvori_production.lock_production_job(uuid);
  DROP FUNCTION vynvori_production.apply_production_transition(uuid, text, text, text, uuid, text);
  DROP TABLE vynvori_production.partner_releases; -- their triggers go with them
  DROP TABLE vynvori_production.production_hold_lifts;
  DROP TABLE vynvori_production.production_holds;
  DROP TABLE vynvori_production.customer_proof_approvals;
  DROP TABLE vynvori_production.qa_approval_invalidations;
  DROP TABLE vynvori_production.qa_decisions;
  DROP TABLE vynvori_production.production_qa_policies;
  DROP TABLE vynvori_production.production_job_bindings;
  DROP FUNCTION vynvori_production.check_production_writer();
  DROP FUNCTION vynvori_production.production_job_on_hold(uuid);
  DROP FUNCTION vynvori_production.production_customer_approval_missing(uuid);
  DROP FUNCTION vynvori_production.production_valid_approvals(uuid);
  DROP FUNCTION vynvori_production.production_required_approvals(uuid);
  DROP FUNCTION vynvori_production.production_current_binding_seq(uuid);
  DROP FUNCTION vynvori_production.plane_e_edge(text, text);
  ALTER TABLE vynvori_production.production_job_transitions DROP COLUMN evidence_ref, DROP COLUMN actor_user_id, DROP COLUMN command;
  ALTER TABLE vynvori_production.production_job_transitions DROP CONSTRAINT production_job_transitions_to_state_check;
  ALTER TABLE vynvori_production.production_job_transitions ADD CONSTRAINT production_job_transitions_to_state_check
    CHECK (to_state IN ('pending_asset_verification', 'cancelled_before_release', 'production_exception'));
  ALTER TABLE vynvori_production.production_jobs DROP CONSTRAINT production_jobs_reason;
  ALTER TABLE vynvori_production.production_jobs ADD CONSTRAINT production_jobs_reason CHECK ((state = 'pending_asset_verification') = (state_reason IS NULL));
  ALTER TABLE vynvori_production.production_jobs DROP CONSTRAINT production_jobs_state_check;
  ALTER TABLE vynvori_production.production_jobs ADD CONSTRAINT production_jobs_state_check
    CHECK (state IN ('pending_asset_verification', 'cancelled_before_release', 'production_exception'));
  ALTER TABLE vynvori_production.production_jobs ENABLE TRIGGER production_jobs_insert, ENABLE TRIGGER production_jobs_update,
    ENABLE TRIGGER production_jobs_no_delete, ENABLE TRIGGER production_jobs_no_truncate;
  ALTER TABLE vynvori_production.production_job_transitions ENABLE TRIGGER production_job_transitions_insert,
    ENABLE TRIGGER production_job_transitions_immutable, ENABLE TRIGGER production_job_transitions_no_truncate;
  DELETE FROM vynvori_production_migrations.applied WHERE file = '0004_production_job_guards.sql';
END
$rollback$;
