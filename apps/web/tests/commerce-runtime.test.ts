import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CommerceBridgeError } from "@vynvori/commerce/commerce-http";
import { AuthSessionError, CommerceStepError } from "@vynvori/commerce/identity";
import { type ActivationRow, defaultFlagDeps, type FlagDeps } from "@vynvori/shared/flags";
import { flagRegistry } from "../../../packages/shared/src/flags/registry";
import {
  commerceGateOpen, createCommerceRuntime, parsePricePolicy, parseQuoteConfig, parseQuoteKeyRing, parseQuoteProfiles, parseRates, sessionBridge,
} from "../src/server/commerce-runtime";

// M4 S7 (ADR-0030 D14): the website commerce routes. Every value here is SYNTHETIC; no real key, id, price or limit exists in the repository.
const row: ActivationRow = { flag: "commerce.sandbox", brand: "vynvori", deployment: "preview", decision: "cmsg_SyntheticFounderDecision0000000000000000001", evidence: ["synthetic"], note: "synthetic" };
const scoped: FlagDeps = {
  ...defaultFlagDeps,
  registry: { ...flagRegistry, "commerce.sandbox": { ...flagRegistry["commerce.sandbox"], brands: ["vynvori"], deployments: ["preview"], requires: { flags: [], config: [] } } },
  activations: [row],
};
const PREVIEW = { VERCEL: "1", VERCEL_ENV: "preview", BRAND: "vynvori" };
const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 37 + 11) % 256)).toString("base64url"); // SYNTHETIC, non-constant bytes
const SIG = new AbortController().signal;
const RING = JSON.stringify({ signingKeyId: "k1", keys: { k1: KEY } });
const routes = [
  "../src/app/api/v1/compositions/[id]/quote/route.ts",
  "../src/app/api/v1/commerce/carts/route.ts",
  "../src/app/api/v1/commerce/carts/[id]/route.ts",
  "../src/app/api/v1/commerce/carts/[id]/items/route.ts",
  "../src/app/api/v1/commerce/carts/[id]/checkout/route.ts",
  "../src/app/api/v1/commerce/carts/[id]/payment/route.ts",
  "../src/app/api/v1/commerce/carts/[id]/ctokens-balance/route.ts",
  "../src/app/api/v1/commerce/carts/[id]/order/route.ts",
  "../src/app/api/v1/commerce/carts/[id]/shipping-options/route.ts",
  "../src/app/api/v1/commerce/orders/[id]/route.ts",
];
const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("D14: closed by default, closed without the identity canary, closed in production, closed by FLAGS_KILL", () => {
  assert.equal(commerceGateOpen({}), false);
  assert.equal(commerceGateOpen(PREVIEW), false);
  assert.equal(commerceGateOpen(PREVIEW, scoped), false, "the flag alone is not enough: the staging identity canary must be on");
  assert.equal(commerceGateOpen({ ...PREVIEW, VERCEL_ENV: "production" }, scoped), false);
  assert.equal(commerceGateOpen({ ...PREVIEW, FLAGS_KILL: "commerce.sandbox" }, scoped), false);
  for (const opener of ["M4_COMMERCE_SANDBOX_ENABLED", "VYNVORI_COMMERCE_SANDBOX"]) assert.equal(commerceGateOpen({ ...PREVIEW, [opener]: "true" }), false, `${opener} opens nothing`);
});

test("a closed runtime answers 503 COMMERCE_DISABLED on every route before reading any session", async () => {
  const handlers = createCommerceRuntime({}, defaultFlagDeps);
  const ops = ["quote", "createCart", "readCart", "addItem", "preparePayment", "readCtokensBalance", "readCartOrder", "readShippingOptions", "checkout", "readOrder"] as const;
  for (const op of ops) {
    const method = op === "readCart" || op === "readOrder" || op === "readCtokensBalance" || op === "readCartOrder" || op === "readShippingOptions" ? "GET" : "POST";
    const response = await handlers[op](new Request("http://localhost/x", { method, headers: { cookie: "anything=1" }, ...(method === "POST" ? { body: "{}" } : {}) }), { id: "x" });
    assert.equal(response.status, 503, op);
    assert.equal(((await response.json()) as { error: { code: string } }).error.code, "COMMERCE_DISABLED", op);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
  }
});

