import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canReleaseToPartner, canRestoreSkippedRefinement, canTransitionPlaneA, canTransitionPlaneB,
  canTransitionPlaneCBundle, canTransitionPlaneCCommand, canTransitionPlaneCPromo, canTransitionPlaneD,
  canTransitionPlaneE, isCancellableBeforeRelease, isPreReleaseState, mayReturnApprovedJobToQa,
  PLANE_E_GRAPH, type PlaneEState, type QaApprovalInvalidationContextV1,
} from "../src/state-machines";
import { PackageStateV1Schema, toCustomerPackageState } from "../src/operations";

test("Plane A follows the documented stage chain and rejects skipping/rewinding where forbidden", () => {
  assert.equal(canTransitionPlaneA("brief_draft", "brief_ready"), true);
  assert.equal(canTransitionPlaneA("plan_approved", "offer_choice"), true);
  assert.equal(canTransitionPlaneA("bundle_authorized", "concepts_running"), true);
  assert.equal(canTransitionPlaneA("final_delivered", "project_next_action"), true);
  // cannot jump straight from brief_draft to director_review, skipping brief_ready/director_planning
  assert.equal(canTransitionPlaneA("brief_draft", "director_review"), false);
  // project_next_action is terminal
  assert.equal(canTransitionPlaneA("project_next_action", "brief_draft"), false);
});

test("Plane B never lets outcome_unknown or a zero-charge failure jump straight to a delivered state", () => {
  assert.equal(canTransitionPlaneB("prepared", "submitted"), true);
  assert.equal(canTransitionPlaneB("result_received", "artifact_persisting"), true);
  assert.equal(canTransitionPlaneB("artifact_persisting", "persisted_delivered"), true);
  assert.equal(canTransitionPlaneB("outcome_unknown", "persisted_delivered"), false);
  assert.equal(canTransitionPlaneB("outcome_unknown", "reconciled_delivered"), true);
  // a verified zero-charge failure has no automatic next state — any retry is a new operation.
  assert.equal(canTransitionPlaneB("verified_zero_charge_failure", "submitted"), false);
});

test("Plane C command ledger: reserved is not settled; reconciliation hold requires operator remedy", () => {
  assert.equal(canTransitionPlaneCCommand("authorization_requested", "reserved"), true);
  assert.equal(canTransitionPlaneCCommand("reserved", "settled"), true);
  assert.equal(canTransitionPlaneCCommand("quote_visible", "settled"), false);
  assert.equal(canTransitionPlaneCCommand("reconciliation_hold", "settled"), false);
  assert.equal(canTransitionPlaneCCommand("reconciliation_hold", "operator_remedy"), true);
});

test("Plane C bundle: no automatic completion from partial, closure_pending gates closed", () => {
  assert.equal(canTransitionPlaneCBundle("authorized", "partial"), true);
  assert.equal(canTransitionPlaneCBundle("partial", "closed"), false);
  assert.equal(canTransitionPlaneCBundle("partial", "delivered_3_of_3"), true);
  assert.equal(canTransitionPlaneCBundle("open_for_refinements", "closed"), false);
  assert.equal(canTransitionPlaneCBundle("closure_pending", "closed"), true);
});

test("Plane C bundle C-02: only a verified-uncharged first final with a durable release receipt reopens", () => {
  const ok = { finalAttempt: "first_final", outcome: "verified_uncharged", releaseReceiptDurable: true } as const;
  assert.equal(canTransitionPlaneCBundle("closure_pending", "open_for_refinements"), false); // default deny without context
  assert.equal(canTransitionPlaneCBundle("closure_pending", "open_for_refinements", ok), true);
  assert.equal(canTransitionPlaneCBundle("closure_pending", "open_for_refinements", { ...ok, finalAttempt: "later_revision" }), false);
  assert.equal(canTransitionPlaneCBundle("closure_pending", "open_for_refinements", { ...ok, outcome: "unknown" }), false);
  assert.equal(canTransitionPlaneCBundle("closure_pending", "open_for_refinements", { ...ok, outcome: "charged" }), false);
  assert.equal(canTransitionPlaneCBundle("closure_pending", "open_for_refinements", { ...ok, releaseReceiptDurable: false }), false);
  assert.equal(canTransitionPlaneCBundle("closed", "open_for_refinements", ok), false); // a closed package never reopens
  assert.equal(canTransitionPlaneCBundle("closure_pending", "closed", ok), true); // context never changes other edges
});

