// Golden StudioScreenV1 fixtures for ST-00 to ST-17 and the builders the scenario catalogue varies them with (M6a SM0).
//
// Every value is synthetic. Every builder returns a screen PARSED with the strict public schema, so a contract change fails the
// suite instead of letting a fixture drift. Artwork is house art only. Amounts come from ./amounts and are whole sample units with no
// currency. Timestamps are one fixed marker instant, not a clock. No provider, vendor, invoice or private identifier appears anywhere.
import { SCREEN_STAGE_MAP, StudioScreenV1Schema, ConceptBundleQuoteV1Schema, FinalStandardQuoteV1Schema, PromoSinglePreviewQuoteV1Schema, type StudioScreenV1 } from "@vynvori/contracts";
import {
  SYNTHETIC_BUNDLE_MAX_HOLD_UNITS, SYNTHETIC_BUNDLE_QUOTED_UNITS, SYNTHETIC_FINAL_MAX_HOLD_UNITS, SYNTHETIC_FINAL_QUOTED_UNITS,
  SYNTHETIC_SLOT_HOLD_UNITS, SYNTHETIC_WALLET_SUFFICIENT_UNITS,
} from "./amounts";

/** One fixed marker instant (an obviously synthetic date). Fixtures never read a clock. */
export const FIXTURE_INSTANT = "2000-01-01T00:00:00.000Z";
/** A later marker so a quote has a valid issuedAt < expiresAt. It is a fixture marker, not an expiry policy. */
export const FIXTURE_QUOTE_EXPIRES_AT = "2000-01-01T01:00:00.000Z";
/** The fixed placeholder wording for terms the founder has not approved (Q7 of M6a-Plan). */
export const TERMS_NOT_APPROVED_VERSION = "mock-terms-not-approved";
export const RIGHTS_PLACEHOLDER = "Simulation: rights wording is a placeholder and terms are not approved.";

export const SCREEN_IDS = Object.freeze(Object.keys(SCREEN_STAGE_MAP).sort()) as readonly string[];
export type ScreenId = string;
export const isScreenId = (value: string): boolean => Object.hasOwn(SCREEN_STAGE_MAP, value);

export const IDS = Object.freeze({
  project: "mock-project-1", draft: "mock-draft-1", brief: "mock-brief-1", package: "mock-package-1",
  draftPlan: "mock-draft-plan-1", planVersion: "mock-plan-v1", directorJob: "mock-director-job-1",
  directions: ["mock-direction-1", "mock-direction-2", "mock-direction-3"] as const,
  concepts: ["mock-version-concept-1", "mock-version-concept-2", "mock-version-concept-3"] as const,
  refinement: "mock-version-refinement-1", finalVersion: "mock-version-final-1",
  quote: { bundle: "mock-quote-bundle-1", promo: "mock-quote-promo-1", final: "mock-quote-final-1" },
  capabilitySnapshot: "mock-capability-snapshot-1",
});

export const HOUSE_PREVIEWS = Object.freeze(["/assets/arch-study.svg", "/assets/orbit-study.svg", "/assets/chromatic-study.svg"] as const);
const DIRECTION_TITLES = ["Sample direction 1: folded geometry", "Sample direction 2: quiet type", "Sample direction 3: night market"] as const;
const PROJECT_ROUTE = `/studio/projects/${IDS.project}`;

type Loose = Record<string, unknown>;
export type ScreenOverrides = Readonly<{
  errorCode?: string | null; supportCases?: readonly unknown[]; recovery?: unknown; allowed?: readonly string[]; history?: readonly unknown[];
  status?: StatusInput | null; capabilities?: Loose;
}>;

// ---------- capability, plan, status ----------

export function capabilities(over: Loose = {}): Loose {
  return {
    atIso: FIXTURE_INSTANT, capabilitySnapshotId: IDS.capabilitySnapshot, region: "mock-region",
    concept: "available", director: "available", promo: "available", qualifiedStandardFinal: "available", qualifiedPremiumFinal: "unavailable",
    digitalArtExportLicensed: "available", garmentProductionQualified: "unavailable", rightsSummary: RIGHTS_PLACEHOLDER, customerRestrictions: [], ...over,
  };
}

