import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { auTable } from "../../commerce/tests/shipping-fixtures";
import { evaluateAuBatch, toBatchDecision } from "../../commerce/src/shipping-consolidation";
import { parseShippingRateTable, type AuRateTableV1 } from "../../commerce/src/shipping-rates";
import { liftHold, placeHold } from "../src/production-holds";
import {
  attachShippingBatchLine, detachShippingBatchLine, getShippingBatchManifest, listAttachedLinesForEvaluation, openShippingBatch, recordShippingCustomerDecision,
  recordShippingTracking, settleShippingBatch, type BatchDecisionInput,
} from "../src/shipping-batches";
import { ShippingStoreError, createShippingRateTable, getShippingRateTable, revokeShippingRateTable } from "../src/shipping-tables";
import { dropProduction, freshProduction, productionTarget } from "./production-fixture";
import { seedWorld, type World } from "./production-jobs-fixture";
import { IN, approvedTable, auPayload, flagClosed, flagOpen, lineInput, seedShippingPeople, setJobState, shippableJob } from "./shipping-fixture";

// M5 S13 (ADR-0031 S13 addendum): production 0006, Australian consolidation batches and the per-customer chain of custody. Every id, hash,
// time and figure below is SYNTHETIC. The PostgreSQL group skips locally (NOT_RUN) and counts only when CI `db-integration` runs it.
const skip = productionTarget.skip ? "no PostgreSQL URL (NOT_RUN; counts only in CI db-integration)" : false;
const refused = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (e: unknown) => e instanceof ShippingStoreError && e.code === code, code);
const BRAND = "vynvori";

