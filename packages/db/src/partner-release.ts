import "server-only";
import { UUID, SHA256, REF, type Query } from "./production-jobs";

/**
 * Partner release store (M5 S11; ADR-0031 D15 and the S11 addendum). It talks to production 0005 through its definer commands only: this
 * module never inserts, updates or deletes a table. The release itself is 0004's (`releaseToPartner`); this module covers what follows:
 *
 *  - TRANSPORT ATTEMPTS. `beginPartnerDispatch` claims the next attempt for a released job; `recordPartnerDispatchOutcome` stores the
 *    transport's answer once. A new attempt is refused while the latest has no answer or an `unknown` one (RECONCILIATION_REQUIRED): there
 *    is no blind resend. `resolvePartnerDispatch` is the human's evidence-backed reconciliation of such an attempt.
 *  - PARTNER GRANTS. Scoped to one job and one purpose (`artifact` or `evidence`), single use, expiring on the database clock. Only the
 *    token's SHA-256 reaches the database. The lifetime is a founder value the caller passes in; unset refuses (GRANT_TTL_UNCONFIGURED).
 *    Every grant refusal at validation or redemption is the same `null`: there is no oracle.
 *  - PARTNER EVIDENCE. Events, never job states: no function here moves a job.
 *
 * Every deliberate refusal is a typed `PartnerReleaseError`. Unknown and foreign ids are the same `NOT_FOUND`. This module opens no
 * connection and reads no environment.
 */
export const PARTNER_REFUSAL_CODES = Object.freeze([
  "ACTOR_NOT_ALLOWED", "ALREADY_ACCEPTED", "EVIDENCE_REQUIRED", "GRANT_TTL_UNCONFIGURED", "INPUT_INVALID", "NOT_FOUND",
  "NOTHING_TO_RECONCILE", "ON_HOLD", "READ_COMMITTED_REQUIRED", "RECONCILIATION_REQUIRED", "REPLAY_CONTENT_MISMATCH", "STATE_CONFLICT",
] as const);
export type PartnerRefusalCode = (typeof PARTNER_REFUSAL_CODES)[number];
const KNOWN = new Set<string>(PARTNER_REFUSAL_CODES);

export class PartnerReleaseError extends Error {
  constructor(readonly code: PartnerRefusalCode) { super(code); this.name = "PartnerReleaseError"; }
}

/** Maps the definers' deliberate refusals to typed errors; anything else (a guard trigger, a dropped connection) is rethrown unchanged. */
export function mapPartnerError(error: unknown): never {
  if (error instanceof PartnerReleaseError) throw error;
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  if (code === "P0002" && message === "NOT_FOUND") throw new PartnerReleaseError("NOT_FOUND");
  if (code === "23514" && typeof message === "string" && KNOWN.has(message)) throw new PartnerReleaseError(message as PartnerRefusalCode);
  // A table CHECK, unique index or foreign key refusing caller input: nothing was written.
  if (code === "23514" || code === "23505" || code === "23503" || code === "22P02" || code === "22023") throw new PartnerReleaseError("INPUT_INVALID");
  throw error;
}

const requireThat = (ok: boolean) => { if (!ok) throw new PartnerReleaseError("INPUT_INVALID"); };
async function one(db: Query, text: string, values: unknown[]) {
  try {
    const row = (await db.query(text, values)).rows[0];
    if (!row) throw new PartnerReleaseError("NOT_FOUND");
    return row;
  } catch (error) { return mapPartnerError(error); }
}

export const PARTNER_ACK = /^[A-Za-z0-9._:-]{1,160}$/;
export const PARTNER_REJECTION_CODES = Object.freeze(["PARTNER_REJECTED", "PARTNER_UNSUPPORTED"] as const);
export const PARTNER_STAFF_ROLES = Object.freeze(["fulfilment_operator", "administrator"] as const);
export const PARTNER_GRANT_PURPOSES = Object.freeze(["artifact", "evidence"] as const);
export const PARTNER_EVIDENCE_KINDS = Object.freeze(["acknowledgement", "printed_proof_photo", "packing", "courier_handoff", "inspection"] as const);
export type PartnerGrantPurpose = (typeof PARTNER_GRANT_PURPOSES)[number];
export type PartnerEvidenceKind = (typeof PARTNER_EVIDENCE_KINDS)[number];
const isRole = (role: unknown) => (PARTNER_STAFF_ROLES as readonly unknown[]).includes(role);

