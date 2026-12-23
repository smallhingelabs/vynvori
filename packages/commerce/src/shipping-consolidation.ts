/**
 * M5 S13 (ADR-0031 D16): the Australian consolidation evaluator. A PURE function of an approved rate table, a time and the lines of one
 * batch: no I/O, no clock, no randomness, no number of its own (every figure is a field of the table or of a line).
 *
 *   consolidated cost of a line = its share of the international bundle + import fees + GST + its share of the Marcus handling
 *                                 + its local post + delay risk for the days it has waited            (doc 11)
 *
 * Dispatch rules (doc 09, doc 11):
 *  - THRESHOLD: the batch has the table's `minimumBatchLines` AND is economical: the consolidated total is not above the sum of the
 *    cheapest direct shipments that meet each customer's promise (when some line has no promise-meeting direct option, nothing cheaper
 *    exists for it, so consolidation is economical by default).
 *  - DEADLINE: the earliest contractual wait ceiling has passed. Then each line takes the LOWEST-COST method that meets its promise.
 *  - Neither: wait, and say when to look again (the earliest ceiling).
 * Resolution (both triggers): a line whose consolidated delivery would miss its promise, or that has no consolidated route at all,
 * leaves the batch. At the deadline a line whose promise-meeting direct shipment is cheaper than its consolidated cost leaves too, one
 * line at a time (the line with the largest saving first, ties by line id) and the shares are recomputed, so the result is deterministic
 * and removal-only (it ends). A line that leaves takes its cheapest direct shipment when that meets the promise; otherwise it is NOT
 * silently delayed or charged: it becomes a customer decision (accept a named late alternative, or cancel and be refunded).
 *
 * Money is integer minor units of the table's currency; GST rounds up; fixed costs split exactly with the remainder going to the lowest
 * line ids; every sum is checked. The database re-checks the BINDINGS of the decision this produces (table, trigger, exact line set), not
 * this arithmetic.
 */
import {
  DAY_MS, ShippingError, addDays, assertParcel, ceilDiv, checkedAdd, checkedMul, cheapest, fitsDimensions, fitsDirectBand, instant, parseInstant, splitEvenly,
  type AuRateTableV1, type ShippingParcel,
} from "./shipping-rates";

export type AuLineInput = Readonly<{
  /** The batch line id. Opaque reference; ordering by it makes every split reproducible. */
  lineId: string;
  parcel: ShippingParcel;
  attachedAt: string;
  /** The earliest the customer's contractual wait ends (the dispatch deadline of this line). */
  waitCeilingAt: string;
  /** The delivery date the customer was promised. */
  promisedDeliveryBy: string;
}>;

export type CostParts = Readonly<{
  bundleShareMinor: number; importFixedShareMinor: number; importPerLineMinor: number; gstMinor: number;
  handlingFixedShareMinor: number; handlingPerLineMinor: number; localPostMinor: number; delayRiskMinor: number;
}>;
export type ConsolidatedLine = Readonly<{ lineId: string; costMinor: number; parts: CostParts; localBandId: string; etaLatest: string; meetsPromise: boolean }>;
export type ConsolidatedPlan = Readonly<{ bundleBandId: string; totalMinor: number; lines: readonly ConsolidatedLine[] }>;

export type Alternative = Readonly<{ method: "direct" | "consolidated_late"; costMinor: number; etaLatest: string; lateByDays: number }>;
export type RemovalReason = "PROMISE_NOT_MET_CONSOLIDATED" | "NO_LOCAL_BAND" | "NO_BUNDLE_BAND" | "CHEAPER_DIRECT";
export type LineOutcome =
  | Readonly<{ lineId: string; method: "consolidated"; costMinor: number; etaLatest: string }>
  | Readonly<{ lineId: string; method: "direct"; reason: RemovalReason; bandId: string; costMinor: number; etaLatest: string }>
  | Readonly<{ lineId: string; method: "needs_customer_decision"; reason: RemovalReason; alternatives: readonly Alternative[] }>;

