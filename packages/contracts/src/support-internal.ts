/**
 * INTERNAL ONLY. M8a paid-AI operational support contracts (ADR-0027; docs/implementation/M8a-Plan.md D1, D4, D6-D10).
 * Foundation: types, schemas, one pure graph and port interfaces. No behaviour, no stubs that throw, no numeric business
 * values (every policy number is `null`/absent by type and stays unset until the founder approves a policy version).
 *
 * `server-only` makes an accidental client-bundle import fail the build (mirrors ./internal and ./ledger-internal). This
 * module is exported by subpath (`@vynvori/contracts/support-internal`) and is deliberately NOT re-exported from the public
 * barrel. Customer shapes (`SupportCaseViewV1`, `CustomerRemedyStatusV1`) are reused unchanged and are not redefined here.
 */
import "server-only";
import "server-only";
import { z } from "zod";
import { HashSha256Schema, IsoDateSchema } from "./ids";
import type { ProviderOutcomeEvidencePort } from "./ledger-internal";
import type { SupportCaseViewV1 } from "./screens";

export type { ProviderOutcomeEvidencePort };

/** Brand id of a storefront deploy (ADR-0025; `apps/web/src/brands`). Same shape as the composition-journal CHECK. Information, never an access boundary. */
export const SUPPORT_STOREFRONT_ID_PATTERN = /^[a-z][a-z0-9-]{1,30}$/;
export const SupportStorefrontIdV1Schema = z.string().regex(SUPPORT_STOREFRONT_ID_PATTERN);
const ProfileIdSchema = z.guid().refine(value => value === value.toLowerCase(), "uuid must be lowercase");
const TextIdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const ReasonCodeSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

// ---- Cases (D4) -----------------------------------------------------------------------------------------------------------

/** Internal case kinds. They map onto the four public kinds below; `quarantine_review` is staff-only (no public projection). */
export const SupportCaseKindV1Schema = z.enum(["provider_unknown", "persistence_failure", "route_revoked", "bundle_partial", "quality_issue", "quarantine_review"]);
export type SupportCaseKindV1 = z.infer<typeof SupportCaseKindV1Schema>;

export const SupportCaseStateV1Schema = z.enum([
  "open", "triaged", "assigned", "under_review", "awaiting_customer", "reconciling", "remedy_pending",
  "resolved_upheld", "resolved_not_upheld", "resolved_no_action",
]);
export type SupportCaseStateV1 = z.infer<typeof SupportCaseStateV1Schema>;

export const SUPPORT_TERMINAL_STATES: readonly SupportCaseStateV1[] = Object.freeze(["resolved_upheld", "resolved_not_upheld", "resolved_no_action"] as const);
/**
 * Case state graph (proposed at SA1, finalized and exercised by SA3's tests). A closed case never reopens: terminal states have no
 * outgoing edge, and a new case links to the closed one instead. Definer functions enforce the same graph in SQL from SA3.
 */
export const SUPPORT_CASE_TRANSITIONS: Readonly<Record<SupportCaseStateV1, readonly SupportCaseStateV1[]>> = Object.freeze({
  open: Object.freeze(["triaged", "assigned", "under_review", "resolved_no_action"] as const),
  triaged: Object.freeze(["assigned", "under_review", "resolved_no_action"] as const),
  assigned: Object.freeze(["under_review", "resolved_no_action"] as const),
  under_review: Object.freeze(["awaiting_customer", "reconciling", "remedy_pending", "resolved_upheld", "resolved_not_upheld", "resolved_no_action"] as const),
  awaiting_customer: Object.freeze(["under_review", "resolved_no_action"] as const),
  reconciling: Object.freeze(["under_review", "resolved_upheld", "resolved_not_upheld", "resolved_no_action"] as const),
  remedy_pending: Object.freeze(["under_review", "resolved_upheld"] as const),
  resolved_upheld: Object.freeze([] as const),
  resolved_not_upheld: Object.freeze([] as const),
  resolved_no_action: Object.freeze([] as const),
});
export const isSupportCaseTransitionAllowed = (from: SupportCaseStateV1, to: SupportCaseStateV1) => SUPPORT_CASE_TRANSITIONS[from].includes(to);

type PublicCaseState = SupportCaseViewV1["state"];
type PublicCaseKind = SupportCaseViewV1["kind"];
/** Internal state to the public `SupportCaseViewV1.state`. Total: every internal state has exactly one public state. */
export const SUPPORT_PUBLIC_STATE: Readonly<Record<SupportCaseStateV1, PublicCaseState>> = Object.freeze({
  open: "open", triaged: "open", assigned: "open", under_review: "under_review", awaiting_customer: "under_review", reconciling: "under_review",
  remedy_pending: "remedy_pending", resolved_upheld: "resolved", resolved_not_upheld: "resolved", resolved_no_action: "resolved",
});
/** Internal kind to public kind. `null` means the case is staff-only and has no customer projection. */
export const SUPPORT_PUBLIC_KIND: Readonly<Record<SupportCaseKindV1, PublicCaseKind | null>> = Object.freeze({
  provider_unknown: "financial_reconciliation", persistence_failure: "financial_reconciliation", route_revoked: "lost_capability",
  bundle_partial: "partial_bundle", quality_issue: "quality_issue", quarantine_review: null,
});

