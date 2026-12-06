// M4 S11 browser spec (ADR-0030, plan S11): the commerce surfaces with the D14 gate CLOSED, which is every deploy today.
// With the gate closed, /cart must be the bag preview exactly as before, ask nothing of the commerce API and pass axe
// (WCAG 2.2 AA) at every viewport, and /checkout must be the branded, noindex 404. The open cart's states are covered by
// apps/web/tests/commerce-cart.test.ts with synthetic state. No server-backed journey runs here: none exists while the gate is closed.
//
// Usage (the production build must already exist, made with the same BRAND; default brand when BRAND is unset):
//   npm run build:web
//   M0_BROWSER=chromium node scripts/browser-commerce.mjs
// M0_BROWSER and M0_EVIDENCE_DIR behave as in browser-web.mjs. No database. Any request to another origin is aborted and
// fails the run; nothing is filtered, and every console error and CSP violation fails the final check. This harness makes
// no fetch call of its own: readiness and the raw 404 response use node:http against 127.0.0.1.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { launchEngine, resolveEngine } from "./browser-engine.mjs";

for (const name of Object.keys(process.env)) {
  // This spec proves the CLOSED gate. It refuses to run with any commerce or flag opener in its environment.
  if (/^(M4_|FLAGS_|VYNVORI_)/.test(name) && name !== "FLAGS_KILL") throw new Error(`scripts/browser-commerce.mjs runs with the gate closed: unset ${name}.`);
}
const engine = resolveEngine(process.env.M0_BROWSER);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(root, "design/reference/package.json"));
const playwright = require("playwright");
const axe = await fs.readFile(require.resolve("axe-core/axe.min.js"), "utf8");
const output = process.env.M0_EVIDENCE_DIR ?? await fs.mkdtemp(path.join(os.tmpdir(), "VYNVORI-commerce-browser-"));
if (path.resolve(output).startsWith(root + path.sep)) throw new Error("Browser evidence must be outside the checkout.");
await fs.mkdir(output, { recursive: true });
const socket = net.createServer();
await new Promise(resolve => socket.listen(0, "127.0.0.1", resolve));
const port = socket.address().port;
await new Promise(resolve => socket.close(resolve));
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [path.join(root, "scripts/web.mjs"), "start", "--port", String(port), "--hostname", "127.0.0.1"], { cwd: root, env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" }, stdio: ["ignore", "pipe", "pipe"] });
let serverLog = "";
child.stdout.on("data", bytes => { serverLog += bytes; });
child.stderr.on("data", bytes => { serverLog += bytes; });
const result = { date: new Date().toISOString(), mode: `Next.js production build, BRAND=${process.env.BRAND ?? "(default)"}, commerce gate closed`, base, engine: engine.name, browser: "", checks: [], screenshots: [], errors: [], externalRequests: [], commerceRequests: [], cspViolations: [] };
async function check(name, fn) {
  try { await fn(); result.checks.push({ name, status: "PASSED" }); console.log(`PASS ${name}`); }
  catch (error) { result.checks.push({ name, status: "FAILED", error: error.message }); console.error(`FAIL ${name}: ${error.message}`); }
}
const WCAG = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
/** One GET against the local server, without the browser: status, headers and body as the server sent them. */
const get = route => new Promise((resolve, reject) => {
  const request = http.get(base + route, response => {
    let body = "";
    response.setEncoding("utf8");
    response.on("data", chunk => { body += chunk; });
    response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body }));
  });
  request.on("error", reject);
  request.setTimeout(10000, () => request.destroy(new Error(`GET ${route} timed out`)));
});
let browser;
try {
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error(`Server exited: ${serverLog}`);
    try { if ((await get("/api/health")).status === 200) { ready = true; break; } } catch { /* process may still be starting */ }
    await sleep(200);
  }
  assert(ready, "Production startup timed out");
  browser = await launchEngine(playwright, engine);
  result.browser = await browser.version();
  console.log(`Engine ${engine.name} ${result.browser}`);

  const context = await browser.newContext();
  await context.exposeFunction("__vynvoriReportCsp", violation => { result.cspViolations.push(violation); });
  await context.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", event => {
      window.__vynvoriReportCsp(`${event.violatedDirective} blocked=${event.blockedURI} source=${event.sourceFile}:${event.lineNumber}`);
    });
  });
  await context.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) { result.externalRequests.push(url.href); await route.abort(); return; }
    if (url.pathname.startsWith("/api/v1/commerce")) result.commerceRequests.push(url.href);
    await route.continue();
  });
  const page = await context.newPage();
  page.on("pageerror", error => result.errors.push(error.message));
  const expectedNotFound = new Set();
  page.on("console", message => {
    if (message.type() !== "error") return;
    if (/^Failed to load resource: the server responded with a status of 404\b/.test(message.text()) && expectedNotFound.has(message.location().url)) return;
    result.errors.push(message.text());
  });
  // Wait for same-origin `?_rsc=` prefetches before a hard navigation (WebKit cancels them otherwise; see browser-web.mjs).
  const prefetches = new Set();
  const isPrefetch = request => { const url = new URL(request.url()); return url.origin === base && url.searchParams.has("_rsc"); };
  page.on("request", request => { if (isPrefetch(request)) prefetches.add(request); });
  page.on("requestfinished", request => prefetches.delete(request));
  page.on("requestfailed", request => prefetches.delete(request));
  const settlePrefetches = async (quietMs = 250, timeoutMs = 10000) => {
    const deadline = Date.now() + timeoutMs;
    let quietSince = null;
    for (;;) {
      if (prefetches.size) quietSince = null; else quietSince ??= Date.now();
      if (quietSince !== null && Date.now() - quietSince >= quietMs) return;
      if (Date.now() > deadline) throw new Error(`RSC prefetches still in flight after ${timeoutMs} ms`);
      await sleep(25);
    }
  };
  const open = async (route, width, height) => {
    await page.setViewportSize({ width, height });
    await settlePrefetches();
    const response = await page.goto(base + route, { waitUntil: "networkidle" });
    await page.evaluate(() => document.fonts.ready);
    return response;
  };
  const audit = async label => {
    if ((await page.evaluate(() => typeof window.axe)) === "undefined") await page.addScriptTag({ content: axe });
    const found = await page.evaluate(async tags => window.axe.run(document, { runOnly: { type: "tag", values: tags } }), WCAG);
    assert.deepEqual(found.violations.map(v => ({ id: v.id, nodes: v.nodes.map(n => n.target) })), [], `axe ${label}`);
  };
  const noOverflow = async label => {
    const o = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: innerWidth }));
    assert(o.scroll <= o.width + 1, `${label}: horizontal overflow ${JSON.stringify(o)}`);
  };

  // ---- 1. /cart with the gate closed: the preview, unchanged, at every viewport ----
  const viewports = [[320, 640], [390, 844], [768, 1024], [1440, 900], [2560, 1440]];
  for (const [width, height] of viewports) {
    await check(`/cart closed gate: preview, no commerce request, no overflow, WCAG axe ${width}x${height}`, async () => {
      const before = result.commerceRequests.length;
      const response = await open("/cart", width, height);
      assert.equal(response.status(), 200);
      await page.getByRole("heading", { level: 1 }).filter({ hasText: /COMING LATER/i }).waitFor();
      assert.match(await page.locator(".bag-head .meta").first().textContent(), /Bag · preview/);
      assert.equal(await page.locator(".bag-line-list, .bag-tenders").count(), 0, "no open-cart element renders while the gate is closed");
      for (const slot of ["[ rate and estimate ]", "[ total ]"]) assert(await page.locator(".bag-sum .slot", { hasText: slot }).count() > 0, `slot ${slot}`);
      assert.equal(await page.getByRole("button", { name: "Place order" }).count(), 0, "the preview has no Place order button");
      await noOverflow(`/cart ${width}x${height}`);
      await audit(`/cart ${width}x${height}`);
      assert.equal(result.commerceRequests.length, before, `commerce API requested: ${result.commerceRequests.slice(before).join(", ")}`);
      if (width === 390 || width === 1440) { const name = `cart-closed-${width}x${height}.png`; await page.screenshot({ path: path.join(output, name), fullPage: true }); result.screenshots.push(name); }
    });
  }

  // ---- 2. /checkout with the gate closed: the branded, noindex 404, in the server HTML and in the browser ----
  // /checkout is a dynamic page (the gate is read per request, so a build never freezes it), and Next 16 answers notFound() in a
  // dynamic page with the 404 status and headers but draws the branded 404 on the client, as it does for /studio/fixtures/[screenId].
  // The status, noindex and absence of checkout markup are checked on the raw response; the branded page in the browser check below.
  await check("/checkout closed gate: HTTP 404, noindex, nothing of checkout in the server response", async () => {
    const response = await get("/checkout");
    assert.equal(response.status, 404);
    assert.match(response.body, /NEXT_HTTP_ERROR_FALLBACK;404/, "the not-found boundary answers the page");
    assert.match(response.body, /<meta name="robots" content="noindex"\/>/, "noindex robots tag");
    assert.match(String(response.headers["x-robots-tag"] ?? ""), /noindex/, "X-Robots-Tag");
    assert.doesNotMatch(response.body, /Place order|Pay with|bag-tenders|ORDER PLACED/, "no checkout markup leaks into the 404");
  });
  await check("/checkout closed gate: the 404 page in the browser, no commerce request, WCAG axe", async () => {
    const before = result.commerceRequests.length;
    expectedNotFound.add(base + "/checkout");
    const response = await open("/checkout", 1440, 900);
    assert.equal(response.status(), 404);
    await page.locator("#nf-h").waitFor();
    await audit("/checkout 404");
    assert.equal(result.commerceRequests.length, before, "commerce API requested from the 404");
  });

  await check("No external requests, no commerce API request, no console errors, no CSP violations", async () => {
    assert.deepEqual(result.externalRequests, []);
    assert.deepEqual(result.commerceRequests, []);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.cspViolations, []);
  });
} catch (error) {
  result.checks.push({ name: "harness", status: "FAILED", error: error.message });
  console.error(`FAIL harness: ${error.message}`);
} finally {
  await browser?.close();
  child.kill("SIGTERM");
  await fs.writeFile(path.join(output, "commerce-browser-result.json"), JSON.stringify(result, null, 2));
}
const failed = result.checks.filter(item => item.status !== "PASSED");
console.log(`${result.checks.length - failed.length}/${result.checks.length} commerce browser checks passed (${engine.name}). Evidence: ${output}`);
if (failed.length) process.exit(1);
