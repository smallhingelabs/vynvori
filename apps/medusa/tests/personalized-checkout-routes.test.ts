import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import { personalizationConfig, PersonalizationConfigError } from "../src/commerce/personalization-config";
import { bridgeRequestProof, isBridgePath } from "../src/auth/medusa-proof";
import { foundationBoundary } from "../src/api/middlewares";
import { PERSONALIZATION_SETTINGS_KEY } from "../src/workflows/vynvori/personalization-settings";
import { stepError, CommerceStepError } from "../src/api/store/vynvori/commerce-route";
import { CreateCartSchema } from "../src/api/store/vynvori/carts/route";
import { AddPersonalizedLineSchema, parseQuote } from "../src/api/store/vynvori/carts/[id]/personalized-lines/route";
import { ShippingSchema } from "../src/api/store/vynvori/carts/[id]/shipping/route";
import { assertTenderAllowed, PaymentSessionSchema } from "../src/api/store/vynvori/carts/[id]/payment-session/route";
import { CompleteSchema, parseQuotes } from "../src/api/store/vynvori/carts/[id]/complete/route";
import { MAX_SHIPPING_OPTIONS, POST as shippingOptionsPost, ShippingOptionsSchema, shippingOptionViews } from "../src/api/store/vynvori/carts/[id]/shipping-options/route";
import { CartSummarySchema, cartSummaryView, MAX_SUMMARY_LINES, SUMMARY_FIELDS } from "../src/api/store/vynvori/carts/[id]/summary/route";
import { CartOrderSchema, orderForCart } from "../src/api/store/vynvori/carts/[id]/order/route";

// SYNTHETIC values only (M4 S6).
const key = () => randomBytes(32).toString("base64url");
const env = (over: Record<string, string | undefined> = {}) => ({
  M4_MEDUSA_COMMERCE_SANDBOX: "true", M4_QUOTE_VERIFY_KEYS_JSON: JSON.stringify({ signingKeyId: "k-a", keys: { "k-a": key() } }),
  M4_MEDUSA_SALES_CHANNEL_IDS_JSON: JSON.stringify({ vynvori: "sc_SYNA", memeskins: "sc_SYNB" }), M4_CART_LOCK_TIMEOUT_SECONDS: "5", M4_CART_LOCK_TTL_SECONDS: "30", ...over,
});

