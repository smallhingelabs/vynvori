import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { BRANDS, getContent, resolveBrand } from "../src/brands";
import { type Brand, defineBrand, LOOKS } from "../src/brands/schema";
import { dragProgress, FOLD_ANGLE, PEEL_COMMIT, stripFold } from "../src/lib/strip-peel";
import { indexingOpen } from "../src/lib/seo/site";

const web = path.resolve(__dirname, "..");
const memeskins = BRANDS.memeskins as Brand;
const sha256 = (file: string) => createHash("sha256").update(readFileSync(path.join(web, file))).digest("hex");
// biome-ignore lint/suspicious/noExplicitAny: drafts mutate arbitrary nested fields of a cloned config to prove the schema rejects them
type Draft = Record<string, any>;
const reject = (mutate: (brand: Draft) => void, pattern: RegExp) => { const input = structuredClone(memeskins) as Draft; mutate(input); assert.throws(() => defineBrand(input), pattern); };

test("memeskins: the brand is registered, selected only by its exact id, and ships closed", () => {
  assert.equal(resolveBrand("memeskins"), memeskins);
  assert.equal(memeskins.look, "password-catalogue"); assert.ok((LOOKS as readonly string[]).includes(memeskins.look));
  assert.equal(indexingOpen(memeskins.seo), false); assert.equal(memeskins.seo.origin, null); assert.equal(memeskins.seo.launchApproved, false);
  assert.equal(BRANDS.vynvori?.look, "missing-piece"); assert.equal(BRANDS.vynvori?.poweredBy, null);
});

test("memeskins: the home page opens with the password strip and keeps both disclosure sections", () => {
  const types = getContent(memeskins, "home").sections.map(section => section.type);
  assert.equal(types[0], "password-hero");
  assert.ok(types.includes("how-it-works")); assert.ok(types.includes("promise"));
  reject(brand => { brand.pages.home.sections = brand.pages.home.sections.filter((s: { type: string }) => s.type !== "promise"); }, /"promise" section carries a required disclosure/);
  reject(brand => { brand.pages.home.sections.splice(1, 0, { ...structuredClone(BRANDS.vynvori?.pages.home.sections[0]) }); }, /only one opening section/);
  reject(brand => { brand.pages.home.sections[0].print.image.src = "https://elsewhere.example/x.png"; }, /\/assets/);
  reject(brand => { brand.look = "something-else"; }, /look/);
  reject(brand => { brand.poweredBy.promise = "x"; }, /Unrecognized|promise/);
});

