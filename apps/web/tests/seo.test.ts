import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { encodeIco, encodePng, ICON_COLOURS, ICON_SCALE, iconSvg, renderIcon } from "../src/lib/brand-raster";
import { breadcrumbJsonLd, organizationJsonLd, productJsonLd, serializeJsonLd, websiteJsonLd } from "../src/lib/seo/json-ld";
import { buildLlmsTxt } from "../src/lib/seo/llms";
import { AI_TRAINING_AGENTS, buildRobots, buildSitemap, privatePageMetadata, publicPageMetadata, rootMetadata } from "../src/lib/seo/metadata";
import { isPrivatePath, PRIVATE_PREFIXES, PUBLIC_ROUTES } from "../src/lib/seo/routes";
import { activeBrand, BRANDS } from "../src/brands";
import { indexingOpen, SEO_STATE, type SeoState, validOrigin } from "../src/lib/seo/site";

const web = path.resolve(__dirname, "..");
const read = (file: string) => readFileSync(path.join(web, file));
const OPEN: SeoState = { origin: "https://shop.example", launchApproved: true, verifiedOffer: false, galleryModerationLive: false, cataloguePublic: false, aiTraining: "block" };
const rulesOf = (state: SeoState) => { const rules = buildRobots(state).rules; return Array.isArray(rules) ? rules : [rules]; };

test("seo: every indexing switch of every brand ships closed", () => {
  assert.ok(Object.keys(BRANDS).length >= 1);
  for (const [id, brand] of Object.entries(BRANDS)) {
    assert.equal(brand.seo.launchApproved, false, `${id}: launchApproved`); assert.equal(brand.seo.origin, null, `${id}: origin`);
    assert.equal(brand.seo.verifiedOffer, false, `${id}: verifiedOffer`); assert.equal(brand.seo.galleryModerationLive, false, `${id}: galleryModerationLive`); assert.equal(brand.seo.cataloguePublic, false, `${id}: cataloguePublic`);
    assert.equal(brand.seo.aiTraining, "block", `${id}: aiTraining`);
    assert.equal(indexingOpen(brand.seo), false, id);
  }
  assert.equal(SEO_STATE, activeBrand().seo, "the deploy uses its own brand's state");
});

test("seo: while closed, every brand's robots, sitemap, metadata and structured data are closed", () => {
  for (const [id, brand] of Object.entries(BRANDS)) {
    assert.deepEqual(buildRobots(brand.seo), { rules: [{ userAgent: "*", disallow: "/" }] }, id);
    assert.deepEqual(buildSitemap(brand.seo, brand), [], id);
    assert.deepEqual(rootMetadata(brand.seo, brand).robots, { index: false, follow: false }, id);
    for (const route of PUBLIC_ROUTES) assert.deepEqual(publicPageMetadata(route.path, brand.seo, brand).robots, { index: false, follow: false }, `${id} ${route.path}`);
    assert.equal(organizationJsonLd(brand.seo, brand), null, id); assert.equal(websiteJsonLd(brand.seo, brand), null, id);
  }
});

