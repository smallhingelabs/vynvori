/**
 * Payments P5b-1 (ADR-0029 D1, D4, D5; Payments-Plan P5): the checkout's payment states. Pure: every state is DERIVED from a server
 * answer, never from a number this module chooses. Two rules carry the money safety:
 *  - "Pay N ctokens" shows only the server's own figures (the cart total, the balance before and after); a figure set that does
 *    not add up is not shown at all.
 *  - Once the checkout request has been sent, anything but a confirmed order or a refusal the server gives BEFORE any payment step
 *    is "we are checking your payment", never "failed, try again". Checking again re-sends the SAME request with the SAME
 *    idempotency key, which the server answers from its stored result: it can never pay twice.
 * Paid is not approved to print: the paid state always carries the QA-hold disclosure (the view shows it).
 */
import type { Tender } from "./cart-model";

export type CtokensFigures = Readonly<{ totalCtokens: number; balanceCtokens: number; afterCtokens: number; sufficient: boolean; withinCaps: boolean }>;

export type PaymentPhase =
  /** Card was chosen but no card form can open: no payment session from the delivery step yet, or no test-mode key. */
  | Readonly<{ kind: "card_form_pending" }>
  /** The card form is open. `retry` after a decline or an unfinished confirmation: nothing was charged. */
  | Readonly<{ kind: "card_ready"; retry: boolean }>
  /** The card confirmation gave no clear answer: check the payment before anything else. */
  | Readonly<{ kind: "card_checking" }>
  /** The card was charged (its intent succeeded) but the checkout was refused: never "nothing was charged", never pay again. */
  | Readonly<{ kind: "charged_no_order" }>
  | Readonly<{ kind: "ctokens_loading" }>
  | Readonly<{ kind: "ctokens_ready"; figures: CtokensFigures }>
  | Readonly<{ kind: "ctokens_insufficient"; figures: CtokensFigures }>
  /** Over the per-order or daily ctokens limit. The limits themselves are never shown (the server does not send them). */
  | Readonly<{ kind: "ctokens_over_limit" }>
  | Readonly<{ kind: "tender_unavailable" }>
  | Readonly<{ kind: "paying" }>
  | Readonly<{ kind: "checking" }>
  | Readonly<{ kind: "paid"; orderId: string }>
  /** Refused before any payment step: nothing was charged. `reason` picks the wording. */
  | Readonly<{ kind: "refused"; reason: RefusalReason }>;
export type RefusalReason = "quote" | "total" | "sign_in" | "unavailable";

/** The phase a freshly chosen tender starts in. */
export const startPhase = (tender: Tender): PaymentPhase => (tender === "card" ? { kind: "card_form_pending" } : { kind: "ctokens_loading" });

const whole = (value: unknown, min: number): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= min;

/**
 * The ctokens-balance answer (`{ ctokens: {...} }`) as a phase. Strict: exactly the five fields, whole numbers that add up, and flags
 * that agree with them; anything else is `refused/unavailable` (never a guessed number).
 */
export function ctokensPhase(status: number, body: unknown): PaymentPhase {
  if (status === 401) return { kind: "refused", reason: "sign_in" };
  if (status === 422 && errorCode(body) === "COMMERCE_TENDER_UNAVAILABLE") return { kind: "tender_unavailable" };
  const value = status === 200 && body && typeof body === "object" ? (body as { ctokens?: unknown }).ctokens : null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return { kind: "refused", reason: "unavailable" };
  const figures = value as Record<string, unknown>;
  if (Object.keys(figures).sort().join(",") !== "afterCtokens,balanceCtokens,sufficient,totalCtokens,withinCaps") return { kind: "refused", reason: "unavailable" };
  const { totalCtokens, balanceCtokens, afterCtokens, sufficient, withinCaps } = figures;
  if (!whole(totalCtokens, 1) || !whole(balanceCtokens, 0) || !whole(afterCtokens, Number.MIN_SAFE_INTEGER) || typeof sufficient !== "boolean" || typeof withinCaps !== "boolean"
    || afterCtokens !== balanceCtokens - totalCtokens || sufficient !== balanceCtokens >= totalCtokens) return { kind: "refused", reason: "unavailable" };
  const parsed: CtokensFigures = { totalCtokens, balanceCtokens, afterCtokens, sufficient, withinCaps };
  if (!withinCaps) return { kind: "ctokens_over_limit" };
  return sufficient ? { kind: "ctokens_ready", figures: parsed } : { kind: "ctokens_insufficient", figures: parsed };
}

/** Codes the checkout route gives before any payment step runs: nothing was charged, so the customer may act on them. */
const BEFORE_PAYMENT: Readonly<Record<string, RefusalReason | "tender">> = Object.freeze({
  COMMERCE_TENDER_UNAVAILABLE: "tender",
  // M4 S11c: the completion `validate` hook compares the confirmed total under the completion lock, before payment authorization.
  COMMERCE_TOTAL_CHANGED: "total",
  COMMERCE_QUOTE_EXPIRED: "quote", COMMERCE_QUOTE_STALE: "quote", COMMERCE_QUOTE_REJECTED: "quote",
  COMMERCE_AUTH_REQUIRED: "sign_in", COMMERCE_REAUTH_REQUIRED: "sign_in", COMMERCE_COMMERCE_SETUP_REQUIRED: "sign_in",
  COMMERCE_DISABLED: "unavailable", COMMERCE_NOT_CONFIGURED: "unavailable", COMMERCE_INVALID_REQUEST: "unavailable", COMMERCE_FORBIDDEN: "unavailable",
  COMMERCE_RATE_LIMITED: "unavailable", COMMERCE_IDEMPOTENCY_CONFLICT: "unavailable", COMMERCE_NOT_FOUND: "unavailable", COMMERCE_PAYLOAD_TOO_LARGE: "unavailable",
});
/** The server's Medusa id pattern (packages/commerce commerce-http MEDUSA_ID) with Medusa's order prefix. */
const ORDER_ID = /^order_[A-Za-z0-9_]{1,122}$/;

