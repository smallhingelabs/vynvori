import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { parseBag, type Bag } from "../src/components/commerce/cart-model";
import {
  addedLineId, cartAgainstBag, createdCartId, deliveryOptionsFrom, EMPTY_FORM, failureCode, formProblems, paymentBody, summaryFrom, summaryMatchesBag, type CartSummary,
} from "../src/components/commerce/cart-flow";
import { saveDelivery, syncCart, type CartCalls } from "../src/components/commerce/cart-sync";

// M4 S11b-2 (ADR-0030 D15). The bag becomes the owner's server cart and its delivery is set; every figure shown is the server's.
// SYNTHETIC ids and amounts only.
const web = path.resolve(__dirname, "..");
const Q1 = "00000000-0000-4000-8000-0000000000a1", Q2 = "00000000-0000-4000-8000-0000000000a2";
const line = (quoteId: string, lineId: string | null = null) => ({
  quote: { schemaVersion: "commerce-quote-view.v1", quoteId, storefrontId: "vynvori", compositionVersionId: quoteId, medusaVariantId: "variant_test", zones: ["front"], currency: "usd",
    components: [{ kind: "garment_unit", policyLineId: "synthetic.unit", zoneId: null, amountMinor: 2900 }], unitPriceMinor: 2900, quantity: 1, profileStatus: "sandbox_quote_only", issuedAt: "2026-12-06T11:50:00.000Z", expiresAt: "2099-12-06T12:10:00.000Z" },
  compositionId: "1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d", lineId, sizeLabel: "L",
});
const bagOf = (cartId: string | null, ...lines: ReturnType<typeof line>[]): Bag => parseBag(JSON.stringify({ cartId, lines }), "vynvori");
const summaryBody = (cartId: string, lines: { lineId: string; quoteId: string | null }[], over: Record<string, unknown> = {}) =>
  ({ cart: { cartId, summary: { currencyCode: "usd", itemTotalMinor: 5800, shippingTotalMinor: 0, taxTotalMinor: 0, totalMinor: 5800, lines, ...over } } });
const OPTIONS = { shipping: { currencyCode: "usd", options: [{ id: "so_SYNFLAT", name: "SYNTHETIC flat", amountMinor: 700, insufficientInventory: false }] } };
const ok = (status: number, body: unknown) => Promise.resolve({ status, body });

// ---- the client --------------------------------------------------------------------------------------------------------------

test("cart client: the one fetch call, same-origin, only the fixed BFF paths; the smoke allowlist names exactly this file", () => {
  const source = readFileSync(path.join(web, "src/lib/commerce/cart-client.ts"), "utf8");
  assert.equal(source.match(/fetch\s*\(/g)?.length, 1, "one transport");
  assert.match(source, /const response = await fetch\(path, \{ \.\.\.init, cache: "no-store", credentials: "same-origin", redirect: "error", signal: AbortSignal\.timeout\(REQUEST_TIMEOUT_MS\) \}\);/);
  assert.match(source, /if \(!PATHS\.some\(pattern => pattern\.test\(path\)\)\) return null;/, "every call passes the path guard first");
  assert.doesNotMatch(source, /https?:|XMLHttpRequest|sendBeacon|WebSocket|EventSource|localStorage|document\.cookie/);
  const smoke = readFileSync(path.join(web, "../../scripts/security-smoke.mjs"), "utf8");
  assert.match(smoke, /"apps\/web\/src\/lib\/commerce\/cart-client\.ts"\]\);/);
});

