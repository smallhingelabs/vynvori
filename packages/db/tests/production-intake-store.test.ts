import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PreflightCompletedEventV1Schema, type PreflightCompletedEventV1 } from "@vynvori/contracts/production-internal";
import { CommerceStoreError, enqueueOutbox } from "../src/commerce-store";
import { recordVerifiedIntake, type IntakeEvent, type VerifiedLine, type VerifiedOrder } from "../src/commerce-intake";
import { ProductionJobError } from "../src/production-jobs";
import { claimOutboxTopics, createIntakeOutbox, createProductionIntakeStore, readIntakeJob } from "../src/production-intake-store";
import { commercePool, commerceTarget, dropCommerce, freshIntake, seedFrozenVersion } from "./commerce-fixture";

// M5 S7 (ADR-0031 S7 addendum): the database half of the intake. No table, migration or definer is added; this file proves the READS, the
// topic-filtered claim and the atomic "S6 definer + outbox row" against the real schema. Every id, hash and value is SYNTHETIC. The pure
// group always runs; the PostgreSQL group skips locally (NOT_RUN) and counts only when CI `db-integration` runs it.
const source = readFileSync(new URL("../src/production-intake-store.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const NOW = "2026-12-20T12:00:00.000Z";
const H = (c: string) => c.repeat(64);
const TOPIC = "commerce.order_paid_verified.v1";

test("pure: the store module never writes a table, never reads the environment and never touches Medusa", () => {
  assert.doesNotMatch(source, /\b(INSERT\s+INTO|DELETE\s+FROM|TRUNCATE|CREATE\s|ALTER\s|DROP\s)/i, "no insert, delete or DDL: state changes only through the S6/S5 definers and M4's outbox functions");
  assert.deepEqual([...source.matchAll(/\bUPDATE\s+(vynvori_\w+\.\w+)/g)].map(m => m[1]), ["vynvori_commerce.integration_outbox", "vynvori_commerce.integration_outbox"], "the only UPDATEs are the claim's own lease statements on M4's outbox");
  assert.doesNotMatch(source, /process\.env|FROM\s+medusa|public\./i);
  assert.match(source, /topic = ANY\(\$4::text\[\]\)/, "the claim is topic-filtered");
  assert.match(source, /FOR UPDATE SKIP LOCKED/);
});

test("pure: bad claim arguments throw before any query", async () => {
  const db = { query: async () => { throw new Error("must not query"); } };
  const good = { topics: [TOPIC], limit: 1, leaseSeconds: 60, maxAttempts: 3 };
  for (const bad of [{ ...good, topics: [] }, { ...good, topics: ["Bad Topic"] }, { ...good, limit: 0 }, { ...good, limit: 1.5 }, { ...good, leaseSeconds: -1 }, { ...good, maxAttempts: 0 }, { ...good, topics: "x" as never }]) {
    await assert.rejects(claimOutboxTopics(db, bad), RangeError);
  }
  assert.equal(await readIntakeJob(db, "not-a-uuid"), null);
});

const eventFor = (id: string): IntakeEvent => ({ producer: "medusa-commerce", eventId: id, nonce: `nonce-${id}`, eventType: "payment.captured", envelope: { id } });
const orderFor = (seed: { owner: string; storefront: string }, orderId: string): VerifiedOrder => ({
  medusaOrderId: orderId, ownerUserId: seed.owner, medusaCustomerId: "cus_synthetic", storefrontId: seed.storefront, medusaSalesChannelId: "sc_synthetic",
  medusaRegionId: "reg_synthetic", shippingOptionIds: ["so_synthetic"], currency: "usd", totalMinor: 1000, capturedMinor: 1000,
  medusaCaptureId: `capt_${orderId}`, disputeStatus: "none", sandbox: true, placedAt: NOW, verifiedAt: NOW,
});
const eventOf = (jobId: string, key: string, result: "blocked" | "passed", seed: { version: string; scene: string }): PreflightCompletedEventV1 => PreflightCompletedEventV1Schema.parse({
  eventId: key, eventType: "composition.preflight_completed.v1", occurredAt: NOW, producer: "vynvori-production", schemaVersion: 1, aggregateType: "production_job", aggregateId: jobId,
  correlationId: "intake:syn", idempotencyKey: key,
  payload: { productionJobId: jobId, storefrontId: "vynvori", compositionVersionId: seed.version, sceneSha256: seed.scene, printProfileId: "synthetic-tee", printProfileVersion: "1", result, reportSha256: H("7") },
});

test("intake store against disposable PostgreSQL: reads, topic-filtered claim, atomic outcome and event", { skip: commerceTarget.skip }, async t => {
  assert.ok(commerceTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M4_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const client = await freshIntake("m5_intake");
  const { pool } = await commercePool("m5_intake", "standard");
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  try {
    const seed = await seedFrozenVersion(client);
    let counter = 0;
    /** A paid order with one line: a quote row, the M4 intake transaction (job + outbox row), and the new job id. */
    const newJob = async () => {
      const n = ++counter, orderId = `order_s7_${n}`, quoteId = randomUUID();
      await q(`INSERT INTO vynvori_commerce.commerce_quotes(quote_id,owner_user_id,storefront_id,medusa_sales_channel_id,composition_id,composition_version_id,scene_sha256,print_profile_id,print_profile_version,
        profile_status,medusa_variant_id,zones,medusa_region_id,currency,components,unit_price_minor,quantity,price_policy_version,tax_policy_version,issued_at,expires_at,key_id,content_sha256,signature,idempotency_key,request_sha256)
        VALUES($1,$2,$3,'sc_synthetic',$4,$5,$6,$7,$8,'sandbox_quote_only','variant_syn',ARRAY['front'],'reg_synthetic','usd','[{"kind":"print_option"}]'::jsonb,1000,1,'SYN-1','SYN-tax-1',
        '2026-12-01T00:00:00Z','2026-12-02T00:00:00Z','k-syn',$9,$10,$11,$12)`,
        [quoteId, seed.owner, seed.storefront, seed.composition, seed.version, seed.scene, seed.profileId, seed.profileVersion, `${n}`.padStart(64, "c"), `${n}`.padStart(64, "d"), `idem-key-${n}`, `${n}`.padStart(64, "e")]);
      const line: VerifiedLine = { medusaLineItemId: `line_${n}`, quoteId, compositionId: seed.composition, compositionVersionId: seed.version, sceneSha256: seed.scene, printProfileId: seed.profileId, printProfileVersion: seed.profileVersion };
      const result = await recordVerifiedIntake(pool, eventFor(`evt_${n}`), orderFor(seed, orderId), [line]);
      assert.equal(result.kind, "ingested");
      const jobId = String((await q("SELECT id::text AS id FROM vynvori_production.production_jobs WHERE medusa_order_id=$1", [orderId])).rows[0]!.id);
      return { jobId, orderId, quoteId };
    };
    const stateOf = async (jobId: string) => String((await q("SELECT state FROM vynvori_production.production_jobs WHERE id=$1", [jobId])).rows[0]!.state);
    const outboxCount = async (key: string) => Number((await q("SELECT count(*)::int AS n FROM vynvori_commerce.integration_outbox WHERE idempotency_key=$1", [key])).rows[0]!.n);
    const store = createProductionIntakeStore(pool as never), outbox = createIntakeOutbox(pool as never);

    await t.test("readIntakeJob returns the job, its frozen scene, its stored profile and its quote's variant; unknown ids are null", async () => {
      const { jobId, orderId } = await newJob();
      const job = await store.readJob(jobId);
      assert.ok(job);
      assert.equal(job.jobId, jobId); assert.equal(job.medusaOrderId, orderId); assert.equal(job.storefrontId, "vynvori"); assert.equal(job.state, "pending_asset_verification");
      assert.equal(job.compositionVersionId, seed.version); assert.equal(job.sceneSha256, seed.scene);
      assert.equal(job.printProfileId, "synthetic-tee"); assert.equal(job.printProfileVersion, "1");
      assert.deepEqual(job.scene, {}); assert.deepEqual(job.profile, {}); assert.equal(job.profileDefinitionSha256, H("a")); assert.equal(job.medusaVariantId, "variant_syn");
      assert.deepEqual(job.assets, []);
      assert.equal(await store.readJob(randomUUID()), null);
    });

    await t.test("assets are read with their CURRENT scan status: pending until an event exists, then the highest event's status", async () => {
      const { jobId } = await newJob();
      const assetId = randomUUID(), sha = H("9");
      await q("INSERT INTO vynvori_composition.assets(id,composition_id,kind,object_key,sha256,mime,byte_size,width_px,height_px,storefront_id) VALUES($1,$2,'customer_original',$3,$4,'image/png',100,10,10,'vynvori')",
        [assetId, seed.composition, `private/composition/v1/${randomUUID()}/${sha}`, sha]);
      let job = await store.readJob(jobId);
      const row = job!.assets.find(asset => asset.assetId === assetId)!;
      assert.deepEqual([row.sha256, row.mime, row.widthPx, row.heightPx, row.byteSize, row.scanStatus, row.scanEvidenceRef], [sha, "image/png", 10, 10, 100, "pending", null]);
      await q("INSERT INTO vynvori_composition.asset_scan_events(asset_id,composition_id,seq,from_status,to_status,asset_sha256,reason_code,evidence_ref) VALUES($1,$2,1,'pending','unknown',$3,'SCANNER_DOWN','ev-1')", [assetId, seed.composition, sha]);
      job = await store.readJob(jobId);
      const after = job!.assets.find(asset => asset.assetId === assetId)!;
      assert.equal(after.scanStatus, "unknown"); assert.equal(after.scanEvidenceRef, "ev-1");
    });

    await t.test("claimOutboxTopics leases only the named topic; a second claim finds nothing; ack and fail match the claim token", async () => {
      await newJob(); await newJob();
      await enqueueOutbox(pool as never, { topic: "other.topic.v1", aggregateId: "agg_other", idempotencyKey: "other-key-1", payload: { x: 1 } });
      const { claimed } = await outbox.claim({ topics: [TOPIC], limit: 1, leaseSeconds: 300, maxAttempts: 3 });
      assert.equal(claimed.length, 1); assert.equal(claimed[0]!.topic, TOPIC); assert.equal(claimed[0]!.attempts, 1); assert.match(claimed[0]!.claimToken, /^[0-9a-f-]{36}$/);
      assert.equal((await q("SELECT state FROM vynvori_commerce.integration_outbox WHERE idempotency_key='other-key-1'")).rows[0]!.state, "pending", "another consumer's message is never leased");
      const { claimed: rest } = await outbox.claim({ topics: [TOPIC], limit: 50, leaseSeconds: 300, maxAttempts: 3 });
      assert.ok(rest.every(message => message.topic === TOPIC && message.id !== claimed[0]!.id), "a leased message is not claimed again");
      await assert.rejects(outbox.ack(claimed[0]!.id, randomUUID()), (error: unknown) => error instanceof CommerceStoreError && error.code === "STALE_CLAIM");
      await outbox.ack(claimed[0]!.id, claimed[0]!.claimToken);
      assert.equal((await q("SELECT state FROM vynvori_commerce.integration_outbox WHERE id=$1", [claimed[0]!.id])).rows[0]!.state, "delivered");
      // A poison message: failing with the attempts already used as the cap dead-letters it at once.
      const poison = rest[0]!;
      assert.equal(await outbox.fail(poison.id, poison.claimToken, { retryAfterSeconds: 60, maxAttempts: poison.attempts, errorCode: "MESSAGE_INVALID" }), "dead");
      // A retryable one stays pending with a delay.
      const retry = rest[1];
      if (retry) assert.equal(await outbox.fail(retry.id, retry.claimToken, { retryAfterSeconds: 60, maxAttempts: 3, errorCode: "RENDER_TIMEOUT" }), "pending");
    });

    await t.test("a message whose attempts were spent when it came due is dead-lettered BY the claim and handed back, not lost", async () => {
      const { orderId } = await newJob();
      const row = (await q("SELECT id::text AS id FROM vynvori_commerce.integration_outbox WHERE aggregate_id=$1 AND topic=$2", [orderId, TOPIC])).rows[0]!;
      // The outbox guard allows only legal moves, so the state is reached the real way: three one-second leases that lapse unacknowledged.
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const leased = await outbox.claim({ topics: [TOPIC], limit: 50, leaseSeconds: 1, maxAttempts: 3 });
        assert.ok(leased.claimed.some(m => m.id === row.id && m.attempts === attempt), `attempt ${attempt}`);
        await new Promise(resolve => setTimeout(resolve, 1100));
      }
      const result = await outbox.claim({ topics: [TOPIC], limit: 50, leaseSeconds: 300, maxAttempts: 3 });
      const mine = result.deadLettered.filter(m => m.id === row.id); assert.equal(mine.length, 1); assert.equal(mine[0]!.attempts, 3);
      assert.ok(!result.claimed.some(m => m.id === row.id));
      assert.equal((await q("SELECT state FROM vynvori_commerce.integration_outbox WHERE id=$1", [row.id])).rows[0]!.state, "dead");
    });

    await t.test("recordOutcome commits the definer's state change and the event's outbox row together; a replay after the move changes nothing", async () => {
      const { jobId } = await newJob();
      assert.equal(await store.startPreflight(jobId, "intake-evidence:" + H("1")), "preflight_pending");
      const key = `preflight_completed:${jobId}:${H("7")}`;
      const state = await store.recordOutcome(jobId, { outcome: "blocked", reportSha256: H("7"), reason: "PROFILE_INCOMPLETE" }, eventOf(jobId, key, "blocked", seed));
      assert.equal(state, "preflight_blocked"); assert.equal(await stateOf(jobId), "preflight_blocked"); assert.equal(await outboxCount(key), 1);
      const row = (await q("SELECT topic, aggregate_id FROM vynvori_commerce.integration_outbox WHERE idempotency_key=$1", [key])).rows[0]!;
      assert.deepEqual([row.topic, row.aggregate_id], ["composition.preflight_completed.v1", jobId]);
      await assert.rejects(store.recordOutcome(jobId, { outcome: "blocked", reportSha256: H("7"), reason: "PROFILE_INCOMPLETE" }, eventOf(jobId, key, "blocked", seed)), (error: unknown) => error instanceof ProductionJobError && error.code === "STATE_CONFLICT");
      assert.equal(await outboxCount(key), 1, "no second event");
    });

    await t.test("a conflicting event under an existing key rolls the state change back (atomic), and a missing event is allowed", async () => {
      const { jobId } = await newJob(); const other = await newJob();
      await store.startPreflight(jobId, "intake-evidence:" + H("2")); await store.startPreflight(other.jobId, "intake-evidence:" + H("3"));
      const key = `preflight_completed:${jobId}:${H("7")}`;
      await enqueueOutbox(pool as never, { topic: "composition.preflight_completed.v1", aggregateId: jobId, idempotencyKey: key, payload: { different: true } });
      await assert.rejects(store.recordOutcome(jobId, { outcome: "blocked", reportSha256: H("7"), reason: "PROFILE_INCOMPLETE" }, eventOf(jobId, key, "blocked", seed)), (error: unknown) => error instanceof CommerceStoreError && error.code === "EVENT_CONFLICT");
      assert.equal(await stateOf(jobId), "preflight_pending", "the definer's move rolled back with the failed event");
      assert.equal(await store.recordOutcome(other.jobId, { outcome: "blocked", reportSha256: H("8"), reason: "ASSET_QUARANTINED" }, null), "preflight_blocked");
    });

    await t.test("markException moves a pre-release job to production_exception with evidence; a missing job is refused", async () => {
      const { jobId } = await newJob();
      assert.equal(await store.markException(jobId, "STOREFRONT_UNKNOWN", "intake-evidence:" + H("4")), "production_exception");
      assert.equal(await stateOf(jobId), "production_exception");
      await assert.rejects(store.markException(randomUUID(), "STOREFRONT_UNKNOWN", "intake-evidence:" + H("4")), (error: unknown) => error instanceof ProductionJobError);
    });
  } finally {
    await pool.end().catch(() => undefined);
    await client.end().catch(() => undefined);
    await dropCommerce("m5_intake").catch(() => undefined);
  }
});
