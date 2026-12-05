import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { findLeakedInternalFields } from "../src/errors";
import { STOREFRONT_ID_PATTERN, StorefrontIdSchema } from "../src/storefront";
import { SUPPORT_STOREFRONT_ID_PATTERN } from "../src/support-internal";
import { CommercePriceComponentV1Schema, CommerceQuoteViewV1Schema, PersonalizedLineMetadataV1Schema } from "../src/commerce-quote";
import { CatalogProductV1Schema } from "../src/commerce-catalog";
import { CommerceQuoteRecordV1Schema, MedusaOrderSnapshotV1Schema, MedusaPaymentStateV1Schema } from "../src/commerce-internal";
import { COMMERCE_EVENT_TYPES, CommerceEventV1Schema } from "../src/commerce-events";
import * as barrel from "../src/index";
import { SYNTHETIC_HASH_A, SYNTHETIC_HASH_B } from "./fixtures";

// Every value here is SYNTHETIC (M4 plan section 2, rule 3): amounts, sizes, zones and ids are test-only.
const SYNTHETIC_COMPONENTS = [
  { kind: "print_option", policyLineId: "synthetic-option-a", zoneId: null, amountMinor: 1100 },
  { kind: "extra_zone", policyLineId: "synthetic-extra", zoneId: "zone-b", amountMinor: 300 },
] as const;
const view = () => ({
  schemaVersion: "commerce-quote-view.v1", quoteId: "quote-synthetic-01", storefrontId: "vynvori", compositionVersionId: "version-synthetic-01",
  medusaVariantId: "variant_SYNTHETIC01", zones: ["zone-a", "zone-b"], currency: "usd", components: [...SYNTHETIC_COMPONENTS], unitPriceMinor: 1400,
  quantity: 1, profileStatus: "sandbox_quote_only", issuedAt: "2026-12-05T00:00:00.000Z", expiresAt: "2026-12-05T00:10:00.000Z",
});
const record = () => ({
  ...view(), schemaVersion: "commerce-quote.v1", ownerUserId: "00000000-0000-4000-8000-000000000001", medusaSalesChannelId: "sc_SYNTHETIC01",
  compositionId: "composition-synthetic-01", sceneSha256: SYNTHETIC_HASH_A, printProfileId: "synthetic-profile", printProfileVersion: "1",
  medusaRegionId: "reg_SYNTHETIC01", pricePolicyVersion: "synthetic-price-1", taxPolicyVersion: "synthetic-tax-1", keyId: "synthetic-key-1",
  contentSha256: SYNTHETIC_HASH_A, signature: SYNTHETIC_HASH_B, idempotencyKey: "synthetic-idem-0001",
});
const payment = () => ({
  medusaOrderId: "order_SYNTHETIC01", currency: "usd", orderTotalMinor: 2100, authorizedMinor: 2100, capturedMinor: 2100, refundedMinor: 500,
  captures: [{ medusaPaymentId: "pay_SYNTHETIC01", medusaCaptureId: "capt_SYNTHETIC01", amountMinor: 2100, createdAt: "2026-12-05T00:00:00.000Z" }],
  refunds: [{ medusaPaymentId: "pay_SYNTHETIC01", medusaRefundId: "ref_SYNTHETIC01", amountMinor: 500, createdAt: "2026-12-05T00:01:00.000Z" }],
  orderCanceled: false, disputeStatus: "unknown", fetchedAt: "2026-12-05T00:02:00.000Z",
});

test("storefront id: one pattern, shared with the M8a support copy, never a free string", () => {
  assert.equal(STOREFRONT_ID_PATTERN.source, SUPPORT_STOREFRONT_ID_PATTERN.source);
  for (const ok of ["vynvori", "memeskins", "ab"]) assert.doesNotThrow(() => StorefrontIdSchema.parse(ok));
  for (const bad of ["", "a", "Vynvori", "1brand", "brand_x", `a${"b".repeat(31)}`]) assert.throws(() => StorefrontIdSchema.parse(bad), bad);
});

test("price components: integer minor units only, zone required exactly for zone components", () => {
  assert.doesNotThrow(() => CommercePriceComponentV1Schema.parse(SYNTHETIC_COMPONENTS[1]));
  assert.throws(() => CommercePriceComponentV1Schema.parse({ ...SYNTHETIC_COMPONENTS[0], amountMinor: 11.5 }));
  assert.throws(() => CommercePriceComponentV1Schema.parse({ ...SYNTHETIC_COMPONENTS[0], amountMinor: -1 }));
  assert.throws(() => CommercePriceComponentV1Schema.parse({ ...SYNTHETIC_COMPONENTS[0], zoneId: "zone-a" }));
  assert.throws(() => CommercePriceComponentV1Schema.parse({ ...SYNTHETIC_COMPONENTS[1], zoneId: null }));
  assert.throws(() => CommercePriceComponentV1Schema.parse({ ...SYNTHETIC_COMPONENTS[0], label: "free text" }));
});