// ---- reads ------------------------------------------------------------------------------------------------------------------------

/**
 * The stored release of a job, with the released print master's manifest facts. INTERNAL (server only): it carries the Medusa order id
 * so the server can fetch label data, and that id never goes to the partner or onto the bus.
 */
export type StoredPartnerRelease = Readonly<{
  releaseId: string; jobId: string; storefrontId: string; medusaOrderId: string; state: string; qaDecisionIds: readonly string[];
  printMasterSha256: string; proofSha256: string; partnerRef: string; idempotencyKey: string; releasedAt: string;
  master: Readonly<{ manifestId: string; artifactBytes: number; pxWidth: number; pxHeight: number; widthMm: number; heightMm: number; hasAlpha: boolean; colourProfile: string }>;
  printProfileId: string; printProfileVersion: string;
}>;
export async function getPartnerRelease(db: Query, jobId: string): Promise<StoredPartnerRelease | null> {
  if (!UUID.test(String(jobId))) return null;
  const row = (await db.query(
    `SELECT r.id::text AS release_id, r.production_job_id::text AS job_id, r.storefront_id, j.medusa_order_id, j.state, r.qa_decision_ids::text[] AS qa_decision_ids,
            r.master_sha256, r.proof_sha256, r.partner_ref, r.idempotency_key, r.released_at,
            m.id::text AS master_manifest_id, m.artifact_bytes, m.px_width, m.px_height, m.width_mm, m.height_mm, m.has_alpha, m.colour_profile,
            j.print_profile_id, j.print_profile_version
       FROM vynvori_production.partner_releases r
       JOIN vynvori_production.production_jobs j ON j.id = r.production_job_id
       JOIN vynvori_production.production_job_bindings b ON b.production_job_id = r.production_job_id AND b.seq = r.binding_seq
       JOIN vynvori_production.render_artifact_manifests m ON m.id = b.master_manifest_id AND m.artifact_sha256 = r.master_sha256
      WHERE r.production_job_id = $1`, [jobId])).rows[0];
  if (!row) return null;
  return {
    releaseId: String(row.release_id), jobId: String(row.job_id), storefrontId: String(row.storefront_id), medusaOrderId: String(row.medusa_order_id),
    state: String(row.state), qaDecisionIds: (row.qa_decision_ids as string[]).map(String), printMasterSha256: String(row.master_sha256),
    proofSha256: String(row.proof_sha256), partnerRef: String(row.partner_ref), idempotencyKey: String(row.idempotency_key),
    releasedAt: (row.released_at as Date).toISOString(),
    master: {
      manifestId: String(row.master_manifest_id), artifactBytes: Number(row.artifact_bytes), pxWidth: Number(row.px_width), pxHeight: Number(row.px_height),
      widthMm: Number(row.width_mm), heightMm: Number(row.height_mm), hasAlpha: row.has_alpha === true, colourProfile: String(row.colour_profile),
    },
    printProfileId: String(row.print_profile_id), printProfileVersion: String(row.print_profile_version),
  };
}

