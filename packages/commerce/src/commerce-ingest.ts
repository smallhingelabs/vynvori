import "server-only";
import {
  OrderCanceledEventV1Schema, PaymentCapturedEventV1Schema, PaymentRefundedEventV1Schema, type PaymentCapturedEventV1,
} from "@vynvori/contracts/commerce-events";
import {
  MedusaOrderSnapshotV1Schema, MedusaPaymentStateV1Schema, type CommerceQuoteRecordV1, type MedusaCommercePort, type MedusaFetchOutcome,
  type MedusaOrderSnapshotV1, type MedusaPaymentStateV1,
} from "@vynvori/contracts/commerce-internal";
import { PersonalizedLineMetadataV1Schema } from "@vynvori/contracts/commerce-quote";
import { personalizationKey, verifyQuote, type QuoteKeyRing } from "./commerce-quote-core";

/**
 * M4 S8 `ingestCapturedPayment` (ADR-0030 D9). Fetches the order and its payment state from Medusa (the authoritative source:
 * an event is only a hint, doc 10), verifies every personalized line against its signed quote, then hands the verified facts to
 * the intake store, which commits them in ONE Neon transaction. Any mismatch QUARANTINES the event with a coarse code and a
 * finding for a human, and creates nothing. Medusa unavailable PARKS the event for the reconciler, never reads as "not paid" or
 * "no order". A line M4 does not handle (a credit package, anything unknown) PARKS the whole order with a finding and grants
 * nothing. Nothing auto-corrects, and nothing is retried here (no uncontrolled retry: the reconciler decides when to look again).
 * No ledger import (D13), no price, limit or lifetime default; this module never writes Medusa.
 */
export type IntakeEvent = Readonly<{ producer: string; eventId: string; nonce: string; eventType: string; envelope: Record<string, unknown> }>;
export type VerifiedOrder = Readonly<{
  medusaOrderId: string; ownerUserId: string; medusaCustomerId: string; storefrontId: string; medusaSalesChannelId: string;
  medusaRegionId: string; shippingOptionIds: readonly string[]; currency: string; totalMinor: number; capturedMinor: number;
  medusaCaptureId: string; disputeStatus: "none" | "unknown"; sandbox: boolean; placedAt: string; verifiedAt: string;
}>;
export type VerifiedLine = Readonly<{
  medusaLineItemId: string; quoteId: string; compositionId: string; compositionVersionId: string; sceneSha256: string;
  printProfileId: string; printProfileVersion: string;
}>;
type StoreOutcome = { kind: string };
/** Implemented by `@vynvori/db/commerce-intake` (the runtime wires it, S9); a synthetic store in unit tests. */
export interface IntakeStorePort {
  ownerForCustomer(medusaCustomerId: string): Promise<string | null>;
  quoteForOwner(quoteId: string, ownerUserId: string): Promise<CommerceQuoteRecordV1 | null>;
  sceneOfVersion(compositionId: string, compositionVersionId: string): Promise<string | null>;
  recordVerified(event: IntakeEvent, order: VerifiedOrder, lines: readonly VerifiedLine[]): Promise<StoreOutcome>;
  quarantine(event: IntakeEvent, input: { code: IngestCode; medusaOrderId: string | null; detail: Record<string, string | number | boolean | null> }): Promise<StoreOutcome>;
  park(event: IntakeEvent, input: { code: IngestCode; medusaOrderId: string | null; detail: Record<string, string | number | boolean | null>; withFinding: boolean }): Promise<StoreOutcome>;
}
/** S10 (D10): records an order's refunds and cancel in one transaction (`recordReversal` in `@vynvori/db/commerce-intake`). */
export interface ReversalStorePort {
  recordReversal(event: IntakeEvent, reversal: VerifiedReversal): Promise<StoreOutcome>;
}
export type ReversalDeps = Readonly<{ medusa: MedusaCommercePort; store: IntakeStorePort & ReversalStorePort; config: IngestConfig; now: () => Date }>;
/** The authoritative refund and cancel state of one order, fetched from Medusa (never taken from the event). */
export type VerifiedReversal = Readonly<{
  medusaOrderId: string; orderCanceled: boolean; capturedMinor: number; refundedMinor: number;
  refunds: readonly Readonly<{ medusaRefundId: string; amountMinor: number }>[]; verifiedAt: string;
}>;
export type IngestConfig = Readonly<{
  /** The deploy's brand (D6, from `BRAND`, never a request). */
  storefrontId: string;
  medusaSalesChannelId: string;
  /** True only on a sandbox deployment: a `sandbox_quote_only` quote is never ingested anywhere else (D3). */
  sandboxDeployment: boolean;
  keyRing: QuoteKeyRing;
}>;
export type IngestDeps = Readonly<{ medusa: MedusaCommercePort; store: IntakeStorePort; config: IngestConfig; now: () => Date }>;

