import "server-only";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { PartnerReleaseTransport, PartnerReleaseV1, PartnerTransportOutcome } from "@vynvori/contracts/production-internal";
import type { ProductionArtifactStorage } from "./production-storage";
import {
  buildPartnerPrintPackage, toPartnerReleaseV1, type PartnerLabelPort, type PartnerPrintPackageV1, type StoredReleaseForPartner,
} from "./partner-manifest";

/**
 * Scoped partner access and the release transport (M5 S11; ADR-0031 D15 and the S11 addendum).
 *
 *  - GRANTS. A grant covers ONE job and ONE purpose: `artifact` (the released print master plus the packaged manifest) or `evidence`
 *    (one evidence event). It is single use and expires on the database clock. The token travels in the `x-vynvori-partner-grant`
 *    header, never in a URL; only its SHA-256 is stored; it is returned exactly once by `mint` and never logged. The lifetime is a
 *    founder value (`ttlSeconds`): unset closes minting (`CLOSED`), never "no expiry".
 *  - REDEMPTION, C6 ORDER. Validate read-only; load the release; fetch the label and the master bytes and verify them; THEN spend the
 *    grant with one atomic statement; only then return. A storage or label failure never burns a grant, and every grant refusal is the
 *    same `NOT_FOUND`. The proof is never served here, and nothing about the order, owner or customer is returned beyond the label
 *    allow-list of `partner-manifest.ts`.
 *  - TRANSPORT. `dispatchPartnerRelease` claims ONE attempt in the database, sends ONE `PartnerReleaseV1`, and records the answer. It
 *    never loops and never resends: a throw, a timeout, a malformed answer or a failure to record the answer all leave the attempt
 *    `unknown` or unanswered, and the database refuses a new attempt until a human reconciles it (constraint 5). A replayed dispatch id
 *    is never sent twice. An absent transport is `TRANSPORT_UNCONFIGURED` before anything is claimed.
 *
 * The repositories are implemented by `@vynvori/db` partner-release (a fake in unit tests). This module reads no environment.
 */
export const PARTNER_GRANT_HEADER = "x-vynvori-partner-grant";

export type PartnerAccessErrorCode =
  | "CLOSED" | "NOT_FOUND" | "STORAGE_UNAVAILABLE" | "LABEL_UNAVAILABLE" | "TRANSPORT_UNCONFIGURED" | "RECORD_INVALID" | "INPUT_INVALID";