test("config: closed without the marker; exact and complete with it; never defaulted", () => {
  assert.equal(personalizationConfig({}), null);
  assert.equal(personalizationConfig({ M4_MEDUSA_COMMERCE_SANDBOX: "" }), null);
  const config = personalizationConfig(env())!;
  assert.equal(config.sandbox, true);
  assert.deepEqual([...config.channelForStorefront], [["vynvori", "sc_SYNA"], ["memeskins", "sc_SYNB"]]);
  assert.deepEqual([config.lockTimeoutSeconds, config.lockTtlSeconds, config.keyRing.signingKeyId, config.keyRing.keys.get("k-a")?.length], [5, 30, "k-a", 32]);
  const bad: [string, Record<string, string | undefined>][] = [
    ["M4_MEDUSA_COMMERCE_SANDBOX", { M4_MEDUSA_COMMERCE_SANDBOX: "1" }], ["M4_MEDUSA_COMMERCE_SANDBOX", { M4_MEDUSA_COMMERCE_SANDBOX: "TRUE" }],
    ["M4_QUOTE_VERIFY_KEYS_JSON", { M4_QUOTE_VERIFY_KEYS_JSON: undefined }], ["M4_QUOTE_VERIFY_KEYS_JSON", { M4_QUOTE_VERIFY_KEYS_JSON: "{" }],
    ["M4_QUOTE_VERIFY_KEYS_JSON", { M4_QUOTE_VERIFY_KEYS_JSON: JSON.stringify({ signingKeyId: "k-b", keys: { "k-a": key() } }) }],
    ["M4_QUOTE_VERIFY_KEYS_JSON", { M4_QUOTE_VERIFY_KEYS_JSON: JSON.stringify({ signingKeyId: "k-a", keys: { "k-a": randomBytes(16).toString("base64url") } }) }],
    ["M4_QUOTE_VERIFY_KEYS_JSON", { M4_QUOTE_VERIFY_KEYS_JSON: JSON.stringify({ signingKeyId: "k-a", keys: { "k-a": key(), "k-b": key(), "k-c": key() } }) }],
    ["M4_QUOTE_VERIFY_KEYS_JSON", { M4_QUOTE_VERIFY_KEYS_JSON: JSON.stringify({ signingKeyId: "k-a", keys: { "k-a": key() }, extra: 1 }) }],
    ["M4_MEDUSA_SALES_CHANNEL_IDS_JSON", { M4_MEDUSA_SALES_CHANNEL_IDS_JSON: "{}" }],
    ["M4_MEDUSA_SALES_CHANNEL_IDS_JSON", { M4_MEDUSA_SALES_CHANNEL_IDS_JSON: JSON.stringify({ vynvori: "sc_X", memeskins: "sc_X" }) }],
    ["M4_MEDUSA_SALES_CHANNEL_IDS_JSON", { M4_MEDUSA_SALES_CHANNEL_IDS_JSON: JSON.stringify({ Vynvori: "sc_X" }) }],
    ["M4_MEDUSA_SALES_CHANNEL_IDS_JSON", { M4_MEDUSA_SALES_CHANNEL_IDS_JSON: JSON.stringify({ vynvori: "channel" }) }],
    ["M4_CART_LOCK_TIMEOUT_SECONDS", { M4_CART_LOCK_TIMEOUT_SECONDS: undefined }], ["M4_CART_LOCK_TIMEOUT_SECONDS", { M4_CART_LOCK_TIMEOUT_SECONDS: "0" }],
    ["M4_CART_LOCK_TIMEOUT_SECONDS", { M4_CART_LOCK_TIMEOUT_SECONDS: "1.5" }], ["M4_CART_LOCK_TIMEOUT_SECONDS", { M4_CART_LOCK_TIMEOUT_SECONDS: "121" }],
    ["M4_CART_LOCK_TTL_SECONDS", { M4_CART_LOCK_TTL_SECONDS: "5" }], ["M4_CART_LOCK_TTL_SECONDS", { M4_CART_LOCK_TTL_SECONDS: "601" }],
  ];
  for (const [name, over] of bad) assert.throws(() => personalizationConfig(env(over)), (error: unknown) => error instanceof PersonalizationConfigError && error.key === name && !/[A-Za-z0-9_-]{40,}/.test(error.message), name);
});

test("proof: the S6 steps are signable; anything else is not; both proof copies stay identical", () => {
  for (const path of ["/store/vynvori/carts", "/store/vynvori/carts/cart_01ABC/personalized-lines", "/store/vynvori/carts/cart_1/shipping",
    "/store/vynvori/carts/cart_1/payment-session", "/store/vynvori/carts/cart_1/ctokens-balance", "/store/vynvori/carts/cart_1/shipping-options", "/store/vynvori/carts/cart_1/complete", "/store/vynvori/carts/cart_1/order", "/store/vynvori/carts/cart_1/summary", "/auth/customer/tcm/owned"]) assert.equal(isBridgePath(path), true, path);
  for (const path of ["/store/carts", "/store/vynvori/carts/cart_1", "/store/vynvori/carts/cart_1/complete/x", "/store/vynvori/carts/a.b/complete",
    "/store/vynvori/carts//complete", "/store/vynvori/carts/cart_1/line-items", "/store/vynvori/carts?x=1",
    "/store/vynvori/carts/cart_1/orders", "/store/vynvori/carts/cart_1/order/x", "/store/orders",
    "/store/vynvori/carts/cart_1/shipping-options/x", "/store/vynvori/carts/cart_1/shipping-option", "/store/shipping-options",
    "/store/vynvori/carts/cart_1/summary/x", "/store/vynvori/carts/cart_1/summaries"]) assert.equal(isBridgePath(path), false, path);
  const proof = bridgeRequestProof({ origin: "https://synthetic.invalid", projectId: "p", keyId: "k", keys: { k: randomBytes(32) } });
  const body = { authIdentityId: "a", customerId: "c", quote: "{}" }, path = "/store/vynvori/carts/cart_1/personalized-lines";
  const signed = proof.sign(path, body, "tok");
  assert.equal(proof.verify(signed, path, body, "tok"), true);
  assert.equal(proof.verify(signed, "/store/vynvori/carts/cart_2/personalized-lines", body, "tok"), false, "a proof is bound to its cart");
  assert.equal(proof.verify(signed, path, { ...body, quote: "{ }" }, "tok"), false, "a proof is bound to every body field");
  assert.throws(() => proof.sign("/store/carts", body, "tok"));
  const root = join(import.meta.dirname, "../../..");
  assert.equal(readFileSync(join(root, "apps/medusa/src/auth/medusa-proof.ts"), "utf8"), readFileSync(join(root, "packages/commerce/src/medusa-proof-core.ts"), "utf8"));
});