test("quote view: components sum to the unit price, quantity is 1, zones sorted, expiry after issue, no internal field", () => {
  const parsed = CommerceQuoteViewV1Schema.parse(view());
  assert.deepEqual(findLeakedInternalFields(parsed), []);
  assert.throws(() => CommerceQuoteViewV1Schema.parse({ ...view(), unitPriceMinor: 1401 }));
  assert.throws(() => CommerceQuoteViewV1Schema.parse({ ...view(), quantity: 2 }));
  assert.throws(() => CommerceQuoteViewV1Schema.parse({ ...view(), zones: ["zone-b", "zone-a"] }));
  assert.throws(() => CommerceQuoteViewV1Schema.parse({ ...view(), zones: ["zone-a", "zone-a"] }));
  assert.throws(() => CommerceQuoteViewV1Schema.parse({ ...view(), expiresAt: view().issuedAt }));
  assert.throws(() => CommerceQuoteViewV1Schema.parse({ ...view(), profileStatus: "preview_only" }));
  assert.throws(() => CommerceQuoteViewV1Schema.parse({ ...view(), currency: "USD" }));
  for (const key of ["ownerUserId", "signature", "keyId", "contentSha256", "idempotencyKey"]) {
    assert.throws(() => CommerceQuoteViewV1Schema.parse({ ...view(), [key]: "x" }), `public view must refuse ${key}`);
  }
});

test("signed quote record: strict, same sums and ordering rules, and the leak scan flags its internal fields", () => {
  const parsed = CommerceQuoteRecordV1Schema.parse(record());
  assert.deepEqual(findLeakedInternalFields(parsed).sort(), ["contentSha256", "idempotencyKey"]);
  assert.throws(() => CommerceQuoteRecordV1Schema.parse({ ...record(), ownerUserId: "" }));
  assert.throws(() => CommerceQuoteRecordV1Schema.parse({ ...record(), signature: "not-hex" }));
  assert.throws(() => CommerceQuoteRecordV1Schema.parse({ ...record(), unitPriceMinor: 1 }));
  assert.throws(() => CommerceQuoteRecordV1Schema.parse({ ...record(), unitPrice: 14 }), "no major-unit price field");
  assert.throws(() => CommerceQuoteRecordV1Schema.parse({ ...record(), storefrontId: "Not A Brand" }));
});

test("personalized line metadata: exact shape, storefront and hashes required", () => {
  const metadata = { vynvori: "personalized-line.v1", quoteId: "quote-synthetic-01", personalizationKey: SYNTHETIC_HASH_B, compositionVersionId: "version-synthetic-01", sceneSha256: SYNTHETIC_HASH_A, storefrontId: "vynvori" };
  assert.doesNotThrow(() => PersonalizedLineMetadataV1Schema.parse(metadata));
  assert.throws(() => PersonalizedLineMetadataV1Schema.parse({ ...metadata, unitPrice: 1 }));
  assert.throws(() => PersonalizedLineMetadataV1Schema.parse({ ...metadata, personalizationKey: "k1" }));
  const { storefrontId: _omit, ...withoutBrand } = metadata;
  assert.throws(() => PersonalizedLineMetadataV1Schema.parse(withoutBrand));
});

test("catalogue projection: no inventory counts, unique variants and options, public-clean", () => {
  const product = {
    schemaVersion: "catalog-product.v1", storefrontId: "vynvori", handle: "synthetic-tee", title: "SYNTHETIC tee", currency: "usd",
    sizes: [{ medusaVariantId: "variant_SYNTHETIC01", sizeLabel: "S1", available: true }, { medusaVariantId: "variant_SYNTHETIC02", sizeLabel: "S2", available: false }],
    printOptions: [{ printOptionId: "synthetic-option-a", zones: ["zone-a"], priceMinor: 1100 }], pricePolicyVersion: "synthetic-price-1",
  };
  assert.deepEqual(findLeakedInternalFields(CatalogProductV1Schema.parse(product)), []);
  assert.throws(() => CatalogProductV1Schema.parse({ ...product, sizes: [{ ...product.sizes[0], inventoryQuantity: 50 }] }));
  assert.throws(() => CatalogProductV1Schema.parse({ ...product, sizes: [product.sizes[0], product.sizes[0]] }));
  assert.throws(() => CatalogProductV1Schema.parse({ ...product, printOptions: [] }));
});

