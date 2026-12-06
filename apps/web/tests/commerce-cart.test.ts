import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { BAG_STORAGE_KEY, EMPTY_BAG, TENDERS, deriveCartState, failureFrom, formatMoney, parseBag, shortVersion, type Bag, type BagLine, type CartCapabilities } from "../src/components/commerce/cart-model";
import { cartCapabilities } from "../src/components/commerce/cart-capabilities";

// M4 S11 (ADR-0030, plan S11). The closed gate keeps /cart exactly the preview and /checkout a 404; the open cart's every state is
// derived from the server's answers and the bag, money the server has not supplied stays a slot, and a placed order discloses the
// QA hold. Rendering runs in a child process without the react-server condition (react-dom/server and next/link need it off).
const web = path.resolve(__dirname, "..");
const read = (file: string) => readFileSync(path.join(web, file), "utf8");
const NOW = Date.parse("2026-12-06T12:00:00.000Z");

function quote(over: Partial<Record<string, unknown>> = {}) {
  return {
    schemaVersion: "commerce-quote-view.v1", quoteId: "q_test_1", storefrontId: "vynvori",
    compositionVersionId: "0f8e7d6c-5b4a-4321-8fed-cba987654321", medusaVariantId: "variant_test", zones: ["back", "front"], currency: "usd",
    components: [{ kind: "garment_unit", policyLineId: "synthetic.unit", zoneId: null, amountMinor: 1200 }, { kind: "extra_zone", policyLineId: "synthetic.zone", zoneId: "back", amountMinor: 300 }],
    unitPriceMinor: 1500, quantity: 1, profileStatus: "sandbox_quote_only",
    issuedAt: "2026-12-06T11:50:00.000Z", expiresAt: "2026-12-06T12:10:00.000Z", ...over,
  };
}
const COMPOSITION = "1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d";
const bagJson = (lines: unknown[], extra: Record<string, unknown> = {}) => JSON.stringify({ cartId: "cart_test", lines, orderId: null, ...extra });
const bagOf = (...quotes: ReturnType<typeof quote>[]): Bag => parseBag(bagJson(quotes.map(q => ({ quote: q, compositionId: COMPOSITION, lineId: null, sizeLabel: "L" }))), "vynvori");
const OPEN: CartCapabilities = { regionReady: true, priceReady: true, shippingReady: true, tenders: ["card", "ctokens"] };

// ---- closed gate --------------------------------------------------------------------------------------------------------------

/** Digests of the original /cart page's element tree (before S11), per brand. The closed cart must render exactly this. */
const PREVIEW_GOLDEN: Record<string, string> = {
  vynvori: "de64dacb15babeea9be0ae3a76fc01fd13c9ba975657a93d6cfb01c2eb3abfec",
  memeskins: "743f357076cf52c0261d58ea335402872b09dae74c652e99ac27f4f1279f5ca9",
};
const WALK = `
import { createHash } from "node:crypto";
import { Fragment, createElement, isValidElement } from "react";
const expand = node => {
  if (node === null || node === undefined || typeof node === "boolean") return [];
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (Array.isArray(node)) return node.flatMap(expand);
  if (!isValidElement(node)) return [];
  const { type, props } = node;
  if (type === Fragment) return expand(props.children);
  if (typeof type === "function") return expand(type(props));
  const { children, ...rest } = props;
  return [{ tag: String(type), props: rest, kids: expand(children) }];
};
const { CartPreview } = await import(${JSON.stringify(path.join(web, "src/components/commerce/cart-preview.tsx"))});
process.stdout.write(createHash("sha256").update(JSON.stringify(expand(createElement(CartPreview)))).digest("hex"));
`;

for (const brand of Object.keys(PREVIEW_GOLDEN)) test(`cart closed (${brand}): the preview renders the original page's tree exactly`, () => {
  const digest = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", WALK], { cwd: web, env: { ...process.env, BRAND: brand, NODE_OPTIONS: "" }, encoding: "utf8" });
  assert.equal(digest, PREVIEW_GOLDEN[brand]);
});

