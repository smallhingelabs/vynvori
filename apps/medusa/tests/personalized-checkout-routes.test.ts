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
    "/store/vynvori/carts/cart_1/payment-session", "/store/vynvori/carts/cart_1/ctokens-balance", "/store/vynvori/carts/cart_1/complete", "/store/vynvori/carts/cart_1/order", "/auth/customer/tcm/owned"]) assert.equal(isBridgePath(path), true, path);
  for (const path of ["/store/carts", "/store/vynvori/carts/cart_1", "/store/vynvori/carts/cart_1/complete/x", "/store/vynvori/carts/a.b/complete",
    "/store/vynvori/carts//complete", "/store/vynvori/carts/cart_1/line-items", "/store/vynvori/carts?x=1",
    "/store/vynvori/carts/cart_1/orders", "/store/vynvori/carts/cart_1/order/x", "/store/orders"]) assert.equal(isBridgePath(path), false, path);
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
