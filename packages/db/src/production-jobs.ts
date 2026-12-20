import "server-only";
import { MedusaPaymentStateV1Schema } from "@vynvori/contracts/commerce-internal";
import {
  RightsDecisionV1Schema, type PaymentVerificationPort, type RightsDecisionPort, type RightsSubjectV1,
} from "@vynvori/contracts/production-internal";

/**
 * Production job store (M5 S6; ADR-0031 D3, D8, D9 and the S6 addendum). It talks to production 0004 through SECURITY DEFINER commands
 * only: this module never inserts, updates or deletes a table, and the database re-checks every edge and its evidence in the job guard.
 *
 * Rules this module cannot loosen:
 *  - A paid order is not permission to print. `releaseToPartner` locks the job, fetches payment truth NOW through
 *    `PaymentVerificationPort` and rights through `RightsDecisionPort` inside that lock, and hands the evidence to the definer, which
 *    checks it in D9's order. An absent port, an unavailable answer, an unparseable payment state, any refund, a dispute that is not
 *    `none`, a missing rights decision, an active hold, a missing or stale approval and a flag that is not exactly `true` all deny.
 *  - No value has a default. The payment re-check maximum age and the step-up maximum age are founder values the caller passes in;
 *    unset denies in the database.
 *  - Every refusal is a typed `ProductionJobError`. Unknown, foreign and wrong-state customer requests are the same `NOT_FOUND`.
 *
 * The caller supplies a `query` (a pg Pool or PoolClient). `releaseToPartner` needs ONE dedicated client (a PoolClient), because the job
 * lock is held across the payment fetch until COMMIT. This module opens no connection and reads no environment.
 */
export type Query = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> };

export const PRODUCTION_REFUSAL_CODES = Object.freeze([
  "ACTOR_NOT_ALLOWED", "ALREADY_RELEASED", "APPROVAL_MISSING", "BINDING_INVALID", "CUSTOMER_APPROVAL_MISSING", "DISPUTE_NOT_CLEAR",
  "EVIDENCE_REQUIRED", "FLAG_CLOSED", "HASH_MISMATCH", "IDEMPOTENCY_KEY_INVALID", "INPUT_INVALID", "NOT_FOUND", "ON_HOLD", "ORDER_CANCELED",
  "OUTCOME_INVALID", "PAYMENT_MAX_AGE_UNCONFIGURED", "PAYMENT_NOT_CAPTURED", "PAYMENT_REFUNDED", "PAYMENT_STALE", "PAYMENT_UNVERIFIED",
  "POLICY_ALREADY_SET", "PROFILE_NOT_APPROVED", "PROOF_NOT_CURRENT", "REASON_REQUIRED", "REPLAY_CONTENT_MISMATCH", "RIGHTS_NOT_APPROVED",
  "STATE_CONFLICT", "STEP_UP_REQUIRED", "STEP_UP_UNCONFIGURED",
] as const);
export type ProductionRefusalCode = (typeof PRODUCTION_REFUSAL_CODES)[number];
const KNOWN = new Set<string>(PRODUCTION_REFUSAL_CODES);

export class ProductionJobError extends Error {
  constructor(readonly code: ProductionRefusalCode) { super(code); this.name = "ProductionJobError"; }
}