/** Coarse codes only (they become inbox status reasons and finding codes). */
export type IngestCode =
  | "MEDUSA_UNAVAILABLE" | "ORDER_NOT_FOUND" | "ORDER_MISMATCH" | "PAYMENT_MISMATCH" | "CAPTURE_MISMATCH" | "CAPTURE_NOT_FOUND"
  | "ORDER_CANCELED" | "ORDER_REFUNDED" | "DISPUTE_OPEN" | "CHANNEL_MISMATCH" | "OWNER_UNMAPPED" | "UNSUPPORTED_LINE"
  | "LINE_METADATA_INVALID" | "LINE_QUANTITY" | "STOREFRONT_MISMATCH" | "QUOTE_NOT_FOUND" | "QUOTE_INVALID" | "QUOTE_MISMATCH"
  | "QUOTE_REUSED" | "QUOTE_EXPIRED" | "VERSION_MISMATCH" | "SANDBOX_QUOTE_OUTSIDE_SANDBOX" | "NO_SHIPPING_METHOD" | "ORDER_DRIFT" | "NOT_CAPTURED" | "NOT_HANDLED_YET"
  | "ORDER_NOT_INGESTED";
export type IngestResult =
  | { outcome: "ingested" | "already_ingested" | "duplicate" | "event_conflict" }
  | { outcome: "reversed" | "partial_refund" | "recorded" | "nothing_captured" }
  | { outcome: "quarantined" | "parked"; code: IngestCode };

const MEDUSA_ID = /^[A-Za-z0-9_]{1,128}$/;
/** Same technical bound as the store's (`@vynvori/db/commerce-intake`): refunds of one order in one fetch. */
const MAX_REFUNDS = 200;
/**
 * The payment state carries no cancel time, and a pull event must be byte-stable so that a second pull of the same cancelled
 * order is a duplicate, not an event conflict (security review L1). The cancel event's `occurredAt` is therefore this fixed
 * marker, never a fetch time; consumers read the time the outbox row was written.
 */
export const PULL_CANCEL_OCCURRED_AT = "1970-01-01T00:00:00.000Z";
export class IngestInputError extends Error { constructor() { super("INGEST_INPUT_INVALID"); this.name = "IngestInputError"; } }

/** A port that throws is treated exactly like one that answered `unavailable`: it never reads as "no order" or "not paid". */
async function read<T>(call: () => Promise<MedusaFetchOutcome<T>>): Promise<MedusaFetchOutcome<T>> {
  try { return await call(); } catch { return { kind: "unavailable", reason: "transport" }; }
}

class Hold extends Error {
  constructor(readonly action: "quarantine" | "park", readonly code: IngestCode, readonly detail: Record<string, string | number | boolean | null> = {}, readonly withFinding = true) { super(code); }
}
const quarantine = (code: IngestCode, detail: Record<string, string | number | boolean | null> = {}) => new Hold("quarantine", code, detail);

