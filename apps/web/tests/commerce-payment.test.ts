import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { canPay, checkoutPhase, ctokensPhase, orderReadPhase, startPhase } from "../src/components/commerce/payment-model";
import { ATTEMPT_STORAGE_KEY, validTotal, checkoutAttempt, dropAttempt, keepAttempt, keptAttempt, readCartOrder, readCtokensFigures } from "../src/lib/commerce/checkout-client";

// Payments P5b-1 (ADR-0029 D1, D4, D5; Payments-Plan P5). The payment states come only from the server's answers; "Pay N ctokens"
// shows only figures that add up; once a checkout was sent, anything but a confirmed order or a before-payment refusal is "checking",
// and checking again re-sends the same body with the same Idempotency-Key. Rendering runs in a child process (see commerce-cart).
const web = path.resolve(__dirname, "..");
const FIGURES = { totalCtokens: 3900, balanceCtokens: 10000, afterCtokens: 6100, sufficient: true, withinCaps: true };
const QUOTE_ID = "0f8e7d6c-5b4a-4321-8fed-cba987654321";
const TOTAL = { amountMinor: 5400, currency: "usd" };

// ---- model --------------------------------------------------------------------------------------------------------------------

test("payment model: a tender starts in its own phase", () => {
  assert.deepEqual(startPhase("card"), { kind: "card_form_pending" });
  assert.deepEqual(startPhase("ctokens"), { kind: "ctokens_loading" });
});

test("payment model: ctokens figures are shown only when they are the five fields and add up", () => {
  assert.deepEqual(ctokensPhase(200, { ctokens: FIGURES }), { kind: "ctokens_ready", figures: FIGURES });
  const short = { totalCtokens: 3900, balanceCtokens: 1000, afterCtokens: -2900, sufficient: false, withinCaps: true };
  assert.deepEqual(ctokensPhase(200, { ctokens: short }), { kind: "ctokens_insufficient", figures: short });
  assert.deepEqual(ctokensPhase(200, { ctokens: { ...FIGURES, withinCaps: false } }), { kind: "ctokens_over_limit" });
  const unavailable = { kind: "refused", reason: "unavailable" };
  for (const bad of [
    { ...FIGURES, afterCtokens: 6000 }, // does not add up
    { ...FIGURES, sufficient: false }, // flag disagrees with the numbers
    { ...FIGURES, totalCtokens: 0, afterCtokens: 10000 }, // a zero total is never a payable order
    { ...FIGURES, totalCtokens: 39.5, afterCtokens: 9960.5 }, // not whole
    { ...FIGURES, limitCtokens: 5000 }, // an extra field (a limit) is never read
    { totalCtokens: 3900, balanceCtokens: 10000, afterCtokens: 6100, sufficient: true }, // missing withinCaps
  ]) assert.deepEqual(ctokensPhase(200, { ctokens: bad }), unavailable, JSON.stringify(bad));
  assert.deepEqual(ctokensPhase(200, null), unavailable);
  assert.deepEqual(ctokensPhase(200, { ctokens: [FIGURES] }), unavailable);
  assert.deepEqual(ctokensPhase(503, { ctokens: FIGURES }), unavailable, "figures in a non-200 answer are ignored");
  assert.deepEqual(ctokensPhase(401, {}), { kind: "refused", reason: "sign_in" });
  assert.deepEqual(ctokensPhase(422, { error: { code: "COMMERCE_TENDER_UNAVAILABLE" } }), { kind: "tender_unavailable" });
});

test("payment model: only a 201 with a well-formed order id is paid", () => {
  assert.deepEqual(checkoutPhase({ status: 201, body: { order: { orderId: "order_01ABC" } } }), { kind: "paid", orderId: "order_01ABC" });
  for (const answer of [
    { status: 200, body: { order: { orderId: "order_01ABC" } } },
    { status: 201, body: { order: { orderId: "order_01<script>" } } },
    { status: 201, body: { order: { orderId: "cart_01ABC" } } },
    { status: 201, body: {} },
  ]) assert.deepEqual(checkoutPhase(answer), { kind: "checking" }, JSON.stringify(answer));
});

