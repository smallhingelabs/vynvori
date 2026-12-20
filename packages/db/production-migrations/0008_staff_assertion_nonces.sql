-- 0008_staff_assertion_nonces (M5 S8; ADR-0031 D11 and the S8 addendum). Production journal number 0008 was allocated to S8 by Root on
-- 2026-12-20 (0005 S11, 0006 S13, 0007 S7); lock key (742110, 6) is reused. Additive: one table, two definer commands and their guards.
-- No GRANT, no role, no owner change, no seed and no defaulted value; the only REVOKEs are FROM PUBLIC.
--
-- Why: the staff QA API (S8) accepts a signed StaffAssertionV1 from a trusted service (M8a SA2). SA2's verifier proves WHO and WHEN, and says
-- the receiver must reject a reused nonce inside the validity window. This table is that durable, cross-instance replay store: a nonce is
-- consumed once, atomically, and the second use of the same nonce is refused whatever process sees it.
--
-- It holds no authority. A consumed nonce grants nothing: every request still calls staff_authorize afresh. Rows are not evidence (the staff
-- audit row is), so an expired row may be pruned; an unexpired row can never be deleted, because deleting it would reopen its replay window.
CREATE TABLE vynvori_production.staff_assertion_nonces (
  nonce text PRIMARY KEY CHECK (nonce ~ '^[A-Za-z0-9_-]{22,64}$'),
  profile_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT staff_assertion_nonces_window CHECK (expires_at > consumed_at)
);
CREATE INDEX staff_assertion_nonces_expiry ON vynvori_production.staff_assertion_nonces (expires_at);

-- Delete guard: only the prune command's owner, and only rows that have already expired. Fails closed when the command is missing.
CREATE FUNCTION vynvori_production.check_staff_nonce_delete() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE prune_owner text := vynvori_production.function_owner('vynvori_production.prune_staff_assertion_nonces(timestamp with time zone)');
BEGIN
  IF TG_WHEN <> 'BEFORE' OR TG_LEVEL <> 'ROW' OR TG_OP <> 'DELETE' THEN
    RAISE EXCEPTION 'trigger function fired from an unexpected context' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF prune_owner IS NULL OR prune_owner <> current_user::text THEN
    RAISE EXCEPTION 'staff_assertion_nonces: only prune_staff_assertion_nonces may delete' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.expires_at IS NULL OR OLD.expires_at >= clock_timestamp() THEN
    RAISE EXCEPTION 'staff_assertion_nonces: an unexpired nonce is never deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END
$fn$;

-- Consume a nonce once. TRUE: first use, recorded. FALSE: already used (a replay). The assertion must still be inside its window and its
-- expiry no further ahead than the receiver's maximum lifetime (a founder value the caller passes; NULL or non-positive is refused), so a
-- row can never outlive the window that makes it meaningful. Malformed input raises invalid_parameter_value.
CREATE FUNCTION vynvori_production.consume_staff_assertion_nonce(p_nonce text, p_profile_id uuid, p_expires_at timestamptz, p_max_lifetime_seconds integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE now_at timestamptz := clock_timestamp(); inserted integer;
BEGIN
  IF p_nonce IS NULL OR p_nonce !~ '^[A-Za-z0-9_-]{22,64}$' OR p_profile_id IS NULL OR p_expires_at IS NULL
     OR p_max_lifetime_seconds IS NULL OR p_max_lifetime_seconds < 1
     OR p_expires_at <= now_at OR p_expires_at > now_at + pg_catalog.make_interval(secs => p_max_lifetime_seconds) THEN
    RAISE EXCEPTION 'malformed staff assertion nonce' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO vynvori_production.staff_assertion_nonces (nonce, profile_id, expires_at, consumed_at)
  VALUES (p_nonce, p_profile_id, p_expires_at, now_at)
  ON CONFLICT (nonce) DO NOTHING;
  GET DIAGNOSTICS inserted = ROW_COUNT;
  RETURN inserted = 1;
END
$fn$;

-- Remove nonces that expired before p_before (which may not lie in the future). Returns the count. An operator or scheduled maintenance
-- command; no route calls it.
CREATE FUNCTION vynvori_production.prune_staff_assertion_nonces(p_before timestamptz) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE removed integer;
BEGIN
  IF p_before IS NULL OR p_before > clock_timestamp() THEN
    RAISE EXCEPTION 'prune cut-off must be a past instant' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  DELETE FROM vynvori_production.staff_assertion_nonces n WHERE n.expires_at < p_before;
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END
$fn$;

CREATE TRIGGER staff_assertion_nonces_insert BEFORE INSERT ON vynvori_production.staff_assertion_nonces FOR EACH ROW EXECUTE FUNCTION
  vynvori_production.check_production_writer('vynvori_production.consume_staff_assertion_nonce(text,uuid,timestamp with time zone,integer)');
CREATE TRIGGER staff_assertion_nonces_immutable BEFORE UPDATE ON vynvori_production.staff_assertion_nonces FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER staff_assertion_nonces_delete BEFORE DELETE ON vynvori_production.staff_assertion_nonces FOR EACH ROW EXECUTE FUNCTION vynvori_production.check_staff_nonce_delete();
CREATE TRIGGER staff_assertion_nonces_no_truncate BEFORE TRUNCATE ON vynvori_production.staff_assertion_nonces FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
-- ENABLE ALWAYS: the guards also fire under session_replication_role = replica.
ALTER TABLE vynvori_production.staff_assertion_nonces ENABLE ALWAYS TRIGGER staff_assertion_nonces_insert, ENABLE ALWAYS TRIGGER staff_assertion_nonces_immutable,
  ENABLE ALWAYS TRIGGER staff_assertion_nonces_delete, ENABLE ALWAYS TRIGGER staff_assertion_nonces_no_truncate;

REVOKE ALL ON FUNCTION vynvori_production.check_staff_nonce_delete() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.consume_staff_assertion_nonce(text, uuid, timestamptz, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.prune_staff_assertion_nonces(timestamptz) FROM PUBLIC;
