import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CommerceQuoteRecordV1, MedusaCommercePort, MedusaFetchOutcome, MedusaOrderSnapshotV1, MedusaPaymentStateV1 } from "@vynvori/contracts/commerce-internal";
import { PaymentCapturedEventV1Schema } from "@vynvori/contracts/commerce-events";
import {
  ingestCapturedPayment, IngestInputError, pullCaptureEvent,
  type IngestCode, type IngestDeps, type IntakeEvent, type IntakeStorePort, type VerifiedLine, type VerifiedOrder,
} from "../src/commerce-ingest";
import { personalizationKey, signQuote, type QuoteKeyRing, type QuoteSignedFields } from "../src/commerce-quote-core";

// M4 S8 ingestCapturedPayment (ADR-0030 D9) behind a SYNTHETIC MedusaCommercePort and a synthetic intake store.
// No id, key, price or currency here is a product value.
const ROOT = join(import.meta.dirname, "../../..");
const KEY = randomBytes(32), OTHER_KEY = randomBytes(32);
const ring: QuoteKeyRing = { signingKeyId: "k-syn", keys: new Map([["k-syn", KEY]]) };
const foreignRing: QuoteKeyRing = { signingKeyId: "k-syn", keys: new Map([["k-syn", OTHER_KEY]]) };
const OWNER = randomUUID(), COMPOSITION = randomUUID(), VERSION = randomUUID(), SCENE = "a".repeat(64);
const NOW = new Date("2026-12-06T13:00:00.000Z");

function quote(over: Partial<QuoteSignedFields> = {}, signWith = ring): CommerceQuoteRecordV1 {
  const fields: QuoteSignedFields = {
    schemaVersion: "commerce-quote.v1", quoteId: randomUUID(), ownerUserId: OWNER, storefrontId: "vynvori", medusaSalesChannelId: "sc_syn",
    compositionId: COMPOSITION, compositionVersionId: VERSION, sceneSha256: SCENE, printProfileId: "synthetic-tee", printProfileVersion: "1",
    profileStatus: "sandbox_quote_only", medusaVariantId: "variant_syn", zones: ["front"], medusaRegionId: "reg_syn", currency: "usd",
    components: [{ kind: "print_option", policyLineId: "SYN-one", zoneId: null, amountMinor: 1111 }], unitPriceMinor: 1111, quantity: 1,
    pricePolicyVersion: "SYN-1", taxPolicyVersion: "SYN-tax-1",
    // Issued and expired well before NOW: an expired quote on a paid order still verifies (hash + HMAC at issue time).
    issuedAt: "2026-12-06T10:00:00.000Z", expiresAt: "2026-12-06T10:15:00.000Z", keyId: "k-syn", ...over,
  };
  return { ...fields, ...signQuote(fields, signWith), idempotencyKey: "idem-" + randomUUID() } as unknown as CommerceQuoteRecordV1;
}
type Line = MedusaOrderSnapshotV1["lines"][number];
const lineOf = (q: CommerceQuoteRecordV1, id: string, over: Partial<Line> = {}, meta: Record<string, unknown> = {}): Line => ({
  medusaLineItemId: id, medusaVariantId: q.medusaVariantId, quantity: 1, unitPriceMinor: q.unitPriceMinor, isCustomPrice: true,
  metadata: { vynvori: "personalized-line.v1", quoteId: q.quoteId, personalizationKey: personalizationKey(q.quoteId), compositionVersionId: q.compositionVersionId,
    sceneSha256: q.sceneSha256, storefrontId: q.storefrontId, ...meta },
  ...over,
});

