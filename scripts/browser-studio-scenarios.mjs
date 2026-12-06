// M6a SM8: browser scenarios for the mock Studio (ADR-0026; plan section 7, SM8) for scripts/browser-web.mjs.
//
// The mock Studio is closed on every normal run. These scenarios start a SECOND server process from the same production build with
// M6A_STUDIO_MOCK=true in that process's own environment only (Q3: never job-wide, never in the first server, which keeps proving that /studio
// is the closed preview). Nothing here touches a flag registry, an activation file or a product-code seam: the page, the simulation controls and
// the API are exactly what a visitor of an open mock would use.
//
// Rules that hold for every scenario:
//  - each scenario starts its own browser context, so it has its own session and a failure never cascades;
//  - every console error, page error, failed asset, external request and CSP violation goes into the shared `result`, and the final check of
//    browser-web.mjs fails on any of them. The ONLY allowance is an explicit refusal: a scenario that presses a control the server must refuse
//    names that status in `refusals`; the browser's own "Failed to load resource ... status of 409" line is then matched one to one against a
//    refusal response the scenario really received, counted in `result.expectedRefusals`, and any surplus fails;
//  - no assertion is filtered, skipped or loosened to pass on one engine. A WebKit RSC prefetch race is handled the same way as in browser-web.mjs:
//    wait for the prefetches to settle before a hard navigation, never ignore the error.
//
// The browser reaches the server as https://localhost:PORT. WebKit does not store Secure `__Host-` cookies over http://localhost (Chromium and Firefox do),
// so the mock is served over TLS by scripts/browser-studio-https-server.mjs (Next.js's own server inside an https server, so Next.js reports the https
// localhost origin itself): a throwaway self-signed certificate made at run time in a temporary directory outside the checkout (never committed, removed
// at stop), trusted only by the contexts and requests of THIS file. The mock's mutation guard compares the Origin header with that origin and refuses
// anything else (a 127.0.0.1 page is a 403).
// Coordinator ruling C of 2026-12-06 (Root grant): no skip, no cookie-guard change, no CSP change.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { AXE_TAGS, until } from "./browser-editor-scenarios.mjs";

export const STUDIO_VIEWPORTS = [[320, 480], [390, 568], [390, 844]];
const BRIEF = { niche: "night markets", aesthetic: "Geometric", palette: "Black and ivory", motif: "a folded arch", exactText: "SAMPLE" };
const MAX_STEPS = 12;
// A router refresh finishes its request, and only some hundreds of milliseconds later (React's commit on a loaded runner) do the visible links start their
// `_rsc` prefetches again. CI logs (WebKit) showed that batch starting 6 ms before a reload/goto and being cancelled by the document load, which WebKit reports as an
// unhandled "access control checks" rejection of Next's own prefetch (the app does not call it). So before a document load or a session close the router must
// stay quiet for longer than that commit delay. This is test-only timing; no error is filtered.
const DOCUMENT_QUIET_MS = 1500;

async function freePort() {
  const socket = net.createServer();
  await new Promise(resolve => socket.listen(0, "127.0.0.1", resolve));
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

/** A throwaway self-signed certificate for localhost in a fresh temporary directory (outside the checkout). Returns the directory, the public certificate and a remover. */
function throwawayCertificate() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "VYNVORI-studio-tls-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", path.join(directory, "key.pem"), "-out", path.join(directory, "cert.pem"),
      "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: ["ignore", "ignore", "pipe"] });
    return { directory, cert: fs.readFileSync(path.join(directory, "cert.pem")), remove: () => fs.rmSync(directory, { recursive: true, force: true }) };
  } catch (error) { fs.rmSync(directory, { recursive: true, force: true }); throw error; }
}

/** A GET over the throwaway certificate (Node's fetch would reject it): returns { status, headers, text }. Trusts only this run's certificate. */
function tlsGet(url, ca) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { ca, timeout: 2000 }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => { const body = Buffer.concat(chunks).toString("utf8"); resolve({ status: response.statusCode, ok: response.statusCode >= 200 && response.statusCode < 300, headers: { get: name => { const value = response.headers[name.toLowerCase()]; return Array.isArray(value) ? value.join(", ") : value ?? null; } }, text: async () => body }); });
    });
    request.on("timeout", () => request.destroy(new Error("TLS request timed out")));
    request.on("error", reject);
  });
}

