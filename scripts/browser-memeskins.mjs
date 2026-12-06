// Browser spec set for the memeskins brand (BRAND=memeskins). scripts/browser-web.mjs hardcodes the house brand's routes
// and copy, so this file covers what that harness cannot: the home page with its peel strip, the catalogue and its
// filters, a part's page and its one-tap explainer, the drops log, the 404 and the empty bag, with the accessibility
// basics (focus, keyboard, axe WCAG 2.2 AA) on each. It never touches browser-web.mjs or its expectations.
//
// Usage (the production build must already exist, made with the same BRAND):
//   BRAND=memeskins npm run build:web
//   BRAND=memeskins M0_BROWSER=chromium node scripts/browser-memeskins.mjs
// M0_BROWSER and M0_EVIDENCE_DIR behave as in browser-web.mjs. No database, no network beyond 127.0.0.1: any request to
// another origin is aborted and fails the run.
//
// Rules shared with browser-web.mjs: nothing is filtered, every console error and CSP violation fails the final check,
// and the harness waits for in-flight RSC prefetches before a hard navigation (WebKit cancels them otherwise and logs a
// console error that comes from the harness's timing, not from the app).
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { launchEngine, resolveEngine } from "./browser-engine.mjs";
import { runStudioMainPath } from "./browser-studio-scenarios.mjs";

