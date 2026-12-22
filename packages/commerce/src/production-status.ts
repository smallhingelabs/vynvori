/**
 * M5 S10 (ADR-0031 D14; doc 11 "Status model"): the customer-visible order status. A PURE, read-only projection of the Neon production job state
 * plus Medusa payment and fulfilment evidence onto the twelve doc 11 labels. It is never a third writable state: nothing here reads or writes a
 * store, and the caller passes in every fact. No clock, no randomness, no I/O, no environment, no value.
 *
 * Rules (each one is a table test):
 *  - `Printing` (and `Sent to print partner`, `Packed`, `Awaiting dispatch`, `Shipped`, `Delivered`) is never shown unless a human QA approval is
 *    recorded for the current binding AND fresh Medusa payment evidence is present and clean. Absent evidence fails closed to `Support review`;
 *    it never fills in a friendlier label.
 *  - A refunded, cancelled, disputed or unverified payment, an active hold, a cancelled job, a production exception, a blocked preflight and any
 *    state this module does not know are `Support review`. The customer is never told why (the reason can name staff or evidence).
 *  - `Shipped` needs carrier evidence of movement AND Medusa's own shipped fulfilment; `Delivered` needs carrier delivery evidence AND Medusa's
 *    delivered fulfilment. Neon saying `shipped` alone shows `Awaiting dispatch`: the label never claims more than the evidence supports.
 *  - Carrier updates are monotonic: a stale or out-of-order update never lowers the carrier position, and an exception that is older than any
 *    other carrier event, or that follows a delivery, is ignored (`reduceCarrierEvidence`).
 *  - No ETA exists in the output (the contract has no field). An ETA may come only from an approved rate-table version (S13).
 *
 * Storefront neutral by construction: nothing here branches on a brand (a static test scans for brand ids).
 */
import {
  ProductionOrderStatusV1Schema, type ProductionOrderStatusV1, type ProductionStatusLabel,
} from "@vynvori/contracts/production-public";

export const CARRIER_STATUSES = Object.freeze(["label_created", "in_transit", "out_for_delivery", "delivered", "exception"] as const);
export type CarrierStatus = (typeof CARRIER_STATUSES)[number];
export type CarrierEvent = Readonly<{ status: CarrierStatus; occurredAt: string }>;

/** What the carrier evidence supports, after ordering. `position` is the furthest non-exception rank reached, or null. */
export type CarrierPosition = Readonly<{ position: Exclude<CarrierStatus, "exception"> | null; moved: boolean; delivered: boolean; exception: boolean }>;

const RANK: Readonly<Record<Exclude<CarrierStatus, "exception">, number>> = Object.freeze({ label_created: 0, in_transit: 1, out_for_delivery: 2, delivered: 3 });
const BY_RANK = Object.freeze(["label_created", "in_transit", "out_for_delivery", "delivered"] as const);
const instant = (value: unknown): number => (typeof value === "string" ? Date.parse(value) : Number.NaN);

/**
 * Order-independent and monotonic. Events with an unknown status or an unparseable time are ignored (fail closed: they prove nothing). The
 * position is the highest rank seen, whatever order the events arrive in, so a late `in_transit` after `delivered` changes nothing. An
 * `exception` counts only when it is strictly later than every non-exception event and nothing has been delivered.
 */
export function reduceCarrierEvidence(events: readonly CarrierEvent[]): CarrierPosition {
  let top = -1, latestMovement = Number.NEGATIVE_INFINITY, latestException = Number.NEGATIVE_INFINITY;
  for (const event of events) {
    const at = instant(event?.occurredAt);
    if (Number.isNaN(at) || typeof event?.status !== "string") continue;
    if (event.status === "exception") { latestException = Math.max(latestException, at); continue; }
    if (!Object.hasOwn(RANK, event.status)) continue;
    top = Math.max(top, RANK[event.status]);
    latestMovement = Math.max(latestMovement, at);
  }
  const delivered = top === RANK.delivered;
  return Object.freeze({
    position: top < 0 ? null : BY_RANK[top] as CarrierPosition["position"],
    moved: top >= RANK.in_transit,
    delivered,
    exception: !delivered && latestException > latestMovement,
  });
}

