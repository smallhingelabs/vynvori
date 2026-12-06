import "server-only";
import { OrderCanceledEventV1Schema, PaymentCapturedEventV1Schema, PaymentRefundedEventV1Schema } from "@vynvori/contracts/commerce-events";
import type { MedusaFetchOutcome } from "@vynvori/contracts/commerce-internal";
import type { CommerceHintV1 } from "./commerce-event-signature";
import {
  ingestCapturedPayment, ingestReversal, pullCancelEvent, pullCaptureEvent, pullRefundEvent, type IngestResult, type IntakeEvent, type ReversalDeps,
} from "./commerce-ingest";
import { parseHint, type HintHandler } from "./commerce-events-http";

/**
 * M4 S9 pull reconciler and hint dispatch (ADR-0030 D8, D9). Push accelerates, pull guarantees: every path (a pushed hint, a
 * stored event looked at again, an order found by the pull) ends in the same `ingestCapturedPayment`, which always fetches from
 * Medusa first and is idempotent per order, so a crash at any point converges on the next run. S10: refund and cancel hints, and
 * refunds or cancels the pull finds, go to `ingestReversal` (D10), which also re-fetches first. Nothing here retries a call in a loop: one run is one bounded
 * pass, and the operator (or a schedule) decides when the next pass happens. No page size, lease or page count has a default.
 */
export type ChangedOrdersPage = Readonly<{ orders: readonly Readonly<{ orderId: string; updatedAt: string }>[]; hasMore: boolean }>;
export type ReconcilePosition = Readonly<{ updatedAt: string; orderId: string }>;
export type ReconcileLease = Readonly<{ stream: string; token: string; after: ReconcilePosition | null }>;
export interface ReconcileStorePort {
  claim(stream: string, leaseSeconds: number): Promise<ReconcileLease | null>;
  advance(lease: ReconcileLease, to: ReconcilePosition): Promise<boolean>;
  release(lease: ReconcileLease): Promise<void>;
  /** Keyset pages of events to look at again, strictly after `afterInboxId` (null: from the start). */
  eventsToRecheck(limit: number, afterInboxId: string | null): Promise<readonly Readonly<{ inboxId: string; event: IntakeEvent }>[]>;
}
export type ReconcileDeps = Readonly<{
  ingest: ReversalDeps;
  changedOrders(after: ReconcilePosition | null, signal: AbortSignal): Promise<MedusaFetchOutcome<ChangedOrdersPage>>;
  store: ReconcileStorePort;
}>;
export type ReconcileOptions = Readonly<{ stream: string; leaseSeconds: number; pageSize: number; maxPages: number; signal: AbortSignal }>;
export type ReconcileReport = {
  status: "completed" | "busy" | "medusa_unavailable" | "lease_lost" | "stalled" | "store_failed" | "page_limit";
  rechecked: number; ordersSeen: number; outcomes: Record<string, number>;
};

const CAPTURE_HINTS = new Set<CommerceHintV1["eventName"]>(["order.placed", "payment.capture.created", "payment.captured"]);
const count = (report: ReconcileReport, result: IngestResult | { outcome: string }) => {
  const key = "code" in result ? `${result.outcome}:${result.code}` : result.outcome;
  report.outcomes[key] = (report.outcomes[key] ?? 0) + 1;
};

/** The receiver's handler and the re-check's: capture hints ingest the capture; refund and cancel hints record the reversal (S10). */
export function hintDispatcher(deps: ReversalDeps): HintHandler {
  return async (event, hint, signal) => {
    if (CAPTURE_HINTS.has(hint.eventName)) return ingestCapturedPayment(deps, { medusaOrderId: hint.orderId, medusaCaptureId: hint.captureId, event, signal });
    return ingestReversal(deps, { medusaOrderId: hint.orderId, event, signal });
  };
}

/**
 * Re-dispatches one stored inbox event from its own recorded envelope (never from anything new). Also the operator's manual
 * replay of one event (S10): replaying is always safe, because a processed or quarantined event answers `duplicate` and creates
 * nothing, and an envelope that no longer parses answers `unreadable` instead of throwing.
 */
export async function replayStoredEvent(deps: ReversalDeps, event: IntakeEvent, signal: AbortSignal): Promise<IngestResult | { outcome: string }> {
  return recheck(deps, event, signal);
}
async function recheck(deps: ReversalDeps, event: IntakeEvent, signal: AbortSignal): Promise<IngestResult | { outcome: string }> {
  if (event.producer === "vynvori-medusa") {
    const hint = parseHint(event.envelope);
    if (!hint) return { outcome: "unreadable" };
    return (await hintDispatcher(deps)(event, hint, signal)) as IngestResult;
  }
  if (event.producer === "vynvori-reconciler") {
    if (event.eventType === "commerce.payment_captured.v1") {
      const parsed = PaymentCapturedEventV1Schema.safeParse(event.envelope);
      if (!parsed.success) return { outcome: "unreadable" };
      return ingestCapturedPayment(deps, { medusaOrderId: parsed.data.payload.medusaOrderId, medusaCaptureId: parsed.data.payload.medusaCaptureId, event, signal });
    }
    const reversal = event.eventType === "commerce.payment_refunded.v1" ? PaymentRefundedEventV1Schema.safeParse(event.envelope)
      : event.eventType === "commerce.order_canceled.v1" ? OrderCanceledEventV1Schema.safeParse(event.envelope) : null;
    if (!reversal || !reversal.success) return { outcome: "unreadable" };
    return ingestReversal(deps, { medusaOrderId: reversal.data.payload.medusaOrderId, event, signal });
  }
  return { outcome: "unreadable" };
}