test("payment model: no answer or an answer that may follow a payment step is 'checking', never a failure", () => {
  assert.deepEqual(checkoutPhase(null), { kind: "checking" });
  for (const [status, code] of [
    [503, "COMMERCE_UNAVAILABLE"], [500, undefined], [409, "COMMERCE_IDEMPOTENCY_IN_PROGRESS"], [422, "COMMERCE_CART_NOT_COMPLETABLE"],
    [409, "COMMERCE_CART_NOT_OPEN"], [422, "COMMERCE_STEP_REFUSED"], [418, "COMMERCE_SOMETHING_NEW"],
    [503, "COMMERCE_TENDER_UNAVAILABLE"], // a before-payment code is definite only as a 4xx
  ] as const) assert.deepEqual(checkoutPhase({ status, body: code ? { error: { code } } : "<html>" }), { kind: "checking" }, `${status} ${code}`);
});

test("payment model: a refusal the server gives before any payment step is definite", () => {
  assert.deepEqual(checkoutPhase({ status: 422, body: { error: { code: "COMMERCE_TENDER_UNAVAILABLE" } } }), { kind: "tender_unavailable" });
  for (const code of ["COMMERCE_QUOTE_EXPIRED", "COMMERCE_QUOTE_STALE", "COMMERCE_QUOTE_REJECTED"])
    assert.deepEqual(checkoutPhase({ status: 409, body: { error: { code } } }), { kind: "refused", reason: "quote" });
  assert.deepEqual(checkoutPhase({ status: 409, body: { error: { code: "COMMERCE_TOTAL_CHANGED" } } }), { kind: "refused", reason: "total" }, "M4 S11c: checked before authorization");
  for (const code of ["COMMERCE_AUTH_REQUIRED", "COMMERCE_REAUTH_REQUIRED", "COMMERCE_COMMERCE_SETUP_REQUIRED"])
    assert.deepEqual(checkoutPhase({ status: 401, body: { error: { code } } }), { kind: "refused", reason: "sign_in" });
  for (const code of ["COMMERCE_FORBIDDEN", "COMMERCE_RATE_LIMITED", "COMMERCE_IDEMPOTENCY_CONFLICT", "COMMERCE_NOT_FOUND", "COMMERCE_INVALID_REQUEST"])
    assert.deepEqual(checkoutPhase({ status: 400, body: { error: { code } } }), { kind: "refused", reason: "unavailable" });
});

test("payment model: a re-check is paid or checking, never a refusal that would free a new key", () => {
  for (const [status, code] of [[429, "COMMERCE_RATE_LIMITED"], [401, "COMMERCE_REAUTH_REQUIRED"], [403, "COMMERCE_FORBIDDEN"], [422, "COMMERCE_TENDER_UNAVAILABLE"], [409, "COMMERCE_QUOTE_EXPIRED"]] as const)
    assert.deepEqual(checkoutPhase({ status, body: { error: { code } } }, { recheck: true }), { kind: "checking" }, code);
  assert.deepEqual(checkoutPhase(null, { recheck: true }), { kind: "checking" });
  assert.deepEqual(checkoutPhase({ status: 201, body: { order: { orderId: "order_01ABC" } } }, { recheck: true }), { kind: "paid", orderId: "order_01ABC" });
});

test("payment model: only a ready ctokens confirmation may pay (card waits for P5b-2)", () => {
  assert.equal(canPay({ kind: "ctokens_ready", figures: FIGURES }), true);
  for (const kind of ["card_form_pending", "ctokens_loading", "ctokens_over_limit", "tender_unavailable", "paying", "checking"] as const)
    assert.equal(canPay({ kind } as never), false, kind);
  assert.equal(canPay({ kind: "ctokens_insufficient", figures: FIGURES }), false);
});

// ---- client -------------------------------------------------------------------------------------------------------------------

type Call = { url: string; init: RequestInit };
function fakeFetch(answers: Array<(call: Call) => Response | Promise<Response>>) {
  const calls: Call[] = [];
  const impl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = { url: String(input), init }; calls.push(call);
    const next = answers.shift();
    if (!next) throw new Error(`unexpected call ${call.url}`);
    return next(call);
  }) as typeof fetch;
  return { impl, calls };
}
const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const csrf = json(200, { csrfToken: "csrf-token-value" });

