import "server-only";
import { QaDecisionKindSchema, type QaDecisionKind } from "@vynvori/contracts/production-internal";
import { ProductionJobError, REF, SHA256, UUID, callProduction, requireThat, type Query } from "./production-jobs";

/**
 * Human QA decisions (M5 S6; ADR-0031 D4 and the S6 addendum). One append-only row per decision, bound to the job's CURRENT proof and
 * master binding and to its scene, version and profile: a decision on anything else is HASH_MISMATCH. The definer
 * `record_qa_decision` decides the outcome; this module only shapes the call.
 *
 *  - The actor is a verified profile id, never the order's own customer, and its role snapshot must be `qa_reviewer` or `administrator`.
 *    The role and step-up marker come from the staff assertion S8 verified (M8a SA2); the database does not read the staff tables.
 *  - An approval needs a cleared rights item showing the job's storefront, a step-up marker no older than `stepUpMaxAgeSeconds` (a
 *    founder value owned by the staff foundation; unset denies), and the customer's approval of the current proof where one is due.
 *  - Two-person review: `setQaPolicy` snapshots the per-job threshold (1 or 2) once, before any decision. Unset means one decision.
 *    The same reviewer approving twice never counts twice.
 */
export type QaDecisionInput = Readonly<{
  decisionId: string; jobId: string; actorUserId: string; roleSnapshot: string; stepUpAt: string | null;
  proofSha256: string; masterSha256: string; printProfileId: string; printProfileVersion: string; compositionVersionId: string; sceneSha256: string;
  rights: Readonly<{ outcome: "cleared" | "not_cleared"; storefrontShown: string }>;
  decision: QaDecisionKind; reason: string | null; evidenceRefs: readonly string[];
}>;

export async function recordQaDecision(db: Query, config: Readonly<{ stepUpMaxAgeSeconds?: number }>, input: QaDecisionInput): Promise<{ decisionId: string; created: boolean; jobState: string }> {
  requireThat(UUID.test(input.decisionId) && UUID.test(input.jobId) && UUID.test(input.actorUserId) && UUID.test(input.compositionVersionId)
    && SHA256.test(input.proofSha256) && SHA256.test(input.masterSha256) && SHA256.test(input.sceneSha256)
    && QaDecisionKindSchema.safeParse(input.decision).success && (input.stepUpAt === null || !Number.isNaN(Date.parse(input.stepUpAt)))
    && (input.reason === null || (input.reason.length >= 1 && input.reason.length <= 500))
    && Array.isArray(input.evidenceRefs) && input.evidenceRefs.length <= 20 && input.evidenceRefs.every(ref => REF.test(ref)));
  const maxAge = config.stepUpMaxAgeSeconds !== undefined && Number.isSafeInteger(config.stepUpMaxAgeSeconds) && config.stepUpMaxAgeSeconds > 0 ? config.stepUpMaxAgeSeconds : null;
  return callProduction(db,
    "SELECT decision_id, created, job_state FROM vynvori_production.record_qa_decision($1,$2,$3,$4,$5::timestamptz,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::text[])",
    [input.decisionId, input.jobId, input.actorUserId, input.roleSnapshot, input.stepUpAt, maxAge, input.proofSha256, input.masterSha256,
      input.printProfileId, input.printProfileVersion, input.compositionVersionId, input.sceneSha256, input.rights.outcome, input.rights.storefrontShown,
      input.decision, input.reason, [...input.evidenceRefs]],
    row => ({ decisionId: String(row.decision_id), created: row.created === true, jobState: String(row.job_state) }));
}

/** Snapshot the two-person threshold for one job (1 or 2), once, before any decision. Idempotent for the same value. */
export async function setQaPolicy(db: Query, jobId: string, requiredApprovals: 1 | 2, actorUserId: string): Promise<boolean> {
  requireThat(UUID.test(jobId) && UUID.test(actorUserId) && (requiredApprovals === 1 || requiredApprovals === 2));
  return callProduction(db, "SELECT vynvori_production.set_production_qa_policy($1,$2,$3) AS created", [jobId, requiredApprovals, actorUserId], row => row.created === true);
}

export { ProductionJobError };