const call = (req: Record<string, unknown>) => {
  let status = 0, passed = false;
  const res = { status(code: number) { status = code; return { json() {} }; } } as unknown as MedusaResponse;
  foundationBoundary(req as unknown as MedusaRequest, res, () => { passed = true; });
  return { status, passed };
};
const scope = (registered: string[]) => ({ hasRegistration: (name: string) => registered.includes(name) });

test("boundary: S6 steps pass only with the bridge enrolled AND settings registered; stock Store writes stay 403", () => {
  const both = scope(["vynvoriTcmBridge", PERSONALIZATION_SETTINGS_KEY]);
  for (const url of ["/store/vynvori/carts", "/store/vynvori/carts/cart_1/personalized-lines", "/store/vynvori/carts/cart_1/complete"])
    assert.equal(call({ originalUrl: url, method: "POST", scope: both }).passed, true, url);
  for (const [url, sc, method] of [
    ["/store/vynvori/carts", scope(["vynvoriTcmBridge"]), "POST"], ["/store/vynvori/carts", scope([PERSONALIZATION_SETTINGS_KEY]), "POST"],
    ["/store/vynvori/carts/cart_1/personalized-lines", scope([]), "POST"], ["/store/vynvori/carts/cart_1", both, "POST"],
    ["/store/vynvori/carts/cart_1/complete", both, "DELETE"], ["/store/vynvori/carts/cart_1/line-items", both, "POST"],
    ["/store/carts", both, "POST"], ["/store/carts/cart_1/line-items", both, "POST"], ["/store/carts/cart_1/complete", both, "POST"],
    ["/store/payment-collections", both, "POST"], ["/store/m4-probe", both, "POST"],
  ] as const) assert.equal(call({ originalUrl: url, method, scope: sc }).status, 403, `${method} ${url}`);
});

test("boundary: only origin-form request targets are accepted (security review HIGH-1)", () => {
  const both = scope(["vynvoriTcmBridge", PERSONALIZATION_SETTINGS_KEY]);
  for (const url of ["http://x/store/carts/c/complete", "https://x/auth/customer/tcm/owned", "//x/store/carts", "store/carts", "/store\\carts", "*"])
    assert.deepEqual(call({ originalUrl: url, method: "POST", scope: both }), { status: 400, passed: false }, url);
  assert.equal(call({ originalUrl: "/store/products", method: "GET", scope: both }).passed, true);
});

