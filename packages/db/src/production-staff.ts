import "server-only";
import { PLANE_E_GRAPH, type PlaneEState } from "@vynvori/contracts/state-machines";
import { ProductionJobError, UUID, callProduction, mapProductionError, requireThat, type Query } from "./production-jobs";

/**
 * Staff-side reads and the assertion nonce store for the QA API (M5 S8; ADR-0031 D11 and the S8 addendum).
 *
 * Reads only, plus one write: consuming a staff assertion nonce through the production 0008 command (no direct table write anywhere).
 * Nothing here decides authority. The QA API calls the staff foundation (M8a SA2) for every request first, with the job's storefront
 * and owner taken from `getJobForStaff`, and only then shows or changes anything. Customer reads are S10's projection, not these.
 *
 * Every function takes a `Query` (Pool or PoolClient), opens no connection, reads no environment and has no clock: the database
 * clock decides nonce windows. Timestamps come back as microsecond UTC strings, so a cursor round-trips exactly.
 */
const STOREFRONT = /^[a-z][a-z0-9-]{1,30}$/;
const MEDUSA_ID = /^[A-Za-z0-9_]{1,128}$/;
const NONCE = /^[A-Za-z0-9_-]{22,64}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const ts = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export const PRODUCTION_JOB_STATES: readonly PlaneEState[] = Object.freeze([...PLANE_E_GRAPH.keys()] as PlaneEState[]);
const STATES = new Set<string>(PRODUCTION_JOB_STATES);
export const isProductionJobState = (value: string): value is PlaneEState => STATES.has(value);

// ---- assertion nonces (production 0008) -----------------------------------------------------------------------------------------

/**
 * Consumes a staff assertion nonce once. `true`: first use. `false`: the nonce was already used (a replay), or the database refused the
 * window (expired, or further ahead than `maxLifetimeSeconds`). Any other failure is thrown, and the caller must treat it as an outage
 * (deny, never allow).
 */
export async function consumeStaffAssertionNonce(db: Query, input: Readonly<{ nonce: string; profileId: string; expiresAtSeconds: number; maxLifetimeSeconds: number }>): Promise<boolean> {
  requireThat(NONCE.test(input.nonce) && UUID.test(input.profileId) && Number.isSafeInteger(input.expiresAtSeconds) && input.expiresAtSeconds > 0
    && Number.isSafeInteger(input.maxLifetimeSeconds) && input.maxLifetimeSeconds > 0 && input.maxLifetimeSeconds <= 2_147_483_647);
  try {
    const result = await db.query("SELECT vynvori_production.consume_staff_assertion_nonce($1, $2, to_timestamp($3), $4) AS fresh",
      [input.nonce, input.profileId, input.expiresAtSeconds, input.maxLifetimeSeconds]);
    return result.rows[0]?.fresh === true;
  } catch (error) {
    if ((error as { code?: string }).code === "22023") return false; // outside the window the database accepts: refused, never an outage
    throw error;
  }
}

// ---- job detail for staff --------------------------------------------------------------------------------------------------------

export type StaffJobDecision = Readonly<{
  decisionId: string; bindingSeq: number; decision: string; roleSnapshot: string; actorUserId: string; reason: string | null; decidedAt: string; invalidated: boolean;
}>;
export type StaffJobHold = Readonly<{ holdId: string; scope: string; reasonCode: string; placedAt: string }>;
export type StaffJobDetail = Readonly<{
  jobId: string; ownerUserId: string; storefrontId: string; medusaOrderId: string; medusaLineItemId: string;
  state: PlaneEState; stateReason: string | null; createdAt: string; stateAt: string;
  compositionVersionId: string; sceneSha256: string; printProfileId: string; printProfileVersion: string;
  binding: Readonly<{ seq: number; proofSha256: string; masterSha256: string; proofManifestId: string; masterManifestId: string; preflightReportSha256: string }> | null;
  validApprovals: number; requiredApprovals: number; requiredApprovalsSnapshot: number | null; customerApprovalMissing: boolean; onHold: boolean;
  decisions: readonly StaffJobDecision[]; activeHolds: readonly StaffJobHold[];
  assetSubjects: readonly Readonly<{ assetId: string; sha256: string }>[]; fontSubjects: readonly Readonly<{ fontId: string; fontSha256: string }>[];
}>;

/**
 * Everything a reviewer is shown about one job, or `null` for an unknown id. `ownerUserId` is for the staff self-dealing check only and
 * is never put in a response. The asset and font subjects mirror `lock_production_job_for_release` (without its lock), so the QA
 * decision asks the rights port about exactly what the release will ask about; a DB test compares the two.
 */
