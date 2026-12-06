import "server-only";
import type { Pool } from "pg";
import { z } from "zod";
import { CustomerRemedyStatusV1Schema, type CustomerRemedyStatusV1, type RemedyKindV1 } from "@vynvori/contracts";
import { SupportStorefrontIdV1Schema } from "@vynvori/contracts/support-internal";

/**
 * M8a SA8 remedy authority and dry runs, support side (ADR-0027 D7, ADR-0027 "M8a SA8" section; migration support 0007). Library only:
 * nothing under apps/ imports it yet (a static test enforces that); SA10 adds the gated staff routes.
 *
 * What exists: ONE staff command that records ONE remedy decision for a case in `remedy_pending` (`authorizeRemedy`), ONE staff command
 * that records the dry-run effect of that decision (`dryRunRemedy`), a staff read, and the customer projection. What does NOT exist, on
 * purpose: any execute function. Live execution is denied by absence (SUPPORT_DEFERRED_CAPABILITIES `live_remedy_executor`).
 *
 * `authorizeRemedy` fails closed with `TERMS_NOT_APPROVED` while no support policy version AND no remedy terms version is in force. Both start
 * empty and only founder-run operator functions create or approve them, so today every authorization answers that code. It also needs
 * `remedy:authorize` and a fresh step-up (the founder value `M8A_STAFF_STEP_UP_MAX_AGE_SECONDS`; unset means every call is DENIED).
 * The authorization moves no credit, entitlement, package, case state or Medusa object.
 *
 * `db` must be a Pool (autocommit): the staff audit row is written inside the same statement and must survive a refused command. A
 * database failure returns `UNAVAILABLE`; nothing here retries and the raw driver error is dropped on purpose.
 *
 * HONEST LIMITS: the notice plan id and the consent id are text references this library cannot verify (no table for either exists in this
 * journal); the refund line, amount and currency are never checked against Medusa (M4). The database binds WHO authorized (a granted,
 * step-up-fresh staff member who is not the case owner), WHAT (the decision payload and its hash), UNDER WHICH terms and policy
 * version, and that there is at most one remedy per case.
 */

const INT4_MAX = 2_147_483_647;
const UuidSchema = z.guid().refine(value => value === value.toLowerCase(), "uuid must be lowercase");
const KeySchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const RefSchema = z.string().regex(/^[A-Za-z0-9._:/-]{1,128}$/);
const PositiveIntSchema = z.number().int().min(1).max(INT4_MAX);
const StepUpAtSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/).refine(value => !Number.isNaN(Date.parse(value)), "invalid time").nullable();
const isMalformed = (error: unknown) => /^22/.test(String((error as { code?: unknown }).code ?? ""));
const KindSchema = z.enum(["credit_adjustment", "monetary_refund", "replacement_service"]);

/** Codes a caller may see. A staff denial is always `DENIED` (the precise reason is only in the audit row). */
export const REMEDY_CODES = Object.freeze([
  "OK", "DENIED", "NOT_FOUND", "NOT_REMEDIABLE_CASE", "CASE_CLOSED", "STALE_REVISION", "NOT_REMEDY_PENDING", "PACKAGE_MISMATCH", "REMEDY_EXISTS", "TERMS_NOT_APPROVED",
  "KIND_NOT_ALLOWED", "CONSENT_REQUIRED", "IDEMPOTENCY_CONFLICT", "REMEDY_NOT_FOUND", "NO_REMEDY", "INVALID_REQUEST", "UNAVAILABLE",
] as const);
export type RemedyCode = (typeof REMEDY_CODES)[number];
type FailureCode = Exclude<RemedyCode, "OK">;
export type RemedyFailure = { readonly ok: false; readonly code: FailureCode; readonly currentRevision?: number };
const fail = (code: FailureCode): RemedyFailure => Object.freeze({ ok: false as const, code });
const DATABASE_FAILURE_CODES = ["DENIED", "NOT_FOUND", "NOT_REMEDIABLE_CASE", "CASE_CLOSED", "STALE_REVISION", "NOT_REMEDY_PENDING", "PACKAGE_MISMATCH", "REMEDY_EXISTS", "TERMS_NOT_APPROVED",
  "KIND_NOT_ALLOWED", "CONSENT_REQUIRED", "IDEMPOTENCY_CONFLICT", "REMEDY_NOT_FOUND"] as const;
const FailureRowSchema = z.object({ ok: z.literal(false), code: z.enum(DATABASE_FAILURE_CODES), currentRevision: PositiveIntSchema.optional() }).strict();
const failureOf = (row: z.infer<typeof FailureRowSchema>): RemedyFailure => Object.freeze({ ok: false as const, code: row.code, ...(row.currentRevision === undefined ? {} : { currentRevision: row.currentRevision }) });