export function directions(): Loose[] {
  return IDS.directions.map((directionId, index) => ({
    directionId, title: DIRECTION_TITLES[index], rationale: "Sample rationale shown as a placeholder.", visualIntent: "Sample visual intent. House art stands in for any image.",
    risks: ["Simulation: rights and quality wording is a placeholder."],
  }));
}
const APPROVAL_HASH = "a".repeat(64);
const approvedPlan = (): Loose => ({ kind: "approved", planVersionId: IDS.planVersion, approvalHash: APPROVAL_HASH, directions: directions(), conceptSlots: [] });
const unapprovedPlan = (): Loose => ({ kind: "unapproved", draftPlanId: IDS.draftPlan, conceptSlots: [] });

export type SlotKind = "queued" | "running" | "persisting" | "delivered" | "delivered_settlement_pending" | "unknown" | "uncharged" | "persist_failed" | "remedy";
const RESERVED: readonly SlotKind[] = ["queued", "running", "persisting", "delivered_settlement_pending"];
const HELD: readonly SlotKind[] = ["unknown", "persist_failed", "remedy"];
const isDelivered = (kind: SlotKind) => kind === "delivered" || kind === "delivered_settlement_pending";
const SLOT_STATUS: Record<SlotKind, string> = {
  queued: "submitted", running: "running", persisting: "artifact_persisting", delivered: "delivered", delivered_settlement_pending: "delivered",
  unknown: "under_review", uncharged: "verified_uncharged_failure", persist_failed: "under_review", remedy: "remedy_required",
};

function receiptFor(kind: SlotKind, n: number, quoteId: string, units: number): Loose {
  const operationId = `mock-op-concept-${n}`, receiptId = `mock-receipt-concept-${n}`, caseId = `mock-case-${n}`;
  if (kind === "delivered") return { kind: "settled", quoteId, operationId, receiptId, heldUnits: 0, settledUnits: units };
  if (kind === "uncharged") return { kind: "released", quoteId, operationId, receiptId, releasedUnits: units, heldUnits: 0 };
  if (HELD.includes(kind)) return { kind: "under_review", quoteId, operationId, receiptId, heldUnits: units, caseId };
  return { kind: "reserved", quoteId, operationId, receiptId, heldUnits: units, settledUnits: 0 };
}
function operationFor(kind: SlotKind, n: number, quoteId: string, units: number): Loose {
  const operationId = `mock-op-concept-${n}`, caseId = `mock-case-${n}`, receipt = receiptFor(kind, n, quoteId, units);
  switch (kind) {
    case "queued": return { state: "queued", operationId, receipt };
    case "running": return { state: "running", operationId, receipt };
    case "persisting": return { state: "artifact_persisting", operationId, receipt };
    case "delivered": case "delivered_settlement_pending": return { state: "delivered", operationId, persistedVersionId: IDS.concepts[n - 1], receipt };
    case "uncharged": return { state: "verified_uncharged_failure", operationId, receipt };
    case "remedy": return { state: "remedy_required", operationId, caseId, receipt };
    case "unknown": case "persist_failed": return { state: "under_review", operationId, caseId, receipt };
  }
}

export type BundleView = Readonly<{ cards: Loose[]; operations: Loose[]; financials: Loose; deliveredCount: 0 | 1 | 2 | 3; slots: Loose[] }>;

/** Three concept cards, their operations, the aggregate financial summary and the plan slots, derived from one slot kind per direction. */
export function bundleView(kinds: readonly [SlotKind, SlotKind, SlotKind], opts: { selected?: 1 | 2 | 3 | null; quoteId?: string } = {}): BundleView {
  const quoteId = opts.quoteId ?? IDS.quote.bundle, units = SYNTHETIC_SLOT_HOLD_UNITS;
  const cards: Loose[] = [], operations: Loose[] = [], slots: Loose[] = [], receiptIds: string[] = [], caseIds: string[] = [];
  kinds.forEach((kind, index) => {
    const n = index + 1, delivered = isDelivered(kind), operation = operationFor(kind, n, quoteId, units), receiptId = `mock-receipt-concept-${n}`;
    receiptIds.push(receiptId);
    if (HELD.includes(kind)) caseIds.push(`mock-case-${n}`);
    operations.push(operation);
    cards.push({
      slotNumber: n, directionId: IDS.directions[index], directionTitle: DIRECTION_TITLES[index], status: SLOT_STATUS[kind],
      versionId: delivered ? IDS.concepts[index] : null, safePreviewUrl: delivered ? HOUSE_PREVIEWS[index] : null,
      accessibleDescription: delivered ? `House art stands in for concept ${n}. A sample, not generated output.` : `Concept ${n} has no image yet. Nothing is generated in this simulation.`,
      operation, receiptId, sourceRightsSummary: RIGHTS_PLACEHOLDER, isSelected: opts.selected === n,
    });
    slots.push({ slotNumber: n, directionId: IDS.directions[index], status: SLOT_STATUS[kind], operationId: `mock-op-concept-${n}`, persistedVersionId: delivered ? IDS.concepts[index] : null, publicReceiptId: receiptId });
  });
  const count = (list: readonly SlotKind[]) => kinds.filter(kind => list.includes(kind)).length * units;
  const deliveredCount = kinds.filter(isDelivered).length as 0 | 1 | 2 | 3;
  return {
    cards, operations, slots, deliveredCount,
    financials: {
      packageId: IDS.package, quoteId, quotedTotalUnits: SYNTHETIC_BUNDLE_QUOTED_UNITS, maximumAuthorizedHoldUnits: SYNTHETIC_BUNDLE_MAX_HOLD_UNITS,
      currentlyReservedUnits: count(RESERVED), currentlyHeldForReviewUnits: count(HELD), cumulativelySettledUnits: count(["delivered"]),
      cumulativelyReleasedUnits: count(["uncharged"]), receiptIds, supportCaseIds: caseIds, recordedAt: FIXTURE_INSTANT,
    },
  };
}

