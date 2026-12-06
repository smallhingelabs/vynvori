import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { bridgeRequestProof } from "../src/medusa-proof-core";
import { privateMedusaClient, type PrivateMedusaConfig } from "../src/medusa-private";
import { CommerceStepError, type CommerceStepRequest } from "../src/customer-access";
import type { VerifiedCentralIdentity } from "../src/central-identity";

// M4 S7: the private client's S6 step call (founder grant 2026-12-06). SYNTHETIC values only.
const keys = { synthetic: new Uint8Array(32).fill(23) };
const mapping = { userId: "11111111-1111-4111-8111-111111111111", projectId: "synthetic-project", authIdentityId: "authid_SYN", customerId: "cus_SYN" };
const identity = {} as VerifiedCentralIdentity;
const PK = "pk_SYNTHETIC0001";

async function fixture(handler: (req: IncomingMessage, res: ServerResponse, body: Record<string, string>) => void) {
  const seen: { url: string; headers: IncomingMessage["headers"]; body: Record<string, string> }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    seen.push({ url: req.url!, headers: req.headers, body }); handler(req, res, body);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address === "object");
  const config: PrivateMedusaConfig = { enabled: true, deployment: "local", origin: `http://127.0.0.1:${address.port}`, projectId: "synthetic-project", proofKeyId: "synthetic", proofKeys: keys };
  const client = privateMedusaClient(config, async () => "synthetic-service-identity");
  const run = (step: CommerceStepRequest, over: Partial<typeof mapping> = {}) => client.commerceStep!({ identity, mapping: { ...mapping, ...over }, accessToken: "synthetic-access", customerToken: "customer.jwt.SYN", step });
  return { config, seen, run, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}
const send = (res: ServerResponse, status: number, value: unknown) => { res.statusCode = status; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(value)); };
const refuses = (code: string) => (error: unknown) => error instanceof CommerceStepError && error.code === code;

test("a step is one proofed POST to the fixed S6 path with the mapping's actor, the customer bearer and the brand's publishable key", async () => {
  const f = await fixture((_req, res) => send(res, 200, { cartId: "cart_SYN1", lineId: "cali_SYN1", extra: "dropped" }));
  try {
    const result = await f.run({ step: "personalized-lines", publishableKey: PK, cartId: "cart_SYN1", input: { ownerUserId: mapping.userId, quote: "{\"quoteId\":\"q\"}" } });
    assert.deepEqual({ ...result }, { cartId: "cart_SYN1", lineId: "cali_SYN1" }, "only ids leave a step");
    const [request] = f.seen;
    assert.equal(request!.url, "/store/vynvori/carts/cart_SYN1/personalized-lines");
    assert.deepEqual(request!.body, { ownerUserId: mapping.userId, quote: "{\"quoteId\":\"q\"}", authIdentityId: "authid_SYN", customerId: "cus_SYN" });
    assert.equal(request!.headers.authorization, "Bearer synthetic-access");
    assert.equal(request!.headers["x-serverless-authorization"], "Bearer synthetic-service-identity");
    assert.equal(request!.headers["x-vynvori-customer-bearer"], "Bearer customer.jwt.SYN");
    assert.equal(request!.headers["x-publishable-api-key"], PK);
    assert.equal(request!.headers.cookie, undefined); assert.equal(request!.headers.origin, undefined);
    const proof = bridgeRequestProof({ origin: f.config.origin, projectId: f.config.projectId, keyId: "synthetic", keys });
    assert.equal(proof.verify(String(request!.headers["x-vynvori-bridge"]), request!.url, request!.body, "synthetic-access"), true, "the proof covers path, body and access token");
    await f.run({ step: "create-cart", publishableKey: PK, input: { storefrontId: "vynvori", regionId: "reg_SYN" } }).catch(() => undefined);
    assert.equal(f.seen[1]!.url, "/store/vynvori/carts");
  } finally { await f.close(); }
});

