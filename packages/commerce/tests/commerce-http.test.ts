import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { CommerceQuoteRecordV1 } from "@vynvori/contracts/commerce-internal";
import type { CompositionRecord, VersionRecord } from "@vynvori/contracts/composition-port";
import type { CatalogPricePolicy } from "../src/commerce-catalog";
import { compositionCookies } from "../src/composition-http";
import {
  CommerceBridgeError, commerceHttpHandlers, signedQuotePayload, type CommerceBridgePort, type CommerceHttpConfig, type CommerceHttpDeps, type CommerceIdempotencyPort, type IdempotencyBegin,
} from "../src/commerce-http";
import type { QuoteConfig, QuoteStorePort } from "../src/commerce-quote";

// M4 S7. SYNTHETIC values only: no price, key, id, limit or lifetime here is a product value.
const ORIGIN = "https://staging.vynvori.test", CSRF = "c".repeat(43);
const ALICE_SESSION = "a".repeat(43), BOB_SESSION = "b".repeat(43);
const ALICE = "11111111-1111-4111-8111-111111111111", BOB = "22222222-2222-4222-8222-222222222222";
const COMP = "33333333-3333-4333-8333-333333333333", VERSION = "44444444-4444-4444-8444-444444444444";
const NOW = new Date("2026-12-06T10:00:00.000Z");
const POLICY: CatalogPricePolicy = { pricePolicyVersion: "SYN-policy-1", currency: "usd", printOptions: [{ printOptionId: "SYN-front", zones: ["front"], priceMinor: 1111 }] };
const QUOTE_CONFIG: QuoteConfig = Object.freeze({
  storefrontId: "vynvori", medusaSalesChannelId: "sc_SYN", medusaRegionId: "reg_SYN", taxPolicyVersion: "SYN-tax-1", lifetimeSeconds: 900,
  keyRing: { signingKeyId: "k-syn", keys: new Map([["k-syn", randomBytes(32)]]) }, sandboxDeployment: true,
});
/** Credentials the server side holds. None may ever appear in a response. */
const SERVER_SECRETS = ["pk_SYNTHETICPUBLISHABLE0001", "customer.jwt.SYNTHETIC", "sk_SYNTHETIC_ADMIN_KEY"];

const version: VersionRecord = { id: VERSION, compositionId: COMP, versionNo: 1, scene: { pages: [{ zoneId: "front", layers: [{ layerId: "f-0" }] }] } as unknown as VersionRecord["scene"],
  sceneSha256: "a".repeat(64), printProfileId: "synthetic-tee", printProfileVersion: "1", preflightState: "preview_only", preflightIssues: [], frozenAt: NOW };
const composition: CompositionRecord = { id: COMP, ownerUserId: ALICE, lifecycleState: "frozen_version", scene: {} as CompositionRecord["scene"], sceneSha256: "a".repeat(64), draftRevision: 1,
  currentVersionId: VERSION, currentVersionSceneSha256: "a".repeat(64), printProfileId: "synthetic-tee", printProfileVersion: "1", createdAt: NOW, updatedAt: NOW, guestExpiresAt: null, storefrontId: "vynvori" };

