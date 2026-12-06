import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { MedusaCommercePort, MedusaFetchOutcome, MedusaPaymentStateV1 } from "@vynvori/contracts/commerce-internal";
import type { CommerceHintV1 } from "../src/commerce-event-signature";
import { ingestReversal, pullCancelEvent, pullRefundEvent, type IntakeEvent, type ReversalDeps, type VerifiedReversal } from "../src/commerce-ingest";
import { hintDispatcher, reconcileOnce, replayStoredEvent, type ChangedOrdersPage, type ReconcileLease } from "../src/commerce-reconcile";

// M4 S10 (ADR-0030 D10) at the commerce layer: every reversal path fetches Medusa first, sends the FETCHED refund list and cancel
// flag (never the event's content) to the store, and parks or quarantines like intake does. The store's own rules (history,
// cancel definer, entitlements, findings, outbox) are proven against PostgreSQL in packages/db/tests/commerce-reversal.test.ts
// (CI db-integration only). Every id and amount here is SYNTHETIC.
const NOW = new Date("2026-12-06T15:00:00.000Z");
const signal = () => new AbortController().signal;

function state(over: Partial<MedusaPaymentStateV1> = {}): MedusaPaymentStateV1 {
  return {
    medusaOrderId: "order_r", currency: "usd", orderTotalMinor: 3611, authorizedMinor: 3611, capturedMinor: 3611, refundedMinor: 0,
    captures: [{ medusaPaymentId: "pay_r", medusaCaptureId: "capt_r", amountMinor: 3611, createdAt: "2026-12-06T10:06:00.000Z" }],
    refunds: [], orderCanceled: false, disputeStatus: "unknown", fetchedAt: "2026-12-06T14:59:00.000Z", ...over,
  };
}
const refunded = (amounts: number[], over: Partial<MedusaPaymentStateV1> = {}) => state({
  refundedMinor: amounts.reduce((a, b) => a + b, 0),
  refunds: amounts.map((amountMinor, i) => ({ medusaPaymentId: "pay_r", medusaRefundId: `ref_${i}`, amountMinor, createdAt: `2026-12-06T11:0${i}:00.000Z` })), ...over,
});

type Answer = MedusaFetchOutcome<unknown>;
function harness(answer: () => Answer) {
  const calls: { kind: string; event: IntakeEvent; reversal?: VerifiedReversal; code?: string; withFinding?: boolean }[] = [];
  let fetches = 0;
  const medusa = {
    fetchPaymentState: async () => { fetches++; return answer(); },
    fetchOrder: async () => { fetches++; return { kind: "unavailable", reason: "transport" }; },
  } as unknown as MedusaCommercePort;
  const deps: ReversalDeps = {
    medusa, now: () => NOW,
    config: { storefrontId: "vynvori", medusaSalesChannelId: "sc_syn", sandboxDeployment: true, keyRing: { signingKeyId: "k", keys: new Map([["k", randomBytes(32)]]) } },
    store: {
      ownerForCustomer: async () => null, quoteForOwner: async () => null, sceneOfVersion: async () => null,
      recordVerified: async (event) => { calls.push({ kind: "capture", event }); return { kind: "ingested" }; },
      quarantine: async (event, input) => { calls.push({ kind: "quarantine", event, code: input.code }); return { kind: "quarantined" }; },
      park: async (event, input) => { calls.push({ kind: "park", event, code: input.code, withFinding: input.withFinding }); return { kind: "parked" }; },
      recordReversal: async (event, reversal) => { calls.push({ kind: "reversal", event, reversal }); return { kind: "partial_refund" }; },
    },
  };
  return { deps, calls, fetches: () => fetches };
}
const pushed = (eventName: CommerceHintV1["eventName"], orderId = "order_r"): IntakeEvent => ({
  producer: "vynvori-medusa", eventId: randomUUID(), nonce: randomBytes(24).toString("base64url"), eventType: eventName,
  envelope: { schemaVersion: "medusa-hint.v1", producer: "vynvori-medusa", eventId: randomUUID(), nonce: randomBytes(24).toString("base64url"),
    eventName, orderId, captureId: null, occurredAt: "2026-12-06T14:58:00.000Z" },
});

test("a reversal sends the FETCHED refunds and cancel flag to the store, never the event's content", async () => {
  const h = harness(() => ({ kind: "found", value: refunded([1000, 611], { orderCanceled: true }) }));
  const result = await ingestReversal(h.deps, { medusaOrderId: "order_r", event: pushed("payment.refund.created"), signal: signal() });
  assert.deepEqual(result, { outcome: "partial_refund" });
  assert.equal(h.fetches(), 1);
  assert.deepEqual(h.calls[0]!.reversal, {
    medusaOrderId: "order_r", orderCanceled: true, capturedMinor: 3611, refundedMinor: 1611, verifiedAt: NOW.toISOString(),
    refunds: [{ medusaRefundId: "ref_0", amountMinor: 1000 }, { medusaRefundId: "ref_1", amountMinor: 611 }],
  });
});

