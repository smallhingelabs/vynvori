import "server-only";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { compositionCookies } from "@vynvori/commerce/composition";
import { QuarantineReleaseOutcomeV1Schema, ReconciliationOutcomeV1Schema, SupportCaseStateV1Schema, type QuarantineReleaseOutcomeV1, type ReconciliationOutcomeV1, type SupportCaseStateV1 } from "@vynvori/contracts/support-internal";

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
  | "IDEMPOTENCY_CONFLICT" | "CASE_CLOSED" | "LIMIT_EXCEEDED" | "CONFLICT" | "REFUSED" | "UNAVAILABLE";
/** `reason` is a fixed library code and `currentRevision` a number: both are staff-route detail only (a customer route never sets them). */
export class SupportHttpError extends Error {
  constructor(readonly code: SupportHttpErrorCode, readonly detail: Readonly<{ reason?: string; currentRevision?: number }> = {}) { super(code); this.name = "SupportHttpError"; }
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
  CONFLICT: [409, "The case changed. Reload it and try again.", false],
  REFUSED: [409, "The request cannot be applied in the current state.", false],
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
  /** SA10d: the owner's own hold picture. Absent unless the runtime wired the ledger amounts read (its own database role); then the route answers NOT_CONFIGURED. */
  holdView?(ownerProfileId: string, caseId: string): Promise<Readonly<{ ok: true; view: Readonly<{ caseId: string; status: string; heldUnits: number; settledUnits: number; releasedUnits: number }> }> | Readonly<{ ok: false; code: string }>>;
}
// ---- staff ports (SA10b). The database decides authority on every call; these routes only carry the verified session profile as the actor. ----------------------------
export type StaffFailure = Readonly<{ ok: false; code: string; currentRevision?: number | undefined }>;
type StaffOk<T> = Readonly<{ ok: true }> & T;
export type StaffCaseRow = Readonly<{
  caseId: string; ownerProfileId: string; storefrontId: string; kind: string; state: string; revision: number; subjectRef: string; projectId: string | null; packageId: string | null;
  sourceKind: string; sourceRef: string | null; previousCaseId: string | null; assigneeProfileId: string | null; createdAt: string; updatedAt: string;
}>;
export type StaffInboxRow = Readonly<{ caseId: string; kind: string; state: string; revision: number; assigneeProfileId: string | null; createdAt: string; updatedAt: string }>;
export type StaffEventRow = Readonly<{ seq: number; eventKind: string; fromState: string | null; toState: string; actorKind: string; actorRef: string; reasonCode: string; at: string }>;
export type StaffEvidenceRow = Readonly<{ evidenceId: string; eventSeq: number; kind: string; visibility: string; body: string | null; sha256: string | null; addedByKind: string; addedByRef: string; at: string }>;
export type StaffNoticeRow = Readonly<{
  noticeId: string; eventSeq: number; templateKey: string; templateVersion: number; noticeClass: string | null; heldUnits: number | null; settledUnits: number | null; releasedUnits: number | null;
  enqueuedByKind: string; createdAt: string; deliveryState: string; attempts: readonly Readonly<{ attemptNo: number; state: string; reasonCode: string; at: string }>[];
}>;
export type StaffRemedyDecisionRow = Readonly<{
  remedyDecisionId: string; remedyKind: string; status: string; originalPackageId: string; originalFinalVersionId: string; noticePlanId: string; consentId: string | null; creditUnits: number | null;
  orderLineId: string | null; refundMinorUnits: number | null; refundCurrency: string | null; replacementSourceVersionId: string | null; replacementSourceSha256: string | null; policyVersion: string; termsVersion: string; authorizedAt: string;
}>;
type Actor = Readonly<{ actorProfileId: string; storefrontId: string; correlationId: string }>;
type CaseActor = Actor & Readonly<{ caseId: string }>;
type Page<C> = Readonly<{ limit: number; after?: C | undefined }>;
export type RemedyPayload =
  | Readonly<{ remedyKind: "credit_adjustment"; creditUnits: number }>
  | Readonly<{ remedyKind: "monetary_refund"; medusaOrderLineId: string; refundAmountMinorUnits: number; refundCurrency: string }>
  | Readonly<{ remedyKind: "replacement_service"; replacementSourceVersionId: string; replacementSourceSha256: string }>;
