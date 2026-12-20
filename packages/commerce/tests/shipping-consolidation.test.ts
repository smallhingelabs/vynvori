import test from "node:test";
import assert from "node:assert/strict";
import { ShippingError, parseShippingRateTable, type AuRateTableV1 } from "../src/shipping-rates";
import { evaluateAuBatch, toBatchDecision, type AuLineInput, type BatchEvaluation } from "../src/shipping-consolidation";
import { auTable } from "./shipping-fixtures";

// M5 S13 (ADR-0031 D16). SYNTHETIC tables and lines only: the figures come from tests/shipping-fixtures.ts and are not carrier, supplier or
// founder values. With the fixture table, one consolidated line of a 3-line batch costs 1000 (bundle share) + 200 (fixed import share)
// + 100 (per line import) + 500 (GST: 1000 basis points of 5000) + 100 (fixed handling share) + 50 (per line handling) + 800 (local post) = 2750,
// plus 20 per waited day. Direct costs 4500. The bundle's worst-case transit is 14 days and the local post's 4, so a bundle lands 18 days after dispatch.
const NOW = "2026-03-11T00:00:00.000Z";
const CEILING = "2026-03-21T00:00:00.000Z"; // 10 days after NOW
const TABLE_ID = "33333333-3333-4333-8333-333333333333", TABLE_SHA = "b".repeat(64);
const at = (days: number, from = NOW) => new Date(Date.parse(from) + days * 86_400_000).toISOString();
const table = (over: Record<string, unknown> = {}) => parseShippingRateTable(auTable(over)) as AuRateTableV1;
const line = (lineId: string, over: Partial<AuLineInput> = {}, parcel: Partial<AuLineInput["parcel"]> = {}): AuLineInput => ({
  lineId, parcel: { weightGrams: 400, lengthMm: 250, widthMm: 150, heightMm: 50, declaredValueMinor: 5000, ...parcel },
  attachedAt: NOW, waitCeilingAt: CEILING, promisedDeliveryBy: "2026-05-01T00:00:00.000Z", ...over,
});
const three = () => [line("line-b"), line("line-c"), line("line-a")];
const run = (lines: AuLineInput[], over: Record<string, unknown> = {}, now = NOW): BatchEvaluation => evaluateAuBatch({ table: table(over), tableId: TABLE_ID, tableSha256: TABLE_SHA, now, lines });
const settled = (evaluation: BatchEvaluation) => { assert.equal(evaluation.action, "settle"); return evaluation as Extract<BatchEvaluation, { action: "settle" }>; };
const throwsCode = (callback: () => unknown, code: string) => assert.throws(callback, (error: unknown) => error instanceof ShippingError && error.code === code);

test("threshold: the table's minimum line count on an economical batch dispatches the whole bundle, and every cost term is exact", () => {
  const result = settled(run(three()));
  assert.equal(result.trigger, "threshold");
  assert.deepEqual(result.outcomes.map(outcome => [outcome.lineId, outcome.method]), [["line-a", "consolidated"], ["line-b", "consolidated"], ["line-c", "consolidated"]]);
  assert.equal(result.batchPlan?.totalMinor, 8250);
  assert.equal(result.batchPlan?.bundleBandId, "bundle-a");
  assert.deepEqual(result.batchPlan?.lines[0]?.parts, {
    bundleShareMinor: 1000, importFixedShareMinor: 200, importPerLineMinor: 100, gstMinor: 500, handlingFixedShareMinor: 100, handlingPerLineMinor: 50, localPostMinor: 800, delayRiskMinor: 0,
  });
  assert.equal(result.batchPlan?.lines[0]?.etaLatest, at(18));
  assert.equal(result.consolidatedTotalMinor, 8250);
  assert.equal(result.directTotalMinor, 13500);
});

test("below the minimum and before any ceiling the batch WAITS and says when to look again (the earliest ceiling)", () => {
  const result = run([line("line-a"), line("line-b", { waitCeilingAt: at(30) })]);
  assert.equal(result.action, "wait");
  assert.equal(result.action === "wait" && result.reason, "BELOW_THRESHOLD");
  assert.equal(result.action === "wait" && result.nextCheckAt, CEILING);
  assert.equal(result.thresholdReached, false); assert.equal(result.ceilingReached, false);
  assert.equal(result.economical, true, "two lines are cheaper than direct, but the table asks for three");
  // exactly the minimum settles; one below waits
  assert.equal(run(three()).action, "settle");
  assert.equal(run(three().slice(0, 2)).action, "wait");
  const empty = run([]);
  assert.equal(empty.action === "wait" && empty.reason, "NO_LINES");
});

test("the minimum line count is the table's: a different table value moves the threshold and nothing else does", () => {
  assert.equal(run(three(), { minimumBatchLines: 4 }).action, "wait");
  assert.equal(settled(run(three().slice(0, 2), { minimumBatchLines: 2 })).trigger, "threshold");
  // one line reaches a minimum of one, but alone it costs more than direct (5350 against 4500), so it is not economical and waits
  const alone = run(three().slice(0, 1), { minimumBatchLines: 1 });
  assert.deepEqual([alone.action, alone.economical], ["wait", false]);
});