type World = {
  quotes: CommerceQuoteRecordV1[]; order: MedusaOrderSnapshotV1; payment: MedusaPaymentStateV1;
  orderRead: () => Promise<MedusaFetchOutcome<MedusaOrderSnapshotV1>>; paymentRead: () => Promise<MedusaFetchOutcome<MedusaPaymentStateV1>>;
  owner: string | null; scene: string | null; sandbox: boolean; channel: string;
};
function world(): World {
  const q1 = quote(), q2 = quote({ zones: ["back", "front"] });
  const order: MedusaOrderSnapshotV1 = {
    medusaOrderId: "order_syn", medusaCustomerId: "cus_syn", medusaSalesChannelId: "sc_syn", medusaRegionId: "reg_syn", currency: "usd", totalMinor: 4722,
    shippingOptionIds: ["so_syn"], lines: [lineOf(q1, "line_1"), lineOf(q2, "line_2")], placedAt: "2026-12-06T10:05:00.000Z",
  };
  const payment: MedusaPaymentStateV1 = {
    medusaOrderId: "order_syn", currency: "usd", orderTotalMinor: 4722, authorizedMinor: 4722, capturedMinor: 4722, refundedMinor: 0,
    captures: [{ medusaPaymentId: "pay_syn", medusaCaptureId: "capt_syn", amountMinor: 4722, createdAt: "2026-12-06T10:06:00.000Z" }], refunds: [],
    orderCanceled: false, disputeStatus: "unknown", fetchedAt: "2026-12-06T12:59:00.000Z",
  };
  const w: World = {
    quotes: [q1, q2], order, payment, owner: OWNER, scene: SCENE, sandbox: true, channel: "sc_syn",
    orderRead: async () => ({ kind: "found", value: w.order }), paymentRead: async () => ({ kind: "found", value: w.payment }),
  };
  return w;
}

type Held = { kind: "quarantine" | "park"; code: IngestCode; withFinding?: boolean; detail: Record<string, unknown> };
type Call = { kind: "verified"; order: VerifiedOrder; lines: readonly VerifiedLine[] } | Held;
function harness(w: World) {
  const calls: Call[] = [];
  const store: IntakeStorePort = {
    ownerForCustomer: async customer => (customer === "cus_syn" ? w.owner : null),
    quoteForOwner: async (id, owner) => w.quotes.find(q => q.quoteId === id && q.ownerUserId === owner) ?? null,
    sceneOfVersion: async (composition, version) => (composition === COMPOSITION && version === VERSION ? w.scene : null),
    recordVerified: async (_event, order, lines) => { calls.push({ kind: "verified", order, lines }); return { kind: "ingested" }; },
    quarantine: async (_event, input) => { calls.push({ kind: "quarantine", code: input.code, detail: input.detail }); return { kind: "quarantined" }; },
    park: async (_event, input) => { calls.push({ kind: "park", code: input.code, withFinding: input.withFinding, detail: input.detail }); return { kind: "parked" }; },
  };
  const medusa = { fetchOrder: () => w.orderRead(), fetchPaymentState: () => w.paymentRead() } as unknown as MedusaCommercePort;
  const deps: IngestDeps = { medusa, store, config: { storefrontId: "vynvori", medusaSalesChannelId: w.channel, sandboxDeployment: w.sandbox, keyRing: ring }, now: () => NOW };
  const event: IntakeEvent = { producer: "medusa", eventId: "evt_syn", nonce: "nonce-evt-syn", eventType: "payment.captured", envelope: { id: "evt_syn" } };
  const run = (captureId: string | null = "capt_syn") => ingestCapturedPayment(deps, { medusaOrderId: "order_syn", medusaCaptureId: captureId, event, signal: new AbortController().signal });
  return { calls, run, deps, store };
}
async function expectHold(w: World, action: "quarantine" | "park", code: IngestCode, captureId: string | null = "capt_syn"): Promise<Held> {
  const h = harness(w);
  const result = await h.run(captureId);
  assert.deepEqual(result, { outcome: action === "quarantine" ? "quarantined" : "parked", code }, code);
  assert.equal(h.calls.length, 1, code);
  assert.equal(h.calls[0]!.kind, action, code);
  return h.calls[0] as Held;
}

test("a fully verified capture is handed to the store once, with server-side owner, brand and verified facts", async () => {
  const w = world(), h = harness(w);
  assert.deepEqual(await h.run(), { outcome: "ingested" });
  assert.equal(h.calls.length, 1);
  const call = h.calls[0] as Extract<Call, { kind: "verified" }>;
  assert.equal(call.order.ownerUserId, OWNER);
  assert.equal(call.order.storefrontId, "vynvori");
  assert.equal(call.order.capturedMinor, 4722);
  assert.equal(call.order.medusaCaptureId, "capt_syn");
  assert.equal(call.order.disputeStatus, "unknown", "an absent dispute source is unknown, never none");
  assert.equal(call.order.sandbox, true);
  assert.equal(call.order.verifiedAt, NOW.toISOString());
  assert.deepEqual(call.lines.map(l => [l.medusaLineItemId, l.quoteId]), [["line_1", w.quotes[0]!.quoteId], ["line_2", w.quotes[1]!.quoteId]]);
  // A null capture id (Medusa's payment.captured names only the payment) records the latest fetched capture.
  const w2 = world();
  w2.payment = { ...w2.payment, captures: [
    { medusaPaymentId: "pay_syn", medusaCaptureId: "capt_late", amountMinor: 2000, createdAt: "2026-12-06T10:09:00.000Z" },
    { medusaPaymentId: "pay_syn", medusaCaptureId: "capt_early", amountMinor: 2722, createdAt: "2026-12-06T10:06:00.000Z" }] };
  const h2 = harness(w2); await h2.run(null);
  assert.equal((h2.calls[0] as Extract<Call, { kind: "verified" }>).order.medusaCaptureId, "capt_late", "latest by time, not array order");
});