test("S6 refusal codes pass through as fixed codes; anything else is UNAVAILABLE; bad input never reaches Medusa", async () => {
  const replies: [number, unknown, string][] = [
    [409, { error: { code: "LINE_CONFLICT" } }, "LINE_CONFLICT"], [409, { error: { code: "CART_NOT_OPEN" } }, "CART_NOT_OPEN"],
    [422, { error: { code: "QUOTE_REJECTED" } }, "QUOTE_REJECTED"], [422, { error: { code: "CART_NOT_COMPLETABLE" } }, "CART_NOT_COMPLETABLE"],
    [422, { error: { code: "COMMERCE_STEP_REFUSED" } }, "STEP_REFUSED"], [404, { error: { code: "NOT_FOUND" } }, "NOT_FOUND"],
    [401, { error: { code: "BRIDGE_REAUTH_REQUIRED" } }, "REAUTH_REQUIRED"], [403, { error: { code: "BRIDGE_FORBIDDEN" } }, "UNAVAILABLE"],
    [503, { error: { code: "COMMERCE_UNAVAILABLE" } }, "UNAVAILABLE"], [500, "not json", "UNAVAILABLE"], [200, { cartId: "../x" }, "UNAVAILABLE"],
    [302, {}, "UNAVAILABLE"],
  ];
  for (const [status, body, code] of replies) {
    const f = await fixture((_req, res) => { if (status === 302) { res.statusCode = 302; res.setHeader("location", "https://evil.example/"); res.end(); } else send(res, status, body); });
    try { await assert.rejects(f.run({ step: "complete", publishableKey: PK, cartId: "cart_SYN1", input: { ownerUserId: mapping.userId, quotes: "[]", expectedTotalMinor: "0", currencyCode: "usd" } }), refuses(code), `${status} ${JSON.stringify(body)}`); }
    finally { await f.close(); }
  }
  const big = await fixture((_req, res) => send(res, 200, { cartId: "cart_SYN1", pad: "x".repeat(40_000) }));
  try { await assert.rejects(big.run({ step: "shipping", publishableKey: PK, cartId: "cart_SYN1", input: {} }), refuses("UNAVAILABLE"), "response cap"); } finally { await big.close(); }
  const none = await fixture((_req, res) => send(res, 200, {}));
  try {
    await assert.rejects(none.run({ step: "shipping", publishableKey: PK, cartId: "../../admin", input: {} }), refuses("NOT_FOUND"));
    await assert.rejects(none.run({ step: "shipping", publishableKey: "sk_admin", cartId: "cart_SYN1", input: {} }), refuses("UNAVAILABLE"));
    await assert.rejects(none.run({ step: "shipping", publishableKey: PK, cartId: "cart_SYN1", input: {} }, { projectId: "other-project" }), refuses("NOT_FOUND"));
    assert.equal(none.seen.length, 0, "refused before any request");
  } finally { await none.close(); }
});

test("a disabled client refuses every step without a request", async () => {
  const client = privateMedusaClient({ enabled: false, deployment: "local", origin: "http://127.0.0.1:1", projectId: "p", proofKeyId: "synthetic", proofKeys: keys }, async () => "x");
  await assert.rejects(client.commerceStep!({ identity, mapping, accessToken: "a", customerToken: "c", step: { step: "create-cart", publishableKey: PK, input: { storefrontId: "vynvori", regionId: "reg_SYN" } } }), refuses("UNAVAILABLE"));
});

test("Payments P5a: the payment-session answer must echo the tender, card alone carries a well-formed client secret, balance figures must add up", async () => {
  const session = (tender: "card" | "ctokens" | "sandbox"): CommerceStepRequest => ({ step: "payment-session", publishableKey: PK, cartId: "cart_SYN1", input: { tender } });
  const balance: CommerceStepRequest = { step: "ctokens-balance", publishableKey: PK, cartId: "cart_SYN1", input: {} };
  const good = { totalCtokens: 3699, balanceCtokens: 5000, afterCtokens: 1301, sufficient: true, withinCaps: false };
  const cases: [CommerceStepRequest, unknown, unknown][] = [
    [session("card"), { cartId: "cart_SYN1", tender: "card", cardClientSecret: "pi_SYN1_secret_SYN2" }, { cartId: "cart_SYN1", tender: "card", cardClientSecret: "pi_SYN1_secret_SYN2" }],
    [session("ctokens"), { cartId: "cart_SYN1", tender: "ctokens" }, { cartId: "cart_SYN1", tender: "ctokens" }],
    [session("card"), { tender: "card" }, "UNAVAILABLE"],
    [session("card"), { tender: "card", cardClientSecret: "sk_test_SYN" }, "UNAVAILABLE"],
    [session("ctokens"), { tender: "ctokens", cardClientSecret: "pi_SYN1_secret_SYN2" }, "UNAVAILABLE"],
    [session("ctokens"), { tender: "card", cardClientSecret: "pi_SYN1_secret_SYN2" }, "UNAVAILABLE"],
    [balance, { ...good, balanceSecret: "dropped" }, { ctokens: good }],
    [balance, { ...good, afterCtokens: 9 }, "UNAVAILABLE"],
    [balance, { ...good, sufficient: false }, "UNAVAILABLE"],
    [balance, { ...good, totalCtokens: 1.5 }, "UNAVAILABLE"],
    [balance, { totalCtokens: 1 }, "UNAVAILABLE"],
  ];
  for (const [request, reply, expected] of cases) {
    const f = await fixture((_req, res) => send(res, 200, reply));
    try {
      if (typeof expected === "string") await assert.rejects(f.run(request), refuses(expected), JSON.stringify(reply));
      else assert.deepEqual(JSON.parse(JSON.stringify(await f.run(request))), expected, JSON.stringify(reply));
      assert.deepEqual(Object.keys(f.seen[0]!.body).sort(), [...Object.keys(request.input), "authIdentityId", "customerId"].sort(), "the tender is the only step input");
    } finally { await f.close(); }
  }
  const refused = await fixture((_req, res) => send(res, 422, { error: { code: "TENDER_UNAVAILABLE" } }));
  try { await assert.rejects(refused.run(balance), refuses("TENDER_UNAVAILABLE")); } finally { await refused.close(); }
});

