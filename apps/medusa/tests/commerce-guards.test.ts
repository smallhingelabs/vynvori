import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import { lineMetadataFor, type SignedQuote } from "../src/workflows/vynvori/personalized-line-rules";
import { signQuote, type QuoteSignedFields } from "../src/commerce/commerce-quote-core";
import {
  amountMinor, brandChannelsOf, carriesKey, carriesReleaseMarker, completionProofOf, fulfilmentReleased, isGuarded, optionalPersonalizationSettings, parseReleaseMarker, RELEASE_MARKER_KEY,
} from "../src/workflows/vynvori/commerce-guards";
import { PERSONALIZATION_SETTINGS_KEY, resolvePersonalizationSettings, type PersonalizationSettings } from "../src/workflows/vynvori/personalization-settings";
import { guardCartCompletion, guardFulfilment } from "../src/workflows/hooks/vynvori-commerce-guards";
import { CROSS_CHANNEL_LEAK_ROUTES, foundationBoundary, releaseMarkerWriteGuard } from "../src/api/middlewares";

// SYNTHETIC values only (M4 S6).
const ring = { signingKeyId: "k-a", keys: new Map([["k-a", randomBytes(32)]]) };
const settings = (over: Partial<PersonalizationSettings> = {}): PersonalizationSettings => ({
  channelForStorefront: new Map([["vynvori", "sc_SYN"]]), sandbox: true, keyRing: ring, lockTimeoutSeconds: 5, lockTtlSeconds: 30, ...over,
});
type Graph = (config: { entity: string; fields: string[]; filters: Record<string, unknown> }) => Promise<{ data: unknown[] }>;
const container = (registered: unknown, graph: Graph = async () => ({ data: [] })) => ({
  resolve<T>(key: string, options?: { allowUnregistered?: boolean }): T {
    if (key === PERSONALIZATION_SETTINGS_KEY) { if (registered === undefined && !options?.allowUnregistered) throw new Error("unregistered"); return registered as T; }
    if (key === "query") return { graph } as T;
    throw new Error(`unexpected ${key}`);
  },
});
const marker = (over: Record<string, unknown> = {}) => ({ [RELEASE_MARKER_KEY]: { schemaVersion: "vynvori-release.v1", releasedLineIds: ["ordli_1"], qaDecisionId: "qa_SYN", releasedAt: "2026-12-06T09:00:00.000Z", ...over } });
const refused = (promise: Promise<unknown>, pattern: RegExp) => assert.rejects(promise, (error: Error) => pattern.test(error.message));

test("settings fail closed: absent, partial or invalid settings never resolve", () => {
  assert.throws(() => resolvePersonalizationSettings(container(undefined)), /not available/);
  for (const bad of [{}, settings({ channelForStorefront: new Map() }), settings({ lockTimeoutSeconds: 0 }), settings({ lockTtlSeconds: 1.5 }),
    { ...settings(), sandbox: "yes" }, { ...settings(), keyRing: null }]) assert.throws(() => resolvePersonalizationSettings(container(bad)), /not available/);
  assert.equal(resolvePersonalizationSettings(container(settings())).sandbox, true);
  assert.equal(optionalPersonalizationSettings(container(undefined)), null, "absent settings: no brand channels");
  assert.throws(() => optionalPersonalizationSettings(container({ sandbox: true })), /not available/, "registered but invalid is never 'no brands'");
});

test("a snapshot is guarded by a personalized line anywhere or by a brand channel", () => {
  const brands = brandChannelsOf(settings());
  assert.equal(isGuarded({ sales_channel_id: "sc_OTHER", items: [{ metadata: { vynvori: "personalized-line.v1" } }] }, new Set()), true);
  assert.equal(isGuarded({ sales_channel_id: "sc_SYN", items: [] }, brands), true);
  assert.equal(isGuarded({ sales_channel_id: "sc_OTHER", items: [{ metadata: { vynvori: "other" } }, { metadata: null }] }, brands), false);
  assert.equal(isGuarded({ sales_channel_id: null, items: null }, brands), false);
  assert.deepEqual([...brandChannelsOf(null)], []);
});

