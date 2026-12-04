import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { findLeakedInternalFields, QuoteViewV3Schema, StudioScreenV1Schema } from "@vynvori/contracts";
import { BRANDS } from "../src/brands";
import { createStudioMockRuntime, type StudioMockOperation, type StudioMockRuntime } from "../src/server/studio-mock-runtime";
import { createMemoryStudioStore } from "../src/studio/engine/memory-store";
import { draftContentHash } from "../src/studio/engine/plan";
import type { StudioStorePort } from "../src/studio/engine/store";
import { MAX_JSON_BYTES } from "../src/studio/server/guard";
import { STUDIO_MOCK_COOKIES, STUDIO_MOCK_CSRF_HEADER } from "../src/studio/server/session";
import type { BriefInput } from "../src/studio/types";

// M6a SM3a: the pre-purchase routes over HTTP (ADR-0026 D2, D3, D6; plan section 7 SM3a). Every request goes through the real runtime
// handler with a real Request, so the guard, the session, the uniform 404 and the engine run exactly as a route file runs them. One process,
// no network, no database, no clock.
const ORIGIN = "https://studio.mock.test";
const OPEN = Object.freeze({ M6A_STUDIO_MOCK: "true" });
const BRIEF_MARKER = "Zephyrquill";
let counter = 0;
const key = () => `http-key-${String(++counter).padStart(6, "0")}`;
const guided = (over: Partial<Extract<BriefInput, { entryMode: "guided" }>> = {}): BriefInput => ({
  entryMode: "guided", niche: "night markets", aesthetic: "quiet geometry", palette: ["ink", "bone"], motif: `a folded arch ${BRIEF_MARKER}`, exactText: ["SAMPLE"],
  referenceMood: null, restrictions: [], rightsAcknowledged: true, ...over,
});

// biome-ignore lint/suspicious/noExplicitAny: reply bodies are walked by path in assertions; every screen is still parsed with the strict public schema
type Json = Record<string, any>;
type Reply = Readonly<{ status: number; text: string; json: Json; headers: Headers; setCookies: string[] }>;
type SendOptions = Readonly<{ body?: unknown; rawBody?: BodyInit; key?: string; headers?: Readonly<Record<string, string | null>>; params?: Readonly<Record<string, string>>; duplex?: boolean }>;

/** Every reply any test saw, with the keys and capabilities that browser held, for the global checks at the end. */
const replies: { reply: Reply; keys: string[]; capability: string | null }[] = [];

/** A minimal browser: a cookie jar, same-origin headers and the CSRF header on mutations. Tests override any header to attack the guard. */
class Browser {
  readonly jar = new Map<string, string>();
  readonly keys: string[] = [];
  constructor(readonly runtime: StudioMockRuntime) {}
  cookieHeader(): string { return [...this.jar].map(([name, value]) => `${name}=${value}`).join("; "); }
  async send(operation: StudioMockOperation, method: string, path: string, options: SendOptions = {}): Promise<Reply> {
    const headers = new Headers({ origin: ORIGIN, "sec-fetch-site": "same-origin" });
    if (this.jar.size) headers.set("cookie", this.cookieHeader());
    const csrf = this.jar.get(STUDIO_MOCK_COOKIES.csrf);
    if (method !== "GET" && csrf) headers.set(STUDIO_MOCK_CSRF_HEADER, csrf);
    if (options.body !== undefined || options.rawBody !== undefined) headers.set("content-type", "application/json");
    if (options.key) { headers.set("idempotency-key", options.key); this.keys.push(options.key); }
    for (const [name, value] of Object.entries(options.headers ?? {})) { if (value === null) headers.delete(name); else headers.set(name, value); }
    const init: RequestInit & { duplex?: "half" } = { method, headers };
    if (method !== "GET") init.body = options.rawBody ?? (options.body === undefined ? null : JSON.stringify(options.body));
    if (options.duplex) init.duplex = "half";
    const capabilityBefore = this.jar.get(STUDIO_MOCK_COOKIES.session) ?? null;
    const response = await this.runtime.handle(operation, new Request(`${ORIGIN}${path}`, init), options.params ?? {});
    const setCookies = response.headers.getSetCookie();
    for (const line of setCookies) {
      const [pair = "", ...attributes] = line.split(";"), name = pair.slice(0, pair.indexOf("=")), value = pair.slice(pair.indexOf("=") + 1);
      if (attributes.some(attribute => /^max-age=0$/i.test(attribute.trim()))) this.jar.delete(name); else this.jar.set(name, value);
    }
    const text = await response.text(), reply = { status: response.status, text, json: text ? JSON.parse(text) : {}, headers: response.headers, setCookies };
    replies.push({ reply, keys: [...this.keys], capability: capabilityBefore });
    return reply;
  }
}

