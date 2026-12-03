import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { BRANDS } from "../src/brands";

const web = path.resolve(__dirname, "..");
const read = (file: string) => readFileSync(path.join(web, file), "utf8");
const strip = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const modules = readdirSync(path.join(web, "src/brand-fonts")).filter(file => file.endsWith(".ts")).map(file => file.replace(/\.ts$/, ""));
const fontSources = (module: string) => [...strip(read(`src/brand-fonts/${module}.ts`)).matchAll(/localFont\(\{[^}]*?src:\s*"([^"]+)"[^}]*\}\)/g)].map(match => match[1] as string);
const fontCalls = (module: string) => [...strip(read(`src/brand-fonts/${module}.ts`)).matchAll(/localFont\(\{[^}]*\}\)/g)].map(match => match[0]);

test("brand fonts: every registered brand has its own font module, and no module is orphaned", () => {
  assert.deepEqual([...modules].sort(), Object.keys(BRANDS).sort());
});

test("brand fonts: every module exports the same names the layout reads", () => {
  for (const module of modules) assert.match(strip(read(`src/brand-fonts/${module}.ts`)), /export const fontClassName = /, module);
});

test("brand fonts: the root layout takes its fonts from the build's brand and declares none itself", () => {
  const layout = strip(read("src/app/layout.tsx"));
  assert.match(layout, /from "brand-fonts"/);
  assert.doesNotMatch(layout, /next\/font|localFont|\.\.\/fonts\//);
  assert.match(layout, /className=\{fontClassName\}/);
});

test("brand fonts: next.config.mjs aliases brand-fonts for webpack and Turbopack, defaulting to the house brand", () => {
  const config = read("next.config.mjs");
  assert.match(config, /"brand-fonts\$": path\.join\(root, "apps\/web", brandFontsFile\)/);
  assert.match(config, /resolveAlias: \{ "brand-fonts": `\.\/\$\{brandFontsFile\}` \}/);
  assert.match(config, /: "vynvori"\}\.ts`/);
  // brandId is the same strict pattern the icon switch uses, so the id cannot escape src/brand-fonts.
  assert.match(config, /const brandId = \/\^\[a-z\]\[a-z0-9-\]\{0,31\}\$\/\.test\(process\.env\.BRAND \?\? ""\)/);
});

test("brand fonts: only a brand's own module loads its font files, and other brands' files stay out of it", () => {
  const files = Object.fromEntries(modules.map(module => [module, fontSources(module).map(src => path.basename(src))]));
  for (const module of modules) { assert.ok(files[module]?.length, `${module} loads at least one font`); for (const src of fontSources(module)) assert.ok(existsSync(path.join(web, "src/brand-fonts", src)), `${module}: ${src} exists`); }
  assert.deepEqual(files.vynvori, ["archivo-latin.woff2", "martian-mono-latin.woff2"]);
  for (const file of ["sofia-sans-extra-condensed-latin.woff2", "sofia-sans-latin.woff2", "azeret-mono-latin.woff2"]) assert.ok(files.memeskins?.includes(file), `memeskins loads ${file}`);
  for (const file of ["martian-mono-latin.woff2"]) assert.ok(!files.memeskins?.includes(file), `memeskins does not load ${file}`);
});

test("brand fonts: memeskins preloads its three fonts, and the house font it keeps for the editor is not preloaded", () => {
  const calls = fontCalls("memeskins");
  const archivo = calls.filter(call => call.includes("archivo-latin.woff2"));
  assert.equal(archivo.length, 1); assert.match(archivo[0] as string, /preload: false/);
  for (const call of calls.filter(call => !call.includes("archivo-latin.woff2"))) assert.doesNotMatch(call, /preload: false/);
  assert.equal(calls.length, 4);
  // The house module preloads both of its fonts (next/font default).
  for (const call of fontCalls("vynvori")) assert.doesNotMatch(call, /preload: false/);
});
