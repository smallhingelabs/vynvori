import "server-only";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { CommerceQuoteRecordV1 } from "@vynvori/contracts/commerce-internal";
import { compositionCookies } from "./composition-http";
import { CommerceQuoteError, issueQuote, verifyQuoteFor, type QuoteDeps } from "./commerce-quote";
import { signedFieldsOf } from "./commerce-quote-core";
import { PAYMENT_TENDERS, type CtokensBalanceView, type PaymentTender, type ShippingOptionsView, type CartSummaryView } from "./customer-access";

/**
 * M4 S7: the framework-independent HTTP boundary for the website's commerce routes (ADR-0030 D5, D14, D16; plan S7). Next route
 * files only forward `Request` and path params, exactly as `composition-http.ts` does.
 *
 * Order of checks on every route, all before any read or write of commerce state:
 * 1. Closed gate (D14): the `commerce.sandbox` flag and a non-production deployment, decided by the runtime. Closed answers 503
 *    COMMERCE_DISABLED to everyone, before the session is read, so a closed deployment reveals nothing.
 * 2. Mutations: exact `Origin`, `Sec-Fetch-Site: same-origin` when sent, and the M1b double-submit CSRF token.
 * 3. Session owner from the M1b `__Host-vynvori_session` cookie only. No route reads an owner, customer, price, brand, channel,
 *    region or currency from the body; those come from the session, the signed quote or this deployment's typed configuration.
 * 4. Configuration (every limit, the quote config, the bridge, the limiter, the idempotency store). Anything unset answers 503
 *    COMMERCE_NOT_CONFIGURED, only after the caller is authenticated, so an anonymous caller learns nothing about configuration.
 * 5. Rate limit per owner and operation (`M4_LIMIT_RATE_*`), then a bounded JSON body and the `Idempotency-Key`.
 * A resource the caller does not own is always 404 NOT_FOUND, the same answer as one that does not exist (API-R2-08).
 * No Medusa credential (admin, publishable key, customer token, bridge proof) is ever serialised to the browser: the bridge port
 * holds them server-side and returns only ids and fixed codes.
 */

const opaque = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MEDUSA_ID = /^[A-Za-z0-9_]{1,128}$/;
const SHIPPING_OPTION_ID = /^so_[A-Za-z0-9]{1,64}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;
const COUNTRY = /^[a-z]{2}$/;
/** Structural ceiling on quotes per checkout; the S6 completion route accepts at most this many. Not a chosen limit. */
export const MAX_CHECKOUT_QUOTES = 50;

export type CommerceHttpErrorCode =
  | "DISABLED" | "NOT_CONFIGURED" | "AUTH_REQUIRED" | "FORBIDDEN" | "INVALID_REQUEST" | "PAYLOAD_TOO_LARGE" | "RATE_LIMITED"
  | "IDEMPOTENCY_CONFLICT" | "IDEMPOTENCY_IN_PROGRESS" | "NOT_FOUND" | "QUOTE_EXPIRED" | "QUOTE_STALE" | "QUOTE_REJECTED"
  | "COMPOSITION_INVALID" | "PRINT_PROFILE_UNAPPROVED" | "LINE_CONFLICT" | "CART_NOT_OPEN" | "CART_NOT_COMPLETABLE"
  | "STEP_REFUSED" | "TENDER_UNAVAILABLE" | "TOTAL_CHANGED" | "REAUTH_REQUIRED" | "COMMERCE_SETUP_REQUIRED" | "UNAVAILABLE";
