// Package closure around the separately quoted final (ADR-0026 D5 item 10; CF-21 to CF-24, CF-32, PE6-08, PE6-09, PE6-23).
//
// Every move goes through the contracts' Plane C bundle graph; a hop the graph does not allow throws, so a test fails instead of the engine
// skipping a state. The rules this file keeps:
//   - A submitted first final puts the package in `closure_pending`. Nothing is forfeited yet.
//   - The package closes, and the unused included refinements are forfeited as disclosed, ONLY on a verified persisted delivery.
//   - An unknown or unsaved final keeps `closure_pending`: no slot is forfeited, released or retried.
//   - Doc 06 C-02: a verified-uncharged FIRST final whose release receipt is durable reopens the package through the guarded edge. A failed
//     LATER, separately purchased revision never reopens an original that is already closed, and never restores a refinement.
import { canTransitionPlaneCBundle, type BundleReopenContextV1, type PlaneCBundleState } from "@vynvori/contracts";
import type { OperationRecord, ProjectRecord } from "../store";

function moveBundleTo(record: ProjectRecord, to: PlaneCBundleState, reopen?: BundleReopenContextV1): ProjectRecord {
  const bundle = record.bundle;
  if (!bundle) throw new Error("There is no package to move");
  if (!canTransitionPlaneCBundle(bundle.state, to, reopen)) throw new Error(`Plane C bundle does not allow ${bundle.state} -> ${to}`);
  return { ...record, bundle: { ...bundle, state: to } };
}

/** A first final was authorized: the package waits for it. Included refinements are held, not used up. */
export const beginClosure = (record: ProjectRecord): ProjectRecord => moveBundleTo(record, "closure_pending");

/** A first final is unresolved with no route to finish it: the package waits for a remedy. */
export const holdForRemedy = (record: ProjectRecord): ProjectRecord => moveBundleTo(record, "remedy_pending");

/** A persisted final closes the package. Unused included refinements are forfeited exactly as the disclosure said; used ones stay used. */
export function closePackage(record: ProjectRecord): ProjectRecord {
  const closed = moveBundleTo(record, "closed");
  const refinements = closed.finish.refinements.map(slot => (slot.state === "available" || slot.state === "skipped" ? { ...slot, state: "forfeited" as const, closureCause: "final_delivered" as const } : slot));
  return { ...closed, finish: { ...closed.finish, refinements: refinements as unknown as ProjectRecord["finish"]["refinements"] } };
}

/**
 * A final failed with a verified uncharged outcome. A first final reopens the package only through the C-02 guard, and only once its release
 * receipt is durable (the operation's hold is `released`). A later revision leaves the original package exactly as it was: closed.
 */
export function afterUnchargedFinal(record: ProjectRecord, operation: OperationRecord): ProjectRecord {
  const bundle = record.bundle;
  if (!bundle) throw new Error("There is no package to move");
  if (operation.attemptKind !== "first_final") {
    if (bundle.state !== "closed") throw new Error("A later revision starts only on a closed package");
    return record;
  }
  return moveBundleTo(record, "open_for_refinements", { finalAttempt: "first_final", outcome: "verified_uncharged", releaseReceiptDurable: operation.ledger === "released" });
}