export async function getJobForStaff(db: Query, jobId: string): Promise<StaffJobDetail | null> {
  if (!UUID.test(jobId)) return null;
  const row = (await db.query(
    `SELECT j.id, j.owner_user_id, j.storefront_id, j.medusa_order_id, j.medusa_line_item_id, j.state, j.state_reason,
            ${ts("j.created_at")} AS created_at, ${ts("j.state_at")} AS state_at, j.composition_version_id, j.scene_sha256, j.print_profile_id, j.print_profile_version,
            b.seq, b.proof_sha256, b.master_sha256, b.proof_manifest_id, b.master_manifest_id, b.preflight_report_sha256,
            vynvori_production.production_valid_approvals(j.id) AS valid, vynvori_production.production_required_approvals(j.id) AS required,
            (SELECT p.required_approvals FROM vynvori_production.production_qa_policies p WHERE p.production_job_id = j.id) AS policy,
            vynvori_production.production_customer_approval_missing(j.id) AS customer_missing, vynvori_production.production_job_on_hold(j.id) AS on_hold,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('assetId', a.id::text, 'sha256', a.sha256) ORDER BY a.sha256 COLLATE "C")
                        FROM (SELECT DISTINCT ON (x.sha256) x.id, x.sha256 FROM vynvori_composition.assets x
                               WHERE x.composition_id = j.composition_id AND x.sha256 = ANY (v.source_asset_sha256) ORDER BY x.sha256, x.id) a), '[]'::jsonb) AS asset_subjects,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('fontId', f.font_id, 'fontSha256', f.sha256) ORDER BY f.sha256 COLLATE "C")
                        FROM (SELECT DISTINCT ON (l ->> 'fontFileSha256') l ->> 'fontAssetId' AS font_id, l ->> 'fontFileSha256' AS sha256
                                FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v.scene -> 'pages') = 'array' THEN v.scene -> 'pages' ELSE '[]'::jsonb END) pg,
                                     jsonb_array_elements(CASE WHEN jsonb_typeof(pg -> 'layers') = 'array' THEN pg -> 'layers' ELSE '[]'::jsonb END) l
                               WHERE l ->> 'fontFileSha256' = ANY (v.source_font_sha256) ORDER BY l ->> 'fontFileSha256', l ->> 'fontAssetId') f), '[]'::jsonb) AS font_subjects
       FROM vynvori_production.production_jobs j
       JOIN vynvori_composition.composition_versions v ON v.id = j.composition_version_id
       LEFT JOIN vynvori_production.production_job_bindings b ON b.production_job_id = j.id AND b.seq = vynvori_production.production_current_binding_seq(j.id)
      WHERE j.id = $1`, [jobId])).rows[0];
  if (!row) return null;
  const decisions = (await db.query(
    `SELECT d.id, d.binding_seq, d.decision, d.role_snapshot, d.actor_user_id, d.reason, ${ts("d.decided_at")} AS decided_at,
            EXISTS (SELECT 1 FROM vynvori_production.qa_approval_invalidations i WHERE i.qa_decision_id = d.id) AS invalidated
       FROM vynvori_production.qa_decisions d WHERE d.production_job_id = $1 ORDER BY d.decided_at, d.id`, [jobId])).rows;
  const holds = (await db.query(
    `SELECT h.id, h.scope, h.reason_code, ${ts("h.placed_at")} AS placed_at
       FROM vynvori_production.production_holds h JOIN vynvori_production.production_jobs j ON j.id = $1
      WHERE ((h.scope = 'job' AND h.production_job_id = j.id)
          OR (h.scope = 'line_item' AND h.medusa_order_id = j.medusa_order_id AND h.medusa_line_item_id = j.medusa_line_item_id)
          OR (h.scope = 'storefront' AND h.storefront_id = j.storefront_id))
        AND NOT EXISTS (SELECT 1 FROM vynvori_production.production_hold_lifts l WHERE l.hold_id = h.id)
      ORDER BY h.placed_at, h.id`, [jobId])).rows;
  const state = String(row.state);
  if (!isProductionJobState(state)) throw new ProductionJobError("STATE_CONFLICT"); // a state the contract does not know is never shown as one
  return Object.freeze({
    jobId: String(row.id), ownerUserId: String(row.owner_user_id), storefrontId: String(row.storefront_id),
    medusaOrderId: String(row.medusa_order_id), medusaLineItemId: String(row.medusa_line_item_id),
    state, stateReason: (row.state_reason as string | null) ?? null, createdAt: String(row.created_at), stateAt: String(row.state_at),
    compositionVersionId: String(row.composition_version_id), sceneSha256: String(row.scene_sha256),
    printProfileId: String(row.print_profile_id), printProfileVersion: String(row.print_profile_version),
    binding: row.seq === null ? null : Object.freeze({
      seq: Number(row.seq), proofSha256: String(row.proof_sha256), masterSha256: String(row.master_sha256),
      proofManifestId: String(row.proof_manifest_id), masterManifestId: String(row.master_manifest_id), preflightReportSha256: String(row.preflight_report_sha256),
    }),
    validApprovals: Number(row.valid), requiredApprovals: Number(row.required), requiredApprovalsSnapshot: row.policy === null ? null : Number(row.policy),
    customerApprovalMissing: row.customer_missing === true, onHold: row.on_hold === true,
    decisions: Object.freeze(decisions.map(d => Object.freeze({
      decisionId: String(d.id), bindingSeq: Number(d.binding_seq), decision: String(d.decision), roleSnapshot: String(d.role_snapshot),
      actorUserId: String(d.actor_user_id), reason: (d.reason as string | null) ?? null, decidedAt: String(d.decided_at), invalidated: d.invalidated === true,
    }))),
    activeHolds: Object.freeze(holds.map(h => Object.freeze({ holdId: String(h.id), scope: String(h.scope), reasonCode: String(h.reason_code), placedAt: String(h.placed_at) }))),
    assetSubjects: Object.freeze((row.asset_subjects as { assetId: string; sha256: string }[]).map(s => Object.freeze({ assetId: s.assetId, sha256: s.sha256 }))),
    fontSubjects: Object.freeze((row.font_subjects as { fontId: string; fontSha256: string }[]).map(s => Object.freeze({ fontId: s.fontId, fontSha256: s.fontSha256 }))),
  });
}