test("an uneconomical batch does not dispatch at the threshold: direct is cheaper", () => {
  const direct = [{ bandId: "direct-a", maxWeightGrams: 1000, maxLengthMm: 300, maxWidthMm: 200, maxHeightMm: 100, maxDeclaredValueMinor: 50000, costMinor: 2000, transitDaysMin: 6, transitDaysMax: 10 }];
  const result = run(three(), { direct });
  assert.equal(result.action, "wait");
  assert.equal(result.economical, false);
  assert.equal(result.directTotalMinor, 6000);
});

test("delay risk is the table's price per waited day per line, and a line cannot wait a negative time", () => {
  const waited = settled(run(three().map(entry => ({ ...entry, attachedAt: at(-2) }))));
  assert.equal(waited.batchPlan?.lines[0]?.parts.delayRiskMinor, 40);
  assert.equal(waited.batchPlan?.totalMinor, 8250 + 120);
  const future = settled(run(three().map(entry => ({ ...entry, attachedAt: at(3) }))));
  assert.equal(future.batchPlan?.lines[0]?.parts.delayRiskMinor, 0);
});

test("GST rounds up and its base is the table's choice (declared value, or declared value plus the bundle share)", () => {
  assert.equal(settled(run(three(), { importFees: { gstBasisPoints: 1000, gstBase: "declared_value_plus_bundle_share", fixedFeeMinor: 600, perLineFeeMinor: 100 } })).batchPlan?.lines[0]?.parts.gstMinor, 600);
  assert.equal(settled(run([line("line-a", {}, { declaredValueMinor: 3 }), line("line-b"), line("line-c")])).batchPlan?.lines[0]?.parts.gstMinor, 1, "ceil(1000 * 3 / 10000) is one minor unit, not zero");
});

test("fixed costs split exactly and the remainder goes to the lowest line ids", () => {
  const result = settled(run(three(), { bundleBands: [{ bandId: "bundle-a", maxTotalWeightGrams: 5000, costMinor: 3001, transitDaysMin: 10, transitDaysMax: 14 }] }));
  assert.deepEqual(result.batchPlan?.lines.map(entry => [entry.lineId, entry.parts.bundleShareMinor]), [["line-a", 1001], ["line-b", 1000], ["line-c", 1000]]);
  assert.equal(result.batchPlan?.lines.reduce((sum, entry) => sum + entry.parts.bundleShareMinor, 0), 3001);
});

test("deadline: the earliest wait ceiling dispatches a batch below the threshold, each line taking its lowest-cost method that meets its promise", () => {
  const lines = [line("line-a"), line("line-b", { waitCeilingAt: at(30) })];
  const result = settled(run(lines, {}, CEILING));
  assert.equal(result.trigger, "deadline");
  assert.equal(result.ceilingReached, true); assert.equal(result.thresholdReached, false);
  // two lines, 10 days waited each: consolidated 3400 + 200 = 3600 each, direct 4500: the bundle wins
  assert.deepEqual(result.outcomes.map(outcome => [outcome.lineId, outcome.method, outcome.method === "consolidated" ? outcome.costMinor : null]), [["line-a", "consolidated", 3600], ["line-b", "consolidated", 3600]]);
});

test("deadline: a lone line whose direct shipment is cheaper takes it", () => {
  const result = settled(run([line("line-a")], {}, CEILING));
  assert.equal(result.trigger, "deadline");
  const outcome = result.outcomes[0];
  // consolidated alone: 3000 + 600 + 100 + 500 + 300 + 50 + 800 + 200 delay = 5550; direct is 4500
  assert.deepEqual(outcome && outcome.method === "direct" && [outcome.reason, outcome.bandId, outcome.costMinor, outcome.etaLatest], ["CHEAPER_DIRECT", "direct-a", 4500, at(10, CEILING)]);
  assert.equal(result.batchPlan, null);
  // and when direct costs more, the lone line is dispatched as a bundle of one
  const dear = [{ bandId: "direct-a", maxWeightGrams: 1000, maxLengthMm: 300, maxWidthMm: 200, maxHeightMm: 100, maxDeclaredValueMinor: 50000, costMinor: 9000, transitDaysMin: 6, transitDaysMax: 10 }];
  const lone = settled(run([line("line-a")], { direct: dear }, CEILING)).outcomes[0];
  assert.deepEqual(lone && lone.method === "consolidated" && lone.costMinor, 5550);
});

test("deadline: lines leave the bundle one at a time (largest saving first) and the shares are recomputed, so the result is stable", () => {
  const direct = [{ bandId: "direct-a", maxWeightGrams: 1000, maxLengthMm: 300, maxWidthMm: 200, maxHeightMm: 100, maxDeclaredValueMinor: 50000, costMinor: 2500, transitDaysMin: 6, transitDaysMax: 10 }];
  // line-c is worth more than the direct band allows, so it has no direct option and stays; a and b are cheaper direct (2950 each at the deadline)
  const lines = [line("line-a"), line("line-b"), line("line-c", {}, { declaredValueMinor: 60000 })];
  const result = settled(run(lines, { direct, minimumBatchLines: 4 }, CEILING));
  assert.equal(result.trigger, "deadline");
  assert.deepEqual(result.outcomes.map(outcome => [outcome.lineId, outcome.method]), [["line-a", "direct"], ["line-b", "direct"], ["line-c", "consolidated"]]);
  assert.deepEqual(result.batchPlan?.lines.map(entry => entry.lineId), ["line-c"], "the shares were recomputed for the one line left");
  assert.equal(settled(run(lines, { direct, minimumBatchLines: 4 }, CEILING)).batchPlan?.totalMinor, result.batchPlan?.totalMinor);
});

