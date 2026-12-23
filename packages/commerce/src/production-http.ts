import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  QaDecisionKindSchema, RightsDecisionV1Schema, type QaDecisionKind, type RightsDecisionPort, type RightsSubjectV1,
} from "@vynvori/contracts/production-internal";
import type { StaffAssertionV1, StaffDirectoryPort } from "@vynvori/contracts/support-internal";
import { PRODUCTION_ACTION_CAPACITY, authorizeProductionStaff, type ProductionStaffAction } from "./staff-authorization";

/**
 * The staff QA API (M5 S8; ADR-0031 D11 and the S8 addendum). Pure request handlers over ports: no database, environment, clock or
 * network of their own. The composition root (`apps/web/src/server/production-staff-runtime.ts`) wires the ports.
 *
 * Who may call. Only a trusted service (the Medusa Admin extension, S9), never a browser. Every request, in this order, before anything is
 * read: the gate (closed: 404, as if the route did not exist); the configuration (missing: 503 NOT_CONFIGURED); no Cookie and no Origin
 * header (a browser-shaped request is refused, so cross-site request forgery has nothing to ride on); the service bearer, compared in
 * constant time over SHA-256 digests; a signed M8a SA2 `StaffAssertionV1` (who, never what); its nonce consumed once in the durable store
 * (a replay is refused on every instance); the per-staff rate limit. Only then is the staff foundation asked, afresh, for every permission
 * the action needs, on the storefront of the job and with the job's owner (self-dealing is denied there).
 *
 * What it never does. It returns no URL, object key, signed link, idempotency key, token or assertion; the proof image is streamed through
 * the server after its SHA-256 is checked against the job's current binding. Logs carry a correlation id and a coarse code only. A job the
 * caller may not see and a job that does not exist are the same 404.
 *
 * Founder values (none has a default here): the service token, the assertion keys and maximum lifetime, the JSON body cap, the page size,
 * the staff rate limits, and the two-reviewer threshold. Unset threshold means one approver (omor, 2026-12-20). The step-up maximum age is
 * the staff foundation's; there is no step-up marker source yet, so every step-up action (all QA decisions, release) is denied until one
 * is wired (`stepUp` port).
 */

// ---- ports ---------------------------------------------------------------------------------------------------------------------

export type StaffJobView = Readonly<{
  jobId: string; ownerUserId: string; storefrontId: string; medusaOrderId: string; medusaLineItemId: string;
  state: string; stateReason: string | null; createdAt: string; stateAt: string;
  compositionVersionId: string; sceneSha256: string; printProfileId: string; printProfileVersion: string;
  binding: Readonly<{ seq: number; proofSha256: string; masterSha256: string; proofManifestId: string; preflightReportSha256: string }> | null;
  validApprovals: number; requiredApprovals: number; requiredApprovalsSnapshot: number | null; customerApprovalMissing: boolean; onHold: boolean;
  decisions: readonly Readonly<{ decisionId: string; bindingSeq: number; decision: string; roleSnapshot: string; actorUserId: string; reason: string | null; decidedAt: string; invalidated: boolean }>[];
  activeHolds: readonly Readonly<{ holdId: string; scope: string; reasonCode: string; placedAt: string }>[];
  assetSubjects: readonly Readonly<{ assetId: string; sha256: string }>[]; fontSubjects: readonly Readonly<{ fontId: string; fontSha256: string }>[];
}>;
export type QueueQuery = Readonly<{ storefrontId: string; state: string | null; after: Readonly<{ createdAt: string; jobId: string }> | null; limit: number }>;
export type QueuePage = Readonly<{
  items: readonly Readonly<{ jobId: string; state: string; stateReason: string | null; createdAt: string; stateAt: string; bindingSeq: number | null; validApprovals: number; requiredApprovals: number; onHold: boolean }>[];
  next: Readonly<{ createdAt: string; jobId: string }> | null; counts: Readonly<Record<string, number>>;
}>;
export type HoldTargetView = Readonly<{ holdId: string; scope: "job" | "line_item" | "storefront"; lifted: boolean; storefrontIds: readonly string[]; ownerUserIds: readonly string[] }>;
export type HoldTargetInput =
  | Readonly<{ scope: "job"; jobId: string }>
  | Readonly<{ scope: "line_item"; medusaOrderId: string; medusaLineItemId: string }>
  | Readonly<{ scope: "storefront"; storefrontId: string }>;