export class CommerceHttpError extends Error {
  constructor(readonly code: CommerceHttpErrorCode) { super(code); this.name = "CommerceHttpError"; }
}
const statuses: Readonly<Record<CommerceHttpErrorCode, readonly [number, string, boolean]>> = Object.freeze({
  DISABLED: [503, "Checkout is not available.", false],
  NOT_CONFIGURED: [503, "Checkout is not configured yet.", false],
  AUTH_REQUIRED: [401, "Sign in to continue.", false],
  FORBIDDEN: [403, "This request is not allowed.", false],
  INVALID_REQUEST: [400, "The request is not valid.", false],
  PAYLOAD_TOO_LARGE: [413, "The request is too large.", false],
  RATE_LIMITED: [429, "Too many requests. Wait a moment and try again.", true],
  IDEMPOTENCY_CONFLICT: [409, "This request key was already used for a different request.", false],
  IDEMPOTENCY_IN_PROGRESS: [409, "This request is still being processed. Try again shortly.", true],
  NOT_FOUND: [404, "The requested item was not found.", false],
  QUOTE_EXPIRED: [409, "This price has expired. Get a new quote.", false],
  QUOTE_STALE: [409, "This design changed since it was priced. Get a new quote.", false],
  QUOTE_REJECTED: [422, "This price could not be used. Get a new quote.", false],
  COMPOSITION_INVALID: [422, "This design cannot be priced.", false],
  PRINT_PROFILE_UNAPPROVED: [422, "This design cannot be printed yet.", false],
  LINE_CONFLICT: [409, "This design is already in the cart.", false],
  CART_NOT_OPEN: [409, "This cart is already checked out.", false],
  CART_NOT_COMPLETABLE: [422, "This cart cannot be checked out. Review it and try again.", false],
  STEP_REFUSED: [422, "The store refused this change.", false],
  TENDER_UNAVAILABLE: [422, "This payment method is not available for this cart.", false],
  TOTAL_CHANGED: [409, "The total changed since you confirmed it. Review your bag and confirm again.", false],
  REAUTH_REQUIRED: [401, "Sign in again to continue.", false],
  COMMERCE_SETUP_REQUIRED: [409, "Finish setting up your account to check out.", false],
  UNAVAILABLE: [503, "Checkout is temporarily unavailable.", true],
});

/** S4 quote errors mapped to the D16 codes. */
function quoteError(error: CommerceQuoteError): CommerceHttpError {
  switch (error.code) {
    case "QUOTE_NOT_CONFIGURED": case "PRICE_POLICY_NOT_CONFIGURED": return new CommerceHttpError("NOT_CONFIGURED");
    case "INVALID_REQUEST": return new CommerceHttpError("INVALID_REQUEST");
    case "NOT_FOUND": return new CommerceHttpError("NOT_FOUND");
    case "VERSION_STALE": return new CommerceHttpError("QUOTE_STALE");
    case "IDEMPOTENCY_CONFLICT": case "QUOTE_REPLAY_STALE": return new CommerceHttpError("IDEMPOTENCY_CONFLICT");
    case "PROFILE_NOT_QUOTABLE": return new CommerceHttpError("PRINT_PROFILE_UNAPPROVED");
    case "COMPOSITION_UNTAGGED": case "VERSION_BLOCKED": case "NOTHING_TO_PRINT": case "ZONES_NOT_OFFERED": case "VARIANT_NOT_OFFERED":
      return new CommerceHttpError("COMPOSITION_INVALID");
  }
}

/** The M1b session, as the identity runtime verifies it. Only the owner id leaves it. */
export interface CommerceSessionPort {
  verify(sessionSecret: string): Promise<Readonly<{ userId: string }>>;
}
export type ShippingInput = Readonly<{
  shippingOptionId: string; firstName: string; lastName: string; address1: string; address2?: string; city: string;
  province?: string; postalCode: string; countryCode: string; phone?: string;
}>;
/** Fixed outcome codes a bridge call may raise; anything else is UNAVAILABLE. */
export type CommerceBridgeErrorCode = "NOT_FOUND" | "QUOTE_REJECTED" | "LINE_CONFLICT" | "CART_NOT_OPEN" | "CART_NOT_COMPLETABLE" | "STEP_REFUSED" | "TENDER_UNAVAILABLE" | "TOTAL_CHANGED" | "REAUTH_REQUIRED" | "COMMERCE_SETUP_REQUIRED" | "UNAVAILABLE";
export class CommerceBridgeError extends Error {
  constructor(readonly code: CommerceBridgeErrorCode) { super(code); this.name = "CommerceBridgeError"; }
}
/**
 * The S6 `/store/vynvori/*` steps, called as the session's own Medusa customer through the M1b private bridge. The port resolves
 * the customer mapping and customer token from the session itself; the caller passes only the session secret and step input.
 * Medusa enforces cart ownership (`commerceActor`): a cart of another customer answers NOT_FOUND.
 */
