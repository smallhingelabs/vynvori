import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import Module from "node:module";
import { resolve, sep } from "node:path";
import { StudioScreenV1Schema, type StudioScreenV1 } from "@vynvori/contracts";
import { BRANDS } from "../src/brands";
import { createStudioMockRuntime, type StudioMockOperation, type StudioMockRuntime } from "../src/server/studio-mock-runtime";
import { draftContentHash } from "../src/studio/engine/plan";
import { actionContextFor, isProjectView, PROJECT_VIEWS, screenEntryFor, SCREEN_REGISTRY, type StudioActionContext } from "../src/studio/screens/registry";
import type { FieldReader, Plan, Step } from "../src/studio/screens/sim-controls";
import { STUDIO_MOCK_COOKIES, STUDIO_MOCK_CSRF_HEADER } from "../src/studio/server/session";

// M6a SM8: the wiring between the server-rendered screens and the SM3 routes. Part one checks the one client file as text (one fetch call, one
// allowlist entry, same-origin /api/v1/studio only). Part two checks the pure planner. Part three drives a whole journey through the real runtime:
// at every screen, each action the screen offers is turned into requests by `planFor` from the server-built `actionContextFor`, and the runtime
// answers them. Nothing here is a browser; the browser scenarios (scripts/browser-studio-scenarios.mjs) are NOT_RUN locally and count only from CI.
// sim-controls.tsx is a client module: it imports next/navigation, which cannot load under the react-server condition these tests run with (the
// runtime they also import needs that condition for `server-only`). The router is never called here, so it is stubbed at load time and the module's
// pure functions are used as they are.
type Controls = typeof import("../src/studio/screens/sim-controls");
const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const originalLoad = loader._load;
loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
  return request === "next/navigation" ? { useRouter: () => ({ refresh() {}, push() {} }) } : originalLoad.call(this, request, ...rest);
};
// biome-ignore lint/style/noCommonJs: the stub above must be in place before this module loads, which a hoisted import cannot do
const { briefFromFields, digestOf, endpoint, keyFor, planFor, softViewTarget, viewTargetFor } = require("../src/studio/screens/sim-controls") as Controls;
loader._load = originalLoad;

const WEB = resolve(import.meta.dirname, "..");
const CONTROLS = readFileSync(resolve(WEB, "src/studio/screens/sim-controls.tsx"), "utf8");
const code = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

// ---------- part one: the network surface of the one client file ----------