test("cart client: the path guard refuses anything else without a request; writes carry CSRF and the caller's key", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(JSON.stringify(url === "/api/auth/csrf" ? { csrfToken: "tok" } : { cart: { cartId: "cart_SYN1" } }), { status: url === "/api/auth/csrf" ? 200 : 201 });
  }) as typeof fetch;
  try {
    const client = await import("../src/lib/commerce/cart-client");
    for (const bad of ["https://evil.invalid/api/v1/commerce/carts", "/api/v1/commerce/carts/cart_1/checkout", "/api/v1/commerce/carts/../orders", "//evil.invalid/x", "/api/v1/commerce/orders/order_1"])
      assert.equal(await client.request(bad, { method: "GET" }), null, bad);
    assert.equal(await client.readCart("cart_../x"), null);
    assert.equal(await client.addItem("cart_SYN1", "not-a-uuid", "key-SYN-12345"), null);
    assert.equal(await client.createCart("short"), null, "a malformed key sends nothing");
    assert.equal(seen.length, 0, "nothing refused reached the network");
    const created = await client.createCart("key-SYN-12345");
    assert.equal(created?.status, 201);
    const post = seen.find(call => call.url === "/api/v1/commerce/carts")!;
    assert.deepEqual(post.init.headers, { "content-type": "application/json", "x-vynvori-csrf": "tok", "idempotency-key": "key-SYN-12345" });
    assert.equal(post.init.method, "POST"); assert.equal(post.init.body, "{}"); assert.equal(post.init.credentials, "same-origin"); assert.equal(post.init.redirect, "error");
    await client.preparePayment("cart_SYN1", { tender: "card", shippingOptionId: "so_SYN" }, "key-SYN-67890");
    assert.equal(seen.at(-1)!.url, "/api/v1/commerce/carts/cart_SYN1/payment");
    assert.match(client.newKey(), /^[0-9a-f-]{36}$/);
  } finally { globalThis.fetch = original; }
});

// ---- strict readers -------------------------------------------------------------------------------------------------------------

test("readers: only the exact server shapes are read; anything else is unavailable, never repaired", () => {
  assert.equal(createdCartId({ status: 201, body: { cart: { cartId: "cart_SYN1" } } }), "cart_SYN1");
  for (const answer of [null, { status: 200, body: { cart: { cartId: "cart_SYN1" } } }, { status: 201, body: { cart: { cartId: "x" } } }]) assert.equal(createdCartId(answer), null);
  assert.equal(addedLineId({ status: 201, body: { cart: { cartId: "cart_SYN1" }, line: { lineId: "cali_1", quoteId: Q1 } } }, "cart_SYN1", Q1), "cali_1");
  assert.equal(addedLineId({ status: 201, body: { cart: { cartId: "cart_SYN1" }, line: { lineId: "cali_1", quoteId: Q2 } } }, "cart_SYN1", Q1), null, "another line is not this one");
  const good = summaryBody("cart_SYN1", [{ lineId: "cali_1", quoteId: Q1 }]);
  assert.equal(summaryFrom({ status: 200, body: good }, "cart_SYN1")?.totalMinor, 5800);
  assert.equal(summaryFrom({ status: 200, body: { cart: { cartId: "cart_SYN1", summary: null } } }, "cart_SYN1"), null, "completed");
  for (const body of [summaryBody("cart_OTHER", []), summaryBody("cart_SYN1", [], { totalMinor: 51.5 }), summaryBody("cart_SYN1", [], { email: "x" }), summaryBody("cart_SYN1", [{ lineId: "cali_1", quoteId: "q" }]),
    summaryBody("cart_SYN1", [{ lineId: "cali_1", quoteId: Q1 }, { lineId: "cali_1", quoteId: Q2 }]), { cart: { cartId: "cart_SYN1", summary: null, extra: 1 } }])
    assert.equal(summaryFrom({ status: 200, body }, "cart_SYN1"), undefined, JSON.stringify(body));
  assert.equal(summaryFrom({ status: 503, body: good }, "cart_SYN1"), undefined);
  assert.deepEqual(deliveryOptionsFrom({ status: 200, body: OPTIONS })?.options, OPTIONS.shipping.options);
  for (const option of [{ ...OPTIONS.shipping.options[0], amountMinor: -1 }, { ...OPTIONS.shipping.options[0], name: "bidi ‮" }, { ...OPTIONS.shipping.options[0], provider: "x" }])
    assert.equal(deliveryOptionsFrom({ status: 200, body: { shipping: { currencyCode: "usd", options: [option] } } }), null);
  assert.equal(failureCode({ status: 429, body: { error: { code: "COMMERCE_RATE_LIMITED" } } }), "RATE_LIMITED");
  assert.equal(failureCode(null), "UNAVAILABLE"); assert.equal(failureCode({ status: 500, body: { error: { code: "<b>" } } }), "UNAVAILABLE");
});

