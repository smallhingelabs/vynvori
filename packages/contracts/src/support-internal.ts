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

// ---- SA2 STAFF BLOCK -----------------------------------------------------------------------------------------------------
// The ONE staff foundation (M8a SA2, plans reconciliation C-01 and C-11). M5's QA and release steps adapt to it; they do not
// define their own roles, permissions, step-up rule or assertion. Staff authority is a Vynvori grant on a verified profile
// (issuer + subject, never an email, never a central claim, never a browser role). A role is only a CEILING on what one grant may
// carry; the grant lists explicit permissions. No permission can mark an asset clean: cleanliness stays the scan's verdict.

/** Doc 11 roles. The spelling `fulfilment_operator` follows the M8a plan. */
export const STAFF_ROLES = Object.freeze(["support", "qa_reviewer", "fulfilment_operator", "finance_analyst", "administrator"] as const);
export const StaffRoleV1Schema = z.enum(STAFF_ROLES);
export type StaffRoleV1 = z.infer<typeof StaffRoleV1Schema>;

/**
 * Every staff permission, sorted, prefixed by domain (reconciliation C-11). `support:read`, `qa:review` and `qa:approve` are the M1a
 * `StaffAuthorizationV1` names; the rest are additive. The M8a plan's `hold:resolve` is `reconciliation:resolve`. A test keeps this list
 * equal to `vynvori_support.staff_permission_catalogue()` in migration 0002.
 */
export const STAFF_PERMISSIONS = Object.freeze([
  "asset:release_quarantine", "asset:view_private", "billing:view_vendor_cost", "case:assign", "case:decide", "case:escalate",
  "case:read", "case:read_evidence", "gallery:moderate", "production:hold", "production:release", "qa:approve", "qa:review",
  "reconciliation:resolve", "remedy:authorize", "remedy:execute", "shipping:edit_rate_table", "staff:admin", "support:read",
] as const);
export const StaffPermissionV1Schema = z.enum(STAFF_PERMISSIONS);
export type StaffPermissionV1 = z.infer<typeof StaffPermissionV1Schema>;

/** The maximum permission set one grant of each role may carry (mirrors `staff_role_ceiling`). A grant is never implied by its role. */
export const STAFF_ROLE_CEILING: Readonly<Record<StaffRoleV1, readonly StaffPermissionV1[]>> = Object.freeze({
  support: Object.freeze(["case:assign", "case:escalate", "case:read", "case:read_evidence", "support:read"] as const),
  qa_reviewer: Object.freeze(["asset:release_quarantine", "asset:view_private", "case:decide", "case:read", "case:read_evidence", "production:hold", "qa:approve", "qa:review"] as const),
  fulfilment_operator: Object.freeze(["case:read", "production:hold", "production:release", "shipping:edit_rate_table"] as const),
  finance_analyst: Object.freeze(["billing:view_vendor_cost", "case:decide", "case:read", "case:read_evidence", "reconciliation:resolve", "remedy:authorize", "remedy:execute"] as const),
  administrator: STAFF_PERMISSIONS,
});
/** Permissions that need a recent step-up marker. A classification only: the maximum age is a founder value and unset denies them. */
export const STAFF_STEP_UP_PERMISSIONS: readonly StaffPermissionV1[] = Object.freeze([
  "asset:release_quarantine", "production:release", "qa:approve", "reconciliation:resolve", "remedy:authorize", "remedy:execute", "shipping:edit_rate_table", "staff:admin",
] as const);

const StaffResourceKindSchema = z.string().regex(/^[a-z][a-z0-9_]{0,47}$/);
const StaffResourceIdSchema = z.string().regex(/^[A-Za-z0-9._:/-]{1,128}$/);
/**
 * One staff authorization question. `profileId` is the verified profile (issuer + subject resolved by the session boundary); there is
 * deliberately NO email, name, role or permission-claim field. `stepUpAt` is the session's step-up marker (ISO instant) or null.
 * `resource.ownerProfileId` is the profile that owns the resource, when it has one: a staff member can never act on their own.
 */
export const StaffAuthorizationRequestV1Schema = z.object({
  profileId: ProfileIdSchema,
  permission: StaffPermissionV1Schema,
  storefrontId: SupportStorefrontIdV1Schema,
  resource: z.object({ kind: StaffResourceKindSchema, id: StaffResourceIdSchema, ownerProfileId: ProfileIdSchema.nullable() }).strict(),
  stepUpAt: IsoDateSchema.refine(value => /(Z|[+-]\d{2}:\d{2})$/.test(value), "an instant needs an explicit zone").nullable(),
  correlationId: TextIdSchema.nullable(),
}).strict();
export type StaffAuthorizationRequestV1 = z.infer<typeof StaffAuthorizationRequestV1Schema>;

/**
 * Coarse outcome. A denial never says why (the precise reason is in the audit row): `STAFF_DENIED` is the only denial a caller sees, and
 * `STAFF_UNAVAILABLE` means the decision could not be made, which also denies. Success carries the M1a `{ staffGrantId, policyVersion }`.
 */
export type StaffAuthorizationOutcomeV1 =
  | { readonly ok: true; readonly staffGrantId: string; readonly policyVersion: string; readonly auditId: string }
  | { readonly ok: false; readonly code: "STAFF_DENIED" | "STAFF_UNAVAILABLE" };
/** Absent port means deny (M8a D3, M5 D11): a caller without a port must treat it as `STAFF_DENIED`. */
export interface StaffDirectoryPort {
  require(request: StaffAuthorizationRequestV1): Promise<StaffAuthorizationOutcomeV1>;
}

/**
 * The signed identity a Medusa Admin widget (or any trusted service) forwards to a Vynvori staff route. It names WHO, never WHAT: it
 * carries no role and no permission, so a stolen or forged assertion cannot widen authority, and the receiver still calls
 * `StaffDirectoryPort.require` afresh. Times are epoch seconds. The receiver must reject a reused `nonce` inside the validity window.
 */
export const StaffAssertionV1Schema = z.object({
  version: z.literal(1),
  audience: z.literal("vynvori-staff-api"),
  profileId: ProfileIdSchema,
  issuedAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  expiresAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{22,64}$/),
  keyId: TextIdSchema,
}).strict().refine(assertion => assertion.expiresAt > assertion.issuedAt, { path: ["expiresAt"], message: "must expire after it was issued" });
export type StaffAssertionV1 = z.infer<typeof StaffAssertionV1Schema>;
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
