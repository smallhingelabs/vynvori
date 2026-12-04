// The separately quoted final: quote, authorize, scripted outcome, and the quoted revision (ADR-0026 D5 item 10; CF-21 to CF-27, CF-32, D-06,
// PE6-08, PE6-09, PE6-23).
//
// The final is its own quote and its own hold, never part of the bundle. Its quote carries the refinement-closure notice version and is bound to
// the state of the two included refinements the customer read: change a slot after the quote and the quote is stale, so a consent can never
// cover a disclosure that is no longer true. Authorizing puts the package in `closure_pending` (first final) and holds the quoted credits; the
// result then moves only on an explicit `advance`. Only a verified persisted delivery settles the hold, closes the package and forfeits the
// unused slots; an unknown or unsaved outcome keeps everything held and pending with a case, and is never retried or released. A verified uncharged
// failure releases the hold; a first final then reopens the package through the guarded C-02 edge, and a later revision leaves it closed.
// Use, Save, Request quoted revision and Report a quality problem are non-financial: none of them can change a receipt.
import {
  canMarkOperationDelivered, canMarkReceiptSettled, canTransitionPlaneB, canTransitionPlaneCCommand, finalQuoteHasRequiredConsent,
  type CustomerErrorCode, type PlaneCCommandState, type PublicOperationV3, type StudioRecoveryProjectionV1,
} from "@vynvori/contracts";
import { quoteIdBelongsToStorefront, quoteIdFor, type StudioScope } from "../../scope";
import { ADVANCE_PATH, type ProviderOutcome } from "../../fixtures/scenarios";
import { buildFinalOperation, buildFinalQuote, sampleWalletCoversFinal } from "../../fixtures/sample-quotes";
import { deterministicId } from "../idempotency";
import { planeBHops } from "../promo";
import { environmentFor, snapshotIdOf, type Environment } from "../quote";
import {
  moveStage, ok, reject, type CaseRecord, type EngineContext, type FinalAttemptKind, type FinalTier, type OperationRecord, type Outcome, type ProjectRecord, type StoredFinalQuote,
} from "../store";
import { afterUnchargedFinal, beginClosure, closePackage, holdForRemedy } from "./closure";
import { findVersion } from "./history";
import { slotsDigest } from "./refinements";

const FIRST_STAGES: readonly string[] = ["refinements_open", "final_quote"];
const REVISION_STAGES: readonly string[] = ["final_delivered", "project_next_action"];
const TERMINAL: readonly string[] = ["delivered", "verified_uncharged_failure"];

// ---------- reading the finals of a project ----------

export const finalOperationsOf = (record: ProjectRecord): readonly OperationRecord[] =>
  record.finish.finalOperationIds.map(id => record.operations[id]).filter((operation): operation is OperationRecord => operation !== undefined);

export const latestFinalOperation = (record: ProjectRecord): OperationRecord | null => {
  const all = finalOperationsOf(record);
  return all.length ? (all[all.length - 1] as OperationRecord) : null;
};

/** A final that was submitted and has neither a verified delivery nor a verified uncharged failure: pending, unknown, unsaved or in remedy. */
export const finalInFlight = (record: ProjectRecord): boolean => {
  const latest = latestFinalOperation(record);
  return latest !== null && !TERMINAL.includes(latest.publicState);
};

// ---------- the verdict and the quote ----------

export type FinalVerdict = Readonly<{ offered: true }> | Readonly<{ offered: false; refusal: CustomerErrorCode }>;

/** Doc 21 ST-14 and ST-15: a Standard final needs a current qualification, permitted rights and a permitted downstream use. Premium is shown only if independently proven. */
export function evaluateFinal(env: Environment, tier: FinalTier): FinalVerdict {
  const c = env.capabilities;
  if (tier === "premium" ? c.qualifiedPremiumFinal !== "available" : c.qualifiedStandardFinal !== "available") return { offered: false, refusal: "STANDARD_FINAL_UNQUALIFIED" };
  if (!env.rightsEligible) return { offered: false, refusal: "RIGHTS_INELIGIBLE" };
  if (c.digitalArtExportLicensed !== "available" && c.garmentProductionQualified !== "available") return { offered: false, refusal: "DOWNSTREAM_USE_UNAVAILABLE" };
  return { offered: true };
}

