import "server-only";
import { randomUUID, createHash, timingSafeEqual } from "node:crypto";
import { compositionCookies } from "@vynvori/commerce/composition";
import { projectOrderStatus, type FulfilmentEvidence, type PaymentEvidence, type ProductionLineFacts } from "@vynvori/commerce/production-status";
import { CustomerProofApprovalRequestV1Schema } from "@vynvori/contracts/production-public";

/**
 * M5 S10: the framework-independent HTTP boundary for the CUSTOMER order status and proof reapproval routes (ADR-0031 D7, D8, D14 and the S10 addendum). The Next
 * route files only forward `Request` and path params, exactly as `support-http.ts` does. This module imports no database module: the runtime wires the ports, and a
 * static test keeps the production database modules out of every other file.
 *
 * Order of checks on every route, all before any read or write of production state:
 * 1. Closed gate: the `production.customer_routes` registry flag (ADR-0028, closed everywhere), the staging identity canary and never production, decided by the
 *    runtime and passed in as `gateOpen`. Closed answers 503 ORDER_DISABLED to everyone BEFORE the session is read and with NO database call.
 * 2. Mutations: exact `Origin`, `Sec-Fetch-Site: same-origin` when sent, and the M1b double-submit CSRF token.
 * 3. The session owner from the M1b `__Host-vynvori_session` cookie ONLY. The owner, the storefront and every state come from the session, the deploy's brand and the
 *    database, never from a body, a query or a header. The deploy's brand id is typed configuration (`storefrontId`).
 * 4. Configuration: the proof grant lifetime is a founder value. Unset closes proof viewing AND approval (503 ORDER_NOT_CONFIGURED), only after the caller is
 *    authenticated, so an anonymous caller learns nothing about configuration.
 * An order the caller does not own, another brand's order, an order with no production job, a line that is not waiting for the customer and an id that does not exist
 * are ALL the same 404 ORDER_NOT_FOUND. A customer answer is rebuilt field by field: labels, a pending flag and a time. No hash of a print master, staff id, hold
 * reason, evidence reference, partner reference or ETA exists in any answer.
 *
 * Deliberately NOT here (recorded in the ADR): a request limiter (no production rate store exists and none may be added without a migration), a Medusa payment or
 * fulfilment fetch (absent evidence fails closed in the projection: every label after release reads `Support review`), and a stored customer DECLINE (the contract
 * allows `decline`, but no database command records it, so the route answers 501 ORDER_DECLINE_UNAVAILABLE and the page points to support).
 */

