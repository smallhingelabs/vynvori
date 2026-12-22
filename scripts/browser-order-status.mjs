// M5 S10: browser scenarios for the customer order screen (apps/web/src/production/ui) for scripts/browser-web.mjs.
//
// FIXTURES ONLY. No Next.js server, no identity, no database and no order route is involved: the real container (order-app.tsx) and the real fetch file
// (order-client.ts) are bundled with esbuild and run in the page under test, and every `/api/v1/orders/*` and `/api/auth/csrf` request they make is answered here by
// Playwright's routing, with synthetic answers shaped like the S10 routes. The page sits on the fixture origin https://orders.fixture.test (a secure context, so
// crypto.subtle and crypto.randomUUID exist; the origin is never resolved because every request is fulfilled in the browser). What this proves: the screen's markup,
// focus and live regions, the request sequence of a proof (CSRF, grant, header-only proof read, CSRF, one approval carrying the SHA-256 of the exact bytes shown and
// one Idempotency-Key, no double send, the same key on a retry), no "Printing" label before the server says so, the same quality-check words under two different
// brand palettes, WCAG 2.x A/AA axe scans (wcag21a included), reflow at 320 and 390 px, 200% text and the keyboard path. What it does NOT prove (NOT_RUN): the real
// routes and gate, the site header/footer around the screen, the production CSP (the fixture page has none; the proof is shown from a data: URL so that the real
// `img-src 'self' data:` policy needs no change), a screen-reader pass. Any console error, page error or external request goes into the shared `result`, and the final
// check of browser-web.mjs fails on any of them. The ONLY allowance: a scenario that makes the fixture answer 4xx/5xx names that status in `refusals`.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { AXE_TAGS } from "./browser-editor-scenarios.mjs";

export const ORDER_VIEWPORTS = [[320, 568], [390, 844], [1280, 900]];
const ORIGIN = "https://orders.fixture.test";
const UI = "apps/web/src/production/ui";
const ORDER = "order_01FIXTURE", LINE_A = "line_01FIXTURE", LINE_B = "line_02FIXTURE";
const NOW = "2026-12-20T12:00:00.000Z";
const GRANT = "G".repeat(43);
// A 1x1 PNG. Its SHA-256 is what the screen must send when the customer approves it.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const PNG_SHA = crypto.createHash("sha256").update(PNG).digest("hex");

const lineOf = (lineId, label, pending = false) => ({ medusaLineItemId: lineId, label, proofApprovalPending: pending, updatedAt: NOW });
const statusOf = lines => ({ schemaVersion: "production-order-status.v1", medusaOrderId: ORDER, storefrontId: "vynvori", lines });
const errorOf = code => ({ error: { code, message: "server detail", retryable: false, correlationId: "fixture" } });

