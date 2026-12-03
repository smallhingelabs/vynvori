// The authorized package: the three concept slots, their customer projection and the state they drive (ADR-0026 D5 items 7 and 8).
//
// One slot per approved direction, allocated atomically when the bundle is authorized. The package moves through the Plane C bundle graph
// (authorized -> partial -> delivered_3_of_3 -> open_for_refinements) and the project through Plane A (concepts_running -> concepts_partial ->
// concepts_ready -> selected_concept -> refinements_open); every hop is checked against the contracts' graphs and a hop the graph does not
// allow throws, so a test fails instead of the engine skipping a state. No number lives here: unit counts come from the fixtures'
// `bundleView`, which this file asks for the cards, receipts and aggregate summary and then re-identifies for this project's own ids.
import {
  canTransitionPlaneCBundle, planHasValidConceptSlotMapping, toCustomerPackageState,
  type ConceptCardV1, type ConceptSlotV1, type CustomerBundleFinancialSummaryV1, type CustomerErrorCode, type PackageStateV1, type PlaneCBundleState, type PublicOperationV3,
  type RefinementSlotV1, type StudioRecoveryProjectionV1,
} from "@vynvori/contracts";
import { bundleView, type SlotKind } from "../../fixtures/screens";
import { deterministicId } from "../idempotency";
import { moveStage, type OperationRecord, type ProjectRecord } from "../store";

/** CF-15: in this scenario every stored concept stays held (settlement pending) until one more explicit advance settles it. */
export const SETTLEMENT_PENDING_SCENARIO = "three-stored-settlement-pending";

type Loose = Record<string, unknown>;

export const operationsOf = (record: ProjectRecord): readonly OperationRecord[] =>
  record.bundle ? record.bundle.slots.map(slot => record.operations[slot.operationId] as OperationRecord) : [];

export const deliveredCountOf = (record: ProjectRecord): 0 | 1 | 2 | 3 =>
  operationsOf(record).filter(operation => operation.publicState === "delivered").length as 0 | 1 | 2 | 3;

const caseIdOf = (operation: OperationRecord): string => operation.caseId ?? deterministicId("case", operation.operationId);

// ---------- state: the package and the project follow the slots ----------

export function moveBundle(record: ProjectRecord, ...path: readonly PlaneCBundleState[]): ProjectRecord {
  const bundle = record.bundle;
  if (!bundle) throw new Error("There is no package to move");
  let current = bundle.state;
  for (const next of path) {
    if (!canTransitionPlaneCBundle(current, next)) throw new Error(`Plane C bundle does not allow ${current} -> ${next}`);
    current = next;
  }
  return { ...record, bundle: { ...bundle, state: current } };
}

/** The graph path from one package state to the state the slots now call for. Only forward moves exist: a delivered slot never un-delivers. */
function bundlePath(from: PlaneCBundleState, to: PlaneCBundleState): readonly PlaneCBundleState[] {
  if (from === to) return [];
  const key = `${from}>${to}`;
  switch (key) {
    case "authorized>partial": return ["partial"];
    case "authorized>delivered_3_of_3": case "partial>delivered_3_of_3": return ["delivered_3_of_3"];
    case "authorized>open_for_refinements": case "partial>open_for_refinements": return ["delivered_3_of_3", "open_for_refinements"];
    case "delivered_3_of_3>open_for_refinements": return ["open_for_refinements"];
    default: throw new Error(`No forward path for the package ${from} -> ${to}`);
  }
}

const SLOT_DRIVEN: readonly PlaneCBundleState[] = ["authorized", "partial", "delivered_3_of_3"];

/**
 * Re-derive the package state and the Plane A stage from the three operations. Called after every command that can change a slot. A package
 * is `partial` with 1 or 2 delivered, `delivered_3_of_3` once all three are stored, and opens for refinements only when all three are also
 * settled; there is no automatic completion for 2/3 (doc 22): an unresolved slot keeps the package partial and selection blocked.
 */
export function reconcile(record: ProjectRecord): ProjectRecord {
  const bundle = record.bundle;
  if (!bundle) return record;
  const operations = operationsOf(record), delivered = deliveredCountOf(record);
  const settledAll = delivered === 3 && operations.every(operation => operation.ledger === "settled");
  let next = record;
  // Only a slot-driven package follows its slots. Later states (closure, remedy) belong to SM2b and are never touched from here.
  if (bundle.state === "open_for_refinements" || SLOT_DRIVEN.includes(bundle.state)) {
    const wanted: PlaneCBundleState = delivered === 3 ? (settledAll ? "open_for_refinements" : "delivered_3_of_3") : delivered >= 1 ? "partial" : "authorized";
    next = moveBundle(next, ...bundlePath(bundle.state, wanted));
  }
  if (next.stage === "bundle_authorized") next = moveStage(next, "concepts_running");
  if (next.stage === "concepts_running") {
    if (delivered === 3) next = moveStage(next, "concepts_ready");
    else if (delivered >= 1) next = moveStage(next, "concepts_partial");
  } else if (next.stage === "concepts_partial" && delivered === 3) next = moveStage(next, "concepts_ready");
  if (next.stage === "selected_concept" && next.bundle?.state === "open_for_refinements") next = moveStage(next, "refinements_open");
  return next;
}

// ---------- projection: cards, receipts, aggregate summary ----------

