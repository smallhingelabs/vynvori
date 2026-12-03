import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { BRANDS } from "../src/brands";
import { catalogueItemListJsonLd } from "../src/lib/seo/json-ld";
import { buildLlmsTxt } from "../src/lib/seo/llms";
import { buildRobots, buildSitemap, cataloguePageMetadata, privatePageMetadata, publicPageMetadata } from "../src/lib/seo/metadata";
import { CATALOGUE_PATH, DROPS_PATH, isPrivatePath, partDescription, partTitle, publicRoutes, routeFor, routeIndexable, skinPath } from "../src/lib/seo/routes";
import { indexingOpen, type SeoState } from "../src/lib/seo/site";
import { inPrint, retired } from "../src/lib/catalogue";

const web = path.resolve(__dirname, "..");
const read = (file: string) => readFileSync(path.join(web, file), "utf8");
const memeskins = BRANDS.memeskins, vynvori = BRANDS.vynvori;
if (!memeskins?.catalogue || !vynvori) throw new Error("memeskins (with its catalogue) and vynvori must be registered");
const catalogue = memeskins.catalogue;
// An example host only: no real domain is set for any brand.
const ORIGIN = "https://memeskins.example";
const OPEN: SeoState = { ...memeskins.seo, origin: ORIGIN, launchApproved: true };
const PUBLIC: SeoState = { ...OPEN, cataloguePublic: true };
const urls = (state: SeoState) => buildSitemap(state, memeskins).map(entry => entry.url);

test("memeskins seo: the catalogue, the drops log and every part in print are registered routes behind their own gate", () => {
  const routes = publicRoutes(memeskins), catalogueRoutes = routes.filter(route => route.gate === "catalogue-public");
  assert.deepEqual(catalogueRoutes.map(route => route.path), [CATALOGUE_PATH, DROPS_PATH, ...inPrint(catalogue).map(part => skinPath(part.id))]);
  assert.equal(inPrint(catalogue).length + retired(catalogue).length, catalogue.skins.length);
  assert.ok(retired(catalogue).length > 0, "the brand keeps a retired part so the rule below is exercised");
  for (const part of retired(catalogue)) assert.ok(!routes.some(route => route.path === skinPath(part.id)), `retired part ${part.id} is not a registered route`);
  assert.deepEqual(publicRoutes(vynvori).filter(route => route.gate === "catalogue-public"), [], "a brand without a catalogue has no catalogue routes");
  assert.equal(routeFor(CATALOGUE_PATH, routes).title, catalogue.meta.catalogue.title);
});

test("memeskins seo: part titles and descriptions are unique, short, and make no price, stock, review or delivery claim", () => {
  const routes = publicRoutes(memeskins).filter(route => route.path.startsWith("/skins/"));
  assert.equal(new Set(routes.map(route => route.title)).size, routes.length, "titles are unique");
  assert.equal(new Set(routes.map(route => route.description)).size, routes.length, "descriptions are unique");
  for (const part of inPrint(catalogue)) {
    const description = partDescription(memeskins, part.id);
    assert.ok(description.length >= 40 && description.length <= 200, `${part.id}: ${description.length} characters`);
    assert.ok(description.startsWith(part.blurb.slice(0, 20)), `${part.id} starts from its own blurb`);
    assert.equal(partTitle(memeskins, part.id), `${part.name} · ${catalogue.partPrefix}-${part.id}`);
  }
  const copy = routes.map(route => `${route.title} ${route.description}`).concat(catalogue.meta.catalogue.description, catalogue.meta.drops.description).join("\n");
  assert.doesNotMatch(copy, /[$€£৳]|\bprices?\b|\bin stock\b|\bratings?\b|\bcustomer reviews?\b|\b\d+ reviews?\b|\bfree shipping\b|\d+\s*(?:days|hours|business)/i);
  assert.throws(() => partDescription(memeskins, "999"), /no part 999/);
});

test("memeskins seo: while the catalogue gate is closed nothing of it is indexable, even with launch approved and an origin", () => {
  assert.equal(indexingOpen(OPEN), true);
  assert.deepEqual(urls(OPEN), [`${ORIGIN}/`, `${ORIGIN}/customize`, `${ORIGIN}/studio`]);
  for (const route of publicRoutes(memeskins).filter(entry => entry.gate === "catalogue-public")) assert.equal(routeIndexable(OPEN, route), false, route.path);
  assert.deepEqual(publicPageMetadata("/skins/004", OPEN, memeskins).robots, { index: false, follow: true });
  assert.deepEqual(publicPageMetadata(DROPS_PATH, OPEN, memeskins).robots, { index: false, follow: true });
  assert.deepEqual(cataloguePageMetadata(false, OPEN, memeskins).robots, { index: false, follow: true });
  // The gate alone opens nothing: without launch approval or an origin the founder's catalogue decision does nothing.
  assert.equal(indexingOpen({ ...memeskins.seo, cataloguePublic: true }), false);
  assert.deepEqual(buildSitemap({ ...memeskins.seo, cataloguePublic: true }, memeskins), []);
  assert.deepEqual(buildRobots({ ...memeskins.seo, cataloguePublic: true }), { rules: [{ userAgent: "*", disallow: "/" }] });
  assert.deepEqual(publicPageMetadata("/skins/004", { ...memeskins.seo, cataloguePublic: true }, memeskins).robots, { index: false, follow: false });
});