/** A store that counts every call, so a test can prove a rejected request never reached the engine. */
function countingStore(): StudioStorePort & { calls: () => number; commits: () => number } {
  const inner = createMemoryStudioStore();
  let calls = 0, commits = 0;
  return {
    getProject: (...args) => { calls += 1; return inner.getProject(...args); },
    getIdempotency: (...args) => { calls += 1; return inner.getIdempotency(...args); },
    listClaims: (...args) => { calls += 1; return inner.listClaims(...args); },
    commit: (...args) => { calls += 1; commits += 1; return inner.commit(...args); },
    calls: () => calls, commits: () => commits,
  };
}

const runtimeFor = (store?: StudioStorePort, brand = BRANDS.vynvori!) => createStudioMockRuntime(OPEN, brand, store ? { store } : {});
const project = (id: string, tail: string) => `/api/v1/studio/projects/${id}/${tail}`;
const screenOf = (reply: Reply) => StudioScreenV1Schema.parse(reply.json.screen);
const signIn = async (browser: Browser) => assert.equal((await browser.send("session", "POST", "/api/v1/studio/config/session", { body: { action: "sign_in" } })).status, 200);

async function boot(browser: Browser, scenarioId: string | null = null, signedIn = true): Promise<void> {
  assert.equal((await browser.send("config", "GET", "/api/v1/studio/config")).status, 200);
  if (scenarioId !== null) assert.equal((await browser.send("session", "POST", "/api/v1/studio/config/session", { body: { action: "start", scenarioId } })).status, 200);
  if (signedIn) await signIn(browser);
}
async function draft(browser: Browser, brief: BriefInput = guided()): Promise<Reply> {
  const reply = await browser.send("createDraft", "POST", "/api/v1/studio/drafts", { key: key(), body: { expectedRevision: 0, brief } });
  assert.equal(reply.status, 201, reply.text);
  return reply;
}
const status = (browser: Browser, id: string, query = "") => browser.send("status", "GET", `${project(id, "status")}${query}`, { params: { id } });
const offers = (browser: Browser, id: string) => browser.send("offers", "GET", project(id, "offers"), { params: { id } });

/** Advance the Director job on the server side: the HTTP `advance` route is SM3b's, so the test drives the same engine the runtime uses. */
async function advanceDirector(browser: Browser, id: string, jobId: string, scenarioId: string | null): Promise<void> {
  const actor = browser.runtime.actorOf(new Request(ORIGIN, { headers: { cookie: browser.cookieHeader() } }));
  assert.ok(actor, "the browser has a mock session");
  const result = await browser.runtime.engineFor(scenarioId).execute(actor, { projectId: id }, { kind: "advance", idempotencyKey: key(), operationId: jobId });
  assert.ok(result.ok && result.screen.screenId === "ST-05");
}

/** Brief -> Director -> plan approval over HTTP. Returns what the offer routes need. */
async function approvedFlow(browser: Browser, scenarioId: string | null = null) {
  const created = await draft(browser), id = created.json.projectId as string;
  const started = await browser.send("directorPlans", "POST", project(id, "director-plans"), { key: key(), params: { id }, body: { expectedRevision: created.json.revision, briefRevision: 1 } });
  assert.equal(started.status, 200, started.text);
  assert.equal(screenOf(started).screenId, "ST-04");
  await advanceDirector(browser, id, started.json.screen.plannerJobId, scenarioId);
  const review = await status(browser, id);
  assert.equal(screenOf(review).screenId, "ST-05");
  const plan = review.json.screen.plan, briefRevision = 1;
  const approval = {
    draftPlanId: plan.draftPlanId, planRevision: plan.planRevision, briefRevision, directionIds: plan.directions.map((direction: Json) => direction.directionId),
    contentHash: draftContentHash({ draftPlanId: plan.draftPlanId, planRevision: plan.planRevision, briefRevision, directions: plan.directions }),
  };
  const approved = await browser.send("planApproval", "POST", project(id, "plan-approval"), { key: key(), params: { id }, body: { expectedRevision: review.json.revision, approval } });
  assert.equal(approved.status, 200, approved.text);
  assert.equal(screenOf(approved).screenId, "ST-06");
  const replay = await browser.send("planApproval", "POST", project(id, "plan-approval"), { key: browser.keys.at(-1)!, params: { id }, body: { expectedRevision: review.json.revision, approval } });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.replayed, true, "approval replays");
  const planState = approved.json.screen.status.plan;
  return { id, revision: approved.json.revision as number, planVersionId: planState.planVersionId as string, directionIds: approval.directionIds as string[] };
}

