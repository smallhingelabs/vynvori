// The two included refinements: authorize, skip, restore, and their scripted outcomes (ADR-0026 D5 item 9; CF-16 to CF-19, PE6-17).
//
// A refinement is an included slot of the paid package, so it is NEVER a second customer debit: it has no quote, no hold and no receipt. It
// still runs through Plane B like every other operation and moves only on an explicit `advance`. Rules, each of them a test:
//   - Skip and restore work only while the package is open (canRestoreSkippedRefinement); `pending` and `unknown` are locked; a slot is `used`
//     only on a verified persisted delivery; a delivered result the customer dislikes changes nothing.
//   - A verified uncharged failure gives the slot back, as a NEW operation under a fresh consent and a new key (the old operation id is never reused).
//     An unknown outcome and a storage failure lock the slot and open a case; nothing is retried.
//   - A slot is bound to the version it started from. Selecting another concept later never moves a used slot, and an open slot follows the selection.
import {
  canMarkOperationDelivered, canRestoreSkippedRefinement, canTransitionPlaneB, type PlaneCBundleState, type RefinementSlotV1,
} from "@vynvori/contracts";
import { ADVANCE_PATH, type OperationKey, type ProviderOutcome } from "../../fixtures/scenarios";
import type { RefinementIntent } from "../../types";
import { deterministicId, sha256Hex } from "../idempotency";
import { planeBHops } from "../promo";
import { environmentFor } from "../quote";
import { ok, reject, type CaseRecord, type EngineContext, type OperationRecord, type Outcome, type ProjectRecord, type RefinementRecord } from "../store";
import { findVersion } from "./history";

/** The package states in which the two slots exist for the customer. Before them the status carries no slots. */
const READABLE: readonly PlaneCBundleState[] = ["open_for_refinements", "closure_pending", "remedy_pending", "closed"];
/** Plane A stages in which a slot may be worked: refinement stays possible while a final quote is on screen and before it is authorized. */
const WORK_STAGES: readonly string[] = ["refinements_open", "final_quote"];

export const refinementsReadable = (record: ProjectRecord): boolean => record.bundle !== null && READABLE.includes(record.bundle.state);

/** The version an open slot would start from: the customer's current selection. */
const currentSource = (record: ProjectRecord): string | null => record.bundle?.selectedVersionId ?? null;

/** The customer projection of both slots (RefinementSlotV1[2]), or an empty pair before the package is open. */
export function refinementPair(record: ProjectRecord): readonly [RefinementSlotV1, RefinementSlotV1] | readonly [] {
  const bundle = record.bundle;
  if (!bundle || !refinementsReadable(record)) return [];
  const view = (slot: RefinementRecord): RefinementSlotV1 => {
    const base = { ordinal: slot.ordinal, packageId: bundle.packageId };
    switch (slot.state) {
      case "available": case "skipped": return { state: slot.state, ...base, sourceVersionId: currentSource(record) } as RefinementSlotV1;
      case "pending": case "unknown": return { state: slot.state, ...base, sourceVersionId: slot.sourceVersionId, operationId: slot.operationId } as RefinementSlotV1;
      case "used": return { state: "used", ...base, sourceVersionId: slot.sourceVersionId, deliveredVersionId: slot.deliveredVersionId, operationId: slot.operationId } as RefinementSlotV1;
      case "forfeited": return { state: "forfeited", ...base, closureCause: "final_delivered" } as RefinementSlotV1;
    }
  };
  return [view(record.finish.refinements[0]), view(record.finish.refinements[1])];
}

/**
 * A digest of the two slots as the closure disclosure describes them (used, unused, skipped, in flight). A final quote carries it: if the slots
 * change after the quote was shown, the disclosure the customer read is no longer the truth, and the quote is stale.
 */
export const slotsDigest = (record: ProjectRecord): string =>
  sha256Hex(JSON.stringify(record.finish.refinements.map(slot => [slot.ordinal, slot.state, slot.operationId]))).slice(0, 16);

export const refinementFor = (record: ProjectRecord, ordinal: 1 | 2): RefinementRecord => record.finish.refinements[ordinal - 1] as RefinementRecord;

const withSlot = (record: ProjectRecord, slot: RefinementRecord): ProjectRecord => ({
  ...record, finish: { ...record.finish, refinements: (slot.ordinal === 1 ? [slot, record.finish.refinements[1]] : [record.finish.refinements[0], slot]) as ProjectRecord["finish"]["refinements"] },
});