test("internal bundle state maps exhaustively onto the customer PackageStateV1 names", () => {
  assert.equal(toCustomerPackageState("open_for_refinements"), "refinements_open");
  for (const state of ["quoted", "authorized", "partial", "delivered_3_of_3", "closure_pending", "closed", "remedy_pending"] as const) {
    assert.equal(toCustomerPackageState(state), state);
    assert.equal(PackageStateV1Schema.parse(toCustomerPackageState(state)), state);
  }
});

test("Plane C promo: a verified_uncharged_failure claim is terminal, never silently reconsumed", () => {
  assert.equal(canTransitionPlaneCPromo("eligible", "claim_reserved"), true);
  assert.equal(canTransitionPlaneCPromo("verified_uncharged_failure", "consumed"), false);
  assert.equal(canTransitionPlaneCPromo("claim_unknown", "consumed"), true);
});

test("restoring a skipped refinement slot is only legal while the bundle package is open_for_refinements", () => {
  assert.equal(canRestoreSkippedRefinement("open_for_refinements"), true);
  assert.equal(canRestoreSkippedRefinement("closure_pending"), false);
  assert.equal(canRestoreSkippedRefinement("closed"), false);
});

test("Plane D: a frozen_version never mutates in place — editing always produces a new version", () => {
  assert.equal(canTransitionPlaneD("frozen_version", "editable_scene"), true);
  assert.equal(canTransitionPlaneD("frozen_version", "frozen_version"), false);
  assert.equal(canTransitionPlaneD("guest_draft", "frozen_version"), false);
});

test("Plane E production job: release-to-partner needs every guard true, not just the state", () => {
  assert.equal(canTransitionPlaneE("approved_for_print", "released_to_partner"), true);
  assert.equal(canTransitionPlaneE("preflight_pending", "released_to_partner"), false);
  assert.equal(isPreReleaseState("preflight_pending"), true);
  assert.equal(isPreReleaseState("printing"), false);
  assert.equal(isCancellableBeforeRelease("approved_for_print"), true);
  assert.equal(isCancellableBeforeRelease("printing"), false);

  const baseContext = {
    currentState: "approved_for_print" as const,
    medusaPaymentVerifiedNow: true,
    compositionAndProfileHashesCurrent: true,
    hasBlockingRefund: false,
    humanQaDecision: "approved" as const,
  };
  assert.equal(canReleaseToPartner(baseContext), true);
  assert.equal(canReleaseToPartner({ ...baseContext, hasBlockingRefund: true }), false);
  assert.equal(canReleaseToPartner({ ...baseContext, humanQaDecision: "pending" }), false);
  assert.equal(canReleaseToPartner({ ...baseContext, currentState: "preflight_pending" }), false);
});

test("Plane E superset G1: every C-09 pre-release state can reach production_exception, preflight_blocked cannot", () => {
  const g1: PlaneEState[] = [
    "pending_asset_verification", "preflight_pending", "awaiting_human_qa", "needs_customer_reapproval", "approved_for_print",
  ];
  for (const from of g1) assert.equal(canTransitionPlaneE(from, "production_exception"), true, from);
  // preflight_blocked is the before-QA failure state (doc 22): retry or cancel only.
  assert.equal(canTransitionPlaneE("preflight_blocked", "production_exception"), false);
  // Post-release edges are unchanged; terminal states stay terminal.
  for (const from of ["released_to_partner", "printing", "printed", "packed", "awaiting_dispatch", "shipped"] as const) {
    assert.equal(canTransitionPlaneE(from, "production_exception"), true, from);
  }
  assert.equal(canTransitionPlaneE("delivered", "production_exception"), false);
  assert.equal(canTransitionPlaneE("cancelled_before_release", "production_exception"), false);
  // An exception is never silently remapped back into the happy path or into a pre-release cancellation.
  for (const to of PLANE_E_GRAPH.keys()) {
    assert.equal(canTransitionPlaneE("production_exception", to), to === "production_exception", to);
  }
});