export type StatusInput = Readonly<{
  plan?: Loose; delivered?: 0 | 1 | 2 | 3; packageState?: string | null; promoStatus?: string; operations?: readonly Loose[]; financials?: Loose | null;
  capabilities?: Loose; allowed?: readonly string[]; errorCode?: string | null; refinements?: readonly Loose[];
}>;

export function statusOf(input: StatusInput = {}): Loose {
  return {
    schemaVersion: "studio-status.v3", projectId: IDS.project, plan: input.plan ?? approvedPlan(), deliveredConceptCount: input.delivered ?? 0,
    packageState: input.packageState ?? null, promoStatus: input.promoStatus ?? "eligible", customerOperations: input.operations ?? [],
    bundleFinancials: input.financials ?? null, capabilities: input.capabilities ?? capabilities(), allowedActions: input.allowed ?? [],
    currentErrorCode: input.errorCode ?? null, refinements: input.refinements ?? [],
  };
}

export const refinementSlot = (ordinal: 1 | 2, state: "available" | "skipped" | "pending" | "unknown" | "used" | "forfeited", sourceVersionId: string | null = IDS.concepts[0]): Loose => {
  const base = { ordinal, packageId: IDS.package };
  switch (state) {
    case "available": case "skipped": return { state, ...base, sourceVersionId };
    case "pending": case "unknown": return { state, ...base, sourceVersionId: sourceVersionId ?? IDS.concepts[0], operationId: `mock-op-refinement-${ordinal}` };
    case "used": return { state, ...base, sourceVersionId: sourceVersionId ?? IDS.concepts[0], deliveredVersionId: IDS.refinement, operationId: `mock-op-refinement-${ordinal}` };
    case "forfeited": return { state, ...base, closureCause: "final_delivered" };
  }
};

export const historyItem = (kind: "concept" | "promo_preview" | "refinement" | "final", versionId: string, parent: string | null, label: string, saved: boolean, previewIndex: number | null = null): Loose => ({
  versionId, parentVersionId: parent, kind, label, createdAt: FIXTURE_INSTANT, saved, rightsSummary: RIGHTS_PLACEHOLDER,
  previewUrl: previewIndex === null ? null : HOUSE_PREVIEWS[previewIndex],
});
const conceptHistory = (): Loose[] => IDS.concepts.map((id, index) => historyItem("concept", id, null, `Concept ${index + 1} (house art sample)`, false, index));

export const supportCase = (n: number, kind: "financial_reconciliation" | "quality_issue" | "lost_capability" | "partial_bundle", state: "open" | "under_review" | "remedy_pending" | "resolved", message: string): Loose => ({ caseId: `mock-case-${n}`, kind, state, publicMessage: message });

// ---------- recovery projections ----------