export interface CommerceBridgePort {
  createCart(sessionSecret: string, input: Readonly<{ storefrontId: string; regionId: string }>, signal: AbortSignal): Promise<Readonly<{ cartId: string }>>;
  readCart(sessionSecret: string, cartId: string, signal: AbortSignal): Promise<Readonly<{ cartId: string }>>;
  addPersonalizedLine(sessionSecret: string, cartId: string, input: Readonly<{ ownerUserId: string; quote: string }>, signal: AbortSignal): Promise<Readonly<{ cartId: string; lineId: string }>>;
  setShipping(sessionSecret: string, cartId: string, input: ShippingInput, signal: AbortSignal): Promise<void>;
  /** Payments P5a: opens the payment session for a tender; card answers the intent's client secret for Stripe.js. */
  createPaymentSession(sessionSecret: string, cartId: string, tender: PaymentTender, signal: AbortSignal): Promise<Readonly<{ tender: PaymentTender; cardClientSecret?: string }>>;
  /** Payments P5a: the ctokens confirmation figures for this owner's cart, read by Medusa from relics. */
  readCtokensBalance(sessionSecret: string, cartId: string, signal: AbortSignal): Promise<CtokensBalanceView>;
  /** S11c: `expectedTotalMinor` (decimal string) and `currencyCode` are the total the customer confirmed; Medusa refuses any other. */
  complete(sessionSecret: string, cartId: string, input: Readonly<{ ownerUserId: string; quotes: string; expectedTotalMinor: string; currencyCode: string }>, signal: AbortSignal): Promise<Readonly<{ orderId: string }>>;
  /** S11c: the order this owner's cart became, or null while it has none. Another owner's cart is NOT_FOUND. */
  readCartOrder(sessionSecret: string, cartId: string, signal: AbortSignal): Promise<Readonly<{ orderId: string | null }>>;
  /** M4 S11b: the delivery options Medusa offers for this owner's open cart (flat amounts in minor units, from Medusa only). */
  listShippingOptions(sessionSecret: string, cartId: string, signal: AbortSignal): Promise<ShippingOptionsView>;
  /** M4 S11b-2: this owner's open cart totals and lines, as Medusa computes them. A completed cart is CART_NOT_OPEN. */
  readCartSummary(sessionSecret: string, cartId: string, signal: AbortSignal): Promise<CartSummaryView>;
  readOrder(sessionSecret: string, orderId: string, signal: AbortSignal): Promise<Readonly<{ orderId: string; status: string; createdAt: string }> | null>;
}
/** S3 store read: the quote only if this owner holds it, else null (never a different error). */
export interface CommerceQuoteReadPort {
  getForOwner(quoteId: string, ownerUserId: string): Promise<CommerceQuoteRecordV1 | null>;
}
export type CommerceRateOperation = "QUOTE" | "CART_WRITE" | "CHECKOUT" | "READ";
/** Operations whose writes are idempotent. READ is rate-limited only. */
export type IdempotentOperation = "QUOTE" | "CART_WRITE" | "CHECKOUT";
export type RatePolicy = Readonly<{ windowSeconds: number; max: number }>;
/** A shared, database-clock limiter: true admits the request, false refuses it. Never unlimited: an invalid policy throws. */
export interface CommerceLimiterPort {
  consume(input: Readonly<{ operation: CommerceRateOperation; ownerUserId: string; windowSeconds: number; max: number }>): Promise<boolean>;
}
export type IdempotencyBegin =
  | Readonly<{ state: "new"; token: string }>
  | Readonly<{ state: "replay"; status: number; body: unknown }>
  | Readonly<{ state: "conflict" }>
  | Readonly<{ state: "in_progress" }>;
/** Durable per-owner idempotency for cart writes and checkout: the same key and request replays the stored response. */
export interface CommerceIdempotencyPort {
  begin(input: Readonly<{ ownerUserId: string; operation: IdempotentOperation; key: string; requestSha256: string }>): Promise<IdempotencyBegin>;
  finish(input: Readonly<{ token: string; status: number; body: unknown }>): Promise<void>;
  /** Releases a key whose request was refused before Medusa acted, so the same request may be retried. */
  abandon(input: Readonly<{ token: string }>): Promise<void>;
}

/** Per-deployment values. Every one comes from typed configuration; `undefined` closes what needs it. There is no default. */
export type CommerceHttpConfig = Readonly<{
  gateOpen: boolean;
  appOrigin: string;
  storefrontId: string;
  medusaRegionId: string | undefined;
  maxJsonBytes: number | undefined;
  rates: Readonly<Partial<Record<CommerceRateOperation, RatePolicy>>>;
}>;
export type CommerceHttpDeps = Readonly<{
  sessions: CommerceSessionPort;
  /** S4 quote dependencies; `compositions` and `quotes` are null until wired, which closes the quote route. */
  quote: Omit<QuoteDeps, "compositions" | "quotes"> & Readonly<{ compositions: QuoteDeps["compositions"] | null; quotes: QuoteDeps["quotes"] | null }>;
  quoteReads: CommerceQuoteReadPort | null;
  bridge: CommerceBridgePort | null;
  limiter: CommerceLimiterPort | null;
  idempotency: CommerceIdempotencyPort | null;
}>;