test("route bodies are strict flat strings; parsers refuse non-objects", () => {
  const actor = { authIdentityId: "authid_1", customerId: "cus_1" };
  assert.ok(CreateCartSchema.safeParse({ ...actor, storefrontId: "vynvori", regionId: "reg_1" }).success);
  for (const bad of [{ ...actor, storefrontId: "vynvori", regionId: "reg_1", salesChannelId: "sc_1" }, { ...actor, storefrontId: "Vynvori", regionId: "reg_1" }, { ...actor, storefrontId: "vynvori" }])
    assert.equal(CreateCartSchema.safeParse(bad).success, false);
  const owner = "22222222-2222-4222-8222-222222222222";
  assert.ok(AddPersonalizedLineSchema.safeParse({ ...actor, ownerUserId: owner, quote: "{}" }).success);
  for (const bad of [{ ...actor, ownerUserId: owner, quote: {} }, { ...actor, ownerUserId: owner, quote: "{}", unit_price: "1" }, { ...actor, ownerUserId: owner, quote: "{}", metadata: "x" }])
    assert.equal(AddPersonalizedLineSchema.safeParse(bad).success, false, "no price, metadata or object reaches the line");
  const address = { ...actor, shippingOptionId: "so_1", firstName: "Syn", lastName: "Thetic", address1: "1 Way", city: "Town", postalCode: "0000", countryCode: "nz" };
  assert.ok(ShippingSchema.safeParse(address).success);
  for (const bad of [{ ...address, countryCode: "NZ" }, { ...address, city: "a\nb" }, { ...address, city: " x" }, { ...address, metadata: "x" }, { ...address, amount: "0" }])
    assert.equal(ShippingSchema.safeParse(bad).success, false);
  for (const tender of ["card", "ctokens", "sandbox"]) assert.ok(PaymentSessionSchema.safeParse({ ...actor, tender }).success, tender);
  assert.throws(() => assertTenderAllowed("sandbox", false), (error: unknown) => error instanceof CommerceStepError && error.code === "TENDER_UNAVAILABLE", "no system provider off the sandbox");
  assertTenderAllowed("sandbox", true);
  for (const tender of ["card", "ctokens"]) { assertTenderAllowed(tender, false); assertTenderAllowed(tender, true); }
  for (const bad of [{ ...actor, tender: "card", data: "{}" }, { ...actor, tender: "stripe" }, { ...actor, providerId: "pp_system_default" }, { ...actor, tender: "card", providerId: "pp_vynvori-stripe_card" }])
    assert.equal(PaymentSessionSchema.safeParse(bad).success, false, "no browser payment data");
  const complete = { ...actor, ownerUserId: owner, quotes: "[{}]", expectedTotalMinor: "5144", currencyCode: "usd" };
  assert.ok(CompleteSchema.safeParse(complete).success);
  for (const bad of [{ ...actor, ownerUserId: owner, quotes: "[{}]" }, { ...complete, expectedTotalMinor: "05" }, { ...complete, expectedTotalMinor: "-1" }, { ...complete, expectedTotalMinor: "1.5" },
    { ...complete, expectedTotalMinor: 5144 }, { ...complete, currencyCode: "USD" }, { ...complete, expectedTotalMinor: "1".repeat(16) }])
    assert.equal(CompleteSchema.safeParse(bad).success, false, JSON.stringify(bad));
  assert.throws(() => parseQuote("[]"), (error: unknown) => error instanceof CommerceStepError && error.code === "QUOTE_REJECTED");
  assert.throws(() => parseQuote("not json"), (error: unknown) => error instanceof CommerceStepError && error.code === "QUOTE_REJECTED");
  for (const raw of ["{}", "[]", "[1]", "[[]]", JSON.stringify(Array.from({ length: 51 }, () => ({})))])
    assert.throws(() => parseQuotes(raw), (error: unknown) => error instanceof CommerceStepError && error.code === "CART_NOT_COMPLETABLE", raw);
  assert.equal(parseQuotes("[{}]").length, 1);
});

test("errors map to fixed codes and never echo internal detail", () => {
  assert.deepEqual(stepError(new Error("Quote rejected")), { status: 422, code: "QUOTE_REJECTED" });
  assert.deepEqual(stepError(new Error("Personalized line conflict")), { status: 409, code: "LINE_CONFLICT" });
  assert.deepEqual(stepError(new Error("Cart cannot be completed")), { status: 422, code: "CART_NOT_COMPLETABLE" });
  assert.deepEqual(stepError(new Error("Personalized checkout is not available")), { status: 503, code: "COMMERCE_UNAVAILABLE" });
  assert.deepEqual(stepError(Object.assign(new Error("Shipping option so_1 is not valid for cart_1"), { type: "invalid_data" })), { status: 422, code: "COMMERCE_STEP_REFUSED" });
  assert.deepEqual(stepError(new Error("connection refused 10.0.0.1")), { status: 503, code: "COMMERCE_UNAVAILABLE" });
});

