import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PRODUCTION_STATUS_LABELS, findLeakedInternalFields, type PlaneEState } from "@vynvori/contracts";
import {
  labelForLine, projectOrderStatus, reduceCarrierEvidence,
  type CarrierEvent, type PaymentEvidence, type ProductionLineFacts,
} from "../src/production-status";

// M5 S10 (ADR-0031 D14, doc 11). Every id and time below is SYNTHETIC.
const AT = "2026-12-20T11:00:00.000Z";
const CLEAN: PaymentEvidence = { captured: true, refunded: false, canceled: false, disputeStatus: "none" };
const ALL_STATES: readonly PlaneEState[] = [
  "pending_asset_verification", "preflight_pending", "preflight_blocked", "awaiting_human_qa", "needs_customer_reapproval", "approved_for_print",
  "released_to_partner", "printing", "printed", "packed", "awaiting_dispatch", "shipped", "delivered", "cancelled_before_release", "production_exception",
];
const line = (state: string, over: Partial<ProductionLineFacts> = {}): ProductionLineFacts => ({
  medusaLineItemId: "line_01", state, stateAt: AT, proofAvailable: true, humanQaApproved: true, onHold: false, fulfilment: null, ...over,
});
const ev = (status: CarrierEvent["status"], minute: number): CarrierEvent => ({ status, occurredAt: `2026-12-21T10:${String(minute).padStart(2, "0")}:00.000Z` });
const shippedFacts = { carrierEvents: [ev("in_transit", 1)], medusaShipped: true, medusaDelivered: false };
const deliveredFacts = { carrierEvents: [ev("in_transit", 1), ev("delivered", 5)], medusaShipped: true, medusaDelivered: true };

test("every Plane E state maps to exactly one doc 11 label, and the table is the documented one (clean payment, QA approved, full evidence)", () => {
  const expected: Record<PlaneEState, string> = {
    pending_asset_verification: "Checking artwork", preflight_pending: "Preparing proof", preflight_blocked: "Support review",
    awaiting_human_qa: "Awaiting human quality approval", needs_customer_reapproval: "Awaiting customer proof approval",
    approved_for_print: "Approved for production", released_to_partner: "Sent to print partner", printing: "Printing", printed: "Printing",
    packed: "Packed", awaiting_dispatch: "Awaiting dispatch", shipped: "Shipped", delivered: "Delivered",
    cancelled_before_release: "Support review", production_exception: "Support review",
  };
  for (const state of ALL_STATES) {
    const facts = line(state, { fulfilment: state === "delivered" ? deliveredFacts : shippedFacts });
    const decision = labelForLine(facts, CLEAN);
    assert.equal(decision.label, expected[state], state);
    assert.ok((PRODUCTION_STATUS_LABELS as readonly string[]).includes(decision.label), `${state} stays inside the twelve labels`);
    assert.equal(decision.proofApprovalPending, state === "needs_customer_reapproval", `${state} proof approval flag`);
  }
});

test("Printing and every later label need a human QA approval; without one the line is Support review, whatever the job row says", () => {
  for (const state of ["approved_for_print", "released_to_partner", "printing", "printed", "packed", "awaiting_dispatch", "shipped", "delivered"]) {
    assert.equal(labelForLine(line(state, { humanQaApproved: false, fulfilment: deliveredFacts }), CLEAN).label, "Support review", state);
  }
  // Before release, QA-pending states never say Printing.
  for (const state of ["pending_asset_verification", "preflight_pending", "awaiting_human_qa", "needs_customer_reapproval"]) {
    assert.notEqual(labelForLine(line(state, { humanQaApproved: false }), CLEAN).label, "Printing", state);
  }
});

test("payment gate: a refunded, cancelled, disputed, uncaptured or unknown-dispute payment is Support review in every state; absent payment evidence closes only the post-release labels", () => {
  const bad: PaymentEvidence[] = [
    { ...CLEAN, refunded: true }, { ...CLEAN, canceled: true }, { ...CLEAN, captured: false },
    { ...CLEAN, disputeStatus: "open" }, { ...CLEAN, disputeStatus: "unknown" },
  ];
  for (const payment of bad) for (const state of ALL_STATES) {
    assert.equal(labelForLine(line(state, { fulfilment: deliveredFacts }), payment).label, "Support review", `${state} ${JSON.stringify(payment)}`);
  }
  assert.equal(labelForLine(line("awaiting_human_qa"), null).label, "Awaiting human quality approval");
  assert.equal(labelForLine(line("approved_for_print"), null).label, "Approved for production");
  for (const state of ["released_to_partner", "printing", "printed", "packed", "awaiting_dispatch", "shipped", "delivered"]) {
    assert.equal(labelForLine(line(state, { fulfilment: deliveredFacts }), null).label, "Support review", `${state} without payment evidence`);
  }
});

test("an active hold, an unknown state and a missing proof are Support review; a customer approval is only owed while a proof exists", () => {
  for (const state of ALL_STATES) assert.equal(labelForLine(line(state, { onHold: true, fulfilment: deliveredFacts }), CLEAN).label, "Support review", `${state} on hold`);
  for (const state of ["", "printing_now", "SHIPPED", "constructor", "__proto__"]) assert.equal(labelForLine(line(state), CLEAN).label, "Support review", state);
  const noProof = labelForLine(line("needs_customer_reapproval", { proofAvailable: false }), CLEAN);
  assert.deepEqual(noProof, { label: "Support review", proofApprovalPending: false });
});

