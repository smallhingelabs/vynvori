import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { personalizationKey, signQuote, type QuoteKeyRing, type QuoteSignedFields } from "../src/commerce/commerce-quote-core";
import {
  assertCartCompletable, assertQuoteBinds, lineMetadataFor, PersonalizationError, planPersonalizedAdd,
  type CartLine, type CartSnapshot, type PersonalizationContext, type SignedQuote,
} from "../src/workflows/vynvori/personalized-line-rules";

// SYNTHETIC values only (M4 S6): no id, key, price or currency here is a product value.
const KEY = randomBytes(32), OTHER_KEY = randomBytes(32);
const ring = (keys: [string, Uint8Array][] = [["k-a", KEY]]): QuoteKeyRing => ({ signingKeyId: "k-a", keys: new Map(keys) });
const OWNER = "22222222-2222-4222-8222-222222222222";
const fields = (over: Partial<QuoteSignedFields> = {}): QuoteSignedFields => ({
  schemaVersion: "commerce-quote.v1", quoteId: "11111111-1111-4111-8111-111111111111", ownerUserId: OWNER,
  storefrontId: "vynvori", medusaSalesChannelId: "sc_SYN", compositionId: "33333333-3333-4333-8333-333333333333",
  compositionVersionId: "44444444-4444-4444-8444-444444444444", sceneSha256: "a".repeat(64), printProfileId: "synthetic-tee", printProfileVersion: "1",
  profileStatus: "sandbox_quote_only", medusaVariantId: "variant_SYN", zones: ["back", "front"], medusaRegionId: "reg_SYN", currency: "usd",
  components: [{ kind: "print_option", policyLineId: "SYN-two", zoneId: null, amountMinor: 2222 }], unitPriceMinor: 2222, quantity: 1,
  pricePolicyVersion: "SYN-1", taxPolicyVersion: "SYN-tax-1", issuedAt: "2026-12-05T10:00:00.000Z", expiresAt: "2026-12-05T10:15:00.000Z", keyId: "k-a", ...over,
});
const sign = (over: Partial<QuoteSignedFields> = {}, r = ring()): SignedQuote => { const f = fields(over); return { ...f, ...signQuote(f, r) }; };
const ctx = (over: Partial<PersonalizationContext> = {}): PersonalizationContext => ({
  customerId: "cus_SYN", ownerUserId: OWNER, publishableChannelIds: ["sc_SYN"], channelForStorefront: new Map([["vynvori", "sc_SYN"], ["memeskins", "sc_MEME"]]),
  sandbox: true, keyRing: ring(), now: new Date("2026-12-05T10:05:00.000Z"), ...over,
});
const cart = (over: Partial<CartSnapshot> = {}): CartSnapshot => ({
  id: "cart_SYN", customer_id: "cus_SYN", sales_channel_id: "sc_SYN", region_id: "reg_SYN", currency_code: "usd", completed_at: null, items: [], ...over,
});
const lineFor = (quote: SignedQuote, over: Partial<CartLine> = {}): CartLine => ({
  id: `line_${quote.quoteId.slice(0, 4)}`, variant_id: quote.medusaVariantId, quantity: 1, unit_price: "22.22", is_custom_price: true,
  metadata: { ...lineMetadataFor(quote) }, ...over,
});
const code = (fn: () => unknown, expected: string, name: string) =>
  assert.throws(fn, (error: unknown) => error instanceof PersonalizationError && error.code === expected, `${name}: expected ${expected}`);

test("a verified, bound quote plans exactly one server-built line", () => {
  const quote = sign(), plan = planPersonalizedAdd(quote, cart(), ctx());
  assert.equal(plan.kind, "add");
  if (plan.kind !== "add") return;
  assert.deepEqual(plan.item, {
    variant_id: "variant_SYN", quantity: 1, unit_price: "22.22",
    metadata: {
      vynvori: "personalized-line.v1", quoteId: quote.quoteId, personalizationKey: personalizationKey(quote.quoteId),
      compositionVersionId: quote.compositionVersionId, sceneSha256: quote.sceneSha256, storefrontId: "vynvori",
    },
  });
  assert.ok(Object.isFrozen(plan.item) && Object.isFrozen(plan.item.metadata), "the planned line cannot be mutated by a caller");
});

