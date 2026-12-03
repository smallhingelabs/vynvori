// The named scenario catalogue of the M6a mock Studio (SM0): CF-01 to CF-32 and the six derived cases of doc 24, the PE6 recovery cases
// that belong to Studio screens, and the provider scripts (D4). A scenario is chosen by NAME, never by chance or time. Outcomes advance
// one step at a time, and only when a user presses "Advance simulation" or a test sends the `advance` command.
//
// A scenario lists the screens it exercises, the capability and wallet it assumes, the scripted outcome of each operation it runs, and
// the screen VARIANTS it already has golden fixtures for. A scenario with no variants is covered by an engine or browser step named in
// `builtIn`; it is catalogued here so no case is silently dropped. Sources: 32-mock-fixtures-source.csv, doc 24, NEGATIVE-RECOVERY-ACCEPTANCE-CASES.csv.
import type { StudioScreenV1 } from "@vynvori/contracts";
import { SYNTHETIC_WALLET_INSUFFICIENT_UNITS } from "./amounts";
import { bundleQuote, finalOperation, finalQuote, historyItem, IDS, recovery, refinementSlot, screens, supportCase } from "./screens";

/** The five provider outcomes a script may name (D4). `route_unavailable` is a loss of the route after authorization. */
export type ProviderOutcome = "delivered" | "verified_zero_charge_failure" | "outcome_unknown" | "persistence_failed" | "route_unavailable";
export type OperationKey = "promo" | "concept_1" | "concept_2" | "concept_3" | "refinement_1" | "refinement_2" | "final";
export type ProviderScript = Readonly<Partial<Record<OperationKey, ProviderOutcome>>>;

/**
 * The path one operation follows, one entry per explicit `advance`. These are Plane B public states (doc 22). An unknown outcome ends
 * under review and is never retried, released or settled. A persistence failure ends under review and is never shown as delivered.
 */
export const ADVANCE_PATH: Readonly<Record<ProviderOutcome, readonly string[]>> = Object.freeze({
  delivered: ["queued", "running", "artifact_persisting", "delivered"],
  verified_zero_charge_failure: ["queued", "running", "verified_uncharged_failure"],
  outcome_unknown: ["queued", "running", "under_review"],
  persistence_failed: ["queued", "running", "artifact_persisting", "under_review"],
  route_unavailable: ["queued", "remedy_required"],
});

export type ScenarioVariant = Readonly<{ label: string; screen: StudioScreenV1 }>;
export type WalletKind = "sufficient" | "insufficient";
export type Scenario = Readonly<{
  id: string; title: string; caseIds: readonly string[]; screens: readonly string[]; wallet: WalletKind;
  /** Capability changes against the default snapshot, by field of AvailabilityV1. */
  capability: Readonly<Record<string, string>>;
  provider: ProviderScript; expectation: string;
  /** Which step proves the behaviour: SM0 has the golden variant only; later steps add the engine, routes and browser runs. */
  builtIn: readonly string[];
  variants: readonly ScenarioVariant[];
}>;

const ALL_AVAILABLE_CAPABILITY: Readonly<Record<string, string>> = Object.freeze({});
const v = (label: string, screen: StudioScreenV1): ScenarioVariant => ({ label, screen });
const unavailable = (field: string) => ({ [field]: "unavailable" } as const);

/** The engine step that owns a screen's behaviour: SM1 up to ST-08, SM2a for ST-09 to ST-11, SM2b from ST-12. SM8 adds the browser run. */
const engineStep = (screenId: string) => { const n = Number(screenId.slice(3)); return n <= 8 ? "SM1" : n <= 11 ? "SM2a" : "SM2b"; };

function scenario(s: Omit<Scenario, "wallet" | "capability" | "provider" | "variants" | "builtIn"> & Partial<Pick<Scenario, "wallet" | "capability" | "provider" | "variants" | "builtIn">>): Scenario {
  return Object.freeze({ wallet: "sufficient", capability: ALL_AVAILABLE_CAPABILITY, provider: {}, variants: [], builtIn: [...new Set([...s.screens.map(engineStep), "SM8"])], ...s });
}

