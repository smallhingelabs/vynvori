import "server-only";
/**
 * M4 S5: the public sandbox catalogue (ADR-0030 D1, D6, D14). One Request/Response core that the Next route wraps.
 *
 * - Closed unless the `commerce.sandbox` flag is open (the caller passes the decision); closed answers 503 CATALOG_DISABLED.
 * - Products come only from Medusa's channel-scoped `/store/products`, with the deploy brand's publishable key. The
 *   collection, category, tag and type routes leak other channels' products on 2.23.1 (fact 15) and are never called.
 * - Prices come only from the price policy port (founder decision 2026-12-05: Medusa variants carry no price). No port, or a
 *   port with no policy for the brand, answers 503 PRICE_POLICY_NOT_CONFIGURED. S4 supplies the real port.
 * - The response carries availability as a yes or no, never a stock count.
 * - Cached for `M4_CATALOG_CACHE_SECONDS` when set; unset means `no-store`. No default.
 */
import { randomUUID } from "node:crypto";
import { CatalogProductV1Schema, type CatalogPrintOptionV1, type CatalogProductV1 } from "@vynvori/contracts/commerce-catalog";
import { StorefrontIdSchema } from "@vynvori/contracts/storefront";
import { required, scope, serviceOrigin, type InfraEnv } from "@vynvori/shared/infrastructure";

/** The price policy as the catalogue displays it. The quote (S4) stamps the same version. */
export type CatalogPricePolicy = Readonly<{ pricePolicyVersion: string; currency: string; printOptions: readonly CatalogPrintOptionV1[] }>;
export interface CatalogPricePolicyPort {
  /** The policy for a storefront, or null when none is configured (closed). */
  read(storefrontId: string, signal: AbortSignal): Promise<CatalogPricePolicy | null>;
}
/** Until S4 provides the price policy, every deploy uses this port, so the catalogue stays closed. */
export const unconfiguredPricePolicyPort: CatalogPricePolicyPort = Object.freeze({ async read() { return null; } });

export type CatalogConfig = Readonly<{ origin: URL; publishableKey: string; storefrontId: string; cacheSeconds: number | null }>;
/** A structural ceiling on the cache lifetime (one day), not a chosen value. */
export const CATALOG_CACHE_SECONDS_CEILING = 86_400;
const PUBLISHABLE_KEY = /^pk_[A-Za-z0-9]{16,128}$/;
const MEDUSA_TIMEOUT_MS = 5_000;

/** Reads the catalogue configuration. Missing or invalid keys are named (never their values) and close the route. */
export function parseCatalogConfig(env: InfraEnv, storefrontId: string): { ok: true; config: CatalogConfig } | { ok: false; keys: string[] } {
  const keys: string[] = [];
  let origin: URL | undefined;
  try { origin = serviceOrigin(required(env, "M2_MEDUSA_ORIGIN"), scope(env)); } catch { keys.push("M2_MEDUSA_ORIGIN"); }
  const publishableKey = env.M4_MEDUSA_PUBLISHABLE_KEY;
  if (!publishableKey || !PUBLISHABLE_KEY.test(publishableKey)) keys.push("M4_MEDUSA_PUBLISHABLE_KEY");
  if (!StorefrontIdSchema.safeParse(storefrontId).success) keys.push("BRAND");
  let cacheSeconds: number | null = null;
  const rawCache = env.M4_CATALOG_CACHE_SECONDS;
  if (rawCache !== undefined && rawCache !== "") {
    const value = /^[1-9][0-9]{0,5}$/.test(rawCache) ? Number(rawCache) : Number.NaN;
    if (!Number.isSafeInteger(value) || value > CATALOG_CACHE_SECONDS_CEILING) keys.push("M4_CATALOG_CACHE_SECONDS");
    else cacheSeconds = value;
  }
  if (keys.length || !origin || !publishableKey) return { ok: false, keys };
  return { ok: true, config: Object.freeze({ origin, publishableKey, storefrontId, cacheSeconds }) };
}

export type StoreVariant = Readonly<{ id: string; title: string; manage_inventory?: boolean | null; inventory_quantity?: number | null; variant_rank?: number | null }>;
export type StoreProduct = Readonly<{ id: string; handle: string; title: string; variants?: readonly StoreVariant[] | null }>;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const optional = <T>(value: unknown, check: (v: unknown) => v is T) => value === undefined || value === null || check(value);
function isStoreVariant(value: unknown): value is StoreVariant {
  return isRecord(value) && nonEmpty(value.id) && nonEmpty(value.title)
    && optional(value.manage_inventory, (v): v is boolean => typeof v === "boolean")
    && optional(value.inventory_quantity, (v): v is number => typeof v === "number" && Number.isFinite(v))
    && optional(value.variant_rank, (v): v is number => typeof v === "number" && Number.isFinite(v));
}
function isStoreProduct(value: unknown): value is StoreProduct {
  return isRecord(value) && nonEmpty(value.id) && typeof value.handle === "string" && nonEmpty(value.title)
    && optional(value.variants, (v): v is StoreVariant[] => Array.isArray(v) && v.every(isStoreVariant));
}

export class CatalogUpstreamError extends Error {}

