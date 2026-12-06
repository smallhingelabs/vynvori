import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { OrderPaidVerifiedEventV1Schema } from "@vynvori/contracts/commerce-events";
import {
  ORDER_PAID_VERIFIED_TOPIC, advanceReconcileCursor, claimReconcileCursor, eventsToRecheck, ownerForMedusaCustomer, recordParked, recordQuarantine,
  recordVerifiedIntake, releaseReconcileCursor, sceneOfVersion,
  type CommercePool, type IntakeEvent, type VerifiedLine, type VerifiedOrder,
} from "../src/commerce-intake";
import { CommerceStoreError } from "../src/commerce-store";
import { commercePool, commerceTarget, dropCommerce, freshIntake, seedFrozenVersion } from "./commerce-fixture";

// M4 S8 order intake (ADR-0030 D9): the one Neon transaction behind ingestCapturedPayment. All values are synthetic test data.
const code = (c: string) => (e: unknown) => e instanceof CommerceStoreError && e.code === c;
const source = readFileSync(new URL("../src/commerce-intake.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, ""); // code only, not comments
const NOW = "2026-12-06T13:00:00.000Z";

const eventFor = (id: string, extra: Record<string, unknown> = {}): IntakeEvent => ({
  producer: "medusa-commerce", eventId: id, nonce: `nonce-${id}`, eventType: "payment.captured", envelope: { id, ...extra },
});
type Seed = Awaited<ReturnType<typeof seedFrozenVersion>>;
const orderFor = (seed: Seed, orderId: string, over: Partial<VerifiedOrder> = {}): VerifiedOrder => ({
  medusaOrderId: orderId, ownerUserId: seed.owner, medusaCustomerId: "cus_synthetic", storefrontId: seed.storefront, medusaSalesChannelId: "sc_synthetic",
  medusaRegionId: "reg_synthetic", shippingOptionIds: ["so_synthetic"], currency: "usd", totalMinor: 1000, capturedMinor: 1000,
  medusaCaptureId: `capt_${orderId}`, disputeStatus: "none", sandbox: true, placedAt: NOW, verifiedAt: NOW, ...over,
});
const lineFor = (seed: Seed, lineId: string): VerifiedLine => ({
  medusaLineItemId: lineId, quoteId: randomUUID(), compositionId: seed.composition, compositionVersionId: seed.version, sceneSha256: seed.scene,
  printProfileId: seed.profileId, printProfileVersion: seed.profileVersion,
});

test("D13 static: intake imports nothing from the ledger, never reads Medusa's database, and creates jobs only through the definer", () => {
  assert.doesNotMatch(source, /ledger/i);
  for (const match of source.matchAll(/from\s+["']([^"']+)["']/g)) assert.ok(["node:crypto", "@vynvori/contracts/commerce-events", "./commerce-store"].includes(match[1]!), match[1]);
  assert.doesNotMatch(source, /FROM\s+medusa|public\.\w+/i);
  assert.doesNotMatch(source, /INSERT\s+INTO\s+vynvori_production/i, "jobs only via vynvori_production.intake_production_job");
  assert.match(source, /vynvori_production\.intake_production_job\(/);
  assert.doesNotMatch(source, /INSERT\s+INTO\s+vynvori_commerce\.digital_entitlements/i, "S8 and S10 create no entitlement (export lines are S12); S10 only moves an existing one to refunded or revoked");
  assert.doesNotMatch(source, /\?\?\s*\d|\|\|\s*\d|DEFAULT\s+\d/, "no numeric default");
});

test("argument validation happens before any connection", async () => {
  let connected = 0;
  const pool: CommercePool = { connect: async () => { connected++; throw new Error("must not connect"); } };
  const seed: Seed = { owner: randomUUID(), composition: randomUUID(), version: randomUUID(), scene: "a".repeat(64), profileId: "p", profileVersion: "1", storefront: "vynvori" };
  const order = orderFor(seed, "order_v"), line = lineFor(seed, "line_v");
  const bad: [string, () => Promise<unknown>][] = [
    ["captured below total", () => recordVerifiedIntake(pool, eventFor("e1"), { ...order, capturedMinor: 999 }, [line])],
    ["open dispute is never ingested", () => recordVerifiedIntake(pool, eventFor("e1"), { ...order, disputeStatus: "open" as "none" }, [line])],
    ["fractional amount", () => recordVerifiedIntake(pool, eventFor("e1"), { ...order, totalMinor: 10.5, capturedMinor: 10.5 }, [line])],
    ["email as owner", () => recordVerifiedIntake(pool, eventFor("e1"), { ...order, ownerUserId: "user@example.com" }, [line])],
    ["no shipping option", () => recordVerifiedIntake(pool, eventFor("e1"), { ...order, shippingOptionIds: [] }, [line])],
    ["no lines", () => recordVerifiedIntake(pool, eventFor("e1"), order, [])],
    ["duplicate line", () => recordVerifiedIntake(pool, eventFor("e1"), order, [line, { ...line, quoteId: randomUUID() }])],
    ["one quote on two lines", () => recordVerifiedIntake(pool, eventFor("e1"), order, [line, { ...line, medusaLineItemId: "line_w" }])],
    ["51 lines", () => recordVerifiedIntake(pool, eventFor("e1"), order, Array.from({ length: 51 }, (_, i) => lineFor(seed, `line_${i}`)))],
    ["non-canonical time", () => recordVerifiedIntake(pool, eventFor("e1"), { ...order, verifiedAt: "2026-12-06T13:00:00Z" }, [line])],
    ["lowercase quarantine code", () => recordQuarantine(pool, eventFor("e1"), { code: "mismatch", medusaOrderId: null, detail: {} })],
    ["free text in detail", () => recordQuarantine(pool, eventFor("e1"), { code: "MISMATCH", medusaOrderId: null, detail: { note: "12 Main St, Springfield" } })],
    ["nested detail", () => recordParked(pool, eventFor("e1"), { code: "UNSUPPORTED_LINE", medusaOrderId: null, detail: { line: { id: "x" } }, withFinding: true })],
    ["missing withFinding", () => recordParked(pool, eventFor("e1"), { code: "UNSUPPORTED_LINE", medusaOrderId: null, detail: {} } as never)],
  ];
  for (const [name, call] of bad) await assert.rejects(call(), code("INVALID_ARGUMENT"), name);
  assert.equal(connected, 0);
});

test("order intake against disposable PostgreSQL: idempotent under races, quarantine and park create nothing", { skip: commerceTarget.skip }, async t => {
  assert.ok(commerceTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M4_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const client = await freshIntake("intake");
  const { pool } = await commercePool("intake", "concurrency");
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  const count = async (table: string, where = "true", values: unknown[] = []) => (await q(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`, values)).rows[0].n as number;
  const totals = async (orderId: string) => ({
    orders: await count("vynvori_commerce.commerce_orders", "medusa_order_id=$1", [orderId]),
    captures: await count("vynvori_commerce.commerce_order_events", "medusa_order_id=$1", [orderId]),
    jobs: await count("vynvori_production.production_jobs", "medusa_order_id=$1", [orderId]),
    outbox: await count("vynvori_commerce.integration_outbox", "aggregate_id=$1", [orderId]),
    entitlements: await count("vynvori_commerce.digital_entitlements", "medusa_order_id=$1", [orderId]),
  });
  const none = { orders: 0, captures: 0, jobs: 0, outbox: 0, entitlements: 0 };
  try {
    const seed = await seedFrozenVersion(client);

    await t.test("N parallel deliveries of one event: one order, one capture row, one job per line, one outbox row", async () => {
      const order = orderFor(seed, "order_par"), lines = [lineFor(seed, "line_a"), lineFor(seed, "line_b")], event = eventFor("evt_par");
      const results = await Promise.all(Array.from({ length: 40 }, () => recordVerifiedIntake(pool, event, order, lines)));
      assert.equal(results.filter(r => r.kind === "ingested").length, 1);
      assert.ok(results.every(r => r.kind === "ingested" || (r.kind === "duplicate" && r.status === "processed")), JSON.stringify(results.map(r => r.kind)));
      assert.deepEqual(await totals("order_par"), { orders: 1, captures: 1, jobs: 2, outbox: 1, entitlements: 0 });
      assert.equal(await count("vynvori_commerce.integration_inbox", "event_id='evt_par'"), 1);
      const outbox = (await q("SELECT topic, idempotency_key, payload FROM vynvori_commerce.integration_outbox WHERE aggregate_id='order_par'")).rows[0];
      assert.equal(outbox.topic, ORDER_PAID_VERIFIED_TOPIC);
      assert.equal(outbox.idempotency_key, "order_paid_verified:order_par");
      const message = OrderPaidVerifiedEventV1Schema.parse(outbox.payload);
      const jobs = (await q("SELECT id::text AS id, medusa_line_item_id FROM vynvori_production.production_jobs WHERE medusa_order_id='order_par' ORDER BY medusa_line_item_id")).rows;
      assert.deepEqual(message.payload.lines.map(l => [l.medusaLineItemId, l.productionJobId]).sort(), jobs.map(j => [j.medusa_line_item_id, j.id]));
      assert.deepEqual((await q("SELECT DISTINCT state FROM vynvori_production.production_jobs WHERE medusa_order_id='order_par'")).rows, [{ state: "pending_asset_verification" }], "paid is not permission to print");
    });

    await t.test("N sequential deliveries of the same event are duplicates and create nothing", async () => {
      const order = orderFor(seed, "order_par"), lines = [lineFor(seed, "line_a"), lineFor(seed, "line_b")];
      for (let i = 0; i < 10; i++) assert.equal((await recordVerifiedIntake(pool, eventFor("evt_par"), order, lines)).kind, "duplicate");
      assert.deepEqual(await totals("order_par"), { orders: 1, captures: 1, jobs: 2, outbox: 1, entitlements: 0 });
    });

    await t.test("push and pull racing for one order: one ingests, every other event is already_ingested and processed", async () => {
      const order = orderFor(seed, "order_race"), lines = [lineFor(seed, "line_r")];
      const events = Array.from({ length: 30 }, (_, i) => i % 2 ? eventFor(`push_${i}`) : { ...eventFor(`capture:capt_order_race_${i}`), producer: "vynvori-reconciler" });
      const results = await Promise.all(events.map(event => recordVerifiedIntake(pool, event, order, lines)));
      assert.equal(results.filter(r => r.kind === "ingested").length, 1);
      assert.equal(results.filter(r => r.kind === "already_ingested").length, 29);
      assert.deepEqual(await totals("order_race"), { orders: 1, captures: 1, jobs: 1, outbox: 1, entitlements: 0 });
      assert.equal(await count("vynvori_commerce.integration_inbox", "(event_id LIKE 'push_%' OR event_id LIKE 'capture:capt_order_race_%') AND status='processed'"), 30);
      for (let i = 0; i < 5; i++) assert.equal((await recordVerifiedIntake(pool, eventFor(`late_${i}`), order, lines)).kind, "already_ingested");
      assert.deepEqual(await totals("order_race"), { orders: 1, captures: 1, jobs: 1, outbox: 1, entitlements: 0 });
    });

    await t.test("the same event id with a different envelope is event_conflict and creates nothing", async () => {
      const result = await recordVerifiedIntake(pool, eventFor("evt_par", { tampered: true }), orderFor(seed, "order_tamper"), [lineFor(seed, "line_t")]);
      assert.equal(result.kind, "event_conflict");
      assert.deepEqual(await totals("order_tamper"), none);
    });

    await t.test("quarantine creates no order, job, entitlement or outbox row; raises one finding; later intake of that event is refused", async () => {
      const event = eventFor("evt_q");
      const results = await Promise.all(Array.from({ length: 10 }, () => recordQuarantine(pool, event, { code: "CAPTURE_MISMATCH", medusaOrderId: "order_q", detail: { expected: 1000, captured: 900 } })));
      assert.ok(results.every(r => r.kind === "quarantined"));
      assert.equal(results.filter(r => r.kind === "quarantined" && r.findingRaised).length, 1);
      assert.deepEqual(await totals("order_q"), none);
      assert.equal((await q("SELECT status FROM vynvori_commerce.integration_inbox WHERE event_id='evt_q'")).rows[0].status, "quarantined");
      assert.equal(await count("vynvori_commerce.reconciliation_findings", "medusa_order_id='order_q' AND state='open'"), 1);
      const after = await recordVerifiedIntake(pool, event, orderFor(seed, "order_q"), [lineFor(seed, "line_q")]);
      assert.equal(after.kind === "duplicate" ? after.status : after.kind, "quarantined", "nothing auto-corrects a quarantined event");
      assert.deepEqual(await totals("order_q"), none);
      assert.equal((await recordQuarantine(pool, eventFor("evt_par"), { code: "LATE", medusaOrderId: "order_par", detail: {} })).kind, "duplicate", "a processed event is never quarantined");
    });

    await t.test("Medusa unavailable parks without a finding and the event can be ingested later", async () => {
      const event = eventFor("evt_unavail");
      const parked = await recordParked(pool, event, { code: "MEDUSA_UNAVAILABLE", medusaOrderId: "order_u", detail: {}, withFinding: false });
      assert.equal(parked.kind === "parked" ? parked.findingRaised : parked.kind, false);
      assert.deepEqual(await totals("order_u"), none);
      assert.equal(await count("vynvori_commerce.reconciliation_findings", "medusa_order_id='order_u'"), 0);
      assert.equal((await recordVerifiedIntake(pool, event, orderFor(seed, "order_u"), [lineFor(seed, "line_u")])).kind, "ingested");
      assert.deepEqual(await totals("order_u"), { orders: 1, captures: 1, jobs: 1, outbox: 1, entitlements: 0 });
    });

    await t.test("an unknown or credit-package line parks with one finding and grants nothing", async () => {
      for (const [id, kind] of [["evt_credit", "credit_package"], ["evt_unknown", "unknown"]] as const) {
        const results = await Promise.all(Array.from({ length: 5 }, () => recordParked(pool, eventFor(id), { code: "UNSUPPORTED_LINE", medusaOrderId: `order_${kind}`, detail: { lineKind: kind }, withFinding: true })));
        assert.equal(results.filter(r => r.kind === "parked" && r.findingRaised).length, 1);
        assert.deepEqual(await totals(`order_${kind}`), none);
      }
      assert.equal(await count("vynvori_commerce.reconciliation_findings", "code='UNSUPPORTED_LINE'"), 2);
    });

    await t.test("a new event for a mirrored order whose facts differ is order_drift: quarantined with a finding, nothing created", async () => {
      for (const [id, order, lines] of [
        ["evt_drift_lines", orderFor(seed, "order_par"), [lineFor(seed, "line_a")]],
        ["evt_drift_total", orderFor(seed, "order_race", { totalMinor: 2000, capturedMinor: 2000 }), null],
      ] as const) {
        const raced = id === "evt_drift_total" ? (await q("SELECT medusa_line_item_id AS l, quote_id::text AS q FROM vynvori_production.production_jobs WHERE medusa_order_id='order_race'")).rows.map(r => ({ ...lineFor(seed, r.l), quoteId: r.q })) : null;
        assert.equal((await recordVerifiedIntake(pool, eventFor(id), order, lines ?? raced!)).kind, "order_drift", id);
        assert.equal((await q("SELECT status FROM vynvori_commerce.integration_inbox WHERE event_id=$1", [id])).rows[0].status, "quarantined");
        assert.equal(await count("vynvori_commerce.reconciliation_findings", "code='ORDER_DRIFT' AND inbox_id=(SELECT id FROM vynvori_commerce.integration_inbox WHERE event_id=$1)", [id]), 1);
      }
      assert.deepEqual(await totals("order_par"), { orders: 1, captures: 1, jobs: 2, outbox: 1, entitlements: 0 });
      assert.deepEqual(await totals("order_race"), { orders: 1, captures: 1, jobs: 1, outbox: 1, entitlements: 0 });
    });

    await t.test("a quote that already backs a job on another order is quote_reused and commits nothing, not even the inbox row", async () => {
      const used = (await q("SELECT quote_id::text AS q FROM vynvori_production.production_jobs WHERE medusa_order_id='order_u'")).rows[0].q;
      const results = await Promise.all(Array.from({ length: 5 }, () => recordVerifiedIntake(pool, eventFor("evt_reuse"), orderFor(seed, "order_reuse"), [{ ...lineFor(seed, "line_x"), quoteId: used }])));
      assert.ok(results.every(r => r.kind === "quote_reused"), JSON.stringify(results));
      assert.deepEqual(await totals("order_reuse"), none);
      assert.equal(await count("vynvori_commerce.integration_inbox", "event_id='evt_reuse'"), 0);
    });

    await t.test("digital_entitlements: 50 racing inserts of one key give one row, born paid_pending_artifact, forward-only, never deleted", async () => {
      const insert = () => pool.connect().then(async conn => {
        try {
          return await conn.query(
            `INSERT INTO vynvori_commerce.digital_entitlements(id,owner_user_id,storefront_id,medusa_order_id,medusa_order_line_id,export_kind,source_version_id,source_version_sha256,export_profile_version,verified_capture_id,rights_policy_version,terms_version,status)
             VALUES(gen_random_uuid(),$1,$2,'order_par','line_a','artwork_export',$3,$4,'synthetic-export-v1','capt_order_par','synthetic-rights-v1','synthetic-terms-v1','paid_pending_artifact') ON CONFLICT ON CONSTRAINT digital_entitlements_once DO NOTHING`,
            [seed.owner, seed.storefront, seed.version, seed.scene]);
        } finally { conn.release(); }
      });
      const inserted = await Promise.all(Array.from({ length: 50 }, insert));
      assert.equal(inserted.reduce((sum, r) => sum + (r.rowCount ?? 0), 0), 1);
      assert.equal((await totals("order_par")).entitlements, 1);
      await assert.rejects(q(`INSERT INTO vynvori_commerce.digital_entitlements(id,owner_user_id,storefront_id,medusa_order_id,medusa_order_line_id,export_kind,source_version_id,source_version_sha256,export_profile_version,verified_capture_id,rights_policy_version,terms_version,status) VALUES(gen_random_uuid(),$1,$2,'order_par','line_b','artwork_export',$3,$4,'v1','capt_x','r1','t1','ready')`, [seed.owner, seed.storefront, seed.version, seed.scene]), /always paid_pending_artifact/);
      await assert.rejects(q("UPDATE vynvori_commerce.digital_entitlements SET status='ready'"), /violates check constraint/, "ready needs an artifact");
      await q("UPDATE vynvori_commerce.digital_entitlements SET status='ready', artifact_id='art_1', artifact_sha256=$1", ["e".repeat(64)]);
      await assert.rejects(q("UPDATE vynvori_commerce.digital_entitlements SET status='paid_pending_artifact', artifact_id=NULL, artifact_sha256=NULL"), /ready artifact is immutable|illegal transition/);
      await assert.rejects(q("UPDATE vynvori_commerce.digital_entitlements SET owner_user_id=gen_random_uuid()"), /only the status and the artifact may change/);
      await assert.rejects(q("UPDATE vynvori_commerce.digital_entitlements SET status='refunded', artifact_id=NULL, artifact_sha256=NULL"), /ready artifact is immutable/);
      await q("UPDATE vynvori_commerce.digital_entitlements SET status='refunded'");
      assert.equal((await q("SELECT artifact_id FROM vynvori_commerce.digital_entitlements")).rows[0].artifact_id, "art_1", "a refunded entitlement keeps its artifact record");
      await assert.rejects(q("UPDATE vynvori_commerce.digital_entitlements SET status='ready'"), /illegal transition/);
      await assert.rejects(q("DELETE FROM vynvori_commerce.digital_entitlements"), /append-only|restrict/);
    });

    await t.test("findings: raised open, resolved once with who and why, never edited or deleted", async () => {
      const id = (await q("SELECT id FROM vynvori_commerce.reconciliation_findings WHERE medusa_order_id='order_q'")).rows[0].id;
      await assert.rejects(q("UPDATE vynvori_commerce.reconciliation_findings SET state='resolved' WHERE id=$1", [id]), /violates check constraint/, "resolution needs who and why");
      await assert.rejects(q("UPDATE vynvori_commerce.reconciliation_findings SET code='OTHER' WHERE id=$1", [id]), /finding itself is immutable/);
      await q("UPDATE vynvori_commerce.reconciliation_findings SET state='resolved', resolved_at=now(), resolved_by='ops:synthetic', resolution_code='REVIEWED' WHERE id=$1", [id]);
      await assert.rejects(q("UPDATE vynvori_commerce.reconciliation_findings SET state='open', resolved_at=NULL, resolved_by=NULL, resolution_code=NULL WHERE id=$1", [id]), /illegal transition/);
      await assert.rejects(q("DELETE FROM vynvori_commerce.reconciliation_findings WHERE id=$1", [id]), /append-only|restrict/);
      await assert.rejects(q("INSERT INTO vynvori_commerce.reconciliation_findings(id,finding_key,code,detail,state,resolved_at,resolved_by,resolution_code) VALUES(gen_random_uuid(),'synthetic:resolved','X_Y','{}','resolved',now(),'ops','DONE')"), /always raised open/);
    });

    await t.test("the order mirror and capture history are immutable", async () => {
      await assert.rejects(q("UPDATE vynvori_commerce.commerce_orders SET total_minor=1 WHERE medusa_order_id='order_par'"), /append-only|immutable|restrict/);
      await assert.rejects(q("DELETE FROM vynvori_commerce.commerce_orders WHERE medusa_order_id='order_par'"), /append-only|immutable|restrict/);
      await assert.rejects(q("UPDATE vynvori_commerce.commerce_order_events SET amount_minor=1"), /append-only|immutable|restrict/);
      await assert.rejects(q("TRUNCATE vynvori_commerce.commerce_orders CASCADE"), /append-only|immutable|restrict/);
    });

    await t.test("S9 reconcile cursor: one lease at a time, forward-only under the lease, released or expired leases are reclaimable", async () => {
      const first = await claimReconcileCursor(pool, "s9_main", 60);
      assert.ok(first); assert.equal(first.after, null, "a new stream starts at the beginning of the listing");
      assert.equal(await claimReconcileCursor(pool, "s9_main", 60), null, "a second run is refused while the lease is live");
      const racing = await Promise.all(Array.from({ length: 10 }, () => claimReconcileCursor(pool, "s9_race", 60)));
      assert.equal(racing.filter(Boolean).length, 1, "ten racing claims: exactly one lease");
      assert.equal(await advanceReconcileCursor(pool, first, { updatedAt: "2026-12-06T10:00:00.123Z", orderId: "order_b" }), true);
      assert.equal(await advanceReconcileCursor(pool, { ...first, token: randomUUID() }, { updatedAt: "2026-12-06T11:00:00.000Z", orderId: "order_c" }), false, "a foreign token cannot move it");
      await assert.rejects(advanceReconcileCursor(pool, first, { updatedAt: "2026-12-06T09:00:00.000Z", orderId: "order_z" }), /never moves backward/);
      await releaseReconcileCursor(pool, first);
      assert.equal(await advanceReconcileCursor(pool, first, { updatedAt: "2026-12-06T12:00:00.000Z", orderId: "order_d" }), false, "a released lease cannot move it");
      const second = await claimReconcileCursor(pool, "s9_main", 1);
      assert.deepEqual(second?.after, { updatedAt: "2026-12-06T10:00:00.123Z", orderId: "order_b" }, "the position survives at millisecond precision");
      await new Promise(resolve => setTimeout(resolve, 1200));
      assert.equal(await advanceReconcileCursor(pool, second!, { updatedAt: "2026-12-06T12:00:00.000Z", orderId: "order_d" }), false, "an expired lease cannot move it");
      assert.ok(await claimReconcileCursor(pool, "s9_main", 60), "an expired lease is reclaimable (a crashed run never blocks forever)");
      await assert.rejects(claimReconcileCursor(pool, "S9-bad", 60), code("INVALID_ARGUMENT"));
      await assert.rejects(claimReconcileCursor(pool, "s9_main", 0), code("INVALID_ARGUMENT"), "no default lease length");
    });

    await t.test("S9 recheck pages by inbox id: only waiting events, and a long-parked one never starves newer ones", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        const event = eventFor(`evt_wait_${i}`);
        await recordParked(pool, event, { code: i % 2 ? "NOT_CAPTURED" : "MEDUSA_UNAVAILABLE", medusaOrderId: `order_wait${i}`, detail: {}, withFinding: false });
        ids.push(event.eventId);
      }
      await recordParked(pool, eventFor("evt_with_finding"), { code: "UNSUPPORTED_LINE", medusaOrderId: "order_wf", detail: {}, withFinding: true });
      await recordParked(pool, eventFor("evt_s10"), { code: "NOT_HANDLED_YET", medusaOrderId: "order_s10", detail: {}, withFinding: false });
      const seen: string[] = []; let after: string | null = null;
      for (let page = 0; page < 10; page++) {
        const batch = await eventsToRecheck(pool, 2, after);
        seen.push(...batch.map(b => b.event.eventId));
        if (batch.length < 2) break;
        after = batch.at(-1)!.inboxId;
      }
      for (const id of ids) assert.ok(seen.includes(id), `${id} is reached by paging`);
      assert.ok(!seen.includes("evt_with_finding"), "parked with a finding for a human is not re-checked");
      assert.ok(seen.includes("evt_s10"), "S10: a refund or cancel hint S9 parked as NOT_HANDLED_YET is re-checked, now that S10 handles it");
      assert.ok(!seen.includes("evt_unavail"), "an event that was ingested later is not re-checked");
      assert.equal(new Set(seen).size, seen.length, "no event twice in one pass");
      await assert.rejects(eventsToRecheck(pool, 0, null), code("INVALID_ARGUMENT"));
      await assert.rejects(eventsToRecheck(pool, 2, "0; select"), code("INVALID_ARGUMENT"));
    });

    await t.test("owner mapping is by (project, customer) in ready state only; the frozen version scene is read back", async () => {
      assert.equal(await ownerForMedusaCustomer(client, "synthetic-project", "cus_none"), null);
      assert.equal(await sceneOfVersion(client, seed.composition, seed.version), seed.scene);
      assert.equal(await sceneOfVersion(client, seed.composition, randomUUID()), null);
      await assert.rejects(ownerForMedusaCustomer(client, "synthetic-project", "user@example.com"), code("INVALID_ARGUMENT"), "never by email");
    });
  } finally {
    await pool.end();
    await client.end();
    await dropCommerce("intake");
  }
});
