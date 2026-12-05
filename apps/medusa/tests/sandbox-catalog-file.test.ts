import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CatalogSeedRefused, SandboxCatalogFileSchema, checkoutRoot, isSyntheticFile, loadSandboxCatalogFile, minorToMajor,
} from "../src/catalog/sandbox-catalog-file";

const FIXTURE = fileURLToPath(new URL("./commerce-surface/fixtures/SYNTHETIC_sandbox-catalog.v1.json", import.meta.url));
const fixture = () => JSON.parse(readFileSync(FIXTURE, "utf8"));
const LOCAL = { M2_ENV: "local" };
/** Writes a file OUTSIDE the checkout (the OS temp folder) and returns its path. */
function outside(content: unknown): string {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "vynvori-s5-")), "catalog.json");
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}
/** The fixture with every SYNTHETIC marker renamed, standing in for the founder's out-of-repo file (still test values). */
const unmarked = () => JSON.parse(JSON.stringify(fixture()).replaceAll("SYNTHETIC", "SANDBOXTEST"));
const refusal = (fn: () => unknown, code: string) => assert.throws(fn, (error: unknown) => error instanceof CatalogSeedRefused && error.code === code);

test("the synthetic fixture is valid and marked synthetic", () => {
  assert.equal(isSyntheticFile(SandboxCatalogFileSchema.parse(fixture())), true);
  assert.equal(isSyntheticFile(SandboxCatalogFileSchema.parse(unmarked())), false);
});

test("the schema is strict and checks every cross-reference", () => {
  const cases: [string, (file: ReturnType<typeof fixture>) => void][] = [
    ["unknown top-level key", f => { f.extra = 1; }],
    ["sandbox must be true", f => { f.sandbox = false; }],
    ["schema version", f => { f.schemaVersion = "sandbox-catalog.v2"; }],
    ["unknown size key", f => { f.products[0].sizes[0].price = 1; }],
    ["variant price is not a field", f => { f.products[0].prices = []; }],
    ["negative stock", f => { f.products[0].sizes[0].stockedQuantity = -1; }],
    ["fractional price", f => { f.pricePolicy.printOptions[0].priceMinor = 10.5; }],
    ["upper-case country", f => { f.regions[0].countries = ["FR"]; }],
    ["country in two regions", f => { f.regions[1].countries = ["fr"]; }],
    ["duplicate size label", f => { f.products[0].sizes[1].label = f.products[0].sizes[0].label; }],
    ["duplicate sku across products", f => { f.products[1].sizes[0].sku = f.products[0].sizes[0].sku; }],
    ["unknown storefront", f => { f.products[0].storefronts = ["nobody"]; }],
    ["shipping for unknown region", f => { f.shipping.options[0].regionName = "nowhere"; }],
    ["region without shipping", f => { f.shipping.options.pop(); }],
    ["policy currency not a region currency", f => { f.pricePolicy.currency = "eur"; }],
    ["duplicate print option", f => { f.pricePolicy.printOptions[1].printOptionId = f.pricePolicy.printOptions[0].printOptionId; }],
    ["duplicate storefront", f => { f.storefronts[1].storefrontId = f.storefronts[0].storefrontId; }],
    ["untrimmed name", f => { f.stockLocation.name = " padded"; }],
  ];
  for (const [label, mutate] of cases) {
    const file = fixture();
    mutate(file);
    assert.equal(SandboxCatalogFileSchema.safeParse(file).success, false, label);
  }
});

test("an unset or relative path refuses; so does any environment that is not a local or staging sandbox", () => {
  refusal(() => loadSandboxCatalogFile({ ...LOCAL }), "CATALOG_FILE_NOT_CONFIGURED");
  refusal(() => loadSandboxCatalogFile({ ...LOCAL, M4_CATALOG_SEED_FILE: "" }), "CATALOG_FILE_NOT_CONFIGURED");
  refusal(() => loadSandboxCatalogFile({ ...LOCAL, M4_CATALOG_SEED_FILE: "relative/catalog.json" }), "CATALOG_FILE_INVALID");
  const file = outside(unmarked());
  for (const env of [{}, { M2_ENV: "production" }, { M2_ENV: "staging", VERCEL_ENV: "production" }, { M2_ENV: "staging", VYNVORI_PAYMENTS_LIVE: "true" }]) {
    refusal(() => loadSandboxCatalogFile({ ...env, M4_CATALOG_SEED_FILE: file }), "CATALOG_ENVIRONMENT_REFUSED");
  }
  assert.equal(loadSandboxCatalogFile({ M2_ENV: "staging", M4_CATALOG_SEED_FILE: file }).synthetic, false);
});

