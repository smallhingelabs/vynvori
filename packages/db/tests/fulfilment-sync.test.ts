import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { applyProductionMigrations, productionMigrationPlan } from "../src/production-migrations";
import { getProductionJob, releaseToPartner } from "../src/production-jobs";
import { recordQaDecision } from "../src/production-qa";
import { liftHold, placeHold } from "../src/production-holds";
import { beginPartnerDispatch, recordPartnerDispatchOutcome, recordPartnerEvidence } from "../src/partner-release";
import {
  FULFILMENT_REFUSAL_CODES, FulfilmentError, advanceFulfilment, getFulfilmentRelease, mapFulfilmentError, openFulfilmentReleases, recordShipmentEvidence, reverseReleasedJobs,
  type CarrierStatus, type MedusaFulfilmentStatus, type StaffFulfilmentStep,
} from "../src/fulfilment-store";
import { dropProduction, freshProduction, productionDatabaseFor, productionPool, productionTarget } from "./production-fixture";
import { SYNTHETIC_STEP_UP_MAX_AGE_SECONDS, jobAwaitingQa, releaseDeps, seedWorld, sha, type World } from "./production-jobs-fixture";

// M5 S12 (ADR-0031 S12 addendum): production 0009, fulfilment sync inbox, shipment evidence, staff steps and D9 reversal. Every id, hash,
// tracking reference and time below is SYNTHETIC. The pure group always runs; the PostgreSQL group skips locally (NOT_RUN) and counts only
// when CI `db-integration` runs it.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const strip = (sql: string) => sql.replace(/--.*$/gm, "");
const noLiterals = (sql: string) => sql.replace(/'(?:[^']|'')*'/g, "''");
const FILE = "0009_fulfilment_sync.sql";
const UP = () => read(`../production-migrations/${FILE}`);
const DOWN = () => read("../production-migrations/rollback/0009_fulfilment_sync.down.sql");
const NEW_TABLES = ["fulfilment_sync_events", "shipment_evidence"];
const DEFINERS = ["settle_shipment_state", "record_shipment_evidence", "advance_production_fulfilment", "reverse_released_jobs"];