test("memeskins: the promise and the human check are code in this look too, and content cannot carry them", () => {
  const renderers = readFileSync(path.join(web, "src/components/sections/password.tsx"), "utf8");
  assert.match(renderers, /export function PartsProcedure\(\) \{/); assert.match(renderers, /export function PartsPromise\(\) \{/);
  for (const sentence of ["You approve it.", "A person checks it.", "Wrong? We reprint it.", "can&apos;t come back for a change of mind", "Paying does not start printing."]) assert.ok(renderers.includes(sentence), sentence);
  for (const sentence of ["Wrong? We reprint it.", "can't come back", "Paying does not start printing"]) assert.ok(!JSON.stringify(memeskins).includes(sentence), sentence);
  // No price, size, date or delivery figure is written anywhere in the brand's content.
  assert.doesNotMatch(JSON.stringify(memeskins.pages), /[$£€৳]\s?\d|\d+\s?(USD|AUD|BDT|days?|weeks?)\b/i);
});

test("memeskins: every asset the brand names exists, and the print is the recorded placeholder file", () => {
  const hero = getContent(memeskins, "home").sections[0];
  assert.equal(hero?.type, "password-hero");
  if (hero?.type !== "password-hero") return;
  const file = path.join(web, "public", hero.print.image.src);
  assert.ok(existsSync(file), hero.print.image.src);
  const png = readFileSync(file);
  assert.equal(png.subarray(1, 4).toString("latin1"), "PNG");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [hero.print.image.width, hero.print.image.height]);
  assert.equal(sha256(`public${hero.print.image.src}`), "6c9d6d38d92d944dbbc8db79e9100954b5a0c90057c2c8bb1fa1f23b68b4dfb8");
  assert.ok(memeskins.poweredBy && existsSync(path.join(web, "public", memeskins.poweredBy.wordmark.src)));
});

test("memeskins: the three self-hosted fonts are the recorded files, each with its licence notice", () => {
  const fonts = {
    "src/fonts/sofia-sans-extra-condensed-latin.woff2": "4c0443d7e9bc0849364b498e8a0acbbafbfd21e69c504b145540df43c3828596",
    "src/fonts/sofia-sans-latin.woff2": "2176b732b7e4e2bf32a38335a1ee0a127efef2478266d3ec2ed806edaf9671a8",
    "src/fonts/azeret-mono-latin.woff2": "d090ca8b9080094d42b06c43f2987bfa8b36fd5565611fd59db84db53c5f74bb",
  };
  const css = readFileSync(path.join(web, "src/app/memeskins.css"), "utf8"), provenance = readFileSync(path.join(web, "ASSET-PROVENANCE.md"), "utf8");
  const loader = readFileSync(path.join(web, "src/brand-fonts/memeskins.ts"), "utf8");
  for (const [file, digest] of Object.entries(fonts)) {
    assert.equal(sha256(file), digest, file);
    assert.ok(loader.includes(`src: "../fonts/${path.basename(file)}"`), `${file} is loaded by src/brand-fonts/memeskins.ts`);
    assert.ok(provenance.includes(digest), `${file} is recorded in ASSET-PROVENANCE.md`);
  }
  for (const notice of ["src/fonts/sofia-sans-OFL.txt", "src/fonts/azeret-mono-OFL.txt"]) assert.match(readFileSync(path.join(web, notice), "utf8"), /SIL Open Font License, Version 1\.1/);
  assert.doesNotMatch(css, /https?:\/\//, "no remote font, image or stylesheet");
  // The fonts reach the page through next/font only (tests/brand-fonts.test.ts), so the stylesheet declares no face of its own
  // and takes each family and fallback stack from the variables next/font defines.
  assert.doesNotMatch(css, /@font-face/);
  for (const role of ["display", "body", "mono"]) assert.match(css, new RegExp(`--ms-${role}:var\\(--font-ms-${role}\\);`));
});

test("memeskins: the stylesheet cannot restyle another brand", () => {
  const css = readFileSync(path.join(web, "src/app/memeskins.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  // Walk the top-level and media-level rules and check every selector is scoped to the brand or to an ms- class.
  const selectors: string[] = [];
  const walk = (block: string) => {
    let depth = 0, start = 0, head = "";
    for (let i = 0; i < block.length; i++) {
      const ch = block[i];
      if (ch === "{") { if (depth === 0) head = block.slice(start, i).trim(); depth++; }
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          const body = block.slice(block.indexOf("{", start) + 1, i);
          if (/^@(media|supports)/.test(head)) walk(body); else if (!head.startsWith("@")) selectors.push(...head.split(",").map(part => part.trim()));
          start = i + 1;
        }
      }
    }
  };
  walk(css);
  assert.ok(selectors.length > 80, `${selectors.length} selectors found`);
  const loose = selectors.filter(selector => !selector.startsWith('html[data-brand="memeskins"]') && !selector.startsWith(".ms-"));
  assert.deepEqual(loose, []);
});

test("memeskins: the strip folds along a mirrored line from the right end to past the left end", () => {
  assert.equal(stripFold(600, 240, 0), null); assert.equal(stripFold(600, 240, -1), null);
  const start = stripFold(600, 240, 0.001), half = stripFold(600, 240, 0.5), end = stripFold(600, 240, 1);
  assert.ok(start && half && end);
  const reach = 120 / Math.tan(FOLD_ANGLE);
  assert.ok(start.foldX > 600, "at the start the fold is still past the right end");
  assert.ok(Math.abs(half.foldX - 300) < 0.01, "half way, the fold crosses the middle");
  assert.ok(Math.abs(end.foldX + reach) < 0.01, "at the end the fold has cleared the left corner");
  const [a, b, c, d] = (end.matrix.match(/-?\d+\.\d+/g) ?? []).map(Number) as [number, number, number, number];
  assert.ok(Math.abs(a * d - b * c + 1) < 1e-4, "a reflection has determinant -1");
  assert.ok(Math.abs(a + d) < 1e-9 && Math.abs(b - c) < 1e-9, "and is symmetric with zero trace");
  assert.match(half.front, /^polygon\(/); assert.match(half.flap, /^polygon\(/); assert.equal(half.origin, "300.00px 120.00px");
});

test("memeskins: a drag follows slower than the finger, and only a real pull finishes the peel", () => {
  assert.equal(dragProgress(-40, 600), 0); assert.equal(dragProgress(0, 600), 0);
  assert.ok(Math.abs(dragProgress(300, 600) - 0.4) < 1e-9); assert.equal(dragProgress(5000, 600), 1.02);
  assert.ok(dragProgress(299, 600) < PEEL_COMMIT && dragProgress(300, 600) >= PEEL_COMMIT - 1e-9);
});

test("memeskins: its own icon set is generated from its mark and served in place of the house icons", async () => {
  const { MS_MARK } = await import("../src/components/memeskins/mark");
  const { HOUSE_MARK, ICON_SCALE, iconSvg, renderIcon } = await import("../src/lib/brand-raster");
  const { iconBase } = await import("../src/brands");
  assert.equal(memeskins.icons, "own"); assert.equal(BRANDS.vynvori?.icons, "house");
  assert.equal(iconBase(memeskins), "/icons/memeskins"); assert.equal(iconBase(BRANDS.vynvori as Brand), "/icons");
  const dir = "public/icons/memeskins";
  assert.equal(readFileSync(path.join(web, dir, "icon.svg"), "utf8"), iconSvg(ICON_SCALE.favicon, MS_MARK));
  assert.notEqual(iconSvg(ICON_SCALE.favicon, MS_MARK), iconSvg(ICON_SCALE.favicon, HOUSE_MARK));
  for (const [file, size] of [["apple-icon.png", 180], ["icon-192.png", 192], ["icon-512.png", 512], ["icon-maskable-512.png", 512]] as const) {
    const png = readFileSync(path.join(web, dir, file));
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [size, size], file);
  }
  const ico = readFileSync(path.join(web, dir, "favicon.ico"));
  assert.equal(ico.readUInt16LE(4), 3); assert.deepEqual([ico[6], ico[22], ico[38]], [16, 32, 48]);
  // Tile corner is carbon, the strip is selection blue, the M is white.
  const px = renderIcon(100, 1, MS_MARK), at = (x: number, y: number) => [...px.subarray((y * 100 + x) * 4, (y * 100 + x) * 4 + 3)];
  assert.deepEqual(at(2, 2), [0x0e, 0x0e, 0x0e]); assert.deepEqual(at(50, 80), [0x24, 0x40, 0xff]); assert.deepEqual(at(18, 30), [0xff, 0xff, 0xff]);
  // Every brand with its own set has the folder the rewrites look for, and no other folder exists there.
  for (const brand of Object.values(BRANDS)) assert.equal(existsSync(path.join(web, "public/icons", brand.id, "favicon.ico")), brand.icons === "own", brand.id);
  const config = readFileSync(path.join(web, "next.config.mjs"), "utf8");
  assert.match(config, /\/\^\[a-z\]\[a-z0-9-\]\{0,31\}\$\/\.test\(process\.env\.BRAND/);
  assert.match(config, /beforeFiles: ownIcons \? \["favicon\.ico", "icon\.svg", "apple-icon\.png"\]/);
});

test("memeskins: the share card, 404, empty bag and studio samples do not borrow the house brand's art", () => {
  const read = (file: string) => readFileSync(path.join(web, file), "utf8");
  const card = read("src/lib/seo/share-card.tsx");
  assert.match(card, /if \(brand\.look === "password-catalogue"\) return renderPasswordCard\(brand\)/);
  const own = card.slice(card.indexOf("async function renderPasswordCard"));
  assert.doesNotMatch(own, /SYMBOL_|archivo|martian/);
  const provenance = read("ASSET-PROVENANCE.md");
  for (const file of ["src/fonts/og/sofia-sans-extra-condensed-og.ttf", "src/fonts/og/azeret-mono-og.ttf"]) {
    assert.ok(own.includes(path.basename(file)), file); assert.ok(provenance.includes(sha256(file)), `${file} is recorded in ASSET-PROVENANCE.md`);
  }
  assert.match(read("src/app/not-found.tsx"), /look === "password-catalogue"[\s\S]*THIS PAGE IS NOT HERE\.[\s\S]*PartsTee outline/);
  const cart = read("src/components/commerce/cart-preview.tsx"); // M4 S11: the closed-gate preview moved here verbatim
  assert.match(cart, /Checkout unavailable/); assert.match(cart, /Nothing equipped\. Yet\./);
  const studio = read("src/app/studio/page.tsx");
  assert.match(studio, /House print · placeholder art/); assert.match(studio, /Sample studies, not generated/);
});