export type PartnerDispatchView = Readonly<{
  dispatchId: string; attempt: number; startedAt: string; outcome: "accepted" | "rejected" | "unknown" | null; partnerAckRef: string | null;
  rejectionCode: string | null; resolution: "confirmed_received" | "confirmed_not_received" | null;
}>;
/** Staff read of every attempt for a job's release, oldest first (for the reconciliation queue). */
export async function listPartnerDispatches(db: Query, jobId: string): Promise<PartnerDispatchView[]> {
  if (!UUID.test(String(jobId))) return [];
  const { rows } = await db.query(
    `SELECT d.id::text AS id, d.attempt, d.started_at, o.outcome, o.partner_ack_ref, o.rejection_code, s.resolution
       FROM vynvori_production.partner_dispatches d
       LEFT JOIN vynvori_production.partner_dispatch_outcomes o ON o.dispatch_id = d.id
       LEFT JOIN vynvori_production.partner_dispatch_resolutions s ON s.dispatch_id = d.id
      WHERE d.production_job_id = $1 ORDER BY d.attempt`, [jobId]);
  return rows.map(r => ({
    dispatchId: String(r.id), attempt: Number(r.attempt), startedAt: (r.started_at as Date).toISOString(),
    outcome: (r.outcome ?? null) as PartnerDispatchView["outcome"], partnerAckRef: (r.partner_ack_ref ?? null) as string | null,
    rejectionCode: (r.rejection_code ?? null) as string | null, resolution: (r.resolution ?? null) as PartnerDispatchView["resolution"],
  }));
}

export type PartnerEvidenceView = Readonly<{
  evidenceId: string; kind: PartnerEvidenceKind; source: "partner_grant" | "staff"; evidenceRef: string; evidenceSha256: string | null; recordedAt: string;
}>;
/** Staff read of a job's partner evidence, in recorded order. The actor and grant ids stay in the database. */
export async function listPartnerEvidence(db: Query, jobId: string): Promise<PartnerEvidenceView[]> {
  if (!UUID.test(String(jobId))) return [];
  const { rows } = await db.query(
    `SELECT e.id::text AS id, e.kind, e.source, e.evidence_ref, e.evidence_sha256, e.recorded_at FROM vynvori_production.partner_evidence e
      WHERE e.production_job_id = $1 ORDER BY e.recorded_at, e.id`, [jobId]);
  return rows.map(r => ({
    evidenceId: String(r.id), kind: r.kind as PartnerEvidenceKind, source: r.source as PartnerEvidenceView["source"], evidenceRef: String(r.evidence_ref),
    evidenceSha256: (r.evidence_sha256 ?? null) as string | null, recordedAt: (r.recorded_at as Date).toISOString(),
  }));
}

// ---- transport attempts -----------------------------------------------------------------------------------------------------------

export type ClaimedDispatch = Readonly<{ dispatchId: string; releaseId: string; attempt: number; created: boolean }>;
/** Claims the next attempt (or returns the same one for a replayed `dispatchId`). Refuses while an earlier attempt is unreconciled. */
export async function beginPartnerDispatch(db: Query, input: Readonly<{ dispatchId: string; jobId: string }>): Promise<ClaimedDispatch> {
  if (!UUID.test(String(input?.jobId))) throw new PartnerReleaseError("NOT_FOUND");
  requireThat(UUID.test(String(input.dispatchId)));
  const row = await one(db, "SELECT dispatch_id::text AS d, release_id::text AS r, attempt, created FROM vynvori_production.begin_partner_dispatch($1,$2)", [input.dispatchId, input.jobId]);
  return { dispatchId: String(row.d), releaseId: String(row.r), attempt: Number(row.attempt), created: row.created === true };
}

/**
 * Read-only re-check made immediately before a send: true only while the attempt is still the latest, unanswered and unresolved, the job
 * is still released_to_partner, nothing shows the partner already has the release, and no hold is active.
 */
export async function partnerDispatchSendable(db: Query, dispatchId: string): Promise<boolean> {
  if (!UUID.test(String(dispatchId))) return false;
  const row = await one(db, "SELECT vynvori_production.partner_dispatch_sendable($1) AS ok", [dispatchId]);
  return row.ok === true;
}

export type DispatchOutcome =
  | Readonly<{ outcome: "accepted"; partnerAckRef: string }>
  | Readonly<{ outcome: "rejected"; rejectionCode: (typeof PARTNER_REJECTION_CODES)[number] }>
  | Readonly<{ outcome: "unknown" }>;
