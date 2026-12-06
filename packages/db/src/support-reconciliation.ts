import "server-only";
import type { Pool } from "pg";
import { z } from "zod";
import { canMarkOperationDelivered, canMarkReceiptSettled } from "@vynvori/contracts";
import { TransitionEvidenceV1Schema, type ProviderOutcomeEvidencePort } from "@vynvori/contracts/ledger-internal";
import { ReconciliationOutcomeV1Schema, SupportStorefrontIdV1Schema, type ReconciliationOutcomeV1 } from "@vynvori/contracts/support-internal";

/**
 * M8a SA7 hold reconciliation, support side (ADR-0027 D5 and D6, ADR-0027 "M8a SA7" section; migration support 0006). Library. Exactly one app
 * module imports it, the reviewed SA10c runtime `apps/web/src/server/support-runtime.ts` (a static test enforces that), and it wires NO provider-outcome evidence port.
 *
 * Two staff commands resolve ONE reconciliation hold, and only with one of the two authoritative outcomes of doc 22
 * (`reconciled_delivered`, `reconciled_uncharged_failure`):
 *   `proposeReconciliation`  staff A records the outcome and the provider-evidence reference the server-side port returns;
 *   `approveReconciliation`  staff B, a DIFFERENT person, re-presents the evidence; if it is unchanged the database, in ONE statement,
 *                            authorizes B, calls the ONE narrow ledger definer function, closes the case and writes the decision.
 * `escalateReconciliation` records that a human cannot resolve the hold from evidence; it changes nothing else (the hold stays).
 * Two approvers are always required (plan Q4 default; no relaxation exists). There is no timer, sweeper, retry or default outcome anywhere:
 * absent evidence, an absent port, an unexpected answer or any failure leaves the hold exactly where it was.
 *
 * What these commands accept: the actor's profile id (verified issuer + subject, never an email), the case, the subject id, the proposal
 * id and an outcome NAME. They never accept an amount, a ledger state, a time or a user id: the database reads the owner and the operation
 * id from the case row and the ledger reads the amounts from the held reservation.
 *
 * `db` must be a Pool (autocommit): the staff audit row is written inside the same statement and must survive a refused command. Any other
 * database failure returns `UNAVAILABLE`; nothing here retries and the raw driver error is dropped on purpose. The step-up maximum age
 * is the deployment's founder value (`M8A_STAFF_STEP_UP_MAX_AGE_SECONDS`, parsed by `parseStaffStepUpMaxAge` in `./support-staff`);
 * `undefined` means "not configured" and every resolving command is DENIED.
 *
 * HONEST LIMIT: the port is read BEFORE the database authorizes the call (the grant is checked in the same statement as the effect, never
 * as a separate token). A port read has no side effect and no provider call; route-level rate limits (SA10) bound it. The ledger and this
 * journal cannot re-verify the evidence; they bind WHO decided (two granted, distinct, step-up-fresh staff) to WHAT (subject, outcome, the
 * evidence reference, unchanged between the two steps).
 */

const INT4_MAX = 2_147_483_647;
const UuidSchema = z.guid().refine(value => value === value.toLowerCase(), "uuid must be lowercase");
const KeySchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const OperationIdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const ReasonSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const PositiveIntSchema = z.number().int().min(1).max(INT4_MAX);
/** Technical bound shared with the database CHECK; not a business value. */
const MAX_EVIDENCE_REF = 512;
/** A step-up time must name its zone (Z or an offset), so a server in another zone cannot shift it; null means "no step-up" (DENIED). */
const StepUpAtSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/).refine(value => !Number.isNaN(Date.parse(value)), "invalid time").nullable();
/** A database "data exception" (class 22: bad value, out of range, NUL) is the caller's malformed input; anything else is an outage. */
const isMalformed = (error: unknown) => /^22/.test(String((error as { code?: unknown }).code ?? ""));
const SubjectKindSchema = z.enum(["reservation", "promo_claim"]);
const EvidenceKindSchema = z.enum(["persisted_delivered", "verified_zero_charge_failure"]);

