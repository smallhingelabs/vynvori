-- 0005_notifications (ADR-0027, M8a SA5). Customer notices: the transactional outbox, the append-only delivery-attempt log, the in-app notice
-- read model and the staff log read, plus the narrow SECURITY DEFINER functions that are the ONLY way any of it is written or read.
-- Additive: creates objects in vynvori_support only (schema from 0001; staff tables from 0002; case tables from 0003). The ONLY change to an
-- object of an earlier migration is one AFTER INSERT trigger on case_events (the rollback drops it). It reads no other journal and writes
-- nowhere else. No GRANT, no role, no owner change, no row inserted; the only REVOKEs are function-level FROM PUBLIC. A notice NEVER moves
-- money, a slot, a package or a hold: nothing here takes an amount except the three integers a verified-outcome notice REPORTS.
--
-- Numbering: this is journal 0005. 0004 is allocated to SA4 (policy versions) and is deliberately not required: nothing here reads a policy
-- table. The founder values this step needs (retry count, stale-notice cut-off) are ARGUMENTS of the functions below, so unset means no retry
-- and no stale finding, and the SA4 approved policy version is what a caller reads them from.
--
-- Privilege model B (ADR-0021 / SA2 / SA3 pattern). Both tables accept an INSERT only while current_user is the OWNER of one of the notice
-- command functions (compared by name through pg_get_userbyid), so a role that merely holds INSERT, pg_write_all_data or superuser is rejected
-- once the functions are re-owned to the dedicated NOLOGIN owner. Both tables are append-only for everyone (UPDATE, DELETE and TRUNCATE are
-- rejected). A consistency trigger re-derives every outbox row from the case it belongs to, so no code path (not even a future one) can write
-- a notice to anyone but the case owner, for a template that does not fit the case kind or the case event, or with a mismatched class or amounts.
-- All guards are ENABLE ALWAYS.
--
-- Decisions (ADR-0027 SA5 section):
--   * The case event and its notice are ONE transaction. An AFTER INSERT trigger on case_events (SECURITY DEFINER, same owner as the case
--     functions) writes the outbox row for every event that needs a customer notice, so a case is never silent and an application cannot
--     forget. If the notice cannot be written (for example the rollout did not grant the case owner role the outbox tables) the case command
--     FAILS CLOSED and nothing changes. Replays are safe because the case functions already replay without a new event.
--   * Which events notify (support_notice_auto_template): the opening of a customer-visible case (one template per case kind), an assignment
--     (case_assigned) and a state change that changes what the customer is told (case_status_changed with a customer-safe CLASS: review,
--     needs_info, next_step, closed). The class carries no decision outcome and no internal state. quarantine_review cases are staff-only and
--     never notify.
--   * The other case-bound templates are enqueued by a named SYSTEM component through support_notice_enqueue, citing an existing case event;
--     the database checks that the template fits the case kind and the event's resulting state. A reconciliation-verified notice carries the
--     customer's held, settled and released amounts and nothing else; held must equal settled plus released. Two templates (package
--     authorization receipt, remaining-slot forfeiture disclosure) belong to no case: they are rendered by the same code but have no outbox
--     path here (the intent contract is case-bound); ADR-0027 records the gap.
--   * Delivery state is DERIVED from the append-only attempt log (no attempt is `queued`). A transport attempt is two rows: a `queued` claim
--     committed BEFORE the transport is called, then the result. A claim whose result never arrives stays `queued` and is never sent again by
--     code (no uncontrolled retry); the stale finder reports it. `failed` with reason transport_rejected may be re-claimed only while the caller
--     passes a retry count (founder value 10) that is not yet used up; `outcome_unknown` and `poison_intent` are never retried.
--   * No numeric business value is stored or defaulted anywhere in this migration.

-- ---- pure helpers (IMMUTABLE, no table access; PUBLIC EXECUTE on purpose because CHECK constraints evaluate them as the writer) ----
CREATE FUNCTION vynvori_support.support_notice_template_keys() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT ARRAY['artifact_persistence_failure','case_assigned','case_created','case_remedied','case_status_changed','closure_pending','closure_verified','final_delivered',
               'objective_nonconformance_decision','package_authorization_receipt','provider_unknown_under_reconciliation','reconciliation_resolved_verified',
               'remaining_slot_forfeiture_disclosed','route_qualification_revoked','slot_partial_failure']::text[]
$fn$;

-- Templates that belong to a case (an outbox row exists only for these). package_authorization_receipt and remaining_slot_forfeiture_disclosed do not.
CREATE FUNCTION vynvori_support.support_notice_case_template_keys() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT ARRAY['artifact_persistence_failure','case_assigned','case_created','case_remedied','case_status_changed','closure_pending','closure_verified','final_delivered',
               'objective_nonconformance_decision','provider_unknown_under_reconciliation','reconciliation_resolved_verified','route_qualification_revoked','slot_partial_failure']::text[]
$fn$;

-- Templates a named system component enqueues explicitly (the rest are written by the case-event trigger).
CREATE FUNCTION vynvori_support.support_notice_explicit_template_keys() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT ARRAY['case_remedied','closure_pending','closure_verified','final_delivered','objective_nonconformance_decision','reconciliation_resolved_verified']::text[]
$fn$;

CREATE FUNCTION vynvori_support.support_notice_classes() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT ARRAY['closed','needs_info','next_step','not_upheld','review','upheld']::text[]
$fn$;

CREATE FUNCTION vynvori_support.support_notice_delivery_states() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT ARRAY['delivered','failed','not_configured','queued','sent']::text[]
$fn$;

CREATE FUNCTION vynvori_support.support_notice_template_version() RETURNS integer LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT 1
$fn$;

