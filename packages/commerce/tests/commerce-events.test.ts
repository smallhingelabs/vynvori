import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CommerceQuoteRecordV1, MedusaCommercePort, MedusaFetchOutcome, MedusaOrderSnapshotV1, MedusaPaymentStateV1 } from "@vynvori/contracts/commerce-internal";
import { signEvent, verifyEventSignature, EVENT_SIGNATURE_DOMAIN, type CommerceHintV1, type EventKeyRing } from "../src/commerce-event-signature";
import { parseHint, receiveCommerceEvent, type ReceiverConfig } from "../src/commerce-events-http";
import type { IntakeEvent, IntakeStorePort, ReversalDeps, ReversalStorePort, VerifiedLine, VerifiedOrder, VerifiedReversal } from "../src/commerce-ingest";
import { hintDispatcher, reconcileOnce, type ChangedOrdersPage, type ReconcileDeps, type ReconcileLease, type ReconcilePosition } from "../src/commerce-reconcile";
import { personalizationKey, signQuote, type QuoteKeyRing, type QuoteSignedFields } from "../src/commerce-quote-core";

// M4 S9 receiver, hint dispatch and pull reconciler (ADR-0030 D8) against a SYNTHETIC Medusa and an in-memory intake store that
// models the S8 store's idempotency (unique event, unique nonce, one mirror per order). No id, key or amount is a product value.
// The real store's behaviour is proven against PostgreSQL in packages/db/tests (CI db-integration only).
const ROOT = join(import.meta.dirname, "../../..");
const QKEY = randomBytes(32), EKEY = randomBytes(32);
const quoteRing: QuoteKeyRing = { signingKeyId: "q-syn", keys: new Map([["q-syn", QKEY]]) };
const eventRing: EventKeyRing = { signingKeyId: "e-syn", keys: new Map([["e-syn", EKEY]]) };
const OWNER = randomUUID(), COMPOSITION = randomUUID(), VERSION = randomUUID(), SCENE = "a".repeat(64);
const NOW_MS = Date.parse("2026-12-06T13:00:00.000Z");
const config: ReceiverConfig = { keyRing: eventRing, skewSeconds: 300, maxBytes: 2048 };
const signal = () => new AbortController().signal;

function quote(): CommerceQuoteRecordV1 {
  const fields: QuoteSignedFields = {
    schemaVersion: "commerce-quote.v1", quoteId: randomUUID(), ownerUserId: OWNER, storefrontId: "vynvori", medusaSalesChannelId: "sc_syn",
    compositionId: COMPOSITION, compositionVersionId: VERSION, sceneSha256: SCENE, printProfileId: "synthetic-tee", printProfileVersion: "1",
    profileStatus: "sandbox_quote_only", medusaVariantId: "variant_syn", zones: ["front"], medusaRegionId: "reg_syn", currency: "usd",
    components: [{ kind: "print_option", policyLineId: "SYN-one", zoneId: null, amountMinor: 1111 }], unitPriceMinor: 1111, quantity: 1,
    pricePolicyVersion: "SYN-1", taxPolicyVersion: "SYN-tax-1", issuedAt: "2026-12-06T10:00:00.000Z", expiresAt: "2026-12-06T10:15:00.000Z", keyId: "q-syn",
  };
  return { ...fields, ...signQuote(fields, quoteRing), idempotencyKey: "idem-" + randomUUID() } as unknown as CommerceQuoteRecordV1;
}

