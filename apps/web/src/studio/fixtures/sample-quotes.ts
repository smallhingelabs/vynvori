// Parameterized quote builders for the M6a mock engine (SM1). Every number comes from ./amounts, the ONE module of synthetic whole-unit
// amounts, and this file lives in the fixtures folder because that is the only place allowed to read it (the isolation test enforces
// that). The engine asks these builders for a quote; it never sees a unit count, a price, a rate or a currency.
//
// Each builder returns a quote PARSED with the strict public schema, so a contract change fails the suite instead of drifting.
// Timestamps are the fixed marker instants of ./screens, not a clock and not an expiry policy.
import {
  ConceptBundleQuoteV1Schema, FinalPremiumQuoteV1Schema, FinalStandardQuoteV1Schema, PromoSinglePreviewQuoteV1Schema, PublicOperationV3Schema,
  type CustomerErrorCode, type PublicOperationV3,
} from "@vynvori/contracts";
import {
  SYNTHETIC_BUNDLE_MAX_HOLD_UNITS, SYNTHETIC_BUNDLE_QUOTED_UNITS, SYNTHETIC_FINAL_MAX_HOLD_UNITS, SYNTHETIC_FINAL_QUOTED_UNITS,
  SYNTHETIC_WALLET_INSUFFICIENT_UNITS, SYNTHETIC_WALLET_SUFFICIENT_UNITS,
} from "./amounts";
import { FIXTURE_INSTANT, FIXTURE_QUOTE_EXPIRES_AT, TERMS_NOT_APPROVED_VERSION } from "./screens";

export type SampleWalletKind = "sufficient" | "insufficient";
type Loose = Record<string, unknown>;

const walletUnits = (kind: SampleWalletKind): number => (kind === "sufficient" ? SYNTHETIC_WALLET_SUFFICIENT_UNITS : SYNTHETIC_WALLET_INSUFFICIENT_UNITS);
const wallet = (kind: SampleWalletKind): Loose => ({ unit: "credits", availableUnits: walletUnits(kind), reservedUnits: 0, heldForReviewUnits: 0, snapshotAt: FIXTURE_INSTANT, walletRevision: "mock-wallet-revision-1" });

/** True when the sample wallet covers the sample bundle. The engine uses this instead of comparing numbers itself. */
export const sampleWalletCoversBundle = (kind: SampleWalletKind): boolean => walletUnits(kind) >= SYNTHETIC_BUNDLE_QUOTED_UNITS;

const paidTerms = (): Loose => ({
  customerConsentTermsVersion: TERMS_NOT_APPROVED_VERSION, expiryTermsVersion: TERMS_NOT_APPROVED_VERSION, partialRemedyTermsVersion: TERMS_NOT_APPROVED_VERSION,
  rightsNoticeVersion: TERMS_NOT_APPROVED_VERSION, qualityRemedyTermsVersion: TERMS_NOT_APPROVED_VERSION, refinementClosureNoticeVersion: TERMS_NOT_APPROVED_VERSION,
});

export type SampleEligibleUse = "digital_art_export" | "personalized_garment";

export type SampleBundleQuoteInput = Readonly<{
  quoteId: string; quoteVersionId: string; projectId: string; approvedPlanVersionId: string; directionIds: readonly [string, string, string];
  capabilitySnapshotId: string; pricePolicyVersion: string; wallet: SampleWalletKind; canAuthorize: boolean; reasonCodes: readonly CustomerErrorCode[];
  /** Downstream uses that are eligible in this simulation. At least one is required for a bundle quote to exist (doc 23 invariant 2). */
  eligibleUses: readonly SampleEligibleUse[]; garmentStatus: "eligible" | "ineligible" | "under_review";
}>;