test("M4 S11c: the order step answers this cart's order id or an explicit null; a changed total passes through as TOTAL_CHANGED", async () => {
  const order: CommerceStepRequest = { step: "order", publishableKey: PK, cartId: "cart_SYN1", input: {} };
  const cases: [unknown, unknown][] = [
    [{ cartId: "cart_SYN1", orderId: "order_SYN1" }, { cartId: "cart_SYN1", cartOrder: { orderId: "order_SYN1" } }],
    [{ cartId: "cart_SYN1", orderId: null }, { cartId: "cart_SYN1", cartOrder: { orderId: null } }],
    [{ cartId: "cart_SYN1" }, "UNAVAILABLE"],
    [{ cartId: "cart_OTHER", orderId: "order_SYN1" }, "UNAVAILABLE"],
    [{ cartId: "cart_SYN1", orderId: "cart_SYN1" }, "UNAVAILABLE"],
    [{ cartId: "cart_SYN1", orderId: 1 }, "UNAVAILABLE"],
  ];
  for (const [reply, expected] of cases) {
    const f = await fixture((_req, res) => send(res, 200, reply));
    try {
      if (typeof expected === "string") await assert.rejects(f.run(order), refuses(expected), JSON.stringify(reply));
      else assert.deepEqual(JSON.parse(JSON.stringify(await f.run(order))), expected, JSON.stringify(reply));
      assert.equal(f.seen[0]!.url, "/store/vynvori/carts/cart_SYN1/order");
      assert.deepEqual(Object.keys(f.seen[0]!.body).sort(), ["authIdentityId", "customerId"]);
    } finally { await f.close(); }
  }
  const complete: CommerceStepRequest = { step: "complete", publishableKey: PK, cartId: "cart_SYN1", input: { ownerUserId: mapping.userId, quotes: "[{}]", expectedTotalMinor: "5144", currencyCode: "usd" } };
  const changed = await fixture((_req, res) => send(res, 409, { error: { code: "TOTAL_CHANGED" } }));
  try {
    await assert.rejects(changed.run(complete), refuses("TOTAL_CHANGED"));
    assert.equal(changed.seen[0]!.body.expectedTotalMinor, "5144", "the confirmed total travels in the signed body");
    assert.equal(changed.seen[0]!.body.currencyCode, "usd");
  } finally { await changed.close(); }
});

test("M4 S11b: the delivery-options answer is checked field by field; one bad option fails the whole list, never a reshaped one", async () => {
  const request: CommerceStepRequest = { step: "shipping-options", publishableKey: PK, cartId: "cart_SYN1", input: {} };
  const option = { id: "so_SYNFLAT", name: "SYNTHETIC flat", amountMinor: 2500, insufficientInventory: false };
  const ok = (options: unknown[]) => ({ cartId: "cart_SYN1", currencyCode: "usd", shippingOptions: options });
  const cases: [unknown, unknown][] = [
    [ok([option]), { cartId: "cart_SYN1", shipping: { currencyCode: "usd", options: [option] } }],
    [ok([]), { cartId: "cart_SYN1", shipping: { currencyCode: "usd", options: [] } }],
    [{ ...ok([option]), providerData: "dropped" }, { cartId: "cart_SYN1", shipping: { currencyCode: "usd", options: [option] } }],
    [{ ...ok([option]), cartId: "cart_OTHER" }, "UNAVAILABLE"],
    [{ ...ok([option]), currencyCode: "USD" }, "UNAVAILABLE"],
    [{ cartId: "cart_SYN1", currencyCode: "usd" }, "UNAVAILABLE"],
    [ok([{ ...option, provider_id: "manual_manual" }]), "UNAVAILABLE"],
    [ok([{ ...option, id: "sho_SYN" }]), "UNAVAILABLE"],
    [ok([option, option]), "UNAVAILABLE"],
    [ok([{ ...option, amountMinor: 25.5 }]), "UNAVAILABLE"],
    [ok([{ ...option, amountMinor: -1 }]), "UNAVAILABLE"],
    [ok([{ ...option, amountMinor: "2500" }]), "UNAVAILABLE"],
    [ok([{ ...option, name: "" }]), "UNAVAILABLE"],
    [ok([{ ...option, name: "x\u0000y" }]), "UNAVAILABLE"],
    [ok([{ ...option, name: "y".repeat(201) }]), "UNAVAILABLE"],
    [ok([{ ...option, name: "bidi \u202espoof" }]), "UNAVAILABLE"],
    [ok([{ ...option, name: "zero\u200bwidth" }]), "UNAVAILABLE"],
    [ok([{ ...option, insufficientInventory: "no" }]), "UNAVAILABLE"],
    [ok(Array.from({ length: 21 }, (_, i) => ({ ...option, id: `so_SYN${i}` }))), "UNAVAILABLE"],
  ];
  for (const [reply, expected] of cases) {
    const f = await fixture((_req, res) => send(res, 200, reply));
    try {
      if (typeof expected === "string") await assert.rejects(f.run(request), refuses(expected), JSON.stringify(reply).slice(0, 200));
      else assert.deepEqual(JSON.parse(JSON.stringify(await f.run(request))), expected, JSON.stringify(reply));
      assert.equal(f.seen[0]!.url, "/store/vynvori/carts/cart_SYN1/shipping-options");
      assert.deepEqual(Object.keys(f.seen[0]!.body).sort(), ["authIdentityId", "customerId"], "only the actor travels");
    } finally { await f.close(); }
  }
  const missing = await fixture((_req, res) => send(res, 404, { error: { code: "NOT_FOUND" } }));
  try { await assert.rejects(missing.run(request), refuses("NOT_FOUND")); } finally { await missing.close(); }
});