const baseHeaders = () => new Headers({ "cache-control": "private, no-store, max-age=0", pragma: "no-cache", vary: "Cookie", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" });
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: baseHeaders() });

function cookie(request: Request, name: string): string | null {
  const values = (request.headers.get("cookie") ?? "").split(";").map(part => part.trim()).filter(part => part.includes("=") && part.slice(0, part.indexOf("=")) === name);
  if (values.length > 1) throw new CommerceHttpError("INVALID_REQUEST");
  return values[0]?.slice(name.length + 1) ?? null;
}

async function readBody(request: Request, limit: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > limit) throw new CommerceHttpError("PAYLOAD_TOO_LARGE");
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0, timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new CommerceHttpError("INVALID_REQUEST")), 30000); });
  try {
    while (true) {
      const part = await Promise.race([reader.read(), deadline]);
      if (part.done) break;
      size += part.value.length;
      if (size > limit) throw new CommerceHttpError("PAYLOAD_TOO_LARGE");
      chunks.push(part.value);
    }
    return Buffer.concat(chunks);
  } finally { if (timer) clearTimeout(timer); void reader.cancel().catch(() => {}); }
}

type Rule = (value: string) => boolean;
/** Exactly the allowed keys, each a string matching its rule; optional keys may be absent. Anything else is INVALID_REQUEST. */
function strictBody(value: unknown, required: Readonly<Record<string, Rule>>, optional: Readonly<Record<string, Rule>> = {}): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CommerceHttpError("INVALID_REQUEST");
  const record = value as Record<string, unknown>, out: Record<string, string> = Object.create(null);
  for (const key of Object.keys(record)) if (!Object.hasOwn(required, key) && !Object.hasOwn(optional, key)) throw new CommerceHttpError("INVALID_REQUEST");
  for (const [key, check] of Object.entries(required)) {
    const item = record[key];
    if (typeof item !== "string" || !check(item)) throw new CommerceHttpError("INVALID_REQUEST");
    out[key] = item;
  }
  for (const [key, check] of Object.entries(optional)) {
    if (!Object.hasOwn(record, key)) continue;
    const item = record[key];
    if (typeof item !== "string" || !check(item)) throw new CommerceHttpError("INVALID_REQUEST");
    out[key] = item;
  }
  return out;
}
const text = (max: number): Rule => value => value.length >= 1 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value) && value.trim() === value;
const matches = (pattern: RegExp): Rule => value => pattern.test(value);
const oneOf = (values: readonly string[]): Rule => value => values.includes(value);

/** Canonical request hash for idempotency: operation, path resource and the sorted body. */
function requestHash(operation: string, resource: string, body: Readonly<Record<string, unknown>>): string {
  const sorted = Object.keys(body).sort().map(key => [key, body[key]]);
  return createHash("sha256").update(JSON.stringify(["vynvori.commerce-http.v1", operation, resource, sorted])).digest("hex");
}

/** What a quote looks like on the wire to Medusa: the signed fields plus the signature, nothing else (no idempotency key). */
export function signedQuotePayload(record: CommerceQuoteRecordV1): Record<string, unknown> {
  return { ...signedFieldsOf(record as Parameters<typeof signedFieldsOf>[0]), contentSha256: record.contentSha256, signature: record.signature };
}

const errorBody = (code: CommerceHttpErrorCode, correlationId: string) => {
  const [, message, retryable] = statuses[code];
  return { error: { code: `COMMERCE_${code}`, message, retryable, correlationId } };
};

