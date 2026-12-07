-- 0010_rate_limits (ADR-0027 D11, M8a SA10a). Root allocated journal number 0010 to SA10a on 2026-12-06 (20:37Z, coordinator, delegated by the founder);
-- the lock is the support runner's own (742110, 8). Additive: ONE new table and THREE functions in vynvori_support. Nothing existing is altered,
-- no GRANT, no role, no owner change, no row inserted. It reads and writes no other journal.
--
-- WHAT IT IS. A fixed-window request counter on the database clock, for the support routes' typed limits (founder value 8, `M8A_LIMIT_*`). Support has no
-- other counter store (composition and commerce each own theirs), and a route that must refuse a flood needs one that every web instance shares.
--   * One bucket per (operation, owner, window). The owner is the verified session profile (customer) or the staff profile (staff routes).
--   * NO window and NO maximum is stored or defaulted here. The caller passes both from founder configuration; an unset value never reaches this
--     function (the route answers 503 first). The only bounds are structural ceilings (a Postgres integer, one day), not chosen values.
--   * The functions are the ONLY way to count or prune. EXECUTE is granted by the founder-run rollout to the ONE runtime role (SA13 proposal) and to
--     nobody else; this migration grants nothing. A counter carries no customer data and no decision, so it is not append-only: pruning deletes old windows.
--   * A refused request does not raise the count, so a flood cannot grow a bucket past its maximum.

CREATE FUNCTION vynvori_support.support_rate_operations() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT ARRAY['CASE_OPEN','CASE_READ','STAFF_READ','STAFF_WRITE']::text[]
$fn$;

CREATE TABLE vynvori_support.rate_limit_buckets (
  bucket_key text NOT NULL CHECK (bucket_key ~ '^(CASE_OPEN|CASE_READ|STAFF_READ|STAFF_WRITE):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  window_start timestamptz NOT NULL,
  count integer NOT NULL CHECK (count >= 1),
  PRIMARY KEY (bucket_key, window_start)
);
CREATE INDEX rate_limit_buckets_window ON vynvori_support.rate_limit_buckets (window_start);

-- true admits the request (and counts it); false refuses it. A malformed call raises invalid_parameter_value (the library maps class 22 to INVALID_REQUEST).
CREATE FUNCTION vynvori_support.support_rate_consume(p_operation text, p_owner uuid, p_window_seconds integer, p_max integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_count integer;
BEGIN
  IF p_operation IS NULL OR p_owner IS NULL OR p_window_seconds IS NULL OR p_max IS NULL
     OR p_operation <> ALL (vynvori_support.support_rate_operations())
     OR p_window_seconds < 1 OR p_window_seconds > 86400 OR p_max < 1 OR p_max > 1000000 THEN
    RAISE EXCEPTION 'malformed rate request' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO vynvori_support.rate_limit_buckets AS b (bucket_key, window_start, count)
    SELECT p_operation || ':' || p_owner::text, pg_catalog.date_bin(pg_catalog.make_interval(secs => p_window_seconds), pg_catalog.now(), TIMESTAMPTZ '1970-01-01 00:00:00+00'), 1
    ON CONFLICT (bucket_key, window_start) DO UPDATE SET count = b.count + 1 WHERE b.count < p_max
    RETURNING b.count INTO v_count;
  RETURN v_count IS NOT NULL;
END
$fn$;

-- Removes windows that ENDED before `p_older_than`. `p_longest_window_seconds` must be the longest window any caller uses: the cut-off may not be
-- later than now() minus that window, so a live window is never reset. Returns how many rows were removed.
CREATE FUNCTION vynvori_support.support_rate_prune(p_older_than timestamptz, p_longest_window_seconds integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_removed integer;
BEGIN
  IF p_older_than IS NULL OR p_longest_window_seconds IS NULL OR p_longest_window_seconds < 1 OR p_longest_window_seconds > 86400
     OR p_older_than > pg_catalog.now() - pg_catalog.make_interval(secs => p_longest_window_seconds) THEN
    RAISE EXCEPTION 'malformed rate prune' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  DELETE FROM vynvori_support.rate_limit_buckets WHERE window_start < p_older_than;
  GET DIAGNOSTICS v_removed = ROW_COUNT;
  RETURN v_removed;
END
$fn$;

-- EXECUTE on the two commands is granted by the founder-run rollout to the ONE runtime role (SA13 proposal); this migration grants nothing.
REVOKE ALL ON FUNCTION vynvori_support.support_rate_operations() FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_rate_consume(text,uuid,integer,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_support.support_rate_prune(timestamptz,integer) FROM PUBLIC;
