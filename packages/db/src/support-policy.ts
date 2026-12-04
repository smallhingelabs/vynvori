import "server-only";
import type { Pool } from "pg";
import { z } from "zod";
import { SupportCaseKindV1Schema, SupportCaseStateV1Schema, SupportPolicyVersionV1Schema, SupportStorefrontIdV1Schema, type SupportCaseKindV1, type SupportCaseStateV1, type SupportPolicyVersionV1 } from "@vynvori/contracts/support-internal";

/**
 * M8a SA4 support policy, deadlines and the overdue finder (ADR-0027 D10). Library only: nothing under apps/ imports it yet (a static test enforces
 * that); SA10 wraps the staff-facing reads in `requireStaff`, and SA5 and SA7 consume the policy reader.
 *
 * READ-ONLY on purpose. There is no function here that creates a policy version, approves one or withdraws one: that is founder-executed SQL
 * (`support_policy_version_create`, `support_policy_decide`), never a route, never a seed, never this module. Every number lives in the database
 * and is `null` until the founder sets it: this module invents no default, no deadline and no "on time" claim. With no approved version in force
 * every answer is "none": no policy, no deadline row, no overdue finding.
 *
 * The clock is always an argument (`at`, `asOf`): nothing here reads the system clock, so a result is reproducible and a caller cannot forget it.
 * The finder is report-only: the SQL function is STABLE and runs with invoker rights, so the role that calls it needs SELECT on the support tables
 * (a monitor role, SA12/SA13), and it can neither write nor act on a finding (escalation, notices and any remedy are later steps and records).
 * `db` is a Pool; a database failure of any kind is `UNAVAILABLE` and the raw driver error is dropped on purpose. Nothing here retries.
 */

const PositiveIntSchema = z.number().int().min(1).max(2_147_483_647);
/** One below the integer maximum, because the SQL is asked for one extra row to learn whether the page was cut. A page size has no default here. */
const PageLimitSchema = z.number().int().min(1).max(2_147_483_646);
/**
 * An instant is a Date (millisecond precision) or an ISO-8601 string with an explicit zone and up to six fractional digits. The database keeps
 * microseconds, so a caller that holds a stored timestamp (a case `createdAt`) must pass the STRING: a Date would truncate it and could land
 * before the approval it should see. The string is passed to the database as text and cast there.
 */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;
const InstantSchema = z.union([z.date().refine(value => !Number.isNaN(value.getTime()), "invalid date"), z.string().regex(ISO_INSTANT).refine(value => !Number.isNaN(Date.parse(value)), "invalid date")]);
const instantText = (value: Date | string) => (typeof value === "string" ? value : value.toISOString());
/** A database "data exception" (class 22: bad value, out of range) is the caller's malformed input; anything else is an outage. */
const isMalformed = (error: unknown) => /^22/.test(String((error as { code?: unknown }).code ?? ""));

export type PolicyReadCode = "INVALID_REQUEST" | "UNAVAILABLE";
const fail = (code: PolicyReadCode) => Object.freeze({ ok: false as const, code });

// ---- the policy in force --------------------------------------------------------------------------------------------------------------

export type PolicyInForceResult =
  | { readonly ok: true; readonly inForce: false }
  | { readonly ok: true; readonly inForce: true; readonly policy: SupportPolicyVersionV1; readonly approvedAt: string; readonly approvalSeq: number }
  | { readonly ok: false; readonly code: PolicyReadCode };

const InForceRowSchema = z.union([
  z.object({ inForce: z.literal(false) }).strict(),
  z.object({ inForce: z.literal(true), approvedAt: z.string().min(1), approvalSeq: PositiveIntSchema, policy: SupportPolicyVersionV1Schema }).strict(),
]);
const AtSchema = z.object({ at: InstantSchema }).strict();

/**
 * The policy version in force at `at`: the version of the latest approval decided at or before `at`, or none when no version was approved by then or
 * the latest decision was a withdrawal. `inForce: false` is the normal closed state, not an error: the caller must treat it as "no deadline, no
 * on-time claim, capability closed". Every number in `policy` may be `null` (unset), and a null number keeps the thing it governs closed.
 */