async function build(root) {
  const require = createRequire(path.join(root, "package.json"));
  const esbuild = require("esbuild");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "VYNVORI-order-fixture-"));
  const entry = `
    import { createElement } from "react";
    import { createRoot } from "react-dom/client";
    import { OrderApp } from "./order-app";
    const parts = new URL(location.href).pathname.split("/").filter(Boolean);
    createRoot(document.getElementById("root")).render(createElement(OrderApp, { orderId: parts[2] }));`;
  const bundle = await esbuild.build({ stdin: { contents: entry, resolveDir: path.join(root, UI), loader: "tsx" }, bundle: true, write: false, format: "iife", platform: "browser", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' }, minify: true, logLevel: "silent" });
  const css = fs.readFileSync(path.join(root, UI, "order.css"), "utf8");
  // The base rules of the site's globals.css that the screen leans on (the role variables, box sizing, links, buttons, focus ring), taken from the file itself.
  const globals = fs.readFileSync(path.join(root, "apps/web/src/app/globals.css"), "utf8").split("\n")
    .filter(line => /^(:root|\* \{|body \{|a \{|button \{|:focus-visible|p \{|h1,h2 \{|h1 \{|h2 \{|\.meta|figcaption,\.meta|\.button|\.text-link)/.test(line)).join("\n");
  const sr = ".sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border-width:0}";
  const shell = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Order fixture</title><style>${globals}\n${sr}\n${css}</style></head><body><main id="main"><div id="root"></div></main><script src="/app.js"></script></body></html>`;
  return { app: bundle.outputFiles[0].text, shell, remove: () => fs.rmSync(directory, { recursive: true, force: true }) };
}

export async function runOrderScenarios({ browser, root, check, result, axe }) {
  const built = await build(root);
  try {
    result.expectedRefusals ??= [];
    const run = (name, fn) => check(name, async () => { console.log(`[order-scenario] ${new Date().toISOString()} start ${name}`); return fn(); });

    /** One scenario: its own context and page. `api(entry, log)` answers a fixture API request: { status, body | bytes, delayMs?, abort? }. */
    async function scenario({ viewport = [390, 844], url = `/account/orders/${ORDER}`, api, refusals = [] }, body) {
      const context = await browser.newContext({ viewport: { width: viewport[0], height: viewport[1] }, ignoreHTTPSErrors: false });
      const log = [], pending = [...refusals];
      await context.route("**/*", async route => {
        const request = route.request(), target = new URL(request.url());
        if (target.origin !== ORIGIN) { result.externalRequests.push(request.url()); await route.abort(); return; }
        if (target.pathname === "/app.js") { await route.fulfill({ status: 200, contentType: "text/javascript", body: built.app }); return; }
        if (target.pathname.startsWith("/account/orders")) { await route.fulfill({ status: 200, contentType: "text/html", body: built.shell }); return; }
        if (target.pathname.startsWith("/api/")) {
          const entry = { path: target.pathname + target.search, method: request.method(), headers: request.headers(), body: request.postData() };
          log.push(entry);
          const answer = api(entry, log) ?? { status: 404, body: errorOf("ORDER_NOT_FOUND") };
          if (answer.delayMs) await new Promise(resolve => setTimeout(resolve, answer.delayMs));
          if (answer.abort) { await route.abort(); return; }
          if (answer.status >= 400) pending.push(answer.status);
          if (answer.bytes) await route.fulfill({ status: answer.status, contentType: "image/png", body: answer.bytes });
          else await route.fulfill({ status: answer.status, contentType: "application/json", body: JSON.stringify(answer.body) });
          return;
        }
        await route.fulfill({ status: 404, body: "" });
      });
      const page = await context.newPage();
      page.on("pageerror", error => { console.log(`[order-page-error] page=${page.url()} text=${String(error.message).slice(0, 200)}`); result.errors.push(error.message); });
      page.on("console", message => {
        if (message.type() !== "error") return;
        const status = /Failed to load resource: the server responded with a status of (\d+)/.exec(message.text());
        const at = status ? pending.indexOf(Number(status[1])) : -1;
        if (at >= 0) { pending.splice(at, 1); result.expectedRefusals.push({ status: Number(status[1]), text: message.text() }); }
        else if (/Failed to load resource: net::ERR_FAILED/.test(message.text()) && allowAborts.value > 0) allowAborts.value -= 1; // the one aborted request of a lost-answer scenario
        else result.errors.push(message.text());
      });
      try {
        await page.goto(ORIGIN + url, { waitUntil: "load" });
        await body({ page, log, context });
      } finally { await context.close(); }
    }
    const allowAborts = { value: 0 };

    const ok = (body, status = 200) => ({ status, body });
    const csrf = ok({ csrfToken: "fixture-token" });
    async function axeScan(page, where) {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.evaluate(async () => {
        await Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => undefined)));
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      if ((await page.evaluate(() => typeof window.axe)) === "undefined") await page.addScriptTag({ content: axe });
      const audit = await page.evaluate(async tags => window.axe.run(document, { runOnly: { type: "tag", values: tags } }), AXE_TAGS);
      assert.deepEqual(audit.violations.map(v => ({ state: where, id: v.id, nodes: v.nodes.map(n => n.target) })), [], `axe violations at ${where}`);
    }
    async function fits(page, where) {
      const overflow = await page.evaluate(() => ({ width: innerWidth, scroll: document.documentElement.scrollWidth, wide: [...document.querySelectorAll("body *")].filter(el => el.getBoundingClientRect().right > innerWidth + 1).map(el => el.tagName + "." + el.className).slice(0, 5) }));
      assert(overflow.scroll <= overflow.width + 1, `${where}: ${JSON.stringify(overflow)}`);
    }
    async function doubleText(page) {
      await page.evaluate(() => {
        const elements = [...document.querySelectorAll("h1,h2,h3,p,a,button,li,span,time,code")];
        const sizes = elements.map(el => parseFloat(getComputedStyle(el).fontSize));
        elements.forEach((el, index) => { el.style.fontSize = `${sizes[index] * 2}px`; });
      });
    }

    // A full order: a line that owes an approval, one before QA, one the server labelled Printing, and one in support review.
    const MIXED = [lineOf(LINE_A, "Awaiting customer proof approval", true), lineOf("line_03FIXTURE", "Checking artwork"), lineOf("line_04FIXTURE", "Awaiting human quality approval"),
      lineOf("line_05FIXTURE", "Printing"), lineOf("line_06FIXTURE", "Support review")];
    const statusApi = lines => entry => (entry.path === `/api/v1/orders/${ORDER}/status` ? ok(statusOf(lines)) : null);
    const proofApi = extra => entry => {
      if (entry.path === "/api/auth/csrf") return csrf;
      if (entry.path === `/api/v1/orders/${ORDER}/lines/${LINE_A}/proof-grants`) return ok({ schemaVersion: "proof-grant.v1", token: GRANT, expiresAt: NOW }, 201);
      if (entry.path === `/api/v1/orders/${ORDER}/lines/${LINE_A}/proof`) return { status: 200, bytes: PNG };
      return extra(entry);
    };
    // The status the server gives: the line owes the approval until one is recorded, then the job is back with a person (the same as the real route after an approval).
    const owingUntil = approved => entry => (entry.path === `/api/v1/orders/${ORDER}/status` ? ok(statusOf(approved.value ? [lineOf(LINE_A, "Awaiting human quality approval")] : [lineOf(LINE_A, "Awaiting customer proof approval", true)])) : null);

    for (const [width, height] of ORDER_VIEWPORTS) {
      await run(`Order screen: a mixed order fits ${width}x${height}, has no WCAG axe violation, and survives 200% text`, async () => {
        await scenario({ viewport: [width, height], api: statusApi(MIXED) }, async ({ page }) => {
          await page.waitForSelector("[data-op-state='ready']");
          assert.equal(await page.locator("h1").count(), 1);
          assert.equal(await page.locator("[data-op-label]").count(), MIXED.length);
          await axeScan(page, `mixed order at ${width}`);
          await fits(page, `mixed order at ${width}`);
          await doubleText(page);
          await fits(page, `mixed order at ${width}, 200% text`);
          await axeScan(page, `mixed order at ${width}, 200% text`);
        });
      });
    }

    await run("Order screen: no line reads Printing unless the server labelled it Printing, and the disclosure says paying is not permission to print", async () => {
      const early = [lineOf(LINE_A, "Checking artwork"), lineOf(LINE_B, "Preparing proof"), lineOf("line_03FIXTURE", "Awaiting human quality approval")];
      await scenario({ api: statusApi(early) }, async ({ page }) => {
        await page.waitForSelector("[data-op-state='ready']");
        const pills = await page.locator(".op-pill").allInnerTexts();
        assert.ok(pills.every(text => !/Printing/.test(text)), JSON.stringify(pills));
        assert.match(await page.locator("[data-op-disclosure]").innerText(), /not permission to print/);
      });
      await scenario({ api: statusApi([lineOf(LINE_A, "Printing")]) }, async ({ page }) => {
        await page.waitForSelector("[data-op-state='ready']");
        // The visually hidden "Status:" and the label are separate inline pieces; engines differ on the space between them (WebKit drops it), so the whitespace is optional.
        const pills = (await page.locator(".op-pill").allInnerTexts()).map(text => text.replace(/\s+/g, " ").trim());
        assert.equal(pills.length, 1);
        assert.match(pills[0], /^Status: ?Printing$/);
      });
    });

    await run("Order screen: two different brand palettes change colours only, never the quality-check words", async () => {
      const palettes = [
        ":root{--surface:#ffffff;--panel:#f4f4f4;--foreground:#111111;--muted:#444444;--rule:#999999;--control:#222222;--focus:#0044cc}",
        ":root{--surface:#101010;--panel:#1c1c1c;--foreground:#f2f2f2;--muted:#c4c4c4;--rule:#777777;--control:#e0e0e0;--focus:#ffcc00}",
      ];
      const seen = [];
      for (const palette of palettes) {
        await scenario({ api: statusApi(MIXED) }, async ({ page }) => {
          await page.waitForSelector("[data-op-state='ready']");
          await page.addStyleTag({ content: palette });
          seen.push(await page.locator("[data-op-disclosure]").innerText());
          await axeScan(page, "palette");
        });
      }
      assert.equal(seen[0], seen[1]);
      assert.match(seen[0], /How your order is checked/);
    });

    await run("Order screen: viewing and approving a proof sends CSRF, a header-only grant, the SHA-256 of the exact bytes shown and one Idempotency-Key, once", async () => {
      let approved = false;
      const api = proofApi(entry => {
        if (entry.path === `/api/v1/orders/${ORDER}/status`) return ok(statusOf(approved ? [lineOf(LINE_A, "Awaiting human quality approval")] : [lineOf(LINE_A, "Awaiting customer proof approval", true)]));
        if (entry.path === `/api/v1/orders/${ORDER}/lines/${LINE_A}/proof-approval`) { approved = true; return ok({ schemaVersion: "customer-proof-approval-result.v1", medusaLineItemId: LINE_A, recorded: true, label: "Awaiting human quality approval" }); }
        return null;
      });
      await scenario({ api }, async ({ page, log }) => {
        await page.waitForSelector("[data-op-proof='idle']");
        await page.getByRole("button", { name: "View the new proof" }).click();
        await page.waitForSelector("[data-op-proof='shown']");
        assert.match((await page.locator("img.op-image").getAttribute("src")) ?? "", /^data:image\/png;base64,/);
        assert.ok(((await page.locator("img.op-image").getAttribute("alt")) ?? "").length > 10);
        await axeScan(page, "proof shown");
        const read = log.find(entry => entry.path.endsWith("/proof"));
        assert.equal(read.headers["x-vynvori-proof-grant"], GRANT);
        assert.ok(!log.some(entry => entry.path.includes(GRANT)), "the grant never appears in a URL");
        await page.getByRole("button", { name: "I approve this proof" }).dblclick(); // a double click must not send twice
        await page.waitForSelector("[data-op-state='approved']");
        const posts = log.filter(entry => entry.path.endsWith("/proof-approval"));
        assert.equal(posts.length, 1);
        assert.deepEqual(JSON.parse(posts[0].body), { schemaVersion: "customer-proof-approval.v1", medusaLineItemId: LINE_A, shownProofSha256: PNG_SHA, decision: "approve" });
        assert.equal(posts[0].headers["x-vynvori-csrf"], "fixture-token");
        assert.match(posts[0].headers["idempotency-key"], /^[A-Za-z0-9._:-]{8,128}$/);
        assert.match(await page.locator("main").innerText(), /person on our team now checks the proof before anything is printed/);
        await axeScan(page, "approved");
      });
    });

    await run("Order screen: a lost answer to an approval says so and the retry uses the same Idempotency-Key; a stale proof is refused in words", async () => {
      let attempts = 0;
      const done = { value: false };
      allowAborts.value = 1;
      await scenario({ api: proofApi(entry => {
        if (entry.path === `/api/v1/orders/${ORDER}/status`) return owingUntil(done)(entry);
        if (entry.path.endsWith("/proof-approval")) { if (++attempts === 1) return { status: 200, abort: true }; done.value = true; return ok({ recorded: false }); }
        return null;
      }) }, async ({ page, log }) => {
        await page.getByRole("button", { name: "View the new proof" }).click();
        await page.waitForSelector("[data-op-proof='shown']");
        await page.getByRole("button", { name: "I approve this proof" }).click();
        await page.waitForSelector("[data-op-problem='approve_unconfirmed']");
        assert.match(await page.getByRole("alert").innerText(), /may not have been recorded/);
        assert.equal(await page.locator("img.op-image").count(), 1, "the proof stays on screen");
        await page.getByRole("button", { name: "I approve this proof" }).click();
        await page.waitForSelector("[data-op-state='approved']");
        const keys = log.filter(entry => entry.path.endsWith("/proof-approval")).map(entry => entry.headers["idempotency-key"]);
        assert.equal(keys.length, 2);
        assert.equal(keys[0], keys[1], "a retry of the same proof reuses its key");
      });
      allowAborts.value = 0;
      await scenario({ refusals: [409], api: proofApi(entry => {
        if (entry.path === `/api/v1/orders/${ORDER}/status`) return owingUntil({ value: false })(entry);
        if (entry.path.endsWith("/proof-approval")) return ok(errorOf("ORDER_PROOF_HASH_MISMATCH"), 409);
        return null;
      }) }, async ({ page }) => {
        await page.getByRole("button", { name: "View the new proof" }).click();
        await page.waitForSelector("[data-op-proof='shown']");
        await page.getByRole("button", { name: "I approve this proof" }).click();
        await page.waitForSelector("[data-op-problem='stale_proof']");
        assert.match(await page.getByRole("alert").innerText(), /out of date/);
        assert.ok(!(await page.locator("main").innerText()).includes("server detail"));
        await axeScan(page, "stale proof");
      });
    });

    await run("Order screen: a closed gate, a sign-in need, an unknown order and an unavailable answer each say one thing, in words, with no server text", async () => {
      for (const [status, code, title, retry] of [[503, "ORDER_DISABLED", "Order status is not available", false], [401, "ORDER_AUTH_REQUIRED", "Sign in to see your order", false],
        [404, "ORDER_NOT_FOUND", "We could not find that order", false], [500, "SOMETHING_ELSE", "Order status is temporarily unavailable", true]]) {
        await scenario({ api: () => ok(errorOf(code), status), refusals: [status] }, async ({ page }) => {
          await page.waitForSelector("[data-op-problem]");
          const text = await page.locator("main").innerText();
          assert.ok(text.includes(title), `${code}: ${text.slice(0, 120)}`);
          assert.ok(!text.includes("server detail"));
          assert.equal(await page.getByRole("alert").count(), 1, code);
          assert.equal(await page.getByRole("button", { name: "Try again" }).count(), retry ? 1 : 0, code);
          assert.match(text, /not permission to print/, "the disclosure stays on every state");
          await axeScan(page, `problem ${code}`);
        });
      }
    });

    await run("Order screen: the keyboard reaches the proof buttons and approves, and a focused button shows a focus indicator", async () => {
      const done = { value: false };
      const api = proofApi(entry => {
        if (entry.path === `/api/v1/orders/${ORDER}/status`) return owingUntil(done)(entry);
        if (entry.path.endsWith("/proof-approval")) { done.value = true; return ok({ recorded: true }); }
        return null;
      });
      await scenario({ api }, async ({ page }) => {
        await page.waitForSelector("[data-op-proof='idle']");
        await page.getByRole("button", { name: "View the new proof" }).focus();
        await page.keyboard.press("Enter");
        await page.waitForSelector("[data-op-proof='shown']");
        const approve = page.getByRole("button", { name: "I approve this proof" });
        await approve.focus();
        assert.ok(await approve.evaluate(el => getComputedStyle(el).outlineStyle !== "none" || getComputedStyle(el).boxShadow !== "none"), "a focused button shows a focus indicator");
        await page.keyboard.press("Enter");
        await page.waitForSelector("[data-op-state='approved']");
      });
    });
  } finally { built.remove(); }
}