test("quote key ring: same format as the Medusa verify ring, strict, >= 32-byte keys", () => {
  assert.equal(parseQuoteKeyRing({}), undefined);
  assert.equal(parseQuoteKeyRing({ M4_QUOTE_SIGNING_KEYS_JSON: "not json" }), undefined);
  assert.equal(parseQuoteKeyRing({ M4_QUOTE_SIGNING_KEYS_JSON: JSON.stringify({ signingKeyId: "k1", keys: { k1: Buffer.alloc(16, 1).toString("base64url") } }) }), undefined, "short key");
  assert.equal(parseQuoteKeyRing({ M4_QUOTE_SIGNING_KEYS_JSON: JSON.stringify({ signingKeyId: "k1", keys: { k1: Buffer.alloc(32, 7).toString("base64url") } }) }), undefined, "constant bytes");
  assert.equal(parseQuoteKeyRing({ M4_QUOTE_SIGNING_KEYS_JSON: JSON.stringify({ signingKeyId: "k2", keys: { k1: KEY } }) }), undefined, "signing key not in ring");
  assert.equal(parseQuoteKeyRing({ M4_QUOTE_SIGNING_KEYS_JSON: JSON.stringify({ signingKeyId: "k1", keys: { k1: KEY }, extra: 1 }) }), undefined, "extra key");
  assert.equal(parseQuoteKeyRing({ M4_QUOTE_SIGNING_KEYS_JSON: JSON.stringify({ signingKeyId: "k1", keys: { k1: `${KEY}=` } }) }), undefined, "non-canonical base64url");
  const ring = parseQuoteKeyRing({ M4_QUOTE_SIGNING_KEYS_JSON: RING });
  assert.equal(ring?.signingKeyId, "k1");
  assert.equal(ring?.keys.get("k1")?.byteLength, 32);
});

test("price policy: strict keys, lower-case currency, unique print options; no default", () => {
  const option = { printOptionId: "synthetic_front", zones: ["front"], priceMinor: 100 };
  const valid = { pricePolicyVersion: "synthetic.1", currency: "usd", printOptions: [option] };
  assert.equal(parsePricePolicy({}), undefined);
  assert.equal(parsePricePolicy({ M4_PRICE_POLICY_JSON: JSON.stringify({ ...valid, extra: true }) }), undefined);
  assert.equal(parsePricePolicy({ M4_PRICE_POLICY_JSON: JSON.stringify({ ...valid, currency: "USD" }) }), undefined);
  assert.equal(parsePricePolicy({ M4_PRICE_POLICY_JSON: JSON.stringify({ ...valid, printOptions: [] }) }), undefined);
  assert.equal(parsePricePolicy({ M4_PRICE_POLICY_JSON: JSON.stringify({ ...valid, printOptions: [option, option] }) }), undefined, "duplicate option");
  const parsed = parsePricePolicy({ M4_PRICE_POLICY_JSON: JSON.stringify(valid) });
  if (parsed) { assert.equal(parsed.pricePolicyVersion, "synthetic.1"); assert.ok(Object.isFrozen(parsed)); }
  else assert.fail("a valid synthetic policy should parse");
});

test("quote profiles: only sandbox_quote_only can be set; approved is a founder decision no env grants", () => {
  assert.equal(parseQuoteProfiles({}), undefined);
  assert.equal(parseQuoteProfiles({ M4_QUOTE_PROFILES_JSON: JSON.stringify({ "p@1": "approved" }) }), undefined);
  assert.equal(parseQuoteProfiles({ M4_QUOTE_PROFILES_JSON: JSON.stringify({ "no-version": "sandbox_quote_only" }) }), undefined);
  const profiles = parseQuoteProfiles({ M4_QUOTE_PROFILES_JSON: JSON.stringify({ "p@1": "sandbox_quote_only" }) });
  assert.equal(profiles?.statusFor("p", "1"), "sandbox_quote_only");
  assert.equal(profiles?.statusFor("p", "2"), null);
});