function verifyPayment(order: MedusaOrderSnapshotV1, payment: MedusaPaymentStateV1, captureId: string | null) {
  if (payment.medusaOrderId !== order.medusaOrderId || payment.currency !== order.currency || payment.orderTotalMinor !== order.totalMinor) throw quarantine("PAYMENT_MISMATCH");
  if (payment.orderCanceled) throw quarantine("ORDER_CANCELED");
  if (payment.refundedMinor > 0) throw quarantine("ORDER_REFUNDED", { refundedMinor: payment.refundedMinor });
  if (payment.disputeStatus === "open") throw quarantine("DISPUTE_OPEN");
  // D9 as amended (fact 8): paid is captured == total, read from the payment collection; the order status is not read.
  // S9: an order.placed (or partial-capture) hint can arrive before the full capture. Less than the total captured is not a
  // mismatch yet: the event parks WITHOUT a finding and the reconciler looks again. More than the total is a mismatch.
  if (payment.capturedMinor < payment.orderTotalMinor) throw new Hold("park", "NOT_CAPTURED", { capturedMinor: payment.capturedMinor, totalMinor: payment.orderTotalMinor }, false);
  if (payment.capturedMinor !== payment.orderTotalMinor) throw quarantine("CAPTURE_MISMATCH", { capturedMinor: payment.capturedMinor, totalMinor: payment.orderTotalMinor });
  // Latest by time, not by array order (security review L2).
  const latest = [...payment.captures].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).at(-1);
  const capture = captureId === null ? latest : payment.captures.find(row => row.medusaCaptureId === captureId);
  if (!capture) throw quarantine("CAPTURE_NOT_FOUND");
  return capture.medusaCaptureId;
}

async function verifyLines(deps: IngestDeps, order: MedusaOrderSnapshotV1, ownerUserId: string): Promise<VerifiedLine[]> {
  // Line kinds first: an order with any line M4 does not handle is parked whole and grants nothing (credit packages: W3, M7).
  const parsed = order.lines.map(line => {
    const tagged = line.metadata !== null && typeof line.metadata === "object" && (line.metadata as Record<string, unknown>).vynvori === "personalized-line.v1";
    return { line, tagged, metadata: tagged ? PersonalizedLineMetadataV1Schema.safeParse(line.metadata) : null };
  });
  const unsupported = parsed.filter(entry => !entry.tagged);
  if (unsupported.length > 0) throw new Hold("park", "UNSUPPORTED_LINE", { lines: unsupported.length, firstLine: unsupported[0]!.line.medusaLineItemId });
  const verified: VerifiedLine[] = [], quotes = new Set<string>();
  for (const { line, metadata } of parsed) {
    if (!metadata || !metadata.success) throw quarantine("LINE_METADATA_INVALID", { line: line.medusaLineItemId });
    const meta = metadata.data;
    if (line.quantity !== 1) throw quarantine("LINE_QUANTITY", { line: line.medusaLineItemId });
    if (meta.storefrontId !== deps.config.storefrontId) throw quarantine("STOREFRONT_MISMATCH", { line: line.medusaLineItemId });
    if (quotes.has(meta.quoteId)) throw quarantine("QUOTE_REUSED", { line: line.medusaLineItemId });
    quotes.add(meta.quoteId);
    // Owner binding: the quote must belong to the user mapped to the order's customer, so another user's quote is NOT FOUND here.
    const quote = await deps.store.quoteForOwner(meta.quoteId, ownerUserId);
    if (!quote) throw quarantine("QUOTE_NOT_FOUND", { line: line.medusaLineItemId, quoteId: meta.quoteId });
    // Hash and HMAC under an accepted key. Checked at issue time: expiry was enforced at completion (S6) and a paid order is not
    // refused because its quote expired after the customer paid.
    if (!verifyQuote(quote, deps.config.keyRing, new Date(quote.issuedAt)).ok) throw quarantine("QUOTE_INVALID", { line: line.medusaLineItemId, quoteId: quote.quoteId });
    // Expiry against the ORDER's placement time, not intake time (security review M3): a cart completed after the quote expired
    // is quarantined, while a paid order whose quote expired only after the customer paid is not refused.
    const placed = Date.parse(order.placedAt);
    if (!(placed >= Date.parse(quote.issuedAt) && placed < Date.parse(quote.expiresAt))) throw quarantine("QUOTE_EXPIRED", { line: line.medusaLineItemId, quoteId: quote.quoteId });
    if (quote.storefrontId !== deps.config.storefrontId || quote.medusaSalesChannelId !== order.medusaSalesChannelId || quote.medusaRegionId !== order.medusaRegionId
      || quote.medusaVariantId !== line.medusaVariantId || quote.currency !== order.currency || quote.unitPriceMinor !== line.unitPriceMinor
      || quote.compositionVersionId !== meta.compositionVersionId || quote.sceneSha256 !== meta.sceneSha256 || personalizationKey(quote.quoteId) !== meta.personalizationKey)
      throw quarantine("QUOTE_MISMATCH", { line: line.medusaLineItemId, quoteId: quote.quoteId });
    if (quote.profileStatus === "sandbox_quote_only" && !deps.config.sandboxDeployment) throw quarantine("SANDBOX_QUOTE_OUTSIDE_SANDBOX", { quoteId: quote.quoteId });
    const scene = await deps.store.sceneOfVersion(quote.compositionId, quote.compositionVersionId);
    if (scene !== quote.sceneSha256) throw quarantine("VERSION_MISMATCH", { quoteId: quote.quoteId });
    verified.push({ medusaLineItemId: line.medusaLineItemId, quoteId: quote.quoteId, compositionId: quote.compositionId, compositionVersionId: quote.compositionVersionId,
      sceneSha256: quote.sceneSha256, printProfileId: quote.printProfileId, printProfileVersion: quote.printProfileVersion });
  }
  return verified;
}