-- What the customer is told, as a class of case states. Total over the ten case states; mirrors CUSTOMER_CASE_MESSAGES in support-cases.ts
-- (a test compares the two). 'received' never appears as a status change.
CREATE FUNCTION vynvori_support.support_notice_state_class(p_state text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT CASE p_state
    WHEN 'open' THEN 'received' WHEN 'triaged' THEN 'received' WHEN 'assigned' THEN 'received'
    WHEN 'under_review' THEN 'review' WHEN 'reconciling' THEN 'review'
    WHEN 'awaiting_customer' THEN 'needs_info'
    WHEN 'remedy_pending' THEN 'next_step'
    WHEN 'resolved_upheld' THEN 'closed' WHEN 'resolved_not_upheld' THEN 'closed' WHEN 'resolved_no_action' THEN 'closed'
    ELSE NULL
  END
$fn$;

-- The notice an opened case sends, by kind. quarantine_review is staff-only: NULL.
CREATE FUNCTION vynvori_support.support_notice_open_template(p_kind text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT CASE p_kind
    WHEN 'quality_issue' THEN 'case_created'
    WHEN 'provider_unknown' THEN 'provider_unknown_under_reconciliation'
    WHEN 'persistence_failure' THEN 'artifact_persistence_failure'
    WHEN 'route_revoked' THEN 'route_qualification_revoked'
    WHEN 'bundle_partial' THEN 'slot_partial_failure'
    ELSE NULL
  END
$fn$;

-- The template a case event produces by itself, or NULL. Staff-only kinds never notify; a customer reply (evidence_added) never notifies.
CREATE FUNCTION vynvori_support.support_notice_auto_template(p_kind text, p_event_kind text, p_from_state text, p_to_state text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT CASE
    WHEN p_kind IS NULL OR p_kind = 'quarantine_review' THEN NULL
    WHEN p_event_kind = 'opened' THEN vynvori_support.support_notice_open_template(p_kind)
    WHEN p_event_kind = 'assigned' THEN 'case_assigned'
    WHEN p_event_kind = 'state_changed' AND vynvori_support.support_notice_state_class(p_from_state) IS DISTINCT FROM vynvori_support.support_notice_state_class(p_to_state) THEN 'case_status_changed'
    ELSE NULL
  END
$fn$;

-- Does a template make sense for this kind of case? A quality-issue notice never goes to a route-loss case, and so on.
CREATE FUNCTION vynvori_support.support_notice_template_fits_kind(p_template text, p_kind text) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT CASE p_template
    WHEN 'case_created' THEN p_kind = 'quality_issue'
    WHEN 'slot_partial_failure' THEN p_kind = 'bundle_partial'
    WHEN 'provider_unknown_under_reconciliation' THEN p_kind = 'provider_unknown'
    WHEN 'artifact_persistence_failure' THEN p_kind = 'persistence_failure'
    WHEN 'route_qualification_revoked' THEN p_kind = 'route_revoked'
    WHEN 'reconciliation_resolved_verified' THEN p_kind IN ('provider_unknown', 'persistence_failure')
    WHEN 'case_assigned' THEN p_kind <> 'quarantine_review'
    WHEN 'case_status_changed' THEN p_kind <> 'quarantine_review'
    WHEN 'case_remedied' THEN p_kind <> 'quarantine_review'
    WHEN 'objective_nonconformance_decision' THEN p_kind <> 'quarantine_review'
    WHEN 'final_delivered' THEN p_kind <> 'quarantine_review'
    WHEN 'closure_pending' THEN p_kind <> 'quarantine_review'
    WHEN 'closure_verified' THEN p_kind <> 'quarantine_review'
    ELSE false
  END
$fn$;

-- For an explicitly enqueued notice: the case state the cited event produced must fit the claim the notice makes (proposed; SA7 and SA8 may refine it in the ADR).
CREATE FUNCTION vynvori_support.support_notice_template_fits_state(p_template text, p_to_state text) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT CASE p_template
    WHEN 'reconciliation_resolved_verified' THEN p_to_state IN ('under_review','remedy_pending','resolved_upheld','resolved_not_upheld','resolved_no_action')
    WHEN 'objective_nonconformance_decision' THEN p_to_state IN ('resolved_upheld','resolved_not_upheld')
    WHEN 'case_remedied' THEN p_to_state = 'resolved_upheld'
    WHEN 'final_delivered' THEN p_to_state IN ('resolved_upheld','resolved_not_upheld','resolved_no_action')
    WHEN 'closure_pending' THEN p_to_state IN ('reconciling','remedy_pending')
    WHEN 'closure_verified' THEN p_to_state IN ('resolved_upheld','resolved_not_upheld','resolved_no_action')
    ELSE false
  END
$fn$;

-- The customer-safe class a notice carries (NULL when the template needs none). A decision notice carries the outcome the customer is entitled to
-- see; a status notice carries the class of the new state; nothing else about the case state is ever copied.
CREATE FUNCTION vynvori_support.support_notice_class_for(p_template text, p_to_state text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT CASE p_template
    WHEN 'case_status_changed' THEN vynvori_support.support_notice_state_class(p_to_state)
    WHEN 'objective_nonconformance_decision' THEN CASE p_to_state WHEN 'resolved_upheld' THEN 'upheld' WHEN 'resolved_not_upheld' THEN 'not_upheld' ELSE NULL END
    ELSE NULL
  END
$fn$;

-- The attempt log is a small state machine. NULL previous means no attempt yet.
CREATE FUNCTION vynvori_support.support_notice_attempt_edge_ok(p_previous text, p_next text) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT CASE
    WHEN p_previous IS NULL THEN p_next IN ('queued', 'not_configured', 'failed')
    WHEN p_previous = 'not_configured' THEN p_next IN ('queued', 'failed')
    WHEN p_previous = 'queued' THEN p_next IN ('sent', 'delivered', 'failed')
    WHEN p_previous = 'sent' THEN p_next IN ('delivered', 'failed')
    WHEN p_previous = 'failed' THEN p_next = 'queued'
    ELSE false
  END
$fn$;

CREATE FUNCTION vynvori_support.support_notice_reason_codes() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT ARRAY['claimed','delivered_by_transport','no_transport','outcome_unknown','poison_intent','retry_claimed','sent_by_transport','transport_rejected']::text[]
$fn$;

-- ---- tables ------------------------------------------------------------------------------------------------------------------------
-- The transactional outbox. One row is one intent: (case, case event, template). Immutable: the delivery state lives in notification_attempts.
CREATE TABLE vynvori_support.support_outbox(
  notice_id uuid PRIMARY KEY,
  case_id uuid NOT NULL,
  event_seq integer NOT NULL CONSTRAINT support_outbox_event_seq CHECK (event_seq >= 1),
  template_key text NOT NULL CONSTRAINT support_outbox_template CHECK (template_key = ANY (vynvori_support.support_notice_case_template_keys())),
  template_version integer NOT NULL CONSTRAINT support_outbox_template_version CHECK (template_version >= 1),
  recipient_profile_id uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  storefront_id text NOT NULL CONSTRAINT support_outbox_storefront_shape CHECK (storefront_id ~ '^[a-z][a-z0-9-]{1,30}$'),
  notice_class text NULL CONSTRAINT support_outbox_class CHECK (notice_class = ANY (vynvori_support.support_notice_classes())),
  held_units bigint NULL CONSTRAINT support_outbox_held_bounds CHECK (held_units >= 0 AND held_units <= 9007199254740991),
  settled_units bigint NULL CONSTRAINT support_outbox_settled_bounds CHECK (settled_units >= 0 AND settled_units <= 9007199254740991),
  released_units bigint NULL CONSTRAINT support_outbox_released_bounds CHECK (released_units >= 0 AND released_units <= 9007199254740991),
  enqueued_by_kind text NOT NULL CONSTRAINT support_outbox_enqueued_by_kind CHECK (enqueued_by_kind IN ('case_event', 'system')),
  enqueued_by_ref text NOT NULL CONSTRAINT support_outbox_enqueued_by_ref_shape CHECK (enqueued_by_ref ~ '^[A-Za-z0-9._:-]{1,128}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT support_outbox_once UNIQUE (case_id, event_seq, template_key),
  CONSTRAINT support_outbox_event_fk FOREIGN KEY (case_id, event_seq) REFERENCES vynvori_support.case_events(case_id, seq) ON DELETE RESTRICT,
  -- Status and decision notices carry their class; no other template does.
  CONSTRAINT support_outbox_class_presence CHECK (
    (template_key = 'case_status_changed' AND notice_class IN ('review', 'needs_info', 'next_step', 'closed'))
    OR (template_key = 'objective_nonconformance_decision' AND notice_class IN ('upheld', 'not_upheld'))
    OR (template_key NOT IN ('case_status_changed', 'objective_nonconformance_decision') AND notice_class IS NULL)),
  -- Only a verified-outcome notice carries amounts: all three or none, and the customer's held credits are exactly what was settled plus what was released.
  CONSTRAINT support_outbox_amounts CHECK (
    (template_key = 'reconciliation_resolved_verified' AND held_units IS NOT NULL AND settled_units IS NOT NULL AND released_units IS NOT NULL AND held_units = settled_units + released_units)
    OR (template_key <> 'reconciliation_resolved_verified' AND held_units IS NULL AND settled_units IS NULL AND released_units IS NULL)),
  CONSTRAINT support_outbox_origin CHECK ((enqueued_by_kind = 'case_event') = (enqueued_by_ref = 'case_event'))
);
CREATE INDEX support_outbox_recipient ON vynvori_support.support_outbox(recipient_profile_id, created_at, notice_id);
CREATE INDEX support_outbox_case ON vynvori_support.support_outbox(case_id, event_seq);
CREATE INDEX support_outbox_age ON vynvori_support.support_outbox(created_at, notice_id);

-- The append-only delivery log. A transport attempt is a `queued` claim followed by one result row; nothing here is ever updated or deleted.
CREATE TABLE vynvori_support.notification_attempts(
  attempt_id uuid PRIMARY KEY,
  notice_id uuid NOT NULL REFERENCES vynvori_support.support_outbox(notice_id) ON DELETE RESTRICT,
  attempt_no integer NOT NULL CONSTRAINT notification_attempts_no CHECK (attempt_no >= 1),
  state text NOT NULL CONSTRAINT notification_attempts_state CHECK (state = ANY (vynvori_support.support_notice_delivery_states())),
  reason_code text NOT NULL CONSTRAINT notification_attempts_reason CHECK (reason_code = ANY (vynvori_support.support_notice_reason_codes())),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT notification_attempts_once UNIQUE (notice_id, attempt_no),
  CONSTRAINT notification_attempts_state_reason CHECK (
    (state = 'queued' AND reason_code IN ('claimed', 'retry_claimed'))
    OR (state = 'not_configured' AND reason_code = 'no_transport')
    OR (state = 'sent' AND reason_code = 'sent_by_transport')
    OR (state = 'delivered' AND reason_code = 'delivered_by_transport')
    OR (state = 'failed' AND reason_code IN ('transport_rejected', 'outcome_unknown', 'poison_intent')))
);

-- ---- guards ------------------------------------------------------------------------------------------------------------------------
-- INSERT only while current_user owns one of the notice command functions (the SECURITY DEFINER body runs as that owner). Names are compared as
-- names. The trigger refuses to run from any table but the real one (a copy attached to a TEMP table proves nothing).
CREATE FUNCTION vynvori_support.support_notice_write_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  writers text[];
BEGIN
  IF TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' OR TG_TABLE_SCHEMA <> 'vynvori_support'
     OR TG_RELID IS DISTINCT FROM pg_catalog.to_regclass('vynvori_support.' || TG_TABLE_NAME) THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  writers := CASE TG_TABLE_NAME
    WHEN 'support_outbox' THEN ARRAY['vynvori_support.support_notice_on_case_event()', 'vynvori_support.support_notice_enqueue(uuid,integer,text,text,bigint,bigint,bigint)']
    WHEN 'notification_attempts' THEN ARRAY['vynvori_support.support_notice_attempt_record(uuid,text,text,integer)']
    ELSE NULL
  END;
  IF writers IS NULL THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.unnest(writers) AS w(signature)
    WHERE current_user = pg_catalog.pg_get_userbyid((SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure(w.signature)))
  ) THEN
    RAISE EXCEPTION 'notices are written only by the notice functions' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;

-- An outbox row must be exactly what the case says. Runs for every insert, whatever function wrote it: the recipient is the case owner, the
-- brand is the case's brand, the kind is customer-visible and fits the template, and an automatic notice is the one its event produces.
CREATE FUNCTION vynvori_support.support_notice_row_check() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_owner uuid;
  v_store text;
  v_kind text;
  v_event_kind text;
  v_from text;
  v_to text;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_support.support_outbox'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT c.owner_profile_id, c.storefront_id, c.kind INTO v_owner, v_store, v_kind FROM vynvori_support.support_cases c WHERE c.case_id = NEW.case_id;
  IF NOT FOUND OR NEW.recipient_profile_id IS DISTINCT FROM v_owner OR NEW.storefront_id IS DISTINCT FROM v_store THEN
    RAISE EXCEPTION 'a notice goes to the case owner, in the brand of the case' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NOT vynvori_support.support_case_kind_is_customer_visible(v_kind) OR NOT vynvori_support.support_notice_template_fits_kind(NEW.template_key, v_kind) THEN
    RAISE EXCEPTION 'this template does not fit this case' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT e.event_kind, e.from_state, e.to_state INTO v_event_kind, v_from, v_to FROM vynvori_support.case_events e WHERE e.case_id = NEW.case_id AND e.seq = NEW.event_seq;
  IF NOT FOUND OR NEW.template_version <> vynvori_support.support_notice_template_version() THEN
    RAISE EXCEPTION 'a notice cites an existing case event and the current template version' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.enqueued_by_kind = 'case_event' THEN
    IF NEW.template_key IS DISTINCT FROM vynvori_support.support_notice_auto_template(v_kind, v_event_kind, v_from, v_to) THEN
      RAISE EXCEPTION 'an automatic notice is the one its case event produces' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  ELSE
    IF NOT (NEW.template_key = ANY (vynvori_support.support_notice_explicit_template_keys())) OR NOT vynvori_support.support_notice_template_fits_state(NEW.template_key, v_to) THEN
      RAISE EXCEPTION 'this notice does not fit the case event it cites' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  IF NEW.notice_class IS DISTINCT FROM vynvori_support.support_notice_class_for(NEW.template_key, v_to) THEN
    RAISE EXCEPTION 'the notice class must follow the case event' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;

-- An attempt continues the log of ITS notice: the next number, a legal edge, and a reason that fits where it comes from.
CREATE FUNCTION vynvori_support.support_notice_attempt_check() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_no integer;
  v_state text;
  v_reason text;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_support.notification_attempts'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT a.attempt_no, a.state, a.reason_code INTO v_no, v_state, v_reason
    FROM vynvori_support.notification_attempts a WHERE a.notice_id = NEW.notice_id ORDER BY a.attempt_no DESC LIMIT 1;
  IF NEW.attempt_no <> COALESCE(v_no, 0) + 1 OR NOT vynvori_support.support_notice_attempt_edge_ok(v_state, NEW.state) THEN
    -- serialization_failure, not an integrity error: two dispatchers that both read the same last attempt meet here, and the loser is told to start again (the command maps it to CONFLICT).
    RAISE EXCEPTION 'an attempt continues the delivery log of its notice' USING ERRCODE = 'serialization_failure';
  END IF;
  IF (NEW.reason_code = 'claimed' AND v_state IS NOT NULL AND v_state <> 'not_configured')
     OR (NEW.reason_code = 'retry_claimed' AND (v_state IS DISTINCT FROM 'failed' OR v_reason IS DISTINCT FROM 'transport_rejected'))
     OR (NEW.reason_code = 'poison_intent' AND v_state IS NOT NULL AND v_state <> 'not_configured')
     OR (NEW.reason_code IN ('transport_rejected', 'outcome_unknown') AND v_state NOT IN ('queued', 'sent'))
     OR (NEW.reason_code = 'sent_by_transport' AND v_state IS DISTINCT FROM 'queued')
     OR (NEW.reason_code = 'delivered_by_transport' AND v_state NOT IN ('queued', 'sent')) THEN
    RAISE EXCEPTION 'this reason does not fit the attempt before it' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER support_outbox_write_guard BEFORE INSERT ON vynvori_support.support_outbox FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_notice_write_guard();
CREATE TRIGGER support_outbox_zz_check BEFORE INSERT ON vynvori_support.support_outbox FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_notice_row_check();
CREATE TRIGGER support_outbox_immutable BEFORE UPDATE OR DELETE ON vynvori_support.support_outbox FOR EACH ROW EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER support_outbox_no_truncate BEFORE TRUNCATE ON vynvori_support.support_outbox FOR EACH STATEMENT EXECUTE FUNCTION vynvori_support.reject_mutation();

CREATE TRIGGER notification_attempts_write_guard BEFORE INSERT ON vynvori_support.notification_attempts FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_notice_write_guard();
CREATE TRIGGER notification_attempts_zz_check BEFORE INSERT ON vynvori_support.notification_attempts FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_notice_attempt_check();
CREATE TRIGGER notification_attempts_immutable BEFORE UPDATE OR DELETE ON vynvori_support.notification_attempts FOR EACH ROW EXECUTE FUNCTION vynvori_support.reject_mutation();
CREATE TRIGGER notification_attempts_no_truncate BEFORE TRUNCATE ON vynvori_support.notification_attempts FOR EACH STATEMENT EXECUTE FUNCTION vynvori_support.reject_mutation();

-- ---- the case-event trigger: the notice is written in the SAME statement as the event ------------------------------------------------
-- SECURITY DEFINER so that, inside it, current_user is the function owner (the same dedicated NOLOGIN owner as the case functions) and the
-- outbox guard accepts the write. It does nothing for an event that needs no notice. An event without its notice would be a silent case, so
-- a failure here aborts the whole case command (fail closed).
CREATE FUNCTION vynvori_support.support_notice_on_case_event() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_owner uuid;
  v_store text;
  v_kind text;
  v_template text;
BEGIN
  IF TG_RELID IS DISTINCT FROM 'vynvori_support.case_events'::pg_catalog.regclass OR TG_OP <> 'INSERT' OR TG_WHEN <> 'AFTER' OR TG_LEVEL <> 'ROW' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT c.owner_profile_id, c.storefront_id, c.kind INTO v_owner, v_store, v_kind FROM vynvori_support.support_cases c WHERE c.case_id = NEW.case_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a case event without its case' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  v_template := vynvori_support.support_notice_auto_template(v_kind, NEW.event_kind, NEW.from_state, NEW.to_state);
  IF v_template IS NULL THEN RETURN NULL; END IF;
  INSERT INTO vynvori_support.support_outbox(notice_id, case_id, event_seq, template_key, template_version, recipient_profile_id, storefront_id, notice_class,
                                             held_units, settled_units, released_units, enqueued_by_kind, enqueued_by_ref)
    VALUES (pg_catalog.gen_random_uuid(), NEW.case_id, NEW.seq, v_template, vynvori_support.support_notice_template_version(), v_owner, v_store,
            vynvori_support.support_notice_class_for(v_template, NEW.to_state), NULL, NULL, NULL, 'case_event', 'case_event')
    ON CONFLICT (case_id, event_seq, template_key) DO NOTHING;
  RETURN NULL;
END
$fn$;

CREATE TRIGGER case_events_zzz_notice AFTER INSERT ON vynvori_support.case_events FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_notice_on_case_event();

-- ENABLE ALWAYS: the guards also fire under session_replication_role = replica (a superuser setting that silences ordinary triggers).
ALTER TABLE vynvori_support.support_outbox ENABLE ALWAYS TRIGGER support_outbox_write_guard;
ALTER TABLE vynvori_support.support_outbox ENABLE ALWAYS TRIGGER support_outbox_zz_check;
ALTER TABLE vynvori_support.support_outbox ENABLE ALWAYS TRIGGER support_outbox_immutable;
ALTER TABLE vynvori_support.support_outbox ENABLE ALWAYS TRIGGER support_outbox_no_truncate;
ALTER TABLE vynvori_support.notification_attempts ENABLE ALWAYS TRIGGER notification_attempts_write_guard;
ALTER TABLE vynvori_support.notification_attempts ENABLE ALWAYS TRIGGER notification_attempts_zz_check;
ALTER TABLE vynvori_support.notification_attempts ENABLE ALWAYS TRIGGER notification_attempts_immutable;
ALTER TABLE vynvori_support.notification_attempts ENABLE ALWAYS TRIGGER notification_attempts_no_truncate;
ALTER TABLE vynvori_support.case_events ENABLE ALWAYS TRIGGER case_events_zzz_notice;

-- ---- system enqueue ------------------------------------------------------------------------------------------------------------------
-- A named server component enqueues a notice that a case event alone does not imply (a verified outcome, a remedy, a closure). It cites an
-- EXISTING case event; the recipient and the brand come from the case row, never from the caller. Idempotent on (case, event, template): a
-- replay with the same amounts returns the same notice, different amounts are IDEMPOTENCY_CONFLICT, and an out-of-order arrival simply works
-- (there is no ordering requirement between events). Only malformed input raises (22023).
CREATE FUNCTION vynvori_support.support_notice_enqueue(p_case_id uuid, p_event_seq integer, p_template_key text, p_actor text, p_held bigint, p_settled bigint, p_released bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_owner uuid;
  v_store text;
  v_kind text;
  v_to text;
  v_existing vynvori_support.support_outbox%ROWTYPE;
  v_notice uuid := pg_catalog.gen_random_uuid();
BEGIN
  IF p_case_id IS NULL OR p_event_seq IS NULL OR p_template_key IS NULL OR p_actor IS NULL OR p_event_seq < 1
     OR NOT (p_template_key = ANY (vynvori_support.support_notice_explicit_template_keys())) OR p_actor !~ '^[a-z][A-Za-z0-9._:-]{0,127}$' OR p_actor = 'case_event'
     OR ((p_held IS NULL) <> (p_settled IS NULL)) OR ((p_held IS NULL) <> (p_released IS NULL))
     OR (p_template_key = 'reconciliation_resolved_verified') = (p_held IS NULL)
     OR (p_held IS NOT NULL AND (p_held < 0 OR p_settled < 0 OR p_released < 0 OR p_held > 9007199254740991 OR p_settled > 9007199254740991 OR p_released > 9007199254740991
                                 OR p_held <> p_settled + p_released)) THEN
    RAISE EXCEPTION 'malformed notice request' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT c.owner_profile_id, c.storefront_id, c.kind INTO v_owner, v_store, v_kind FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id;
  IF NOT FOUND OR NOT vynvori_support.support_case_kind_is_customer_visible(v_kind) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_FOUND');
  END IF;
  SELECT e.to_state INTO v_to FROM vynvori_support.case_events e WHERE e.case_id = p_case_id AND e.seq = p_event_seq;
  IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_FOUND'); END IF;
  IF NOT vynvori_support.support_notice_template_fits_kind(p_template_key, v_kind) OR NOT vynvori_support.support_notice_template_fits_state(p_template_key, v_to) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'TEMPLATE_MISMATCH');
  END IF;
  INSERT INTO vynvori_support.support_outbox(notice_id, case_id, event_seq, template_key, template_version, recipient_profile_id, storefront_id, notice_class,
                                             held_units, settled_units, released_units, enqueued_by_kind, enqueued_by_ref)
    VALUES (v_notice, p_case_id, p_event_seq, p_template_key, vynvori_support.support_notice_template_version(), v_owner, v_store,
            vynvori_support.support_notice_class_for(p_template_key, v_to), p_held, p_settled, p_released, 'system', p_actor)
    ON CONFLICT (case_id, event_seq, template_key) DO NOTHING;
  IF FOUND THEN
    RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'noticeId', v_notice, 'replayed', false);
  END IF;
  SELECT * INTO v_existing FROM vynvori_support.support_outbox o WHERE o.case_id = p_case_id AND o.event_seq = p_event_seq AND o.template_key = p_template_key;
  IF v_existing.held_units IS DISTINCT FROM p_held OR v_existing.settled_units IS DISTINCT FROM p_settled OR v_existing.released_units IS DISTINCT FROM p_released THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'IDEMPOTENCY_CONFLICT');
  END IF;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'noticeId', v_existing.notice_id, 'replayed', true);
END
$fn$;

-- ---- attempts --------------------------------------------------------------------------------------------------------------------------
-- Record one step of a notice's delivery. The database decides what is legal (see support_notice_attempt_edge_ok and the attempt check
-- trigger); this function adds the one rule that needs a caller value: a `transport_rejected` failure may be claimed again only while the
-- number of claims is below 1 + p_retry_limit, and a NULL limit (founder value 10 unset) allows no retry at all. Two dispatchers racing for
-- one claim: one inserts, the other meets the unique (notice, attempt number) and gets CONFLICT. Never an exception for a business refusal.
CREATE FUNCTION vynvori_support.support_notice_attempt_record(p_notice_id uuid, p_state text, p_reason text, p_retry_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_no integer;
  v_state text;
  v_reason text;
  v_claims integer;
BEGIN
  IF p_notice_id IS NULL OR p_state IS NULL OR p_reason IS NULL OR NOT (p_state = ANY (vynvori_support.support_notice_delivery_states()))
     OR NOT (p_reason = ANY (vynvori_support.support_notice_reason_codes())) OR (p_retry_limit IS NOT NULL AND (p_retry_limit < 1 OR p_retry_limit > 2147483646)) THEN
    RAISE EXCEPTION 'malformed attempt' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vynvori_support.support_outbox o WHERE o.notice_id = p_notice_id) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_FOUND');
  END IF;
  SELECT a.attempt_no, a.state, a.reason_code INTO v_no, v_state, v_reason
    FROM vynvori_support.notification_attempts a WHERE a.notice_id = p_notice_id ORDER BY a.attempt_no DESC LIMIT 1;
  IF NOT vynvori_support.support_notice_attempt_edge_ok(v_state, p_state) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_ALLOWED', 'currentState', COALESCE(v_state, 'queued'));
  END IF;
  IF p_reason = 'retry_claimed' THEN
    SELECT pg_catalog.count(*) INTO v_claims FROM vynvori_support.notification_attempts a WHERE a.notice_id = p_notice_id AND a.state = 'queued';
    IF p_retry_limit IS NULL OR v_claims >= 1 + p_retry_limit THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'RETRY_NOT_ALLOWED', 'currentState', v_state);
    END IF;
  END IF;
  IF (p_reason = 'claimed' AND v_state IS NOT NULL AND v_state <> 'not_configured')
     OR (p_reason = 'retry_claimed' AND (v_state IS DISTINCT FROM 'failed' OR v_reason IS DISTINCT FROM 'transport_rejected'))
     OR (p_reason = 'poison_intent' AND v_state IS NOT NULL AND v_state <> 'not_configured')
     OR (p_reason IN ('transport_rejected', 'outcome_unknown') AND v_state NOT IN ('queued', 'sent'))
     OR (p_reason = 'sent_by_transport' AND v_state IS DISTINCT FROM 'queued')
     OR (p_reason = 'delivered_by_transport' AND v_state NOT IN ('queued', 'sent'))
     OR NOT ((p_state = 'queued' AND p_reason IN ('claimed', 'retry_claimed')) OR (p_state = 'not_configured' AND p_reason = 'no_transport') OR (p_state = 'sent' AND p_reason = 'sent_by_transport')
             OR (p_state = 'delivered' AND p_reason = 'delivered_by_transport') OR (p_state = 'failed' AND p_reason IN ('transport_rejected', 'outcome_unknown', 'poison_intent'))) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_ALLOWED', 'currentState', COALESCE(v_state, 'queued'));
  END IF;
  BEGIN
    INSERT INTO vynvori_support.notification_attempts(attempt_id, notice_id, attempt_no, state, reason_code)
      VALUES (pg_catalog.gen_random_uuid(), p_notice_id, COALESCE(v_no, 0) + 1, p_state, p_reason);
  EXCEPTION WHEN unique_violation OR serialization_failure THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'CONFLICT');
  END;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'attemptNo', COALESCE(v_no, 0) + 1, 'state', p_state);