test("every verification failure quarantines and records nothing", async () => {
  const cases: [IngestCode, (w: World) => void, (string | null)?][] = [
    ["ORDER_NOT_FOUND", w => { w.orderRead = async () => ({ kind: "not_found" }); }],
    ["ORDER_NOT_FOUND", w => { w.paymentRead = async () => ({ kind: "not_found" }); }],
    ["ORDER_MISMATCH", w => { w.order = { ...w.order, medusaOrderId: "order_other" }; }],
    ["PAYMENT_MISMATCH", w => { w.payment = { ...w.payment, orderTotalMinor: 4000, authorizedMinor: 4000, capturedMinor: 4000, captures: [{ ...w.payment.captures[0]!, amountMinor: 4000 }] }; }],
    ["PAYMENT_MISMATCH", w => { w.payment = { ...w.payment, currency: "eur" }; }],
    ["ORDER_CANCELED", w => { w.payment = { ...w.payment, orderCanceled: true }; }],
    ["ORDER_REFUNDED", w => { w.payment = { ...w.payment, refundedMinor: 1, refunds: [{ medusaPaymentId: "pay_syn", medusaRefundId: "ref_syn", amountMinor: 1, createdAt: "2026-12-06T11:00:00.000Z" }] }; }],
    ["DISPUTE_OPEN", w => { w.payment = { ...w.payment, disputeStatus: "open" }; }],
    ["CAPTURE_NOT_FOUND", () => undefined, "capt_unknown"],
    ["CHANNEL_MISMATCH", w => { w.channel = "sc_other_brand"; }],
    ["NO_SHIPPING_METHOD", w => { w.order = { ...w.order, shippingOptionIds: [] }; }],
    ["OWNER_UNMAPPED", w => { w.owner = null; }],
    ["LINE_METADATA_INVALID", w => { w.order = { ...w.order, lines: [lineOf(w.quotes[0]!, "line_1", {}, { smuggled: "extra-key" })] }; }],
    ["LINE_QUANTITY", w => { w.order = { ...w.order, lines: [lineOf(w.quotes[0]!, "line_1", { quantity: 2 })] }; }],
    ["STOREFRONT_MISMATCH", w => { w.order = { ...w.order, lines: [lineOf(w.quotes[0]!, "line_1", {}, { storefrontId: "memeskins" })] }; }],
    ["QUOTE_REUSED", w => { w.order = { ...w.order, lines: [lineOf(w.quotes[0]!, "line_1"), lineOf(w.quotes[0]!, "line_2")] }; }],
    ["QUOTE_NOT_FOUND", w => { w.quotes = [w.quotes[1]!]; }],
    ["QUOTE_NOT_FOUND", w => { w.quotes = w.quotes.map((q, i) => (i === 0 ? { ...q, ownerUserId: randomUUID() } : q)); }], // another user's quote
    ["QUOTE_INVALID", w => { w.quotes = [quote({ quoteId: w.quotes[0]!.quoteId }, foreignRing), w.quotes[1]!]; }],
    ["QUOTE_INVALID", w => { w.quotes = w.quotes.map((q, i) => (i === 0 ? { ...q, pricePolicyVersion: "SYN-2" } : q)); }], // tampered after signing
    ["QUOTE_MISMATCH", w => { w.order = { ...w.order, lines: [lineOf(w.quotes[0]!, "line_1", { unitPriceMinor: 1 }), w.order.lines[1]!] }; }],
    ["QUOTE_MISMATCH", w => { w.order = { ...w.order, lines: [lineOf(w.quotes[0]!, "line_1", { medusaVariantId: "variant_other" }), w.order.lines[1]!] }; }],
    ["QUOTE_MISMATCH", w => { w.order = { ...w.order, lines: [lineOf(w.quotes[0]!, "line_1", {}, { sceneSha256: "b".repeat(64) }), w.order.lines[1]!] }; }],
    ["QUOTE_MISMATCH", w => { w.order = { ...w.order, lines: [lineOf(w.quotes[0]!, "line_1", {}, { personalizationKey: "c".repeat(64) }), w.order.lines[1]!] }; }],
    ["QUOTE_MISMATCH", w => { w.order = { ...w.order, medusaRegionId: "reg_other" }; }],
    ["SANDBOX_QUOTE_OUTSIDE_SANDBOX", w => { w.sandbox = false; }],
    ["VERSION_MISMATCH", w => { w.scene = "d".repeat(64); }],
    ["QUOTE_EXPIRED", w => { w.order = { ...w.order, placedAt: "2026-12-06T10:15:00.000Z" }; }], // completed at the expiry instant
    ["QUOTE_EXPIRED", w => { w.order = { ...w.order, placedAt: "2026-12-06T09:59:59.999Z" }; }], // placed before the quote existed
    ["ORDER_MISMATCH", w => { w.order = { ...w.order, totalMinor: 2000 }; w.payment = { ...w.payment, orderTotalMinor: 2000, authorizedMinor: 2000, capturedMinor: 2000, captures: [{ ...w.payment.captures[0]!, amountMinor: 2000 }] }; }],
  ];
  for (const [code, mutate, captureId] of cases) {
    const w = world(); mutate(w);
    await expectHold(w, "quarantine", code, captureId === undefined ? "capt_syn" : captureId);
  }
});

