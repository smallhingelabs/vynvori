import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { BRANDS, getContent } from "../src/brands";
import { type Brand, type Catalogue, defineBrand } from "../src/brands/schema";
import { activeFilterCount, catalogueHref, compareVersions, currentVersion, filterSkins, findSkin, inPrint, neighbours, NO_FILTERS, parseFilters, partNo, retired } from "../src/lib/catalogue";

const web = path.resolve(__dirname, "..");
const memeskins = BRANDS.memeskins as Brand, catalogue = memeskins.catalogue as Catalogue;
const read = (file: string) => readFileSync(path.join(web, file), "utf8");
// biome-ignore lint/suspicious/noExplicitAny: drafts mutate arbitrary nested fields of a cloned config to prove the schema rejects them
type Draft = Record<string, any>;
const reject = (mutate: (brand: Draft) => void, pattern: RegExp) => { const input = structuredClone(memeskins) as Draft; mutate(input); assert.throws(() => defineBrand(input), pattern); };

// sha256 of each placeholder print, as recorded in ASSET-PROVENANCE.md.
const PRINTS: Record<string, string> = {
  "001": "512cba20eee609c200ec0ae2910b4171bfa959e4f1ac61a1d7bfb9dd91cb74f1",
  "002": "b2e19066c0a6b2497adf064a3e1576ee65ed3616fa9478bcb7a15c506bd7f931",
  "003": "502f152624e2ca39fa1ce6362b8a9114401f6108ab201505d205dad943e55144",
  "004": "6c9d6d38d92d944dbbc8db79e9100954b5a0c90057c2c8bb1fa1f23b68b4dfb8",
  "005": "152569b65705476380b598464c21009eee95ec485ffe3a7883b3ff0c8aa3fd5d",
  "006": "c4716075676a561dbea21fbb51ec989c98aeb846caeb0ce227dab643e69ef34e",
  "007": "55746f1272ed5c9e55bbae4799ec4a0ee5bf0c78572443e07171439f835caac8",
  "008": "47821278b7afce33e41ce5a818de702efac1d84064948aba46826c3d8f4557d3",
  "009": "69b6e7a339a314684dd79d64cc8f55ae92e620b9a04c508270bff64c12fc5bc1",
  "010": "3ed3abd2f0cfdd4fb5594f636b93b0ad6aa7687d2bd795784fc54cb28c3b137f",
  "011": "05994c8e6d6b8c808aadb299c81ff1032ac7ff0274eb334fbeafb896e4ad28e8",
  "012": "54247749156b994ad87a4598f6d7234640a9952d3bc47cd3a8fdc6bc1233b240",
};

test("catalogue: the house brand has none, memeskins has one, and its numbers are counted from the parts", () => {
  assert.equal(BRANDS.vynvori?.catalogue, null);
  assert.equal(catalogue.skins.length, 12); assert.equal(inPrint(catalogue).length, 11); assert.equal(retired(catalogue).length, 1);
  assert.equal(currentVersion(catalogue), "0.4"); assert.equal(partNo(catalogue, "004"), "SKN-004");
  assert.equal(findSkin(catalogue, "004")?.name, "We wipe at dawn"); assert.equal(findSkin(catalogue, "999"), undefined);
  assert.ok(compareVersions("0.10", "0.9") > 0); assert.equal(compareVersions("1.0", "1.0"), 0);
  // Every shelf has at least one part, so no shelf link on the home page leads to an empty list.
  for (const shelf of catalogue.shelves) assert.ok(inPrint(catalogue).some(part => part.shelf === shelf.key), shelf.key);
});

test("catalogue: the schema keeps parts, shelves and drops consistent", () => {
  reject(brand => { brand.catalogue.skins[0].shelf = "nowhere"; }, /shelf/i);
  reject(brand => { brand.catalogue.skins[1].id = brand.catalogue.skins[0].id; }, /id|unique|twice|duplicate/i);
  reject(brand => { brand.catalogue.skins[0].addedIn = "9.9"; }, /added|drop/i);
  reject(brand => { brand.catalogue.skins[0].niche = 5; }, /niche|<=4|too big|expected/i);
  reject(brand => { brand.catalogue.skins[0].art.src = "https://elsewhere.example/x.png"; }, /\/assets/);
  reject(brand => { brand.catalogue = null; }, /catalogue/i);
  // No field exists for a price, a size, stock or a date, and none is written into the copy.
  reject(brand => { brand.catalogue.skins[0].price = 1; }, /Unrecognized|price/);
  assert.doesNotMatch(JSON.stringify(catalogue), /[$£€৳]\s?\d|\d+\s?(USD|AUD|BDT|days?|weeks?)\b/i);
});