export async function getPolicyInForce(db: Pool, input: { readonly at: Date | string }): Promise<PolicyInForceResult> {
  const parsed = AtSchema.safeParse(input);
  if (!parsed.success) return fail("INVALID_REQUEST");
  try {
    const result = await db.query<{ r: unknown }>("SELECT vynvori_support.support_policy_in_force($1::timestamptz) AS r", [instantText(parsed.data.at)]);
    const row = InForceRowSchema.safeParse(result.rows[0]?.r);
    if (!row.success) return fail("UNAVAILABLE");
    if (!row.data.inForce) return Object.freeze({ ok: true as const, inForce: false as const });
    return Object.freeze({ ok: true as const, inForce: true as const, policy: Object.freeze({ ...row.data.policy }), approvedAt: row.data.approvedAt, approvalSeq: row.data.approvalSeq });
  } catch (error) {
    return fail(isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE");
  }
}

// ---- deadlines and the overdue finder -------------------------------------------------------------------------------------------------

/**
 * The two clocks SA4 computes, because their start and stop are already recorded by the case log (SA3):
 * `first_response` runs from the case's creation to the first staff event on it (not for the staff-only `quarantine_review` kind);
 * `hold_resolution` runs from the creation of a `provider_unknown` case to the moment the case closes. The `hold_resolution` clock times the
 * CASE opened for an unknown-outcome hold, not the ledger hold itself (SA7 adds the finder over the held reservations). The remedy decision and
 * execution numbers are stored in the policy but their clocks belong to SA8, so no row exists for them here.
 */
export const SUPPORT_DEADLINE_KINDS = Object.freeze(["first_response", "hold_resolution"] as const);
export type SupportDeadlineKind = (typeof SUPPORT_DEADLINE_KINDS)[number];
/** pending: unmet and `asOf` is not past the due instant. overdue: unmet and past it. met: stopped at or before the due instant. missed: stopped after it. */
export const SUPPORT_DEADLINE_STATUSES = Object.freeze(["pending", "overdue", "met", "missed"] as const);
export type SupportDeadlineStatus = (typeof SUPPORT_DEADLINE_STATUSES)[number];

/** One deadline of one case. No owner, evidence, staff reference or free text: only what a staff queue needs to find the case. */
export interface CaseDeadline {
  readonly caseId: string; readonly storefrontId: string; readonly caseKind: SupportCaseKindV1; readonly caseState: SupportCaseStateV1;
  readonly deadlineKind: SupportDeadlineKind; readonly policyVersion: string; readonly startedAt: string; readonly dueAt: string; readonly metAt: string | null; readonly status: SupportDeadlineStatus;
}

const DeadlineRowSchema = z.object({
  case_id: z.guid(), storefront_id: SupportStorefrontIdV1Schema, case_kind: SupportCaseKindV1Schema, case_state: SupportCaseStateV1Schema,
  deadline_kind: z.enum(SUPPORT_DEADLINE_KINDS), policy_version: z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/),
  started_at: z.string().min(1), due_at: z.string().min(1), met_at: z.string().min(1).nullable(), status: z.enum(SUPPORT_DEADLINE_STATUSES),
}).strict();

const DEADLINE_SQL = `SELECT d_case_id AS case_id, d_storefront_id AS storefront_id, d_case_kind AS case_kind, d_case_state AS case_state, d_deadline_kind AS deadline_kind,
  d_policy_version AS policy_version, vynvori_support.support_ts(d_started_at) AS started_at, vynvori_support.support_ts(d_due_at) AS due_at,
  CASE WHEN d_met_at IS NULL THEN NULL ELSE vynvori_support.support_ts(d_met_at) END AS met_at, d_status AS status
  FROM vynvori_support.support_case_deadlines($1::timestamptz, $2::uuid, $3::text, $4::boolean, $5::integer)`;