test("cart against bag: missing quotes are added; a line the bag does not hold means a new cart; only an exact match may confirm", () => {
  const bag = bagOf("cart_SYN1", line(Q1), line(Q2));
  const summary = (lines: { lineId: string; quoteId: string | null }[]): CartSummary => summaryFrom({ status: 200, body: summaryBody("cart_SYN1", lines) }, "cart_SYN1")!;
  assert.deepEqual(cartAgainstBag(bag, summary([{ lineId: "cali_1", quoteId: Q1 }])), { add: [Q2], foreign: false });
  assert.equal(cartAgainstBag(bag, summary([{ lineId: "cali_9", quoteId: null }])).foreign, true, "a stock line is foreign");
  assert.equal(summaryMatchesBag(bag, summary([{ lineId: "cali_1", quoteId: Q1 }, { lineId: "cali_2", quoteId: Q2 }])), true);
  assert.equal(summaryMatchesBag(bag, summary([{ lineId: "cali_1", quoteId: Q1 }])), false);
});

test("delivery form: rules mirror the server; the body carries only trimmed fields, the option and the tender", () => {
  assert.deepEqual(Object.keys(formProblems(EMPTY_FORM)).sort(), ["address1", "city", "countryCode", "firstName", "lastName", "postalCode"]);
  const form = { ...EMPTY_FORM, firstName: " Syn ", lastName: "Thetic", address1: "1 Synthetic St", city: "Testville", postalCode: "0000", countryCode: "AU" };
  assert.deepEqual(paymentBody(form, "so_SYNFLAT", "card"), { tender: "card", shippingOptionId: "so_SYNFLAT", firstName: "Syn", lastName: "Thetic", address1: "1 Synthetic St", city: "Testville", postalCode: "0000", countryCode: "au" });
  assert.equal(formProblems({ ...form, countryCode: "A1" }).countryCode, "invalid");
  assert.equal(formProblems({ ...form, countryCode: "AUS" }).countryCode, "too_long");
  assert.equal(formProblems({ ...form, city: "a\u0007b" }).city, "invalid");
  assert.equal(formProblems({ ...form, postalCode: "1".repeat(33) }).postalCode, "too_long");
  assert.equal(paymentBody({ ...form, city: "" }, "so_SYNFLAT", "card"), null);
  assert.equal(paymentBody(form, "bad", "card"), null);
});

// ---- the flow ---------------------------------------------------------------------------------------------------------------

/** A fake BFF: one owner's carts in memory, with the server's replay-by-key behaviour. */
function fakeServer(over: Partial<CartCalls> = {}) {
  const log: string[] = [], keysSeen = new Map<string, string>();
  const carts = new Map<string, { lines: { lineId: string; quoteId: string | null }[]; completed: string | null; shipping: number }>();
  let n = 0, k = 0;
  const calls: CartCalls = {
    newKey: () => `key-SYN-${String(++k).padStart(8, "0")}`,
    async createCart(key) {
      log.push(`create:${key}`);
      const replay = keysSeen.get(key); if (replay) return { status: 201, body: { cart: { cartId: replay } } };
      const cartId = `cart_SYN${++n}`; carts.set(cartId, { lines: [], completed: null, shipping: 0 }); keysSeen.set(key, cartId);
      return { status: 201, body: { cart: { cartId } } };
    },
    async addItem(cartId, quoteId, key) {
      log.push(`add:${quoteId.slice(-2)}:${key}`);
      const cart = carts.get(cartId)!, existing = cart.lines.find(l => l.quoteId === quoteId);
      const lineId = existing?.lineId ?? `cali_${cartId.slice(5)}x${cart.lines.length + 1}`;
      if (!existing) cart.lines.push({ lineId, quoteId });
      return { status: 201, body: { cart: { cartId }, line: { lineId, quoteId } } };
    },
    async readCart(cartId) {
      log.push(`read:${cartId}`); const cart = carts.get(cartId)!;
      if (cart.completed) return { status: 200, body: { cart: { cartId, summary: null } } };
      const items = cart.lines.length * 2900;
      return { status: 200, body: summaryBody(cartId, cart.lines, { itemTotalMinor: items, shippingTotalMinor: cart.shipping, totalMinor: items + cart.shipping }) };
    },
    async readShippingOptions(cartId) { log.push(`options:${cartId}`); return { status: 200, body: OPTIONS }; },
    async readCartOrder(cartId) { log.push(`order:${cartId}`); const c = carts.get(cartId)!.completed; return { status: 200, body: { order: c ? { orderId: c } : null } }; },
    async preparePayment(cartId, body) { log.push(`payment:${cartId}:${body.shippingOptionId}`); carts.get(cartId)!.shipping = 700; return { status: 200, body: { payment: { tender: body.tender } } }; },
    ...over,
  };
  return { calls, log, carts };
}