test("a consolidated delivery that would miss the promise is never taken; the line goes direct when that meets the promise", () => {
  // consolidated lands in 18 days, direct in 10: promise 12 days
  const lines = three().map(entry => ({ ...entry, promisedDeliveryBy: at(12) }));
  const result = settled(run(lines));
  assert.equal(result.trigger, "threshold");
  assert.ok(result.outcomes.every(outcome => outcome.method === "direct" && outcome.reason === "PROMISE_NOT_MET_CONSOLIDATED"));
  assert.equal(toBatchDecision(result).dispatchLineIds.length, 0, "nothing ships in a bundle");
});

test("no method meets the promise: the customer is offered every real alternative and the line is NOT silently delayed", () => {
  const lines = [line("line-a", { waitCeilingAt: NOW, promisedDeliveryBy: at(3) })];
  const result = settled(run(lines, {}, NOW));
  const outcome = result.outcomes[0];
  assert.equal(outcome?.method, "needs_customer_decision");
  assert.deepEqual(outcome?.method === "needs_customer_decision" && outcome.alternatives, [
    { method: "direct", costMinor: 4500, etaLatest: at(10), lateByDays: 7 },
    { method: "consolidated_late", costMinor: 5350, etaLatest: at(18), lateByDays: 15 },
  ]);
  const decision = toBatchDecision(result);
  assert.deepEqual([decision.dispatchLineIds.length, decision.directLines.length, decision.consentLines.length], [0, 0, 1]);
  // with no direct band the only alternative is a late bundle; with no route at all the customer can only cancel and be refunded
  const noDirect = settled(run(lines, { direct: [] }, NOW)).outcomes[0];
  assert.deepEqual(noDirect?.method === "needs_customer_decision" && noDirect.alternatives.map(alt => alt.method), ["consolidated_late"]);
  const heavy = settled(run([line("line-a", { waitCeilingAt: NOW }, { weightGrams: 1500 })], {}, NOW)).outcomes[0];
  assert.deepEqual(heavy?.method === "needs_customer_decision" && [heavy.reason, heavy.alternatives], ["NO_LOCAL_BAND", []]);
});

test("a bundle heavier than every bundle band cannot travel together: the lines leave and are handled one by one", () => {
  const result = settled(run([line("line-a", { waitCeilingAt: NOW })], { bundleBands: [{ bandId: "bundle-a", maxTotalWeightGrams: 300, costMinor: 3000, transitDaysMin: 10, transitDaysMax: 14 }] }, NOW));
  const outcome = result.outcomes[0];
  assert.deepEqual(outcome && outcome.method === "direct" && outcome.reason, "NO_BUNDLE_BAND");
});

test("the evaluation is deterministic: input order and repetition change nothing, and the input is not modified", () => {
  const lines = three(), copy = structuredClone(lines);
  const first = run(lines);
  assert.deepEqual(run([...lines].reverse()), first);
  assert.deepEqual(run(lines), first);
  assert.deepEqual(lines, copy);
});

test("toBatchDecision partitions the lines exactly and refuses a wait", () => {
  const decision = toBatchDecision(settled(run(three())));
  assert.deepEqual(decision, { schemaVersion: "shipping-batch-decision.v1", trigger: "threshold", tableId: TABLE_ID, tableSha256: TABLE_SHA, evaluatedAt: NOW,
    dispatchLineIds: ["line-a", "line-b", "line-c"], directLines: [], consentLines: [] });
  throwsCode(() => toBatchDecision(run([line("line-a")])), "INPUT_INVALID");
});

test("bad input is refused, never repaired: repeated ids, a ceiling after the promise, a bad time, a bad parcel, an overflow", () => {
  throwsCode(() => run([line("line-a"), line("line-a")]), "INPUT_INVALID");
  throwsCode(() => run([line("bad id")]), "INPUT_INVALID");
  throwsCode(() => run([line("line-a", { waitCeilingAt: at(40), promisedDeliveryBy: at(10) })]), "INPUT_INVALID");
  throwsCode(() => run([line("line-a", { attachedAt: "yesterday" })]), "INPUT_INVALID");
  throwsCode(() => run([line("line-a")], {}, "2026-03-11"), "INPUT_INVALID");
  throwsCode(() => run([line("line-a", {}, { weightGrams: 0 })]), "INPUT_INVALID");
  throwsCode(() => run([line("line-a", {}, { declaredValueMinor: Number.MAX_SAFE_INTEGER })]), "OVERFLOW");
});
