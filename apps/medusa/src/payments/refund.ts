/**
 * Payments P6 (ADR-0029 D5; closes G-01 "refund issuing has no owner" for payments): the operator refund command's checks.
 * The admin route reads the order, `planRefund` decides, and Medusa's own refund workflow moves the money to the SAME tender
 * with the operator's idempotency key. Medusa 2.23.1 matches that key on the payment's refunds (soft-deleted failed ones
 * included): a succeeded refund replays without a provider call, a failed one resumes with the same provider key, a key reused
 * for another amount is refused, and its row lock re-checks the captured total. These checks come first and refuse:
 *  - an order with no live payment or more than one (one tender per order, D1);
 *  - a tender other than the payment's (no cash refund of a ctokens order, no ctokens refund of a card order);
 *  - an amount that is not a whole positive number of minor units, or more than captured minus refunded;
 *  - an order that carries the M5 release marker: after print release, doc 10 holds and escalates instead;
 *  - a failed attempt under the same key older than Stripe's 24-hour idempotency window, whose resume could refund twice.
 */
import { CARD_PROVIDER_ID, CTOKENS_PROVIDER_ID } from "./providers";

export const REFUND_TENDERS = ["card", "ctokens"] as const;
export type RefundTender = (typeof REFUND_TENDERS)[number];
export const PROVIDER_FOR_REFUND_TENDER: Readonly<Record<RefundTender, string>> = Object.freeze({ card: CARD_PROVIDER_ID, ctokens: CTOKENS_PROVIDER_ID });
/** The order metadata key of the M5 S12 release marker (ADR-0030 D12). */
export const RELEASE_MARKER_KEY = "vynvori_release_v1";
/** Stripe keeps an idempotency key for 24 hours; a failed attempt is resumed only well inside that. */
export const RESUME_WINDOW_MS = 23 * 60 * 60 * 1000;
export const OPERATOR_KEY = /^[A-Za-z0-9_-]{16,64}$/;
export const ORDER_ID = /^order_[A-Za-z0-9]{1,64}$/;

export type RefundInput = Readonly<{ orderId: string; tender: RefundTender; amountMinor: number; reason: string; operatorKey: string }>;
export type RefundRefusal =
  | "INVALID_INPUT" | "ORDER_NOT_FOUND" | "NO_LIVE_PAYMENT" | "MULTIPLE_PAYMENTS" | "TENDER_MISMATCH" | "OVER_REFUND"
  | "RELEASED_ESCALATE" | "KEY_REUSED" | "RESUME_WINDOW_PASSED";

/** One order as the route reads it: minor amounts already converted, refunds with their key and state, deleted ones included. */
export type RefundOrderView = Readonly<{
  id: string; currency: string; releaseMarked: boolean;
  /** Payment ids of every refund in Medusa (any order, deleted included) that carries this command's key. */
  keyHolders: readonly string[];
  payments: readonly Readonly<{
    id: string; providerId: string; canceled: boolean; capturedMinor: number;
    refunds: readonly Readonly<{ id: string; amountMinor: number; idempotencyKey: string | null; status: string | null; deleted: boolean; createdAt: Date }>[];
  }>[];
}>;

export type RefundPlan =
  | { kind: "refuse"; code: RefundRefusal }
  | { kind: "replay"; paymentId: string; refundId: string }
  | { kind: "refund"; paymentId: string; amountMinor: number; idempotencyKey: string; note: string };

const REASON = /^[\x20-\x7e]{1,200}$/;

/** Parses the route body strictly: exactly these five keys. */
export function parseRefundInput(body: unknown): RefundInput | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const value = body as Record<string, unknown>;
  if (Object.keys(value).sort().join(",") !== "amountMinor,operatorKey,orderId,reason,tender") return null;
  const { orderId, tender, amountMinor, reason, operatorKey } = value;
  if (typeof orderId !== "string" || !ORDER_ID.test(orderId)) return null;
  if (typeof tender !== "string" || !(REFUND_TENDERS as readonly string[]).includes(tender)) return null;
  if (typeof amountMinor !== "number" || !Number.isSafeInteger(amountMinor) || amountMinor < 1) return null;
  if (typeof reason !== "string" || !REASON.test(reason) || reason.trim() !== reason) return null;
  if (typeof operatorKey !== "string" || !OPERATOR_KEY.test(operatorKey)) return null;
  return { orderId, tender: tender as RefundTender, amountMinor, reason, operatorKey };
}

export const refundIdempotencyKey = (operatorKey: string) => `vyn-op:${operatorKey}`;

export function planRefund(order: RefundOrderView | null, input: RefundInput, now: Date): RefundPlan {
  if (!order) return { kind: "refuse", code: "ORDER_NOT_FOUND" };
  if (order.releaseMarked) return { kind: "refuse", code: "RELEASED_ESCALATE" };
  const live = order.payments.filter(payment => !payment.canceled);
  if (live.length === 0) return { kind: "refuse", code: "NO_LIVE_PAYMENT" };
  if (live.length > 1) return { kind: "refuse", code: "MULTIPLE_PAYMENTS" };
  const payment = live[0]!;
  if (payment.providerId !== PROVIDER_FOR_REFUND_TENDER[input.tender]) return { kind: "refuse", code: "TENDER_MISMATCH" };
  const idempotencyKey = refundIdempotencyKey(input.operatorKey);
  // The key is the operator's, across all orders: on another payment it is a mistake, never a replay (the provider would see
  // one key for two refunds).
  if (order.keyHolders.some(holder => holder !== payment.id)) return { kind: "refuse", code: "KEY_REUSED" };
  const earlier = payment.refunds.find(refund => refund.idempotencyKey === idempotencyKey);
  if (earlier) {
    if (earlier.amountMinor !== input.amountMinor) return { kind: "refuse", code: "KEY_REUSED" };
    if (!earlier.deleted && earlier.status === "succeeded") return { kind: "replay", paymentId: payment.id, refundId: earlier.id };
    if (now.getTime() - earlier.createdAt.getTime() > RESUME_WINDOW_MS) return { kind: "refuse", code: "RESUME_WINDOW_PASSED" };
  }
  const refunded = payment.refunds
    .filter(refund => !refund.deleted && refund.status !== "failed" && refund.id !== earlier?.id)
    .reduce((sum, refund) => sum + refund.amountMinor, 0);
  if (input.amountMinor > payment.capturedMinor - refunded) return { kind: "refuse", code: "OVER_REFUND" };
  return { kind: "refund", paymentId: payment.id, amountMinor: input.amountMinor, idempotencyKey, note: input.reason };
}