export type ReconciliationEvidenceKind = z.infer<typeof EvidenceKindSchema>;
export type ReconciliationSubjectKind = z.infer<typeof SubjectKindSchema>;

/** Codes a caller may see. A staff denial is always `DENIED` (the precise reason is only in the audit row). */
export const RECONCILIATION_CODES = Object.freeze([
  "OK", "DENIED", "NOT_FOUND", "NOT_RECONCILIATION_CASE", "CASE_CLOSED", "STALE_REVISION", "NOT_RECONCILING", "OPERATION_MISMATCH", "EVIDENCE_REQUIRED", "EVIDENCE_CHANGED",
  "EVIDENCE_INVALID", "PROPOSAL_NOT_FOUND", "SAME_APPROVER", "PROPOSER_NOT_ACTIVE", "IDEMPOTENCY_CONFLICT", "LEDGER_IDEMPOTENCY_CONFLICT", "SUBJECT_NOT_FOUND", "INVALID_TRANSITION", "DUPLICATE_CAUSE",
  "ALREADY_ESCALATED", "INVALID_REQUEST", "UNAVAILABLE",
] as const);
export type ReconciliationCode = (typeof RECONCILIATION_CODES)[number];
type FailureCode = Exclude<ReconciliationCode, "OK">;
export type ReconciliationFailure = { readonly ok: false; readonly code: FailureCode; readonly currentRevision?: number; readonly escalationId?: string };
const fail = (code: FailureCode): ReconciliationFailure => Object.freeze({ ok: false as const, code });
/** The codes the database itself returns (INVALID_REQUEST and UNAVAILABLE are decided here). */
const DATABASE_FAILURE_CODES = ["DENIED", "NOT_FOUND", "NOT_RECONCILIATION_CASE", "CASE_CLOSED", "STALE_REVISION", "NOT_RECONCILING", "OPERATION_MISMATCH", "EVIDENCE_REQUIRED", "EVIDENCE_CHANGED",
  "EVIDENCE_INVALID", "PROPOSAL_NOT_FOUND", "SAME_APPROVER", "PROPOSER_NOT_ACTIVE", "IDEMPOTENCY_CONFLICT", "LEDGER_IDEMPOTENCY_CONFLICT", "SUBJECT_NOT_FOUND", "INVALID_TRANSITION", "DUPLICATE_CAUSE",
  "ALREADY_ESCALATED", "UNAVAILABLE"] as const;
const FailureRowSchema = z.object({ ok: z.literal(false), code: z.enum(DATABASE_FAILURE_CODES), currentRevision: PositiveIntSchema.optional(), escalationId: z.guid().optional() }).strict();
function failureOf(row: z.infer<typeof FailureRowSchema>): ReconciliationFailure {
  return Object.freeze({ ok: false as const, code: row.code, ...(row.currentRevision === undefined ? {} : { currentRevision: row.currentRevision }),
    ...(row.escalationId === undefined ? {} : { escalationId: row.escalationId }) });
}

export interface ReconciliationConfig {
  /** Required on purpose, so a caller cannot forget it. `undefined` is allowed and means "not configured": every resolving command is DENIED. */
  readonly stepUpMaxAgeSeconds: number | undefined;
}
export interface ReconciliationDeps {
  /** Plane B truth for the operation. Absent means deny: no proposal and no approval is ever recorded without evidence it returns. */
  readonly providerEvidence: ProviderOutcomeEvidencePort | undefined;
}
const stepUpOk = (value: number | undefined) => value === undefined || (Number.isInteger(value) && value >= 1 && value <= INT4_MAX);

/**
 * Asks the port for provider evidence of THIS operation and re-validates it before any SQL: it must be the transition the outcome needs
 * and must pass the contract guards (a delivery needs the verified manifest hash and owner and rights). Absent port, no evidence, evidence
 * of another operation, the wrong kind, or a port that throws all yield null: the database then answers EVIDENCE_REQUIRED and the hold
 * stays. A provider invoice, a cost message or an operator's assertion is not an input here at all. Never retries the port or the provider.
 */