/** Stores the transport's answer once. `true` when written now, `false` for an identical replay. */
export async function recordPartnerDispatchOutcome(db: Query, dispatchId: string, answer: DispatchOutcome): Promise<boolean> {
  if (!UUID.test(String(dispatchId))) throw new PartnerReleaseError("NOT_FOUND");
  let ack: string | null = null, rejection: string | null = null;
  if (answer?.outcome === "accepted") { requireThat(typeof answer.partnerAckRef === "string" && PARTNER_ACK.test(answer.partnerAckRef)); ack = answer.partnerAckRef; }
  else if (answer?.outcome === "rejected") { requireThat((PARTNER_REJECTION_CODES as readonly unknown[]).includes(answer.rejectionCode)); rejection = answer.rejectionCode; }
  else requireThat(answer?.outcome === "unknown");
  const row = await one(db, "SELECT vynvori_production.record_partner_dispatch_outcome($1,$2,$3,$4) AS created", [dispatchId, answer.outcome, ack, rejection]);
  return row.created === true;
}

export type DispatchResolution = Readonly<{
  dispatchId: string; resolution: "confirmed_received" | "confirmed_not_received"; partnerAckRef: string | null;
  /** The staff actor S8 verified, with the role of its assertion. */
  actorUserId: string; actorRole: string; evidenceRef: string;
}>;
/** Human reconciliation of the latest attempt when its outcome is missing or unknown. Idempotent on content. */
export async function resolvePartnerDispatch(db: Query, input: DispatchResolution): Promise<boolean> {
  if (!UUID.test(String(input?.dispatchId))) throw new PartnerReleaseError("NOT_FOUND");
  requireThat((input.resolution === "confirmed_received" && typeof input.partnerAckRef === "string" && PARTNER_ACK.test(input.partnerAckRef))
    || (input.resolution === "confirmed_not_received" && input.partnerAckRef === null));
  requireThat(UUID.test(String(input.actorUserId)) && typeof input.evidenceRef === "string" && REF.test(input.evidenceRef));
  if (!isRole(input.actorRole)) throw new PartnerReleaseError("ACTOR_NOT_ALLOWED");
  const row = await one(db, "SELECT vynvori_production.resolve_partner_dispatch($1,$2,$3,$4,$5,$6) AS created",
    [input.dispatchId, input.resolution, input.partnerAckRef, input.actorUserId, input.actorRole, input.evidenceRef]);
  return row.created === true;
}

// ---- partner grants ---------------------------------------------------------------------------------------------------------------

export type IssuedPartnerGrant = Readonly<{ grantId: string; expiresAt: Date }>;
/** Stores only the token's SHA-256. The TTL is a founder value in whole seconds; unset (null) refuses. */
export async function issuePartnerAccessGrant(db: Query, input: Readonly<{
  grantId: string; tokenHash: string; jobId: string; purpose: PartnerGrantPurpose; actorUserId: string; actorRole: string; ttlSeconds: number | null;
}>): Promise<IssuedPartnerGrant> {
  if (!UUID.test(String(input?.jobId))) throw new PartnerReleaseError("NOT_FOUND");
  if (input.ttlSeconds === null || !Number.isSafeInteger(input.ttlSeconds) || input.ttlSeconds < 1) throw new PartnerReleaseError("GRANT_TTL_UNCONFIGURED");
  requireThat(UUID.test(String(input.grantId)) && SHA256.test(String(input.tokenHash)) && (PARTNER_GRANT_PURPOSES as readonly unknown[]).includes(input.purpose)
    && UUID.test(String(input.actorUserId)));
  if (!isRole(input.actorRole)) throw new PartnerReleaseError("ACTOR_NOT_ALLOWED");
  const row = await one(db, "SELECT grant_id::text AS g, expires_at FROM vynvori_production.issue_partner_access_grant($1,$2,$3,$4,$5,$6,$7)",
    [input.grantId, input.tokenHash, input.jobId, input.purpose, input.actorUserId, input.actorRole, input.ttlSeconds]);
  return { grantId: String(row.g), expiresAt: row.expires_at as Date };
}