END
$fn$;

-- The dispatcher's work list: notices whose latest attempt allows another one. Oldest first, a required page size, no cursor (a notice leaves
-- the list the moment it is claimed or recorded). Without a transport only never-attempted notices are listed (so `not_configured` is recorded
-- once and the loop ends); with one, `not_configured` notices and retryable rejections are listed too. System plane: the recipient id is needed
-- to hand the intent to the transport; no content is read or stored here.
CREATE FUNCTION vynvori_support.support_notice_pending(p_transport boolean, p_retry_limit integer, p_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_items jsonb;
BEGIN
  IF p_transport IS NULL OR p_limit IS NULL OR p_limit < 1 OR p_limit > 2147483646 OR (p_retry_limit IS NOT NULL AND (p_retry_limit < 1 OR p_retry_limit > 2147483646)) THEN
    RAISE EXCEPTION 'malformed notice query' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT COALESCE(pg_catalog.jsonb_agg(row_json ORDER BY created_at, notice_id), '[]'::jsonb) INTO v_items FROM (
    SELECT o.created_at, o.notice_id, pg_catalog.jsonb_build_object('noticeId', o.notice_id, 'caseId', o.case_id, 'eventSeq', o.event_seq, 'templateKey', o.template_key,
             'templateVersion', o.template_version, 'noticeClass', o.notice_class, 'heldUnits', o.held_units, 'settledUnits', o.settled_units, 'releasedUnits', o.released_units,
             'recipientProfileId', o.recipient_profile_id, 'storefrontId', o.storefront_id, 'latestState', l.state, 'createdAt', vynvori_support.support_ts(o.created_at)) AS row_json
      FROM vynvori_support.support_outbox o
      LEFT JOIN LATERAL (SELECT a.state, a.reason_code FROM vynvori_support.notification_attempts a WHERE a.notice_id = o.notice_id ORDER BY a.attempt_no DESC LIMIT 1) l ON true
     WHERE l.state IS NULL
        OR (p_transport AND l.state = 'not_configured')
        OR (p_transport AND p_retry_limit IS NOT NULL AND l.state = 'failed' AND l.reason_code = 'transport_rejected'
            AND (SELECT pg_catalog.count(*) FROM vynvori_support.notification_attempts q WHERE q.notice_id = o.notice_id AND q.state = 'queued') < 1 + p_retry_limit)
     ORDER BY o.created_at, o.notice_id LIMIT p_limit) page;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'items', v_items);