export type QaDecisionCommand = Readonly<{
  decisionId: string; jobId: string; actorUserId: string; roleSnapshot: string; stepUpAt: string | null;
  proofSha256: string; masterSha256: string; printProfileId: string; printProfileVersion: string; compositionVersionId: string; sceneSha256: string;
  rights: Readonly<{ outcome: "cleared" | "not_cleared"; storefrontShown: string }>; decision: QaDecisionKind; reason: string | null; evidenceRefs: readonly string[];
}>;

/** The database side. Refusals are thrown as `{ name: "ProductionJobError", code }`; anything else is an outage. */
export interface ProductionStaffStore {
  getJob(jobId: string): Promise<StaffJobView | null>;
  listQueue(query: QueueQuery): Promise<QueuePage>;
  getHold(holdId: string): Promise<HoldTargetView | null>;
  getLineItem(medusaOrderId: string, medusaLineItemId: string): Promise<Readonly<{ storefrontIds: readonly string[]; ownerUserIds: readonly string[] }>>;
  setQaPolicy(jobId: string, requiredApprovals: 1 | 2, actorUserId: string): Promise<boolean>;
  recordQaDecision(command: QaDecisionCommand): Promise<Readonly<{ decisionId: string; created: boolean; jobState: string }>>;
  placeHold(command: Readonly<{ holdId: string; target: HoldTargetInput; reasonCode: string; evidenceRef: string; actorUserId: string; actorRole: string }>): Promise<boolean>;
  liftHold(command: Readonly<{ holdId: string; actorUserId: string; actorRole: string; reasonCode: string; evidenceRef: string }>): Promise<boolean>;
  /** S6 `releaseToPartner` on one dedicated connection, with payment truth and rights fetched inside the job lock. */
  release(command: Readonly<{ releaseId: string; jobId: string; idempotencyKey: string; partnerRef: string; actorUserId: string; actorRole: string; stepUpAt: string | null }>, signal: AbortSignal): Promise<Readonly<{ releaseId: string; created: boolean }>>;
}
export interface NonceStore { consume(input: Readonly<{ nonce: string; profileId: string; expiresAtSeconds: number; maxLifetimeSeconds: number }>): Promise<boolean> }
export type RatePolicy = Readonly<{ windowSeconds: number; max: number }>;
export type ProductionRateOperation = "STAFF_READ" | "STAFF_WRITE";
export interface RateLimiter { consume(input: Readonly<{ operation: ProductionRateOperation; ownerId: string; windowSeconds: number; max: number }>): Promise<boolean> }
/** Proof bytes of one bound proof manifest (`private/production/v1/proof/<sha256>`), read through the server. `null` when absent. */
export interface ProofReader { read(proof: Readonly<{ manifestId: string; sha256: string }>, signal: AbortSignal): Promise<Uint8Array | null> }
/** The session's step-up marker for the asserted staff member (ISO instant), or null. No source exists yet (M1b has none). */
export interface StepUpSource { current(assertion: StaffAssertionV1): Promise<string | null> }
export type AssertionVerifier = (token: unknown, options: Readonly<{ keys: ReadonlyMap<string, Uint8Array>; nowSeconds: number; maxLifetimeSeconds: number }>) => StaffAssertionV1 | null;

export type ProductionStaffHttpConfig = Readonly<{
  gateOpen: boolean;
  /** SHA-256 of the service bearer token. Unset closes every route. */
  serviceTokenSha256: Uint8Array | undefined;
  assertionKeys: ReadonlyMap<string, Uint8Array> | undefined;
  assertionMaxLifetimeSeconds: number | undefined;
  maxJsonBytes: number | undefined;
  pageSizeMax: number | undefined;
  /** The two-reviewer threshold. Unset: no snapshot is written and the database's rule (one approver) applies (omor, 2026-12-20). */
  requiredApprovals: 1 | 2 | undefined;
  rates: Readonly<Partial<Record<ProductionRateOperation, RatePolicy>>>;
}>;
export type ProductionStaffHttpDeps = Readonly<{
  now: () => number;
  correlationId: () => string;
  verifyAssertion: AssertionVerifier;
  staff: StaffDirectoryPort | undefined;
  nonces: NonceStore | undefined;
  limiter: RateLimiter | undefined;
  store: ProductionStaffStore | undefined;
  rights?: RightsDecisionPort | undefined;
  proofs?: ProofReader | undefined;
  stepUp?: StepUpSource | undefined;
  log: (entry: Readonly<Record<string, string | number | boolean | null>>) => void;
}>;