/** In-memory twins of the S3 quote store, the 0002 limiter and idempotency, and Medusa's per-customer cart ownership (S6). */
function world() {
  const quotes = new Map<string, { record: CommerceQuoteRecordV1; hash: string }>();
  const quoteStore: QuoteStorePort = {
    async insert(record, hash) {
      const key = record.ownerUserId + "|" + record.idempotencyKey, found = quotes.get(key);
      if (found) return { quote: found.record, replayed: true };
      quotes.set(key, { record, hash }); return { quote: record, replayed: false };
    },
  };
  const carts = new Map<string, { owner: string; lines: string[]; completed: string | null }>(), calls: string[] = [];
  const ownerOf = (secret: string) => (secret === ALICE_SESSION ? ALICE : secret === BOB_SESSION ? BOB : null);
  const owned = (secret: string, cartId: string) => { const cart = carts.get(cartId); if (!cart || cart.owner !== ownerOf(secret)) throw new CommerceBridgeError("NOT_FOUND"); return cart; };
  const bridge: CommerceBridgePort = {
    async createCart(secret) { calls.push("createCart"); const cartId = "cart_" + randomUUID().replace(/-/g, "").slice(0, 20); carts.set(cartId, { owner: ownerOf(secret)!, lines: [], completed: null }); return { cartId }; },
    async readCart(secret, cartId) { owned(secret, cartId); return { cartId }; },
    async addPersonalizedLine(secret, cartId, input) {
      calls.push("addPersonalizedLine:" + input.ownerUserId);
      const cart = owned(secret, cartId), quote = JSON.parse(input.quote) as Record<string, unknown>;
      assert.equal("idempotencyKey" in quote, false, "only signed fields travel to Medusa");
      if (cart.lines.includes(quote.quoteId as string)) throw new CommerceBridgeError("LINE_CONFLICT");
      cart.lines.push(quote.quoteId as string); return { cartId, lineId: "cali_" + cart.lines.length };
    },
    async setShipping(secret, cartId) { calls.push("setShipping"); owned(secret, cartId); },
    async createPaymentSession(secret, cartId, tender) { calls.push(`createPaymentSession:${tender}`); owned(secret, cartId); return tender === "card" ? { tender, cardClientSecret: CARD_CLIENT_SECRET } : { tender }; },
    async listShippingOptions(secret, cartId) {
      calls.push("listShippingOptions"); owned(secret, cartId);
      return { currencyCode: "usd", options: [{ id: "so_SYNFLAT", name: "SYNTHETIC flat", amountMinor: 2500, insufficientInventory: false }] };
    },
    async readCartSummary(secret, cartId) {
      calls.push("readCartSummary"); const cart = owned(secret, cartId);
      if (cart.completed) throw new CommerceBridgeError("CART_NOT_OPEN");
      return { currencyCode: "usd", itemTotalMinor: 2644, shippingTotalMinor: 2500, taxTotalMinor: 0, totalMinor: 5144,
        lines: cart.lines.map((quoteId, index) => ({ lineId: "cali_" + (index + 1), quoteId })) };
    },
    async readCtokensBalance(secret, cartId) { calls.push("readCtokensBalance"); owned(secret, cartId); return { totalCtokens: 3699, balanceCtokens: 5000, afterCtokens: 1301, sufficient: true, withinCaps: true }; },
    async complete(secret, cartId, input) {
      calls.push("complete"); const cart = owned(secret, cartId);
      if (cart.completed) throw new CommerceBridgeError("CART_NOT_OPEN");
      if (input.expectedTotalMinor !== "5144" || input.currencyCode !== "usd") throw new CommerceBridgeError("TOTAL_CHANGED");
      const ids = (JSON.parse(input.quotes) as { quoteId: string }[]).map(q => q.quoteId).sort();
      if (JSON.stringify(ids) !== JSON.stringify([...cart.lines].sort())) throw new CommerceBridgeError("CART_NOT_COMPLETABLE");
      cart.completed = "order_" + cartId.slice(5); return { orderId: cart.completed };
    },
    async readCartOrder(secret, cartId) { calls.push("readCartOrder"); return { orderId: owned(secret, cartId).completed }; },
    async readOrder(secret, orderId) {
      const owner = ownerOf(secret);
      for (const cart of carts.values()) if (cart.completed === orderId && cart.owner === owner) return { orderId, status: "pending", createdAt: NOW.toISOString() };
      return null;
    },
  };
  const rates = new Map<string, number>();
  const idem = new Map<string, { hash: string; token: string; done?: { status: number; body: unknown } }>();
  const idempotency: CommerceIdempotencyPort = {
    async begin(input): Promise<IdempotencyBegin> {
      const key = `${input.ownerUserId}|${input.operation}|${input.key}`, row = idem.get(key);
      if (!row) { const token = randomUUID(); idem.set(key, { hash: input.requestSha256, token }); return { state: "new", token }; }
      if (row.hash !== input.requestSha256) return { state: "conflict" };
      return row.done ? { state: "replay", ...row.done } : { state: "in_progress" };
    },
    async finish(input) { for (const row of idem.values()) if (row.token === input.token) row.done = { status: input.status, body: input.body }; },
    async abandon(input) { for (const [key, row] of idem) if (row.token === input.token && !row.done) idem.delete(key); },
  };
  const deps: CommerceHttpDeps = {
    sessions: { async verify(secret) { const userId = ownerOf(secret); if (!userId) throw new Error("no session"); return { userId }; } },
    quote: {
      compositions: {
        async get(id, access) { return id === COMP && access.userId === ALICE ? composition : null; },
        async getVersion(id, versionId, access) { return id === COMP && versionId === VERSION && access.userId === ALICE ? version : null; },
      },
      quotes: quoteStore, pricePolicy: { async read(id) { return id === "vynvori" ? POLICY : null; } },
      profiles: { statusFor: (id, v) => (id === "synthetic-tee" && v === "1" ? "sandbox_quote_only" : null) },
      variants: { async isOffered(_s, id) { return id === "variant_SYN_M"; } },
      config: QUOTE_CONFIG, now: () => NOW, newQuoteId: () => randomUUID(),
    },
    quoteReads: { async getForOwner(quoteId, owner) { for (const row of quotes.values()) if (row.record.quoteId === quoteId && row.record.ownerUserId === owner) return row.record; return null; } },
    bridge,
    limiter: { async consume(input) { const key = `${input.operation}|${input.ownerUserId}`, n = (rates.get(key) ?? 0) + 1; rates.set(key, n); return n <= input.max; } },
    idempotency,
  };
  return { deps, carts, calls, idem };
}
const CONFIG: CommerceHttpConfig = {
  gateOpen: true, appOrigin: ORIGIN, storefrontId: "vynvori", medusaRegionId: "reg_SYN", maxJsonBytes: 65_536,
  rates: { QUOTE: { windowSeconds: 60, max: 20 }, CART_WRITE: { windowSeconds: 60, max: 20 }, CHECKOUT: { windowSeconds: 60, max: 20 }, READ: { windowSeconds: 60, max: 50 } },
};
function setup(config: Partial<CommerceHttpConfig> = {}, over: Partial<CommerceHttpDeps> = {}) {
  const w = world();
  return { ...w, http: commerceHttpHandlers({ ...CONFIG, ...config }, { ...w.deps, ...over }) };
}

let keyCounter = 0;
const nextKey = () => `idem-SYN-${String(++keyCounter).padStart(6, "0")}`;
function call(path: string, init: { session?: string; method?: string; body?: unknown; key?: string | null; headers?: Record<string, string>; noCsrf?: boolean } = {}) {
  const method = init.method ?? (init.body === undefined ? "GET" : "POST");
  const headers: Record<string, string> = {};
  if (init.session) headers.cookie = `${compositionCookies.session}=${init.session}` + (init.noCsrf ? "" : `; ${compositionCookies.csrf}=${CSRF}`);
  if (method !== "GET") { headers.origin = ORIGIN; headers["sec-fetch-site"] = "same-origin"; if (!init.noCsrf) headers["x-vynvori-csrf"] = CSRF; headers["content-type"] = "application/json"; }
  if (method !== "GET" && init.key !== null) headers["idempotency-key"] = init.key ?? nextKey();
  return new Request(ORIGIN + path, { method, headers: { ...headers, ...init.headers }, body: init.body === undefined ? null : JSON.stringify(init.body) });
}
// biome-ignore lint/suspicious/noExplicitAny: test reads untyped JSON bodies
const read = async (response: Response) => ({ status: response.status, body: await response.json() as Record<string, any> });
type Http = ReturnType<typeof setup>["http"];