test("sync: a new bag makes one cart, adds each line once, and lists delivery; the bag keeps the cart and line ids", async () => {
  const server = fakeServer(), bags: Bag[] = [];
  const result = await syncCart(bagOf(null, line(Q1), line(Q2)), server.calls, new Map(), bag => bags.push(bag));
  assert.equal(result.phase.kind, "delivery");
  assert.equal(result.phase.kind === "delivery" && result.phase.summary.totalMinor, 5800);
  assert.deepEqual(server.log.map(entry => entry.split(":").slice(0, 2).join(":")), ["create:key-SYN-00000001", "read:cart_SYN1", "add:a1", "add:a2", "read:cart_SYN1", "options:cart_SYN1"]);
  assert.equal(bags.at(-1)!.cartId, "cart_SYN1");
  assert.deepEqual(bags.at(-1)!.lines.map(l => l.lineId), ["cali_SYN1x1", "cali_SYN1x2"]);
});

test("sync: no answer to create keeps the key; the retry reuses it and the server replays (one cart)", async () => {
  let drop = true;
  const server = fakeServer();
  const flaky: CartCalls = { ...server.calls, async createCart(key) { const answer = await server.calls.createCart(key); if (drop) { drop = false; return null; } return answer; } };
  const keys = new Map<string, string>();
  const first = await syncCart(bagOf(null, line(Q1)), flaky, keys, () => {});
  assert.deepEqual(first.phase, { kind: "failed", code: "UNAVAILABLE" });
  const second = await syncCart(bagOf(null, line(Q1)), flaky, keys, () => {});
  assert.equal(second.phase.kind, "delivery");
  assert.deepEqual(server.log.filter(entry => entry.startsWith("create:")), ["create:key-SYN-00000001", "create:key-SYN-00000001"], "same key both times");
  assert.equal(server.carts.size, 1, "one cart");
});

test("sync: a cart with a foreign line is left alone and a new cart is made; a completed cart answers its order", async () => {
  const server = fakeServer();
  server.carts.set("cart_OLD", { lines: [{ lineId: "cali_OLD1", quoteId: null }], completed: null, shipping: 0 });
  const result = await syncCart(bagOf("cart_OLD", line(Q1)), server.calls, new Map(), () => {});
  assert.equal(result.phase.kind, "delivery");
  assert.deepEqual(server.carts.get("cart_OLD")!.lines, [{ lineId: "cali_OLD1", quoteId: null }], "nothing removed or added to the old cart");
  server.carts.set("cart_DONE", { lines: [], completed: "order_SYN1", shipping: 0 });
  assert.deepEqual(await syncCart(bagOf("cart_DONE", line(Q1)), server.calls, new Map(), () => {}), { phase: { kind: "idle" }, placed: "order_SYN1" });
});

test("sync: a refused line stops with the server's code; delivery in another currency is unavailable", async () => {
  const refused = fakeServer({ addItem: () => ok(410, { error: { code: "COMMERCE_QUOTE_EXPIRED" } }) });
  assert.deepEqual((await syncCart(bagOf(null, line(Q1)), refused.calls, new Map(), () => {})).phase, { kind: "failed", code: "QUOTE_EXPIRED" });
  const other = fakeServer({ readShippingOptions: () => ok(200, { shipping: { currencyCode: "eur", options: [] } }) });
  assert.deepEqual((await syncCart(bagOf(null, line(Q1)), other.calls, new Map(), () => {})).phase, { kind: "failed", code: "UNAVAILABLE" });
});

test("save delivery: the total to confirm is the summary read after delivery was set, never a sum made here", async () => {
  const server = fakeServer(), bags: Bag[] = [];
  await syncCart(bagOf(null, line(Q1)), server.calls, new Map(), bag => bags.push(bag));
  const bag = bags.at(-1)!;
  const body = { tender: "card", shippingOptionId: "so_SYNFLAT" };
  const phase = await saveDelivery(bag, body, server.calls);
  assert.equal(phase.kind, "confirm");
  assert.equal(phase.kind === "confirm" && phase.summary.totalMinor, 3600, "2900 + 700 from the server");
  assert.deepEqual((await saveDelivery(bag, body, { ...server.calls, preparePayment: () => ok(422, { error: { code: "COMMERCE_STEP_REFUSED" } }) })), { kind: "failed", code: "STEP_REFUSED" });
  server.carts.get(bag.cartId!)!.lines.push({ lineId: "cali_X", quoteId: null });
  assert.deepEqual(await saveDelivery(bag, body, server.calls), { kind: "failed", code: "UNAVAILABLE" }, "a cart that stopped matching the bag is never confirmed");
});