type Order = { snapshot: MedusaOrderSnapshotV1; payment: MedusaPaymentStateV1; updatedAt: string; quote: CommerceQuoteRecordV1 };
function payment(id: string, captured: boolean): MedusaPaymentStateV1 {
  return {
    medusaOrderId: id, currency: "usd", orderTotalMinor: 3611, authorizedMinor: 3611, capturedMinor: captured ? 3611 : 0, refundedMinor: 0,
    captures: captured ? [{ medusaPaymentId: `pay_${id}`, medusaCaptureId: `capt_${id}`, amountMinor: 3611, createdAt: "2026-12-06T10:06:00.000Z" }] : [],
    refunds: [], orderCanceled: false, disputeStatus: "unknown", fetchedAt: "2026-12-06T12:59:00.000Z",
  };
}
function medusaOrder(id: string, updatedAt: string, captured = true): Order {
  const q = quote();
  return {
    updatedAt, quote: q, payment: payment(id, captured),
    snapshot: {
      medusaOrderId: id, medusaCustomerId: "cus_syn", medusaSalesChannelId: "sc_syn", medusaRegionId: "reg_syn", currency: "usd", totalMinor: 3611,
      shippingOptionIds: ["so_syn"], placedAt: "2026-12-06T10:05:00.000Z",
      lines: [{ medusaLineItemId: `line_${id}`, medusaVariantId: q.medusaVariantId, quantity: 1, unitPriceMinor: q.unitPriceMinor, isCustomPrice: true,
        metadata: { vynvori: "personalized-line.v1", quoteId: q.quoteId, personalizationKey: personalizationKey(q.quoteId), compositionVersionId: VERSION, sceneSha256: SCENE, storefrontId: "vynvori" } }],
    },
  };
}

/** A synthetic Medusa: orders by id, an availability switch, and a fetch counter (proof that ingest always fetched first). */
class FakeMedusa {
  orders = new Map<string, Order>(); up = true; fetches = 0;
  port(): MedusaCommercePort {
    const read = <T>(id: string, pick: (o: Order) => T): Promise<MedusaFetchOutcome<T>> => {
      this.fetches++;
      if (!this.up) return Promise.resolve({ kind: "unavailable", reason: "transport" });
      const order = this.orders.get(id);
      return Promise.resolve(order ? { kind: "found", value: pick(order) } : { kind: "not_found" });
    };
    return { fetchOrder: (id: string) => read(id, o => o.snapshot), fetchPaymentState: (id: string) => read(id, o => o.payment) } as unknown as MedusaCommercePort;
  }
  changed(after: ReconcilePosition | null, pageSize: number): MedusaFetchOutcome<ChangedOrdersPage> {
    if (!this.up) return { kind: "unavailable", reason: "transport" };
    const rows = [...this.orders.entries()].map(([orderId, o]) => ({ orderId, updatedAt: o.updatedAt }))
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.orderId.localeCompare(b.orderId))
      .filter(r => !after || r.updatedAt > after.updatedAt || (r.updatedAt === after.updatedAt && r.orderId > after.orderId));
    return { kind: "found", value: { orders: rows.slice(0, pageSize), hasMore: rows.length > pageSize } };
  }
}