test("pure: production 0009 is additive, grants nothing, pins search_path, revokes every callable function and keeps every guard ENABLE ALWAYS", () => {
  const sql = strip(UP());
  assert.doesNotMatch(noLiterals(sql), /\b(GRANT|CREATE\s+(ROLE|USER|EXTENSION)|OWNER\s+TO|ALTER\s+FUNCTION|CREATE\s+OR\s+REPLACE|DROP|TRUNCATE\s+vynvori)\b/i);
  assert.doesNotMatch(noLiterals(sql), /\b(UPDATE\s+vynvori_\w+\.\w+\s+SET|DELETE\s+FROM)\b/i, "a job moves only through 0004's apply_production_transition");
  assert.doesNotMatch(noLiterals(sql), /INSERT\s+INTO\s+vynvori_(composition|identity|ledger|commerce|support)/i);
  assert.deepEqual([...sql.matchAll(/CREATE TABLE vynvori_production\.(\w+)/g)].map(m => m[1]), NEW_TABLES);
  assert.equal([...sql.matchAll(/SECURITY DEFINER/g)].length, DEFINERS.length);
  assert.equal([...sql.matchAll(/READ_COMMITTED_REQUIRED/g)].length, 3, "every public writer refuses a snapshot older than its job lock");
  for (const body of sql.split(/CREATE FUNCTION/).slice(1)) assert.match(body, /SET search_path = pg_catalog, pg_temp/);
  for (const fn of [...DEFINERS, "medusa_fulfilment_active", "shipment_reconciled"]) assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION vynvori_production\\.${fn}\\([^)]*\\) FROM PUBLIC`), fn);
  const always = new Set([...sql.matchAll(/ENABLE ALWAYS TRIGGER (\w+)/g)].map(m => m[1])), triggers = [...sql.matchAll(/CREATE TRIGGER (\w+)/g)].map(m => m[1]!);
  assert.equal(triggers.length, 7, "three guards on each table and one on production_jobs");
  for (const trigger of triggers) assert.ok(always.has(trigger), trigger);
  assert.ok(triggers.includes("production_jobs_update_fulfilment"), "sorts after production_jobs_update, so 0004's own guard answers first");
});

test("pure: the 0009 rollback is one guarded block that refuses on evidence or moved jobs and drops exactly what 0009 created", () => {
  const down = strip(DOWN()), up = strip(UP());
  assert.equal([...down.matchAll(/^DO \$rollback\$/gm)].length, 1);
  for (const text of [/pg_advisory_xact_lock\(742110, 6\)/, /a later production migration is still applied/, /fulfilment evidence rows exist/, /jobs were moved by 0009 commands/]) assert.match(down, text);
  assert.doesNotMatch(noLiterals(down), /\b(CASCADE|GRANT|TRUNCATE)\b/i);
  const names = (sql: string, verb: string) => [...new Set([...sql.matchAll(new RegExp(`${verb} (?:TABLE|FUNCTION) vynvori_production\\.(\\w+)`, "g"))].map(m => m[1]))].sort();
  assert.deepEqual(names(down, "DROP"), names(up, "CREATE"));
});

test("pure: the plan pins 0009; the store never writes a table, reads the environment or calls a transition; refusals are typed", () => {
  assert.equal(productionMigrationPlan().plan.migrations.find(m => m.file === FILE)?.sha256, sha(UP()));
  const code = read("../src/fulfilment-store.ts").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(code, /\b(INSERT\s+INTO|UPDATE\s+vynvori|DELETE\s+FROM)\b|process\.env|apply_production_transition|settle_shipment_state/i);
  const mapped = (error: unknown) => { try { mapFulfilmentError(error); } catch (e) { return e; } return undefined; };
  for (const known of FULFILMENT_REFUSAL_CODES.filter(c => c !== "NOT_FOUND")) assert.equal((mapped({ code: "23514", message: known }) as FulfilmentError).code, known);
  assert.equal((mapped({ code: "P0002", message: "NOT_FOUND" }) as FulfilmentError).code, "NOT_FOUND");
  assert.equal((mapped({ code: "23514", message: "some check" }) as FulfilmentError).code, "INPUT_INVALID");
  const outage = Object.assign(new Error("connection terminated"), { code: "57P01" });
  assert.equal(mapped(outage), outage, "an outage is never turned into a refusal");
});

test("pure: malformed input is refused before the database is asked", async () => {
  const db = { query: async () => { throw new Error("the database must not be reached"); } };
  const good = { eventId: "carrier-event-1", storefrontId: "vynvori", releaseId: randomUUID(), occurredAt: "2026-01-01T00:00:00.000Z", source: "carrier" as const, status: "handed_over" as const, trackingRef: "TRACK-1" };
  const code = async (over: object) => { try { await recordShipmentEvidence(db as never, { ...good, ...over } as never); } catch (e) { return (e as FulfilmentError).code; } return "none"; };
  assert.equal(await code({ releaseId: "x" }), "NOT_FOUND");
  assert.equal(await code({ storefrontId: "UPPER" }), "NOT_FOUND");
  for (const over of [{ eventId: "a b" }, { occurredAt: "never" }, { status: "shipped" }, { trackingRef: null }, { trackingRef: "a/b" }, { source: "customer" }, { source: "medusa", status: "handed_over", medusaFulfillmentId: "ful_1", trackingRef: null },
    { source: "medusa", status: "created", medusaFulfillmentId: "ful_1", trackingRef: "T1" }, { source: "medusa", status: "created", medusaFulfillmentId: "", trackingRef: null },
    { source: "medusa", status: "shipped", medusaFulfillmentId: "ful_1", trackingRef: null }]) assert.equal(await code(over), "INPUT_INVALID", JSON.stringify(over));
});

// ---- PostgreSQL -------------------------------------------------------------------------------------------------------------------------------
const skip = productionTarget.skip ? "no PostgreSQL URL (NOT_RUN; counts only in CI db-integration)" : false;
const refused = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (e: unknown) => e instanceof FulfilmentError && e.code === code, code);
const now = () => new Date().toISOString();

test("PostgreSQL: fulfilment sync, two-source shipping evidence, staff steps and D9 reversal (production 0009)", { skip }, async t => {
  const client = await freshProduction("fulfilment");
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  const { pool } = await productionPool("fulfilment", "standard");
  const outsider = "m5_fulfilment_outsider";
  try {
    await t.test("rollback: up, down, up on an empty store; journal row and the extra guard removed", async () => {
      const present = async () => Number((await q("SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='vynvori_production' AND c.relname = ANY($1)", [NEW_TABLES])).rows[0].n)
        + Number((await q("SELECT count(*)::int AS n FROM pg_trigger WHERE tgname='production_jobs_update_fulfilment'")).rows[0].n);
      assert.equal(await present(), 3);
      await q(DOWN());
      assert.equal(await present(), 0);
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production_migrations.applied WHERE file=$1", [FILE])).rows[0].n, 0);
      assert.equal((await applyProductionMigrations(client, { database: productionDatabaseFor("fulfilment"), role: "synthetic", planSha256: productionMigrationPlan().digest })).applied, 1);
      assert.equal(await present(), 3);
    });

    const world: World = await seedWorld(client);
    const operator = { actorUserId: world.operator, actorRole: "fulfilment_operator" };
    const released = async () => {
      const job = await jobAwaitingQa(client, world), s = (await getProductionJob(client, job.job))!;
      await recordQaDecision(client, { stepUpMaxAgeSeconds: SYNTHETIC_STEP_UP_MAX_AGE_SECONDS }, {
        decisionId: randomUUID(), jobId: job.job, actorUserId: world.reviewerA, roleSnapshot: "qa_reviewer", stepUpAt: now(), proofSha256: s.proofSha256!, masterSha256: s.masterSha256!,
        printProfileId: "synthetic-s6", printProfileVersion: job.comp.profileVersion, compositionVersionId: job.comp.version, sceneSha256: job.comp.sceneSha,
        rights: { outcome: "cleared", storefrontShown: "vynvori" }, decision: "approved", reason: null, evidenceRefs: ["evidence-1"],
      });
      const c = await pool.connect();
      try {
        const r = await releaseToPartner(c, releaseDeps(), { releaseId: randomUUID(), jobId: job.job, idempotencyKey: "release-" + job.job, partnerRef: "partner-synthetic", ...operator, stepUpAt: now() });
        return { ...job, releaseId: r.releaseId, fulfilment: "ful_" + job.job.replaceAll("-", ""), tracking: "TRK-" + job.job.slice(0, 8) };
      } finally { c.release(); }
    };
    type Released = Awaited<ReturnType<typeof released>>;
    const state = async (job: Released) => (await getProductionJob(client, job.job))!.state;
    const history = async (job: Released) => (await q("SELECT to_state FROM vynvori_production.production_job_transitions WHERE production_job_id=$1 ORDER BY id", [job.job])).rows.map(r => String(r.to_state));
    const partner = (job: Released, kind: "acknowledgement" | "printed_proof_photo" | "packing") =>
      recordPartnerEvidence(client, { evidenceId: randomUUID(), jobId: job.job, kind, evidenceRef: `${kind}-1`, evidenceSha256: kind === "printed_proof_photo" ? sha(job.job) : null, source: "staff", ...operator });
    const step = (job: Released, to: StaffFulfilmentStep, over: object = {}) => advanceFulfilment(client, { jobId: job.job, to, ...operator, evidenceRef: `staff-${to}`, ...over });
    const at = { storefrontId: "vynvori", occurredAt: "2026-01-02T00:00:00.000Z" };
    type Db = Parameters<typeof recordShipmentEvidence>[0];
    const medusa = (job: Released, status: MedusaFulfilmentStatus, over: object = {}, db: Db = client) => recordShipmentEvidence(db, {
      source: "medusa", eventId: `${status}:${job.fulfilment}`, ...at, releaseId: job.releaseId, status, medusaFulfillmentId: job.fulfilment, trackingRef: status === "shipped" ? job.tracking : null, ...over } as never);
    const carrier = (job: Released, status: CarrierStatus, over: object = {}, db: Db = client) => recordShipmentEvidence(db, {
      source: "carrier", eventId: `${status}:${job.tracking}`, ...at, releaseId: job.releaseId, status, trackingRef: job.tracking, ...over } as never);
    /** Through dispatch, acknowledgement and every staff step. */
    const upTo = async (target: StaffFulfilmentStep) => {
      const job = await released(), dispatch = await beginPartnerDispatch(client, { dispatchId: randomUUID(), jobId: job.job });
      await recordPartnerDispatchOutcome(client, dispatch.dispatchId, { outcome: "accepted", partnerAckRef: "ack-1" });
      await step(job, "printing"); if (target === "printing") return job;
      await partner(job, "printed_proof_photo"); await step(job, "printed"); if (target === "printed") return job;
      await partner(job, "packing"); await step(job, "packed"); if (target === "packed") return job;
      await medusa(job, "created"); await step(job, "awaiting_dispatch");
      return job;
    };

    await t.test("rollback refuses a store without evidence once a command moved a job", async () => {
      const job = await released();
      assert.equal((await reverseReleasedJobs(client, { medusaOrderId: (await q("SELECT medusa_order_id FROM vynvori_production.production_jobs WHERE id=$1", [job.job])).rows[0].medusa_order_id, reason: "ORDER_CANCELED", evidenceRef: "evidence-1" })).moved, 1);
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production.shipment_evidence")).rows[0].n, 0);
      await assert.rejects(q(DOWN()), /refusing rollback: jobs were moved by 0009 commands/);
    });

    await t.test("a hold stops a staff step for every writer, the owner of the tables included; a replayed last step returns where the job is", async () => {
      const job = await released(), dispatch = await beginPartnerDispatch(client, { dispatchId: randomUUID(), jobId: job.job });
      await recordPartnerDispatchOutcome(client, dispatch.dispatchId, { outcome: "accepted", partnerAckRef: "ack-1" });
      const holdId = randomUUID(), hold = { holdId, target: { scope: "job", jobId: job.job }, reasonCode: "IP_COMPLAINT", evidenceRef: "case-1", ...operator } as const;
      await placeHold(client, hold);
      await assert.rejects(q("UPDATE vynvori_production.production_jobs SET state='printing' WHERE id=$1", [job.job]), /no active hold/);
      await liftHold(client, { holdId, ...operator, reasonCode: "RESOLVED", evidenceRef: "case-1-closed" });
      assert.equal(await step(job, "printing"), "printing", "the same step goes through once the hold is lifted");
      const far = await upTo("awaiting_dispatch"); await carrier(far, "handed_over"); await medusa(far, "shipped");
      assert.equal(await state(far), "shipped"); assert.equal(await step(far, "awaiting_dispatch"), "shipped"); assert.equal(await state(far), "shipped");
    });

    await t.test("staff steps: each needs its own evidence, in order; replay returns the state; owner and other roles are refused", async () => {
      const job = await released();
      await refused(step(job, "printing"), "EVIDENCE_REQUIRED");
      await refused(step(job, "printed"), "STATE_CONFLICT");
      await partner(job, "acknowledgement");
      await refused(step(job, "printing", { actorUserId: world.owner, actorRole: "administrator" }), "ACTOR_NOT_ALLOWED");
      await refused(step(job, "printing", { actorRole: "qa_reviewer" }), "ACTOR_NOT_ALLOWED");
      assert.equal(await step(job, "printing"), "printing");
      assert.equal(await step(job, "printing"), "printing", "a replay changes nothing");
      await refused(step(job, "printed"), "EVIDENCE_REQUIRED");
      await partner(job, "printed_proof_photo");
      assert.equal(await step(job, "printed"), "printed");
      await refused(step(job, "packed"), "EVIDENCE_REQUIRED");
      await partner(job, "packing");
      assert.equal(await step(job, "packed"), "packed");
      await refused(step(job, "awaiting_dispatch"), "EVIDENCE_REQUIRED"); // no Medusa fulfilment seen yet
      await medusa(job, "created");
      assert.equal(await step(job, "awaiting_dispatch"), "awaiting_dispatch");
      await refused(step(job, "printing"), "STATE_CONFLICT"); // never backwards
      await refused(advanceFulfilment(client, { jobId: randomUUID(), to: "printing", ...operator, evidenceRef: "x" }), "NOT_FOUND");
      assert.deepEqual((await history(job)).slice(-4), ["printing", "printed", "packed", "awaiting_dispatch"]);
    });

    await t.test("an active hold refuses a staff step and does not hide a fact", async () => {
      const job = await upTo("printing"), holdId = randomUUID();
      await partner(job, "printed_proof_photo");
      await placeHold(client, { holdId, target: { scope: "job", jobId: job.job }, reasonCode: "IP_COMPLAINT", evidenceRef: "case-1", ...operator });
      await refused(step(job, "printed"), "ON_HOLD");
      assert.equal((await getFulfilmentRelease(client, "vynvori", job.releaseId))!.onHold, true);
      assert.equal((await medusa(job, "created")).created, true);
      await liftHold(client, { holdId, ...operator, reasonCode: "RESOLVED", evidenceRef: "case-1-closed" });
      assert.equal(await step(job, "printed"), "printed");
    });

    await t.test("shipped needs the carrier AND Medusa on one tracking reference; delivered needs both deliveries", async () => {
      const job = await upTo("awaiting_dispatch");
      assert.deepEqual(await carrier(job, "handed_over"), { created: true, state: "awaiting_dispatch" });
      assert.equal((await medusa(job, "shipped", { trackingRef: "OTHER-1", eventId: "shipped-other" })).state, "awaiting_dispatch", "another parcel's number proves nothing");
      assert.equal((await medusa(job, "shipped")).state, "shipped");
      assert.equal((await carrier(job, "delivered")).state, "shipped", "the carrier alone never delivers");
      assert.equal((await medusa(job, "delivered")).state, "delivered");
      const other = await upTo("awaiting_dispatch");
      assert.equal((await medusa(other, "shipped")).state, "awaiting_dispatch", "Medusa alone never ships");
      assert.equal((await carrier(other, "delivery_problem")).state, "awaiting_dispatch", "a problem report is not a hand-over");
      assert.equal((await carrier(other, "in_transit")).state, "shipped");
      assert.equal((await medusa(other, "delivered")).state, "shipped", "Medusa alone never delivers");
    });

    await t.test("out of order: every fact before the staff steps is kept and applied once, when the last step is recorded", async () => {
      const job = await upTo("packed");
      for (const status of ["delivered", "in_transit", "handed_over"] as const) assert.equal((await carrier(job, status)).state, "packed");
      for (const status of ["delivered", "shipped", "created"] as const) assert.equal((await medusa(job, status)).state, "packed");
      assert.equal(await step(job, "awaiting_dispatch"), "delivered");
      assert.deepEqual((await history(job)).slice(-3), ["awaiting_dispatch", "shipped", "delivered"], "no state is skipped in the history");
    });

    await t.test("a stale or late carrier status is stored and cannot regress a delivery", async () => {
      const job = await upTo("awaiting_dispatch");
      await carrier(job, "delivered"); await medusa(job, "shipped");
      assert.equal((await medusa(job, "delivered")).state, "delivered");
      const before = await history(job);
      for (const status of ["in_transit", "handed_over", "delivery_problem"] as const) assert.deepEqual(await carrier(job, status, { occurredAt: "2025-12-31T00:00:00.000Z" }), { created: true, state: "delivered" });
      assert.deepEqual(await medusa(job, "canceled"), { created: true, state: "delivered" }, "delivered is terminal");
      assert.deepEqual(await history(job), before);
    });

    await t.test("dedupe: an identical event is a no-op, the same id with other content is refused, also when copies arrive at once", async () => {
      const job = await upTo("awaiting_dispatch"), other = await released();
      assert.equal((await carrier(job, "handed_over")).created, true);
      assert.equal((await carrier(job, "handed_over")).created, false);
      await refused(carrier(job, "handed_over", { trackingRef: "OTHER-2" }), "REPLAY_CONTENT_MISMATCH");
      await refused(carrier(job, "handed_over", { occurredAt: "2026-01-03T00:00:00.000Z" }), "REPLAY_CONTENT_MISMATCH");
      await refused(carrier(other, "handed_over", { eventId: `handed_over:${job.tracking}` }), "REPLAY_CONTENT_MISMATCH"); // another release
      const results = await Promise.all(Array.from({ length: 4 }, () => carrier(job, "in_transit", {}, pool)));
      assert.equal(results.filter(r => r.created).length, 1);
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production.shipment_evidence WHERE release_id=$1", [job.releaseId])).rows[0].n, 3);
    });

    await t.test("one release has one Medusa fulfilment, and one fulfilment one release; another brand's release does not exist", async () => {
      const job = await released(), other = await released();
      await medusa(job, "created");
      await refused(medusa(job, "created", { medusaFulfillmentId: "ful_second", eventId: "created:ful_second" }), "FULFILMENT_CONFLICT");
      await refused(medusa(other, "created", { medusaFulfillmentId: job.fulfilment, eventId: "created-again" }), "FULFILMENT_CONFLICT");
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production.fulfilment_sync_events WHERE source_event_id IN ('created:ful_second','created-again')")).rows[0].n, 0, "a refused event leaves nothing, so a corrected one can follow");
      await refused(carrier(job, "handed_over", { storefrontId: "memeskins" }), "NOT_FOUND");
      await refused(carrier(job, "handed_over", { releaseId: randomUUID() }), "NOT_FOUND");
      assert.equal(await getFulfilmentRelease(client, "memeskins", job.releaseId), null);
    });

    await t.test("D9: a refund, cancel or dispute stops a released job at any step; repeats are safe; delivered and unreleased jobs are not moved", async () => {
      for (const [reason, target] of [["PAYMENT_PARTIALLY_REFUNDED", "printing"], ["ORDER_CANCELED", "packed"], ["PAYMENT_DISPUTED", "awaiting_dispatch"]] as const) {
        const job = await upTo(target), input = { medusaOrderId: job.order, reason, evidenceRef: `medusa-order:${job.order}` };
        assert.deepEqual(await reverseReleasedJobs(client, input), { moved: 1, alreadyStopped: 0, delivered: 0 });
        assert.equal(await state(job), "production_exception");
        assert.deepEqual(await reverseReleasedJobs(client, input), { moved: 0, alreadyStopped: 1, delivered: 0 });
        assert.equal((await q("SELECT reason FROM vynvori_production.production_job_transitions WHERE production_job_id=$1 ORDER BY id DESC LIMIT 1", [job.job])).rows[0].reason, reason);
        // The parcel may still travel: the facts are kept, the job stays stopped and no staff step continues it.
        assert.equal((await carrier(job, "handed_over")).state, "production_exception");
        await refused(step(job, "printed"), "STATE_CONFLICT");
      }
      const shipped = await upTo("awaiting_dispatch");
      await carrier(shipped, "handed_over"); await medusa(shipped, "shipped");
      assert.equal((await reverseReleasedJobs(client, { medusaOrderId: shipped.order, reason: "PAYMENT_REFUNDED", evidenceRef: "refund-1" })).moved, 1, "a late refund while the parcel travels");
      await carrier(shipped, "delivered");
      assert.equal((await medusa(shipped, "delivered")).state, "production_exception");
      const done = await upTo("awaiting_dispatch");
      await carrier(done, "delivered"); await medusa(done, "shipped"); await medusa(done, "delivered");
      assert.deepEqual(await reverseReleasedJobs(client, { medusaOrderId: done.order, reason: "PAYMENT_REFUNDED", evidenceRef: "refund-2" }), { moved: 0, alreadyStopped: 0, delivered: 1 });
      assert.equal(await state(done), "delivered");
      const waiting = await jobAwaitingQa(client, world);
      assert.deepEqual(await reverseReleasedJobs(client, { medusaOrderId: waiting.order, reason: "PAYMENT_REFUNDED", evidenceRef: "refund-3" }), { moved: 0, alreadyStopped: 0, delivered: 0 });
      assert.equal((await getProductionJob(client, waiting.job))!.state, "awaiting_human_qa");
      await refused(reverseReleasedJobs(client, { medusaOrderId: done.order, reason: "BECAUSE" as never, evidenceRef: "x" }), "REASON_REQUIRED");
    });

    await t.test("a fulfilment cancelled in Medusa stops the job", async () => {
      const job = await upTo("awaiting_dispatch");
      assert.equal((await medusa(job, "canceled")).state, "production_exception");
      const early = await upTo("packed");
      await medusa(early, "created");
      assert.equal((await medusa(early, "canceled")).state, "production_exception");
    });

    await t.test("a refund racing a shipment always ends stopped, once", async () => {
      const job = await upTo("awaiting_dispatch");
      await carrier(job, "handed_over");
      const [, reversal] = await Promise.all([medusa(job, "shipped", {}, pool), reverseReleasedJobs(pool, { medusaOrderId: job.order, reason: "PAYMENT_REFUNDED", evidenceRef: "refund-race" })]);
      assert.equal(reversal.moved, 1);
      assert.equal(await state(job), "production_exception");
      const states = await history(job);
      assert.equal(states.at(-1), "production_exception");
      assert.equal(states.filter(s => s === "production_exception").length, 1);
    });

    await t.test("open releases: this brand's unfinished releases only, in pages, with the carrier's tracking references", async () => {
      const job = await upTo("awaiting_dispatch");
      await carrier(job, "handed_over"); await carrier(job, "delivered", { trackingRef: "SECOND-1", eventId: "second-parcel" });
      const all = await openFulfilmentReleases(client, "vynvori", 500, null), mine = all.find(r => r.releaseId === job.releaseId)!;
      assert.deepEqual([[...mine.shippedTrackingRefs].sort(), mine.deliveredTrackingRefs], [["SECOND-1", job.tracking].sort(), ["SECOND-1"]]);
      assert.match(mine.releasedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      assert.ok(all.every(r => r.state !== "delivered" && r.state !== "production_exception"));
      const paged: string[] = [];
      let after: string | null = null;
      while (true) {
        const page: Awaited<ReturnType<typeof openFulfilmentReleases>> = await openFulfilmentReleases(client, "vynvori", 2, after);
        paged.push(...page.map(r => r.releaseId));
        if (page.length < 2) break;
        after = page.at(-1)!.releaseId;
      }
      assert.deepEqual(paged, all.map(r => r.releaseId));
      assert.deepEqual(await openFulfilmentReleases(client, "memeskins", 500, null), []);
      await refused(openFulfilmentReleases(client, "vynvori", 0, null), "INPUT_INVALID");
    });

    await t.test("owner probes: no writer invents a shipment, evidence is append-only, and a missing command fails closed", async () => {
      const job = await upTo("awaiting_dispatch"), force = (id: string, to: string) => q("UPDATE vynvori_production.production_jobs SET state=$2 WHERE id=$1", [id, to]), forge = () => force(job.job, "shipped");
      for (const [at, to] of [[await released(), "printing"], [await upTo("printing"), "printed"], [await upTo("printed"), "packed"], [await upTo("packed"), "awaiting_dispatch"]] as const) await assert.rejects(force(at.job, to), /needs its recorded evidence/, to);
      const parcel = await upTo("awaiting_dispatch");
      await carrier(parcel, "delivered"); await medusa(parcel, "shipped");
      await assert.rejects(force(parcel.job, "delivered"), /needs its recorded evidence/, "delivered without Medusa's delivery");
      await assert.rejects(q("SELECT * FROM vynvori_production.record_shipment_evidence('medusa','no-tracking','vynvori',$1,'shipped',$2,NULL,now())", [job.releaseId, job.fulfilment]), /shipment_evidence_shape/);
      await assert.rejects(forge(), /needs its recorded evidence/);
      await q("BEGIN");
      try { await q("SET LOCAL session_replication_role = replica"); await assert.rejects(forge(), /needs its recorded evidence/); } finally { await q("ROLLBACK"); }
      await assert.rejects(q("UPDATE vynvori_production.shipment_evidence SET status='delivered'"));
      await assert.rejects(q("DELETE FROM vynvori_production.fulfilment_sync_events"));
      for (const table of NEW_TABLES) await assert.rejects(q(`TRUNCATE vynvori_production.${table} CASCADE`));
      const enabled = (await q(`SELECT DISTINCT t.tgenabled FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
                                WHERE n.nspname='vynvori_production' AND (c.relname = ANY($1) OR t.tgname='production_jobs_update_fulfilment') AND NOT t.tgisinternal`, [NEW_TABLES])).rows.map(r => r.tgenabled);
      assert.deepEqual(enabled, ["A"]);
      await q("BEGIN");
      try {
        await q("ALTER FUNCTION vynvori_production.record_shipment_evidence(text,text,text,uuid,text,text,text,timestamptz) RENAME TO record_shipment_evidence_gone");
        await assert.rejects(q("SELECT * FROM vynvori_production.record_shipment_evidence_gone('carrier','gone-1','vynvori',$1,'handed_over',NULL,'T-1',now())", [job.releaseId]), /only its production command/);
      } finally { await q("ROLLBACK"); }
    });

    await t.test("an outsider role with table grants cannot write a row or execute a command; a repeatable-read transaction is refused", async () => {
      const job = await released();
      await q(`CREATE ROLE ${outsider} NOLOGIN`);
      await q(`GRANT USAGE ON SCHEMA vynvori_production TO ${outsider}`);
      await q(`GRANT INSERT, UPDATE, DELETE, SELECT ON ALL TABLES IN SCHEMA vynvori_production TO ${outsider}`);
      const as = async (sql: string, values: unknown[] = []) => { await q("BEGIN"); try { await q(`SET LOCAL ROLE ${outsider}`); await q(sql, values); } finally { await q("ROLLBACK"); } };
      await assert.rejects(as("INSERT INTO vynvori_production.fulfilment_sync_events(source,source_event_id,release_id,production_job_id,content_sha256) VALUES('carrier','forged-1',$1,$2,$3)", [job.releaseId, job.job, "a".repeat(64)]), /only its production command|permission denied/);
      await assert.rejects(as("SELECT * FROM vynvori_production.record_shipment_evidence('carrier','forged-2','vynvori',$1,'delivered',NULL,'T-1',now())", [job.releaseId]), /permission denied for function/);
      await assert.rejects(as("SELECT vynvori_production.settle_shipment_state($1,'x')", [job.job]), /permission denied for function/);
      await assert.rejects(as("SELECT vynvori_production.advance_production_fulfilment($1,'printing',$2,'administrator','x')", [job.job, world.operator]), /permission denied for function/);
      await assert.rejects(as("SELECT * FROM vynvori_production.reverse_released_jobs($1,'ORDER_CANCELED','x')", [job.order]), /permission denied for function/);
      await q("BEGIN ISOLATION LEVEL REPEATABLE READ");
      try { await refused(carrier(job, "handed_over"), "READ_COMMITTED_REQUIRED"); } finally { await q("ROLLBACK"); }
    });

    await t.test("rollback refuses once evidence rows exist and drops nothing", async () => {
      await assert.rejects(q(DOWN()), /refusing rollback: fulfilment evidence rows exist/);
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production_migrations.applied WHERE file=$1", [FILE])).rows[0].n, 1);
    });
  } finally {
    await pool.end();
    await q(`DROP OWNED BY ${outsider}`).catch(() => undefined);
    await q(`DROP ROLE IF EXISTS ${outsider}`).catch(() => undefined);
    await client.end();
    await dropProduction("fulfilment");
  }
});