async function quoteFor(http: Http, session = ALICE_SESSION) {
  return read(await http.quote(call(`/api/v1/compositions/${COMP}/quote`, { session, body: { compositionVersionId: VERSION, medusaVariantId: "variant_SYN_M" } }), { id: COMP }));
}
async function cartFor(http: Http, session = ALICE_SESSION) {
  return (await read(await http.createCart(call("/api/v1/commerce/carts", { session, body: {} })))).body.cart.cartId as string;
}
/** S11c: every checkout carries the total the customer confirmed; the fake Medusa's carts cost SYNTHETIC_TOTAL_MINOR. */
const SYNTHETIC_TOTAL_MINOR = 5144;
const checkoutBody = (quoteIds: string[], expectedTotalMinor = SYNTHETIC_TOTAL_MINOR, currencyCode = "usd") => ({ quoteIds, expectedTotalMinor, currencyCode });
const paymentBody = (tender = "sandbox") => ({ tender, shippingOptionId: "so_SYN1", firstName: "Syn", lastName: "Thetic",
  address1: "1 Synthetic Way", city: "Testville", postalCode: "0000", countryCode: "au" });
const CARD_CLIENT_SECRET = "pi_SYNTHETIC1_secret_SYNTHETIC2";
async function paid(http: Http, cartId: string, tender = "sandbox", session = ALICE_SESSION) {
  return read(await http.preparePayment(call("/x", { session, body: paymentBody(tender) }), { id: cartId }));
}

test("closed gate: every route answers 503 COMMERCE_DISABLED before reading the session, with no dependencies at all", async () => {
  const http = commerceHttpHandlers({ ...CONFIG, gateOpen: false });
  const routes: [keyof typeof http, Request, Record<string, string>][] = [
    ["quote", call("/x", { session: ALICE_SESSION, body: {} }), { id: COMP }], ["createCart", call("/x", { session: ALICE_SESSION, body: {} }), {}],
    ["readCart", call("/x", { session: ALICE_SESSION }), { id: "cart_1" }], ["addItem", call("/x", { session: ALICE_SESSION, body: {} }), { id: "cart_1" }],
    ["checkout", call("/x", { session: ALICE_SESSION, body: {} }), { id: "cart_1" }], ["readOrder", call("/x"), { id: "order_1" }],
    ["preparePayment", call("/x", { session: ALICE_SESSION, body: {} }), { id: "cart_1" }], ["readCtokensBalance", call("/x", { session: ALICE_SESSION }), { id: "cart_1" }],
    ["readCartOrder", call("/x", { session: ALICE_SESSION }), { id: "cart_1" }],
    ["readShippingOptions", call("/x", { session: ALICE_SESSION }), { id: "cart_1" }],
  ];
  for (const [name, request, params] of routes) {
    const { status, body } = await read(await http[name](request, params));
    assert.equal(status, 503, name); assert.equal(body.error.code, "COMMERCE_DISABLED", name);
  }
  assert.throws(() => commerceHttpHandlers({ ...CONFIG, gateOpen: true }), /dependencies missing/, "an open gate without dependencies refuses to build");
});

test("mutations need the exact origin, same-origin fetch metadata and the M1b double-submit CSRF token; no guest checkout", async () => {
  const { http, calls } = setup();
  const path = "/api/v1/commerce/carts";
  assert.equal((await http.createCart(call(path, { session: ALICE_SESSION, body: {}, headers: { origin: "https://evil.example" } }))).status, 403);
  assert.equal((await http.createCart(call(path, { session: ALICE_SESSION, body: {}, headers: { "sec-fetch-site": "cross-site" } }))).status, 403);
  assert.equal((await http.createCart(call(path, { session: ALICE_SESSION, body: {}, noCsrf: true }))).status, 403);
  assert.equal((await http.createCart(call(path, { session: ALICE_SESSION, body: {}, headers: { "x-vynvori-csrf": "d".repeat(43) } }))).status, 403);
  assert.equal((await http.createCart(call(path, { body: {}, headers: { cookie: `${compositionCookies.csrf}=${CSRF}` } }))).status, 401, "no session: sign in (no guest checkout)");
  assert.equal((await http.createCart(call(path, { session: "z".repeat(43), body: {} }))).status, 401, "unknown session");
  assert.deepEqual(calls, [], "nothing reached Medusa");
});

test("an authenticated caller learns configuration is missing only after sign-in; each missing value closes only what needs it", async () => {
  const anonymous = setup({ maxJsonBytes: undefined });
  assert.equal((await anonymous.http.readCart(call("/x"), { id: "cart_1" })).status, 401, "anonymous callers learn nothing about configuration");
  const cases: [Partial<CommerceHttpConfig>, Partial<CommerceHttpDeps>][] = [
    [{ maxJsonBytes: undefined }, {}], [{ rates: {} }, {}], [{ medusaRegionId: undefined }, {}], [{}, { bridge: null }], [{}, { limiter: null }], [{}, { idempotency: null }],
  ];
  for (const [config, deps] of cases) {
    const { http, calls } = setup(config, deps);
    const { status, body } = await read(await http.createCart(call("/api/v1/commerce/carts", { session: ALICE_SESSION, body: {} })));
    assert.equal(status, 503, JSON.stringify({ config, deps: Object.keys(deps) })); assert.equal(body.error.code, "COMMERCE_NOT_CONFIGURED");
    assert.deepEqual(calls, []);
  }
  const base = world().deps.quote;
  assert.equal((await quoteFor(setup({}, { quote: { ...base, config: null } }).http)).body.error.code, "COMMERCE_NOT_CONFIGURED");
  assert.equal((await quoteFor(setup({}, { quote: { ...base, pricePolicy: null } }).http)).body.error.code, "COMMERCE_NOT_CONFIGURED");
  assert.equal((await quoteFor(setup({}, { quote: { ...base, quotes: null } }).http)).body.error.code, "COMMERCE_NOT_CONFIGURED");
});