function mintFinalQuote(scope: StudioScope, record: ProjectRecord, env: Environment, input: Readonly<{ tier: FinalTier; sourceVersionId: string; attemptKind: FinalAttemptKind }>): StoredFinalQuote {
  const digest = slotsDigest(record), attempt = record.finish.finalOperationIds.length;
  const quoteId = quoteIdFor({
    storefrontId: scope.storefrontId, projectId: record.projectId, planHash: `final:${input.tier}:${input.sourceVersionId}:${input.attemptKind}:${attempt}:${digest}`, pricePolicyVersion: env.pricePolicyVersion,
  });
  return {
    quoteId, quoteVersionId: deterministicId("qv", quoteId, snapshotIdOf(env)), tier: input.tier, sourceVersionId: input.sourceVersionId, attemptKind: input.attemptKind,
    capabilitySnapshotId: snapshotIdOf(env), pricePolicyVersion: env.pricePolicyVersion, modelQualificationSnapshotId: deterministicId("mqs", snapshotIdOf(env), input.tier), slotsDigest: digest,
  };
}

export type FinalQuoteView = Readonly<{ quote: ReturnType<typeof buildFinalQuote> | null; errorCode: CustomerErrorCode | null; canAuthorize: boolean; reasons: readonly CustomerErrorCode[] }>;

/**
 * The final quote screen content, rebuilt from the current environment on every read. A quote the customer was shown stays visible with
 * authorization disabled and the reasons named when availability, the price policy or the refinement slots moved on, or the wallet cannot
 * cover it. When the final is not offered at all, `quote` is null and the code names why (ST-15).
 */
export function finalQuoteView(scope: StudioScope, record: ProjectRecord, env: Environment): FinalQuoteView {
  const stored = record.finish.finalQuote;
  if (!stored) return { quote: null, errorCode: null, canAuthorize: false, reasons: [] };
  const verdict = evaluateFinal(env, stored.tier);
  if (!verdict.offered) return { quote: null, errorCode: verdict.refusal, canAuthorize: false, reasons: [verdict.refusal] };
  const reasons: CustomerErrorCode[] = [];
  if (stored.capabilitySnapshotId !== snapshotIdOf(env) || stored.pricePolicyVersion !== env.pricePolicyVersion) reasons.push("QUOTE_STALE");
  if (!quoteIdBelongsToStorefront(stored.quoteId, scope.storefrontId) || stored.slotsDigest !== slotsDigest(record)) reasons.push("QUOTE_STALE");
  if (!sampleWalletCoversFinal(env.wallet)) reasons.push("INSUFFICIENT_CREDITS");
  const unique = [...new Set(reasons)];
  const quote = buildFinalQuote({
    quoteId: stored.quoteId, quoteVersionId: stored.quoteVersionId, tier: stored.tier, sourceVersionId: stored.sourceVersionId, modelQualificationSnapshotId: stored.modelQualificationSnapshotId,
    capabilitySnapshotId: stored.capabilitySnapshotId, pricePolicyVersion: stored.pricePolicyVersion, wallet: env.wallet, canAuthorize: unique.length === 0, reasonCodes: unique,
  });
  const canAuthorize = unique.length === 0 && finalQuoteHasRequiredConsent(quote);
  return { quote, errorCode: canAuthorize ? null : (unique[0] ?? null), canAuthorize, reasons: unique };
}

// ---------- quote_final and request_quoted_revision ----------

const sourceFor = (record: ProjectRecord, versionId: string, allowFinal: boolean) => {
  const version = findVersion(record, versionId);
  return version && (version.kind === "concept" || version.kind === "refinement" || (allowFinal && version.kind === "final")) ? version : null;
};