// ---- QA queue ------------------------------------------------------------------------------------------------------------------

export type QaQueueItem = Readonly<{
  jobId: string; state: PlaneEState; stateReason: string | null; createdAt: string; stateAt: string;
  bindingSeq: number | null; validApprovals: number; requiredApprovals: number; onHold: boolean;
}>;
export type QaQueuePage = Readonly<{ items: readonly QaQueueItem[]; next: Readonly<{ createdAt: string; jobId: string }> | null; counts: Readonly<Partial<Record<PlaneEState, number>>> }>;
export type QaQueueQuery = Readonly<{ storefrontId: string; state: PlaneEState | null; after: Readonly<{ createdAt: string; jobId: string }> | null; limit: number }>;

/**
 * One storefront's jobs, oldest first, keyset-paged on (created_at, id), with the count of that storefront's jobs in every state (the
 * per-storefront pending counts D13 asks for). The caller has already authorized the staff member for this storefront.
 */
export async function listQaQueue(db: Query, query: QaQueueQuery): Promise<QaQueuePage> {
  requireThat(STOREFRONT.test(query.storefrontId) && (query.state === null || isProductionJobState(query.state))
    && Number.isSafeInteger(query.limit) && query.limit >= 1 && query.limit <= 1000
    && (query.after === null || (INSTANT.test(query.after.createdAt) && !Number.isNaN(Date.parse(query.after.createdAt)) && UUID.test(query.after.jobId))));
  try {
    const rows = (await db.query(
      `SELECT j.id, j.state, j.state_reason, ${ts("j.created_at")} AS created_at, ${ts("j.state_at")} AS state_at,
              vynvori_production.production_current_binding_seq(j.id) AS seq,
              vynvori_production.production_valid_approvals(j.id) AS valid, vynvori_production.production_required_approvals(j.id) AS required,
              vynvori_production.production_job_on_hold(j.id) AS on_hold
         FROM vynvori_production.production_jobs j
        WHERE j.storefront_id = $1 AND ($2::text IS NULL OR j.state = $2)
          AND ($3::timestamptz IS NULL OR (j.created_at, j.id) > ($3::timestamptz, $4::uuid))
        ORDER BY j.created_at, j.id
        LIMIT $5`,
      [query.storefrontId, query.state, query.after?.createdAt ?? null, query.after?.jobId ?? null, query.limit + 1])).rows;
    const counts = (await db.query(
      "SELECT j.state, count(*)::integer AS n FROM vynvori_production.production_jobs j WHERE j.storefront_id = $1 GROUP BY j.state ORDER BY j.state", [query.storefrontId])).rows;
    const page = rows.slice(0, query.limit).map(row => {
      const state = String(row.state);
      if (!isProductionJobState(state)) throw new ProductionJobError("STATE_CONFLICT");
      return Object.freeze({
        jobId: String(row.id), state, stateReason: (row.state_reason as string | null) ?? null, createdAt: String(row.created_at), stateAt: String(row.state_at),
        bindingSeq: row.seq === null ? null : Number(row.seq), validApprovals: Number(row.valid), requiredApprovals: Number(row.required), onHold: row.on_hold === true,
      });
    });
    const last = page[page.length - 1];
    const tally: Partial<Record<PlaneEState, number>> = {};
    for (const row of counts) { const state = String(row.state); if (isProductionJobState(state)) tally[state] = Number(row.n); }
    return Object.freeze({ items: Object.freeze(page), next: rows.length > query.limit && last ? Object.freeze({ createdAt: last.createdAt, jobId: last.jobId }) : null, counts: Object.freeze(tally) });
  } catch (error) { return mapProductionError(error); }
}