// ---- rendering ----------------------------------------------------------------------------------------------------------------

const RENDER = `
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
const { DeliveryPanel } = await import(${JSON.stringify(path.join(web, "src/components/commerce/delivery-panel.tsx"))});
const { CartStateView } = await import(${JSON.stringify(path.join(web, "src/components/commerce/cart-view.tsx"))});
const { EMPTY_FORM } = await import(${JSON.stringify(path.join(web, "src/components/commerce/cart-flow.ts"))});
const { panels, view } = JSON.parse(process.argv[1]);
const noop = () => {};
const flowOf = ([phase, showProblems, optionId]) => ({ phase, form: EMPTY_FORM, optionId, showProblems, start: noop, setField: noop, setOption: noop, saveDelivery: noop, changeDelivery: noop });
process.stdout.write(JSON.stringify({
  panels: panels.map(([flow, tenderChosen]) => renderToStaticMarkup(createElement(DeliveryPanel, { flow: flowOf(flow), tenderChosen }))),
  view: renderToStaticMarkup(createElement(CartStateView, { state: view.state, tender: "card", flow: flowOf(view.flow) })),
}));
`;
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

test("DeliveryPanel and Summary: each phase says what happens; problems are announced; figures come from the server summary", () => {
  const summary = { currencyCode: "usd", itemTotalMinor: 2900, shippingTotalMinor: 700, taxTotalMinor: 0, totalMinor: 3600, lines: [{ lineId: "cali_1", quoteId: Q1 }] };
  const delivery = { kind: "delivery", options: OPTIONS.shipping.options, currencyCode: "usd", summary };
  const ready = { kind: "ready", lines: [line(Q1)], subtotal: { amountMinor: 2900, currency: "usd" }, sandbox: true, tenders: ["card"], checkout: "allowed" };
  const out = JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", RENDER, JSON.stringify({
    panels: [[[{ kind: "idle" }, false, null], true], [[{ kind: "syncing" }, false, null], true], [[{ kind: "failed", code: "QUOTE_EXPIRED" }, false, null], true],
      [[delivery, true, null], false], [[{ ...delivery, options: [] }, false, null], true], [[{ kind: "confirm", summary, optionId: "so_SYNFLAT" }, false, "so_SYNFLAT"], true]],
    view: { state: ready, flow: [{ kind: "confirm", summary, optionId: "so_SYNFLAT" }, false, "so_SYNFLAT"] },
  })], { cwd: web, env: { ...process.env, NODE_OPTIONS: "" }, encoding: "utf8" })) as { panels: string[]; view: string };
  const [idle, syncing, failed, problems, none, confirm] = out.panels as [string, string, string, string, string, string];
  assert.match(text(idle), /Continue to delivery/);
  assert.match(syncing, /aria-busy="true"/); assert.match(syncing, /role="status"/);
  assert.match(failed, /role="alert"/); assert.match(text(failed), /price in your bag has expired/); assert.match(text(failed), /Try again/);
  assert.match(problems, /<label for="delivery-firstName">First name<\/label>/, "every input has its label");
  assert.match(problems, /aria-invalid="true" aria-describedby="delivery-firstName-problem"/);
  assert.match(text(problems), /Choose a delivery option\./); assert.match(text(problems), /SYNTHETIC flat, \$7\.00/);
  assert.match(text(problems), /Choose how to pay above/); assert.match(problems, /type="submit" class="[^"]*" aria-disabled="true"/);
  assert.match(text(none), /No delivery option is available/); assert.match(none, /aria-disabled="true"/);
  assert.match(text(confirm), /Delivery is set/); assert.match(text(confirm), /Change delivery/);
  const view = text(out.view);
  assert.match(view, /Subtotal \$29\.00 Delivery \$7\.00 Duties and taxes \$0\.00 Total \$36\.00/, "every row is the server summary's");
  assert.doesNotMatch(view, /not set yet/, "no slot once delivery is set");
});