export const recovery = {
  directorQuota: (): Loose => ({ kind: "director_quota_reached", projectId: IDS.project, savedBriefVersionId: IDS.brief, canStartDirector: false, retryEligibleAtIso: null, customerMessage: "Your brief is saved. The planning allowance is used up for now, and no retry time is promised." }),
  conceptRouteUnavailable: (phase: "before_authorization" | "after_authorization"): Loose => ({
    kind: "concept_route_unavailable", projectId: IDS.project, packageId: phase === "after_authorization" ? IDS.package : null, phase,
    supportCaseId: phase === "after_authorization" ? "mock-case-1" : null, mayStartPaidConcepts: false,
    customerMessage: phase === "after_authorization" ? "The concept route is unavailable. Your operations and holds are kept, a case is open, and nothing is retried blindly." : "Concept creation is unavailable. Your plan is kept and a new package cannot be authorized for now.",
  }),
  promoPersistenceUnderReview: (): Loose => ({ kind: "promo_artifact_persistence_under_review", projectId: IDS.project, operationId: "mock-op-promo-1", claimState: "held_for_reconciliation", supportCaseId: "mock-case-1", canClaimAnotherPromo: false, customerMessage: "The preview was not saved safely. Your free preview claim is held while this is checked, and it is not shown as delivered." }),
  finalUnchargedInitial: (): Loose => ({
    kind: "final_verified_uncharged_failure", attemptKind: "initial_final_before_original_closure", projectId: IDS.project, originalPackageId: IDS.package,
    preAttemptOriginalPackageClosure: "open", originalPackageClosure: "open", operationId: "mock-op-final-1", originalQuoteId: IDS.quote.final, releaseReceiptId: "mock-receipt-final-release-1",
    previouslyDeliveredFinalVersionId: null, unusedOriginalRefinements: "preserve_pre_attempt_eligibility", retryRequiresNewAuthorization: true,
    customerMessage: "The final did not complete and was not charged. Your hold was released. Any unused refinements are still available. A new attempt needs a new confirmation.",
  }),
  finalUnchargedRevision: (): Loose => ({
    kind: "final_verified_uncharged_failure", attemptKind: "separately_purchased_revision_after_original_closure", projectId: IDS.project, originalPackageId: IDS.package,
    preAttemptOriginalPackageClosure: "closed", originalPackageClosure: "closed", operationId: "mock-op-final-2", originalQuoteId: IDS.quote.final, releaseReceiptId: "mock-receipt-final-release-2",
    previouslyDeliveredFinalVersionId: IDS.finalVersion, unusedOriginalRefinements: "remain_closed_no_restoration", retryRequiresNewAuthorization: true,
    customerMessage: "The revised final did not complete and was not charged. Your earlier final is unchanged and the original package stays closed.",
  }),
  finalUnresolvedOpen: (operation: Loose): Loose => ({
    kind: "final_unresolved", projectId: IDS.project, originalPackageId: IDS.package, operation, customerMessage: "The final outcome is under review. Nothing is retried, your refinements are held rather than used up, and a case is open.",
    preAttemptOriginalPackageClosure: "open", closureState: "pending", previouslyDeliveredFinalVersionId: null,
  }),
};

// ---------- quotes ----------

export type BundleQuoteOptions = Readonly<{ walletUnits?: number; canAuthorize?: boolean; reasons?: readonly string[]; digitalEligible?: boolean }>;

function downstream(options: BundleQuoteOptions): Loose {
  const digital = options.digitalEligible ?? true;
  return {
    region: "mock-region", evaluatedAt: FIXTURE_INSTANT,
    uses: [
      { kind: "digital_art_export", status: digital ? "eligible" : "ineligible", region: "mock-region", rightsDecision: digital ? "commercial_use_permitted" : "not_permitted", rightsPolicyVersion: "mock-rights-policy-0", restrictions: ["Simulation placeholder."], exclusionReasonCodes: digital ? [] : ["DOWNSTREAM_USE_UNAVAILABLE"], humanSummary: digital ? "Sample: digital export eligible in this simulation." : "Sample: digital export is not offered in this simulation." },
      { kind: "personalized_garment", status: "under_review", region: "mock-region", rightsDecision: "unverified", rightsPolicyVersion: null, restrictions: ["No garment is promised by this quote."], exclusionReasonCodes: ["RIGHTS_INELIGIBLE"], humanSummary: "Sample: garment route is not verified in this simulation." },
    ],
    quotedEligibleUses: digital ? ["digital_art_export"] : [], rightsNoticeVersion: TERMS_NOT_APPROVED_VERSION,
  };
}
const wallet = (availableUnits: number): Loose => ({ unit: "credits", availableUnits, reservedUnits: 0, heldForReviewUnits: 0, snapshotAt: FIXTURE_INSTANT, walletRevision: "mock-wallet-revision-1" });
const paidTerms = (): Loose => ({ customerConsentTermsVersion: TERMS_NOT_APPROVED_VERSION, expiryTermsVersion: TERMS_NOT_APPROVED_VERSION, partialRemedyTermsVersion: TERMS_NOT_APPROVED_VERSION, rightsNoticeVersion: TERMS_NOT_APPROVED_VERSION, qualityRemedyTermsVersion: TERMS_NOT_APPROVED_VERSION, refinementClosureNoticeVersion: TERMS_NOT_APPROVED_VERSION });