/** The first final: asked for from the open package, with the unused-slot disclosure on the screen BEFORE consent. Asking again refreshes the quote. */
export function quoteFinal(ctx: EngineContext, record: ProjectRecord, command: Readonly<{ sourceVersionId: string; tier: FinalTier }>): Outcome {
  const bundle = record.bundle;
  if (!bundle || !record.approved) return reject("WRONG_STAGE", "A final is asked for once your package is stored.");
  if (REVISION_STAGES.includes(record.stage)) return reject("WRONG_STAGE", "Your package already has a final. Ask for another revision instead.");
  if (!FIRST_STAGES.includes(record.stage)) return reject(bundle.state === "closure_pending" ? "PACKAGE_CLOSURE_PENDING" : "WRONG_STAGE", "A final is asked for from your stored concepts.");
  if (bundle.state !== "open_for_refinements") return reject("PACKAGE_CLOSURE_PENDING", "A final is waiting to be confirmed, so a new quote is not offered.");
  if (!sourceFor(record, command.sourceVersionId, false)) return reject("NOT_FOUND", "Unknown version.");
  const env = environmentFor(record, ctx.scenario);
  if (command.tier === "premium" && env.capabilities.qualifiedPremiumFinal !== "available") return reject("INVALID_COMMAND", "That final is not offered in this simulation.");
  // Not offered is an answer, not a failure: the customer lands on the unavailable screen, nothing is held, and nothing is deleted or bought.
  if (!evaluateFinal(env, command.tier).offered) return ok(record, { view: "final" });
  const stored = mintFinalQuote(ctx.scope, record, env, { tier: command.tier, sourceVersionId: command.sourceVersionId, attemptKind: "first_final" });
  const moved = record.stage === "final_quote" ? record : moveStage(record, "final_quote");
  return ok({ ...moved, finish: { ...moved.finish, finalQuote: stored } });
}

/**
 * Request another revision: a fresh, separately priced quote for a package that already has a final. It creates a quote and nothing else, so it can
 * never change a receipt, a slot or the package; a refusal is shown on the unavailable screen.
 */
export function requestQuotedRevision(ctx: EngineContext, record: ProjectRecord, command: Readonly<{ versionId: string }>): Outcome {
  const bundle = record.bundle;
  if (!bundle || bundle.state !== "closed" || !REVISION_STAGES.includes(record.stage)) return reject("WRONG_STAGE", "A revision is offered once a final is saved.");
  if (finalInFlight(record)) return reject("WRONG_STAGE", "A final is already in progress.");
  if (!sourceFor(record, command.versionId, true)) return reject("NOT_FOUND", "Unknown version.");
  const env = environmentFor(record, ctx.scenario);
  if (!evaluateFinal(env, "standard").offered) return ok(record, { view: "final" });
  return ok({ ...record, finish: { ...record.finish, finalQuote: mintFinalQuote(ctx.scope, record, env, { tier: "standard", sourceVersionId: command.versionId, attemptKind: "later_revision" }) } });
}

// ---------- authorize_final ----------

const REFUSALS: Readonly<Partial<Record<CustomerErrorCode, string>>> = Object.freeze({
  STANDARD_FINAL_UNQUALIFIED: "A final is not offered because no qualified final is available. Nothing was held and nothing was forfeited.",
  RIGHTS_INELIGIBLE: "A final is not offered for this work. Nothing was held and nothing was forfeited.",
  DOWNSTREAM_USE_UNAVAILABLE: "A final is not offered because no permitted downstream use is available. Nothing was held and nothing was forfeited.",
  QUOTE_STALE: "Availability, terms or your included refinements changed after the quote. Ask for the quote again so the notice you confirm is current. Nothing was held.",
  INSUFFICIENT_CREDITS: "The sample balance does not cover this final. Nothing was held, and adding to the balance does not confirm it for you.",
});
const refusalFor = (code: CustomerErrorCode | null): Outcome => {
  const known = code !== null && code in REFUSALS;
  return known ? reject(code as "QUOTE_STALE", REFUSALS[code as CustomerErrorCode] ?? "Nothing was held.") : reject("QUOTE_STALE", REFUSALS.QUOTE_STALE ?? "Nothing was held.");
};

