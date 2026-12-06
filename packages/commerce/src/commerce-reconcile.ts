import "server-only";
import { PaymentCapturedEventV1Schema } from "@vynvori/contracts/commerce-events";
import type { MedusaFetchOutcome } from "@vynvori/contracts/commerce-internal";
import type { CommerceHintV1 } from "./commerce-event-signature";
import { ingestCapturedPayment, pullCaptureEvent, type IngestDeps, type IngestResult, type IntakeEvent } from "./commerce-ingest";
import { parseHint, type HintHandler } from "./commerce-events-http";

/**
 * M4 S9 pull reconciler and hint dispatch (ADR-0030 D8, D9). Push accelerates, pull guarantees: every path (a pushed hint, a
 * stored event looked at again, an order found by the pull) ends in the same `ingestCapturedPayment`, which always fetches from
 * Medusa first and is idempotent per order, so a crash at any point converges on the next run. Refund and cancel hints are
 * recorded and parked for S10 (`NOT_HANDLED_YET`, no finding). Nothing here retries a call in a loop: one run is one bounded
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
  ingest: IngestDeps;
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

/** The receiver's handler and the re-check's: capture hints ingest; refund and cancel hints park for S10. */
export function hintDispatcher(deps: IngestDeps): HintHandler {
  return async (event, hint, signal) => {
    if (CAPTURE_HINTS.has(hint.eventName)) return ingestCapturedPayment(deps, { medusaOrderId: hint.orderId, medusaCaptureId: hint.captureId, event, signal });
    await deps.store.park(event, { code: "NOT_HANDLED_YET", medusaOrderId: hint.orderId, detail: { eventName: hint.eventName }, withFinding: false });
    return { outcome: "parked", code: "NOT_HANDLED_YET" };
  };
}

/** Re-dispatches one stored inbox event from its own recorded envelope (never from anything new). */
async function recheck(deps: IngestDeps, event: IntakeEvent, signal: AbortSignal): Promise<IngestResult | { outcome: string }> {
  if (event.producer === "vynvori-medusa") {
    const hint = parseHint(event.envelope);
    if (!hint) return { outcome: "unreadable" };
    return (await hintDispatcher(deps)(event, hint, signal)) as IngestResult;
  }
  if (event.producer === "vynvori-reconciler") {
    const parsed = PaymentCapturedEventV1Schema.safeParse(event.envelope);
    if (!parsed.success) return { outcome: "unreadable" };
    return ingestCapturedPayment(deps, { medusaOrderId: parsed.data.payload.medusaOrderId, medusaCaptureId: parsed.data.payload.medusaCaptureId, event, signal });
  }
  return { outcome: "unreadable" };
}

/** Ingests one order found by the pull, only once Medusa shows it fully captured (otherwise nothing is recorded yet). */
async function pullOne(deps: IngestDeps, orderId: string, signal: AbortSignal): Promise<IngestResult | { outcome: "not_captured" | "not_found" } | "unavailable"> {
  const payment = await deps.medusa.fetchPaymentState(orderId, signal).catch(() => ({ kind: "unavailable" as const, reason: "transport" as const }));
  if (payment.kind === "unavailable") return "unavailable";
  if (payment.kind === "not_found") return { outcome: "not_found" };
  const state = payment.value;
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