/** The concept bundle quote (offerKind concept_bundle_3x2), parsed with the strict schema. */
export function bundleQuote(options: BundleQuoteOptions = {}): ReturnType<typeof ConceptBundleQuoteV1Schema.parse> {
  const walletUnits = options.walletUnits ?? SYNTHETIC_WALLET_SUFFICIENT_UNITS, canAuthorize = options.canAuthorize ?? walletUnits >= SYNTHETIC_BUNDLE_QUOTED_UNITS;
  return ConceptBundleQuoteV1Schema.parse({
    quoteId: IDS.quote.bundle, quoteVersionId: "mock-quote-version-1", issuedAt: FIXTURE_INSTANT, expiresAt: FIXTURE_QUOTE_EXPIRES_AT,
    pricePolicyVersion: "mock-price-policy-0", capabilitySnapshotId: IDS.capabilitySnapshot, creditsQuoted: SYNTHETIC_BUNDLE_QUOTED_UNITS, maxHoldUnits: SYNTHETIC_BUNDLE_MAX_HOLD_UNITS,
    wallet: wallet(walletUnits), consentTextVersion: TERMS_NOT_APPROVED_VERSION,
    included: ["three_new_concepts", "two_optional_included_refinements"], excluded: ["standard_final_render", "premium_final_render", "digital_art_export", "composition_export", "personalized_garment", "printing", "shipping"],
    authorizationHint: { quoteId: IDS.quote.bundle, checkedAt: FIXTURE_INSTANT, canAuthorize, reasonCodes: options.reasons ?? (canAuthorize ? [] : ["INSUFFICIENT_CREDITS"]), quoteVersionId: "mock-quote-version-1" },
    offerKind: "concept_bundle_3x2", projectId: IDS.project, approvedPlanVersionId: IDS.planVersion, directionIds: [...IDS.directions],
    includedRefinements: 2, finalRenderIncludedInThisPurchase: false, physicalGarmentIncluded: false, downstreamEligibility: downstream(options),
    standardFinalQualified: true, promoOffsetCredits: 0, paidTerms: paidTerms(),
  });
}

/** The zero-credit promo quote (offerKind promo_single_preview). It is not on a Studio screen; receipts and the offset check refer to it. */
export function promoQuote(): ReturnType<typeof PromoSinglePreviewQuoteV1Schema.parse> {
  return PromoSinglePreviewQuoteV1Schema.parse({
    quoteId: IDS.quote.promo, quoteVersionId: "mock-promo-quote-version-1", issuedAt: FIXTURE_INSTANT, expiresAt: FIXTURE_QUOTE_EXPIRES_AT,
    pricePolicyVersion: "mock-price-policy-0", capabilitySnapshotId: IDS.capabilitySnapshot, creditsQuoted: 0, maxHoldUnits: 0, wallet: wallet(SYNTHETIC_WALLET_SUFFICIENT_UNITS),
    consentTextVersion: TERMS_NOT_APPROVED_VERSION, included: ["one_optional_intro_preview"], excluded: ["three_new_concepts", "standard_final_render", "printing", "shipping"],
    authorizationHint: { quoteId: IDS.quote.promo, checkedAt: FIXTURE_INSTANT, canAuthorize: true, reasonCodes: [], quoteVersionId: "mock-promo-quote-version-1" },
    offerKind: "promo_single_preview", directionId: IDS.directions[0], finalRenderIncludedInThisPurchase: false, physicalGarmentIncluded: false,
  });
}