test("rates: both window and max must be set, whole numbers within structural ceilings; unset closes", () => {
  assert.deepEqual(parseRates({}), {});
  assert.deepEqual(parseRates({ M4_LIMIT_RATE_QUOTE_WINDOW_SECONDS: "60" }), {}, "half-set closes");
  assert.deepEqual(parseRates({ M4_LIMIT_RATE_QUOTE_WINDOW_SECONDS: "0", M4_LIMIT_RATE_QUOTE_MAX: "5" }), {});
  assert.deepEqual(parseRates({ M4_LIMIT_RATE_QUOTE_WINDOW_SECONDS: "86401", M4_LIMIT_RATE_QUOTE_MAX: "5" }), {});
  assert.deepEqual(parseRates({ M4_LIMIT_RATE_QUOTE_WINDOW_SECONDS: "1.5", M4_LIMIT_RATE_QUOTE_MAX: "5" }), {});
  assert.deepEqual(parseRates({ M4_LIMIT_RATE_CHECKOUT_WINDOW_SECONDS: "60", M4_LIMIT_RATE_CHECKOUT_MAX: "5" }), { CHECKOUT: { windowSeconds: 60, max: 5 } });
  assert.deepEqual(parseRates({ M4_LIMIT_RATE_READ_WINDOW_SECONDS: "60", M4_LIMIT_RATE_READ_MAX: "30" }), { READ: { windowSeconds: 60, max: 30 } }, "reads are rate-limited too");
});

test("quote config: null until every value is set and valid", () => {
  const full = { M4_MEDUSA_SALES_CHANNEL_ID: "sc_synthetic", M4_MEDUSA_REGION_ID: "reg_synthetic", M4_TAX_POLICY_VERSION: "synthetic.tax.1", M4_QUOTE_TTL_SECONDS: "600", M4_QUOTE_SIGNING_KEYS_JSON: RING };
  assert.equal(parseQuoteConfig({}, "vynvori", true), null);
  for (const key of Object.keys(full)) {
    const partial: Record<string, string> = { ...full };
    delete partial[key];
    assert.equal(parseQuoteConfig(partial, "vynvori", true), null, `missing ${key}`);
  }
  assert.equal(parseQuoteConfig({ ...full, M4_MEDUSA_REGION_ID: "reg/../x" }, "vynvori", true), null);
  assert.equal(parseQuoteConfig({ ...full, M4_QUOTE_TTL_SECONDS: "999999999" }, "vynvori", true), null, "beyond the S4 lifetime ceiling");
  const config = parseQuoteConfig(full, "vynvori", true);
  assert.equal(config?.medusaRegionId, "reg_synthetic");
  assert.equal(config?.sandboxDeployment, true);
});