test("cart closed: no capabilities while the D14 gate is closed (no env, production, or flags off)", () => {
  assert.equal(cartCapabilities({}), null);
  assert.equal(cartCapabilities({ VERCEL_ENV: "production" }), null);
});

test("cart and checkout pages: closed gate -> preview and notFound; read per request; open path only through the server's capabilities", () => {
  const cart = read("src/app/cart/page.tsx"), checkout = read("src/app/checkout/page.tsx");
  assert.match(cart, /^export const dynamic = "force-dynamic";$/m);
  assert.match(cart, /capabilities \? <CartView capabilities=\{capabilities\} storefrontId=\{activeBrand\(\)\.id\} \/> : <CartPreview \/>/);
  assert.match(checkout, /^export const dynamic = "force-dynamic";$/m);
  assert.match(checkout, /if \(!capabilities\) notFound\(\);/);
  for (const source of [cart, checkout]) assert.match(source, /privatePageMetadata\(/, "cart and checkout stay noindex");
});

// ---- the model ----------------------------------------------------------------------------------------------------------------

test("deriveCartState: precedence placed > sign-in > unavailable > empty > region > price > expiry > ready", () => {
  const bag = bagOf(quote());
  assert.deepEqual(deriveCartState({ bag: { ...bag, orderId: "order_1" }, capabilities: OPEN, failure: "UNAVAILABLE", now: NOW }), { kind: "order_placed", orderId: "order_1" });
  for (const reason of ["AUTH_REQUIRED", "REAUTH_REQUIRED", "COMMERCE_SETUP_REQUIRED"] as const)
    assert.deepEqual(deriveCartState({ bag, capabilities: OPEN, failure: reason, now: NOW }), { kind: "sign_in", reason });
  assert.deepEqual(deriveCartState({ bag, capabilities: OPEN, failure: "RATE_LIMITED", now: NOW }), { kind: "unavailable", retryable: true });
  assert.deepEqual(deriveCartState({ bag, capabilities: OPEN, failure: "DISABLED", now: NOW }), { kind: "unavailable", retryable: false });
  assert.deepEqual(deriveCartState({ bag: EMPTY_BAG, capabilities: { ...OPEN, regionReady: false }, failure: null, now: NOW }), { kind: "empty" });
  assert.equal(deriveCartState({ bag, capabilities: { ...OPEN, regionReady: false, priceReady: false }, failure: null, now: NOW }).kind, "region_unavailable");
  assert.equal(deriveCartState({ bag, capabilities: { ...OPEN, priceReady: false }, failure: null, now: NOW }).kind, "price_unavailable");
  assert.equal(deriveCartState({ bag, capabilities: OPEN, failure: "NOT_CONFIGURED", now: NOW }).kind, "price_unavailable");
  assert.deepEqual(deriveCartState({ bag, capabilities: OPEN, failure: null, now: Date.parse("2026-12-06T12:10:00.000Z") }), { kind: "quote_expired", lines: bag.lines, expired: ["q_test_1"] });
  assert.equal(deriveCartState({ bag, capabilities: OPEN, failure: null, now: Date.parse("2026-12-06T12:10:00.000Z") - 1 }).kind, "ready", "live until expiresAt");
  assert.deepEqual(deriveCartState({ bag, capabilities: OPEN, failure: "QUOTE_REJECTED", now: NOW }), { kind: "quote_expired", lines: bag.lines, expired: ["q_test_1"] });
});

test("deriveCartState: ready sums the quotes' own prices; mixed currencies give no subtotal; checkout waits for delivery and tenders", () => {
  const two = bagOf(quote(), quote({ quoteId: "q_test_2", components: [{ kind: "garment_unit", policyLineId: "synthetic.unit", zoneId: null, amountMinor: 900 }], unitPriceMinor: 900, zones: ["front"], profileStatus: "approved" }));
  const ready = deriveCartState({ bag: two, capabilities: OPEN, failure: null, now: NOW });
  assert.equal(ready.kind, "ready");
  if (ready.kind !== "ready") return;
  assert.deepEqual(ready.subtotal, { amountMinor: 2400, currency: "usd" });
  assert.equal(ready.sandbox, true);
  assert.equal(ready.checkout, "allowed");
  assert.deepEqual(ready.tenders, ["card", "ctokens"]);
  const mixed = bagOf(quote(), quote({ quoteId: "q_test_3", currency: "aud" }));
  const state = deriveCartState({ bag: mixed, capabilities: OPEN, failure: null, now: NOW });
  assert.equal(state.kind === "ready" && state.subtotal, null);
  const noShip = deriveCartState({ bag: two, capabilities: { ...OPEN, shippingReady: false }, failure: null, now: NOW });
  assert.equal(noShip.kind === "ready" && noShip.checkout, "no_delivery");
  const noTender = deriveCartState({ bag: two, capabilities: { ...OPEN, tenders: [] }, failure: null, now: NOW });
  assert.equal(noTender.kind === "ready" && noTender.checkout, "no_tender");
  const unknown = deriveCartState({ bag: two, capabilities: { ...OPEN, tenders: ["stripe" as never] }, failure: null, now: NOW });
  assert.equal(unknown.kind === "ready" && unknown.checkout, "no_tender", "a tender outside card | ctokens is dropped");
  assert.deepEqual(TENDERS, ["card", "ctokens"]);
  const huge = bagOf(quote({ components: [{ kind: "garment_unit", policyLineId: "synthetic.unit", zoneId: null, amountMinor: Number.MAX_SAFE_INTEGER }], unitPriceMinor: Number.MAX_SAFE_INTEGER }),
    quote({ quoteId: "q_huge_2", components: [{ kind: "garment_unit", policyLineId: "synthetic.unit", zoneId: null, amountMinor: Number.MAX_SAFE_INTEGER }], unitPriceMinor: Number.MAX_SAFE_INTEGER }));
  const overflow = deriveCartState({ bag: huge, capabilities: OPEN, failure: null, now: NOW });
  assert.equal(overflow.kind === "ready" && overflow.subtotal, null, "an unsafe sum is no subtotal");
});

test("failureFrom: only known COMMERCE_ codes; everything else is UNAVAILABLE", () => {
  assert.equal(failureFrom({ error: { code: "COMMERCE_QUOTE_EXPIRED" } }), "QUOTE_EXPIRED");
  assert.equal(failureFrom({ error: { code: "COMMERCE_AUTH_REQUIRED" } }), "AUTH_REQUIRED");
  for (const body of [null, "x", {}, { error: "COMMERCE_QUOTE_EXPIRED" }, { error: { code: 7 } }, { error: { code: "QUOTE_EXPIRED" } }, { error: { code: "COMMERCE_SOMETHING_NEW" } }])
    assert.equal(failureFrom(body), "UNAVAILABLE");
});

test("formatMoney: fraction digits come from the currency; shortVersion is eight hex characters", () => {
  assert.equal(formatMoney({ amountMinor: 2400, currency: "usd" }), "$24.00");
  assert.equal(formatMoney({ amountMinor: 2400, currency: "jpy" }), "¥2,400");
  assert.equal(shortVersion("0f8e7d6c-5b4a-4321-8fed-cba987654321"), "0f8e7d6c");
});

test("parseBag: untrusted storage is re-validated, brand-checked, deduplicated and never repaired", () => {
  assert.equal(BAG_STORAGE_KEY, "vynvori.bag.v1");
  for (const raw of [null, "", "{", "[]", "7", "null"]) assert.deepEqual(parseBag(raw, "vynvori"), EMPTY_BAG);
  const good = { quote: quote(), compositionId: COMPOSITION, lineId: "item_1", sizeLabel: "XL" };
  const bag = parseBag(bagJson([good, good, { ...good, quote: quote({ quoteId: "q_other", storefrontId: "memeskins" }) },
    { ...good, quote: quote({ quoteId: "q_bad", unitPriceMinor: 1 }) }, { ...good, quote: { ...quote({ quoteId: "q_extra" }), ownerId: "u" } },
    { ...good, quote: quote({ quoteId: "q_comp" }), compositionId: "../../admin" }], { orderId: "order_1" }), "vynvori");
  assert.deepEqual(bag.lines.map(line => line.quote.quoteId), ["q_test_1"]);
  assert.equal(bag.orderId, null, "a stored order id is ignored: only the server's answer may show a placed order");
  assert.equal(bag.lines[0]!.lineId, "item_1");
  const odd = parseBag(bagJson([{ ...good, lineId: "a/b", sizeLabel: "<b>" }], { cartId: "cart/../x" }), "vynvori");
  assert.equal(odd.cartId, null);
  assert.equal(odd.lines[0]!.lineId, null); assert.equal(odd.lines[0]!.sizeLabel, null);
  assert.equal(parseBag(bagJson(Array.from({ length: 60 }, (_, i) => ({ ...good, quote: quote({ quoteId: `q_${i}` }) }))), "vynvori").lines.length, 50);
});

// ---- component states (rendered) -----------------------------------------------------------------------------------------------

const RENDER = `
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
const { CartStateView } = await import(${JSON.stringify(path.join(web, "src/components/commerce/cart-view.tsx"))});
const states = JSON.parse(process.argv[1]);
process.stdout.write(JSON.stringify(states.map(([state, tender]) => renderToStaticMarkup(createElement(CartStateView, { state, tender })))));
`;
function render(...states: [unknown, string | null][]): string[] {
  return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", RENDER, JSON.stringify(states)], { cwd: web, env: { ...process.env, NODE_OPTIONS: "" }, encoding: "utf8" })) as string[];
}
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

test("CartStateView: every state renders its notice; unset money stays a slot; Place order is never enabled", () => {
  const bag = bagOf(quote());
  const lines: readonly BagLine[] = bag.lines;
  const ready = deriveCartState({ bag, capabilities: OPEN, failure: null, now: NOW });
  const [empty, signIn, unavailable, region, price, expired, readyNone, readyCard, noTender] = render(
    [{ kind: "empty" }, null], [{ kind: "sign_in", reason: "REAUTH_REQUIRED" }, null], [{ kind: "unavailable", retryable: false }, null],
    [{ kind: "region_unavailable", lines }, null], [{ kind: "price_unavailable", lines }, null], [{ kind: "quote_expired", lines, expired: ["q_test_1"] }, null],
    [ready, null], [ready, "card"], [{ ...ready, tenders: [], checkout: "no_tender" }, null]);
  assert.match(text(empty!), /Nothing here yet\./);
  assert.match(text(signIn!), /needs to be confirmed again/);
  assert.match(text(unavailable!), /unavailable right now/);
  assert.doesNotMatch(unavailable!, /Try again/, "a non-retryable failure offers no retry");
  assert.match(text(region!), /not available in your region yet/);
  assert.match(text(price!), /Prices are unavailable right now/);
  assert.match(text(expired!), /This price has expired\. Open your proof again/);
  for (const html of [empty, signIn, unavailable, region, price, expired, readyNone, readyCard, noTender]) {
    assert.match(html!, /<button[^>]*aria-disabled="true"[^>]*>Place order<\/button>/, "Place order stays disabled in S11 (aria-disabled, focusable)");
    assert.doesNotMatch(html!, /<button[^>]* disabled=""/, "no natively disabled button: it would leave the tab order");
    assert.match(html!, /<span aria-hidden="true">\[ rate and estimate \]<\/span><span class="sr-only">rate and estimate: not set yet<\/span>/);
    assert.match(text(html!), /wording to come: not set yet/);
    assert.match(text(html!), /total: not set yet/);
    assert.match(text(html!), /checked by a person against your approved proof before it is printed/);
    assert.doesNotMatch(html!, /variant_test|medusa|stripe|pi_|cus_/i, "no Medusa or provider id reaches the page");
  }
  assert.match(text(readyNone!), /Subtotal \$15\.00/);
  assert.match(text(readyNone!), /Sandbox checkout: a test payment only/);
  assert.match(text(readyNone!), /Size L/);
  assert.match(text(readyNone!), /Print zones back, front/);
  assert.match(text(readyNone!), /Version 0f8e7d6c/);
  assert.match(readyNone!, /href="\/customize\/1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d\/review\?versionId=0f8e7d6c-5b4a-4321-8fed-cba987654321"/);
  assert.match(text(readyNone!), /Choose how to pay\./);
  assert.match(readyNone!, /<legend[^>]*>Pay with<\/legend>/);
  assert.match(readyCard!, /<input type="radio" name="tender" checked="" value="card"/);
  assert.match(text(readyCard!), /Placing an order is not connected yet\./);
  assert.match(text(noTender!), /Pay with: \[ payment methods \] payment methods: not set yet/);
  assert.match(text(price!), /Subtotal \[ price \] price: not set yet/);
  for (const html of [region, price, expired]) assert.doesNotMatch(text(html!), /\$\s?\d/, "no price shows unless the bag is ready and the quote is live");
  assert.match(text(readyNone!), /Price \$15\.00/);
  for (const html of [signIn, unavailable]) assert.doesNotMatch(text(html!), /Nothing here yet/, "a bag that cannot be read is not called empty");
  assert.match(readyNone!, /aria-label="View the approved proof, version 0f8e7d6c"/);
  assert.doesNotMatch(readyNone!, /role="(status|note)"/);
  const [stale] = render([{ ...ready, tenders: ["ctokens"] }, "card"]);
  assert.doesNotMatch(stale!, /checked=""/, "a choice the server no longer offers is not kept");
  assert.match(text(stale!), /Choose how to pay\./);
});

test("CartStateView: a placed order discloses the QA hold and shows only the order reference", () => {
  const [placed] = render([{ kind: "order_placed", orderId: "order_01TEST" }, null]);
  assert.match(text(placed!), /ORDER PLACED\./);
  assert.match(text(placed!), /order reference is order_01TEST/);
  assert.match(text(placed!), /Paid is not approved to print\. A person checks your order against the proof you approved before anything is printed/);
  assert.doesNotMatch(placed!, /Place order/);
});

// ---- static boundaries ---------------------------------------------------------------------------------------------------------

test("commerce components: no provider id, no network call, no invented money", () => {
  const dir = path.join(web, "src/components/commerce");
  const files = readdirSync(dir).filter(name => /\.(ts|tsx)$/.test(name));
  assert.deepEqual(files.sort(), ["card-form.tsx", "cart-capabilities.ts", "cart-flow.ts", "cart-model.ts", "cart-preview.tsx", "cart-styled.tsx", "cart-sync.ts", "cart-view.tsx", "delivery-panel.tsx", "payment-model.ts", "payment-panel.tsx"]);
  for (const name of files) {
    const source = readFileSync(path.join(dir, name), "utf8").replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, "");
    assert.doesNotMatch(source, /stripe|paypal|medusa_|\/store\/|\/admin\/|MEDUSA_BACKEND|publishable/i, `${name}: no provider or Medusa endpoint`);
    assert.doesNotMatch(source, new RegExp(["dangerously" + "SetInnerHTML", "innerHTML", "local" + "Storage", "document\\.cookie", "fet" + "ch\\s*\\(", "XMLHttpRequest", "sendBeacon"].join("|")), `${name}: no raw HTML, persistent storage or network call`);
    if (name !== "cart-preview.tsx") assert.doesNotMatch(source, /\$\s?\d|\b\d{3,}\s*(?:usd|aud)\b|amountMinor:\s*\d/i, `${name}: no literal price`);
  }
  const view = read("src/components/commerce/cart-view.tsx");
  assert.match(view, /deriveCartState\(\{ bag, capabilities, failure: null, now \}\)/);
  assert.match(view, /if \(!bag\) return <section className="bag-page" aria-labelledby="bag-h" aria-busy="true">/, "a busy page, never the empty bag, until storage is read");
  assert.match(read("src/components/commerce/cart-capabilities.ts"), /^import "server-only";$/m);
  // M4 S11b-2: delivery options now have a server source (Medusa, S11b), so delivery is offered wherever the region is set; tenders stay empty.
  assert.match(read("src/components/commerce/cart-capabilities.ts"), /shippingReady: parseQuoteConfig\(env, storefrontId, true\)\?\.medusaRegionId !== undefined,\n\s*tenders: Object\.freeze\(\[\]\),/);
});