// ---- hold targets (for authorizing a hold or a lift) ------------------------------------------------------------------------------

export type StaffHoldTarget = Readonly<{
  holdId: string; scope: "job" | "line_item" | "storefront"; lifted: boolean;
  /** The storefronts the hold covers today, and the owners of the jobs it covers: the staff check runs once per storefront, owners excluded. */
  storefrontIds: readonly string[]; ownerUserIds: readonly string[];
}>;

/** What one existing hold covers, or `null` for an unknown id. */
export async function getHoldForStaff(db: Query, holdId: string): Promise<StaffHoldTarget | null> {
  if (!UUID.test(holdId)) return null;
  const row = (await db.query(
    `SELECT h.id, h.scope, EXISTS (SELECT 1 FROM vynvori_production.production_hold_lifts l WHERE l.hold_id = h.id) AS lifted,
            CASE WHEN h.scope = 'storefront' THEN ARRAY[h.storefront_id]
                 ELSE COALESCE((SELECT array_agg(DISTINCT j.storefront_id ORDER BY j.storefront_id) FROM vynvori_production.production_jobs j
                                 WHERE (h.scope = 'job' AND j.id = h.production_job_id)
                                    OR (h.scope = 'line_item' AND j.medusa_order_id = h.medusa_order_id AND j.medusa_line_item_id = h.medusa_line_item_id)), ARRAY[]::text[]) END AS storefronts,
            COALESCE((SELECT array_agg(DISTINCT j.owner_user_id::text ORDER BY j.owner_user_id::text) FROM vynvori_production.production_jobs j
                       WHERE (h.scope = 'job' AND j.id = h.production_job_id)
                          OR (h.scope = 'line_item' AND j.medusa_order_id = h.medusa_order_id AND j.medusa_line_item_id = h.medusa_line_item_id)
                          OR (h.scope = 'storefront' AND j.storefront_id = h.storefront_id)), ARRAY[]::text[]) AS owners
       FROM vynvori_production.production_holds h WHERE h.id = $1`, [holdId])).rows[0];
  if (!row) return null;
  return Object.freeze({
    holdId: String(row.id), scope: String(row.scope) as StaffHoldTarget["scope"], lifted: row.lifted === true,
    storefrontIds: Object.freeze((row.storefronts as string[]).map(String)), ownerUserIds: Object.freeze((row.owners as string[]).map(String)),
  });
}

/** The storefronts and owners of the jobs on one order line (a line-item hold covers them). Empty when no job exists for the line. */
export async function getLineItemForStaff(db: Query, medusaOrderId: string, medusaLineItemId: string): Promise<Readonly<{ storefrontIds: readonly string[]; ownerUserIds: readonly string[] }>> {
  requireThat(MEDUSA_ID.test(medusaOrderId) && MEDUSA_ID.test(medusaLineItemId));
  return callProduction(db,
    `SELECT COALESCE(array_agg(DISTINCT j.storefront_id ORDER BY j.storefront_id), ARRAY[]::text[]) AS storefronts,
            COALESCE(array_agg(DISTINCT j.owner_user_id::text ORDER BY j.owner_user_id::text), ARRAY[]::text[]) AS owners
       FROM vynvori_production.production_jobs j WHERE j.medusa_order_id = $1 AND j.medusa_line_item_id = $2`,
    [medusaOrderId, medusaLineItemId],
    row => Object.freeze({ storefrontIds: Object.freeze((row.storefronts as string[]).map(String)), ownerUserIds: Object.freeze((row.owners as string[]).map(String)) }));
}
