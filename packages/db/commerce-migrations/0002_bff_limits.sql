-- 0002_bff_limits (ADR-0030, M4 S7). Commerce journal number 0002 is Root's allocation to S7 (2026-12-06; S8 moves to 0003)
-- and advisory-lock key (742110, 5) is the commerce journal's. Founder grant 2026-12-06 ("Grant both"). Additive: two new
-- tables in vynvori_commerce; nothing existing is altered. No grants, no roles, no data. No window, count, retention or lease
-- value is stored or implied here: the website supplies every limit from typed `M4_LIMIT_*` configuration, and unset closes.

-- ---- Rate limits for the website's commerce routes (D14). One bucket per owner, operation and fixed window. -------------
CREATE TABLE vynvori_commerce.rate_limit_buckets (
  bucket_key text NOT NULL CHECK (
    bucket_key ~ '^(QUOTE|CART_WRITE|CHECKOUT|READ):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ),
  window_start timestamptz NOT NULL,
  count integer NOT NULL CHECK (count >= 1),
  PRIMARY KEY (bucket_key, window_start)
);
CREATE INDEX rate_limit_buckets_window ON vynvori_commerce.rate_limit_buckets (window_start);

-- ---- Idempotency for cart writes and checkout (D16). One row per owner, operation and client key. -----------------------
-- A row is born `pending` under a server claim token. It becomes `done` exactly once with the stored response (a success or
-- a known refusal), which every replay of the same key and request returns. A `pending` row may be deleted only when the
-- website knows Medusa never acted (a sign-in refusal before the step), so the same request can be retried. A pending row
-- whose outcome is unknown stays pending: it is never re-claimed, so a step that may have acted is never run twice.
CREATE TABLE vynvori_commerce.bff_idempotency (
  owner_user_id uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  operation text NOT NULL CHECK (operation IN ('CART_WRITE', 'CHECKOUT')),
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  request_sha256 text NOT NULL CHECK (request_sha256 ~ '^[a-f0-9]{64}$'),
  state text NOT NULL CHECK (state IN ('pending', 'done')),
  claim_token uuid NOT NULL,
  response_status integer NULL CHECK (response_status IS NULL OR response_status BETWEEN 200 AND 499),
  response_body jsonb NULL CHECK (response_body IS NULL OR jsonb_typeof(response_body) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz NULL,
  PRIMARY KEY (owner_user_id, operation, idempotency_key),
  CONSTRAINT bff_idempotency_done CHECK ((state = 'done') = (response_status IS NOT NULL AND response_body IS NOT NULL AND completed_at IS NOT NULL))
);

-- Only pending -> done under the same claim token; the request identity never changes, and done is final.
CREATE FUNCTION vynvori_commerce.check_bff_idempotency_update() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF (NEW.owner_user_id, NEW.operation, NEW.idempotency_key, NEW.request_sha256, NEW.claim_token, NEW.created_at)
     IS DISTINCT FROM (OLD.owner_user_id, OLD.operation, OLD.idempotency_key, OLD.request_sha256, OLD.claim_token, OLD.created_at) THEN
    RAISE EXCEPTION 'bff_idempotency: the request identity is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT (OLD.state = 'pending' AND NEW.state = 'done') THEN
    RAISE EXCEPTION 'bff_idempotency: illegal transition % -> %', OLD.state, NEW.state USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
-- A row is born pending with no response.
CREATE FUNCTION vynvori_commerce.check_bff_idempotency_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF NEW.state <> 'pending' OR NEW.response_status IS NOT NULL OR NEW.response_body IS NOT NULL OR NEW.completed_at IS NOT NULL THEN
    RAISE EXCEPTION 'bff_idempotency: a new key is always pending' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
-- A stored response is never deleted; only a pending claim the website releases may go.
CREATE FUNCTION vynvori_commerce.check_bff_idempotency_delete() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF OLD.state <> 'pending' THEN
    RAISE EXCEPTION 'bff_idempotency: a stored response is never deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END
$fn$;
CREATE TRIGGER bff_idempotency_insert BEFORE INSERT ON vynvori_commerce.bff_idempotency
  FOR EACH ROW EXECUTE FUNCTION vynvori_commerce.check_bff_idempotency_insert();
CREATE TRIGGER bff_idempotency_update BEFORE UPDATE ON vynvori_commerce.bff_idempotency
  FOR EACH ROW EXECUTE FUNCTION vynvori_commerce.check_bff_idempotency_update();
CREATE TRIGGER bff_idempotency_delete BEFORE DELETE ON vynvori_commerce.bff_idempotency
  FOR EACH ROW EXECUTE FUNCTION vynvori_commerce.check_bff_idempotency_delete();
CREATE TRIGGER bff_idempotency_no_truncate BEFORE TRUNCATE ON vynvori_commerce.bff_idempotency
  FOR EACH STATEMENT EXECUTE FUNCTION vynvori_commerce.reject_mutation();