test("sandbox journey: quote, cart, add item, checkout, read own order; replays return the stored answer", async () => {
  const { http, calls } = setup();
  const quoted = await quoteFor(http);
  assert.equal(quoted.status, 201); assert.equal(quoted.body.quote.unitPriceMinor, 1111); assert.equal(quoted.body.quote.profileStatus, "sandbox_quote_only");
  for (const field of ["signature", "keyId", "ownerUserId", "contentSha256"]) assert.equal(field in quoted.body.quote, false, field);
  const quoteId = quoted.body.quote.quoteId as string;
  assert.equal((await quoteFor(http)).status, 201, "a new key is a new quote");
  const cartId = await cartFor(http);
  const key = nextKey(), itemPath = `/api/v1/commerce/carts/${cartId}/items`;
  const added = await read(await http.addItem(call(itemPath, { session: ALICE_SESSION, body: { quoteId }, key }), { id: cartId }));
  assert.equal(added.status, 201); assert.equal(added.body.line.quoteId, quoteId);
  const replay = await read(await http.addItem(call(itemPath, { session: ALICE_SESSION, body: { quoteId }, key }), { id: cartId }));
  assert.deepEqual(replay, added, "same key and request: the stored response");
  assert.deepEqual(calls.filter(c => c.startsWith("addPersonalizedLine")), [`addPersonalizedLine:${ALICE}`], "Medusa called once, with the session's own owner");
  const conflict = await read(await http.addItem(call(itemPath, { session: ALICE_SESSION, body: { quoteId: randomUUID() }, key }), { id: cartId }));
  assert.equal(conflict.status, 409); assert.equal(conflict.body.error.code, "COMMERCE_IDEMPOTENCY_CONFLICT");
  assert.equal((await paid(http, cartId)).status, 200);
  const checkoutKey = nextKey(), checkoutPath = `/api/v1/commerce/carts/${cartId}/checkout`;
  const done = await read(await http.checkout(call(checkoutPath, { session: ALICE_SESSION, body: checkoutBody([quoteId]), key: checkoutKey }), { id: cartId }));
  assert.equal(done.status, 201);
  const orderId = done.body.order.orderId as string;
  assert.deepEqual(calls.slice(-3), ["setShipping", "createPaymentSession:sandbox", "complete"]);
  const again = await read(await http.checkout(call(checkoutPath, { session: ALICE_SESSION, body: checkoutBody([quoteId]), key: checkoutKey }), { id: cartId }));
  assert.deepEqual(again, done, "a retried checkout replays; it never completes twice");
  assert.equal(calls.filter(c => c === "complete").length, 1);
  const order = await read(await http.readOrder(call(`/api/v1/commerce/orders/${orderId}`, { session: ALICE_SESSION }), { id: orderId }));
  assert.equal(order.status, 200); assert.equal(order.body.order.orderId, orderId);
  assert.equal((await http.readCart(call(`/api/v1/commerce/carts/${cartId}`, { session: ALICE_SESSION }), { id: cartId })).status, 200);
});

test("API-R2-08: a second user gets NOT_FOUND for the first user's composition, quote, cart and order", async () => {
  const { http, calls } = setup();
  const quoteId = (await quoteFor(http)).body.quote.quoteId as string, cartId = await cartFor(http);
  await http.addItem(call("/x", { session: ALICE_SESSION, body: { quoteId } }), { id: cartId });
  const orderId = (await read(await http.checkout(call("/x", { session: ALICE_SESSION, body: checkoutBody([quoteId]) }), { id: cartId }))).body.order.orderId as string;
  const before = calls.length;
  const bobCart = await cartFor(http, BOB_SESSION);
  const attempts: [string, Response][] = [
    ["composition", await http.quote(call("/x", { session: BOB_SESSION, body: { compositionVersionId: VERSION, medusaVariantId: "variant_SYN_M" } }), { id: COMP })],
    ["quote into own cart", await http.addItem(call("/x", { session: BOB_SESSION, body: { quoteId } }), { id: bobCart })],
    ["quote at checkout", await http.checkout(call("/x", { session: BOB_SESSION, body: checkoutBody([quoteId]) }), { id: bobCart })],
    ["cart read", await http.readCart(call("/x", { session: BOB_SESSION }), { id: cartId })],
    ["cart write", await http.addItem(call("/x", { session: BOB_SESSION, body: { quoteId: (await quoteFor(http, ALICE_SESSION)).body.quote.quoteId } }), { id: cartId })],
    ["order", await http.readOrder(call("/x", { session: BOB_SESSION }), { id: orderId })],
  ];
  for (const [name, response] of attempts) { const { status, body } = await read(response); assert.equal(status, 404, name); assert.equal(body.error.code, "COMMERCE_NOT_FOUND", name); }
  assert.equal(calls.slice(before).filter(c => c.startsWith("addPersonalizedLine") || c === "complete").length, 0, "a foreign quote never reaches Medusa");
  const unknown = await read(await http.readOrder(call("/x", { session: ALICE_SESSION }), { id: "order_nope" }));
  assert.equal(unknown.status, 404, "a foreign resource reads exactly like a missing one");
});