test("the completion proof must be fully formed", () => {
  const proof = { quotes: [], customerId: "cus_SYN", ownerUserId: "own", publishableChannelIds: ["sc_SYN"], expectedTotalMinor: 5144, currencyCode: "usd" };
  assert.deepEqual(completionProofOf({ id: "cart", vynvori: proof }), proof);
  const { expectedTotalMinor: _t, ...noTotal } = proof;
  for (const bad of [{ ...proof, quotes: "x" }, { ...proof, customerId: "" }, { ...proof, ownerUserId: 1 }, { ...proof, publishableChannelIds: [1] },
    noTotal, { ...proof, expectedTotalMinor: -1 }, { ...proof, expectedTotalMinor: 1.5 }, { ...proof, expectedTotalMinor: "5144" }, { ...proof, currencyCode: "USD" }, { ...proof, currencyCode: undefined }])
    assert.equal(completionProofOf({ id: "cart", vynvori: bad }), null);
  assert.equal(completionProofOf({ id: "cart" }), null);
  assert.equal(completionProofOf(null), null);
});

test("the release marker is exact and lists every fulfilled line", () => {
  assert.ok(parseReleaseMarker(marker()));
  for (const bad of [marker({ schemaVersion: "v2" }), marker({ releasedLineIds: [] }), marker({ releasedLineIds: ["a", "a"] }), marker({ releasedLineIds: ["bad id"] }),
    marker({ qaDecisionId: "" }), marker({ releasedAt: "2026-12-06" }), marker({ extra: 1 }), { [RELEASE_MARKER_KEY]: [] }, {}, null])
    assert.equal(parseReleaseMarker(bad), null, JSON.stringify(bad));
  assert.equal(fulfilmentReleased(marker(), ["ordli_1"]), true);
  assert.equal(fulfilmentReleased(marker(), ["ordli_1", "ordli_2"]), false, "an unlisted line is not released");
  assert.equal(fulfilmentReleased(marker(), []), false);
  assert.equal(fulfilmentReleased(marker(), [null]), false);
  assert.equal(fulfilmentReleased({}, ["ordli_1"]), false);
});

test("carriesReleaseMarker finds the key at any depth and any case", () => {
  assert.equal(carriesReleaseMarker({ metadata: marker() }), true);
  assert.equal(carriesReleaseMarker({ items: [{ metadata: { VYNVORI_RELEASE_V1: {} } }] }), true);
  assert.equal(carriesReleaseMarker({ metadata: { note: "vynvori_release_v1" } }), false, "a value is not a key");
  let deep: Record<string, unknown> = {}; const root = deep;
  for (let i = 0; i < 40; i++) { const next = {}; deep.n = next; deep = next; }
  assert.equal(carriesReleaseMarker(root), true, "pathological nesting is refused");
  assert.equal(carriesReleaseMarker(undefined), false);
});

test("fulfilment guard: unguarded orders pass; guarded orders need a covering marker; unreadable orders are refused", async () => {
  const row = (order: unknown, items = [{ line_item_id: "ordli_1" }]) => async () => ({ data: [{ id: "ful_1", items, order }] });
  await guardFulfilment("ful_1", container(undefined, row({ sales_channel_id: "sc_OTHER", items: [{ metadata: null }], metadata: null })));
  const personalized = { sales_channel_id: "sc_OTHER", items: [{ id: "ordli_1", metadata: { vynvori: "personalized-line.v1" } }] };
  await refused(guardFulfilment("ful_1", container(undefined, row({ ...personalized, metadata: null }))), /not released/);
  await guardFulfilment("ful_1", container(undefined, row({ ...personalized, metadata: marker() })));
  await refused(guardFulfilment("ful_1", container(undefined, row({ ...personalized, metadata: marker() }, [{ line_item_id: "ordli_1" }, { line_item_id: "ordli_9" }]))), /not released/);
  await refused(guardFulfilment("ful_1", container(settings(), row({ sales_channel_id: "sc_SYN", items: [], metadata: null }))), /not released/);
  await refused(guardFulfilment("ful_1", container(undefined, async () => ({ data: [] }))), /not released/);
  await refused(guardFulfilment("ful_1", container(undefined, async () => { throw new Error("db"); })), /not released/);
  await refused(guardFulfilment("ful_1", container({ broken: true }, row({ sales_channel_id: "sc_OTHER", items: [], metadata: null }))), /not released/);
  await refused(guardFulfilment(undefined, container(undefined)), /not released/);
});

const fields = (over: Partial<QuoteSignedFields> = {}): QuoteSignedFields => ({
  schemaVersion: "commerce-quote.v1", quoteId: "11111111-1111-4111-8111-111111111111", ownerUserId: "22222222-2222-4222-8222-222222222222",
  storefrontId: "vynvori", medusaSalesChannelId: "sc_SYN", compositionId: "33333333-3333-4333-8333-333333333333",
  compositionVersionId: "44444444-4444-4444-8444-444444444444", sceneSha256: "a".repeat(64), printProfileId: "synthetic-tee", printProfileVersion: "1",
  profileStatus: "sandbox_quote_only", medusaVariantId: "variant_SYN", zones: ["front"], medusaRegionId: "reg_SYN", currency: "usd",
  components: [{ kind: "print_option", policyLineId: "SYN", zoneId: null, amountMinor: 2222 }], unitPriceMinor: 2222, quantity: 1,
  pricePolicyVersion: "SYN-1", taxPolicyVersion: "SYN-tax-1", issuedAt: new Date(Date.now() - 60000).toISOString(), expiresAt: new Date(Date.now() + 600000).toISOString(), keyId: "k-a", ...over,
});