export const SCENARIOS: readonly Scenario[] = Object.freeze([
  scenario({ id: "standard-final-unqualified", title: "Standard final unqualified before purchase", caseIds: ["CF-01"], screens: ["ST-00", "ST-06", "ST-08"], capability: unavailable("qualifiedStandardFinal"),
    expectation: "The concept package is unavailable, authorization is not offered, and the brief stays saved.",
    variants: [v("Quote not offered", screens.conceptQuote({ quote: null, errorCode: "STANDARD_FINAL_UNQUALIFIED", capabilities: unavailable("qualifiedStandardFinal"), allowed: ["open_support"] }))] }),
  scenario({ id: "apparel-route-unverified", title: "Final qualified, apparel route unverified", caseIds: ["CF-02"], screens: ["ST-00", "ST-06", "ST-08"],
    expectation: "The garment route is stated as a separate gate and no shirt is promised.", variants: [v("Garment under review, digital export eligible", screens.conceptQuote({ quote: bundleQuote() }))] }),
  scenario({ id: "standard-revoked-before-authorize", title: "Standard qualified at offer, revoked before authorize", caseIds: ["CF-03"], screens: ["ST-06", "ST-08"], capability: unavailable("qualifiedStandardFinal"),
    expectation: "The quote is stale, nothing runs, and a new consent is needed.",
    variants: [v("Quote stale after revocation", screens.conceptQuote({ quote: bundleQuote({ canAuthorize: false, reasons: ["QUOTE_STALE", "CONCEPT_MODEL_UNQUALIFIED"] }), errorCode: "QUOTE_STALE", allowed: ["inspect_quote"] }))] }),
  scenario({ id: "director-ok-concept-unavailable", title: "Director succeeds, concept model unavailable", caseIds: ["CF-04", "PE6-12"], screens: ["ST-04", "ST-05", "ST-08"], capability: unavailable("concept"),
    expectation: "Planning works and the draft is kept, but a paid package cannot be authorized.",
    variants: [
      v("Plan review while concepts are unavailable", screens.directorReview({ capabilities: unavailable("concept") })),
      v("Quote not offered, concept route unavailable", screens.conceptQuote({ quote: null, errorCode: "CONCEPT_MODEL_UNQUALIFIED", recovery: recovery.conceptRouteUnavailable("before_authorization"), capabilities: unavailable("concept"), allowed: ["open_support"] })),
    ] }),
  scenario({ id: "insufficient-credits", title: "Quote visible with insufficient credits", caseIds: ["CF-05"], screens: ["ST-08"], wallet: "insufficient",
    expectation: "The quote still shows, a top-up control is offered, and authorize is disabled.",
    variants: [v("Insufficient sample wallet", screens.conceptQuote({ quote: bundleQuote({ walletUnits: SYNTHETIC_WALLET_INSUFFICIENT_UNITS }), allowed: ["inspect_quote"] }))] }),
  scenario({ id: "topup-returns-to-changed-quote", title: "Top-up returns to an expired or changed quote", caseIds: ["CF-06"], screens: ["ST-08"],
    expectation: "The quote is re-evaluated with new terms shown, and a top-up never authorizes by itself.",
    variants: [v("Quote expired", screens.conceptQuote({ quote: bundleQuote({ canAuthorize: false, reasons: ["QUOTE_EXPIRED"] }), errorCode: "QUOTE_EXPIRED", allowed: ["inspect_quote"] }))] }),
  scenario({ id: "sso-interrupted-before-consent", title: "Sign-in interrupted before consent", caseIds: ["CF-07"], screens: ["ST-03", "ST-08"],
    expectation: "No hold and no execution, and the plan stays saved.",
    variants: [v("Sign-in required (simulation)", screens.briefReview("sign_in_required", { errorCode: "AUTH_REQUIRED" }))] }),
  scenario({ id: "promo-two-devices", title: "Promo eligible, one user, two devices", caseIds: ["CF-08"], screens: ["ST-06", "ST-07"], provider: { promo: "delivered" },
    expectation: "One identity claim, one delivered preview, and no duplicate claim.",
    variants: [v("Second device: already used", screens.offerChoice("already_used", { errorCode: "PROMO_ALREADY_USED" })), v("Preview delivered", screens.promoReview())] }),
  scenario({ id: "promo-then-bundle", title: "Promo on direction 2, then the 3+2 package", caseIds: ["CF-09"], screens: ["ST-06", "ST-07", "ST-08", "ST-11"],
    expectation: "A new paid concept for the same direction with its own asset and receipt, and no offset.", variants: [v("Bundle quote carries no promo offset", screens.conceptQuote())] }),
  scenario({ id: "promo-unknown-then-zero-charge", title: "Promo outcome unknown, then verified zero-charge failure", caseIds: ["CF-10"], screens: ["ST-07"], provider: { promo: "outcome_unknown" },
    expectation: "The claim is held, then released only on verified evidence.",
    variants: [v("Promo under review, claim held", screens.promoReview({ state: "under_review", operationId: "mock-op-promo-1", caseId: "mock-case-1", receipt: { kind: "under_review", quoteId: IDS.quote.promo, operationId: "mock-op-promo-1", receiptId: "mock-receipt-promo-1", heldUnits: 0, caseId: "mock-case-1" } }, "under_review", { status: { promoStatus: "under_review", allowed: ["open_support"] }, errorCode: "PROVIDER_OUTCOME_UNKNOWN", supportCases: [supportCase(1, "financial_reconciliation", "under_review", "The preview outcome is being checked. Your free preview claim is held.")] }))] }),
  scenario({ id: "promo-persistence-fails", title: "Promo delivered, storage fails", caseIds: ["CF-11", "PE6-10"], screens: ["ST-07"], provider: { promo: "persistence_failed" },
    expectation: "Persistence is unconfirmed, the preview is not shown as delivered, the claim is held, and a case opens.",
    variants: [v("Persistence under review", screens.promoReview({ state: "under_review", operationId: "mock-op-promo-1", caseId: "mock-case-1", receipt: { kind: "under_review", quoteId: IDS.quote.promo, operationId: "mock-op-promo-1", receiptId: "mock-receipt-promo-1", heldUnits: 0, caseId: "mock-case-1" } }, "under_review", { status: { promoStatus: "under_review", allowed: ["open_support"] }, errorCode: "ARTIFACT_PERSISTENCE_UNCONFIRMED", recovery: recovery.promoPersistenceUnderReview(), supportCases: [supportCase(1, "financial_reconciliation", "open", "The preview was not saved safely. A case is open.")] }))] }),
  scenario({ id: "batch-0-1-2-3", title: "Concept batch from 0/3 to 3/3", caseIds: ["CF-12"], screens: ["ST-09", "ST-10", "ST-11"], provider: { concept_1: "delivered", concept_2: "delivered", concept_3: "delivered" },
    expectation: "Three independent cards, an accurate delivered count, and no fake sequential labels.",
    variants: [
      v("0 of 3", screens.concepts("ST-09", ["queued", "queued", "queued"])),
      v("1 of 3", screens.concepts("ST-10", ["delivered", "running", "queued"])),
      v("2 of 3", screens.concepts("ST-10", ["delivered", "delivered", "persisting"])),
      v("3 of 3", screens.concepts("ST-11", ["delivered", "delivered", "delivered"], { refinements: [refinementSlot(1, "available", null), refinementSlot(2, "available", null)], packageState: "refinements_open" })),
    ] }),
  scenario({ id: "two-persisted-third-zero-charge", title: "2/3 persisted, third verified zero-charge failure", caseIds: ["CF-13"], screens: ["ST-10"], provider: { concept_1: "delivered", concept_2: "delivered", concept_3: "verified_zero_charge_failure" },
    expectation: "A same-slot recovery is offered only after a fresh consent and a new key, and the bundle is never billed twice.",
    variants: [v("Third slot released, uncharged", screens.concepts("ST-10", ["delivered", "delivered", "uncharged"], { supportCases: [supportCase(3, "partial_bundle", "open", "One concept did not complete and was not charged. You may ask to try that slot again.")] }))] }),
  scenario({ id: "two-persisted-third-unknown", title: "2/3 persisted, third unknown after submission", caseIds: ["CF-14"], screens: ["ST-10"], provider: { concept_1: "delivered", concept_2: "delivered", concept_3: "outcome_unknown" },
    expectation: "The same operation id, a hold, a case, and no automatic paid retry.",
    variants: [v("Third slot under review", screens.concepts("ST-10", ["delivered", "delivered", "unknown"], { errorCode: "PROVIDER_OUTCOME_UNKNOWN", supportCases: [supportCase(3, "partial_bundle", "under_review", "One concept is under review. Your hold for it is kept and it is not retried.")] }))] }),
  scenario({ id: "three-stored-settlement-pending", title: "3/3 stored, settlement pending", caseIds: ["CF-15"], screens: ["ST-11"],
    expectation: "The artwork shows with an accurate held and settled customer receipt.",
    variants: [v("Delivered, still held", screens.concepts("ST-11", ["delivered_settlement_pending", "delivered_settlement_pending", "delivered_settlement_pending"], { packageState: "delivered_3_of_3" }))] }),
  scenario({ id: "skip-1-use-2", title: "Skip slot 1, use slot 2", caseIds: ["CF-16"], screens: ["ST-12", "ST-13"], provider: { refinement_2: "delivered" },
    expectation: "Slot 1 is skipped and reversible, and slot 2 binds to the selected source version.",
    variants: [v("Slot 1 skipped", screens.refinement(1, refinementSlot(1, "skipped"))), v("Slot 2 available", screens.refinement(2, refinementSlot(2, "available")))] }),
  scenario({ id: "skip-both-reopen", title: "Skip both, reopen before the final", caseIds: ["CF-17"], screens: ["ST-12", "ST-14"],
    expectation: "Both slots are usable again while the package is open, with no extra charge.",
    variants: [v("Slot 1 restored", screens.refinement(1, refinementSlot(1, "available"))), v("Final quote with open slots", screens.finalQuote())] }),
  scenario({ id: "refinement-disliked", title: "Delivered refinement disliked", caseIds: ["CF-18", "PE6-17"], screens: ["ST-12", "ST-13", "ST-16"], provider: { refinement_1: "delivered" },
    expectation: "The slot stays delivered, a quality case is optional, and nothing is reversed.",
    variants: [v("Slot 1 used, quality case open", screens.refinement(1, refinementSlot(1, "used"), { supportCases: [supportCase(4, "quality_issue", "open", "Your note is recorded. This does not change your slots or your balance.")] }))] }),
  scenario({ id: "switch-concept-after-branch", title: "Switch the selected concept after a delivered branch", caseIds: ["CF-19", "PE6-19"], screens: ["ST-11", "ST-12", "ST-17"],
    expectation: "The old branch persists, the used slot stays spent, and an unused slot applies to the new source after confirmation.",
    variants: [v("History keeps both branches", screens.history([...[0, 1, 2].map(i => historyItem("concept", IDS.concepts[i] as string, null, `Concept ${i + 1} (house art sample)`, false, i)), historyItem("refinement", IDS.refinement, IDS.concepts[0], "Refinement 1 (house art sample)", true, 0)]))] }),
  scenario({ id: "edit-brief-after-approval", title: "Edit the brief after an approved plan and purchased slots", caseIds: ["CF-20", "PE6-01", "PE6-02"], screens: ["ST-05", "ST-08", "ST-11", "ST-12"],
    expectation: "A new plan and quote are needed, old assets are kept, and old slots do not transfer.",
    variants: [v("New draft plan, no approval hash", screens.directorReview({ planRevision: 2 })), v("Old quote stale", screens.conceptQuote({ quote: null, errorCode: "PLAN_STALE", allowed: ["open_support"] }))] }),
  scenario({ id: "final-quote-viewed-only", title: "View the final quote without submitting", caseIds: ["CF-21"], screens: ["ST-14", "ST-16"],
    expectation: "Unused slots stay open.", variants: [v("Final quote shown", screens.finalQuote())] }),
  scenario({ id: "final-unknown", title: "Final submitted, provider outcome unknown", caseIds: ["CF-22", "PE6-09"], screens: ["ST-14", "ST-16"], provider: { final: "outcome_unknown" },
    expectation: "The package is closure pending, included slots are blocked and not forfeited, and a case is open.",
    variants: [v("Final under review", screens.finalReview(finalOperation.unknown(), { errorCode: "PACKAGE_CLOSURE_PENDING", recovery: recovery.finalUnresolvedOpen(finalOperation.unknown()), supportCases: [supportCase(9, "financial_reconciliation", "under_review", "The final outcome is under review. Nothing is retried.")] }))] }),
  scenario({ id: "final-uncharged-failure", title: "Final submitted, verified uncharged failure", caseIds: ["CF-23", "PE6-08"], screens: ["ST-16"], provider: { final: "verified_zero_charge_failure" },
    expectation: "The package reopens, slot eligibility is restored, and nothing is settled arbitrarily.",
    variants: [v("Reopened after release", screens.finalReview(finalOperation.uncharged(), { packageState: "refinements_open", recovery: recovery.finalUnchargedInitial() }))] }),
  scenario({ id: "revised-final-uncharged-failure", title: "Revised final fails uncharged after the package closed", caseIds: ["PE6-23"], screens: ["ST-16"], provider: { final: "verified_zero_charge_failure" },
    expectation: "The original package stays closed and no refinement is restored.",
    variants: [v("Original stays closed", screens.finalReview(finalOperation.uncharged(), { packageState: "closed", finalVersionId: IDS.finalVersion, recovery: recovery.finalUnchargedRevision() }))] }),
  scenario({ id: "final-delivered-saved", title: "Final delivered, saved without using", caseIds: ["CF-24"], screens: ["ST-16", "ST-17"], provider: { final: "delivered" },
    expectation: "The package closes with the disclosed forfeiture, and the receipt is independent of Use.",
    variants: [v("Final delivered", screens.finalReview(finalOperation.delivered(), { finalVersionId: IDS.finalVersion, packageState: "closed" })), v("History with final", screens.history())] }),
  scenario({ id: "final-objective-defect", title: "Final delivered, objective nonconformance reported", caseIds: ["CF-25"], screens: ["ST-16"], provider: { final: "delivered" },
    expectation: "A review case with immutable evidence opens, and no credit is issued by the report itself.",
    variants: [v("Quality case under review", screens.finalReview(finalOperation.delivered(), { finalVersionId: IDS.finalVersion, packageState: "closed", supportCases: [supportCase(5, "quality_issue", "under_review", "Your report is recorded and under review. It does not change your balance or reopen the package.")] }))] }),
  scenario({ id: "final-aesthetic-complaint", title: "Final delivered, aesthetic preference complaint", caseIds: ["CF-26"], screens: ["ST-16"], provider: { final: "delivered" },
    expectation: "No automatic refund, and a quoted revision or a review is offered.",
    variants: [v("Quoted revision offered", screens.finalReview(finalOperation.delivered(), { finalVersionId: IDS.finalVersion, packageState: "closed" }))] }),
  scenario({ id: "billed-no-persisted-deliverable", title: "Provider billed, no persisted deliverable", caseIds: ["CF-27"], screens: ["ST-16"], provider: { final: "persistence_failed" },
    expectation: "A case opens, customer credit truth is kept separate, and no invoice is implied as a debit.",
    variants: [v("Persistence under review", screens.finalReview(finalOperation.unknown(), { errorCode: "ARTIFACT_PERSISTENCE_UNCONFIRMED", supportCases: [supportCase(9, "financial_reconciliation", "open", "The final was not saved safely. A case is open.")] }))] }),
  scenario({ id: "reconnect-two-devices", title: "Refresh and reconnect on two devices during a run", caseIds: ["CF-29"], screens: ["ST-09", "ST-10", "ST-16"],
    expectation: "The same operation ids and receipts, with no hidden request and no announcement spam.", builtIn: ["SM1", "SM2a", "SM3b", "SM8"] }),
  scenario({ id: "narrow-widths", title: "320, 390 and 200% text with keyboard use", caseIds: ["CF-30"], screens: ["ST-05", "ST-08", "ST-10", "ST-16"],
    expectation: "Rights and quote text stay unobscured, a list alternative exists, and focus is not stolen.", builtIn: ["SM4", "SM5", "SM6", "SM7", "SM8"] }),
  scenario({ id: "no-final-expiry-not-configured", title: "No final purchased, expiry not configured", caseIds: ["CF-32"], screens: ["ST-13", "ST-14"],
    expectation: "Nothing is forfeited silently, and the paid flow stays blocked pending approved terms.",
    variants: [v("Terms not approved", screens.finalQuote({ quote: finalQuote({ canAuthorize: false, reasons: ["TERMS_NOT_APPROVED"] }), errorCode: "TERMS_NOT_APPROVED", allowed: ["inspect_final_quote", "save_version"] }))] }),

  // The six derived cases of doc 24.
  scenario({ id: "no-qualified-downstream-use", title: "No qualified downstream use although Standard is available", caseIds: ["D-01"], screens: ["ST-08"],
    expectation: "Authorization is not offered, and the reason names the missing downstream use.",
    variants: [v("Downstream use unavailable", screens.conceptQuote({ quote: null, errorCode: "DOWNSTREAM_USE_UNAVAILABLE", allowed: ["open_support"] }))] }),
  scenario({ id: "route-revoked-after-bundle-paid", title: "Route revoked after the bundle was paid", caseIds: ["D-02", "PE6-13"], screens: ["ST-09", "ST-10"], provider: { concept_1: "route_unavailable", concept_2: "route_unavailable", concept_3: "route_unavailable" },
    expectation: "Operations and holds are kept, a case opens, expiry pauses, and nothing is retried blindly or forfeited.",
    variants: [v("Route lost after authorization", screens.concepts("ST-09", ["remedy", "remedy", "remedy"], { errorCode: "CONCEPT_MODEL_UNQUALIFIED", recovery: recovery.conceptRouteUnavailable("after_authorization"), supportCases: [supportCase(1, "lost_capability", "open", "The concept route is unavailable. Your operations and holds are kept and a case is open.")] }))] }),
  scenario({ id: "billed-but-storage-failed", title: "Provider billed, storage failed on a concept", caseIds: ["D-03"], screens: ["ST-10"], provider: { concept_1: "delivered", concept_2: "delivered", concept_3: "persistence_failed" },
    expectation: "The concept is not shown as delivered, a case opens, and customer receipts stay separate from any provider charge.",
    variants: [v("Persistence failed on slot 3", screens.concepts("ST-10", ["delivered", "delivered", "persist_failed"], { errorCode: "ARTIFACT_PERSISTENCE_UNCONFIRMED", supportCases: [supportCase(3, "partial_bundle", "open", "One concept was not saved safely and is not shown as delivered. A case is open.")] }))] }),
  scenario({ id: "compare-partial-no-final", title: "Compare 1/3 and 2/3, normal final blocked", caseIds: ["D-04"], screens: ["ST-10", "ST-11"],
    expectation: "Delivered concepts are viewable, and selection and the final path stay blocked until 3/3 or an approved remedy.",
    variants: [v("2 of 3, no select action", screens.concepts("ST-10", ["delivered", "delivered", "unknown"]))] }),
  scenario({ id: "rights-unavailable-planning-works", title: "Live rights unavailable while draft planning works", caseIds: ["D-05"], screens: ["ST-05", "ST-08"],
    expectation: "The plan can be reviewed, and a package is not offered.",
    variants: [v("Rights not eligible", screens.conceptQuote({ quote: null, errorCode: "RIGHTS_INELIGIBLE", allowed: ["open_support"] }))] }),
  scenario({ id: "final-forfeiture-notice", title: "Explicit forfeiture notice at final consent", caseIds: ["D-06", "CF-32"], screens: ["ST-14"],
    expectation: "The unused-slot disclosure is shown before consent, marked simulation, terms not approved.",
    variants: [v("Final quote with the disclosure notice version", screens.finalQuote())] }),

  // PE6 boundary cases that need no screen variant: the strict public boundary is proven by schema tests, and the customer leak scan runs over every fixture.
  scenario({ id: "strict-public-boundaries", title: "Strict request and projection boundaries; no staff or provider field in a customer projection", caseIds: ["PE6-21", "PE6-25"], screens: ["ST-08", "ST-16"],
    expectation: "An unknown field or an invalid union discriminant fails closed, and no customer projection carries a staff, refund, evidence, idempotency or invoice field. Customer half of PE6-25 only.",
    builtIn: ["SM0", "SM3a", "SM3b"] }),

  // PE6 recovery cases that belong to Studio screens and have a golden variant.
  scenario({ id: "director-quota-reached", title: "Director quota reached", caseIds: ["PE6-11"], screens: ["ST-04"],
    expectation: "The brief stays saved, no plan is approved, and no retry time is invented.",
    variants: [v("Quota reached", screens.directorPlanning({ errorCode: null, recovery: recovery.directorQuota(), allowed: ["resume"] }))] }),
]);