function downstream(input: SampleBundleQuoteInput): Loose {
  const digital = input.eligibleUses.includes("digital_art_export"), garment = input.garmentStatus === "eligible" && input.eligibleUses.includes("personalized_garment");
  return {
    region: "mock-region", evaluatedAt: FIXTURE_INSTANT,
    uses: [
      { kind: "digital_art_export", status: digital ? "eligible" : "ineligible", region: "mock-region", rightsDecision: digital ? "commercial_use_permitted" : "not_permitted", rightsPolicyVersion: "mock-rights-policy-0", restrictions: ["Simulation placeholder."], exclusionReasonCodes: digital ? [] : ["DOWNSTREAM_USE_UNAVAILABLE"], humanSummary: digital ? "Sample: digital export eligible in this simulation." : "Sample: digital export is not offered in this simulation." },
      { kind: "personalized_garment", status: input.garmentStatus, region: "mock-region", rightsDecision: garment ? "commercial_use_permitted" : "unverified", rightsPolicyVersion: garment ? "mock-rights-policy-0" : null, restrictions: ["No garment is promised by this quote."], exclusionReasonCodes: garment ? [] : ["RIGHTS_INELIGIBLE"], humanSummary: garment ? "Sample: garment route eligible in this simulation." : "Sample: garment route is not verified in this simulation." },
    ],
    quotedEligibleUses: [...input.eligibleUses], rightsNoticeVersion: TERMS_NOT_APPROVED_VERSION,
  };
}

/** The concept bundle quote (offerKind concept_bundle_3x2) for one project, parsed with the strict schema. */
export function buildBundleQuote(input: SampleBundleQuoteInput) {
  return ConceptBundleQuoteV1Schema.parse({
    quoteId: input.quoteId, quoteVersionId: input.quoteVersionId, issuedAt: FIXTURE_INSTANT, expiresAt: FIXTURE_QUOTE_EXPIRES_AT,
    pricePolicyVersion: input.pricePolicyVersion, capabilitySnapshotId: input.capabilitySnapshotId, creditsQuoted: SYNTHETIC_BUNDLE_QUOTED_UNITS, maxHoldUnits: SYNTHETIC_BUNDLE_MAX_HOLD_UNITS,
    wallet: wallet(input.wallet), consentTextVersion: TERMS_NOT_APPROVED_VERSION,
    included: ["three_new_concepts", "two_optional_included_refinements"], excluded: ["standard_final_render", "premium_final_render", "digital_art_export", "composition_export", "personalized_garment", "printing", "shipping"],
    authorizationHint: { quoteId: input.quoteId, checkedAt: FIXTURE_INSTANT, canAuthorize: input.canAuthorize, reasonCodes: [...input.reasonCodes], quoteVersionId: input.quoteVersionId },
    offerKind: "concept_bundle_3x2", projectId: input.projectId, approvedPlanVersionId: input.approvedPlanVersionId, directionIds: [...input.directionIds],
    includedRefinements: 2, finalRenderIncludedInThisPurchase: false, physicalGarmentIncluded: false, downstreamEligibility: downstream(input),
    standardFinalQualified: true, promoOffsetCredits: 0, paidTerms: paidTerms(),
  });
}

export type SamplePromoQuoteInput = Readonly<{
  quoteId: string; quoteVersionId: string; directionId: string; capabilitySnapshotId: string; pricePolicyVersion: string; wallet: SampleWalletKind;
  canAuthorize: boolean; reasonCodes: readonly CustomerErrorCode[];
}>;

/** The zero-credit promo quote (offerKind promo_single_preview): creditsQuoted and maxHoldUnits are fixed at 0 by the schema. */
export function buildPromoQuote(input: SamplePromoQuoteInput) {
  return PromoSinglePreviewQuoteV1Schema.parse({
    quoteId: input.quoteId, quoteVersionId: input.quoteVersionId, issuedAt: FIXTURE_INSTANT, expiresAt: FIXTURE_QUOTE_EXPIRES_AT,
    pricePolicyVersion: input.pricePolicyVersion, capabilitySnapshotId: input.capabilitySnapshotId, creditsQuoted: 0, maxHoldUnits: 0, wallet: wallet(input.wallet),
    consentTextVersion: TERMS_NOT_APPROVED_VERSION, included: ["one_optional_intro_preview"], excluded: ["three_new_concepts", "standard_final_render", "printing", "shipping"],
    authorizationHint: { quoteId: input.quoteId, checkedAt: FIXTURE_INSTANT, canAuthorize: input.canAuthorize, reasonCodes: [...input.reasonCodes], quoteVersionId: input.quoteVersionId },
    offerKind: "promo_single_preview", directionId: input.directionId, finalRenderIncludedInThisPurchase: false, physicalGarmentIncluded: false,
  });
}

// ---------- the separate final (SM2b, ADR-0026 D5 items 10 to 12) ----------