// ---------- the journey ----------

test("routes: a guest saves a brief and keeps it after Sign in (simulation); a read-only view changes nothing", async () => {
  const runtime = runtimeFor(), browser = new Browser(runtime);
  await boot(browser, null, false);
  const created = await draft(browser);
  assert.equal(screenOf(created).screenId, "ST-03");
  assert.equal(created.json.screen.guestClaimStatus, "guest");
  assert.ok(browser.jar.has(STUDIO_MOCK_COOKIES.session), "the first draft starts a guest session");
  const id = created.json.projectId as string, guestCapability = browser.jar.get(STUDIO_MOCK_COOKIES.session);
  await signIn(browser);
  assert.notEqual(browser.jar.get(STUDIO_MOCK_COOKIES.session), guestCapability, "sign-in rotates the capability");
  const claimed = await status(browser, id);
  assert.equal(claimed.status, 200);
  assert.equal(claimed.json.screen.guestClaimStatus, "claimed", "the same owner, now signed in");
  const view = await status(browser, id, "?view=brief_review");
  assert.equal(view.json.revision, claimed.json.revision);
  assert.equal((await status(browser, id, "?view=offer_choice")).status, 400, "only the read-only views are accepted");
  assert.equal((await status(browser, id, "?view=brief_review&view=brief_review")).status, 400);
});

test("routes: plan approval leads to the offers, the promo quote and one promo claim; replays return the stored screen", async () => {
  const runtime = runtimeFor(), browser = new Browser(runtime);
  await boot(browser, "promo-two-devices");
  const flow = await approvedFlow(browser, "promo-two-devices");
  const before = await offers(browser, flow.id);
  assert.equal(before.status, 200);
  assert.equal(screenOf(before).screenId, "ST-06");
  assert.equal(before.json.promoQuote, null, "no promo quote before one is asked for");

  const quoteKey = key(), quoteBody = { expectedRevision: flow.revision, directionId: flow.directionIds[1] };
  const quoted = await browser.send("promoQuote", "POST", project(flow.id, "promo/quote"), { key: quoteKey, params: { id: flow.id }, body: quoteBody });
  assert.equal(quoted.status, 200, quoted.text);
  const replay = await browser.send("promoQuote", "POST", project(flow.id, "promo/quote"), { key: quoteKey, params: { id: flow.id }, body: quoteBody });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.replayed, true);
  assert.equal(JSON.stringify(replay.json.screen), JSON.stringify(quoted.json.screen), "the replay is the stored screen");
  const conflict = await browser.send("promoQuote", "POST", project(flow.id, "promo/quote"), { key: quoteKey, params: { id: flow.id }, body: { ...quoteBody, directionId: flow.directionIds[2] } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error.code, "IDEMPOTENCY_CONFLICT");
  assert.equal(conflict.json.revision, quoted.json.revision, "a conflict changes nothing");

  const promoQuote = QuoteViewV3Schema.parse((await offers(browser, flow.id)).json.promoQuote);
  assert.equal(promoQuote.offerKind, "promo_single_preview");
  assert.deepEqual(findLeakedInternalFields(promoQuote), []);
  const authorizeBody = { expectedRevision: quoted.json.revision, quoteId: promoQuote.quoteId, consentId: "consent-1" };
  const [one, two] = await Promise.all([
    browser.send("promoAuthorize", "POST", project(flow.id, "promo/authorize"), { key: key(), params: { id: flow.id }, body: authorizeBody }),
    browser.send("promoAuthorize", "POST", project(flow.id, "promo/authorize"), { key: key(), params: { id: flow.id }, body: authorizeBody }),
  ]);
  assert.equal([one, two].filter(reply => reply.status === 200).length, 1, "two presses, one claim (CF-08 over HTTP)");
  const loser = [one, two].find(reply => reply.status !== 200)!, winner = [one, two].find(reply => reply.status === 200)!;
  assert.equal(loser.status, 409);
  assert.ok(["PROMO_ALREADY_USED", "STALE_REVISION"].includes(loser.json.error.code), loser.json.error.code);
  assert.equal(screenOf(winner).screenId, "ST-07");
});