test("checkout client: the write carries CSRF and an Idempotency-Key, and checking again reuses the key and the body", async () => {
  const fake = fakeFetch([csrf, () => { throw new TypeError("network down"); }, csrf, json(201, { order: { orderId: "order_01ABC" } })]);
  const attempt = checkoutAttempt("cart_01ABC", [QUOTE_ID], TOTAL, fake.impl, "key-0001-abcdef");
  assert.equal(attempt.key, "key-0001-abcdef");
  assert.deepEqual(checkoutPhase(await attempt.send()), { kind: "checking" }, "a lost answer is checking");
  assert.deepEqual(checkoutPhase(await attempt.checkAgain()), { kind: "paid", orderId: "order_01ABC" });
  const writes = fake.calls.filter(call => call.init.method === "POST");
  assert.equal(writes.length, 2);
  for (const write of writes) {
    assert.equal(write.url, "/api/v1/commerce/carts/cart_01ABC/checkout");
    const headers = write.init.headers as Record<string, string>;
    assert.equal(headers["idempotency-key"], "key-0001-abcdef");
    assert.equal(headers["x-vynvori-csrf"], "csrf-token-value");
    assert.equal(write.init.body, JSON.stringify({ quoteIds: [QUOTE_ID], expectedTotalMinor: 5400, currencyCode: "usd" }), "the confirmed total rides with every send (M4 S11c)");
    assert.equal(write.init.credentials, "same-origin");
    assert.equal(write.init.redirect, "error");
    assert.equal(write.init.cache, "no-store");
    assert.ok(write.init.signal, "every call has a timeout");
  }
});

test("checkout client: a default key is a fresh UUID the server's key pattern accepts", () => {
  const a = checkoutAttempt("cart_01ABC", [QUOTE_ID], TOTAL, fakeFetch([]).impl), b = checkoutAttempt("cart_01ABC", [QUOTE_ID], TOTAL, fakeFetch([]).impl);
  assert.notEqual(a.key, b.key);
  // packages/commerce/src/commerce-http.ts IDEMPOTENCY_KEY
  for (const key of [a.key, b.key]) assert.match(key, /^[A-Za-z0-9._:-]{8,128}$/);
});

test("checkout client: no CSRF token sends nothing and reads as sign-in (nothing charged)", async () => {
  const fake = fakeFetch([json(401, {})]);
  const answer = await checkoutAttempt("cart_01ABC", [QUOTE_ID], TOTAL, fake.impl).send();
  assert.deepEqual(checkoutPhase(answer), { kind: "refused", reason: "sign_in" });
  assert.equal(fake.calls.filter(call => call.init.method === "POST").length, 0);
});

test("checkout client: a re-check without a CSRF token is unknown (checking), not a sign-in refusal", async () => {
  const fake = fakeFetch([() => { throw new TypeError("blip"); }]);
  const answer = await checkoutAttempt("cart_01ABC", [QUOTE_ID], TOTAL, fake.impl, "key-0001-abcdef").checkAgain();
  assert.equal(answer, null);
  assert.deepEqual(checkoutPhase(answer, { recheck: true }), { kind: "checking" });
});

test("checkout client: a sent attempt survives a reload with the same key, per cart, and holds no amount or token", () => {
  const items = new Map<string, string>();
  const sessionStorage = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), removeItem: (k: string) => void items.delete(k) };
  const scope = globalThis as unknown as { window?: unknown };
  const before = scope.window;
  scope.window = { sessionStorage };
  try {
    const sent = checkoutAttempt("cart_01ABC", [QUOTE_ID], TOTAL, fakeFetch([]).impl, "key-0001-abcdef");
    assert.equal(keepAttempt(sent), true);
    assert.deepEqual(JSON.parse(items.get(ATTEMPT_STORAGE_KEY)!), { cartId: "cart_01ABC", key: "key-0001-abcdef", quoteIds: [QUOTE_ID], total: TOTAL });
    const back = keptAttempt("cart_01ABC", fakeFetch([]).impl);
    assert.equal(back?.key, "key-0001-abcdef");
    assert.deepEqual(back?.quoteIds, [QUOTE_ID]);
    assert.deepEqual(back?.total, TOTAL, "a restored attempt re-sends the identical body");
    assert.equal(keptAttempt("cart_02OTHER", fakeFetch([]).impl), null, "another cart's attempt is not restored");
    dropAttempt("cart_02OTHER");
    assert.ok(items.has(ATTEMPT_STORAGE_KEY), "dropping another cart leaves this one");
    for (const bad of ['{"cartId":"cart_01ABC","key":"x","quoteIds":["' + QUOTE_ID + '"],"total":{"amountMinor":5400,"currency":"usd"}}', '{"cartId":"cart_01ABC","key":"key-0001-abcdef","quoteIds":["../x"],"total":{"amountMinor":5400,"currency":"usd"}}', "not json"]) {
      items.set(ATTEMPT_STORAGE_KEY, bad);
      assert.equal(keptAttempt("cart_01ABC", fakeFetch([]).impl), null, bad);
    }
    items.set(ATTEMPT_STORAGE_KEY, JSON.stringify({ cartId: "cart_01ABC", key: "key-0001-abcdef", quoteIds: [QUOTE_ID] }));
    assert.equal(keptAttempt("cart_01ABC", fakeFetch([]).impl), null, "an attempt kept without its confirmed total is not restored");
    items.set(ATTEMPT_STORAGE_KEY, JSON.stringify({ cartId: "cart_01ABC", key: "key-0001-abcdef", quoteIds: [QUOTE_ID], total: TOTAL }));
    dropAttempt("cart_01ABC");
    assert.equal(items.has(ATTEMPT_STORAGE_KEY), false);
  } finally { scope.window = before; }
});

