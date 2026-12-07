import "server-only";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { compositionCookies } from "@vynvori/commerce/composition";

/**
 * M8a SA10a: the framework-independent HTTP boundary for the CUSTOMER support routes (ADR-0027 D11; plan SA10). Next route files only forward `Request` and path
 * params, exactly as `commerce-http.ts` does. The staff routes under /api/v1/support/staff/** are SA10b and do not exist here.
 *
 * Order of checks on every route, all before any read or write of support state:
 * 1. Closed gate: the `support.routes` registry flag (ADR-0028, closed everywhere), the staging identity canary and never production, decided by the runtime and
 *    passed in as `gateOpen`. Closed answers 503 SUPPORT_DISABLED to everyone BEFORE the session is read and with NO database call, so a closed deployment
 *    reveals nothing (the plan says `404`; this codebase answers a closed gate 503 on every other gated API, so the same code is used and noted in ADR-0027).
 * 2. Mutations: exact `Origin`, `Sec-Fetch-Site: same-origin` when sent, and the M1b double-submit CSRF token.
 * 3. The session owner from the M1b `__Host-vynvori_session` cookie ONLY. No route reads an owner, a profile, a storefront or a state from the body or the
 *    query. The deploy's brand id is typed configuration (`storefrontId`), never a request value.
 * 4. Configuration (JSON limit, page size, the rate policy of this operation, evidence limits). Anything unset answers 503 SUPPORT_NOT_CONFIGURED, only after the
 *    caller is authenticated, so an anonymous caller learns nothing about configuration. There is no default for any of them.
 * 5. The rate limit per owner and operation (a counter that fails or is absent closes the route), then the bounded JSON body and the `Idempotency-Key`.
 * A case the caller does not own, a staff-only case and an id that does not exist are ALL the same 404 NOT_FOUND (API-R2-08). A customer answer is an allow-list
 * rebuilt field by field here; nothing the database returns beyond it can leave (no provider cost, staff id, internal evidence, idempotency key or note).
 * This module imports no database module: the runtime wires the ports, and a static test keeps the support database modules out of every other file.
 */

const opaque = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REF = /^[A-Za-z0-9._:/-]{1,128}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export type SupportHttpErrorCode =
  | "DISABLED" | "NOT_CONFIGURED" | "AUTH_REQUIRED" | "FORBIDDEN" | "INVALID_REQUEST" | "PAYLOAD_TOO_LARGE" | "RATE_LIMITED" | "NOT_FOUND"
  | "IDEMPOTENCY_CONFLICT" | "CASE_CLOSED" | "LIMIT_EXCEEDED" | "UNAVAILABLE";
export class SupportHttpError extends Error {
  constructor(readonly code: SupportHttpErrorCode) { super(code); this.name = "SupportHttpError"; }
}
const statuses: Readonly<Record<SupportHttpErrorCode, readonly [number, string, boolean]>> = Object.freeze({
  DISABLED: [503, "Support is not available.", false],
  NOT_CONFIGURED: [503, "Support is not configured yet.", false],
  AUTH_REQUIRED: [401, "Sign in to continue.", false],
  FORBIDDEN: [403, "This request is not allowed.", false],
  INVALID_REQUEST: [400, "The request is not valid.", false],
  PAYLOAD_TOO_LARGE: [413, "The request is too large.", false],
  RATE_LIMITED: [429, "Too many requests. Wait a moment and try again.", true],
  NOT_FOUND: [404, "The requested item was not found.", false],
  IDEMPOTENCY_CONFLICT: [409, "This request key was already used for a different request.", false],
  CASE_CLOSED: [409, "This case is closed.", false],
  LIMIT_EXCEEDED: [422, "That is longer than we can accept.", false],
  UNAVAILABLE: [503, "Support is temporarily unavailable.", true],
});

/** The M1b session, as the identity runtime verifies it. Only the owner id leaves it. */
export interface SupportSessionPort { verify(sessionSecret: string): Promise<Readonly<{ userId: string }>> }

/** The shapes below mirror the library's results structurally (the runtime passes the library functions in). Only fields named here are ever read. */
export type CaseCommandOutcome =
  | Readonly<{ ok: true; caseId: string; state: string; revision: number; replayed: boolean; deduplicated: boolean }>
  | Readonly<{ ok: false; code: string; currentRevision?: number }>;
