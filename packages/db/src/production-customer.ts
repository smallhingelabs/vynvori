import "server-only";
import { ProductionJobError, recordCustomerProofApproval, type Query } from "./production-jobs";

/**
 * Owner-scoped production reads for the CUSTOMER order view and the one customer command (M5 S10; ADR-0031 D7, D8, D14 and the S10 addendum). Library only: the
 * single gated composition root under apps/web (`apps/web/src/server/production-runtime.ts`) imports it, and a static test keeps every other file out.
 *
 * - READS only: this module never inserts, updates or deletes a table. The one command, the customer's approval of a re-rendered proof, is
 *   `recordCustomerProofApproval` (production 0004): the database checks the owner, the state and the exact current proof hash.
 * - Scope is the verified session profile AND the deploy's own storefront, both in the WHERE clause. Another customer's order, another brand's order and an order
 *   with no job are the same empty answer, so a route can only say NOT_FOUND.
 * - The answer carries only what the customer view may use. The proof manifest id and hash appear ONLY while the job waits for the customer's approval
 *   (`needs_customer_reapproval`) and the proof is a rendered QA proof; in every other state both are null. A print master, a staff id, a hold reason, an evidence
 *   reference and a binding hash never leave this module.
 * - Nothing here has a default, a limit or a value. The proof grant lifetime is the caller's founder value (an unset lifetime closes minting upstream).
 */
export { ProductionJobError, type Query };
export { consumeProofGrant, issueProofGrant, validateProofGrant } from "./render-manifests";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MEDUSA_ID = /^[A-Za-z0-9_]{1,128}$/;
const STOREFRONT = /^[a-z][a-z0-9-]{1,30}$/;
const SHA256 = /^[0-9a-f]{64}$/;

export type CustomerJobRow = Readonly<{
  jobId: string;
  medusaLineItemId: string;
  storefrontId: string;
  state: string;
  /** ISO 8601 from the database clock. */
  stateAt: string;
  /** Set only while the job waits for the customer's approval and the current proof is a rendered QA proof. */
  proofManifestId: string | null;
  proofSha256: string | null;
  /** Distinct valid human approvals on the CURRENT binding reach the required count. */
  humanQaApproved: boolean;
  onHold: boolean;
}>;

/** Every production job of one order that this customer owns on this storefront, in a stable order. Empty means "not yours or not found". */
export async function readCustomerOrderJobs(db: Query, input: Readonly<{ ownerUserId: string; medusaOrderId: string; storefrontId: string }>): Promise<readonly CustomerJobRow[]> {
  if (!UUID.test(input.ownerUserId) || !MEDUSA_ID.test(input.medusaOrderId) || !STOREFRONT.test(input.storefrontId)) return [];
  const result = await db.query(
    `SELECT j.id, j.medusa_line_item_id, j.storefront_id, j.state, to_char(j.state_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS state_at,
            CASE WHEN j.state = 'needs_customer_reapproval' AND m.render_state = 'rendered' AND m.output_variant = 'qa_proof' THEN b.proof_manifest_id END AS proof_manifest_id,
            CASE WHEN j.state = 'needs_customer_reapproval' AND m.render_state = 'rendered' AND m.output_variant = 'qa_proof' THEN b.proof_sha256 END AS proof_sha256,
            (vynvori_production.production_valid_approvals(j.id) >= vynvori_production.production_required_approvals(j.id)) AS human_qa_approved,
            vynvori_production.production_job_on_hold(j.id) AS on_hold
       FROM vynvori_production.production_jobs j
       LEFT JOIN vynvori_production.production_job_bindings b ON b.production_job_id = j.id AND b.seq = vynvori_production.production_current_binding_seq(j.id)
       LEFT JOIN vynvori_production.render_artifact_manifests m ON m.id = b.proof_manifest_id
      WHERE j.owner_user_id = $1 AND j.medusa_order_id = $2 AND j.storefront_id = $3
      ORDER BY j.medusa_line_item_id, j.id`,
    [input.ownerUserId, input.medusaOrderId, input.storefrontId]);
  return result.rows.map(row => Object.freeze({
    jobId: String(row.id), medusaLineItemId: String(row.medusa_line_item_id), storefrontId: String(row.storefront_id), state: String(row.state), stateAt: String(row.state_at),
    proofManifestId: row.proof_manifest_id === null || row.proof_manifest_id === undefined ? null : String(row.proof_manifest_id),
    proofSha256: row.proof_sha256 === null || row.proof_sha256 === undefined ? null : String(row.proof_sha256),
    humanQaApproved: row.human_qa_approved === true, onHold: row.on_hold === true,
  }));
}

export type CustomerApprovalOutcome = Readonly<{ ok: true; recorded: boolean }> | Readonly<{ ok: false; code: "NOT_FOUND" | "PROOF_NOT_CURRENT" | "IDEMPOTENCY_CONFLICT" | "INVALID" }>;

/**
 * The customer's explicit, hash-bound approval of the proof they were shown (D8). `recorded: false` is an exact replay (same approval id, owner, job and hash).
 * A hash that is not the current proof is `PROOF_NOT_CURRENT`; a foreign, unknown or wrong-state job is `NOT_FOUND` (the same answer); the same key with different
 * content is `IDEMPOTENCY_CONFLICT`. Any other failure is rethrown, so a route answers "unavailable", never a guess.
 */
export async function approveCustomerProof(db: Query, input: Readonly<{ approvalId: string; jobId: string; ownerUserId: string; proofSha256: string }>): Promise<CustomerApprovalOutcome> {
  if (!UUID.test(input.approvalId) || !UUID.test(input.jobId) || !UUID.test(input.ownerUserId)) return { ok: false, code: "NOT_FOUND" };
  if (!SHA256.test(input.proofSha256)) return { ok: false, code: "INVALID" };
  try { return { ok: true, recorded: await recordCustomerProofApproval(db, input) }; }
  catch (error) {
    if (error instanceof ProductionJobError) {
      if (error.code === "NOT_FOUND") return { ok: false, code: "NOT_FOUND" };
      if (error.code === "PROOF_NOT_CURRENT") return { ok: false, code: "PROOF_NOT_CURRENT" };
      if (error.code === "REPLAY_CONTENT_MISMATCH") return { ok: false, code: "IDEMPOTENCY_CONFLICT" };
      if (error.code === "INPUT_INVALID") return { ok: false, code: "INVALID" };
    }
    throw error;
  }
}