test("payment state: sums must reconcile, refunds cannot exceed captures, dispute state is explicit", () => {
  assert.doesNotThrow(() => MedusaPaymentStateV1Schema.parse(payment()));
  assert.throws(() => MedusaPaymentStateV1Schema.parse({ ...payment(), capturedMinor: 2000 }));
  assert.throws(() => MedusaPaymentStateV1Schema.parse({ ...payment(), refundedMinor: 400 }));
  assert.throws(() => MedusaPaymentStateV1Schema.parse({ ...payment(), refunds: [{ ...payment().refunds[0], amountMinor: 2200 }], refundedMinor: 2200 }));
  const { disputeStatus: _omit, ...noDispute } = payment();
  assert.throws(() => MedusaPaymentStateV1Schema.parse(noDispute), "an absent dispute source must be stated as unknown, not omitted");
  assert.throws(() => MedusaPaymentStateV1Schema.parse({ ...payment(), disputeStatus: "lost" }));
});

test("order snapshot: lines keep untrusted metadata as data and need a customer, channel and region", () => {
  const order = {
    medusaOrderId: "order_SYNTHETIC01", medusaCustomerId: "cus_SYNTHETIC01", medusaSalesChannelId: "sc_SYNTHETIC01", medusaRegionId: "reg_SYNTHETIC01",
    currency: "usd", totalMinor: 2100, shippingOptionIds: ["so_SYNTHETIC01"], placedAt: "2026-12-05T00:00:00.000Z",
    lines: [{ medusaLineItemId: "ordli_SYNTHETIC01", medusaVariantId: "variant_SYNTHETIC01", quantity: 1, unitPriceMinor: 1400, isCustomPrice: true, metadata: { anything: "client-written" } }],
  };
  assert.doesNotThrow(() => MedusaOrderSnapshotV1Schema.parse(order));
  assert.throws(() => MedusaOrderSnapshotV1Schema.parse({ ...order, medusaCustomerId: undefined }));
  assert.throws(() => MedusaOrderSnapshotV1Schema.parse({ ...order, lines: [] }));
});

test("events: one serialized fixture per event version parses, and every fixture file is a known version", () => {
  const dir = new URL("./fixtures/commerce/", import.meta.url);
  const files = readdirSync(dir).filter(name => name.endsWith(".json")).sort();
  assert.deepEqual(files, COMMERCE_EVENT_TYPES.map(type => `${type.replace(/^commerce\./, "")}.json`).sort());
  for (const file of files) {
    const event = CommerceEventV1Schema.parse(JSON.parse(readFileSync(new URL(file, dir), "utf8")));
    assert.equal(`${event.eventType.replace(/^commerce\./, "")}.json`, file);
  }
});

test("events: wrong aggregate, unknown type or version, wrong producer, extra payload field and amounts are rejected", () => {
  const base = JSON.parse(readFileSync(new URL("./fixtures/commerce/payment_captured.v1.json", import.meta.url), "utf8"));
  assert.throws(() => CommerceEventV1Schema.parse({ ...base, aggregateId: "order_OTHER" }));
  assert.throws(() => CommerceEventV1Schema.parse({ ...base, eventType: "commerce.payment_captured.v2" }));
  assert.throws(() => CommerceEventV1Schema.parse({ ...base, schemaVersion: 2 }));
  assert.throws(() => CommerceEventV1Schema.parse({ ...base, producer: "vynvori-commerce" }));
  assert.throws(() => CommerceEventV1Schema.parse({ ...base, payload: { ...base.payload, amount: 21 } }));
  assert.throws(() => CommerceEventV1Schema.parse({ ...base, signature: "x" }), "signatures travel in headers, not the envelope");
  const paid = JSON.parse(readFileSync(new URL("./fixtures/commerce/order_paid_verified.v1.json", import.meta.url), "utf8"));
  assert.throws(() => CommerceEventV1Schema.parse({ ...paid, producer: "vynvori-medusa" }), "only the Neon outbox may claim a verified payment");
});

test("public barrel exports the public commerce modules and never the internal ones", () => {
  const names = Object.keys(barrel);
  for (const name of ["StorefrontIdSchema", "CommerceQuoteViewV1Schema", "CatalogProductV1Schema", "PersonalizedLineMetadataV1Schema"]) assert.ok(names.includes(name), name);
  for (const name of ["CommerceQuoteRecordV1Schema", "MedusaPaymentStateV1Schema", "CommerceEventV1Schema", "QuoteKeyIdSchema"]) assert.ok(!names.includes(name), name);
});