export function finalQuote(options: Readonly<{ canAuthorize?: boolean; reasons?: readonly string[]; walletUnits?: number }> = {}): ReturnType<typeof FinalStandardQuoteV1Schema.parse> {
  const canAuthorize = options.canAuthorize ?? true;
  return FinalStandardQuoteV1Schema.parse({
    quoteId: IDS.quote.final, quoteVersionId: "mock-final-quote-version-1", issuedAt: FIXTURE_INSTANT, expiresAt: FIXTURE_QUOTE_EXPIRES_AT,
    pricePolicyVersion: "mock-price-policy-0", capabilitySnapshotId: IDS.capabilitySnapshot, creditsQuoted: SYNTHETIC_FINAL_QUOTED_UNITS, maxHoldUnits: SYNTHETIC_FINAL_MAX_HOLD_UNITS,
    wallet: wallet(options.walletUnits ?? SYNTHETIC_WALLET_SUFFICIENT_UNITS), consentTextVersion: TERMS_NOT_APPROVED_VERSION,
    included: ["standard_final_render"], excluded: ["premium_final_render", "personalized_garment", "printing", "shipping"],
    authorizationHint: { quoteId: IDS.quote.final, checkedAt: FIXTURE_INSTANT, canAuthorize, reasonCodes: options.reasons ?? [], quoteVersionId: "mock-final-quote-version-1" },
    offerKind: "final_standard", sourceVersionId: IDS.concepts[0], modelQualificationSnapshotId: "mock-qualification-snapshot-1",
    finalRenderIncludedInThisPurchase: true, physicalGarmentIncluded: false, paidTerms: paidTerms(),
  });
}

// ---------- screen builders ----------

const briefDisplay = (entryMode: "guided" | "free" = "guided", revision = 1): Loose => ({ briefId: IDS.brief, revision, entryMode, summary: "Sample brief: a calm geometric mark with one short line of type.", exactText: ["SAMPLE"], referenceCount: 0, rightsAcknowledged: true });

function make(screenId: string, route: string, shape: Loose, over: ScreenOverrides = {}, defaults: { project?: boolean; status?: StatusInput | null; allowed?: readonly string[]; history?: readonly Loose[] } = {}): StudioScreenV1 {
  const stage = SCREEN_STAGE_MAP[screenId];
  const statusInput = over.status === undefined ? defaults.status : over.status;
  const status = statusInput === null || statusInput === undefined ? (defaults.project === false ? null : statusOf({ ...(defaults.allowed ? { allowed: defaults.allowed } : {}) })) : statusOf(statusInput);
  const withCaps = over.capabilities && status ? { ...status, capabilities: capabilities(over.capabilities) } : status;
  const value: Loose = {
    schemaVersion: "studio-screen.v1", route, projectId: defaults.project === false ? null : IDS.project, status: withCaps,
    availableActions: [...(over.allowed ?? defaults.allowed ?? [])], errorCode: over.errorCode ?? null, supportCases: [...(over.supportCases ?? [])], history: [...(over.history ?? defaults.history ?? [])],
    ...(over.recovery === undefined ? {} : { recovery: over.recovery }), screenId, stage, ...shape,
  };
  return StudioScreenV1Schema.parse(value);
}