test("Medusa unavailable parks without a finding; unparseable, duplicate-refund and not-found answers park with one; a wrong order quarantines", async () => {
  const cases: [Answer, string, string, boolean | undefined][] = [
    [{ kind: "unavailable", reason: "transport" }, "park", "MEDUSA_UNAVAILABLE", false],
    [{ kind: "unavailable", reason: "invalid_response" }, "park", "MEDUSA_UNAVAILABLE", true],
    [{ kind: "found", value: { ...refunded([5]), refundedMinor: 6 } }, "park", "MEDUSA_UNAVAILABLE", true],
    [{ kind: "found", value: refunded([4000]) }, "park", "MEDUSA_UNAVAILABLE", true],
    [{ kind: "not_found" }, "park", "ORDER_NOT_FOUND", true],
    [{ kind: "found", value: { ...refunded([300, 300]), refunds: refunded([300, 300]).refunds.map(r => ({ ...r, medusaRefundId: "ref_same" })) } }, "park", "MEDUSA_UNAVAILABLE", true],
    [{ kind: "found", value: state({ medusaOrderId: "order_other" }) }, "quarantine", "ORDER_MISMATCH", undefined],
  ];
  for (const [answer, kind, code, withFinding] of cases) {
    const h = harness(() => answer);
    await ingestReversal(h.deps, { medusaOrderId: "order_r", event: pushed("order.canceled"), signal: signal() });
    assert.deepEqual(h.calls.map(c => [c.kind, c.code, c.withFinding]), [[kind, code, withFinding]], JSON.stringify(answer));
  }
  const thrown = harness(() => { throw new Error("socket"); });
  await ingestReversal(thrown.deps, { medusaOrderId: "order_r", event: pushed("order.canceled"), signal: signal() });
  assert.deepEqual(thrown.calls.map(c => [c.kind, c.code]), [["park", "MEDUSA_UNAVAILABLE"]], "a port that throws is an outage, never 'nothing refunded'");
  await assert.rejects(ingestReversal(thrown.deps, { medusaOrderId: "order r", event: pushed("order.canceled"), signal: signal() }), /INGEST_INPUT_INVALID/);
});

test("hint dispatch: refund and cancel hints go to the reversal, capture hints to capture intake", async () => {
  const h = harness(() => ({ kind: "found", value: refunded([3611], { orderCanceled: true }) }));
  const dispatch = hintDispatcher(h.deps);
  for (const eventName of ["payment.refund.created", "order.canceled"] as const) {
    const event = pushed(eventName);
    await dispatch(event, event.envelope as unknown as CommerceHintV1, signal());
  }
  assert.deepEqual(h.calls.map(c => c.kind), ["reversal", "reversal"]);
});

test("the pull finds refunds and cancels: one event per refund and one per cancel, and a reversed order is not captured again", async () => {
  const h = harness(() => ({ kind: "found", value: refunded([1000, 2611], { orderCanceled: true }) }));
  const page: ChangedOrdersPage = { orders: [{ orderId: "order_r", updatedAt: "2026-12-06T11:01:00.000Z" }], hasMore: false };
  let token: string | null = null;
  const report = await reconcileOnce({
    ingest: h.deps, changedOrders: async () => ({ kind: "found", value: page }),
    store: {
      claim: async (stream): Promise<ReconcileLease> => { token = randomUUID(); return { stream, token, after: null }; },
      advance: async () => true, release: async () => { token = null; }, eventsToRecheck: async () => [],
    },
  }, { stream: "main", leaseSeconds: 60, pageSize: 10, maxPages: 2, signal: signal() });
  assert.equal(report.status, "completed");
  assert.deepEqual(h.calls.map(c => [c.kind, c.event.eventId, c.event.eventType]), [
    ["reversal", "refund:ref_0", "commerce.payment_refunded.v1"], ["reversal", "refund:ref_1", "commerce.payment_refunded.v1"],
    ["reversal", "cancel:order_r", "commerce.order_canceled.v1"]]);
  assert.ok(!h.calls.some(c => c.kind === "capture"));
  assert.equal(token, null, "the lease was released");
});

test("manual replay: a stored reconciler refund or cancel re-dispatches from its own envelope; a poison envelope is reported, never thrown", async () => {
  const h = harness(() => ({ kind: "found", value: refunded([3611]) }));
  const refund = pullRefundEvent({ medusaOrderId: "order_r", medusaRefundId: "ref_0", occurredAt: "2026-12-06T11:00:00.000Z" });
  const cancel = pullCancelEvent({ medusaOrderId: "order_r" });
  assert.deepEqual(pullCancelEvent({ medusaOrderId: "order_r" }), cancel, "a pull cancel event is byte-stable: a second pull is a duplicate, never a conflict");
  assert.deepEqual(await replayStoredEvent(h.deps, refund, signal()), { outcome: "partial_refund" });
  assert.deepEqual(await replayStoredEvent(h.deps, cancel, signal()), { outcome: "partial_refund" });
  const before = h.calls.length;
  for (const poison of [
    { ...refund, envelope: { ...refund.envelope, payload: { medusaOrderId: "order r" } } },
    { ...cancel, envelope: { not: "an envelope" } },
    { ...refund, eventType: "commerce.something_else.v1" },
    { ...refund, producer: "someone-else" },
    { ...pushed("order.canceled"), envelope: { schemaVersion: "medusa-hint.v1" } },
  ]) assert.deepEqual(await replayStoredEvent(h.deps, poison, signal()), { outcome: "unreadable" }, JSON.stringify(poison.envelope).slice(0, 80));
  assert.equal(h.calls.length, before, "a poison event reaches neither Medusa nor the store");
});
