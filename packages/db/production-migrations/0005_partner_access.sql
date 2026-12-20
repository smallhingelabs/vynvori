-- 0005_partner_access (M5 S11; ADR-0031 D15, D9 and the S11 addendum; plan section 7 S11). Production journal number 0005, allocated to
-- M5 S11 by Root on 2026-12-20 (registry row in the S11 PR; the lock key stays (742110, 6); no new key).
--
-- WHAT IT IS. What happens AFTER a release (0004 writes the release itself): the transport attempts that hand the release to the print
-- partner and their outcomes, the human reconciliation of an attempt whose outcome is unknown, scoped single-use partner access grants
-- for ONE job, and partner evidence (acknowledgement, printed-proof photo, packing, courier handoff, inspection). Additive: six new tables,
-- their guards, one read helper and seven definer commands. It alters no earlier table or function. No GRANT, no role, no owner change,
-- no seed and no defaulted value; the only REVOKEs are FROM PUBLIC.
--
-- RULES IT ENFORCES.
--  - Evidence and acknowledgements are EVENTS, never job states (D15, doc 22): no command here calls the transition core or updates a job.
--  - No blind resend (constraint 5). A new transport attempt is accepted only when the latest attempt was rejected by the partner or a
--    human recorded, with evidence, that the partner never received it. An attempt with no outcome (a crash mid-send) or an `unknown`
--    outcome needs that reconciliation first (RECONCILIATION_REQUIRED). An accepted or confirmed-received attempt ends dispatching.
--  - Partner scope is one job. A grant names one job, its release's partner and one purpose. An `artifact` grant reveals only the job's
--    released print master hash and size (never the proof, the owner, the order or the customer); an `evidence` grant admits one evidence
--    row for that job. Every grant is single use, expires on the database clock, and its lifetime is a caller-supplied founder value
--    (NULL or < 1 refuses: no default and no "no expiry"). Only the token's SHA-256 is stored.
--  - An active hold (0004) blocks dispatch and every artifact grant, at issue and again at redemption.
--
-- WHO WRITES IT (D3). Only the commands below; each insert guard compares current_user with the owner of the named command(s) by exact
-- signature and fails CLOSED when the command is missing. Update, delete and truncate are refused. Every guard is ENABLE ALWAYS.
--
-- NULL SAFETY. A CHECK or IF that evaluates to NULL passes in PostgreSQL, so every comparison below is IS [NOT] DISTINCT FROM, COALESCE or
-- an explicit IS NULL test.
DO $guard$
BEGIN
  IF pg_catalog.to_regclass('vynvori_production.partner_releases') IS NULL THEN
    RAISE EXCEPTION 'production 0005 needs 0004_production_job_guards first';
  END IF;
END
$guard$;

-- ---- tables (append-only) ----------------------------------------------------------------------------------------------------------
-- One hand-off attempt of a release to the partner's transport. attempt is 1, 2, ... per release.
CREATE TABLE vynvori_production.partner_dispatches (
  id uuid PRIMARY KEY,
  release_id uuid NOT NULL REFERENCES vynvori_production.partner_releases(id) ON DELETE RESTRICT,
  production_job_id uuid NOT NULL REFERENCES vynvori_production.production_jobs(id) ON DELETE RESTRICT,
  attempt integer NOT NULL CHECK (attempt >= 1),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT partner_dispatches_attempt UNIQUE (release_id, attempt)
);

-- What the transport answered for one attempt, at most once.
CREATE TABLE vynvori_production.partner_dispatch_outcomes (
  dispatch_id uuid PRIMARY KEY REFERENCES vynvori_production.partner_dispatches(id) ON DELETE RESTRICT,
  outcome text NOT NULL CHECK (outcome IN ('accepted', 'rejected', 'unknown')),
  partner_ack_ref text NULL CHECK (partner_ack_ref IS NULL OR partner_ack_ref ~ '^[A-Za-z0-9._:-]{1,160}$'),
  rejection_code text NULL CHECK (rejection_code IS NULL OR rejection_code IN ('PARTNER_REJECTED', 'PARTNER_UNSUPPORTED')),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT partner_dispatch_outcomes_shape CHECK (
       (outcome = 'accepted' AND partner_ack_ref IS NOT NULL AND rejection_code IS NULL)
    OR (outcome = 'rejected' AND partner_ack_ref IS NULL AND rejection_code IS NOT NULL)
    OR (outcome = 'unknown' AND partner_ack_ref IS NULL AND rejection_code IS NULL))
);

