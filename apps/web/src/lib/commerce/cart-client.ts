/**
 * M4 S11b-2 (ADR-0030 D15; Root grant 2026-12-06 18:35Z): the browser's calls that turn the bag into the owner's server cart and set
 * its delivery: create the cart, add each approved line, read the cart's totals, list its delivery options, set delivery and open
 * the payment session, and read the order a cart became. Paying is P5b's (checkout-client.ts), not here.
 *
 * This is the one commerce client file allowed to call `fetch` (scripts/security-smoke.mjs; apps/web/tests/commerce-cart-client.test.ts
 * pins it): same-origin only, through `request()`, which refuses any path but the fixed BFF routes below. No cache, no redirects,
 * a 30 s bound. Writes carry the M1b double-submit CSRF header and the caller's Idempotency-Key, so a retry of the same action with
 * the same key is answered from the server's stored result and never makes a second cart or line. Answers are handed back unread:
 * nothing here decides a state.
 */
export type Answer = Readonly<{ status: number; body: unknown }>;
const CART_ID = /^cart_[A-Za-z0-9]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY = /^[A-Za-z0-9._:-]{8,128}$/;
/** The only paths this file may call. */
const PATHS = [
  /^\/api\/auth\/csrf$/,
  /^\/api\/v1\/commerce\/carts$/,
  /^\/api\/v1\/commerce\/carts\/cart_[A-Za-z0-9]{1,64}(?:\/(?:items|shipping-options|payment|order))?$/,
];
/** Time to wait for one answer. An engineering bound, not a business value. */
export const REQUEST_TIMEOUT_MS = 30_000;

/** The one transport. Exported for the pinning test only. */
export async function request(path: string, init: Readonly<{ method: "GET" | "POST"; headers?: Record<string, string>; body?: string }>): Promise<Answer | null> {
  if (!PATHS.some(pattern => pattern.test(path))) return null;
  try {
    const response = await fetch(path, { ...init, cache: "no-store", credentials: "same-origin", redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    let body: unknown = null;
    try { body = await response.json(); } catch { /* an empty or non-JSON body is read as unknown by the model */ }
    return { status: response.status, body };
  } catch { return null; }
}

async function csrfToken(): Promise<string | null> {
  const answer = await request("/api/auth/csrf", { method: "GET" });
  const token = answer?.status === 200 && answer.body && typeof answer.body === "object" ? (answer.body as { csrfToken?: unknown }).csrfToken : null;
  return typeof token === "string" && token.length > 0 ? token : null;
}

/** A write. With no CSRF token nothing is sent, and the answer reads as "sign in" (no write can have happened). */
async function write(path: string, key: string, body: unknown): Promise<Answer | null> {
  if (!KEY.test(key)) return null;
  const token = await csrfToken();
  if (!token) return { status: 401, body: { error: { code: "COMMERCE_AUTH_REQUIRED" } } };
  return request(path, { method: "POST", headers: { "content-type": "application/json", "x-vynvori-csrf": token, "idempotency-key": key }, body: JSON.stringify(body) });
}

export const newKey = () => crypto.randomUUID();

export const createCart = (key: string) => write("/api/v1/commerce/carts", key, {});
export function addItem(cartId: string, quoteId: string, key: string) {
  if (!CART_ID.test(cartId) || !UUID.test(quoteId)) return Promise.resolve(null);
  return write(`/api/v1/commerce/carts/${cartId}/items`, key, { quoteId });
}
export function readCart(cartId: string) {
  return CART_ID.test(cartId) ? request(`/api/v1/commerce/carts/${cartId}`, { method: "GET" }) : Promise.resolve(null);
}
export function readShippingOptions(cartId: string) {
  return CART_ID.test(cartId) ? request(`/api/v1/commerce/carts/${cartId}/shipping-options`, { method: "GET" }) : Promise.resolve(null);
}
export function readCartOrder(cartId: string) {
  return CART_ID.test(cartId) ? request(`/api/v1/commerce/carts/${cartId}/order`, { method: "GET" }) : Promise.resolve(null);
}
/** Delivery and payment session in one server step (the BFF's /payment). The body is built by cart-flow's `paymentBody`, never raw form input. */
export function preparePayment(cartId: string, body: Readonly<Record<string, string>>, key: string) {
  return CART_ID.test(cartId) ? write(`/api/v1/commerce/carts/${cartId}/payment`, key, body) : Promise.resolve(null);
}
