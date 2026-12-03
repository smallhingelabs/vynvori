import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

// An unknown product handle or skin id must be answered by the server with HTTP 404 and the branded, noindex not-found page
// already in the HTML. A route that prerenders a closed set of params (generateStaticParams) but leaves dynamicParams on
// serves Next's bare error shell for every other value: the status is 404, the body is empty, and the branded page only
// appears after the browser hydrates. A raw fetch, a crawler or a link checker never sees it. scripts/browser-web.mjs
// checks the real response of a built server; this guard keeps the cause from coming back on a new dynamic route.
const app = path.resolve(__dirname, "../src/app");
const pages = (dir: string): string[] => readdirSync(dir).flatMap(name => {
  const full = path.join(dir, name);
  return statSync(full).isDirectory() ? pages(full) : name === "page.tsx" ? [full] : [];
});
const closedSet = pages(app).filter(file => /generateStaticParams/.test(readFileSync(file, "utf8")));
const relative = (file: string) => path.relative(app, file).split(path.sep).join("/");

test("not-found: the routes that prerender a closed set of params are known", () => {
  assert.deepEqual(closedSet.map(relative).sort(), ["products/[handle]/page.tsx", "skins/[id]/page.tsx"]);
});

test("not-found: a route with a closed set of params turns dynamicParams off", () => {
  for (const file of closedSet) {
    const source = readFileSync(file, "utf8");
    assert.match(source, /^export const dynamicParams = false;/m, `${relative(file)} must export dynamicParams = false so an unknown param gets the server-rendered 404`);
    assert.match(source, /\bnotFound\(\)/, `${relative(file)} must call notFound() for a value outside the set`);
  }
});