/**
 * D9. `medusaCaptureId` is the capture the event named, or null when the event did not carry one (Medusa's `payment.captured`
 * carries only the payment id); then the latest fetched capture is recorded. Returns what happened; it throws only when the
 * intake store itself fails (the transaction rolled back, nothing was created, and the caller may look again later).
 */
export async function ingestCapturedPayment(deps: IngestDeps, input: { medusaOrderId: string; medusaCaptureId: string | null; event: IntakeEvent; signal: AbortSignal }): Promise<IngestResult> {
  if (!input || typeof input.medusaOrderId !== "string" || !MEDUSA_ID.test(input.medusaOrderId)
    || (input.medusaCaptureId !== null && (typeof input.medusaCaptureId !== "string" || !MEDUSA_ID.test(input.medusaCaptureId)))
    || !(input.signal instanceof AbortSignal) || !input.event) throw new IngestInputError();
  const orderId = input.medusaOrderId;
  try {
    const fetchedOrder = await read(() => deps.medusa.fetchOrder(orderId, input.signal));
    if (fetchedOrder.kind === "unavailable") throw new Hold("park", "MEDUSA_UNAVAILABLE", { reason: fetchedOrder.reason }, fetchedOrder.reason === "invalid_response");
    if (fetchedOrder.kind === "not_found") throw quarantine("ORDER_NOT_FOUND");
    const orderParsed = MedusaOrderSnapshotV1Schema.safeParse(fetchedOrder.value);
    // A response that does not parse is schema drift, not an outage: parked WITH a finding so it never waits silently (review L1).
    if (!orderParsed.success) throw new Hold("park", "MEDUSA_UNAVAILABLE", { reason: "invalid_response" }, true);
    const order = orderParsed.data;
    if (order.medusaOrderId !== orderId) throw quarantine("ORDER_MISMATCH");
    const fetchedPayment = await read(() => deps.medusa.fetchPaymentState(orderId, input.signal));
    if (fetchedPayment.kind === "unavailable") throw new Hold("park", "MEDUSA_UNAVAILABLE", { reason: fetchedPayment.reason }, fetchedPayment.reason === "invalid_response");
    if (fetchedPayment.kind === "not_found") throw quarantine("ORDER_NOT_FOUND");
    const paymentParsed = MedusaPaymentStateV1Schema.safeParse(fetchedPayment.value);
    if (!paymentParsed.success) throw new Hold("park", "MEDUSA_UNAVAILABLE", { reason: "invalid_response" }, true);
    const payment = paymentParsed.data;
    const captureId = verifyPayment(order, payment, input.medusaCaptureId);
    if (order.medusaSalesChannelId !== deps.config.medusaSalesChannelId) throw quarantine("CHANNEL_MISMATCH");
    if (order.shippingOptionIds.length === 0) throw quarantine("NO_SHIPPING_METHOD");
    const ownerUserId = await deps.store.ownerForCustomer(order.medusaCustomerId);
    if (!ownerUserId) throw quarantine("OWNER_UNMAPPED");
    const lines = await verifyLines(deps, order, ownerUserId);
    // The personalized lines alone can never cost more than the order (shipping and tax only add): review L5.
    if (order.lines.reduce((sum, line) => sum + line.unitPriceMinor * line.quantity, 0) > order.totalMinor) throw quarantine("ORDER_MISMATCH", { reason: "lines_exceed_total" });
    const outcome = await deps.store.recordVerified(input.event, {
      medusaOrderId: order.medusaOrderId, ownerUserId, medusaCustomerId: order.medusaCustomerId, storefrontId: deps.config.storefrontId,
      medusaSalesChannelId: order.medusaSalesChannelId, medusaRegionId: order.medusaRegionId, shippingOptionIds: order.shippingOptionIds,
      currency: order.currency, totalMinor: order.totalMinor, capturedMinor: payment.capturedMinor, medusaCaptureId: captureId,
      disputeStatus: payment.disputeStatus === "none" ? "none" : "unknown", sandbox: deps.config.sandboxDeployment, placedAt: order.placedAt,
      verifiedAt: deps.now().toISOString(),
    }, lines);
    if (outcome.kind === "ingested" || outcome.kind === "already_ingested" || outcome.kind === "duplicate" || outcome.kind === "event_conflict") return { outcome: outcome.kind };
    if (outcome.kind === "order_drift") return { outcome: "quarantined", code: "ORDER_DRIFT" };
    if (outcome.kind === "quote_reused") throw quarantine("QUOTE_REUSED", { reason: "used_on_another_order" });
    throw new Error("unexpected intake outcome");
  } catch (error) {
    if (!(error instanceof Hold)) throw error;
    const held = error.action === "quarantine"
      ? await deps.store.quarantine(input.event, { code: error.code, medusaOrderId: orderId, detail: error.detail })
      : await deps.store.park(input.event, { code: error.code, medusaOrderId: orderId, detail: error.detail, withFinding: error.withFinding });
    if (held.kind === "duplicate" || held.kind === "event_conflict") return { outcome: held.kind };
    return { outcome: error.action === "quarantine" ? "quarantined" : "parked", code: error.code };
  }
}

