import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { OrderCanceledEventV1Schema, PaymentRefundedEventV1Schema } from "@vynvori/contracts/commerce-events";
import {
  ORDER_CANCELED_TOPIC, PAYMENT_REFUNDED_TOPIC, eventsToRecheck, recordReversal, recordVerifiedIntake,
  type CommercePool, type IntakeEvent, type VerifiedLine, type VerifiedOrder, type VerifiedReversal,
} from "../src/commerce-intake";
import { CommerceStoreError } from "../src/commerce-store";
import { commercePool, commerceTarget, dropCommerce, freshIntake, seedFrozenVersion } from "./commerce-fixture";

// M4 S10 (ADR-0030 D10): refund, cancel and out-of-order against disposable PostgreSQL. All values are synthetic test data.
const code = (c: string) => (e: unknown) => e instanceof CommerceStoreError && e.code === c;
const NOW = "2026-12-06T15:00:00.000Z";
const eventFor = (id: string, orderId = "order_x"): IntakeEvent => ({ producer: "vynvori-reconciler", eventId: id, nonce: id, eventType: "commerce.payment_refunded.v1", envelope: { id, aggregateId: orderId } });
type Seed = Awaited<ReturnType<typeof seedFrozenVersion>>;
const orderFor = (seed: Seed, orderId: string): VerifiedOrder => ({
  medusaOrderId: orderId, ownerUserId: seed.owner, medusaCustomerId: "cus_synthetic", storefrontId: seed.storefront, medusaSalesChannelId: "sc_synthetic",
  medusaRegionId: "reg_synthetic", shippingOptionIds: ["so_synthetic"], currency: "usd", totalMinor: 1000, capturedMinor: 1000,
  medusaCaptureId: `capt_${orderId}`, disputeStatus: "none", sandbox: true, placedAt: NOW, verifiedAt: NOW,
});
const lineFor = (seed: Seed, lineId: string): VerifiedLine => ({
  medusaLineItemId: lineId, quoteId: randomUUID(), compositionId: seed.composition, compositionVersionId: seed.version, sceneSha256: seed.scene,
  printProfileId: seed.profileId, printProfileVersion: seed.profileVersion,
});
const reversal = (orderId: string, refunds: number[], over: Partial<VerifiedReversal> = {}): VerifiedReversal => ({
  medusaOrderId: orderId, orderCanceled: false, capturedMinor: 1000, refundedMinor: refunds.reduce((a, b) => a + b, 0),
  refunds: refunds.map((amountMinor, i) => ({ medusaRefundId: `ref_${orderId}_${i}`, amountMinor })), verifiedAt: NOW, ...over,
});

test("reversal arguments are validated before any connection", async () => {
  let connected = 0;
  const pool: CommercePool = { connect: async () => { connected++; throw new Error("must not connect"); } };
  const bad: [string, VerifiedReversal][] = [
    ["refunds that do not sum", { ...reversal("order_v", [300]), refundedMinor: 400 }],
    ["refunded above captured", reversal("order_v", [600, 600])],
    ["one refund id twice", { ...reversal("order_v", [300, 300]), refunds: [{ medusaRefundId: "ref_x", amountMinor: 300 }, { medusaRefundId: "ref_x", amountMinor: 300 }] }],
    ["fractional amount", reversal("order_v", [300.5])],
    ["bad order id", reversal("order v", [300])],
    ["non-canonical time", { ...reversal("order_v", [300]), verifiedAt: "2026-12-06T15:00:00Z" }],
    ["cancel flag not boolean", { ...reversal("order_v", []), orderCanceled: "yes" as unknown as boolean }],
  ];
  for (const [name, value] of bad) await assert.rejects(recordReversal(pool, eventFor("e1"), value), code("INVALID_ARGUMENT"), name);
  assert.equal(connected, 0);
});