test("completion guard: stock carts in other channels pass; guarded carts need settings, proof and binding quotes", async () => {
  const f = fields(), quote: SignedQuote = { ...f, ...signQuote(f, ring) };
  const cart = (over: Record<string, unknown> = {}) => async () => ({ data: [{ id: "cart_1", customer_id: "cus_SYN", sales_channel_id: "sc_SYN", region_id: "reg_SYN", currency_code: "usd", completed_at: null,
    items: [{ id: "li_1", variant_id: "variant_SYN", quantity: 1, unit_price: "22.22", is_custom_price: true, metadata: { ...lineMetadataFor(quote) } }], ...over }] });
  const proof = { quotes: [quote], customerId: "cus_SYN", ownerUserId: quote.ownerUserId, publishableChannelIds: ["sc_SYN"], expectedTotalMinor: 5144, currencyCode: "usd" };
  const session = (over: Record<string, unknown> = {}) => ({ status: "pending", amount: 51.44, raw_amount: { value: "51.44", precision: 20 }, currency_code: "usd", ...over });
  const locked = { total: 51.44, raw_total: { value: "51.440000000000000000", precision: 20 }, currency_code: "usd",
    payment_collection: { amount: 51.44, raw_amount: { value: "51.44" }, currency_code: "usd", payment_sessions: [session()] } };
  await guardCartCompletion({ id: "cart_1" }, container(undefined, cart({ sales_channel_id: "sc_OTHER", items: [{ id: "li", metadata: null }] })));
  await guardCartCompletion({ id: "cart_1" }, container(undefined, cart({ completed_at: "2026-12-06T09:00:00.000Z" })));
  await refused(guardCartCompletion({ id: "cart_1", vynvori: proof }, container(undefined, cart())), /not available/);
  await refused(guardCartCompletion({ id: "cart_1" }, container(settings(), cart())), /cannot be completed/);
  await guardCartCompletion({ id: "cart_1", vynvori: proof }, container(settings(), cart()), locked);
  // M4 S11c: the locked cart must cost exactly what the customer confirmed, in the same currency; unreadable is never a match.
  // Security review MEDIUM-1: Medusa authorizes the session amount, so a stale collection or session must not pass either.
  await guardCartCompletion({ id: "cart_1", vynvori: proof }, container(settings(), cart()), { ...locked, payment_collection: { ...locked.payment_collection, payment_sessions: [session({ status: "canceled", amount: 1, raw_amount: { value: "1" } }), session()] } });
  for (const other of [
    { ...locked, total: 51.45, raw_total: { value: "51.45" } }, { ...locked, currency_code: "eur" }, { ...locked, total: undefined, raw_total: undefined }, { ...locked, total: "x", raw_total: { value: "x" } },
    { ...locked, payment_collection: null }, { ...locked, payment_collection: { ...locked.payment_collection, amount: 50, raw_amount: { value: "50" } } },
    { ...locked, payment_collection: { ...locked.payment_collection, currency_code: "eur" } },
    { ...locked, payment_collection: { ...locked.payment_collection, payment_sessions: [] } },
    { ...locked, payment_collection: { ...locked.payment_collection, payment_sessions: [session({ amount: 50, raw_amount: { value: "50" } })] } },
    { ...locked, payment_collection: { ...locked.payment_collection, payment_sessions: [session(), session({ status: "authorized", amount: 99, raw_amount: { value: "99" } })] } },
    undefined])
    await refused(guardCartCompletion({ id: "cart_1", vynvori: proof }, container(settings(), cart()), other), /^Cart total changed$/);
  await refused(guardCartCompletion({ id: "cart_1", vynvori: { ...proof, customerId: "cus_OTHER" } }, container(settings(), cart())), /cannot be completed/);
  await refused(guardCartCompletion({ id: "cart_1", vynvori: proof }, container(settings(), cart({ items: [] }))), /cannot be completed/);
  await refused(guardCartCompletion({ id: "cart_1", vynvori: proof }, container(settings(), async () => ({ data: [] }))), /cannot be completed/);
  await refused(guardCartCompletion({}, container(settings(), cart())), /cannot be completed/);
});