export function commerceHttpHandlers(config: CommerceHttpConfig, deps?: CommerceHttpDeps) {
  const cfg = Object.freeze({ ...config, rates: Object.freeze({ ...config.rates }) });
  if (cfg.gateOpen && (!deps || new URL(cfg.appOrigin).origin !== cfg.appOrigin)) throw new Error("Commerce HTTP dependencies missing");

  function guardMutation(request: Request) {
    if (request.headers.get("origin") !== cfg.appOrigin || (request.headers.has("sec-fetch-site") && request.headers.get("sec-fetch-site") !== "same-origin")) throw new CommerceHttpError("FORBIDDEN");
    const supplied = request.headers.get("x-vynvori-csrf"), stored = cookie(request, compositionCookies.csrf);
    if (!supplied || !stored || !opaque.test(supplied) || !opaque.test(stored) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(stored))) throw new CommerceHttpError("FORBIDDEN");
  }
  /** Gate, then (for a mutation) origin and CSRF, then the session owner. Guests never reach commerce (Q7: no guest checkout). */
  async function owner(request: Request, mutating: boolean): Promise<{ userId: string; session: string }> {
    if (!cfg.gateOpen || !deps) throw new CommerceHttpError("DISABLED");
    if (mutating) guardMutation(request);
    const session = cookie(request, compositionCookies.session);
    if (session === null || !opaque.test(session)) throw new CommerceHttpError("AUTH_REQUIRED");
    try { return { userId: (await deps.sessions.verify(session)).userId, session }; }
    catch { throw new CommerceHttpError("AUTH_REQUIRED"); }
  }
  function configured<T>(value: T | null | undefined): T {
    if (value === null || value === undefined) throw new CommerceHttpError("NOT_CONFIGURED");
    return value;
  }
  async function admit(operation: CommerceRateOperation, userId: string) {
    const policy = configured(cfg.rates[operation]), limiter = configured(deps!.limiter);
    if (!await limiter.consume({ operation, ownerUserId: userId, windowSeconds: policy.windowSeconds, max: policy.max })) throw new CommerceHttpError("RATE_LIMITED");
  }
  async function body(request: Request): Promise<unknown> {
    const limit = configured(cfg.maxJsonBytes);
    if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) throw new CommerceHttpError("INVALID_REQUEST");
    const bytes = await readBody(request, limit);
    try { return JSON.parse(Buffer.from(bytes).toString("utf8")); } catch { throw new CommerceHttpError("INVALID_REQUEST"); }
  }
  function idempotencyKey(request: Request): string {
    const key = request.headers.get("idempotency-key");
    if (key === null || !IDEMPOTENCY_KEY.test(key)) throw new CommerceHttpError("INVALID_REQUEST");
    return key;
  }
  const pathId = (params: Record<string, string>, name: string, pattern: RegExp) => {
    const value = params[name];
    if (typeof value !== "string" || !pattern.test(value)) throw new CommerceHttpError("NOT_FOUND");
    return value;
  };
  const fromBridge = (error: unknown): CommerceHttpError =>
    error instanceof CommerceHttpError ? error : error instanceof CommerceBridgeError ? new CommerceHttpError(error.code) : new CommerceHttpError("UNAVAILABLE");
  /** Loads a quote for this owner and checks it locally before Medusa re-verifies it. A foreign or unknown quote is NOT_FOUND. */
  async function ownedQuote(quoteId: string, userId: string): Promise<CommerceQuoteRecordV1> {
    const reads = configured(deps!.quoteReads), quoteConfig = configured(deps!.quote.config);
    const record = await reads.getForOwner(quoteId, userId);
    if (!record) throw new CommerceHttpError("NOT_FOUND");
    const verdict = verifyQuoteFor(record, { ownerUserId: userId, storefrontId: quoteConfig.storefrontId, medusaSalesChannelId: quoteConfig.medusaSalesChannelId, sandboxDeployment: quoteConfig.sandboxDeployment }, quoteConfig.keyRing, deps!.quote.now());
    if (verdict.ok) return record;
    throw new CommerceHttpError(verdict.reason === "EXPIRED" ? "QUOTE_EXPIRED" : verdict.reason === "OWNER_MISMATCH" ? "NOT_FOUND" : "QUOTE_REJECTED");
  }
  /**
   * Runs one idempotent write. A replay of the same key and request returns the stored response; the same key with another request
   * is a conflict. A known refusal (4xx) is stored too, so a retry sees the same answer. An unknown outcome (5xx) is never stored and
   * never retried here (no uncontrolled retry of a step that may have acted): the key stays held, and the client reads state instead.
   * A refusal that means "nothing was sent" (reauth, setup, configuration) releases the key, but only while no earlier step of this
   * request has acted: `acted()` is called after each Medusa step that succeeded, and after that the refusal is stored instead.
   * If storing the outcome fails after Medusa acted, the client still gets the answer (the key then stays held; it uses a new key).
   */
  /** `work` answers [status, body] or [status, body, storedBody] when the replayable copy must leave something out (a card client secret). */
  async function idempotent(operation: IdempotentOperation, userId: string, key: string, hash: string, work: (acted: () => void) => Promise<readonly [number, unknown] | readonly [number, unknown, unknown]>): Promise<Response> {
    const store = configured(deps!.idempotency);
    const begun = await store.begin({ ownerUserId: userId, operation, key, requestSha256: hash });
    if (begun.state === "replay") return json(begun.body, begun.status);
    if (begun.state === "conflict") throw new CommerceHttpError("IDEMPOTENCY_CONFLICT");
    if (begun.state === "in_progress") throw new CommerceHttpError("IDEMPOTENCY_IN_PROGRESS");
    let result: readonly [number, unknown] | readonly [number, unknown, unknown], anyActed = false;
    try { result = await work(() => { anyActed = true; }); }
    catch (error) {
      const failure = fromBridge(error), status = statuses[failure.code][0];
      if (!anyActed && (failure.code === "REAUTH_REQUIRED" || failure.code === "COMMERCE_SETUP_REQUIRED" || failure.code === "NOT_CONFIGURED")) await store.abandon({ token: begun.token });
      else if (status < 500) await store.finish({ token: begun.token, status, body: errorBody(failure.code, randomUUID()) });
      throw failure;
    }
    try { await store.finish({ token: begun.token, status: result[0], body: result.length === 3 ? result[2] : result[1] }); } catch { /* outcome known to us: answer it; the held key is never retried */ }
    return json(result[1], result[0]);
  }
  function wrapped(handler: (request: Request, params: Record<string, string>) => Promise<Response>) {
    return async (request: Request, params: Record<string, string> = {}): Promise<Response> => {
      try { return await handler(request, params); }
      catch (error) {
        const failure = error instanceof CommerceQuoteError ? quoteError(error) : fromBridge(error);
        return json(errorBody(failure.code, randomUUID()), statuses[failure.code][0]);
      }
    };
  }

  return Object.freeze({
    /**
     * POST /api/v1/compositions/:id/quote with `{ compositionVersionId, medusaVariantId }` and an `Idempotency-Key` header. The
     * composition id comes from the path and the owner from the session; the frozen version id is the expected revision. The S4
     * service stores the quote idempotently (S3), so a replay returns the same signed quote.
     */
    quote: wrapped(async (request, params) => {
      const { userId } = await owner(request, true);
      const compositionId = pathId(params, "id", UUID);
      const compositions = configured(deps!.quote.compositions), quotes = configured(deps!.quote.quotes);
      await admit("QUOTE", userId);
      const key = idempotencyKey(request);
      const input = strictBody(await body(request), { compositionVersionId: matches(UUID), medusaVariantId: matches(MEDUSA_ID) });
      const issued = await issueQuote({ ...deps!.quote, compositions, quotes }, userId,
        { compositionId, compositionVersionId: input.compositionVersionId, medusaVariantId: input.medusaVariantId, idempotencyKey: key }, request.signal);
      return json({ quote: issued.view }, issued.replayed ? 200 : 201);
    }),
    /** POST /api/v1/commerce/carts with `{}`: a new cart for this owner's customer, in this deployment's brand and region. */
    createCart: wrapped(async request => {
      const { userId, session } = await owner(request, true);
      const bridge = configured(deps!.bridge), regionId = configured(cfg.medusaRegionId);
      await admit("CART_WRITE", userId);
      const key = idempotencyKey(request);
      strictBody(await body(request), {});
      return idempotent("CART_WRITE", userId, key, requestHash("create-cart", "", {}), async () => {
        const { cartId } = await bridge.createCart(session, { storefrontId: cfg.storefrontId, regionId }, request.signal);
        return [201, { cart: { cartId } }] as const;
      });
    }),
    /**
     * GET /api/v1/commerce/carts/:id: confirms the cart is this owner's (another owner's cart is NOT_FOUND) and, from M4 S11b-2
     * (additive), carries Medusa's own totals for an open cart: the figures the customer confirms at checkout (S11c). `summary` is
     * null once the cart is completed. Nothing here computes or rounds a figure.
     */
    readCart: wrapped(async (request, params) => {
      const { userId, session } = await owner(request, false);
      const cartId = pathId(params, "id", MEDUSA_ID), bridge = configured(deps!.bridge);
      await admit("READ", userId);
      const cart = await bridge.readCart(session, cartId, request.signal);
      if (cart.cartId !== cartId) throw new CommerceHttpError("NOT_FOUND");
      let summary: CartSummaryView | null = null;
      try { summary = await bridge.readCartSummary(session, cartId, request.signal); }
      catch (error) { if (!(error instanceof CommerceBridgeError && error.code === "CART_NOT_OPEN")) throw error; }
      return json({ cart: { cartId, summary: summary === null ? null : {
        currencyCode: summary.currencyCode, itemTotalMinor: summary.itemTotalMinor, shippingTotalMinor: summary.shippingTotalMinor,
        taxTotalMinor: summary.taxTotalMinor, totalMinor: summary.totalMinor, lines: summary.lines.map(line => ({ lineId: line.lineId, quoteId: line.quoteId })),
      } } });
    }),
    /** POST /api/v1/commerce/carts/:id/items with `{ quoteId }`: one personalized line from this owner's signed quote. */
    addItem: wrapped(async (request, params) => {
      const { userId, session } = await owner(request, true);
      const cartId = pathId(params, "id", MEDUSA_ID), bridge = configured(deps!.bridge);
      await admit("CART_WRITE", userId);
      const key = idempotencyKey(request);
      const input = strictBody(await body(request), { quoteId: matches(UUID) });
      return idempotent("CART_WRITE", userId, key, requestHash("add-item", cartId, input), async () => {
        const record = await ownedQuote(input.quoteId!, userId);
        const line = await bridge.addPersonalizedLine(session, cartId, { ownerUserId: userId, quote: JSON.stringify(signedQuotePayload(record)) }, request.signal);
        if (line.cartId !== cartId) throw new CommerceHttpError("UNAVAILABLE");
        return [201, { cart: { cartId }, line: { lineId: line.lineId, quoteId: record.quoteId } }] as const;
      });
    }),
    /**
     * POST /api/v1/commerce/carts/:id/payment (Payments P5a, ADR-0029 D1): sets shipping and opens the payment session for the
     * tender the customer picked from the closed set. No provider id, price, total or currency is read from the browser: Medusa
     * builds the provider input on the server. Card answers the PaymentIntent client secret for Stripe.js to confirm in the
     * browser; the replayable copy of the answer leaves it out, so a replay must call again with a new key (which replaces the
     * session). ctokens moves no money here: the hold and capture happen at checkout, after the customer confirms.
     */
    preparePayment: wrapped(async (request, params) => {
      const { userId, session } = await owner(request, true);
      const cartId = pathId(params, "id", MEDUSA_ID), bridge = configured(deps!.bridge);
      await admit("CHECKOUT", userId);
      const key = idempotencyKey(request);
      const raw = await body(request);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new CommerceHttpError("INVALID_REQUEST");
      const input = strictBody(raw as Record<string, unknown>, {
        tender: oneOf(PAYMENT_TENDERS), shippingOptionId: matches(SHIPPING_OPTION_ID), firstName: text(200), lastName: text(200),
        address1: text(200), city: text(200), postalCode: text(32), countryCode: matches(COUNTRY),
      }, { address2: text(200), province: text(200), phone: text(40) });
      return idempotent("CHECKOUT", userId, key, requestHash("payment", cartId, input), async (acted) => {
        const { tender, ...shipping } = input;
        await bridge.setShipping(session, cartId, { ...shipping } as ShippingInput, request.signal);
        acted();
        const opened = await bridge.createPaymentSession(session, cartId, tender as PaymentTender, request.signal);
        acted();
        if (opened.tender !== tender || (tender === "card") !== (typeof opened.cardClientSecret === "string")) throw new CommerceBridgeError("UNAVAILABLE");
        const payment = { tender, ...(opened.cardClientSecret ? { cardClientSecret: opened.cardClientSecret } : {}) };
        return [200, { payment }, { payment: { tender, ...(opened.cardClientSecret ? { cardClientSecretOmitted: true } : {}) } }] as const;
      });
    }),
    /**
     * GET /api/v1/commerce/carts/:id/ctokens-balance (Payments P5a, D4-D6): the confirmation figures for "Pay N ctokens": the
     * cart total in ctokens, the balance before and after, and whether the caps allow it. Read through Medusa, never relics
     * from the browser. Another owner's cart is NOT_FOUND; a closed ctokens tender is TENDER_UNAVAILABLE.
     */
    readCtokensBalance: wrapped(async (request, params) => {
      const { userId, session } = await owner(request, false);
      const cartId = pathId(params, "id", MEDUSA_ID), bridge = configured(deps!.bridge);
      await admit("READ", userId);
      const view = await bridge.readCtokensBalance(session, cartId, request.signal);
      return json({ ctokens: { totalCtokens: view.totalCtokens, balanceCtokens: view.balanceCtokens, afterCtokens: view.afterCtokens, sufficient: view.sufficient, withinCaps: view.withinCaps } });
    }),
    /**
     * GET /api/v1/commerce/carts/:id/shipping-options (M4 S11b, ADR-0030 D15): the delivery options for the caller's own open cart,
     * each with Medusa's flat amount in minor units of the cart's currency. Nothing is priced or defaulted here; an empty list means
     * the cart cannot ship yet (no address, region or option), and the page keeps Place order unavailable. Another owner's cart is
     * NOT_FOUND. No ETA: delivery times stay an unset slot until a rate table is approved.
     */
    readShippingOptions: wrapped(async (request, params) => {
      const { userId, session } = await owner(request, false);
      const cartId = pathId(params, "id", MEDUSA_ID), bridge = configured(deps!.bridge);
      await admit("READ", userId);
      const view = await bridge.listShippingOptions(session, cartId, request.signal);
      return json({ shipping: { currencyCode: view.currencyCode, options: view.options.map(option => ({ id: option.id, name: option.name, amountMinor: option.amountMinor, insufficientInventory: option.insufficientInventory })) } });
    }),
    /**
     * POST /api/v1/commerce/carts/:id/checkout: completes a sandbox checkout after /payment. `quoteIds` is the expected revision:
     * it must name exactly the cart's personalized lines, which Medusa re-verifies under the completion lock (S6). Payment is
     * authorized inside completion (card: the intent Stripe.js confirmed; ctokens: hold then capture). Nothing else is read.
     */
    checkout: wrapped(async (request, params) => {
      const { userId, session } = await owner(request, true);
      const cartId = pathId(params, "id", MEDUSA_ID), bridge = configured(deps!.bridge);
      await admit("CHECKOUT", userId);
      const key = idempotencyKey(request);
      const raw = await body(request);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new CommerceHttpError("INVALID_REQUEST");
      const { quoteIds, expectedTotalMinor, currencyCode, ...rest } = raw as Record<string, unknown>;
      if (Object.keys(rest).length > 0) throw new CommerceHttpError("INVALID_REQUEST");
      // M4 S11c: the total the customer confirmed is required; Medusa compares it with the cart under the completion lock.
      if (typeof expectedTotalMinor !== "number" || !Number.isSafeInteger(expectedTotalMinor) || expectedTotalMinor < 0 || expectedTotalMinor > 999_999_999_999
        || typeof currencyCode !== "string" || !/^[a-z]{3}$/.test(currencyCode)) throw new CommerceHttpError("INVALID_REQUEST");
      if (!Array.isArray(quoteIds) || quoteIds.length === 0 || quoteIds.length > MAX_CHECKOUT_QUOTES || !quoteIds.every(id => typeof id === "string" && UUID.test(id)) || new Set(quoteIds).size !== quoteIds.length)
        throw new CommerceHttpError("INVALID_REQUEST");
      const ids = [...quoteIds as string[]].sort();
      return idempotent("CHECKOUT", userId, key, requestHash("checkout", cartId, { quoteIds: ids, expectedTotalMinor, currencyCode }), async (acted) => {
        const records: CommerceQuoteRecordV1[] = [];
        for (const quoteId of ids) records.push(await ownedQuote(quoteId, userId));
        acted();
        const { orderId } = await bridge.complete(session, cartId, { ownerUserId: userId, quotes: JSON.stringify(records.map(signedQuotePayload)), expectedTotalMinor: String(expectedTotalMinor), currencyCode }, request.signal);
        return [201, { order: { orderId } }] as const;
      });
    }),
    /**
     * GET /api/v1/commerce/carts/:id/order (M4 S11c): the order this owner's cart became, or `{ order: null }` while it has none.
     * For recovery after a lost checkout answer: read this before completing again (a completed cart answers CART_NOT_OPEN).
     */
    readCartOrder: wrapped(async (request, params) => {
      const { userId, session } = await owner(request, false);
      const cartId = pathId(params, "id", MEDUSA_ID), bridge = configured(deps!.bridge);
      await admit("READ", userId);
      const found = await bridge.readCartOrder(session, cartId, request.signal);
      if (found.orderId !== null && !MEDUSA_ID.test(found.orderId)) throw new CommerceHttpError("UNAVAILABLE");
      return json({ order: found.orderId === null ? null : { orderId: found.orderId } });
    }),
    /** GET /api/v1/commerce/orders/:id: this owner's order summary. Another owner's order is NOT_FOUND. */
    readOrder: wrapped(async (request, params) => {
      const { userId, session } = await owner(request, false);
      const orderId = pathId(params, "id", MEDUSA_ID), bridge = configured(deps!.bridge);
      await admit("READ", userId);
      const order = await bridge.readOrder(session, orderId, request.signal);
      if (!order || order.orderId !== orderId) throw new CommerceHttpError("NOT_FOUND");
      return json({ order: { orderId: order.orderId, status: order.status, createdAt: order.createdAt } });
    }),
  });
}
export type CommerceHttpHandlers = ReturnType<typeof commerceHttpHandlers>;