export type GrantedPartnerArtifact = Readonly<{ releaseId: string; masterSha256: string; masterBytes: number }>;
const grantArgs = (tokenHash: unknown, jobId: unknown) => typeof tokenHash === "string" && SHA256.test(tokenHash) && UUID.test(String(jobId));

/** Read-only: true to the same conditions consumption repeats. Spends nothing. `null` for every refusal. */
export async function validatePartnerAccessGrant(db: Query, tokenHash: string, jobId: string, purpose: PartnerGrantPurpose): Promise<GrantedPartnerArtifact | null> {
  if (!grantArgs(tokenHash, jobId) || !(PARTNER_GRANT_PURPOSES as readonly unknown[]).includes(purpose)) return null;
  const row = (await db.query("SELECT release_id::text AS r, master_sha256, master_bytes FROM vynvori_production.validate_partner_access_grant($1,$2,$3)", [tokenHash, jobId, purpose])).rows[0];
  return row ? { releaseId: String(row.r), masterSha256: String(row.master_sha256), masterBytes: Number(row.master_bytes) } : null;
}

/** Spends an artifact grant. Exactly one concurrent caller gets the master's hash and size; every other caller gets `null`. */
export async function consumePartnerArtifactGrant(db: Query, tokenHash: string, jobId: string): Promise<Readonly<{ masterSha256: string; masterBytes: number }> | null> {
  if (!grantArgs(tokenHash, jobId)) return null;
  const row = (await db.query("SELECT master_sha256, master_bytes FROM vynvori_production.consume_partner_artifact_grant($1,$2)", [tokenHash, jobId])).rows[0];
  return row ? { masterSha256: String(row.master_sha256), masterBytes: Number(row.master_bytes) } : null;
}

// ---- partner evidence -------------------------------------------------------------------------------------------------------------

export type PartnerEvidenceInput = Readonly<{
  evidenceId: string; jobId: string; kind: PartnerEvidenceKind; evidenceRef: string; evidenceSha256: string | null;
}> & (
  | Readonly<{ source: "partner_grant"; tokenHash: string }>
  | Readonly<{ source: "staff"; actorUserId: string; actorRole: string }>
);
/**
 * Records one evidence event. Never changes the job's state. A partner submission spends its single-use evidence grant; any refusal of
 * the grant is `NOT_FOUND`. `created` is false for an identical replay of the same evidence id.
 */
export async function recordPartnerEvidence(db: Query, input: PartnerEvidenceInput): Promise<Readonly<{ evidenceId: string; created: boolean }>> {
  if (!UUID.test(String(input?.jobId))) throw new PartnerReleaseError("NOT_FOUND");
  requireThat(UUID.test(String(input.evidenceId)) && (PARTNER_EVIDENCE_KINDS as readonly unknown[]).includes(input.kind)
    && typeof input.evidenceRef === "string" && REF.test(input.evidenceRef)
    && (input.evidenceSha256 === null || (typeof input.evidenceSha256 === "string" && SHA256.test(input.evidenceSha256)))
    && (input.kind !== "printed_proof_photo" || input.evidenceSha256 !== null));
  let actor: string | null = null, role: string | null = null, token: string | null = null;
  if (input.source === "partner_grant") {
    if (typeof input.tokenHash !== "string" || !SHA256.test(input.tokenHash)) throw new PartnerReleaseError("NOT_FOUND");
    token = input.tokenHash;
  } else {
    requireThat(input.source === "staff" && UUID.test(String(input.actorUserId)));
    if (!isRole(input.actorRole)) throw new PartnerReleaseError("ACTOR_NOT_ALLOWED");
    actor = input.actorUserId; role = input.actorRole;
  }
  const row = await one(db, "SELECT evidence_id::text AS e, created FROM vynvori_production.record_partner_evidence($1,$2,$3,$4,$5,$6,$7,$8)",
    [input.evidenceId, input.jobId, input.kind, input.evidenceRef, input.evidenceSha256, actor, role, token]);
  return { evidenceId: String(row.e), created: row.created === true };
}