const call = (middleware: typeof foundationBoundary, req: Record<string, unknown>) => {
  let status = 0, body: unknown, passed = false;
  const res = { status(code: number) { status = code; return { json(value: unknown) { body = value; } }; } } as unknown as MedusaResponse;
  middleware({ scope: { hasRegistration: () => false }, ...req } as unknown as MedusaRequest, res, () => { passed = true; });
  return { status, body, passed };
};

test("the boundary denies the cross-channel leak routes (issue #18112) and still serves products", () => {
  for (const route of CROSS_CHANNEL_LEAK_ROUTES) for (const suffix of ["", "/pcol_1", "?fields=*products"]) {
    const result = call(foundationBoundary, { originalUrl: `${route}${suffix}`, method: "GET" });
    assert.deepEqual([result.status, result.passed], [403, false], `${route}${suffix}`);
  }
  assert.equal(call(foundationBoundary, { originalUrl: "/STORE/Product-Categories", method: "GET" }).status, 403, "case-insensitive");
  assert.equal(call(foundationBoundary, { originalUrl: "/store/products", method: "GET" }).passed, true);
  assert.equal(call(foundationBoundary, { originalUrl: "/store/product-categoriesX", method: "GET" }).passed, true, "prefix match is per segment");
  assert.equal(call(foundationBoundary, { originalUrl: "/store/carts", method: "POST" }).status, 403, "Store writes stay closed");
});

test("Admin writes that carry the release marker are refused; other Admin traffic passes", () => {
  assert.deepEqual(call(releaseMarkerWriteGuard, { method: "POST", body: { metadata: marker() } }), { status: 403, body: { code: "RELEASE_MARKER_READ_ONLY" }, passed: false });
  assert.equal(call(releaseMarkerWriteGuard, { method: "DELETE", body: [{ metadata: marker() }] }).status, 403);
  assert.equal(call(releaseMarkerWriteGuard, { method: "POST", body: { metadata: { note: "x" } } }).passed, true);
  assert.equal(call(releaseMarkerWriteGuard, { method: "GET", body: { metadata: marker() } }).passed, true);
});

test("M4 S11c: amounts are exact minor units from Medusa's raw decimal; float noise and huge values never match (review LOW-1)", () => {
  assert.equal(amountMinor({ value: "51.440000000000000000" }, 999, "usd"), 5144, "the raw decimal wins over the number");
  assert.equal(amountMinor({ value: "100" }, undefined, "usd"), 10000);
  assert.equal(amountMinor({ value: "7.000" }, undefined, "jpy"), 7);
  assert.equal(amountMinor(undefined, 51.44, "usd"), 5144);
  assert.equal(amountMinor(undefined, 0.1 + 0.2, "usd"), null, "0.30000000000000004 is refused, not rounded");
  assert.equal(amountMinor(undefined, 1e21, "usd"), null);
  assert.equal(amountMinor({ value: "1234567890123456.78" }, undefined, "usd"), null, "beyond 15 integer digits");
  assert.equal(amountMinor({ value: "51.445" }, undefined, "usd"), null, "sub-minor digits are refused");
  assert.equal(amountMinor({ value: "-1" }, -1, "usd"), null);
  assert.equal(amountMinor(undefined, undefined, "usd"), null);
  assert.equal(amountMinor({ value: "1" }, 1, "xyz"), null, "unsupported currency");
});

test("Admin writes that carry the dispute marker are refused at any depth and in any case; reads and other traffic pass", () => {
  assert.deepEqual(call(releaseMarkerWriteGuard, { method: "POST", body: { metadata: { vynvori_dispute: "none" } } }), { status: 403, body: { code: "DISPUTE_MARKER_READ_ONLY" }, passed: false });
  assert.equal(call(releaseMarkerWriteGuard, { method: "POST", body: { payment: { metadata: { VYNVORI_DISPUTE: "open" } } } }).status, 403, "case-insensitive");
  assert.equal(call(releaseMarkerWriteGuard, { method: "DELETE", body: [{ metadata: { vynvori_dispute: "x" } }] }).status, 403, "inside an array");
  assert.equal(call(releaseMarkerWriteGuard, { method: "POST", body: { metadata: { note: "vynvori_dispute" } } }).passed, true, "a value is not a key");
  assert.equal(call(releaseMarkerWriteGuard, { method: "GET", body: { metadata: { vynvori_dispute: "none" } } }).passed, true);
  assert.equal(carriesKey({ a: { b: [{ c: { vynvori_dispute: 1 } }] } }, "vynvori_dispute"), true);
  assert.equal(carriesKey({ a: 1 }, "vynvori_dispute"), false);
});
