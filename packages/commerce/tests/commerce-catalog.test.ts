import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  CATALOG_CACHE_SECONDS_CEILING, catalogProductResponse, parseCatalogConfig, unconfiguredPricePolicyPort,
  type CatalogPricePolicy, type CatalogPricePolicyPort,
} from "../src/commerce-catalog";

// SYNTHETIC values only: no size, price or key here is a product value.
const KEY = "pk_SYNTHETIC0000000000000000000000";
const ENV = { M2_ENV: "local", M2_MEDUSA_ORIGIN: "http://127.0.0.1:19002/", M4_MEDUSA_PUBLISHABLE_KEY: KEY };
const POLICY: CatalogPricePolicy = { pricePolicyVersion: "SYNTHETIC-policy-1", currency: "usd", printOptions: [
  { printOptionId: "SYNTHETIC-one", zones: ["front"], priceMinor: 1111 },
  { printOptionId: "SYNTHETIC-two", zones: ["back", "front"], priceMinor: 2222 },
] };
const policyPort = (policy: CatalogPricePolicy | null = POLICY): CatalogPricePolicyPort => ({ async read() { return policy; } });
const PRODUCT = { id: "prod_SYN", handle: "black-oversized-tee", title: "SYNTHETIC Tee", variants: [
  { id: "variant_SYN_3", title: "SYN-3", manage_inventory: false, inventory_quantity: null },
  { id: "variant_SYN_2", title: "SYN-2", manage_inventory: true, inventory_quantity: 0, variant_rank: 1 },
  { id: "variant_SYN_1", title: "SYN-1", manage_inventory: true, inventory_quantity: 7, variant_rank: 0 },
] };
type Call = { url: URL; init: RequestInit };
function medusa(body: unknown, status = 200) {
  const calls: Call[] = [];
  const fetcher = (async (url: URL, init: RequestInit) => { calls.push({ url, init }); return Response.json(body, { status }); }) as unknown as typeof fetch;
  return { calls, fetcher };
}
const request = () => new Request("http://localhost/api/v1/catalog/black-oversized-tee");
const config = (env: Record<string, string | undefined> = ENV) => parseCatalogConfig(env, "vynvori");
const errorCode = async (response: Response) => ((await response.json()) as { error: { code: string } }).error.code;

test("config: every missing or invalid key closes and is named, never its value", () => {
  assert.equal(config().ok, true);
  const missing = parseCatalogConfig({}, "vynvori");
  assert.deepEqual(missing.ok ? [] : missing.keys, ["M2_MEDUSA_ORIGIN", "M4_MEDUSA_PUBLISHABLE_KEY"]);
  for (const [patch, key] of [
    [{ M4_MEDUSA_PUBLISHABLE_KEY: "sk_secret_not_publishable" }, "M4_MEDUSA_PUBLISHABLE_KEY"],
    [{ M2_MEDUSA_ORIGIN: "http://medusa.example.com/" }, "M2_MEDUSA_ORIGIN"],
    [{ M2_ENV: "production" }, "M2_MEDUSA_ORIGIN"],
    [{ M4_CATALOG_CACHE_SECONDS: "0" }, "M4_CATALOG_CACHE_SECONDS"],
    [{ M4_CATALOG_CACHE_SECONDS: "-5" }, "M4_CATALOG_CACHE_SECONDS"],
    [{ M4_CATALOG_CACHE_SECONDS: "1.5" }, "M4_CATALOG_CACHE_SECONDS"],
    [{ M4_CATALOG_CACHE_SECONDS: String(CATALOG_CACHE_SECONDS_CEILING + 1) }, "M4_CATALOG_CACHE_SECONDS"],
  ] as const) {
    const result = config({ ...ENV, ...patch });
    assert.equal(result.ok, false, JSON.stringify(patch));
    if (!result.ok) { assert.deepEqual(result.keys, [key]); assert.ok(!JSON.stringify(result).includes("sk_secret")); }
  }
  const badBrand = parseCatalogConfig(ENV, "Not A Brand");
  assert.deepEqual(badBrand.ok ? [] : badBrand.keys, ["BRAND"]);
});

test("closed gate answers 503 CATALOG_DISABLED before reading config, policy or Medusa", async () => {
  const { calls, fetcher } = medusa({ products: [PRODUCT] });
  let policyReads = 0;
  const response = await catalogProductResponse(request(), "black-oversized-tee", {
    gateOpen: false, config: config(), pricePolicy: { async read() { policyReads += 1; return POLICY; } }, fetcher,
  });
  assert.equal(response.status, 503);
  assert.equal(await errorCode(response), "CATALOG_DISABLED");
  assert.equal(response.headers.get("cache-control"), "no-store, max-age=0");
  assert.equal(calls.length, 0);
  assert.equal(policyReads, 0);
});

test("unconfigured keys answer 503 CATALOG_NOT_CONFIGURED; no price policy answers 503 PRICE_POLICY_NOT_CONFIGURED without calling Medusa", async () => {
  const { calls, fetcher } = medusa({ products: [PRODUCT] });
  assert.equal(await errorCode(await catalogProductResponse(request(), "black-oversized-tee", { gateOpen: true, config: config({}), pricePolicy: policyPort(), fetcher })), "CATALOG_NOT_CONFIGURED");
  for (const port of [unconfiguredPricePolicyPort, policyPort(null)]) {
    const response = await catalogProductResponse(request(), "black-oversized-tee", { gateOpen: true, config: config(), pricePolicy: port, fetcher });
    assert.equal(response.status, 503);
    assert.equal(await errorCode(response), "PRICE_POLICY_NOT_CONFIGURED");
  }
  assert.equal(calls.length, 0);
});