/** Cases the plan names that SM0 does not catalogue as scenarios, with the reason. None is silently dropped. */
export const OUT_OF_SCOPE_CASES: Readonly<Record<string, string>> = Object.freeze({
  "CF-28": "Staff RBAC and remedies belong to M8a.",
  "CF-31": "A documentation statement that visual approval is separate from backend acceptance; repeated in the SM9 evidence record.",
  "PE6-18": "Audited remedy execution belongs to M8a.",
  "PE6-25:staff": "The staff half of PE6-25 (the staff projection) belongs to M8a; only the customer half is in scope here.",
  "PE6-24": "Remedy replay belongs to M8a and stays NOT_RUN.",
});

/** The case ids M6a SM0 must catalogue (M6a-Plan section 9). */
export const IN_SCOPE_CASE_IDS: readonly string[] = Object.freeze([
  ...Array.from({ length: 27 }, (_, index) => `CF-${String(index + 1).padStart(2, "0")}`), "CF-29", "CF-30", "CF-32",
  "D-01", "D-02", "D-03", "D-04", "D-05", "D-06",
  "PE6-01", "PE6-02", "PE6-08", "PE6-09", "PE6-10", "PE6-11", "PE6-12", "PE6-13", "PE6-17", "PE6-19", "PE6-21", "PE6-23", "PE6-25",
]);

/** Plane A/B screens whose variants a scenario provides, for the gallery. */
export const variantsFor = (screenId: string): readonly Readonly<{ scenarioId: string; scenarioTitle: string; caseIds: readonly string[]; label: string; screen: StudioScreenV1 }>[] =>
  SCENARIOS.flatMap(item => item.variants.filter(variant => variant.screen.screenId === screenId).map(variant => ({ scenarioId: item.id, scenarioTitle: item.title, caseIds: item.caseIds, label: variant.label, screen: variant.screen })));
