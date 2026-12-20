import "server-only";
import type { PreflightCompletedEventV1 } from "@vynvori/contracts/production-internal";
import {
  ackOutbox, enqueueOutbox, failOutbox, type CommerceDb, type OutboxMessage,
} from "./commerce-store";
import { markException, recordPreflight, startPreflight, type PreflightOutcome } from "./production-jobs";
import { findRenderManifest, linkProofToMaster, recordRenderManifest, type RenderManifestInput } from "./render-manifests";

/**
 * Database side of the M5 S7 intake (ADR-0031 S7 addendum). It owns nothing new: no table, no migration, no definer. It READS the job,
 * its frozen version, its stored profile, its quote's variant and its assets, claims only the outbox topics a consumer names, and calls the
 * S6 definers (`start_production_preflight`, `record_production_preflight`, `mark_production_exception`) and the S5 manifest definers.
 * Every state change therefore passes the database's own edge and evidence checks; this module never inserts, updates or deletes a
 * production table. The orchestration (and every decision) is `@vynvori/commerce` `production-intake.ts`, which sees this module only
 * through its `ProductionIntakeStore` and `IntakeOutboxPort` ports.
 *
 * Reads cross three journals (production, composition, commerce) in plain SELECTs, as M4's intake already does (`sceneOfVersion`,
 * `ownerForMedusaCustomer`); the runtime role's grants for them are part of the founder-executed rollout (S15 proposal).
 */
export type Conn = CommerceDb & { release(destroy?: boolean): void };
/** A pg Pool, or anything that hands out an exclusive connection and answers one-off queries. A bare Client is not accepted. */
export type IntakePool = CommerceDb & { connect(): Promise<Conn> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCAN = new Set(["pending", "clean", "quarantined", "unknown"]);

export type IntakeAssetRow = Readonly<{
  assetId: string; sha256: string; mime: string; widthPx: number; heightPx: number; byteSize: number;
  scanStatus: "pending" | "clean" | "quarantined" | "unknown"; scanEvidenceRef: string | null;
}>;
export type IntakeJobRecord = Readonly<{
  jobId: string; medusaOrderId: string; storefrontId: string; state: string; compositionId: string; compositionVersionId: string; sceneSha256: string;
  printProfileId: string; printProfileVersion: string; scene: unknown; profile: unknown; profileDefinitionSha256: string; medusaVariantId: string;
  assets: readonly IntakeAssetRow[];
}>;

/** Current scan status = the `to_status` of the asset's highest event, `pending` when none exists (ADR-0022 D3), as `composition-store` reads it. */
const SCAN_STATUS = (alias: string) => `COALESCE((SELECT e.to_status FROM vynvori_composition.asset_scan_events e
  WHERE e.asset_id = ${alias}.id AND e.composition_id = ${alias}.composition_id ORDER BY e.seq DESC LIMIT 1), 'pending')`;
const SCAN_EVIDENCE = (alias: string) => `(SELECT e.evidence_ref FROM vynvori_composition.asset_scan_events e
  WHERE e.asset_id = ${alias}.id AND e.composition_id = ${alias}.composition_id ORDER BY e.seq DESC LIMIT 1)`;

/** Everything the orchestrator verifies a job against, or `null` when the job (or its version, profile or quote) does not exist. */
export async function readIntakeJob(db: CommerceDb, jobId: string): Promise<IntakeJobRecord | null> {
  if (typeof jobId !== "string" || !UUID.test(jobId)) return null;
  const job = (await db.query<Record<string, unknown>>(
    `SELECT j.id::text AS id, j.medusa_order_id, j.storefront_id, j.state, j.composition_id::text AS composition_id, j.composition_version_id::text AS composition_version_id,
            j.scene_sha256, j.print_profile_id, j.print_profile_version, v.scene, p.definition, p.definition_sha256, q.medusa_variant_id
       FROM vynvori_production.production_jobs j
       JOIN vynvori_composition.composition_versions v ON v.composition_id = j.composition_id AND v.id = j.composition_version_id
       JOIN vynvori_composition.print_profiles p ON p.profile_id = j.print_profile_id AND p.version = j.print_profile_version
       JOIN vynvori_commerce.commerce_quotes q ON q.quote_id = j.quote_id
      WHERE j.id = $1`, [jobId])).rows[0];
  if (!job) return null;
  const assets = (await db.query<Record<string, unknown>>(
    `SELECT a.id::text AS id, a.sha256, a.mime, a.width_px, a.height_px, a.byte_size, ${SCAN_STATUS("a")} AS scan_status, ${SCAN_EVIDENCE("a")} AS scan_evidence_ref
       FROM vynvori_composition.assets a WHERE a.composition_id = $1 ORDER BY a.id`, [job.composition_id])).rows;
  return {
    jobId: String(job.id), medusaOrderId: String(job.medusa_order_id), storefrontId: String(job.storefront_id), state: String(job.state),
    compositionId: String(job.composition_id), compositionVersionId: String(job.composition_version_id), sceneSha256: String(job.scene_sha256),
    printProfileId: String(job.print_profile_id), printProfileVersion: String(job.print_profile_version), scene: job.scene, profile: job.definition,
    profileDefinitionSha256: String(job.definition_sha256), medusaVariantId: String(job.medusa_variant_id),
    assets: assets.map(row => {
      const scanStatus = String(row.scan_status);
      if (!SCAN.has(scanStatus)) throw new Error("asset row read with an unknown scan status");
      return {
        assetId: String(row.id), sha256: String(row.sha256), mime: String(row.mime), widthPx: Number(row.width_px), heightPx: Number(row.height_px),
        byteSize: Number(row.byte_size), scanStatus: scanStatus as IntakeAssetRow["scanStatus"], scanEvidenceRef: row.scan_evidence_ref === null ? null : String(row.scan_evidence_ref),
      };
    }),
  };
}

const TOPIC = /^[a-z][a-z0-9_.]{1,80}$/;
const MAX_BATCH = 1000;
const positive = (value: unknown, max: number): number => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) throw new RangeError("production intake: invalid claim argument");
  return value;
};