/**
 * The inbox event for pull-derived work (D9): a synthetic `capture:{captureId}` event id from the reconciler, so a capture found by
 * the pull and the same capture pushed by Medusa both land on one order (the store's order-level idempotency), never two.
 */
export function pullCaptureEvent(input: { medusaOrderId: string; medusaPaymentId: string; medusaCaptureId: string; occurredAt: string }): IntakeEvent {
  const eventId = `capture:${input.medusaCaptureId}`;
  const envelope: PaymentCapturedEventV1 = PaymentCapturedEventV1Schema.parse({
    eventId, eventType: "commerce.payment_captured.v1", occurredAt: input.occurredAt, producer: "vynvori-reconciler", schemaVersion: 1,
    aggregateType: "order", aggregateId: input.medusaOrderId, correlationId: eventId, idempotencyKey: eventId,
    payload: { medusaOrderId: input.medusaOrderId, medusaPaymentId: input.medusaPaymentId, medusaCaptureId: input.medusaCaptureId },
  });
  return Object.freeze({ producer: "vynvori-reconciler", eventId, nonce: eventId, eventType: "commerce.payment_captured.v1", envelope: envelope as unknown as Record<string, unknown> });
}

/**
 * M4 S10 (ADR-0030 D10): refund, cancel and out-of-order. Any refund or cancel event (a pushed hint, or one the pull derived) is
 * only a pointer to the order: the refund list, the cancel flag and the captured amount are fetched from Medusa here, and the
 * store records them against the mirror it verified at intake. A cancel of a captured order arrives as `order.canceled` plus a
 * refund with no `payment.refunded` (fact 10), so refunds are always read from the fetched list. Medusa unavailable parks; a
 * response that does not parse parks with a finding; nothing is retried here.
 */