test("bodies are strict: no owner, price, currency, brand, region or extra key is accepted; ids and keys are validated", async () => {
  const { http, calls } = setup();
  const cartId = await cartFor(http), quoteId = (await quoteFor(http)).body.quote.quoteId as string;
  for (const body of [{ quoteId, ownerUserId: BOB }, { quoteId, unitPriceMinor: 1 }, { quoteId, currency: "usd" }, { quoteId, storefrontId: "memeskins" }, {}, { quoteId: "not-a-uuid" }, [quoteId]])
    assert.equal((await http.addItem(call("/x", { session: ALICE_SESSION, body }), { id: cartId })).status, 400, JSON.stringify(body));
  for (const body of [{ storefrontId: "memeskins" }, { regionId: "reg_other" }])
    assert.equal((await http.createCart(call("/x", { session: ALICE_SESSION, body }))).status, 400, JSON.stringify(body));
  for (const extra of [{ total: 1 }, { currency: "usd" }, { ownerUserId: BOB }, { quoteIds: [] }, { quoteIds: [quoteId, quoteId] }, { countryCode: "AU" }, { paymentProviderId: "stripe" }])
    assert.equal((await http.checkout(call("/x", { session: ALICE_SESSION, body: { ...checkoutBody([quoteId]), ...extra } }), { id: cartId })).status, 400, JSON.stringify(extra));
  for (const body of [{ compositionVersionId: VERSION, medusaVariantId: "variant_SYN_M", priceMinor: 1 }, { compositionVersionId: VERSION, medusaVariantId: "variant_SYN_M", ownerUserId: BOB }])
    assert.equal((await http.quote(call("/x", { session: ALICE_SESSION, body }), { id: COMP })).status, 400, JSON.stringify(body));
  assert.equal((await http.createCart(call("/x", { session: ALICE_SESSION, body: {}, key: null }))).status, 400, "Idempotency-Key is required");
  assert.equal((await http.createCart(call("/x", { session: ALICE_SESSION, body: {}, key: "short" }))).status, 400);
  assert.equal((await http.addItem(call("/x", { session: ALICE_SESSION, body: { quoteId } }), { id: "../admin" })).status, 404, "a malformed path id is NOT_FOUND");
  assert.equal(calls.filter(c => c.startsWith("addPersonalizedLine")).length, 0);
});

test("bounded body: an oversized request is 413 before parsing, and a non-JSON content type is refused", async () => {
  const { http } = setup({ maxJsonBytes: 64 });
  assert.equal((await http.addItem(call("/x", { session: ALICE_SESSION, body: { quoteId: "x".repeat(200) } }), { id: "cart_SYN" })).status, 413);
  assert.equal((await http.createCart(call("/x", { session: ALICE_SESSION, body: {}, headers: { "content-type": "text/plain" } }))).status, 400);
});

test("rate limits are per owner and operation; past the limit is 429 and Medusa is not called", async () => {
  const { http, calls } = setup({ rates: { ...CONFIG.rates, CART_WRITE: { windowSeconds: 60, max: 2 } } });
  assert.equal((await http.createCart(call("/x", { session: ALICE_SESSION, body: {} }))).status, 201);
  assert.equal((await http.createCart(call("/x", { session: ALICE_SESSION, body: {} }))).status, 201);
  const limited = await read(await http.createCart(call("/x", { session: ALICE_SESSION, body: {} })));
  assert.equal(limited.status, 429); assert.equal(limited.body.error.code, "COMMERCE_RATE_LIMITED");
  assert.equal(calls.filter(c => c === "createCart").length, 2);
  assert.equal((await http.createCart(call("/x", { session: BOB_SESSION, body: {} }))).status, 201, "another owner has its own budget");

  const reads = setup({ rates: { ...CONFIG.rates, READ: { windowSeconds: 60, max: 1 } } });
  const cartId = await cartFor(reads.http);
  assert.equal((await reads.http.readCart(call("/x", { session: ALICE_SESSION }), { id: cartId })).status, 200);
  assert.equal((await reads.http.readCart(call("/x", { session: ALICE_SESSION }), { id: cartId })).status, 429, "reads are rate-limited too");
  assert.equal((await reads.http.readOrder(call("/x", { session: ALICE_SESSION }), { id: "order_x" })).status, 429);
  const { READ: _read, ...withoutRead } = CONFIG.rates;
  const unset = setup({ rates: withoutRead });
  assert.equal((await read(await unset.http.readOrder(call("/x", { session: ALICE_SESSION }), { id: "order_x" }))).body.error.code, "COMMERCE_NOT_CONFIGURED", "an unset read limit closes reads");
});

