// M4 S5 probe: the catalogue core (packages/commerce/src/commerce-catalog.ts) against the real Medusa 2.23.1 server that
// scripts/test-medusa-commerce.mjs booted, with the SYNTHETIC two-storefront catalogue seeded from the in-repo fixture.
// Run by the harness with `node --conditions=react-server --import tsx`. Prints PROBE lines; throws on any failed assertion.
import assert from "node:assert/strict";
import { catalogProductResponse, parseCatalogConfig, type CatalogPricePolicyPort } from "../../../../../packages/commerce/src/commerce-catalog.ts";

const origin = process.env.M4_PROBE_ORIGIN, keyA = process.env.M4_PROBE_KEY_A, keyB = process.env.M4_PROBE_KEY_B;
if (!origin || !keyA || !keyB) throw new Error("M4_PROBE_ORIGIN, M4_PROBE_KEY_A and M4_PROBE_KEY_B are required");
const policy: CatalogPricePolicyPort = { async read() {
  return { pricePolicyVersion: "SYNTHETIC-policy-1", currency: "usd", printOptions: [{ printOptionId: "SYNTHETIC-one-zone", zones: ["front"], priceMinor: 1111 }] };
} };
const fact = (name: string, value: unknown) => console.log(`PROBE ${name} ${JSON.stringify(value)}`);
const call = (key: string, storefrontId: string, handle: string) => catalogProductResponse(new Request("http://localhost/api/v1/catalog/x"), handle, {
  gateOpen: true, config: parseCatalogConfig({ M2_ENV: "local", M2_MEDUSA_ORIGIN: origin, M4_MEDUSA_PUBLISHABLE_KEY: key }, storefrontId), pricePolicy: policy,
});

const own = await call(keyA, "vynvori", "synthetic-s5-tee-a");
assert.equal(own.status, 200);
const body = await own.json() as { sizes: { sizeLabel: string; available: boolean }[]; storefrontId: string };
assert.equal(body.storefrontId, "vynvori");
assert.deepEqual(body.sizes.map(size => [size.sizeLabel, size.available]), [["SYN-A1", true], ["SYN-A2", false]]);
assert.doesNotMatch(JSON.stringify(body), /inventory|quantity|calculated/);
fact("s5.catalog_core_reads_own_channel", { status: 200, availability: "stocked 3 is available, stocked 0 is not; no count in the body" });

const foreignA = await call(keyA, "vynvori", "synthetic-s5-tee-b");
const foreignB = await call(keyB, "memeskins", "synthetic-s5-tee-a");
assert.equal(foreignA.status, 404);
assert.equal(foreignB.status, 404);
fact("s5.catalog_core_cannot_read_other_channel", { aReadingB: foreignA.status, bReadingA: foreignB.status });
