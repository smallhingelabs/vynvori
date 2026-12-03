// The optional promo preview: one identity-bound claim, separate from the paid package (ADR-0026 D5 item 5; CF-08 to CF-11, PE6-10).
//
// The claim follows the Plane C promo machine and the operation follows Plane B; every move goes through the contracts' guards. The
// provider outcome is a SCRIPT chosen by the scenario and moved one step per explicit `advance`. An unknown outcome and a persistence
// failure both end under review, hold the claim, open a case, are never retried and are never shown as delivered; only a verified
// persisted delivery settles (canMarkOperationDelivered). A verified-uncharged failure kills that claim; a later claim is a new claim
// under a fresh quote, fresh consent and a new key.
import {
  canMarkOperationDelivered, canMarkReceiptSettled, canTransitionPlaneB, canTransitionPlaneCPromo,
  type PlaneBStatus, type PlaneCPromoState, type PublicOperationV3,
} from "@vynvori/contracts";
import { quoteIdBelongsToStorefront, quoteIdFor } from "../scope";
import { ADVANCE_PATH, type ProviderOutcome } from "../fixtures/scenarios";
import { deterministicId } from "./idempotency";
import { isLiveClaim } from "./offers";
import { environmentFor, snapshotIdOf } from "./quote";
import { moveStage, ok, reject, type CaseRecord, type EngineContext, type OperationRecord, type Outcome, type ProjectRecord, type PromoClaimRecord } from "./store";

const attemptsOf = (ctx: EngineContext, record: ProjectRecord): number => ctx.claims.filter(claim => claim.projectId === record.projectId).length;

/** Ask for the promo quote on one approved direction. Offered only while no live claim exists and the capability is available. */
export function quotePromo(ctx: EngineContext, record: ProjectRecord, command: Readonly<{ directionId: string }>): Outcome {
  if (!record.approved) return reject("PLAN_NOT_APPROVED", "Approve the plan before choosing a preview.");
  if (record.stage !== "offer_choice" && record.stage !== "promo_review") return reject("WRONG_STAGE", "A preview is chosen from the offer screen.");
  if (!record.approved.directions.some(direction => direction.directionId === command.directionId)) return reject("PLAN_STALE", "That direction is not in the approved plan.");
  const live = ctx.claims.filter(isLiveClaim);
  if (live.some(claim => claim.state === "claim_unknown")) return reject("PROMO_UNAVAILABLE", "Your free preview outcome is being checked, so it is not offered again.");
  if (live.length > 0) return reject("PROMO_ALREADY_USED", "The free preview has already been used.");
  const env = environmentFor(record, ctx.scenario);
  if (env.capabilities.promo !== "available") return reject("PROMO_UNAVAILABLE", "The free preview is not available right now.");
  const attempt = attemptsOf(ctx, record);
  const quoteId = quoteIdFor({ storefrontId: ctx.scope.storefrontId, projectId: record.projectId, planHash: `promo:${command.directionId}:${attempt}:${record.approved.approvalHash}`, pricePolicyVersion: env.pricePolicyVersion });
  const moved = record.stage === "promo_review" ? moveStage(record, "offer_choice", "promo_quote") : moveStage(record, "promo_quote");
  return ok({
    ...moved,
    promo: {
      ...moved.promo, chosenDirectionId: command.directionId, operationId: null, claimId: null,
      quote: { quoteId, quoteVersionId: deterministicId("qv", quoteId, snapshotIdOf(env)), approvedPlanVersionId: record.approved.planVersionId, directionIds: [], capabilitySnapshotId: snapshotIdOf(env), pricePolicyVersion: env.pricePolicyVersion, directionId: command.directionId },
    },
  });
}

/** Authorize the promo: one atomic claim. The second of two racing presses finds the claim taken and is rejected without any state change. */
export function authorizePromo(ctx: EngineContext, record: ProjectRecord, command: Readonly<{ quoteId: string }>): Outcome {
  const stored = record.promo.quote;
  if (record.stage !== "promo_quote" || !stored) return reject("WRONG_STAGE", "Choose a preview before confirming it.");
  if (command.quoteId !== stored.quoteId || !quoteIdBelongsToStorefront(command.quoteId, ctx.scope.storefrontId)) return reject("QUOTE_STALE", "That quote is not the one on screen.");
  const env = environmentFor(record, ctx.scenario);
  if (stored.capabilitySnapshotId !== snapshotIdOf(env) || stored.pricePolicyVersion !== env.pricePolicyVersion) return reject("QUOTE_STALE", "Availability changed. Ask for the quote again.");
  if (!ctx.signedIn) return reject("AUTH_REQUIRED", "Sign in (simulation) to claim the free preview. Nothing was held.");
  if (env.capabilities.promo !== "available") return reject("PROMO_UNAVAILABLE", "The free preview is not available right now.");
  if (ctx.claims.some(isLiveClaim)) return reject("PROMO_ALREADY_USED", "The free preview has already been used.");
  const attempt = attemptsOf(ctx, record);
  const claimId = deterministicId("pc", ctx.scope.storefrontId, ctx.scope.ownerKey, record.projectId, String(attempt));
  const operationId = deterministicId("op", "promo", record.projectId, stored.quoteId, String(attempt));
  const outcome: ProviderOutcome = ctx.scenario?.provider.promo ?? "delivered";
  if (!canTransitionPlaneCPromo("eligible", "claim_reserved")) throw new Error("Plane C promo does not allow eligible -> claim_reserved");
  if (!canTransitionPlaneB("prepared", "submitted")) throw new Error("Plane B does not allow prepared -> submitted");
  const operation: OperationRecord = { operationId, kind: "promo", outcome, step: 0, planeB: "submitted", publicState: ADVANCE_PATH[outcome][0] ?? "queued", caseId: null, persistedVersionId: null, claimId };
  const claim: PromoClaimRecord = { claimId, projectId: record.projectId, operationId, state: "claim_reserved" };
  return ok(
    { ...moveStage(record, "promo_pending"), promo: { ...record.promo, claimId, operationId }, operations: { ...record.operations, [operationId]: operation } },
    { claim: { kind: "insert", claim } },
  );
}