type StepCall = { secret: string; userId: string; request: { step: string; publishableKey: string; cartId?: string; input?: Record<string, unknown> } };
function fakeSessions(overrides: Partial<{ step: (call: StepCall) => Promise<Record<string, unknown>>; customer: (secret: string, req: { action: string; resourceId?: string }) => Promise<unknown> }> = {}) {
  const calls: StepCall[] = [];
  const sessions = {
    async verify(secret: string) { if (secret !== "s1") throw new AuthSessionError("reauth_required"); return { userId: "00000000-0000-4000-8000-000000000001" }; },
    async commerceStep(secret: string, userId: string, request: StepCall["request"]) {
      const call = { secret, userId, request }; calls.push(call);
      const fallback = async () => (request.step === "payment-session" ? { tender: request.input?.tender } : request.step === "ctokens-balance"
        ? { ctokens: { totalCtokens: 100, balanceCtokens: 150, afterCtokens: 50, sufficient: true, withinCaps: true } }
        : request.step === "order" ? { cartId: "cart_1", cartOrder: { orderId: null } }
        : request.step === "summary" ? { cartId: "cart_1", summary: { currencyCode: "usd", itemTotalMinor: 2644, shippingTotalMinor: 2500, taxTotalMinor: 0, totalMinor: 5144, lines: [{ lineId: "cali_1", quoteId: null }] } }
        : request.step === "shipping-options" ? { shipping: { currencyCode: "usd", options: [{ id: "so_1", name: "SYNTHETIC flat", amountMinor: 2500, insufficientInventory: false }] } } : { cartId: "cart_1", lineId: "cali_1", orderId: "order_1" });
      return (overrides.step ?? fallback)(call);
    },
    async customer(secret: string, req: { action: string; resourceId?: string }) {
      if (overrides.customer) return overrides.customer(secret, req);
      if (req.action === "read_cart") return { kind: "cart", cart: { id: req.resourceId } };
      return { kind: "orders", orders: [{ id: "order_1", status: "pending", createdAt: "2026-12-06T00:00:00.000Z", total: 999 }], hasMore: false };
    },
  };
  return { calls, sessions: sessions as unknown as Parameters<typeof sessionBridge>[0] };
}

test("sessionBridge: steps carry the deploy brand's publishable key and the session's own user, never a body value", async () => {
  const { calls, sessions } = fakeSessions();
  const bridge = sessionBridge(sessions, "pk_synthetic");
  assert.deepEqual(await bridge.createCart("s1", { storefrontId: "vynvori", regionId: "reg_1" }, SIG), { cartId: "cart_1" });
  const address = { shippingOptionId: "so_1", firstName: "Syn", lastName: "Thetic", address1: "1 Synthetic St", city: "Synthetic", postalCode: "0000", countryCode: "au" };
  await bridge.setShipping("s1", "cart_1", { ...address, ...({ province: undefined } as object) }, SIG);
  assert.deepEqual(await bridge.createPaymentSession("s1", "cart_1", "sandbox", SIG), { tender: "sandbox" });
  assert.deepEqual(await bridge.readCtokensBalance("s1", "cart_1", SIG), { totalCtokens: 100, balanceCtokens: 150, afterCtokens: 50, sufficient: true, withinCaps: true });
  assert.deepEqual(await bridge.readCartSummary("s1", "cart_1", SIG), { currencyCode: "usd", itemTotalMinor: 2644, shippingTotalMinor: 2500, taxTotalMinor: 0, totalMinor: 5144, lines: [{ lineId: "cali_1", quoteId: null }] });
  assert.deepEqual(await bridge.listShippingOptions("s1", "cart_1", SIG), { currencyCode: "usd", options: [{ id: "so_1", name: "SYNTHETIC flat", amountMinor: 2500, insufficientInventory: false }] });
  assert.deepEqual(await bridge.complete("s1", "cart_1", { ownerUserId: "00000000-0000-4000-8000-000000000001", quotes: "[]", expectedTotalMinor: "5144", currencyCode: "usd" }, SIG), { orderId: "order_1" });
  assert.deepEqual(await bridge.readCartOrder("s1", "cart_1", SIG), { orderId: null });
  assert.ok(calls.every(call => call.request.publishableKey === "pk_synthetic" && call.userId === "00000000-0000-4000-8000-000000000001"));
  assert.deepEqual(calls[1]?.request.input, address, "undefined optional fields are dropped");
  assert.deepEqual(calls[2]?.request.input, { tender: "sandbox" }, "only the tender goes to Medusa");
  assert.deepEqual(calls.map(call => call.request.step), ["create-cart", "shipping", "payment-session", "ctokens-balance", "summary", "shipping-options", "complete", "order"]);
  assert.deepEqual(calls[4]?.request.input, {}, "the summary read sends no input of its own");
  assert.deepEqual(calls[5]?.request.input, {}, "the options read sends no input of its own");
  assert.deepEqual(calls[6]?.request.input, { ownerUserId: "00000000-0000-4000-8000-000000000001", quotes: "[]", expectedTotalMinor: "5144", currencyCode: "usd" }, "the confirmed total reaches Medusa as given");
  assert.deepEqual(calls[7]?.request.input, {}, "the order read sends no input of its own");
});