const opaque = /^[A-Za-z0-9_-]{43}$/;
const MEDUSA_ID = /^[A-Za-z0-9_]{1,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;
const GRANT_TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** Structural ceiling for the one JSON body this module reads (a strict three-field object): 4 KiB. Not a product value. */
const JSON_BYTES = 4096;
export const PROOF_GRANT_HEADER = "x-vynvori-proof-grant";

export type OrderHttpErrorCode =
  | "DISABLED" | "NOT_CONFIGURED" | "AUTH_REQUIRED" | "FORBIDDEN" | "INVALID_REQUEST" | "PAYLOAD_TOO_LARGE" | "NOT_FOUND" | "IDEMPOTENCY_CONFLICT"
  | "PROOF_HASH_MISMATCH" | "DECLINE_UNAVAILABLE" | "UNAVAILABLE";
export class OrderHttpError extends Error {
  constructor(readonly code: OrderHttpErrorCode) { super(code); this.name = "OrderHttpError"; }
}
const statuses: Readonly<Record<OrderHttpErrorCode, readonly [number, string, boolean]>> = Object.freeze({
  DISABLED: [503, "Order status is not available.", false],
  NOT_CONFIGURED: [503, "Proof review is not configured yet.", false],
  AUTH_REQUIRED: [401, "Sign in to continue.", false],
  FORBIDDEN: [403, "This request is not allowed.", false],
  INVALID_REQUEST: [400, "The request is not valid.", false],
  PAYLOAD_TOO_LARGE: [413, "The request is too large.", false],
  NOT_FOUND: [404, "The requested item was not found.", false],
  IDEMPOTENCY_CONFLICT: [409, "This request key was already used for a different request.", false],
  PROOF_HASH_MISMATCH: [409, "The proof changed. Reload the page and review the new proof.", false],
  DECLINE_UNAVAILABLE: [501, "Declining a proof online is not available. Contact support instead.", false],
  UNAVAILABLE: [503, "Order status is temporarily unavailable.", true],
});

/** The M1b session, as the identity runtime verifies it. Only the owner id leaves it. */
export interface OrderSessionPort { verify(sessionSecret: string): Promise<Readonly<{ userId: string }>> }

/** Structurally the database module's row (`CustomerJobRow`). Only fields named here are ever read. */
export type OrderJobRow = Readonly<{
  jobId: string; medusaLineItemId: string; state: string; stateAt: string; proofManifestId: string | null; humanQaApproved: boolean; onHold: boolean;
}>;
export type ApproveOutcome = Readonly<{ ok: true; recorded: boolean }> | Readonly<{ ok: false; code: "NOT_FOUND" | "PROOF_NOT_CURRENT" | "IDEMPOTENCY_CONFLICT" | "INVALID" }>;
export interface OrderProductionPort {
  jobs(input: Readonly<{ ownerUserId: string; medusaOrderId: string; storefrontId: string }>): Promise<readonly OrderJobRow[]>;
  approve(input: Readonly<{ approvalId: string; jobId: string; ownerUserId: string; proofSha256: string }>): Promise<ApproveOutcome>;
}
/** The grant service of `production-storage.ts`, structurally. `mint` throws `{ code: "CLOSED" | "NOT_FOUND" }`; `redeem` throws `{ code: "NOT_FOUND" | "STORAGE_UNAVAILABLE" }`. */
export interface OrderProofGrantPort {
  mint(manifestId: string, ownerUserId: string): Promise<Readonly<{ token: string; expiresAt: Date }>>;
  redeem(manifestId: string, ownerUserId: string, token: string): Promise<Readonly<{ bytes: Uint8Array; sha256: string }>>;
}
/** Optional Medusa evidence. The S10 runtime wires neither (no private Medusa client is in this step's lane); an absent port is `null` evidence, which fails closed. */
export interface OrderEvidencePort {
  payment?(medusaOrderId: string): Promise<PaymentEvidence | null>;
  fulfilment?(medusaOrderId: string, medusaLineItemId: string): Promise<FulfilmentEvidence | null>;
}

export type OrderHttpConfig = Readonly<{
  gateOpen: boolean;
  appOrigin: string;
  storefrontId: string;
  /** `M5_PROOF_GRANT_TTL_SECONDS` is set and valid. Unset closes proof viewing and approval. */
  proofGrantsOpen: boolean;
}>;
export type OrderHttpDeps = Readonly<{ sessions: OrderSessionPort; production: OrderProductionPort; grants: OrderProofGrantPort; evidence?: OrderEvidencePort | null }>;

const baseHeaders = () => new Headers({ "cache-control": "private, no-store, max-age=0", pragma: "no-cache", vary: "Cookie", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" });
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: baseHeaders() });
const errorBody = (code: OrderHttpErrorCode, correlationId: string) => {
  const [, message, retryable] = statuses[code];
  return { error: { code: `ORDER_${code}`, message, retryable, correlationId } };
};

function cookie(request: Request, name: string): string | null {
  const values = (request.headers.get("cookie") ?? "").split(";").map(part => part.trim()).filter(part => part.includes("=") && part.slice(0, part.indexOf("=")) === name);
  if (values.length > 1) throw new OrderHttpError("INVALID_REQUEST");
  return values[0]?.slice(name.length + 1) ?? null;
}

async function readBody(request: Request, limit: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > limit) throw new OrderHttpError("PAYLOAD_TOO_LARGE");
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0, timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new OrderHttpError("INVALID_REQUEST")), 30000); });
  try {
    while (true) {
      const part = await Promise.race([reader.read(), deadline]);
      if (part.done) break;
      size += part.value.length;
      if (size > limit) throw new OrderHttpError("PAYLOAD_TOO_LARGE");
      chunks.push(part.value);
    }
    return Buffer.concat(chunks);
  } finally { if (timer) clearTimeout(timer); void reader.cancel().catch(() => {}); }
}