export const SupportActorKindV1Schema = z.enum(["customer", "staff", "system"]);
export type SupportActorKindV1 = z.infer<typeof SupportActorKindV1Schema>;
/** Facts a system component may report to open a case (D2): the component supplies the fact, it never decides the case. */
export const SupportSourceKindV1Schema = z.enum(["unknown_hold", "persistence_failure", "route_revoked", "partial_bundle", "customer_report", "scan_timeout"]);
export type SupportSourceKindV1 = z.infer<typeof SupportSourceKindV1Schema>;

export const SupportCaseEventV1Schema = z.object({
  caseId: z.guid(), seq: z.number().int().min(1), fromState: SupportCaseStateV1Schema.nullable(), toState: SupportCaseStateV1Schema,
  actorKind: SupportActorKindV1Schema, actorRef: TextIdSchema, reasonCode: ReasonCodeSchema, at: IsoDateSchema,
}).strict().refine(event => event.fromState === null || isSupportCaseTransitionAllowed(event.fromState, event.toState), { path: ["toState"], message: "edge is not in the case state graph" });
export type SupportCaseEventV1 = z.infer<typeof SupportCaseEventV1Schema>;

// ---- Policy, no values (D10) ----------------------------------------------------------------------------------------------

/**
 * Every numeric field is nullable and has no default: unset means the capability it governs stays closed (M8a plan section 12).
 * A version becomes usable only through a separate founder-executed approval record (SA4), never through this shape.
 */
const UnsetOrCountSchema = z.number().int().positive().nullable();
export const SupportPolicyVersionV1Schema = z.object({
  policyVersion: TextIdSchema,
  maxHoldSeconds: UnsetOrCountSchema, firstResponseSeconds: UnsetOrCountSchema, remedyDecisionSeconds: UnsetOrCountSchema, remedyExecutionSeconds: UnsetOrCountSchema,
  stepUpMaxAgeSeconds: UnsetOrCountSchema, twoPersonThresholdUnits: UnsetOrCountSchema, notificationRetryCount: UnsetOrCountSchema, staleNoticeSeconds: UnsetOrCountSchema,
  caseMessageMaxChars: UnsetOrCountSchema, caseAttachmentMax: UnsetOrCountSchema,
}).strict();
export type SupportPolicyVersionV1 = z.infer<typeof SupportPolicyVersionV1Schema>;

// ---- Reconciliation, remedy and quarantine decisions (D6 to D8) ----------------------------------------------------------

/** The only two authoritative hold outcomes (doc 22). Anything else leaves the hold in place and escalates to a human case. */
export const ReconciliationOutcomeV1Schema = z.enum(["reconciled_delivered", "reconciled_uncharged_failure"]);
export type ReconciliationOutcomeV1 = z.infer<typeof ReconciliationOutcomeV1Schema>;
/** A provider invoice, a cost message or an operator's assertion alone is never evidence (doc 22): only these two kinds exist. */
export const HoldResolutionEvidenceV1Schema = z.object({
  evidenceKind: z.enum(["persisted_delivered", "verified_zero_charge_failure"]), evidenceRef: TextIdSchema, evidenceSha256: HashSha256Schema.nullable(),
}).strict();
export type HoldResolutionEvidenceV1 = z.infer<typeof HoldResolutionEvidenceV1Schema>;

const outcomeEvidenceMatch = (decision: { outcome: ReconciliationOutcomeV1; evidence: HoldResolutionEvidenceV1 }) =>
  (decision.outcome === "reconciled_delivered") === (decision.evidence.evidenceKind === "persisted_delivered");
export const ReconciliationDecisionV1Schema = z.object({
  decisionId: z.guid(), caseId: z.guid(), subjectKind: z.enum(["reservation", "promo_claim"]), subjectId: TextIdSchema,
  outcome: ReconciliationOutcomeV1Schema, evidence: HoldResolutionEvidenceV1Schema,
  staffGrantRef: TextIdSchema, secondApproverGrantRef: TextIdSchema.nullable(),
}).strict().refine(outcomeEvidenceMatch, { path: ["evidence"], message: "outcome and evidence kind must agree" })
  .refine(decision => decision.secondApproverGrantRef === null || decision.secondApproverGrantRef !== decision.staffGrantRef, { path: ["secondApproverGrantRef"], message: "second approver must differ" });