test("checkout client: the confirmed total has the server's bounds; an invalid one sends nothing", async () => {
  for (const ok of [{ amountMinor: 0, currency: "usd" }, { amountMinor: 999_999_999_999, currency: "eur" }]) assert.equal(validTotal(ok), true);
  for (const bad of [null, {}, { amountMinor: -1, currency: "usd" }, { amountMinor: 1.5, currency: "usd" }, { amountMinor: 1e12, currency: "usd" }, { amountMinor: 100, currency: "USD" }, { amountMinor: "100", currency: "usd" }])
    assert.equal(validTotal(bad), false, JSON.stringify(bad));
  const fake = fakeFetch([]);
  assert.equal(await checkoutAttempt("cart_01ABC", [QUOTE_ID], { amountMinor: -1, currency: "usd" }, fake.impl).send(), null);
  assert.equal(fake.calls.length, 0);
});

test("checkout client: it calls only the same-origin commerce BFF and the CSRF route (security-smoke allowlist pin)", () => {
  const source = readFileSync(path.join(web, "src/lib/commerce/checkout-client.ts"), "utf8");
  const targets = [...source.matchAll(/call\(\s*(`[^`]*`|"[^"]*")/g)].map(match => match[1]);
  assert.deepEqual(targets.sort(), ['"/api/auth/csrf"', "`/api/v1/commerce/carts/${cartId}/checkout`", "`/api/v1/commerce/carts/${cartId}/ctokens-balance`", "`/api/v1/commerce/carts/${cartId}/order`"]);
  assert.equal([...source.matchAll(/fetchImpl\(/g)].length, 1, "one network call site, inside call()");
  assert.doesNotMatch(source, /https?:\/\/|new URL\(|location\./, "no absolute or computed origin");
  assert.match(source, /credentials: "same-origin", redirect: "error"/);
});

test("checkout client: a malformed cart id makes no call", async () => {
  const fake = fakeFetch([]);
  assert.equal(await checkoutAttempt("../admin", [QUOTE_ID], TOTAL, fake.impl).send(), null);
  assert.equal(await readCtokensFigures("cart_1/../../x", fake.impl), null);
  assert.equal(await readCartOrder("cart_1/../../x", fake.impl), null);
  assert.equal(fake.calls.length, 0);
});

test("checkout client: the ctokens read is a same-origin GET of the BFF route, and a non-JSON body reads as unknown", async () => {
  const fake = fakeFetch([() => new Response("<html>", { status: 200 })]);
  const answer = await readCtokensFigures("cart_01ABC", fake.impl);
  assert.equal(fake.calls[0]!.url, "/api/v1/commerce/carts/cart_01ABC/ctokens-balance");
  assert.equal(fake.calls[0]!.init.method, "GET");
  assert.deepEqual(answer, { status: 200, body: null });
  assert.deepEqual(ctokensPhase(answer!.status, answer!.body), { kind: "refused", reason: "unavailable" });
});

test("P5b-3 order read: a same-origin GET with no CSRF token or idempotency key, read by orderReadPhase", async () => {
  const fake = fakeFetch([json(200, { order: { orderId: "order_01ABC" } })]);
  const answer = await readCartOrder("cart_01ABC", fake.impl);
  assert.equal(fake.calls.length, 1, "one call: no CSRF fetch for a read");
  assert.equal(fake.calls[0]!.url, "/api/v1/commerce/carts/cart_01ABC/order");
  assert.equal(fake.calls[0]!.init.method, "GET");
  assert.equal(fake.calls[0]!.init.body, undefined);
  assert.equal(fake.calls[0]!.init.headers, undefined, "no idempotency key, no CSRF header");
  assert.equal(fake.calls[0]!.init.credentials, "same-origin");
  assert.equal(fake.calls[0]!.init.redirect, "error");
  assert.deepEqual(orderReadPhase(answer), { kind: "paid", orderId: "order_01ABC" });
});

test("P5b-3 order read: only a 200 naming a well-formed order id is paid; everything else stays checking (null), never a refusal", () => {
  assert.deepEqual(orderReadPhase({ status: 200, body: { order: { orderId: "order_01ABC_x" } } }), { kind: "paid", orderId: "order_01ABC_x" });
  for (const answer of [
    null, { status: 200, body: { order: null } }, { status: 200, body: {} }, { status: 200, body: null }, { status: 200, body: "order_01ABC" },
    { status: 200, body: { order: { orderId: "cart_01ABC" } } }, { status: 200, body: { order: { orderId: "order_../x" } } }, { status: 200, body: { order: { orderId: 7 } } },
    { status: 201, body: { order: { orderId: "order_01ABC" } } }, { status: 404, body: { error: { code: "COMMERCE_NOT_FOUND" } } },
    { status: 401, body: { error: { code: "COMMERCE_AUTH_REQUIRED" } } }, { status: 429, body: { error: { code: "COMMERCE_RATE_LIMITED" } } }, { status: 503, body: null },
  ]) assert.equal(orderReadPhase(answer), null, JSON.stringify(answer));
});

test("P5b-3 hook: a kept attempt reads the order on load, and every check-again reads it before re-sending the same attempt", () => {
  const source = readFileSync(path.join(web, "src/components/commerce/payment-panel.tsx"), "utf8");
  const restore = source.slice(source.indexOf("keptAttempt(cartId, doFetch)"), source.indexOf("if (!cartId || !tender || !doFetch)"));
  assert.match(restore, /readCartOrder\(kept\.cartId, doFetch\)/, "a reload with a kept attempt reads the order");
  assert.match(restore, /attempt\.current === kept && !busy\.current/, "the load read applies only while the same attempt is kept and idle");
  assert.doesNotMatch(restore, /\.send\(|\.checkAgain\(|confirm\(/, "the load read never sends or confirms anything");
  const again = source.slice(source.indexOf("const checkAgain = useCallback"), source.indexOf("if (!phase) return null;"));
  const reads = [...again.matchAll(/await foundOrder\(current\)/g)].map(match => match.index!);
  assert.equal(reads.length, 1, "only the re-send path reads the order; with the card form open the intent decides (a charge is never hidden)");
  assert.ok(reads[0]! > again.indexOf("card.check()"), "the card-intent path has no order read");
  assert.ok(reads[0]! < again.indexOf("current.checkAgain()"), "checking: the order read comes before re-sending");
  const found = source.slice(source.indexOf("const foundOrder = useCallback"), source.indexOf("/** Runs one step"));
  assert.doesNotMatch(found, /attempt\.current = null|cardStarted\.current = false/, "a found order never releases the attempt for a new payment");
});

// ---- rendering ----------------------------------------------------------------------------------------------------------------

const RENDER = `
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
const { PaymentPanel } = await import(${JSON.stringify(path.join(web, "src/components/commerce/payment-panel.tsx"))});
const { CartStateView } = await import(${JSON.stringify(path.join(web, "src/components/commerce/cart-view.tsx"))});
const { panels, views } = JSON.parse(process.argv[1]);
const noop = () => {};
process.stdout.write(JSON.stringify({
  panels: panels.map(phase => renderToStaticMarkup(createElement(PaymentPanel, { phase, onCheckAgain: noop }))),
  views: views.map(([state, tender, phase, payable]) => renderToStaticMarkup(createElement(CartStateView, { state, tender, payment: phase ? { phase, pay: noop, checkAgain: noop, payable } : null }))),
}));
`;
function render(input: { panels: unknown[]; views: [unknown, string | null, unknown, boolean][] }): { panels: string[]; views: string[] } {
  return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", RENDER, JSON.stringify(input)], { cwd: web, env: { ...process.env, NODE_OPTIONS: "" }, encoding: "utf8" }));
}
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

test("PaymentPanel: each phase says what happened; refusals say nothing was charged; checking never says failed", () => {
  const { panels } = render({ panels: [
    { kind: "card_form_pending" }, { kind: "ctokens_loading" }, { kind: "ctokens_ready", figures: FIGURES },
    { kind: "ctokens_insufficient", figures: { totalCtokens: 3900, balanceCtokens: 1000, afterCtokens: -2900, sufficient: false, withinCaps: true } },
    { kind: "ctokens_over_limit" }, { kind: "tender_unavailable" }, { kind: "paying" }, { kind: "checking" }, { kind: "paid", orderId: "order_01ABC" },
    { kind: "refused", reason: "quote" }, { kind: "refused", reason: "sign_in" }, { kind: "refused", reason: "unavailable" }, { kind: "refused", reason: "total" },
  ], views: [] });
  const [card, loading, ready, short, over, tender, paying, checking, paid, quote, signIn, unavailable, total] = panels.map(text);
  assert.match(total!, /total changed since you confirmed it/);
  assert.match(card!, /Card payment is not connected yet/);
  assert.match(loading!, /Reading your ctokens balance/);
  assert.match(ready!, /This order 3,900 ctokens/); assert.match(ready!, /Your balance 10,000 ctokens/); assert.match(ready!, /After paying 6,100 ctokens/);
  assert.match(short!, /not enough/); assert.doesNotMatch(short!, /After paying/, "a negative after-balance is never shown");
  assert.match(over!, /over the ctokens spending limit/); assert.doesNotMatch(over!, /\d/, "the limit value is never shown");
  assert.match(tender!, /Nothing was charged/);
  assert.match(paying!, /Keep this page open/);
  assert.match(checking!, /We are checking your payment/); assert.match(checking!, /Check again/); assert.doesNotMatch(checking!, /fail|try again|error/i);
  assert.match(paid!, /order_01ABC/);
  for (const refused of [quote, signIn, unavailable, total]) assert.match(refused!, /Nothing was charged/);
  for (const html of panels) assert.match(html, /role="status"/, "every phase is announced");
});

test("CartStateView: Pay N ctokens is live only for a payable ready confirmation; otherwise Place order stays aria-disabled", () => {
  const line = { quote: { schemaVersion: "commerce-quote-view.v1", quoteId: QUOTE_ID, storefrontId: "vynvori", compositionVersionId: QUOTE_ID, medusaVariantId: "variant_test", zones: ["front"], currency: "usd", components: [], unitPriceMinor: 2900, quantity: 1, profileStatus: "sandbox_quote_only", issuedAt: "2026-12-06T11:50:00.000Z", expiresAt: "2026-12-06T12:10:00.000Z" }, compositionId: "1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d", lineId: null, sizeLabel: "L" };
  const ready = { kind: "ready", lines: [line], subtotal: { amountMinor: 2900, currency: "usd" }, sandbox: true, tenders: ["card", "ctokens"], checkout: "allowed" };
  const { views } = render({ panels: [], views: [
    [ready, "ctokens", { kind: "ctokens_ready", figures: FIGURES }, true],
    [ready, "ctokens", { kind: "ctokens_ready", figures: FIGURES }, false],
    [ready, "ctokens", { kind: "checking" }, false],
    [ready, "card", { kind: "card_form_pending" }, false],
    [{ ...ready, checkout: "no_delivery" }, "ctokens", { kind: "ctokens_ready", figures: FIGURES }, true],
    [ready, "ctokens", null, false],
  ] });
  const [live, spent, checking, card, noDelivery, none] = views;
  assert.match(text(live!), /Pay 3,900 ctokens/); assert.doesNotMatch(live!, /aria-disabled/);
  for (const [name, html] of Object.entries({ spent, checking, card, noDelivery, none })) {
    assert.match(html!, /aria-disabled="true"[^>]*>Place order/, name);
    assert.doesNotMatch(text(html!), /Pay 3,900 ctokens/, name);
  }
  assert.match(text(checking!), /Your payment is in progress/);
  assert.match(text(checking!), /We are checking your payment/);
  assert.match(text(noDelivery!), /Delivery options for your region are not set up yet/);
});

test("payment code defines no limit, rate, price, provider id or secret, and never calls Medusa or relics from the browser", () => {
  for (const file of ["src/components/commerce/payment-model.ts", "src/lib/commerce/checkout-client.ts", "src/components/commerce/payment-panel.tsx"]) {
    const source = readFileSync(path.join(web, file), "utf8");
    assert.doesNotMatch(source, /pp_|stripe|relics|\/store\/|sk_|pk_|client_secret|cardClientSecret/i, file);
    if (!file.endsWith("checkout-client.ts")) assert.doesNotMatch(source, /sessionStorage/, `${file}: only the client keeps the sent attempt`);
  }
});
