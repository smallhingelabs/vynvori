// The simulated environment, the capability snapshot and the bundle quote (ADR-0026 D5 item 6, F4 of M6a-Plan).
//
// The environment a project runs in is DERIVED, never stored whole: defaults, then the named scenario, then the engine's scenario overlay,
// then whatever a mock-only simulation control changed (a revocation, a price-policy change, a top-up). The quote the customer sees is
// rebuilt from that environment every time a screen is built, so a quote can never claim an eligibility the environment no longer has.
// The guards come from @vynvori/contracts (quoteGrantsEligibleBundleAuthorization, promoNeverOffsetsBundle); this file does not reimplement them.
// No number, price, rate or currency appears here: amounts come from the fixtures folder through the sample-quote builders.
import {
  AvailabilityV1Schema, promoNeverOffsetsBundle, quoteGrantsEligibleBundleAuthorization,
  type AvailabilityV1, type CustomerErrorCode, type QuoteViewV3,
} from "@vynvori/contracts";
import { quoteIdBelongsToStorefront, quoteIdFor, type StudioScope } from "../scope";
import { FIXTURE_INSTANT, RIGHTS_PLACEHOLDER } from "../fixtures/screens";
import { SCENARIOS, type Scenario } from "../fixtures/scenarios";
import { buildBundleQuote, buildPromoQuote, sampleWalletCoversBundle, type SampleEligibleUse, type SampleWalletKind } from "../fixtures/sample-quotes";
import { deterministicId, sha256Hex } from "./idempotency";
import { CAPABILITY_FIELDS, moveStage, ok, reject, type Capability, type CapabilityField, type EngineContext, type Outcome, type ProjectRecord, type StoredQuote } from "./store";

export const BASE_PRICE_POLICY_VERSION = "mock-price-policy-0";
const REGION = "mock-region";

export const scenarioById = (id: string | null): Scenario | null => (id === null ? null : SCENARIOS.find(scenario => scenario.id === id) ?? null);

const DEFAULT_CAPABILITIES: Readonly<Record<CapabilityField, Capability>> = Object.freeze({
  concept: "available", director: "available", promo: "available", qualifiedStandardFinal: "available", qualifiedPremiumFinal: "unavailable",
  digitalArtExportLicensed: "available", garmentProductionQualified: "unavailable",
});

/**
 * Scenarios whose `capability` describes the state AFTER a revocation, not the state at the start (CF-03: qualified at the offer, revoked before
 * authorize). Their capability is applied only when a simulation control says so.
 */
export const LATE_REVOCATION_SCENARIOS: ReadonlySet<string> = new Set(["standard-revoked-before-authorize"]);

/**
 * Where the SM0 catalogue leaves `capability` empty but the narrative needs the engine to refuse, the engine adds the cause here. It only
 * complements the catalogue; it never contradicts it.
 */
const SCENARIO_OVERLAY: Readonly<Record<string, Readonly<{ capability?: Readonly<Partial<Record<CapabilityField, Capability>>>; rightsEligible?: false }>>> = Object.freeze({
  "no-qualified-downstream-use": { capability: { digitalArtExportLicensed: "unavailable" } },
  "rights-unavailable-planning-works": { rightsEligible: false },
});

export type Environment = Readonly<{ capabilities: Readonly<Record<CapabilityField, Capability>>; rightsEligible: boolean; pricePolicyVersion: string; wallet: SampleWalletKind }>;

const isCapability = (value: unknown): value is Capability => value === "available" || value === "unavailable" || value === "under_review";

export function environmentFor(record: ProjectRecord, scenario: Scenario | null): Environment {
  const capabilities: Record<CapabilityField, Capability> = { ...DEFAULT_CAPABILITIES };
  if (scenario && !LATE_REVOCATION_SCENARIOS.has(scenario.id)) {
    for (const field of CAPABILITY_FIELDS) { const value = scenario.capability[field]; if (isCapability(value)) capabilities[field] = value; }
  }
  const overlay = scenario ? SCENARIO_OVERLAY[scenario.id] : undefined;
  if (overlay?.capability) for (const field of CAPABILITY_FIELDS) { const value = overlay.capability[field]; if (value) capabilities[field] = value; }
  for (const field of CAPABILITY_FIELDS) { const value = record.simulation.capability[field]; if (value) capabilities[field] = value; }
  const rightsEligible = record.simulation.rightsEligible ?? overlay?.rightsEligible ?? true;
  return { capabilities, rightsEligible, pricePolicyVersion: record.simulation.pricePolicyVersion ?? BASE_PRICE_POLICY_VERSION, wallet: record.simulation.wallet ?? scenario?.wallet ?? "sufficient" };
}

