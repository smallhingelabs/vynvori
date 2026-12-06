import "server-only";
import type { Pool } from "pg";
import { z } from "zod";
import { SupportCaseViewV1Schema, type SupportCaseViewV1 } from "@vynvori/contracts";
import {
  SUPPORT_PUBLIC_KIND, SUPPORT_PUBLIC_STATE, SupportCaseKindV1Schema, SupportCaseStateV1Schema, SupportSourceKindV1Schema, SupportStorefrontIdV1Schema,
  type SupportCaseKindV1, type SupportCaseStateV1,
} from "@vynvori/contracts/support-internal";

/**
 * M8a SA3 support cases (ADR-0027). Library only: nothing under apps/ imports it yet (a static test enforces that); SA10 adds the gated routes.
 *
 * Every function talks to the Neon/Drizzle journal `vynvori_support` through exactly one definer-rights function and never to Medusa, the
 * ledger or the composition store. A case NEVER moves money, a slot, a package or a hold: nothing here takes an amount. Staff commands carry
 * NO owner argument: the database reads the case owner from the case row inside the same statement, so a staff member cannot act on their
 * own case and a caller cannot pass a null owner to skip that check (this closes the SA2 residual for cases).
 *
 * `db` must be a Pool (autocommit): staff commands write their audit row inside the same statement, and the audit must survive a refused
 * command. A database failure of any kind returns `UNAVAILABLE`; nothing here retries and the raw driver error is dropped on purpose.
 * Identifiers come from the verified session or the server (never an email, never a browser role): `ownerProfileId` and `actorProfileId`
 * are verified `issuer + subject` profile ids and `storefrontId` is the deploy's brand id read server-side.
 */

const ProfileIdSchema = z.guid().refine(value => value === value.toLowerCase(), "uuid must be lowercase");
const RefSchema = z.string().regex(/^[A-Za-z0-9._:/-]{1,128}$/);
const KeySchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
/** Customer intake keys may not start with `sys:` (that prefix is the database's own ledger of deduplicated system facts). */
const IntakeKeySchema = KeySchema.refine(value => !value.startsWith("sys:"), "reserved prefix");
/** A message that is blank under the database rule (spaces, tabs, line breaks, no-break and zero-width spaces) or holds a NUL byte is refused before any SQL. */
const BodySchema = z.string().min(1).refine(value => !/^[\s\u00a0\u200b-\u200d\u2028\u2029\u2060\ufeff]*$/.test(value) && !value.includes("\u0000"), "blank or NUL");
const ReasonSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const ShaSchema = z.string().regex(/^[0-9a-f]{64}$/);
const ActorSchema = z.string().regex(/^[a-z][A-Za-z0-9._:-]{0,127}$/);
const PositiveIntSchema = z.number().int().min(1).max(2_147_483_647);
/** One below the integer maximum, because the database adds one to look ahead for the next page. A page size has no default and no invented ceiling here; SA10 sets the cap. */
const PageLimitSchema = z.number().int().min(1).max(2_147_483_646);
/** A database "data exception" (class 22: bad value, out of range, NUL) is the caller's malformed input; anything else is an outage. */
const isMalformed = (error: unknown) => /^22/.test(String((error as { code?: unknown }).code ?? ""));

/** Codes a caller may see. A staff denial is always `DENIED` (the precise reason is only in the audit row). */
export const SUPPORT_CASE_CODES = Object.freeze([
  "OK", "NOT_FOUND", "DENIED", "STALE_REVISION", "ILLEGAL_TRANSITION", "USE_ASSIGN", "USE_RECONCILIATION", "CASE_CLOSED", "IDEMPOTENCY_CONFLICT", "LIMITS_UNSET", "LIMIT_EXCEEDED",
  "INVALID_ASSIGNEE", "ALREADY_ASSIGNED", "INVALID_REQUEST", "UNAVAILABLE",
] as const);
export type SupportCaseCode = (typeof SUPPORT_CASE_CODES)[number];