/** Maps the definers' deliberate refusals to typed errors; anything else (a guard trigger, a dropped connection) is rethrown unchanged. */
export function mapProductionError(error: unknown): never {
  if (error instanceof ProductionJobError) throw error;
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  if (code === "P0002" && message === "NOT_FOUND") throw new ProductionJobError("NOT_FOUND");
  if ((code === "23514" || code === "23505") && typeof message === "string" && KNOWN.has(message)) throw new ProductionJobError(message as ProductionRefusalCode);
  // A table CHECK, a unique index or a foreign key refusing caller input (a reason on an approval, a second approval by one reviewer, an
  // unknown profile id): the input is invalid, and nothing was written.
  if (code === "23514" || code === "23505" || code === "23503" || code === "22P02" || code === "22023") throw new ProductionJobError("INPUT_INVALID");
  throw error;
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SHA256 = /^[0-9a-f]{64}$/;
export const CODE = /^[A-Z][A-Z0-9_]{1,63}$/;
export const REF = /^[A-Za-z0-9._:-]{1,160}$/;
export const requireThat = (ok: boolean) => { if (!ok) throw new ProductionJobError("INPUT_INVALID"); };
const optionalUuid = (value: string | null) => value === null || UUID.test(value);

export async function callProduction<T>(db: Query, text: string, values: unknown[], pick: (row: Record<string, unknown>) => T): Promise<T> {
  try {
    const result = await db.query(text, values);
    const row = result.rows[0];
    if (!row) throw new ProductionJobError("NOT_FOUND");
    return pick(row);
  } catch (error) { return mapProductionError(error); }
}
const asState = (row: Record<string, unknown>) => String(row.s);

/** pending_asset_verification | preflight_blocked -> preflight_pending, with the evidence reference of the asset verification (S7). */
export async function startPreflight(db: Query, jobId: string, evidenceRef: string): Promise<string> {
  requireThat(UUID.test(jobId) && REF.test(evidenceRef));
  return callProduction(db, "SELECT vynvori_production.start_production_preflight($1,$2) AS s", [jobId, evidenceRef], asState);
}

export type PreflightOutcome =
  | Readonly<{ outcome: "passed"; reportSha256: string; proofManifestId: string; masterManifestId: string; evidenceRef: string | null }>
  | Readonly<{ outcome: "blocked"; reportSha256: string; reason: string }>;
/** preflight_pending -> awaiting_human_qa (binds the rendered, paired proof and master) or -> preflight_blocked (with a coarse reason). */
export async function recordPreflight(db: Query, jobId: string, input: PreflightOutcome): Promise<string> {
  requireThat(UUID.test(jobId) && SHA256.test(input.reportSha256));
  if (input.outcome === "passed") {
    requireThat(UUID.test(input.proofManifestId) && UUID.test(input.masterManifestId) && (input.evidenceRef === null || REF.test(input.evidenceRef)));
    return callProduction(db, "SELECT vynvori_production.record_production_preflight($1,'passed',$2,$3,$4,NULL,$5) AS s",
      [jobId, input.reportSha256, input.proofManifestId, input.masterManifestId, input.evidenceRef], asState);
  }
  requireThat(input.outcome === "blocked" && CODE.test(input.reason));
  return callProduction(db, "SELECT vynvori_production.record_production_preflight($1,'blocked',$2,NULL,NULL,$3,NULL) AS s", [jobId, input.reportSha256, input.reason], asState);
}

/**
 * D8 material change. Returns `unchanged` when the proof and master hashes are the bound ones; otherwise the new binding is recorded,
 * every earlier approval is recorded as invalidated, and the job moves (`needs_customer_reapproval` from QA, `awaiting_human_qa` from
 * approved_for_print through the guarded G2 edge) or stays `rebound` while it already waits for the customer.
 */
export async function recordRerender(db: Query, jobId: string, proofManifestId: string, masterManifestId: string, evidenceRef: string | null): Promise<string> {
  requireThat(UUID.test(jobId) && UUID.test(proofManifestId) && UUID.test(masterManifestId) && (evidenceRef === null || REF.test(evidenceRef)));
  return callProduction(db, "SELECT vynvori_production.record_production_rerender($1,$2,$3,$4) AS s", [jobId, proofManifestId, masterManifestId, evidenceRef], asState);
}

/** The owner's explicit approval of the exact current proof (needs_customer_reapproval -> awaiting_human_qa). Idempotent on `approvalId`. */
export async function recordCustomerProofApproval(db: Query, input: Readonly<{ approvalId: string; jobId: string; ownerUserId: string; proofSha256: string }>): Promise<boolean> {
  if (!UUID.test(input.jobId) || !UUID.test(input.ownerUserId)) throw new ProductionJobError("NOT_FOUND");
  requireThat(UUID.test(input.approvalId) && SHA256.test(input.proofSha256));
  return callProduction(db, "SELECT vynvori_production.record_customer_proof_approval($1,$2,$3,$4) AS created",
    [input.approvalId, input.jobId, input.ownerUserId, input.proofSha256], row => row.created === true);
}

/** Any state with an edge to production_exception (Plane E G1 included). A coarse reason and an evidence reference are required. */
export async function markException(db: Query, jobId: string, reason: string, actorUserId: string | null, evidenceRef: string): Promise<string> {
  requireThat(UUID.test(jobId) && CODE.test(reason) && REF.test(evidenceRef) && optionalUuid(actorUserId));
  return callProduction(db, "SELECT vynvori_production.mark_production_exception($1,$2,$3,$4) AS s", [jobId, reason, actorUserId, evidenceRef], asState);
}

/** One job, any cancellable state (pre-release or approved_for_print). Already cancelled is a no-op. */
export async function cancelBeforeRelease(db: Query, jobId: string, reason: string, actorUserId: string | null): Promise<string> {
  requireThat(UUID.test(jobId) && CODE.test(reason) && optionalUuid(actorUserId));
  return callProduction(db, "SELECT vynvori_production.cancel_production_job_before_release($1,$2,$3) AS s", [jobId, reason, actorUserId], asState);
}

// ---- release (D9) ------------------------------------------------------------------------------------------------------------------

export type ReleaseDeps = Readonly<{
  /** M4's `MedusaCommercePort` view. Absent means deny. */
  payments?: PaymentVerificationPort;
  /** The founder's rights process. Absent means deny (D10). */
  rights?: RightsDecisionPort;
  /** `production.print_release`, evaluated by the caller. Only `true` releases; a throw is closed. */
  printReleaseEnabled: () => boolean;
  /** Founder value: maximum age of the payment fetch, seconds. Unset denies (in the database). */
  paymentMaxAgeSeconds?: number;
  /** Founder value owned by the staff foundation (`M8A_STAFF_STEP_UP_MAX_AGE_SECONDS`). Unset denies (in the database). */
  stepUpMaxAgeSeconds?: number;
  signal: AbortSignal;
}>;

export type ReleaseInput = Readonly<{
  releaseId: string; jobId: string; idempotencyKey: string; partnerRef: string;
  /** The staff actor S8 verified, with the role and step-up marker of its assertion. */
  actorUserId: string; actorRole: string; stepUpAt: string | null;
}>;

const IDEMPOTENCY = /^[A-Za-z0-9._:-]{8,200}$/;
const PARTNER = /^[A-Za-z0-9._:-]{1,128}$/;
const RELEASED_OR_LATER = new Set(["released_to_partner", "printing", "printed", "packed", "awaiting_dispatch", "shipped", "delivered"]);
const positiveOrNull = (value: number | undefined) => (value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : null);
const flagValue = (evaluate: () => boolean) => { try { return evaluate() === true; } catch { return false; } };

/** Asks the rights port about every subject; any absent, unavailable, malformed or non-approving answer denies the whole release. */
async function collectRights(port: RightsDecisionPort | undefined, storefrontId: string, subjects: RightsSubjectV1[], signal: AbortSignal) {
  if (!port) throw new ProductionJobError("RIGHTS_NOT_APPROVED");
  const evidence: Record<string, unknown>[] = [];
  for (const subject of subjects) {
    let outcome;
    try { outcome = await port.decide({ subject, storefrontId, use: "print" }, signal); } catch { throw new ProductionJobError("RIGHTS_NOT_APPROVED"); }
    if (outcome?.kind !== "decided") throw new ProductionJobError("RIGHTS_NOT_APPROVED");
    const parsed = RightsDecisionV1Schema.safeParse(outcome.value);
    if (!parsed.success) throw new ProductionJobError("RIGHTS_NOT_APPROVED");
    const decision = parsed.data, sha = subject.kind === "asset" ? subject.sha256 : subject.fontSha256;
    const answered = decision.subject.kind === "asset" ? decision.subject.sha256 : decision.subject.fontSha256;
    if (decision.subject.kind !== subject.kind || answered !== sha || decision.storefrontId !== storefrontId || decision.decision !== "approved") {
      throw new ProductionJobError("RIGHTS_NOT_APPROVED");
    }
    evidence.push({ kind: subject.kind, sha256: sha, storefrontId: decision.storefrontId, use: decision.use, decision: decision.decision, policyVersion: decision.policyVersion, decidedAt: decision.decidedAt });
  }
  return evidence;
}

/**
 * The one release path (D9). In ONE transaction on the given client: lock the job; if it is already released, replay (same release,
 * key, partner and actor returns `created: false`, anything else is ALREADY_RELEASED) without fetching anything; otherwise fetch payment
 * truth and rights decisions inside the lock and let the definer check, in order, actor and step-up, payment, refund and dispute, hashes,
 * profile approval, rights, hold, approval and the flag. COMMIT only after the definer accepted.
 */
export async function releaseToPartner(client: Query, deps: ReleaseDeps, input: ReleaseInput): Promise<{ releaseId: string; created: boolean }> {
  requireThat(UUID.test(input.releaseId) && UUID.test(input.jobId) && IDEMPOTENCY.test(input.idempotencyKey) && PARTNER.test(input.partnerRef)
    && UUID.test(input.actorUserId) && typeof input.actorRole === "string" && (input.stepUpAt === null || !Number.isNaN(Date.parse(input.stepUpAt))));
  const release = (payment: unknown, rights: unknown, flag: boolean) => client.query(
    "SELECT release_id, created FROM vynvori_production.release_production_job_to_partner($1,$2,$3,$4,$5,$6,$7::timestamptz,$8,$9::jsonb,$10,$11::jsonb,$12)",
    [input.releaseId, input.jobId, input.idempotencyKey, input.partnerRef, input.actorUserId, input.actorRole, input.stepUpAt,
      positiveOrNull(deps.stepUpMaxAgeSeconds), payment === null ? null : JSON.stringify(payment), positiveOrNull(deps.paymentMaxAgeSeconds),
      rights === null ? null : JSON.stringify(rights), flag]);
  await client.query("BEGIN");
  try {
    const locked = (await client.query("SELECT * FROM vynvori_production.lock_production_job_for_release($1)", [input.jobId])).rows[0];
    if (!locked) throw new ProductionJobError("NOT_FOUND");
    let result;
    if (RELEASED_OR_LATER.has(String(locked.state))) {
      result = await release(null, null, false);
    } else {
      if (!deps.payments) throw new ProductionJobError("PAYMENT_UNVERIFIED");
      let fetched;
      try { fetched = await deps.payments.fetchPaymentState(String(locked.medusa_order_id), deps.signal); } catch { throw new ProductionJobError("PAYMENT_UNVERIFIED"); }
      if (fetched?.kind !== "found") throw new ProductionJobError("PAYMENT_UNVERIFIED");
      const payment = MedusaPaymentStateV1Schema.safeParse(fetched.value);
      if (!payment.success) throw new ProductionJobError("PAYMENT_UNVERIFIED");
      const storefrontId = String(locked.storefront_id);
      const subjects: RightsSubjectV1[] = [
        ...(locked.asset_subjects as { assetId: string; sha256: string }[]).map(s => ({ kind: "asset" as const, assetId: s.assetId, sha256: s.sha256 })),
        ...(locked.font_subjects as { fontId: string; fontSha256: string }[]).map(s => ({ kind: "font" as const, fontId: s.fontId, fontSha256: s.fontSha256 })),
      ];
      const rights = await collectRights(deps.rights, storefrontId, subjects, deps.signal);
      result = await release(payment.data, rights, flagValue(deps.printReleaseEnabled));
    }
    const row = result.rows[0];
    if (!row || typeof row.release_id !== "string") throw new ProductionJobError("NOT_FOUND");
    await client.query("COMMIT");
    return { releaseId: row.release_id, created: row.created === true };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* the connection's state is unknown; the caller discards it */ }
    return mapProductionError(error);
  }
}

// ---- reads (no writes) -------------------------------------------------------------------------------------------------------------

export type ProductionJobSnapshot = Readonly<{
  jobId: string; storefrontId: string; state: string; stateReason: string | null; bindingSeq: number | null;
  proofSha256: string | null; masterSha256: string | null; validApprovals: number; requiredApprovals: number; onHold: boolean;
}>;
/** Staff-side read for S8 and S9 (role-checked there). Not for customers: they read the S10 projection. */
export async function getProductionJob(db: Query, jobId: string): Promise<ProductionJobSnapshot | null> {
  if (!UUID.test(jobId)) return null;
  const row = (await db.query(
    `SELECT j.id, j.storefront_id, j.state, j.state_reason, b.seq, b.proof_sha256, b.master_sha256,
            vynvori_production.production_valid_approvals(j.id) AS valid, vynvori_production.production_required_approvals(j.id) AS required,
            vynvori_production.production_job_on_hold(j.id) AS on_hold
       FROM vynvori_production.production_jobs j
       LEFT JOIN vynvori_production.production_job_bindings b ON b.production_job_id = j.id AND b.seq = vynvori_production.production_current_binding_seq(j.id)
      WHERE j.id = $1`, [jobId])).rows[0];
  if (!row) return null;
  return {
    jobId: String(row.id), storefrontId: String(row.storefront_id), state: String(row.state), stateReason: (row.state_reason as string | null) ?? null,
    bindingSeq: row.seq === null ? null : Number(row.seq), proofSha256: (row.proof_sha256 as string | null) ?? null, masterSha256: (row.master_sha256 as string | null) ?? null,
    validApprovals: Number(row.valid), requiredApprovals: Number(row.required), onHold: row.on_hold === true,
  };
}