test("Plane E superset: exact edge set (additions are G1 and C-09 only; G2 is not a graph edge)", () => {
  const edges = [...PLANE_E_GRAPH].flatMap(([from, to]) => [...to].map((t) => `${from}->${t}`)).sort();
  assert.deepEqual(edges, [
    "approved_for_print->cancelled_before_release", "approved_for_print->production_exception", "approved_for_print->released_to_partner",
    "awaiting_dispatch->production_exception", "awaiting_dispatch->shipped",
    "awaiting_human_qa->approved_for_print", "awaiting_human_qa->cancelled_before_release", "awaiting_human_qa->needs_customer_reapproval",
    "awaiting_human_qa->production_exception",
    "needs_customer_reapproval->awaiting_human_qa", "needs_customer_reapproval->cancelled_before_release",
    "needs_customer_reapproval->production_exception",
    "packed->awaiting_dispatch", "packed->production_exception",
    "pending_asset_verification->cancelled_before_release", "pending_asset_verification->preflight_pending",
    "pending_asset_verification->production_exception",
    "preflight_blocked->cancelled_before_release", "preflight_blocked->preflight_pending",
    "preflight_pending->awaiting_human_qa", "preflight_pending->cancelled_before_release", "preflight_pending->preflight_blocked",
    "preflight_pending->production_exception",
    "printed->packed", "printed->production_exception",
    "printing->printed", "printing->production_exception",
    "production_exception->production_exception",
    "released_to_partner->printing", "released_to_partner->production_exception",
    "shipped->delivered", "shipped->production_exception",
  ].sort());
  assert.equal(PLANE_E_GRAPH.get("approved_for_print")?.has("awaiting_human_qa"), false);
});

test("Plane E superset G2: approved_for_print -> awaiting_human_qa needs a recorded invalidation of a different proof hash", () => {
  const approved = "a".repeat(64);
  const rerendered = "b".repeat(64);
  const ok: QaApprovalInvalidationContextV1 = {
    approvedProofSha256: approved, currentProofSha256: rerendered, approvalInvalidationRecorded: true,
  };
  assert.equal(mayReturnApprovedJobToQa(ok), true);
  assert.equal(canTransitionPlaneE("approved_for_print", "awaiting_human_qa", ok), true);

  // Default deny without a context.
  assert.equal(canTransitionPlaneE("approved_for_print", "awaiting_human_qa"), false);
  // Same hash is not a material change: the approval stands.
  assert.equal(canTransitionPlaneE("approved_for_print", "awaiting_human_qa", { ...ok, currentProofSha256: approved }), false);
  // Invalidation must already be durably recorded.
  assert.equal(canTransitionPlaneE("approved_for_print", "awaiting_human_qa", { ...ok, approvalInvalidationRecorded: false }), false);
  // Malformed hashes (uppercase, short, empty, non-hex) are rejected rather than compared.
  for (const bad of ["A".repeat(64), "a".repeat(63), "", "g".repeat(64), ` ${"a".repeat(63)}`]) {
    assert.equal(mayReturnApprovedJobToQa({ ...ok, currentProofSha256: bad }), false, JSON.stringify(bad));
    assert.equal(mayReturnApprovedJobToQa({ ...ok, approvedProofSha256: bad }), false, JSON.stringify(bad));
  }
  // A runtime non-boolean truthy flag is not accepted.
  assert.equal(mayReturnApprovedJobToQa({ ...ok, approvalInvalidationRecorded: "yes" as unknown as boolean }), false);

  // The context only opens the G2 edge: it cannot open any other edge or skip QA.
  assert.equal(canTransitionPlaneE("released_to_partner", "awaiting_human_qa", ok), false);
  assert.equal(canTransitionPlaneE("printing", "awaiting_human_qa", ok), false);
  assert.equal(canTransitionPlaneE("preflight_pending", "approved_for_print", ok), false);
  assert.equal(canTransitionPlaneE("approved_for_print", "printing", ok), false);
  // Unconditional edges are unaffected by passing a context.
  assert.equal(canTransitionPlaneE("approved_for_print", "released_to_partner", ok), true);
  // Pre-release / cancellable predicates are unchanged.
  assert.equal(isPreReleaseState("approved_for_print"), false);
  assert.equal(isCancellableBeforeRelease("production_exception"), false);
});
