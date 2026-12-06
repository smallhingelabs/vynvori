import "server-only";
import { randomUUID } from "node:crypto";
import { fetchStoreProduct, parseCatalogConfig, type CatalogPricePolicy, type CatalogPricePolicyPort } from "@vynvori/commerce/catalog";
import {
  CommerceBridgeError, commerceHttpHandlers, type CommerceBridgePort, type CommerceHttpConfig, type CommerceHttpDeps, type CommerceRateOperation, type RatePolicy,
} from "@vynvori/commerce/commerce-http";
import { AuthSessionError, CommerceStepError, type CommerceStepRequest, type PaymentTender } from "@vynvori/commerce/identity";
import { QUOTE_LIFETIME_SECONDS_CEILING, type ProfileQuoteStatusPort, type QuoteConfig, type VariantCataloguePort } from "@vynvori/commerce/quote";
import { assertKeyRing, type QuoteKeyRing } from "@vynvori/commerce/quote-core";
import { CatalogPrintOptionV1Schema } from "@vynvori/contracts/commerce-catalog";
import { compositionStore } from "@vynvori/db/composition";
import { abandonIdempotent, beginIdempotent, consumeCommerceRate, finishIdempotent, getQuoteForOwner, insertQuote, type CommerceDb } from "@vynvori/db/commerce-store";
import { defaultFlagDeps, type FlagDeps } from "@vynvori/shared/flags";
import { activeBrand } from "../brands";
import { getIdentityRuntime } from "./auth-runtime";
import { catalogGateOpen } from "./catalog-runtime";
import { identitySettings } from "./identity-settings";

/**
 * M4 S7 composition root for the website's commerce routes (ADR-0030 D14; founder grant 2026-12-06). Closed by default:
 * - the gate is the `commerce.sandbox` registry flag (closed everywhere, no activation row), never a production deployment, and the
 *   staging identity canary must be on (the routes need a verified M1b session; there is no guest checkout, plan Q7);
 * - every value below is per-deployment configuration with no default. Unset or invalid closes only what needs it, and the
 *   route answers 503 COMMERCE_NOT_CONFIGURED to an authenticated caller. No key, id, price, lifetime or limit is in the repository.
 * The Medusa side is separately closed unless it is marked sandbox (S6, `M4_MEDUSA_COMMERCE_SANDBOX`).
 */
type Env = Readonly<Record<string, string | undefined>>;

/** The one product family the catalogue sells (ADR-0030 D1); the same handle the catalogue route serves. */
const PRODUCT_HANDLE = "black-oversized-tee";
const MEDUSA_ID = /^[A-Za-z0-9_]{1,128}$/;
const POLICY_VERSION = /^[A-Za-z0-9._:-]{1,64}$/;
const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;
const PROFILE_KEY = /^[A-Za-z0-9._:-]{1,64}@[A-Za-z0-9._:-]{1,64}$/;
/** Structural ceilings, not chosen values: a JSON body cap of 1 MiB, a rate window of one day, a count within integer range. */
const JSON_BYTES_CEILING = 1_048_576, RATE_WINDOW_CEILING = 86_400, RATE_MAX_CEILING = 1_000_000;