test("Medusa refusals map to fixed D16 codes; a known refusal is stored, an unknown outcome is never stored or retried", async () => {
  const { http } = setup();
  const cartId = await cartFor(http), quoteId = (await quoteFor(http)).body.quote.quoteId as string;
  await http.addItem(call("/x", { session: ALICE_SESSION, body: { quoteId } }), { id: cartId });
  const dup = await read(await http.addItem(call("/x", { session: ALICE_SESSION, body: { quoteId } }), { id: cartId }));
  assert.equal(dup.status, 409); assert.equal(dup.body.error.code, "COMMERCE_LINE_CONFLICT");
  const mismatch = await read(await http.checkout(call("/x", { session: ALICE_SESSION, body: checkoutBody([quoteId, randomUUID()]) }), { id: cartId }));
  assert.equal(mismatch.status, 404, "an unknown quote id in the expected revision is NOT_FOUND before Medusa");

  let failures = 0;
  const flaky = setup({}, { bridge: { ...world().deps.bridge!, async createCart() { failures += 1; throw new Error("socket hang up"); } } });
  const key = nextKey();
  const first = await read(await flaky.http.createCart(call("/x", { session: ALICE_SESSION, body: {}, key })));
  assert.equal(first.status, 503); assert.equal(first.body.error.code, "COMMERCE_UNAVAILABLE");
  const second = await read(await flaky.http.createCart(call("/x", { session: ALICE_SESSION, body: {}, key })));
  assert.equal(second.status, 409); assert.equal(second.body.error.code, "COMMERCE_IDEMPOTENCY_IN_PROGRESS", "the key stays held: the step may have acted");
  assert.equal(failures, 1, "no automatic retry");

  const reauth = setup({}, { bridge: { ...world().deps.bridge!, async createCart() { throw new CommerceBridgeError("REAUTH_REQUIRED"); } } });
  assert.equal((await reauth.http.createCart(call("/x", { session: ALICE_SESSION, body: {} }))).status, 401);
  assert.equal(reauth.idem.size, 0, "a refusal before Medusa acted releases the key for a retry after sign-in");
  const setupNeeded = setup({}, { bridge: { ...world().deps.bridge!, async createCart() { throw new CommerceBridgeError("COMMERCE_SETUP_REQUIRED"); } } });
  const needed = await read(await setupNeeded.http.createCart(call("/x", { session: ALICE_SESSION, body: {} })));
  assert.equal(needed.status, 409); assert.equal(needed.body.error.code, "COMMERCE_COMMERCE_SETUP_REQUIRED");


  // Security review: once an earlier step of the request acted, a later reauth must not release the key.
  const late = setup({}, { bridge: { ...world().deps.bridge!, async setShipping() {}, async createPaymentSession() { throw new CommerceBridgeError("REAUTH_REQUIRED"); } } });
  const lateQuote = (await quoteFor(late.http)).body.quote.quoteId as string, lateCart = await cartFor(late.http);
  void lateQuote;
  const lateKey = nextKey();
  assert.equal((await late.http.preparePayment(call("/x", { session: ALICE_SESSION, body: paymentBody(), key: lateKey }), { id: lateCart })).status, 401);
  const lateReplay = await read(await late.http.preparePayment(call("/x", { session: ALICE_SESSION, body: paymentBody(), key: lateKey }), { id: lateCart }));
  assert.equal(lateReplay.status, 401, "the refusal after shipping acted is stored, so the same key never runs the payment step again");
  assert.equal(late.idem.size, 1 + 1, "cart key plus payment key are both kept");

  // Security review: if storing the outcome fails after Medusa acted, the caller still learns the order id.
  const lost = setup({}, { idempotency: { ...world().deps.idempotency!, async finish() { throw new Error("db down"); } } });
  const lostQuote = (await quoteFor(lost.http)).body.quote.quoteId as string;
  const lostCart = (await read(await lost.http.createCart(call("/x", { session: ALICE_SESSION, body: {} })))).body.cart.cartId as string;
  assert.match(lostCart, /^cart_/, "a created cart is answered even when its outcome could not be stored");
  await lost.http.addItem(call("/x", { session: ALICE_SESSION, body: { quoteId: lostQuote } }), { id: lostCart });
  await paid(lost.http, lostCart);
  const done = await read(await lost.http.checkout(call("/x", { session: ALICE_SESSION, body: checkoutBody([lostQuote]) }), { id: lostCart }));
  assert.equal(done.status, 201); assert.match(done.body.order.orderId, /^order_/);
});

test("no Medusa credential, customer token or signature reaches the browser in any response", async () => {
  const { http } = setup();
  const responses: Response[] = [];
  const q = await http.quote(call("/x", { session: ALICE_SESSION, body: { compositionVersionId: VERSION, medusaVariantId: "variant_SYN_M" } }), { id: COMP });
  const quoteId = (await q.clone().json()).quote.quoteId; responses.push(q);
  const cartResponse = await http.createCart(call("/x", { session: ALICE_SESSION, body: {} })); const cartId = (await cartResponse.clone().json()).cart.cartId; responses.push(cartResponse);
  responses.push(await http.addItem(call("/x", { session: ALICE_SESSION, body: { quoteId } }), { id: cartId }));
  responses.push(await http.preparePayment(call("/x", { session: ALICE_SESSION, body: paymentBody("ctokens") }), { id: cartId }));
  responses.push(await http.readCtokensBalance(call("/x", { session: ALICE_SESSION }), { id: cartId }));
  responses.push(await http.readShippingOptions(call("/x", { session: ALICE_SESSION }), { id: cartId }));
  responses.push(await http.checkout(call("/x", { session: ALICE_SESSION, body: checkoutBody([quoteId]) }), { id: cartId }));
  responses.push(await http.readCart(call("/x", { session: BOB_SESSION }), { id: cartId }));
  for (const response of responses) {
    const text = await response.text();
    for (const secret of [...SERVER_SECRETS, ALICE_SESSION, CSRF]) assert.equal(text.includes(secret), false, secret);
    assert.doesNotMatch(text, /"(signature|contentSha256|keyId|authorization|token|publishableKey|customerToken)"/);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(response.headers.has("set-cookie"), false);
  }
});

test("the payload sent to Medusa is exactly the signed fields plus the signature", () => {
  const record = { schemaVersion: "commerce-quote.v1", quoteId: randomUUID(), idempotencyKey: "idem-SYN-x", signature: "e".repeat(64), contentSha256: "f".repeat(64) } as unknown as CommerceQuoteRecordV1;
  const payload = signedQuotePayload(record);
  assert.equal("idempotencyKey" in payload, false);
  assert.equal(payload.signature, "e".repeat(64)); assert.equal(payload.contentSha256, "f".repeat(64));
});

