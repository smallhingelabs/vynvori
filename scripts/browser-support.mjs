// M8a SA11: browser scenarios for the customer support screens (apps/web/src/support/ui) for scripts/browser-web.mjs.
//
// FIXTURES ONLY. No Next.js server, no identity, no database and no support route is involved: the real container (support-app.tsx) and the real fetch file
// (support-client.ts) are bundled with esbuild and run in the page under test, and every `/api/v1/support/*` and `/api/auth/csrf` request they make is answered here
// by Playwright's routing, with synthetic answers shaped like the SA10a routes. The page sits on the fixture origin https://support.fixture.test (a secure context,
// so crypto.randomUUID exists; the origin is never resolved because every request is fulfilled in the browser). What this proves: the screens' markup, focus and
// live regions, the request sequence of a message (CSRF first, one Idempotency-Key per unchanged text, no double send), WCAG 2.x A/AA axe scans, reflow at 320 and
// 390 px, 200% text and the keyboard path. What it does NOT prove (NOT_RUN): the real routes and gate, the site header/footer around the screens, the production CSP,
// a screen-reader pass. Any console error, page error or external request goes into the shared `result`, and the final check of browser-web.mjs fails on any of them.
// The ONLY allowance: a scenario that makes the fixture answer 4xx/5xx names that status in `refusals`; the browser's own "Failed to load resource ... status of N"
// line is then matched one to one against a refusal the fixture really sent, and any surplus fails. No assertion is filtered or loosened to pass on one engine.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { AXE_TAGS, until } from "./browser-editor-scenarios.mjs";

export const SUPPORT_VIEWPORTS = [[320, 568], [390, 844], [1280, 900]];
const ORIGIN = "https://support.fixture.test";
const UI = "apps/web/src/support/ui";