async function evidenceFromPort(port: ProviderOutcomeEvidencePort | undefined, operationId: string, expected: ReconciliationOutcomeV1 | null): Promise<{ kind: ReconciliationEvidenceKind; ref: string } | null> {
  if (!port || typeof port.evidenceFor !== "function") return null;
  let raw: unknown;
  try { raw = await port.evidenceFor(operationId); } catch { return null; }
  const parsed = TransitionEvidenceV1Schema.safeParse(raw);
  if (!parsed.success || parsed.data.operationId !== operationId || parsed.data.evidenceRef.length < 1 || parsed.data.evidenceRef.length > MAX_EVIDENCE_REF) return null;
  const evidence = parsed.data;
  if (evidence.transition === "settle") {
    if (expected === "reconciled_uncharged_failure") return null;
    if (!canMarkReceiptSettled(evidence.evidenceKind) || !canMarkOperationDelivered({ providerStatus: evidence.evidenceKind, hasVerifiedManifestHash: evidence.hasVerifiedManifestHash, ownerAndRightsVerified: evidence.ownerAndRightsVerified })) return null;
    return { kind: "persisted_delivered", ref: evidence.evidenceRef };
  }
  if (evidence.transition === "release") {
    if (expected === "reconciled_delivered") return null;
    return { kind: "verified_zero_charge_failure", ref: evidence.evidenceRef };
  }
  return null;
}

// ---- propose ----------------------------------------------------------------------------------------------------------------------
const ProposeSchema = z.object({
  actorProfileId: UuidSchema, caseId: UuidSchema, storefrontId: SupportStorefrontIdV1Schema, subjectKind: SubjectKindSchema, subjectId: UuidSchema,
  outcome: ReconciliationOutcomeV1Schema, operationId: OperationIdSchema, expectedRevision: PositiveIntSchema, commandKey: KeySchema, stepUpAt: StepUpAtSchema,
  correlationId: KeySchema.nullable().default(null),
}).strict();
export type ProposeReconciliationInput = z.input<typeof ProposeSchema>;
const ProposeRowSchema = z.union([
  z.object({ ok: z.literal(true), code: z.literal("OK"), caseId: z.guid(), proposalId: z.guid(), outcome: ReconciliationOutcomeV1Schema, replayed: z.boolean() }).strict(),
  FailureRowSchema,
]);
export type ProposeReconciliationResult =
  | { readonly ok: true; readonly caseId: string; readonly proposalId: string; readonly outcome: ReconciliationOutcomeV1; readonly replayed: boolean }
  | ReconciliationFailure;

/**
 * Staff A proposes a resolution of the hold named by (`subjectKind`, `subjectId`) on a `provider_unknown` case that is `reconciling`.
 * Nothing moves. Needs `reconciliation:resolve` and a fresh step-up; the case owner can never be the actor. A replay under the same
 * `commandKey` returns the recorded proposal; a different payload under it is IDEMPOTENCY_CONFLICT.
 */
