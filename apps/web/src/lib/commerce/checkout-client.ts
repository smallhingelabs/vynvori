/**
 * Payments P5b-1: the browser's calls for paying a cart the server already holds (the bag-to-cart wiring and the delivery step are
 * M4's, not here). Same-origin only, no cache, the M1b double-submit CSRF header on the write, and one `Idempotency-Key` per
 * checkout attempt: `checkAgain` re-sends the same request with the same key, so the server answers from its stored result and
 * never pays twice. Answers are handed to payment-model unread; nothing here decides a state.
 */
export type Answer = Readonly<{ status: number; body: unknown }>;
const CART_ID = /^cart_[A-Za-z0-9]{1,64}$/;
const KEY = /^[A-Za-z0-9._:-]{8,128}$/;
const QUOTE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * M4 S11c: the total the customer confirmed (minor units of a lower-case ISO currency), sent with every checkout; Medusa compares it
 * with the cart under the completion lock and answers TOTAL_CHANGED before any payment step if it differs. Same bounds as the server.
 */
export type ConfirmedTotal = Readonly<{ amountMinor: number; currency: string }>;
export const validTotal = (total: unknown): total is ConfirmedTotal => {
  const value = total && typeof total === "object" ? total as Partial<ConfirmedTotal> : null;
  return !!value && typeof value.amountMinor === "number" && Number.isSafeInteger(value.amountMinor) && value.amountMinor >= 0 && value.amountMinor <= 999_999_999_999
    && typeof value.currency === "string" && /^[a-z]{3}$/.test(value.currency);
};
/** Time to wait for one answer before showing "we are checking". An engineering bound, not a business value. */
export const REQUEST_TIMEOUT_MS = 30_000;

async function call(path: string, init: RequestInit, fetchImpl: typeof fetch): Promise<Answer | null> {
  try {
    const response = await fetchImpl(path, { ...init, cache: "no-store", credentials: "same-origin", redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    let body: unknown = null;
    try { body = await response.json(); } catch { /* an empty or non-JSON body is read as unknown by the model */ }
    return { status: response.status, body };
  } catch { return null; }
}

async function csrfToken(fetchImpl: typeof fetch): Promise<string | null> {
  const answer = await call("/api/auth/csrf", { method: "GET" }, fetchImpl);
  const token = answer?.status === 200 && answer.body && typeof answer.body === "object" ? (answer.body as { csrfToken?: unknown }).csrfToken : null;
  return typeof token === "string" && token.length > 0 ? token : null;
}

export function readCtokensFigures(cartId: string, fetchImpl: typeof fetch = fetch): Promise<Answer | null> {
  if (!CART_ID.test(cartId)) return Promise.resolve(null);
  return call(`/api/v1/commerce/carts/${cartId}/ctokens-balance`, { method: "GET" }, fetchImpl);
}

/**
 * Payments P5b-3: the order this cart became, if any (M4 S11c GET /carts/:id/order, owner-only; another customer's cart is 404).
 * A read: no CSRF token, no idempotency key, nothing sent that could pay. payment-model `orderReadPhase` reads the answer.
 */
export function readCartOrder(cartId: string, fetchImpl: typeof fetch = fetch): Promise<Answer | null> {
  if (!CART_ID.test(cartId)) return Promise.resolve(null);
  return call(`/api/v1/commerce/carts/${cartId}/order`, { method: "GET" }, fetchImpl);
}

/**
 * One checkout attempt. `send` is the first send; `checkAgain` re-sends the same key and the exact body. On the first send, a missing
 * CSRF token means nothing was sent (read as sign-in); on a re-check it is `null` ("checking"), because the first send may have paid.
 */
export function checkoutAttempt(cartId: string, quoteIds: readonly string[], total: ConfirmedTotal, fetchImpl: typeof fetch = fetch, key: string = crypto.randomUUID()) {
  const body = JSON.stringify({ quoteIds: [...quoteIds], expectedTotalMinor: total.amountMinor, currencyCode: total.currency });
  const post = async (recheck: boolean): Promise<Answer | null> => {
    if (!CART_ID.test(cartId) || !validTotal(total)) return null;
    const token = await csrfToken(fetchImpl);
    if (!token) return recheck ? null : { status: 401, body: { error: { code: "COMMERCE_AUTH_REQUIRED" } } };
    return call(`/api/v1/commerce/carts/${cartId}/checkout`, {
      method: "POST", headers: { "content-type": "application/json", "x-vynvori-csrf": token, "idempotency-key": key }, body,
    }, fetchImpl);
  };
  return Object.freeze({ cartId, key, quoteIds: Object.freeze([...quoteIds]), total: Object.freeze({ ...total }), send: () => post(false), checkAgain: () => post(true) });
}
export type CheckoutAttempt = ReturnType<typeof checkoutAttempt>;

/**
 * The sent attempt is kept in this tab's sessionStorage (one per cart) from just before the first send until it is paid or definitely
 * refused, so a reload or a remount while "checking" comes back to "checking" with the SAME key instead of offering a fresh payment.
 * Only what re-sends the identical request is kept (cart id, key, quote ids, confirmed total): no token or answer.
 */
export const ATTEMPT_STORAGE_KEY = "vynvori.checkout-attempt.v1";
type Stored = { cartId: string; key: string; quoteIds: string[]; total: ConfirmedTotal };
function storage(): Storage | null {
  try { return typeof window === "undefined" ? null : window.sessionStorage; } catch { return null; }
}
export function keepAttempt(attempt: CheckoutAttempt): boolean {
  const store = storage();
  if (!store) return false;
  try { store.setItem(ATTEMPT_STORAGE_KEY, JSON.stringify({ cartId: attempt.cartId, key: attempt.key, quoteIds: [...attempt.quoteIds], total: { ...attempt.total } } satisfies Stored)); return true; }
  catch { return false; }
}
export function keptAttempt(cartId: string, fetchImpl: typeof fetch = fetch): CheckoutAttempt | null {
  let raw: string | null = null;
  try { raw = storage()?.getItem(ATTEMPT_STORAGE_KEY) ?? null; } catch { return null; }
  if (!raw) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  const kept = value && typeof value === "object" ? value as Partial<Stored> : null;
  if (!kept || kept.cartId !== cartId || !CART_ID.test(cartId) || typeof kept.key !== "string" || !KEY.test(kept.key)
    || !Array.isArray(kept.quoteIds) || kept.quoteIds.length === 0 || kept.quoteIds.length > 50 || !kept.quoteIds.every(id => typeof id === "string" && QUOTE_ID.test(id))
    || !validTotal(kept.total)) return null;
  return checkoutAttempt(cartId, kept.quoteIds as string[], { amountMinor: kept.total.amountMinor, currency: kept.total.currency }, fetchImpl, kept.key);
}
export function dropAttempt(cartId: string) {
  const store = storage();
  try {
    const raw = store?.getItem(ATTEMPT_STORAGE_KEY);
    if (raw && (JSON.parse(raw) as Partial<Stored>)?.cartId === cartId) store!.removeItem(ATTEMPT_STORAGE_KEY);
  } catch { /* storage blocked or unreadable: nothing kept */ }
}