/** Fresh Medusa payment truth for the order (the same shape the release guard checks; refunds and disputes are never partially trusted). */
export type PaymentEvidence = Readonly<{ captured: boolean; refunded: boolean; canceled: boolean; disputeStatus: "none" | "open" | "unknown" }>;
export type FulfilmentEvidence = Readonly<{ carrierEvents: readonly CarrierEvent[]; medusaShipped: boolean; medusaDelivered: boolean }>;

/** Neon facts for one line. `proofAvailable`: a rendered, paired proof exists for the current binding. `humanQaApproved`: valid approvals reach the required count. */
export type ProductionLineFacts = Readonly<{
  medusaLineItemId: string;
  state: string;
  stateAt: string;
  proofAvailable: boolean;
  humanQaApproved: boolean;
  onHold: boolean;
  fulfilment: FulfilmentEvidence | null;
}>;

export type LabelDecision = Readonly<{ label: ProductionStatusLabel; proofApprovalPending: boolean }>;
const SUPPORT: LabelDecision = Object.freeze({ label: "Support review", proofApprovalPending: false });
const plain = (label: ProductionStatusLabel): LabelDecision => Object.freeze({ label, proofApprovalPending: false });

const paymentClean = (payment: PaymentEvidence): boolean =>
  payment.captured === true && payment.refunded === false && payment.canceled === false && payment.disputeStatus === "none";

/** The label for one line. `payment` is order-level evidence; `null` means it was not fetched (allowed only before release). */
export function labelForLine(line: ProductionLineFacts, payment: PaymentEvidence | null): LabelDecision {
  if (line.onHold) return SUPPORT;
  if (payment !== null && !paymentClean(payment)) return SUPPORT;
  switch (line.state) {
    case "pending_asset_verification": return plain("Checking artwork");
    case "preflight_pending": return plain("Preparing proof");
    case "awaiting_human_qa": return plain("Awaiting human quality approval");
    case "needs_customer_reapproval":
      return line.proofAvailable ? Object.freeze({ label: "Awaiting customer proof approval", proofApprovalPending: true }) : SUPPORT;
    case "approved_for_print": return line.humanQaApproved ? plain("Approved for production") : SUPPORT;
    case "released_to_partner": case "printing": case "printed": case "packed": case "awaiting_dispatch": case "shipped": case "delivered": break;
    default: return SUPPORT; // preflight_blocked, cancelled_before_release, production_exception and anything unknown
  }
  // Everything below follows release: human QA and a clean, fetched payment are both required, whatever the job row says.
  if (!line.humanQaApproved || payment === null) return SUPPORT;
  const carrier = reduceCarrierEvidence(line.fulfilment?.carrierEvents ?? []);
  switch (line.state) {
    case "released_to_partner": return plain("Sent to print partner");
    case "printing": case "printed": return plain("Printing");
    case "packed": return plain("Packed");
    case "awaiting_dispatch": return plain("Awaiting dispatch");
    default: {
      // shipped | delivered
      if (carrier.exception) return SUPPORT;
      const shipped = carrier.moved && line.fulfilment?.medusaShipped === true;
      if (line.state === "delivered" && carrier.delivered && line.fulfilment?.medusaDelivered === true && shipped) return plain("Delivered");
      return plain(shipped ? "Shipped" : "Awaiting dispatch");
    }
  }
}

export type OrderFacts = Readonly<{
  medusaOrderId: string; storefrontId: string; payment: PaymentEvidence | null; lines: readonly ProductionLineFacts[];
}>;

/** The whole order view, re-parsed with the strict public schema so nothing outside the contract can leave. An order with no job lines throws (the route answers NOT_FOUND). */
export function projectOrderStatus(order: OrderFacts): ProductionOrderStatusV1 {
  return ProductionOrderStatusV1Schema.parse({
    schemaVersion: "production-order-status.v1",
    medusaOrderId: order.medusaOrderId,
    storefrontId: order.storefrontId,
    lines: order.lines.map(line => {
      const decision = labelForLine(line, order.payment);
      return {
        medusaLineItemId: line.medusaLineItemId, label: decision.label, proofApprovalPending: decision.proofApprovalPending,
        updatedAt: new Date(line.stateAt).toISOString(),
      };
    }),
  });
}