function slotKindOf(operation: OperationRecord): SlotKind {
  switch (operation.publicState) {
    case "queued": return "queued";
    case "running": return "running";
    case "artifact_persisting": return "persisting";
    case "delivered": return operation.ledger === "settled" ? "delivered" : "delivered_settlement_pending";
    case "verified_uncharged_failure": return "uncharged";
    case "remedy_required": return "remedy";
    case "under_review": return operation.outcome === "persistence_failed" ? "persist_failed" : "unknown";
    default: throw new Error(`Unknown concept state ${operation.publicState}`);
  }
}

/** The same operation as the fixtures build it, carrying this project's operation, version, receipt and case ids. */
function reidentifyOperation(shape: Loose, operation: OperationRecord): Loose {
  const caseId = caseIdOf(operation), receipt: Loose = { ...(shape.receipt as Loose), operationId: operation.operationId, receiptId: deterministicId("rc", operation.operationId) };
  if ("caseId" in receipt) receipt.caseId = caseId;
  const out: Loose = { ...shape, operationId: operation.operationId, receipt };
  if ("persistedVersionId" in out) out.persistedVersionId = operation.persistedVersionId;
  if ("caseId" in out) out.caseId = caseId;
  return out;
}

export type BundleProjection = Readonly<{
  cards: readonly ConceptCardV1[]; operations: readonly PublicOperationV3[]; slots: readonly [ConceptSlotV1, ConceptSlotV1, ConceptSlotV1];
  financials: CustomerBundleFinancialSummaryV1; deliveredCount: 0 | 1 | 2 | 3; packageState: PackageStateV1; refinements: readonly [RefinementSlotV1, RefinementSlotV1] | readonly [];
  /** The standing customer code the slots call for, or null. A rejected command's own code wins over it. */
  errorCode: CustomerErrorCode | null; recovery: StudioRecoveryProjectionV1 | null;
}>;

/** The ST-09 to ST-11 content of an authorized package. Pure: the same record always gives the same projection. */
export function bundleProjection(record: ProjectRecord): BundleProjection {
  const bundle = record.bundle, approved = record.approved;
  if (!bundle || !approved) throw new Error("A concept screen needs an authorized package");
  const operations = operationsOf(record), kinds = operations.map(slotKindOf) as [SlotKind, SlotKind, SlotKind];
  const selectedIndex = operations.findIndex(operation => operation.persistedVersionId !== null && operation.persistedVersionId === bundle.selectedVersionId);
  const view = bundleView(kinds, { selected: selectedIndex < 0 ? null : ((selectedIndex + 1) as 1 | 2 | 3), quoteId: bundle.quoteId });

  const cards = view.cards.map((card, index) => {
    const operation = operations[index] as OperationRecord, direction = approved.directions[index]!;
    return {
      ...card, directionId: direction.directionId, directionTitle: direction.title, versionId: operation.publicState === "delivered" ? operation.persistedVersionId : null,
      operation: reidentifyOperation(card.operation as Loose, operation), receiptId: deterministicId("rc", operation.operationId),
    };
  }) as unknown as ConceptCardV1[];
  const slots = view.slots.map((slot, index) => {
    const operation = operations[index] as OperationRecord;
    return { ...slot, directionId: approved.directions[index]!.directionId, operationId: operation.operationId, persistedVersionId: operation.publicState === "delivered" ? operation.persistedVersionId : null, publicReceiptId: deterministicId("rc", operation.operationId) };
  }) as unknown as [ConceptSlotV1, ConceptSlotV1, ConceptSlotV1];
  const held = operations.filter(operation => operation.publicState === "under_review" || operation.publicState === "remedy_required");
  const financials = {
    ...view.financials, packageId: bundle.packageId, quoteId: bundle.quoteId, receiptIds: operations.map(operation => deterministicId("rc", operation.operationId)),
    supportCaseIds: [...new Set(held.map(caseIdOf))],
  } as unknown as CustomerBundleFinancialSummaryV1;
  const plan = { kind: "bundle_authorized" as const, planVersionId: approved.planVersionId, approvalHash: approved.approvalHash, directions: approved.directions, conceptSlots: slots };
  if (!planHasValidConceptSlotMapping(plan as unknown as Parameters<typeof planHasValidConceptSlotMapping>[0])) throw new Error("Concept slots must map one to one onto the approved directions");

  const open = bundle.state === "open_for_refinements";
  const refinements = (open ? [1, 2].map(ordinal => ({ state: "available", ordinal, packageId: bundle.packageId, sourceVersionId: bundle.selectedVersionId })) : []) as unknown as BundleProjection["refinements"];
  const states = new Set(operations.map(operation => operation.publicState)), persistenceFailed = operations.some(operation => operation.publicState === "under_review" && operation.outcome === "persistence_failed");
  const errorCode: CustomerErrorCode | null = persistenceFailed ? "ARTIFACT_PERSISTENCE_UNCONFIRMED" : states.has("under_review") ? "PROVIDER_OUTCOME_UNKNOWN" : states.has("remedy_required") ? "CONCEPT_MODEL_UNQUALIFIED" : null;
  const routeCase = held.find(operation => operation.publicState === "remedy_required");
  const recovery = routeCase ? ({
    kind: "concept_route_unavailable", projectId: record.projectId, packageId: bundle.packageId, phase: "after_authorization", supportCaseId: caseIdOf(routeCase), mayStartPaidConcepts: false,
    customerMessage: "The concept route is unavailable. Your operations and holds are kept, a case is open, and nothing is retried blindly.",
  } as unknown as StudioRecoveryProjectionV1) : null;
  return {
    cards, operations: cards.map(card => card.operation as PublicOperationV3), slots, financials, deliveredCount: view.deliveredCount, packageState: toCustomerPackageState(bundle.state), refinements, errorCode, recovery,
  };
}