/** Starts the mock server: the same build, the mock switch open on THIS process only, served over TLS with a throwaway certificate. Returns its https origin, a GET helper and a stop function. */
export async function startStudioServer(root, extraEnv = {}) {
  const port = await freePort();
  const tls = throwawayCertificate();
  const files = { key: path.join(tls.directory, "key.pem"), cert: path.join(tls.directory, "cert.pem") };
  const child = spawn(process.execPath, [path.join(root, "scripts/browser-studio-https-server.mjs"), String(port), files.key, files.cert], {
    cwd: root, env: { ...process.env, ...extraEnv, NEXT_TELEMETRY_DISABLED: "1", M6A_STUDIO_MOCK: "true", NODE_PATH: [path.join(root, "apps/web/node_modules"), path.join(root, "node_modules"), process.env.NODE_PATH].filter(Boolean).join(path.delimiter) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", bytes => { log += bytes; });
  child.stderr.on("data", bytes => { log += bytes; });
  let ready = false;
  for (let attempt = 0; attempt < 150 && !ready; attempt++) {
    if (child.exitCode !== null) { tls.remove(); throw new Error(`Studio mock server exited: ${log}`); }
    try { ready = (await tlsGet(`https://localhost:${port}/api/health`, tls.cert)).ok; } catch { /* still starting */ }
    if (!ready) await new Promise(resolve => setTimeout(resolve, 200));
  }
  if (!ready) { child.kill("SIGTERM"); tls.remove(); }
  assert(ready, "Studio mock server startup timed out");
  return { base: `https://localhost:${port}`, get: url => tlsGet(url, tls.cert), log: () => log, stop: () => { child.kill("SIGTERM"); tls.remove(); } };
}

export async function runStudioScenarios({ browser, engine, root, check, result, axe, mainPath = false }) {
  const started = Date.now();
  result.expectedRefusals ??= [];
  const server = await startStudioServer(root);
  const base = server.base;
  // The brand's own browser spec (BRAND=memeskins) runs the main path only: the cookie check, Guide Me and Create Freely to a brief, the whole journey at
  // 390x844 with axe, 200% text and reduced motion, and the keyboard path. The default brand's run does every scenario. Nothing in a scenario changes.
  const suffix = process.env.BRAND ? ` [BRAND=${process.env.BRAND}]` : "";
  const run = (name, fn) => check(name + suffix, async () => { console.log(`[studio-scenario] ${new Date().toISOString()} start ${name}`); return fn(); });
  const full = (name, fn) => (mainPath ? undefined : run(name, fn));
  try {
    // ---------- one session = one context ----------
    async function open({ width = 1280, height = 800, scenario = null, refusals = [] } = {}) {
      const context = await browser.newContext({ viewport: { width, height }, ignoreHTTPSErrors: true });
      await context.exposeFunction("__vynvoriReportCsp", violation => { result.cspViolations.push(violation); });
      await context.addInitScript(() => {
        document.addEventListener("securitypolicyviolation", event => {
          window.__vynvoriReportCsp(`${event.violatedDirective} blocked=${event.blockedURI} source=${event.sourceFile}:${event.lineNumber}`);
        });
      });
      await context.route("**/*", async route => {
        if (new URL(route.request().url()).origin !== base) { result.externalRequests.push(route.request().url()); await route.abort(); } else await route.continue();
      });
      const s = { context, refused: [], pending: [], allow: new Set(refusals) };
      const isApi = request => request.url().startsWith(`${base}/api/v1/studio/`);
      /** The same listeners on every page of the session (a second tab shares the cookies, so it is the same visitor). */
      function wire(page) {
        // `api` counts the studio API requests this page made: a test that says "no request was made" compares `started` before and after.
        const api = { started: 0, inflight: 0, log: [] };
        page.api = api;
        page.on("pageerror", error => { console.log(`[studio-page-error] ${new Date().toISOString()} page=${page.url()} text=${String(error.message).slice(0, 200)}`); result.errors.push(error.message); });
        page.on("console", message => {
          if (message.type() !== "error") return;
          // Where an error came from, for the CI log only: the error itself is collected below exactly as before.
          console.log(`[studio-console-error] ${new Date().toISOString()} page=${page.url()} text=${message.text().slice(0, 200)}`);
          const status = /status of (\d{3})/.exec(message.text());
          if (status && s.allow.has(Number(status[1]))) s.pending.push({ status: Number(status[1]), text: message.text() }); else result.errors.push(message.text());
        });
        page.on("response", response => {
          const url = response.url();
          if (response.status() >= 400 && /\/_next\/|\/assets\//.test(url)) result.failedAssets.push(url);
          if (response.status() >= 400 && url.startsWith(`${base}/api/v1/studio/`)) s.refused.push({ status: response.status(), url });
        });
        page.on("request", request => { if (isApi(request)) { api.started += 1; api.inflight += 1; api.log.push(`${request.method()} ${new URL(request.url()).pathname}`); } });
        page.on("requestfinished", request => { if (isApi(request)) api.inflight -= 1; });
        page.on("requestfailed", request => { if (isApi(request)) api.inflight -= 1; });
        // The same RSC prefetch settle as browser-web.mjs, before every hard navigation. A router refresh is an `_rsc` fetch too, so it also tells
        // when the server's new page has arrived.
        // Keyed by URL: the router can ask for one URL twice while a refresh is under way, and the browser answers both with one response, so one
        // finish (or failure) of that URL settles it. Nothing about the response is ignored; this only tells when the router is quiet.
        const prefetches = new Map();
        const isPrefetch = request => { const url = new URL(request.url()); return url.origin === base && url.searchParams.has("_rsc"); };
        page.on("request", request => { if (isPrefetch(request)) prefetches.set(request.url(), request); });
        page.on("requestfinished", request => { prefetches.delete(request.url()); });
        page.on("requestfailed", request => { prefetches.delete(request.url()); });
        // Diagnostic only (CI log): when each `_rsc` fetch started and how a failed one failed.
        page.on("request", request => { if (isPrefetch(request)) console.log(`[studio-rsc] ${new Date().toISOString()} start ${new URL(request.url()).pathname}`); });
        page.on("requestfinished", request => { if (isPrefetch(request)) console.log(`[studio-rsc] ${new Date().toISOString()} finished ${new URL(request.url()).pathname}`); });
        page.on("framenavigated", frame => { if (frame === page.mainFrame()) console.log(`[studio-nav] ${new Date().toISOString()} framenavigated ${new URL(frame.url()).pathname}`); });
        page.on("domcontentloaded", () => console.log(`[studio-nav] ${new Date().toISOString()} domcontentloaded`));
        page.on("request", request => { if (request.isNavigationRequest()) console.log(`[studio-nav] ${new Date().toISOString()} document request ${request.method()} ${new URL(request.url()).pathname}${new URL(request.url()).search}`); });
        page.on("console", message => { if (message.type() !== "error") console.log(`[studio-console] ${new Date().toISOString()} ${message.type()} ${message.text().slice(0, 240)}`); });
        page.on("close", () => console.log(`[studio-nav] ${new Date().toISOString()} page closed`));
        page.on("requestfailed", request => { if (isPrefetch(request)) console.log(`[studio-rsc] ${new Date().toISOString()} FAILED ${new URL(request.url()).pathname} ${request.failure()?.errorText ?? ""}`); });
        // A document load (a reload or a hard navigation) destroys the old document, and the browser reports nothing for a fetch that document still had
        // in flight (response 200, no finish event). Those belong to a page that is gone, so they stop counting at the next load. An error such a
        // cancellation logs is still collected by the console listener above and still fails the run.
        page.on("domcontentloaded", () => { prefetches.clear(); });
        const settle = async (quietMs = 250, timeoutMs = 10000) => {
          const startedAt = Date.now(), deadline = startedAt + timeoutMs;
          let quietSince = null;
          for (;;) {
            if (prefetches.size) quietSince = null; else quietSince ??= Date.now();
            if (quietSince !== null && Date.now() - quietSince >= quietMs) return;
            // A request whose finish event was lost (seen once in a full run): ask the browser itself. A request with a response that has finished is done.
            if (Date.now() - startedAt > 2000) {
              for (const [url, request] of prefetches) {
                const response = await Promise.race([request.response().catch(() => null), new Promise(resolve => setTimeout(() => resolve(null), 100))]);
                if (response !== null && (await Promise.race([response.finished().then(() => true, () => true), new Promise(resolve => setTimeout(() => resolve(false), 100))]))) prefetches.delete(url);
              }
              if (prefetches.size === 0) continue;
            }
            if (Date.now() > deadline) {
              const detail = await Promise.all([...prefetches.values()].map(async request => {
                const response = await Promise.race([request.response().then(item => item === null ? "no response" : `response ${item.status()}`, error => `response error ${error.message}`), new Promise(resolve => setTimeout(() => resolve("still no response"), 1000))]);
                return `${request.url()} (${response}; failure ${request.failure()?.errorText ?? "none"}; started ${Math.round(request.timing().startTime ? Date.now() - request.timing().startTime : -1)} ms ago)`;
              }));
              throw new Error(`RSC prefetches still in flight after ${timeoutMs} ms: ${detail.join(", ")}`);
            }
            await new Promise(resolve => setTimeout(resolve, 25));
          }
        };
        page.settleRsc = settle;
        const hardNavigate = page.goto.bind(page);
        page.goto = async (url, options) => { await settle(DOCUMENT_QUIET_MS); console.log(`[studio-nav] ${new Date().toISOString()} goto ${url}`); return hardNavigate(url, options); };
        // A reload destroys the document exactly as a goto does, and WebKit logs a prefetch it cancels as an "access control checks" console error. Settle first.
        const hardReload = page.reload.bind(page);
        page.reload = async options => { await settle(DOCUMENT_QUIET_MS); console.log(`[studio-nav] ${new Date().toISOString()} reload`); return hardReload(options); };
        return page;
      }
      const page = wire(await context.newPage());
      s.page = page;
      s.another = async () => wire(await context.newPage());
      s.close = async () => {
        // A refusal the browser logged must be one the scenario really received: one console line per refusal response, never more.
        for (const entry of s.pending) {
          const index = s.refused.findIndex(item => item.status === entry.status);
          if (index === -1) result.errors.push(entry.text); else { result.expectedRefusals.push({ status: entry.status, path: new URL(s.refused[index].url).pathname }); s.refused.splice(index, 1); }
        }
        // Closing a page destroys its document just as a navigation does: let the router go quiet first, or WebKit logs a prefetch it cancels as an
        // "access control checks" console error. A page that never goes quiet is reported, not hidden.
        for (const open of context.pages()) {
          try { await open.settleRsc?.(DOCUMENT_QUIET_MS); } catch (error) { result.errors.push(`${error.message} (at session close)`); }
        }
        await context.close();
      };
      // Start a session on the chosen scenario through the simulation controls on /studio.
      await page.goto(`${base}/studio`, { waitUntil: "networkidle" });
      await ready(page);
      if (scenario !== null) await page.getByLabel("Scenario", { exact: false }).selectOption(scenario);
      await page.getByRole("button", { name: "Start a new simulated session" }).click();
      await page.locator('[data-st-sim="status"]').filter({ hasText: /simulated session started/ }).waitFor();
      return s;
    }
    const ready = page => page.locator('[data-st-ready="true"]').first().waitFor({ state: "attached" });
    const screenId = page => page.locator("[data-st-screen]").first().getAttribute("data-st-screen");
    const onScreen = async (page, id) => { await until(async () => (await screenId(page)) === id, `screen ${id} (now ${await screenId(page).catch(() => "none")})`, 8000); await ready(page); };
    const status = page => page.locator('[data-st-sim="status"]').innerText();
    const action = (page, name) => page.locator(`button[data-st-action="${name}"]`).first();
    const heading = page => page.locator("[data-st-screen] h1, [data-st-screen] h2").first().innerText();
    const text = page => page.locator("[data-st-screen]").first().innerText();
    // The ids of what is running or ran on this page: the operations of a receipt list, and the planning job of ST-04.
    const operations = page => page.evaluate(() => [
      ...[...document.querySelectorAll("dt")].filter(dt => dt.textContent === "Operation").map(dt => dt.nextElementSibling?.textContent ?? ""),
      ...[...document.querySelectorAll("[data-st-job]")].map(element => element.getAttribute("data-st-job") ?? ""),
    ]);
    const states = page => page.evaluate(() => [...document.querySelectorAll("[data-st-state]")].map(element => element.getAttribute("data-st-state")));
    const actionsOf = page => page.locator("[data-st-action]").evaluateAll(elements => elements.map(element => ({ action: element.getAttribute("data-st-action"), disabled: element.getAttribute("aria-disabled") === "true" })));
    const liveActions = async page => (await actionsOf(page)).filter(item => !item.disabled).map(item => item.action);
    /** After a control is pressed: wait for the request(s) it makes to finish and for the router's refreshed page to arrive. */
    async function afterRequest(page, startedBefore) {
      await until(async () => page.api.started > startedBefore, "the control sent its request", 5000);
      await until(async () => page.api.inflight === 0, "the request finished", 8000);
      await page.settleRsc(500); await ready(page);
    }
    const press = async (page, name, index = 0) => {
      const button = page.locator(`button[data-st-action="${name}"]`).nth(index);
      await button.waitFor(); assert.notEqual(await button.getAttribute("aria-disabled"), "true", `${name} is not live`);
      await page.settleRsc(500); const before = page.api.started; await button.click(); await afterRequest(page, before);
    };
    const advance = async page => {
      const button = page.locator('[data-st-sim="advance"]');
      assert.notEqual(await button.getAttribute("aria-disabled"), "true", "nothing is running, so Advance is not live");
      await page.settleRsc(500); const before = page.api.started; await button.click(); await afterRequest(page, before);
    };
    const advanceWhileRunning = async (page, id) => {
      for (let step = 0; step < MAX_STEPS && (await screenId(page)) === id && (await page.locator('[data-st-sim="advance"]').getAttribute("aria-disabled")) !== "true"; step++) await advance(page);
    };
    const checkbox = (page, name) => page.locator(`input[data-st-field="${name}"]`).first();
    // The view tabs are plain links, so a click on one is a document load, exactly like `goto`. The WebKit CI log showed every one of the ten
    // "access control checks" page errors sitting right before such a click (a `?view=` document request), with the prefetch batch that Next starts
    // after a router refresh cancelled by that load. The router must be quiet before the click, as it is before `goto` and `reload`.
    // Playwright scrolls the link into view before it clicks, and that scroll makes Next start its viewport prefetches (the header links) at the very
    // moment of the click (CI log of #175: the batch started 6 ms before the `?view=` document request even after 1.5 s of quiet). So scroll first,
    // let the router go quiet, then click.
    const viewTo = async (page, name, id) => {
      const tab = page.locator('nav[aria-label="Views of this project"] a', { hasText: name }).first();
      await tab.scrollIntoViewIfNeeded(); await page.settleRsc(DOCUMENT_QUIET_MS);
      await tab.click(); await onScreen(page, id);
    };
    const askFinalQuote = async page => { const before = page.api.started; await page.locator('[data-st-sim="final-quote"]').click(); await afterRequest(page, before); await onScreen(page, "ST-14"); };

    // ---------- the journey, in pieces ----------
    async function fillGuide(page) {
      await page.locator('input[name="niche"]').fill(BRIEF.niche);
      await page.locator(`input[name="aesthetic"][value="${BRIEF.aesthetic}"]`).check();
      await page.locator(`input[name="palette"][value="${BRIEF.palette}"]`).check();
      await page.locator('input[name="motif"]').fill(BRIEF.motif);
      await page.locator('textarea[name="exactText"]').fill(BRIEF.exactText);
      await page.locator('input[name="rightsAcknowledged"]').check();
    }
    async function guideToReview(page) {
      await page.goto(`${base}/studio/guide`, { waitUntil: "networkidle" }); await ready(page);
      await fillGuide(page);
      await page.locator('a[data-nav="review-brief"]').click();
      await onScreen(page, "ST-03");
    }
    /** From the brief review to the directions to approve (sign in is part of the first press). */
    async function toPlanReview(page) {
      await page.locator('a[data-action="resume"]').click();
      await onScreen(page, "ST-04");
      await advance(page);
      await onScreen(page, "ST-05");
    }
    async function approveAndQuote(page) {
      await press(page, "approve_plan"); await onScreen(page, "ST-06");
      await press(page, "inspect_quote"); await onScreen(page, "ST-08");
    }
    async function authorizeBundle(page) {
      await checkbox(page, "consent").check();
      await press(page, "authorize_bundle");
    }
    async function toConcepts(page) {
      await authorizeBundle(page); await onScreen(page, "ST-09");
      await advanceWhileRunning(page, "ST-09");
    }
    async function refineOnce(page) {
      await viewTo(page, /Refinement 1/, "ST-12");
      await page.locator('[data-st-field="change"]').first().fill("Make the arch bolder");
      await page.locator('[data-st-field="keep"]').first().fill("the palette");
      await press(page, "authorize_refinement");
      await advanceWhileRunning(page, "ST-12");
    }
    async function toFinalQuote(page) {
      await toConcepts(page); await onScreen(page, "ST-11");
      await press(page, "select_concept");
      await refineOnce(page);
      await viewTo(page, /Refinement 2/, "ST-13");
      await press(page, "skip_refinement"); await press(page, "restore_refinement");
      await askFinalQuote(page);
    }
    async function toDelivered(page) {
      await toFinalQuote(page);
      await checkbox(page, "consent").check();
      await press(page, "authorize_final"); await onScreen(page, "ST-16");
      await advanceWhileRunning(page, "ST-16");
    }
    const projectId = page => /\/studio\/projects\/([^/?]+)/.exec(page.url())?.[1];

    // ---------- checks used in more than one scenario ----------
    async function noOverflow(page, where) {
      const o = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: innerWidth }));
      assert(o.scroll <= o.width + 1, `${where}: horizontal overflow ${o.scroll} > ${o.width}`);
    }
    async function axeScan(page, where) {
      await page.emulateMedia({ reducedMotion: "reduce" });
      // After a client-side screen change the router swaps the <title> a moment after the body; axe must look at the settled document.
      await page.waitForFunction(() => document.title.trim().length > 0);
      if ((await page.evaluate(() => typeof window.axe)) === "undefined") await page.addScriptTag({ content: axe });
      const audit = await page.evaluate(async tags => window.axe.run(document, { runOnly: { type: "tag", values: tags } }), AXE_TAGS);
      assert.deepEqual(audit.violations.map(v => ({ state: where, id: v.id, nodes: v.nodes.map(n => n.target) })), [], `axe violations at ${where}`);
      await page.emulateMedia({ reducedMotion: "no-preference" });
    }
    /** The 200% text rule of browser-web.mjs: every text element at twice its size, and nothing may run past the viewport. Reloads afterwards. */
    async function largeText(page, where) {
      await page.evaluate(() => {
        const elements = [...document.querySelectorAll("h1,h2,h3,p,a,button,dt,dd,summary,figcaption,span,label,li")];
        const sizes = elements.map(element => parseFloat(getComputedStyle(element).fontSize));
        elements.forEach((element, index) => { element.style.fontSize = `${sizes[index] * 2}px`; });
      });
      const o = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: innerWidth, wide: [...document.querySelectorAll("body *")].filter(element => element.getBoundingClientRect().right > innerWidth + 1).slice(0, 4).map(element => `${element.tagName}.${element.className}`) }));
      assert(o.scroll <= o.width + 1, `${where}: 200% text overflows ${JSON.stringify(o)}`);
      await page.reload({ waitUntil: "networkidle" }); await ready(page);
    }
    async function reducedMotionIsStill(page, where) {
      await page.emulateMedia({ reducedMotion: "reduce" });
      const moving = await page.evaluate(() => [...document.querySelectorAll("body *")].filter(element => {
        const style = getComputedStyle(element), seconds = value => value.split(",").some(item => parseFloat(item) > 0);
        return seconds(style.transitionDuration) || seconds(style.animationDuration);
      }).slice(0, 5).map(element => `${element.tagName}.${element.className}`));
      assert.deepEqual(moving, [], `${where}: reduced motion still animates`);
      await page.emulateMedia({ reducedMotion: "no-preference" });
    }

    // ---------- the scenarios ----------
    await run("Studio mock: the __Host- session cookies are accepted over https://localhost and the session is present", async () => {
      const s = await open();
      try {
        const cookies = await s.context.cookies(base);
        const names = cookies.map(cookie => cookie.name).sort();
        assert.deepEqual(names, ["__Host-vynvori_studio_mock", "__Host-vynvori_studio_mock_csrf"], `cookies stored by ${engine.name}: ${JSON.stringify(names)}`);
        for (const cookie of cookies) assert(cookie.secure && cookie.httpOnly && cookie.path === "/" && cookie.sameSite === "Strict", `${cookie.name} attributes ${JSON.stringify({ secure: cookie.secure, httpOnly: cookie.httpOnly, path: cookie.path, sameSite: cookie.sameSite })}`);
        const config = await s.page.evaluate(async () => (await fetch("/api/v1/studio/config", { credentials: "same-origin" })).json());
        assert.equal(config.session.present, true, "the next request carries the session cookie back");
      } finally { await s.close(); }
    });

    await full("Studio mock: an unknown project is 404 and the open pages are noindex", async () => {
      const response = await server.get(`${base}/studio/projects/not-a-project`);
      assert.equal(response.status, 404);
      const guide = await server.get(`${base}/studio/guide`);
      assert.equal(guide.status, 200);
      assert.match(guide.headers.get("x-robots-tag") ?? "", /noindex/);
      assert.match(await guide.text(), /<meta name="robots" content="noindex/);
    });

    await run("Studio mock: Guide Me and Create Freely each end in one brief, then plan approval", async () => {
      const guided = await open();
      try {
        await guideToReview(guided.page);
        assert.match(await guided.page.locator("main").innerText(), /night markets/);
        await toPlanReview(guided.page);
        await press(guided.page, "approve_plan"); await onScreen(guided.page, "ST-06");
        assert.match(await heading(guided.page), /Choose how to start/i);
      } finally { await guided.close(); }
      const free = await open();
      try {
        await free.page.goto(`${base}/studio/free`, { waitUntil: "networkidle" }); await ready(free.page);
        const before = free.page.api.started;
        await free.page.locator('a[data-nav="review-brief"]').click();
        await until(async () => /Write your idea first/.test(await free.page.locator('[data-st-sim="problem"]').innerText().catch(() => "")), "an empty idea is refused in words", 5000);
        assert.equal(await screenId(free.page), "ST-02", "the screen did not move");
        assert.equal(free.page.api.started, before, "the empty brief sent nothing");
        await free.page.locator('textarea[name="prompt"]').fill("A folded arch over a night market, one ink.");
        await free.page.locator('input[name="rightsAcknowledged"]').check();
        await free.page.locator('a[data-nav="review-brief"]').click();
        await onScreen(free.page, "ST-03");
        assert.match(await free.page.locator("main").innerText(), /folded arch/);
        await toPlanReview(free.page);
      } finally { await free.close(); }
    });

    await full("Studio mock: a free preview first, then the package quote still follows", async () => {
      const s = await open({ scenario: "promo-then-bundle" });
      try {
        await guideToReview(s.page); await toPlanReview(s.page);
        await press(s.page, "approve_plan"); await onScreen(s.page, "ST-06");
        const directions = s.page.locator('input[data-st-field="promo-direction"]');
        assert((await directions.count()) >= 2, "the free preview offers a choice of directions");
        await directions.nth(1).check();
        await press(s.page, "authorize_promo"); await onScreen(s.page, "ST-07");
        assert.equal((await operations(s.page)).length, 1, "a free preview is one running operation");
        await advanceWhileRunning(s.page, "ST-07");
        assert.match(await heading(s.page), /Preview saved/);
        await press(s.page, "inspect_quote"); await onScreen(s.page, "ST-08");
      } finally { await s.close(); }
    });

    await full("Studio mock: insufficient credits keep the authorize disabled with the reason, and a stale tab is refused in words", async () => {
      const poor = await open({ scenario: "insufficient-credits" });
      try {
        await guideToReview(poor.page); await toPlanReview(poor.page); await approveAndQuote(poor.page);
        const button = action(poor.page, "authorize_bundle");
        assert.equal(await button.getAttribute("aria-disabled"), "true");
        assert.match(await text(poor.page), /Not enough to authorize/);
        const before = poor.page.api.started;
        await button.click({ force: true });
        await poor.page.waitForTimeout(300);
        assert.equal(poor.page.api.started, before, "a disabled control sends nothing");
        assert.equal(await screenId(poor.page), "ST-08");
      } finally { await poor.close(); }
      // An authorize the server refuses: a second tab that is behind chooses a different free preview than the one already claimed.
      const s = await open({ scenario: "promo-then-bundle", refusals: [409] });
      try {
        await guideToReview(s.page); await toPlanReview(s.page);
        await press(s.page, "approve_plan"); await onScreen(s.page, "ST-06");
        const behind = await s.another();
        await behind.goto(s.page.url(), { waitUntil: "networkidle" }); await ready(behind); await onScreen(behind, "ST-06");
        await s.page.locator('input[data-st-field="promo-direction"]').nth(0).check();
        await press(s.page, "authorize_promo"); await onScreen(s.page, "ST-07");
        await behind.locator('input[data-st-field="promo-direction"]').nth(1).check();
        await behind.locator('button[data-st-action="authorize_promo"]').click();
        await behind.locator('[data-st-sim="problem"]').waitFor();
        assert.match(await behind.locator('[data-st-sim="problem"]').innerText(), /project changed.*STALE_REVISION/);
        await onScreen(behind, "ST-07");
        assert(s.refused.some(item => item.status === 409), `a 409 refusal was received: ${JSON.stringify(s.refused)}`);
        assert.equal(await screenId(s.page), "ST-07", "the first tab is untouched");
        await behind.close();
      } finally { await s.close(); }
    });

    await full("Studio mock: concepts go from 0 of 3 to 3 of 3 only through Advance", async () => {
      const s = await open({ scenario: "batch-0-1-2-3" });
      try {
        await guideToReview(s.page); await toPlanReview(s.page); await approveAndQuote(s.page);
        await authorizeBundle(s.page); await onScreen(s.page, "ST-09");
        const saved = async () => /(\d) of 3 concepts saved/.exec(await text(s.page))?.[1];
        const seen = [await saved()];
        assert.equal(seen[0], "0", "the package starts at 0 of 3");
        const before = s.page.api.started;
        await s.page.reload({ waitUntil: "networkidle" }); await ready(s.page);
        assert.equal(await saved(), "0", "a reload does not move the count");
        assert.equal(s.page.api.started, before, "a reload starts nothing");
        let advances = 0;
        for (let step = 0; step < MAX_STEPS && (await screenId(s.page)) === "ST-09"; step++) { await advance(s.page); advances += 1; seen.push(await saved()); }
        await onScreen(s.page, "ST-11");
        assert(advances >= 2, `it took more than one Advance to finish: ${advances}`);
        assert.deepEqual(seen.slice(0, -1).filter(value => value !== "0" && value !== "1" && value !== "2"), [], `the count never skips past 2 before the last step: ${seen}`);
        assert.equal(seen.at(-1), "3", `the last Advance reaches 3 of 3: ${seen}`);
        assert.match(await text(s.page), /3 of 3 concepts saved/);
        assert.equal(await heading(s.page), "Compare your three concepts");
      } finally { await s.close(); }
    });

    await full("Studio mock: pressing a control three times in one instant sends its request once and leaves the page working", async () => {
      const s = await open({ scenario: "batch-0-1-2-3" });
      try {
        await guideToReview(s.page); await toPlanReview(s.page); await approveAndQuote(s.page);
        await authorizeBundle(s.page); await onScreen(s.page, "ST-09");
        const button = s.page.locator('[data-st-sim="advance"]');
        const running = Number(/\((\d+) running\)/.exec(await button.textContent())?.[1] ?? "0");
        assert(running >= 1, `something is running: ${running}`);
        const before = s.page.api.started;
        // Three clicks in one task, before React has rendered anything: the first is the only one that may start a request.
        await button.evaluate(element => { element.click(); element.click(); element.click(); });
        await afterRequest(s.page, before);
        assert.equal(s.page.api.started - before, running, "one press sent one request per running operation, not three presses' worth");
        // The page is usable again after the refresh arrived: one more Advance works.
        const moved = s.page.api.started;
        if (await s.page.locator('[data-st-sim="advance"]').getAttribute("aria-disabled") !== "true") { await advance(s.page); assert(s.page.api.started > moved, "the next press after the refresh sends its request"); }
      } finally { await s.close(); }
    });

    await full("Studio mock: an unknown slot keeps its hold, opens a case, and nothing is tried again", async () => {
      const s = await open({ scenario: "two-persisted-third-unknown" });
      try {
        await guideToReview(s.page); await toPlanReview(s.page); await approveAndQuote(s.page);
        await authorizeBundle(s.page); await onScreen(s.page, "ST-09");
        await advanceWhileRunning(s.page, "ST-09");
        await onScreen(s.page, "ST-10");
        const words = await text(s.page);
        assert.match(words, /2 of 3 concepts saved/);
        assert.match(words, /outcome is not confirmed/i);
        assert.match(words, /nothing is tried again/i);
        assert.match(words, /Under review/);
        assert(!(await liveActions(s.page)).includes("select_concept"), "no concept can be chosen while a slot is unknown");
        assert.equal(await s.page.locator('[data-st-sim="advance"]').getAttribute("aria-disabled"), "true", "nothing is running, so nothing advances");
        const before = s.page.api.started;
        await s.page.reload({ waitUntil: "networkidle" }); await ready(s.page);
        assert.equal(s.page.api.started, before, "a reload sends no request");
        assert.match(await text(s.page), /2 of 3 concepts saved/);
      } finally { await s.close(); }
    });

    await full("Studio mock: refinements are started, skipped and restored only by the controls named on the page", async () => {
      const s = await open({ scenario: "final-delivered-saved" });
      try {
        await guideToReview(s.page); await toPlanReview(s.page); await approveAndQuote(s.page); await toConcepts(s.page); await onScreen(s.page, "ST-11");
        await press(s.page, "select_concept");
        assert.match(await text(s.page), /Selected/);
        await viewTo(s.page, /Refinement 1/, "ST-12");
        assert.deepEqual((await liveActions(s.page)).sort(), ["authorize_refinement", "skip_refinement"]);
        // Nothing starts until the typed change is there: the page asks in words and sends nothing.
        const before = s.page.api.started;
        await s.page.locator('button[data-st-action="authorize_refinement"]').click();
        await s.page.locator('[data-st-sim="problem"]').waitFor();
        assert.equal(s.page.api.started, before, "an empty change sends nothing");
        await s.page.locator('[data-st-field="change"]').first().fill("Make the arch bolder");
        await s.page.locator('[data-st-field="keep"]').first().fill("the palette\nthe text");
        await press(s.page, "authorize_refinement");
        assert.match(await text(s.page), /In progress/i);
        assert.deepEqual(await liveActions(s.page), [], "a refinement that has started offers no second Generate");
        await advanceWhileRunning(s.page, "ST-12");
        assert.match(await text(s.page), /REFINEMENT 1: USED/i);
        await viewTo(s.page, /Refinement 2/, "ST-13");
        await press(s.page, "skip_refinement");
        assert.match(await text(s.page), /skipped, can be restored/i);
        assert.deepEqual(await liveActions(s.page), ["restore_refinement"]);
        await press(s.page, "restore_refinement");
        assert.deepEqual((await liveActions(s.page)).sort(), ["authorize_refinement", "skip_refinement"]);
      } finally { await s.close(); }
    });

    await full("Studio mock: the final quote shows its disclosure before the consent, and consent is required", async () => {
      const s = await open({ scenario: "final-delivered-saved" });
      try {
        await guideToReview(s.page); await toPlanReview(s.page); await approveAndQuote(s.page);
        await toFinalQuote(s.page);
        assert.match(await heading(s.page), /Final readiness and quote/);
        const order = await s.page.evaluate(() => {
          const disclosure = document.querySelector("[data-st-disclosure]"), consent = document.querySelector('input[data-st-field="consent"]');
          return { disclosure: !!disclosure, consent: !!consent, before: !!disclosure && !!consent && !!(disclosure.compareDocumentPosition(consent) & Node.DOCUMENT_POSITION_FOLLOWING) };
        });
        assert(order.disclosure && order.consent, `the quote has a disclosure and a consent box: ${JSON.stringify(order)}`);
        assert(order.before, "the disclosure comes before the consent box in reading order");
        assert.match(await text(s.page), /unused refinements/i);
        const before = s.page.api.started;
        await s.page.locator('button[data-st-action="authorize_final"]').click();
        await s.page.locator('[data-st-sim="problem"]').waitFor();
        assert.equal(s.page.api.started, before, "no consent, no request");
        assert.equal(await screenId(s.page), "ST-14");
        await checkbox(s.page, "consent").check();
        await press(s.page, "authorize_final"); await onScreen(s.page, "ST-16");
      } finally { await s.close(); }
    });

    await full("Studio mock: an unknown final is reported as not confirmed, is not offered for use, and nothing is retried", async () => {
      const s = await open({ scenario: "final-unknown" });
      try {
        await guideToReview(s.page); await toPlanReview(s.page); await approveAndQuote(s.page);
        await toFinalQuote(s.page);
        await checkbox(s.page, "consent").check();
        await press(s.page, "authorize_final"); await onScreen(s.page, "ST-16");
        await advanceWhileRunning(s.page, "ST-16");
        const words = await text(s.page);
        assert.match(words, /not confirmed as saved/i);
        assert.match(words, /nothing is retried/i);
        assert(!(await states(s.page)).includes("delivered"));
        assert(!(await liveActions(s.page)).includes("use_version"), "an unconfirmed final cannot be used");
        const ops = await operations(s.page), before = s.page.api.started;
        await s.page.reload({ waitUntil: "networkidle" }); await ready(s.page);
        assert.deepEqual(await operations(s.page), ops, "the same operation after a reload");
        assert.equal(s.page.api.started, before, "a reload starts nothing");
      } finally { await s.close(); }
    });

    await full("Studio mock: a saved final can be used and reported, and the history keeps it", async () => {
      const s = await open({ scenario: "final-delivered-saved" });
      try {
        await guideToReview(s.page); await toPlanReview(s.page); await approveAndQuote(s.page);
        await toDelivered(s.page);
        assert.match(await heading(s.page), /Final saved/);
        assert((await s.page.locator("[data-st-delivered]").count()) > 0);
        assert((await liveActions(s.page)).includes("use_version"));
        await press(s.page, "use_version");
        assert.match(await status(s.page), /now the one in use/i);
        await s.page.locator('[data-st-field="quality-description"]').fill("Hem text is cut off");
        const cases = await s.page.locator("[data-st-case]").count();
        await press(s.page, "report_quality");
        assert.match(await status(s.page), /support case/i);
        assert((await s.page.locator("[data-st-case]").count()) > cases, "the report is a support case on the page");
        assert.doesNotMatch(await text(s.page), /refund|credited back/i, "a report promises no refund");
        await s.page.goto(`${base}/studio/projects/${projectId(s.page)}/history`, { waitUntil: "networkidle" }); await ready(s.page);
        await onScreen(s.page, "ST-17");
        assert.match(await text(s.page), /Saved versions are never changed/);
      } finally { await s.close(); }
    });

    await full("Studio mock: a reload during every running stage shows the same operations and starts nothing", async () => {
      const s = await open({ scenario: "final-delivered-saved" });
      const reloaded = [];
      const reloadHere = async label => {
        const ops = await operations(s.page), stage = await screenId(s.page), before = s.page.api.started;
        assert(ops.length > 0, `${label}: an operation is on the page`);
        await s.page.reload({ waitUntil: "networkidle" }); await ready(s.page);
        assert.equal(await screenId(s.page), stage, `${label}: the same screen`);
        assert.deepEqual(await operations(s.page), ops, `${label}: the same operation ids`);
        assert.equal(s.page.api.started, before, `${label}: a reload made no studio request`);
        reloaded.push(label);
      };
      try {
        await guideToReview(s.page);
        await s.page.locator('a[data-action="resume"]').click(); await onScreen(s.page, "ST-04"); await reloadHere("planning");
        await advance(s.page); await onScreen(s.page, "ST-05");
        await press(s.page, "approve_plan"); await press(s.page, "inspect_quote"); await onScreen(s.page, "ST-08");
        await authorizeBundle(s.page); await onScreen(s.page, "ST-09"); await reloadHere("concepts");
        await advance(s.page); await reloadHere("concepts after one step");
        await advanceWhileRunning(s.page, "ST-09"); await onScreen(s.page, "ST-11");
        await press(s.page, "select_concept");
        await viewTo(s.page, /Refinement 1/, "ST-12");
        await s.page.locator('[data-st-field="change"]').first().fill("Make the arch bolder");
        await press(s.page, "authorize_refinement"); await reloadHere("refinement");
        await advanceWhileRunning(s.page, "ST-12");
        await askFinalQuote(s.page);
        await checkbox(s.page, "consent").check(); await press(s.page, "authorize_final"); await onScreen(s.page, "ST-16"); await reloadHere("final");
        await advance(s.page); await reloadHere("final after one step");
        assert.deepEqual(reloaded, ["planning", "concepts", "concepts after one step", "refinement", "final", "final after one step"]);
      } finally { await s.close(); }
    });

    await full("Studio mock: the free preview survives a reload while it runs", async () => {
      const s = await open({ scenario: "promo-then-bundle" });
      try {
        await guideToReview(s.page); await toPlanReview(s.page);
        await press(s.page, "approve_plan"); await onScreen(s.page, "ST-06");
        await s.page.locator('input[data-st-field="promo-direction"]').nth(0).check();
        await press(s.page, "authorize_promo"); await onScreen(s.page, "ST-07");
        const ops = await operations(s.page), before = s.page.api.started;
        await s.page.reload({ waitUntil: "networkidle" }); await ready(s.page);
        assert.deepEqual(await operations(s.page), ops);
        assert.equal(s.page.api.started, before);
      } finally { await s.close(); }
    });

    for (const [width, height] of mainPath ? [[390, 844]] : STUDIO_VIEWPORTS) {
      await run(`Studio mock: every screen of the journey fits ${width}x${height}, has no WCAG axe violation, and keeps working with 200% text and reduced motion`, async () => {
        const s = await open({ width, height, scenario: "final-delivered-saved" });
        const visit = async where => {
          await noOverflow(s.page, `${where} ${width}x${height}`);
          await axeScan(s.page, `${where} ${width}x${height}`);
          if (width === 320 || width === 390) await largeText(s.page, `${where} ${width}x${height}`);
          await reducedMotionIsStill(s.page, `${where} ${width}x${height}`);
        };
        try {
          await s.page.goto(`${base}/studio/guide`, { waitUntil: "networkidle" }); await ready(s.page); await visit("ST-01 Guide Me");
          await s.page.goto(`${base}/studio/free`, { waitUntil: "networkidle" }); await ready(s.page); await visit("ST-02 Create Freely");
          await guideToReview(s.page); await visit("ST-03");
          await s.page.locator('a[data-action="resume"]').click(); await onScreen(s.page, "ST-04"); await visit("ST-04");
          await advance(s.page); await onScreen(s.page, "ST-05"); await visit("ST-05");
          await press(s.page, "approve_plan"); await onScreen(s.page, "ST-06"); await visit("ST-06");
          await press(s.page, "inspect_quote"); await onScreen(s.page, "ST-08"); await visit("ST-08");
          await authorizeBundle(s.page); await onScreen(s.page, "ST-09"); await visit("ST-09");
          await advanceWhileRunning(s.page, "ST-09"); await onScreen(s.page, "ST-11"); await visit("ST-11");
          await press(s.page, "select_concept");
          await viewTo(s.page, /Refinement 1/, "ST-12"); await visit("ST-12");
          await s.page.locator('[data-st-field="change"]').first().fill("Make the arch bolder");
          await press(s.page, "authorize_refinement"); await advanceWhileRunning(s.page, "ST-12");
          await viewTo(s.page, /Refinement 2/, "ST-13"); await visit("ST-13");
          await askFinalQuote(s.page); await visit("ST-14");
          await checkbox(s.page, "consent").check(); await press(s.page, "authorize_final"); await onScreen(s.page, "ST-16");
          await advanceWhileRunning(s.page, "ST-16"); await visit("ST-16");
          await s.page.goto(`${base}/studio/projects/${projectId(s.page)}/history`, { waitUntil: "networkidle" }); await ready(s.page); await onScreen(s.page, "ST-17"); await visit("ST-17");
        } finally { await s.close(); }
      });
    }

    await run("Studio mock: the path from Guide Me to the first approval works with the keyboard alone, and focus follows the new heading", async () => {
      const s = await open({ width: 390, height: 844 });
      try {
        await s.page.goto(`${base}/studio/guide`, { waitUntil: "networkidle" }); await ready(s.page);
        const active = () => s.page.evaluate(() => { const a = document.activeElement; return { tag: a?.tagName ?? "", name: a?.getAttribute?.("name") ?? "", action: a?.getAttribute?.("data-action") ?? "", nav: a?.getAttribute?.("data-nav") ?? "", sim: a?.getAttribute?.("data-st-sim") ?? "", st: a?.getAttribute?.("data-st-action") ?? "", value: a?.getAttribute?.("value") ?? "" }; });
        // `key` is Tab, or Shift+Tab for a control that sits BEFORE the focused heading in the page order. The simulation bar is in the frame above the
        // screen, so from the new heading it is the previous stop, not a stop reached only after Tab wraps round the whole document (Chromium and Firefox
        // do not wrap the same way, and a test must not depend on that).
        async function tabTo(predicate, describe, max = 80, key = "Tab") {
          const seen = [];
          for (let step = 0; step < max; step++) { await s.page.keyboard.press(key); const a = await active(); seen.push(`${a.tag}:${a.name || a.nav || a.action || a.st || a.sim}`); if (predicate(a)) return a; }
          throw new Error(`Tab never reached ${describe}; visited ${seen.join(", ")}`);
        }
        const focusedText = () => s.page.evaluate(() => document.activeElement?.textContent ?? "");
        await tabTo(a => a.name === "niche", "the niche field"); await s.page.keyboard.type(BRIEF.niche);
        await tabTo(a => a.name === "aesthetic" && a.value === BRIEF.aesthetic, "the Geometric choice"); await s.page.keyboard.press("Space");
        await tabTo(a => a.name === "palette" && a.value === BRIEF.palette, "the palette choice"); await s.page.keyboard.press("Space");
        await tabTo(a => a.name === "motif", "the motif field"); await s.page.keyboard.type(BRIEF.motif);
        await tabTo(a => a.name === "rightsAcknowledged", "the rights box"); await s.page.keyboard.press("Space");
        await tabTo(a => a.nav === "review-brief", "Review brief"); await s.page.keyboard.press("Enter");
        await onScreen(s.page, "ST-03");
        await tabTo(a => a.action === "resume", "the Director link"); await s.page.keyboard.press("Enter");
        await onScreen(s.page, "ST-04");
        await until(async () => /Preparing three creative directions/.test(await focusedText()), "focus moves to the new heading (ST-04)", 5000);
        await tabTo(a => a.sim === "advance", "Advance simulation (the previous stop before the heading)", 80, "Shift+Tab"); await s.page.keyboard.press("Enter");
        await onScreen(s.page, "ST-05");
        await until(async () => /Review your three directions/.test(await focusedText()), "focus moves to the new heading (ST-05)", 5000);
        await tabTo(a => a.st === "approve_plan", "Approve"); await s.page.keyboard.press("Enter");
        await onScreen(s.page, "ST-06");
        await until(async () => /Choose how to start/.test(await focusedText()), "focus moves to the new heading (ST-06)", 5000);
        await tabTo(a => a.st !== "" || a.sim !== "" || a.nav !== "", "the next control");
        const outline = await s.page.evaluate(() => { const style = getComputedStyle(document.activeElement); return { style: style.outlineStyle, width: parseFloat(style.outlineWidth) }; });
        assert.notEqual(outline.style, "none"); assert(outline.width >= 2, `the focus indicator is visible: ${JSON.stringify(outline)}`);
      } finally { await s.close(); }
    });
  } finally {
    server.stop();
    result.studioSeconds = (Date.now() - started) / 1000;
  }
}

/** The main path only, for the brand specs (scripts/browser-memeskins.mjs). The caller's `check`, `result` and `axe` are the ones its final check reads. */
export const runStudioMainPath = options => runStudioScenarios({ ...options, mainPath: true });