export type CustomerCaseRow = Readonly<{ view: Readonly<{ caseId: string; kind: string; state: string; publicMessage: string }>; storefrontId: string; createdAt: string }>;
export type CustomerCaseReadOutcome = Readonly<{ ok: true; case: CustomerCaseRow }> | Readonly<{ ok: false; code: string }>;
export type CustomerCaseListOutcome = Readonly<{ ok: true; items: readonly CustomerCaseRow[]; next: Readonly<{ createdAt: string; caseId: string }> | null }> | Readonly<{ ok: false; code: string }>;
export type CustomerNoticeRow = Readonly<{
  noticeId: string; caseId: string; templateKey: string; storefrontId: string; createdAt: string;
  rendered: Readonly<{ title: string; body: string; brandName: string; legalEntityLine: string | null; text: string }> | null;
}>;
export type CustomerNoticeListOutcome = Readonly<{ ok: true; items: readonly CustomerNoticeRow[]; next: Readonly<{ createdAt: string; noticeId: string }> | null }> | Readonly<{ ok: false; code: string }>;

export interface SupportCasesPort {
  openCase(input: Readonly<{ ownerProfileId: string; storefrontId: string; subjectRef: string; projectId: string | null; packageId: string | null; intakeKey: string }>): Promise<CaseCommandOutcome>;
  addMessage(input: Readonly<{ kind: "customer_message"; ownerProfileId: string; caseId: string; body: string; commandKey: string }>, limits: Readonly<{ messageMaxChars?: number | undefined; attachmentMax?: number | undefined }>): Promise<CaseCommandOutcome>;
  getCase(ownerProfileId: string, caseId: string): Promise<CustomerCaseReadOutcome>;
  listCases(ownerProfileId: string, page: Readonly<{ limit: number; after?: Readonly<{ createdAt: string; caseId: string }> | undefined }>): Promise<CustomerCaseListOutcome>;
  listNotices(ownerProfileId: string, page: Readonly<{ limit: number; after?: Readonly<{ createdAt: string; noticeId: string }> | undefined; caseId?: string | undefined }>): Promise<CustomerNoticeListOutcome>;
}
export type SupportRateOperation = "CASE_OPEN" | "CASE_READ";
export type RatePolicy = Readonly<{ windowSeconds: number; max: number }>;
/** A shared, database-clock limiter: true admits the request, false refuses it. Any failure is a throw, which closes the route. */
export interface SupportLimiterPort {
  consume(input: Readonly<{ operation: SupportRateOperation; ownerProfileId: string; windowSeconds: number; max: number }>): Promise<boolean>;
}

/** Per-deployment values. Every one comes from typed configuration; `undefined` closes what needs it. There is no default. */
export type SupportHttpConfig = Readonly<{
  gateOpen: boolean;
  appOrigin: string;
  storefrontId: string;
  maxJsonBytes: number | undefined;
  pageSizeMax: number | undefined;
  rates: Readonly<Partial<Record<SupportRateOperation, RatePolicy>>>;
  evidenceLimits: Readonly<{ messageMaxChars?: number | undefined; attachmentMax?: number | undefined }>;
}>;
export type SupportHttpDeps = Readonly<{ sessions: SupportSessionPort; cases: SupportCasesPort | null; limiter: SupportLimiterPort | null }>;

const baseHeaders = () => new Headers({ "cache-control": "private, no-store, max-age=0", pragma: "no-cache", vary: "Cookie", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" });
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: baseHeaders() });
const errorBody = (code: SupportHttpErrorCode, correlationId: string) => {
  const [, message, retryable] = statuses[code];
  return { error: { code: `SUPPORT_${code}`, message, retryable, correlationId } };
};

function cookie(request: Request, name: string): string | null {
  const values = (request.headers.get("cookie") ?? "").split(";").map(part => part.trim()).filter(part => part.includes("=") && part.slice(0, part.indexOf("=")) === name);
  if (values.length > 1) throw new SupportHttpError("INVALID_REQUEST");
  return values[0]?.slice(name.length + 1) ?? null;
}

async function readBody(request: Request, limit: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > limit) throw new SupportHttpError("PAYLOAD_TOO_LARGE");
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0, timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new SupportHttpError("INVALID_REQUEST")), 30000); });
  try {
    while (true) {
      const part = await Promise.race([reader.read(), deadline]);
      if (part.done) break;
      size += part.value.length;
      if (size > limit) throw new SupportHttpError("PAYLOAD_TOO_LARGE");
      chunks.push(part.value);
    }
    return Buffer.concat(chunks);
  } finally { if (timer) clearTimeout(timer); void reader.cancel().catch(() => {}); }
}