/** One id per distinct capability state. A quote carries the snapshot it was made under; a different snapshot makes it stale. */
export const snapshotIdOf = (env: Environment): string =>
  `mock-cap-${sha256Hex(JSON.stringify([env.capabilities, env.rightsEligible, REGION])).slice(0, 16)}`;

/** The public capability projection (AvailabilityV1). Parsed with the strict schema. */
export function availabilityOf(env: Environment): AvailabilityV1 {
  const c = env.capabilities;
  return AvailabilityV1Schema.parse({
    atIso: FIXTURE_INSTANT, capabilitySnapshotId: snapshotIdOf(env), region: REGION, concept: c.concept, director: c.director, promo: c.promo,
    qualifiedStandardFinal: c.qualifiedStandardFinal, qualifiedPremiumFinal: c.qualifiedPremiumFinal, digitalArtExportLicensed: c.digitalArtExportLicensed,
    garmentProductionQualified: c.garmentProductionQualified, rightsSummary: RIGHTS_PLACEHOLDER, customerRestrictions: [],
  });
}

// ---------- the verdict: may a bundle quote exist at all ----------

export type BundleVerdict =
  | Readonly<{ offered: true; eligibleUses: readonly SampleEligibleUse[]; garmentStatus: "eligible" | "under_review" }>
  | Readonly<{ offered: false; refusal: CustomerErrorCode }>;

/**
 * Doc 23 invariant 2: a bundle quote exists only with a current qualified Standard final and at least one permitted downstream use.
 * Rights, the concept route and the downstream use are checked in the order the customer can act on them.
 */
export function evaluateBundle(env: Environment): BundleVerdict {
  const c = env.capabilities;
  if (c.qualifiedStandardFinal !== "available") return { offered: false, refusal: "STANDARD_FINAL_UNQUALIFIED" };
  if (c.concept !== "available") return { offered: false, refusal: "CONCEPT_MODEL_UNQUALIFIED" };
  if (!env.rightsEligible) return { offered: false, refusal: "RIGHTS_INELIGIBLE" };
  const eligibleUses: SampleEligibleUse[] = [];
  if (c.digitalArtExportLicensed === "available") eligibleUses.push("digital_art_export");
  if (c.garmentProductionQualified === "available") eligibleUses.push("personalized_garment");
  if (eligibleUses.length === 0) return { offered: false, refusal: "DOWNSTREAM_USE_UNAVAILABLE" };
  return { offered: true, eligibleUses, garmentStatus: c.garmentProductionQualified === "available" ? "eligible" : "under_review" };
}

// ---------- minting and viewing the bundle quote ----------

/** Mint the quote identity for the current approved plan under the current environment. Identity only; the view is rebuilt on every read. */
export function mintBundleQuote(scope: StudioScope, record: ProjectRecord, env: Environment): StoredQuote | null {
  const plan = record.approved;
  if (!plan) return null;
  const quoteId = quoteIdFor({ storefrontId: scope.storefrontId, projectId: record.projectId, planHash: plan.approvalHash, pricePolicyVersion: env.pricePolicyVersion });
  return {
    quoteId, quoteVersionId: deterministicId("qv", quoteId, snapshotIdOf(env)), approvedPlanVersionId: plan.planVersionId,
    directionIds: plan.directions.map(direction => direction.directionId), capabilitySnapshotId: snapshotIdOf(env), pricePolicyVersion: env.pricePolicyVersion,
  };
}

export type BundleQuoteView = Readonly<{ quote: Extract<QuoteViewV3, { offerKind: "concept_bundle_3x2" }> | null; errorCode: CustomerErrorCode | null; canAuthorize: boolean; reasons: readonly CustomerErrorCode[] }>;

/**
 * The bundle quote screen content for a project, rebuilt from the current environment. A quote the customer was shown stays visible, but
 * with authorization disabled and the reasons named, when the plan, the capability snapshot or the price policy has moved on or the wallet
 * cannot cover it. When no quote can exist now (the verdict refuses), `quote` is null and the code names why.
 */