test("memeskins seo: once the founder opens the catalogue, the sitemap lists it and the parts in print, never a retired part or a private path", () => {
  const list = urls(PUBLIC);
  assert.ok(list.includes(`${ORIGIN}/catalogue`) && list.includes(`${ORIGIN}/drops`));
  assert.deepEqual(list.filter(url => url.includes("/skins/")), inPrint(catalogue).map(part => `${ORIGIN}${skinPath(part.id)}`));
  assert.ok(!list.some(url => url.endsWith("/skins/012")), "the retired part is not listed");
  for (const url of list) assert.equal(isPrivatePath(new URL(url).pathname), false, url);
  for (const entry of buildSitemap(PUBLIC, memeskins)) assert.equal("lastModified" in entry, false, "no guessed timestamps");
  // The product page and the gallery keep their own gates.
  assert.ok(!list.some(url => url.endsWith("/products/black-oversized-tshirt")) && !list.some(url => url.endsWith("/gallery")));
  assert.deepEqual(publicPageMetadata("/skins/004", PUBLIC, memeskins).alternates, { canonical: `${ORIGIN}/skins/004` });
  assert.deepEqual(publicPageMetadata("/skins/004", PUBLIC, memeskins).robots, { index: true, follow: true });
  // robots keeps its private list; the catalogue is not in it.
  const everyone = (buildRobots(PUBLIC).rules as { userAgent?: string; disallow?: string[] }[]).find(rule => rule.userAgent === "*");
  assert.ok(everyone?.disallow?.every(prefix => !prefix.startsWith("/catalogue") && !prefix.startsWith("/skins") && !prefix.startsWith("/drops")));
});

test("memeskins seo: a filtered or re-sorted catalogue view is never indexed and points at the bare list", () => {
  const filtered = cataloguePageMetadata(true, PUBLIC, memeskins), bare = cataloguePageMetadata(false, PUBLIC, memeskins);
  assert.deepEqual(bare.robots, { index: true, follow: true });
  assert.deepEqual(filtered.robots, { index: false, follow: true });
  assert.deepEqual(filtered.alternates, { canonical: `${ORIGIN}/catalogue` }, "no query string in the canonical");
  assert.deepEqual(bare.alternates, { canonical: `${ORIGIN}/catalogue` });
  assert.match(read("src/app/catalogue/page.tsx"), /cataloguePageMetadata\(Object\.keys\(await searchParams\)\.length > 0\)/);
});

test("memeskins seo: the page files use the registry for a part in print and plain noindex for a retired or unknown part", () => {
  const skin = read("src/app/skins/[id]/page.tsx");
  assert.match(skin, /part\.retiredIn === undefined \? publicPageMetadata\(skinPath\(part\.id\)\) : privatePageMetadata\(/);
  assert.match(skin, /privatePageMetadata\("Part not found"\)/);
  assert.match(read("src/app/drops/page.tsx"), /activeBrand\(\)\.catalogue \? publicPageMetadata\(DROPS_PATH\) : privatePageMetadata\("Drops"\)/);
  assert.deepEqual(privatePageMetadata("x").robots, { index: false, follow: false });
});

test("memeskins seo: catalogue structured data needs an origin, lists names and addresses only, and never an offer or a rating", () => {
  const parts = inPrint(catalogue).map(part => ({ name: part.name, path: skinPath(part.id) }));
  assert.equal(catalogueItemListJsonLd(parts, memeskins.seo), null, "no origin, no structured data");
  assert.equal(catalogueItemListJsonLd([], OPEN), null);
  const list = catalogueItemListJsonLd(parts, OPEN);
  assert.ok(list); assert.equal(list["@type"], "ItemList");
  const elements = list.itemListElement as { position: number; name: string; url: string }[];
  assert.equal(elements.length, parts.length); assert.deepEqual(elements.map(element => element.position), parts.map((_, index) => index + 1));
  for (const element of elements) assert.match(element.url, /^https:\/\/memeskins\.example\/skins\/\d{3}$/);
  assert.doesNotMatch(JSON.stringify(list), /offers|aggregateRating|review|price|availability/i);
  // The part page emits breadcrumbs only, never a Product block, because no part has a verified offer.
  const skin = read("src/app/skins/[id]/page.tsx");
  assert.match(skin, /breadcrumbJsonLd\(/); assert.doesNotMatch(skin, /productJsonLd/);
});

test("memeskins seo: llms.txt lists the catalogue only once it is public, parts under Optional, with no commercial claim", () => {
  const closed = buildLlmsTxt(memeskins.seo, memeskins);
  assert.match(closed, /^# memeskins\n/); assert.match(closed, /Status: private preview/);
  assert.ok(!closed.includes("/catalogue") && !closed.includes("/skins/") && !closed.includes("## Optional"));
  const open = buildLlmsTxt(PUBLIC, memeskins);
  assert.ok(open.includes(`](${ORIGIN}/catalogue)`) && open.includes(`](${ORIGIN}/drops)`));
  const [pages = "", optional = ""] = open.split("## Optional");
  assert.ok(!pages.includes("/skins/") && optional.includes(`](${ORIGIN}/skins/004)`) && !optional.includes("/skins/012)"));
  assert.doesNotMatch(open, /[$€£]|\bprice[sd]? (?:from|at|of)\b|\brating|\breview(?:s|ed) by\b|\bin stock\b|\d+\s*(?:days|hours|business)/i);
  // A brand without a catalogue never grows an Optional section.
  assert.ok(!buildLlmsTxt({ ...vynvori.seo, origin: ORIGIN, launchApproved: true, cataloguePublic: true }, vynvori).includes("## Optional"));
});