END
$fn$;

-- ---- reads ----------------------------------------------------------------------------------------------------------------------------
-- The in-app notice read model. Owner only (the owner predicate is the only access rule; never the host). Optionally one case. A foreign or absent
-- case id yields an empty page, the same as a case without notices. The shape is an allow-list: no recipient, no actor, no delivery state, no
-- attempt, no event number. Newest first, keyset-paged on (created_at, notice_id); a notice exists for every case event that needed one, so
-- `not_configured` (no channel) never hides it.
CREATE FUNCTION vynvori_support.support_notice_customer_list(p_owner uuid, p_case_id uuid, p_after_created text, p_after_id uuid, p_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_after timestamptz;
  v_items jsonb;
  v_next jsonb := NULL;
  v_count integer;
BEGIN
  IF p_owner IS NULL OR p_limit IS NULL OR p_limit < 1 OR p_limit > 2147483646 OR ((p_after_created IS NULL) <> (p_after_id IS NULL)) THEN
    RAISE EXCEPTION 'malformed notice query' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_after_created IS NOT NULL THEN
    BEGIN
      v_after := p_after_created::timestamptz;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'malformed notice cursor' USING ERRCODE = 'invalid_parameter_value';
    END;
  END IF;
  SELECT pg_catalog.jsonb_agg(row_json ORDER BY created_at DESC, notice_id DESC), pg_catalog.count(*) INTO v_items, v_count FROM (
    SELECT o.created_at, o.notice_id, pg_catalog.jsonb_build_object('noticeId', o.notice_id, 'caseId', o.case_id, 'templateKey', o.template_key, 'templateVersion', o.template_version,
             'noticeClass', o.notice_class, 'heldUnits', o.held_units, 'settledUnits', o.settled_units, 'releasedUnits', o.released_units, 'storefrontId', o.storefront_id,
             'createdAt', vynvori_support.support_ts(o.created_at)) AS row_json
      FROM vynvori_support.support_outbox o
     WHERE o.recipient_profile_id = p_owner AND (p_case_id IS NULL OR o.case_id = p_case_id) AND (v_after IS NULL OR (o.created_at, o.notice_id) < (v_after, p_after_id))
     ORDER BY o.created_at DESC, o.notice_id DESC LIMIT p_limit + 1) page;
  v_items := COALESCE(v_items, '[]'::jsonb);
  IF v_count > p_limit THEN
    v_items := v_items - p_limit;
    v_next := pg_catalog.jsonb_build_object('createdAt', v_items -> (p_limit - 1) ->> 'createdAt', 'noticeId', v_items -> (p_limit - 1) ->> 'noticeId');
  END IF;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'items', v_items, 'next', v_next);