export interface SupportStaffPort {
  inbox(input: Actor & Readonly<{ state: SupportCaseStateV1 | null; assigneeProfileId: string | null; page: Page<Readonly<{ createdAt: string; caseId: string }>> }>): Promise<StaffOk<{ items: readonly StaffInboxRow[]; next: Readonly<{ createdAt: string; caseId: string }> | null }> | StaffFailure>;
  readCase(input: CaseActor & Readonly<{ includeEvidence: boolean }>): Promise<StaffOk<{ detail: Readonly<{ case: StaffCaseRow; events: readonly StaffEventRow[]; evidence: readonly StaffEvidenceRow[] | null }> }> | StaffFailure>;
  assign(input: CaseActor & Readonly<{ assigneeProfileId: string; expectedRevision: number; commandKey: string }>): Promise<CaseCommandOutcome>;
  transition(input: CaseActor & Readonly<{ toState: SupportCaseStateV1; expectedRevision: number; reasonCode: string; commandKey: string }>): Promise<CaseCommandOutcome>;
  addNote(input: CaseActor & Readonly<{ kind: "staff_note"; body: string; commandKey: string }>, limits: Readonly<{ messageMaxChars?: number | undefined; attachmentMax?: number | undefined }>): Promise<CaseCommandOutcome>;
  notices(input: CaseActor): Promise<StaffOk<{ items: readonly StaffNoticeRow[] }> | StaffFailure>;
  readRemedy(input: CaseActor): Promise<StaffOk<{ remedy: Readonly<{ caseId: string; caseState: string; caseRevision: number; termsInForce: boolean; decision: StaffRemedyDecisionRow | null; dryRuns: readonly Readonly<{ dryRunId: string; intendedEffect: string; recordedAt: string }>[] }> }> | StaffFailure>;
  authorizeRemedy(input: CaseActor & Readonly<{
    remedyDecisionId: string; idempotencyScope: string; idempotencyKey: string; expectedRevision: number; originalPackageId: string; originalFinalVersionId: string; customerNoticePlanId: string;
    customerConsentId: string | null; remedy: RemedyPayload; stepUpAt: string | null;
  }>): Promise<StaffOk<{ caseId: string; remedyDecisionId: string; remedyKind: string; status: string; replayed: boolean }> | StaffFailure>;
  dryRunRemedy(input: CaseActor & Readonly<{ remedyDecisionId: string; commandKey: string; stepUpAt: string | null }>): Promise<StaffOk<{ caseId: string; remedyDecisionId: string; dryRunId: string; intendedEffect: string; replayed: boolean }> | StaffFailure>;
  readReconciliation(input: CaseActor): Promise<StaffOk<{ view: Readonly<{
    caseId: string; state: string; revision: number; operationId: string; ownerProfileId: string;
    proposals: readonly Readonly<{ proposalId: string; subjectKind: string; subjectId: string; outcome: string; evidenceKind: string; evidenceRef: string; createdAt: string }>[];
    decision: Readonly<{ decisionId: string; proposalId: string; outcome: string; subjectKind: string; subjectId: string; evidenceKind: string; evidenceRef: string; createdAt: string }> | null;
    escalation: Readonly<{ escalationId: string; reasonCode: string; createdAt: string }> | null;
  }> }> | StaffFailure>;
  proposeReconciliation(input: CaseActor & Readonly<{ subjectKind: "reservation" | "promo_claim"; subjectId: string; outcome: ReconciliationOutcomeV1; operationId: string; expectedRevision: number; commandKey: string; stepUpAt: string | null }>): Promise<StaffOk<{ caseId: string; proposalId: string; outcome: string; replayed: boolean }> | StaffFailure>;
  approveReconciliation(input: CaseActor & Readonly<{ proposalId: string; operationId: string; expectedRevision: number; commandKey: string; stepUpAt: string | null }>): Promise<StaffOk<{ caseId: string; state: string; revision: number; decisionId: string; outcome: string; replayed: boolean }> | StaffFailure>;
  escalateReconciliation(input: CaseActor & Readonly<{ reasonCode: string; expectedRevision: number; commandKey: string }>): Promise<StaffOk<{ caseId: string; escalationId: string; replayed: boolean }> | StaffFailure>;
  /** SA10d: held reservations of this storefront's open hold cases, older than the caller's cut-off. Absent unless the ledger finder (its own database role) is wired. */
  overview?(input: Actor & Readonly<{ olderThan: string }>): Promise<StaffOk<{ overview: Readonly<{ held: readonly Readonly<{ reservationId: string; operationId: string }>[]; truncated: boolean }> }> | StaffFailure>;
  /** SA10d: vendor-cost lines of the case's operation; the database allows only `billing:view_vendor_cost` first. Absent unless the cost reader (its own database role) is wired. */
  vendorCost?(input: CaseActor): Promise<StaffOk<{ lines: readonly Readonly<{ evidenceKind: string; evidenceRef: string; amountUsdMicros: number | null; recordedAt: string }>[] }> | StaffFailure>;
  decideQuarantine(input: CaseActor & Readonly<{ outcome: QuarantineReleaseOutcomeV1; reasonCode: string; expectedRevision: number; commandKey: string; stepUpAt: string | null }>): Promise<StaffOk<{ caseId: string; state: string; revision: number; decisionId: string; outcome: string; replayed: boolean }> | StaffFailure>;
}
/** The step-up marker of the verified session (ISO time of the last fresh authentication), or null. No source exists in M1b yet, so the runtime passes none and every step-up permission is denied by the database. */
export interface SupportStepUpPort { current(sessionSecret: string): Promise<string | null> }

export type SupportRateOperation = "CASE_OPEN" | "CASE_READ" | "STAFF_READ" | "STAFF_WRITE";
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
export type SupportHttpDeps = Readonly<{ sessions: SupportSessionPort; cases: SupportCasesPort | null; limiter: SupportLimiterPort | null; staff?: SupportStaffPort | null; stepUp?: SupportStepUpPort | null }>;