async function build(root) {
  const require = createRequire(path.join(root, "package.json"));
  const esbuild = require("esbuild");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "VYNVORI-support-fixture-"));
  const entry = `
    import { createElement } from "react";
    import { createRoot } from "react-dom/client";
    import { CaseDetailApp, CaseListApp, NoticesApp } from "./support-app";
    import { StaffCaseApp, StaffInboxApp } from "./staff-app";
    const url = new URL(location.href), parts = url.pathname.split("/").filter(Boolean);
    const element = parts[0] === "staff" ? (parts.length === 2 ? createElement(StaffInboxApp) : createElement(StaffCaseApp, { caseId: parts[2] })) : parts.length === 2 ? createElement(CaseListApp) : parts[2] === "notices" ? createElement(NoticesApp, { caseId: url.searchParams.get("case") ?? undefined }) : createElement(CaseDetailApp, { caseId: parts[2] });
    createRoot(document.getElementById("root")).render(element);`;
  const bundle = await esbuild.build({ stdin: { contents: entry, resolveDir: path.join(root, UI), loader: "tsx" }, bundle: true, write: false, format: "iife", platform: "browser", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' }, minify: true, logLevel: "silent" });
  const fixtureFile = path.join(directory, "fixtures.mjs");
  const fixtures = await esbuild.build({ entryPoints: [path.join(root, UI, "support-fixtures.ts")], bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent" });
  fs.writeFileSync(fixtureFile, fixtures.outputFiles[0].text);
  const css = fs.readFileSync(path.join(root, UI, "support.css"), "utf8");
  // The base rules of the site's globals.css that the screens lean on (the role variables, box sizing, links, buttons, focus ring), taken from the file itself.
  const globals = fs.readFileSync(path.join(root, "apps/web/src/app/globals.css"), "utf8").split("\n")
    .filter(line => /^(:root|\* \{|body \{|a \{|button \{|:focus-visible|p \{|h1,h2 \{|h1 \{|h2 \{|\.meta|figcaption,\.meta|\.button|\.text-link)/.test(line)).join("\n");
  const sr = ".sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border-width:0}";
  const shell = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Support fixture</title><style>${globals}\n${sr}\n${css}</style></head><body><main id="main"><div id="root"></div></main><script src="/app.js"></script></body></html>`;
  return { directory, fixtures: await import(pathToFileURL(fixtureFile).href), app: bundle.outputFiles[0].text, shell, remove: () => fs.rmSync(directory, { recursive: true, force: true }) };
}

export async function runSupportScenarios({ browser, root, check, result, axe }) {
  const built = await build(root);
  try {
    const { FIXTURE_CASES, FIXTURE_NOTICES, FIXTURE_IDS, casesAnswer, caseAnswer, errorAnswer, noticesAnswer } = built.fixtures;
    const { STAFF_CASES, staffInboxAnswer, staffCaseAnswer, staffNoticesAnswer, staffRemedyAnswer, staffReconciliationAnswer, staffCommandAnswer, staffErrorAnswer } = built.fixtures;
    const [OPEN, REVIEW, , RESOLVED] = FIXTURE_CASES;
    result.expectedRefusals ??= [];
    const run = (name, fn) => check(name, async () => { console.log(`[support-scenario] ${new Date().toISOString()} start ${name}`); return fn(); });

    /** One scenario: its own context and page. `api(path, method, headers, body, log)` answers a fixture API request: { status, body } or { status, body, delayMs }. */
    async function scenario({ viewport = [390, 844], url, api, refusals = [] }, body) {
      const context = await browser.newContext({ viewport: { width: viewport[0], height: viewport[1] }, ignoreHTTPSErrors: false });
      const log = [], pending = [...refusals];
      await context.route("**/*", async route => {
        const request = route.request(), target = new URL(request.url());
        if (target.origin !== ORIGIN) { result.externalRequests.push(request.url()); await route.abort(); return; }
        if (target.pathname === "/app.js") { await route.fulfill({ status: 200, contentType: "text/javascript", body: built.app }); return; }
        if (target.pathname.startsWith("/account/support") || target.pathname.startsWith("/staff/support")) { await route.fulfill({ status: 200, contentType: "text/html", body: built.shell }); return; }
        if (target.pathname.startsWith("/api/")) {
          const entry = { path: target.pathname + target.search, method: request.method(), headers: request.headers(), body: request.postData() };
          log.push(entry);
          const answer = api(entry, log) ?? { status: 404, body: errorAnswer("SUPPORT_NOT_FOUND") };
          if (answer.delayMs) await new Promise(resolve => setTimeout(resolve, answer.delayMs));
          if (answer.status >= 400) pending.push(answer.status);
          await route.fulfill({ status: answer.status, contentType: "application/json", body: JSON.stringify(answer.body) });
          return;
        }
        await route.fulfill({ status: 404, body: "" });
      });
      const page = await context.newPage();
      page.on("pageerror", error => { console.log(`[support-page-error] page=${page.url()} text=${String(error.message).slice(0, 200)}`); result.errors.push(error.message); });
      page.on("console", message => {
        if (message.type() !== "error") return;
        const status = /Failed to load resource: the server responded with a status of (\d+)/.exec(message.text());
        const at = status ? pending.indexOf(Number(status[1])) : -1;
        if (at >= 0) { pending.splice(at, 1); result.expectedRefusals.push({ status: Number(status[1]), text: message.text() }); } else result.errors.push(message.text());
      });
      try {
        await page.goto(ORIGIN + url, { waitUntil: "load" });
        await body({ page, log, context });
      } finally { await context.close(); }
    }

    const ok = (body, status = 200) => ({ status, body });
    const csrf = ok({ csrfToken: "fixture-token" });
    async function axeScan(page, where) {
      await page.emulateMedia({ reducedMotion: "reduce" });
      // A button the script just clicked is under the pointer, so its hover colours may still be in a 160 ms transition that started before the media change:
      // WebKit keeps that running, and the contrast rule would read a colour half-way between two passing pairs. Let every running transition end and
      // paint twice, so the rule reads the settled colours. The rule, its tags and the assertion are unchanged.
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
        const elements = [...document.querySelectorAll("h1,h2,p,a,button,dt,dd,li,label,textarea,span,time")];
        const sizes = elements.map(el => parseFloat(getComputedStyle(el).fontSize));
        elements.forEach((el, index) => { el.style.fontSize = `${sizes[index] * 2}px`; });
      });
    }
    const listApi = (pages = { "": casesAnswer() }) => entry => {
      if (entry.path === "/api/v1/support/cases") return ok(pages[""]);
      const after = /^\/api\/v1\/support\/cases\?after=(.+)$/.exec(entry.path);
      return after && pages[after[1]] ? ok(pages[after[1]]) : null;
    };

    for (const [width, height] of SUPPORT_VIEWPORTS) {
      await run(`Support screens: the case list, a case in each state and the notices fit ${width}x${height}, have no WCAG axe violation, and survive 200% text`, async () => {
        const api = entry => {
          if (entry.path === "/api/v1/support/cases") return ok(casesAnswer());
          if (entry.path === "/api/v1/support/notices") return ok(noticesAnswer());
          const one = /^\/api\/v1\/support\/cases\/([0-9a-f-]{36})$/.exec(entry.path);
          const found = one && FIXTURE_CASES.find(item => item.caseId === one[1]);
          return found ? ok(caseAnswer(found)) : null;
        };
        const stops = [["/account/support", "Your cases"], ["/account/support/notices", "Notices"], ...FIXTURE_CASES.map(item => [`/account/support/${item.caseId}`, null])];
        for (const [route, heading] of stops) {
          await scenario({ viewport: [width, height], url: route, api }, async ({ page }) => {
            await page.waitForSelector("[data-sp-state='ready']");
            if (heading) assert.equal(await page.locator("h1").innerText(), heading, route);
            assert.equal(await page.locator("h1").count(), 1, route);
            await axeScan(page, `${route} at ${width}`);
            await fits(page, `${route} at ${width}`);
            await doubleText(page);
            await fits(page, `${route} at ${width}, 200% text`);
            await axeScan(page, `${route} at ${width}, 200% text`);
          });
        }
      });
    }

    await run("Support screens: an empty list, a closed gate, a sign-in need and an unavailable answer each say one thing, in words, with no server text", async () => {
      await scenario({ url: "/account/support", api: listApi({ "": casesAnswer([]) }) }, async ({ page }) => {
        await page.waitForSelector("[data-sp-state='empty']");
        assert.match(await page.locator("main").innerText(), /You have no cases/);
        await axeScan(page, "empty list");
      });
      for (const [status, code, title, retry] of [[503, "SUPPORT_DISABLED", "Support is not available", false], [401, "SUPPORT_AUTH_REQUIRED", "Sign in to see your cases", false], [500, "SOMETHING_ELSE", "Support is temporarily unavailable", true], [429, "SUPPORT_RATE_LIMITED", "Too many requests", true]]) {
        await scenario({ url: "/account/support", api: () => ok(errorAnswer(code), status), refusals: [status] }, async ({ page }) => {
          await page.waitForSelector("[data-sp-problem]");
          const text = await page.locator("main").innerText();
          assert.ok(text.includes(title), `${code}: ${text.slice(0, 120)}`);
          assert.ok(!text.includes("server detail"), "the server's message is never shown");
          assert.equal(await page.getByRole("alert").count(), 1, code);
          assert.equal(await page.getByRole("button", { name: "Try again" }).count(), retry ? 1 : 0, code);
          await axeScan(page, `problem ${code}`);
        });
      }
      let hits = 0;
      await scenario({ url: "/account/support", api: () => (++hits === 1 ? ok(errorAnswer("X"), 500) : ok(casesAnswer())), refusals: [500] }, async ({ page }) => {
        await page.getByRole("button", { name: "Try again" }).click();
        await page.waitForSelector("[data-sp-state='ready']");
        assert.equal(await page.locator("article").count(), 4);
        assert.equal(hits, 2, "one retry, one more request");
      });
    });

    await run("Support screens: 'Show more' appends the next page once, then moves focus to the first new item; a failed page keeps what is shown", async () => {
      const second = casesAnswer([{ ...OPEN, caseId: "00000000-0000-4000-8000-0000000000a1" }], null);
      await scenario({ url: "/account/support", api: listApi({ "": casesAnswer(FIXTURE_CASES, "c2"), c2: second }) }, async ({ page, log }) => {
        await page.waitForSelector("[data-sp-state='ready']");
        assert.equal(await page.locator("article").count(), 4);
        await page.getByRole("button", { name: "Show more cases" }).press("Enter");
        await until(async () => (await page.locator("article").count()) === 5, "five cases after show more");
        assert.equal(await page.getByRole("button", { name: "Show more cases" }).count(), 0);
        await until(async () => page.evaluate(() => document.activeElement?.closest("article")?.getAttribute("data-sp-focus") === "true"), "focus on the first new item");
        assert.deepEqual(log.map(entry => entry.path), ["/api/v1/support/cases", "/api/v1/support/cases?after=c2"]);
        await axeScan(page, "list after show more");
      });
      await scenario({ url: "/account/support", api: entry => (entry.path.includes("after=") ? ok(errorAnswer("X"), 503) : ok(casesAnswer(FIXTURE_CASES, "c2"))), refusals: [503] }, async ({ page }) => {
        await page.waitForSelector("[data-sp-state='ready']");
        await page.getByRole("button", { name: "Show more cases" }).click();
        await page.waitForSelector(".sp-more [data-sp-problem='unavailable']");
        assert.equal(await page.getByRole("button", { name: "Show more cases" }).count(), 1, "the button is still there after a failed page");
        assert.equal(await page.locator("article").count(), 4, "nothing already shown disappeared");
      });
    });

    await run("Support screens: a case that is not the customer's, a bad id and a closed case show no reply box", async () => {
      await scenario({ url: `/account/support/${FIXTURE_IDS.unknown}`, api: () => ok(errorAnswer("SUPPORT_NOT_FOUND"), 404), refusals: [404] }, async ({ page }) => {
        await page.waitForSelector("[data-sp-problem='not_found']");
        assert.equal(await page.locator("textarea").count(), 0);
        assert.match(await page.locator("main").innerText(), /We could not find that case/);
        await axeScan(page, "case not found");
      });
      await scenario({ url: `/account/support/${RESOLVED.caseId}`, api: () => ok(caseAnswer(RESOLVED)) }, async ({ page }) => {
        await page.waitForSelector("[data-sp-state='closed-case']");
        assert.equal(await page.locator("textarea").count(), 0);
      });
    });

    await run("Support screens: sending a message takes the CSRF token first, posts one customer_message with one key, clears the box, announces it and reads the case again", async () => {
      let reads = 0;
      const api = entry => {
        if (entry.path === "/api/auth/csrf") return csrf;
        if (entry.method === "POST") return ok(caseAnswer(REVIEW), 201);
        if (entry.path === `/api/v1/support/cases/${REVIEW.caseId}`) { reads += 1; return ok(caseAnswer(REVIEW)); }
        return null;
      };
      await scenario({ url: `/account/support/${REVIEW.caseId}`, api }, async ({ page, log }) => {
        await page.waitForSelector("textarea");
        const send = page.getByRole("button", { name: "Send message" });
        assert.equal(await send.getAttribute("aria-disabled"), "true");
        await send.click({ force: true }); // aria-disabled: Playwright would wait forever for an "enabled" button, a customer can still press it
        assert.equal(log.filter(entry => entry.method === "POST").length, 0, "an empty message sends nothing");
        await page.getByLabel("Your message to the person reviewing this case").fill("The print has a mark on it.");
        assert.equal(await send.getAttribute("aria-disabled"), null);
        await send.click();
        await until(async () => /added to the case/.test(await page.locator("[data-sp-sent]").innerText()), "the sent notice");
        assert.equal(await page.locator("textarea").inputValue(), "");
        const posts = log.filter(entry => entry.method === "POST");
        assert.equal(posts.length, 1);
        assert.equal(posts[0].path, `/api/v1/support/cases/${REVIEW.caseId}/evidence`);
        assert.equal(posts[0].headers["x-vynvori-csrf"], "fixture-token");
        assert.match(posts[0].headers["idempotency-key"], /^[A-Za-z0-9._:-]{8,128}$/);
        assert.deepEqual(JSON.parse(posts[0].body), { kind: "customer_message", body: "The print has a mark on it." });
        assert.ok(log.findIndex(entry => entry.path === "/api/auth/csrf") < log.findIndex(entry => entry.method === "POST"), "the token comes first");
        assert.equal(reads, 2, "the case is read once on load and once after the send");
        assert.equal(await page.locator(".sp-sent").getAttribute("role"), "status");
        await axeScan(page, "case after a send");
      });
    });

    await run("Support screens: a failed send keeps the text and the same key for a retry; changed text gets a new key; a double click sends once", async () => {
      let posts = 0;
      const api = entry => {
        if (entry.path === "/api/auth/csrf") return csrf;
        if (entry.method === "POST") { posts += 1; return posts === 1 ? ok(errorAnswer("SOMETHING_ELSE"), 500) : posts === 2 ? { ...ok(caseAnswer(OPEN), 201), delayMs: 400 } : ok(errorAnswer("SUPPORT_LIMIT_EXCEEDED"), 413); }
        if (entry.path === `/api/v1/support/cases/${OPEN.caseId}`) return ok(caseAnswer(OPEN));
        return null;
      };
      await scenario({ url: `/account/support/${OPEN.caseId}`, api, refusals: [500, 413] }, async ({ page, log }) => {
        const area = page.locator("textarea"), send = page.getByRole("button", { name: "Send message" });
        await area.fill("first words");
        await send.click();
        await page.waitForSelector("[data-sp-problem='send_unconfirmed']");
        assert.match(await page.locator("[data-sp-problem='send_unconfirmed']").innerText(), /will not be added twice/);
        assert.equal(await area.inputValue(), "first words", "the text is kept");
        assert.equal(await area.getAttribute("aria-invalid"), "true");
        assert.equal(await page.getByRole("alert").count(), 1);
        await send.dblclick();
        await until(async () => /added to the case/.test(await page.locator("[data-sp-sent]").innerText()), "the retry went through");
        assert.equal(log.filter(entry => entry.method === "POST").length, 2, "a double click is one request");
        const keys = log.filter(entry => entry.method === "POST").map(entry => entry.headers["idempotency-key"]);
        assert.equal(keys[0], keys[1], "the retry of the same text carries the same key");
        await area.fill("second words");
        assert.equal(await page.locator(".sp-sent").innerText(), "", "editing clears the old notice");
        await send.click();
        await page.waitForSelector("[data-sp-problem='too_long']");
        const third = log.filter(entry => entry.method === "POST")[2].headers["idempotency-key"];
        assert.notEqual(third, keys[0], "new text, new key");
        await axeScan(page, "a failed send");
      });
    });

    await run("Support screens: with no CSRF token nothing is posted and the customer is asked to sign in; the keyboard alone reaches and presses Send", async () => {
      await scenario({ url: `/account/support/${OPEN.caseId}`, api: entry => (entry.path === "/api/auth/csrf" ? ok(errorAnswer("X"), 403) : entry.path.endsWith(OPEN.caseId) ? ok(caseAnswer(OPEN)) : null), refusals: [403] }, async ({ page, log }) => {
        await page.waitForSelector("textarea");
        await page.locator("textarea").focus();
        await page.keyboard.type("typed by keyboard");
        await page.keyboard.press("Tab");
        assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Send message");
        await page.keyboard.press("Enter");
        await page.waitForSelector("[data-sp-problem='sign_in']");
        assert.equal(log.filter(entry => entry.method === "POST").length, 0, "nothing was posted");
        assert.equal(await page.locator("textarea").inputValue(), "typed by keyboard");
      });
    });

    await run("Support screens: notices show their words, a notice that cannot be shown says so, and a case filter reads only that case", async () => {
      await scenario({ url: "/account/support/notices", api: entry => (entry.path === "/api/v1/support/notices" ? ok(noticesAnswer()) : null) }, async ({ page }) => {
        await page.waitForSelector("[data-sp-state='ready']");
        const text = await page.locator("main").innerText();
        assert.match(text, /Your case is being reviewed/); assert.match(text, /A notice that cannot be shown/);
        assert.equal(await page.locator("article").count(), 2);
      });
      await scenario({ url: `/account/support/notices?case=${REVIEW.caseId}`, api: entry => (entry.path === `/api/v1/support/notices?caseId=${REVIEW.caseId}` ? ok(noticesAnswer([FIXTURE_NOTICES[0]])) : null) }, async ({ page, log }) => {
        await page.waitForSelector("[data-sp-state='ready']");
        assert.equal(await page.locator("article").count(), 1);
        assert.deepEqual(log.map(entry => entry.path), [`/api/v1/support/notices?caseId=${REVIEW.caseId}`]);
        await page.getByRole("link", { name: "Show every notice" }).click();
        await page.waitForURL(`${ORIGIN}/account/support/notices`);
      });
      await scenario({ url: "/account/support/notices?case=not-a-case-id", api: entry => (entry.path === "/api/v1/support/notices" ? ok(noticesAnswer([])) : null) }, async ({ page, log }) => {
        await page.waitForSelector("[data-sp-state='empty']");
        assert.deepEqual(log.map(entry => entry.path), ["/api/v1/support/notices"], "an invalid case filter is dropped, never sent");
      });
    });

    // ------------------------------------------------------------------ staff (SA11) ------------------------------------------------------------------
    const [S_OPEN, S_RECON] = STAFF_CASES;
    const SB = "/api/v1/support/staff/cases";
    const staffApi = (extra = () => null) => entry => {
      const mine = extra(entry);
      if (mine) return mine;
      if (entry.path === SB) return ok(staffInboxAnswer());
      const detail = new RegExp(`^${SB}/([0-9a-f-]{36})(\\?evidence=true)?$`).exec(entry.path);
      const row = detail && STAFF_CASES.find(item => item.caseId === detail[1]);
      if (row) return ok(staffCaseAnswer(row, Boolean(detail[2])));
      if (entry.path.endsWith("/notices")) return ok(staffNoticesAnswer());
      if (entry.path.endsWith("/remedy")) return ok(staffRemedyAnswer());
      if (entry.path.endsWith("/reconciliation")) return ok(staffReconciliationAnswer());
      return null;
    };
    for (const [width, height] of SUPPORT_VIEWPORTS) {
      await run(`Support staff screens: the inbox and each kind of case fit ${width}x${height}, have no WCAG axe violation, and survive 200% text with every section loaded`, async () => {
        for (const [route, heading] of [["/staff/support", "Case inbox"], ...STAFF_CASES.map(row => [`/staff/support/${row.caseId}`, null])]) {
          await scenario({ viewport: [width, height], url: route, api: staffApi() }, async ({ page }) => {
            await page.waitForSelector("[data-sp-state='ready']");
            if (heading) assert.equal(await page.locator("h1").innerText(), heading, route);
            assert.equal(await page.locator("h1").count(), 1, route);
            for (const name of ["Load evidence", "Load notices", "Load remedy record", "Load reconciliation"]) {
              const button = page.getByRole("button", { name });
              if (await button.count()) { await button.click(); await page.waitForSelector(`[data-sp-section][data-sp-section-state='ready']`); }
            }
            await until(async () => (await page.locator("[data-sp-section-state='loading'],[data-sp-section-state='idle']").count()) === 0 || (await page.locator("[data-sp-section-state='idle']").count()) === 0, "sections settled");
            await axeScan(page, `${route} at ${width}`);
            await fits(page, `${route} at ${width}`);
            await doubleText(page);
            await fits(page, `${route} at ${width}, 200% text`);
            await axeScan(page, `${route} at ${width}, 200% text`);
          });
        }
      });
    }

    await run("Support staff screens: a caller without the grant sees the closed state, an empty inbox says so, the filter asks for that state, and 'Show more' appends and moves focus", async () => {
      await scenario({ url: "/staff/support", api: () => ok(staffErrorAnswer("SUPPORT_FORBIDDEN"), 403), refusals: [403] }, async ({ page }) => {
        await page.waitForSelector("[data-sp-problem='no_access']");
        assert.match(await page.locator("main").innerText(), /This area is not open to your account/);
        assert.equal(await page.locator("article").count(), 0);
        assert.ok(!(await page.locator("main").innerText()).includes("server detail"));
        await axeScan(page, "staff no access");
      });
      await scenario({ url: "/staff/support", api: () => ok(staffInboxAnswer([])) }, async ({ page }) => {
        await page.waitForSelector("[data-sp-state='empty']");
        assert.match(await page.locator("main").innerText(), /No cases/);
      });
      const more = { ...S_OPEN, caseId: "00000000-0000-4000-8000-0000000000e1" };
      await scenario({ url: "/staff/support", api: entry => (entry.path === SB ? ok(staffInboxAnswer(STAFF_CASES, "n2")) : entry.path === `${SB}?after=n2` ? ok(staffInboxAnswer([more])) : entry.path === `${SB}?state=reconciling` ? ok(staffInboxAnswer([S_RECON])) : null) }, async ({ page, log }) => {
        await page.waitForSelector("[data-sp-state='ready']");
        await page.getByRole("button", { name: "Show more cases" }).press("Enter");
        await until(async () => (await page.locator("article").count()) === 5, "five cases");
        await until(async () => page.evaluate(() => document.activeElement?.closest("article")?.getAttribute("data-sp-focus") === "true"), "focus on the first new case");
        await page.getByLabel("Show cases that are").selectOption("reconciling");
        await page.getByRole("button", { name: "Apply filter" }).click();
        await until(async () => (await page.locator("article").count()) === 1, "one filtered case");
        assert.deepEqual(log.map(entry => entry.path), [SB, `${SB}?after=n2`, `${SB}?state=reconciling`]);
        await axeScan(page, "staff inbox filtered");
      });
    });

    await run("Support staff screens: records load only when asked (each read is an audit read); evidence is text, never markup", async () => {
      await scenario({ url: `/staff/support/${S_RECON.caseId}`, api: staffApi() }, async ({ page, log }) => {
        await page.waitForSelector("[data-sp-state='ready']");
        assert.deepEqual(log.map(entry => entry.path), [`${SB}/${S_RECON.caseId}`], "only the case and its timeline load with the page");
        await page.getByRole("button", { name: "Load evidence" }).click();
        await page.waitForSelector("[data-sp-section='sp-evidence'][data-sp-section-state='ready']");
        assert.match(await page.locator("[data-sp-section='sp-evidence']").innerText(), /<b>not markup<\/b>/);
        assert.equal(await page.locator("[data-sp-section='sp-evidence'] b").count(), 0);
        await page.getByRole("button", { name: "Load remedy record" }).click();
        await page.waitForSelector("[data-sp-section='sp-remedy'][data-sp-section-state='ready']");
        await page.getByRole("button", { name: "Load reconciliation" }).click();
        await page.waitForSelector("[data-sp-section='sp-reconciliation'][data-sp-section-state='ready']");
        assert.match(await page.locator("main").innerText(), /reconciled_delivered/);
        assert.deepEqual(log.map(entry => entry.path), [`${SB}/${S_RECON.caseId}`, `${SB}/${S_RECON.caseId}?evidence=true`, `${SB}/${S_RECON.caseId}/remedy`, `${SB}/${S_RECON.caseId}/reconciliation`]);
      });
      await scenario({ url: `/staff/support/${S_OPEN.caseId}`, api: staffApi(entry => (entry.path.endsWith("evidence=true") ? ok(staffErrorAnswer("SUPPORT_FORBIDDEN"), 403) : null)), refusals: [403] }, async ({ page }) => {
        await page.waitForSelector("[data-sp-state='ready']");
        await page.getByRole("button", { name: "Load evidence" }).click();
        await page.waitForSelector("[data-sp-section='sp-evidence'] [data-sp-problem='no_access']");
        assert.match(await page.locator("[data-sp-section='sp-evidence']").innerText(), /This area is not open to your account/);
        assert.equal(await page.locator("[data-sp-state='ready'] h2:has-text('Summary')").count(), 1, "the rest of the case is still shown");
      });
    });

    await run("Support staff screens: a note, an assignment and a move are each sent once with the revision on screen and one key per unchanged input; a conflict reloads the case", async () => {
      let revision = 1, posts = 0;
      const api = staffApi(entry => {
        if (entry.path === "/api/auth/csrf") return csrf;
        if (entry.method === "POST") {
          posts += 1;
          if (entry.path.endsWith("/notes")) return posts === 1 ? ok(staffErrorAnswer("SUPPORT_UNAVAILABLE"), 503) : ok(staffCommandAnswer(S_OPEN, "open", revision), 201);
          if (entry.path.endsWith("/assign")) return ok(staffCommandAnswer(S_OPEN, "assigned", (revision += 1)), 201);
          if (entry.path.endsWith("/transition")) { const previous = revision; revision = 9; return previous === 2 ? ok(staffErrorAnswer("SUPPORT_CONFLICT", { currentRevision: 9 }), 409) : ok(staffErrorAnswer("SUPPORT_REFUSED", { reason: "ILLEGAL_TRANSITION" }), 409); }
        }
        if (entry.path === `${SB}/${S_OPEN.caseId}`) return ok({ ...staffCaseAnswer(S_OPEN), case: { ...staffCaseAnswer(S_OPEN).case, revision } });
        return null;
      });
      await scenario({ url: `/staff/support/${S_OPEN.caseId}`, api, refusals: [503, 409] }, async ({ page, log }) => {
        await page.waitForSelector("[data-sp-state='ready']");
        const note = page.locator("[data-sp-command='sp-note']");
        await note.getByRole("button", { name: "Add note" }).click({ force: true });
        assert.equal(log.filter(entry => entry.method === "POST").length, 0, "an empty note sends nothing");
        await note.getByLabel("Note").fill("checked the print");
        await note.getByRole("button", { name: "Add note" }).click();
        await note.locator("[data-sp-problem='send_unconfirmed']").waitFor();
        assert.match(await note.innerText(), /will not be applied twice|not be applied twice/);
        assert.equal(await note.getByLabel("Note").inputValue(), "checked the print");
        await note.getByRole("button", { name: "Add note" }).dblclick();
        await until(async () => /note was added/.test(await note.locator(".sp-sent").innerText()), "the note went through");
        const posts1 = log.filter(entry => entry.method === "POST" && entry.path.endsWith("/notes"));
        assert.equal(posts1.length, 2, "one failed attempt and one retry (a double click is one request)");
        assert.equal(posts1[0].headers["idempotency-key"], posts1[1].headers["idempotency-key"], "the retry of the same note carries the same key");
        assert.equal(posts1[1].headers["x-vynvori-csrf"], "fixture-token");
        assert.deepEqual(JSON.parse(posts1[1].body), { kind: "staff_note", body: "checked the print" });
        assert.equal(await note.getByLabel("Note").inputValue(), "", "the note box is cleared after success");

        const assign = page.locator("[data-sp-command='sp-assign']");
        await assign.getByLabel("Assignee profile id").fill("not an id");
        assert.equal(await assign.getByRole("button", { name: "Assign case" }).getAttribute("aria-disabled"), "true");
        await assign.getByLabel("Assignee profile id").fill(S_RECON.assigneeProfileId);
        await assign.getByRole("button", { name: "Assign case" }).click();
        await until(async () => /was assigned/.test(await assign.locator(".sp-sent").innerText()), "assigned");
        const assignPost = log.find(entry => entry.path.endsWith("/assign"));
        assert.deepEqual(JSON.parse(assignPost.body), { assigneeProfileId: S_RECON.assigneeProfileId, expectedRevision: 1 });
        await until(async () => /Revision\s*2/.test(await page.locator("#sp-summary-h").locator("xpath=..").innerText()), "the summary shows the new revision");

        const move = page.locator("[data-sp-command='sp-transition']");
        await move.getByLabel("New state").selectOption("under_review");
        await move.getByLabel("Reason code").fill("needs_more_detail");
        await move.getByRole("button", { name: "Move case" }).click();
        await move.locator("[data-sp-problem='conflict']").waitFor();
        const transitionPost = log.find(entry => entry.path.endsWith("/transition"));
        assert.deepEqual(JSON.parse(transitionPost.body), { toState: "under_review", reasonCode: "needs_more_detail", expectedRevision: 2 });
        await until(async () => /Revision\s*9/.test(await page.locator("#sp-summary-h").locator("xpath=..").innerText()), "a conflict reloads the case at its new revision");
        await move.getByRole("button", { name: "Move case" }).click();
        await move.locator("[data-sp-problem='refused']").waitFor();
        assert.match(await move.innerText(), /cannot move to that state/);
        assert.ok(!(await page.locator("main").innerText()).includes("server detail"));
        await axeScan(page, "staff commands");
      });
    });

    await run("Support staff screens: escalating a held case sends its reason and revision; a case that is not found shows no commands; the keyboard reaches a command", async () => {
      await scenario({ url: `/staff/support/${S_RECON.caseId}`, api: staffApi(entry => (entry.path === "/api/auth/csrf" ? csrf : entry.method === "POST" ? ok({ escalation: { caseId: S_RECON.caseId, escalationId: "00000000-0000-4000-8000-0000000000f1", replayed: false } }, 201) : null)) }, async ({ page, log }) => {
        await page.waitForSelector("[data-sp-state='ready']");
        const escalate = page.locator("[data-sp-command='sp-escalate']");
        await escalate.getByLabel("Reason code").focus();
        await page.keyboard.type("needs_human");
        await page.keyboard.press("Tab");
        assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Escalate case");
        await page.keyboard.press("Enter");
        await until(async () => /escalation was recorded/.test(await escalate.locator(".sp-sent").innerText()), "escalated");
        assert.deepEqual(JSON.parse(log.find(entry => entry.method === "POST").body), { reasonCode: "needs_human", expectedRevision: 4 });
      });
      await scenario({ url: `/staff/support/${FIXTURE_IDS.unknown}`, api: () => ok(staffErrorAnswer("SUPPORT_NOT_FOUND"), 404), refusals: [404] }, async ({ page }) => {
        await page.waitForSelector("[data-sp-problem='not_found']");
        assert.equal(await page.locator("textarea").count(), 0);
        assert.equal(await page.getByRole("button").count(), 0);
        await axeScan(page, "staff case not found");
      });
    });

    await run("Support staff screens: a retry of the same command after a lost answer keeps its key and its revision even if the case was reloaded meanwhile; loaded records are read again after a command", async () => {
      let revision = 1, transitions = 0;
      const api = staffApi(entry => {
        if (entry.path === "/api/auth/csrf") return csrf;
        if (entry.method === "POST" && entry.path.endsWith("/transition")) { transitions += 1; return transitions === 1 ? ok(staffErrorAnswer("SUPPORT_UNAVAILABLE"), 503) : ok(staffCommandAnswer(S_OPEN, "under_review", 3), 201); }
        if (entry.method === "POST" && entry.path.endsWith("/assign")) return ok(staffCommandAnswer(S_OPEN, "assigned", (revision = 2)), 201);
        if (entry.method === "POST" && entry.path.endsWith("/notes")) return ok(staffCommandAnswer(S_OPEN, "open", revision), 201);
        if (entry.path === `${SB}/${S_OPEN.caseId}`) return ok({ ...staffCaseAnswer(S_OPEN), case: { ...staffCaseAnswer(S_OPEN).case, revision } });
        return null;
      });
      await scenario({ url: `/staff/support/${S_OPEN.caseId}`, api, refusals: [503] }, async ({ page, log }) => {
        await page.waitForSelector("[data-sp-state='ready']");
        const move = page.locator("[data-sp-command='sp-transition']");
        await move.getByLabel("New state").selectOption("under_review");
        await move.getByLabel("Reason code").fill("needs_more_detail");
        await move.getByRole("button", { name: "Move case" }).click();
        await move.locator("[data-sp-problem='send_unconfirmed']").waitFor();
        const assign = page.locator("[data-sp-command='sp-assign']");
        await assign.getByLabel("Assignee profile id").fill(S_RECON.assigneeProfileId);
        await assign.getByRole("button", { name: "Assign case" }).click();
        await until(async () => /Revision\s*2/.test(await page.locator("#sp-summary-h").locator("xpath=..").innerText()), "the case was reloaded at revision 2");
        await move.getByRole("button", { name: "Move case" }).click();
        await until(async () => /case was moved/.test(await move.locator(".sp-sent").innerText()), "the retry went through");
        const posts = log.filter(entry => entry.path.endsWith("/transition"));
        assert.equal(posts.length, 2);
        assert.equal(posts[0].headers["idempotency-key"], posts[1].headers["idempotency-key"], "same command, same key");
        assert.equal(JSON.parse(posts[0].body).expectedRevision, 1);
        assert.equal(JSON.parse(posts[1].body).expectedRevision, 1, "the revision of the first send, not the one on screen now");
        await page.getByRole("button", { name: "Load evidence" }).click();
        await page.waitForSelector("[data-sp-section='sp-evidence'][data-sp-section-state='ready']");
        assert.equal(await page.evaluate(() => document.activeElement?.id), "sp-evidence-h", "focus moves to the heading when the load button goes away");
        const before = log.filter(entry => entry.path.endsWith("evidence=true")).length;
        const note = page.locator("[data-sp-command='sp-note']");
        await note.getByLabel("Note").fill("one more thing");
        await note.getByRole("button", { name: "Add note" }).click();
        await until(async () => log.filter(entry => entry.path.endsWith("evidence=true")).length === before + 1, "loaded evidence was read again after the note");
      });
    });
  } finally { built.remove(); }
}