END
$fn$;

-- Staff read of one case's notices and their attempt logs (`case:read`, brand-scoped, the case owner may not read their own, audited like every read).
-- Metadata only: it carries no recipient, no content and no secret.
CREATE FUNCTION vynvori_support.support_notice_staff_log(p_actor uuid, p_case_id uuid, p_storefront text, p_correlation text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_gate record;
  v_exists boolean;
  v_items jsonb;
BEGIN
  IF p_actor IS NULL OR p_case_id IS NULL OR p_storefront IS NULL OR p_storefront !~ '^[a-z][a-z0-9-]{1,30}$'
     OR (p_correlation IS NOT NULL AND p_correlation !~ '^[A-Za-z0-9._:-]{1,128}$') THEN
    RAISE EXCEPTION 'malformed notice query' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO v_gate FROM vynvori_support.support_case_staff_gate(p_actor, 'case:read', 'case_notices', p_case_id::text, p_case_id, p_storefront, p_correlation);
  IF NOT v_gate.g_allowed THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'DENIED'); END IF;
  SELECT EXISTS (SELECT 1 FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id AND c.storefront_id = p_storefront) INTO v_exists;
  IF NOT v_exists THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'NOT_FOUND'); END IF;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('noticeId', o.notice_id, 'eventSeq', o.event_seq, 'templateKey', o.template_key, 'templateVersion', o.template_version,
           'noticeClass', o.notice_class, 'heldUnits', o.held_units, 'settledUnits', o.settled_units, 'releasedUnits', o.released_units,
           'enqueuedByKind', o.enqueued_by_kind, 'createdAt', vynvori_support.support_ts(o.created_at),
           'deliveryState', COALESCE((SELECT a.state FROM vynvori_support.notification_attempts a WHERE a.notice_id = o.notice_id ORDER BY a.attempt_no DESC LIMIT 1), 'queued'),
           'attempts', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('attemptNo', a.attempt_no, 'state', a.state, 'reasonCode', a.reason_code,
                                    'at', vynvori_support.support_ts(a.created_at)) ORDER BY a.attempt_no)
                                   FROM vynvori_support.notification_attempts a WHERE a.notice_id = o.notice_id), '[]'::jsonb)) ORDER BY o.event_seq, o.created_at, o.notice_id), '[]'::jsonb)
    INTO v_items FROM vynvori_support.support_outbox o WHERE o.case_id = p_case_id;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'items', v_items);