// Fail before anything is started: a spec written for one brand must never run against another build.
if (process.env.BRAND !== "memeskins") throw new Error("scripts/browser-memeskins.mjs needs BRAND=memeskins (and a production build made with it).");
const engine = resolveEngine(process.env.M0_BROWSER);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(root, "design/reference/package.json"));
const playwright = require("playwright");
const axe = await fs.readFile(require.resolve("axe-core/axe.min.js"), "utf8");
const output = process.env.M0_EVIDENCE_DIR ?? await fs.mkdtemp(path.join(os.tmpdir(), "VYNVORI-memeskins-browser-"));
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
const result = { date: new Date().toISOString(), mode: "Next.js production build, BRAND=memeskins", base, engine: engine.name, browser: "", checks: [], screenshots: [], errors: [], externalRequests: [], failedAssets: [], cspViolations: [] };
async function check(name, fn) {
  try { await fn(); result.checks.push({ name, status: "PASSED" }); console.log(`PASS ${name}`); }
  catch (error) { result.checks.push({ name, status: "FAILED", error: error.message }); console.error(`FAIL ${name}: ${error.message}`); }
}
const WCAG = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let browser;
try {
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error(`Server exited: ${serverLog}`);
    try { const response = await fetch(`${base}/api/health`); if (response.ok) { ready = true; break; } } catch { /* process may still be starting */ }
    await sleep(200);
  }
  assert(ready, "Production startup timed out");
  browser = await launchEngine(playwright, engine);
  result.browser = await browser.version();
  console.log(`Engine ${engine.name} ${result.browser}`);

  // One context for every scenario that runs script. Violations of the Content-Security-Policy arrive as DOM events.
  const context = await browser.newContext();
  await context.exposeFunction("__vynvoriReportCsp", violation => { result.cspViolations.push(violation); });
  await context.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", event => {
      window.__vynvoriReportCsp(`${event.violatedDirective} blocked=${event.blockedURI} source=${event.sourceFile}:${event.lineNumber}`);
    });
  });
  const guardOrigin = async ctx => ctx.route("**/*", async route => {
    if (new URL(route.request().url()).origin !== base) { result.externalRequests.push(route.request().url()); await route.abort(); }
    else await route.continue();
  });
  await guardOrigin(context);
  const page = await context.newPage();
  page.on("pageerror", error => result.errors.push(error.message));
  // Chromium and WebKit log "Failed to load resource ... 404" for a document the harness itself asked for. Only a URL that a
  // scenario registered with `open404` is allowed that one message; any other console error, and a 404 for any other URL, still fails.
  const expectedNotFound = new Set();
  page.on("console", message => {
    if (message.type() !== "error") return;
    if (/^Failed to load resource: the server responded with a status of 404\b/.test(message.text()) && expectedNotFound.has(message.location().url)) return;
    result.errors.push(message.text());
  });
  page.on("response", response => { if (response.status() >= 400 && /\/_next\/|\/assets\//.test(response.url())) result.failedAssets.push(response.url()); });

  // See the header comment: wait for same-origin `?_rsc=` prefetches to settle before any hard navigation.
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
      if (Date.now() > deadline) throw new Error(`RSC prefetches still in flight after ${timeoutMs} ms: ${[...prefetches].map(request => request.url()).join(", ")}`);
      await sleep(25);
    }
  };
  const hardNavigate = page.goto.bind(page);
  const hardReload = page.reload.bind(page);
  page.goto = async (url, options) => { await settlePrefetches(); return hardNavigate(url, options); };
  page.reload = async options => { await settlePrefetches(); return hardReload(options); };

  // ---- helpers ----
  const open = async (route, width = 1440, height = 900) => {
    await page.setViewportSize({ width, height });
    const response = await page.goto(base + route, { waitUntil: "networkidle" });
    await page.evaluate(() => document.fonts.ready);
    return response;
  };
  const open404 = async (route, width = 1440, height = 900) => { expectedNotFound.add(base + route); return open(route, width, height); };
  const main = () => page.locator("main");
  // Brings every image that takes up space into view and waits for it. Images the layout hides (display: none, such as the shelf
  // thumbnails on a phone) are never requested by a browser, so they are not part of what a visitor sees.
  const loadVisibleImages = () => page.evaluate(async () => {
    const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve()));
    for (const image of document.images) {
      if (image.getClientRects().length === 0) continue;
      image.scrollIntoView({ block: "center", inline: "nearest" });
      const deadline = performance.now() + 5000;
      while (!(image.complete && image.naturalWidth > 0) && performance.now() < deadline) await frame();
    }
    window.scrollTo(0, 0);
  });
  const audit = async label => {
    if ((await page.evaluate(() => typeof window.axe)) === "undefined") await page.addScriptTag({ content: axe });
    const found = await page.evaluate(async tags => window.axe.run(document, { runOnly: { type: "tag", values: tags } }), WCAG);
    assert.deepEqual(found.violations.map(v => ({ id: v.id, nodes: v.nodes.map(n => n.target) })), [], `axe ${label}`);
  };
  const noOverflow = async label => {
    const o = await page.evaluate(() => {
      const clipped = el => { for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) if (getComputedStyle(up).overflowX !== "visible") return true; return false; };
      // Name the elements that stick out of the viewport (those inside a scroll container do not count), so a failure on an engine we cannot run locally is diagnosable.
      const culprits = [...document.querySelectorAll("body *")].filter(el => el.getBoundingClientRect().right > innerWidth + 1 && !clipped(el)).slice(0, 8)
        .map(el => `${el.tagName.toLowerCase()}.${String(el.getAttribute("class") ?? "").slice(0, 40)} right=${Math.round(el.getBoundingClientRect().right)} width=${Math.round(el.getBoundingClientRect().width)}`);
      return { scroll: document.documentElement.scrollWidth, width: innerWidth, culprits };
    });
    assert(o.scroll <= o.width + 1, `${label}: horizontal overflow ${JSON.stringify(o)}`);
  };
  const shot = async name => { await page.screenshot({ path: path.join(output, name), fullPage: true }); result.screenshots.push(name); };
  // React attaches its props to the element when it hydrates; a click before that does nothing.
  const hydrated = selector => page.waitForFunction(sel => { const el = document.querySelector(sel); return !!el && Object.keys(el).some(key => key.startsWith("__reactProps")); }, selector);
  const focusRing = locator => locator.evaluate(el => { const s = getComputedStyle(el); return { style: s.outlineStyle, width: Number.parseFloat(s.outlineWidth) }; });
  // Presses Tab until the element matching `selector` has focus (at most `limit` presses), so the test follows the real tab order.
  const tabTo = async (selector, limit = 40) => {
    for (let press = 0; press < limit; press++) {
      await page.keyboard.press("Tab");
      if (await page.evaluate(sel => document.activeElement?.matches(sel) ?? false, selector)) return press + 1;
    }
    throw new Error(`${selector} was not reached with ${limit} Tab presses`);
  };
  const freshHome = async () => {
    await open("/");
    await page.evaluate(() => sessionStorage.clear());
    await page.reload({ waitUntil: "networkidle" });
    await page.locator(".ms-strip").waitFor();
    await hydrated(".ms-strip");
  };
  const peeled = () => page.locator(".ms-hero-art.is-peeled").waitFor({ timeout: 5000 });

  // ---- 1. Every route renders in the memeskins brand, without overflow or WCAG violations ----
  const routes = [
    ["/", "game merch for people who were there"], ["/catalogue", "catalogue"], ["/drops", "every drop is a version"],
    ["/skins/001", "one more run"], ["/skins/012", "the tank left"], ["/cart", "coming later"], ["/studio", "a collection"],
    ["/customize", "your art"], ["/gallery", "personal first"], ["/account", "coming later"], ["/products/black-oversized-tshirt", "the black"],
  ];
  const viewports = [[320, 640], [390, 844], [768, 1024], [1440, 900], [2560, 1440]];
  for (const [width, height] of viewports) {
    for (const [route, heading] of routes) {
      await check(`Route, layout, assets and WCAG axe ${route} ${width}x${height}`, async () => {
        const response = await open(route, width, height);
        assert.equal(response.status(), 200);
        await page.getByRole("heading", { level: 1 }).filter({ hasText: heading }).waitFor();
        assert.equal(await page.locator("html").getAttribute("data-brand"), "memeskins", "page is not rendered in the memeskins brand");
        await loadVisibleImages();
        await page.waitForFunction(() => [...document.images].every(img => img.getClientRects().length === 0 || (img.complete && img.naturalWidth > 0)));
        await noOverflow(`${route} ${width}x${height}`);
        const font = await page.evaluate(() => document.fonts.check(`16px "${getComputedStyle(document.body).fontFamily.split(",")[0].replaceAll('"', "")}"`));
        assert(font, "body font did not load");
        await audit(`${route} ${width}x${height}`);
        if (width === 390 || width === 1440) await shot(`${route === "/" ? "home" : route.slice(1).replaceAll("/", "-")}-${width}x${height}.png`);
      });
    }
  }

  // ---- 2. Header, skip link and keyboard ----
  await check("Brand chrome: memeskins wordmark, own navigation, powered-by VYNVORI, no house-brand copy", async () => {
    await open("/");
    assert.equal(await page.locator("header .ms-wm").textContent(), "memeskins");
    const nav = page.getByRole("navigation", { name: "Main navigation" });
    for (const [label, href] of [["Catalogue", "/catalogue"], ["Drops", "/drops"], ["Make your own", "/customize"], ["Studio", "/studio"]]) {
      assert.equal(await nav.getByRole("link", { name: label, exact: true }).getAttribute("href"), href);
    }
    assert.equal(await page.locator("header").getByRole("link", { name: /^Bag/ }).getAttribute("href"), "/cart");
    assert.equal(await page.locator("footer").getByRole("img", { name: "VYNVORI" }).count(), 1, "powered-by wordmark missing");
    assert.doesNotMatch(await page.locator("body").innerText(), /nobody else has/i);
    assert.match(await page.title(), /memeskins/i);
  });
  await check("Keyboard: skip link is first, has a visible focus ring and moves focus to main", async () => {
    await open("/", 390, 844);
    await page.keyboard.press("Tab");
    assert.equal(await page.locator(":focus").innerText(), "Skip to content");
    const ring = await focusRing(page.locator(":focus"));
    assert.notEqual(ring.style, "none"); assert(ring.width >= 2, `focus ring is ${ring.width}px wide`);
    await page.keyboard.press("Enter");
    assert.equal(await page.locator(":focus").getAttribute("id"), "main");
  });
  await check("Keyboard: every header link takes focus with a visible ring and the current page is marked", async () => {
    for (const [width, height] of [[320, 640], [1440, 900]]) {
      await open("/catalogue", width, height);
      const links = page.locator("header a");
      const count = await links.count();
      assert(count >= 6, `expected the wordmark, four navigation links, Account and Bag, found ${count}`);
      for (let index = 0; index < count; index++) {
        await links.nth(index).focus();
        const ring = await focusRing(links.nth(index));
        assert.notEqual(ring.style, "none", `header link ${index} at ${width}px has no focus ring`);
      }
      assert.equal(await page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Catalogue", exact: true }).getAttribute("aria-current"), "page");
    }
  });
  await check("Header navigation reaches Catalogue, Drops, Make your own, Studio, Account and the Bag", async () => {
    await open("/", 1440, 900);
    const nav = page.getByRole("navigation", { name: "Main navigation" });
    for (const [label, route] of [["Catalogue", "/catalogue"], ["Drops", "/drops"], ["Make your own", "/customize"], ["Studio", "/studio"]]) {
      await nav.getByRole("link", { name: label, exact: true }).click(); await page.waitForURL(base + route);
    }
    await page.locator("header").getByRole("link", { name: "Account", exact: true }).click(); await page.waitForURL(`${base}/account`);
    await page.locator("header").getByRole("link", { name: /^Bag/ }).click(); await page.waitForURL(`${base}/cart`);
    await page.locator("header .ms-wm").click(); await page.waitForURL(`${base}/`);
  });

  // ---- 3. Home: the peel strip ----
  await check("Peel strip: sealed state names the strip, keeps the whole print for assistive technology and is one button", async () => {
    await freshHome();
    const strip = page.locator(".ms-strip");
    assert.equal(await strip.count(), 1);
    assert.equal(await strip.getAttribute("aria-label"), "Password required. Tap, or drag the tab, to reveal. Peel the strip to show the whole print.");
    assert.equal(await strip.getAttribute("aria-controls"), "ms-hero-print");
    assert.equal(await page.locator("#ms-hero-print").count(), 1, "aria-controls target is missing");
    assert.equal(await page.getByRole("img", { name: /^Print: / }).count(), 1, "the whole print must stay described while the strip covers it");
    assert.match(await page.locator(".ms-hero-cap").innerText(), /half a password/);
    assert.equal(await page.locator(".ms-hero-explain").count(), 0, "the explanation must wait until the strip is off");
    await shot("home-peel-sealed-1440x900.png");
  });
  await check("Peel strip: a tap removes it, reveals the part and its explainer link, and the choice lasts the session", async () => {
    await freshHome();
    await page.locator(".ms-strip").click();
    await peeled();
    assert.equal(await page.locator(".ms-strip").count(), 0, "a peeled strip must leave the tab order");
    const cap = page.locator(".ms-hero-cap");
    assert.match(await cap.innerText(), /SKN-\d{3}/);
    assert.match(await page.locator(".ms-hero-explain").innerText(), /uninitiated/);
    const part = await cap.getByRole("link").first().getAttribute("href");
    assert.match(part, /^\/skins\/\d{3}$/);
    assert.equal(await cap.getByRole("link", { name: /for the uninitiated/ }).getAttribute("href"), `${part}#why`);
    assert.match(await page.locator(".ms-hero-art [aria-live]").innerText(), /^Revealed\. /);
    assert.equal(await page.evaluate(() => sessionStorage.getItem("ms-peeled")), "1");
    await shot("home-peel-revealed-1440x900.png");
    await page.reload({ waitUntil: "networkidle" });
    await page.locator(".ms-hero-art.is-peeled").waitFor();
    assert.equal(await page.locator(".ms-strip").count(), 0, "the strip came back after a reload in the same session");
  });
  await check("Peel strip by keyboard: reachable by Tab, visible focus ring, Enter peels and focus lands on the caption", async () => {
    await freshHome();
    await tabTo(".ms-strip");
    const ring = await focusRing(page.locator(".ms-strip"));
    assert.notEqual(ring.style, "none"); assert(ring.width >= 2, `focus ring on the strip is ${ring.width}px wide`);
    await page.keyboard.press("Enter");
    await peeled();
    await page.waitForFunction(() => document.activeElement?.classList.contains("ms-hero-cap"), null, { timeout: 5000 });
    assert.equal(await page.locator(":focus").getAttribute("tabindex"), "-1");
  });
  await check("Peel strip by keyboard: Space peels as well", async () => {
    await freshHome();
    await page.locator(".ms-strip").focus();
    await page.keyboard.press("Space");
    await peeled();
  });
  await check("Peel strip by drag: a short pull settles back, a long pull peels", async () => {
    await freshHome();
    const strip = page.locator(".ms-strip");
    const box = await strip.boundingBox();
    const y = box.y + box.height / 2, startX = box.x + box.width - 12;
    const pull = async fraction => {
      await page.mouse.move(startX, y); await page.mouse.down();
      const steps = 12;
      for (let step = 1; step <= steps; step++) await page.mouse.move(startX - (box.width * fraction * step) / steps, y);
      await page.mouse.up();
    };
    await pull(0.2);
    await page.waitForFunction(() => { const front = document.querySelector(".ms-strip-front"); return !!front && front.style.clipPath === ""; }, null, { timeout: 5000 });
    assert.equal(await page.locator(".ms-hero-art.is-peeled").count(), 0, "a short pull must not peel the strip");
    assert.equal(await strip.count(), 1);
    await pull(0.9);
    await peeled();
  });
  await check("Peel strip with reduced motion: the strip fades away instead of folding", async () => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    try {
      await freshHome();
      await page.locator(".ms-strip").click();
      await peeled();
      assert.equal(await page.locator(".ms-strip").count(), 0);
    } finally { await page.emulateMedia({ reducedMotion: "no-preference" }); }
  });
  await check("Peeled caption links lead to the part, with its explainer open on arrival", async () => {
    await freshHome();
    await page.locator(".ms-strip").click();
    await peeled();
    await page.locator(".ms-hero-cap").getByRole("link", { name: /for the uninitiated/ }).click();
    await page.waitForURL(/\/skins\/\d{3}#why$/);
    await page.waitForFunction(() => document.querySelector("details#why")?.open === true, null, { timeout: 5000 });
  });
  await check("Home sections: patch notes, procedure, shelves and niche entries lead into the filtered catalogue", async () => {
    await open("/");
    await page.getByRole("heading", { level: 2, name: /^Patch notes v/ }).waitFor();
    await page.getByRole("heading", { level: 2, name: "How it works." }).waitFor();
    assert.equal(await page.locator("ol.ms-how > li").count(), 3);
    assert.match(await main().textContent(), /A person checks the print/);
    const shelf = page.locator(".ms-shelf").first();
    const href = await shelf.getAttribute("href");
    assert.match(href, /^\/catalogue\?shelf=/);
    await shelf.click(); await page.waitForURL(base + href);
    await page.locator('.ms-cat-rail [aria-current="true"]').first().waitFor();
    await open("/");
    await page.locator(".ms-niche-row a").nth(2).click();
    await page.waitForURL(`${base}/catalogue?niche=3`);
  });

  // ---- 4. Catalogue and filters ----
  const tileInfo = () => page.evaluate(() => [...document.querySelectorAll(".ms-cat-main ul.ms-grid > li")].map(li => ({
    href: li.querySelector("a")?.getAttribute("href"), no: li.querySelector(".ms-no")?.textContent, shelf: li.querySelector(".ms-up")?.textContent ?? "",
    level: Number((li.querySelector(".ms-pips")?.getAttribute("aria-label") ?? "").match(/level (\d)/)?.[1]), fresh: !!li.querySelector(".ms-tile-new"), retired: li.classList.contains("is-ret"),
  })));
  const statusCount = async () => Number((await page.locator('.ms-cat-bar [role="status"]').innerText()).match(/^(\d+) parts?/)[1]);
  // After a filter link the URL changes first; wait until the list and the status line agree again.
  const listSettled = () => page.waitForFunction(() => {
    const status = document.querySelector('.ms-cat-bar [role="status"]')?.textContent?.match(/^(\d+) parts?/);
    return !!status && Number(status[1]) === document.querySelectorAll(".ms-cat-main ul.ms-grid > li").length;
  });
  const rail = () => page.locator(".ms-cat-rail");
  const linksIn = selector => rail().locator(selector).evaluateAll(links => links.map(a => ({ href: a.getAttribute("href"), text: a.textContent })));
  await check("Catalogue: every part is listed, the counts agree and retired parts come last", async () => {
    await open("/catalogue");
    await listSettled();
    const tiles = await tileInfo();
    const header = await page.locator(".ms-page-head").innerText();
    const [, inPrint, gone] = header.match(/(\d+) in print · (\d+) retired/);
    assert.equal(tiles.length, Number(inPrint) + Number(gone), "tiles do not equal parts in print plus retired parts");
    assert.equal(await statusCount(), tiles.length);
    assert.equal(tiles.filter(tile => tile.retired).length, Number(gone));
    const firstRetired = tiles.findIndex(tile => tile.retired);
    assert(firstRetired === -1 || tiles.slice(firstRetired).every(tile => tile.retired), "a retired part is listed before one in print");
    assert.deepEqual(tiles.map(tile => tile.no), [...new Set(tiles.map(tile => tile.no))], "a part is listed twice");
    assert(tiles.every(tile => /^\/skins\/\d{3}$/.test(tile.href)));
    assert.match(await page.locator(".ms-tile.is-ret").first().innerText(), /retired in v\d+\.\d+/i);
    await shot("catalogue-1440x900.png");
  });
  await check("Catalogue: each shelf filter updates the URL, the marked link, the status and the tiles", async () => {
    await open("/catalogue");
    const shelves = (await linksIn(".ms-rail-list a")).filter(link => link.href !== "/catalogue");
    assert(shelves.length >= 3, "expected several shelves");
    for (const shelf of shelves) {
      await open("/catalogue");
      await rail().locator(`.ms-rail-list a[href="${shelf.href}"]`).click();
      await page.waitForURL(base + shelf.href);
      await listSettled();
      const tiles = await tileInfo();
      const badge = Number(shelf.text.match(/(\d+)$/)[1]);
      assert.equal(tiles.length, badge, `${shelf.href}: the shelf says ${badge} parts, the list has ${tiles.length}`);
      assert.equal(new Set(tiles.map(tile => tile.shelf)).size, 1, `${shelf.href}: more than one shelf is listed`);
      assert.equal(await rail().locator('.ms-rail-list a[aria-current="true"]').first().getAttribute("href"), shelf.href);
      assert.match(await page.locator('.ms-cat-bar [role="status"]').innerText(), /· 1 filter on/);
    }
  });
  await check("Catalogue: each niche level lists only parts of that level", async () => {
    await open("/catalogue");
    const levels = (await linksIn(".ms-seg a")).filter(link => link.href !== "/catalogue");
    assert.equal(levels.length, 4);
    for (const [index, level] of levels.entries()) {
      await open("/catalogue");
      await rail().locator(`.ms-seg a[href="${level.href}"]`).click();
      await page.waitForURL(base + level.href);
      await listSettled();
      const tiles = await tileInfo();
      assert(tiles.length > 0, `${level.href} lists nothing`);
      assert(tiles.every(tile => tile.level === index + 1), `${level.href}: a part of another level is listed`);
      assert.equal(await rail().locator('.ms-seg a[aria-current="true"]').getAttribute("href"), level.href);
    }
  });
  await check("Catalogue: the new-drop toggle shows only parts added in the newest version and toggles back", async () => {
    await open("/catalogue");
    const all = (await tileInfo()).length;
    const toggle = rail().locator(".ms-check");
    await toggle.click(); await page.waitForURL(`${base}/catalogue?fresh=1`); await listSettled();
    const fresh = await tileInfo();
    assert(fresh.length > 0 && fresh.length < all, "the toggle did not narrow the list");
    assert(fresh.every(tile => tile.fresh && !tile.retired), "a part that is not new is listed");
    assert.equal(await toggle.getAttribute("aria-current"), "true");
    await toggle.click(); await page.waitForURL(`${base}/catalogue`); await listSettled();
    assert.equal((await tileInfo()).length, all);
  });
  await check("Catalogue: sort by part number orders ascending and the choice survives a filter", async () => {
    await open("/catalogue");
    await page.locator(".ms-cat-sort").getByRole("link", { name: "part number" }).click();
    await page.waitForURL(`${base}/catalogue?sort=no`); await listSettled();
    const inPrint = (await tileInfo()).filter(tile => !tile.retired).map(tile => tile.no);
    assert.deepEqual(inPrint, [...inPrint].sort(), "parts are not in part-number order");
    assert.equal(await page.locator('.ms-cat-sort [aria-current="true"]').innerText(), "part number");
    await rail().locator(".ms-check").click();
    await page.waitForURL(`${base}/catalogue?fresh=1&sort=no`);
  });
  await check("Catalogue: a filter with no parts shows an honest empty state and Reset filters restores the list", async () => {
    await open("/catalogue");
    const all = (await tileInfo()).length;
    // Placeholder data: the creature shelf has no part in the newest drop. If the catalogue changes, pick another empty pair.
    await open("/catalogue?shelf=critters&fresh=1");
    await page.getByRole("heading", { level: 2, name: "No passwords match." }).waitFor();
    assert.equal(await statusCount(), 0);
    assert.equal((await tileInfo()).length, 0);
    assert.match(await page.locator('.ms-cat-bar [role="status"]').innerText(), /2 filters on/);
    await audit("catalogue empty state");
    await shot("catalogue-empty-1440x900.png");
    await main().getByRole("link", { name: "Reset filters" }).first().click();
    await page.waitForURL(`${base}/catalogue`); await listSettled();
    assert.equal((await tileInfo()).length, all);
  });
  await check("Catalogue: unknown filter values are ignored, never echoed", async () => {
    await open("/catalogue?shelf=%3Cscript%3E&niche=9&fresh=yes&sort=evil");
    await listSettled();
    assert.match(await page.locator('.ms-cat-bar [role="status"]').innerText(), /^\d+ parts?$/);
    assert.doesNotMatch(await page.locator("body").innerText(), /evil|%3Cscript|<script/i);
  });
  await check("Catalogue: filters are plain links, so they work with script turned off", async () => {
    const plain = await browser.newContext({ javaScriptEnabled: false });
    await guardOrigin(plain);
    try {
      const noScript = await plain.newPage();
      await noScript.setViewportSize({ width: 1440, height: 900 });
      const response = await noScript.goto(`${base}/catalogue?shelf=arpg&niche=3`, { waitUntil: "load" });
      assert.equal(response.status(), 200);
      const tiles = await noScript.locator(".ms-cat-main ul.ms-grid > li").count();
      assert.match(await noScript.locator('.ms-cat-bar [role="status"]').innerText(), new RegExp(`^${tiles} parts? · 2 filters on$`));
      await noScript.locator(".ms-cat-rail .ms-check").click();
      await noScript.waitForURL(`${base}/catalogue?shelf=arpg&niche=3&fresh=1`);
    } finally { await plain.close(); }
  });
  await check("Catalogue by keyboard: a rail link takes focus with a visible ring and Enter applies it", async () => {
    await open("/catalogue");
    const link = rail().locator('.ms-rail-list a[href="/catalogue?shelf=every"]');
    await link.focus();
    const ring = await focusRing(link);
    assert.notEqual(ring.style, "none");
    await page.keyboard.press("Enter");
    await page.waitForURL(`${base}/catalogue?shelf=every`);
    await listSettled();
  });
  await check("Catalogue on a phone: the rail gives way to a filter sheet that traps focus, applies filters live and closes with Escape", async () => {
    await open("/catalogue", 390, 844);
    assert.equal(await rail().isVisible(), false, "the rail must give way to the sheet on a phone");
    const opener = page.locator(".ms-fbar-open");
    await hydrated(".ms-fbar-open");
    assert.equal(await opener.getAttribute("aria-haspopup"), "dialog");
    await opener.click();
    const sheet = page.locator("dialog.ms-sheet");
    await sheet.waitFor({ state: "visible" });
    assert.equal(await sheet.getAttribute("aria-labelledby"), "ms-flt-t");
    // Focus stays inside a modal dialog however long the user tabs.
    for (let press = 0; press < 25; press++) {
      await page.keyboard.press("Tab");
      // A modal dialog makes the page behind it inert. Focus may reach the browser's own UI (then the document has none), never the page.
      assert(await page.evaluate(() => document.activeElement === document.body || !!document.activeElement?.closest("dialog.ms-sheet")), `focus reached the page behind the sheet after ${press + 1} Tab presses`);
    }
    await audit("filter sheet open");
    await shot("catalogue-sheet-390x844.png");
    await sheet.locator('a[href="/catalogue?shelf=arpg"]').click();
    await page.waitForURL(`${base}/catalogue?shelf=arpg`); await listSettled();
    assert.equal(await page.evaluate(() => document.querySelector("dialog.ms-sheet")?.open), true, "the sheet closed when a filter was applied");
    const count = await statusCount();
    assert.equal(await sheet.getByRole("button", { name: /^Show / }).innerText(), `Show ${count} part${count === 1 ? "" : "s"}`);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector("dialog.ms-sheet")?.open === false);
    assert(await opener.evaluate(el => el === document.activeElement), "focus did not return to the Filter button");
    assert.match(await opener.innerText(), /^Filter · 1 on$/);
    await opener.click();
    await sheet.getByRole("button", { name: "Close filters" }).click();
    await page.waitForFunction(() => document.querySelector("dialog.ms-sheet")?.open === false);
    await opener.click();
    await sheet.getByRole("button", { name: /^Show / }).click();
    await page.waitForFunction(() => document.querySelector("dialog.ms-sheet")?.open === false);
    await page.locator(".ms-fbar").getByRole("link", { name: "Reset" }).click();
    await page.waitForURL(`${base}/catalogue`);
  });

  // ---- 5. A part's page and the one-tap explainer ----
  await check("Part page: details, spec sheet, honest slots and a disabled buy control", async () => {
    await open("/skins/004");
    assert.match(await page.locator(".ms-buy-meta").innerText(), /SKN-004/);
    assert(await page.getByRole("button", { name: "Purchasing unavailable" }).isDisabled());
    assert.match(await main().innerText(), /Private preview\. Nothing can be added to a bag or ordered yet\./);
    for (const section of ["Spec sheet", "Fit notes", "Real prints", "Reviews", "Boring stuff"]) await main().getByRole("heading", { level: 2, name: section }).waitFor();
    assert.match(await page.locator("section[aria-labelledby='ms-rv-h']").innerText(), /No reviews yet\./);
    assert((await page.locator(".slot").count()) > 3, "missing values must stay visible as slots");
    assert((await page.locator(".ms-more .ms-tile").count()) > 0, "the shelf neighbours are missing");
    await shot("skin-004-1440x900.png");
  });
  await check("Explainer: closed on arrival, opens on a click and shows the receipt", async () => {
    await open("/skins/004");
    await hydrated("details#why");
    const details = page.locator("details#why");
    assert.equal(await details.evaluate(el => el.open), false);
    assert.equal(await page.locator(".ms-receipt").isVisible(), false);
    await details.locator("summary").click();
    assert.equal(await details.evaluate(el => el.open), true);
    await page.locator(".ms-receipt").waitFor({ state: "visible" });
    assert.match(await page.locator(".ms-receipt").innerText(), /say it like this: “/);
    await audit("explainer open");
    await shot("skin-004-explainer-1440x900.png");
    await details.locator("summary").click();
    assert.equal(await details.evaluate(el => el.open), false);
  });
  await check("Explainer by keyboard: focusable summary with a ring; Enter opens and Space closes", async () => {
    await open("/skins/004");
    await hydrated("details#why");
    await tabTo("details#why > summary");
    const ring = await focusRing(page.locator("details#why > summary"));
    assert.notEqual(ring.style, "none");
    await page.keyboard.press("Enter");
    assert.equal(await page.locator("details#why").evaluate(el => el.open), true);
    await page.keyboard.press("Space");
    assert.equal(await page.locator("details#why").evaluate(el => el.open), false);
  });
  await check("Explainer: a link ending in #why opens it on arrival, on every part", async () => {
    for (const id of ["001", "008"]) {
      await open(`/skins/${id}#why`);
      await page.waitForFunction(() => document.querySelector("details#why")?.open === true, null, { timeout: 5000 });
      assert.match(await page.locator(".ms-receipt").innerText(), new RegExp(`SKN-${id}`));
    }
  });
  await check("Part gallery: arrow keys and thumbnails move between the five pictures", async () => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    try {
      await open("/skins/004");
      await hydrated(".ms-gal-track");
      const track = page.locator(".ms-gal-track");
      assert.equal(await track.getAttribute("tabindex"), "0");
      assert.equal(await track.getAttribute("aria-roledescription"), "carousel");
      const thumbs = page.locator(".ms-gal-thumbs button");
      assert.equal(await thumbs.count(), 5);
      const isCurrent = index => page.waitForFunction(i => document.querySelectorAll(".ms-gal-thumbs button")[i]?.getAttribute("aria-current") === "true", index, { timeout: 5000 });
      await isCurrent(0);
      await track.focus();
      await page.keyboard.press("ArrowRight");
      await isCurrent(1);
      await page.keyboard.press("ArrowLeft");
      await isCurrent(0);
      await thumbs.nth(3).click();
      await isCurrent(3);
      assert.equal(await page.evaluate(() => window.scrollY), 0, "moving the gallery scrolled the page");
    } finally { await page.emulateMedia({ reducedMotion: "no-preference" }); }
  });
  await check("Retired part: says so, cannot be bought and points to the drops log", async () => {
    await open("/skins/012");
    assert(await page.getByRole("button", { name: /^Retired in v\d+\.\d+\. Not for sale\.$/ }).isDisabled());
    assert.equal(await page.getByRole("button", { name: "Purchasing unavailable" }).count(), 0);
    const log = main().getByRole("link", { name: /see v\d+\.\d+ in the drops log/ });
    assert.equal(await log.getAttribute("href"), "/drops");
    assert.equal(await main().getByRole("link", { name: /Make your own instead/ }).getAttribute("href"), "/customize");
    await log.click(); await page.waitForURL(`${base}/drops`);
  });
  await check("Part page: a neighbour tile opens its own part and the shelf link filters the catalogue", async () => {
    await open("/skins/003");
    const shelf = page.locator(".ms-buy-meta a");
    const shelfHref = await shelf.getAttribute("href");
    assert.match(shelfHref, /^\/catalogue\?shelf=/);
    const tile = page.locator(".ms-more .ms-tile a").first();
    const href = await tile.getAttribute("href");
    assert.notEqual(href, "/skins/003");
    await tile.click(); await page.waitForURL(base + href);
    await open("/skins/003");
    await shelf.click(); await page.waitForURL(base + shelfHref);
  });

  // ---- 6. Drops log ----
  await check("Drops log: patch notes newest first, the newest marked current, every line linked to a part", async () => {
    await open("/drops");
    const sheets = page.locator("article.ms-notes");
    const count = await sheets.count();
    assert(count >= 2, "expected several versions");
    const versions = await sheets.evaluateAll(list => list.map(el => el.getAttribute("aria-label").replace("Patch notes, version ", "")));
    const newestFirst = (a, b) => { const [a1, a2] = a.split(".").map(Number), [b1, b2] = b.split(".").map(Number); return b1 - a1 || b2 - a2; };
    assert.deepEqual(versions, [...versions].sort(newestFirst), "versions are not newest first");
    assert.match(await sheets.first().innerText(), /current/);
    for (let index = 1; index < count; index++) assert.doesNotMatch(await sheets.nth(index).locator(".ms-notes-when").innerText(), /current/);
    const lines = await page.locator(".ms-nl[href]").evaluateAll(list => list.map(a => ({ href: a.getAttribute("href"), kind: a.querySelector(".ms-nl-k")?.textContent })));
    assert(lines.length > 0 && lines.every(line => /^\/skins\/\d{3}$/.test(line.href)));
    assert(lines.some(line => line.kind === "retired"), "the log should show a retirement");
    await audit("drops");
    await shot("drops-1440x900.png");
  });
  await check("Drops log: an added line opens that part, and a retired line opens a part marked retired", async () => {
    await open("/drops");
    const added = page.locator(".ms-nl-add").first();
    const addedHref = await added.getAttribute("href");
    await added.click(); await page.waitForURL(base + addedHref);
    await page.getByRole("heading", { level: 1 }).waitFor();
    await open("/drops");
    const gone = page.locator(".ms-nl-ret").first();
    const goneHref = await gone.getAttribute("href");
    await gone.click(); await page.waitForURL(base + goneHref);
    assert(await page.getByRole("button", { name: /^Retired in v/ }).isDisabled());
  });

  // ---- 7. 404 ----
  await check("404: unknown pages and unknown parts return a real 404 in the memeskins look", async () => {
    for (const route of ["/not-a-page", "/skins/999", "/products/not-a-product"]) {
      const response = await fetch(base + route); assert.equal(response.status, 404, route);
      assert.match(await response.text(), /THIS PAGE IS NOT HERE/, route);
    }
    // In a browser each of them ends in the branded 404 (the catalogue way back, not the house brand's editor link).
    for (const route of ["/skins/999", "/products/not-a-product"]) {
      await open404(route);
      assert.equal(await page.locator("html").getAttribute("data-brand"), "memeskins", route);
      await page.getByRole("link", { name: "Browse the catalogue" }).waitFor();
    }
  });
  await check("404 page: heading, a way back to the catalogue and the drops log, labelled picture, axe", async () => {
    for (const [width, height] of [[390, 844], [1440, 900]]) {
      await open404("/definitely-not-here", width, height);
      await page.getByRole("heading", { level: 1, name: "THIS PAGE IS NOT HERE." }).waitFor();
      assert.match(await main().textContent(), /404 · Part not found/);
      assert.equal(await page.getByRole("img", { name: /empty shirt outline/ }).count(), 1);
      await noOverflow(`404 ${width}px`);
      await audit(`404 ${width}x${height}`);
    }
    await shot("404-1440x900.png");
    await page.getByRole("link", { name: "Check the drops log" }).click(); await page.waitForURL(`${base}/drops`);
    await open404("/definitely-not-here");
    await page.getByRole("link", { name: "Browse the catalogue" }).click(); await page.waitForURL(`${base}/catalogue`);
  });

  // ---- 8. Empty bag ----
  await check("Empty bag: nothing equipped, checkout disabled, honest slots and a way to the catalogue", async () => {
    for (const [width, height] of [[390, 844], [1440, 900]]) {
      await open("/cart", width, height);
      assert.match(await main().textContent(), /Nothing equipped\. Yet\./);
      assert(await page.getByRole("button", { name: "Checkout unavailable" }).isDisabled());
      assert.match(await main().textContent(), /Payments are not switched on\. Nothing is charged, ordered or printed from this screen\./);
      assert.equal(await page.getByRole("img", { name: /empty shirt outline/ }).count(), 1);
      assert((await page.locator(".bag-sum .slot").count()) >= 4, "price, delivery, duties and total must stay slots");
      await audit(`empty bag ${width}x${height}`);
    }
    await shot("bag-1440x900.png");
    await main().getByRole("link", { name: "Browse the catalogue" }).click(); await page.waitForURL(`${base}/catalogue`);
    await open("/cart");
    await main().getByRole("link", { name: "Make your own" }).click(); await page.waitForURL(`${base}/customize`);
  });

  // ---- 9. Reduced motion and 200% text ----
  await check("Reduced motion and 200% text remain usable at 320px on the memeskins pages", async () => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    try {
      for (const route of ["/", "/catalogue", "/skins/004", "/drops", "/cart", "/not-a-page"]) {
        await (route === "/not-a-page" ? open404 : open)(route, 320, 640);
        await page.evaluate(() => {
          const elements = [...document.querySelectorAll("h1,h2,p,a,button,dt,dd,summary,figcaption,span")];
          const sizes = elements.map(el => Number.parseFloat(getComputedStyle(el).fontSize));
          elements.forEach((el, index) => { el.style.fontSize = `${sizes[index] * 2}px`; });
        });
        const overflow = await page.evaluate(() => ({ width: innerWidth, scroll: document.documentElement.scrollWidth, elements: [...document.querySelectorAll("body *")].filter(el => el.getBoundingClientRect().right > innerWidth + 1).map(el => ({ tag: el.tagName, class: el.className, text: el.textContent.slice(0, 60) })) }));
        assert(overflow.scroll <= overflow.width + 1, `${route}: ${JSON.stringify(overflow)}`);
      }
    } finally { await page.emulateMedia({ reducedMotion: "no-preference" }); }
  });

  // M6a SM8 (coordinator grant 2026-12-06 14:39Z): the mock Studio's main path under this brand, against a second server of this same build with
  // M6A_STUDIO_MOCK=true on that process only. Its errors land in `result` and fail the check below like any other.
  await runStudioMainPath({ browser, engine, root, check, result, axe });

  await check("No fatal runtime errors, missing assets or external requests", async () => {
    assert.deepEqual(result.errors, []); assert.deepEqual(result.failedAssets, []); assert.deepEqual(result.externalRequests, []); assert.deepEqual(result.cspViolations, []);
  });
} catch (error) { result.checks.push({ name: "Harness startup", status: "FAILED", error: error.message }); console.error(error); }
finally {
  await browser?.close();
  child.kill("SIGTERM");
  await fs.writeFile(path.join(output, "server.log"), serverLog);
  await fs.writeFile(path.join(output, "results.json"), `${JSON.stringify(result, null, 2)}\n`);
  const passed = result.checks.filter(c => c.status === "PASSED").length;
  console.log(`${passed}/${result.checks.length} checks passed. Evidence: ${output}`);
  if (passed !== result.checks.length) process.exitCode = 1;
}