// ---- shapes --------------------------------------------------------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const STOREFRONT = /^[a-z][a-z0-9-]{1,30}$/;
const MEDUSA_ID = /^[A-Za-z0-9_]{1,128}$/;
const CODE = /^[A-Z][A-Z0-9_]{1,63}$/;
const REF = /^[A-Za-z0-9._:-]{1,160}$/;
const PROFILE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;
const STATE = /^[a-z][a-z_]{2,40}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const BEARER = /^Bearer ([\x21-\x7e]{1,512})$/;
const MAX_CALLER_EVIDENCE_REFS = 19; // the database keeps 20; one slot is the staff grant reference

export type ProductionHttpCode =
  | "NOT_FOUND" | "NOT_CONFIGURED" | "UNAUTHENTICATED" | "STAFF_DENIED" | "RATE_LIMITED" | "UNAVAILABLE" | "METHOD_NOT_ALLOWED"
  | "UNSUPPORTED_MEDIA_TYPE" | "PAYLOAD_TOO_LARGE" | "INVALID_REQUEST" | "IDEMPOTENCY_KEY_REQUIRED" | "CONFLICT" | "REFUSED";
const STATUS: Readonly<Record<ProductionHttpCode, number>> = Object.freeze({
  NOT_FOUND: 404, NOT_CONFIGURED: 503, UNAUTHENTICATED: 401, STAFF_DENIED: 403, RATE_LIMITED: 429, UNAVAILABLE: 503, METHOD_NOT_ALLOWED: 405,
  UNSUPPORTED_MEDIA_TYPE: 415, PAYLOAD_TOO_LARGE: 413, INVALID_REQUEST: 400, IDEMPOTENCY_KEY_REQUIRED: 400, CONFLICT: 409, REFUSED: 409,
});
/** Database refusals a staff member may see by name (they explain what to fix). Every other thrown value is an outage. */
const CONFLICTS = new Set(["HASH_MISMATCH", "STATE_CONFLICT", "REPLAY_CONTENT_MISMATCH", "POLICY_ALREADY_SET", "ALREADY_RELEASED", "PROOF_NOT_CURRENT", "BINDING_INVALID"]);
const REFUSALS = new Set([
  "ACTOR_NOT_ALLOWED", "APPROVAL_MISSING", "CUSTOMER_APPROVAL_MISSING", "DISPUTE_NOT_CLEAR", "EVIDENCE_REQUIRED", "FLAG_CLOSED", "ON_HOLD", "ORDER_CANCELED",
  "OUTCOME_INVALID", "PAYMENT_MAX_AGE_UNCONFIGURED", "PAYMENT_NOT_CAPTURED", "PAYMENT_REFUNDED", "PAYMENT_STALE", "PAYMENT_UNVERIFIED", "PROFILE_NOT_APPROVED",
  "REASON_REQUIRED", "RIGHTS_NOT_APPROVED", "STEP_UP_REQUIRED", "STEP_UP_UNCONFIGURED", "IDEMPOTENCY_KEY_INVALID",
]);

class HttpRefusal extends Error {
  constructor(readonly code: ProductionHttpCode, readonly reason: string | null = null) { super(code); this.name = "HttpRefusal"; }
}

const headers = (extra: Record<string, string> = {}) => new Headers({
  "cache-control": "private, no-store, max-age=0", pragma: "no-cache", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", ...extra,
});
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: headers({ "content-type": "application/json; charset=utf-8" }) });
const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest();

/** A UUID-shaped id derived from the caller's idempotency key, so a replay names the same row and the key itself is never stored or shown. */
export function derivedId(namespace: string, ...parts: readonly string[]): string {
  const hex = createHash("sha256").update(["vynvori-production-staff.v1", namespace, ...parts].join("\n")).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function refusalOf(error: unknown): HttpRefusal {
  if (error instanceof HttpRefusal) return error;
  const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
  if (name === "ProductionJobError" && typeof code === "string") {
    if (code === "NOT_FOUND") return new HttpRefusal("NOT_FOUND");
    if (code === "INPUT_INVALID") return new HttpRefusal("INVALID_REQUEST");
    if (CONFLICTS.has(code)) return new HttpRefusal("CONFLICT", code);
    if (REFUSALS.has(code)) return new HttpRefusal("REFUSED", code);
  }
  return new HttpRefusal("UNAVAILABLE");
}

async function readJson(request: Request, maxBytes: number): Promise<unknown> {
  const type = (request.headers.get("content-type") ?? "").toLowerCase().replace(/\s+/g, "");
  if (type !== "application/json" && type !== "application/json;charset=utf-8") throw new HttpRefusal("UNSUPPORTED_MEDIA_TYPE");
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d{1,12}$/.test(declared) || Number(declared) > maxBytes)) throw new HttpRefusal("PAYLOAD_TOO_LARGE");
  const chunks: Uint8Array[] = []; let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > maxBytes) throw new HttpRefusal("PAYLOAD_TOO_LARGE");
        chunks.push(part.value);
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new HttpRefusal("INVALID_REQUEST"); }
}