export const screens = {
  entry: (over: ScreenOverrides = {}) => make("ST-00", "/studio", { entryModes: ["guide_me", "create_freely"], byoLink: "/customize" }, over, { project: false }),
  guided: (over: ScreenOverrides & { brief?: Loose | null } = {}) => make("ST-01", "/studio/guide", { brief: over.brief === undefined ? null : over.brief }, over, { project: false }),
  free: (over: ScreenOverrides & { brief?: Loose | null } = {}) => make("ST-02", "/studio/free", { brief: over.brief === undefined ? null : over.brief }, over, { project: false }),
  briefReview: (claim: "guest" | "sign_in_required" | "claim_pending" | "claimed" | "expired" | "conflict" = "guest", over: ScreenOverrides = {}) =>
    make("ST-03", `/studio/brief/${IDS.draft}`, { brief: briefDisplay(), guestClaimStatus: claim }, over, { project: false, allowed: ["resume"] }),
  directorPlanning: (over: ScreenOverrides = {}) => make("ST-04", PROJECT_ROUTE, { brief: briefDisplay(), plannerJobId: IDS.directorJob }, over, { status: { plan: unapprovedPlan() }, allowed: ["resume"] }),
  directorReview: (over: ScreenOverrides & { planRevision?: number; approved?: boolean } = {}) => make("ST-05", PROJECT_ROUTE, {
    plan: over.approved
      ? { kind: "approved", planVersionId: IDS.planVersion, approvedPlanRevision: over.planRevision ?? 1, briefVersionId: IDS.brief, approvalHash: APPROVAL_HASH, approvedAt: FIXTURE_INSTANT, directions: directions(), conceptSlots: [] }
      : { kind: "draft", draftPlanId: IDS.draftPlan, planRevision: over.planRevision ?? 1, briefVersionId: IDS.brief, directions: directions(), conceptSlots: [] },
  }, over, { status: { plan: unapprovedPlan() }, allowed: over.approved ? ["inspect_quote"] : ["approve_plan"] }),
  offerChoice: (promoState: "eligible" | "already_used" | "ineligible" | "unavailable" | "under_review" = "eligible", over: ScreenOverrides = {}) => make("ST-06", PROJECT_ROUTE, {
    promo: { state: promoState, explanatoryText: promoState === "eligible" ? "Sample: a free preview may be available when you sign in. This is not a promise." : "Sample: the free preview is not available in this state.", chosenDirectionId: null },
    offerDisclosures: ["One optional preview is separate from the paid package.", "A preview is not a final print file.", "Simulation, terms not approved."],
  }, over, { status: { promoStatus: promoState === "eligible" ? "eligible" : promoState === "under_review" ? "under_review" : promoState === "already_used" ? "claimed" : "unavailable" }, allowed: promoState === "eligible" ? ["authorize_promo", "inspect_quote"] : ["inspect_quote"] }),
  promoReview: (operation: Loose | null = null, promoState: "eligible" | "already_used" | "ineligible" | "unavailable" | "under_review" = "already_used", over: ScreenOverrides = {}) => make("ST-07", PROJECT_ROUTE, {
    promo: { state: promoState, explanatoryText: "Sample: this is the one free preview for this identity. It is a preview, not a final print file.", chosenDirectionId: IDS.directions[0] },
    promoOperation: operation ?? { state: "delivered", operationId: "mock-op-promo-1", persistedVersionId: "mock-version-promo-1", receipt: { kind: "settled", quoteId: IDS.quote.promo, operationId: "mock-op-promo-1", receiptId: "mock-receipt-promo-1", heldUnits: 0, settledUnits: 0 } },
  }, over, { status: { promoStatus: "claimed" }, allowed: ["inspect_quote", "open_support"] }),
  conceptQuote: (over: ScreenOverrides & { quote?: ReturnType<typeof bundleQuote> | null } = {}) => make("ST-08", PROJECT_ROUTE, { quote: over.quote === undefined ? bundleQuote() : over.quote }, over,
    { allowed: over.quote === null ? [] : ["inspect_quote", "authorize_bundle"] }),
  concepts: (id: "ST-09" | "ST-10" | "ST-11", kinds: readonly [SlotKind, SlotKind, SlotKind], over: ScreenOverrides & { selected?: 1 | 2 | 3 | null; refinements?: readonly Loose[]; packageState?: string } = {}) => {
    const view = bundleView(kinds, { selected: over.selected ?? null }), delivered = view.deliveredCount;
    const route = PROJECT_ROUTE;
    const allowed = id === "ST-11" ? ["select_concept", "skip_refinement", "authorize_refinement", "open_support"] : id === "ST-10" ? ["view_partial", "open_support"] : ["view_partial", "open_support"];
    const plan = { kind: "bundle_authorized", planVersionId: IDS.planVersion, approvalHash: APPROVAL_HASH, directions: directions(), conceptSlots: view.slots };
    const packageState = over.packageState ?? (delivered === 3 ? "delivered_3_of_3" : delivered > 0 ? "partial" : "authorized");
    return make(id, route, { conceptCards: view.cards, bundleFinancials: view.financials }, over, {
      status: { plan, delivered, packageState, operations: view.operations, financials: view.financials, allowed, refinements: over.refinements ?? [] }, allowed,
    });
  },
  refinement: (ordinal: 1 | 2, slot: Loose, over: ScreenOverrides = {}) => make(ordinal === 1 ? "ST-12" : "ST-13", PROJECT_ROUTE, { slot, sourceVersionId: IDS.concepts[0] }, over, {
    status: { delivered: 3, packageState: "refinements_open", refinements: [ordinal === 1 ? slot : refinementSlot(1, "skipped"), ordinal === 2 ? slot : refinementSlot(2, "available")] }, allowed: ["authorize_refinement", "skip_refinement", "restore_refinement"],
  }),
  finalQuote: (over: ScreenOverrides & { quote?: ReturnType<typeof finalQuote> | null } = {}) => make("ST-14", PROJECT_ROUTE, { quote: over.quote === undefined ? finalQuote() : over.quote }, over,
    { status: { delivered: 3, packageState: "refinements_open" }, allowed: over.quote === null ? ["open_support"] : ["inspect_final_quote", "authorize_final", "save_version"] }),
  finalUnavailable: (reasons: readonly string[] = ["STANDARD_FINAL_UNQUALIFIED"], over: ScreenOverrides = {}) => make("ST-15", PROJECT_ROUTE, { reasonCodes: [...reasons], savedVersions: conceptHistory() }, over,
    { status: { delivered: 3, packageState: "refinements_open", capabilities: capabilities({ qualifiedStandardFinal: "unavailable" }) }, allowed: ["save_version", "use_version", "open_support"] }),
  finalReview: (operation: Loose, over: ScreenOverrides & { finalVersionId?: string | null; packageState?: string } = {}) => make("ST-16", PROJECT_ROUTE, { finalOperation: operation, finalVersionId: over.finalVersionId ?? null }, over, {
    status: { delivered: 3, packageState: over.packageState ?? "closure_pending", operations: [operation] },
    allowed: over.finalVersionId ? ["use_version", "save_version", "request_quoted_revision", "report_quality", "open_support"] : ["open_support"],
  }),
  history: (versions: readonly Loose[] = [...conceptHistory(), historyItem("final", IDS.finalVersion, IDS.concepts[0], "Final (house art sample)", true, 0)], over: ScreenOverrides = {}) =>
    make("ST-17", `${PROJECT_ROUTE}/history`, { savedVersions: [...versions] }, over, { status: { delivered: 3, packageState: "closed" }, allowed: ["use_version", "save_version"], history: versions }),
};