type Rule = (value: string) => boolean;
/** Exactly the allowed keys, each a string matching its rule; optional keys may be absent. Anything else is INVALID_REQUEST. */
function strictBody(value: unknown, required: Readonly<Record<string, Rule>>, optional: Readonly<Record<string, Rule>> = {}): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new SupportHttpError("INVALID_REQUEST");
  const record = value as Record<string, unknown>, out: Record<string, string> = Object.create(null);
  for (const key of Object.keys(record)) if (!Object.hasOwn(required, key) && !Object.hasOwn(optional, key)) throw new SupportHttpError("INVALID_REQUEST");
  for (const [key, check] of Object.entries(required)) {
    const item = record[key];
    if (typeof item !== "string" || !check(item)) throw new SupportHttpError("INVALID_REQUEST");
    out[key] = item;
  }
  for (const [key, check] of Object.entries(optional)) {
    if (!Object.hasOwn(record, key)) continue;
    const item = record[key];
    if (typeof item !== "string" || !check(item)) throw new SupportHttpError("INVALID_REQUEST");
    out[key] = item;
  }
  return out;
}
const matches = (pattern: RegExp): Rule => value => pattern.test(value);

/** Opaque page cursor: base64url of `<instant>|<id>`. A cursor that is not exactly that is INVALID_REQUEST (never a different page). */
export function encodeCursor(first: string, id: string): string { return Buffer.from(`${first}|${id}`, "utf8").toString("base64url"); }
export function decodeCursor(raw: string): { first: string; id: string } {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(raw)) throw new SupportHttpError("INVALID_REQUEST");
  const text = Buffer.from(raw, "base64url").toString("utf8");
  if (Buffer.from(text, "utf8").toString("base64url") !== raw) throw new SupportHttpError("INVALID_REQUEST");
  const [first, id, ...rest] = text.split("|");
  if (rest.length > 0 || !first || !id || !INSTANT.test(first) || Number.isNaN(Date.parse(first)) || !UUID.test(id)) throw new SupportHttpError("INVALID_REQUEST");
  return { first, id };
}

/** The customer allow-list of one case. Nothing else the database returned can pass through. */
function caseView(row: CustomerCaseRow) {
  return { caseId: row.view.caseId, kind: row.view.kind, state: row.view.state, publicMessage: row.view.publicMessage, storefrontId: row.storefrontId, createdAt: row.createdAt };
}
function noticeView(row: CustomerNoticeRow) {
  return {
    noticeId: row.noticeId, caseId: row.caseId, templateKey: row.templateKey, storefrontId: row.storefrontId, createdAt: row.createdAt,
    rendered: row.rendered === null ? null : { title: row.rendered.title, body: row.rendered.body, brandName: row.rendered.brandName, legalEntityLine: row.rendered.legalEntityLine, text: row.rendered.text },
  };
}

/** A library code to the fixed HTTP code. Anything not listed (including DENIED, which a customer command never answers) is UNAVAILABLE. */
function fromCode(code: string): SupportHttpError {
  switch (code) {
    case "NOT_FOUND": return new SupportHttpError("NOT_FOUND");
    case "INVALID_REQUEST": return new SupportHttpError("INVALID_REQUEST");
    case "IDEMPOTENCY_CONFLICT": return new SupportHttpError("IDEMPOTENCY_CONFLICT");
    case "CASE_CLOSED": return new SupportHttpError("CASE_CLOSED");
    case "LIMITS_UNSET": return new SupportHttpError("NOT_CONFIGURED");
    case "LIMIT_EXCEEDED": return new SupportHttpError("LIMIT_EXCEEDED");
    default: return new SupportHttpError("UNAVAILABLE");
  }
}