END
$fn$;

-- Report-only: notices whose latest state is still queued (including never attempted), failed or not_configured and that are older than the founder's
-- cut-off at the caller's clock. Never mutates; the cut-off and the clock are required arguments (an unset cut-off means the caller does not call it).
CREATE FUNCTION vynvori_support.support_notice_find_stale(p_as_of timestamptz, p_cutoff_seconds integer, p_limit integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_items jsonb;
BEGIN
  IF p_as_of IS NULL OR p_cutoff_seconds IS NULL OR p_cutoff_seconds < 1 OR p_cutoff_seconds > 2147483646 OR p_limit IS NULL OR p_limit < 1 OR p_limit > 2147483646 THEN
    RAISE EXCEPTION 'malformed notice query' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT COALESCE(pg_catalog.jsonb_agg(row_json ORDER BY created_at, notice_id), '[]'::jsonb) INTO v_items FROM (
    SELECT o.created_at, o.notice_id, pg_catalog.jsonb_build_object('noticeId', o.notice_id, 'caseId', o.case_id, 'templateKey', o.template_key, 'storefrontId', o.storefront_id,
             'latestState', COALESCE(l.state, 'queued'),
             'ageSeconds', pg_catalog.floor(pg_catalog.date_part('epoch', p_as_of - o.created_at))::bigint) AS row_json
      FROM vynvori_support.support_outbox o
      LEFT JOIN LATERAL (SELECT a.state FROM vynvori_support.notification_attempts a WHERE a.notice_id = o.notice_id ORDER BY a.attempt_no DESC LIMIT 1) l ON true
     WHERE COALESCE(l.state, 'queued') IN ('queued', 'failed', 'not_configured') AND o.created_at <= p_as_of - pg_catalog.make_interval(secs => p_cutoff_seconds)
     ORDER BY o.created_at, o.notice_id LIMIT p_limit) page;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'code', 'OK', 'items', v_items);