const attemptKindOf = (record: ProjectRecord): FinalAttemptKind => (record.bundle?.state === "closed" ? "later_revision" : "first_final");

export function authorizeFinal(ctx: EngineContext, record: ProjectRecord, command: Readonly<{ quoteId: string }>): Outcome {
  const bundle = record.bundle, stored = record.finish.finalQuote;
  if (!bundle) return reject("WRONG_STAGE", "Ask for the final quote before confirming it.");
  if (finalInFlight(record)) return reject("PACKAGE_CLOSURE_PENDING", "A final is already in progress. Nothing is charged twice and nothing is retried.");
  if (!stored) return reject("WRONG_STAGE", "Ask for the final quote before confirming it.");
  const first = stored.attemptKind === "first_final";
  if (first ? !(record.stage === "final_quote" && bundle.state === "open_for_refinements") : !(REVISION_STAGES.includes(record.stage) && bundle.state === "closed")) {
    return reject("WRONG_STAGE", "Ask for the final quote again before confirming it.");
  }
  if (command.quoteId !== stored.quoteId || !quoteIdBelongsToStorefront(command.quoteId, ctx.scope.storefrontId)) return reject("QUOTE_STALE", "That quote is not the one on screen. Nothing was held.");
  if (!ctx.signedIn) return reject("AUTH_REQUIRED", "Sign in (simulation) to confirm. Nothing was held.");
  const env = environmentFor(record, ctx.scenario), view = finalQuoteView(ctx.scope, record, env);
  if (view.quote === null) return refusalFor(view.errorCode);
  if (!view.canAuthorize || !finalQuoteHasRequiredConsent(view.quote)) return refusalFor(view.reasons[0] ?? "QUOTE_STALE");
  // A running or unchecked refinement would be forfeited or left dangling by the closure: the final waits until each slot is settled one way or the other.
  if (first && record.finish.refinements.some(slot => slot.state === "pending" || slot.state === "unknown")) {
    return reject("INCLUDED_REFINEMENT_UNAVAILABLE", "A refinement is still running or being checked. Wait for it before the final. Nothing was held.");
  }
  if (!sourceFor(record, stored.sourceVersionId, !first)) return reject("NOT_FOUND", "Unknown version.");
  if (!canTransitionPlaneCCommand("quote_visible", "authorization_requested") || !canTransitionPlaneCCommand("authorization_requested", "reserved")) throw new Error("Plane C does not allow the hold");
  if (!canTransitionPlaneB("prepared", "submitted")) throw new Error("Plane B does not allow prepared -> submitted");

  const attempt = record.finish.finalOperationIds.length;
  const operationId = deterministicId("op", "final", record.projectId, stored.quoteId, String(attempt));
  const outcome: ProviderOutcome = ctx.scenario?.provider.final ?? "delivered";
  const operation: OperationRecord = {
    operationId, kind: "final", outcome, step: 0, planeB: "submitted", publicState: ADVANCE_PATH[outcome][0] ?? "queued", caseId: null, persistedVersionId: null, claimId: null,
    ledger: "reserved", quoteId: stored.quoteId, sourceVersionId: stored.sourceVersionId, attemptKind: stored.attemptKind,
  };
  const held = { ...record, finish: { ...record.finish, finalQuote: null, finalOperationIds: [...record.finish.finalOperationIds, operationId] }, operations: { ...record.operations, [operationId]: operation } };
  return ok(first ? moveStage(beginClosure(held), "final_pending") : held);
}

// ---------- advance ----------

const moveLedger = (operation: OperationRecord, to: PlaneCCommandState): PlaneCCommandState => {
  const from = operation.ledger ?? "reserved";
  if (!canTransitionPlaneCCommand(from, to)) throw new Error(`Plane C command does not allow ${from} -> ${to}`);
  return to;
};
const withCase = (cases: readonly CaseRecord[], created: CaseRecord): readonly CaseRecord[] => (cases.some(item => item.caseId === created.caseId) ? cases : [...cases, created]);