test("PostgreSQL: Australian batches, attach, settle, tracking and customer decisions (production 0006)", { skip }, async t => {
  const client = await freshProduction("shipping_batches");
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  const outsider = "m5_ship_batches_outsider";
  try {
    const world: World = await seedWorld(client);
    const people = await seedShippingPeople(client);
    const ops = { actorUserId: people.operator, actorRole: "fulfilment_operator" };
    const open = (batchId: string, over: Record<string, unknown> = {}, flag = flagOpen) => openShippingBatch(client, flag, { batchId, storefrontId: BRAND, ...ops, ...over } as never);
    const attach = (input: ReturnType<typeof lineInput>, flag = flagOpen) => attachShippingBatchLine(client, flag, input as never);
    const settle = (batchId: string, decision: BatchDecisionInput | Record<string, unknown>, flag = flagOpen, actor: Record<string, unknown> = ops) => settleShippingBatch(client, flag, { batchId, decision, ...actor } as never);
    const lineRow = async (lineId: string) => (await q("SELECT * FROM vynvori_production.shipping_batch_lines WHERE id=$1", [lineId])).rows[0];

    await t.test("no active Australian table: the region is closed (nothing opens, even with the flag open); a closed, throwing or non-boolean flag closes it too", async () => {
      await refused(open(randomUUID()), "REGION_CLOSED");
      const first = await approvedTable(client, people, BRAND, "AU");
      await refused(open(randomUUID(), {}, flagClosed), "FLAG_CLOSED");
      await refused(open(randomUUID(), {}, { australiaBatchEnabled: () => { throw new Error("registry unavailable"); } }), "FLAG_CLOSED");
      await refused(open(randomUUID(), {}, { australiaBatchEnabled: () => "true" as never }), "FLAG_CLOSED");
      await refused(open(randomUUID(), { actorRole: "qa_reviewer" }), "INPUT_INVALID");
      await refused(open(randomUUID(), { storefrontId: "another" }), "REGION_CLOSED");
      assert.equal((await getShippingRateTable(client, first.tableId))!.approvalStatus, "approved");
    });

    const table = String((await q("SELECT id FROM vynvori_production.shipping_rate_tables WHERE storefront_id=$1 AND region='AU'", [BRAND])).rows[0].id);

    await t.test("open: one open batch per brand; replay is a no-op; the same id with another actor is refused; a batch is never deleted", async () => {
      const batch = randomUUID();
      assert.equal(await open(batch), true);
      assert.equal(await open(batch), false);
      await refused(open(batch, { actorUserId: people.adminA, actorRole: "administrator" }), "REPLAY_CONTENT_MISMATCH");
      await refused(open(randomUUID()), "STATE_CONFLICT");
      await assert.rejects(q("DELETE FROM vynvori_production.shipping_batches WHERE id=$1", [batch]));
    });

    const batchId = String((await q("SELECT id FROM vynvori_production.shipping_batches WHERE state='open'")).rows[0].id);

    await t.test("attach: refusals leave nothing behind", async () => {
      const printed = await shippableJob(client, world);
      const base = (over: Record<string, unknown> = {}, job = printed) => lineInput(people, batchId, job.job, table, over);
      await refused(attach(base({ actorUserId: world.owner })), "ACTOR_NOT_ALLOWED"); // the customer never moves their own parcel
      await refused(attach(base(), flagClosed), "FLAG_CLOSED");
      await refused(attach(base({ jobId: randomUUID() })), "NOT_FOUND");
      await refused(attach(base({ batchId: randomUUID() })), "NOT_FOUND");
      for (const state of ["pending_asset_verification", "production_exception"] as const) await refused(attach(base({}, await shippableJob(client, world, state))), "JOB_STATE_INVALID");
      await refused(attach(base({ currency: "USD" })), "BINDING_INVALID");
      await refused(attach(base({ quotedRateTableId: randomUUID() })), "BINDING_INVALID");
      const draft = await createShippingRateTable(client, { tableId: randomUUID(), storefrontId: BRAND, region: "AU", payload: auPayload({ minimumBatchLines: 9 }), source: "synthetic-quote-9", effectiveFrom: IN(-1), expiresAt: IN(24), actorUserId: people.author, actorRole: "fulfilment_operator" });
      await refused(attach(base({ quotedRateTableId: draft.tableId })), "BINDING_INVALID");
      await refused(attach(base({ customsDocumentRefs: [] })), "INPUT_INVALID");
      await refused(attach(base({ customsDocumentRefs: ["has spaces"] })), "INPUT_INVALID");
      await refused(attach(base({ declaredValueMinor: 0 })), "INPUT_INVALID");
      await refused(attach(base({ waitCeilingAt: IN(30), promisedDeliveryBy: IN(10) })), "INPUT_INVALID");
      await placeHold(client, { holdId: randomUUID(), target: { scope: "job", jobId: printed.job }, reasonCode: "SYNTHETIC_HOLD", evidenceRef: "ev-hold-1", ...ops });
      await refused(attach(base()), "ON_HOLD");
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production.shipping_batch_lines WHERE production_job_id=$1", [printed.job])).rows[0].n, 0);
    });

    await t.test("attach: a printed and a packed job join; custody facts come from the job, not the caller; replay is a no-op; one line per job, ever", async () => {
      const printed = await shippableJob(client, world), packed = await shippableJob(client, world, "packed");
      const first = lineInput(people, batchId, printed.job, table), second = lineInput(people, batchId, packed.job, table);
      assert.equal(await attach(first), true);
      assert.equal(await attach(first), false, "replay");
      assert.equal(await attach(second), true);
      await refused(attach({ ...first, declaredValueMinor: 5001 }), "REPLAY_CONTENT_MISMATCH");
      await refused(attach({ ...first, lineId: randomUUID() }), "INPUT_INVALID"); // a job has at most one line
      const row = await lineRow(first.lineId);
      assert.deepEqual([row.medusa_order_id, row.medusa_line_item_id, row.owner_user_id, row.storefront_id, row.line_state], [printed.order, "line_1", world.owner, BRAND, "attached"]);
      assert.deepEqual(row.customs_document_refs, first.customsDocumentRefs);
      assert.equal((await q("SELECT payload->>'rateTableId' AS t FROM vynvori_production.shipping_batch_line_events WHERE line_id=$1 AND event='attached'", [first.lineId])).rows[0].t, table);
      const listed = await listAttachedLinesForEvaluation(client, batchId);
      assert.equal(listed.length, 2);
      assert.deepEqual(listed.find(l => l.lineId === first.lineId)!.parcel, { weightGrams: 400, lengthMm: 300, widthMm: 200, heightMm: 20, declaredValueMinor: 5000 });
    });

    await t.test("detach: an attached line leaves an open batch with its history kept; replay is a no-op; unknown or wrongly reasoned calls are refused", async () => {
      const job = await shippableJob(client, world);
      const input = lineInput(people, batchId, job.job, table);
      await attach(input);
      const detach = (over: Record<string, unknown> = {}) => detachShippingBatchLine(client, { lineId: input.lineId, reasonCode: "ORDER_CANCELLED", evidenceRef: "ev-detach-1", ...ops, ...over } as never);
      await refused(detach({ lineId: randomUUID() }), "NOT_FOUND");
      await refused(detach({ reasonCode: "lowercase" }), "INPUT_INVALID");
      await refused(detach({ actorRole: "qa_reviewer" }), "INPUT_INVALID");
      assert.equal(await detach(), true);
      assert.equal(await detach(), false);
      assert.equal((await lineRow(input.lineId)).line_state, "removed");
      assert.deepEqual((await q("SELECT event FROM vynvori_production.shipping_batch_line_events WHERE line_id=$1 ORDER BY id", [input.lineId])).rows.map(r => r.event), ["attached", "removed"]);
      assert.ok(!(await listAttachedLinesForEvaluation(client, batchId)).some(l => l.lineId === input.lineId));
      await refused(attach(lineInput(people, batchId, job.job, table)), "INPUT_INVALID");
    });

    await t.test("settle (threshold): table, line set, trigger, job state and holds are all checked; then one frozen manifest and the per-customer chain of custody", async () => {
      const active = (await getShippingRateTable(client, table))!;
      const decisionFor = (lines: string[], over: Record<string, unknown> = {}) => ({
        schemaVersion: "shipping-batch-decision.v1", trigger: "threshold", tableId: active.tableId, tableSha256: active.payloadSha256, evaluatedAt: new Date().toISOString(),
        dispatchLineIds: lines.slice(0, 2), directLines: lines.slice(2).map(lineId => ({ lineId, bandId: "direct-a", costMinor: 1, etaLatest: IN(100), reason: "CHEAPER_DIRECT" })), consentLines: [], ...over,
      });
      const attached = async () => (await listAttachedLinesForEvaluation(client, batchId)).map(l => l.lineId);
      // Two lines are attached from the earlier tests (printed + packed): below the table's own minimum.
      const two = await attached();
      assert.equal(two.length, 2);
      await refused(settle(batchId, { ...decisionFor(two), dispatchLineIds: two, directLines: [] }), "TRIGGER_NOT_MET");
      await attach(lineInput(people, batchId, (await shippableJob(client, world)).job, table));
      const all = await attached();
      assert.equal(all.length, 3);
      const good = decisionFor(all);
      await refused(settle(batchId, good, flagClosed), "FLAG_CLOSED");
      await refused(settle(batchId, { ...good, tableId: randomUUID() }), "TABLE_MISMATCH");
      await refused(settle(batchId, { ...good, tableSha256: "f".repeat(64) }), "TABLE_MISMATCH");
      await refused(settle(batchId, { ...good, schemaVersion: "other" }), "INPUT_INVALID");
      await refused(settle(batchId, { ...good, trigger: "whenever" }), "INPUT_INVALID");
      await refused(settle(batchId, { ...good, dispatchLineIds: all.slice(0, 1), directLines: [] }), "LINE_SET_MISMATCH");
      await refused(settle(batchId, { ...good, dispatchLineIds: [...all.slice(0, 2), all[0]], directLines: [{ lineId: all[2] }] }), "LINE_SET_MISMATCH");
      await refused(settle(batchId, { ...good, dispatchLineIds: [...all.slice(0, 2), randomUUID()], directLines: [] }), "LINE_SET_MISMATCH");
      await refused(settle(batchId, { ...good, trigger: "deadline" }), "TRIGGER_NOT_MET"); // no wait ceiling has passed
      await refused(settle(randomUUID(), good), "NOT_FOUND");
      await refused(settle(batchId, good, flagOpen, { actorUserId: people.operator, actorRole: "qa_reviewer" }), "INPUT_INVALID");
      // A hold or a changed job state means detach first: the batch does not move.
      const heldJob = String((await lineRow(all[2]!)).production_job_id), holdId = randomUUID();
      await placeHold(client, { holdId, target: { scope: "job", jobId: heldJob }, reasonCode: "SYNTHETIC_HOLD", evidenceRef: "ev-hold-2", ...ops });
      await refused(settle(batchId, good), "ON_HOLD");
      await liftHold(client, { holdId, actorUserId: people.adminA, actorRole: "administrator", reasonCode: "SYNTHETIC_LIFT", evidenceRef: "ev-lift-1" });
      await setJobState(client, heldJob, "production_exception");
      await refused(settle(batchId, good), "JOB_STATE_INVALID");
      await setJobState(client, heldJob, "printed");
      assert.deepEqual(await attached(), all, "nothing moved");
      assert.equal((await q("SELECT state FROM vynvori_production.shipping_batches WHERE id=$1", [batchId])).rows[0].state, "open");

      const done = await settle(batchId, good);
      assert.deepEqual([done.state, done.replayed], ["dispatched", false]);
      const states = new Map((await q("SELECT id, line_state FROM vynvori_production.shipping_batch_lines WHERE batch_id=$1 AND line_state <> 'removed'", [batchId])).rows.map(r => [String(r.id), String(r.line_state)]));
      assert.deepEqual(all.map(id => states.get(id)), ["dispatched", "dispatched", "direct_selected"]);
      const manifest = (await getShippingBatchManifest(client, batchId))!;
      const lines = manifest.lines as Record<string, unknown>[];
      assert.equal(lines.length, 2, "only the consolidated (dispatched) lines are in the international manifest");
      for (const line of lines) {
        assert.deepEqual(Object.keys(line).sort(), ["currency", "customsDocumentRefs", "declaredValueMinor", "lineId", "medusaLineItemId", "medusaOrderId", "productionJobId", "recipientRef", "trackingRef"]);
        assert.equal(line.trackingRef, null);
      }
      assert.equal(manifest.manifestSha256, done.manifestSha256);
      assert.equal(String((await q("SELECT vynvori_production.shipping_jsonb_sha256(manifest) AS h FROM vynvori_production.shipping_batches WHERE id=$1", [batchId])).rows[0].h), done.manifestSha256);
      // replay with the same decision returns the same result; any other decision on a settled batch is refused
      const replay = await settle(batchId, good);
      assert.deepEqual([replay.state, replay.manifestSha256, replay.replayed], [done.state, done.manifestSha256, true]);
      await refused(settle(batchId, { ...good, evaluatedAt: IN(1) }), "STATE_CONFLICT");
      await refused(attach(lineInput(people, batchId, (await shippableJob(client, world)).job, table)), "STATE_CONFLICT");
      await refused(detachShippingBatchLine(client, { lineId: all[0]!, reasonCode: "ORDER_CANCELLED", evidenceRef: "ev-detach-2", ...ops }), "STATE_CONFLICT");

      // tracking: the bundle once, each line once; never changed afterwards
      await refused(recordShippingTracking(client, { batchId, trackingRef: "bad ref", ...ops }), "INPUT_INVALID");
      assert.equal(await recordShippingTracking(client, { batchId, trackingRef: "bundle-track-1", ...ops }), true);
      assert.equal(await recordShippingTracking(client, { batchId, trackingRef: "bundle-track-1", ...ops }), false);
      await refused(recordShippingTracking(client, { batchId, trackingRef: "bundle-track-2", ...ops }), "REPLAY_CONTENT_MISMATCH");
      const dispatchedLine = String(lines[0]!.lineId), directLine = all[2]!;
      assert.equal(await recordShippingTracking(client, { batchId, lineId: dispatchedLine, trackingRef: "line-track-1", ...ops }), true);
      assert.equal(await recordShippingTracking(client, { batchId, lineId: dispatchedLine, trackingRef: "line-track-1", ...ops }), false);
      await refused(recordShippingTracking(client, { batchId, lineId: dispatchedLine, trackingRef: "line-track-x", ...ops }), "REPLAY_CONTENT_MISMATCH");
      assert.equal(await recordShippingTracking(client, { batchId, lineId: directLine, trackingRef: "direct-track-1", ...ops }), true);
      await refused(recordShippingTracking(client, { batchId, lineId: randomUUID(), trackingRef: "x1", ...ops }), "NOT_FOUND");
      const after = (await getShippingBatchManifest(client, batchId))!;
      assert.equal(after.bundleTrackingRef, "bundle-track-1");
      assert.equal(((after.lines as Record<string, unknown>[]).find(l => l.lineId === dispatchedLine))!.trackingRef, "line-track-1");
      assert.equal(after.manifestSha256, done.manifestSha256, "the frozen manifest does not change when tracking arrives");
      // the history of one customer's line, in order
      assert.deepEqual((await q("SELECT event FROM vynvori_production.shipping_batch_line_events WHERE line_id=$1 ORDER BY id", [dispatchedLine])).rows.map(r => r.event), ["attached", "dispatched", "tracking_recorded"]);
    });

    await t.test("settle (deadline, consent): a passed wait ceiling settles; offered alternatives are the customer's to accept or refuse, only by the owner", async () => {
      const batch = randomUUID();
      assert.equal(await open(batch), true);
      const make = async (over: Record<string, unknown> = {}) => { const input = lineInput(people, batch, (await shippableJob(client, world)).job, table, over); await attach(input); return input.lineId; };
      const early = await make({ waitCeilingAt: IN(-2), promisedDeliveryBy: IN(24 * 20) });
      const consentA = await make(), consentB = await make();
      const active = (await getShippingRateTable(client, table))!;
      const decision = {
        schemaVersion: "shipping-batch-decision.v1", trigger: "deadline", tableId: active.tableId, tableSha256: active.payloadSha256, evaluatedAt: new Date().toISOString(),
        dispatchLineIds: [early], directLines: [],
        consentLines: [
          { lineId: consentA, reason: "PROMISE_NOT_MET_CONSOLIDATED", alternatives: [{ method: "direct", costMinor: 1, etaLatest: IN(200), lateByDays: 2 }, { method: "consolidated_late", costMinor: 1, etaLatest: IN(300), lateByDays: 5 }] },
          { lineId: consentB, reason: "PROMISE_NOT_MET_CONSOLIDATED", alternatives: [{ method: "direct", costMinor: 1, etaLatest: IN(200), lateByDays: 2 }] },
        ],
      };
      assert.equal((await settle(batch, decision)).state, "dispatched");
      assert.equal((await lineRow(consentA)).line_state, "awaiting_customer_decision");
      const decide = (input: Record<string, unknown>) => recordShippingCustomerDecision(client, input as never);
      await refused(decide({ lineId: consentA, ownerUserId: people.stranger, decision: "cancel_and_refund" }), "NOT_FOUND");
      await refused(decide({ lineId: consentA, ownerUserId: people.operator, decision: "accept_alternative", method: "direct" }), "NOT_FOUND");
      await refused(decide({ lineId: consentB, ownerUserId: world.owner, decision: "accept_alternative", method: "consolidated_late" }), "CONSENT_INVALID");
      await refused(decide({ lineId: consentB, ownerUserId: world.owner, decision: "accept_alternative", method: "air_freight" }), "INPUT_INVALID");
      await refused(decide({ lineId: early, ownerUserId: world.owner, decision: "cancel_and_refund" }), "STATE_CONFLICT");
      assert.equal(await decide({ lineId: consentB, ownerUserId: world.owner, decision: "accept_alternative", method: "direct" }), true);
      assert.equal(await decide({ lineId: consentB, ownerUserId: world.owner, decision: "accept_alternative", method: "direct" }), false, "replay");
      await refused(decide({ lineId: consentB, ownerUserId: world.owner, decision: "cancel_and_refund" }), "STATE_CONFLICT");
      assert.equal(await decide({ lineId: consentA, ownerUserId: world.owner, decision: "cancel_and_refund" }), true);
      assert.deepEqual([(await lineRow(consentA)).line_state, (await lineRow(consentB)).line_state], ["cancelled_for_refund", "alternative_accepted"]);
      assert.deepEqual((await lineRow(consentB)).offered_alternatives, decision.consentLines[1]!.alternatives);
      assert.equal((await q("SELECT payload->>'method' AS m FROM vynvori_production.shipping_batch_line_events WHERE line_id=$1 AND event='alternative_accepted'", [consentB])).rows[0].m, "direct");
      // an accepted or refunded line is not in the manifest of dispatched lines
      assert.equal(((await getShippingBatchManifest(client, batch))!.lines as unknown[]).length, 1);
    });

    await t.test("settle with nothing to dispatch closes the batch with an empty manifest, and a closed batch takes no bundle tracking", async () => {
      const batch = randomUUID();
      await open(batch);
      const input = lineInput(people, batch, (await shippableJob(client, world)).job, table, { waitCeilingAt: IN(-2) });
      await attach(input);
      const active = (await getShippingRateTable(client, table))!;
      const result = await settle(batch, {
        schemaVersion: "shipping-batch-decision.v1", trigger: "deadline", tableId: active.tableId, tableSha256: active.payloadSha256, evaluatedAt: new Date().toISOString(), dispatchLineIds: [],
        directLines: [], consentLines: [{ lineId: input.lineId, reason: "NO_BUNDLE_BAND", alternatives: [{ method: "direct", costMinor: 1, etaLatest: IN(200), lateByDays: 1 }] }],
      });
      assert.equal(result.state, "closed");
      assert.deepEqual((await getShippingBatchManifest(client, batch))!.lines, []);
      await refused(recordShippingTracking(client, { batchId: batch, trackingRef: "bundle-x", ...ops }), "STATE_CONFLICT");
    });

    await t.test("a stored minimumBatchLines below one never satisfies the threshold (the database does not trust the payload's floor)", async () => {
      const zero = await approvedTable(client, people, BRAND, "AU", { payload: auPayload({ minimumBatchLines: 0 }) });
      const row = (await getShippingRateTable(client, zero.tableId))!;
      const batch = randomUUID();
      await open(batch);
      const input = lineInput(people, batch, (await shippableJob(client, world)).job, zero.tableId, { waitCeilingAt: IN(-2) });
      await attach(input);
      const decision = { schemaVersion: "shipping-batch-decision.v1", trigger: "threshold", tableId: row.tableId, tableSha256: row.payloadSha256, evaluatedAt: new Date().toISOString(), dispatchLineIds: [input.lineId], directLines: [], consentLines: [] };
      await refused(settle(batch, decision), "TRIGGER_NOT_MET");
      assert.equal((await settle(batch, { ...decision, trigger: "deadline" })).state, "dispatched", "the deadline path still works");
    });

    await t.test("the evaluator's own decision (packages/commerce) is accepted by the database and the chain of custody comes out per customer", async () => {
      const real = parseShippingRateTable(auTable()) as AuRateTableV1;
      const v = await approvedTable(client, people, BRAND, "AU", { payload: auTable() });
      const row = (await getShippingRateTable(client, v.tableId))!;
      const batch = randomUUID();
      await open(batch);
      for (let i = 0; i < 3; i += 1) await attach(lineInput(people, batch, (await shippableJob(client, world)).job, v.tableId));
      const evaluation = evaluateAuBatch({ table: real, tableId: row.tableId, tableSha256: row.payloadSha256, now: new Date().toISOString(), lines: await listAttachedLinesForEvaluation(client, batch) });
      assert.equal(evaluation.action, "settle");
      const decision = toBatchDecision(evaluation);
      assert.equal(decision.dispatchLineIds.length + decision.directLines.length + decision.consentLines.length, 3);
      const result = await settle(batch, decision as never);
      assert.ok(["dispatched", "closed"].includes(result.state));
      const manifest = (await getShippingBatchManifest(client, batch))!;
      const entries = manifest.lines as { lineId: string; recipientRef: string }[];
      assert.deepEqual(entries.map(l => l.lineId), entries.map(l => l.lineId).sort(), "one entry per dispatched line, ordered by line id");
      assert.equal(new Set(entries.map(l => l.recipientRef)).size, entries.length, "each customer's recipient reference stays on their own line");
    });

    await t.test("a revoked table closes the region for open, attach and settle", async () => {
      const batch = randomUUID();
      await open(batch);
      const input = lineInput(people, batch, (await shippableJob(client, world)).job, table);
      await attach(input);
      const current = (await q("SELECT id, payload_sha256 FROM vynvori_production.shipping_rate_tables WHERE storefront_id=$1 AND region='AU' ORDER BY table_version DESC LIMIT 1", [BRAND])).rows[0];
      assert.equal(await revokeShippingRateTable(client, { tableId: current.id, actorUserId: people.adminB, actorRole: "administrator", reasonCode: "WRONG_RATES", evidenceRef: "synthetic-evidence-9" }), true);
      await refused(settle(batch, { schemaVersion: "shipping-batch-decision.v1", trigger: "deadline", tableId: current.id, tableSha256: current.payload_sha256, dispatchLineIds: [input.lineId], directLines: [], consentLines: [] }), "REGION_CLOSED");
      await refused(attach(lineInput(people, batch, (await shippableJob(client, world)).job, table)), "REGION_CLOSED");
      await refused(open(randomUUID()), "REGION_CLOSED");
    });

    await t.test("what was attached is immutable, nothing is deleted, and an outsider holding table grants cannot write any shipping table or call a command", async () => {
      const lineId = String((await q("SELECT id FROM vynvori_production.shipping_batch_lines LIMIT 1")).rows[0].id);
      await assert.rejects(q("UPDATE vynvori_production.shipping_batch_lines SET recipient_ref='tampered' WHERE id=$1", [lineId]), /immutable/);
      await assert.rejects(q("UPDATE vynvori_production.shipping_batch_lines SET declared_value_minor=1 WHERE id=$1", [lineId]), /immutable/);
      await assert.rejects(q("DELETE FROM vynvori_production.shipping_batch_lines WHERE id=$1", [lineId]), "line delete");
      await assert.rejects(q("UPDATE vynvori_production.shipping_batch_line_events SET event='attached' WHERE line_id=$1", [lineId]), "event update");
      await assert.rejects(q("DELETE FROM vynvori_production.shipping_batch_line_events"), "event delete");
      await assert.rejects(q("UPDATE vynvori_production.shipping_batches SET state='open'"), "batch reopen");
      await assert.rejects(q("TRUNCATE vynvori_production.shipping_batch_lines CASCADE"), "truncate");
      await q(`CREATE ROLE ${outsider} NOLOGIN`);
      await q(`GRANT USAGE ON SCHEMA vynvori_production TO ${outsider}`);
      await q(`GRANT INSERT, UPDATE, DELETE, SELECT ON ALL TABLES IN SCHEMA vynvori_production TO ${outsider}`);
      const as = async (sql: string, values: unknown[] = []) => {
        await q("BEGIN");
        try { await q(`SET LOCAL ROLE ${outsider}`); await q(sql, values); } finally { await q("ROLLBACK"); }
      };
      await assert.rejects(as("UPDATE vynvori_production.shipping_batch_lines SET line_state='removed' WHERE line_state='attached'"), "outsider moves a line");
      await assert.rejects(as("UPDATE vynvori_production.shipping_batch_lines SET line_state='alternative_accepted' WHERE line_state='awaiting_customer_decision'"), "outsider answers for a customer");
      await assert.rejects(as("INSERT INTO vynvori_production.shipping_batch_line_events(line_id,event,payload,actor_user_id) VALUES($1,'dispatched','{}',$2)", [lineId, people.operator]), "outsider forges history");
      await assert.rejects(as("SELECT vynvori_production.record_shipping_customer_decision($1,'cancel_and_refund',NULL,$2)", [lineId, world.owner]), /permission denied/);
      for (const fn of ["open_shipping_batch(uuid,text,uuid,text,boolean)", "attach_shipping_batch_line(uuid,uuid,uuid,text,bigint,text,integer,integer,integer,integer,jsonb,timestamptz,timestamptz,uuid,uuid,text,boolean)",
        "detach_shipping_batch_line(uuid,uuid,text,text,text)", "settle_shipping_batch(uuid,jsonb,uuid,text,boolean)", "record_shipping_tracking(uuid,uuid,text,uuid,text)", "record_shipping_customer_decision(uuid,text,text,uuid)"]) {
        assert.equal((await q("SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok", [outsider, "vynvori_production." + fn])).rows[0].ok, false, fn);
      }
    });
  } finally {
    await q(`DROP OWNED BY ${outsider}`).catch(() => undefined);
    await q(`DROP ROLE IF EXISTS ${outsider}`).catch(() => undefined);
    await client.end();
    await dropProduction("shipping_batches");
  }
});