test("Medusa unavailable, throwing or answering garbage parks WITHOUT a finding and is never read as not paid", async () => {
  const cases: ((w: World) => void)[] = [
    w => { w.orderRead = async () => ({ kind: "unavailable", reason: "timeout" }); },
    w => { w.paymentRead = async () => ({ kind: "unavailable", reason: "transport" }); },
    w => { w.orderRead = async () => { throw new Error("socket hang up"); }; },
    w => { w.paymentRead = async () => { throw new Error("ECONNRESET"); }; },
    w => { w.orderRead = async () => ({ kind: "found", value: { medusaOrderId: "order_syn" } as unknown as MedusaOrderSnapshotV1 }); },
    w => { w.paymentRead = async () => ({ kind: "found", value: { ...w.payment, capturedMinor: 1 } }); }, // captures do not sum
  ];
  for (const [index, mutate] of cases.entries()) {
    const w = world(); mutate(w);
    const held = await expectHold(w, "park", "MEDUSA_UNAVAILABLE");
    // An outage waits for the reconciler; a response that does not parse is schema drift and gets a finding for a human.
    assert.equal(held.withFinding, index >= 4, String(index));
  }
});

test("an unknown or credit-package line parks the whole order WITH a finding and grants nothing", async () => {
  for (const metadata of [null, { kind: "credit_package", credits: 500 }, { vynvori: "credit-package.v1" }, {}]) {
    const w = world();
    w.order = { ...w.order, lines: [w.order.lines[0]!, { ...w.order.lines[1]!, metadata }] };
    const held = await expectHold(w, "park", "UNSUPPORTED_LINE");
    assert.equal(held.withFinding, true);
    assert.deepEqual(held.detail, { lines: 1, firstLine: "line_2" }, "coarse ids only");
  }
});

test("less than the total captured parks WITHOUT a finding (a placed hint before capture); no capture at all parks too", async () => {
  for (const captured of [4000, 0]) {
    const w = world();
    w.payment = { ...w.payment, capturedMinor: captured, captures: captured ? [{ ...w.payment.captures[0]!, amountMinor: captured }] : [] };
    const held = await expectHold(w, "park", "NOT_CAPTURED", null);
    assert.equal(held.withFinding, false);
  }
});

test("hold detail is coarse: ids, codes and amounts only", async () => {
  const w = world(); w.payment = { ...w.payment, capturedMinor: 4000, captures: [{ ...w.payment.captures[0]!, amountMinor: 4000 }] };
  const held = await expectHold(w, "park", "NOT_CAPTURED");
  for (const value of Object.values(held.detail)) assert.ok(value === null || typeof value === "number" || typeof value === "boolean" || /^[A-Za-z0-9._:@-]{0,160}$/.test(String(value)));
});