export type CaseCommandResult =
  | { readonly ok: true; readonly caseId: string; readonly state: SupportCaseStateV1; readonly revision: number; readonly replayed: boolean; readonly deduplicated: boolean }
  | { readonly ok: false; readonly code: Exclude<SupportCaseCode, "OK">; readonly currentRevision?: number };

const fail = (code: Exclude<SupportCaseCode, "OK">): CaseCommandResult => Object.freeze({ ok: false as const, code });

const CommandRowSchema = z.union([
  z.object({ ok: z.literal(true), code: z.literal("OK"), caseId: z.guid(), state: SupportCaseStateV1Schema, revision: PositiveIntSchema, replayed: z.boolean(), deduplicated: z.boolean().optional() }).strict(),
  z.object({
    ok: z.literal(false),
    code: z.enum(["NOT_FOUND", "DENIED", "STALE_REVISION", "ILLEGAL_TRANSITION", "USE_ASSIGN", "USE_RECONCILIATION", "CASE_CLOSED", "IDEMPOTENCY_CONFLICT", "LIMITS_UNSET", "LIMIT_EXCEEDED", "INVALID_ASSIGNEE", "ALREADY_ASSIGNED"]),
    currentRevision: PositiveIntSchema.optional(),
  }).strict(),
]);

/** Runs one definer function and maps its JSON to the typed result. Malformed input the database refused (22023) is INVALID_REQUEST; any other failure is UNAVAILABLE. */
async function callCommand(db: Pool, sql: string, values: readonly unknown[]): Promise<CaseCommandResult> {
  try {
    const result = await db.query<{ r: unknown }>(sql, values as unknown[]);
    const parsed = CommandRowSchema.safeParse(result.rows[0]?.r);
    if (!parsed.success) return fail("UNAVAILABLE");
    const row = parsed.data;
    if (!row.ok) return row.currentRevision === undefined ? fail(row.code) : Object.freeze({ ok: false as const, code: row.code, currentRevision: row.currentRevision });
    return Object.freeze({ ok: true as const, caseId: row.caseId, state: row.state, revision: row.revision, replayed: row.replayed, deduplicated: row.deduplicated ?? false });
  } catch (error) {
    return fail(isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE");
  }
}

// ---- customer intake and evidence ---------------------------------------------------------------------------------------------------

const OpenCustomerSchema = z.object({
  ownerProfileId: ProfileIdSchema, storefrontId: SupportStorefrontIdV1Schema, subjectRef: RefSchema, projectId: RefSchema.nullable().default(null), packageId: RefSchema.nullable().default(null), intakeKey: IntakeKeySchema,
}).strict();
export type OpenCustomerCaseInput = z.input<typeof OpenCustomerSchema>;

/**
 * A verified customer reports a quality issue about one operation. `subjectRef` is the customer's UNVERIFIED claim (the ledger is not readable from
 * this journal); staff must check it. Idempotent on `(owner, intakeKey)`; any number of keys for one open `(owner, subject)` converge on one case.
 * No free text exists here: a message needs `addCustomerEvidence` with founder limits.
 */
export async function openCustomerCase(db: Pool, input: OpenCustomerCaseInput): Promise<CaseCommandResult> {
  const parsed = OpenCustomerSchema.safeParse(input);
  if (!parsed.success) return fail("INVALID_REQUEST");
  const v = parsed.data;
  return callCommand(db, "SELECT vynvori_support.support_case_open_customer($1::uuid,$2::text,'quality_issue',$3::text,$4::text,$5::text,$6::text) AS r",
    [v.ownerProfileId, v.storefrontId, v.subjectRef, v.projectId, v.packageId, v.intakeKey]);
}

const OpenSystemSchema = z.object({
  ownerProfileId: ProfileIdSchema, storefrontId: SupportStorefrontIdV1Schema, kind: SupportCaseKindV1Schema, sourceKind: SupportSourceKindV1Schema.exclude(["customer_report"]), sourceRef: RefSchema,
  subjectRef: RefSchema, projectId: RefSchema.nullable().default(null), packageId: RefSchema.nullable().default(null), actor: ActorSchema,
}).strict();
export type OpenSystemCaseInput = z.input<typeof OpenSystemSchema>;

/**
 * A named server component reports an observed fact (unknown hold, persistence failure, revoked route, partial bundle, scan timeout). It ATTESTS
 * the owner and subject and cannot decide the case. `sourceRef` identifies one occurrence of the fact: a replay returns the same case, a new
 * occurrence uses a new ref. The observer that detects the fact belongs to M6b and the ledger; M8a takes the fact as input.
 */
export async function openSystemCase(db: Pool, input: OpenSystemCaseInput): Promise<CaseCommandResult> {
  const parsed = OpenSystemSchema.safeParse(input);
  if (!parsed.success) return fail("INVALID_REQUEST");
  const v = parsed.data;
  return callCommand(db, "SELECT vynvori_support.support_case_open_system($1::uuid,$2::text,$3::text,$4::text,$5::text,$6::text,$7::text,$8::text,$9::text) AS r",
    [v.ownerProfileId, v.storefrontId, v.kind, v.sourceKind, v.sourceRef, v.subjectRef, v.projectId, v.packageId, v.actor]);
}

/**
 * Founder values (plan section 12, row 9). Both are OPTIONAL and have no default: unset refuses with LIMITS_UNSET, so free text and attachments
 * stay closed until the founder supplies a number. The database enforces the supplied number; this library invents none.
 */
export interface SupportEvidenceLimits { readonly messageMaxChars?: number | undefined; readonly attachmentMax?: number | undefined }
/** Founder value 9 comes only from these two keys (names proposed to the coordinator for `.env.example`; nothing reads them at import time). */
export const CASE_MESSAGE_MAX_ENV_KEY = "M8A_CASE_MESSAGE_MAX_CHARS";
export const CASE_ATTACHMENT_MAX_ENV_KEY = "M8A_CASE_ATTACHMENT_MAX";
const parseWhole = (raw: string | undefined) => (raw !== undefined && /^[1-9][0-9]{0,9}$/.test(raw) && Number(raw) <= 2_147_483_647 ? Number(raw) : undefined);
/** Pure: each limit is a positive whole number that fits a Postgres integer, else absent (which closes that capability). Never a default. */
export function parseCaseEvidenceLimits(env: Readonly<Record<string, string | undefined>>): SupportEvidenceLimits {
  return Object.freeze({ messageMaxChars: parseWhole(env[CASE_MESSAGE_MAX_ENV_KEY]), attachmentMax: parseWhole(env[CASE_ATTACHMENT_MAX_ENV_KEY]) });
}
const LimitsSchema = z.object({ messageMaxChars: PositiveIntSchema.optional(), attachmentMax: PositiveIntSchema.optional() }).strict();

const CustomerEvidenceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("customer_message"), ownerProfileId: ProfileIdSchema, caseId: z.guid(), body: BodySchema, commandKey: KeySchema }).strict(),
  z.object({ kind: z.literal("customer_attachment_ref"), ownerProfileId: ProfileIdSchema, caseId: z.guid(), reference: RefSchema, sha256: ShaSchema.nullable().default(null), commandKey: KeySchema }).strict(),
]);
export type CustomerEvidenceInput = z.input<typeof CustomerEvidenceSchema>;