test("sim-controls.tsx: one fetch call, to endpoint() only, and no other transport, origin or storage", () => {
  const source = code(CONTROLS);
  assert.equal((source.match(/\bfetch\s*\(/g) ?? []).length, 1, "exactly one fetch call");
  assert.match(source, /fetch\(endpoint\(path\), /, "the call goes through endpoint()");
  for (const token of ["XMLHttpRequest", "WebSocket", "EventSource", "sendBeacon", "local" + "Storage", "sessionStorage", "innerHTML", "dangerously" + "SetInnerHTML", "ev" + "al(", "document.cookie"]) {
    assert.ok(!source.includes(token), `${token} is not used`);
  }
  assert.ok(!/https?:\/\/|\bwss?:\/\//.test(source), "no absolute URL");
  assert.ok(!/["'`]\/\/[a-z]/i.test(source), "no protocol-relative URL");
  for (const literal of source.match(/["'`]\/api\/[^"'`]*["'`]/g) ?? []) assert.ok(/^["'`]\/api\/v1\/studio["'`]$/.test(literal), `${literal} is the studio API root`);
  assert.ok(!/process\.env|server-only|@vynvori\/shared\/server/.test(source), "no server import in a client boundary");
  assert.ok(CONTROLS.startsWith('"use client"'));
  // Every path handed to the one call site is a literal under the studio API or a template that starts with /projects/ or /config.
  for (const match of source.matchAll(/call\("(?:GET|POST)", (`[^`]*`|"[^"]*"|[a-z]+)/g)) {
    const path = match[1]!;
    assert.ok(path === "path" || /^["'`]\/(config|projects|drafts)/.test(path), `call site path ${path}`);
  }
});

test("endpoint(): only a path under /api/v1/studio, no host, scheme, dot segment, query or fragment", () => {
  assert.equal(endpoint("/config"), "/api/v1/studio/config");
  assert.equal(endpoint("/projects/mp-1/advance"), "/api/v1/studio/projects/mp-1/advance");
  for (const bad of ["https://evil.test/x", "http://x", "//evil.test/x", "config", "", "/../x", "/projects/../x", "/a?b=1", "/a#b", "/a\\b", "/a//b", "/%2e%2e/x", "/%2E%2e/x", "/a%2fb", "/a%5cb"]) assert.throws(() => endpoint(bad), /Invalid studio path/, bad);
});

test("security smoke: sim-controls.tsx is the only studio file on the fetch allowlist, and no other studio file calls fetch", () => {
  const smoke = readFileSync(resolve(WEB, "../../scripts/security-smoke.mjs"), "utf8");
  assert.equal((smoke.match(/apps\/web\/src\/studio\//g) ?? []).length, 1, "one studio entry in the allowlist");
  assert.match(smoke, /"apps\/web\/src\/studio\/screens\/sim-controls\.tsx"/);
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => (entry.isDirectory() ? walk(resolve(dir, entry.name)) : /\.(ts|tsx)$/.test(entry.name) ? [resolve(dir, entry.name)] : []));
  const callers = [...walk(resolve(WEB, "src/studio")), ...walk(resolve(WEB, "src/app/studio")), ...walk(resolve(WEB, "src/app/api/v1/studio"))]
    .filter(file => /\bfetch\s*\(/.test(code(readFileSync(file, "utf8")))).map(file => file.slice(WEB.length + 1).split(sep).join("/"));
  assert.deepEqual(callers, ["src/studio/screens/sim-controls.tsx"]);
});

test("idempotency keys: no randomness, bound to the request, a refused attempt moves on", () => {
  const a = keyFor("p|1|approve", { a: 1 }), b = keyFor("p|1|approve", { a: 1 }), c = keyFor("p|1|approve", { a: 2 }), d = keyFor("p|2|approve", { a: 1 });
  assert.equal(a, b, "the same press sends the same key");
  assert.notEqual(a, c, "a different body is a different key");
  assert.notEqual(a, d, "a new revision is a new key");
  assert.match(a, /^sm8-[0-9a-f]{16}-0$/);
  assert.equal(digestOf("x"), digestOf("x"));
  assert.ok(a.length >= 8 && a.length <= 128);
});

// ---------- part two: the pure planner ----------

const CTX: StudioActionContext = Object.freeze({
  projectId: "mp-test", screenId: "ST-08", stage: "concept_quote", revision: 7, briefRevision: 1, claimed: false, approval: null,
  bundle: { approvedPlanVersionId: "plan-v1", directionIds: ["d1", "d2", "d3"] }, promoDirectionIds: [], quoteId: "mq-vynvori-abc", slot: null, sourceVersionId: null,
  useVersionId: null, reportVersionId: null, finalSourceVersionId: "ver-1", running: [], views: [],
});
const fields = (over: Partial<{ text: Record<string, string>; checked: string[]; chosen: Record<string, string> }> = {}): FieldReader => ({
  text: name => over.text?.[name] ?? "", checked: name => over.checked?.includes(name) ?? false, chosen: name => over.chosen?.[name] ?? null,
});
const posts = (plan: Plan): Extract<Step, { kind: "post" }>[] => (plan.ok ? plan.steps.filter((step): step is Extract<Step, { kind: "post" }> => step.kind === "post") : []);

test("planner: each action becomes the request the route names, with the revision only where the command carries one", () => {
  const consent = fields({ checked: ["consent"] });
  assert.deepEqual(posts(planFor("authorize_bundle", CTX, consent, null)).map(step => [step.path, step.body, step.revision]), [["/projects/mp-test/bundles/authorize", { quoteId: "mq-vynvori-abc", consentId: "consent-bundle-sample" }, true]]);
  assert.deepEqual(posts(planFor("inspect_quote", CTX, consent, null)).map(step => [step.path, step.body]), [["/projects/mp-test/bundles/quote", { approvedPlanVersionId: "plan-v1", directionIds: ["d1", "d2", "d3"] }]]);
  assert.deepEqual(posts(planFor("select_concept", CTX, consent, "ver-9")).map(step => step.path), ["/projects/mp-test/versions/ver-9/select"]);
  assert.deepEqual(posts(planFor("use_version", { ...CTX, useVersionId: "ver-f" }, consent, null)).map(step => step.path), ["/projects/mp-test/versions/ver-f/use"]);
  const support = posts(planFor("open_support", CTX, consent, null))[0]!;
  assert.equal(support.revision, false, "a case carries no expected revision");
  assert.deepEqual(support.body, { caseKind: "lost_capability", versionId: null, description: "Support requested from ST-08 in the simulation." });
  const report = posts(planFor("report_quality", { ...CTX, screenId: "ST-16", reportVersionId: "ver-f" }, fields({ text: { "quality-description": "  The hem is cut off  " } }), null))[0]!;
  assert.deepEqual(report.body, { caseKind: "quality_issue", versionId: "ver-f", description: "The hem is cut off" });
  assert.equal(viewTargetFor("view_partial", CTX), "/studio/projects/mp-test?view=concepts");
  assert.equal(viewTargetFor("authorize_bundle", CTX), null);
});

test("planner: a missing consent, choice or text is refused before any request, and names the field to focus", () => {
  for (const [action, expected] of [["authorize_bundle", "consent"], ["authorize_final", "consent"], ["authorize_promo", "promo-direction"]] as const) {
    const plan = planFor(action, { ...CTX, quoteId: "q" }, fields(), null);
    assert.equal(plan.ok, false, action); assert.equal(plan.ok ? "" : plan.focus, expected, action);
  }
  const refine = planFor("authorize_refinement", { ...CTX, screenId: "ST-12", slot: 1, sourceVersionId: "ver-1" }, fields({ text: { change: "   " } }), null);
  assert.equal(refine.ok, false); assert.equal(refine.ok ? "" : refine.focus, "change");
  assert.equal(planFor("authorize_bundle", { ...CTX, quoteId: null }, fields({ checked: ["consent"] }), null).ok, false, "no quote, no authorize");
});

test("planner: promo claim is a quote then an authorize on the engine's stored quote; sign-in comes first only before the Director", () => {
  const promo = planFor("authorize_promo", { ...CTX, screenId: "ST-06" }, fields({ chosen: { "promo-direction": "d2" } }), null);
  assert.ok(promo.ok);
  assert.deepEqual(promo.ok ? promo.steps.map(step => step.kind) : [], ["post", "promo-quote"]);
  const guest = planFor("resume", { ...CTX, screenId: "ST-03" }, fields(), null), claimed = planFor("resume", { ...CTX, screenId: "ST-03", claimed: true }, fields(), null);
  assert.deepEqual(guest.ok ? guest.steps.map(step => step.kind) : [], ["session", "post"]);
  assert.deepEqual(claimed.ok ? claimed.steps.map(step => step.kind) : [], ["post"]);
  assert.deepEqual(posts(guest)[0]!.body, { briefRevision: 1 });
  assert.deepEqual(planFor("resume", { ...CTX, screenId: "ST-04" }, fields(), null).ok ? "ok" : "no", "ok", "a running Director only refreshes");
});

test("planner: controls that have no route are refused in words, never faked", () => {
  for (const action of ["save_version", "request_quoted_revision", "no_such_action"]) {
    const plan = planFor(action, CTX, fields(), null);
    assert.equal(plan.ok, false, action); assert.match(plan.ok ? "" : plan.message, /not (part of|available in) the simulation/, action);
  }
});

const read = (values: Readonly<Record<string, string | readonly string[] | boolean>>) => ({
  value: (name: string) => (typeof values[name] === "string" ? (values[name] as string) : ""),
  many: (name: string) => (Array.isArray(values[name]) ? [...(values[name] as readonly string[])] : []),
  checked: (name: string) => values[name] === true,
});

test("briefFromFields: Guide Me and Create Freely give the two strict brief shapes; a missing required field is named", () => {
  const guided = briefFromFields("guided", read({ niche: " night markets ", aesthetic: ["Geometric"], palette: ["Black and ivory"], motif: "a folded arch", exactText: "SAMPLE\n\n  TWO ", restrictions: "no faces", rightsAcknowledged: true }));
  assert.deepEqual(guided.ok ? guided.brief : null, { entryMode: "guided", niche: "night markets", aesthetic: "Geometric", palette: ["Black and ivory"], motif: "a folded arch", exactText: ["SAMPLE", "TWO"], referenceMood: null, restrictions: ["no faces"], rightsAcknowledged: true });
  const free = briefFromFields("free", read({ prompt: "Quiet geometry", referenceNote: "ink on bone", rightsAcknowledged: false }));
  assert.deepEqual(free.ok ? free.brief : null, { entryMode: "free", prompt: "Quiet geometry", exactText: [], referenceNote: "ink on bone", restrictions: [], rightsAcknowledged: false });
  for (const [mode, values, focus] of [["guided", { aesthetic: ["A"], motif: "m" }, "niche"], ["guided", { niche: "n", motif: "m" }, "aesthetic"], ["guided", { niche: "n", aesthetic: ["A"] }, "motif"], ["free", {}, "prompt"]] as const) {
    const result = briefFromFields(mode, read(values)); assert.equal(result.ok, false); assert.equal(result.ok ? "" : result.focus, focus);
  }
});

test("registry: the id lookup never reaches an inherited property, and the view list is the status route's", () => {
  assert.equal(screenEntryFor("ST-05")?.group, "planning");
  for (const id of ["__proto__", "constructor", "toString", "ST-99", ""]) assert.equal(screenEntryFor(id), undefined, id);
  assert.equal(Object.keys(SCREEN_REGISTRY).length, 18);
  assert.ok(PROJECT_VIEWS.every(isProjectView) && !isProjectView("bundle") && !isProjectView(undefined));
  const runtime = readFileSync(resolve(WEB, "src/server/studio-mock-runtime.ts"), "utf8");
  const listed = /const STATUS_VIEWS = \[([^\]]*)\]/.exec(runtime)![1]!.match(/"([a-z_0-9]+)"/g)!.map(item => item.slice(1, -1));
  assert.deepEqual([...PROJECT_VIEWS], listed);
});

// ---------- part three: a whole journey through the real runtime ----------

const ORIGIN = "https://studio.mock.test";
// biome-ignore lint/suspicious/noExplicitAny: reply bodies are walked by path in assertions; every screen is still parsed with the strict public schema
type Json = Record<string, any>;
type Reply = { status: number; json: Json };
class Browser {
  readonly jar = new Map<string, string>();
  constructor(readonly runtime: StudioMockRuntime) {}
  async send(operation: StudioMockOperation, method: "GET" | "POST", path: string, params: Record<string, string>, body?: unknown, key?: string): Promise<Reply> {
    const headers = new Headers({ origin: ORIGIN, "sec-fetch-site": "same-origin" });
    if (this.jar.size) headers.set("cookie", [...this.jar].map(([name, value]) => `${name}=${value}`).join("; "));
    const csrf = this.jar.get(STUDIO_MOCK_COOKIES.csrf);
    if (method === "POST" && csrf) headers.set(STUDIO_MOCK_CSRF_HEADER, csrf);
    if (method === "POST") headers.set("content-type", "application/json");
    if (key) headers.set("idempotency-key", key);
    const response = await this.runtime.handle(operation, new Request(`${ORIGIN}${path}`, { method, headers, ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}) }), params);
    for (const line of response.headers.getSetCookie()) {
      const [pair = "", ...attributes] = line.split(";"), name = pair.slice(0, pair.indexOf("=")), value = pair.slice(pair.indexOf("=") + 1);
      if (attributes.some(attribute => /^max-age=0$/i.test(attribute.trim()))) this.jar.delete(name); else this.jar.set(name, value);
    }
    const text = await response.text();
    return { status: response.status, json: text ? JSON.parse(text) : {} };
  }
}

/** The runtime operation a plan path belongs to. The page never builds this; the test needs it only because it calls the runtime without HTTP. */
function route(path: string): { operation: StudioMockOperation; params: Record<string, string> } {
  const parts = path.split("/").filter(Boolean), id = parts[1]!, tail = parts.slice(2).join("/");
  const fixed: Record<string, StudioMockOperation> = { "director-plans": "directorPlans", "plan-approval": "planApproval", "bundles/quote": "bundleQuote", "bundles/authorize": "bundleAuthorize", "promo/quote": "promoQuote",
    "promo/authorize": "promoAuthorize", "finals/quote": "finalQuote", "finals/authorize": "finalAuthorize", cases: "openCase", advance: "advance" };
  if (fixed[tail]) return { operation: fixed[tail]!, params: { id } };
  const version = /^versions\/([^/]+)\/(select|use)$/.exec(tail), slot = /^refinements\/([12])\/(authorize|skip|restore)$/.exec(tail);
  if (version) return { operation: version[2] === "select" ? "versionSelect" : "versionUse", params: { id, version: version[1]! } };
  if (slot) return { operation: slot[2] === "authorize" ? "refinementAuthorize" : slot[2] === "skip" ? "refinementSkip" : "refinementRestore", params: { id, slot: slot[1]! } };
  throw new Error(`No route for ${path}`);
}

class Journey {
  readonly browser: Browser;
  projectId = "";
  seen = new Set<string>();
  constructor(readonly runtime: StudioMockRuntime) { this.browser = new Browser(runtime); }
  async boot(scenarioId: string | null): Promise<void> {
    await this.browser.send("config", "GET", "/api/v1/studio/config", {});
    if (scenarioId !== null) assert.equal((await this.browser.send("session", "POST", "/api/v1/studio/config/session", {}, { action: "start", scenarioId })).status, 200);
  }
  async draft(brief: Record<string, unknown>): Promise<void> {
    const body = { expectedRevision: 0, brief }, reply = await this.browser.send("createDraft", "POST", "/api/v1/studio/drafts", {}, body, keyFor("draft", body));
    assert.equal(reply.status, 201, JSON.stringify(reply.json));
    this.projectId = reply.json.projectId;
  }
  /** What the project page would show now: the screen and its action context, read through the status route like the page does. */
  async page(view?: string): Promise<{ screen: StudioScreenV1; ctx: StudioActionContext }> {
    const reply = await this.browser.send("status", "GET", `/api/v1/studio/projects/${this.projectId}/status${view ? `?view=${view}` : ""}`, { id: this.projectId });
    assert.equal(reply.status, 200, JSON.stringify(reply.json));
    const screen = StudioScreenV1Schema.parse(reply.json.screen), ctx = actionContextFor(screen, reply.json.revision);
    assert.ok(ctx, "a project screen has an action context");
    this.seen.add(screen.screenId);
    return { screen, ctx };
  }
  /** Press one control the way the client does: plan it, then send each step with the current revision. Returns the last reply. */
  async press(action: string, over: { fields?: FieldReader; subject?: string | null; view?: string } = {}): Promise<Reply | null> {
    const { ctx } = await this.page(over.view);
    const plan = planFor(action, ctx, over.fields ?? fields({ checked: ["consent"] }), over.subject ?? null);
    if (!plan.ok) return null;
    let revision = ctx.revision, last: Reply | null = null;
    for (const step of plan.steps) {
      if (step.kind === "refresh") continue;
      if (step.kind === "session") { last = await this.browser.send("session", "POST", "/api/v1/studio/config/session", {}, { action: step.action }); assert.equal(last.status, 200); continue; }
      let path: string, body: Record<string, unknown>, slot: string;
      if (step.kind === "promo-quote") {
        const offers = await this.browser.send("offers", "GET", `/api/v1/studio/projects/${this.projectId}/offers`, { id: this.projectId });
        assert.equal(offers.status, 200);
        path = `/projects/${this.projectId}/promo/authorize`; body = { expectedRevision: revision, quoteId: offers.json.promoQuote.quoteId, consentId: step.consent }; slot = "promo-authorize";
      } else { path = step.path; body = step.revision ? { expectedRevision: revision, ...step.body } : { ...step.body }; slot = step.subject; }
      const { operation, params } = route(path);
      last = await this.browser.send(operation, "POST", `/api/v1/studio${path}`, params, body, keyFor(`${this.projectId}|${revision}|${slot}`, body));
      if (last.status >= 400) return last;
      revision = last.json.revision;
    }
    return last;
  }
  /** The Advance simulation control: one step for every running operation. */
  async advance(): Promise<number> {
    const { ctx } = await this.page();
    for (const operation of ctx.running) {
      const body = { operationId: operation.operationId }, reply = await this.browser.send("advance", "POST", `/api/v1/studio/projects/${this.projectId}/advance`, { id: this.projectId }, body, keyFor(`${this.projectId}|${ctx.revision}|advance:${operation.operationId}`, body));
      assert.equal(reply.status, 200, JSON.stringify(reply.json));
    }
    return ctx.running.length;
  }
}
const open = () => new Journey(createStudioMockRuntime({ M6A_STUDIO_MOCK: "true" }, BRANDS.vynvori!));
const BRIEF = { entryMode: "guided", niche: "night markets", aesthetic: "Geometric", palette: ["Black and ivory"], motif: "a folded arch", exactText: ["SAMPLE"], referenceMood: null, restrictions: [], rightsAcknowledged: true };

test("journey: every control from the brief to a used final is planned from the page's own context and accepted by the runtime", async () => {
  const journey = open();
  await journey.boot("final-delivered-saved");
  await journey.draft(BRIEF);
  assert.equal((await journey.page()).screen.screenId, "ST-03");
  assert.equal((await journey.press("resume"))?.status, 200);        // sign in (simulation), then the Director
  assert.equal((await journey.page()).screen.screenId, "ST-04");
  assert.equal(await journey.advance(), 1, "the planning job is the one running operation");
  const review = await journey.page();
  assert.equal(review.screen.screenId, "ST-05");
  const draft = (review.screen as unknown as { plan: { directions: Parameters<typeof draftContentHash>[0]["directions"] } }).plan, approval = review.ctx.approval!;
  assert.equal(approval.contentHash, draftContentHash({ draftPlanId: approval.draftPlanId, planRevision: approval.planRevision, briefRevision: approval.briefRevision, directions: draft.directions }), "the hash is the server's");
  assert.equal((await journey.press("approve_plan"))?.status, 200);
  assert.equal((await journey.page()).screen.screenId, "ST-06");
  assert.equal((await journey.press("inspect_quote"))?.status, 200);
  const quote = await journey.page();
  assert.equal(quote.screen.screenId, "ST-08"); assert.ok(quote.ctx.quoteId);
  assert.equal(await journey.press("authorize_bundle", { fields: fields() }), null, "no consent box, no request");
  assert.equal((await journey.page()).screen.screenId, "ST-08", "the screen did not move");
  const authorized = await journey.press("authorize_bundle");
  assert.equal(authorized?.status, 200, JSON.stringify(authorized?.json));
  const running = await journey.page();
  assert.equal(running.screen.screenId, "ST-09"); assert.equal(running.ctx.running.length, 3, "three concepts are running");
  for (let step = 0; step < 3; step += 1) await journey.advance();
  const concepts = await journey.page();
  assert.equal(concepts.screen.screenId, "ST-11");
  const versions = (concepts.screen as unknown as { conceptCards: { versionId: string }[] }).conceptCards.map(card => card.versionId);
  assert.equal((await journey.press("select_concept", { subject: versions[0]! }))?.status, 200);
  const slotOne = await journey.press("authorize_refinement", { view: "refinement_1", fields: fields({ text: { change: "Make the arch bolder", keep: "the palette\nthe text" } }) });
  assert.equal(slotOne?.status, 200, JSON.stringify(slotOne?.json));
  for (let step = 0; step < 3; step += 1) await journey.advance();
  assert.equal((await journey.press("skip_refinement", { view: "refinement_2" }))?.status, 200);
  assert.equal((await journey.press("restore_refinement", { view: "refinement_2" }))?.status, 200);
  const asked = await journey.press("inspect_final_quote", { view: "concepts" });
  assert.equal(asked?.status, 200, JSON.stringify(asked?.json));
  assert.equal((await journey.page()).screen.screenId, "ST-14");
  assert.equal(await journey.press("authorize_final", { fields: fields() }), null, "no consent box, no request");
  assert.equal((await journey.page()).screen.screenId, "ST-14", "the screen did not move");
  assert.equal((await journey.press("authorize_final"))?.status, 200);
  assert.equal((await journey.page()).screen.screenId, "ST-16");
  for (let step = 0; step < 3; step += 1) await journey.advance();
  const delivered = await journey.page();
  assert.equal(delivered.screen.screenId, "ST-16"); assert.ok(delivered.ctx.useVersionId && delivered.ctx.reportVersionId);
  assert.equal((await journey.press("use_version"))?.status, 200);
  assert.equal((await journey.press("report_quality", { fields: fields({ text: { "quality-description": "Hem text is cut off" } }) }))?.status, 200);
  assert.ok((await journey.page()).screen.supportCases.length >= 1, "the report is a support case");
  const history = await journey.page("history");
  assert.equal(history.screen.screenId, "ST-17"); assert.ok(history.ctx.useVersionId);
  assert.equal((await journey.press("use_version", { view: "history" }))?.status, 200);
  for (const id of ["ST-03", "ST-04", "ST-05", "ST-06", "ST-08", "ST-09", "ST-11", "ST-14", "ST-16", "ST-17"]) assert.ok(journey.seen.has(id), `${id} was shown`);
});

test("journey: the free preview is a quote then an authorize, and the bundle quote still follows", async () => {
  const journey = open();
  await journey.boot("promo-then-bundle");
  await journey.draft({ ...BRIEF, motif: "a promo arch" });
  await journey.press("resume"); await journey.advance();
  await journey.press("approve_plan");
  const offers = await journey.page();
  assert.equal(offers.screen.screenId, "ST-06"); assert.equal(offers.ctx.promoDirectionIds.length, 3);
  const claimed = await journey.press("authorize_promo", { fields: fields({ chosen: { "promo-direction": offers.ctx.promoDirectionIds[1]! } }) });
  assert.equal(claimed?.status, 200, JSON.stringify(claimed?.json));
  const after = await journey.page();
  assert.equal(after.screen.screenId, "ST-07"); assert.equal(after.ctx.running.length, 1, "the preview is one running operation");
  for (let step = 0; step < 3; step += 1) await journey.advance();
  assert.equal((await journey.page()).ctx.running.length, 0);
  assert.equal((await journey.press("inspect_quote"))?.status, 200);
  assert.equal((await journey.page()).screen.screenId, "ST-08");
});

test("journey: insufficient credits refuse the authorize with a 402, hold nothing and leave the page where it was", async () => {
  const journey = open();
  await journey.boot("insufficient-credits");
  await journey.draft({ ...BRIEF, motif: "a poor arch" });
  await journey.press("resume"); await journey.advance(); await journey.press("approve_plan"); await journey.press("inspect_quote");
  const before = await journey.page();
  const refused = await journey.press("authorize_bundle");
  assert.equal(refused?.status, 402, JSON.stringify(refused?.json));
  assert.equal(refused?.json.error.code, "INSUFFICIENT_CREDITS");
  const afterPage = await journey.page();
  assert.equal(afterPage.screen.screenId, "ST-08"); assert.equal(afterPage.ctx.revision, before.ctx.revision, "nothing was held");
});

test("the project pages: gated and noindex like every mock page, read through the status route, and the history page refuses a project with no history", () => {
  for (const file of ["src/app/studio/projects/[projectId]/page.tsx", "src/app/studio/projects/[projectId]/history/page.tsx"]) {
    const source = readFileSync(resolve(WEB, file), "utf8");
    assert.match(source, /studioMockSettings\(process\.env, activeBrand\(\)\)\.open\) notFound\(\)/, file);
    assert.match(source, /export const dynamic = "force-dynamic"/, file);
    assert.match(source, /privatePageMetadata\(/, file);
    assert.match(source, /handle\("status", /, `${file}: the screen is read through the runtime's status route`);
    assert.ok(!/\.execute\(|handle\("(?!status")/.test(source), `${file}: a page reads and never writes`);
    assert.ok(!/fetch\s*\(/.test(source), file);
  }
  assert.match(readFileSync(resolve(WEB, "src/app/studio/projects/[projectId]/history/page.tsx"), "utf8"), /screen\.screenId !== "ST-17"[\s\S]*notFound\(\)/);
});

// ---------- view tabs: soft navigation that keeps the link a real link ----------

const PLAIN_CLICK = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false };
const TABS = ["/studio/projects/mp-test", "/studio/projects/mp-test?view=concepts", "/studio/projects/mp-test?view=refinement_1", "/studio/projects/mp-test?view=final", "/studio/projects/mp-test/history"];
const TAB_CTX = { ...CTX, views: TABS.map((href, index) => ({ label: `Tab ${index}`, href })) } as typeof CTX;

test("view tabs: a plain click on one of this project's own tabs soft-navigates to exactly that address", () => {
  for (const href of TABS) assert.equal(softViewTarget(href, false, PLAIN_CLICK, TAB_CTX), href, href);
});

test("view tabs: a modified or non-primary click, an opening-elsewhere link and a handled click are left to the browser", () => {
  for (const change of [{ button: 1 }, { button: 2 }, { metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { defaultPrevented: true }]) {
    assert.equal(softViewTarget(TABS[1]!, false, { ...PLAIN_CLICK, ...change }, TAB_CTX), null, JSON.stringify(change));
  }
  assert.equal(softViewTarget(TABS[1]!, true, PLAIN_CLICK, TAB_CTX), null, "target=_blank");
  assert.equal(softViewTarget(null, false, PLAIN_CLICK, TAB_CTX), null, "no href");
});

test("view tabs: an address that is not one of the page's own views never goes through the router", () => {
  for (const href of ["/studio/projects/other", "/studio/projects/mp-test?view=unknown", "/studio/projects/mp-test/../x", "//evil.example/studio/projects/mp-test", "https://evil.example/studio/projects/mp-test", "/api/v1/studio/config", "/studio/projects/mp-test?view=concepts&x=1", "javascript:void(0)"]) {
    assert.equal(softViewTarget(href, false, PLAIN_CLICK, TAB_CTX), null, href);
  }
  // A listed address is still refused if it is not under this project (a context cannot be used to reach another path).
  assert.equal(softViewTarget("/studio/guide", false, PLAIN_CLICK, { ...TAB_CTX, views: [{ label: "x", href: "/studio/guide" }] } as typeof CTX), null);
});

test("view tabs: the nav links keep their href, are marked for the one delegated listener, and the listener goes through the router with the heading focus flag", () => {
  const source = code(CONTROLS);
  assert.match(source, /<a className="text-link" href=\{view\.href\} data-st-view="true">/);
  assert.match(source, /a\[data-st-view\]/);
  assert.match(source, /softViewTarget\(target\.getAttribute\("href"\)/);
  assert.match(source, /pending\.current = true; startRefresh\(\(\) => router\.push\(soft\)\)/);
  assert.equal((source.match(/router\.push\(/g) ?? []).length, 4, "the only router pushes: the moved-on final, the view target, the saved brief and the view tab");
});
