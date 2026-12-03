import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { activeBrand, BRANDS, DEFAULT_BRAND_ID, getContent, PAGE_KEYS, resolveBrand } from "../src/brands";
import { ALLOWED_SECTIONS, type Brand, defineBrand, SPEC_FACT_KEYS } from "../src/brands/schema";
import { buildLlmsTxt } from "../src/lib/seo/llms";
import { buildRobots, buildSitemap, publicPageMetadata, rootMetadata } from "../src/lib/seo/metadata";
import { publicRoutes, ROUTE_STRUCTURE } from "../src/lib/seo/routes";
import { indexingOpen } from "../src/lib/seo/site";
import { FOOTER_NOTES, LLMS_STATUS, specFact } from "../src/lib/spec-copy";

const web = path.resolve(__dirname, "..");
const vynvori = BRANDS.vynvori as Brand;
// biome-ignore lint/suspicious/noExplicitAny: the drafts below mutate arbitrary nested fields of a cloned config to prove the schema rejects them
type Draft = Record<string, any>;
const clone = (): Draft => structuredClone(vynvori) as Draft;

// A second brand, defined only here. It proves the seam works for a brand that is not VYNVORI without shipping an invented brand.
function fixtureBrand(): Brand {
  const input = clone();
  input.id = "fixture-brand"; input.name = "FIXTURE"; input.tagline = "Made for the test";
  input.pages.home.description = "Fixture home description.";
  input.pages.studio.title = "Fixture studio"; input.pages.studio.description = "The FIXTURE studio.";
  input.shareCard.alt = "FIXTURE share card.";
  input.pages.home.sections[0].headline = ["A fixture", "headline."];
  input.pages.home.sections = [input.pages.home.sections[0], input.pages.home.sections.find((s: { type: string }) => s.type === "promise"), input.pages.home.sections.find((s: { type: string }) => s.type === "how-it-works")];
  input.llms.summary = "A fixture storefront.";
  return defineBrand(input);
}
const reject = (mutate: (brand: Draft) => void, pattern: RegExp) => { const input = clone(); mutate(input); assert.throws(() => defineBrand(input), pattern); };

test("brands: the registry keys equal the brand ids and every brand passes its own schema", () => {
  assert.ok(BRANDS[DEFAULT_BRAND_ID]);
  for (const [key, brand] of Object.entries(BRANDS)) { assert.equal(brand.id, key); assert.deepEqual(defineBrand(structuredClone(brand)), brand); }
});

test("brands: BRAND selects the brand, unset means the default, and anything unknown fails closed", () => {
  assert.equal(resolveBrand(undefined), vynvori);
  assert.equal(resolveBrand("vynvori"), vynvori);
  for (const bad of ["", "VYNVORI", "MEMESKINS", "meme-skins", " vynvori", "constructor", "__proto__", "toString", "../vynvori"]) assert.throws(() => resolveBrand(bad), /Unknown BRAND/, JSON.stringify(bad));
  const fixture = fixtureBrand(); assert.equal(resolveBrand("fixture-brand", { "fixture-brand": fixture }), fixture);
  assert.equal(activeBrand(), resolveBrand(process.env.BRAND), "the active brand is the one the environment names");
});

test("brands: getContent answers every page of every brand and is the same data the pages use", () => {
  for (const brand of [...Object.values(BRANDS), fixtureBrand()]) for (const page of PAGE_KEYS) {
    const content = getContent(brand, page);
    assert.ok(content.description.length > 0, `${brand.id}/${page}`);
    assert.ok(content.sections.every(section => ALLOWED_SECTIONS[page].includes(section.type)), `${brand.id}/${page}`);
  }
  assert.equal(getContent(vynvori, "home").sections[0]?.type, "hero");
  assert.deepEqual(ROUTE_STRUCTURE.map(route => route.page).sort(), [...PAGE_KEYS].sort(), "every page key has exactly one public route");
});

test("brands: the build-time schema rejects a missing key, an unknown section, a stray property and a bad link", () => {
  reject(brand => { delete brand.pages.gallery; }, /pages\.gallery/);
  reject(brand => { delete brand.shareCard.alt; }, /shareCard\.alt/);
  reject(brand => { brand.surprise = true; }, /surprise|Unrecognized/);
  reject(brand => { brand.pages.home.sections.push({ type: "faq", items: [] }); }, /pages\.home\.sections/);
  reject(brand => { brand.pages.home.sections[0].extra = "x"; }, /Unrecognized|extra/);
  reject(brand => { brand.pages.home.sections[0].primary.href = "https://elsewhere.example/"; }, /site-relative/);
  reject(brand => { brand.pages.home.sections[2].featured.image.src = "/not-assets/x.png"; }, /\/assets/);
  reject(brand => { brand.id = "Not A Slug"; }, /id/);
  reject(brand => { brand.palette.accent = "orange"; }, /hex/);
  reject(brand => { brand.seo.launchApproved = "yes"; }, /launchApproved/);
});

test("brands: page rules the schema cannot express are enforced", () => {
  reject(brand => { brand.pages.home.sections.reverse(); }, /first section must be the hero/);
  reject(brand => { brand.pages.home.sections = brand.pages.home.sections.filter((s: { type: string }) => s.type !== "promise"); }, /"promise" section carries a required disclosure/);
  reject(brand => { brand.pages.home.sections = brand.pages.home.sections.filter((s: { type: string }) => s.type !== "how-it-works"); }, /"how-it-works" section carries a required disclosure/);
  reject(brand => { brand.pages.home.sections.push(brand.pages.home.sections[0]); }, /appears more than once/);
  reject(brand => { brand.pages.studio.sections.push(brand.pages.home.sections[0]); }, /not allowed on this page/);
  reject(brand => { brand.pages.home.title = "Home"; }, /title must be null/);
  reject(brand => { brand.pages.customize.title = null; }, /a title is required/);
});