test("sessionBridge: failures map to the fixed bridge codes and nothing else leaves", async () => {
  const codeOf = async (promise: Promise<unknown>) => { try { await promise; assert.fail("should throw"); } catch (error) { assert.ok(error instanceof CommerceBridgeError); return error.code; } };
  const bridge = (step: () => Promise<Record<string, string>>) => sessionBridge(fakeSessions({ step }).sessions, "pk_synthetic");
  assert.equal(await codeOf(sessionBridge(fakeSessions().sessions, "pk_synthetic").createCart("bad", { storefrontId: "vynvori", regionId: "reg_1" }, SIG)), "REAUTH_REQUIRED");
  assert.equal(await codeOf(bridge(async () => { throw new CommerceStepError("QUOTE_REJECTED"); }).createCart("s1", { storefrontId: "vynvori", regionId: "r" }, SIG)), "QUOTE_REJECTED");
  assert.equal(await codeOf(bridge(async () => { throw new AuthSessionError("not_found"); }).createCart("s1", { storefrontId: "vynvori", regionId: "r" }, SIG)), "NOT_FOUND");
  assert.equal(await codeOf(bridge(async () => { throw new AuthSessionError("commerce_setup_required"); }).createCart("s1", { storefrontId: "vynvori", regionId: "r" }, SIG)), "COMMERCE_SETUP_REQUIRED");
  assert.equal(await codeOf(bridge(async () => { throw new Error("postgres://user:secret@host leaked"); }).createCart("s1", { storefrontId: "vynvori", regionId: "r" }, SIG)), "UNAVAILABLE");
  assert.equal(await codeOf(bridge(async () => ({ cartId: "../admin" })).createCart("s1", { storefrontId: "vynvori", regionId: "r" }, SIG)), "UNAVAILABLE", "an id Medusa returns is validated");
});

test("sessionBridge: readOrder sees only the caller's owned list (API-R2-08); readCart needs an owned cart", async () => {
  const bridge = sessionBridge(fakeSessions().sessions, "pk_synthetic");
  assert.deepEqual(await bridge.readOrder("s1", "order_1", SIG), { orderId: "order_1", status: "pending", createdAt: "2026-12-06T00:00:00.000Z" });
  assert.equal(await bridge.readOrder("s1", "order_other", SIG), null, "another customer's order is not in the owned list");
  assert.deepEqual(await bridge.readCart("s1", "cart_1", SIG), { cartId: "cart_1" });
  const notOwned = sessionBridge(fakeSessions({ customer: async () => { throw new AuthSessionError("not_found"); } }).sessions, "pk_synthetic");
  await assert.rejects(notOwned.readCart("s1", "cart_other", SIG), (error: unknown) => error instanceof CommerceBridgeError && error.code === "NOT_FOUND");
});

test("route files are thin server-only forwards: no env, no client code, no admin credential", () => {
  for (const path of routes) {
    const text = source(path);
    assert.match(text, /import \{ invokeCommerceRoute \} from "@\/server\/commerce-runtime";/, path);
    assert.match(text, /export const runtime = "nodejs";/, path);
    assert.match(text, /export const dynamic = "force-dynamic";/, path);
    assert.doesNotMatch(text, /process\.env|NEXT_PUBLIC|"use client"|medusa-admin|ADMIN|secret/i, path);
  }
  for (const path of ["../src/server/commerce-runtime.ts", "../../../packages/commerce/src/commerce-http.ts"]) {
    const text = source(path);
    assert.doesNotMatch(text, /MEDUSA_ADMIN|ADMIN_API_KEY|sk_[A-Za-z0-9]|\/admin\/|NEXT_PUBLIC/, `${path}: no Medusa admin credential or admin route`);
  }
  assert.match(source("../src/server/commerce-runtime.ts"), /^import "server-only";/, "the runtime can never be bundled for the browser");
});