export function supportHttpHandlers(config: SupportHttpConfig, deps?: SupportHttpDeps) {
  const cfg = Object.freeze({ ...config, rates: Object.freeze({ ...config.rates }), evidenceLimits: Object.freeze({ ...config.evidenceLimits }) });
  if (cfg.gateOpen && (!deps || new URL(cfg.appOrigin).origin !== cfg.appOrigin)) throw new Error("Support HTTP dependencies missing");

  function guardMutation(request: Request) {
    if (request.headers.get("origin") !== cfg.appOrigin || (request.headers.has("sec-fetch-site") && request.headers.get("sec-fetch-site") !== "same-origin")) throw new SupportHttpError("FORBIDDEN");
    const supplied = request.headers.get("x-vynvori-csrf"), stored = cookie(request, compositionCookies.csrf);
    if (!supplied || !stored || !opaque.test(supplied) || !opaque.test(stored) || supplied.length !== stored.length || !timingSafeEqual(Buffer.from(supplied), Buffer.from(stored))) throw new SupportHttpError("FORBIDDEN");
  }
  /** Gate, then (for a mutation) origin and CSRF, then the session owner. Guests never reach support. */
  async function owner(request: Request, mutating: boolean): Promise<string> {
    if (!cfg.gateOpen || !deps) throw new SupportHttpError("DISABLED");
    if (mutating) guardMutation(request);
    const session = cookie(request, compositionCookies.session);
    if (session === null || !opaque.test(session)) throw new SupportHttpError("AUTH_REQUIRED");
    let userId: string;
    try { userId = (await deps.sessions.verify(session)).userId; } catch (error) {
      // An identity outage is not "sign in": only the runtime's explicit unavailable code maps to 503.
      throw new SupportHttpError((error as { code?: unknown } | null)?.code === "unavailable" ? "UNAVAILABLE" : "AUTH_REQUIRED");
    }
    if (!UUID.test(userId)) throw new SupportHttpError("UNAVAILABLE");
    return userId;
  }
  function configured<T>(value: T | null | undefined): T {
    if (value === null || value === undefined) throw new SupportHttpError("NOT_CONFIGURED");
    return value;
  }
  async function admit(operation: SupportRateOperation, ownerProfileId: string) {
    const policy = configured(cfg.rates[operation]), limiter = configured(deps!.limiter);
    let admitted: boolean;
    try { admitted = await limiter.consume({ operation, ownerProfileId, windowSeconds: policy.windowSeconds, max: policy.max }); } catch { throw new SupportHttpError("UNAVAILABLE"); }
    if (!admitted) throw new SupportHttpError("RATE_LIMITED");
  }
  async function body(request: Request): Promise<unknown> {
    const limit = configured(cfg.maxJsonBytes);
    if (!/^application\/json\s*(;|$)/i.test(request.headers.get("content-type") ?? "")) throw new SupportHttpError("INVALID_REQUEST");
    const bytes = await readBody(request, limit);
    try { return JSON.parse(Buffer.from(bytes).toString("utf8")); } catch { throw new SupportHttpError("INVALID_REQUEST"); }
  }
  function idempotencyKey(request: Request): string {
    const key = request.headers.get("idempotency-key");
    if (key === null || !IDEMPOTENCY_KEY.test(key)) throw new SupportHttpError("INVALID_REQUEST");
    return key;
  }
  const pathId = (params: Record<string, string>, name: string) => {
    const value = params[name];
    if (typeof value !== "string" || !UUID.test(value)) throw new SupportHttpError("NOT_FOUND");
    return value;
  };
  /** The page request: `limit` (optional, at most the configured size, which is also what an absent limit means) and the opaque `after` cursor. Nothing else is read from the query. */
  function pageQuery(request: Request, allowed: readonly string[]): { limit: number; after: string | null; params: URLSearchParams } {
    const max = configured(cfg.pageSizeMax), params = new URL(request.url).searchParams;
    for (const key of params.keys()) if (!allowed.includes(key) || params.getAll(key).length !== 1) throw new SupportHttpError("INVALID_REQUEST");
    const rawLimit = params.get("limit");
    if (rawLimit !== null && !/^[1-9][0-9]{0,9}$/.test(rawLimit)) throw new SupportHttpError("INVALID_REQUEST");
    const limit = rawLimit === null ? max : Number(rawLimit);
    if (limit < 1 || limit > max) throw new SupportHttpError("INVALID_REQUEST");
    return { limit, after: params.get("after"), params };
  }
  const fromFailure = (error: unknown): SupportHttpError => (error instanceof SupportHttpError ? error : new SupportHttpError("UNAVAILABLE"));
  function wrapped(handler: (request: Request, params: Record<string, string>) => Promise<Response>) {
    return async (request: Request, params: Record<string, string> = {}): Promise<Response> => {
      try { return await handler(request, params); }
      catch (error) { const failure = fromFailure(error); return json(errorBody(failure.code, randomUUID()), statuses[failure.code][0]); }
    };
  }

  return Object.freeze({
    /**
     * POST /api/v1/support/cases with `{ subjectRef, projectId?, packageId? }` and an `Idempotency-Key` header (the intake key). The caller's profile comes from the
     * session and the brand from this deploy. The kind is always `quality_issue` (the only customer-reportable kind); the subject is the customer's UNVERIFIED claim,
     * which staff check. A new case answers 201, a replay or the same open subject 200, with the customer view of the case (never a staff field).
     */
    openCase: wrapped(async request => {
      const ownerProfileId = await owner(request, true);
      const cases = configured(deps!.cases);
      await admit("CASE_OPEN", ownerProfileId);
      const key = idempotencyKey(request);
      const input = strictBody(await body(request), { subjectRef: matches(REF) }, { projectId: matches(REF), packageId: matches(REF) });
      const opened = await cases.openCase({ ownerProfileId, storefrontId: cfg.storefrontId, subjectRef: input.subjectRef!, projectId: input.projectId ?? null, packageId: input.packageId ?? null, intakeKey: key });
      if (!opened.ok) throw fromCode(opened.code);
      const read = await cases.getCase(ownerProfileId, opened.caseId);
      if (!read.ok) throw fromCode(read.code);
      return json({ case: caseView(read.case) }, opened.replayed || opened.deduplicated ? 200 : 201);
    }),
    /** POST /api/v1/support/cases/:caseId/evidence with `{ kind: "customer_message", body }` and an `Idempotency-Key`. Attachments are not accepted in SA10a. */
    addEvidence: wrapped(async (request, params) => {
      const ownerProfileId = await owner(request, true);
      const cases = configured(deps!.cases), caseId = pathId(params, "caseId");
      await admit("CASE_OPEN", ownerProfileId);
      const key = idempotencyKey(request);
      const input = strictBody(await body(request), { kind: value => value === "customer_message", body: value => value.length >= 1 });
      const result = await cases.addMessage({ kind: "customer_message", ownerProfileId, caseId, body: input.body!, commandKey: key }, cfg.evidenceLimits);
      if (!result.ok) throw fromCode(result.code);
      const read = await cases.getCase(ownerProfileId, result.caseId);
      if (!read.ok) throw fromCode(read.code);
      return json({ case: caseView(read.case) }, result.replayed ? 200 : 201);
    }),
    /** GET /api/v1/support/cases?limit&after: this owner's cases, newest first. A foreign case never appears. */
    listCases: wrapped(async request => {
      const ownerProfileId = await owner(request, false);
      const cases = configured(deps!.cases);
      await admit("CASE_READ", ownerProfileId);
      const page = pageQuery(request, ["limit", "after"]);
      const after = page.after === null ? undefined : (() => { const c = decodeCursor(page.after); return { createdAt: c.first, caseId: c.id }; })();
      const listed = await cases.listCases(ownerProfileId, { limit: page.limit, after });
      if (!listed.ok) throw fromCode(listed.code);
      return json({ cases: listed.items.map(caseView), next: listed.next === null ? null : encodeCursor(listed.next.createdAt, listed.next.caseId) });
    }),
    /** GET /api/v1/support/cases/:caseId: this owner's case. A foreign, staff-only or absent case is the same NOT_FOUND. */
    readCase: wrapped(async (request, params) => {
      const ownerProfileId = await owner(request, false);
      const cases = configured(deps!.cases), caseId = pathId(params, "caseId");
      await admit("CASE_READ", ownerProfileId);
      const read = await cases.getCase(ownerProfileId, caseId);
      if (!read.ok) throw fromCode(read.code);
      if (read.case.view.caseId !== caseId) throw new SupportHttpError("UNAVAILABLE");
      return json({ case: caseView(read.case) });
    }),
    /** GET /api/v1/support/notices?limit&after&caseId: this owner's in-app notices, newest first. A foreign case id gives an empty page, like a case with no notices. */
    listNotices: wrapped(async request => {
      const ownerProfileId = await owner(request, false);
      const cases = configured(deps!.cases);
      await admit("CASE_READ", ownerProfileId);
      const page = pageQuery(request, ["limit", "after", "caseId"]);
      const caseId = page.params.get("caseId");
      if (caseId !== null && !UUID.test(caseId)) throw new SupportHttpError("INVALID_REQUEST");
      const after = page.after === null ? undefined : (() => { const c = decodeCursor(page.after); return { createdAt: c.first, noticeId: c.id }; })();
      const listed = await cases.listNotices(ownerProfileId, { limit: page.limit, after, caseId: caseId ?? undefined });
      if (!listed.ok) throw fromCode(listed.code);
      return json({ notices: listed.items.map(noticeView), next: listed.next === null ? null : encodeCursor(listed.next.createdAt, listed.next.noticeId) });
    }),
  });
}
export type SupportHttpHandlers = ReturnType<typeof supportHttpHandlers>;