test("every binding failure is the same QUOTE_REJECTED", () => {
  const cases: [string, () => unknown][] = [
    ["tampered price", () => planPersonalizedAdd({ ...sign(), unitPriceMinor: 1, components: [{ kind: "print_option", policyLineId: "SYN-two", zoneId: null, amountMinor: 1 }] }, cart(), ctx())],
    ["tampered variant", () => planPersonalizedAdd({ ...sign(), medusaVariantId: "variant_OTHER" }, cart(), ctx())],
    ["signed by an unknown key", () => planPersonalizedAdd(sign({}, ring([["k-a", OTHER_KEY]])), cart(), ctx())],
    ["expired", () => planPersonalizedAdd(sign(), cart(), ctx({ now: new Date("2026-12-05T10:15:00.000Z") }))],
    ["not yet valid", () => planPersonalizedAdd(sign(), cart(), ctx({ now: new Date("2026-12-05T09:59:59.999Z") }))],
    ["foreign owner", () => planPersonalizedAdd(sign(), cart(), ctx({ ownerUserId: "99999999-9999-4999-8999-999999999999" }))],
    ["cart of another customer", () => planPersonalizedAdd(sign(), cart({ customer_id: "cus_OTHER" }), ctx())],
    ["guest cart", () => planPersonalizedAdd(sign(), cart({ customer_id: null }), ctx())],
    ["brand not in this deploy's map", () => planPersonalizedAdd(sign(), cart(), ctx({ channelForStorefront: new Map([["memeskins", "sc_MEME"]]) }))],
    ["quote signed for another brand's channel", () => planPersonalizedAdd(sign({ storefrontId: "memeskins" }), cart(), ctx())],
    ["cart in another channel", () => planPersonalizedAdd(sign(), cart({ sales_channel_id: "sc_MEME" }), ctx())],
    ["publishable key of another channel", () => planPersonalizedAdd(sign(), cart(), ctx({ publishableChannelIds: ["sc_MEME"] }))],
    ["other region", () => planPersonalizedAdd(sign(), cart({ region_id: "reg_OTHER" }), ctx())],
    ["other currency", () => planPersonalizedAdd(sign(), cart({ currency_code: "aud" }), ctx())],
    ["sandbox quote on a non-sandbox Medusa", () => planPersonalizedAdd(sign(), cart(), ctx({ sandbox: false }))],
    ["unknown profile status", () => planPersonalizedAdd(sign({ profileStatus: "preview_only" }), cart(), ctx())],
    ["garbage record", () => planPersonalizedAdd({} as SignedQuote, cart(), ctx())],
  ];
  for (const [name, fn] of cases) code(fn, "QUOTE_REJECTED", name);
});

test("an approved profile quote binds on a non-sandbox Medusa", () => {
  assert.equal(planPersonalizedAdd(sign({ profileStatus: "approved" }), cart(), ctx({ sandbox: false })).kind, "add");
});

test("a completed cart takes no line", () => {
  code(() => planPersonalizedAdd(sign(), cart({ completed_at: "2026-12-05T10:01:00.000Z" }), ctx()), "CART_NOT_OPEN", "completed");
});

test("re-adding the same quote is idempotent; any other line with its key is a conflict", () => {
  const quote = sign();
  assert.deepEqual(planPersonalizedAdd(quote, cart({ items: [lineFor(quote)] }), ctx()), { kind: "exists", lineId: lineFor(quote).id });
  assert.equal(planPersonalizedAdd(quote, cart({ items: [lineFor(quote, { unit_price: 22.22, quantity: "1" })] }), ctx()).kind, "exists");
  const conflicts: [string, Partial<CartLine>][] = [
    ["quantity 2", { quantity: 2 }], ["other price", { unit_price: "1.00" }], ["not custom", { is_custom_price: false }],
    ["other variant", { variant_id: "variant_OTHER" }], ["other scene", { metadata: { ...lineMetadataFor(quote), sceneSha256: "b".repeat(64) } }],
    ["extra key", { metadata: { ...lineMetadataFor(quote), extra: "x" } }], ["partial metadata", { metadata: { personalizationKey: personalizationKey(quote.quoteId) } }],
  ];
  for (const [name, over] of conflicts) code(() => planPersonalizedAdd(quote, cart({ items: [lineFor(quote, over)] }), ctx()), "LINE_CONFLICT", name);
  code(() => planPersonalizedAdd(quote, cart({ items: [lineFor(quote), lineFor(quote, { id: "line_dup" })] }), ctx()), "LINE_CONFLICT", "two lines");
});