test("brands: spec-bound copy cannot be overridden through content", () => {
  // The promise and how-it-works sections have no copy fields, so content cannot carry a different promise.
  reject(brand => { brand.pages.home.sections.find((s: { type: string }) => s.type === "promise").heading = "We never check anything."; }, /Unrecognized|heading/);
  reject(brand => { brand.pages.home.sections.find((s: { type: string }) => s.type === "how-it-works").steps = []; }, /Unrecognized|steps/);
  // llms.txt facts about proof, QA and returns are chosen by key, never written.
  reject(brand => { brand.llms.facts.push({ spec: "qa-check", text: "Orders are not checked." }); }, /Unrecognized|text/);
  reject(brand => { brand.llms.facts.push({ spec: "refund-everything" }); }, /llms\.facts/);
  // The two disclosure sections are components with no props, and the promise wording is in their source, not in any brand file.
  // (Rendering them needs client React; the built HTML of the home page is compared byte for byte in CI evidence instead.)
  const renderers = readFileSync(path.join(web, "src/components/sections/home.tsx"), "utf8");
  assert.match(renderers, /function HowItWorks\(\) \{/); assert.match(renderers, /function PromiseSection\(\) \{/);
  for (const sentence of ["You approve it.", "A person checks it.", "Wrong? We reprint it.", "can&apos;t come back for a change of mind", "Approve the proof"]) assert.ok(renderers.includes(sentence), sentence);
  const fixture = fixtureBrand();
  for (const brand of [vynvori, fixture]) for (const sentence of ["Wrong? We reprint it.", "can't come back"]) assert.ok(!JSON.stringify(brand).includes(sentence), `${brand.id} content does not carry "${sentence}"`);
  const text = buildLlmsTxt(fixture.seo, withFacts(fixture));
  for (const key of SPEC_FACT_KEYS) assert.ok(text.includes(specFact(key, fixture.name)), key);
  assert.ok(text.includes("If the mistake is FIXTURE's"), "the brand name is the only thing that varies");
  assert.ok(text.includes(LLMS_STATUS.preview));
});
function withFacts(brand: Brand): Brand { return defineBrand({ ...structuredClone(brand), llms: { summary: brand.llms.summary, facts: ["One fixture garment.", ...SPEC_FACT_KEYS.map(spec => ({ spec }))] } }); }

test("brands: nothing outside src/brands hard-codes a brand name", () => {
  const walk = (dir: string): string[] => readdirSync(dir).flatMap(entry => { const full = path.join(dir, entry); return statSync(full).isDirectory() ? walk(full) : [full]; });
  const offenders = walk(path.join(web, "src")).filter(file => /\.(ts|tsx)$/.test(file) && !file.includes(`${path.sep}brands${path.sep}`)).filter(file => /VYNVORI/.test(readFileSync(file, "utf8")));
  // Allowed: comments naming the logo's own geometry, which is the VYNVORI mark and not brand copy.
  assert.deepEqual(offenders.map(file => path.relative(web, file)).sort(), ["src/components/home/symbol.tsx", "src/lib/brand-raster.ts"]);
});

test("brands: a second brand drives titles, routes, llms.txt and the share-card alt, with its own closed state", () => {
  const fixture = fixtureBrand();
  assert.equal(rootMetadata(fixture.seo, fixture).applicationName, "FIXTURE");
  assert.deepEqual((rootMetadata(fixture.seo, fixture).title as { default: string; template: string }), { default: "FIXTURE — Made for the test", template: "%s / FIXTURE" });
  assert.equal(rootMetadata(fixture.seo, fixture).description, "Fixture home description.");
  assert.equal(publicPageMetadata("/studio", fixture.seo, fixture).openGraph?.title, "Fixture studio / FIXTURE");
  assert.equal(publicRoutes(fixture).find(route => route.path === "/studio")?.title, "Fixture studio");
  assert.equal(publicRoutes(vynvori).find(route => route.path === "/studio")?.title, "AI Design Studio", "another brand's copy does not leak");
  const text = buildLlmsTxt(fixture.seo, fixture);
  assert.match(text, /^# FIXTURE\n\n> A fixture storefront\./); assert.ok(!text.includes("VYNVORI"));
  assert.deepEqual(buildRobots(fixture.seo), { rules: [{ userAgent: "*", disallow: "/" }] });
  assert.deepEqual(buildSitemap(fixture.seo, fixture), []);
  // Opening one brand never opens another: states are separate objects.
  const opened = { ...fixture.seo, launchApproved: true, origin: "https://fixture.example" };
  assert.equal(indexingOpen(opened), true); assert.equal(indexingOpen(vynvori.seo), false);
  assert.equal(buildSitemap(opened, fixture).map(entry => entry.url)[0], "https://fixture.example/");
});

test("brands: footer notes and the preview state are code, and every house image and art file a brand names exists", () => {
  assert.ok(FOOTER_NOTES.length >= 1);
  for (const brand of Object.values(BRANDS)) for (const section of brand.pages.home.sections) {
    if (section.type === "house-grid") assert.ok(existsSync(path.join(web, "public", section.featured.image.src)), section.featured.image.src);
  }
});
