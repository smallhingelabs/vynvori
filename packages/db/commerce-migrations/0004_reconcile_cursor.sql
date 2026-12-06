-- 0004_reconcile_cursor (ADR-0030 D8, M4 S9). Commerce journal number 0004 and advisory-lock key (742110, 5) were allocated by
-- Root on 2026-12-06 (13:29Z, under the founder's delegated go). Additive: one table and its guard functions in vynvori_commerce.
-- The pull reconciler's position in Medusa's changed-order listing, plus a lease so that two reconciler runs never page the same
-- stream at once. The cursor is DERIVED state: losing it only makes the next run re-read orders, and every ingestion is
-- idempotent. It never moves backward. The lease length is the operator's argument; nothing here has a default length.
CREATE TABLE vynvori_commerce.reconcile_cursors (
  stream text PRIMARY KEY CHECK (stream ~ '^[a-z][a-z0-9_]{1,40}$'),
  after_updated_at timestamptz NULL,
  after_id text NULL CHECK (after_id IS NULL OR after_id ~ '^order_[A-Za-z0-9]{1,64}$'),
  lease_token uuid NULL,
  lease_until timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT reconcile_cursors_position CHECK ((after_updated_at IS NULL) = (after_id IS NULL)),
  CONSTRAINT reconcile_cursors_lease CHECK ((lease_token IS NULL) = (lease_until IS NULL))
);

-- The position only moves forward; a cleared position is refused. The stream name never changes.
CREATE FUNCTION vynvori_commerce.check_cursor_update() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF NEW.stream IS DISTINCT FROM OLD.stream THEN
    RAISE EXCEPTION 'reconcile_cursors: the stream never changes' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.after_updated_at IS NOT NULL AND (NEW.after_updated_at IS NULL OR (NEW.after_updated_at, NEW.after_id) < (OLD.after_updated_at, OLD.after_id)) THEN
    RAISE EXCEPTION 'reconcile_cursors: the position never moves backward' USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$fn$;
CREATE TRIGGER reconcile_cursors_update BEFORE UPDATE ON vynvori_commerce.reconcile_cursors
  FOR EACH ROW EXECUTE FUNCTION vynvori_commerce.check_cursor_update();
CREATE TRIGGER reconcile_cursors_no_delete BEFORE DELETE ON vynvori_commerce.reconcile_cursors
  FOR EACH ROW EXECUTE FUNCTION vynvori_commerce.reject_mutation();
CREATE TRIGGER reconcile_cursors_no_truncate BEFORE TRUNCATE ON vynvori_commerce.reconcile_cursors
  FOR EACH STATEMENT EXECUTE FUNCTION vynvori_commerce.reject_mutation();