export interface RemedyConfig {
  /** Required on purpose, so a caller cannot forget it. `undefined` is allowed and means "not configured": every remedy command is DENIED. */
  readonly stepUpMaxAgeSeconds: number | undefined;
}
const stepUpOk = (value: number | undefined) => value === undefined || (Number.isInteger(value) && value >= 1 && value <= INT4_MAX);

// ---- authorize --------------------------------------------------------------------------------------------------------------------
/** The kind-specific part of the payload. Exactly the fields of InternalRemedyAuthorizationCommandV1 for that kind and nothing more. */
const RemedySchema = z.discriminatedUnion("remedyKind", [
  z.object({ remedyKind: z.literal("credit_adjustment"), creditUnits: PositiveIntSchema }).strict(),
  z.object({ remedyKind: z.literal("monetary_refund"), medusaOrderLineId: RefSchema, refundAmountMinorUnits: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), refundCurrency: z.string().regex(/^[A-Z]{3}$/) }).strict(),
  z.object({ remedyKind: z.literal("replacement_service"), replacementSourceVersionId: RefSchema, replacementSourceSha256: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
]);
const AuthorizeSchema = z.object({
  actorProfileId: UuidSchema, caseId: UuidSchema, storefrontId: SupportStorefrontIdV1Schema, remedyDecisionId: UuidSchema, idempotencyScope: RefSchema, idempotencyKey: KeySchema,
  expectedRevision: PositiveIntSchema, originalPackageId: RefSchema, originalFinalVersionId: RefSchema, customerNoticePlanId: RefSchema, customerConsentId: RefSchema.nullable(),
  remedy: RemedySchema, stepUpAt: StepUpAtSchema, correlationId: KeySchema.nullable().default(null),
}).strict();
export type AuthorizeRemedyInput = z.input<typeof AuthorizeSchema>;
const AuthorizeRowSchema = z.union([
  z.object({ ok: z.literal(true), code: z.literal("OK"), caseId: z.guid(), remedyDecisionId: z.guid(), remedyKind: KindSchema, status: z.literal("authorized"), replayed: z.boolean() }).strict(),
  FailureRowSchema,
]);
export type AuthorizeRemedyResult =
  | { readonly ok: true; readonly caseId: string; readonly remedyDecisionId: string; readonly remedyKind: RemedyKindV1; readonly status: "authorized"; readonly replayed: boolean }
  | RemedyFailure;

/**
 * Records ONE remedy decision. The caller supplies the decision id and the scoped idempotency key; the database supplies the staff
 * identity (the grant), the evidence (the audit row), the policy version and the terms version. A replay under the same scope and key
 * with the same payload by the same staff member returns the recorded decision; any other reuse is IDEMPOTENCY_CONFLICT. At most one
 * remedy exists per case (REMEDY_EXISTS for a second, differently keyed one), also under 20 concurrent identical calls.
 */
export async function authorizeRemedy(db: Pool, input: AuthorizeRemedyInput, config: RemedyConfig): Promise<AuthorizeRemedyResult> {
  if (!stepUpOk(config.stepUpMaxAgeSeconds)) return fail("INVALID_REQUEST");
  const parsed = AuthorizeSchema.safeParse(input);
  if (!parsed.success) return fail("INVALID_REQUEST");
  const v = parsed.data, r = v.remedy;
  try {
    const result = await db.query<{ r: unknown }>(
      "SELECT vynvori_support.support_remedy_authorize($1::uuid,$2::uuid,$3::text,$4::uuid,$5::text,$6::text,$7::text,$8::integer,$9::text,$10::text,$11::text,$12::text,$13::integer,$14::text,$15::bigint,$16::text,$17::text,$18::text,$19::timestamptz,$20::integer,$21::text) AS r",
      [v.actorProfileId, v.caseId, v.storefrontId, v.remedyDecisionId, r.remedyKind, v.idempotencyScope, v.idempotencyKey, v.expectedRevision, v.originalPackageId, v.originalFinalVersionId,
        v.customerNoticePlanId, v.customerConsentId, r.remedyKind === "credit_adjustment" ? r.creditUnits : null, r.remedyKind === "monetary_refund" ? r.medusaOrderLineId : null,
        r.remedyKind === "monetary_refund" ? String(r.refundAmountMinorUnits) : null, r.remedyKind === "monetary_refund" ? r.refundCurrency : null,
        r.remedyKind === "replacement_service" ? r.replacementSourceVersionId : null, r.remedyKind === "replacement_service" ? r.replacementSourceSha256 : null,
        v.stepUpAt, config.stepUpMaxAgeSeconds ?? null, v.correlationId],
    );
    const row = AuthorizeRowSchema.safeParse(result.rows[0]?.r);
    if (!row.success) return fail("UNAVAILABLE");
    if (!row.data.ok) return failureOf(row.data);
    const d = row.data;
    return Object.freeze({ ok: true as const, caseId: d.caseId, remedyDecisionId: d.remedyDecisionId, remedyKind: d.remedyKind, status: d.status, replayed: d.replayed });
  } catch (error) {
    return fail(isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE");
  }
}

// ---- dry run ----------------------------------------------------------------------------------------------------------------------
const DryRunSchema = z.object({
  actorProfileId: UuidSchema, caseId: UuidSchema, storefrontId: SupportStorefrontIdV1Schema, remedyDecisionId: UuidSchema, commandKey: KeySchema, stepUpAt: StepUpAtSchema,
  correlationId: KeySchema.nullable().default(null),
}).strict();
export type DryRunRemedyInput = z.input<typeof DryRunSchema>;
const DryRunRowSchema = z.union([
  z.object({ ok: z.literal(true), code: z.literal("OK"), caseId: z.guid(), remedyDecisionId: z.guid(), dryRunId: z.guid(), intendedEffect: z.string().min(2).max(4096), replayed: z.boolean() }).strict(),
  FailureRowSchema,
]);
export type DryRunRemedyResult =
  | { readonly ok: true; readonly caseId: string; readonly remedyDecisionId: string; readonly dryRunId: string; readonly intendedEffect: string; readonly replayed: boolean }
  | RemedyFailure;

/**
 * Records the effect a live executor WOULD have for an authorized decision. The database computes it from the decision row; the caller names
 * the decision and never an effect. It writes one `remedy_dry_runs` row and changes no ledger, entitlement, package, case or Medusa state.
 */
export async function dryRunRemedy(db: Pool, input: DryRunRemedyInput, config: RemedyConfig): Promise<DryRunRemedyResult> {
  if (!stepUpOk(config.stepUpMaxAgeSeconds)) return fail("INVALID_REQUEST");
  const parsed = DryRunSchema.safeParse(input);
  if (!parsed.success) return fail("INVALID_REQUEST");
  const v = parsed.data;
  try {
    const result = await db.query<{ r: unknown }>("SELECT vynvori_support.support_remedy_dry_run($1::uuid,$2::uuid,$3::text,$4::uuid,$5::text,$6::timestamptz,$7::integer,$8::text) AS r",
      [v.actorProfileId, v.caseId, v.storefrontId, v.remedyDecisionId, v.commandKey, v.stepUpAt, config.stepUpMaxAgeSeconds ?? null, v.correlationId]);
    const row = DryRunRowSchema.safeParse(result.rows[0]?.r);
    if (!row.success) return fail("UNAVAILABLE");
    if (!row.data.ok) return failureOf(row.data);
    const d = row.data;
    return Object.freeze({ ok: true as const, caseId: d.caseId, remedyDecisionId: d.remedyDecisionId, dryRunId: d.dryRunId, intendedEffect: d.intendedEffect, replayed: d.replayed });
  } catch (error) {
    return fail(isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE");
  }
}

// ---- staff read -------------------------------------------------------------------------------------------------------------------
const StaffReadSchema = z.object({ actorProfileId: UuidSchema, caseId: UuidSchema, storefrontId: SupportStorefrontIdV1Schema, correlationId: KeySchema.nullable().default(null) }).strict();
export type ReadRemedyForStaffInput = z.input<typeof StaffReadSchema>;
const StaffDecisionSchema = z.object({
  remedyDecisionId: z.guid(), remedyKind: KindSchema, status: z.literal("authorized"), originalPackageId: z.string(), originalFinalVersionId: z.string(), noticePlanId: z.string(), consentId: z.string().nullable(),
  creditUnits: z.number().int().nullable(), orderLineId: z.string().nullable(), refundMinorUnits: z.number().int().nullable(), refundCurrency: z.string().nullable(),
  replacementSourceVersionId: z.string().nullable(), replacementSourceSha256: z.string().nullable(), policyVersion: z.string(), termsVersion: z.string(), authorizedAt: z.string(),
}).strict();
const StaffReadRowSchema = z.union([
  z.object({ ok: z.literal(true), code: z.literal("OK"), caseId: z.guid(), caseState: z.string(), caseRevision: PositiveIntSchema, termsInForce: z.boolean(), decision: StaffDecisionSchema.nullable(),
    dryRuns: z.array(z.object({ dryRunId: z.guid(), intendedEffect: z.string(), recordedAt: z.string() }).strict()).max(1000) }).strict(),
  FailureRowSchema,
]);
export type StaffRemedyView = Omit<Extract<z.infer<typeof StaffReadRowSchema>, { ok: true }>, "ok" | "code">;
/** Needs `case:read_evidence` and is audited. Carries no staff id, grant id, audit id, idempotency key or command hash. */
export async function readRemedyForStaff(db: Pool, input: ReadRemedyForStaffInput): Promise<{ readonly ok: true; readonly remedy: StaffRemedyView } | RemedyFailure> {
  const parsed = StaffReadSchema.safeParse(input);
  if (!parsed.success) return fail("INVALID_REQUEST");
  const v = parsed.data;
  try {
    const result = await db.query<{ r: unknown }>("SELECT vynvori_support.support_remedy_staff_get($1::uuid,$2::uuid,$3::text,$4::text) AS r", [v.actorProfileId, v.caseId, v.storefrontId, v.correlationId]);
    const row = StaffReadRowSchema.safeParse(result.rows[0]?.r);
    if (!row.success) return fail("UNAVAILABLE");
    if (!row.data.ok) return failureOf(row.data);
    const { ok: _ok, code: _code, ...remedy } = row.data;
    return Object.freeze({ ok: true as const, remedy: Object.freeze(remedy) });
  } catch (error) {
    return fail(isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE");
  }
}

// ---- customer projection (PE6-25) --------------------------------------------------------------------------------------------------
const CustomerRowSchema = z.union([
  z.object({ ok: z.literal(true), code: z.literal("OK"), caseId: z.guid(), caseState: z.string(), remedyKind: KindSchema.nullable() }).strict(),
  z.object({ ok: z.literal(false), code: z.literal("NOT_FOUND") }).strict(),
]);
/** Fixed wording: no time promise, no amount, no ETA, no provider or staff detail. */
const EXPLANATIONS = Object.freeze({
  case_open: "Your report has been received.",
  under_review: "Your case is being reviewed.",
  approved: "A remedy has been approved for this case. It has not been carried out yet. Your original order stays as it is.",
} as const);
const OPEN_STATES: readonly string[] = Object.freeze(["open", "triaged", "assigned"]);
const REVIEW_STATES: readonly string[] = Object.freeze(["under_review", "awaiting_customer", "reconciling", "remedy_pending"]);

/**
 * Owner-scoped. Builds `CustomerRemedyStatusV1` from NAMED fields only (never a row spread) and returns it through the contract's own strict
 * schema, so a field that is not in the contract cannot reach the customer: no staff id, grant, audit id, refund id, approval evidence,
 * idempotency key, hash, terms reference or invoice. A foreign, absent or staff-only case is the same NOT_FOUND. A closed case without a
 * remedy has NO remedy status (NO_REMEDY): the case view shows closure with wording that does not reveal which way it was decided.
 */
export async function customerRemedyStatus(db: Pool, ownerProfileId: string, caseId: string): Promise<{ readonly ok: true; readonly status: CustomerRemedyStatusV1 } | RemedyFailure> {
  const owner = UuidSchema.safeParse(ownerProfileId), id = UuidSchema.safeParse(caseId);
  if (!owner.success || !id.success) return fail("INVALID_REQUEST");
  try {
    const result = await db.query<{ r: unknown }>("SELECT vynvori_support.support_remedy_customer_get($1::uuid,$2::uuid) AS r", [owner.data, id.data]);
    const row = CustomerRowSchema.safeParse(result.rows[0]?.r);
    if (!row.success) return fail("UNAVAILABLE");
    if (!row.data.ok) return fail("NOT_FOUND");
    const d = row.data;
    let status: unknown;
    if (d.remedyKind !== null) {
      status = { schemaVersion: "customer-remedy-status.v1", caseReference: d.caseId, state: "approved", remedyKind: d.remedyKind, publicRemedyReference: null,
        originalPackageRemainsClosed: true, explanation: EXPLANATIONS.approved, customerNoticeStatus: "not_sent" };
    } else if (OPEN_STATES.includes(d.caseState) || REVIEW_STATES.includes(d.caseState)) {
      const state = OPEN_STATES.includes(d.caseState) ? "case_open" as const : "under_review" as const;
      status = { schemaVersion: "customer-remedy-status.v1", caseReference: d.caseId, state, remedyKind: null, publicRemedyReference: null,
        originalPackageRemainsClosed: true, explanation: EXPLANATIONS[state], customerNoticeStatus: "not_sent" };
    } else {
      return fail("NO_REMEDY");
    }
    const checked = CustomerRemedyStatusV1Schema.safeParse(status);
    if (!checked.success) return fail("UNAVAILABLE");
    return Object.freeze({ ok: true as const, status: checked.data });
  } catch (error) {
    return fail(isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE");
  }
}
