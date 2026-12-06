import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Client } from "pg";
import type { CommerceQuoteRecordV1, MedusaCommercePort, MedusaFetchOutcome, MedusaOrderSnapshotV1, MedusaPaymentStateV1 } from "@vynvori/contracts/commerce-internal";
import { ingestCapturedPayment, pullCaptureEvent, type IngestConfig, type IntakeEvent, type IntakeStorePort, type ReversalDeps, type ReversalStorePort } from "../../commerce/src/commerce-ingest";
import { personalizationKey, signQuote, type QuoteKeyRing, type QuoteSignedFields } from "../../commerce/src/commerce-quote-core";
import { reconcileOnce, type ChangedOrdersPage, type ReconcileDeps, type ReconcilePosition, type ReconcileStorePort } from "../../commerce/src/commerce-reconcile";
import {
  advanceReconcileCursor, claimReconcileCursor, eventsToRecheck, getQuoteForOwner, ownerForMedusaCustomer, recordParked, recordQuarantine,
  recordReversal, recordVerifiedIntake, releaseReconcileCursor, sceneOfVersion, type CommercePool,
} from "../src/commerce-intake";
import { insertQuote } from "../src/commerce-store";
import { commercePool, commerceTarget, dropCommerce, freshIntake, seedFrozenVersion } from "./commerce-fixture";

// M4 S13 acceptance (ADR-0030; plan S13): the whole commerce intake path end to end, against disposable PostgreSQL. Real S3 to S10
// store code, the real S8 to S10 ingest and reconcile code, a SYNTHETIC Medusa (orders and payment state in memory), and real
// signed quotes stored through insertQuote. Matrices: tamper (price, variant, metadata, signed fields, expiry, channel, reuse,
// unmapped customer, capture, dispute, shipping), cross-user and cross-brand, one job set and one paid-verified event per capture
// under racing push and pull replays, reconcile after an induced loss (lost push, Medusa outage, not yet captured, receiver crash),
// and a refund found by the pull. Every id, key, amount and time is synthetic. Counts only from CI db-integration.
const PROJECT = "synthetic-medusa-project";
const KEY = randomBytes(32);
const ring: QuoteKeyRing = { signingKeyId: "q-acc", keys: new Map([["q-acc", KEY]]) };
const config = (storefrontId = "vynvori"): IngestConfig => ({ storefrontId, medusaSalesChannelId: "sc_acc", sandboxDeployment: true, keyRing: ring });
const ISSUED = "2026-12-06T10:00:00.000Z", EXPIRES = "2026-12-06T10:15:00.000Z", PLACED = "2026-12-06T10:05:00.000Z";
const signal = () => new AbortController().signal;
type Seed = Awaited<ReturnType<typeof seedFrozenVersion>> & { customer: string };
type MedusaOrder = { snapshot: MedusaOrderSnapshotV1; payment: MedusaPaymentStateV1; updatedAt: string };
type TamperCase = { make: () => Promise<CommerceQuoteRecordV1[]>; tamper?: (o: MedusaOrder) => void; code: string };

/** A synthetic Medusa: the authoritative order and payment state, an availability switch and a change feed for the pull. */
class FakeMedusa {
  orders = new Map<string, MedusaOrder>(); up = true;
  port(): MedusaCommercePort {
    const read = <T>(id: string, pick: (o: MedusaOrder) => T): Promise<MedusaFetchOutcome<T>> => {
      if (!this.up) return Promise.resolve({ kind: "unavailable", reason: "transport" });
      const order = this.orders.get(id);
      return Promise.resolve(order ? { kind: "found", value: structuredClone(pick(order)) } : { kind: "not_found" });
    };
    return { fetchOrder: (id: string) => read(id, o => o.snapshot), fetchPaymentState: (id: string) => read(id, o => o.payment) } as unknown as MedusaCommercePort;
  }
  changed(after: ReconcilePosition | null): MedusaFetchOutcome<ChangedOrdersPage> {
    if (!this.up) return { kind: "unavailable", reason: "transport" };
    const rows = [...this.orders.entries()].map(([orderId, o]) => ({ orderId, updatedAt: o.updatedAt }))
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.orderId.localeCompare(b.orderId))
      .filter(r => !after || r.updatedAt > after.updatedAt || (r.updatedAt === after.updatedAt && r.orderId > after.orderId));
    return { kind: "found", value: { orders: rows.slice(0, 50), hasMore: rows.length > 50 } };
  }
}