test("routes: a simulated guest can plan for free, but the promo claim answers 401 AUTH_REQUIRED and holds nothing until Sign in (simulation)", async () => {
  const runtime = runtimeFor(), browser = new Browser(runtime);
  await boot(browser, "promo-two-devices", false);
  const flow = await approvedFlow(browser, "promo-two-devices");
  const quoted = await browser.send("promoQuote", "POST", project(flow.id, "promo/quote"), { key: key(), params: { id: flow.id }, body: { expectedRevision: flow.revision, directionId: flow.directionIds[0] } });
  assert.equal(quoted.status, 200, quoted.text);
  const promoQuote = (await offers(browser, flow.id)).json.promoQuote;
  const body = { expectedRevision: quoted.json.revision, quoteId: promoQuote.quoteId, consentId: "consent-1" };
  const refused = await browser.send("promoAuthorize", "POST", project(flow.id, "promo/authorize"), { key: key(), params: { id: flow.id }, body });
  assert.equal(refused.status, 401);
  assert.equal(refused.json.error.code, "AUTH_REQUIRED");
  assert.equal(refused.json.error.customerCode, "AUTH_REQUIRED");
  assert.equal(refused.json.revision, quoted.json.revision, "nothing was held");
  await signIn(browser);
  const accepted = await browser.send("promoAuthorize", "POST", project(flow.id, "promo/authorize"), { key: key(), params: { id: flow.id }, body });
  assert.equal(accepted.status, 200, accepted.text);
});

test("routes: the bundle quote is browsable; a stale revision returns 409 with the current screen; status and offers never write", async () => {
  const store = countingStore(), runtime = runtimeFor(store), browser = new Browser(runtime);
  await boot(browser);
  const flow = await approvedFlow(browser);
  const body = { expectedRevision: flow.revision, approvedPlanVersionId: flow.planVersionId, directionIds: flow.directionIds };
  const quoted = await browser.send("bundleQuote", "POST", project(flow.id, "bundles/quote"), { key: key(), params: { id: flow.id }, body });
  assert.equal(quoted.status, 200, quoted.text);
  assert.equal(screenOf(quoted).screenId, "ST-08");
  const stale = await browser.send("bundleQuote", "POST", project(flow.id, "bundles/quote"), { key: key(), params: { id: flow.id }, body });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error.code, "STALE_REVISION");
  assert.equal(stale.json.revision, quoted.json.revision);
  assert.equal(screenOf(stale).screenId, "ST-08", "the current screen comes back for a re-sync");

  const commits = store.commits(), revision = quoted.json.revision;
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await status(browser, flow.id)).json.revision, revision);
    assert.equal((await status(browser, flow.id, "?view=director_review")).status, 200);
    assert.equal((await offers(browser, flow.id)).json.revision, revision);
  }
  assert.equal(store.commits(), commits, "status and offers wrote nothing");
});

test("routes: a malformed first draft is refused before a guest session is started", async () => {
  const runtime = runtimeFor(), browser = new Browser(runtime);
  await boot(browser, null, false);
  const reply = await browser.send("createDraft", "POST", "/api/v1/studio/drafts", { key: key(), body: { expectedRevision: 0, brief: { entryMode: "guided" } } });
  assert.equal(reply.status, 400);
  assert.equal(reply.json.error.code, "INVALID_COMMAND");
  assert.deepEqual(reply.setCookies, [], "no session minted");
  assert.ok(!browser.jar.has(STUDIO_MOCK_COOKIES.session));
});

test("routes: the brief is edited through PATCH brief with the expected revision", async () => {
  const runtime = runtimeFor(), browser = new Browser(runtime);
  await boot(browser);
  const created = await draft(browser), id = created.json.projectId as string;
  const edited = await browser.send("saveBrief", "PATCH", project(id, "brief"), { key: key(), params: { id }, body: { expectedRevision: created.json.revision, brief: guided({ motif: "a second arch" }) } });
  assert.equal(edited.status, 200, edited.text);
  assert.equal(edited.json.revision, created.json.revision + 1);
  const stale = await browser.send("saveBrief", "PATCH", project(id, "brief"), { key: key(), params: { id }, body: { expectedRevision: created.json.revision, brief: guided() } });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error.code, "STALE_REVISION");
});