/**
 * M4's `claimOutbox` with ONE addition: only the named topics are leased. M4's claim takes any due message, so a consumer of one topic
 * would lease (and, by failing, spend attempts on) messages meant for another. Same lease, attempt-cap and dead-letter semantics, same
 * SKIP LOCKED single statement; acknowledge and fail with M4's `ackOutbox` and `failOutbox`, which match on the claim token.
 */
export async function claimOutboxTopics(db: CommerceDb, options: Readonly<{ topics: readonly string[]; limit: number; leaseSeconds: number; maxAttempts: number }>): Promise<{ claimed: OutboxMessage[]; deadLettered: OutboxMessage[] }> {
  if (!Array.isArray(options?.topics) || options.topics.length < 1 || options.topics.length > 8 || !options.topics.every(topic => typeof topic === "string" && TOPIC.test(topic))) throw new RangeError("production intake: invalid topics");
  const limit = positive(options.limit, MAX_BATCH), lease = positive(options.leaseSeconds, 86_400), max = positive(options.maxAttempts, 10_000);
  const rows = (await db.query<Record<string, unknown>>(
    `WITH picked AS MATERIALIZED (
       SELECT id, attempts FROM vynvori_commerce.integration_outbox
        WHERE topic = ANY($4::text[]) AND ((state = 'pending' AND next_attempt_at <= now()) OR (state = 'in_flight' AND lease_until <= now()))
        ORDER BY next_attempt_at, id LIMIT $1 FOR UPDATE SKIP LOCKED),
     exhausted AS (
       UPDATE vynvori_commerce.integration_outbox o SET state = 'dead', lease_until = NULL, claim_token = NULL, last_error = 'ATTEMPTS_EXHAUSTED'
         FROM picked p WHERE o.id = p.id AND p.attempts >= $3
       RETURNING o.id::text AS id, o.topic, o.aggregate_id, o.idempotency_key, o.payload, o.attempts, NULL::text AS claim_token, true AS dead),
     leased AS (
       UPDATE vynvori_commerce.integration_outbox o SET state = 'in_flight', attempts = o.attempts + 1, lease_until = now() + make_interval(secs => $2),
              claim_token = gen_random_uuid()
         FROM picked p WHERE o.id = p.id AND p.attempts < $3
       RETURNING o.id::text AS id, o.topic, o.aggregate_id, o.idempotency_key, o.payload, o.attempts, o.claim_token::text AS claim_token, false AS dead)
     SELECT * FROM leased UNION ALL SELECT * FROM exhausted`,
    [limit, lease, max, [...options.topics]])).rows;
  const toMessage = (row: Record<string, unknown>): OutboxMessage => ({
    id: String(row.id), topic: String(row.topic), aggregateId: String(row.aggregate_id), idempotencyKey: String(row.idempotency_key),
    payload: row.payload as Record<string, unknown>, attempts: Number(row.attempts), claimToken: row.claim_token === null ? "" : String(row.claim_token),
  });
  const byId = (a: OutboxMessage, b: OutboxMessage) => (a.id < b.id ? -1 : 1);
  return {
    claimed: rows.filter(row => row.dead === false).map(toMessage).sort(byId),
    // A message dead-lettered by this claim: its attempts were spent when it came due (for example a lease that lapsed on the last attempt).
    deadLettered: rows.filter(row => row.dead === true).map(toMessage).sort(byId),
  };
}