/** Owner-only. A foreign, absent or staff-only case is the same `NOT_FOUND`. A reply on an `awaiting_customer` case returns it to `under_review`. */
export async function addCustomerEvidence(db: Pool, input: CustomerEvidenceInput, limits: SupportEvidenceLimits): Promise<CaseCommandResult> {
  const parsed = CustomerEvidenceSchema.safeParse(input), lim = LimitsSchema.safeParse(limits ?? {});
  if (!parsed.success || !lim.success) return fail("INVALID_REQUEST");
  const v = parsed.data;
  return callCommand(db, "SELECT vynvori_support.support_case_add_evidence_customer($1::uuid,$2::uuid,$3::text,$4::text,$5::text,$6::text,$7::text,$8::integer,$9::integer) AS r",
    [v.ownerProfileId, v.caseId, v.kind, v.kind === "customer_message" ? v.body : null, v.kind === "customer_attachment_ref" ? v.reference : null,
      v.kind === "customer_attachment_ref" ? v.sha256 : null, v.commandKey, lim.data.messageMaxChars ?? null, lim.data.attachmentMax ?? null]);
}

// ---- customer-safe projection --------------------------------------------------------------------------------------------------------

/**
 * Fixed customer wording per internal state. No time promise, no ETA, no amount, no staff or provider detail, no outcome of a decision beyond
 * "closed" (an unapproved term never appears as a guess). A test scans every string for digits and promise words.
 */