-- A human's evidence-backed answer to "did the partner receive this attempt?", for an attempt with no outcome or an unknown one.
CREATE TABLE vynvori_production.partner_dispatch_resolutions (
  dispatch_id uuid PRIMARY KEY REFERENCES vynvori_production.partner_dispatches(id) ON DELETE RESTRICT,
  resolution text NOT NULL CHECK (resolution IN ('confirmed_received', 'confirmed_not_received')),
  partner_ack_ref text NULL CHECK (partner_ack_ref IS NULL OR partner_ack_ref ~ '^[A-Za-z0-9._:-]{1,160}$'),
  actor_user_id uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  actor_role text NOT NULL CHECK (actor_role IN ('fulfilment_operator', 'administrator')),
  evidence_ref text NOT NULL CHECK (evidence_ref ~ '^[A-Za-z0-9._:-]{1,160}$'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT partner_dispatch_resolutions_ack CHECK ((resolution = 'confirmed_received') = (partner_ack_ref IS NOT NULL))
);

-- Scoped, single-use, short-lived partner access to ONE job. Only the token's SHA-256 is stored.
CREATE TABLE vynvori_production.partner_access_grants (
  grant_id uuid PRIMARY KEY,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  production_job_id uuid NOT NULL REFERENCES vynvori_production.production_jobs(id) ON DELETE RESTRICT,
  release_id uuid NOT NULL REFERENCES vynvori_production.partner_releases(id) ON DELETE RESTRICT,
  partner_ref text NOT NULL CHECK (partner_ref ~ '^[A-Za-z0-9._:-]{1,128}$'),
  purpose text NOT NULL CHECK (purpose IN ('artifact', 'evidence')),
  issued_by uuid NOT NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  issued_by_role text NOT NULL CHECK (issued_by_role IN ('fulfilment_operator', 'administrator')),
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  CONSTRAINT partner_access_grants_expiry CHECK (expires_at > issued_at)
);
CREATE INDEX partner_access_grants_job ON vynvori_production.partner_access_grants (production_job_id);

-- A grant's single use. The primary key is the one-winner rule for concurrent redemptions.
CREATE TABLE vynvori_production.partner_access_redemptions (
  grant_id uuid PRIMARY KEY REFERENCES vynvori_production.partner_access_grants(grant_id) ON DELETE RESTRICT,
  redeemed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Partner evidence: events about a released job, never a job state. From the partner (through an evidence grant) or from staff.
CREATE TABLE vynvori_production.partner_evidence (
  id uuid PRIMARY KEY,
  production_job_id uuid NOT NULL REFERENCES vynvori_production.production_jobs(id) ON DELETE RESTRICT,
  release_id uuid NOT NULL REFERENCES vynvori_production.partner_releases(id) ON DELETE RESTRICT,
  kind text NOT NULL CHECK (kind IN ('acknowledgement', 'printed_proof_photo', 'packing', 'courier_handoff', 'inspection')),
  source text NOT NULL CHECK (source IN ('partner_grant', 'staff')),
  grant_id uuid NULL UNIQUE REFERENCES vynvori_production.partner_access_grants(grant_id) ON DELETE RESTRICT,
  actor_user_id uuid NULL REFERENCES vynvori_identity.profiles(id) ON DELETE RESTRICT,
  actor_role text NULL CHECK (actor_role IS NULL OR actor_role IN ('fulfilment_operator', 'administrator')),
  evidence_ref text NOT NULL CHECK (evidence_ref ~ '^[A-Za-z0-9._:-]{1,160}$'),
  evidence_sha256 text NULL CHECK (evidence_sha256 IS NULL OR evidence_sha256 ~ '^[a-f0-9]{64}$'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT partner_evidence_source CHECK (
       (source = 'partner_grant' AND grant_id IS NOT NULL AND actor_user_id IS NULL AND actor_role IS NULL)
    OR (source = 'staff' AND grant_id IS NULL AND actor_user_id IS NOT NULL AND actor_role IS NOT NULL)),
  CONSTRAINT partner_evidence_photo CHECK (kind <> 'printed_proof_photo' OR evidence_sha256 IS NOT NULL)
);
CREATE INDEX partner_evidence_job ON vynvori_production.partner_evidence (production_job_id, recorded_at);

-- ---- guards (check_production_writer comes from 0004, reject_mutation from 0001) ------------------------------------------------------
CREATE TRIGGER partner_dispatches_insert BEFORE INSERT ON vynvori_production.partner_dispatches FOR EACH ROW EXECUTE FUNCTION
  vynvori_production.check_production_writer('vynvori_production.begin_partner_dispatch(uuid,uuid)');
CREATE TRIGGER partner_dispatch_outcomes_insert BEFORE INSERT ON vynvori_production.partner_dispatch_outcomes FOR EACH ROW EXECUTE FUNCTION
  vynvori_production.check_production_writer('vynvori_production.record_partner_dispatch_outcome(uuid,text,text,text)');
CREATE TRIGGER partner_dispatch_resolutions_insert BEFORE INSERT ON vynvori_production.partner_dispatch_resolutions FOR EACH ROW EXECUTE FUNCTION
  vynvori_production.check_production_writer('vynvori_production.resolve_partner_dispatch(uuid,text,text,uuid,text,text)');
CREATE TRIGGER partner_access_grants_insert BEFORE INSERT ON vynvori_production.partner_access_grants FOR EACH ROW EXECUTE FUNCTION
  vynvori_production.check_production_writer('vynvori_production.issue_partner_access_grant(uuid,text,uuid,text,uuid,text,integer)');
CREATE TRIGGER partner_access_redemptions_insert BEFORE INSERT ON vynvori_production.partner_access_redemptions FOR EACH ROW EXECUTE FUNCTION
  vynvori_production.check_production_writer('vynvori_production.consume_partner_artifact_grant(text,uuid)',
                                             'vynvori_production.record_partner_evidence(uuid,uuid,text,text,text,uuid,text,text)');
CREATE TRIGGER partner_evidence_insert BEFORE INSERT ON vynvori_production.partner_evidence FOR EACH ROW EXECUTE FUNCTION
  vynvori_production.check_production_writer('vynvori_production.record_partner_evidence(uuid,uuid,text,text,text,uuid,text,text)');
CREATE TRIGGER partner_dispatches_immutable BEFORE UPDATE OR DELETE ON vynvori_production.partner_dispatches FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER partner_dispatch_outcomes_immutable BEFORE UPDATE OR DELETE ON vynvori_production.partner_dispatch_outcomes FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER partner_dispatch_resolutions_immutable BEFORE UPDATE OR DELETE ON vynvori_production.partner_dispatch_resolutions FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER partner_access_grants_immutable BEFORE UPDATE OR DELETE ON vynvori_production.partner_access_grants FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER partner_access_redemptions_immutable BEFORE UPDATE OR DELETE ON vynvori_production.partner_access_redemptions FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER partner_evidence_immutable BEFORE UPDATE OR DELETE ON vynvori_production.partner_evidence FOR EACH ROW EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER partner_dispatches_no_truncate BEFORE TRUNCATE ON vynvori_production.partner_dispatches FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER partner_dispatch_outcomes_no_truncate BEFORE TRUNCATE ON vynvori_production.partner_dispatch_outcomes FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER partner_dispatch_resolutions_no_truncate BEFORE TRUNCATE ON vynvori_production.partner_dispatch_resolutions FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER partner_access_grants_no_truncate BEFORE TRUNCATE ON vynvori_production.partner_access_grants FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER partner_access_redemptions_no_truncate BEFORE TRUNCATE ON vynvori_production.partner_access_redemptions FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
CREATE TRIGGER partner_evidence_no_truncate BEFORE TRUNCATE ON vynvori_production.partner_evidence FOR EACH STATEMENT EXECUTE FUNCTION vynvori_production.reject_mutation();
ALTER TABLE vynvori_production.partner_dispatches ENABLE ALWAYS TRIGGER partner_dispatches_insert, ENABLE ALWAYS TRIGGER partner_dispatches_immutable, ENABLE ALWAYS TRIGGER partner_dispatches_no_truncate;
ALTER TABLE vynvori_production.partner_dispatch_outcomes ENABLE ALWAYS TRIGGER partner_dispatch_outcomes_insert, ENABLE ALWAYS TRIGGER partner_dispatch_outcomes_immutable, ENABLE ALWAYS TRIGGER partner_dispatch_outcomes_no_truncate;
ALTER TABLE vynvori_production.partner_dispatch_resolutions ENABLE ALWAYS TRIGGER partner_dispatch_resolutions_insert, ENABLE ALWAYS TRIGGER partner_dispatch_resolutions_immutable, ENABLE ALWAYS TRIGGER partner_dispatch_resolutions_no_truncate;
ALTER TABLE vynvori_production.partner_access_grants ENABLE ALWAYS TRIGGER partner_access_grants_insert, ENABLE ALWAYS TRIGGER partner_access_grants_immutable, ENABLE ALWAYS TRIGGER partner_access_grants_no_truncate;
ALTER TABLE vynvori_production.partner_access_redemptions ENABLE ALWAYS TRIGGER partner_access_redemptions_insert, ENABLE ALWAYS TRIGGER partner_access_redemptions_immutable, ENABLE ALWAYS TRIGGER partner_access_redemptions_no_truncate;
ALTER TABLE vynvori_production.partner_evidence ENABLE ALWAYS TRIGGER partner_evidence_insert, ENABLE ALWAYS TRIGGER partner_evidence_immutable, ENABLE ALWAYS TRIGGER partner_evidence_no_truncate;

-- ---- read helpers (no writes; VOLATILE where they read the clock) -------------------------------------------------------------------------------------------
-- The grant behind a token, if it is usable right now for this job and purpose: not expired (database clock), never redeemed, the job
-- still in a partner-facing state, and, for an artifact grant, no active hold. Every other case is "no row" (no oracle).
CREATE FUNCTION vynvori_production.partner_grant_usable(p_token_hash text, p_job_id uuid, p_purpose text)
RETURNS TABLE (grant_id uuid, release_id uuid, master_sha256 text, master_bytes bigint)
LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT g.grant_id, g.release_id, r.master_sha256, m.artifact_bytes
    FROM vynvori_production.partner_access_grants g
    JOIN vynvori_production.partner_releases r ON r.id = g.release_id AND r.production_job_id = g.production_job_id
    JOIN vynvori_production.production_jobs j ON j.id = g.production_job_id
    JOIN vynvori_production.production_job_bindings b ON b.production_job_id = r.production_job_id AND b.seq = r.binding_seq
    JOIN vynvori_production.render_artifact_manifests m ON m.id = b.master_manifest_id AND m.artifact_sha256 = r.master_sha256
   WHERE g.token_hash = p_token_hash AND g.production_job_id = p_job_id AND g.purpose = p_purpose
     AND g.partner_ref = r.partner_ref
     AND g.expires_at > clock_timestamp()
     AND NOT EXISTS (SELECT 1 FROM vynvori_production.partner_access_redemptions x WHERE x.grant_id = g.grant_id)
     AND j.state IN ('released_to_partner', 'printing', 'printed', 'packed', 'awaiting_dispatch')
     AND (p_purpose IS DISTINCT FROM 'artifact' OR NOT vynvori_production.production_job_on_hold(j.id))
$fn$;

-- True once the partner is known to have the release: an accepted answer on any attempt, a human's confirmed_received on any attempt,
-- or an acknowledgement recorded as partner evidence.
CREATE FUNCTION vynvori_production.partner_release_acknowledged(p_release_id uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT EXISTS (SELECT 1 FROM vynvori_production.partner_dispatches d JOIN vynvori_production.partner_dispatch_outcomes o ON o.dispatch_id = d.id
                  WHERE d.release_id = p_release_id AND o.outcome = 'accepted')
      OR EXISTS (SELECT 1 FROM vynvori_production.partner_dispatches d JOIN vynvori_production.partner_dispatch_resolutions s ON s.dispatch_id = d.id
                  WHERE d.release_id = p_release_id AND s.resolution = 'confirmed_received')
      OR EXISTS (SELECT 1 FROM vynvori_production.partner_evidence e WHERE e.release_id = p_release_id AND e.kind = 'acknowledgement')
$fn$;

-- Read-only re-check made immediately before a send: the attempt is still the latest, unanswered and unresolved, the job is still
-- released_to_partner and no hold of any scope is active. A hold placed after the claim therefore withholds the send.
CREATE FUNCTION vynvori_production.partner_dispatch_sendable(p_dispatch_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM vynvori_production.partner_dispatches d JOIN vynvori_production.production_jobs j ON j.id = d.production_job_id
     WHERE d.id = p_dispatch_id AND j.state = 'released_to_partner'
       AND NOT vynvori_production.production_job_on_hold(j.id)
       AND NOT vynvori_production.partner_release_acknowledged(d.release_id)
       AND NOT EXISTS (SELECT 1 FROM vynvori_production.partner_dispatch_outcomes o WHERE o.dispatch_id = d.id)
       AND NOT EXISTS (SELECT 1 FROM vynvori_production.partner_dispatch_resolutions s WHERE s.dispatch_id = d.id)
       AND NOT EXISTS (SELECT 1 FROM vynvori_production.partner_dispatches x WHERE x.release_id = d.release_id AND x.attempt > d.attempt))
$fn$;

-- ---- transport attempts ------------------------------------------------------------------------------------------------------------
-- Claims the next attempt for the job's release. A replay of the same dispatch id returns it (created false). A new attempt is refused
-- while the latest one has no answer, or an unknown answer, and no human resolution (RECONCILIATION_REQUIRED), and once the partner has
-- the release (ALREADY_ACCEPTED). Dispatch needs the job in released_to_partner and no active hold.
CREATE FUNCTION vynvori_production.begin_partner_dispatch(p_dispatch_id uuid, p_job_id uuid)
RETURNS TABLE (dispatch_id uuid, release_id uuid, attempt integer, created boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  job vynvori_production.production_jobs%ROWTYPE; rel vynvori_production.partner_releases%ROWTYPE;
  existing vynvori_production.partner_dispatches%ROWTYPE; latest vynvori_production.partner_dispatches%ROWTYPE;
  latest_outcome text; latest_resolution text; next_attempt integer := 1;
BEGIN
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN PERFORM vynvori_production.check_code('READ_COMMITTED_REQUIRED'); END IF;
  IF p_dispatch_id IS NULL OR p_job_id IS NULL THEN PERFORM vynvori_production.check_code('INPUT_INVALID'); END IF;
  job := vynvori_production.lock_production_job(p_job_id);
  SELECT * INTO rel FROM vynvori_production.partner_releases r WHERE r.production_job_id = p_job_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'no_data_found'; END IF;
  SELECT * INTO existing FROM vynvori_production.partner_dispatches d WHERE d.id = p_dispatch_id;
  IF FOUND THEN
    IF existing.release_id IS DISTINCT FROM rel.id THEN PERFORM vynvori_production.check_code('REPLAY_CONTENT_MISMATCH'); END IF;
    RETURN QUERY SELECT existing.id, existing.release_id, existing.attempt, false;
    RETURN;
  END IF;
  IF job.state IS DISTINCT FROM 'released_to_partner' THEN PERFORM vynvori_production.check_code('STATE_CONFLICT'); END IF;
  IF vynvori_production.production_job_on_hold(p_job_id) THEN PERFORM vynvori_production.check_code('ON_HOLD'); END IF;
  -- Any sign that the partner has the release, on ANY attempt (a late accepted answer, a human's confirmed_received, or an acknowledgement
  -- recorded as evidence), refuses a new attempt: a resend can never follow a lost or late acceptance.
  IF vynvori_production.partner_release_acknowledged(rel.id) THEN PERFORM vynvori_production.check_code('ALREADY_ACCEPTED'); END IF;
  SELECT * INTO latest FROM vynvori_production.partner_dispatches d WHERE d.release_id = rel.id ORDER BY d.attempt DESC LIMIT 1;
  IF FOUND THEN
    SELECT o.outcome INTO latest_outcome FROM vynvori_production.partner_dispatch_outcomes o WHERE o.dispatch_id = latest.id;
    SELECT s.resolution INTO latest_resolution FROM vynvori_production.partner_dispatch_resolutions s WHERE s.dispatch_id = latest.id;
    IF latest_outcome IS NOT DISTINCT FROM 'accepted' OR latest_resolution IS NOT DISTINCT FROM 'confirmed_received' THEN
      PERFORM vynvori_production.check_code('ALREADY_ACCEPTED');
    END IF;
    IF NOT (latest_outcome IS NOT DISTINCT FROM 'rejected' OR latest_resolution IS NOT DISTINCT FROM 'confirmed_not_received') THEN
      PERFORM vynvori_production.check_code('RECONCILIATION_REQUIRED');
    END IF;
    next_attempt := latest.attempt + 1;
  END IF;
  INSERT INTO vynvori_production.partner_dispatches (id, release_id, production_job_id, attempt)
  VALUES (p_dispatch_id, rel.id, p_job_id, next_attempt);
  RETURN QUERY SELECT p_dispatch_id, rel.id, next_attempt, true;
END
$fn$;

-- The transport's answer for one attempt, once. An identical replay returns false; a different answer is REPLAY_CONTENT_MISMATCH. An
-- answer that arrives after a human resolution is still stored (the resolution stands beside it): a late acceptance must never be lost,
-- because begin_partner_dispatch refuses any new attempt once any attempt of the release was accepted.
CREATE FUNCTION vynvori_production.record_partner_dispatch_outcome(p_dispatch_id uuid, p_outcome text, p_partner_ack_ref text, p_rejection_code text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE d vynvori_production.partner_dispatches%ROWTYPE; prior vynvori_production.partner_dispatch_outcomes%ROWTYPE;
BEGIN
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN PERFORM vynvori_production.check_code('READ_COMMITTED_REQUIRED'); END IF;
  SELECT * INTO d FROM vynvori_production.partner_dispatches x WHERE x.id = p_dispatch_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'no_data_found'; END IF;
  PERFORM vynvori_production.lock_production_job(d.production_job_id);
  SELECT * INTO prior FROM vynvori_production.partner_dispatch_outcomes o WHERE o.dispatch_id = p_dispatch_id;
  IF FOUND THEN
    IF (prior.outcome, prior.partner_ack_ref, prior.rejection_code) IS NOT DISTINCT FROM (p_outcome, p_partner_ack_ref, p_rejection_code) THEN
      RETURN false;
    END IF;
    PERFORM vynvori_production.check_code('REPLAY_CONTENT_MISMATCH');
  END IF;
  INSERT INTO vynvori_production.partner_dispatch_outcomes (dispatch_id, outcome, partner_ack_ref, rejection_code)
  VALUES (p_dispatch_id, p_outcome, p_partner_ack_ref, p_rejection_code);
  RETURN true;
END
$fn$;

-- Human reconciliation of an attempt with no answer or an unknown one: a fulfilment operator or administrator (never the job's owner)
-- records whether the partner received it, with an evidence reference. Only the LATEST attempt can be resolved. Idempotent on content.
CREATE FUNCTION vynvori_production.resolve_partner_dispatch(p_dispatch_id uuid, p_resolution text, p_partner_ack_ref text, p_actor_user_id uuid,
  p_actor_role text, p_evidence_ref text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE d vynvori_production.partner_dispatches%ROWTYPE; job vynvori_production.production_jobs%ROWTYPE;
  prior vynvori_production.partner_dispatch_resolutions%ROWTYPE; answered text;
BEGIN
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN PERFORM vynvori_production.check_code('READ_COMMITTED_REQUIRED'); END IF;
  SELECT * INTO d FROM vynvori_production.partner_dispatches x WHERE x.id = p_dispatch_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'no_data_found'; END IF;
  job := vynvori_production.lock_production_job(d.production_job_id);
  SELECT * INTO prior FROM vynvori_production.partner_dispatch_resolutions s WHERE s.dispatch_id = p_dispatch_id;
  IF FOUND THEN
    IF (prior.resolution, prior.partner_ack_ref, prior.actor_user_id, prior.actor_role, prior.evidence_ref)
       IS NOT DISTINCT FROM (p_resolution, p_partner_ack_ref, p_actor_user_id, p_actor_role, p_evidence_ref) THEN
      RETURN false;
    END IF;
    PERFORM vynvori_production.check_code('REPLAY_CONTENT_MISMATCH');
  END IF;
  IF p_actor_user_id IS NULL OR p_actor_user_id = job.owner_user_id OR p_actor_role IS NULL OR p_actor_role NOT IN ('fulfilment_operator', 'administrator') THEN
    PERFORM vynvori_production.check_code('ACTOR_NOT_ALLOWED');
  END IF;
  IF p_evidence_ref IS NULL THEN PERFORM vynvori_production.check_code('EVIDENCE_REQUIRED'); END IF;
  SELECT o.outcome INTO answered FROM vynvori_production.partner_dispatch_outcomes o WHERE o.dispatch_id = p_dispatch_id;
  IF answered IS NOT NULL AND answered IS DISTINCT FROM 'unknown' THEN PERFORM vynvori_production.check_code('NOTHING_TO_RECONCILE'); END IF;
  IF EXISTS (SELECT 1 FROM vynvori_production.partner_dispatches x WHERE x.release_id = d.release_id AND x.attempt > d.attempt) THEN
    PERFORM vynvori_production.check_code('NOTHING_TO_RECONCILE');
  END IF;
  IF p_resolution IS NOT DISTINCT FROM 'confirmed_not_received' AND vynvori_production.partner_release_acknowledged(d.release_id) THEN
    PERFORM vynvori_production.check_code('ALREADY_ACCEPTED');
  END IF;
  INSERT INTO vynvori_production.partner_dispatch_resolutions (dispatch_id, resolution, partner_ack_ref, actor_user_id, actor_role, evidence_ref)
  VALUES (p_dispatch_id, p_resolution, p_partner_ack_ref, p_actor_user_id, p_actor_role, p_evidence_ref);
  RETURN true;
END
$fn$;

-- ---- partner access grants ---------------------------------------------------------------------------------------------------------
-- Issued by a fulfilment operator or administrator (never the owner) for a released job still in a partner-facing state. The lifetime
-- is the caller's founder value; NULL or < 1 refuses (GRANT_TTL_UNCONFIGURED). An artifact grant is refused while the job is on hold.
CREATE FUNCTION vynvori_production.issue_partner_access_grant(p_grant_id uuid, p_token_hash text, p_job_id uuid, p_purpose text,
  p_actor_user_id uuid, p_actor_role text, p_ttl_seconds integer)
RETURNS TABLE (grant_id uuid, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE job vynvori_production.production_jobs%ROWTYPE; rel vynvori_production.partner_releases%ROWTYPE; issued timestamptz := clock_timestamp();
BEGIN
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN PERFORM vynvori_production.check_code('READ_COMMITTED_REQUIRED'); END IF;
  IF p_ttl_seconds IS NULL OR p_ttl_seconds < 1 THEN PERFORM vynvori_production.check_code('GRANT_TTL_UNCONFIGURED'); END IF;
  job := vynvori_production.lock_production_job(p_job_id);
  SELECT * INTO rel FROM vynvori_production.partner_releases r WHERE r.production_job_id = p_job_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'no_data_found'; END IF;
  IF p_actor_user_id IS NULL OR p_actor_user_id = job.owner_user_id OR p_actor_role IS NULL OR p_actor_role NOT IN ('fulfilment_operator', 'administrator') THEN
    PERFORM vynvori_production.check_code('ACTOR_NOT_ALLOWED');
  END IF;
  IF job.state IS NULL OR job.state NOT IN ('released_to_partner', 'printing', 'printed', 'packed', 'awaiting_dispatch') THEN
    PERFORM vynvori_production.check_code('STATE_CONFLICT');
  END IF;
  IF p_purpose IS NOT DISTINCT FROM 'artifact' AND vynvori_production.production_job_on_hold(p_job_id) THEN
    PERFORM vynvori_production.check_code('ON_HOLD');
  END IF;
  INSERT INTO vynvori_production.partner_access_grants (grant_id, token_hash, production_job_id, release_id, partner_ref, purpose, issued_by,
    issued_by_role, issued_at, expires_at)
  VALUES (p_grant_id, p_token_hash, p_job_id, rel.id, rel.partner_ref, p_purpose, p_actor_user_id, p_actor_role, issued,
    issued + pg_catalog.make_interval(secs => p_ttl_seconds));
  RETURN QUERY SELECT p_grant_id, issued + pg_catalog.make_interval(secs => p_ttl_seconds);
END
$fn$;

-- Read-only: the same conditions consume repeats. Spends nothing. No row for every refusal.
CREATE FUNCTION vynvori_production.validate_partner_access_grant(p_token_hash text, p_job_id uuid, p_purpose text)
RETURNS TABLE (grant_id uuid, release_id uuid, master_sha256 text, master_bytes bigint)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT u.grant_id, u.release_id, u.master_sha256, u.master_bytes FROM vynvori_production.partner_grant_usable(p_token_hash, p_job_id, p_purpose) u
$fn$;

-- Spends an artifact grant: one INSERT on the redemption primary key, after re-checking every condition, so exactly one concurrent caller
-- wins and a refused caller leaves nothing behind. Returns the released master's hash and size, or no row.
CREATE FUNCTION vynvori_production.consume_partner_artifact_grant(p_token_hash text, p_job_id uuid)
RETURNS TABLE (master_sha256 text, master_bytes bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE usable record; spent uuid;
BEGIN
  -- Lock the job first, as release, hold placement and every other command do: a hold placed concurrently (FOR SHARE on the job) either
  -- commits before this lock is granted, and the check below sees it, or waits until this redemption has committed.
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN PERFORM vynvori_production.check_code('READ_COMMITTED_REQUIRED'); END IF;
  IF NOT EXISTS (SELECT 1 FROM vynvori_production.production_jobs j WHERE j.id = p_job_id) THEN RETURN; END IF;
  PERFORM vynvori_production.lock_production_job(p_job_id);
  SELECT * INTO usable FROM vynvori_production.partner_grant_usable(p_token_hash, p_job_id, 'artifact') LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO vynvori_production.partner_access_redemptions AS x (grant_id) VALUES (usable.grant_id)
    ON CONFLICT ON CONSTRAINT partner_access_redemptions_pkey DO NOTHING RETURNING x.grant_id INTO spent;
  IF spent IS NULL THEN RETURN; END IF;
  RETURN QUERY SELECT usable.master_sha256::text, usable.master_bytes::bigint;
END
$fn$;

-- ---- partner evidence (events, never states) ---------------------------------------------------------------------------------------
-- From the partner, through an unexpired, unspent evidence grant for THIS job (p_token_hash set, actor NULL; the grant is spent), or from
-- staff (p_token_hash NULL; a fulfilment operator or administrator, never the owner). The job must have a release. An identical replay of
-- the same evidence id returns created false; anything else under that id is REPLAY_CONTENT_MISMATCH. The job row is never updated.
CREATE FUNCTION vynvori_production.record_partner_evidence(p_evidence_id uuid, p_job_id uuid, p_kind text, p_evidence_ref text,
  p_evidence_sha256 text, p_actor_user_id uuid, p_actor_role text, p_token_hash text)
RETURNS TABLE (evidence_id uuid, created boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  job vynvori_production.production_jobs%ROWTYPE; rel vynvori_production.partner_releases%ROWTYPE;
  prior vynvori_production.partner_evidence%ROWTYPE; usable record; spent uuid; token_grant uuid;
BEGIN
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN PERFORM vynvori_production.check_code('READ_COMMITTED_REQUIRED'); END IF;
  IF p_evidence_id IS NULL THEN PERFORM vynvori_production.check_code('INPUT_INVALID'); END IF;
  job := vynvori_production.lock_production_job(p_job_id);
  SELECT * INTO rel FROM vynvori_production.partner_releases r WHERE r.production_job_id = p_job_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'no_data_found'; END IF;
  IF p_token_hash IS NOT NULL THEN
    SELECT g.grant_id INTO token_grant FROM vynvori_production.partner_access_grants g
     WHERE g.token_hash = p_token_hash AND g.production_job_id = p_job_id AND g.purpose = 'evidence';
  END IF;
  SELECT * INTO prior FROM vynvori_production.partner_evidence e WHERE e.id = p_evidence_id;
  IF FOUND THEN
    IF (prior.production_job_id, prior.kind, prior.evidence_ref, prior.evidence_sha256, prior.actor_user_id, prior.actor_role, prior.grant_id)
       IS NOT DISTINCT FROM (p_job_id, p_kind, p_evidence_ref, p_evidence_sha256, p_actor_user_id, p_actor_role, token_grant)
       AND (p_token_hash IS NULL) = (prior.grant_id IS NULL) THEN
      RETURN QUERY SELECT prior.id, false;
      RETURN;
    END IF;
    PERFORM vynvori_production.check_code('REPLAY_CONTENT_MISMATCH');
  END IF;
  IF p_token_hash IS NOT NULL THEN
    IF p_actor_user_id IS NOT NULL OR p_actor_role IS NOT NULL THEN PERFORM vynvori_production.check_code('INPUT_INVALID'); END IF;
    SELECT * INTO usable FROM vynvori_production.partner_grant_usable(p_token_hash, p_job_id, 'evidence') LIMIT 1;
    IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'no_data_found'; END IF;
    INSERT INTO vynvori_production.partner_access_redemptions AS x (grant_id) VALUES (usable.grant_id)
      ON CONFLICT ON CONSTRAINT partner_access_redemptions_pkey DO NOTHING RETURNING x.grant_id INTO spent;
    IF spent IS NULL THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'no_data_found'; END IF;
    INSERT INTO vynvori_production.partner_evidence (id, production_job_id, release_id, kind, source, grant_id, evidence_ref, evidence_sha256)
    VALUES (p_evidence_id, p_job_id, rel.id, p_kind, 'partner_grant', spent, p_evidence_ref, p_evidence_sha256);
  ELSE
    IF p_actor_user_id IS NULL OR p_actor_user_id = job.owner_user_id OR p_actor_role IS NULL OR p_actor_role NOT IN ('fulfilment_operator', 'administrator') THEN
      PERFORM vynvori_production.check_code('ACTOR_NOT_ALLOWED');
    END IF;
    INSERT INTO vynvori_production.partner_evidence (id, production_job_id, release_id, kind, source, actor_user_id, actor_role, evidence_ref, evidence_sha256)
    VALUES (p_evidence_id, p_job_id, rel.id, p_kind, 'staff', p_actor_user_id, p_actor_role, p_evidence_ref, p_evidence_sha256);
  END IF;
  RETURN QUERY SELECT p_evidence_id, true;
END
$fn$;

REVOKE ALL ON FUNCTION vynvori_production.partner_grant_usable(text,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.partner_release_acknowledged(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.partner_dispatch_sendable(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.begin_partner_dispatch(uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.record_partner_dispatch_outcome(uuid,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.resolve_partner_dispatch(uuid,text,text,uuid,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.issue_partner_access_grant(uuid,text,uuid,text,uuid,text,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.validate_partner_access_grant(text,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.consume_partner_artifact_grant(text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION vynvori_production.record_partner_evidence(uuid,uuid,text,text,text,uuid,text,text) FROM PUBLIC;