/** One channel-scoped product by handle. Null when the brand's channel does not sell it. */
export async function fetchStoreProduct(config: CatalogConfig, handle: string, fetcher: typeof fetch, signal: AbortSignal): Promise<StoreProduct | null> {
  const url = new URL("/store/products", config.origin);
  url.searchParams.set("handle", handle);
  url.searchParams.set("fields", "id,handle,title,*variants,+variants.inventory_quantity,+variants.manage_inventory,+variants.variant_rank");
  url.searchParams.set("limit", "2");
  const response = await fetcher(url, {
    method: "GET", redirect: "error", cache: "no-store",
    headers: { accept: "application/json", "x-publishable-api-key": config.publishableKey },
    signal: AbortSignal.any([signal, AbortSignal.timeout(MEDUSA_TIMEOUT_MS)]),
  });
  if (response.status !== 200) { await response.body?.cancel(); throw new CatalogUpstreamError(`Medusa answered ${response.status}`); }
  const body: unknown = await response.json();
  if (!isRecord(body) || !Array.isArray(body.products) || !body.products.every(isStoreProduct)) throw new CatalogUpstreamError("Unexpected Medusa response");
  const matches = (body.products as StoreProduct[]).filter(product => product.handle === handle);
  if (matches.length > 1) throw new CatalogUpstreamError("Ambiguous product handle");
  return matches[0] ?? null;
}

/** Size-chart order: Medusa's variant rank (the seed's file order), unranked last, then id for a stable result. */
const byRank = (a: StoreVariant, b: StoreVariant) =>
  (a.variant_rank ?? Number.MAX_SAFE_INTEGER) - (b.variant_rank ?? Number.MAX_SAFE_INTEGER) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Medusa product plus policy to the public projection. Availability needs managed stock above zero: no oversell. */
export function projectCatalogProduct(storefrontId: string, product: StoreProduct, policy: CatalogPricePolicy): CatalogProductV1 {
  return CatalogProductV1Schema.parse({
    schemaVersion: "catalog-product.v1",
    storefrontId,
    handle: product.handle,
    title: product.title,
    currency: policy.currency,
    sizes: [...(product.variants ?? [])].sort(byRank).map(variant => ({
      medusaVariantId: variant.id,
      sizeLabel: variant.title,
      available: variant.manage_inventory === true && typeof variant.inventory_quantity === "number" && variant.inventory_quantity > 0,
    })),
    printOptions: policy.printOptions.map(option => ({ printOptionId: option.printOptionId, zones: [...option.zones], priceMinor: option.priceMinor })),
    pricePolicyVersion: policy.pricePolicyVersion,
  });
}

const ERRORS = {
  CATALOG_DISABLED: [503, "The catalogue is not available.", false],
  CATALOG_NOT_CONFIGURED: [503, "The catalogue is not configured yet.", false],
  PRICE_POLICY_NOT_CONFIGURED: [503, "Prices are not configured yet.", false],
  CATALOG_NOT_FOUND: [404, "Product not found.", false],
  CATALOG_UNAVAILABLE: [503, "The catalogue is temporarily unavailable.", true],
} as const satisfies Record<string, readonly [number, string, boolean]>;
export type CatalogErrorCode = keyof typeof ERRORS;

const baseHeaders = () => new Headers({ "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" });
function errorResponse(code: CatalogErrorCode): Response {
  const [status, message, retryable] = ERRORS[code];
  const headers = baseHeaders();
  headers.set("cache-control", "no-store, max-age=0");
  return Response.json({ error: { code, message, retryable, correlationId: randomUUID() } }, { status, headers });
}

export type CatalogRequestDeps = Readonly<{
  /** The `commerce.sandbox` decision for this deploy, made by the caller with the flag evaluator. */
  gateOpen: boolean;
  config: ReturnType<typeof parseCatalogConfig>;
  pricePolicy: CatalogPricePolicyPort;
  fetcher?: typeof fetch;
}>;

/** GET handler core for one fixed product handle. */
export async function catalogProductResponse(request: Request, handle: string, deps: CatalogRequestDeps): Promise<Response> {
  if (!deps.gateOpen) return errorResponse("CATALOG_DISABLED");
  if (!deps.config.ok) return errorResponse("CATALOG_NOT_CONFIGURED");
  const config = deps.config.config;
  let policy: CatalogPricePolicy | null;
  try { policy = await deps.pricePolicy.read(config.storefrontId, request.signal); } catch { return errorResponse("CATALOG_UNAVAILABLE"); }
  if (!policy) return errorResponse("PRICE_POLICY_NOT_CONFIGURED");
  let product: StoreProduct | null;
  try { product = await fetchStoreProduct(config, handle, deps.fetcher ?? fetch, request.signal); } catch { return errorResponse("CATALOG_UNAVAILABLE"); }
  if (!product) return errorResponse("CATALOG_NOT_FOUND");
  let body: CatalogProductV1;
  try { body = projectCatalogProduct(config.storefrontId, product, policy); } catch { return errorResponse("CATALOG_UNAVAILABLE"); }
  const headers = baseHeaders();
  headers.set("cache-control", config.cacheSeconds === null ? "no-store, max-age=0" : `public, max-age=0, s-maxage=${config.cacheSeconds}`);
  return Response.json(body, { status: 200, headers });
}
