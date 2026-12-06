import "server-only";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { SupportCaseKindV1Schema, SupportCaseStateV1Schema, SupportStorefrontIdV1Schema, type SupportCaseKindV1 } from "@vynvori/contracts/support-internal";
import { findStaleNotices } from "./support-notifications";
import { findOverdueCases, getPolicyInForce } from "./support-policy";
import type { OrphanFinderPort } from "./support-reconciliation";

/**
 * M8a SA12 monitoring finders (ADR-0027 D13, doc 13 "Support/reconciliation monitoring before paid AI"). Library only: nothing under apps/ imports it (a static
 * test enforces that), nothing here schedules, sends, escalates or alerts. Scheduling and alert routing are a founder operations action (reconciliation G-06).
 *
 * REPORT-ONLY. Every query this module sends is a SELECT inside `BEGIN READ ONLY ... ROLLBACK`, so the database itself refuses a write even if a later edit
 * added one; a static test rejects any write keyword, any COMMIT and any timer in this file. The two finders SA4 and SA5 already ship (`findOverdueCases`,
 * `findStaleNotices`) are reused as they are (STABLE functions), not copied. This module imports no ledger module and names no ledger table: the ledger-side
 * monitors are PORTS (an orphan finder, a promo-application check, and four report-only finders a ledger or commerce adapter supplies later), exactly as SA7 does.
 *
 * A MONITOR THAT DID NOT RUN IS NEVER "CLEAN". Every monitor answers `checked` (it ran, the findings list may be empty), `not_configured` (no port wired, no
 * approved policy in force, or the founder's value is unset: it did NOT look) or `unavailable` (it tried and failed). The suite is `complete` only when every
 * monitor was `checked`, so an empty report with a `not_configured` entry is read as "unchecked", not "all clear".
 *
 * Clocks and windows are arguments. `asOf`, `windowStart`, `olderThan` and `limit` are REQUIRED and have no default (a clock, an age cut-off and a page size
 * are the caller's values; the founder sets the real ones and this module invents none). The case finders read only cases CREATED inside
 * [`windowStart`, `olderThan`] (the existing `support_cases_inbox` index on storefront, state and creation time serves the storefront-scoped reads), so a
 * timer can bound its own work; passing the epoch as `windowStart` is the explicit "read everything" choice. The invariant checker and the SA4 deadline function
 * are full reads by construction (see ADR-0027, SA12 section).
 *
 * REDACTION (D13). A finding carries ids only: a case id, a storefront id, an operation or other correlation id, a short code, an ISO instant. No owner, no
 * staff id, no evidence reference, no idempotency key, no signed URL, no email, no free text, no amount and no provider cost. Port output is re-validated and
 * stripped to those fields: anything else a port returns (a user id, an email) is dropped, and a value that is not a plain id or code makes that monitor
 * `unavailable` rather than leaking into a report. The role that runs this module needs SELECT on the support tables it reads (the monitor role of the SA13 proposal).
 */

const InstantSchema = z.date().refine(value => !Number.isNaN(value.getTime()), "invalid date");
/** One below the integer maximum because the SQL asks for one extra row to learn whether the page was cut. No default, no ceiling invented here. */
const PageLimitSchema = z.number().int().min(1).max(2_147_483_646);
/** The shape of the database's own operation and correlation ids: no slash, so a URL or a storage path can never pass as an id. */
const IdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const CodeSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const IsoSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/);
const isMalformed = (error: unknown) => /^22/.test(String((error as { code?: unknown } | null | undefined)?.code ?? ""));

/** The monitors, in report order. The first block is database-backed; the second needs a port (ledger, commerce or promo adapters that do not exist yet). */
export const MONITOR_NAMES = Object.freeze([
  "invariant_violations", "unknown_hold_closed_without_decision", "stalled_open_cases", "remedy_not_executed", "promo_decision_not_applied", "overdue_cases", "stale_notices",
  "orphaned_reservations", "provider_submission_missing_job_id", "unpersisted_delivered_artifact", "repeated_quote_authorization", "double_grant",
] as const);
export type MonitorName = (typeof MONITOR_NAMES)[number];

/**
 * How each doc 13 monitor is covered. `case` means the fact that triggers it opens a support case (SA3 system intake) and the stalled-case monitor
 * watches that case; `port` means the data lives outside the support schema and a ledger or commerce adapter must supply it; `direct` is read here.
 */
