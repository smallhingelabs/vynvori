import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { BRANDS } from "../src/brands";
import { studioMockSettings } from "../src/studio/settings";

// M6a SM8: the brand sweep of the mock Studio. Pure and deterministic: file reads and the closure switch only. The browser half (BRAND=memeskins
// build, axe and the main path) is scripts/browser-memeskins.mjs through runStudioMainPath, which counts only when the CI brand-memeskins job runs it.
const WEB = resolve(import.meta.dirname, "..");
const read = (relative: string): string => readFileSync(resolve(WEB, relative), "utf8");
const memeskinsCss = read("src/app/memeskins.css");
const SCREEN_CSS = readdirSync(resolve(WEB, "src/studio/screens")).filter(name => name.endsWith(".css"));

test("the memeskins look points every shared role the studio screens read at its own palette", () => {
  const block = /html\[data-brand="memeskins"\]\s*\{([^}]*)\}/.exec(memeskinsCss)?.[1] ?? "";
  const used = new Set<string>();
  for (const file of SCREEN_CSS) for (const match of read(`src/studio/screens/${file}`).matchAll(/var\(--([a-z0-9-]+)/g)) used.add(match[1]!);
  // `--max` is a layout size, not a colour role; every other role the studio reads must be set by the brand.
  for (const role of [...used].filter(name => name !== "max")) assert.match(block, new RegExp(`--${role}\\s*:`), `memeskins sets --${role}`);
});

test("every studio rule in memeskins.css is scoped under the brand, so the house brand's pages are untouched", () => {
  const rules = memeskinsCss.split("\n").filter(line => /\.st-[a-z-]+/.test(line) && !line.trim().startsWith("/*") && !line.trim().startsWith("*"));
  assert.ok(rules.length >= 2, "the brand styles the simulation bar and the studio page");
  for (const line of rules) for (const selector of line.split("{")[0]!.split(",")) assert.match(selector.trim(), /^html\[data-brand="memeskins"\]\s/, `scoped: ${selector.trim()}`);
});

test("the simulation bar stylesheet uses shared roles only and holds no colour of its own", () => {
  const css = read("src/studio/screens/sim-controls.css");
  assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, ""), /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/, "no literal colour");
  assert.match(css, /var\(--control\)/); assert.match(css, /var\(--foreground\)/);
});

test("the five studio pages import the simulation bar stylesheet", () => {
  for (const file of ["page.tsx", "guide/page.tsx", "free/page.tsx", "projects/[projectId]/page.tsx", "projects/[projectId]/history/page.tsx"]) {
    assert.match(read(`src/app/studio/${file}`), /import "@\/studio\/screens\/sim-controls\.css";/, file);
  }
});

test("the mock opens under the memeskins brand only on a non-hosted run with the switch on, and is closed once the brand is launch-approved", () => {
  const brand = BRANDS.memeskins!;
  assert.equal(brand.seo.launchApproved, false, "memeskins is not launch-approved");
  assert.deepEqual(studioMockSettings({ M6A_STUDIO_MOCK: "true" }, brand), { open: true, storefrontId: "memeskins" });
  assert.equal(studioMockSettings({}, brand).open, false, "no switch, closed");
  assert.equal(studioMockSettings({ M6A_STUDIO_MOCK: "true", VERCEL_ENV: "production" }, brand).open, false, "hosted, closed");
  assert.equal(studioMockSettings({ M6A_STUDIO_MOCK: "true" }, { ...brand, seo: { ...brand.seo, launchApproved: true } }).open, false, "launch-approved, closed");
});