export class PartnerAccessError extends Error {
  constructor(readonly code: PartnerAccessErrorCode) { super(code); this.name = "PartnerAccessError"; }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const ACK = /^[A-Za-z0-9._:-]{1,160}$/;
const sha256Hex = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const tokenHash = (token: string) => sha256Hex(token);

export type PartnerGrantPurpose = "artifact" | "evidence";
export type PartnerStaffActor = Readonly<{ userId: string; role: string }>;

/** What the persistence layer must answer. Typed refusals from it may carry a `code`; every grant refusal is `null` or NOT_FOUND. */
export interface PartnerAccessRepository {
  issueGrant(input: { grantId: string; tokenHash: string; jobId: string; purpose: PartnerGrantPurpose; actorUserId: string; actorRole: string; ttlSeconds: number }): Promise<{ grantId: string; expiresAt: Date }>;
  validateGrant(tokenHash: string, jobId: string, purpose: PartnerGrantPurpose): Promise<{ releaseId: string; masterSha256: string; masterBytes: number } | null>;
  consumeArtifactGrant(tokenHash: string, jobId: string): Promise<{ masterSha256: string; masterBytes: number } | null>;
  getRelease(jobId: string): Promise<StoredReleaseForPartner | null>;
  recordEvidenceWithGrant(input: { evidenceId: string; jobId: string; kind: string; evidenceRef: string; evidenceSha256: string | null; tokenHash: string }): Promise<{ evidenceId: string; created: boolean }>;
}

export function createPartnerAccessService(deps: {
  repository: PartnerAccessRepository; storage: Pick<ProductionArtifactStorage, "get">; labels?: PartnerLabelPort | undefined;
  /** Founder value: grant lifetime in whole seconds. Unset closes minting. */
  ttlSeconds?: number | undefined; randomToken?: () => string; signal?: AbortSignal;
}) {
  const { repository, storage } = deps;
  const newToken = deps.randomToken ?? (() => randomBytes(32).toString("base64url"));
  const signal = () => deps.signal ?? new AbortController().signal;
  return {
    /** Issues one grant. The raw token is returned exactly once and never stored or logged. */
    async mint(jobId: string, purpose: PartnerGrantPurpose, actor: PartnerStaffActor): Promise<{ token: string; expiresAt: Date }> {
      if (deps.ttlSeconds === undefined || !Number.isSafeInteger(deps.ttlSeconds) || deps.ttlSeconds < 1) throw new PartnerAccessError("CLOSED");
      if (!UUID.test(String(jobId))) throw new PartnerAccessError("NOT_FOUND");
      if ((purpose !== "artifact" && purpose !== "evidence") || !UUID.test(String(actor?.userId)) || typeof actor.role !== "string") throw new PartnerAccessError("INPUT_INVALID");
      const token = newToken();
      if (!TOKEN.test(token)) throw new PartnerAccessError("RECORD_INVALID");
      const issued = await repository.issueGrant({ grantId: randomUUID(), tokenHash: tokenHash(token), jobId, purpose, actorUserId: actor.userId, actorRole: actor.role, ttlSeconds: deps.ttlSeconds });
      return { token, expiresAt: issued.expiresAt };
    },

    /**
     * The partner's artifact download: the print master's bytes and the packaged manifest, for the one job the grant names. C6 order;
     * every grant refusal is NOT_FOUND; a label or storage failure leaves the grant unspent.
     */
    async redeemArtifact(jobId: string, token: string): Promise<{ bytes: Uint8Array; sha256: string; package: PartnerPrintPackageV1 }> {
      if (!UUID.test(String(jobId)) || typeof token !== "string" || !TOKEN.test(token)) throw new PartnerAccessError("NOT_FOUND");
      const hash = tokenHash(token);
      const valid = await repository.validateGrant(hash, jobId, "artifact");
      if (!valid) throw new PartnerAccessError("NOT_FOUND");
      const stored = await repository.getRelease(jobId);
      if (!stored || stored.jobId !== jobId || stored.releaseId !== valid.releaseId || stored.printMasterSha256 !== valid.masterSha256
          || stored.master.artifactBytes !== valid.masterBytes) throw new PartnerAccessError("NOT_FOUND");
      if (!deps.labels) throw new PartnerAccessError("LABEL_UNAVAILABLE");
      let label;
      try { label = await deps.labels.fetchLabel({ releaseId: stored.releaseId, productionJobId: stored.jobId, storefrontId: stored.storefrontId }, signal()); }
      catch { throw new PartnerAccessError("LABEL_UNAVAILABLE"); }
      if (label?.kind !== "found") throw new PartnerAccessError("LABEL_UNAVAILABLE");
      let pkg: PartnerPrintPackageV1;
      try { pkg = buildPartnerPrintPackage(stored, label.value); } catch { throw new PartnerAccessError("LABEL_UNAVAILABLE"); }
      let bytes: Uint8Array;
      try { bytes = await storage.get("print_master", valid.masterSha256, valid.masterBytes); }
      catch { throw new PartnerAccessError("STORAGE_UNAVAILABLE"); }
      if (bytes.byteLength !== valid.masterBytes || sha256Hex(bytes) !== valid.masterSha256) throw new PartnerAccessError("STORAGE_UNAVAILABLE");
      const spent = await repository.consumeArtifactGrant(hash, jobId);
      if (!spent || spent.masterSha256 !== valid.masterSha256) throw new PartnerAccessError("NOT_FOUND");
      return { bytes, sha256: valid.masterSha256, package: pkg };
    },

    /**
     * One evidence event from the partner (acknowledgement, printed-proof photo hash, packing, courier hand-off, inspection), spending an
     * `evidence` grant. Never changes the job's state. Every grant refusal is NOT_FOUND. Evidence bytes are not handled here: only the
     * reference and, for a photo, its SHA-256 (where photos are stored is a later step).
     */
    async submitEvidence(jobId: string, token: string, evidence: { evidenceId: string; kind: string; evidenceRef: string; evidenceSha256: string | null }): Promise<{ evidenceId: string; created: boolean }> {
      if (!UUID.test(String(jobId)) || typeof token !== "string" || !TOKEN.test(token)) throw new PartnerAccessError("NOT_FOUND");
      try {
        return await repository.recordEvidenceWithGrant({ ...evidence, jobId, tokenHash: tokenHash(token) });
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (code === "INPUT_INVALID" || code === "REPLAY_CONTENT_MISMATCH") throw new PartnerAccessError("INPUT_INVALID");
        throw new PartnerAccessError("NOT_FOUND");
      }
    },
  };
}

// ---- transport -----------------------------------------------------------------------------------------------------------------------

export interface PartnerDispatchRepository {
  begin(input: { dispatchId: string; jobId: string }): Promise<{ dispatchId: string; releaseId: string; attempt: number; created: boolean }>;
  recordOutcome(dispatchId: string, outcome: { outcome: "accepted"; partnerAckRef: string } | { outcome: "rejected"; rejectionCode: "PARTNER_REJECTED" | "PARTNER_UNSUPPORTED" } | { outcome: "unknown" }): Promise<boolean>;
  getRelease(jobId: string): Promise<StoredReleaseForPartner | null>;
  /** Read-only: may this claimed attempt still be sent (state, holds, acknowledgement, still the latest and unanswered)? */
  sendable(dispatchId: string): Promise<boolean>;
}

export type DispatchResult =
  | Readonly<{ kind: "sent"; attempt: number; outcome: PartnerTransportOutcome; recorded: boolean }>
  | Readonly<{ kind: "replayed"; attempt: number }>
  /** Claimed but not sent: a hold, a state change or an acknowledgement arrived after the claim, or the re-check failed. A human resolves the attempt `confirmed_not_received`. */
  | Readonly<{ kind: "withheld"; attempt: number }>;

/** Any answer that is not a well-formed accepted or rejected outcome is `unknown` (reconciliation, never a resend). */
export function normalisePartnerOutcome(answer: unknown): PartnerTransportOutcome {
  const value = answer as { kind?: unknown; partnerAckRef?: unknown; code?: unknown } | null;
  if (value?.kind === "accepted" && typeof value.partnerAckRef === "string" && ACK.test(value.partnerAckRef)) return { kind: "accepted", partnerAckRef: value.partnerAckRef };
  if (value?.kind === "rejected" && (value.code === "PARTNER_REJECTED" || value.code === "PARTNER_UNSUPPORTED")) return { kind: "rejected", code: value.code };
  return { kind: "unknown" };
}

/**
 * One attempt, at most one send. Claim in the database first (it refuses while an earlier attempt is unreconciled, and once the partner
 * accepted); a replayed claim is returned without sending. Then send exactly once and record the answer. If recording fails, the attempt
 * stays unanswered and the database will demand reconciliation before any new attempt; `recorded: false` tells the caller to alert.
 */
export async function dispatchPartnerRelease(
  deps: { repository: PartnerDispatchRepository; transport?: PartnerReleaseTransport | undefined; signal: AbortSignal },
  input: { dispatchId: string; jobId: string },
): Promise<DispatchResult> {
  if (!deps.transport) throw new PartnerAccessError("TRANSPORT_UNCONFIGURED");
  if (!UUID.test(String(input?.dispatchId)) || !UUID.test(String(input?.jobId))) throw new PartnerAccessError("INPUT_INVALID");
  const stored = await deps.repository.getRelease(input.jobId);
  if (!stored) throw new PartnerAccessError("NOT_FOUND");
  const release: PartnerReleaseV1 = toPartnerReleaseV1(stored);
  const claim = await deps.repository.begin({ dispatchId: input.dispatchId, jobId: input.jobId });
  if (!claim.created) return { kind: "replayed", attempt: claim.attempt };
  if (claim.releaseId !== release.releaseId) throw new PartnerAccessError("RECORD_INVALID"); // claimed but unsent: reconciliation will show it
  // Re-check just before sending, so a hold placed after the claim committed still stops the send. A failed check withholds (fail closed).
  let sendable = false;
  try { sendable = await deps.repository.sendable(claim.dispatchId); } catch { sendable = false; }
  if (!sendable) return { kind: "withheld", attempt: claim.attempt };
  let outcome: PartnerTransportOutcome;
  try { outcome = normalisePartnerOutcome(await deps.transport.send(release, deps.signal)); } catch { outcome = { kind: "unknown" }; }
  const answer = outcome.kind === "accepted" ? { outcome: "accepted" as const, partnerAckRef: outcome.partnerAckRef }
    : outcome.kind === "rejected" ? { outcome: "rejected" as const, rejectionCode: outcome.code } : { outcome: "unknown" as const };
  let recorded = true;
  try { await deps.repository.recordOutcome(claim.dispatchId, answer); } catch { recorded = false; }
  return { kind: "sent", attempt: claim.attempt, outcome, recorded };
}

/**
 * A scripted transport for tests and local runs ONLY: it answers each `send` with the next scripted outcome (a function may throw to
 * simulate a crash or timeout) and records what it was sent. It talks to no partner; no real transport exists until the founder chooses
 * a supplier and its interface.
 */
export function createScriptedPartnerTransport(script: ReadonlyArray<PartnerTransportOutcome | (() => never)>): PartnerReleaseTransport & { readonly sent: readonly PartnerReleaseV1[] } {
  const sent: PartnerReleaseV1[] = [];
  let next = 0;
  return {
    sent,
    async send(release) {
      sent.push(release);
      const step = script[next++];
      if (step === undefined) throw new Error("scripted transport exhausted");
      return typeof step === "function" ? step() : step;
    },
  };
}