type Inbox = { event: IntakeEvent; status: "ingested" | "quarantined" | "parked"; code: string | null; finding: boolean };
/** Models the S8 store: unique (producer, event id) and (producer, nonce), one order mirror; quarantine and park record the event. */
class MemoryStore {
  inbox = new Map<string, Inbox>(); nonces = new Set<string>(); mirrored = new Map<string, VerifiedOrder>(); jobs: VerifiedLine[] = [];
  reversals: VerifiedReversal[] = [];
  crashAfterCommit = false; cursor: { after: ReconcilePosition | null; token: string | null } = { after: null, token: null };
  constructor(private readonly medusa: FakeMedusa) {}
  private key = (event: IntakeEvent) => `${event.producer}|${event.eventId}`;
  /** null: a new event (or a parked one being looked at again); otherwise the store's answer for a repeat. */
  private repeat(event: IntakeEvent): { kind: string } | null {
    const prior = this.inbox.get(this.key(event));
    if (prior) {
      if (JSON.stringify(prior.event.envelope) !== JSON.stringify(event.envelope)) return { kind: "event_conflict" };
      return prior.status === "parked" ? null : { kind: "duplicate" };
    }
    return this.nonces.has(`${event.producer}|${event.nonce}`) ? { kind: "event_conflict" } : null;
  }
  private put(event: IntakeEvent, status: Inbox["status"], code: string | null, finding: boolean) {
    this.inbox.set(this.key(event), { event, status, code, finding }); this.nonces.add(`${event.producer}|${event.nonce}`);
  }
  port(): IntakeStorePort & ReversalStorePort {
    return {
      ownerForCustomer: async id => (id === "cus_syn" ? OWNER : null),
      quoteForOwner: async (id, owner) => [...this.medusa.orders.values()].map(o => o.quote).find(q => q.quoteId === id && q.ownerUserId === owner) ?? null,
      sceneOfVersion: async (c, v) => (c === COMPOSITION && v === VERSION ? SCENE : null),
      recordVerified: async (event, order, lines) => {
        const repeat = this.repeat(event);
        if (repeat) return repeat;
        if (this.mirrored.has(order.medusaOrderId)) { this.put(event, "ingested", null, false); return { kind: "already_ingested" }; }
        this.mirrored.set(order.medusaOrderId, order); this.jobs.push(...lines); this.put(event, "ingested", null, false);
        if (this.crashAfterCommit) { this.crashAfterCommit = false; throw new Error("process died after commit, before the answer"); }
        return { kind: "ingested" };
      },
      quarantine: async (event, input) => { const repeat = this.repeat(event); if (repeat) return repeat; this.put(event, "quarantined", input.code, true); return { kind: "quarantined" }; },
      park: async (event, input) => { const repeat = this.repeat(event); if (repeat) return repeat; this.put(event, "parked", input.code, input.withFinding); return { kind: "parked" }; },
      // S10: only what this file asserts (the full rules are packages/commerce/tests/commerce-reversal.test.ts and packages/db).
      recordReversal: async (event, reversal) => {
        const repeat = this.repeat(event); if (repeat) return repeat;
        if (!this.mirrored.has(reversal.medusaOrderId)) { this.put(event, "parked", "ORDER_NOT_INGESTED", true); return { kind: "not_ingested" }; }
        this.reversals.push(reversal); this.put(event, "ingested", null, false); return { kind: "recorded" };
      },
    };
  }
  reconcile() {
    return {
      claim: async (stream: string): Promise<ReconcileLease | null> => {
        if (this.cursor.token) return null;
        this.cursor.token = randomUUID(); return { stream, token: this.cursor.token, after: this.cursor.after };
      },
      advance: async (lease: ReconcileLease, to: ReconcilePosition) => { if (lease.token !== this.cursor.token) return false; this.cursor.after = to; return true; },
      release: async (lease: ReconcileLease) => { if (lease.token === this.cursor.token) this.cursor.token = null; },
      eventsToRecheck: async (limit: number, afterInboxId: string | null) => [...this.inbox.values()].map((e, i) => ({ ...e, inboxId: String(i + 1) }))
        .filter(e => e.status === "parked" && (e.code === "MEDUSA_UNAVAILABLE" || e.code === "NOT_CAPTURED") && Number(e.inboxId) > Number(afterInboxId ?? 0))
        .slice(0, limit).map(e => ({ inboxId: e.inboxId, event: e.event })),
    };
  }
}

function system() {
  const medusa = new FakeMedusa(), store = new MemoryStore(medusa);
  const ingest: ReversalDeps = { medusa: medusa.port(), store: store.port(), config: { storefrontId: "vynvori", medusaSalesChannelId: "sc_syn", sandboxDeployment: true, keyRing: quoteRing }, now: () => new Date(NOW_MS) };
  const handle = hintDispatcher(ingest);
  const receive = (request: Request, now = NOW_MS) => receiveCommerceEvent({ config, now: () => now, handle }, request);
  const deps: ReconcileDeps = { ingest, changedOrders: async after => medusa.changed(after, 2), store: store.reconcile() };
  const pass = () => reconcileOnce(deps, { stream: "main", leaseSeconds: 60, pageSize: 2, maxPages: 10, signal: signal() });
  return { medusa, store, receive, pass, deps };
}