test("Payments P5a: the tender comes from the closed set; card answers its client secret once; the balance is the owner's only", async () => {
  const { http, calls } = setup();
  const cartId = await cartFor(http), bobCart = await cartFor(http, BOB_SESSION);
  for (const body of [paymentBody("stripe"), { ...paymentBody("card"), paymentProviderId: "pp_vynvori-stripe_card" }, { ...paymentBody("card"), amount: 1 },
    { ...paymentBody("ctokens"), spentTodayCtokens: 0 }, { ...paymentBody("ctokens"), subject: "0123456789abcdef01234567" }, (({ tender: _t, ...rest }) => rest)(paymentBody())])
    assert.equal((await http.preparePayment(call("/x", { session: ALICE_SESSION, body }), { id: cartId })).status, 400, JSON.stringify(body));
  assert.equal(calls.filter(c => c.startsWith("createPaymentSession")).length, 0, "a refused body never reaches Medusa");
  const key = nextKey();
  const card = await read(await http.preparePayment(call("/x", { session: ALICE_SESSION, body: paymentBody("card"), key }), { id: cartId }));
  assert.equal(card.status, 200); assert.deepEqual(card.body.payment, { tender: "card", cardClientSecret: CARD_CLIENT_SECRET });
  const replay = await read(await http.preparePayment(call("/x", { session: ALICE_SESSION, body: paymentBody("card"), key }), { id: cartId }));
  assert.deepEqual(replay.body.payment, { tender: "card", cardClientSecretOmitted: true }, "the stored replay never holds the client secret");
  assert.equal(calls.filter(c => c === "createPaymentSession:card").length, 1);
  const ctokens = await read(await http.preparePayment(call("/x", { session: ALICE_SESSION, body: paymentBody("ctokens") }), { id: cartId }));
  assert.deepEqual(ctokens.body.payment, { tender: "ctokens" });
  const balance = await read(await http.readCtokensBalance(call("/x", { session: ALICE_SESSION }), { id: cartId }));
  assert.deepEqual(balance.body, { ctokens: { totalCtokens: 3699, balanceCtokens: 5000, afterCtokens: 1301, sufficient: true, withinCaps: true } });
  for (const response of [await http.preparePayment(call("/x", { session: BOB_SESSION, body: paymentBody("ctokens") }), { id: cartId }),
    await http.readCtokensBalance(call("/x", { session: BOB_SESSION }), { id: cartId })]) {
    const { status, body } = await read(response); assert.equal(status, 404); assert.equal(body.error.code, "COMMERCE_NOT_FOUND");
  }
  void bobCart;
  const closed = setup({}, { bridge: { ...world().deps.bridge!, async readCtokensBalance() { throw new CommerceBridgeError("TENDER_UNAVAILABLE"); },
    async createPaymentSession() { throw new CommerceBridgeError("TENDER_UNAVAILABLE"); } } });
  const closedCart = await cartFor(closed.http);
  for (const response of [await closed.http.readCtokensBalance(call("/x", { session: ALICE_SESSION }), { id: closedCart }),
    await closed.http.preparePayment(call("/x", { session: ALICE_SESSION, body: paymentBody("ctokens") }), { id: closedCart })]) {
    const { status, body } = await read(response); assert.equal(status, 422); assert.equal(body.error.code, "COMMERCE_TENDER_UNAVAILABLE");
  }
  const lying = setup({}, { bridge: { ...world().deps.bridge!, async setShipping() {}, async createPaymentSession() { return { tender: "card" as const }; } } });
  const lyingCart = await cartFor(lying.http);
  assert.equal((await lying.http.preparePayment(call("/x", { session: ALICE_SESSION, body: paymentBody("card") }), { id: lyingCart })).status, 503, "card without a client secret is unavailable, never a half-open payment");
});