END
$fn$;

-- ---- invariant checker (report only; never mutates) ---------------------------------------------------------------------------------
-- One row per violated invariant. `case_event_without_notice` only looks at events created after this migration was journaled: earlier events
-- were never expected to notify (no backfill, no invented notice). Needs SELECT on the support tables and on the migration journal.
CREATE FUNCTION vynvori_support.support_notice_invariant_violations() RETURNS TABLE(v_case_id uuid, v_invariant text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT o.case_id, 'notice_goes_to_case_owner' FROM vynvori_support.support_outbox o JOIN vynvori_support.support_cases c ON c.case_id = o.case_id
    WHERE o.recipient_profile_id <> c.owner_profile_id OR o.storefront_id <> c.storefront_id
  UNION ALL
  SELECT o.case_id, 'notice_fits_its_event' FROM vynvori_support.support_outbox o
    JOIN vynvori_support.support_cases c ON c.case_id = o.case_id JOIN vynvori_support.case_events e ON e.case_id = o.case_id AND e.seq = o.event_seq
    WHERE NOT vynvori_support.support_notice_template_fits_kind(o.template_key, c.kind)
       OR (o.enqueued_by_kind = 'case_event' AND o.template_key IS DISTINCT FROM vynvori_support.support_notice_auto_template(c.kind, e.event_kind, e.from_state, e.to_state))
       OR (o.enqueued_by_kind = 'system' AND NOT vynvori_support.support_notice_template_fits_state(o.template_key, e.to_state))
       OR o.notice_class IS DISTINCT FROM vynvori_support.support_notice_class_for(o.template_key, e.to_state)
  UNION ALL
  SELECT o.case_id, 'attempt_log_gapless' FROM vynvori_support.support_outbox o
    WHERE EXISTS (SELECT 1 FROM vynvori_support.notification_attempts a WHERE a.notice_id = o.notice_id)
      AND (SELECT pg_catalog.max(a.attempt_no) FROM vynvori_support.notification_attempts a WHERE a.notice_id = o.notice_id)
          <> (SELECT pg_catalog.count(*) FROM vynvori_support.notification_attempts a WHERE a.notice_id = o.notice_id)
  UNION ALL
  SELECT o.case_id, 'attempt_edges_legal' FROM vynvori_support.notification_attempts a JOIN vynvori_support.support_outbox o ON o.notice_id = a.notice_id
    WHERE NOT vynvori_support.support_notice_attempt_edge_ok((SELECT p.state FROM vynvori_support.notification_attempts p WHERE p.notice_id = a.notice_id AND p.attempt_no = a.attempt_no - 1), a.state)
  UNION ALL
  SELECT e.case_id, 'case_event_without_notice' FROM vynvori_support.case_events e JOIN vynvori_support.support_cases c ON c.case_id = e.case_id
    WHERE vynvori_support.support_notice_auto_template(c.kind, e.event_kind, e.from_state, e.to_state) IS NOT NULL
      AND e.created_at >= COALESCE((SELECT j.applied_at FROM vynvori_support_migrations.applied j WHERE j.file = '0005_notifications.sql'), '-infinity'::timestamptz)
      AND NOT EXISTS (SELECT 1 FROM vynvori_support.support_outbox o WHERE o.case_id = e.case_id AND o.event_seq = e.seq
                        AND o.template_key = vynvori_support.support_notice_auto_template(c.kind, e.event_kind, e.from_state, e.to_state))
$fn$;

-- Pure helpers keep PUBLIC EXECUTE on purpose (CHECK constraints evaluate them as the writing role; they read no table). Everything that reads a
-- table, runs a trigger or decides is revoked from PUBLIC. EXECUTE on the commands is granted by the founder-run rollout to ONE runtime role
-- (SA13 proposal); this migration grants nothing.
REVOKE ALL ON FUNCTION vynvori_support.support_notice_write_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_notice_row_check() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_notice_attempt_check() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_notice_on_case_event() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_notice_enqueue(uuid,integer,text,text,bigint,bigint,bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_notice_attempt_record(uuid,text,text,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_notice_pending(boolean,integer,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_notice_customer_list(uuid,uuid,text,uuid,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_notice_staff_log(uuid,uuid,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_notice_find_stale(timestamptz,integer,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_notice_invariant_violations() FROM PUBLIC;