function hint(over: Partial<CommerceHintV1> = {}): CommerceHintV1 {
  return { schemaVersion: "medusa-hint.v1", producer: "vynvori-medusa", eventId: randomUUID(), nonce: randomBytes(24).toString("base64url"),
    eventName: "order.placed", orderId: "order_a", captureId: null, occurredAt: "2026-12-06T12:59:59.000Z", ...over };
}
type SignOptions = { ring?: EventKeyRing; at?: number; type?: string; headers?: Record<string, string>; signature?: string | null; method?: string };
function signed(body: string, opts: SignOptions = {}) {
  const bytes = new TextEncoder().encode(body);
  const headers: Record<string, string> = { "content-type": opts.type ?? "application/json", ...opts.headers };
  const signature = opts.signature === undefined ? signEvent(bytes, opts.ring ?? eventRing, opts.at ?? NOW_MS) : opts.signature;
  if (signature !== null) headers["x-vynvori-event-signature"] = signature;
  return new Request("https://web.example.test/api/internal/commerce/events", { method: opts.method ?? "POST", headers, body: opts.method === "GET" ? null : bytes });
}
const otherRing = (): EventKeyRing => ({ signingKeyId: "e-syn", keys: new Map([["e-syn", randomBytes(32)]]) });

test("signature core: byte-identical copies, domain-separated, two-sided window, key ring rules", () => {
  assert.equal(readFileSync(join(ROOT, "packages/commerce/src/commerce-event-signature.ts"), "utf8"), readFileSync(join(ROOT, "apps/medusa/src/commerce/commerce-event-signature.ts"), "utf8"));
  assert.equal(EVENT_SIGNATURE_DOMAIN, "vynvori.commerce-event.v1\n");
  const body = new TextEncoder().encode(JSON.stringify(hint()));
  const header = signEvent(body, eventRing, NOW_MS);
  assert.match(header, /^e1\.e-syn\.\d+\.[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(verifyEventSignature(header, body, eventRing, NOW_MS, 300), { ok: true });
  const flipped = Uint8Array.from(body); flipped[5]! ^= 1;
  assert.deepEqual(verifyEventSignature(header, flipped, eventRing, NOW_MS, 300), { ok: false, reason: "mismatch" });
  assert.deepEqual(verifyEventSignature(header, body, eventRing, NOW_MS + 301_000, 300), { ok: false, reason: "stale" });
  assert.deepEqual(verifyEventSignature(header, body, eventRing, NOW_MS - 301_000, 300), { ok: false, reason: "stale" }, "future timestamps are refused too");
  assert.deepEqual(verifyEventSignature(header.replace("e-syn", "e-other"), body, eventRing, NOW_MS, 300), { ok: false, reason: "unknown_key" });
  for (const bad of [undefined, null, "", "e2.e-syn.1.x", header + ".x", "e1..1.abc"]) assert.equal(verifyEventSignature(bad, body, eventRing, NOW_MS, 300).ok, false);
  assert.throws(() => signEvent(body, { signingKeyId: "e", keys: new Map([["e", randomBytes(31)]]) }, NOW_MS), /key ring/);
  assert.throws(() => signEvent(body, { signingKeyId: "x", keys: new Map([["e", randomBytes(32)]]) }, NOW_MS), /key ring/);
  assert.throws(() => signEvent(body, { signingKeyId: "a", keys: new Map([["a", randomBytes(32)], ["b", randomBytes(32)], ["c", randomBytes(32)]]) }, NOW_MS), /key ring/);
  const rotated: EventKeyRing = { signingKeyId: "e-new", keys: new Map([["e-new", randomBytes(32)], ["e-syn", EKEY]]) };
  assert.deepEqual(verifyEventSignature(header, body, rotated, NOW_MS, 300), { ok: true }, "a rotated ring still verifies the old key");
});

test("receiver negative matrix: every refusal happens before any handling and carries no detail", async () => {
  let handled = 0;
  const receive = (request: Request) => receiveCommerceEvent({ config, now: () => NOW_MS, handle: async () => { handled++; } }, request);
  const good = JSON.stringify(hint());
  const cases: [string, Request, number][] = [
    ["wrong method", signed(good, { method: "GET" }), 405],
    ["wrong content type", signed(good, { type: "text/plain" }), 415],
    ["form content type", signed(good, { type: "application/x-www-form-urlencoded" }), 415],
    ["declared oversize", signed(good, { headers: { "content-length": "999999" } }), 413],
    ["actual oversize", signed(JSON.stringify({ ...hint(), pad: "x".repeat(4096) })), 413],
    ["browser cookie", signed(good, { headers: { cookie: "a=b" } }), 401],
    ["browser origin", signed(good, { headers: { origin: "https://evil.example" } }), 401],
    ["no signature", signed(good, { signature: null }), 401],
    ["wrong key", signed(good, { ring: otherRing() }), 401],
    ["unknown key id", signed(good, { ring: { signingKeyId: "e-x", keys: new Map([["e-x", EKEY]]) } }), 401],
    ["stale timestamp", signed(good, { at: NOW_MS - 600_000 }), 401],
    ["future timestamp", signed(good, { at: NOW_MS + 600_000 }), 401],
    ["malformed JSON, signed", signed("{not json"), 400],
    ["extra key, signed", signed(JSON.stringify({ ...hint(), amountMinor: 1 })), 400],
    ["unknown event, signed", signed(JSON.stringify({ ...hint(), eventName: "payment.refunded" })), 400],
    ["bad order id, signed", signed(JSON.stringify(hint({ orderId: "order_a;x" }))), 400],
    ["short nonce, signed", signed(JSON.stringify(hint({ nonce: "short" }))), 400],
    ["unknown producer, signed", signed(JSON.stringify(hint({ producer: "someone-else" as "vynvori-medusa" }))), 401],
  ];
  for (const [name, request, status] of cases) {
    const response = await receive(request);
    assert.equal(response.status, status, name);
    assert.doesNotMatch(await response.text(), /order_|mismatch|stale|key/i, `${name}: no detail`);
  }
  assert.equal(handled, 0, "nothing reached the handler");
  const header = signEvent(new TextEncoder().encode(good), eventRing, NOW_MS);
  assert.equal((await receive(signed(good + " ", { signature: header }))).status, 401, "the MAC covers the exact bytes");
  assert.equal((await receive(signed(good))).status, 202);
  assert.equal(handled, 1);
  assert.equal(parseHint(JSON.parse(good))?.eventName, "order.placed");
  // A configuration without limits is closed (503), never "accept anything".
  const open = await receiveCommerceEvent({ config: { ...config, maxBytes: 0 }, now: () => NOW_MS, handle: async () => { handled++; } }, signed(good));
  assert.equal(open.status, 503);
  assert.equal(handled, 1);
});

test("a forged or replayed event never reaches intake without an authoritative Medusa fetch, and creates nothing", async () => {
  const s = system();
  s.medusa.orders.set("order_a", medusaOrder("order_a", "2026-12-06T10:05:00.000Z"));
  assert.equal((await s.receive(signed(JSON.stringify(hint()), { ring: otherRing() }))).status, 401);
  assert.equal(s.medusa.fetches, 0); assert.equal(s.store.inbox.size, 0);
  // Signed, but naming an order Medusa does not have: fetched, quarantined with a finding, nothing mirrored.
  assert.equal((await s.receive(signed(JSON.stringify(hint({ orderId: "order_ghost" }))))).status, 202);
  assert.ok(s.medusa.fetches >= 1, "the hint was checked against Medusa");
  assert.equal(s.store.mirrored.size, 0);
  assert.deepEqual([...s.store.inbox.values()].map(e => [e.status, e.code, e.finding]), [["quarantined", "ORDER_NOT_FOUND", true]]);
  // A real hint ingests after its fetch; the same signed bytes replayed are a duplicate and create nothing more.
  const body = JSON.stringify(hint()), before = s.medusa.fetches;
  const first = signed(body), header = first.headers.get("x-vynvori-event-signature")!;
  assert.equal((await s.receive(first)).status, 202);
  assert.ok(s.medusa.fetches > before);
  assert.equal(s.store.mirrored.size, 1); assert.equal(s.store.jobs.length, 1);
  assert.equal((await s.receive(signed(body, { signature: header }))).status, 202);
  assert.equal(s.store.jobs.length, 1, "a replay creates no second job");
  // The same nonce under a new event id is a conflict, never a second intake.
  assert.equal((await s.receive(signed(JSON.stringify({ ...(JSON.parse(body) as CommerceHintV1), eventId: randomUUID() })))).status, 202);
  assert.equal(s.store.jobs.length, 1);
});

test("receiver crash after commit and before the answer converges on replay and on the next pull", async () => {
  const s = system();
  s.medusa.orders.set("order_a", medusaOrder("order_a", "2026-12-06T10:05:00.000Z"));
  s.store.crashAfterCommit = true;
  const body = JSON.stringify(hint({ eventName: "payment.capture.created", captureId: "capt_order_a" }));
  const first = signed(body), header = first.headers.get("x-vynvori-event-signature")!;
  assert.equal((await s.receive(first)).status, 503, "the sender sees a failure although the intake committed");
  assert.equal(s.store.mirrored.size, 1);
  assert.equal((await s.receive(signed(body, { signature: header }))).status, 202, "the replay is absorbed");
  const report = await s.pass();
  assert.equal(report.status, "completed");
  assert.deepEqual(report.outcomes, { already_ingested: 1 });
  assert.equal(s.store.jobs.length, 1, "exactly one job after crash, replay and pull");
});

test("Medusa unavailable then available converges through the reconciler, without a finding", async () => {
  const s = system();
  s.medusa.orders.set("order_a", medusaOrder("order_a", "2026-12-06T10:05:00.000Z"));
  s.medusa.up = false;
  assert.equal((await s.receive(signed(JSON.stringify(hint())))).status, 202);
  assert.deepEqual([...s.store.inbox.values()].map(e => [e.status, e.code, e.finding]), [["parked", "MEDUSA_UNAVAILABLE", false]]);
  const down = await s.pass();
  assert.equal(down.status, "medusa_unavailable");
  assert.equal(s.store.cursor.after, null, "the cursor never moves past what was not handled");
  assert.equal(s.store.cursor.token, null, "the lease is released");
  s.medusa.up = true;
  const up = await s.pass();
  assert.equal(up.status, "completed");
  assert.equal(up.rechecked, 1);
  assert.equal(s.store.mirrored.size, 1); assert.equal(s.store.jobs.length, 1);
  assert.deepEqual(s.store.cursor.after, { updatedAt: "2026-12-06T10:05:00.000Z", orderId: "order_a" });
});

test("a lost push is recovered by the pull; an uncaptured order is not recorded until it is captured", async () => {
  const s = system();
  for (const [id, at] of [["order_a", "2026-12-06T10:01:00.000Z"], ["order_b", "2026-12-06T10:02:00.000Z"], ["order_c", "2026-12-06T10:03:00.000Z"]] as const)
    s.medusa.orders.set(id, medusaOrder(id, at, id !== "order_c"));
  const report = await s.pass();
  assert.equal(report.status, "completed");
  assert.equal(report.ordersSeen, 3);
  assert.deepEqual(report.outcomes, { ingested: 2, not_captured: 1 });
  assert.deepEqual([...s.store.mirrored.keys()].sort(), ["order_a", "order_b"]);
  assert.ok([...s.store.inbox.values()].every(e => e.event.producer === "vynvori-reconciler"));
  // Medusa later captures order_c and the order row changes: the next pass picks it up from the cursor and re-sees nothing else.
  const c = s.medusa.orders.get("order_c")!;
  s.medusa.orders.set("order_c", { ...c, updatedAt: "2026-12-06T10:09:00.000Z", payment: payment("order_c", true) });
  assert.deepEqual((await s.pass()).outcomes, { ingested: 1 });
  assert.equal(s.store.jobs.length, 3);
  assert.deepEqual((await s.pass()).outcomes, {}, "a pass with nothing new changes nothing");
  assert.ok(await s.store.reconcile().claim("main"));
  assert.equal((await s.pass()).status, "busy", "a concurrent pass is refused while the lease is held");
});

test("parked events are re-checked page by page, so a never-captured order does not starve newer ones", async () => {
  const s = system();
  for (const id of ["order_a", "order_b", "order_c"]) s.medusa.orders.set(id, medusaOrder(id, "2026-12-06T10:05:00.000Z", false));
  for (const id of ["order_a", "order_b", "order_c"]) assert.equal((await s.receive(signed(JSON.stringify(hint({ orderId: id }))))).status, 202);
  assert.deepEqual([...s.store.inbox.values()].map(e => e.code), ["NOT_CAPTURED", "NOT_CAPTURED", "NOT_CAPTURED"]);
  s.medusa.orders.set("order_c", { ...s.medusa.orders.get("order_c")!, payment: payment("order_c", true) });
  const report = await s.pass(); // page size 2: the newest event is on the second page
  assert.equal(report.rechecked, 3);
  assert.ok(s.store.mirrored.has("order_c"), "the captured order behind two never-captured ones is ingested in the same pass");
});

test("an induced mismatch raises a finding and creates nothing, on push and on pull", async () => {
  const s = system();
  const order = medusaOrder("order_a", "2026-12-06T10:05:00.000Z");
  order.payment = { ...order.payment, capturedMinor: 9999, captures: [{ ...order.payment.captures[0]!, amountMinor: 9999 }] };
  s.medusa.orders.set("order_a", order);
  assert.equal((await s.receive(signed(JSON.stringify(hint())))).status, 202);
  assert.equal((await s.pass()).status, "completed");
  assert.equal(s.store.mirrored.size, 0); assert.equal(s.store.jobs.length, 0);
  const held = [...s.store.inbox.values()];
  assert.equal(held.length, 2, "the push and the pull each recorded their event");
  assert.ok(held.every(e => e.status === "quarantined" && e.finding && e.code === "CAPTURE_MISMATCH"), JSON.stringify(held.map(e => e.code)));
});

test("S10: refund and cancel hints re-fetch Medusa and go to the reversal store, never to capture intake", async () => {
  const s = system();
  s.medusa.orders.set("order_a", medusaOrder("order_a", "2026-12-06T10:05:00.000Z"));
  for (const eventName of ["payment.refund.created", "order.canceled"] as const)
    assert.equal((await s.receive(signed(JSON.stringify(hint({ eventName }))))).status, 202);
  assert.equal(s.medusa.fetches, 2, "each hint fetched the payment state first");
  assert.equal(s.store.mirrored.size, 0, "a reversal never creates a mirror or a job");
  assert.deepEqual([...s.store.inbox.values()].map(e => [e.status, e.code]), [["parked", "ORDER_NOT_INGESTED"], ["parked", "ORDER_NOT_INGESTED"]]);
});

test("reconcile options have no defaults, and a page that never passes the cursor stops the pass", async () => {
  const s = system();
  for (const bad of [{ pageSize: 0 }, { maxPages: 0 }, { leaseSeconds: 0 }, { pageSize: 1.5 }])
    await assert.rejects(reconcileOnce(s.deps, { stream: "main", leaseSeconds: 60, pageSize: 2, maxPages: 2, signal: signal(), ...bad }), /Invalid reconcile options/);
  s.medusa.orders.set("order_a", medusaOrder("order_a", "2026-12-06T10:00:00.000Z"));
  s.store.cursor.after = { updatedAt: "2026-12-06T10:00:00.000Z", orderId: "order_a" };
  const stuck: ReconcileDeps = { ...s.deps, changedOrders: async () => ({ kind: "found", value: { orders: [{ orderId: "order_a", updatedAt: "2026-12-06T10:00:00.000Z" }], hasMore: true } }) };
  const report = await reconcileOnce(stuck, { stream: "main", leaseSeconds: 60, pageSize: 2, maxPages: 5, signal: signal() });
  assert.equal(report.status, "stalled");
  assert.equal(report.ordersSeen, 1, "it stopped after one page, not five");
});