test("catalogue: filters come from a whitelist and every filtered view has one address", () => {
  assert.deepEqual(parseFilters(catalogue, {}), NO_FILTERS);
  assert.deepEqual(parseFilters(catalogue, { shelf: "<script>", niche: "9", sort: "zz", fresh: "yes" }), NO_FILTERS);
  assert.deepEqual(parseFilters(catalogue, { shelf: ["arpg", "mmo"], niche: "3", fresh: "1", sort: "no" }), { shelf: "arpg", niche: 3, fresh: true, sort: "no" });
  assert.equal(catalogueHref(NO_FILTERS), "/catalogue");
  assert.equal(catalogueHref({ shelf: "arpg", niche: 3, fresh: true, sort: "no" }), "/catalogue?shelf=arpg&niche=3&fresh=1&sort=no");
  assert.equal(activeFilterCount({ shelf: "arpg", niche: 3, fresh: false, sort: "no" }), 2);
  const all = filterSkins(catalogue, NO_FILTERS);
  assert.equal(all.length, 12); assert.equal(all.at(-1)?.retiredIn, "0.3", "retired parts sort last");
  assert.equal(all[0]?.addedIn, currentVersion(catalogue), "newest drop first");
  assert.deepEqual(filterSkins(catalogue, { ...NO_FILTERS, sort: "no" }).filter(part => !part.retiredIn).map(part => part.id), inPrint(catalogue).map(part => part.id).sort());
  assert.deepEqual(filterSkins(catalogue, { ...NO_FILTERS, fresh: true }).map(part => part.id), ["009", "010", "011"]);
  assert.deepEqual(filterSkins(catalogue, { ...NO_FILTERS, shelf: "heist", niche: 4 }), []);
  const beside = neighbours(catalogue, findSkin(catalogue, "003") as Catalogue["skins"][number]);
  assert.ok(beside.length > 0 && beside.length <= 4); assert.equal(beside[0]?.shelf, "arpg");
  assert.ok(beside.every(part => part.id !== "003" && !part.retiredIn));
});

test("catalogue: every print is a recorded placeholder file of the stated size", () => {
  const provenance = read("ASSET-PROVENANCE.md");
  assert.deepEqual(catalogue.skins.map(part => part.id).sort(), Object.keys(PRINTS).sort());
  for (const part of catalogue.skins) {
    const file = path.join(web, "public", part.art.src);
    assert.ok(existsSync(file), part.art.src);
    const png = readFileSync(file);
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [part.art.width, part.art.height], part.art.src);
    const digest = createHash("sha256").update(png).digest("hex");
    assert.equal(digest, PRINTS[part.id], part.art.src);
    assert.ok(provenance.includes(digest), `${part.art.src} is recorded in ASSET-PROVENANCE.md`);
    assert.ok(part.art.alt.length > 10, `${part.id} describes its print`);
  }
});

test("catalogue: the pages are preview-only, unindexed while their gate is closed, and missing for a brand without a catalogue", () => {
  const pages = ["src/app/catalogue/page.tsx", "src/app/drops/page.tsx", "src/app/skins/[id]/page.tsx"];
  for (const file of pages) {
    const source = read(file);
    // Each page falls back to plain noindex metadata where it has no route, and its registered metadata is gated (tests/memeskins-seo.test.ts).
    assert.match(source, /privatePageMetadata\(/, `${file} has a noindex fallback`);
    assert.match(source, /if \(!catalogue( \|\| !part)?\) notFound\(\)/, `${file} is a 404 without a catalogue`);
    assert.doesNotMatch(source, /[$£€৳]\s?\d/, `${file} states no price`);
  }
  const skin = read("src/app/skins/[id]/page.tsx");
  assert.match(skin, /export const dynamicParams = false/);
  assert.match(skin, /<button type="button" className="button ms-block" disabled aria-describedby="ms-buy-off">Purchasing unavailable<\/button>/);
  assert.ok(!/onClick|<form|action=/.test(skin), "nothing on the part page adds to a bag or submits");
  for (const sentence of ["paying does not start printing.", "checked by a person.", "No reviews yet.", "We don’t write our own."]) assert.ok(skin.includes(sentence), sentence);
  for (const slot of ["<Slot>price</Slot>", "<Slot>size set, awaiting verified catalog</Slot>", "<Slot>where and how long</Slot>", "<Slot>policy</Slot>"]) assert.ok(skin.includes(slot), slot);
  // The home hero's print links to its own part page.
  const hero = getContent(memeskins, "home").sections[0];
  assert.ok(hero?.type === "password-hero" && hero.print.href === "/skins/004" && findSkin(catalogue, "004"));
});
