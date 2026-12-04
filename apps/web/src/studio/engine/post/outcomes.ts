// The scripted outcome of each concept slot, moved one step per explicit `advance` (ADR-0026 D4 and D5 items 7 and 8; CF-12 to CF-15, D-02 to D-04,
// PE6-10 to PE6-13).
//
// A scenario names each slot's outcome; the engine moves a slot along it only when told to, never by time and never on a read. Plane B moves
// through the contracts' graph, the hold through Plane C's command graph, and every hop is checked (a hop the graph forbids throws). An unknown
// outcome and a storage failure both end under review: the hold stays held, a case opens, nothing is retried, released or settled, and the
// operation id is kept. A verified zero-charge failure releases its hold and is terminal: a retry is a brand-new operation under a fresh
// consent and a new key, never this one. Only a verified persisted delivery marks a receipt settled.
import { canMarkOperationDelivered, canMarkReceiptSettled, canTransitionPlaneB, canTransitionPlaneCCommand, type PlaneCCommandState } from "@vynvori/contracts";
import { ADVANCE_PATH } from "../../fixtures/scenarios";
import { deterministicId } from "../idempotency";
import { advancePromo, planeBHops } from "../promo";
import { ok, reject, type CaseRecord, type EngineContext, type OperationRecord, type Outcome, type ProjectRecord } from "../store";
import { reconcile, SETTLEMENT_PENDING_SCENARIO } from "./slots";

const moveLedger = (operation: OperationRecord, to: PlaneCCommandState): PlaneCCommandState => {
  const from = operation.ledger ?? "reserved";
  if (!canTransitionPlaneCCommand(from, to)) throw new Error(`Plane C command does not allow ${from} -> ${to}`);
  return to;
};

const settlementDeferred = (ctx: EngineContext): boolean => ctx.scenario?.id === SETTLEMENT_PENDING_SCENARIO;

const withCase = (cases: readonly CaseRecord[], created: CaseRecord): readonly CaseRecord[] => (cases.some(item => item.caseId === created.caseId) ? cases : [...cases, created]);

/** Settle a stored concept: needs a verified persisted delivery (invariant 5), then the hold moves reserved -> settled. */
function settle(operation: OperationRecord): OperationRecord {
  if (operation.publicState !== "delivered" || !canMarkReceiptSettled(operation.planeB)) throw new Error("Only a verified persisted delivery can settle");
  return { ...operation, ledger: moveLedger(operation, "settled") };
}

export function advanceConcept(ctx: EngineContext, record: ProjectRecord, operation: OperationRecord): Outcome {
  const bundle = record.bundle;
  if (!bundle) return reject("NOT_FOUND", "Unknown operation.");
  const path = ADVANCE_PATH[operation.outcome];
  if (operation.step >= path.length - 1) {
    // The one move past the end of a path: a stored concept whose settlement the scenario deferred settles on this explicit advance (CF-15).
    if (operation.publicState === "delivered" && operation.ledger === "reserved") return ok(reconcile({ ...record, operations: { ...record.operations, [operation.operationId]: settle(operation) } }));
    return ok(record);
  }
  const step = operation.step + 1, publicState = path[step] ?? operation.publicState;
  let planeB = operation.planeB;
  for (const hop of planeBHops(publicState, operation.outcome)) {
    if (!canTransitionPlaneB(planeB, hop)) throw new Error(`Plane B does not allow ${planeB} -> ${hop}`);
    planeB = hop;
  }
  let next: OperationRecord = { ...operation, step, publicState, planeB };
  let cases = record.cases;
  switch (publicState) {
    case "delivered":
      // Delivery needs a verified persisted manifest and verified ownership (invariant 6); the script supplies both only on this path.
      if (!canMarkOperationDelivered({ providerStatus: planeB, hasVerifiedManifestHash: true, ownerAndRightsVerified: true })) throw new Error("Delivery evidence is incomplete");
      next = { ...next, persistedVersionId: deterministicId("ver", operation.operationId) };
      if (!settlementDeferred(ctx)) next = settle(next);
      break;
    case "verified_uncharged_failure": {
      const caseId = deterministicId("case", operation.operationId);
      next = { ...next, ledger: moveLedger(operation, "released"), caseId };
      cases = withCase(cases, { caseId, kind: "partial_bundle", state: "open", operationId: operation.operationId,
        publicMessage: "One concept did not complete and was not charged. You may ask to try that slot again." });
      break;
    }
    case "under_review": {
      const caseId = deterministicId("case", operation.operationId), persistence = operation.outcome === "persistence_failed";
      next = { ...next, ledger: moveLedger(operation, "reconciliation_hold"), caseId };
      cases = withCase(cases, { caseId, kind: "partial_bundle", state: persistence ? "open" : "under_review", operationId: operation.operationId,
        publicMessage: persistence ? "One concept was not saved safely and is not shown as delivered. A case is open." : "One concept is under review. Your hold for it is kept and it is not retried." });
      break;
    }
    case "remedy_required": {
      // One case for the package: the route is gone for every slot, and no slot is retried blindly.
      const caseId = deterministicId("case", bundle.packageId, "lost_capability");
      next = { ...next, ledger: moveLedger(operation, "reconciliation_hold"), caseId };
      cases = withCase(cases, { caseId, kind: "lost_capability", state: "open", operationId: null,
        publicMessage: "The concept route is unavailable. Your operations and holds are kept and a case is open." });
      break;
    }
    default: break;
  }
  return ok(reconcile({ ...record, operations: { ...record.operations, [operation.operationId]: next }, cases }));
}

/** `advance` for any scripted operation: the promo or a concept slot. An unknown id is NOT_FOUND. */
export function advanceOperation(ctx: EngineContext, record: ProjectRecord, operationId: string): Outcome {
  const operation = record.operations[operationId];
  if (!operation) return reject("NOT_FOUND", "Unknown operation.");
  return operation.kind === "concept" ? advanceConcept(ctx, record, operation) : advancePromo(ctx, record, operationId);
}