/** True when the sample wallet covers the sample final. The final is a separate quote and a separate hold from the bundle. */
export const sampleWalletCoversFinal = (kind: SampleWalletKind): boolean => walletUnits(kind) >= SYNTHETIC_FINAL_QUOTED_UNITS;

export type SampleFinalQuoteInput = Readonly<{
  quoteId: string; quoteVersionId: string; tier: "standard" | "premium"; sourceVersionId: string; modelQualificationSnapshotId: string;
  capabilitySnapshotId: string; pricePolicyVersion: string; wallet: SampleWalletKind; canAuthorize: boolean; reasonCodes: readonly CustomerErrorCode[];
}>;

/** The separate final quote (offerKind final_standard or final_premium). It carries the refinement-closure notice version the screen shows BEFORE consent. */
export function buildFinalQuote(input: SampleFinalQuoteInput) {
  const premium = input.tier === "premium";
  return (premium ? FinalPremiumQuoteV1Schema : FinalStandardQuoteV1Schema).parse({
    quoteId: input.quoteId, quoteVersionId: input.quoteVersionId, issuedAt: FIXTURE_INSTANT, expiresAt: FIXTURE_QUOTE_EXPIRES_AT,
    pricePolicyVersion: input.pricePolicyVersion, capabilitySnapshotId: input.capabilitySnapshotId, creditsQuoted: SYNTHETIC_FINAL_QUOTED_UNITS, maxHoldUnits: SYNTHETIC_FINAL_MAX_HOLD_UNITS,
    wallet: wallet(input.wallet), consentTextVersion: TERMS_NOT_APPROVED_VERSION,
    included: [premium ? "premium_final_render" : "standard_final_render"], excluded: [premium ? "standard_final_render" : "premium_final_render", "personalized_garment", "printing", "shipping"],
    authorizationHint: { quoteId: input.quoteId, checkedAt: FIXTURE_INSTANT, canAuthorize: input.canAuthorize, reasonCodes: [...input.reasonCodes], quoteVersionId: input.quoteVersionId },
    offerKind: premium ? "final_premium" : "final_standard", sourceVersionId: input.sourceVersionId, modelQualificationSnapshotId: input.modelQualificationSnapshotId,
    finalRenderIncludedInThisPurchase: true, physicalGarmentIncluded: false, paidTerms: paidTerms(),
  });
}

export type SampleFinalOperationInput = Readonly<{
  state: PublicOperationV3["state"]; operationId: string; quoteId: string; receiptId: string; releaseReceiptId: string; caseId: string | null; persistedVersionId: string | null;
}>;

/**
 * One final operation as the customer sees it, with the customer receipt that goes with its state: reserved while it runs, settled only for a
 * persisted delivery, released for a verified uncharged failure, held for review while the outcome is unknown or unsaved. Parsed with the strict
 * schema; it carries no provider field.
 */
export function buildFinalOperation(input: SampleFinalOperationInput): PublicOperationV3 {
  const base = { quoteId: input.quoteId, operationId: input.operationId, receiptId: input.receiptId }, caseId = input.caseId ?? "none";
  switch (input.state) {
    case "delivered":
      return PublicOperationV3Schema.parse({ state: "delivered", operationId: input.operationId, persistedVersionId: input.persistedVersionId, receipt: { kind: "settled", ...base, heldUnits: 0, settledUnits: SYNTHETIC_FINAL_QUOTED_UNITS } });
    case "verified_uncharged_failure":
      return PublicOperationV3Schema.parse({ state: "verified_uncharged_failure", operationId: input.operationId, receipt: { kind: "released", ...base, receiptId: input.releaseReceiptId, releasedUnits: SYNTHETIC_FINAL_MAX_HOLD_UNITS, heldUnits: 0 } });
    case "under_review":
    case "remedy_required":
      return PublicOperationV3Schema.parse({ state: input.state, operationId: input.operationId, caseId, receipt: { kind: "under_review", ...base, heldUnits: SYNTHETIC_FINAL_MAX_HOLD_UNITS, caseId } });
    default:
      return PublicOperationV3Schema.parse({ state: input.state, operationId: input.operationId, receipt: { kind: "reserved", ...base, heldUnits: SYNTHETIC_FINAL_MAX_HOLD_UNITS, settledUnits: 0 } });
  }
}