export function bundleQuoteView(scope: StudioScope, record: ProjectRecord, env: Environment): BundleQuoteView {
  const stored = record.bundleQuote, verdict = evaluateBundle(env);
  if (!verdict.offered) return { quote: null, errorCode: stored ? "QUOTE_STALE" : verdict.refusal, canAuthorize: false, reasons: [verdict.refusal] };
  if (!stored || !record.approved) return { quote: null, errorCode: "PLAN_NOT_APPROVED", canAuthorize: false, reasons: ["PLAN_NOT_APPROVED"] };
  const reasons: CustomerErrorCode[] = [];
  if (stored.approvedPlanVersionId !== record.approved.planVersionId) reasons.push("PLAN_STALE");
  if (stored.capabilitySnapshotId !== snapshotIdOf(env) || stored.pricePolicyVersion !== env.pricePolicyVersion) reasons.push("QUOTE_STALE");
  if (!quoteIdBelongsToStorefront(stored.quoteId, scope.storefrontId)) reasons.push("QUOTE_STALE");
  if (!sampleWalletCoversBundle(env.wallet)) reasons.push("INSUFFICIENT_CREDITS");
  const directionIds = stored.directionIds as readonly [string, string, string];
  const built = buildBundleQuote({
    quoteId: stored.quoteId, quoteVersionId: stored.quoteVersionId, projectId: record.projectId, approvedPlanVersionId: stored.approvedPlanVersionId, directionIds,
    capabilitySnapshotId: stored.capabilitySnapshotId, pricePolicyVersion: stored.pricePolicyVersion, wallet: env.wallet, canAuthorize: reasons.length === 0, reasonCodes: reasons,
    eligibleUses: verdict.eligibleUses, garmentStatus: verdict.garmentStatus,
  });
  const canAuthorize = reasons.length === 0 && quoteGrantsEligibleBundleAuthorization(built);
  return { quote: built, errorCode: canAuthorize ? null : (reasons[0] ?? null), canAuthorize, reasons };
}

/** The promo quote the customer was shown, rebuilt from the environment. Zero credits by schema; a promo never offsets the bundle (invariant 4). */
export function promoQuoteView(scope: StudioScope, record: ProjectRecord, env: Environment) {
  const stored = record.promo.quote;
  if (!stored || !stored.directionId) return null;
  const reasons: CustomerErrorCode[] = [];
  if (!record.approved || stored.approvedPlanVersionId !== record.approved.planVersionId) reasons.push("PLAN_STALE");
  if (stored.capabilitySnapshotId !== snapshotIdOf(env) || stored.pricePolicyVersion !== env.pricePolicyVersion) reasons.push("QUOTE_STALE");
  if (!quoteIdBelongsToStorefront(stored.quoteId, scope.storefrontId)) reasons.push("QUOTE_STALE");
  const quote = buildPromoQuote({
    quoteId: stored.quoteId, quoteVersionId: stored.quoteVersionId, directionId: stored.directionId, capabilitySnapshotId: stored.capabilitySnapshotId,
    pricePolicyVersion: stored.pricePolicyVersion, wallet: env.wallet, canAuthorize: reasons.length === 0, reasonCodes: reasons,
  });
  // Invariant 4, checked whenever both quotes exist: the free preview never offsets or double-counts toward the paid package.
  const bundle = record.bundleQuote && record.approved ? bundleQuoteView(scope, record, env).quote : null;
  if (bundle && !promoNeverOffsetsBundle(quote, bundle)) throw new Error("A promo quote must never offset the bundle quote");
  return quote;
}

// ---------- the quote_bundle command ----------

/** Show the 3+2 bundle quote for the approved plan. Allowed from the offer choice, after the promo, and again to refresh a stale quote. */
export function quoteBundle(ctx: EngineContext, record: ProjectRecord, command: Readonly<{ approvedPlanVersionId: string; directionIds: readonly string[] }>): Outcome {
  if (!record.approved) {
    return record.retiredPlanVersionIds.includes(command.approvedPlanVersionId)
      ? reject("PLAN_STALE", "The brief changed, so that plan is no longer current.")
      : reject("PLAN_NOT_APPROVED", "Approve the plan before asking for a quote.");
  }
  if (!["offer_choice", "promo_review", "bundle_quote"].includes(record.stage)) return reject("WRONG_STAGE", "A bundle quote is asked for from the offer screen.");
  if (command.approvedPlanVersionId !== record.approved.planVersionId) return reject("PLAN_STALE", "The plan changed after you read it.");
  const approvedIds = record.approved.directions.map(direction => direction.directionId);
  if (command.directionIds.length !== 3 || new Set(command.directionIds).size !== 3 || !approvedIds.every(id => command.directionIds.includes(id))) {
    return reject("PLAN_STALE", "The quote must cover the three approved directions.");
  }
  const env = environmentFor(record, ctx.scenario), verdict = evaluateBundle(env);
  const stored = verdict.offered ? mintBundleQuote(ctx.scope, record, env) : null;
  // A quote already on screen is refreshed through the graph (bundle_quote -> offer_choice -> bundle_quote), never by skipping a state.
  const next = record.stage === "bundle_quote" ? moveStage(record, "offer_choice", "bundle_quote") : moveStage(record, "bundle_quote");
  return ok({ ...next, bundleQuote: stored });
}