export const DOC13_COVERAGE = Object.freeze({
  provider_submissions_with_missing_job_ids: { via: "case", monitors: ["stalled_open_cases", "provider_submission_missing_job_id"] },
  unpersisted_delivered_artifacts: { via: "case", monitors: ["stalled_open_cases", "unpersisted_delivered_artifact"] },
  orphaned_reservations: { via: "port", monitors: ["orphaned_reservations"] },
  repeated_quote_authorization: { via: "port", monitors: ["repeated_quote_authorization"] },
  partial_delivery: { via: "case", monitors: ["stalled_open_cases"] },
  lost_qualification_after_purchase: { via: "case", monitors: ["stalled_open_cases"] },
  stale_case_notifications: { via: "direct", monitors: ["stale_notices"] },
  escalation_overdue_against_approved_sla: { via: "direct", monitors: ["overdue_cases"] },
  double_grant: { via: "port", monitors: ["double_grant"] },
  failed_remedy: { via: "direct", monitors: ["remedy_not_executed"] },
} as const);

/** One redacted finding. `detail` is a short lowercase code (a case kind, a remedy kind, an orphan class); `since` is the instant the condition is dated from. */
export interface MonitorFinding {
  readonly monitor: MonitorName; readonly code: string; readonly caseId: string | null; readonly correlationId: string | null;
  readonly storefrontId: string | null; readonly detail: string | null; readonly since: string | null;
}
const finding = (monitor: MonitorName, fields: Partial<Omit<MonitorFinding, "monitor">> & { readonly code: string }): MonitorFinding =>
  Object.freeze({ monitor, code: fields.code, caseId: fields.caseId ?? null, correlationId: fields.correlationId ?? null, storefrontId: fields.storefrontId ?? null, detail: fields.detail ?? null, since: fields.since ?? null });

export type MonitorFailure = "INVALID_REQUEST" | "UNAVAILABLE";
export type FinderResult =
  | { readonly ok: true; readonly truncated: boolean; readonly findings: readonly MonitorFinding[] }
  | { readonly ok: false; readonly code: MonitorFailure };
/** The monitor could not judge: no port, no approved policy in force, or an unset founder value. It is NOT a clean result. */
export interface NotConfigured { readonly ok: true; readonly notConfigured: true }
const NOT_CONFIGURED: NotConfigured = Object.freeze({ ok: true as const, notConfigured: true as const });
const fail = (code: MonitorFailure): { readonly ok: false; readonly code: MonitorFailure } => Object.freeze({ ok: false as const, code });
const done = (findings: readonly MonitorFinding[], truncated: boolean): FinderResult => Object.freeze({ ok: true as const, truncated, findings: Object.freeze([...findings]) });

// ---- input ------------------------------------------------------------------------------------------------------------------------------------

const QuerySchema = z.object({
  asOf: InstantSchema, windowStart: InstantSchema, olderThan: InstantSchema, limit: PageLimitSchema, storefrontId: SupportStorefrontIdV1Schema.nullable().default(null),
  /** Optional caller deadline for each direct read (statement and lock timeout, milliseconds). No default: unset means the database role's own setting applies. */
  timeoutMs: z.number().int().min(1).max(2_147_483_647).nullable().default(null),
}).strict().refine(value => value.windowStart.getTime() <= value.olderThan.getTime() && value.olderThan.getTime() <= value.asOf.getTime(), "windowStart <= olderThan <= asOf");
export type MonitorQuery = z.input<typeof QuerySchema>;

// ---- the read-only transaction ----------------------------------------------------------------------------------------------------------------

/**
 * Runs `work` on one connection inside BEGIN READ ONLY and always ROLLBACKs: a monitor can neither write nor leave a transaction open. Never COMMITs.
 * With a caller `timeoutMs` the statement and lock timeouts are set for this transaction only (set_config is a SELECT). A connection that failed to
 * begin or to roll back is destroyed, not returned to the pool. Ports are NOT bounded here: the caller wraps a port in its own deadline.
 */