test("M4 S11b-2: the summary answer is checked field by field; one bad figure or line fails it, never a reshaped total", async () => {
  const request: CommerceStepRequest = { step: "summary", publishableKey: PK, cartId: "cart_SYN1", input: {} };
  const line = { lineId: "cali_SYN1", quoteId: "00000000-0000-4000-8000-0000000000a1" };
  const ok = { cartId: "cart_SYN1", currencyCode: "usd", itemTotalMinor: 2644, shippingTotalMinor: 2500, taxTotalMinor: 0, totalMinor: 5144, lines: [line] };
  const summary = { currencyCode: "usd", itemTotalMinor: 2644, shippingTotalMinor: 2500, taxTotalMinor: 0, totalMinor: 5144, lines: [line] };
  const cases: [unknown, unknown][] = [
    [ok, { cartId: "cart_SYN1", summary }],
    [{ ...ok, lines: [{ lineId: "cali_SYN2", quoteId: null }] }, { cartId: "cart_SYN1", summary: { ...summary, lines: [{ lineId: "cali_SYN2", quoteId: null }] } }],
    [{ ...ok, email: "x@synthetic.invalid" }, "UNAVAILABLE"],
    [{ ...ok, cartId: "cart_OTHER" }, "UNAVAILABLE"],
    [{ ...ok, currencyCode: "USD" }, "UNAVAILABLE"],
    [{ ...ok, totalMinor: 51.44 }, "UNAVAILABLE"],
    [{ ...ok, totalMinor: -1 }, "UNAVAILABLE"],
    [{ ...ok, taxTotalMinor: "0" }, "UNAVAILABLE"],
    [{ ...ok, lines: "x" }, "UNAVAILABLE"],
    [{ ...ok, lines: [{ ...line, unitPrice: 1 }] }, "UNAVAILABLE"],
    [{ ...ok, lines: [{ ...line, lineId: "line_1" }] }, "UNAVAILABLE"],
    [{ ...ok, lines: [{ ...line, quoteId: "not-a-uuid" }] }, "UNAVAILABLE"],
    [{ ...ok, lines: [line, line] }, "UNAVAILABLE"],
    [{ ...ok, lines: [line, { lineId: "cali_SYN9", quoteId: line.quoteId }] }, "UNAVAILABLE"],
    [{ ...ok, lines: Array.from({ length: 51 }, (_, i) => ({ lineId: `cali_SYN${i}`, quoteId: null })) }, "UNAVAILABLE"],
  ];
  for (const [reply, expected] of cases) {
    const f = await fixture((_req, res) => send(res, 200, reply));
    try {
      if (typeof expected === "string") await assert.rejects(f.run(request), refuses(expected), JSON.stringify(reply).slice(0, 200));
      else assert.deepEqual(JSON.parse(JSON.stringify(await f.run(request))), expected, JSON.stringify(reply));
      assert.equal(f.seen[0]!.url, "/store/vynvori/carts/cart_SYN1/summary");
      assert.deepEqual(Object.keys(f.seen[0]!.body).sort(), ["authIdentityId", "customerId"], "only the actor travels");
    } finally { await f.close(); }
  }
  const closed = await fixture((_req, res) => send(res, 409, { error: { code: "CART_NOT_OPEN" } }));
  try { await assert.rejects(closed.run(request), refuses("CART_NOT_OPEN")); } finally { await closed.close(); }
});