export const CUSTOMER_CASE_MESSAGES: Readonly<Record<SupportCaseStateV1, string>> = Object.freeze({
  open: "We have received your report. A person at our team will review it.",
  triaged: "We have received your report. A person at our team will review it.",
  assigned: "We have received your report. A person at our team will review it.",
  under_review: "Your case is being reviewed.",
  awaiting_customer: "We need more information from you to continue.",
  reconciling: "Your case is being reviewed.",
  remedy_pending: "We are completing the next step on your case.",
  resolved_upheld: "Your case is closed.",
  resolved_not_upheld: "Your case is closed.",
  resolved_no_action: "Your case is closed.",
});

export interface CustomerCaseSummary {
  /** The public contract shape, unchanged (`SupportCaseViewV1`: caseId, kind, state, publicMessage). */
  readonly view: SupportCaseViewV1;
  /** Brand of the storefront where the case was opened. Read by the owner from any brand's deploy (shared wallet); never an access rule. */
  readonly storefrontId: string;
  /** No `updatedAt`: staff-internal activity (notes, triage, assignment) must not be observable by the customer through a timestamp. */
  readonly createdAt: string;
}

const CustomerRowSchema = z.object({
  caseId: z.guid(), kind: SupportCaseKindV1Schema, state: SupportCaseStateV1Schema, storefrontId: SupportStorefrontIdV1Schema, createdAt: z.string(),
}).strict();

/** Allow-list projection. Returns null for a staff-only kind (defence in depth: the database already filters them). */
export function projectCustomerCase(row: z.infer<typeof CustomerRowSchema>): CustomerCaseSummary | null {
  const parsed = CustomerRowSchema.parse(row);
  const kind = SUPPORT_PUBLIC_KIND[parsed.kind as SupportCaseKindV1];
  if (kind === null) return null;
  const view = SupportCaseViewV1Schema.parse({ caseId: parsed.caseId, kind, state: SUPPORT_PUBLIC_STATE[parsed.state], publicMessage: CUSTOMER_CASE_MESSAGES[parsed.state] });
  return Object.freeze({ view, storefrontId: parsed.storefrontId, createdAt: parsed.createdAt });
}

export type CustomerCaseResult = { readonly ok: true; readonly case: CustomerCaseSummary } | { readonly ok: false; readonly code: "NOT_FOUND" | "INVALID_REQUEST" | "UNAVAILABLE" };
const GetRowSchema = z.union([z.object({ ok: z.literal(true), code: z.literal("OK"), case: CustomerRowSchema }).strict(), z.object({ ok: z.literal(false), code: z.literal("NOT_FOUND") }).strict()]);