// ---------- the uniform 404 ----------

test("routes: an absent project, another owner's project, a malformed id, no session and a closed runtime all give the same 404", async () => {
  const runtime = runtimeFor(), owner = new Browser(runtime), stranger = new Browser(runtime), nobody = new Browser(runtime);
  await boot(owner); await boot(stranger); await boot(nobody, null, false);
  const id = (await draft(owner)).json.projectId as string;
  const closed = new Browser(createStudioMockRuntime({}, BRANDS.vynvori!));
  const command = (browser: Browser, target: string) =>
    browser.send("directorPlans", "POST", project(target, "director-plans"), { key: key(), params: { id: target }, body: { expectedRevision: 1, briefRevision: 1 } });
  const cases: [string, Promise<Reply>][] = [
    ["foreign status", status(stranger, id)],
    ["absent status", status(owner, "mp-00000000000000000000")],
    ["malformed id", owner.send("status", "GET", project("x", "status"), { params: { id: "../x" } })],
    ["no session", status(nobody, id)],
    ["closed", status(closed, id)],
    ["foreign offers", offers(stranger, id)],
    ["foreign command", command(stranger, id)],
    ["absent command", command(owner, "mp-11111111111111111111")],
    ["no session command", command(nobody, id)],
    ["closed command", command(closed, id)],
  ];
  const results = await Promise.all(cases.map(async ([name, pending]) => [name, await pending] as const));
  const first = results[0]![1];
  for (const [name, reply] of results) {
    assert.equal(reply.status, 404, name);
    assert.equal(reply.text, first.text, `${name}: same body`);
    assert.deepEqual([...reply.headers.entries()], [...first.headers.entries()], `${name}: same headers`);
    assert.deepEqual(reply.setCookies, [], `${name}: no cookie`);
  }
  assert.equal((await status(owner, id)).status, 200, "the owner still sees their project");
});

test("routes: a project made under one brand is not reachable under another, even with a shared store and the same cookie", async () => {
  const store = createMemoryStudioStore(), vynvori = runtimeFor(store, BRANDS.vynvori!), memeskins = runtimeFor(store, BRANDS.memeskins!);
  const browser = new Browser(vynvori);
  await boot(browser);
  const id = (await draft(browser)).json.projectId as string;
  const elsewhere = new Browser(memeskins);
  for (const [name, value] of browser.jar) elsewhere.jar.set(name, value);
  assert.equal((await status(elsewhere, id)).status, 404);
  assert.equal(memeskins.actorOf(new Request(ORIGIN, { headers: { cookie: browser.cookieHeader() } })), null, "the other brand does not know the session");
});

// ---------- the guard runs before the engine ----------