export type ReconciliationDecisionV1 = z.infer<typeof ReconciliationDecisionV1Schema>;

/** A human can permit a re-scan or confirm the threat; there is deliberately NO `clean` outcome (D8, ADR-0022, AGENTS rule 7). */
export const QuarantineReleaseOutcomeV1Schema = z.enum(["confirmed_threat", "released_for_rescan"]);
export type QuarantineReleaseOutcomeV1 = z.infer<typeof QuarantineReleaseOutcomeV1Schema>;
export const QuarantineReleaseDecisionV1Schema = z.object({
  decisionId: z.guid(), caseId: z.guid(), assetId: TextIdSchema, storefrontId: SupportStorefrontIdV1Schema.nullable(),
  outcome: QuarantineReleaseOutcomeV1Schema, staffGrantRef: TextIdSchema, reasonCode: ReasonCodeSchema,
}).strict();
export type QuarantineReleaseDecisionV1 = z.infer<typeof QuarantineReleaseDecisionV1Schema>;

// ---- Notifications (D9) ---------------------------------------------------------------------------------------------------

/** One versioned template key per doc 19 event. Template text is code in a later step; keys only here. */
export const SupportTemplateKeyV1Schema = z.enum([
  "package_authorization_receipt", "slot_partial_failure", "provider_unknown_under_reconciliation", "reconciliation_resolved_verified",
  "route_qualification_revoked", "case_created", "case_assigned", "case_status_changed", "case_remedied", "final_delivered",
  "objective_nonconformance_decision", "artifact_persistence_failure", "closure_pending", "closure_verified", "remaining_slot_forfeiture_disclosed",
]);
export type SupportTemplateKeyV1 = z.infer<typeof SupportTemplateKeyV1Schema>;
export const SupportDeliveryStateV1Schema = z.enum(["queued", "sent", "delivered", "failed", "not_configured"]);
export type SupportDeliveryStateV1 = z.infer<typeof SupportDeliveryStateV1Schema>;
/** An outbox intent: one per (caseId, eventSeq, templateKey), so a replay never duplicates. Carries references, never content with secrets. */
export const SupportNotificationIntentV1Schema = z.object({
  caseId: z.guid(), eventSeq: z.number().int().min(1), templateKey: SupportTemplateKeyV1Schema, recipientUserId: ProfileIdSchema, storefrontId: SupportStorefrontIdV1Schema,
}).strict();
export type SupportNotificationIntentV1 = z.infer<typeof SupportNotificationIntentV1Schema>;

// ---- SA2 STAFF BLOCK (replace) -------------------------------------------------------------------------------------------
// The staff permission set, role map, StaffAssertionV1 and StaffDirectoryPort are owned by SA2 (shared with M5, reconciliation
// C-01 and C-11). SA1 deliberately defines none of them so the two steps cannot conflict. SA2 adds them below this marker.
// ---- end SA2 STAFF BLOCK ---------------------------------------------------------------------------------------------------

// ---- Ports (types only; no implementation exists in M8a unless stated) ---------------------------------------------------

/** Absent port means notices stay `not_configured` and the in-app read model still shows them (D9). */
export interface NotificationTransportPort {
  deliver(intent: SupportNotificationIntentV1): Promise<{ readonly state: Extract<SupportDeliveryStateV1, "sent" | "delivered" | "failed"> }>;
}
/** Dry-run only in M8a: the executor computes the intended effect and changes no ledger, entitlement or Medusa state (D7). Live executors are absent. */
export interface RemedyExecutorPort {
  dryRun(input: { readonly caseId: string; readonly remedyDecisionId: string }): Promise<{ readonly dryRunId: string; readonly intendedEffect: string }>;
}

export interface SupportDeferredCapabilityV1 {
  readonly capability: "live_remedy_executor" | "live_refund_executor" | "notification_transport" | "provider_outcome_evidence_source";
  readonly owningMilestone: string;
  readonly status: "not_implemented";
}
/** Names only: nothing here is reachable, so no live remedy, refund, notice transport or provider evidence source can be used by accident. */
export const SUPPORT_DEFERRED_CAPABILITIES: readonly SupportDeferredCapabilityV1[] = Object.freeze([
  Object.freeze({ capability: "live_remedy_executor", owningMilestone: "blocked until founder approves remedy terms (doc 06, doc 22)", status: "not_implemented" } as const),
  Object.freeze({ capability: "live_refund_executor", owningMilestone: "M4 (Medusa refund adapter, not yet planned)", status: "not_implemented" } as const),
  Object.freeze({ capability: "notification_transport", owningMilestone: "founder channel decision (plan Q5)", status: "not_implemented" } as const),
  Object.freeze({ capability: "provider_outcome_evidence_source", owningMilestone: "M6b", status: "not_implemented" } as const),
]);