test("seo: the noindex header in next.config.mjs stays until indexing opens, and the two never disagree", () => {
  const config = read("next.config.mjs").toString();
  const header = /\{ key: "X-Robots-Tag", value: "noindex, nofollow" \}/.test(config);
  // The header is set for the whole app and cannot tell brands apart, so it may be dropped only when every brand is open.
  // Opening one brand while another stays closed needs a brand-aware header in the same reviewed PR, with this test changed to match.
  const anyClosed = Object.values(BRANDS).some(brand => !indexingOpen(brand.seo));
  assert.equal(header, anyClosed, "a brand's launchApproved/origin and the X-Robots-Tag header must change together");
  // Payments P5b-2: omor approved the three Stripe.js hosts in his own words (2026-12-06 18:38Z, test mode only); nothing broader.
  assert.match(config, /Content-Security-Policy", value: "default-src 'self'; script-src 'self' 'unsafe-inline' https:\/\/js\.stripe\.com; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' https:\/\/api\.stripe\.com; frame-src 'self' https:\/\/js\.stripe\.com https:\/\/hooks\.stripe\.com; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'"/, "CSP exactly as approved");
});

test("seo: while closed, robots disallows everything, the sitemap is empty and pages are noindex without canonicals", () => {
  assert.deepEqual(buildRobots(SEO_STATE), { rules: [{ userAgent: "*", disallow: "/" }] });
  assert.deepEqual(buildSitemap(SEO_STATE), []);
  const root = rootMetadata(SEO_STATE);
  assert.deepEqual(root.robots, { index: false, follow: false }); assert.equal(root.metadataBase, undefined);
  for (const route of PUBLIC_ROUTES) {
    const meta = publicPageMetadata(route.path, SEO_STATE);
    assert.deepEqual(meta.robots, { index: false, follow: false }, route.path);
    assert.equal(meta.alternates, undefined, `${route.path} has no canonical without an origin`);
    assert.equal(meta.description, route.description);
  }
  assert.equal(organizationJsonLd(SEO_STATE), null); assert.equal(websiteJsonLd(SEO_STATE), null);
  assert.equal(breadcrumbJsonLd([{ name: "Home", path: "/" }], SEO_STATE), null);
});

test("seo: approval alone or an origin alone does not open indexing; a malformed origin never counts", () => {
  assert.equal(indexingOpen({ ...OPEN, origin: null }), false);
  assert.equal(indexingOpen({ ...OPEN, launchApproved: false }), false);
  for (const origin of ["http://shop.example", "https://shop.example/", "https://shop.example/path", "https://shop.example:8443", "https://localhost", "shop.example"]) {
    assert.equal(validOrigin({ ...OPEN, origin }), null, origin); assert.equal(indexingOpen({ ...OPEN, origin }), false, origin);
  }
  assert.equal(indexingOpen(OPEN), true);
});

test("seo: once open, robots keeps private paths out, blocks training crawlers and points at the sitemap", () => {
  const rules = rulesOf(OPEN), everyone = rules.find(rule => rule.userAgent === "*");
  assert.deepEqual(everyone, { userAgent: "*", allow: "/", disallow: [...PRIVATE_PREFIXES] });
  assert.deepEqual(rules.find(rule => Array.isArray(rule.userAgent))?.userAgent, [...AI_TRAINING_AGENTS]);
  assert.equal(buildRobots(OPEN).sitemap, "https://shop.example/sitemap.xml");
  assert.equal(rulesOf({ ...OPEN, aiTraining: "allow" }).length, 1);
  for (const search of ["OAI-SearchBot", "Claude-SearchBot", "PerplexityBot", "Googlebot", "Bingbot"]) assert.ok(!(AI_TRAINING_AGENTS as readonly string[]).includes(search), search);
});

test("seo: the sitemap lists only open public routes, never private ones; product and gallery wait on their own gates", () => {
  const urls = (state: SeoState) => buildSitemap(state).map(entry => entry.url);
  assert.deepEqual(urls(OPEN), ["https://shop.example/", "https://shop.example/customize", "https://shop.example/studio"]);
  assert.ok(urls({ ...OPEN, verifiedOffer: true }).includes("https://shop.example/products/black-oversized-tshirt"));
  assert.ok(urls({ ...OPEN, galleryModerationLive: true }).includes("https://shop.example/gallery"));
  const all = urls({ ...OPEN, verifiedOffer: true, galleryModerationLive: true });
  assert.equal(all.length, PUBLIC_ROUTES.length);
  for (const url of all) assert.equal(isPrivatePath(new URL(url).pathname), false, url);
  for (const entry of buildSitemap(OPEN)) assert.equal("lastModified" in entry, false, "no guessed timestamps");
  assert.deepEqual(publicPageMetadata("/products/black-oversized-tshirt", OPEN).robots, { index: false, follow: true });
  assert.deepEqual(publicPageMetadata("/customize", OPEN).alternates, { canonical: "https://shop.example/customize" });
});

test("seo: private path matching keeps /customize public and its owned drafts private", () => {
  for (const p of ["/account", "/account/orders", "/cart", "/checkout", "/customize/abc", "/customize/abc/review", "/studio/projects/x", "/studio/brief/x", "/studio/guide", "/studio/free", "/studio/fixtures/ST-08", "/api/health", "/auth/tcm/callback"]) assert.equal(isPrivatePath(p), true, p);
  for (const p of ["/", "/customize", "/studio", "/gallery", "/products/black-oversized-tshirt", "/accounts-faq", "/cartography", "/studio/guidebook", "/studio/freedom", "/studio/fixturesque"]) assert.equal(isPrivatePath(p), false, p);
  assert.deepEqual(privatePageMetadata("Cart").robots, { index: false, follow: false });
});

test("seo: the M6a mock Studio paths are private and noindex for every brand, and /studio itself stays public", () => {
  // The mock pages (guide, free, brief, projects, fixtures) can never reach a sitemap or a crawler, whichever brand is deployed.
  for (const [id, brand] of Object.entries(BRANDS)) {
    const open: SeoState = { ...brand.seo, origin: "https://shop.example", launchApproved: true, verifiedOffer: true, galleryModerationLive: true };
    const paths = buildSitemap(open, brand).map(entry => new URL(entry.url).pathname);
    assert.ok(paths.includes("/studio"), id);
    for (const prefix of ["/studio/guide", "/studio/free", "/studio/fixtures/", "/studio/brief/", "/studio/projects/"]) {
      assert.ok(PRIVATE_PREFIXES.includes(prefix as (typeof PRIVATE_PREFIXES)[number]), `${id} ${prefix}`);
      assert.equal(paths.some(entry => entry === prefix || entry.startsWith(prefix)), false, `${id} ${prefix} is not in the sitemap`);
    }
    const everyone = (() => { const rules = buildRobots(open).rules; return (Array.isArray(rules) ? rules : [rules]).find(rule => rule.userAgent === "*"); })();
    assert.ok(Array.isArray(everyone?.disallow) && everyone.disallow.includes("/studio/fixtures/") && everyone.disallow.includes("/studio/guide") && everyone.disallow.includes("/studio/free"), `${id} robots`);
  }
  assert.match(read("src/app/studio/fixtures/[screenId]/page.tsx").toString(), /privatePageMetadata\(/, "the fixture gallery is noindex");
});

test("seo: every registered public route is a real page using its registry metadata; private pages are noindex", () => {
  const pageFile: Record<string, string> = { "/": "src/app/page.tsx", "/customize": "src/app/customize/page.tsx", "/studio": "src/app/studio/page.tsx", "/products/black-oversized-tshirt": "src/app/products/[handle]/page.tsx", "/gallery": "src/app/gallery/page.tsx", "/catalogue": "src/app/catalogue/page.tsx", "/drops": "src/app/drops/page.tsx" };
  // The catalogue routes exist only for a brand with a catalogue; their metadata comes through the helpers tests/memeskins-seo.test.ts checks.
  const catalogueWiring: Record<string, RegExp> = { "/catalogue": /cataloguePageMetadata\(/, "/drops": /publicPageMetadata\(DROPS_PATH\)/, "/skins": /publicPageMetadata\(skinPath\(/ };
  for (const route of PUBLIC_ROUTES) {
    const key = route.path.startsWith("/skins/") ? "/skins" : route.path;
    const file = key === "/skins" ? "src/app/skins/[id]/page.tsx" : pageFile[route.path]; assert.ok(file && existsSync(path.join(web, file)), route.path);
    assert.match(read(file).toString(), catalogueWiring[key] ?? /publicPageMetadata\((?:"[^"]+"|PATH)\)/, route.path);
  }
  for (const file of ["src/app/account/page.tsx", "src/app/cart/page.tsx", "src/app/customize/[compositionId]/page.tsx", "src/app/customize/[compositionId]/review/page.tsx"]) assert.match(read(file).toString(), /privatePageMetadata\(/, file);
});

test("seo: structured data never invents an offer, rating or review, and is safe inside a script element", () => {
  const input = { path: "/products/black-oversized-tshirt", name: "Black oversized tee", description: "d", image: "/assets/blank-garment.png" };
  assert.equal(productJsonLd(input, null, OPEN), null);
  assert.equal(productJsonLd(input, { amount: "29.00", currency: "USD", availability: "InStock" }, SEO_STATE), null, "no origin, no product data");
  assert.equal(productJsonLd(input, { amount: "twenty", currency: "USD", availability: "InStock" }, OPEN), null);
  assert.equal(productJsonLd(input, { amount: "29.00", currency: "usd", availability: "InStock" }, OPEN), null);
  const product = productJsonLd(input, { amount: "29.00", currency: "USD", availability: "InStock" }, OPEN);
  assert.ok(product); assert.equal("aggregateRating" in product, false); assert.equal("review" in product, false);
  const org = organizationJsonLd(OPEN); assert.deepEqual(Object.keys(org ?? {}).sort(), ["@context", "@type", "logo", "name", "url"]);
  const serialized = serializeJsonLd({ "@context": "https://schema.org", "@type": "Thing", name: "</script><script>alert(1)</script>" });
  assert.ok(!serialized.includes("<")); assert.deepEqual(JSON.parse(serialized).name, "</script><script>alert(1)</script>");
});

test("seo: llms.txt states only what is true and says the preview is private", () => {
  const text = buildLlmsTxt(SEO_STATE);
  assert.match(text, /^# VYNVORI\n/); assert.match(text, /Status: private preview/);
  assert.doesNotMatch(text, /[$€£]|\bprice[sd]? (?:from|at|of)\b|\brating|\breview(?:s|ed) by\b|\bin stock\b|\d+\s*(?:days|hours|business)/i);
  for (const route of PUBLIC_ROUTES) assert.ok(text.includes(`](${route.path})`), route.path);
  assert.ok(buildLlmsTxt(OPEN).includes("](https://shop.example/customize)"));
});

test("icons: the committed icon files match the generator, with the right formats and sizes", () => {
  assert.equal(read("src/app/icon.svg").toString(), iconSvg(ICON_SCALE.favicon));
  const png = (file: string, size: number) => {
    const bytes = read(file); assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], file);
    assert.equal(bytes.readUInt32BE(16), size, file); assert.equal(bytes.readUInt32BE(20), size, file);
  };
  png("src/app/apple-icon.png", 180); png("public/icons/icon-192.png", 192); png("public/icons/icon-512.png", 512); png("public/icons/icon-maskable-512.png", 512);
  const ico = read("src/app/favicon.ico");
  assert.equal(ico.readUInt16LE(2), 1); assert.equal(ico.readUInt16LE(4), 3); assert.deepEqual([ico[6], ico[22], ico[38]], [16, 32, 48]);
  assert.equal(encodeIco([{ size: 256, png: encodePng(1, new Uint8Array(4)) }])[6], 0, "256 px is written as 0");
});

test("icons: tile corners are ink and the diamond centre is vermilion", () => {
  const size = 64, px = renderIcon(size, ICON_SCALE.favicon);
  assert.deepEqual([...px.subarray(0, 4)], [...ICON_COLOURS.tile, 255]);
  // Diamond centre in symbol units is (727.5, 194.3) of a 1301.64 x 1000 view, scaled into the tile.
  const w = size * ICON_SCALE.favicon, k = w / 1301.64, x = Math.floor((size - w) / 2 + 727.5 * k), y = Math.floor((size - w * 1000 / 1301.64) / 2 + 194.3 * k);
  assert.deepEqual([...px.subarray((y * size + x) * 4, (y * size + x) * 4 + 3)], [...ICON_COLOURS.accent]);
});

test("fonts: the house brand loads the Latin Archivo subset and its bytes match the provenance record", () => {
  assert.match(read("src/brand-fonts/vynvori.ts").toString(), /src: "\.\.\/fonts\/archivo-latin\.woff2"/);
  const provenance = read("ASSET-PROVENANCE.md").toString();
  for (const file of ["src/fonts/archivo-latin.woff2", "src/fonts/og/archivo-og-display.ttf", "src/fonts/og/martian-mono-og.ttf"]) {
    const sha = createHash("sha256").update(read(file)).digest("hex");
    assert.ok(provenance.includes(sha), `${file} sha256 ${sha} is recorded in ASSET-PROVENANCE.md`);
  }
});