/** Move the final one explicit step along its script. Every Plane B and Plane C hop is checked; a hop the graph forbids throws. */
export function advanceFinal(_ctx: EngineContext, record: ProjectRecord, operation: OperationRecord): Outcome {
  const path = ADVANCE_PATH[operation.outcome];
  if (operation.step >= path.length - 1) return ok(record);
  const step = operation.step + 1, publicState = path[step] ?? operation.publicState, first = operation.attemptKind === "first_final";
  let planeB = operation.planeB;
  for (const hop of planeBHops(publicState, operation.outcome)) {
    if (!canTransitionPlaneB(planeB, hop)) throw new Error(`Plane B does not allow ${planeB} -> ${hop}`);
    planeB = hop;
  }
  let next: OperationRecord = { ...operation, step, publicState, planeB };
  let moved = record, cases = record.cases;
  const store = (value: ProjectRecord) => ({ ...value, operations: { ...value.operations, [operation.operationId]: next }, cases });
  switch (publicState) {
    case "delivered": {
      // Delivery needs a verified persisted manifest and verified ownership; settlement needs that delivery (invariants 5 and 6).
      if (!canMarkOperationDelivered({ providerStatus: planeB, hasVerifiedManifestHash: true, ownerAndRightsVerified: true }) || !canMarkReceiptSettled(planeB)) throw new Error("Delivery evidence is incomplete");
      const versionId = deterministicId("ver", operation.operationId);
      next = { ...next, persistedVersionId: versionId, ledger: moveLedger(operation, "settled") };
      const parent = operation.sourceVersionId;
      if (parent === undefined) throw new Error("A final always names its source version");
      moved = { ...record, finish: { ...record.finish, versions: [...record.finish.versions, { versionId, parentVersionId: parent, kind: "final", operationId: operation.operationId, ordinal: null }] } };
      if (first) moved = moveStage(closePackage(moved), "final_delivered");
      break;
    }
    case "verified_uncharged_failure": {
      // The hold is released and the release receipt is durable BEFORE the package may reopen (C-02).
      next = { ...next, ledger: moveLedger(operation, "released") };
      moved = afterUnchargedFinal({ ...record, operations: { ...record.operations, [operation.operationId]: next } }, next);
      if (first) moved = moveStage(moved, "final_under_review", "refinements_open");
      break;
    }
    case "under_review": {
      const caseId = deterministicId("case", operation.operationId), persistence = operation.outcome === "persistence_failed";
      next = { ...next, caseId, ledger: moveLedger(operation, "reconciliation_hold") };
      cases = withCase(cases, { caseId, kind: "financial_reconciliation", state: persistence ? "open" : "under_review", operationId: operation.operationId,
        publicMessage: persistence ? "The final was not saved safely and is not shown as delivered. A case is open and nothing is retried." : "The final outcome is under review. Your hold is kept, your included refinements are held rather than used up, and nothing is retried." });
      if (first) moved = moveStage(record, "final_under_review");
      break;
    }
    case "remedy_required": {
      const caseId = deterministicId("case", record.bundle?.packageId ?? record.projectId, "lost_capability");
      next = { ...next, caseId, ledger: moveLedger(operation, "reconciliation_hold") };
      cases = withCase(cases, { caseId, kind: "lost_capability", state: "open", operationId: null, publicMessage: "The final route is unavailable. Your operation and hold are kept, a case is open, and nothing is retried or forfeited." });
      if (first) moved = moveStage(holdForRemedy(record), "final_under_review");
      break;
    }
    default: break;
  }
  return ok(store(moved), { view: "final" });
}

// ---------- the customer projection of a final ----------

const STATES: readonly PublicOperationV3["state"][] = ["queued", "running", "artifact_persisting", "delivered", "under_review", "remedy_required", "verified_uncharged_failure"];

export function finalOperationView(operation: OperationRecord): PublicOperationV3 {
  const state = STATES.find(item => item === operation.publicState);
  if (!state) throw new Error(`Unknown final state ${operation.publicState}`);
  if (state === "delivered" && !operation.persistedVersionId) throw new Error("A delivered final needs a persisted version");
  return buildFinalOperation({
    state, operationId: operation.operationId, quoteId: operation.quoteId ?? "", receiptId: deterministicId("rc", operation.operationId), releaseReceiptId: deterministicId("rc", operation.operationId, "release"),
    caseId: operation.caseId, persistedVersionId: operation.persistedVersionId,
  });
}