/**
 * The S6 definer for the outcome and the outbox row of its event, in ONE transaction on one dedicated connection: either both commit
 * (the state and the announcement of it) or neither does. The definer's refusals surface as `ProductionJobError`; a conflicting event
 * under the same key is M4's `CommerceStoreError` `EVENT_CONFLICT` and also rolls the state change back.
 */
export async function recordPreflightWithEvent(pool: IntakePool, jobId: string, outcome: PreflightOutcome, event: PreflightCompletedEventV1 | null): Promise<string> {
  const conn = await pool.connect();
  let broken = false;
  try {
    await conn.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const state = await recordPreflight(conn, jobId, outcome);
    if (event) await enqueueOutbox(conn, { topic: event.eventType, aggregateId: event.aggregateId, idempotencyKey: event.idempotencyKey, payload: event as unknown as Record<string, unknown> });
    await conn.query("COMMIT");
    return state;
  } catch (error) {
    try { await conn.query("ROLLBACK"); } catch { broken = true; }
    throw error;
  } finally { conn.release(broken); }
}

/** Wires the orchestrator's ports to PostgreSQL. Holds no connection between calls. */
export function createProductionIntakeStore(pool: IntakePool) {
  return {
    readJob: (jobId: string) => readIntakeJob(pool, jobId),
    startPreflight: (jobId: string, evidenceRef: string) => startPreflight(pool, jobId, evidenceRef),
    recordOutcome: (jobId: string, outcome: PreflightOutcome, event: PreflightCompletedEventV1 | null) => recordPreflightWithEvent(pool, jobId, outcome, event),
    markException: (jobId: string, reason: string, evidenceRef: string) => markException(pool, jobId, reason, null, evidenceRef),
    manifests: {
      record: (input: RenderManifestInput) => recordRenderManifest(pool, input),
      find: (jobId: string, key: string) => findRenderManifest(pool, jobId, key),
      link: (proofManifestId: string, masterManifestId: string) => linkProofToMaster(pool, proofManifestId, masterManifestId),
    },
  };
}

/** The outbox half of the orchestrator's ports: topic-filtered claim, and M4's token-checked acknowledge and fail. */
export function createIntakeOutbox(pool: CommerceDb) {
  return {
    claim: (options: Readonly<{ topics: readonly string[]; limit: number; leaseSeconds: number; maxAttempts: number }>) => claimOutboxTopics(pool, options),
    ack: (id: string, claimToken: string) => ackOutbox(pool, id, claimToken),
    fail: (id: string, claimToken: string, options: Readonly<{ retryAfterSeconds: number; maxAttempts: number; errorCode: string }>) => failOutbox(pool, id, claimToken, options),
  };
}