const json = (env: Env, key: string): unknown => { const raw = env[key]; if (raw === undefined || raw === "") return undefined; try { return JSON.parse(raw); } catch { return null; } };
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
function wholeNumber(env: Env, key: string, ceiling: number): number | undefined {
  const raw = env[key];
  if (raw === undefined || !/^[1-9][0-9]{0,9}$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value <= ceiling ? value : undefined;
}
const idValue = (env: Env, key: string) => { const value = env[key]; return value !== undefined && MEDUSA_ID.test(value) ? value : undefined; };

/** `M4_QUOTE_SIGNING_KEYS_JSON`, the same format as Medusa's `M4_QUOTE_VERIFY_KEYS_JSON`: one or two base64url keys of >= 32 bytes. */
export function parseQuoteKeyRing(env: Env): QuoteKeyRing | undefined {
  const ring = json(env, "M4_QUOTE_SIGNING_KEYS_JSON");
  if (!isRecord(ring) || Object.keys(ring).sort().join(",") !== "keys,signingKeyId" || typeof ring.signingKeyId !== "string" || !isRecord(ring.keys)) return undefined;
  const keys = new Map<string, Uint8Array>();
  for (const [id, encoded] of Object.entries(ring.keys)) {
    if (!KEY_ID.test(id) || typeof encoded !== "string" || !/^[A-Za-z0-9_-]+$/.test(encoded)) return undefined;
    const bytes = Buffer.from(encoded, "base64url");
    if (bytes.toString("base64url") !== encoded) return undefined;
    keys.set(id, new Uint8Array(bytes));
  }
  const keyRing: QuoteKeyRing = { signingKeyId: ring.signingKeyId, keys };
  try { assertKeyRing(keyRing); } catch { return undefined; }
  return keyRing;
}

/**
 * `M4_PRICE_POLICY_JSON`: `{ pricePolicyVersion, currency, printOptions: [{ printOptionId, zones, priceMinor }] }` for THIS deploy's
 * brand, kept in the deployment's secret store (founder decision 2026-12-05: prices live outside the repository and Medusa).
 */
export function parsePricePolicy(env: Env): CatalogPricePolicy | undefined {
  const raw = json(env, "M4_PRICE_POLICY_JSON");
  if (!isRecord(raw) || Object.keys(raw).sort().join(",") !== "currency,pricePolicyVersion,printOptions") return undefined;
  if (typeof raw.pricePolicyVersion !== "string" || !POLICY_VERSION.test(raw.pricePolicyVersion) || typeof raw.currency !== "string" || !/^[a-z]{3}$/.test(raw.currency)) return undefined;
  if (!Array.isArray(raw.printOptions) || raw.printOptions.length < 1 || raw.printOptions.length > 64) return undefined;
  const options = [];
  for (const option of raw.printOptions) { const parsed = CatalogPrintOptionV1Schema.safeParse(option); if (!parsed.success) return undefined; options.push(parsed.data); }
  if (new Set(options.map(option => option.printOptionId)).size !== options.length) return undefined;
  return Object.freeze({ pricePolicyVersion: raw.pricePolicyVersion, currency: raw.currency, printOptions: Object.freeze(options) });
}

/**
 * `M4_QUOTE_PROFILES_JSON`: `{ "<printProfileId>@<version>": "sandbox_quote_only" }`. Only `sandbox_quote_only` can be set here: an
 * `approved` print profile is a founder production decision that no environment value can grant (D3, plan Q1).
 */
export function parseQuoteProfiles(env: Env): ProfileQuoteStatusPort | undefined {
  const raw = json(env, "M4_QUOTE_PROFILES_JSON");
  if (!isRecord(raw) || Object.keys(raw).length < 1 || Object.keys(raw).length > 32) return undefined;
  const statuses = new Map<string, "sandbox_quote_only">();
  for (const [key, status] of Object.entries(raw)) { if (!PROFILE_KEY.test(key) || status !== "sandbox_quote_only") return undefined; statuses.set(key, status); }
  return Object.freeze({ statusFor: (id: string, version: string) => statuses.get(`${id}@${version}`) ?? null });
}

export function parseRates(env: Env): Partial<Record<CommerceRateOperation, RatePolicy>> {
  const out: Partial<Record<CommerceRateOperation, RatePolicy>> = {};
  for (const operation of ["QUOTE", "CART_WRITE", "CHECKOUT", "READ"] as const) {
    const windowSeconds = wholeNumber(env, `M4_LIMIT_RATE_${operation}_WINDOW_SECONDS`, RATE_WINDOW_CEILING), max = wholeNumber(env, `M4_LIMIT_RATE_${operation}_MAX`, RATE_MAX_CEILING);
    if (windowSeconds !== undefined && max !== undefined) out[operation] = Object.freeze({ windowSeconds, max });
  }
  return out;
}

/** The quote configuration, or null while any value is unset or invalid (QUOTE_NOT_CONFIGURED). */
export function parseQuoteConfig(env: Env, storefrontId: string, sandboxDeployment: boolean): QuoteConfig | null {
  const medusaSalesChannelId = idValue(env, "M4_MEDUSA_SALES_CHANNEL_ID"), medusaRegionId = idValue(env, "M4_MEDUSA_REGION_ID");
  const tax = env.M4_TAX_POLICY_VERSION, lifetimeSeconds = wholeNumber(env, "M4_QUOTE_TTL_SECONDS", QUOTE_LIFETIME_SECONDS_CEILING), keyRing = parseQuoteKeyRing(env);
  if (!medusaSalesChannelId || !medusaRegionId || !tax || !POLICY_VERSION.test(tax) || lifetimeSeconds === undefined || !keyRing) return null;
  return Object.freeze({ storefrontId, medusaSalesChannelId, medusaRegionId, taxPolicyVersion: tax, lifetimeSeconds, keyRing, sandboxDeployment });
}

/** D14: the flag, never production, and the staging identity canary. Any invalid identity configuration also closes it. */
export function commerceGateOpen(env: Env, flags: FlagDeps = defaultFlagDeps): boolean {
  if (env.VERCEL_ENV === "production" || !catalogGateOpen(env, flags)) return false;
  try { return identitySettings(env).enabled; } catch { return false; }
}

type Sessions = NonNullable<ReturnType<typeof getIdentityRuntime>["sessions"]>;
/** M1b session failures and S6 refusals to the fixed bridge codes. Nothing else leaves: unknown is UNAVAILABLE. */
function bridgeFailure(error: unknown): CommerceBridgeError {
  if (error instanceof CommerceBridgeError) return error;
  if (error instanceof CommerceStepError) return new CommerceBridgeError(error.code);
  if (error instanceof AuthSessionError) {
    if (error.code === "not_found") return new CommerceBridgeError("NOT_FOUND");
    if (error.code === "commerce_setup_required" || error.code === "contact_required") return new CommerceBridgeError("COMMERCE_SETUP_REQUIRED");
    if (["reauth_required", "renew_required", "forbidden", "insufficient_scope"].includes(error.code)) return new CommerceBridgeError("REAUTH_REQUIRED");
  }
  return new CommerceBridgeError("UNAVAILABLE");
}

/** The S6 steps through the M1b customer path. The publishable key is the deploy brand's (S5); it never reaches the browser. */
export function sessionBridge(sessions: Pick<Sessions, "commerceStep" | "customer" | "verify">, publishableKey: string): CommerceBridgePort {
  async function step(secret: string, request: CommerceStepRequest) {
    try { return await sessions.commerceStep(secret, (await sessions.verify(secret)).userId, request); } catch (error) { throw bridgeFailure(error); }
  }
  const id = (value: string | undefined) => { if (typeof value !== "string" || !MEDUSA_ID.test(value)) throw new CommerceBridgeError("UNAVAILABLE"); return value; };
  return Object.freeze({
    async createCart(secret: string, input: { storefrontId: string; regionId: string }) { return { cartId: id((await step(secret, { step: "create-cart", publishableKey, input })).cartId) }; },
    async readCart(secret: string, cartId: string) {
      try { const owned = await sessions.customer(secret, { action: "read_cart", resourceId: cartId }); if (owned.kind !== "cart") throw new Error(); return { cartId: owned.cart.id }; }
      catch (error) { throw bridgeFailure(error); }
    },
    async addPersonalizedLine(secret: string, cartId: string, input: { ownerUserId: string; quote: string }) {
      const result = await step(secret, { step: "personalized-lines", publishableKey, cartId, input });
      return { cartId: id(result.cartId), lineId: id(result.lineId) };
    },
    async setShipping(secret: string, cartId: string, input: Readonly<Record<string, string | undefined>>) {
      const fields: Record<string, string> = {};
      for (const [key, value] of Object.entries(input)) if (value !== undefined) fields[key] = value;
      await step(secret, { step: "shipping", publishableKey, cartId, input: fields });
    },
    async createPaymentSession(secret: string, cartId: string, tender: PaymentTender) {
      const result = await step(secret, { step: "payment-session", publishableKey, cartId, input: { tender } });
      if (result.tender !== tender) throw new CommerceBridgeError("UNAVAILABLE");
      return result.cardClientSecret ? { tender, cardClientSecret: result.cardClientSecret } : { tender };
    },
    async readCtokensBalance(secret: string, cartId: string) {
      const result = await step(secret, { step: "ctokens-balance", publishableKey, cartId, input: {} });
      if (!result.ctokens) throw new CommerceBridgeError("UNAVAILABLE");
      return result.ctokens;
    },
    async readCartOrder(secret: string, cartId: string) {
      const result = await step(secret, { step: "order", publishableKey, cartId, input: {} });
      if (!result.cartOrder) throw new CommerceBridgeError("UNAVAILABLE");
      return { orderId: result.cartOrder.orderId === null ? null : id(result.cartOrder.orderId) };
    },
    async complete(secret: string, cartId: string, input: { ownerUserId: string; quotes: string; expectedTotalMinor: string; currencyCode: string }) { return { orderId: id((await step(secret, { step: "complete", publishableKey, cartId, input })).orderId) }; },
    async readCartSummary(secret: string, cartId: string) {
      const result = await step(secret, { step: "summary", publishableKey, cartId, input: {} });
      if (!result.summary) throw new CommerceBridgeError("UNAVAILABLE");
      return result.summary;
    },
    async listShippingOptions(secret: string, cartId: string) {
      const result = await step(secret, { step: "shipping-options", publishableKey, cartId, input: {} });
      if (!result.shipping) throw new CommerceBridgeError("UNAVAILABLE");
      return result.shipping;
    },
    /** The M1b owned order list (newest 50). An order outside it, or another customer's, is NOT_FOUND. */
    async readOrder(secret: string, orderId: string) {
      try {
        const owned = await sessions.customer(secret, { action: "read_orders" });
        if (owned.kind !== "orders") throw new Error();
        const order = owned.orders.find(row => row.id === orderId);
        return order ? { orderId: order.id, status: order.status, createdAt: order.createdAt } : null;
      } catch (error) { throw bridgeFailure(error); }
    },
  });
}

/** Channel-scoped variant check (S4 VariantCataloguePort): the variant must be one the brand's channel sells for the product. */
function catalogueVariants(env: Env): VariantCataloguePort {
  return Object.freeze({
    async isOffered(storefrontId: string, medusaVariantId: string, signal: AbortSignal) {
      const parsed = parseCatalogConfig(env, storefrontId);
      if (!parsed.ok) return false;
      const product = await fetchStoreProduct(parsed.config, PRODUCT_HANDLE, fetch, signal);
      return !!product?.variants?.some(variant => variant.id === medusaVariantId);
    },
  });
}

export function createCommerceRuntime(env: Env, flags: FlagDeps = defaultFlagDeps) {
  const gateOpen = commerceGateOpen(env, flags), storefrontId = activeBrand().id;
  const config: CommerceHttpConfig = Object.freeze({
    gateOpen, appOrigin: gateOpen ? (identitySettings(env) as { appOrigin: string }).appOrigin : "", storefrontId,
    medusaRegionId: idValue(env, "M4_MEDUSA_REGION_ID"), maxJsonBytes: wholeNumber(env, "M4_LIMIT_JSON_MAX_BYTES", JSON_BYTES_CEILING), rates: parseRates(env),
  });
  if (!gateOpen) return commerceHttpHandlers(config);
  const identity = getIdentityRuntime();
  if (!identity.enabled || !identity.sessions || !identity.pool) throw new Error("Commerce requires the identity runtime");
  const sessions = identity.sessions, db = identity.pool as unknown as CommerceDb;
  const catalogue = parseCatalogConfig(env, storefrontId), policy = parsePricePolicy(env);
  const pricePolicy: CatalogPricePolicyPort | null = policy ? Object.freeze({ async read(id: string) { return id === storefrontId ? policy : null; } }) : null;
  const deps: CommerceHttpDeps = {
    sessions: { async verify(secret) { return { userId: (await sessions.verify(secret)).userId }; } },
    quote: {
      compositions: compositionStore(identity.pool), quotes: { insert: (record, hash) => insertQuote(db, record, hash) },
      pricePolicy, profiles: parseQuoteProfiles(env) ?? null, variants: catalogue.ok ? catalogueVariants(env) : null,
      config: parseQuoteConfig(env, storefrontId, true), now: () => new Date(), newQuoteId: () => randomUUID(),
    },
    quoteReads: { getForOwner: (quoteId, owner) => getQuoteForOwner(db, quoteId, owner) },
    bridge: catalogue.ok ? sessionBridge(sessions, catalogue.config.publishableKey) : null,
    limiter: { consume: input => consumeCommerceRate(db, input) },
    idempotency: {
      async begin(input) {
        if (input.operation === "QUOTE") throw new Error("Quotes use the S3 store's own idempotency");
        return beginIdempotent(db, { ...input, operation: input.operation });
      },
      finish: input => finishIdempotent(db, { ...input, body: input.body as Record<string, unknown> }),
      abandon: input => abandonIdempotent(db, input),
    },
  };
  return commerceHttpHandlers(config, deps);
}

let current: ReturnType<typeof createCommerceRuntime> | undefined;
export type CommerceOperation = keyof ReturnType<typeof createCommerceRuntime>;
export async function invokeCommerceRoute(operation: CommerceOperation, request: Request, params: Record<string, string> = {}): Promise<Response> {
  try { return await (current ??= createCommerceRuntime(process.env))[operation](request, params); }
  catch {
    return Response.json({ error: { code: "COMMERCE_UNAVAILABLE", message: "Checkout is temporarily unavailable.", retryable: true, correlationId: randomUUID() } },
      { status: 503, headers: { "cache-control": "private, no-store, max-age=0", "referrer-policy": "no-referrer", vary: "Cookie" } });
  }
}