/**
 * One order found by the pull. A refund or cancel (S10) goes to `ingestReversal`, one event per refund and one per cancel, and
 * the capture is not ingested again (a reversed order is never newly ingested; the capture path would only quarantine it). So an
 * order refunded, even partly, before its capture was ingested gets NO job: the reversal raises REVERSAL_BEFORE_INTAKE and a
 * human decides (security review M2; a deliberate manual path, never an automatic print).
 * Otherwise the capture is ingested once Medusa shows the order fully captured (before that, nothing is recorded yet).
 */
async function pullOne(deps: ReversalDeps, orderId: string, signal: AbortSignal): Promise<IngestResult | { outcome: "not_captured" | "not_found" } | "unavailable"> {
  const payment = await deps.medusa.fetchPaymentState(orderId, signal).catch(() => ({ kind: "unavailable" as const, reason: "transport" as const }));
  if (payment.kind === "unavailable") return "unavailable";
  if (payment.kind === "not_found") return { outcome: "not_found" };
  const state = payment.value;
  if (state.orderCanceled || state.refunds.length > 0) {
    const events = [
      ...state.refunds.map(refund => pullRefundEvent({ medusaOrderId: orderId, medusaRefundId: refund.medusaRefundId, occurredAt: refund.createdAt })),
      ...(state.orderCanceled ? [pullCancelEvent({ medusaOrderId: orderId })] : []),
    ];
    let last: IngestResult = { outcome: "recorded" };
    for (const event of events) {
      last = await ingestReversal(deps, { medusaOrderId: orderId, event, signal });
      if ("code" in last && last.code === "MEDUSA_UNAVAILABLE") return "unavailable";
    }
    return last;
  }
  if (state.capturedMinor < state.orderTotalMinor || state.captures.length === 0) return { outcome: "not_captured" };
  const latest = [...state.captures].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).at(-1)!;
  const event = pullCaptureEvent({ medusaOrderId: orderId, medusaPaymentId: latest.medusaPaymentId, medusaCaptureId: latest.medusaCaptureId, occurredAt: latest.createdAt });
  return ingestCapturedPayment(deps, { medusaOrderId: orderId, medusaCaptureId: latest.medusaCaptureId, event, signal });
}

export async function reconcileOnce(deps: ReconcileDeps, options: ReconcileOptions): Promise<ReconcileReport> {
  const { stream, leaseSeconds, pageSize, maxPages, signal } = options;
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || !Number.isSafeInteger(maxPages) || maxPages < 1 || !Number.isSafeInteger(leaseSeconds) || leaseSeconds < 1) throw new Error("Invalid reconcile options");
  const report: ReconcileReport = { status: "completed", rechecked: 0, ordersSeen: 0, outcomes: {} };
  const lease = await deps.store.claim(stream, leaseSeconds);
  if (!lease) return { ...report, status: "busy" };
  try {
    // 1. Events already recorded but not finished: a receiver crash after recording, Medusa unavailable, not captured yet.
    //    Keyset pages by inbox id, at most maxPages, so events that stay parked never starve newer ones.
    let afterInbox: string | null = null;
    for (let page = 0; page < maxPages; page++) {
      let batch;
      try { batch = await deps.store.eventsToRecheck(pageSize, afterInbox); } catch { report.status = "store_failed"; return report; }
      for (const { event } of batch) {
        try { count(report, await recheck(deps.ingest, event, signal)); report.rechecked++; }
        catch { report.status = "store_failed"; return report; }
      }
      if (batch.length < pageSize) break;
      afterInbox = batch.at(-1)!.inboxId;
    }
    // 2. Orders Medusa changed since the cursor. The cursor moves only after every order on the page was handled.
    let after = lease.after;
    for (let page = 0; page < maxPages; page++) {
      const listed = await deps.changedOrders(after, signal).catch(() => ({ kind: "unavailable" as const, reason: "transport" as const }));
      if (listed.kind !== "found") { report.status = "medusa_unavailable"; return report; }
      const orders = listed.value.orders;
      for (const row of orders) {
        let result;
        try { result = await pullOne(deps.ingest, row.orderId, signal); } catch { report.status = "store_failed"; return report; }
        if (result === "unavailable") { report.status = "medusa_unavailable"; return report; }
        count(report, result); report.ordersSeen++;
      }
      const last = orders.at(-1);
      if (last) {
        if (after && last.updatedAt === after.updatedAt && last.orderId === after.orderId) { report.status = "stalled"; return report; }
        if (!(await deps.store.advance(lease, { updatedAt: last.updatedAt, orderId: last.orderId }))) { report.status = "lease_lost"; return report; }
        after = { updatedAt: last.updatedAt, orderId: last.orderId };
      }
      if (!listed.value.hasMore) return report;
    }
    report.status = "page_limit";
    return report;
  } finally {
    await deps.store.release(lease).catch(() => undefined);
  }
}