test("M4 S11c: a changed total maps to TOTAL_CHANGED; the order of a cart is its own customer's only, else null", async () => {
  assert.deepEqual(stepError(new Error("Cart total changed")), { status: 409, code: "TOTAL_CHANGED" });
  assert.equal(CartOrderSchema.safeParse({ authIdentityId: "authid_SYN", customerId: "cus_SYN" }).success, true);
  assert.equal(CartOrderSchema.safeParse({ authIdentityId: "authid_SYN", customerId: "cus_SYN", orderId: "order_1" }).success, false);
  const query = (links: unknown[], order?: unknown) => ({
    async graph({ entity }: { entity: string }) { return { data: entity === "order_cart" ? links : order === undefined ? [] : [order] }; },
  });
  assert.equal(await orderForCart(query([]), "cart_1", "cus_A"), null, "not completed yet");
  assert.equal(await orderForCart(query([{ cart_id: "cart_1", order_id: "order_SYN1" }], { id: "order_SYN1", customer_id: "cus_A" }), "cart_1", "cus_A"), "order_SYN1");
  assert.equal(await orderForCart(query([{ cart_id: "cart_1", order_id: "order_SYN1" }], { id: "order_SYN1", customer_id: "cus_B" }), "cart_1", "cus_A"), null, "another customer's order is never named");
  assert.equal(await orderForCart(query([{ cart_id: "cart_OTHER", order_id: "order_SYN1" }]), "cart_1", "cus_A"), null, "a link for another cart is ignored");
  for (const [links, order] of [
    [[{ cart_id: "cart_1", order_id: "order_SYN1" }, { cart_id: "cart_1", order_id: "order_SYN2" }], undefined],
    [[{ cart_id: "cart_1", order_id: "not-an-order" }], undefined],
    [[{ cart_id: "cart_1", order_id: "order_SYN1" }], undefined],
    [[{ cart_id: "cart_1", order_id: "order_SYN1" }], { id: "order_SYN9", customer_id: "cus_A" }],
  ] as const) await assert.rejects(orderForCart(query([...links], order), "cart_1", "cus_A"), undefined, "an unreadable link or order is unavailable, never 'no order'");
});