/** The Plane B statuses an operation passes through to show a public state, in order. Each hop is checked against the graph. */
export function planeBHops(publicState: string, outcome: ProviderOutcome): PlaneBStatus[] {
  switch (publicState) {
    case "running": return ["running"];
    case "artifact_persisting": return ["result_received", "artifact_persisting"];
    case "delivered": return ["persisted_delivered"];
    case "verified_uncharged_failure": return ["verified_zero_charge_failure"];
    case "under_review": return [outcome === "persistence_failed" ? "persistence_failed_under_review" : "outcome_unknown"];
    case "remedy_required": return ["outcome_unknown"];
    default: return [];
  }
}

const claimTarget = (publicState: string): PlaneCPromoState | null =>
  publicState === "delivered" ? "consumed" : publicState === "verified_uncharged_failure" ? "verified_uncharged_failure"
    : publicState === "under_review" || publicState === "remedy_required" ? "claim_unknown" : null;

/** Move the promo operation one step along its script. Terminal steps settle the claim, open a case when needed and leave the pending stage. */
export function advancePromo(ctx: EngineContext, record: ProjectRecord, operationId: string): Outcome {
  const operation = record.operations[operationId];
  if (!operation || operation.kind !== "promo") return reject("NOT_FOUND", "Unknown operation.");
  const path = ADVANCE_PATH[operation.outcome];
  if (operation.step >= path.length - 1) return ok(record);
  const step = operation.step + 1, publicState = path[step] ?? operation.publicState;
  let planeB = operation.planeB;
  for (const hop of planeBHops(publicState, operation.outcome)) {
    if (!canTransitionPlaneB(planeB, hop)) throw new Error(`Plane B does not allow ${planeB} -> ${hop}`);
    planeB = hop;
  }
  let next: OperationRecord = { ...operation, step, publicState, planeB };
  let moved = record, cases: readonly CaseRecord[] = record.cases, claim: PromoClaimRecord | null = null;
  const target = claimTarget(publicState), current = ctx.claims.find(item => item.claimId === operation.claimId) ?? null;
  if (target && current) {
    if (!canTransitionPlaneCPromo(current.state, target)) throw new Error(`Plane C promo does not allow ${current.state} -> ${target}`);
    claim = { ...current, state: target };
  }
  if (publicState === "delivered") {
    // Delivered needs a verified persisted manifest and verified ownership (invariant 6); the script supplies both only on this path.
    if (!canMarkOperationDelivered({ providerStatus: planeB, hasVerifiedManifestHash: true, ownerAndRightsVerified: true })) throw new Error("Delivery evidence is incomplete");
    next = { ...next, persistedVersionId: deterministicId("ver", operationId) };
  }
  if (publicState === "under_review" || publicState === "remedy_required") {
    const caseId = deterministicId("case", operationId);
    const persistence = operation.outcome === "persistence_failed";
    cases = [...cases, { caseId, kind: "financial_reconciliation", state: persistence ? "open" : "under_review", operationId,
      publicMessage: persistence ? "The preview was not saved safely and is not shown as delivered. A case is open." : "The preview outcome is being checked. Your free preview claim is held." }];
    next = { ...next, caseId };
  }
  if (target) moved = moveStage(moved, "promo_review");
  return ok(
    { ...moved, operations: { ...record.operations, [operationId]: next }, cases, promo: { ...record.promo, versionId: next.persistedVersionId ?? record.promo.versionId } },
    claim && current ? { claim: { kind: "update", claim, expectedState: current.state } } : {},
  );
}

/**
 * The customer-safe operation for the promo (no provider field). A receipt settles only for a verified persisted delivery
 * (canMarkReceiptSettled); every other state is reserved, released or under review, and a promo never holds or settles a unit.
 */
export function promoOperationView(operation: OperationRecord, quoteId: string): PublicOperationV3 {
  const base = { quoteId, operationId: operation.operationId, receiptId: deterministicId("rc", operation.operationId) };
  const caseId = operation.caseId ?? deterministicId("case", operation.operationId);
  switch (operation.publicState) {
    case "delivered":
      if (!canMarkReceiptSettled(operation.planeB) || !operation.persistedVersionId) throw new Error("A delivered promo needs a persisted version");
      return { state: "delivered", operationId: operation.operationId, persistedVersionId: operation.persistedVersionId, receipt: { kind: "settled", ...base, heldUnits: 0, settledUnits: 0 } } as PublicOperationV3;
    case "verified_uncharged_failure":
      return { state: "verified_uncharged_failure", operationId: operation.operationId, receipt: { kind: "released", ...base, releasedUnits: 0, heldUnits: 0 } } as PublicOperationV3;
    case "under_review":
    case "remedy_required":
      return { state: operation.publicState, operationId: operation.operationId, caseId, receipt: { kind: "under_review", ...base, heldUnits: 0, caseId } } as PublicOperationV3;
    default:
      return { state: operation.publicState, operationId: operation.operationId, receipt: { kind: "reserved", ...base, heldUnits: 0, settledUnits: 0 } } as PublicOperationV3;
  }
}
