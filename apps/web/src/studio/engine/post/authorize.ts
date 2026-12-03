// authorize_bundle: the one paid decision of this milestone's engine (ADR-0026 D5 item 7; CF-01 to CF-07, CF-09, D-01, D-05).
//
// The press re-checks everything on the server and trusts nothing the client sent but the quote id it was shown: the stage, the owner (the
// scope), the sign-in, the quote identity and its storefront, the capability snapshot, the price policy, the sample wallet, the three distinct
// approved directions, a qualified Standard final and a permitted downstream use (the contracts' guards, through bundleQuoteView). Any failure
// is a stored rejection that changes no state; a later top-up never makes an old press authorize and a new press needs a new key.
// On success it allocates exactly three slots, one per approved direction, in one atomic commit, and the sample hold shows as HELD: nothing
// settles until a verified persisted delivery.
import { canTransitionPlaneB, canTransitionPlaneCBundle, canTransitionPlaneCCommand, quoteGrantsEligibleBundleAuthorization, type CustomerErrorCode } from "@vynvori/contracts";
import { quoteIdBelongsToStorefront } from "../../scope";
import { ADVANCE_PATH, type OperationKey, type ProviderOutcome } from "../../fixtures/scenarios";
import { deterministicId } from "../idempotency";
import { bundleQuoteView, environmentFor } from "../quote";
import { moveStage, ok, reject, type EngineContext, type EngineFailureCode, type OperationRecord, type Outcome, type PackageSlot, type ProjectRecord } from "../store";

const REFUSALS: Readonly<Partial<Record<CustomerErrorCode, string>>> = Object.freeze({
  STANDARD_FINAL_UNQUALIFIED: "A paid package is not offered because no qualified final is available. Your brief and plan are kept.",
  CONCEPT_MODEL_UNQUALIFIED: "Concept creation is unavailable. Your plan is kept and nothing was held.",
  DOWNSTREAM_USE_UNAVAILABLE: "A paid package is not offered because no permitted downstream use is available. Nothing was held.",
  RIGHTS_INELIGIBLE: "A paid package is not offered for this brief. Nothing was held.",
  INSUFFICIENT_CREDITS: "The sample balance does not cover this package. Nothing was held, and adding to the balance does not confirm it for you.",
  PLAN_STALE: "The plan changed after the quote. Ask for the quote again. Nothing was held.",
  QUOTE_STALE: "Availability or terms changed. Ask for the quote again. Nothing was held.",
  PLAN_NOT_APPROVED: "Approve the plan and ask for a quote first. Nothing was held.",
});

const isEngineCode = (code: CustomerErrorCode | undefined): code is CustomerErrorCode & EngineFailureCode => code !== undefined && code in REFUSALS;
const refusal = (code: CustomerErrorCode | undefined): Outcome => (isEngineCode(code) ? reject(code, REFUSALS[code] ?? "Nothing was held.") : reject("QUOTE_STALE", REFUSALS.QUOTE_STALE ?? "Nothing was held."));

export function authorizeBundle(ctx: EngineContext, record: ProjectRecord, command: Readonly<{ quoteId: string }>): Outcome {
  // One package per project. A second press with a new key is refused; the paid package is never billed twice.
  if (record.bundle) return reject("WRONG_STAGE", "This package is already confirmed. Nothing is charged twice.");
  if (record.stage !== "bundle_quote" || !record.approved) return reject("WRONG_STAGE", "Ask for the quote before confirming it.");
  const env = environmentFor(record, ctx.scenario), view = bundleQuoteView(ctx.scope, record, env), stored = record.bundleQuote;
  if (!stored) return refusal(view.reasons[0]);
  if (command.quoteId !== stored.quoteId || !quoteIdBelongsToStorefront(command.quoteId, ctx.scope.storefrontId)) return reject("QUOTE_STALE", "That quote is not the one on screen. Nothing was held.");
  if (!ctx.signedIn) return reject("AUTH_REQUIRED", "Sign in (simulation) to confirm. Nothing was held.");
  if (view.quote === null) return refusal("QUOTE_STALE");
  if (!view.canAuthorize) return refusal(view.reasons[0]);
  // Doc 23 invariant 2 and invariant 1: an eligible quote over exactly the three approved, distinct directions.
  const approvedIds = record.approved.directions.map(direction => direction.directionId);
  if (!quoteGrantsEligibleBundleAuthorization(view.quote)) return refusal("DOWNSTREAM_USE_UNAVAILABLE");
  if (new Set(stored.directionIds).size !== 3 || !approvedIds.every(id => stored.directionIds.includes(id))) return refusal("PLAN_STALE");

  if (!canTransitionPlaneCCommand("quote_visible", "authorization_requested") || !canTransitionPlaneCCommand("authorization_requested", "reserved")) throw new Error("Plane C does not allow the hold");
  if (!canTransitionPlaneB("prepared", "submitted")) throw new Error("Plane B does not allow prepared -> submitted");
  if (!canTransitionPlaneCBundle("quoted", "authorized")) throw new Error("Plane C bundle does not allow quoted -> authorized");

  const packageId = deterministicId("pkg", record.projectId, stored.quoteId);
  const operations: Record<string, OperationRecord> = {};
  const slots = record.approved.directions.map((direction, index): PackageSlot => {
    const slot = (index + 1) as 1 | 2 | 3, operationId = deterministicId("op", "concept", record.projectId, stored.quoteId, String(slot));
    const outcome: ProviderOutcome = ctx.scenario?.provider[`concept_${slot}` as OperationKey] ?? "delivered";
    operations[operationId] = {
      operationId, kind: "concept", outcome, step: 0, planeB: "submitted", publicState: ADVANCE_PATH[outcome][0] ?? "queued", caseId: null, persistedVersionId: null, claimId: null, slot, ledger: "reserved",
    };
    return { slot, directionId: direction.directionId, operationId };
  }) as [PackageSlot, PackageSlot, PackageSlot];

  return ok({
    ...moveStage(record, "bundle_authorized", "concepts_running"),
    bundle: { packageId, quoteId: stored.quoteId, planVersionId: record.approved.planVersionId, state: "authorized", slots, selectedVersionId: null },
    operations: { ...record.operations, ...operations },
  });
}