test("M4 S11b: delivery options are read for the actor only and leave Medusa as id, name, flat minor amount and stock flag", () => {
  const actor = { authIdentityId: "authid_SYN", customerId: "cus_SYN" };
  assert.equal(ShippingOptionsSchema.safeParse(actor).success, true);
  for (const body of [{ ...actor, cartId: "cart_1" }, { ...actor, shippingOptionId: "so_1" }, { authIdentityId: "authid_SYN" }, { ...actor, customerId: 1 }])
    assert.equal(ShippingOptionsSchema.safeParse(body).success, false, JSON.stringify(body));
  const medusa = [
    { id: "so_SYNB", name: "SYNTHETIC flat B", price_type: "flat", amount: 25, insufficient_inventory: false, provider_id: "manual_manual", data: { secret: "x" }, service_zone: { id: "serzo_1" }, prices: [{ amount: 25 }] },
    { id: "so_SYNA", name: " SYNTHETIC flat A ", price_type: "flat", amount: "12.5", insufficient_inventory: true },
    { id: "so_SYNC", name: "SYNTHETIC calculated", price_type: "calculated", amount: 9 },
    { id: "so_SYND", name: "no price", price_type: "flat" },
    { id: "so_SYNE", name: "bad price", price_type: "flat", amount: Number.NaN },
    { id: "so_SYNF", name: "negative", price_type: "flat", amount: -1 },
    { id: "so_SYNG", name: "too precise", price_type: "flat", amount: 1.234 },
    { id: "bad id", name: "bad id", price_type: "flat", amount: 1 },
    { id: "so_SYNH", name: "ctl\u0007", price_type: "flat", amount: 1 },
    { id: "so_SYNB", name: "duplicate", price_type: "flat", amount: 1 },
    { id: "so_SYNJ", name: "tax inclusive", price_type: "flat", amount: 3, is_tax_inclusive: true },
    { id: "so_SYNK", name: "bidi \u202espoof", price_type: "flat", amount: 3 },
    { id: "so_SYNL", name: "zero\u200bwidth", price_type: "flat", amount: 3 },
    { id: "so_SYNM", name: "c1\u0085ctl", price_type: "flat", amount: 3 },
    null, "so_SYNI",
  ];
  const views = shippingOptionViews(medusa, "usd");
  assert.deepEqual(JSON.parse(JSON.stringify(views)), [
    { id: "so_SYNA", name: "SYNTHETIC flat A", amountMinor: 1250, insufficientInventory: true },
    { id: "so_SYNB", name: "SYNTHETIC flat B", amountMinor: 2500, insufficientInventory: false },
  ], "only flat, well-formed options; sorted by amount; provider data, zones and prices never leave");
  assert.deepEqual(shippingOptionViews([], "usd"), [], "no option is an empty list, not an invented one");
  assert.deepEqual(shippingOptionViews([{ id: "so_X", name: "x", price_type: "flat", amount: 25 }], "xyz"), [], "an unsupported currency prices nothing");
  const calculated = Array.from({ length: 150 }, (_, i) => ({ id: `so_C${i}`, name: "calc", price_type: "calculated", amount: 1 }));
  assert.equal(shippingOptionViews([...calculated, { id: "so_FLAT", name: "flat", price_type: "flat", amount: 1 }], "usd").length, 1, "dropped options do not count toward the bound (review LOW-3)");
  for (const bad of [null, {}, "x", Array.from({ length: MAX_SHIPPING_OPTIONS + 1 }, (_, i) => ({ id: `so_${i}`, name: "n", price_type: "flat", amount: 1 })),
    Array.from({ length: 201 }, (_, i) => ({ id: `so_R${i}`, name: "n", price_type: "calculated", amount: 1 }))])
    assert.throws(() => shippingOptionViews(bad, "usd"), (error: unknown) => error instanceof CommerceStepError && error.status === 503);
  const route = readFileSync(join(import.meta.dirname, "../src/api/store/vynvori/carts/[id]/shipping-options/route.ts"), "utf8");
  assert.match(route, /commerceStep\(req, res, \{ schema: ShippingOptionsSchema, step: "shipping-options" \}/, "the owner, channel and proof checks of every S6 step run first");
  assert.doesNotMatch(route, /setShippingOptionsContext|setPricingContext|\.hooks\./, "no workflow hook is registered (one handler per hook, fact)");
});

test("M4 S11b: the real route refuses through commerceStep before Medusa is asked: foreign owner, other channel, completed cart, extra body field (review MEDIUM-1)", async () => {
  const settings = personalizationConfig(env())!;
  const actor = { authIdentityId: "authid_SYN", customerId: "cus_SYNA", issuer: "https://issuer.synthetic.invalid", subject: "sub-SYN" };
  const cart = (over: Record<string, unknown> = {}) => ({ id: "cart_SYN1", customer_id: "cus_SYNA", sales_channel_id: "sc_SYNA", region_id: "reg_SYN", currency_code: "usd", completed_at: null, items: [], ...over });
  let workflowReached = 0;
  const run = async (input: { cart?: Record<string, unknown>; body?: Record<string, unknown>; url?: string; channels?: string[] }) => {
    const scope = {
      resolve(name: string) {
        if (name === PERSONALIZATION_SETTINGS_KEY) return settings;
        if (name === "vynvoriTcmBridge") return { async commerceActor() { return actor; } };
        if (name === "query") return { async graph() { return { data: [input.cart ?? cart()] }; } };
        workflowReached++; throw new Error("unexpected container read: " + name);
      },
      hasRegistration: () => true,
    };
    const req = {
      originalUrl: input.url ?? "/store/vynvori/carts/cart_SYN1/shipping-options", params: { id: "cart_SYN1" }, body: input.body ?? { authIdentityId: "authid_SYN", customerId: "cus_SYNA" },
      is: (type: string) => type === "application/json", get: () => undefined, scope,
      publishable_key_context: { sales_channel_ids: input.channels ?? ["sc_SYNA"] },
    };
    let status = 0, payload: unknown;
    const res = { setHeader() {}, status(code: number) { status = code; return { json(value: unknown) { payload = value; } }; } };
    await shippingOptionsPost(req as unknown as MedusaRequest, res as unknown as MedusaResponse);
    return { status, code: (payload as { error?: { code?: string } }).error?.code };
  };
  assert.deepEqual(await run({ cart: cart({ customer_id: "cus_SYNB" }) }), { status: 404, code: "NOT_FOUND" }, "another customer's cart");
  assert.deepEqual(await run({ cart: cart({ sales_channel_id: "sc_SYNB" }) }), { status: 404, code: "NOT_FOUND" }, "a cart in another brand's channel");
  assert.deepEqual(await run({ channels: ["sc_SYNB"] }), { status: 404, code: "NOT_FOUND" }, "a publishable key for another channel");
  assert.deepEqual(await run({ cart: cart({ completed_at: "2026-12-06T00:00:00.000Z" }) }), { status: 409, code: "CART_NOT_OPEN" }, "a completed cart");
  assert.deepEqual(await run({ body: { authIdentityId: "authid_SYN", customerId: "cus_SYNA", cartId: "cart_OTHER" } }), { status: 400, code: "INVALID_REQUEST" }, "no field beyond the actor");
  assert.deepEqual(await run({ url: "/store/vynvori/carts/cart_SYN1/shipping-options?x=1" }), { status: 404, code: "NOT_FOUND" }, "no query string");
  assert.equal(workflowReached, 0, "no refusal reached Medusa's list workflow");
});

test("M4 S11b-2: the cart summary leaves Medusa as currency, four minor totals from raw decimals, and line and quote ids only", () => {
  assert.equal(CartSummarySchema.safeParse({ authIdentityId: "authid_SYN", customerId: "cus_SYN" }).success, true);
  assert.equal(CartSummarySchema.safeParse({ authIdentityId: "authid_SYN", customerId: "cus_SYN", cartId: "cart_1" }).success, false);
  const quoteId = "00000000-0000-4000-8000-0000000000a1";
  const cart = (over: Record<string, unknown> = {}) => ({
    id: "cart_SYN1", currency_code: "usd", email: "x@synthetic.invalid", shipping_address: { address_1: "1 Synthetic St" },
    total: 51.44, raw_total: { value: "51.44000000000000000", precision: 20 }, item_total: 26.44, raw_item_total: { value: "26.44" },
    shipping_total: 25, raw_shipping_total: { value: "25" }, tax_total: 0, raw_tax_total: { value: "0" },
    items: [{ id: "cali_SYNB", metadata: { vynvori: "personalized-line.v1", quoteId } }, { id: "cali_SYNA", metadata: { other: 1 } }],
    ...over,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(cartSummaryView(cart()))), {
    cartId: "cart_SYN1", currencyCode: "usd", itemTotalMinor: 2644, shippingTotalMinor: 2500, taxTotalMinor: 0, totalMinor: 5144,
    lines: [{ lineId: "cali_SYNA", quoteId: null }, { lineId: "cali_SYNB", quoteId }],
  }, "no address, email or metadata leaves; a stock line names no quote; sorted by line id");
  assert.equal(cartSummaryView(cart({ total: 0.1 + 0.2, raw_total: { value: "0.3" } })).totalMinor, 30, "the raw decimal wins over float noise");
  assert.equal(cartSummaryView(cart({ raw_total: undefined, total: 51.44 })).totalMinor, 5144, "a plain number is read when no raw value exists");
  for (const over of [{ currency_code: "USD" }, { total: undefined, raw_total: undefined }, { raw_total: { value: "-1" }, total: -1 }, { tax_total: "x", raw_tax_total: undefined },
    { items: "x" }, { items: [{ id: "bad id" }] }, { items: Array.from({ length: MAX_SUMMARY_LINES + 1 }, (_, i) => ({ id: `cali_${i}` })) }, { raw_total: { value: "1.001" }, total: 1.001 }])
    assert.throws(() => cartSummaryView(cart(over)), (error: unknown) => error instanceof CommerceStepError && error.status === 503, JSON.stringify(over));
  assert.deepEqual(cartSummaryView(cart({ items: [{ id: "cali_SYNC", metadata: { vynvori: "personalized-line.v1", quoteId: "nope" } }] })).lines, [{ lineId: "cali_SYNC", quoteId: null }]);
  assert.equal(SUMMARY_FIELDS.some(field => /address|email|customer|payment|metadata\.|provider/.test(field)), false, "Query is never asked for PII or provider data");
  const route = readFileSync(join(import.meta.dirname, "../src/api/store/vynvori/carts/[id]/summary/route.ts"), "utf8");
  assert.match(route, /commerceStep\(req, res, \{ schema: CartSummarySchema, step: "summary" \}/, "the owner, channel and proof checks of every S6 step run first");
});