test("M4 S11c: checkout needs the confirmed total; a changed total is 409 TOTAL_CHANGED and orders nothing; the cart's order is the owner's only", async () => {
  const { http, calls } = setup();
  const quote = await quoteFor(http), quoteId = quote.body.quote.quoteId as string;
  const cartId = await cartFor(http), bobCart = await cartFor(http, BOB_SESSION);
  await http.addItem(call("/x", { session: ALICE_SESSION, body: { quoteId } }), { id: cartId });
  await paid(http, cartId);
  for (const body of [{ quoteIds: [quoteId] }, { ...checkoutBody([quoteId]), expectedTotalMinor: "5144" }, { ...checkoutBody([quoteId]), expectedTotalMinor: -1 },
    { ...checkoutBody([quoteId]), expectedTotalMinor: 51.44 }, { ...checkoutBody([quoteId]), currencyCode: "USD" }, { ...checkoutBody([quoteId]), currencyCode: undefined }])
    assert.equal((await http.checkout(call("/x", { session: ALICE_SESSION, body }), { id: cartId })).status, 400, JSON.stringify(body));
  assert.equal(calls.filter(c => c === "complete").length, 0, "a checkout without a well-formed confirmed total never reaches Medusa");
  const before = await read(await http.readCartOrder(call("/x", { session: ALICE_SESSION }), { id: cartId }));
  assert.deepEqual([before.status, before.body], [200, { order: null }], "no order yet");
  const changedKey = "idem-SYN-total-changed";
  const changed = await read(await http.checkout(call("/x", { session: ALICE_SESSION, key: changedKey, body: checkoutBody([quoteId], SYNTHETIC_TOTAL_MINOR + 1) }), { id: cartId }));
  assert.equal(changed.status, 409); assert.equal(changed.body.error.code, "COMMERCE_TOTAL_CHANGED");
  const completesBefore = calls.filter(c => c === "complete").length;
  const replayed = await read(await http.checkout(call("/x", { session: ALICE_SESSION, key: changedKey, body: checkoutBody([quoteId], SYNTHETIC_TOTAL_MINOR + 1) }), { id: cartId }));
  assert.deepEqual([replayed.status, replayed.body.error.code], [409, "COMMERCE_TOTAL_CHANGED"], "the refused answer is stored under its key and replayed");
  const reused = await read(await http.checkout(call("/x", { session: ALICE_SESSION, key: changedKey, body: checkoutBody([quoteId]) }), { id: cartId }));
  assert.deepEqual([reused.status, reused.body.error.code], [409, "COMMERCE_IDEMPOTENCY_CONFLICT"], "re-confirming a new total needs a new Idempotency-Key");
  assert.equal(calls.filter(c => c === "complete").length, completesBefore, "neither the replay nor the reused key reached Medusa");
  assert.deepEqual((await read(await http.readCartOrder(call("/x", { session: ALICE_SESSION }), { id: cartId }))).body, { order: null }, "a refused total created no order");
  const done = await read(await http.checkout(call("/x", { session: ALICE_SESSION, body: checkoutBody([quoteId]) }), { id: cartId }));
  assert.equal(done.status, 201);
  const after = await read(await http.readCartOrder(call("/x", { session: ALICE_SESSION }), { id: cartId }));
  assert.deepEqual(after.body, { order: { orderId: done.body.order.orderId } }, "the lost-answer recovery read names the order");
  for (const [session, id] of [[BOB_SESSION, cartId], [ALICE_SESSION, bobCart]] as const) {
    const { status, body } = await read(await http.readCartOrder(call("/x", { session }), { id }));
    assert.equal(status, 404); assert.equal(body.error.code, "COMMERCE_NOT_FOUND");
  }
  assert.equal((await http.readCartOrder(call("/x"), { id: cartId })).status, 401);
});

test("M4 S11b: delivery options are the owner's only, come from Medusa unchanged, and are a rate-limited read", async () => {
  const { http, calls } = setup();
  const cartId = await cartFor(http), bobCart = await cartFor(http, BOB_SESSION);
  const mine = await read(await http.readShippingOptions(call("/x", { session: ALICE_SESSION }), { id: cartId }));
  assert.equal(mine.status, 200);
  assert.deepEqual(mine.body, { shipping: { currencyCode: "usd", options: [{ id: "so_SYNFLAT", name: "SYNTHETIC flat", amountMinor: 2500, insufficientInventory: false }] } });
  for (const [session, id] of [[BOB_SESSION, cartId], [ALICE_SESSION, bobCart]] as const) {
    const { status, body } = await read(await http.readShippingOptions(call("/x", { session }), { id }));
    assert.equal(status, 404); assert.equal(body.error.code, "COMMERCE_NOT_FOUND");
  }
  assert.equal((await http.readShippingOptions(call("/x", { session: ALICE_SESSION }), { id: "../cart_1" })).status, 404, "the path id is checked before Medusa");
  assert.equal((await http.readShippingOptions(call("/x"), { id: cartId })).status, 401, "no session, no options");
  assert.equal(calls.filter(c => c === "listShippingOptions").length, 3, "only the three well-formed, signed-in reads reached Medusa");
  const down = setup({}, { bridge: { ...world().deps.bridge!, async listShippingOptions() { throw new CommerceBridgeError("UNAVAILABLE"); } } });
  const downCart = await cartFor(down.http);
  assert.equal((await down.http.readShippingOptions(call("/x", { session: ALICE_SESSION }), { id: downCart })).status, 503, "Medusa down is unavailable, never an empty list");
});

test("M4 S11b-2: the cart read carries Medusa's own totals for an open cart, null once completed; never another owner's", async () => {
  const { http, calls } = setup();
  const quote = await quoteFor(http), quoteId = quote.body.quote.quoteId as string;
  const cartId = await cartFor(http);
  await http.addItem(call("/x", { session: ALICE_SESSION, body: { quoteId } }), { id: cartId });
  const open = await read(await http.readCart(call("/x", { session: ALICE_SESSION }), { id: cartId }));
  assert.equal(open.status, 200);
  assert.deepEqual(open.body, { cart: { cartId, summary: { currencyCode: "usd", itemTotalMinor: 2644, shippingTotalMinor: 2500, taxTotalMinor: 0, totalMinor: 5144, lines: [{ lineId: "cali_1", quoteId }] } } });
  const bob = await read(await http.readCart(call("/x", { session: BOB_SESSION }), { id: cartId }));
  assert.deepEqual([bob.status, bob.body.error.code], [404, "COMMERCE_NOT_FOUND"]);
  assert.equal(calls.filter(c => c === "readCartSummary").length, 1, "another owner's read never reaches the summary step");
  await paid(http, cartId);
  assert.equal((await http.checkout(call("/x", { session: ALICE_SESSION, body: checkoutBody([quoteId], open.body.cart.summary.totalMinor) }), { id: cartId })).status, 201, "the summary total is the total checkout accepts");
  const done = await read(await http.readCart(call("/x", { session: ALICE_SESSION }), { id: cartId }));
  assert.deepEqual([done.status, done.body], [200, { cart: { cartId, summary: null } }], "a completed cart has no totals to confirm");
  const down = setup({}, { bridge: { ...world().deps.bridge!, async readCartSummary() { throw new CommerceBridgeError("UNAVAILABLE"); } } });
  const downCart = await cartFor(down.http);
  assert.equal((await down.http.readCart(call("/x", { session: ALICE_SESSION }), { id: downCart })).status, 503, "an unreadable total is unavailable, never a cart without one");
});