test("routes: cross-site, wrong origin, CSRF, content type, size, JSON shape, Idempotency-Key, smuggled fields and query strings are rejected before any engine call", async () => {
  const store = countingStore(), runtime = runtimeFor(store), browser = new Browser(runtime);
  await boot(browser);
  const created = await draft(browser), id = created.json.projectId as string, csrf = browser.jar.get(STUDIO_MOCK_COOKIES.csrf)!;
  const before = store.calls(), body = { expectedRevision: created.json.revision, briefRevision: 1 };
  const oversized = JSON.stringify({ ...body, pad: "x".repeat(MAX_JSON_BYTES) });
  const streamed = () => new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode(oversized)); controller.close(); } });
  const flipped = `${csrf.slice(0, -1)}${csrf.endsWith("A") ? "B" : "A"}`;
  const cases: [string, SendOptions, number, string, string?][] = [
    ["cross-site", { headers: { "sec-fetch-site": "cross-site" } }, 403, "FORBIDDEN"],
    ["same-site", { headers: { "sec-fetch-site": "same-site" } }, 403, "FORBIDDEN"],
    ["foreign origin", { headers: { origin: "https://evil.test" } }, 403, "FORBIDDEN"],
    ["no origin", { headers: { origin: null } }, 403, "FORBIDDEN"],
    ["null origin", { headers: { origin: "null" } }, 403, "FORBIDDEN"],
    ["no CSRF header", { headers: { [STUDIO_MOCK_CSRF_HEADER]: null } }, 403, "FORBIDDEN"],
    ["wrong CSRF header", { headers: { [STUDIO_MOCK_CSRF_HEADER]: flipped } }, 403, "FORBIDDEN"],
    ["the real CSRF header name", { headers: { [STUDIO_MOCK_CSRF_HEADER]: null, "x-vynvori-csrf": csrf } }, 403, "FORBIDDEN"],
    ["no CSRF cookie", { headers: { cookie: `${STUDIO_MOCK_COOKIES.session}=${browser.jar.get(STUDIO_MOCK_COOKIES.session)}` } }, 403, "FORBIDDEN"],
    ["the real CSRF cookie", { headers: { cookie: `${STUDIO_MOCK_COOKIES.session}=${browser.jar.get(STUDIO_MOCK_COOKIES.session)}; __Host-vynvori_csrf=${csrf}` } }, 403, "FORBIDDEN"],
    ["duplicate CSRF cookie", { headers: { cookie: `${browser.cookieHeader()}; ${STUDIO_MOCK_COOKIES.csrf}=${csrf}` } }, 400, "INVALID_REQUEST"],
    ["text/plain", { headers: { "content-type": "text/plain" } }, 415, "UNSUPPORTED_MEDIA_TYPE"],
    ["form", { headers: { "content-type": "application/x-www-form-urlencoded" } }, 415, "UNSUPPORTED_MEDIA_TYPE"],
    ["declared oversize", { rawBody: oversized }, 413, "PAYLOAD_TOO_LARGE"],
    ["streamed oversize", { rawBody: streamed(), duplex: true }, 413, "PAYLOAD_TOO_LARGE"],
    ["malformed JSON", { rawBody: "{\"expectedRevision\":" }, 400, "INVALID_REQUEST"],
    ["array body", { rawBody: "[]" }, 400, "INVALID_REQUEST"],
    ["no Idempotency-Key", { headers: { "idempotency-key": null } }, 400, "INVALID_REQUEST"],
    ["short Idempotency-Key", { headers: { "idempotency-key": "short" } }, 400, "INVALID_REQUEST"],
    ["Idempotency-Key with a separator", { headers: { "idempotency-key": "abcdefgh:ijklmnop" } }, 400, "INVALID_REQUEST"],
    ["kind in the body", { body: { ...body, kind: "approve_plan" } }, 400, "INVALID_REQUEST"],
    ["key in the body", { body: { ...body, idempotencyKey: "body-key-0001" } }, 400, "INVALID_REQUEST"],
    ["a query string", {}, 400, "INVALID_REQUEST", "?stage=offer_choice"],
  ];
  for (const [name, options, expected, code, query = ""] of cases) {
    const reply = await browser.send("directorPlans", "POST", `${project(id, "director-plans")}${query}`, { params: { id }, key: key(), body, ...options });
    assert.equal(reply.status, expected, `${name}: ${reply.text}`);
    assert.equal(reply.json.error.code, code, name);
    assert.deepEqual(reply.setCookies, [], `${name}: no cookie`);
  }
  assert.equal(store.calls(), before, "no rejected request reached the store or the engine");
  assert.equal((await status(browser, id)).json.revision, created.json.revision, "nothing changed");
  // A cross-site read is refused too; a typed URL (Sec-Fetch-Site: none) may read.
  assert.equal((await browser.send("status", "GET", project(id, "status"), { params: { id }, headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await browser.send("status", "GET", project(id, "status"), { params: { id }, headers: { "sec-fetch-site": "none" } })).status, 200);
});

test("routes: no header or body field can change the storefront, the owner, the price, the eligibility or the stage", async () => {
  const runtime = runtimeFor(), browser = new Browser(runtime);
  await boot(browser);
  const created = await draft(browser), id = created.json.projectId as string;
  for (const extra of [{ storefrontId: "memeskins" }, { ownerKey: "owner-bbbbbbbb" }, { price: 1 }, { canAuthorize: true }, { stage: "offer_choice" }, { projectId: "mp-x" }, { signedIn: true }]) {
    const reply = await browser.send("directorPlans", "POST", project(id, "director-plans"), { key: key(), params: { id }, body: { expectedRevision: created.json.revision, briefRevision: 1, ...extra } });
    assert.equal(reply.status, 400, JSON.stringify(extra));
    assert.equal(reply.json.error.code, "INVALID_COMMAND");
  }
  const spoofed = await browser.send("directorPlans", "POST", project(id, "director-plans"), {
    key: key(), params: { id }, body: { expectedRevision: created.json.revision, briefRevision: 1 },
    headers: { "x-storefront-id": "memeskins", "x-owner-key": "owner-bbbbbbbb", "x-forwarded-host": "evil.test", "x-vynvori-brand": "memeskins" },
  });
  assert.equal(spoofed.status, 200, "unknown headers are ignored, never obeyed");
  const stranger = new Browser(runtime);
  await boot(stranger);
  assert.equal((await status(stranger, id)).status, 404, "still only the owner's project");
});