const baseHeaders = () => new Headers({ "cache-control": "private, no-store, max-age=0", pragma: "no-cache", vary: "Cookie", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" });
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: baseHeaders() });
const errorBody = (code: SupportHttpErrorCode, correlationId: string, detail: SupportHttpError["detail"] = {}) => {
  const [, message, retryable] = statuses[code];
  return { error: { code: `SUPPORT_${code}`, message, retryable, correlationId, ...(detail.reason === undefined ? {} : { reason: detail.reason }), ...(detail.currentRevision === undefined ? {} : { currentRevision: detail.currentRevision }) } };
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

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
/** A `Z` instant whose calendar fields exist (month 1-12, a day of that month, hour 0-23, minute and second 0-59). No clock is read. */
function realInstant(raw: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(raw);
  if (m === null) return false;
  const [year, month, day, hour, minute, second] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0), days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return year >= 1970 && month >= 1 && month <= 12 && days !== undefined && day >= 1 && day <= days && hour <= 23 && minute <= 59 && second <= 59;
}
const STEP_UP_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;
const REASON = /^[a-z][a-z0-9_]{0,63}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const INT4_MAX = 2_147_483_647;
/** Fixed library codes a staff caller may see as the reason a command was refused. Anything else is a plain 503. */
const STAFF_REFUSALS: ReadonlySet<string> = new Set([
  "ILLEGAL_TRANSITION", "NOT_REMEDY_PENDING", "NOT_REMEDIABLE_CASE", "PACKAGE_MISMATCH", "REMEDY_EXISTS", "TERMS_NOT_APPROVED", "KIND_NOT_ALLOWED", "CONSENT_REQUIRED", "NO_REMEDY",
  "NOT_QUARANTINE_CASE", "NOT_QUARANTINED", "CONFIRMED_THREAT", "ALREADY_DECIDED", "RELEASE_NOT_PERMITTED", "TEMPLATE_MISMATCH",
  "INVALID_ASSIGNEE", "ALREADY_ASSIGNED", "USE_ASSIGN", "USE_RECONCILIATION",
  "NOT_RECONCILIATION_CASE", "NOT_RECONCILING", "OPERATION_MISMATCH", "EVIDENCE_REQUIRED", "EVIDENCE_CHANGED", "EVIDENCE_INVALID", "SAME_APPROVER", "PROPOSER_NOT_ACTIVE",
  "LEDGER_IDEMPOTENCY_CONFLICT", "INVALID_TRANSITION", "DUPLICATE_CAUSE", "ALREADY_ESCALATED",
]);

type Field =
  | Readonly<{ kind: "string"; rule: Rule; optional?: boolean; nullable?: boolean }>
  | Readonly<{ kind: "int"; max: number }>;
/** A strict typed body: exactly the listed keys, no extras, no prototype tricks; a string must pass its rule, an int must be a safe integer in 1..max. Optional keys may be absent; nullable ones may be null. */
function typedBody(value: unknown, spec: Readonly<Record<string, Field>>): Record<string, string | number | null> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new SupportHttpError("INVALID_REQUEST");
  const record = value as Record<string, unknown>, out: Record<string, string | number | null> = Object.create(null);
  for (const key of Object.keys(record)) if (!Object.hasOwn(spec, key)) throw new SupportHttpError("INVALID_REQUEST");
  for (const [key, field] of Object.entries(spec)) {
    if (!Object.hasOwn(record, key)) { if (field.kind === "string" && (field.optional || field.nullable)) { out[key] = null; continue; } throw new SupportHttpError("INVALID_REQUEST"); }
    const item = record[key];
    if (field.kind === "int") {
      if (typeof item !== "number" || !Number.isSafeInteger(item) || item < 1 || item > field.max) throw new SupportHttpError("INVALID_REQUEST");
      out[key] = item;
    } else if (item === null && field.nullable) out[key] = null;
    else if (typeof item === "string" && field.rule(item)) out[key] = item;
    else throw new SupportHttpError("INVALID_REQUEST");
  }
  return out;
}
const uuidRule: Rule = value => UUID.test(value);
const sRule = (pattern: RegExp): Field => ({ kind: "string", rule: matches(pattern) });
const revision: Field = { kind: "int", max: INT4_MAX };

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