export type BatchEvaluation =
  | Readonly<{
      schemaVersion: "shipping-batch-evaluation.v1"; tableId: string; tableSha256: string; evaluatedAt: string; lineCount: number;
      action: "wait"; reason: "NO_LINES" | "BELOW_THRESHOLD"; nextCheckAt: string | null;
      thresholdReached: false; ceilingReached: false; economical: boolean; consolidatedTotalMinor: number | null; directTotalMinor: number | null;
    }>
  | Readonly<{
      schemaVersion: "shipping-batch-evaluation.v1"; tableId: string; tableSha256: string; evaluatedAt: string; lineCount: number;
      action: "settle"; trigger: "threshold" | "deadline"; thresholdReached: boolean; ceilingReached: boolean; economical: boolean;
      consolidatedTotalMinor: number | null; directTotalMinor: number | null;
      outcomes: readonly LineOutcome[]; batchPlan: ConsolidatedPlan | null;
    }>;

export type ShippingBatchDecisionV1 = Readonly<{
  schemaVersion: "shipping-batch-decision.v1"; trigger: "threshold" | "deadline"; tableId: string; tableSha256: string; evaluatedAt: string;
  dispatchLineIds: readonly string[];
  directLines: readonly Readonly<{ lineId: string; bandId: string; costMinor: number; etaLatest: string; reason: RemovalReason }>[];
  consentLines: readonly Readonly<{ lineId: string; reason: RemovalReason; alternatives: readonly Alternative[] }>[];
}>;

type Prep = Readonly<{ lineId: string; parcel: ShippingParcel; attachedMs: number; ceilingMs: number; promisedMs: number }>;
const REF = /^[A-Za-z0-9._:-]{1,160}$/;
const byId = (a: { lineId: string }, b: { lineId: string }) => (a.lineId < b.lineId ? -1 : a.lineId > b.lineId ? 1 : 0);

function prepare(lines: readonly AuLineInput[]): Prep[] {
  const seen = new Set<string>();
  return lines.map(line => {
    if (typeof line.lineId !== "string" || !REF.test(line.lineId) || seen.has(line.lineId)) throw new ShippingError("INPUT_INVALID", "lineId");
    seen.add(line.lineId);
    assertParcel(line.parcel);
    const attachedMs = parseInstant(line.attachedAt, "attachedAt"), ceilingMs = parseInstant(line.waitCeilingAt, "waitCeilingAt"), promisedMs = parseInstant(line.promisedDeliveryBy, "promisedDeliveryBy");
    if (ceilingMs > promisedMs) throw new ShippingError("INPUT_INVALID", "a wait ceiling after the promised delivery date");
    return { lineId: line.lineId, parcel: line.parcel, attachedMs, ceilingMs, promisedMs };
  }).sort(byId);
}

type DirectPick = Readonly<{ bandId: string; costMinor: number; etaMs: number }>;
/** The cheapest direct shipment for a parcel, optionally only those that arrive by the promise. */
function bestDirect(table: AuRateTableV1, line: Prep, nowMs: number, mustMeetPromise: boolean): DirectPick | null {
  const fitting = table.direct.filter(band => fitsDirectBand(line.parcel, band)).map(band => ({ ...band, etaMs: addDays(nowMs, band.transitDaysMax) }));
  const pick = cheapest(mustMeetPromise ? fitting.filter(band => band.etaMs <= line.promisedMs) : fitting);
  return pick ? { bandId: pick.bandId, costMinor: pick.costMinor, etaMs: pick.etaMs } : null;
}