test("Shipped needs carrier movement AND Medusa shipped; Delivered needs carrier delivery AND Medusa delivered; otherwise the label never claims more than the evidence", () => {
  const shipped = (fulfilment: ProductionLineFacts["fulfilment"]) => labelForLine(line("shipped", { fulfilment }), CLEAN).label;
  assert.equal(shipped(null), "Awaiting dispatch");
  assert.equal(shipped({ carrierEvents: [], medusaShipped: true, medusaDelivered: false }), "Awaiting dispatch");
  assert.equal(shipped({ carrierEvents: [ev("in_transit", 1)], medusaShipped: false, medusaDelivered: false }), "Awaiting dispatch");
  assert.equal(shipped({ carrierEvents: [ev("label_created", 1)], medusaShipped: true, medusaDelivered: false }), "Awaiting dispatch");
  assert.equal(shipped(shippedFacts), "Shipped");
  const delivered = (fulfilment: ProductionLineFacts["fulfilment"]) => labelForLine(line("delivered", { fulfilment }), CLEAN).label;
  assert.equal(delivered(null), "Awaiting dispatch");
  assert.equal(delivered(shippedFacts), "Shipped");
  assert.equal(delivered({ ...deliveredFacts, medusaDelivered: false }), "Shipped");
  assert.equal(delivered({ ...deliveredFacts, carrierEvents: [ev("in_transit", 1)] }), "Shipped");
  assert.equal(delivered(deliveredFacts), "Delivered");
});

test("carrier updates are monotonic and order independent: a stale update never regresses; an exception counts only when it is the latest news", () => {
  const events = [ev("label_created", 1), ev("in_transit", 2), ev("out_for_delivery", 3), ev("delivered", 4)];
  const reference = reduceCarrierEvidence(events);
  assert.deepEqual(reference, { position: "delivered", moved: true, delivered: true, exception: false });
  // Every permutation of the same four events reduces to the same position.
  const permutations = (items: CarrierEvent[]): CarrierEvent[][] => items.length <= 1 ? [items] : items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(rest => [item, ...rest]));
  for (const order of permutations(events)) assert.deepEqual(reduceCarrierEvidence(order), reference);
  // A late-arriving older status after delivery changes nothing.
  assert.equal(reduceCarrierEvidence([...events, ev("in_transit", 0)]).position, "delivered");
  // A stale exception (older than movement) is ignored; a newer one counts until delivery; nothing undoes a delivery.
  assert.equal(reduceCarrierEvidence([ev("exception", 0), ev("in_transit", 2)]).exception, false);
  assert.equal(reduceCarrierEvidence([ev("in_transit", 2), ev("exception", 3)]).exception, true);
  assert.equal(reduceCarrierEvidence([ev("in_transit", 2), ev("delivered", 4), ev("exception", 9)]).exception, false);
  // Unknown statuses and unparseable times prove nothing.
  const junk = [{ status: "teleported", occurredAt: AT }, { status: "delivered", occurredAt: "not a time" }, { status: "in_transit" }] as unknown as CarrierEvent[];
  assert.deepEqual(reduceCarrierEvidence(junk), { position: null, moved: false, delivered: false, exception: false });
  assert.deepEqual(reduceCarrierEvidence([]), { position: null, moved: false, delivered: false, exception: false });
});

test("a carrier exception after shipping shows Support review, and a stale one does not", () => {
  const exception = { carrierEvents: [ev("in_transit", 1), ev("exception", 7)], medusaShipped: true, medusaDelivered: false };
  assert.equal(labelForLine(line("shipped", { fulfilment: exception }), CLEAN).label, "Support review");
  const stale = { carrierEvents: [ev("exception", 0), ev("in_transit", 1)], medusaShipped: true, medusaDelivered: false };
  assert.equal(labelForLine(line("shipped", { fulfilment: stale }), CLEAN).label, "Shipped");
});

test("projectOrderStatus returns the strict public shape, normalises the time, carries no internal field and no ETA, and refuses an order without jobs", () => {
  const view = projectOrderStatus({
    medusaOrderId: "order_01", storefrontId: "vynvori", payment: CLEAN,
    lines: [line("needs_customer_reapproval", { stateAt: "2026-12-20T12:00:00+01:00" }), line("awaiting_human_qa", { medusaLineItemId: "line_02" })],
  });
  assert.deepEqual(view, {
    schemaVersion: "production-order-status.v1", medusaOrderId: "order_01", storefrontId: "vynvori",
    lines: [
      { medusaLineItemId: "line_01", label: "Awaiting customer proof approval", proofApprovalPending: true, updatedAt: "2026-12-20T11:00:00.000Z" },
      { medusaLineItemId: "line_02", label: "Awaiting human quality approval", proofApprovalPending: false, updatedAt: AT },
    ],
  });
  assert.deepEqual(findLeakedInternalFields(view), []);
  assert.equal(Object.keys(view.lines[0] ?? {}).some(key => /eta|deliver.*date|estimate/i.test(key)), false);
  assert.throws(() => projectOrderStatus({ medusaOrderId: "order_01", storefrontId: "vynvori", payment: CLEAN, lines: [] }));
  assert.throws(() => projectOrderStatus({ medusaOrderId: "order 01", storefrontId: "vynvori", payment: CLEAN, lines: [line("awaiting_human_qa")] }));
});

test("storefront neutral: no brand id, brand branch or I/O in the projection source", () => {
  const source = readFileSync(join(import.meta.dirname, "../src/production-status.ts"), "utf8");
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  for (const brand of ['"vynvori"', '"memeskins"', "storefrontId ==", "storefrontId ===", "BRAND"]) assert.equal(code.includes(brand), false, `no ${brand} branch`);
  for (const forbidden of ["process.env", "fetch(", "Date.now", "new Date()", "Math.random", "readFile"]) assert.equal(code.includes(forbidden), false, forbidden);
});