/** A deterministic approval id from the owner, the job and the caller's idempotency key, so a retry of the same request is the database's idempotent replay. */
export function approvalIdFor(ownerUserId: string, jobId: string, key: string): string {
  const hex = createHash("sha256").update(`customer-proof-approval:v1:${ownerUserId}:${jobId}:${key}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const code = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;

export function orderHttpHandlers(config: OrderHttpConfig, deps?: OrderHttpDeps) {
  const cfg = Object.freeze({ ...config });
  if (cfg.gateOpen && (!deps || new URL(cfg.appOrigin).origin !== cfg.appOrigin)) throw new Error("Order HTTP dependencies missing");

  function guardMutation(request: Request) {
    if (request.headers.get("origin") !== cfg.appOrigin || (request.headers.has("sec-fetch-site") && request.headers.get("sec-fetch-site") !== "same-origin")) throw new OrderHttpError("FORBIDDEN");
    const supplied = request.headers.get("x-vynvori-csrf"), stored = cookie(request, compositionCookies.csrf);
    if (!supplied || !stored || !opaque.test(supplied) || !opaque.test(stored) || supplied.length !== stored.length || !timingSafeEqual(Buffer.from(supplied), Buffer.from(stored))) throw new OrderHttpError("FORBIDDEN");
  }
  /** Gate, then (for a mutation) origin and CSRF, then the session owner. Guests never reach order status. */
  async function owner(request: Request, mutating: boolean): Promise<string> {
    if (!cfg.gateOpen || !deps) throw new OrderHttpError("DISABLED");
    if (mutating) guardMutation(request);
    const session = cookie(request, compositionCookies.session);
    if (session === null || !opaque.test(session)) throw new OrderHttpError("AUTH_REQUIRED");
    let userId: string;
    try { userId = (await deps.sessions.verify(session)).userId; } catch (error) {
      // An identity outage is not "sign in": only the runtime's explicit unavailable code maps to 503.
      throw new OrderHttpError(code(error) === "unavailable" ? "UNAVAILABLE" : "AUTH_REQUIRED");
    }
    if (!UUID.test(userId)) throw new OrderHttpError("UNAVAILABLE");
    return userId;
  }
  const idParam = (params: Record<string, string>, name: string) => {
    const value = params[name];
    if (typeof value !== "string" || !MEDUSA_ID.test(value)) throw new OrderHttpError("NOT_FOUND");
    return value;
  };
  const proofsOpen = () => { if (!cfg.proofGrantsOpen) throw new OrderHttpError("NOT_CONFIGURED"); };
  async function jobs(userId: string, medusaOrderId: string): Promise<readonly OrderJobRow[]> {
    try { return await deps!.production.jobs({ ownerUserId: userId, medusaOrderId, storefrontId: cfg.storefrontId }); } catch { throw new OrderHttpError("UNAVAILABLE"); }
  }
  /** The caller's own job on this line, or NOT_FOUND (the same answer as a foreign or unknown line). */
  async function lineJob(userId: string, medusaOrderId: string, medusaLineItemId: string): Promise<OrderJobRow> {
    const job = (await jobs(userId, medusaOrderId)).find(row => row.medusaLineItemId === medusaLineItemId);
    if (!job) throw new OrderHttpError("NOT_FOUND");
    return job;
  }
  /** The job that is waiting for this customer's proof approval on this line (the only state in which a proof may be shown), or NOT_FOUND. */
  async function awaitingJob(userId: string, medusaOrderId: string, medusaLineItemId: string): Promise<OrderJobRow & { proofManifestId: string }> {
    const job = await lineJob(userId, medusaOrderId, medusaLineItemId);
    if (job.state !== "needs_customer_reapproval" || job.proofManifestId === null || !UUID.test(job.proofManifestId) || job.onHold) throw new OrderHttpError("NOT_FOUND");
    return job as OrderJobRow & { proofManifestId: string };
  }
  function wrapped(handler: (request: Request, params: Record<string, string>) => Promise<Response>) {
    return async (request: Request, params: Record<string, string> = {}): Promise<Response> => {
      const correlationId = randomUUID();
      try { return await handler(request, params); }
      catch (error) {
        const failure = error instanceof OrderHttpError ? error : new OrderHttpError("UNAVAILABLE");
        // Operability without leakage: a fixed code and the correlation id only, never the error object.
        if (failure.code === "UNAVAILABLE") console.error(JSON.stringify({ event: "order_route_unavailable", correlationId }));
        return json(errorBody(failure.code, correlationId), statuses[failure.code][0]);
      }
    };
  }

  return {
    /** GET /api/v1/orders/:id/status: the projection of the caller's own order. */
    status: wrapped(async (request, params) => {
      const userId = await owner(request, false), medusaOrderId = idParam(params, "id");
      const rows = await jobs(userId, medusaOrderId);
      if (rows.length === 0) throw new OrderHttpError("NOT_FOUND");
      try {
        const payment = (await deps!.evidence?.payment?.(medusaOrderId)) ?? null;
        const lines: ProductionLineFacts[] = [];
        for (const row of rows) {
          const fulfilment = (await deps!.evidence?.fulfilment?.(medusaOrderId, row.medusaLineItemId)) ?? null;
          lines.push({ medusaLineItemId: row.medusaLineItemId, state: row.state, stateAt: row.stateAt, proofAvailable: row.proofManifestId !== null, humanQaApproved: row.humanQaApproved, onHold: row.onHold, fulfilment });
        }
        return json(projectOrderStatus({ medusaOrderId, storefrontId: cfg.storefrontId, payment, lines }));
      } catch { throw new OrderHttpError("UNAVAILABLE"); }
    }),

    /** POST /api/v1/orders/:id/lines/:lineId/proof-grants: a short-lived, single-use, owner-bound grant for the proof the customer owes an approval of. */
    mintProofGrant: wrapped(async (request, params) => {
      const userId = await owner(request, true), medusaOrderId = idParam(params, "id"), medusaLineItemId = idParam(params, "lineId");
      proofsOpen();
      const job = await awaitingJob(userId, medusaOrderId, medusaLineItemId);
      try {
        const grant = await deps!.grants.mint(job.proofManifestId, userId);
        return json({ schemaVersion: "proof-grant.v1", token: grant.token, expiresAt: grant.expiresAt.toISOString() }, 201);
      } catch (error) {
        const reason = code(error);
        throw new OrderHttpError(reason === "CLOSED" ? "NOT_CONFIGURED" : reason === "NOT_FOUND" ? "NOT_FOUND" : "UNAVAILABLE");
      }
    }),

    /** GET /api/v1/orders/:id/lines/:lineId/proof: redeems the grant (header only, never a URL) and returns the PNG bytes of the QA proof. A grant is spent once. */
    readProof: wrapped(async (request, params) => {
      const site = request.headers.get("sec-fetch-site");
      if (cfg.gateOpen && site !== null && site !== "same-origin") throw new OrderHttpError("FORBIDDEN");
      const userId = await owner(request, false), medusaOrderId = idParam(params, "id"), medusaLineItemId = idParam(params, "lineId");
      proofsOpen();
      const token = request.headers.get(PROOF_GRANT_HEADER);
      if (token === null || !GRANT_TOKEN.test(token)) throw new OrderHttpError("NOT_FOUND");
      const job = await awaitingJob(userId, medusaOrderId, medusaLineItemId);
      try {
        const proof = await deps!.grants.redeem(job.proofManifestId, userId, token);
        const headers = baseHeaders();
        headers.set("content-type", "image/png");
        headers.set("content-length", String(proof.bytes.byteLength));
        headers.set("content-disposition", 'inline; filename="proof.png"');
        headers.set("content-security-policy", "default-src 'none'; sandbox");
        headers.set("cross-origin-resource-policy", "same-origin");
        return new Response(Buffer.from(proof.bytes), { status: 200, headers });
      } catch (error) {
        throw new OrderHttpError(code(error) === "NOT_FOUND" ? "NOT_FOUND" : "UNAVAILABLE"); // a spent, expired, foreign or unknown grant are all the same 404
      }
    }),

    /** POST /api/v1/orders/:id/lines/:lineId/proof-approval: the customer's explicit approval of the exact proof they were shown (D8). It is not QA. */
    approveProof: wrapped(async (request, params) => {
      const userId = await owner(request, true), medusaOrderId = idParam(params, "id"), medusaLineItemId = idParam(params, "lineId");
      proofsOpen();
      const key = request.headers.get("idempotency-key");
      if (key === null || !IDEMPOTENCY_KEY.test(key)) throw new OrderHttpError("INVALID_REQUEST");
      if (!/^application\/json\s*(;|$)/i.test(request.headers.get("content-type") ?? "")) throw new OrderHttpError("INVALID_REQUEST");
      let raw: unknown;
      try { raw = JSON.parse(Buffer.from(await readBody(request, JSON_BYTES)).toString("utf8")); } catch (error) { throw error instanceof OrderHttpError ? error : new OrderHttpError("INVALID_REQUEST"); }
      const parsed = CustomerProofApprovalRequestV1Schema.safeParse(raw);
      if (!parsed.success || parsed.data.medusaLineItemId !== medusaLineItemId) throw new OrderHttpError("INVALID_REQUEST");
      // A decision this step cannot store is refused, never silently dropped (no database command records a decline).
      if (parsed.data.decision !== "approve") throw new OrderHttpError("DECLINE_UNAVAILABLE");
      // Not `awaitingJob`: an exact retry after the job already moved on must replay as success, and the database decides state and hash for a first approval.
      const job = await lineJob(userId, medusaOrderId, medusaLineItemId);
      let outcome: ApproveOutcome;
      try { outcome = await deps!.production.approve({ approvalId: approvalIdFor(userId, job.jobId, key), jobId: job.jobId, ownerUserId: userId, proofSha256: parsed.data.shownProofSha256 }); }
      catch { throw new OrderHttpError("UNAVAILABLE"); }
      if (!outcome.ok) {
        switch (outcome.code) {
          case "NOT_FOUND": throw new OrderHttpError("NOT_FOUND");
          case "PROOF_NOT_CURRENT": throw new OrderHttpError("PROOF_HASH_MISMATCH");
          case "IDEMPOTENCY_CONFLICT": throw new OrderHttpError("IDEMPOTENCY_CONFLICT");
          default: throw new OrderHttpError("INVALID_REQUEST");
        }
      }
      // The next label is fixed: the job returns to human quality review. Nothing here says "approved for print".
      return json({ schemaVersion: "customer-proof-approval-result.v1", medusaLineItemId, recorded: outcome.recorded, label: "Awaiting human quality approval" });
    }),
  };
}
export type OrderHttpHandlers = ReturnType<typeof orderHttpHandlers>;