export const finalOperation = {
  running: (): Loose => ({ state: "running", operationId: "mock-op-final-1", receipt: { kind: "reserved", quoteId: IDS.quote.final, operationId: "mock-op-final-1", receiptId: "mock-receipt-final-1", heldUnits: SYNTHETIC_FINAL_MAX_HOLD_UNITS, settledUnits: 0 } }),
  unknown: (): Loose => ({ state: "under_review", operationId: "mock-op-final-1", caseId: "mock-case-9", receipt: { kind: "under_review", quoteId: IDS.quote.final, operationId: "mock-op-final-1", receiptId: "mock-receipt-final-1", heldUnits: SYNTHETIC_FINAL_MAX_HOLD_UNITS, caseId: "mock-case-9" } }),
  delivered: (): Loose => ({ state: "delivered", operationId: "mock-op-final-1", persistedVersionId: IDS.finalVersion, receipt: { kind: "settled", quoteId: IDS.quote.final, operationId: "mock-op-final-1", receiptId: "mock-receipt-final-1", heldUnits: 0, settledUnits: SYNTHETIC_FINAL_QUOTED_UNITS } }),
  uncharged: (): Loose => ({ state: "verified_uncharged_failure", operationId: "mock-op-final-1", receipt: { kind: "released", quoteId: IDS.quote.final, operationId: "mock-op-final-1", receiptId: "mock-receipt-final-release-1", releasedUnits: SYNTHETIC_FINAL_MAX_HOLD_UNITS, heldUnits: 0 } }),
};

/** One golden screen per ST-00 to ST-17: the default, happy or neutral state of each. */
export const GOLDEN_SCREENS: Readonly<Record<string, StudioScreenV1>> = Object.freeze({
  "ST-00": screens.entry(),
  "ST-01": screens.guided(),
  "ST-02": screens.free(),
  "ST-03": screens.briefReview("guest"),
  "ST-04": screens.directorPlanning(),
  "ST-05": screens.directorReview(),
  "ST-06": screens.offerChoice("eligible"),
  "ST-07": screens.promoReview(),
  "ST-08": screens.conceptQuote(),
  "ST-09": screens.concepts("ST-09", ["running", "queued", "queued"]),
  "ST-10": screens.concepts("ST-10", ["delivered", "delivered", "unknown"], { supportCases: [supportCase(3, "partial_bundle", "under_review", "One concept is under review. Your hold for it is kept and it is not retried.")] }),
  "ST-11": screens.concepts("ST-11", ["delivered", "delivered", "delivered"], { selected: null, refinements: [refinementSlot(1, "available", null), refinementSlot(2, "available", null)], packageState: "refinements_open" }),
  "ST-12": screens.refinement(1, refinementSlot(1, "available")),
  "ST-13": screens.refinement(2, refinementSlot(2, "available")),
  "ST-14": screens.finalQuote(),
  "ST-15": screens.finalUnavailable(),
  "ST-16": screens.finalReview(finalOperation.delivered(), { finalVersionId: IDS.finalVersion, packageState: "closed" }),
  "ST-17": screens.history(),
});