/** Exactly these keys, no more and no fewer. */
function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpRefusal("INVALID_REQUEST");
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== [...keys].sort().join(",")) throw new HttpRefusal("INVALID_REQUEST");
  return record;
}
const str = (value: unknown, pattern: RegExp) => { if (typeof value !== "string" || !pattern.test(value)) throw new HttpRefusal("INVALID_REQUEST"); return value; };

function encodeCursor(after: Readonly<{ createdAt: string; jobId: string }>): string { return Buffer.from(`${after.createdAt}|${after.jobId}`, "utf8").toString("base64url"); }
function decodeCursor(raw: string): { createdAt: string; jobId: string } {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(raw)) throw new HttpRefusal("INVALID_REQUEST");
  const [createdAt, jobId, extra] = Buffer.from(raw, "base64url").toString("utf8").split("|");
  if (extra !== undefined || !createdAt || !jobId || !INSTANT.test(createdAt) || Number.isNaN(Date.parse(createdAt)) || !UUID.test(jobId)) throw new HttpRefusal("INVALID_REQUEST");
  return { createdAt, jobId };
}

/** Rights for the QA decision: every asset and font of the frozen version must be approved for print on the job's storefront. */
async function rightsOutcome(port: RightsDecisionPort | undefined, job: StaffJobView, signal: AbortSignal): Promise<"cleared" | "not_cleared"> {
  if (!port) return "not_cleared";
  const subjects: RightsSubjectV1[] = [
    ...job.assetSubjects.map(s => ({ kind: "asset" as const, assetId: s.assetId, sha256: s.sha256 })),
    ...job.fontSubjects.map(s => ({ kind: "font" as const, fontId: s.fontId, fontSha256: s.fontSha256 })),
  ];
  if (subjects.length === 0) return "not_cleared"; // nothing to clear is not the same as cleared
  for (const subject of subjects) {
    let outcome;
    try { outcome = await port.decide({ subject, storefrontId: job.storefrontId, use: "print" }, signal); } catch { return "not_cleared"; }
    if (outcome?.kind !== "decided") return "not_cleared";
    const parsed = RightsDecisionV1Schema.safeParse(outcome.value);
    if (!parsed.success) return "not_cleared";
    const decision = parsed.data, expected = subject.kind === "asset" ? subject.sha256 : subject.fontSha256;
    const answered = decision.subject.kind === "asset" ? decision.subject.sha256 : decision.subject.fontSha256;
    if (decision.subject.kind !== subject.kind || answered !== expected || decision.storefrontId !== job.storefrontId || decision.decision !== "approved") return "not_cleared";
  }
  return "cleared";
}

const jobBody = (job: StaffJobView, viewer: string) => ({
  jobId: job.jobId, storefrontId: job.storefrontId, medusaOrderId: job.medusaOrderId, medusaLineItemId: job.medusaLineItemId,
  state: job.state, stateReason: job.stateReason, createdAt: job.createdAt, stateAt: job.stateAt,
  compositionVersionId: job.compositionVersionId, sceneSha256: job.sceneSha256, printProfileId: job.printProfileId, printProfileVersion: job.printProfileVersion,
  binding: job.binding === null ? null : { seq: job.binding.seq, proofSha256: job.binding.proofSha256, masterSha256: job.binding.masterSha256, preflightReportSha256: job.binding.preflightReportSha256 },
  approvals: { valid: job.validApprovals, required: job.requiredApprovals, snapshot: job.requiredApprovalsSnapshot },
  customerApprovalMissing: job.customerApprovalMissing, onHold: job.onHold,
  // Staff identities stay out of the response (the support precedent); the viewer learns only which decisions are their own.
  decisions: job.decisions.map(d => ({ decisionId: d.decisionId, bindingSeq: d.bindingSeq, decision: d.decision, roleSnapshot: d.roleSnapshot, reason: d.reason, decidedAt: d.decidedAt, invalidated: d.invalidated, byViewer: d.actorUserId === viewer })),
  activeHolds: job.activeHolds.map(h => ({ holdId: h.holdId, scope: h.scope, reasonCode: h.reasonCode, placedAt: h.placedAt })),
  subjects: { assets: job.assetSubjects.length, fonts: job.fontSubjects.length },
});