function errorCode(body: unknown): string | null {
  const error = body && typeof body === "object" && "error" in body ? (body as { error?: unknown }).error : null;
  const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : null;
  return typeof code === "string" ? code : null;
}

/**
 * The checkout answer as a phase. `answer` is null when the request got no answer (network error, abort, timeout): the payment may
 * have gone through, so that is `checking`. Only a 201 naming a well-formed order id is paid. A refusal listed in BEFORE_PAYMENT is
 * definite; every other answer (5xx, CART_NOT_COMPLETABLE, CART_NOT_OPEN, IDEMPOTENCY_IN_PROGRESS, anything unreadable) may follow
 * a payment step, so it is `checking`.
 * A RE-CHECK (`recheck`) of a sent attempt is read more strictly: the server can refuse a re-check before it reads the stored result
 * of the first send (rate limit, sign-in, CSRF, configuration), and such a refusal says nothing about the first payment. So a
 * re-check is `paid` or `checking`, never a refusal that would release the attempt and allow a second payment with a new key.
 */
export function checkoutPhase(answer: Readonly<{ status: number; body: unknown }> | null, options: Readonly<{ recheck?: boolean }> = {}): PaymentPhase {
  if (!answer) return { kind: "checking" };
  const orderId = answer.status === 201 && answer.body && typeof answer.body === "object"
    ? ((answer.body as { order?: { orderId?: unknown } }).order?.orderId ?? null) : null;
  if (typeof orderId === "string" && ORDER_ID.test(orderId)) return { kind: "paid", orderId };
  if (options.recheck) return { kind: "checking" };
  const code = errorCode(answer.body);
  const before = code !== null && answer.status >= 400 && answer.status < 500 ? BEFORE_PAYMENT[code] : undefined;
  if (before === "tender") return { kind: "tender_unavailable" };
  if (before) return { kind: "refused", reason: before };
  return { kind: "checking" };
}

/**
 * Payments P5b-3: the order-by-cart read (GET /api/v1/commerce/carts/:id/order, M4 S11c) while a sent attempt is unclear. A cart
 * becomes at most one order, so a 200 naming a well-formed order id means the kept attempt paid: `paid`. Anything else (`order: null`,
 * a refusal, no answer, an unreadable body) proves nothing about the first send and is `null`: the page stays on checking and the
 * caller may re-send the same attempt. This read is never a refusal and never releases the attempt.
 */
export function orderReadPhase(answer: Readonly<{ status: number; body: unknown }> | null): Extract<PaymentPhase, { kind: "paid" }> | null {
  if (!answer || answer.status !== 200 || !answer.body || typeof answer.body !== "object") return null;
  const order = (answer.body as { order?: unknown }).order;
  const orderId = order && typeof order === "object" ? (order as { orderId?: unknown }).orderId : null;
  return typeof orderId === "string" && ORDER_ID.test(orderId) ? { kind: "paid", orderId } : null;
}

/**
 * What a FIRST checkout send's phase means for the kept attempt. `charged` is true when the money already moved before the checkout
 * (a card intent that succeeded): then a refusal is `charged_no_order` and nothing is released. Otherwise paid or a definite
 * before-payment refusal ends the attempt (`forget`), and only a refusal frees the page for a new attempt (`release`).
 */
export function afterFirstSend(next: PaymentPhase, charged: boolean): Readonly<{ phase: PaymentPhase; forget: boolean; release: boolean }> {
  const refused = next.kind === "refused" || next.kind === "tender_unavailable";
  if (charged && refused) return { phase: { kind: "charged_no_order" }, forget: false, release: false };
  return { phase: next, forget: refused || next.kind === "paid", release: refused };
}

/** Whether the confirm button may act: a ready ctokens confirmation or an open card form. */
export const canPay = (phase: PaymentPhase) => phase.kind === "ctokens_ready" || phase.kind === "card_ready";

/**
 * A card confirmation's outcome (card-sdk `CardOutcome`) as a phase. `succeeded` has no phase of its own: the caller sends the
 * checkout next. A decline or an unfinished confirmation charged nothing (the same intent may be tried again); `invalid` leaves the
 * form's own messages showing; anything unclear is `card_checking`.
 */
export function cardPhase(outcome: "declined" | "invalid" | "open" | "unknown", previous: PaymentPhase): PaymentPhase {
  if (outcome === "declined" || outcome === "open") return { kind: "card_ready", retry: true };
  if (outcome === "invalid") return { kind: "card_ready", retry: previous.kind === "card_ready" && previous.retry };
  return { kind: "card_checking" };
}
