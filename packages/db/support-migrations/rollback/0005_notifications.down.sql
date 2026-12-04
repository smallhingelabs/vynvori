-- ROLLBACK for 0005_notifications.sql (ADR-0027, M8a SA5). NOT executed by any runner; an operator runs it by hand on a
-- disposable database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It refuses while 0005 is not journaled, while a later support migration is journaled (roll those back first, in reverse order), and
-- while ANY row exists in support_outbox or notification_attempts. Both tables are append-only, and once a case has had an event the outbox
-- holds its notice, so removing real notice data means RESTORE FROM BACKUP, never running this script. It drops the AFTER INSERT trigger
-- this migration added to case_events, the two tables (their triggers go with them) and the 25 functions this migration created, then
-- removes the 0005 journal row so up -> down -> up passes the drift check. It leaves 0002 and 0003 untouched (case_events keeps every
-- trigger and row it had). No GRANT, no CASCADE, no removal of notice rows. One DO block: a failed guard can never be followed by a
-- surviving DROP even under plain `psql -f` without ON_ERROR_STOP. After a rollout re-own of the notice functions, re-own them back to the
-- migration owner (or run this as their owner) first.
-- Break-glass note (a founder decision, not a step of this script): the case-event trigger makes a case command fail while the case owner
-- role cannot write the outbox. Disabling that one trigger (`ALTER TABLE vynvori_support.case_events DISABLE TRIGGER case_events_zzz_notice`)
-- would restore case commands but silences cases, and the `case_event_without_notice` invariant reports every event written meanwhile.
DO $rollback$
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'run this rollback at READ COMMITTED: a snapshot taken before the table locks could miss a late row';
  END IF;
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 8); -- same lock as the runner: never races an apply
  IF pg_catalog.to_regnamespace('vynvori_support_migrations') IS NULL OR NOT EXISTS (SELECT 1 FROM vynvori_support_migrations.applied WHERE file = '0005_notifications.sql') THEN
    RAISE EXCEPTION '0005_notifications is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_support_migrations.applied WHERE file > '0005_notifications.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later support migration is applied; roll it back first';
  END IF;
  IF pg_catalog.to_regclass('vynvori_support.support_outbox') IS NULL OR pg_catalog.to_regclass('vynvori_support.notification_attempts') IS NULL THEN
    RAISE EXCEPTION 'schema drift: 0005 is journaled but a table is missing';
  END IF;
  -- Block writers BEFORE the emptiness check: otherwise a row committed after the check but before the DROP would be destroyed silently.
  -- case_events is locked too, because the trigger on it is what writes the outbox and the trigger must go before anything else is dropped.
  LOCK TABLE vynvori_support.case_events, vynvori_support.support_outbox, vynvori_support.notification_attempts IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_support.support_outbox) OR EXISTS (SELECT 1 FROM vynvori_support.notification_attempts) THEN
    RAISE EXCEPTION 'refusing rollback: rows exist in the notice tables; notice data is restored from backup, never deleted';
  END IF;
  DROP TRIGGER case_events_zzz_notice ON vynvori_support.case_events;
  DROP TABLE vynvori_support.notification_attempts;
  DROP TABLE vynvori_support.support_outbox;
  DROP FUNCTION vynvori_support.support_notice_invariant_violations();
  DROP FUNCTION vynvori_support.support_notice_find_stale(timestamptz,integer,integer);
  DROP FUNCTION vynvori_support.support_notice_staff_log(uuid,uuid,text,text);
  DROP FUNCTION vynvori_support.support_notice_customer_list(uuid,uuid,text,uuid,integer);
  DROP FUNCTION vynvori_support.support_notice_pending(boolean,integer,integer);
  DROP FUNCTION vynvori_support.support_notice_attempt_record(uuid,text,text,integer);
  DROP FUNCTION vynvori_support.support_notice_enqueue(uuid,integer,text,text,bigint,bigint,bigint);
  DROP FUNCTION vynvori_support.support_notice_on_case_event();
  DROP FUNCTION vynvori_support.support_notice_attempt_check();
  DROP FUNCTION vynvori_support.support_notice_row_check();
  DROP FUNCTION vynvori_support.support_notice_write_guard();
  DROP FUNCTION vynvori_support.support_notice_reason_codes();
  DROP FUNCTION vynvori_support.support_notice_attempt_edge_ok(text,text);
  DROP FUNCTION vynvori_support.support_notice_class_for(text,text);
  DROP FUNCTION vynvori_support.support_notice_template_fits_state(text,text);
  DROP FUNCTION vynvori_support.support_notice_template_fits_kind(text,text);
  DROP FUNCTION vynvori_support.support_notice_auto_template(text,text,text,text);
  DROP FUNCTION vynvori_support.support_notice_open_template(text);
  DROP FUNCTION vynvori_support.support_notice_state_class(text);
  DROP FUNCTION vynvori_support.support_notice_template_version();
  DROP FUNCTION vynvori_support.support_notice_delivery_states();
  DROP FUNCTION vynvori_support.support_notice_classes();
  DROP FUNCTION vynvori_support.support_notice_explicit_template_keys();
  DROP FUNCTION vynvori_support.support_notice_case_template_keys();
  DROP FUNCTION vynvori_support.support_notice_template_keys();
  DELETE FROM vynvori_support_migrations.applied WHERE file = '0005_notifications.sql';
END
$rollback$;