test("two quotes on the same variant plan distinct lines (no merge into quantity 2)", () => {
  const first = sign(), second = sign({ quoteId: "55555555-5555-4555-8555-555555555555" });
  const plan = planPersonalizedAdd(second, cart({ items: [lineFor(first)] }), ctx());
  assert.equal(plan.kind, "add");
  if (plan.kind === "add") assert.notEqual(plan.item.metadata.personalizationKey, lineFor(first).metadata?.personalizationKey);
});

test("completion passes only when every line matches exactly one binding quote", () => {
  const a = sign(), b = sign({ quoteId: "55555555-5555-4555-8555-555555555555" });
  assert.doesNotThrow(() => assertCartCompletable(cart({ items: [lineFor(a), lineFor(b, { id: "line_b" })] }), [b, a], ctx()));
});

test("completion refuses anything else", () => {
  const a = sign(), b = sign({ quoteId: "55555555-5555-4555-8555-555555555555" });
  const cases: [string, () => unknown][] = [
    ["empty cart", () => assertCartCompletable(cart(), [], ctx())],
    ["no quotes supplied", () => assertCartCompletable(cart({ items: [lineFor(a)] }), [], ctx())],
    ["quotes not an array", () => assertCartCompletable(cart({ items: [lineFor(a)] }), undefined as unknown as SignedQuote[], ctx())],
    ["extra quote", () => assertCartCompletable(cart({ items: [lineFor(a)] }), [a, b], ctx())],
    ["duplicate quote", () => assertCartCompletable(cart({ items: [lineFor(a), lineFor(b, { id: "line_b" })] }), [a, a], ctx())],
    ["two lines claim one quote", () => assertCartCompletable(cart({ items: [lineFor(a), lineFor(a, { id: "line_dup" })] }), [a, b], ctx())],
    ["stock line", () => assertCartCompletable(cart({ items: [lineFor(a, { metadata: null })] }), [a], ctx())],
    ["price edited after add", () => assertCartCompletable(cart({ items: [lineFor(a, { unit_price: "0.01" })] }), [a], ctx())],
    ["catalogue price, not custom", () => assertCartCompletable(cart({ items: [lineFor(a, { is_custom_price: false })] }), [a], ctx())],
    ["quantity raised", () => assertCartCompletable(cart({ items: [lineFor(a, { quantity: 2 })] }), [a], ctx())],
    ["variant swapped", () => assertCartCompletable(cart({ items: [lineFor(a, { variant_id: "variant_OTHER" })] }), [a], ctx())],
    ["forged metadata", () => assertCartCompletable(cart({ items: [lineFor(a, { metadata: { ...lineMetadataFor(a), storefrontId: "memeskins" } })] }), [a], ctx())],
    ["quote expired at completion", () => assertCartCompletable(cart({ items: [lineFor(a)] }), [a], ctx({ now: new Date("2026-12-05T10:20:00.000Z") }))],
    ["tampered quote at completion", () => assertCartCompletable(cart({ items: [lineFor(a)] }), [{ ...a, ownerUserId: "99999999-9999-4999-8999-999999999999" }], ctx())],
    ["cart moved to another customer", () => assertCartCompletable(cart({ customer_id: "cus_OTHER", items: [lineFor(a)] }), [a], ctx())],
    ["completed cart", () => assertCartCompletable(cart({ completed_at: new Date(), items: [lineFor(a)] }), [a], ctx())],
    ["cart promotion", () => assertCartCompletable(cart({ items: [lineFor(a)], promotions: [{ id: "promo_1" }] }), [a], ctx())],
    ["line adjustment", () => assertCartCompletable(cart({ items: [lineFor(a, { adjustments: [{ id: "adj_1" }] })] }), [a], ctx())],
    ["shipping adjustment", () => assertCartCompletable(cart({ items: [lineFor(a)], shipping_methods: [{ adjustments: [{ id: "adj_2" }] }] }), [a], ctx())],
  ];
  for (const [name, fn] of cases) code(fn, "CART_NOT_COMPLETABLE", name);
});

test("the binding check alone accepts the happy path", () => {
  assert.doesNotThrow(() => assertQuoteBinds(sign(), cart(), ctx()));
});
