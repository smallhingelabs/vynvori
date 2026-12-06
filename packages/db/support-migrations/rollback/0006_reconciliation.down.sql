-- ROLLBACK for 0006_reconciliation.sql (ADR-0027, M8a SA7). NOT executed by any runner; an operator runs it by hand on a
-- disposable database, or on a real one only after a verified backup and after confirming `SELECT current_database()`.
-- It refuses while 0006 is not journaled, while a later support migration is journaled (roll those back first, in reverse order: 0008 is
-- applied after 0006 in this journal, so 0008's rollback comes first), and while ANY row exists in reconciliation_proposals,
-- reconciliation_decisions or reconciliation_escalations. Those tables are append-only and each row records a human act on a customer's
-- credits (or an operator escalation), so removing real records means RESTORE FROM BACKUP, never running this script. It drops the three
-- tables (their triggers go with them), the five command and read functions this migration created and its two trigger functions, then
-- removes the 0006 journal row so up -> down -> up passes the drift check. It leaves 0001 to 0005 and every other applied support
-- migration untouched, and it never touches the ledger journal: a ledger hold resolution made through approve is a ledger fact and stays
-- (ledger 0012 is rolled back separately, and refuses while resolution rows exist). No GRANT, no CASCADE, no removal of any record.
-- One DO block: a failed guard can never be followed by a surviving DROP even under plain `psql -f` without ON_ERROR_STOP.
-- After a rollout re-own of the reconciliation functions, re-own them back to the migration owner (or run this as their owner) first.
DO $rollback$
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'run this rollback at READ COMMITTED: a snapshot taken before the table lock could miss a late row';
  END IF;
  PERFORM pg_catalog.set_config('lock_timeout', '4s', true);
  PERFORM pg_catalog.pg_advisory_xact_lock(742110, 8); -- same lock as the runner: never races an apply
  IF pg_catalog.to_regnamespace('vynvori_support_migrations') IS NULL OR NOT EXISTS (SELECT 1 FROM vynvori_support_migrations.applied WHERE file = '0006_reconciliation.sql') THEN
    RAISE EXCEPTION '0006_reconciliation is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_support_migrations.applied WHERE file > '0006_reconciliation.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later support migration is applied; roll it back first';
  END IF;
  IF pg_catalog.to_regclass('vynvori_support.reconciliation_proposals') IS NULL OR pg_catalog.to_regclass('vynvori_support.reconciliation_decisions') IS NULL
     OR pg_catalog.to_regclass('vynvori_support.reconciliation_escalations') IS NULL THEN
    RAISE EXCEPTION 'schema drift: 0006 is journaled but a reconciliation table is missing';
  END IF;
  -- Block writers BEFORE the emptiness check: otherwise a row committed after the check but before the DROP would be destroyed silently.
  LOCK TABLE vynvori_support.reconciliation_proposals, vynvori_support.reconciliation_decisions, vynvori_support.reconciliation_escalations IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM vynvori_support.reconciliation_proposals) OR EXISTS (SELECT 1 FROM vynvori_support.reconciliation_decisions)
     OR EXISTS (SELECT 1 FROM vynvori_support.reconciliation_escalations) THEN
    RAISE EXCEPTION 'refusing rollback: reconciliation records exist; they are restored from backup, never deleted';
  END IF;
  DROP FUNCTION vynvori_support.support_reconciliation_propose(uuid,uuid,text,text,uuid,text,text,text,integer,text,timestamptz,integer,text);
  DROP FUNCTION vynvori_support.support_reconciliation_approve(uuid,uuid,text,uuid,text,text,text,integer,text,timestamptz,integer,text);
  DROP FUNCTION vynvori_support.support_reconciliation_escalate(uuid,uuid,text,text,integer,text,text);
  DROP FUNCTION vynvori_support.support_reconciliation_staff_read(uuid,uuid,text,text,text);
  DROP FUNCTION vynvori_support.support_reconciliation_customer_get(uuid,uuid);
  DROP TABLE vynvori_support.reconciliation_decisions;
  DROP TABLE vynvori_support.reconciliation_proposals;
  DROP TABLE vynvori_support.reconciliation_escalations;
  DROP FUNCTION vynvori_support.support_reconciliation_check();
  DROP FUNCTION vynvori_support.support_reconciliation_write_guard();
  DELETE FROM vynvori_support_migrations.applied WHERE file = '0006_reconciliation.sql';
END
$rollback$;