/** Owner only. A foreign, absent or staff-only case is the same `NOT_FOUND`. */
export async function getCustomerCase(db: Pool, ownerProfileId: string, caseId: string): Promise<CustomerCaseResult> {
  if (!ProfileIdSchema.safeParse(ownerProfileId).success || !z.guid().safeParse(caseId).success) return { ok: false, code: "INVALID_REQUEST" };
  try {
    const result = await db.query<{ r: unknown }>("SELECT vynvori_support.support_case_customer_get($1::uuid,$2::uuid) AS r", [ownerProfileId, caseId]);
    const parsed = GetRowSchema.safeParse(result.rows[0]?.r);
    if (!parsed.success) return { ok: false, code: "UNAVAILABLE" };
    if (!parsed.data.ok) return { ok: false, code: "NOT_FOUND" };
    const summary = projectCustomerCase(parsed.data.case);
    return summary ? { ok: true, case: summary } : { ok: false, code: "NOT_FOUND" };
  } catch (error) { return { ok: false, code: isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE" }; }
}

export interface PageCursor { readonly createdAt: string; readonly caseId: string }
const CursorSchema = z.object({ createdAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/).refine(value => !Number.isNaN(Date.parse(value)), "not a real instant"), caseId: z.guid() }).strict();
const PageOptionsSchema = z.object({ limit: PageLimitSchema, after: CursorSchema.optional() }).strict();
export type PageOptions = { readonly limit: number; readonly after?: PageCursor | undefined };

export type CustomerCaseListResult =
  | { readonly ok: true; readonly items: readonly CustomerCaseSummary[]; readonly next: PageCursor | null }
  | { readonly ok: false; readonly code: "INVALID_REQUEST" | "UNAVAILABLE" };
const ListRowSchema = z.object({ ok: z.literal(true), code: z.literal("OK"), items: z.array(CustomerRowSchema), next: CursorSchema.nullable() }).strict();

/** The page size is the caller's value (there is no default: a page size is not a number this library may invent). Newest first. */
export async function listCustomerCases(db: Pool, ownerProfileId: string, page: PageOptions): Promise<CustomerCaseListResult> {
  const opts = PageOptionsSchema.safeParse(page);
  if (!ProfileIdSchema.safeParse(ownerProfileId).success || !opts.success) return { ok: false, code: "INVALID_REQUEST" };
  try {
    const result = await db.query<{ r: unknown }>("SELECT vynvori_support.support_case_customer_list($1::uuid,$2::text,$3::uuid,$4::integer) AS r",
      [ownerProfileId, opts.data.after?.createdAt ?? null, opts.data.after?.caseId ?? null, opts.data.limit]);
    const parsed = ListRowSchema.safeParse(result.rows[0]?.r);
    if (!parsed.success) return { ok: false, code: "UNAVAILABLE" };
    const items = parsed.data.items.map(projectCustomerCase).filter((item): item is CustomerCaseSummary => item !== null);
    return { ok: true, items, next: parsed.data.next };
  } catch (error) { return { ok: false, code: isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE" }; }
}

// ---- staff commands ----------------------------------------------------------------------------------------------------------------------

const StaffBase = { actorProfileId: ProfileIdSchema, caseId: z.guid(), storefrontId: SupportStorefrontIdV1Schema, correlationId: KeySchema.nullable().default(null) } as const;

const TransitionSchema = z.object({ ...StaffBase, toState: SupportCaseStateV1Schema, expectedRevision: PositiveIntSchema, reasonCode: ReasonSchema, commandKey: KeySchema }).strict();
export type TransitionCaseInput = z.input<typeof TransitionSchema>;
/**
 * Move a case along the state graph. The database checks the staff grant fresh (support may route a case, only `case:decide` may reconcile,
 * decide or close), refuses the case owner as actor, compares `expectedRevision` and writes one immutable event. `assigned` is reached only
 * through `assignCase`. A closed case never reopens.
 */
export async function transitionCase(db: Pool, input: TransitionCaseInput): Promise<CaseCommandResult> {
  const parsed = TransitionSchema.safeParse(input);
  if (!parsed.success) return fail("INVALID_REQUEST");
  const v = parsed.data;
  return callCommand(db, "SELECT vynvori_support.support_case_transition($1::uuid,$2::uuid,$3::text,$4::text,$5::integer,$6::text,$7::text,$8::text) AS r",
    [v.actorProfileId, v.caseId, v.storefrontId, v.toState, v.expectedRevision, v.reasonCode, v.commandKey, v.correlationId]);
}

const AssignSchema = z.object({ ...StaffBase, assigneeProfileId: ProfileIdSchema, expectedRevision: PositiveIntSchema, commandKey: KeySchema }).strict();
export type AssignCaseInput = z.input<typeof AssignSchema>;
/** Needs `case:assign`. The assignee must hold a current `case:read` grant for the storefront and must not be the case owner. */
export async function assignCase(db: Pool, input: AssignCaseInput): Promise<CaseCommandResult> {
  const parsed = AssignSchema.safeParse(input);
  if (!parsed.success) return fail("INVALID_REQUEST");
  const v = parsed.data;
  return callCommand(db, "SELECT vynvori_support.support_case_assign($1::uuid,$2::uuid,$3::text,$4::uuid,$5::integer,$6::text,$7::text) AS r",
    [v.actorProfileId, v.caseId, v.storefrontId, v.assigneeProfileId, v.expectedRevision, v.commandKey, v.correlationId]);
}

const StaffEvidenceSchema = z.discriminatedUnion("kind", [
  z.object({ ...StaffBase, kind: z.literal("staff_note"), body: BodySchema, commandKey: KeySchema }).strict(),
  z.object({ ...StaffBase, kind: z.literal("staff_evidence_ref"), reference: RefSchema, sha256: ShaSchema.nullable().default(null), commandKey: KeySchema }).strict(),
]);
export type StaffEvidenceInput = z.input<typeof StaffEvidenceSchema>;
/** Needs `case:read_evidence`. Internal only: nothing here is ever shown to the customer. A note needs the founder's `messageMaxChars` (unset refuses). */
export async function addStaffEvidence(db: Pool, input: StaffEvidenceInput, limits: SupportEvidenceLimits): Promise<CaseCommandResult> {
  const parsed = StaffEvidenceSchema.safeParse(input), lim = LimitsSchema.safeParse(limits ?? {});
  if (!parsed.success || !lim.success) return fail("INVALID_REQUEST");
  const v = parsed.data;
  return callCommand(db, "SELECT vynvori_support.support_case_add_evidence_staff($1::uuid,$2::uuid,$3::text,$4::text,$5::text,$6::text,$7::text,$8::text,$9::integer,$10::text) AS r",
    [v.actorProfileId, v.caseId, v.storefrontId, v.kind, v.kind === "staff_note" ? v.body : null, v.kind === "staff_evidence_ref" ? v.reference : null,
      v.kind === "staff_evidence_ref" ? v.sha256 : null, v.commandKey, lim.data.messageMaxChars ?? null, v.correlationId]);
}

const StaffEventSchema = z.object({ seq: PositiveIntSchema, eventKind: z.enum(["opened", "state_changed", "assigned", "evidence_added"]), fromState: SupportCaseStateV1Schema.nullable(), toState: SupportCaseStateV1Schema,
  actorKind: z.enum(["customer", "staff", "system"]), actorRef: z.string(), reasonCode: z.string(), at: z.string() }).strict();
const StaffEvidenceRowSchema = z.object({ evidenceId: z.guid(), eventSeq: PositiveIntSchema, kind: z.enum(["customer_message", "customer_attachment_ref", "staff_note", "staff_evidence_ref"]), visibility: z.enum(["customer", "internal"]),
  body: z.string().nullable(), reference: z.string().nullable(), sha256: z.string().nullable(), addedByKind: z.enum(["customer", "staff"]), addedByRef: z.string(), at: z.string() }).strict();
const StaffCaseSchema = z.object({
  caseId: z.guid(), ownerProfileId: z.guid(), storefrontId: SupportStorefrontIdV1Schema, kind: SupportCaseKindV1Schema, state: SupportCaseStateV1Schema, revision: PositiveIntSchema,
  subjectRef: z.string(), projectId: z.string().nullable(), packageId: z.string().nullable(), sourceKind: z.string(), sourceRef: z.string().nullable(), previousCaseId: z.guid().nullable(),
  assigneeProfileId: z.guid().nullable(), createdAt: z.string(), updatedAt: z.string(),
}).strict();
export type StaffCaseDetail = { readonly case: z.infer<typeof StaffCaseSchema>; readonly events: readonly z.infer<typeof StaffEventSchema>[]; readonly evidence: readonly z.infer<typeof StaffEvidenceRowSchema>[] | null };
export type StaffCaseDetailResult = { readonly ok: true; readonly detail: StaffCaseDetail } | { readonly ok: false; readonly code: "DENIED" | "NOT_FOUND" | "INVALID_REQUEST" | "UNAVAILABLE" };
const StaffGetRowSchema = z.union([
  z.object({ ok: z.literal(true), code: z.literal("OK"), case: StaffCaseSchema, events: z.array(StaffEventSchema), evidence: z.array(StaffEvidenceRowSchema).nullable() }).strict(),
  z.object({ ok: z.literal(false), code: z.enum(["DENIED", "NOT_FOUND"]) }).strict(),
]);

const StaffGetSchema = z.object({ ...StaffBase, includeEvidence: z.boolean() }).strict();
/**
 * Staff read of one case. `case:read` for the case and its events; `includeEvidence` needs `case:read_evidence` and is audited as its own
 * resource kind. The result carries owner and assignee profile ids (staff only) and never a command key, hash, signed URL or provider cost.
 */
export async function getCaseForStaff(db: Pool, input: z.input<typeof StaffGetSchema>): Promise<StaffCaseDetailResult> {
  const parsed = StaffGetSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "INVALID_REQUEST" };
  const v = parsed.data;
  try {
    const result = await db.query<{ r: unknown }>("SELECT vynvori_support.support_case_staff_get($1::uuid,$2::uuid,$3::text,$4::boolean,$5::text) AS r",
      [v.actorProfileId, v.caseId, v.storefrontId, v.includeEvidence, v.correlationId]);
    const row = StaffGetRowSchema.safeParse(result.rows[0]?.r);
    if (!row.success) return { ok: false, code: "UNAVAILABLE" };
    if (!row.data.ok) return { ok: false, code: row.data.code };
    return { ok: true, detail: { case: row.data.case, events: row.data.events, evidence: row.data.evidence } };
  } catch (error) { return { ok: false, code: isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE" }; }
}

const InboxItemSchema = z.object({ caseId: z.guid(), kind: SupportCaseKindV1Schema, state: SupportCaseStateV1Schema, revision: PositiveIntSchema, assigneeProfileId: z.guid().nullable(), createdAt: z.string(), updatedAt: z.string() }).strict();
export type StaffInboxItem = z.infer<typeof InboxItemSchema>;
const InboxRowSchema = z.union([
  z.object({ ok: z.literal(true), code: z.literal("OK"), items: z.array(InboxItemSchema), next: CursorSchema.nullable() }).strict(),
  z.object({ ok: z.literal(false), code: z.literal("DENIED") }).strict(),
]);
const InboxSchema = z.object({ actorProfileId: ProfileIdSchema, storefrontId: SupportStorefrontIdV1Schema, state: SupportCaseStateV1Schema.nullable().default(null), assigneeProfileId: ProfileIdSchema.nullable().default(null),
  page: PageOptionsSchema, correlationId: KeySchema.nullable().default(null) }).strict();
export type StaffInboxResult = { readonly ok: true; readonly items: readonly StaffInboxItem[]; readonly next: PageCursor | null } | { readonly ok: false; readonly code: "DENIED" | "INVALID_REQUEST" | "UNAVAILABLE" };
/** Needs `case:read` for the storefront. One human queue serves every brand, so the inbox is filtered by storefront; an unlisted storefront is `DENIED`. */
export async function listCasesForStaff(db: Pool, input: z.input<typeof InboxSchema>): Promise<StaffInboxResult> {
  const parsed = InboxSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "INVALID_REQUEST" };
  const v = parsed.data;
  try {
    const result = await db.query<{ r: unknown }>("SELECT vynvori_support.support_case_staff_list($1::uuid,$2::text,$3::text,$4::uuid,$5::text,$6::uuid,$7::integer,$8::text) AS r",
      [v.actorProfileId, v.storefrontId, v.state, v.assigneeProfileId, v.page.after?.createdAt ?? null, v.page.after?.caseId ?? null, v.page.limit, v.correlationId]);
    const row = InboxRowSchema.safeParse(result.rows[0]?.r);
    if (!row.success) return { ok: false, code: "UNAVAILABLE" };
    if (!row.data.ok) return { ok: false, code: "DENIED" };
    return { ok: true, items: row.data.items, next: row.data.next };
  } catch (error) { return { ok: false, code: isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE" }; }
}
