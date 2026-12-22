import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { launchEngine, resolveEngine } from "./browser-engine.mjs";
import { runEditorScenarios } from "./browser-editor-scenarios.mjs";
import { runVisualScenarios } from "./browser-editor-visual.mjs";
import { runStudioScenarios } from "./browser-studio-scenarios.mjs";
import { runSupportScenarios } from "./browser-support.mjs";
import { runOrderScenarios } from "./browser-order-status.mjs";
import { loadLazyImages } from "./browser-settle.mjs";
// Fail before anything is started: an unknown M0_BROWSER must never fall through to another engine.
const engine = resolveEngine(process.env.M0_BROWSER);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(root, "design/reference/package.json"));
const playwright = require("playwright");
const axe = await fs.readFile(require.resolve("axe-core/axe.min.js"), "utf8");
const output = process.env.M0_EVIDENCE_DIR ?? await fs.mkdtemp(path.join(os.tmpdir(), "VYNVORI-M0-browser-"));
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
const result = { date: new Date().toISOString(), mode: "Next.js production build", base, engine: engine.name, browser: "", checks: [], screenshots: [], errors: [], externalRequests: [], failedAssets: [], cspViolations: [] };
async function check(name, fn) {
  try { await fn(); result.checks.push({ name, status: "PASSED" }); console.log(`PASS ${name}`); }
  catch (error) { result.checks.push({ name, status: "FAILED", error: error.message }); console.error(`FAIL ${name}: ${error.message}`); }
}
let browser;
try {
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error(`Server exited: ${serverLog}`);
    try { const response = await fetch(base + "/api/health"); if (response.ok) { ready = true; break; } } catch { /* process may still be starting */ }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert(ready, "Production startup timed out");
  await check("HTTP health is minimal, uncached process liveness", async () => {
    const response = await fetch(base + "/api/health");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "ok" });
    assert.match(response.headers.get("cache-control"), /no-store/);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  });
  browser = await launchEngine(playwright, engine);
  result.browser = await browser.version();
  console.log(`Engine ${engine.name} ${result.browser}`);
  const context = await browser.newContext();
  // Every engine reports a Content-Security-Policy violation as a DOM event, even when it is silent in the console
  // (Chromium) or caught by the page (zod's eval probe). Any violation fails the final check.
  await context.exposeFunction("__vynvoriReportCsp", violation => { result.cspViolations.push(violation); });
  await context.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", event => {
      window.__vynvoriReportCsp(`${event.violatedDirective} blocked=${event.blockedURI} source=${event.sourceFile}:${event.lineNumber}`);
    });
  });
  await context.route("**/*", async route => {
    if (new URL(route.request().url()).origin !== base) { result.externalRequests.push(route.request().url()); await route.abort(); }
    else await route.continue();
  });
  const page = await context.newPage();
  // Diagnostic only (CI log): where and when an error came from. Every error is still collected below exactly as before.
  page.on("pageerror", error => { console.log(`[web-page-error] ${new Date().toISOString()} page=${page.url()} text=${String(error.message).slice(0, 200)}`); result.errors.push(error.message); });
  page.on("console", message => { if (message.type() === "error") { console.log(`[web-console-error] ${new Date().toISOString()} page=${page.url()} text=${message.text().slice(0, 200)}`); result.errors.push(message.text()); } });
  page.on("response", response => { if (response.status() >= 400 && /\/_next\/|\/assets\//.test(response.url())) result.failedAssets.push(response.url()); });
  // Next.js prefetches visible <Link> targets as same-origin `?_rsc=` fetches. When the harness starts a hard navigation
  // while one is in flight, WebKit cancels it and logs "Fetch API cannot load <url> due to access control checks." as a
  // console error (CI runs on c99f589: /studio and /gallery; earlier: /, /cart, /account). That error comes from the
  // harness's own timing, not from the app. Before each page.goto, wait until no prefetch is in flight and none has
  // started for a short quiet period. Nothing is filtered: every console error is still collected and still fails the run,
  // and a prefetch that never settles fails loudly.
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
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  const hardNavigate = page.goto.bind(page);
  page.goto = async (url, options) => { await settlePrefetches(); return hardNavigate(url, options); };
  const routes = [["/", "nobody else has"], ["/studio", "A COLLECTION"], ["/customize", "YOUR ART"], ["/products/black-oversized-tshirt", "THE BLACK"], ["/gallery", "PERSONAL FIRST"], ["/cart", "COMING LATER"], ["/account", "COMING LATER"]];
  const viewports = [[320,480],[320,640],[390,568],[390,844],[768,1024],[1440,900],[1920,1080],[2560,1440],[3440,1440]];
  for (const [width,height] of viewports) {
    await page.setViewportSize({ width,height });
    for (const [route,heading] of routes) {
      await check(`Route, layout, assets and WCAG axe ${route} ${width}x${height}`, async () => {
        const response = await page.goto(base + route, { waitUntil: "networkidle" });
        assert.equal(response.status(), 200);
        await page.getByRole("heading", { level: 1 }).filter({ hasText: heading }).waitFor();
        await page.evaluate(() => document.fonts.ready);
        await loadLazyImages(page);
        await page.waitForFunction(() => [...document.images].every(img => img.complete && img.naturalWidth > 0));
        const layout = await page.evaluate(() => ({
          overflow: document.documentElement.scrollWidth > innerWidth + 1,
          font: document.fonts.check('16px "' + getComputedStyle(document.body).fontFamily.split(',')[0].replaceAll('"','') + '"'),
          images: [...document.querySelectorAll("img")].every(img => img.complete && img.naturalWidth > 0),
        }));
        assert.equal(layout.overflow, false); assert(layout.font); assert(layout.images);
        if (width>=1440) {
          const framing = await page.evaluate(() => {
            const frame = selector => { const r=document.querySelector(selector).getBoundingClientRect(); return {left:r.left,width:r.width}; };
            const tee=document.querySelector(".hs-stage .tee")?.getBoundingClientRect();
            const cta=document.querySelector(".hs-ctas .button-primary")?.getBoundingClientRect();
            return {frames:["main",".site-header",".preview-strip",".site-footer"].map(frame),heroTee:tee ? {ratio:tee.width/tee.height,bottom:tee.bottom,height:tee.height} : null,ctaBottom:cta?.bottom};
          });
          assert(framing.frames.every(frame=>Math.abs(frame.left)<1&&Math.abs(frame.width-width)<1),"Desktop site is boxed inside a centered frame");
          if (route==="/") { assert(framing.heroTee && Math.abs(framing.heroTee.ratio-754/810)<0.01,"Hero shirt lost its proportions"); assert(framing.heroTee.height>=height*0.4,"Hero shirt is too small"); assert(framing.heroTee.bottom<=height&&framing.ctaBottom<=height,"Hero shirt or Start designing is cut by the first viewport"); }
        }
        await page.addScriptTag({ content: axe });
        const audit = await page.evaluate(async () => window.axe.run(document, { runOnly: { type: "tag", values: ["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22aa"] } }));
        assert.deepEqual(audit.violations.map(v => ({ id:v.id, nodes:v.nodes.map(n => n.target) })), []);
        const filename = `${route === "/" ? "home" : route.split("/").at(-1)}-${width}x${height}.png`;
        await page.screenshot({ path: path.join(output, filename), fullPage: true });
        result.screenshots.push(filename);
      });
    }
  }
  await check("Keyboard mobile menu opens, navigates, closes and restores Escape focus", async () => {
    await page.setViewportSize({ width:320,height:480 }); await page.goto(base, { waitUntil:"networkidle" });
    await page.keyboard.press("Tab"); assert.equal(await page.locator(":focus").innerText(), "Skip to content");
    const focus = await page.locator(":focus").evaluate(el => ({ style:getComputedStyle(el).outlineStyle,width:getComputedStyle(el).outlineWidth }));
    assert.notEqual(focus.style,"none"); assert.equal(focus.width,"3px");
    await page.keyboard.press("Enter"); assert.equal(await page.locator(":focus").getAttribute("id"),"main");
    const menu = page.getByRole("button", { name:"Menu",exact:true });
    await menu.focus(); await page.keyboard.press("Enter"); assert.equal(await menu.getAttribute("aria-expanded"),"true");
    await page.keyboard.press("Tab"); assert.equal(await page.locator(":focus").innerText(),"Shop");
    await page.keyboard.press("Escape"); assert.equal(await menu.getAttribute("aria-expanded"),"false"); assert(await menu.evaluate(el=>el===document.activeElement));
    for (const [label,route] of [["Shop","/products/black-oversized-tshirt"],["AI Design Studio","/studio"],["Customize","/customize"],["Community","/gallery"],["Account","/account"]]) {
      await menu.click(); await page.getByRole("navigation",{name:"Main navigation"}).getByRole("link",{name:label,exact:true}).click();
      await page.waitForURL(base+route); assert.equal(await menu.getAttribute("aria-expanded"),"false");
    }
    await page.getByRole("link",{name:/Cart — unavailable/}).click(); await page.waitForURL(base+"/cart");
    assert.match(await page.locator("main").innerText(), /No selections, prices, payments or orders/);
  });
  await check("Studio/BYO are independent and all unavailable operations stay disabled", async () => {
    await page.goto(base+"/studio");
    assert(await page.getByRole("button",{name:/Guide Me/}).isDisabled());
    assert(await page.getByRole("button",{name:/Create Freely/}).isDisabled());
    await page.locator("main").getByRole("link",{name:/Bring Your Own Art/}).click(); await page.waitForURL(base+"/customize");
    assert(await page.getByRole("button",{name:/Upload artwork/}).isDisabled());
    assert.equal(await page.locator('input[type="file"]').count(),0);
    assert.match(await page.locator("main").innerText(),/No AI credits required/);
    await page.goto(base+"/gallery"); assert(await page.getByRole("button",{name:"Publishing unavailable"}).isDisabled());
    await page.goto(base+"/products/black-oversized-tshirt"); assert(await page.getByRole("button",{name:"Purchasing unavailable"}).isDisabled());
  });
  await check("Proof review shows the frozen version, an un-inked stamp and only disabled approve/order actions", async () => {
    // Test-side stand-in for the composition BFF (no database here). Product code is unchanged; the route is removed after.
    const compositionId = "3f1c2a4e-8b7d-4c1e-9a2f-5d6e7f809a1b", versionId = "7a6b5c4d-3e2f-4a1b-8c9d-0e1f2a3b4c5d", hash = "ab".repeat(32);
    const review = { screenId:"ED-03", identity:{ compositionId, compositionVersionId:versionId, sceneHashSha256:hash, variantId:"synthetic-variant", printProfileVersion:"synthetic-preview-frame" },
      displayedProof:null, validation:null, cartQuote:null, newUnfrozenEditsExist:true, allowedActions:["go_back"] };
    const api = `**/api/v1/compositions/${compositionId}/versions/${versionId}`;
    await page.route(api, route => route.fulfill({ status:200, contentType:"application/json", body:JSON.stringify({ review, preflightIssues:[{ code:"out_of_bounds", severity:"error", layerId:"layer-1" }] }) }));
    try {
      for (const [width,height] of [[1440,900],[390,844],[320,640]]) {
        await page.setViewportSize({ width,height });
        await page.goto(`${base}/customize/${compositionId}/review?versionId=${versionId}`,{waitUntil:"networkidle"});
        await page.getByRole("heading",{level:1,name:"Check your proof."}).waitFor();
        await page.getByRole("img",{name:"Stamp space: not approved yet"}).waitFor();
        assert.equal(await page.getByRole("img",{name:"Stamp: Approved by you"}).count(),0);
        assert(await page.getByRole("button",{name:"Approve this proof (unavailable)"}).isDisabled());
        assert(await page.getByRole("button",{name:"Order — not available yet"}).isDisabled());
        assert.match(await page.locator("main").innerText(),/Not approved for print/);
        assert.match(await page.locator("main").innerText(),new RegExp(hash));
        const o = await page.evaluate(() => ({ scroll:document.documentElement.scrollWidth, width:innerWidth }));
        assert(o.scroll <= o.width+1, `${width}px: horizontal overflow ${JSON.stringify(o)}`);
        await page.emulateMedia({ reducedMotion:"reduce" });
        if ((await page.evaluate(() => typeof window.axe)) === "undefined") await page.addScriptTag({ content:axe });
        const audit = await page.evaluate(async tags => window.axe.run(document, { runOnly:{ type:"tag", values:tags } }), ["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22aa"]);
        assert.deepEqual(audit.violations.map(v => ({ id:v.id, nodes:v.nodes.map(n => n.target) })),[],`axe ${width}x${height}`);
        await page.emulateMedia({ reducedMotion:"no-preference" });
      }
    } finally { await page.unroute(api); }
  });
  await check("Reduced motion and 200% text remain usable at 320px", async () => {
    await page.emulateMedia({ reducedMotion:"reduce" });
    for (const [route] of routes) {
      await page.goto(base+route,{waitUntil:"networkidle"});
      await page.evaluate(() => {
        const elements = [...document.querySelectorAll("h1,h2,p,a,button,dt,dd,summary,figcaption,span")];
        const sizes = elements.map(el => parseFloat(getComputedStyle(el).fontSize));
        elements.forEach((el,index) => { el.style.fontSize = `${sizes[index]*2}px`; });
      });
      const overflow = await page.evaluate(() => ({ width:innerWidth, scroll:document.documentElement.scrollWidth, elements:[...document.querySelectorAll("body *")].filter(el => el.getBoundingClientRect().right > innerWidth+1).map(el => ({ tag:el.tagName, class:el.className,text:el.textContent.slice(0,60) })) }));
      assert(overflow.scroll <= overflow.width+1, `${route}: ${JSON.stringify(overflow)}`);
      assert.equal(await page.locator(".button").first().evaluate(el=>getComputedStyle(el).transitionDuration),"0s");
    }
  });
  await runEditorScenarios({ page, base, check, output, result, axe });
  await runVisualScenarios({ page, base, check, result, axe });
  // M6a SM8: the mock Studio runs against a SECOND server of the same build with M6A_STUDIO_MOCK=true on that process only (Q3). The server above
  // stays closed and keeps proving that /studio is the closed preview.
  await runStudioScenarios({ browser, engine, root, check, result, axe });
  // M8a SA11: the customer support screens against fixtures only (no server, no identity, no database); see scripts/browser-support.mjs.
  await runSupportScenarios({ browser, root, check, result, axe });
  // M5 S10: the customer order screen against fixtures only; see scripts/browser-order-status.mjs.
  await runOrderScenarios({ browser, root, check, result, axe });
  await check("Missing route, unknown product and unknown skin return real 404 states", async () => {
    // A raw fetch, with no JavaScript: the branded page must be in the server HTML, not swapped in after hydration. The heading
    // text alone proves nothing, because Next's bare error shell also carries it inside the RSC payload.
    for (const route of ["/not-a-page","/products/not-a-product","/products/NOT-A-PRODUCT","/skins/not-a-skin"]) {
      const response = await fetch(base+route); assert.equal(response.status,404,route);
      const html = await response.text();
      assert.match(html,/<h1[^>]*id="nf-h"[^>]*>THIS PAGE IS NOT HERE/,`${route}: branded 404 heading in the server HTML`);
      assert.doesNotMatch(html,/id="__next_error__"/,`${route}: Next's bare error shell`);
      assert.match(html,/<meta name="robots" content="noindex"\/>/,`${route}: noindex robots tag`);
      assert.match(response.headers.get("x-robots-tag") ?? "",/noindex/,`${route}: X-Robots-Tag`);
      assert.match(html,/<main id="main"/,`${route}: site chrome around the 404`);
    }
  });
  await check("No fatal runtime errors, missing assets or external requests", async () => {
    assert.deepEqual(result.errors,[]); assert.deepEqual(result.failedAssets,[]); assert.deepEqual(result.externalRequests,[]); assert.deepEqual(result.cspViolations,[]);
  });
} catch (error) { result.checks.push({ name:"Harness startup",status:"FAILED",error:error.message }); console.error(error); }
finally {
  await browser?.close();
  child.kill("SIGTERM");
  await fs.writeFile(path.join(output,"server.log"),serverLog);
  await fs.writeFile(path.join(output,"results.json"),JSON.stringify(result,null,2)+"\n");
  const passed = result.checks.filter(c=>c.status==="PASSED").length;
  console.log(`${passed}/${result.checks.length} checks passed. Evidence: ${output}`);
  if (passed !== result.checks.length) process.exitCode = 1;
}