type DeadlineQuery = { readonly asOf: Date | string; readonly caseId: string | null; readonly storefrontId: string | null; readonly overdueOnly: boolean; readonly rowLimit: number };
async function readDeadlines(db: Pool, query: DeadlineQuery): Promise<{ readonly rows: readonly CaseDeadline[] } | { readonly code: PolicyReadCode }> {
  try {
    const result = await db.query<Record<string, unknown>>(DEADLINE_SQL, [instantText(query.asOf), query.caseId, query.storefrontId, query.overdueOnly, query.rowLimit]);
    const rows: CaseDeadline[] = [];
    for (const raw of result.rows) {
      const parsed = DeadlineRowSchema.safeParse(raw);
      if (!parsed.success) return { code: "UNAVAILABLE" };
      const r = parsed.data;
      rows.push(Object.freeze({ caseId: r.case_id, storefrontId: r.storefront_id, caseKind: r.case_kind, caseState: r.case_state, deadlineKind: r.deadline_kind,
        policyVersion: r.policy_version, startedAt: r.started_at, dueAt: r.due_at, metAt: r.met_at, status: r.status }));
    }
    return { rows };
  } catch (error) {
    return { code: isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE" };
  }
}

const CaseDeadlinesSchema = z.object({ caseId: z.guid(), asOf: InstantSchema }).strict();
export type CaseDeadlinesResult = { readonly ok: true; readonly deadlines: readonly CaseDeadline[] } | { readonly ok: false; readonly code: PolicyReadCode };

/**
 * The deadlines of ONE case as they stand at `asOf`. An empty list is a real answer: the case was opened with no approved policy in force (or the
 * bound version leaves these numbers unset), so it has no deadline and nothing may call it on time or late. A system read with NO authorization:
 * a staff or customer surface must authorize first (SA10), and the customer never sees a deadline.
 */
export async function getCaseDeadlines(db: Pool, input: { readonly caseId: string; readonly asOf: Date | string }): Promise<CaseDeadlinesResult> {
  const parsed = CaseDeadlinesSchema.safeParse(input);
  if (!parsed.success) return fail("INVALID_REQUEST");
  const read = await readDeadlines(db, { asOf: parsed.data.asOf, caseId: parsed.data.caseId, storefrontId: null, overdueOnly: false, rowLimit: SUPPORT_DEADLINE_KINDS.length });
  return "rows" in read ? Object.freeze({ ok: true as const, deadlines: read.rows }) : fail(read.code);
}

const FindOverdueSchema = z.object({ asOf: InstantSchema, limit: PageLimitSchema, storefrontId: SupportStorefrontIdV1Schema.nullable().default(null) }).strict();
export type FindOverdueInput = z.input<typeof FindOverdueSchema>;
export type OverdueReport = { readonly ok: true; readonly asOf: string; readonly truncated: boolean; readonly overdue: readonly CaseDeadline[] } | { readonly ok: false; readonly code: PolicyReadCode };

/**
 * ADR-0027 D10. REPORT-ONLY: reads, never writes, never escalates, never notifies, never moves a case. `asOf` and `limit` are REQUIRED and have no
 * default (a clock and a page size are the caller's values). Lists the deadlines that are unmet and past due at `asOf`, oldest due first, optionally
 * for one storefront. `truncated` says the page was cut; the caller pages by raising the limit or narrowing the storefront (there is no cursor to
 * forget). Only cases opened while an approved version in force set that number appear: with no approved policy the report is empty by construction.
 */
export async function findOverdueCases(db: Pool, input: FindOverdueInput): Promise<OverdueReport> {
  const parsed = FindOverdueSchema.safeParse(input);
  if (!parsed.success) return fail("INVALID_REQUEST");
  const { asOf, limit, storefrontId } = parsed.data;
  const read = await readDeadlines(db, { asOf, caseId: null, storefrontId, overdueOnly: true, rowLimit: limit + 1 });
  if (!("rows" in read)) return fail(read.code);
  return Object.freeze({ ok: true as const, asOf: instantText(asOf), truncated: read.rows.length > limit, overdue: Object.freeze(read.rows.slice(0, limit)) });
}