test("an invalid file refuses with field paths only, never a value from the file", () => {
  refusal(() => loadSandboxCatalogFile({ ...LOCAL, M4_CATALOG_SEED_FILE: outside("{not json") }), "CATALOG_FILE_INVALID");
  refusal(() => loadSandboxCatalogFile({ ...LOCAL, M4_CATALOG_SEED_FILE: path.join(tmpdir(), "vynvori-s5-missing.json") }), "CATALOG_FILE_INVALID");
  const bad = unmarked();
  bad.pricePolicy.printOptions[0].priceMinor = -987654;
  try { loadSandboxCatalogFile({ ...LOCAL, M4_CATALOG_SEED_FILE: outside(bad) }); assert.fail("accepted"); }
  catch (error) {
    assert.ok(error instanceof CatalogSeedRefused && error.code === "CATALOG_FILE_INVALID");
    assert.match(error.message, /pricePolicy\.printOptions\.0\.priceMinor/);
    assert.doesNotMatch(error.message, /987654/);
  }
});

test("no file from the repository reaches a deployed sandbox: in-checkout files must be SYNTHETIC and seed only a local Medusa", () => {
  assert.ok(checkoutRoot(path.dirname(FIXTURE)), "the fixture sits in a checkout");
  assert.equal(loadSandboxCatalogFile({ ...LOCAL, M4_CATALOG_SEED_FILE: FIXTURE }).synthetic, true);
  refusal(() => loadSandboxCatalogFile({ M2_ENV: "staging", M4_CATALOG_SEED_FILE: FIXTURE }), "CATALOG_ENVIRONMENT_REFUSED");
  // A synthetic file copied outside the repository is still refused on staging.
  refusal(() => loadSandboxCatalogFile({ M2_ENV: "staging", M4_CATALOG_SEED_FILE: outside(fixture()) }), "CATALOG_ENVIRONMENT_REFUSED");
  // A real-looking file inside a checkout (a fake one, built in the temp folder) is refused even locally.
  const fakeCheckout = mkdtempSync(path.join(tmpdir(), "vynvori-s5-checkout-"));
  writeFileSync(path.join(fakeCheckout, "AGENTS.md"), "synthetic\n");
  mkdirSync(path.join(fakeCheckout, "apps", "medusa"), { recursive: true });
  const realInside = path.join(fakeCheckout, "apps", "medusa", "catalog.json");
  writeFileSync(realInside, JSON.stringify(unmarked()));
  refusal(() => loadSandboxCatalogFile({ ...LOCAL, M4_CATALOG_SEED_FILE: realInside }), "CATALOG_FILE_INVALID");
});

test("minorToMajor converts with integer parts only (ADR-0030 fact 1)", () => {
  assert.equal(minorToMajor(0, "usd"), 0);
  assert.equal(minorToMajor(7, "usd"), 0.07);
  assert.equal(minorToMajor(101, "usd"), 1.01);
  assert.equal(minorToMajor(123456789, "usd"), 1234567.89);
  assert.equal(minorToMajor(500, "jpy"), 500);
  for (const bad of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => minorToMajor(bad, "usd"), RangeError);
});

test("the seed sources hold no price, size, country, stock or shipping literal", () => {
  for (const file of ["../src/catalog/seed.ts", "../src/catalog/sandbox-catalog-file.ts", "../src/scripts/seed-sandbox-catalog.ts"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /\b(29|39|49|50)\b/, file);
    assert.doesNotMatch(source, /"(M|L|XL|2XL)"/, file);
    assert.doesNotMatch(source, /[Dd]ockland|"au"|"usd"/, file);
    assert.doesNotMatch(source, /(amount|stocked_quantity|priceMinor):\s*[0-9]/, `${file}: a price, amount or stock literal`);
  }
});

test("the seed creates variants with no catalogue price (fact 5, founder decision 2026-12-05)", () => {
  const source = readFileSync(new URL("../src/catalog/seed.ts", import.meta.url), "utf8");
  const variants = source.match(/variants: wanted\.sizes\.map\([^\n]*\)/)?.[0] ?? "";
  assert.match(variants, /prices: \[\]/);
  assert.doesNotMatch(source, /pricePolicy/, "the seed never reads the price policy into Medusa");
});