/** Staff allow-lists, rebuilt field by field. A reference to private storage, a command key, a grant or audit id and any provider field never pass. */
const staffCase = (c: StaffCaseRow) => ({
  caseId: c.caseId, ownerProfileId: c.ownerProfileId, storefrontId: c.storefrontId, kind: c.kind, state: c.state, revision: c.revision, subjectRef: c.subjectRef, projectId: c.projectId, packageId: c.packageId,
  sourceKind: c.sourceKind, sourceRef: c.sourceRef, previousCaseId: c.previousCaseId, assigneeProfileId: c.assigneeProfileId, createdAt: c.createdAt, updatedAt: c.updatedAt,
});
const staffInboxItem = (c: StaffInboxRow) => ({ caseId: c.caseId, kind: c.kind, state: c.state, revision: c.revision, assigneeProfileId: c.assigneeProfileId, createdAt: c.createdAt, updatedAt: c.updatedAt });
const staffEvent = (e: StaffEventRow) => ({ seq: e.seq, eventKind: e.eventKind, fromState: e.fromState, toState: e.toState, actorKind: e.actorKind, actorRef: e.actorKind === "staff" ? null : e.actorRef, reasonCode: e.reasonCode, at: e.at });
const staffEvidence = (e: StaffEvidenceRow) => ({ evidenceId: e.evidenceId, eventSeq: e.eventSeq, kind: e.kind, visibility: e.visibility, body: e.body, sha256: e.sha256, addedByKind: e.addedByKind, addedByRef: e.addedByKind === "staff" ? null : e.addedByRef, at: e.at });
const staffNotice = (n: StaffNoticeRow) => ({
  noticeId: n.noticeId, eventSeq: n.eventSeq, templateKey: n.templateKey, templateVersion: n.templateVersion, noticeClass: n.noticeClass, heldUnits: n.heldUnits, settledUnits: n.settledUnits, releasedUnits: n.releasedUnits,
  enqueuedByKind: n.enqueuedByKind, createdAt: n.createdAt, deliveryState: n.deliveryState, attempts: n.attempts.map(a => ({ attemptNo: a.attemptNo, state: a.state, reasonCode: a.reasonCode, at: a.at })),
});
const staffDecision = (d: StaffRemedyDecisionRow) => ({
  remedyDecisionId: d.remedyDecisionId, remedyKind: d.remedyKind, status: d.status, originalPackageId: d.originalPackageId, originalFinalVersionId: d.originalFinalVersionId, noticePlanId: d.noticePlanId, consentId: d.consentId,
  creditUnits: d.creditUnits, orderLineId: d.orderLineId, refundMinorUnits: d.refundMinorUnits, refundCurrency: d.refundCurrency, replacementSourceVersionId: d.replacementSourceVersionId,
  replacementSourceSha256: d.replacementSourceSha256, policyVersion: d.policyVersion, termsVersion: d.termsVersion, authorizedAt: d.authorizedAt,
});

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
  async function identity(request: Request, mutating: boolean): Promise<{ userId: string; session: string }> {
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
    return { userId, session };
  }
  const owner = async (request: Request, mutating: boolean): Promise<string> => (await identity(request, mutating)).userId;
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
  function wrapped(handler: (request: Request, params: Record<string, string>, correlationId: string) => Promise<Response>) {
    return async (request: Request, params: Record<string, string> = {}): Promise<Response> => {
      const correlationId = randomUUID();
      try { return await handler(request, params, correlationId); }
      catch (error) {
        const failure = fromFailure(error);
        // Operability without leakage: a fixed code and the correlation id only (the same id is in the database audit row), never the error object.
        if (failure.code === "UNAVAILABLE") console.error(JSON.stringify({ event: "support_route_unavailable", correlationId }));
        return json(errorBody(failure.code, correlationId, failure.detail), statuses[failure.code][0]);
      }
    };
  }

  // ---- staff (SA10b) -----------------------------------------------------------------------------------------------------------------------------------------
  /** The actor is ONLY the verified session profile. Authority is the database's: a caller with no grant gets DENIED (403) from the first staff function, audited there. */
  async function staffActor(request: Request, mutating: boolean, rate: "STAFF_READ" | "STAFF_WRITE", correlationId: string) {
    // A staff read writes an audit row, and the session cookie is SameSite=Lax, so a hostile page could force one by navigation. Refuse a cross-site or prefetch read before the session is read.
    if (!mutating && cfg.gateOpen) {
      const site = request.headers.get("sec-fetch-site"), purpose = `${request.headers.get("sec-purpose") ?? ""} ${request.headers.get("purpose") ?? ""}`;
      if ((site !== null && site !== "same-origin" && site !== "none") || /prefetch|prerender/i.test(purpose)) throw new SupportHttpError("FORBIDDEN");
    }
    const { userId, session } = await identity(request, mutating);
    const port = configured(deps!.staff);
    await admit(rate, userId);
    return { port, session, base: { actorProfileId: userId, storefrontId: cfg.storefrontId, correlationId } as const };
  }
  async function stepUpAt(session: string): Promise<string | null> {
    const port = deps!.stepUp;
    if (!port) return null;
    let value: string | null;
    try { value = await port.current(session); } catch { throw new SupportHttpError("UNAVAILABLE"); }
    return value !== null && STEP_UP_AT.test(value) && !Number.isNaN(Date.parse(value)) ? value : null;
  }
  const staffQuery = (request: Request, allowed: readonly string[]) => {
    const params = new URL(request.url).searchParams;
    for (const key of params.keys()) if (!allowed.includes(key) || params.getAll(key).length !== 1) throw new SupportHttpError("INVALID_REQUEST");
    return params;
  };
  /** A staff command result: every refusal is a fixed code. Staff may see which rule refused (a fixed library code), never a message from the database. */
  function staffFail(code: string, currentRevision?: number): SupportHttpError {
    switch (code) {
      case "DENIED": return new SupportHttpError("FORBIDDEN");
      case "NOT_FOUND": case "REMEDY_NOT_FOUND": case "ASSET_NOT_FOUND": case "PROPOSAL_NOT_FOUND": case "SUBJECT_NOT_FOUND": return new SupportHttpError("NOT_FOUND");
      case "INVALID_REQUEST": return new SupportHttpError("INVALID_REQUEST");
      case "IDEMPOTENCY_CONFLICT": return new SupportHttpError("IDEMPOTENCY_CONFLICT");
      case "CASE_CLOSED": return new SupportHttpError("CASE_CLOSED");
      case "LIMITS_UNSET": return new SupportHttpError("NOT_CONFIGURED");
      case "LIMIT_EXCEEDED": return new SupportHttpError("LIMIT_EXCEEDED");
      case "STALE_REVISION": return new SupportHttpError("CONFLICT", currentRevision === undefined ? {} : { currentRevision });
      default: return STAFF_REFUSALS.has(code) ? new SupportHttpError("REFUSED", { reason: code }) : new SupportHttpError("UNAVAILABLE");
    }
  }
  function staffOk<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
    if (!result.ok) { const failure = result as unknown as StaffFailure; throw staffFail(failure.code, failure.currentRevision); }
    return result as Extract<T, { ok: true }>;
  }
  const command = (result: Extract<CaseCommandOutcome, { ok: true }>) => ({ caseId: result.caseId, state: result.state, revision: result.revision, replayed: result.replayed });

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
    /**
     * GET /api/v1/support/cases/:caseId/hold (SA10d): the owner's own picture of a reconciliation hold: a two-value status and the held, settled and released credit units of THEIR reservations
     * for the case's operation. A foreign, absent or non-hold case is the same NOT_FOUND. The amounts come from a ledger read over its own narrow database role; no staff, evidence, cost or other customer's field exists in the answer.
     */
    readHold: wrapped(async (request, params) => {
      const ownerProfileId = await owner(request, false);
      const cases = configured(deps!.cases), caseId = pathId(params, "caseId"), holdView = configured(cases.holdView);
      await admit("CASE_READ", ownerProfileId);
      const read = await holdView.call(cases, ownerProfileId, caseId);
      if (!read.ok) throw fromCode(read.code);
      const v = read.view;
      if (v.caseId !== caseId || (v.status !== "open" && v.status !== "resolved")) throw new SupportHttpError("UNAVAILABLE");
      return json({ hold: { caseId: v.caseId, status: v.status, heldUnits: v.heldUnits, settledUnits: v.settledUnits, releasedUnits: v.releasedUnits } });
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

    // ---- staff routes (SA10b): /api/v1/support/staff/** -------------------------------------------------------------------------------------------------------
    /** GET /staff/cases?limit&after&state&assignee: the deploy's brand queue. The database checks `case:read` for this storefront on every call. */
    staffInbox: wrapped(async (request, _params, correlationId) => {
      const { port, base } = await staffActor(request, false, "STAFF_READ", correlationId);
      const page = pageQuery(request, ["limit", "after", "state", "assignee"]);
      const stateRaw = page.params.get("state"), assigneeRaw = page.params.get("assignee");
      const state = stateRaw === null ? null : SupportCaseStateV1Schema.safeParse(stateRaw);
      if (state !== null && !state.success) throw new SupportHttpError("INVALID_REQUEST");
      if (assigneeRaw !== null && !UUID.test(assigneeRaw)) throw new SupportHttpError("INVALID_REQUEST");
      const after = page.after === null ? undefined : (() => { const c = decodeCursor(page.after); return { createdAt: c.first, caseId: c.id }; })();
      const result = staffOk(await port.inbox({ ...base, state: state === null ? null : state.data, assigneeProfileId: assigneeRaw, page: { limit: page.limit, after } }));
      return json({ cases: result.items.map(staffInboxItem), next: result.next === null ? null : encodeCursor(result.next.createdAt, result.next.caseId) });
    }),
    /** GET /staff/cases/:caseId?evidence=true: the case and its events; evidence rows only with `evidence=true` (the database then needs `case:read_evidence` and audits it as its own read). */
    staffReadCase: wrapped(async (request, params, correlationId) => {
      const { port, base } = await staffActor(request, false, "STAFF_READ", correlationId);
      const caseId = pathId(params, "caseId"), query = staffQuery(request, ["evidence"]), flag = query.get("evidence");
      if (flag !== null && flag !== "true" && flag !== "false") throw new SupportHttpError("INVALID_REQUEST");
      const result = staffOk(await port.readCase({ ...base, caseId, includeEvidence: flag === "true" }));
      if (result.detail.case.caseId !== caseId) throw new SupportHttpError("UNAVAILABLE");
      return json({ case: staffCase(result.detail.case), events: result.detail.events.map(staffEvent), evidence: result.detail.evidence === null ? null : result.detail.evidence.map(staffEvidence) });
    }),
    /** POST /staff/cases/:caseId/assign `{ assigneeProfileId, expectedRevision }` + Idempotency-Key. The database needs `case:assign` and a current `case:read` grant for the assignee. */
    staffAssign: wrapped(async (request, params, correlationId) => {
      const { port, base } = await staffActor(request, true, "STAFF_WRITE", correlationId);
      const caseId = pathId(params, "caseId"), commandKey = idempotencyKey(request);
      const input = typedBody(await body(request), { assigneeProfileId: { kind: "string", rule: uuidRule }, expectedRevision: revision });
      const result = staffOk(await port.assign({ ...base, caseId, assigneeProfileId: input.assigneeProfileId as string, expectedRevision: input.expectedRevision as number, commandKey }));
      return json({ case: command(result) }, result.replayed ? 200 : 201);
    }),
    /** POST /staff/cases/:caseId/transition `{ toState, reasonCode, expectedRevision }` + Idempotency-Key. Routing, decide and close are the database's graph and grants (`assigned` only through assign). */
    staffTransition: wrapped(async (request, params, correlationId) => {
      const { port, base } = await staffActor(request, true, "STAFF_WRITE", correlationId);
      const caseId = pathId(params, "caseId"), commandKey = idempotencyKey(request);
      const input = typedBody(await body(request), { toState: { kind: "string", rule: value => SupportCaseStateV1Schema.safeParse(value).success }, reasonCode: sRule(REASON), expectedRevision: revision });
      const result = staffOk(await port.transition({ ...base, caseId, toState: input.toState as SupportCaseStateV1, reasonCode: input.reasonCode as string, expectedRevision: input.expectedRevision as number, commandKey }));
      return json({ case: command(result) }, result.replayed ? 200 : 201);
    }),
    /** POST /staff/cases/:caseId/notes `{ kind: "staff_note", body }` + Idempotency-Key. Internal only; the length limit is the founder's (unset refuses). References to private storage are not accepted here. */
    staffAddNote: wrapped(async (request, params, correlationId) => {
      const { port, base } = await staffActor(request, true, "STAFF_WRITE", correlationId);
      const caseId = pathId(params, "caseId"), commandKey = idempotencyKey(request);
      const input = typedBody(await body(request), { kind: { kind: "string", rule: value => value === "staff_note" }, body: { kind: "string", rule: value => value.length >= 1 } });
      const result = staffOk(await port.addNote({ ...base, caseId, kind: "staff_note", body: input.body as string, commandKey }, cfg.evidenceLimits));
      return json({ case: command(result) }, result.replayed ? 200 : 201);
    }),
    /** GET /staff/cases/:caseId/notices: delivery metadata of the case's notices. No recipient and no rendered text. */
    staffNotices: wrapped(async (request, params, correlationId) => {
      const { port, base } = await staffActor(request, false, "STAFF_READ", correlationId);
      const caseId = pathId(params, "caseId");
      staffQuery(request, []);
      const result = staffOk(await port.notices({ ...base, caseId }));
      return json({ notices: result.items.map(staffNotice) });
    }),
    /** GET /staff/cases/:caseId/remedy: the recorded remedy decision and its dry runs (needs `case:read_evidence`; audited). */
    staffReadRemedy: wrapped(async (request, params, correlationId) => {
      const { port, base } = await staffActor(request, false, "STAFF_READ", correlationId);
      const caseId = pathId(params, "caseId");
      staffQuery(request, []);
      const result = staffOk(await port.readRemedy({ ...base, caseId }));
      const r = result.remedy;
      return json({ remedy: { caseId: r.caseId, caseState: r.caseState, caseRevision: r.caseRevision, termsInForce: r.termsInForce, decision: r.decision === null ? null : staffDecision(r.decision),
        dryRuns: r.dryRuns.map(d => ({ dryRunId: d.dryRunId, intendedEffect: d.intendedEffect, recordedAt: d.recordedAt })) } });
    }),
    /**
     * POST /staff/cases/:caseId/remedy: authorize ONE remedy decision. The body names the kind and exactly that kind's fields; the caller supplies `remedyDecisionId` (a replay with the same
     * Idempotency-Key must carry the same id). Step-up comes from the session (none exists yet, so the database denies until M1b supplies one). Terms and policy versions are unset today:
     * the database answers TERMS_NOT_APPROVED. Nothing here executes a remedy.
     */
    staffAuthorizeRemedy: wrapped(async (request, params, correlationId) => {
      const { port, session, base } = await staffActor(request, true, "STAFF_WRITE", correlationId);
      const caseId = pathId(params, "caseId"), key = idempotencyKey(request);
      const raw = await body(request);
      const kind = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>).remedyKind : undefined;
      const common: Record<string, Field> = {
        remedyKind: sRule(/^(credit_adjustment|monetary_refund|replacement_service)$/), remedyDecisionId: { kind: "string", rule: uuidRule }, expectedRevision: revision,
        originalPackageId: sRule(REF), originalFinalVersionId: sRule(REF), customerNoticePlanId: sRule(REF), customerConsentId: { kind: "string", rule: matches(REF), nullable: true },
      };
      const kindFields: Record<string, Field> = kind === "credit_adjustment" ? { creditUnits: { kind: "int", max: INT4_MAX } }
        : kind === "monetary_refund" ? { medusaOrderLineId: sRule(REF), refundAmountMinorUnits: { kind: "int", max: Number.MAX_SAFE_INTEGER }, refundCurrency: sRule(/^[A-Z]{3}$/) }
        : kind === "replacement_service" ? { replacementSourceVersionId: sRule(REF), replacementSourceSha256: sRule(SHA256) } : {};
      const input = typedBody(raw, { ...common, ...kindFields });
      const remedy: RemedyPayload = kind === "credit_adjustment" ? { remedyKind: "credit_adjustment", creditUnits: input.creditUnits as number }
        : kind === "monetary_refund" ? { remedyKind: "monetary_refund", medusaOrderLineId: input.medusaOrderLineId as string, refundAmountMinorUnits: input.refundAmountMinorUnits as number, refundCurrency: input.refundCurrency as string }
        : { remedyKind: "replacement_service", replacementSourceVersionId: input.replacementSourceVersionId as string, replacementSourceSha256: input.replacementSourceSha256 as string };
      const result = staffOk(await port.authorizeRemedy({
        ...base, caseId, remedyDecisionId: input.remedyDecisionId as string, idempotencyScope: `support-staff:remedy:${caseId}`, idempotencyKey: key, expectedRevision: input.expectedRevision as number,
        originalPackageId: input.originalPackageId as string, originalFinalVersionId: input.originalFinalVersionId as string, customerNoticePlanId: input.customerNoticePlanId as string,
        customerConsentId: input.customerConsentId as string | null, remedy, stepUpAt: await stepUpAt(session),
      }));
      return json({ remedy: { caseId: result.caseId, remedyDecisionId: result.remedyDecisionId, remedyKind: result.remedyKind, status: result.status, replayed: result.replayed } }, result.replayed ? 200 : 201);
    }),
    /** POST /staff/cases/:caseId/remedy/dry-run `{ remedyDecisionId }` + Idempotency-Key: records the effect a live executor WOULD have. Changes no ledger, entitlement, package or Medusa state. */
    staffDryRunRemedy: wrapped(async (request, params, correlationId) => {
      const { port, session, base } = await staffActor(request, true, "STAFF_WRITE", correlationId);
      const caseId = pathId(params, "caseId"), commandKey = idempotencyKey(request);
      const input = typedBody(await body(request), { remedyDecisionId: { kind: "string", rule: uuidRule } });
      const result = staffOk(await port.dryRunRemedy({ ...base, caseId, remedyDecisionId: input.remedyDecisionId as string, commandKey, stepUpAt: await stepUpAt(session) }));
      return json({ dryRun: { caseId: result.caseId, remedyDecisionId: result.remedyDecisionId, dryRunId: result.dryRunId, intendedEffect: result.intendedEffect, replayed: result.replayed } }, result.replayed ? 200 : 201);
    }),
    /** POST /staff/cases/:caseId/quarantine-decision `{ outcome, reasonCode, expectedRevision }` + Idempotency-Key: one human decision per quarantine case (step-up required). */
    staffDecideQuarantine: wrapped(async (request, params, correlationId) => {
      const { port, session, base } = await staffActor(request, true, "STAFF_WRITE", correlationId);
      const caseId = pathId(params, "caseId"), commandKey = idempotencyKey(request);
      const input = typedBody(await body(request), { outcome: { kind: "string", rule: value => QuarantineReleaseOutcomeV1Schema.safeParse(value).success }, reasonCode: sRule(REASON), expectedRevision: revision });
      const result = staffOk(await port.decideQuarantine({ ...base, caseId, outcome: input.outcome as QuarantineReleaseOutcomeV1, reasonCode: input.reasonCode as string, expectedRevision: input.expectedRevision as number, commandKey, stepUpAt: await stepUpAt(session) }));
      return json({ decision: { caseId: result.caseId, state: result.state, revision: result.revision, decisionId: result.decisionId, outcome: result.outcome, replayed: result.replayed } }, result.replayed ? 200 : 201);
    }),

    /** GET /staff/cases/:caseId/reconciliation: proposals, the decision and any escalation of a hold case (needs `case:read_evidence`; audited). Grant ids are never shown. */
    staffReadReconciliation: wrapped(async (request, params, correlationId) => {
      const { port, base } = await staffActor(request, false, "STAFF_READ", correlationId);
      const caseId = pathId(params, "caseId");
      staffQuery(request, []);
      const result = staffOk(await port.readReconciliation({ ...base, caseId }));
      const v = result.view;
      if (v.caseId !== caseId) throw new SupportHttpError("UNAVAILABLE");
      return json({ reconciliation: {
        caseId: v.caseId, state: v.state, revision: v.revision, operationId: v.operationId, ownerProfileId: v.ownerProfileId,
        proposals: v.proposals.map(p => ({ proposalId: p.proposalId, subjectKind: p.subjectKind, subjectId: p.subjectId, outcome: p.outcome, evidenceKind: p.evidenceKind, evidenceRef: p.evidenceRef, createdAt: p.createdAt })),
        decision: v.decision === null ? null : { decisionId: v.decision.decisionId, proposalId: v.decision.proposalId, outcome: v.decision.outcome, subjectKind: v.decision.subjectKind, subjectId: v.decision.subjectId, evidenceKind: v.decision.evidenceKind, evidenceRef: v.decision.evidenceRef, createdAt: v.decision.createdAt },
        escalation: v.escalation === null ? null : { escalationId: v.escalation.escalationId, reasonCode: v.escalation.reasonCode, createdAt: v.escalation.createdAt },
      } });
    }),
    /**
     * POST /staff/cases/:caseId/reconciliation/propose `{ subjectKind, subjectId, outcome, operationId, expectedRevision }`: staff A proposes how to resolve the hold. Moves nothing. The outcome is only one of the two
     * authoritative ones; the evidence is read by the library from the provider-outcome port, never from this request. No such port is wired yet (it needs a ledger composition the founder has not decided), so
     * the database answers EVIDENCE_REQUIRED and the hold stays; step-up is also absent, which the database denies first.
     */
    staffProposeReconciliation: wrapped(async (request, params, correlationId) => {
      const { port, session, base } = await staffActor(request, true, "STAFF_WRITE", correlationId);
      const caseId = pathId(params, "caseId"), commandKey = idempotencyKey(request);
      const input = typedBody(await body(request), {
        subjectKind: sRule(/^(reservation|promo_claim)$/), subjectId: { kind: "string", rule: uuidRule }, outcome: { kind: "string", rule: value => ReconciliationOutcomeV1Schema.safeParse(value).success },
        operationId: sRule(/^[A-Za-z0-9._:-]{1,128}$/), expectedRevision: revision,
      });
      const result = staffOk(await port.proposeReconciliation({ ...base, caseId, subjectKind: input.subjectKind as "reservation" | "promo_claim", subjectId: input.subjectId as string, outcome: input.outcome as ReconciliationOutcomeV1,
        operationId: input.operationId as string, expectedRevision: input.expectedRevision as number, commandKey, stepUpAt: await stepUpAt(session) }));
      return json({ proposal: { caseId: result.caseId, proposalId: result.proposalId, outcome: result.outcome, replayed: result.replayed } }, result.replayed ? 200 : 201);
    }),
    /** POST /staff/cases/:caseId/reconciliation/approve `{ proposalId, operationId, expectedRevision }`: staff B approves a proposal made by someone else. B names only the proposal; the outcome and amounts come from the proposal and the ledger. */
    staffApproveReconciliation: wrapped(async (request, params, correlationId) => {
      const { port, session, base } = await staffActor(request, true, "STAFF_WRITE", correlationId);
      const caseId = pathId(params, "caseId"), commandKey = idempotencyKey(request);
      const input = typedBody(await body(request), { proposalId: { kind: "string", rule: uuidRule }, operationId: sRule(/^[A-Za-z0-9._:-]{1,128}$/), expectedRevision: revision });
      const result = staffOk(await port.approveReconciliation({ ...base, caseId, proposalId: input.proposalId as string, operationId: input.operationId as string, expectedRevision: input.expectedRevision as number, commandKey, stepUpAt: await stepUpAt(session) }));
      return json({ decision: { caseId: result.caseId, state: result.state, revision: result.revision, decisionId: result.decisionId, outcome: result.outcome, replayed: result.replayed } }, result.replayed ? 200 : 201);
    }),
    /** POST /staff/cases/:caseId/reconciliation/escalate `{ reasonCode, expectedRevision }`: records that a human must look. Changes no state and moves nothing; the hold stays held. */
    staffEscalateReconciliation: wrapped(async (request, params, correlationId) => {
      const { port, base } = await staffActor(request, true, "STAFF_WRITE", correlationId);
      const caseId = pathId(params, "caseId"), commandKey = idempotencyKey(request);
      const input = typedBody(await body(request), { reasonCode: sRule(REASON), expectedRevision: revision });
      const result = staffOk(await port.escalateReconciliation({ ...base, caseId, reasonCode: input.reasonCode as string, expectedRevision: input.expectedRevision as number, commandKey }));
      return json({ escalation: { caseId: result.caseId, escalationId: result.escalationId, replayed: result.replayed } }, result.replayed ? 200 : 201);
    }),
    /**
     * GET /staff/reconciliation/overview?olderThan=<instant> (SA10d): held reservations whose operation has an open hold case in this storefront, never the staff member's own. The cut-off is REQUIRED (no
     * default is invented); the database checks `case:read_evidence` first and audits the read, then the ledger finder runs over its own read role. Only reservation and operation ids are returned.
     */
    staffReconciliationOverview: wrapped(async (request, _params, correlationId) => {
      const { port, base } = await staffActor(request, false, "STAFF_READ", correlationId);
      const overview = configured(port.overview), raw = staffQuery(request, ["olderThan"]).get("olderThan");
      if (raw === null || !ISO_INSTANT.test(raw)) throw new SupportHttpError("INVALID_REQUEST");
      // The calendar must be real (no 02-31 or T24:00 that a lenient parser would roll over); the instant travels as the validated string and the runtime builds the date.
      if (!realInstant(raw)) throw new SupportHttpError("INVALID_REQUEST");
      const olderThan = raw;
      const result = staffOk(await overview.call(port, { ...base, olderThan }));
      return json({ overview: { held: result.overview.held.map(h => ({ reservationId: h.reservationId, operationId: h.operationId })), truncated: result.overview.truncated } });
    }),
    /** GET /staff/cases/:caseId/vendor-cost (SA10d): vendor cost lines for the case's operation, finance permission only (`billing:view_vendor_cost`; never support). Information for a human: never an input to a resolution. */
    staffReadVendorCost: wrapped(async (request, params, correlationId) => {
      const { port, base } = await staffActor(request, false, "STAFF_READ", correlationId);
      const caseId = pathId(params, "caseId"), vendorCost = configured(port.vendorCost);
      staffQuery(request, []);
      const result = staffOk(await vendorCost.call(port, { ...base, caseId }));
      return json({ vendorCost: { caseId, lines: result.lines.map(l => ({ evidenceKind: l.evidenceKind, evidenceRef: l.evidenceRef, amountUsdMicros: l.amountUsdMicros, recordedAt: l.recordedAt })) } });
    }),
  });
}
export type SupportHttpHandlers = ReturnType<typeof supportHttpHandlers>;