export async function ingestReversal(deps: ReversalDeps, input: { medusaOrderId: string; event: IntakeEvent; signal: AbortSignal }): Promise<IngestResult> {
  if (!input || typeof input.medusaOrderId !== "string" || !MEDUSA_ID.test(input.medusaOrderId) || !(input.signal instanceof AbortSignal) || !input.event) throw new IngestInputError();
  const orderId = input.medusaOrderId;
  try {
    const fetched = await read(() => deps.medusa.fetchPaymentState(orderId, input.signal));
    if (fetched.kind === "unavailable") throw new Hold("park", "MEDUSA_UNAVAILABLE", { reason: fetched.reason }, fetched.reason === "invalid_response");
    // Not found PARKS with a finding rather than quarantining (security review M3): a refund hint that outruns Medusa's own read
    // must not be closed for good. A parked event is still processed when the pull derives the same event id later.
    if (fetched.kind === "not_found") throw new Hold("park", "ORDER_NOT_FOUND", {}, true);
    const parsed = MedusaPaymentStateV1Schema.safeParse(fetched.value);
    if (!parsed.success) throw new Hold("park", "MEDUSA_UNAVAILABLE", { reason: "invalid_response" }, true);
    const payment = parsed.data;
    if (payment.medusaOrderId !== orderId) throw quarantine("ORDER_MISMATCH");
    // The store refuses a refund id listed twice or an unbounded list; Medusa data that does that is drift, parked with a finding
    // here instead of failing the store call and leaving the event silently unrecorded (security review L3).
    if (new Set(payment.refunds.map(refund => refund.medusaRefundId)).size !== payment.refunds.length || payment.refunds.length > MAX_REFUNDS)
      throw new Hold("park", "MEDUSA_UNAVAILABLE", { reason: "invalid_response" }, true);
    const outcome = await deps.store.recordReversal(input.event, {
      medusaOrderId: orderId, orderCanceled: payment.orderCanceled, capturedMinor: payment.capturedMinor, refundedMinor: payment.refundedMinor,
      refunds: payment.refunds.map(refund => ({ medusaRefundId: refund.medusaRefundId, amountMinor: refund.amountMinor })), verifiedAt: deps.now().toISOString(),
    });
    switch (outcome.kind) {
      case "reversed": case "partial_refund": case "recorded": case "nothing_captured": case "duplicate": case "event_conflict": return { outcome: outcome.kind };
      case "not_ingested": return { outcome: "parked", code: "ORDER_NOT_INGESTED" };
      default: throw new Error("unexpected reversal outcome");
    }
  } catch (error) {
    if (!(error instanceof Hold)) throw error;
    const held = error.action === "quarantine"
      ? await deps.store.quarantine(input.event, { code: error.code, medusaOrderId: orderId, detail: error.detail })
      : await deps.store.park(input.event, { code: error.code, medusaOrderId: orderId, detail: error.detail, withFinding: error.withFinding });
    if (held.kind === "duplicate" || held.kind === "event_conflict") return { outcome: held.kind };
    return { outcome: error.action === "quarantine" ? "quarantined" : "parked", code: error.code };
  }
}

/** The pull's event for one refund it found: `refund:{refundId}`, so a refund seen by push and pull records once. */
export function pullRefundEvent(input: { medusaOrderId: string; medusaRefundId: string; occurredAt: string }): IntakeEvent {
  const eventId = `refund:${input.medusaRefundId}`;
  const envelope = PaymentRefundedEventV1Schema.parse({
    eventId, eventType: "commerce.payment_refunded.v1", occurredAt: input.occurredAt, producer: "vynvori-reconciler", schemaVersion: 1,
    aggregateType: "order", aggregateId: input.medusaOrderId, correlationId: eventId, idempotencyKey: eventId,
    payload: { medusaOrderId: input.medusaOrderId, medusaRefundId: input.medusaRefundId },
  });
  return Object.freeze({ producer: "vynvori-reconciler", eventId, nonce: eventId, eventType: "commerce.payment_refunded.v1", envelope: envelope as unknown as Record<string, unknown> });
}

/** The pull's event for a cancelled order: `cancel:{orderId}` (one cancel per order). */
export function pullCancelEvent(input: { medusaOrderId: string }): IntakeEvent {
  const eventId = `cancel:${input.medusaOrderId}`;
  const envelope = OrderCanceledEventV1Schema.parse({
    eventId, eventType: "commerce.order_canceled.v1", occurredAt: PULL_CANCEL_OCCURRED_AT, producer: "vynvori-reconciler", schemaVersion: 1,
    aggregateType: "order", aggregateId: input.medusaOrderId, correlationId: eventId, idempotencyKey: eventId, payload: { medusaOrderId: input.medusaOrderId },
  });
  return Object.freeze({ producer: "vynvori-reconciler", eventId, nonce: eventId, eventType: "commerce.order_canceled.v1", envelope: envelope as unknown as Record<string, unknown> });
}