test("reads only the channel-scoped /store/products route with the brand's publishable key", async () => {
  const { calls, fetcher } = medusa({ products: [PRODUCT] });
  const response = await catalogProductResponse(request(), "black-oversized-tee", { gateOpen: true, config: config(), pricePolicy: policyPort(), fetcher });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call!.url.origin + call!.url.pathname, "http://127.0.0.1:19002/store/products");
  assert.equal(call!.url.searchParams.get("handle"), "black-oversized-tee");
  assert.equal(new Headers(call!.init.headers).get("x-publishable-api-key"), KEY);
  assert.equal(call!.init.redirect, "error");
  assert.equal(call!.init.method, "GET");
  // The leaking expanded routes (ADR-0030 fact 15) are never used by the catalogue source.
  const source = readFileSync(new URL("../src/commerce-catalog.ts", import.meta.url), "utf8");
  for (const route of ["/store/collections", "/store/product-categories", "/store/product-tags", "/store/product-types"]) assert.ok(!source.includes(route), route);
});

test("the projection keeps size-chart order (variant rank), carries availability as yes or no, never a stock count, and prices only from the policy", async () => {
  const { fetcher } = medusa({ products: [{ ...PRODUCT, variants: PRODUCT.variants.map(v => ({ ...v, calculated_price: { calculated_amount: 999 } })) }] });
  const response = await catalogProductResponse(request(), "black-oversized-tee", { gateOpen: true, config: config(), pricePolicy: policyPort(), fetcher });
  const body = await response.json() as Record<string, unknown>;
  assert.deepEqual(body, {
    schemaVersion: "catalog-product.v1", storefrontId: "vynvori", handle: "black-oversized-tee", title: "SYNTHETIC Tee", currency: "usd",
    sizes: [
      { medusaVariantId: "variant_SYN_1", sizeLabel: "SYN-1", available: true },
      { medusaVariantId: "variant_SYN_2", sizeLabel: "SYN-2", available: false },
      { medusaVariantId: "variant_SYN_3", sizeLabel: "SYN-3", available: false },
    ],
    printOptions: POLICY.printOptions, pricePolicyVersion: "SYNTHETIC-policy-1",
  });
  const text = JSON.stringify(body);
  assert.ok(!/inventory|quantity|999|calculated|rank/.test(text), text);
  assert.equal(response.headers.get("cache-control"), "no-store, max-age=0", "unset cache seconds means no-store");
});

test("cache lifetime is the configured value only", async () => {
  const { fetcher } = medusa({ products: [PRODUCT] });
  const response = await catalogProductResponse(request(), "black-oversized-tee", { gateOpen: true, config: config({ ...ENV, M4_CATALOG_CACHE_SECONDS: "37" }), pricePolicy: policyPort(), fetcher });
  assert.equal(response.headers.get("cache-control"), "public, max-age=0, s-maxage=37");
});

test("a product the brand's channel does not sell is 404; Medusa failures and odd payloads are 503 and retryable", async () => {
  const run = async (body: unknown, status = 200) => catalogProductResponse(request(), "black-oversized-tee", { gateOpen: true, config: config(), pricePolicy: policyPort(), fetcher: medusa(body, status).fetcher });
  const notSold = await run({ products: [] });
  assert.equal(notSold.status, 404);
  assert.equal(await errorCode(notSold), "CATALOG_NOT_FOUND");
  const otherHandle = await run({ products: [{ ...PRODUCT, handle: "other" }] });
  assert.equal(otherHandle.status, 404);
  for (const [body, status] of [[{}, 500], [{ products: [PRODUCT] }, 401], [{ products: "x" }, 200], [{ products: [PRODUCT, PRODUCT] }, 200], [{ products: [{ ...PRODUCT, variants: [] }] }, 200]] as const) {
    const response = await run(body, status);
    assert.equal(response.status, 503, JSON.stringify(body));
    const payload = await response.json() as { error: { code: string; retryable: boolean } };
    assert.equal(payload.error.code, "CATALOG_UNAVAILABLE");
    assert.equal(payload.error.retryable, true);
  }
  const throwing = (async () => { throw new Error("network"); }) as unknown as typeof fetch;
  assert.equal((await catalogProductResponse(request(), "black-oversized-tee", { gateOpen: true, config: config(), pricePolicy: policyPort(), fetcher: throwing })).status, 503);
  const failingPolicy: CatalogPricePolicyPort = { async read() { throw new Error("policy store down"); } };
  assert.equal(await errorCode(await catalogProductResponse(request(), "black-oversized-tee", { gateOpen: true, config: config(), pricePolicy: failingPolicy, fetcher: medusa({ products: [PRODUCT] }).fetcher })), "CATALOG_UNAVAILABLE");
});

test("the catalogue module holds no price, size or stock literal and no default", () => {
  const source = readFileSync(new URL("../src/commerce-catalog.ts", import.meta.url), "utf8");
  for (const literal of [/\b29\b|\b39\b|\b49\b/, /\b2XL\b|\bXL\b|"M"|"L"/, /\b50\b/]) assert.doesNotMatch(source, literal);
});