export async function proposeReconciliation(db: Pool, input: ProposeReconciliationInput, deps: ReconciliationDeps, config: ReconciliationConfig): Promise<ProposeReconciliationResult> {
  if (!stepUpOk(config.stepUpMaxAgeSeconds)) return fail("INVALID_REQUEST");
  const parsed = ProposeSchema.safeParse(input);
  if (!parsed.success) return fail("INVALID_REQUEST");
  const v = parsed.data;
  const evidence = await evidenceFromPort(deps.providerEvidence, v.operationId, v.outcome);
  try {
    const result = await db.query<{ r: unknown }>(
      "SELECT vynvori_support.support_reconciliation_propose($1::uuid,$2::uuid,$3::text,$4::text,$5::uuid,$6::text,$7::text,$8::text,$9::integer,$10::text,$11::timestamptz,$12::integer,$13::text) AS r",
      [v.actorProfileId, v.caseId, v.storefrontId, v.subjectKind, v.subjectId, v.outcome, v.operationId, evidence?.ref ?? null, v.expectedRevision, v.commandKey, v.stepUpAt, config.stepUpMaxAgeSeconds ?? null, v.correlationId],
    );
    const row = ProposeRowSchema.safeParse(result.rows[0]?.r);
    if (!row.success) return fail("UNAVAILABLE");
    const r = row.data;
    if (!r.ok) return failureOf(r);
    return Object.freeze({ ok: true as const, caseId: r.caseId, proposalId: r.proposalId, outcome: r.outcome, replayed: r.replayed });
  } catch (error) {
    return fail(isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE");
  }
}

// ---- approve ----------------------------------------------------------------------------------------------------------------------
const ApproveSchema = z.object({
  actorProfileId: UuidSchema, caseId: UuidSchema, storefrontId: SupportStorefrontIdV1Schema, proposalId: UuidSchema, operationId: OperationIdSchema,
  expectedRevision: PositiveIntSchema, commandKey: KeySchema, stepUpAt: StepUpAtSchema, correlationId: KeySchema.nullable().default(null),
}).strict();
export type ApproveReconciliationInput = z.input<typeof ApproveSchema>;
const ApproveRowSchema = z.union([
  z.object({ ok: z.literal(true), code: z.literal("OK"), caseId: z.guid(), state: z.enum(["resolved_upheld", "resolved_not_upheld"]), revision: PositiveIntSchema, decisionId: z.guid(),
    outcome: ReconciliationOutcomeV1Schema, replayed: z.boolean() }).strict()
    .refine(row => (row.outcome === "reconciled_delivered") === (row.state === "resolved_upheld"), "outcome and state disagree"),
  FailureRowSchema,
]);
export type ApproveReconciliationResult =
  | { readonly ok: true; readonly caseId: string; readonly state: "resolved_upheld" | "resolved_not_upheld"; readonly revision: number; readonly decisionId: string; readonly outcome: ReconciliationOutcomeV1; readonly replayed: boolean }
  | ReconciliationFailure;

/**
 * Staff B approves a proposal made by someone else. B names only the proposal: the outcome, the subject and the amounts come from the
 * proposal and the ledger. The port is read NOW; the evidence kind and reference must equal the proposal's, otherwise EVIDENCE_CHANGED and
 * nothing moves. On success ONE transaction resolves the hold in the ledger (hold_settle or hold_release), closes the case
 * (`resolved_upheld` for delivered, `resolved_not_upheld` for an uncharged failure) and records the decision. A replay under the same
 * `commandKey` answers from the record. Any ledger refusal (not held, wrong operation, decision already used) is a result code and
 * records nothing here.
 */
export async function approveReconciliation(db: Pool, input: ApproveReconciliationInput, deps: ReconciliationDeps, config: ReconciliationConfig): Promise<ApproveReconciliationResult> {
  if (!stepUpOk(config.stepUpMaxAgeSeconds)) return fail("INVALID_REQUEST");
  const parsed = ApproveSchema.safeParse(input);
  if (!parsed.success) return fail("INVALID_REQUEST");
  const v = parsed.data;
  const evidence = await evidenceFromPort(deps.providerEvidence, v.operationId, null);
  try {
    const result = await db.query<{ r: unknown }>(
      "SELECT vynvori_support.support_reconciliation_approve($1::uuid,$2::uuid,$3::text,$4::uuid,$5::text,$6::text,$7::text,$8::integer,$9::text,$10::timestamptz,$11::integer,$12::text) AS r",
      [v.actorProfileId, v.caseId, v.storefrontId, v.proposalId, v.operationId, evidence?.kind ?? null, evidence?.ref ?? null, v.expectedRevision, v.commandKey, v.stepUpAt, config.stepUpMaxAgeSeconds ?? null, v.correlationId],
    );
    const row = ApproveRowSchema.safeParse(result.rows[0]?.r);
    if (!row.success) return fail("UNAVAILABLE");
    const r = row.data;
    if (!r.ok) return failureOf(r);
    return Object.freeze({ ok: true as const, caseId: r.caseId, state: r.state, revision: r.revision, decisionId: r.decisionId, outcome: r.outcome, replayed: r.replayed });
  } catch (error) {
    return fail(isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE");
  }
}

// ---- escalate ---------------------------------------------------------------------------------------------------------------------
const EscalateSchema = z.object({
  actorProfileId: UuidSchema, caseId: UuidSchema, storefrontId: SupportStorefrontIdV1Schema, reasonCode: ReasonSchema, expectedRevision: PositiveIntSchema,
  commandKey: KeySchema, correlationId: KeySchema.nullable().default(null),
}).strict();
export type EscalateReconciliationInput = z.input<typeof EscalateSchema>;
const EscalateRowSchema = z.union([z.object({ ok: z.literal(true), code: z.literal("OK"), caseId: z.guid(), escalationId: z.guid(), replayed: z.boolean() }).strict(), FailureRowSchema]);
export type EscalateReconciliationResult = { readonly ok: true; readonly caseId: string; readonly escalationId: string; readonly replayed: boolean } | ReconciliationFailure;

/**
 * Records that this hold cannot be resolved from authoritative evidence and an operator must look (permission `case:escalate`, which the
 * support role holds). It changes no case state, calls no ledger function and moves nothing: the hold stays held. One escalation per case.
 */
export async function escalateReconciliation(db: Pool, input: EscalateReconciliationInput): Promise<EscalateReconciliationResult> {
  const parsed = EscalateSchema.safeParse(input);
  if (!parsed.success) return fail("INVALID_REQUEST");
  const v = parsed.data;
  try {
    const result = await db.query<{ r: unknown }>("SELECT vynvori_support.support_reconciliation_escalate($1::uuid,$2::uuid,$3::text,$4::text,$5::integer,$6::text,$7::text) AS r",
      [v.actorProfileId, v.caseId, v.storefrontId, v.reasonCode, v.expectedRevision, v.commandKey, v.correlationId]);
    const row = EscalateRowSchema.safeParse(result.rows[0]?.r);
    if (!row.success) return fail("UNAVAILABLE");
    const r = row.data;
    if (!r.ok) return failureOf(r);
    return Object.freeze({ ok: true as const, caseId: r.caseId, escalationId: r.escalationId, replayed: r.replayed });
  } catch (error) {
    return fail(isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE");
  }
}

// ---- staff read model ---------------------------------------------------------------------------------------------------------------
const ReadBase = { actorProfileId: UuidSchema, storefrontId: SupportStorefrontIdV1Schema, correlationId: KeySchema.nullable().default(null) };
const ReadCaseSchema = z.object({ ...ReadBase, caseId: UuidSchema }).strict();
export type ReadReconciliationCaseInput = z.input<typeof ReadCaseSchema>;
const IsoSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
const ProposalViewSchema = z.object({ proposalId: z.guid(), subjectKind: SubjectKindSchema, subjectId: z.guid(), outcome: ReconciliationOutcomeV1Schema, evidenceKind: EvidenceKindSchema,
  evidenceRef: z.string(), proposerGrantId: z.guid(), createdAt: IsoSchema }).strict();
const DecisionViewSchema = z.object({ decisionId: z.guid(), proposalId: z.guid(), outcome: ReconciliationOutcomeV1Schema, subjectKind: SubjectKindSchema, subjectId: z.guid(), evidenceKind: EvidenceKindSchema,
  evidenceRef: z.string(), proposerGrantId: z.guid(), approverGrantId: z.guid(), createdAt: IsoSchema }).strict();
const EscalationViewSchema = z.object({ escalationId: z.guid(), reasonCode: ReasonSchema, grantId: z.guid(), createdAt: IsoSchema }).strict();
const CaseViewRowSchema = z.union([
  z.object({ ok: z.literal(true), code: z.literal("OK"), caseId: z.guid(), state: z.string(), revision: PositiveIntSchema, operationId: OperationIdSchema, ownerProfileId: z.guid(),
    proposals: z.array(ProposalViewSchema), decision: DecisionViewSchema.nullable(), escalation: EscalationViewSchema.nullable() }).strict(),
  FailureRowSchema,
]);
export interface ReconciliationCaseView {
  readonly caseId: string; readonly state: string; readonly revision: number; readonly operationId: string; readonly ownerProfileId: string;
  readonly proposals: readonly z.infer<typeof ProposalViewSchema>[];
  readonly decision: z.infer<typeof DecisionViewSchema> | null;
  readonly escalation: z.infer<typeof EscalationViewSchema> | null;
}

/** Staff view of one case's reconciliation record. Needs `case:read_evidence` (the evidence reference is shown). Never shows vendor cost. */
export async function readReconciliationCase(db: Pool, input: ReadReconciliationCaseInput): Promise<{ readonly ok: true; readonly view: ReconciliationCaseView } | ReconciliationFailure> {
  const parsed = ReadCaseSchema.safeParse(input);
  if (!parsed.success) return fail("INVALID_REQUEST");
  const v = parsed.data;
  try {
    const result = await db.query<{ r: unknown }>("SELECT vynvori_support.support_reconciliation_staff_read($1::uuid,$2::uuid,$3::text,'case',$4::text) AS r", [v.actorProfileId, v.caseId, v.storefrontId, v.correlationId]);
    const row = CaseViewRowSchema.safeParse(result.rows[0]?.r);
    if (!row.success) return fail("UNAVAILABLE");
    const r = row.data;
    if (!r.ok) return failureOf(r);
    return Object.freeze({ ok: true as const, view: Object.freeze({ caseId: r.caseId, state: r.state, revision: r.revision, operationId: r.operationId, ownerProfileId: r.ownerProfileId,
      proposals: Object.freeze(r.proposals), decision: r.decision, escalation: r.escalation }) });
  } catch (error) {
    return fail(isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE");
  }
}

const OverviewSchema = z.object({ ...ReadBase, olderThan: z.date() }).strict();
const OverviewRowSchema = z.union([z.object({ ok: z.literal(true), code: z.literal("OK"), operationIds: z.array(OperationIdSchema), truncated: z.boolean() }).strict(), FailureRowSchema]);
export type ReconciliationOverviewInput = z.input<typeof OverviewSchema>;
/** What the overview needs of one orphaned reservation. The S8 finder's records satisfy it structurally; this module imports no ledger module. */
export interface HeldOrphan { readonly reservationId: string; readonly userId: string; readonly operationId: string; readonly orphanClass: string }
/**
 * The ledger read the overview intersects with (the S8 orphan finder, report only; the cut-off is REQUIRED and has no default). It is a port on purpose:
 * this module names no ledger table and imports no ledger module, so the ledger isolation rules (ADR-0021 D13, S6) stay untouched. The wiring is
 * `{ findOrphans: olderThan => findOrphanedReservations(ledgerDb, { olderThan }) }` over a ledger read connection (SA10 / SA13).
 */
export interface OrphanFinderPort { findOrphans(olderThan: Date): Promise<{ readonly orphans: readonly HeldOrphan[]; readonly truncated: boolean }> }
export interface ReconciliationOverview {
  /** Held reservations whose operation has an open provider_unknown case in THIS storefront (never the staff member's own). No count of anything outside this storefront is returned. */
  readonly held: readonly HeldOrphan[];
  /** True when the open-case list (500) or the ledger finder's page was capped: the list is then incomplete and a human must narrow it. */
  readonly truncated: boolean;
}

/**
 * The staff screen's list: held and orphaned reservations (the S8 finder, report only, cut-off REQUIRED, no default) intersected with this
 * storefront's open provider_unknown cases. Authorization is the database's fresh `case:read_evidence` check (audited); the ledger read
 * runs only after it allows. Writes nothing, resolves nothing, notifies nobody.
 */
export async function reconciliationOverview(db: Pool, finder: OrphanFinderPort, input: ReconciliationOverviewInput): Promise<{ readonly ok: true; readonly overview: ReconciliationOverview } | ReconciliationFailure> {
  const parsed = OverviewSchema.safeParse(input);
  if (!parsed.success || Number.isNaN(parsed.data.olderThan.getTime())) return fail("INVALID_REQUEST");
  const v = parsed.data;
  let operationIds: Set<string>, casesTruncated: boolean;
  try {
    const result = await db.query<{ r: unknown }>("SELECT vynvori_support.support_reconciliation_staff_read($1::uuid,NULL::uuid,$2::text,'overview',$3::text) AS r", [v.actorProfileId, v.storefrontId, v.correlationId]);
    const row = OverviewRowSchema.safeParse(result.rows[0]?.r);
    if (!row.success) return fail("UNAVAILABLE");
    if (!row.data.ok) return failureOf(row.data);
    operationIds = new Set(row.data.operationIds); casesTruncated = row.data.truncated;
  } catch (error) {
    return fail(isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE");
  }
  try {
    const report = await finder.findOrphans(v.olderThan);
    const holds = report.orphans.filter(orphan => orphan.orphanClass === "hold_present");
    const held = holds.filter(orphan => operationIds.has(orphan.operationId));
    return Object.freeze({ ok: true as const, overview: Object.freeze({ held, truncated: report.truncated || casesTruncated }) });
  } catch {
    return fail("UNAVAILABLE");
  }
}

// ---- vendor cost (separate permission, separate port) ----------------------------------------------------------------------------------
const VendorCostSchema = z.object({ ...ReadBase, caseId: UuidSchema }).strict();
const VendorCostRowSchema = z.union([z.object({ ok: z.literal(true), code: z.literal("OK"), caseId: z.guid(), operationId: OperationIdSchema, ownerProfileId: z.guid() }).strict(), FailureRowSchema]);
export type ReadVendorCostInput = z.input<typeof VendorCostSchema>;
export interface VendorCostLine { readonly evidenceKind: "usage" | "invoice" | "unknown"; readonly evidenceRef: string; readonly amountUsdMicros: number | null; readonly recordedAt: string }
const VendorCostLineSchema = z.object({
  evidenceKind: z.enum(["usage", "invoice", "unknown"]), evidenceRef: z.string().min(1).max(MAX_EVIDENCE_REF), amountUsdMicros: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(), recordedAt: z.string().min(1).max(64),
}).strict();
/**
 * The vendor-cost read. A port on purpose: this module names no ledger table and imports no ledger module (ledger isolation, ADR-0021 D13 and S6), and
 * the implementation must run over a connection of the DEDICATED vendor-cost read role (ADR-0021 F5; requested in the SA13 grants proposal), never the
 * runtime role. `ReadVendorCostInput` never reaches it: it receives only the operation id the database returned for an authorized caller.
 */
export interface VendorCostPort { costFor(operationId: string): Promise<readonly VendorCostLine[]> }

/**
 * Vendor cost for one case's operation, ONLY for staff holding `billing:view_vendor_cost` (finance_analyst and administrator; never
 * support) and never about their own wallet. The permission check is the database's, in this journal; the cost lines are read only afterwards,
 * through `costPort`. A vendor invoice or cost line is information for a human and NEVER an input to a resolution: nothing here feeds propose or approve.
 */
export async function readVendorCost(db: Pool, costPort: VendorCostPort, input: ReadVendorCostInput): Promise<{ readonly ok: true; readonly lines: readonly VendorCostLine[] } | ReconciliationFailure> {
  if (typeof costPort?.costFor !== "function") return fail("INVALID_REQUEST");
  const parsed = VendorCostSchema.safeParse(input);
  if (!parsed.success) return fail("INVALID_REQUEST");
  const v = parsed.data;
  let operationId: string;
  try {
    const result = await db.query<{ r: unknown }>("SELECT vynvori_support.support_reconciliation_staff_read($1::uuid,$2::uuid,$3::text,'cost',$4::text) AS r", [v.actorProfileId, v.caseId, v.storefrontId, v.correlationId]);
    const row = VendorCostRowSchema.safeParse(result.rows[0]?.r);
    if (!row.success) return fail("UNAVAILABLE");
    if (!row.data.ok) return failureOf(row.data);
    operationId = row.data.operationId;
  } catch (error) {
    return fail(isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE");
  }
  try {
    const raw = await costPort.costFor(operationId);
    const lines = z.array(VendorCostLineSchema).max(200).parse(raw).map((line): VendorCostLine => Object.freeze({ evidenceKind: line.evidenceKind, evidenceRef: line.evidenceRef, amountUsdMicros: line.amountUsdMicros, recordedAt: line.recordedAt }));
    return Object.freeze({ ok: true as const, lines: Object.freeze(lines) });
  } catch {
    return fail("UNAVAILABLE");
  }
}

// ---- customer view ------------------------------------------------------------------------------------------------------------------
const CustomerRowSchema = z.union([z.object({ ok: z.literal(true), code: z.literal("OK"), caseId: z.guid(), state: z.string(), operationId: OperationIdSchema }).strict(), z.object({ ok: z.literal(false), code: z.literal("NOT_FOUND") }).strict()]);
/** The customer's own picture of a hold: coarse status and three amounts of THEIR OWN credits. Nothing else is ever projected (allow-list). */
export interface CustomerHoldView { readonly caseId: string; readonly status: "open" | "resolved"; readonly heldUnits: number; readonly settledUnits: number; readonly releasedUnits: number }
/**
 * The owner's own reservation amounts for one operation, already classified (held, settled, released), read by owner AND operation id. A port on
 * purpose (no ledger module is imported here); the implementation must scope by the owner id it is given and return nothing about any other customer.
 */
export interface OwnerHoldAmountsPort { amountsFor(ownerProfileId: string, operationId: string): Promise<{ readonly heldUnits: number; readonly settledUnits: number; readonly releasedUnits: number }> }
const AmountsSchema = z.object({ heldUnits: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), settledUnits: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), releasedUnits: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }).passthrough();

/**
 * Owner-scoped. Shows ONLY the case id, a two-value status, and the held, settled and released credit amounts of the owner's reservations for the case's
 * operation. No staff id, grant, evidence reference, proposal, outcome name, vendor cost or other customer's data can appear: the object is
 * built from named fields, never from a row spread. An absent case, another owner's case and a non-hold case are the same NOT_FOUND. A closed case whose
 * hold is still held is shown as `open` (defensive: since support 0007 the plain transition command refuses to close a provider_unknown case).
 */
export async function customerHoldView(db: Pool, amounts: OwnerHoldAmountsPort, ownerProfileId: string, caseId: string): Promise<{ readonly ok: true; readonly view: CustomerHoldView } | ReconciliationFailure> {
  const owner = UuidSchema.safeParse(ownerProfileId), id = UuidSchema.safeParse(caseId);
  if (!owner.success || !id.success) return fail("INVALID_REQUEST");
  let operationId: string, terminal: boolean;
  try {
    const result = await db.query<{ r: unknown }>("SELECT vynvori_support.support_reconciliation_customer_get($1::uuid,$2::uuid) AS r", [owner.data, id.data]);
    const row = CustomerRowSchema.safeParse(result.rows[0]?.r);
    if (!row.success) return fail("UNAVAILABLE");
    if (!row.data.ok) return fail("NOT_FOUND");
    operationId = row.data.operationId; terminal = row.data.state.startsWith("resolved_");
  } catch (error) {
    return fail(isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE");
  }
  try {
    const parsed = AmountsSchema.safeParse(await amounts.amountsFor(owner.data, operationId));
    if (!parsed.success) return fail("UNAVAILABLE");
    const { heldUnits, settledUnits, releasedUnits } = parsed.data;
    return Object.freeze({ ok: true as const, view: Object.freeze({ caseId: id.data, status: terminal && heldUnits === 0 ? "resolved" as const : "open" as const, heldUnits, settledUnits, releasedUnits }) });
  } catch {
    return fail("UNAVAILABLE");
  }
}