type ConsolidateResult = { ok: true; plan: ConsolidatedPlan } | { ok: false; reason: "NO_BUNDLE_BAND" | "NO_LOCAL_BAND"; lineIds: string[] };
/** The cost of sending exactly these lines as one bundle, dispatched at `nowMs`. `active` must be sorted by line id. */
function consolidate(table: AuRateTableV1, active: readonly Prep[], nowMs: number): ConsolidateResult {
  const locals = active.map(line => ({ line, band: cheapest(table.localPostBands.filter(band => line.parcel.weightGrams <= band.maxWeightGrams && fitsDimensions(line.parcel, band))) }));
  const missing = locals.filter(entry => !entry.band).map(entry => entry.line.lineId);
  if (missing.length) return { ok: false, reason: "NO_LOCAL_BAND", lineIds: missing };
  const totalWeight = checkedAdd(...active.map(line => line.parcel.weightGrams));
  const bundle = cheapest(table.bundleBands.filter(band => totalWeight <= band.maxTotalWeightGrams));
  if (!bundle) return { ok: false, reason: "NO_BUNDLE_BAND", lineIds: active.map(line => line.lineId) };
  const n = active.length, { importFees, handling } = table;
  const bundleShares = splitEvenly(bundle.costMinor, n), importShares = splitEvenly(importFees.fixedFeeMinor, n), handlingShares = splitEvenly(handling.fixedMinor, n);
  const lines = locals.map(({ line, band }, index): ConsolidatedLine => {
    const local = band as NonNullable<typeof band>;
    const bundleShareMinor = bundleShares[index] as number;
    const base = importFees.gstBase === "declared_value" ? line.parcel.declaredValueMinor : checkedAdd(line.parcel.declaredValueMinor, bundleShareMinor);
    const gstMinor = ceilDiv(checkedMul(importFees.gstBasisPoints, base), 10_000);
    const waitedDays = Math.max(0, Math.floor((nowMs - line.attachedMs) / DAY_MS));
    const parts: CostParts = {
      bundleShareMinor, importFixedShareMinor: importShares[index] as number, importPerLineMinor: importFees.perLineFeeMinor, gstMinor,
      handlingFixedShareMinor: handlingShares[index] as number, handlingPerLineMinor: handling.perLineMinor, localPostMinor: local.costMinor,
      delayRiskMinor: checkedMul(table.delayRiskPerLinePerDayMinor, waitedDays),
    };
    const etaMs = addDays(nowMs, checkedAdd(bundle.transitDaysMax, local.transitDaysMax));
    return { lineId: line.lineId, costMinor: checkedAdd(...Object.values(parts)), parts, localBandId: local.bandId, etaLatest: instant(etaMs), meetsPromise: etaMs <= line.promisedMs };
  });
  return { ok: true, plan: { bundleBandId: bundle.bandId, totalMinor: checkedAdd(...lines.map(line => line.costMinor)), lines } };
}

const lateBy = (etaMs: number, promisedMs: number) => ceilDiv(Math.max(0, etaMs - promisedMs), DAY_MS);

/** What a removed line is offered when no method meets its promise: every method that exists, cheapest first. Cancel and refund is always available and is not listed. */
function alternativesFor(table: AuRateTableV1, line: Prep, active: readonly Prep[], nowMs: number): Alternative[] {
  const alternatives: Alternative[] = [];
  const direct = bestDirect(table, line, nowMs, false);
  if (direct) alternatives.push({ method: "direct", costMinor: direct.costMinor, etaLatest: instant(direct.etaMs), lateByDays: lateBy(direct.etaMs, line.promisedMs) });
  const joined = consolidate(table, [...active, line].sort(byId), nowMs);
  if (joined.ok) {
    const mine = joined.plan.lines.find(entry => entry.lineId === line.lineId) as ConsolidatedLine;
    alternatives.push({ method: "consolidated_late", costMinor: mine.costMinor, etaLatest: mine.etaLatest, lateByDays: lateBy(parseInstant(mine.etaLatest), line.promisedMs) });
  }
  return alternatives.sort((a, b) => a.costMinor - b.costMinor || (a.method < b.method ? -1 : 1));
}

