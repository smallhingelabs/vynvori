/**
 * M4 S11b-2 (ADR-0030 D15): the server side of the delivery step, without React, so it is tested with a fake server. Makes the owner's
 * server cart match the bag, lists its delivery options, and sets delivery. Every figure it returns is from a server answer.
 */
import { addItem, createCart, newKey, preparePayment, readCart, readCartOrder, readShippingOptions } from "../../lib/commerce/cart-client";
import {
  addedLineId, bagSignature, cardSecretFrom, cartAgainstBag, createdCartId, deliveryOptionsFrom, failureCode, summaryFrom, summaryMatchesBag, type FlowPhase,
} from "./cart-flow";
import type { Bag } from "./cart-model";
import { keptAttempt } from "../../lib/commerce/checkout-client";

type Answer = Readonly<{ status: number; body: unknown }> | null;
/** The server calls the flow makes (cart-client in the page, a fake in tests). */
export type CartCalls = Readonly<{
  createCart: (key: string) => Promise<Answer>; addItem: (cartId: string, quoteId: string, key: string) => Promise<Answer>;
  readCart: (cartId: string) => Promise<Answer>; readShippingOptions: (cartId: string) => Promise<Answer>; readCartOrder: (cartId: string) => Promise<Answer>;
  preparePayment: (cartId: string, body: Readonly<Record<string, string>>, key: string) => Promise<Answer>; newKey: () => string;
  /** True while a sent checkout attempt is kept for this cart (payments P5b-1): the payment step must not run again then. */
  attemptKept: (cartId: string) => boolean;
}>;
export const PAGE_CALLS: CartCalls = {
  createCart, addItem, readCart, readShippingOptions, readCartOrder, preparePayment, newKey, attemptKept: cartId => keptAttempt(cartId) !== null,
};
export type Keys = Map<string, string>;
const keyFor = (keys: Keys, calls: CartCalls, action: string) => { let key = keys.get(action); if (!key) { key = calls.newKey(); keys.set(action, key); } return key; };
const failed = (answer: Answer): FlowPhase => ({ kind: "failed", code: failureCode(answer) });

/**
 * Makes the server cart match the bag and lists its delivery options. One key per action, kept in `keys` until that action has a
 * definite answer, so a retry after no answer reuses it and the server replays instead of making a second cart or line. A completed
 * cart answers the order it became (`placed`); a cart holding a line the bag does not is left alone and a new one is made (once).
 */
export async function syncCart(start: Bag, calls: CartCalls, keys: Keys, onBag: (bag: Bag) => void): Promise<Readonly<{ phase: FlowPhase; placed?: string }>> {
  let current = start;
  for (let round = 0; round < 2; round++) {
    let cartId = current.cartId;
    if (!cartId) {
      const answer = await calls.createCart(keyFor(keys, calls, "create"));
      // The key is kept only while there was no answer at all; any answer is definite for this key (review M3).
      if (answer !== null) keys.delete("create");
      cartId = createdCartId(answer);
      if (!cartId) return { phase: failed(answer) };
      current = { ...current, cartId, lines: current.lines.map(line => ({ ...line, lineId: null })) };
      onBag(current);
    }
    const read = await calls.readCart(cartId);
    let summary = summaryFrom(read, cartId);
    if (summary === undefined) return { phase: failed(read) };
    if (summary === null) {
      const order = await calls.readCartOrder(cartId);
      const orderId = order?.status === 200 && order.body && typeof order.body === "object" ? (order.body as { order?: { orderId?: unknown } | null }).order?.orderId : undefined;
      if (typeof orderId === "string" && /^order_[A-Za-z0-9_]{1,122}$/.test(orderId)) return { phase: { kind: "idle" }, placed: orderId };
      if (order?.status !== 200) return { phase: failed(order) };
      current = { ...current, cartId: null }; continue;
    }
    const { add, foreign } = cartAgainstBag(current, summary);
    if (foreign) { current = { ...current, cartId: null }; continue; }
    for (const quoteId of add) {
      const action = `add:${cartId}:${quoteId}`;
      const answer = await calls.addItem(cartId, quoteId, keyFor(keys, calls, action));
      if (answer !== null) keys.delete(action);
      const lineId = addedLineId(answer, cartId, quoteId);
      if (!lineId) return { phase: failed(answer) };
      current = { ...current, lines: current.lines.map(line => (line.quote.quoteId === quoteId ? { ...line, lineId } : line)) };
      onBag(current);
    }
    if (add.length > 0) {
      const again = await calls.readCart(cartId);
      summary = summaryFrom(again, cartId);
      if (!summary) return { phase: failed(again) };
    }
    if (!summaryMatchesBag(current, summary)) return { phase: { kind: "failed", code: "UNAVAILABLE" } };
    const listed = await calls.readShippingOptions(cartId);
    const options = deliveryOptionsFrom(listed);
    if (!options) return { phase: failed(listed) };
    if (options.currencyCode !== summary.currencyCode) return { phase: { kind: "failed", code: "UNAVAILABLE" } };
    return { phase: { kind: "delivery", signature: bagSignature(current), options: options.options, currencyCode: options.currencyCode, summary } };
  }
  return { phase: { kind: "failed", code: "UNAVAILABLE" } };
}

/**
 * Sets delivery and opens the payment session (one server step), then reads the totals back. Only a summary that is still exactly
 * the bag reaches `confirm`; its total is what the customer then confirms (S11c re-checks it under the completion lock).
 */
export async function saveDelivery(
  bag: Bag, body: Readonly<Record<string, string>>, calls: CartCalls, keys: Keys,
  from: Readonly<{ options: readonly import("./cart-flow").DeliveryOption[]; currencyCode: string }>,
): Promise<FlowPhase> {
  const cartId = bag.cartId;
  if (!cartId) return { kind: "failed", code: "UNAVAILABLE" };
  // A sent checkout is kept for this cart: opening the payment session again would replace it (a new card PaymentIntent) while the
  // first may already be authorized. The page resumes that checkout instead (payments thread, 2026-12-06).
  if (calls.attemptKept(cartId)) return { kind: "failed", code: "PAYMENT_IN_PROGRESS" };
  // One key per exact choice, kept while there was no answer, so a retry after a lost answer replays instead of opening a second
  // payment session (security review M1). A different choice, or a retry after a definite answer, gets a new key.
  const action = `pay:${cartId}:${JSON.stringify(Object.entries(body).sort())}`;
  const answer = await calls.preparePayment(cartId, body, keyFor(keys, calls, action));
  if (answer !== null) keys.delete(action);
  if (answer?.status !== 200) return failed(answer);
  const read = await calls.readCart(cartId);
  const summary = summaryFrom(read, cartId);
  if (!summary) return failed(read);
  if (!summaryMatchesBag(bag, summary)) return { kind: "failed", code: "UNAVAILABLE" };
  return { kind: "confirm", signature: bagSignature(bag), options: from.options, currencyCode: from.currencyCode, summary, optionId: body.shippingOptionId!, tender: body.tender!, cardClientSecret: cardSecretFrom(answer, body.tender!) };
}