/** Why a slot cannot be worked right now, or null. Closed and closure-pending packages never change a slot silently (doc 22). */
function packageRefusal(record: ProjectRecord): Outcome | null {
  const bundle = record.bundle;
  if (!bundle) return reject("WRONG_STAGE", "Refinements open once your package is stored.");
  if (bundle.state === "closure_pending" || bundle.state === "remedy_pending") {
    return reject("PACKAGE_CLOSURE_PENDING", "A final is waiting to be confirmed, so your included refinements are held. Nothing is used up or forfeited while it is unresolved.");
  }
  if (bundle.state === "closed") return reject("INCLUDED_REFINEMENT_UNAVAILABLE", "The package is closed, so its included refinements can no longer be used.");
  if (bundle.state !== "open_for_refinements" || !WORK_STAGES.includes(record.stage)) return reject("WRONG_STAGE", "Choose a concept once all three are stored. Refinements open after that.");
  return null;
}

const SLOT_BLOCKED: Readonly<Record<RefinementRecord["state"], string>> = Object.freeze({
  available: "", skipped: "This refinement is skipped. Restore it first to use it.",
  pending: "This refinement is running. It is locked until it finishes.", unknown: "This refinement's outcome is being checked. It is locked and is not retried.",
  used: "This included refinement is already used.", forfeited: "The package is closed, so this refinement can no longer be used.",
});

export function authorizeRefinement(ctx: EngineContext, record: ProjectRecord, command: Readonly<{ slot: 1 | 2; intent: RefinementIntent; consentId: string }>): Outcome {
  const refused = packageRefusal(record);
  if (refused) return refused;
  const slot = refinementFor(record, command.slot);
  if (slot.state !== "available") return reject("INCLUDED_REFINEMENT_UNAVAILABLE", SLOT_BLOCKED[slot.state]);
  if (!ctx.signedIn) return reject("AUTH_REQUIRED", "Sign in (simulation) to start a refinement. Nothing was started.");
  const env = environmentFor(record, ctx.scenario);
  if (env.capabilities.concept !== "available") return reject("CONCEPT_MODEL_UNQUALIFIED", "Refinement is unavailable right now. Your slot is kept and nothing was started.");
  // The source must be a stored concept or refinement of this project. A promo preview, a final or a foreign id is not a source.
  const source = findVersion(record, command.intent.sourceVersionId);
  if (!source || (source.kind !== "concept" && source.kind !== "refinement")) return reject("NOT_FOUND", "Unknown version.");

  const attempt = Object.values(record.operations).filter(operation => operation.kind === "refinement" && operation.ordinal === command.slot).length;
  const operationId = deterministicId("op", "refinement", record.projectId, String(command.slot), String(attempt));
  const outcome: ProviderOutcome = ctx.scenario?.provider[`refinement_${command.slot}` as OperationKey] ?? "delivered";
  if (!canTransitionPlaneB("prepared", "submitted")) throw new Error("Plane B does not allow prepared -> submitted");
  const operation: OperationRecord = {
    operationId, kind: "refinement", outcome, step: 0, planeB: "submitted", publicState: ADVANCE_PATH[outcome][0] ?? "queued", caseId: null, persistedVersionId: null, claimId: null,
    ordinal: command.slot, sourceVersionId: source.versionId,
  };
  const next: RefinementRecord = { ordinal: command.slot, state: "pending", sourceVersionId: source.versionId, operationId, deliveredVersionId: null, closureCause: null };
  return ok({ ...withSlot(record, next), operations: { ...record.operations, [operationId]: operation } }, { view: command.slot === 1 ? "refinement_1" : "refinement_2" });
}

const viewOf = (ordinal: 1 | 2) => (ordinal === 1 ? "refinement_1" : "refinement_2") as "refinement_1" | "refinement_2";

/** Skip: set an open slot aside. Reversible while the package is open. Skipping a skipped slot changes nothing. */
export function skipRefinement(_ctx: EngineContext, record: ProjectRecord, command: Readonly<{ slot: 1 | 2 }>): Outcome {
  const refused = packageRefusal(record);
  if (refused) return refused;
  const slot = refinementFor(record, command.slot);
  if (slot.state === "skipped") return ok(record, { view: viewOf(command.slot) });
  if (slot.state !== "available") return reject("INCLUDED_REFINEMENT_UNAVAILABLE", SLOT_BLOCKED[slot.state]);
  return ok(withSlot(record, { ...slot, state: "skipped" }), { view: viewOf(command.slot) });
}