test("store outcomes pass through; a store failure propagates (nothing committed) and is not turned into a hold", async () => {
  for (const kind of ["already_ingested", "duplicate", "event_conflict"] as const) {
    const h = harness(world());
    h.store.recordVerified = async () => ({ kind });
    assert.deepEqual(await h.run(), { outcome: kind });
  }
  const h = harness(world());
  h.store.recordVerified = async () => { throw new Error("connection terminated"); };
  await assert.rejects(h.run(), /connection terminated/);
  assert.equal(h.calls.length, 0, "no quarantine or park after a failed transaction");
  const hd = harness(world()); hd.store.recordVerified = async () => ({ kind: "order_drift" });
  assert.deepEqual(await hd.run(), { outcome: "quarantined", code: "ORDER_DRIFT" });
  const hr = harness(world()); hr.store.recordVerified = async () => ({ kind: "quote_reused" });
  assert.deepEqual(await hr.run(), { outcome: "quarantined", code: "QUOTE_REUSED" });
  assert.equal(hr.calls.at(-1)!.kind, "quarantine", "a reused quote is quarantined in its own transaction");
  const w2 = world(); w2.payment = { ...w2.payment, orderCanceled: true };
  const h2 = harness(w2);
  h2.store.quarantine = async () => ({ kind: "duplicate" });
  assert.deepEqual(await h2.run(), { outcome: "duplicate" }, "a processed event is never re-quarantined");
});

test("input is validated before any read", async () => {
  const w = world(); let reads = 0;
  w.orderRead = async () => { reads++; return { kind: "not_found" }; };
  const h = harness(w);
  const event: IntakeEvent = { producer: "medusa", eventId: "e", nonce: "nonce-e-1234", eventType: "payment.captured", envelope: {} };
  for (const input of [
    { medusaOrderId: "order/../x", medusaCaptureId: null, event, signal: new AbortController().signal },
    { medusaOrderId: "order_syn", medusaCaptureId: "capt syn", event, signal: new AbortController().signal },
    { medusaOrderId: "order_syn", medusaCaptureId: null, event, signal: {} as AbortSignal },
    { medusaOrderId: "order_syn", medusaCaptureId: null, event: null as unknown as IntakeEvent, signal: new AbortController().signal },
  ]) await assert.rejects(ingestCapturedPayment(h.deps, input), IngestInputError);
  assert.equal(reads, 0);
});

test("pullCaptureEvent: one capture id gives one event id and nonce, a valid contract envelope, from the reconciler", () => {
  const input = { medusaOrderId: "order_syn", medusaPaymentId: "pay_syn", medusaCaptureId: "capt_syn", occurredAt: "2026-12-06T10:06:00.000Z" };
  const a = pullCaptureEvent(input), b = pullCaptureEvent(input);
  assert.deepEqual(a, b);
  assert.equal(a.eventId, "capture:capt_syn"); assert.equal(a.nonce, "capture:capt_syn"); assert.equal(a.producer, "vynvori-reconciler");
  assert.ok(PaymentCapturedEventV1Schema.safeParse(a.envelope).success);
  assert.ok(Object.isFrozen(a));
});

test("D13 static: no M4 S8 file imports or names the ledger; ingest has no config read, transport or retry loop", () => {
  const files = [
    "packages/commerce/src/commerce-ingest.ts", "packages/db/src/commerce-intake.ts", "packages/db/src/production-migrations.ts",
    "packages/db/commerce-migrations/0003_order_intake.sql", "packages/db/production-migrations/0001_production_jobs_intake.sql",
  ];
  for (const file of files) {
    const code = readFileSync(join(ROOT, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(\/\/|--).*$/gm, "");
    assert.doesNotMatch(code, /ledger|wallet|credit_?balance/i, file);
  }
  const ingest = readFileSync(join(ROOT, "packages/commerce/src/commerce-ingest.ts"), "utf8");
  assert.deepEqual([...ingest.matchAll(/from\s+"([^"]+)"/g)].map(m => m[1]).sort(),
    ["./commerce-quote-core", "@vynvori/contracts/commerce-events", "@vynvori/contracts/commerce-internal", "@vynvori/contracts/commerce-quote"]);
  const code = ingest.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(code, /process\.env|fetch\(|setTimeout|setInterval|while\s*\(/, "no config read, transport or retry loop here");
});