test("refund, cancel and out-of-order against disposable PostgreSQL", { skip: commerceTarget.skip }, async t => {
  assert.ok(commerceTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M4_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const client = await freshIntake("reversal");
  const { pool } = await commercePool("reversal", "standard");
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  const count = async (table: string, where: string, values: unknown[] = []) => (await q(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`, values)).rows[0].n as number;
  const jobStates = async (orderId: string) => (await q("SELECT state, state_reason FROM vynvori_production.production_jobs WHERE medusa_order_id=$1 ORDER BY medusa_line_item_id", [orderId])).rows;
  const inbox = async (eventId: string) => (await q("SELECT status, status_reason FROM vynvori_commerce.integration_inbox WHERE event_id=$1", [eventId])).rows[0];
  const outbox = async (orderId: string, topic: string) => (await q("SELECT idempotency_key, payload FROM vynvori_commerce.integration_outbox WHERE aggregate_id=$1 AND topic=$2 ORDER BY idempotency_key", [orderId, topic])).rows;
  const history = async (orderId: string) => (await q("SELECT kind, medusa_ref_id, amount_minor::int AS amount FROM vynvori_commerce.commerce_order_events WHERE medusa_order_id=$1 ORDER BY id", [orderId])).rows;
  const ingest = async (seed: Seed, orderId: string, lines = 2) => {
    const result = await recordVerifiedIntake(pool, { ...eventFor(`capture:capt_${orderId}`), eventType: "commerce.payment_captured.v1" }, orderFor(seed, orderId),
      Array.from({ length: lines }, (_, i) => lineFor(seed, `line_${orderId}_${i}`)));
    assert.equal(result.kind, "ingested");
  };
  const entitle = (seed: Seed, orderId: string) => q(
    `INSERT INTO vynvori_commerce.digital_entitlements(id,owner_user_id,storefront_id,medusa_order_id,medusa_order_line_id,export_kind,source_version_id,source_version_sha256,export_profile_version,verified_capture_id,rights_policy_version,terms_version,status)
     VALUES(gen_random_uuid(),$1,$2,$3,$4,'artwork_export',$5,$6,'synthetic-export-v1',$7,'synthetic-rights-v1','synthetic-terms-v1','paid_pending_artifact')`,
    [seed.owner, seed.storefront, orderId, `line_${orderId}_0`, seed.version, seed.scene, `capt_${orderId}`]);
  const entitlementStatus = async (orderId: string) => (await q("SELECT status FROM vynvori_commerce.digital_entitlements WHERE medusa_order_id=$1", [orderId])).rows.map(r => r.status);
  try {
    const seed = await seedFrozenVersion(client);

    await t.test("partial refund: recorded with one finding and one outbox row; the jobs stay pending (held); a replay creates nothing", async () => {
      await ingest(seed, "order_part"); await entitle(seed, "order_part");
      const result = await recordReversal(pool, eventFor("evt_part_1"), reversal("order_part", [300]));
      assert.deepEqual(result.kind === "partial_refund" ? result.refundsRecorded : result.kind, 1);
      assert.deepEqual(await history("order_part"), [{ kind: "payment_captured", medusa_ref_id: "capt_order_part", amount: 1000 }, { kind: "payment_refunded", medusa_ref_id: "ref_order_part_0", amount: 300 }]);
      assert.deepEqual(await jobStates("order_part"), [{ state: "pending_asset_verification", state_reason: null }, { state: "pending_asset_verification", state_reason: null }]);
      assert.deepEqual(await entitlementStatus("order_part"), ["paid_pending_artifact"]);
      assert.equal(await count("vynvori_commerce.reconciliation_findings", "medusa_order_id='order_part' AND code='PARTIAL_REFUND' AND state='open'"), 1);
      const sent = await outbox("order_part", PAYMENT_REFUNDED_TOPIC);
      assert.deepEqual(sent.map(r => r.idempotency_key), ["payment_refunded:ref_order_part_0"]);
      assert.deepEqual(PaymentRefundedEventV1Schema.parse(sent[0].payload).payload, { medusaOrderId: "order_part", medusaRefundId: "ref_order_part_0" });
      assert.deepEqual(await inbox("evt_part_1"), { status: "processed", status_reason: null });
      assert.equal((await recordReversal(pool, eventFor("evt_part_1"), reversal("order_part", [300]))).kind, "duplicate");
      assert.equal((await recordReversal(pool, eventFor("evt_part_push"), reversal("order_part", [300]))).kind, "recorded", "the push for the same refund records nothing new");
      assert.equal((await history("order_part")).length, 2);
      assert.equal((await outbox("order_part", PAYMENT_REFUNDED_TOPIC)).length, 1);
      assert.equal(await count("vynvori_commerce.reconciliation_findings", "medusa_order_id='order_part'"), 1);
    });

    await t.test("the rest refunded: jobs move to cancelled_before_release with history, the entitlement to refunded; a late cancel is a no-op on jobs", async () => {
      const result = await recordReversal(pool, eventFor("evt_part_2"), reversal("order_part", [300, 700]));
      assert.deepEqual(result.kind === "reversed" ? [result.jobsCancelled, result.refundsRecorded] : result.kind, [2, 1]);
      assert.deepEqual(await jobStates("order_part"), [{ state: "cancelled_before_release", state_reason: "FULL_REFUND" }, { state: "cancelled_before_release", state_reason: "FULL_REFUND" }]);
      assert.equal(await count("vynvori_production.production_job_transitions", "to_state='cancelled_before_release' AND reason='FULL_REFUND' AND production_job_id IN (SELECT id FROM vynvori_production.production_jobs WHERE medusa_order_id='order_part')"), 2);
      assert.deepEqual(await entitlementStatus("order_part"), ["refunded"]);
      const late = await recordReversal(pool, eventFor("evt_part_cancel"), reversal("order_part", [300, 700], { orderCanceled: true }));
      assert.deepEqual(late.kind === "recorded" ? [late.refundsRecorded, late.canceledRecorded] : late.kind, [0, true], "the late cancel is history only");
      assert.equal(await count("vynvori_production.production_job_transitions", "production_job_id IN (SELECT id FROM vynvori_production.production_jobs WHERE medusa_order_id='order_part')"), 4, "two births and two cancels, nothing more");
      assert.deepEqual((await outbox("order_part", ORDER_CANCELED_TOPIC)).map(r => OrderCanceledEventV1Schema.parse(r.payload).payload), [{ medusaOrderId: "order_part" }]);
      assert.equal(await count("vynvori_commerce.reconciliation_findings", "medusa_order_id='order_part'"), 1, "a full reversal raises no partial-refund finding");
      await assert.rejects(q("UPDATE vynvori_commerce.commerce_order_events SET amount_minor=0 WHERE medusa_order_id='order_part'"), /append-only|restrict/i, "history is never edited");
    });

    await t.test("cancel with its auto-refund, racing push and pull events: one reversal, one history row each, one outbox row each", async () => {
      await ingest(seed, "order_cancel", 3);
      const facts = reversal("order_cancel", [1000], { orderCanceled: true });
      const results = await Promise.all(Array.from({ length: 20 }, (_, i) => recordReversal(pool, eventFor(`evt_cancel_${i % 4}`), facts)));
      assert.equal(results.filter(r => r.kind === "reversed").length, 1, JSON.stringify(results.map(r => r.kind)));
      assert.ok(results.every(r => ["reversed", "recorded", "duplicate"].includes(r.kind)));
      assert.deepEqual((await jobStates("order_cancel")).map(j => j.state_reason), ["ORDER_CANCELED", "ORDER_CANCELED", "ORDER_CANCELED"]);
      assert.equal(await count("vynvori_production.production_job_transitions", "to_state='cancelled_before_release' AND production_job_id IN (SELECT id FROM vynvori_production.production_jobs WHERE medusa_order_id='order_cancel')"), 3);
      assert.deepEqual((await history("order_cancel")).map(h => h.kind), ["payment_captured", "payment_refunded", "order_canceled"]);
      assert.equal((await outbox("order_cancel", PAYMENT_REFUNDED_TOPIC)).length, 1);
      assert.equal((await outbox("order_cancel", ORDER_CANCELED_TOPIC)).length, 1);
    });

    await t.test("two refunds that together refund everything, racing as separate events, always end reversed (review H1)", async () => {
      for (let round = 0; round < 5; round++) {
        const orderId = `order_split${round}`;
        await ingest(seed, orderId, 2);
        const both = reversal(orderId, [400, 600]);
        // Each event's own fetch saw only its own refund, as two racing hints would: neither alone is a full refund.
        const first: VerifiedReversal = { ...both, refundedMinor: 400, refunds: [both.refunds[0]!] };
        const second: VerifiedReversal = { ...both, refundedMinor: 600, refunds: [both.refunds[1]!] };
        const results = await Promise.all([recordReversal(pool, eventFor(`evt_split${round}_a`), first), recordReversal(pool, eventFor(`evt_split${round}_b`), second)]);
        assert.deepEqual(results.map(r => r.kind).sort(), ["partial_refund", "reversed"], JSON.stringify(results));
        assert.deepEqual((await jobStates(orderId)).map(j => j.state), ["cancelled_before_release", "cancelled_before_release"]);
      }
    });

    await t.test("a cancel with no refund revokes the entitlement", async () => {
      await ingest(seed, "order_revoke", 1); await entitle(seed, "order_revoke");
      const result = await recordReversal(pool, eventFor("evt_revoke"), reversal("order_revoke", [], { orderCanceled: true }));
      assert.equal(result.kind, "reversed");
      assert.deepEqual(await entitlementStatus("order_revoke"), ["revoked"]);
    });

    await t.test("a refund before the capture is ingested parks with one finding per order, is re-checked, and resolves once intake lands", async () => {
      const facts = reversal("order_early", [1000]);
      assert.equal((await recordReversal(pool, eventFor("evt_early", "order_early"), facts)).kind, "not_ingested");
      assert.equal((await recordReversal(pool, eventFor("evt_early_pull", "order_early"), facts)).kind, "not_ingested");
      assert.deepEqual(await inbox("evt_early"), { status: "parked", status_reason: "ORDER_NOT_INGESTED" });
      assert.equal(await count("vynvori_commerce.reconciliation_findings", "medusa_order_id='order_early' AND code='REVERSAL_BEFORE_INTAKE'"), 1);
      assert.equal(await count("vynvori_commerce.commerce_order_events", "medusa_order_id='order_early'"), 0, "no history without a mirror");
      const recheckIds = async () => (await eventsToRecheck(pool, 500, null)).map(e => e.event.eventId);
      assert.ok(!(await recheckIds()).some(id => id.startsWith("evt_early")), "not fetched again on every run while the order has no mirror (review M1)");
      await ingest(seed, "order_early", 1);
      assert.ok((await recheckIds()).includes("evt_early") && (await recheckIds()).includes("evt_early_pull"), "once the mirror exists, the reconciler looks again");
      const resolved = await recordReversal(pool, eventFor("evt_early", "order_early"), facts);
      assert.equal(resolved.kind, "reversed");
      assert.deepEqual(await inbox("evt_early"), { status: "processed", status_reason: null });
      assert.equal((await recordReversal(pool, eventFor("evt_early_pull", "order_early"), facts)).kind, "recorded");
      assert.ok(!(await eventsToRecheck(pool, 500, null)).some(e => e.event.eventId.startsWith("evt_early")));
    });

    await t.test("an authorized-only cancel (nothing captured) is processed with nothing to reverse and no finding", async () => {
      const result = await recordReversal(pool, eventFor("evt_auth_cancel"), reversal("order_auth", [], { orderCanceled: true, capturedMinor: 0 }));
      assert.equal(result.kind, "nothing_captured");
      assert.deepEqual(await inbox("evt_auth_cancel"), { status: "processed", status_reason: null });
      assert.equal(await count("vynvori_commerce.reconciliation_findings", "medusa_order_id='order_auth'"), 0);
    });

    await t.test("the same event id with a different envelope is event_conflict and changes nothing", async () => {
      const before = await history("order_cancel");
      const result = await recordReversal(pool, { ...eventFor("evt_cancel_0"), envelope: { tampered: true } }, reversal("order_cancel", [1000], { orderCanceled: true }));
      assert.equal(result.kind, "event_conflict");
      assert.deepEqual(await history("order_cancel"), before);
    });
  } finally {
    await pool.end();
    await client.end();
    await dropCommerce("reversal");
  }
});