async function readOnly<T>(db: Pool, timeoutMs: number | null, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  let broken = false;
  try {
    try { await client.query("BEGIN READ ONLY"); } catch (error) { broken = true; throw error; }
    try {
      if (timeoutMs !== null) await client.query("SELECT set_config('statement_timeout', $1::text, true), set_config('lock_timeout', $1::text, true)", [String(timeoutMs)]);
      return await work(client);
    } finally { await client.query("ROLLBACK").catch(() => { broken = true; }); }
  } finally { client.release(broken ? true : undefined); }
}
const failureOf = (error: unknown) => fail(isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE");

// ---- 1. the SA3 invariant checker -------------------------------------------------------------------------------------------------------------

const InvariantRowSchema = z.object({ case_id: z.guid(), invariant: CodeSchema }).strict();
/**
 * Cases whose recorded state, revision, event chain, assignee or audit link disagree (`support_case_invariant_violations`, SA3). A FULL read of the cases and
 * events (the function takes no window), so a caller that runs it on a timer must choose its own cadence; `windowStart` and `olderThan` are not applied here.
 */
export async function findInvariantViolations(db: Pool, input: MonitorQuery): Promise<FinderResult> {
  const parsed = QuerySchema.safeParse(input);
  if (!parsed.success) return fail("INVALID_REQUEST");
  const { limit, timeoutMs } = parsed.data;
  try {
    const rows = await readOnly(db, timeoutMs, async client => (await client.query<Record<string, unknown>>(
      "SELECT v_case_id AS case_id, v_invariant AS invariant FROM vynvori_support.support_case_invariant_violations() ORDER BY v_case_id, v_invariant LIMIT $1::integer", [limit + 1])).rows);
    const out: MonitorFinding[] = [];
    for (const raw of rows) {
      const row = InvariantRowSchema.safeParse(raw);
      if (!row.success) return fail("UNAVAILABLE");
      out.push(finding("invariant_violations", { code: "case_invariant_violated", caseId: row.data.case_id, detail: row.data.invariant }));
    }
    return done(out.slice(0, limit), out.length > limit);
  } catch (error) { return failureOf(error); }
}

// ---- 2. provider_unknown closed without a reconciliation decision (SA8 L2) ---------------------------------------------------------------------

const CaseRowSchema = z.object({ case_id: z.guid(), storefront_id: SupportStorefrontIdV1Schema, kind: SupportCaseKindV1Schema, state: SupportCaseStateV1Schema, since: z.string().min(1) }).strict();
const CLOSED_UNKNOWN_SQL = `SELECT c.case_id, c.storefront_id, c.kind, c.state, vynvori_support.support_ts(c.updated_at) AS since
  FROM vynvori_support.support_cases c
  WHERE c.kind = 'provider_unknown' AND c.state = ANY (vynvori_support.support_case_terminal_states())
    AND c.created_at >= $1::timestamptz AND c.created_at <= $2::timestamptz AND ($3::text IS NULL OR c.storefront_id = $3::text)
    AND NOT EXISTS (SELECT 1 FROM vynvori_support.reconciliation_decisions d WHERE d.case_id = c.case_id)
  ORDER BY c.created_at, c.case_id LIMIT $4::integer`;
/**
 * A provider_unknown case holds a ledger reservation or promo claim; since support 0007 it closes only through the reconciliation approval, which writes a
 * decision. A closed provider_unknown case with NO decision was closed through the older generic transition (before 0007): its hold may be stranded. 0007
 * neither detects nor repairs it, so this is the read-only detector (a human acts through the runbook; nothing here resolves anything).
 */
export async function findUnknownHoldClosedWithoutDecision(db: Pool, input: MonitorQuery): Promise<FinderResult> {
  const parsed = QuerySchema.safeParse(input);
  if (!parsed.success) return fail("INVALID_REQUEST");
  const q = parsed.data;
  try {
    const rows = await readOnly(db, q.timeoutMs, async client => (await client.query<Record<string, unknown>>(CLOSED_UNKNOWN_SQL, [q.windowStart.toISOString(), q.olderThan.toISOString(), q.storefrontId, q.limit + 1])).rows);
    const out: MonitorFinding[] = [];
    for (const raw of rows) {
      const row = CaseRowSchema.safeParse(raw);
      if (!row.success) return fail("UNAVAILABLE");
      out.push(finding("unknown_hold_closed_without_decision", { code: "closed_without_reconciliation_decision", caseId: row.data.case_id, storefrontId: row.data.storefront_id, detail: row.data.state, since: row.data.since }));
    }
    return done(out.slice(0, q.limit), out.length > q.limit);
  } catch (error) { return failureOf(error); }
}

// ---- 3. stalled open cases (the case-backed doc 13 monitors) ---------------------------------------------------------------------------------

const STALLED_SQL = `SELECT c.case_id, c.storefront_id, c.kind, c.state, vynvori_support.support_ts(c.created_at) AS since
  FROM vynvori_support.support_cases c
  WHERE NOT (c.state = ANY (vynvori_support.support_case_terminal_states()))
    AND c.created_at >= $1::timestamptz AND c.created_at <= $2::timestamptz AND ($3::text IS NULL OR c.storefront_id = $3::text)
    AND ($5::text[] IS NULL OR c.kind = ANY ($5::text[]))
  ORDER BY c.created_at, c.case_id LIMIT $4::integer`;
const KindsSchema = z.array(SupportCaseKindV1Schema).min(1).nullable();
/**
 * Cases that are still not closed after the caller's age cut-off (`olderThan`; no default). The facts doc 13 lists (a submission with no job id, a delivered
 * artifact that was not persisted, a partial 0/3 to 2/3 delivery, a lost qualification after purchase, a quarantine awaiting review) each OPEN a support case
 * (SA3: the observer that detects the fact is M6b and the ledger's; M8a takes it as input), so a case that stays open is the alarm. `kinds` narrows to some
 * case kinds (null or absent: all). `detail` is the case kind. Owner, assignee and evidence are never read.
 */
export async function findStalledOpenCases(db: Pool, input: MonitorQuery & { readonly kinds?: readonly SupportCaseKindV1[] | null }): Promise<FinderResult> {
  const { kinds: rawKinds, ...rest } = input ?? ({} as never);
  const query = QuerySchema.safeParse(rest);
  const kinds = KindsSchema.safeParse(rawKinds ?? null);
  if (!query.success || !kinds.success) return fail("INVALID_REQUEST");
  const q = query.data;
  try {
    const rows = await readOnly(db, q.timeoutMs, async client => (await client.query<Record<string, unknown>>(STALLED_SQL, [q.windowStart.toISOString(), q.olderThan.toISOString(), q.storefrontId, q.limit + 1, kinds.data])).rows);
    const out: MonitorFinding[] = [];
    for (const raw of rows) {
      const row = CaseRowSchema.safeParse(raw);
      if (!row.success) return fail("UNAVAILABLE");
      out.push(finding("stalled_open_cases", { code: "open_case_past_cutoff", caseId: row.data.case_id, storefrontId: row.data.storefront_id, detail: row.data.kind, since: row.data.since }));
    }
    return done(out.slice(0, q.limit), out.length > q.limit);
  } catch (error) { return failureOf(error); }
}

// ---- 4. remedies authorized and never executed -------------------------------------------------------------------------------------------------

/**
 * The execution states the remedy journal can hold TODAY. A later journal that widens `remedy_execution_states.status` (a live executor, a `failed` state) MUST
 * extend `findRemedyNotExecuted` in the same change: a static test fails when the status constraint is redefined without this module changing.
 */
export const REMEDY_STATES_KNOWN = Object.freeze(["authorized"] as const);
const RemedyRowSchema = z.object({ case_id: z.guid(), storefront_id: SupportStorefrontIdV1Schema, remedy_kind: z.enum(["credit_adjustment", "monetary_refund", "replacement_service"]), status: z.string().nullable(), since: z.string().min(1) }).strict();
const REMEDY_SQL = `SELECT r.case_id, r.storefront_id, r.remedy_kind, st.status, vynvori_support.support_ts(r.created_at) AS since
  FROM vynvori_support.remedy_decisions r
  LEFT JOIN LATERAL (SELECT s.status FROM vynvori_support.remedy_execution_states s WHERE s.remedy_decision_id = r.remedy_decision_id ORDER BY s.seq DESC LIMIT 1) st ON true
  WHERE r.created_at >= $1::timestamptz AND r.created_at <= $2::timestamptz AND ($3::text IS NULL OR r.storefront_id = $3::text)
    AND (st.status IS NULL OR st.status = 'authorized')
  ORDER BY r.created_at, r.case_id LIMIT $4::integer`;
/**
 * A remedy decision whose latest execution state is still `authorized` (or that has no state row at all, which no command can produce) at the caller's age
 * cut-off. There is no live executor in M8a, so today every authorized remedy is "not executed" by design: this lists them for a human, it does not call a
 * failure what is an absence. `detail` is the remedy kind; no amount, order line, refund or credit figure is read.
 */
export async function findRemedyNotExecuted(db: Pool, input: MonitorQuery): Promise<FinderResult> {
  const parsed = QuerySchema.safeParse(input);
  if (!parsed.success) return fail("INVALID_REQUEST");
  const q = parsed.data;
  try {
    const rows = await readOnly(db, q.timeoutMs, async client => (await client.query<Record<string, unknown>>(REMEDY_SQL, [q.windowStart.toISOString(), q.olderThan.toISOString(), q.storefrontId, q.limit + 1])).rows);
    const out: MonitorFinding[] = [];
    for (const raw of rows) {
      const row = RemedyRowSchema.safeParse(raw);
      if (!row.success) return fail("UNAVAILABLE");
      out.push(finding("remedy_not_executed", { code: row.data.status === null ? "remedy_decision_without_state" : "remedy_authorized_not_executed", caseId: row.data.case_id, storefrontId: row.data.storefront_id, detail: row.data.remedy_kind, since: row.data.since }));
    }
    return done(out.slice(0, q.limit), out.length > q.limit);
  } catch (error) { return failureOf(error); }
}

// ---- 5. promo decisions the claim never applied (SA7 I2) --------------------------------------------------------------------------------------

/**
 * Whether the promo claim moved after a reconciliation decision. The claim lives in the ledger, which this module does not import: a promo adapter answers, from
 * the decision ids it is handed, WHICH ones the claim applied (cited `decision_id`). The adapter does not exist yet (SA13 / the ledger lane).
 */
export interface PromoApplicationPort { appliedAmong(decisionIds: readonly string[]): Promise<readonly string[]> }
const PromoRowSchema = z.object({ decision_id: z.guid(), case_id: z.guid(), storefront_id: SupportStorefrontIdV1Schema, operation_id: IdSchema, since: z.string().min(1) }).strict();
const PROMO_SQL = `SELECT d.decision_id, d.case_id, d.storefront_id, d.operation_id, vynvori_support.support_ts(d.created_at) AS since
  FROM vynvori_support.reconciliation_decisions d
  WHERE d.subject_kind = 'promo_claim' AND d.created_at >= $1::timestamptz AND d.created_at <= $2::timestamptz AND ($3::text IS NULL OR d.storefront_id = $3::text)
  ORDER BY d.created_at, d.decision_id LIMIT $4::integer`;
/**
 * The case closes when a promo-claim reconciliation is approved, but the claim itself moves only when the system path applies it citing the decision (SA7).
 * Decisions inside the window whose id the promo port does not report as applied are listed. A port that fails or answers an id this query did not ask
 * about makes the monitor `unavailable`: an unknowable answer is never treated as "applied".
 */
export async function findPromoDecisionsNotApplied(db: Pool, port: PromoApplicationPort, input: MonitorQuery): Promise<FinderResult> {
  const parsed = QuerySchema.safeParse(input);
  if (!parsed.success || typeof port?.appliedAmong !== "function") return fail("INVALID_REQUEST");
  const q = parsed.data;
  const candidates: z.infer<typeof PromoRowSchema>[] = [];
  try {
    const rows = await readOnly(db, q.timeoutMs, async client => (await client.query<Record<string, unknown>>(PROMO_SQL, [q.windowStart.toISOString(), q.olderThan.toISOString(), q.storefrontId, q.limit + 1])).rows);
    for (const raw of rows) {
      const row = PromoRowSchema.safeParse(raw);
      if (!row.success) return fail("UNAVAILABLE");
      candidates.push(row.data);
    }
  } catch (error) { return failureOf(error); }
  const page = candidates.slice(0, q.limit);
  if (page.length === 0) return done([], false);
  try {
    const answer = z.array(z.guid()).safeParse(await port.appliedAmong(page.map(row => row.decision_id)));
    const asked = new Set(page.map(row => row.decision_id));
    if (!answer.success || answer.data.some(id => !asked.has(id))) return fail("UNAVAILABLE");
    const applied = new Set(answer.data);
    const out = page.filter(row => !applied.has(row.decision_id)).map(row => finding("promo_decision_not_applied",
      { code: "promo_decision_not_applied", caseId: row.case_id, storefrontId: row.storefront_id, correlationId: row.operation_id, since: row.since }));
    return done(out, candidates.length > q.limit);
  } catch { return fail("UNAVAILABLE"); }
}

// ---- 6 and 7. the SA4 and SA5 finders, reused -----------------------------------------------------------------------------------------------

/**
 * Escalation overdue against an APPROVED SLA. With no approved policy version in force at `asOf` there is no deadline to be overdue against, so the answer is
 * `notConfigured` (not "none overdue"). Reuses `findOverdueCases` unchanged: a full read of the cases (documented in ADR-0027, SA12 section).
 */
export async function findOverdueAgainstApprovedPolicy(db: Pool, input: MonitorQuery): Promise<FinderResult | NotConfigured> {
  const parsed = QuerySchema.safeParse(input);
  if (!parsed.success) return fail("INVALID_REQUEST");
  const q = parsed.data;
  const policy = await getPolicyInForce(db, { at: q.asOf });
  if (!policy.ok) return fail(policy.code);
  // A version may be approved with only one of the ten numbers set (SA4 needs at least one). With neither clock number set no deadline exists for any case,
  // so "checked, nothing overdue" would be a false all-clear: it is unchecked. With one set, only the kind that number governs is judged (see the ADR).
  if (!policy.inForce || (policy.policy.firstResponseSeconds === null && policy.policy.maxHoldSeconds === null)) return NOT_CONFIGURED;
  const report = await findOverdueCases(db, { asOf: q.asOf, limit: q.limit, storefrontId: q.storefrontId });
  if (!report.ok) return fail(report.code);
  return done(report.overdue.map(item => finding("overdue_cases", { code: "deadline_overdue", caseId: item.caseId, storefrontId: item.storefrontId, detail: item.deadlineKind, since: item.dueAt })), report.truncated);
}

/**
 * Notices still unsent past the founder's stale cut-off (founder value 10, `staleNoticeSeconds` of the policy version in force). No policy in force, or the
 * value unset, is `notConfigured`: the stale finder never invents a cut-off.
 */
export async function findStaleNoticesAgainstPolicy(db: Pool, input: MonitorQuery): Promise<FinderResult | NotConfigured> {
  const parsed = QuerySchema.safeParse(input);
  if (!parsed.success) return fail("INVALID_REQUEST");
  const q = parsed.data;
  const policy = await getPolicyInForce(db, { at: q.asOf });
  if (!policy.ok) return fail(policy.code);
  if (!policy.inForce || policy.policy.staleNoticeSeconds === null) return NOT_CONFIGURED;
  const stale = await findStaleNotices(db, { asOf: q.asOf, cutoffSeconds: policy.policy.staleNoticeSeconds, limit: q.limit });
  if (!stale.ok) return fail(stale.code);
  if (!stale.configured) return NOT_CONFIGURED;
  const out = stale.items.filter(item => q.storefrontId === null || item.storefrontId === q.storefrontId).map(item => finding("stale_notices", { code: "notice_unsent_past_cutoff", caseId: item.caseId, storefrontId: item.storefrontId, detail: item.templateKey }));
  return done(out.slice(0, q.limit), stale.items.length >= q.limit);
}

// ---- external (port) monitors -------------------------------------------------------------------------------------------------------------

/** What a ledger or commerce adapter may hand back. Extra keys are stripped (a user id or an email never reaches a report); a malformed id or code fails the monitor. */
export interface ExternalFindingInput { readonly correlationId: string; readonly detail: string; readonly observedAt?: string | null }
export interface ExternalFindingPort {
  find(query: { readonly asOf: Date; readonly olderThan: Date; readonly limit: number }): Promise<{ readonly findings: readonly ExternalFindingInput[]; readonly truncated: boolean }>;
}
const ExternalFindingSchema = z.object({ correlationId: IdSchema, detail: CodeSchema, observedAt: IsoSchema.nullable().optional() });
const ExternalAnswerSchema = z.object({ findings: z.array(ExternalFindingSchema), truncated: z.boolean() });

async function readExternal(monitor: MonitorName, code: string, port: ExternalFindingPort | undefined, input: MonitorQuery): Promise<FinderResult | NotConfigured> {
  const parsed = QuerySchema.safeParse(input);
  if (!parsed.success) return fail("INVALID_REQUEST");
  if (port === undefined) return NOT_CONFIGURED;
  if (port === null || typeof port.find !== "function") return fail("INVALID_REQUEST");
  const q = parsed.data;
  try {
    const answer = ExternalAnswerSchema.safeParse(await port.find({ asOf: new Date(q.asOf), olderThan: new Date(q.olderThan), limit: q.limit }));
    if (!answer.success) return fail("UNAVAILABLE");
    const out = answer.data.findings.slice(0, q.limit).map(item => finding(monitor, { code, correlationId: item.correlationId, detail: item.detail, since: item.observedAt ?? null }));
    return done(out, answer.data.truncated || answer.data.findings.length > q.limit);
  } catch { return fail("UNAVAILABLE"); }
}

/** Orphaned reservations through the existing orphan finder port (SA7): operation id and class only; the reservation and user ids are not carried. */
export async function findOrphanedReservationsViaPort(port: OrphanFinderPort | undefined, input: MonitorQuery): Promise<FinderResult | NotConfigured> {
  const parsed = QuerySchema.safeParse(input);
  if (!parsed.success) return fail("INVALID_REQUEST");
  if (port === undefined) return NOT_CONFIGURED;
  if (port === null || typeof port.findOrphans !== "function") return fail("INVALID_REQUEST");
  const q = parsed.data;
  try {
    const report = await port.findOrphans(new Date(q.olderThan));
    const items = z.array(z.object({ operationId: IdSchema, orphanClass: CodeSchema })).safeParse(report.orphans);
    if (!items.success || typeof report.truncated !== "boolean") return fail("UNAVAILABLE");
    const out = items.data.slice(0, q.limit).map(item => finding("orphaned_reservations", { code: "reservation_orphaned", correlationId: item.operationId, detail: item.orphanClass }));
    return done(out, report.truncated || items.data.length > q.limit);
  } catch { return fail("UNAVAILABLE"); }
}

// ---- the suite ----------------------------------------------------------------------------------------------------------------------------

export interface MonitorPorts {
  readonly orphanFinder?: OrphanFinderPort | undefined;
  readonly promoApplication?: PromoApplicationPort | undefined;
  readonly providerSubmissionMissingJobId?: ExternalFindingPort | undefined;
  readonly unpersistedDeliveredArtifact?: ExternalFindingPort | undefined;
  readonly repeatedQuoteAuthorization?: ExternalFindingPort | undefined;
  readonly doubleGrant?: ExternalFindingPort | undefined;
}

/**
 * What each monitor actually covered, so a clean-looking answer is read with its reach: `windowed` monitors saw only cases created in
 * [windowStart, olderThan]; `storefrontScoped` monitors honour `storefrontId`, the others always cover every storefront.
 */
export const MONITOR_REACH: Readonly<Record<MonitorName, { readonly windowed: boolean; readonly storefrontScoped: boolean }>> = Object.freeze({
  invariant_violations: { windowed: false, storefrontScoped: false }, unknown_hold_closed_without_decision: { windowed: true, storefrontScoped: true },
  stalled_open_cases: { windowed: true, storefrontScoped: true }, remedy_not_executed: { windowed: true, storefrontScoped: true },
  promo_decision_not_applied: { windowed: true, storefrontScoped: true }, overdue_cases: { windowed: false, storefrontScoped: true }, stale_notices: { windowed: false, storefrontScoped: true },
  orphaned_reservations: { windowed: false, storefrontScoped: false }, provider_submission_missing_job_id: { windowed: false, storefrontScoped: false },
  unpersisted_delivered_artifact: { windowed: false, storefrontScoped: false }, repeated_quote_authorization: { windowed: false, storefrontScoped: false }, double_grant: { windowed: false, storefrontScoped: false },
});
export type MonitorOutcome =
  | { readonly status: "checked"; readonly truncated: boolean; readonly windowed: boolean; readonly storefrontScoped: boolean; readonly findings: readonly MonitorFinding[] }
  | { readonly status: "not_configured" }
  | { readonly status: "unavailable" };
const outcomeOf = (name: MonitorName, result: FinderResult | NotConfigured): MonitorOutcome => {
  if ("notConfigured" in result) return Object.freeze({ status: "not_configured" as const });
  if (!result.ok) return Object.freeze({ status: "unavailable" as const });
  return Object.freeze({ status: "checked" as const, truncated: result.truncated, ...MONITOR_REACH[name], findings: result.findings });
};

export interface MonitorReport {
  readonly asOf: string;
  /** True only when EVERY monitor was `checked`. False means at least one did not look: an empty finding list is then "unchecked", not "all clear". */
  readonly complete: boolean;
  readonly findingCount: number;
  /** True when any checked monitor's page was cut: its list is then incomplete. Independent of `complete`. */
  readonly anyTruncated: boolean;
  /** The window, cut-off and storefront the caller asked for, echoed so an empty list is read against what was covered (see each monitor's `windowed` and `storefrontScoped`). */
  readonly window: { readonly windowStart: string; readonly olderThan: string; readonly storefrontId: string | null };
  readonly monitors: Readonly<Record<MonitorName, MonitorOutcome>>;
}
export type MonitorReportResult = { readonly ok: true; readonly report: MonitorReport } | { readonly ok: false; readonly code: "INVALID_REQUEST" };

/**
 * Runs every monitor once, report-only; one failure never hides another (each is isolated: `unavailable` for that monitor only). Nothing is scheduled,
 * retried, sent or acted on. The caller owns when it runs, how often, and where a finding goes (founder operations action).
 */
export async function runSupportMonitors(db: Pool, ports: MonitorPorts, input: MonitorQuery): Promise<MonitorReportResult> {
  const parsed = QuerySchema.safeParse(input);
  if (!parsed.success) return Object.freeze({ ok: false as const, code: "INVALID_REQUEST" as const });
  const q = parsed.data;
  const guarded = async (name: MonitorName, run: () => Promise<FinderResult | NotConfigured>): Promise<MonitorOutcome> => {
    try { return outcomeOf(name, await run()); } catch { return Object.freeze({ status: "unavailable" as const }); }
  };
  const promo = ports.promoApplication;
  const monitors: Record<MonitorName, MonitorOutcome> = {
    invariant_violations: await guarded("invariant_violations", () => findInvariantViolations(db, q)),
    unknown_hold_closed_without_decision: await guarded("unknown_hold_closed_without_decision", () => findUnknownHoldClosedWithoutDecision(db, q)),
    stalled_open_cases: await guarded("stalled_open_cases", () => findStalledOpenCases(db, q)),
    remedy_not_executed: await guarded("remedy_not_executed", () => findRemedyNotExecuted(db, q)),
    promo_decision_not_applied: await guarded("promo_decision_not_applied", async () => (promo === undefined ? NOT_CONFIGURED : findPromoDecisionsNotApplied(db, promo, q))),
    overdue_cases: await guarded("overdue_cases", () => findOverdueAgainstApprovedPolicy(db, q)),
    stale_notices: await guarded("stale_notices", () => findStaleNoticesAgainstPolicy(db, q)),
    orphaned_reservations: await guarded("orphaned_reservations", () => findOrphanedReservationsViaPort(ports.orphanFinder, q)),
    provider_submission_missing_job_id: await guarded("provider_submission_missing_job_id", () => readExternal("provider_submission_missing_job_id", "provider_submission_missing_job_id", ports.providerSubmissionMissingJobId, q)),
    unpersisted_delivered_artifact: await guarded("unpersisted_delivered_artifact", () => readExternal("unpersisted_delivered_artifact", "delivered_artifact_not_persisted", ports.unpersistedDeliveredArtifact, q)),
    repeated_quote_authorization: await guarded("repeated_quote_authorization", () => readExternal("repeated_quote_authorization", "quote_authorized_repeatedly", ports.repeatedQuoteAuthorization, q)),
    double_grant: await guarded("double_grant", () => readExternal("double_grant", "grant_applied_twice", ports.doubleGrant, q)),
  };
  const all = MONITOR_NAMES.map(name => monitors[name]);
  const findingCount = all.reduce((sum, outcome) => sum + (outcome.status === "checked" ? outcome.findings.length : 0), 0);
  return Object.freeze({ ok: true as const, report: Object.freeze({ asOf: q.asOf.toISOString(), complete: all.every(outcome => outcome.status === "checked"), findingCount,
    anyTruncated: all.some(outcome => outcome.status === "checked" && outcome.truncated), window: Object.freeze({ windowStart: q.windowStart.toISOString(), olderThan: q.olderThan.toISOString(), storefrontId: q.storefrontId }), monitors: Object.freeze(monitors) }) });
}