/** Restore: a skipped slot becomes available again, only while the package is open (doc 23 invariant 7). */
export function restoreRefinement(_ctx: EngineContext, record: ProjectRecord, command: Readonly<{ slot: 1 | 2 }>): Outcome {
  const refused = packageRefusal(record);
  if (refused) return refused;
  const bundle = record.bundle;
  if (!bundle || !canRestoreSkippedRefinement(bundle.state)) return reject("INCLUDED_REFINEMENT_UNAVAILABLE", "The package is not open, so a skipped refinement cannot return.");
  const slot = refinementFor(record, command.slot);
  if (slot.state === "available") return ok(record, { view: viewOf(command.slot) });
  if (slot.state !== "skipped") return reject("INCLUDED_REFINEMENT_UNAVAILABLE", SLOT_BLOCKED[slot.state]);
  return ok(withSlot(record, { ...slot, state: "available" }), { view: viewOf(command.slot) });
}

const withCase = (cases: readonly CaseRecord[], created: CaseRecord): readonly CaseRecord[] => (cases.some(item => item.caseId === created.caseId) ? cases : [...cases, created]);

/** Move one refinement along its script by one explicit `advance`. Every Plane B hop is checked; the slot follows the operation. */
export function advanceRefinement(_ctx: EngineContext, record: ProjectRecord, operation: OperationRecord): Outcome {
  const ordinal = operation.ordinal;
  if (ordinal === undefined || !record.bundle) return reject("NOT_FOUND", "Unknown operation.");
  const path = ADVANCE_PATH[operation.outcome];
  if (operation.step >= path.length - 1) return ok(record);
  const step = operation.step + 1, publicState = path[step] ?? operation.publicState;
  let planeB = operation.planeB;
  for (const hop of planeBHops(publicState, operation.outcome)) {
    if (!canTransitionPlaneB(planeB, hop)) throw new Error(`Plane B does not allow ${planeB} -> ${hop}`);
    planeB = hop;
  }
  let next: OperationRecord = { ...operation, step, publicState, planeB };
  const slot = refinementFor(record, ordinal), sourceVersionId = operation.sourceVersionId;
  if (sourceVersionId === undefined) throw new Error("A refinement operation always names its source version");
  let moved = record, nextSlot: RefinementRecord = slot, cases = record.cases;
  switch (publicState) {
    case "delivered": {
      // Used only on a verified persisted delivery (invariant 6). The delivered version is stored in the project's own order.
      if (!canMarkOperationDelivered({ providerStatus: planeB, hasVerifiedManifestHash: true, ownerAndRightsVerified: true })) throw new Error("Delivery evidence is incomplete");
      const versionId = deterministicId("ver", operation.operationId);
      next = { ...next, persistedVersionId: versionId };
      nextSlot = { ...slot, state: "used", deliveredVersionId: versionId };
      moved = { ...record, finish: { ...record.finish, versions: [...record.finish.versions, { versionId, parentVersionId: sourceVersionId, kind: "refinement", operationId: operation.operationId, ordinal }] } };
      break;
    }
    case "verified_uncharged_failure":
      // Nothing was charged and nothing is held: the slot is given back. A retry is a new operation under a fresh consent and a new key.
      nextSlot = { ...slot, state: "available", sourceVersionId: null, operationId: null, deliveredVersionId: null };
      break;
    case "under_review": {
      const caseId = deterministicId("case", operation.operationId), persistence = operation.outcome === "persistence_failed";
      next = { ...next, caseId };
      nextSlot = { ...slot, state: "unknown" };
      cases = withCase(cases, { caseId, kind: "partial_bundle", state: persistence ? "open" : "under_review", operationId: operation.operationId,
        publicMessage: persistence ? "A refinement was not saved safely and is not shown as delivered. A case is open and the slot is locked." : "A refinement is under review. Its slot is locked and it is not retried." });
      break;
    }
    case "remedy_required": {
      const caseId = deterministicId("case", record.bundle.packageId, "lost_capability");
      next = { ...next, caseId };
      nextSlot = { ...slot, state: "unknown" };
      cases = withCase(cases, { caseId, kind: "lost_capability", state: "open", operationId: null, publicMessage: "The concept route is unavailable. Your operations and holds are kept and a case is open." });
      break;
    }
    default: break;
  }
  return ok({ ...withSlot(moved, nextSlot), operations: { ...record.operations, [operation.operationId]: next }, cases }, { view: viewOf(ordinal) });
}

/** The two slots as the closure disclosure counts them: slots the customer can still use, and slots already used. */
export const unusedSlotCount = (record: ProjectRecord): number => record.finish.refinements.filter(slot => slot.state === "available" || slot.state === "skipped").length;