// ---------- route files ----------

const API = resolve(import.meta.dirname, "../src/app/api/v1/studio");
const SM3A_ROUTES: Readonly<Record<string, readonly (readonly [string, StudioMockOperation])[]>> = Object.freeze({
  "config/route.ts": [["GET", "config"]],
  "config/session/route.ts": [["POST", "session"]],
  "drafts/route.ts": [["POST", "createDraft"]],
  "projects/[id]/brief/route.ts": [["PATCH", "saveBrief"]],
  "projects/[id]/status/route.ts": [["GET", "status"]],
  "projects/[id]/offers/route.ts": [["GET", "offers"]],
  "projects/[id]/director-plans/route.ts": [["POST", "directorPlans"]],
  "projects/[id]/plan-approval/route.ts": [["POST", "planApproval"]],
  "projects/[id]/promo/quote/route.ts": [["POST", "promoQuote"]],
  "projects/[id]/promo/authorize/route.ts": [["POST", "promoAuthorize"]],
  "projects/[id]/bundles/quote/route.ts": [["POST", "bundleQuote"]],
});
const routeFiles = (dir: string, out: string[] = []): string[] => {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) { const full = join(dir, name); if (statSync(full).isDirectory()) routeFiles(full, out); else if (name === "route.ts") out.push(full); }
  return out;
};

test("routes: every SM3a route file exists, exports only its methods, and only forwards to the mock runtime", () => {
  for (const [file, exported] of Object.entries(SM3A_ROUTES)) {
    const source = readFileSync(join(API, file), "utf8");
    assert.match(source, /^import \{ invokeStudioMockRoute \} from "@\/server\/studio-mock-runtime";$/m, file);
    assert.equal((source.match(/^import /gm) ?? []).length, 1, `${file}: one import`);
    assert.match(source, /^export const runtime = "nodejs";$/m, file);
    assert.match(source, /^export const dynamic = "force-dynamic";$/m, file);
    const methods = [...source.matchAll(/^export async function (\w+)\(/gm)].map(match => match[1]);
    assert.deepEqual(methods, exported.map(([method]) => method), file);
    for (const [, operation] of exported) assert.match(source, new RegExp(`invokeStudioMockRoute\\("${operation}"`), file);
  }
  for (const file of routeFiles(API)) {
    const source = readFileSync(file, "utf8"), rel = relative(API, file).split(sep).join("/");
    assert.match(source, /from "@\/server\/studio-mock-runtime"/, `${rel}: every studio route goes through the mock runtime`);
  }
});

// ---------- global checks over every reply this file produced ----------

test("routes: every reply is JSON, no-store and noindex; every screen parses and leaks nothing; no reply carries a key, a capability or brief text in an error", () => {
  assert.ok(replies.length > 80, `enough replies were checked (${replies.length})`);
  for (const { reply, keys, capability } of replies) {
    assert.match(reply.headers.get("cache-control") ?? "", /no-store/);
    assert.equal(reply.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.equal(reply.headers.get("content-type")?.split(";")[0], "application/json");
    for (const secret of capability ? [...keys, capability] : keys) assert.ok(!reply.text.includes(secret), "no Idempotency-Key or session capability in a body");
    for (const line of reply.setCookies) for (const secret of keys) assert.ok(!line.includes(secret), "no Idempotency-Key in a cookie");
    if (reply.json.screen) {
      StudioScreenV1Schema.parse(reply.json.screen);
      assert.deepEqual(findLeakedInternalFields(reply.json.screen), []);
    }
    if (reply.json.error) {
      assert.ok(!JSON.stringify(reply.json.error).includes(BRIEF_MARKER), "no brief text in an error");
      assert.deepEqual(Object.keys(reply.json.error).sort(), ["code", "customerCode", "message"]);
    }
  }
});