/** The production wiring of apps/web/src/server/commerce-events-runtime.ts (intakeStore, reconcileStore), over the test pool. */
function stores(pool: CommercePool): { intake: IntakeStorePort & ReversalStorePort; reconcile: ReconcileStorePort } {
  const db = async <T>(work: (conn: Awaited<ReturnType<CommercePool["connect"]>>) => Promise<T>) => {
    const conn = await pool.connect();
    try { return await work(conn); } finally { conn.release(); }
  };
  return {
    intake: {
      ownerForCustomer: id => db(conn => ownerForMedusaCustomer(conn, PROJECT, id)),
      quoteForOwner: (id, owner) => db(conn => getQuoteForOwner(conn, id, owner)),
      sceneOfVersion: (c, v) => db(conn => sceneOfVersion(conn, c, v)),
      recordVerified: (event, order, lines) => recordVerifiedIntake(pool, event, order, lines),
      quarantine: (event, input) => recordQuarantine(pool, event, input),
      park: (event, input) => recordParked(pool, event, input),
      recordReversal: (event, reversal) => recordReversal(pool, event, reversal),
    },
    reconcile: {
      claim: (stream, seconds) => claimReconcileCursor(pool, stream, seconds),
      advance: (lease, to) => advanceReconcileCursor(pool, lease, to),
      release: lease => releaseReconcileCursor(pool, lease),
      eventsToRecheck: (limit, after) => eventsToRecheck(pool, limit, after),
    },
  };
}