// ---- handlers --------------------------------------------------------------------------------------------------------------------

type Ctx = Readonly<{ assertion: StaffAssertionV1; correlationId: string; signal: AbortSignal }>;
type Handler = (request: Request, params: Readonly<Record<string, string>>) => Promise<Response>;

export function productionStaffHttpHandlers(config: ProductionStaffHttpConfig, deps: ProductionStaffHttpDeps) {
  const fail = (code: ProductionHttpCode, correlationId: string, reason: string | null = null) => {
    if (code === "UNAVAILABLE" || code === "NOT_CONFIGURED") deps.log({ event: "production_staff_route_refused", code, correlationId });
    return json({ error: { code, ...(reason === null ? {} : { reason }), correlationId } }, STATUS[code]);
  };

  async function authenticate(request: Request, method: "GET" | "POST", operation: ProductionRateOperation): Promise<StaffAssertionV1> {
    if (!config.gateOpen) throw new HttpRefusal("NOT_FOUND");
    if (request.method !== method) throw new HttpRefusal("METHOD_NOT_ALLOWED");
    const rate = config.rates[operation];
    if (!config.serviceTokenSha256 || config.serviceTokenSha256.byteLength !== 32 || !config.assertionKeys || config.assertionKeys.size === 0
      || config.assertionMaxLifetimeSeconds === undefined || !deps.nonces || !deps.limiter || !deps.store || !rate) throw new HttpRefusal("NOT_CONFIGURED");
    // Browser-shaped requests never reach this service-to-service API (no ambient credential, so no request forgery).
    if (request.headers.get("cookie") !== null || request.headers.get("origin") !== null) throw new HttpRefusal("UNAUTHENTICATED");
    const bearer = BEARER.exec(request.headers.get("authorization") ?? "");
    if (!bearer || !timingSafeEqual(sha256(bearer[1]!), config.serviceTokenSha256)) throw new HttpRefusal("UNAUTHENTICATED");
    const nowSeconds = Math.floor(deps.now() / 1000);
    const assertion = deps.verifyAssertion(request.headers.get("x-vynvori-staff-assertion"), { keys: config.assertionKeys, nowSeconds, maxLifetimeSeconds: config.assertionMaxLifetimeSeconds });
    if (!assertion || !PROFILE_ID.test(assertion.profileId)) throw new HttpRefusal("UNAUTHENTICATED");
    let fresh: boolean;
    try { fresh = await deps.nonces.consume({ nonce: assertion.nonce, profileId: assertion.profileId, expiresAtSeconds: assertion.expiresAt, maxLifetimeSeconds: config.assertionMaxLifetimeSeconds }); }
    catch { throw new HttpRefusal("UNAVAILABLE"); }
    if (fresh !== true) throw new HttpRefusal("UNAUTHENTICATED"); // a replayed assertion
    let allowed: boolean;
    try { allowed = await deps.limiter.consume({ operation, ownerId: assertion.profileId, windowSeconds: rate.windowSeconds, max: rate.max }); }
    catch { throw new HttpRefusal("UNAVAILABLE"); }
    if (allowed !== true) throw new HttpRefusal("RATE_LIMITED");
    return assertion;
  }

  const stepUpOf = async (assertion: StaffAssertionV1): Promise<string | null> => {
    if (!deps.stepUp) return null;
    try { const value = await deps.stepUp.current(assertion); return typeof value === "string" ? value : null; } catch { return null; }
  };

  async function authorize(ctx: Ctx, action: ProductionStaffAction, question: Readonly<{ storefrontIds: readonly string[]; resource: Readonly<{ kind: string; id: string }>; ownerProfileIds: readonly string[]; stepUpAt: string | null }>, denial: ProductionHttpCode) {
    const outcome = await authorizeProductionStaff(deps.staff, { profileId: ctx.assertion.profileId, action, ...question, correlationId: ctx.correlationId });
    if (outcome.ok) return outcome;
    throw new HttpRefusal(outcome.code === "STAFF_UNAVAILABLE" ? "UNAVAILABLE" : denial);
  }

  /** A job the caller is not allowed to see answers exactly like a job that does not exist. */
  async function jobFor(ctx: Ctx, jobId: string, action: ProductionStaffAction, stepUpAt: string | null) {
    if (!UUID.test(jobId)) throw new HttpRefusal("NOT_FOUND");
    const job = await deps.store!.getJob(jobId);
    if (!job) throw new HttpRefusal("NOT_FOUND");
    const auth = await authorize(ctx, action, { storefrontIds: [job.storefrontId], resource: { kind: "production_job", id: job.jobId }, ownerProfileIds: [job.ownerUserId], stepUpAt }, "NOT_FOUND");
    return { job, auth };
  }

  const route = (method: "GET" | "POST", operation: ProductionRateOperation, body: (request: Request, params: Readonly<Record<string, string>>, ctx: Ctx) => Promise<Response>): Handler =>
    async (request, params) => {
      const correlationId = deps.correlationId();
      try {
        const assertion = await authenticate(request, method, operation);
        return await body(request, params, { assertion, correlationId, signal: request.signal });
      } catch (error) {
        const refusal = refusalOf(error);
        return fail(refusal.code, correlationId, refusal.reason);
      }
    };

  const requireJsonCap = () => { if (config.maxJsonBytes === undefined) throw new HttpRefusal("NOT_CONFIGURED"); return config.maxJsonBytes; };
  const idempotencyKey = (request: Request) => {
    const key = request.headers.get("idempotency-key");
    if (key === null || !IDEMPOTENCY_KEY.test(key)) throw new HttpRefusal("IDEMPOTENCY_KEY_REQUIRED");
    return key;
  };

  return {
    /** GET /api/v1/production/queue?storefront=&state=&cursor= */
    queue: route("GET", "STAFF_READ", async (request, _params, ctx) => {
      if (config.pageSizeMax === undefined) throw new HttpRefusal("NOT_CONFIGURED");
      const url = new URL(request.url);
      for (const key of url.searchParams.keys()) if (!["storefront", "state", "cursor"].includes(key)) throw new HttpRefusal("INVALID_REQUEST");
      if (url.searchParams.getAll("storefront").length !== 1 || url.searchParams.getAll("state").length > 1 || url.searchParams.getAll("cursor").length > 1) throw new HttpRefusal("INVALID_REQUEST");
      const storefrontId = str(url.searchParams.get("storefront"), STOREFRONT);
      const state = url.searchParams.get("state"), cursor = url.searchParams.get("cursor");
      if (state !== null && !STATE.test(state)) throw new HttpRefusal("INVALID_REQUEST");
      await authorize(ctx, "queue_read", { storefrontIds: [storefrontId], resource: { kind: "production_queue", id: storefrontId }, ownerProfileIds: [], stepUpAt: null }, "STAFF_DENIED");
      const page = await deps.store!.listQueue({ storefrontId, state, after: cursor === null ? null : decodeCursor(cursor), limit: config.pageSizeMax });
      return json({ storefrontId, counts: page.counts, items: page.items, nextCursor: page.next === null ? null : encodeCursor(page.next) });
    }),

    /** GET /api/v1/production/:jobId */
    job: route("GET", "STAFF_READ", async (_request, params, ctx) => {
      const { job } = await jobFor(ctx, params.jobId ?? "", "job_read", null);
      return json({ job: jobBody(job, ctx.assertion.profileId) });
    }),

    /** GET /api/v1/production/:jobId/proof: the current QA proof image, streamed through the server after its hash is checked. */
    proof: route("GET", "STAFF_READ", async (_request, params, ctx) => {
      const { job } = await jobFor(ctx, params.jobId ?? "", "proof_read", null);
      if (!deps.proofs) throw new HttpRefusal("NOT_CONFIGURED");
      if (job.binding === null) throw new HttpRefusal("NOT_FOUND");
      let bytes: Uint8Array | null;
      try { bytes = await deps.proofs.read({ manifestId: job.binding.proofManifestId, sha256: job.binding.proofSha256 }, ctx.signal); } catch { throw new HttpRefusal("UNAVAILABLE"); }
      if (bytes === null) throw new HttpRefusal("NOT_FOUND");
      if (!timingSafeEqual(sha256(bytes), Buffer.from(job.binding.proofSha256, "hex"))) throw new HttpRefusal("UNAVAILABLE"); // never serve bytes that are not the bound proof
      return new Response(new Uint8Array(bytes), { status: 200, headers: headers({ "content-type": "image/png", "content-disposition": "inline", "x-vynvori-proof-sha256": job.binding.proofSha256 }) });
    }),

    /** POST /api/v1/production/:jobId/qa-decisions with an Idempotency-Key header. */
    qaDecision: route("POST", "STAFF_WRITE", async (request, params, ctx) => {
      const key = idempotencyKey(request);
      const body = exact(await readJson(request, requireJsonCap()), ["decision", "reason", "proofSha256", "masterSha256", "printProfileId", "printProfileVersion", "compositionVersionId", "sceneSha256", "evidenceRefs"]);
      const decision = QaDecisionKindSchema.safeParse(body.decision);
      if (!decision.success) throw new HttpRefusal("INVALID_REQUEST");
      const reason = body.reason === null ? null : typeof body.reason === "string" && body.reason.length >= 1 && body.reason.length <= 500 && !/[\u0000-\u001f\u007f]/.test(body.reason) ? body.reason : undefined;
      if (reason === undefined || (decision.data === "approved") !== (reason === null)) throw new HttpRefusal("INVALID_REQUEST");
      const refs = body.evidenceRefs;
      if (!Array.isArray(refs) || refs.length > MAX_CALLER_EVIDENCE_REFS || !refs.every(ref => typeof ref === "string" && REF.test(ref) && !/^staff-grant/i.test(ref))) throw new HttpRefusal("INVALID_REQUEST");
      const shown = {
        proofSha256: str(body.proofSha256, SHA256), masterSha256: str(body.masterSha256, SHA256), sceneSha256: str(body.sceneSha256, SHA256),
        compositionVersionId: str(body.compositionVersionId, UUID), printProfileId: str(body.printProfileId, REF), printProfileVersion: str(body.printProfileVersion, REF),
      };
      const stepUpAt = await stepUpOf(ctx.assertion);
      const { job, auth } = await jobFor(ctx, params.jobId ?? "", "qa_decide", stepUpAt);
      // A decision of kind `hold` places a job hold in the database, so it also needs the hold permission (review finding, 2026-12-20).
      if (decision.data === "hold") await authorize(ctx, "hold", { storefrontIds: [job.storefrontId], resource: { kind: "production_job", id: job.jobId }, ownerProfileIds: [job.ownerUserId], stepUpAt }, "NOT_FOUND");
      const rights = await rightsOutcome(deps.rights, job, ctx.signal);
      if (decision.data === "approved" && rights !== "cleared") throw new HttpRefusal("REFUSED", "RIGHTS_NOT_APPROVED");
      // The two-reviewer snapshot is written once, before the job's first decision, only when the founder set a threshold. A job decided
      // while it was unset keeps the database rule (one approver): the snapshot cannot be added after a decision exists.
      if (config.requiredApprovals !== undefined && job.requiredApprovalsSnapshot === null && job.decisions.length === 0) {
        await deps.store!.setQaPolicy(job.jobId, config.requiredApprovals, auth.profileId);
      }
      const result = await deps.store!.recordQaDecision({
        decisionId: derivedId("qa-decision", job.jobId, auth.profileId, key), jobId: job.jobId, actorUserId: auth.profileId,
        roleSnapshot: PRODUCTION_ACTION_CAPACITY.qa_decide, stepUpAt, ...shown, rights: { outcome: rights, storefrontShown: job.storefrontId },
        decision: decision.data, reason, evidenceRefs: [...(refs as string[]), `staff-grant:${auth.grants[0]!.staffGrantId}`],
      });
      return json({ decisionId: result.decisionId, created: result.created, jobState: result.jobState }, result.created ? 201 : 200);
    }),

    /** POST /api/v1/production/holds with an Idempotency-Key header: stop one job, one order line or one storefront. */
    placeHold: route("POST", "STAFF_WRITE", async (request, _params, ctx) => {
      const key = idempotencyKey(request);
      const body = exact(await readJson(request, requireJsonCap()), ["target", "reasonCode", "evidenceRef"]);
      const rawTarget = body.target as { scope?: unknown } | null;
      let target: HoldTargetInput, covered: Readonly<{ storefrontIds: readonly string[]; ownerUserIds: readonly string[] }>, resourceId: string;
      if (rawTarget && rawTarget.scope === "job") {
        const t = exact(rawTarget, ["scope", "jobId"]); const jobId = str(t.jobId, UUID);
        const job = await deps.store!.getJob(jobId);
        if (!job) throw new HttpRefusal("NOT_FOUND");
        target = { scope: "job", jobId }; covered = { storefrontIds: [job.storefrontId], ownerUserIds: [job.ownerUserId] }; resourceId = jobId;
      } else if (rawTarget && rawTarget.scope === "line_item") {
        const t = exact(rawTarget, ["scope", "medusaOrderId", "medusaLineItemId"]);
        const line = { scope: "line_item" as const, medusaOrderId: str(t.medusaOrderId, MEDUSA_ID), medusaLineItemId: str(t.medusaLineItemId, MEDUSA_ID) };
        target = line;
        covered = await deps.store!.getLineItem(line.medusaOrderId, line.medusaLineItemId);
        if (covered.storefrontIds.length === 0) throw new HttpRefusal("NOT_FOUND");
        resourceId = `${line.medusaOrderId}:${line.medusaLineItemId}`;
      } else if (rawTarget && rawTarget.scope === "storefront") {
        const t = exact(rawTarget, ["scope", "storefrontId"]);
        const storefrontId = str(t.storefrontId, STOREFRONT);
        target = { scope: "storefront", storefrontId }; covered = { storefrontIds: [storefrontId], ownerUserIds: [] }; resourceId = storefrontId;
      } else throw new HttpRefusal("INVALID_REQUEST");
      const reasonCode = str(body.reasonCode, CODE), evidenceRef = str(body.evidenceRef, REF);
      const auth = await authorize(ctx, "hold", { storefrontIds: covered.storefrontIds, resource: { kind: `production_hold_${target.scope}`, id: resourceId }, ownerProfileIds: covered.ownerUserIds, stepUpAt: null },
        target.scope === "storefront" ? "STAFF_DENIED" : "NOT_FOUND");
      const holdId = derivedId("hold", auth.profileId, key);
      const created = await deps.store!.placeHold({ holdId, target, reasonCode, evidenceRef, actorUserId: auth.profileId, actorRole: PRODUCTION_ACTION_CAPACITY.hold });
      return json({ holdId, created }, created ? 201 : 200);
    }),

    /** POST /api/v1/production/holds/:holdId/lift */
    liftHold: route("POST", "STAFF_WRITE", async (request, params, ctx) => {
      const body = exact(await readJson(request, requireJsonCap()), ["reasonCode", "evidenceRef"]);
      const reasonCode = str(body.reasonCode, CODE), evidenceRef = str(body.evidenceRef, REF);
      const holdId = params.holdId ?? "";
      if (!UUID.test(holdId)) throw new HttpRefusal("NOT_FOUND");
      const hold = await deps.store!.getHold(holdId);
      if (!hold || hold.storefrontIds.length === 0) throw new HttpRefusal("NOT_FOUND");
      const auth = await authorize(ctx, "hold", { storefrontIds: hold.storefrontIds, resource: { kind: "production_hold", id: hold.holdId }, ownerProfileIds: hold.ownerUserIds, stepUpAt: null }, "NOT_FOUND");
      const created = await deps.store!.liftHold({ holdId: hold.holdId, actorUserId: auth.profileId, actorRole: PRODUCTION_ACTION_CAPACITY.hold, reasonCode, evidenceRef });
      return json({ holdId: hold.holdId, lifted: true, created }, created ? 201 : 200);
    }),

    /** POST /api/v1/production/:jobId/release with an Idempotency-Key header. Every D9 check runs in the database inside the job lock. */
    release: route("POST", "STAFF_WRITE", async (request, params, ctx) => {
      const key = idempotencyKey(request);
      const body = exact(await readJson(request, requireJsonCap()), ["partnerRef"]);
      const partnerRef = str(body.partnerRef, /^[A-Za-z0-9._:-]{1,128}$/);
      const stepUpAt = await stepUpOf(ctx.assertion);
      const { job, auth } = await jobFor(ctx, params.jobId ?? "", "release", stepUpAt);
      // omor 2026-12-20: the person who approved in QA may also release. No separation-of-duty refusal here.
      const result = await deps.store!.release({
        releaseId: derivedId("release", job.jobId, auth.profileId, key), jobId: job.jobId,
        idempotencyKey: `qa-release:${createHash("sha256").update(["vynvori-production-staff.v1", job.jobId, auth.profileId, key].join("\n")).digest("hex")}`,
        partnerRef, actorUserId: auth.profileId, actorRole: PRODUCTION_ACTION_CAPACITY.release, stepUpAt,
      }, ctx.signal);
      return json({ releaseId: result.releaseId, created: result.created }, result.created ? 201 : 200);
    }),
  };
}
export type ProductionStaffHttpHandlers = ReturnType<typeof productionStaffHttpHandlers>;