/** The final delivered before this attempt, if any: a revision's earlier final stays exactly as it was. */
const earlierFinalBefore = (record: ProjectRecord, operation: OperationRecord): string | null => {
  const before = record.finish.versions.filter(item => item.kind === "final" && item.operationId !== operation.operationId);
  return before.length ? (before[before.length - 1] as { versionId: string }).versionId : null;
};

/** The recovery projection that matches this final's outcome and the package's authoritative pre-attempt closure (doc 21 ST-16, C-02), or null. */
export function finalRecovery(record: ProjectRecord, operation: OperationRecord): StudioRecoveryProjectionV1 | null {
  const bundle = record.bundle;
  if (!bundle || !operation.quoteId) return null;
  const first = operation.attemptKind === "first_final", earlier = earlierFinalBefore(record, operation);
  const common = { projectId: record.projectId, originalPackageId: bundle.packageId };
  if (operation.publicState === "verified_uncharged_failure") {
    const releaseReceiptId = deterministicId("rc", operation.operationId, "release");
    if (first) {
      return { kind: "final_verified_uncharged_failure", attemptKind: "initial_final_before_original_closure", ...common, preAttemptOriginalPackageClosure: "open", originalPackageClosure: "open",
        operationId: operation.operationId, originalQuoteId: operation.quoteId, releaseReceiptId, previouslyDeliveredFinalVersionId: null, unusedOriginalRefinements: "preserve_pre_attempt_eligibility", retryRequiresNewAuthorization: true,
        customerMessage: "The final did not complete and was not charged. Your hold was released. Any unused refinements are still available. A new attempt needs a new confirmation." } as unknown as StudioRecoveryProjectionV1;
    }
    if (earlier === null) return null;
    return { kind: "final_verified_uncharged_failure", attemptKind: "separately_purchased_revision_after_original_closure", ...common, preAttemptOriginalPackageClosure: "closed", originalPackageClosure: "closed",
      operationId: operation.operationId, originalQuoteId: operation.quoteId, releaseReceiptId, previouslyDeliveredFinalVersionId: earlier, unusedOriginalRefinements: "remain_closed_no_restoration", retryRequiresNewAuthorization: true,
      customerMessage: "The revised final did not complete and was not charged. Your earlier final is unchanged and the original package stays closed." } as unknown as StudioRecoveryProjectionV1;
  }
  if (operation.publicState === "under_review" || operation.publicState === "remedy_required") {
    const view = finalOperationView(operation);
    if (first) {
      return { kind: "final_unresolved", ...common, operation: view, preAttemptOriginalPackageClosure: "open", closureState: "pending", previouslyDeliveredFinalVersionId: null,
        customerMessage: "The final outcome is under review. Nothing is retried, your refinements are held rather than used up, and a case is open." } as unknown as StudioRecoveryProjectionV1;
    }
    if (earlier === null) return null;
    return { kind: "final_unresolved", ...common, operation: view, preAttemptOriginalPackageClosure: "closed", closureState: "closed", previouslyDeliveredFinalVersionId: earlier,
      customerMessage: "The revised final outcome is under review. Your earlier final is unchanged, the original package stays closed, nothing is retried, and a case is open." } as unknown as StudioRecoveryProjectionV1;
  }
  return null;
}

/** The standing customer code a final in this state calls for, or null. */
export function finalErrorCode(operation: OperationRecord): CustomerErrorCode | null {
  switch (operation.publicState) {
    case "under_review": return operation.outcome === "persistence_failed" ? "ARTIFACT_PERSISTENCE_UNCONFIRMED" : operation.attemptKind === "first_final" ? "PACKAGE_CLOSURE_PENDING" : "PROVIDER_OUTCOME_UNKNOWN";
    case "remedy_required": return "REMEDY_REQUIRED";
    default: return null;
  }
}