test("commerce acceptance against disposable PostgreSQL", { skip: commerceTarget.skip }, async t => {
  assert.ok(commerceTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M4_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const client: Client = await freshIntake("acceptance");
  const { pool } = await commercePool("acceptance", "standard");
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  const n = async (sql: string, values: unknown[] = []) => (await q(`SELECT count(*)::int AS n FROM ${sql}`, values)).rows[0].n as number;
  const medusa = new FakeMedusa();
  const { intake, reconcile } = stores(pool);
  const deps = (storefrontId = "vynvori"): ReversalDeps => ({ medusa: medusa.port(), store: intake, config: config(storefrontId), now: () => new Date("2026-12-06T12:00:00.000Z") });

  let customers = 0;
  /** A verified user (issuer + subject), mapped `ready` to one synthetic Medusa customer, with one frozen version on a brand. */
  const user = async (storefront = "vynvori"): Promise<Seed> => {
    const seed = await seedFrozenVersion(client, storefront), customer = `cus_acc_${++customers}`;
    await q(`INSERT INTO vynvori_identity.commerce_mappings(user_id,project_id,entity_id,operation_id,request_cipher,state,auth_identity_id,customer_id)
      VALUES($1,$2,$3,$4,'synthetic','ready',$5,$6)`, [seed.owner, PROJECT, `vynvori:v1:${createHash("sha256").update(seed.owner).digest("hex")}`, randomUUID(), `authid_acc_${customers}`, customer]);
    return { ...seed, customer };
  };
  /** A signed quote for the seed's frozen version, stored through the S3 store as the S7 route stores it. */
  const quoteFor = async (seed: Seed, over: Partial<QuoteSignedFields> = {}): Promise<CommerceQuoteRecordV1> => {
    const fields: QuoteSignedFields = {
      schemaVersion: "commerce-quote.v1", quoteId: randomUUID(), ownerUserId: seed.owner, storefrontId: seed.storefront, medusaSalesChannelId: "sc_acc",
      compositionId: seed.composition, compositionVersionId: seed.version, sceneSha256: seed.scene, printProfileId: seed.profileId, printProfileVersion: seed.profileVersion,
      profileStatus: "sandbox_quote_only", medusaVariantId: "variant_acc", zones: ["front"], medusaRegionId: "reg_acc", currency: "usd",
      components: [{ kind: "print_option", policyLineId: "SYN-acc", zoneId: null, amountMinor: 1000 }], unitPriceMinor: 1000, quantity: 1,
      pricePolicyVersion: "SYN-acc-1", taxPolicyVersion: "SYN-acc-tax-1", issuedAt: ISSUED, expiresAt: EXPIRES, keyId: "q-acc", ...over,
    };
    const record = { ...fields, ...signQuote(fields, ring), idempotencyKey: `idem-${fields.quoteId}` } as unknown as CommerceQuoteRecordV1;
    return (await insertQuote(client, record, createHash("sha256").update(fields.quoteId).digest("hex"))).quote;
  };
  /** A captured Medusa order for the given quotes, with optional tampering of what Medusa says (never of what was signed). */
  const order = (seed: Seed, id: string, quotes: CommerceQuoteRecordV1[], tamper: (o: MedusaOrder) => void = () => undefined, updatedAt = "2026-12-06T10:06:00.000Z") => {
    const total = quotes.reduce((sum, quote) => sum + quote.unitPriceMinor, 0) + 500;
    const value: MedusaOrder = {
      updatedAt,
      snapshot: {
        medusaOrderId: id, medusaCustomerId: seed.customer, medusaSalesChannelId: "sc_acc", medusaRegionId: "reg_acc", currency: "usd", totalMinor: total,
        shippingOptionIds: ["so_acc"], placedAt: PLACED,
        lines: quotes.map((quote, i) => ({ medusaLineItemId: `line_${id}_${i}`, medusaVariantId: quote.medusaVariantId, quantity: 1, unitPriceMinor: quote.unitPriceMinor, isCustomPrice: true,
          metadata: { vynvori: "personalized-line.v1", quoteId: quote.quoteId, personalizationKey: personalizationKey(quote.quoteId), compositionVersionId: quote.compositionVersionId, sceneSha256: quote.sceneSha256, storefrontId: quote.storefrontId } })),
      } as MedusaOrderSnapshotV1,
      payment: {
        medusaOrderId: id, currency: "usd", orderTotalMinor: total, authorizedMinor: total, capturedMinor: total, refundedMinor: 0,
        captures: [{ medusaPaymentId: `pay_${id}`, medusaCaptureId: `capt_${id}`, amountMinor: total, createdAt: "2026-12-06T10:06:00.000Z" }],
        refunds: [], orderCanceled: false, disputeStatus: "none", fetchedAt: "2026-12-06T11:00:00.000Z",
      } as MedusaPaymentStateV1,
    };
    tamper(value);
    medusa.orders.set(id, value);
    return value;
  };
  /** A signed-and-verified Medusa hint exactly as the S9 receiver records it (receiveCommerceEvent builds this event from the hint). */
  const push = (id: string, eventId = `evt_${id}`): IntakeEvent => {
    const hint = { schemaVersion: "medusa-hint.v1", producer: "vynvori-medusa", eventId, nonce: `nonce-${eventId}-0000000000`, eventName: "payment.captured", orderId: id, captureId: null, occurredAt: "2026-12-06T10:06:00.000Z" };
    return { producer: "vynvori-medusa", eventId, nonce: hint.nonce, eventType: "medusa.payment.captured", envelope: hint };
  };
  const ingest = (id: string, event = push(id), storefrontId = "vynvori") => ingestCapturedPayment(deps(storefrontId), { medusaOrderId: id, medusaCaptureId: null, event, signal: signal() });
  const jobs = (id: string) => n("vynvori_production.production_jobs WHERE medusa_order_id=$1", [id]);
  const paidEvents = (id: string) => n("vynvori_commerce.integration_outbox WHERE aggregate_id=$1 AND topic='commerce.order_paid_verified.v1'", [id]);
  const nothingCreated = async (id: string) => {
    assert.equal(await jobs(id), 0, `${id}: no job`);
    assert.equal(await paidEvents(id), 0, `${id}: no paid-verified event`);
    assert.equal(await n("vynvori_commerce.commerce_orders WHERE medusa_order_id=$1", [id]), 0, `${id}: no mirror`);
  };
  const reconcileDeps = (): ReconcileDeps => ({ ingest: deps(), changedOrders: async after => medusa.changed(after), store: reconcile });
  const pass = () => reconcileOnce(reconcileDeps(), { stream: "acceptance", leaseSeconds: 60, pageSize: 25, maxPages: 20, signal: signal() });

  try {
    const alice = await user(), bob = await user(), mallory = await user("memeskins");

    await t.test("happy path under replay: 20 racing push and pull deliveries give one mirror, one job per line, one paid-verified event", async () => {
      const quotes = [await quoteFor(alice), await quoteFor(alice)];
      order(alice, "order_accok", quotes);
      const pull = pullCaptureEvent({ medusaOrderId: "order_accok", medusaPaymentId: "pay_order_accok", medusaCaptureId: "capt_order_accok", occurredAt: "2026-12-06T10:06:00.000Z" });
      const results = await Promise.all(Array.from({ length: 20 }, (_, i) => ingest("order_accok", i % 3 === 0 ? pull : push("order_accok", `evt_ok_${i % 4}`))));
      assert.equal(results.filter(r => r.outcome === "ingested").length, 1, JSON.stringify(results));
      assert.ok(results.every(r => ["ingested", "already_ingested", "duplicate"].includes(r.outcome)), JSON.stringify(results));
      assert.equal(await jobs("order_accok"), 2);
      assert.equal(await paidEvents("order_accok"), 1);
      assert.equal(await n("vynvori_commerce.commerce_orders WHERE medusa_order_id='order_accok' AND owner_user_id=$1", [alice.owner]), 1);
      assert.equal(await n("vynvori_production.production_jobs WHERE medusa_order_id='order_accok' AND state='pending_asset_verification'"), 2, "paid is not permission to print: jobs wait");
      assert.equal(await n("vynvori_commerce.digital_entitlements WHERE medusa_order_id='order_accok'"), 0, "garment lines create no entitlement (S12 parked)");
    });

    await t.test("tamper matrix: each tampered order is quarantined with its code, raises one finding and creates nothing", async () => {
      const lower = (o: MedusaOrder) => { o.snapshot.lines[0]!.unitPriceMinor -= 100; o.snapshot.totalMinor -= 100; o.payment.orderTotalMinor -= 100; o.payment.authorizedMinor -= 100; o.payment.capturedMinor -= 100; o.payment.captures[0]!.amountMinor -= 100; };
      const meta = (o: MedusaOrder) => o.snapshot.lines[0]!.metadata as Record<string, unknown>;
      const one = async () => [await quoteFor(alice)];
      const cases: [string, TamperCase][] = [
        ["price", { make: one, tamper: lower, code: "QUOTE_MISMATCH" }],
        ["variant", { make: one, tamper: o => { o.snapshot.lines[0]!.medusaVariantId = "variant_other"; }, code: "QUOTE_MISMATCH" }],
        ["version in line metadata", { make: one, tamper: o => { meta(o).compositionVersionId = randomUUID(); }, code: "QUOTE_MISMATCH" }],
        ["scene hash in line metadata", { make: one, tamper: o => { meta(o).sceneSha256 = "c".repeat(64); }, code: "QUOTE_MISMATCH" }],
        ["placed after the quote expired", { make: one, tamper: o => { o.snapshot.placedAt = EXPIRES; }, code: "QUOTE_EXPIRED" }],
        ["sales channel", { make: one, tamper: o => { o.snapshot.medusaSalesChannelId = "sc_other"; }, code: "CHANNEL_MISMATCH" }],
        ["one quote on two lines", { make: async () => { const quote = await quoteFor(alice); return [quote, quote]; }, code: "QUOTE_REUSED" }],
        ["customer with no ready mapping", { make: one, tamper: o => { o.snapshot.medusaCustomerId = "cus_acc_unmapped"; }, code: "OWNER_UNMAPPED" }],
        ["more captured than the total", { make: one, tamper: o => { o.payment.authorizedMinor += 1; o.payment.capturedMinor += 1; o.payment.captures[0]!.amountMinor += 1; }, code: "CAPTURE_MISMATCH" }],
        ["open dispute", { make: one, tamper: o => { o.payment.disputeStatus = "open"; }, code: "DISPUTE_OPEN" }],
        ["no shipping method", { make: one, tamper: o => { o.snapshot.shippingOptionIds = []; }, code: "NO_SHIPPING_METHOD" }],
        ["quote signed under a key the deploy does not hold", { make: async () => {
          const fields = { ...(await quoteFor(alice)) } as unknown as QuoteSignedFields & Record<string, unknown>;
          const foreign: QuoteKeyRing = { signingKeyId: "q-foreign", keys: new Map([["q-foreign", randomBytes(32)]]) };
          const signed: QuoteSignedFields = { ...fields, quoteId: randomUUID(), keyId: "q-foreign" };
          const record = { ...signed, ...signQuote(signed, foreign), idempotencyKey: `idem-${signed.quoteId}` } as unknown as CommerceQuoteRecordV1;
          return [(await insertQuote(client, record, createHash("sha256").update(signed.quoteId).digest("hex"))).quote];
        }, code: "QUOTE_INVALID" }],
      ];
      let i = 0;
      for (const [name, c] of cases) {
        const id = `order_acct${i++}`;
        order(alice, id, await c.make(), c.tamper);
        assert.deepEqual(await ingest(id), { outcome: "quarantined", code: c.code }, name);
        await nothingCreated(id);
        assert.equal(await n("vynvori_commerce.reconciliation_findings WHERE medusa_order_id=$1 AND state='open'", [id]), 1, `${name}: one open finding for a human`);
      }
    });

    await t.test("cross-user: Bob's order carrying Alice's quote is QUOTE_NOT_FOUND; Alice's quote then pays for one order only", async () => {
      const aliceQuote = await quoteFor(alice);
      order(bob, "order_accxuser", [aliceQuote]);
      assert.deepEqual(await ingest("order_accxuser"), { outcome: "quarantined", code: "QUOTE_NOT_FOUND" });
      await nothingCreated("order_accxuser");
      order(alice, "order_accxuserok", [aliceQuote]);
      assert.deepEqual(await ingest("order_accxuserok"), { outcome: "ingested" });
      order(alice, "order_accxuseragain", [aliceQuote]);
      assert.deepEqual(await ingest("order_accxuseragain"), { outcome: "quarantined", code: "QUOTE_REUSED" });
      await nothingCreated("order_accxuseragain");
    });

    await t.test("cross-brand: a memeskins quote on the vynvori deploy, and a vynvori quote on the memeskins deploy, are refused", async () => {
      order(mallory, "order_accxbrand", [await quoteFor(mallory)]);
      assert.deepEqual(await ingest("order_accxbrand"), { outcome: "quarantined", code: "STOREFRONT_MISMATCH" });
      await nothingCreated("order_accxbrand");
      order(alice, "order_accxbrand2", [await quoteFor(alice)]);
      assert.deepEqual(await ingest("order_accxbrand2", push("order_accxbrand2"), "memeskins"), { outcome: "quarantined", code: "STOREFRONT_MISMATCH" });
      await nothingCreated("order_accxbrand2");
      order(mallory, "order_accxbrandok", [await quoteFor(mallory)]);
      assert.deepEqual(await ingest("order_accxbrandok", push("order_accxbrandok"), "memeskins"), { outcome: "ingested" }, "the brand's own deploy takes its own quote");
      assert.equal(await n("vynvori_commerce.commerce_orders WHERE medusa_order_id='order_accxbrandok' AND storefront_id='memeskins'"), 1);
    });

    await t.test("reconcile after induced loss: a lost push, a Medusa outage and a late capture each end ingested exactly once", async () => {
      order(alice, "order_acclost", [await quoteFor(alice)], () => undefined, "2026-12-06T11:00:00.000Z");
      order(alice, "order_accoutage", [await quoteFor(alice)], () => undefined, "2026-12-06T11:00:01.000Z");
      medusa.up = false;
      try {
        assert.deepEqual(await ingest("order_accoutage"), { outcome: "parked", code: "MEDUSA_UNAVAILABLE" });
        assert.notEqual((await pass()).status, "completed", "an outage never completes a pass");
      } finally { medusa.up = true; }
      const late = order(alice, "order_acclate", [await quoteFor(alice)], o => { o.payment.capturedMinor = 0; o.payment.captures = []; }, "2026-12-06T11:00:02.000Z");
      assert.deepEqual(await ingest("order_acclate"), { outcome: "parked", code: "NOT_CAPTURED" });
      const first = await pass();
      assert.equal(first.status, "completed", JSON.stringify(first));
      for (const id of ["order_acclost", "order_accoutage"]) { assert.equal(await jobs(id), 1, id); assert.equal(await paidEvents(id), 1, id); }
      assert.equal(await jobs("order_acclate"), 0, "not captured yet: nothing");
      late.payment.capturedMinor = late.payment.orderTotalMinor;
      late.payment.captures = [{ medusaPaymentId: "pay_order_acclate", medusaCaptureId: "capt_order_acclate", amountMinor: late.payment.orderTotalMinor, createdAt: "2026-12-06T11:30:00.000Z" }];
      late.updatedAt = "2026-12-06T11:30:00.000Z";
      assert.equal((await pass()).status, "completed");
      assert.equal(await jobs("order_acclate"), 1);
      assert.equal((await pass()).status, "completed");
      for (const id of ["order_accok", "order_acclost", "order_accoutage", "order_acclate"]) assert.equal(await paidEvents(id), 1, `${id}: replays never add a second paid-verified event`);
    });

    await t.test("receiver crash after commit: the same event delivered again is a duplicate and creates nothing more", async () => {
      order(alice, "order_acccrash", [await quoteFor(alice)]);
      assert.deepEqual(await ingest("order_acccrash"), { outcome: "ingested" });
      assert.deepEqual(await ingest("order_acccrash"), { outcome: "duplicate" });
      assert.equal(await jobs("order_acccrash"), 1);
      assert.equal(await paidEvents("order_acccrash"), 1);
    });

    await t.test("full refund found by the pull: the job is cancelled before release and one refund event is written", async () => {
      const refunded = medusa.orders.get("order_acclost")!;
      refunded.payment.refundedMinor = refunded.payment.capturedMinor;
      refunded.payment.refunds = [{ medusaPaymentId: "pay_order_acclost", medusaRefundId: "ref_order_acclost", amountMinor: refunded.payment.capturedMinor, createdAt: "2026-12-06T12:30:00.000Z" }];
      refunded.updatedAt = "2026-12-06T12:30:00.000Z";
      const report = await pass();
      assert.equal(report.status, "completed", JSON.stringify(report));
      assert.equal(Object.keys(report.outcomes).filter(key => key === "unreadable").length, 0, "every recorded event is readable on recheck");
      assert.equal(await n("vynvori_production.production_jobs WHERE medusa_order_id='order_acclost' AND state='cancelled_before_release' AND state_reason='FULL_REFUND'"), 1);
      assert.equal(await n("vynvori_commerce.integration_outbox WHERE aggregate_id='order_acclost' AND topic='commerce.payment_refunded.v1'"), 1);
      assert.equal(await paidEvents("order_acclost"), 1, "the paid-verified event is history; it is never deleted");
    });
  } finally {
    await pool.end().catch(() => undefined);
    await client.end().catch(() => undefined);
    await dropCommerce("acceptance").catch(() => undefined);
  }
});