export function evaluateAuBatch(input: Readonly<{ table: AuRateTableV1; tableId: string; tableSha256: string; now: string; lines: readonly AuLineInput[] }>): BatchEvaluation {
  const { table } = input, nowMs = parseInstant(input.now, "now"), lines = prepare(input.lines);
  const head = { schemaVersion: "shipping-batch-evaluation.v1" as const, tableId: input.tableId, tableSha256: input.tableSha256, evaluatedAt: instant(nowMs), lineCount: lines.length };
  if (!lines.length) return { ...head, action: "wait", reason: "NO_LINES", nextCheckAt: null, thresholdReached: false, ceilingReached: false, economical: false, consolidatedTotalMinor: null, directTotalMinor: null };

  const whole = consolidate(table, lines, nowMs);
  const directs = lines.map(line => bestDirect(table, line, nowMs, true));
  const allHaveDirect = directs.every(pick => pick !== null);
  const directTotal = allHaveDirect ? checkedAdd(...directs.map(pick => (pick as DirectPick).costMinor)) : null;
  const consolidatedTotal = whole.ok ? whole.plan.totalMinor : null;
  const economical = whole.ok && (directTotal === null || (consolidatedTotal as number) <= directTotal);
  const thresholdReached = lines.length >= table.minimumBatchLines && economical;
  const earliestCeiling = Math.min(...lines.map(line => line.ceilingMs));
  const ceilingReached = nowMs >= earliestCeiling;
  const trigger = thresholdReached ? "threshold" : ceilingReached ? "deadline" : null;
  if (!trigger) {
    return { ...head, action: "wait", reason: "BELOW_THRESHOLD", nextCheckAt: instant(earliestCeiling), thresholdReached: false, ceilingReached: false, economical, consolidatedTotalMinor: consolidatedTotal, directTotalMinor: directTotal };
  }

  // Resolution: remove lines that cannot or should not travel in the bundle, one reason at a time, recomputing the shares each time.
  let active: Prep[] = [...lines];
  const removed = new Map<string, RemovalReason>();
  for (;;) {
    if (!active.length) break;
    const result = consolidate(table, active, nowMs);
    if (!result.ok) {
      for (const id of result.lineIds) removed.set(id, result.reason);
      active = active.filter(line => !removed.has(line.lineId));
      continue;
    }
    const late = result.plan.lines.filter(line => !line.meetsPromise).map(line => line.lineId);
    if (late.length) {
      for (const id of late) removed.set(id, "PROMISE_NOT_MET_CONSOLIDATED");
      active = active.filter(line => !removed.has(line.lineId));
      continue;
    }
    if (trigger === "deadline") {
      let worst: { id: string; saving: number } | null = null;
      for (const entry of result.plan.lines) {
        const direct = bestDirect(table, active.find(line => line.lineId === entry.lineId) as Prep, nowMs, true);
        if (direct && direct.costMinor < entry.costMinor) {
          const saving = entry.costMinor - direct.costMinor;
          if (!worst || saving > worst.saving) worst = { id: entry.lineId, saving }; // lines are in id order: the first of equal savings wins
        }
      }
      if (worst) { removed.set(worst.id, "CHEAPER_DIRECT"); active = active.filter(line => line.lineId !== (worst as { id: string }).id); continue; }
    }
    break;
  }
  const finalPlan = active.length ? (() => { const result = consolidate(table, active, nowMs); return result.ok ? result.plan : null; })() : null;
  const outcomes: LineOutcome[] = lines.map((line): LineOutcome => {
    const reason = removed.get(line.lineId);
    if (!reason) {
      const mine = (finalPlan as ConsolidatedPlan).lines.find(entry => entry.lineId === line.lineId) as ConsolidatedLine;
      return { lineId: line.lineId, method: "consolidated", costMinor: mine.costMinor, etaLatest: mine.etaLatest };
    }
    const direct = bestDirect(table, line, nowMs, true);
    if (direct) return { lineId: line.lineId, method: "direct", reason, bandId: direct.bandId, costMinor: direct.costMinor, etaLatest: instant(direct.etaMs) };
    return { lineId: line.lineId, method: "needs_customer_decision", reason, alternatives: alternativesFor(table, line, active, nowMs) };
  });
  return {
    ...head, action: "settle", trigger, thresholdReached, ceilingReached, economical, consolidatedTotalMinor: consolidatedTotal, directTotalMinor: directTotal, outcomes, batchPlan: finalPlan,
  };
}

/** The jsonb the database's `settle_shipping_batch` takes. Only a settle evaluation becomes a decision; a wait never does. */
export function toBatchDecision(evaluation: BatchEvaluation): ShippingBatchDecisionV1 {
  if (evaluation.action !== "settle") throw new ShippingError("INPUT_INVALID", "only a settle evaluation becomes a decision");
  const dispatchLineIds: string[] = [];
  const directLines: { lineId: string; bandId: string; costMinor: number; etaLatest: string; reason: RemovalReason }[] = [];
  const consentLines: { lineId: string; reason: RemovalReason; alternatives: readonly Alternative[] }[] = [];
  for (const outcome of evaluation.outcomes) {
    if (outcome.method === "consolidated") dispatchLineIds.push(outcome.lineId);
    else if (outcome.method === "direct") directLines.push({ lineId: outcome.lineId, bandId: outcome.bandId, costMinor: outcome.costMinor, etaLatest: outcome.etaLatest, reason: outcome.reason });
    else consentLines.push({ lineId: outcome.lineId, reason: outcome.reason, alternatives: outcome.alternatives });
  }
  return {
    schemaVersion: "shipping-batch-decision.v1", trigger: evaluation.trigger, tableId: evaluation.tableId, tableSha256: evaluation.tableSha256,
    evaluatedAt: evaluation.evaluatedAt, dispatchLineIds, directLines, consentLines,
  };
}
