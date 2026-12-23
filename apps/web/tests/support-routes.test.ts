import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { type ActivationRow, defaultFlagDeps, type FlagDeps } from "@vynvori/shared/flags";
import { flagRegistry } from "../../../packages/shared/src/flags/registry";
import { createSupportRuntime, parseSupportRates, supportGateOpen } from "../src/server/support-runtime";
import {
  decodeCursor, encodeCursor, supportHttpHandlers, type CaseCommandOutcome, type CustomerCaseRow, type SupportCasesPort, type SupportHttpConfig, type SupportLimiterPort,
} from "../src/support/support-http";

// M8a SA10a: the customer support routes (ADR-0027 D11). Every value here is SYNTHETIC; no real key, id, limit or customer exists in the repository.
const ORIGIN = "https://staging.vynvori.com";
const OWNER = "00000000-0000-4000-8000-0000000000a1", OTHER_OWNER = "00000000-0000-4000-8000-0000000000a2";
const CASE_ID = "00000000-0000-4000-8000-0000000000c1", FOREIGN_CASE = "00000000-0000-4000-8000-0000000000c2";
const TOKEN = "A".repeat(43), CSRF = "B".repeat(43);
const KEY = "intake-key-0001";
const row: CustomerCaseRow = { view: { caseId: CASE_ID, kind: "quality_issue", state: "open", publicMessage: "We have received your report. A person at our team will review it." }, storefrontId: "vynvori", createdAt: "2026-12-06T10:00:00.000000Z" };
const stored = (extra: Record<string, unknown> = {}) => ({ ...row, ...extra }) as CustomerCaseRow;

type Page = { limit: number; after?: unknown | undefined; caseId?: string | undefined };
type Calls = { verify: number; limiter: unknown[]; open: unknown[]; message: unknown[]; get: [string, string][]; list: [string, Page][]; notices: [string, Page][] };
function harness(over: { cases?: Partial<SupportCasesPort>; limiter?: SupportLimiterPort | null; config?: Partial<SupportHttpConfig>; verify?: (secret: string) => Promise<{ userId: string }>; casesNull?: boolean } = {}) {
  const calls: Calls = { verify: 0, limiter: [], open: [], message: [], get: [], list: [], notices: [] };
  const cases: SupportCasesPort = {
    async openCase(input) { calls.open.push(input); return { ok: true, caseId: CASE_ID, state: "open", revision: 1, replayed: false, deduplicated: false } as CaseCommandOutcome; },
    async addMessage(input, limits) { calls.message.push({ input, limits }); return { ok: true, caseId: CASE_ID, state: "under_review", revision: 2, replayed: false, deduplicated: false }; },
    async getCase(owner, id) { calls.get.push([owner, id]); return id === CASE_ID && owner === OWNER ? { ok: true, case: row } : { ok: false, code: "NOT_FOUND" }; },
    async listCases(owner, page) { calls.list.push([owner, page]); return { ok: true, items: [row], next: null }; },
    async listNotices(owner, page) { calls.notices.push([owner, page]); return { ok: true, items: [], next: null }; },
    ...over.cases,
  };
  const limiter: SupportLimiterPort | null = over.limiter === undefined ? { async consume(input) { calls.limiter.push(input); return true; } } : over.limiter;
  const config: SupportHttpConfig = {
    gateOpen: true, appOrigin: ORIGIN, storefrontId: "vynvori", maxJsonBytes: 4096, pageSizeMax: 20,
    rates: { CASE_OPEN: { windowSeconds: 60, max: 5 }, CASE_READ: { windowSeconds: 60, max: 30 } }, evidenceLimits: { messageMaxChars: 500 }, ...over.config,
  };
  const sessions = { async verify(secret: string) { calls.verify += 1; if (over.verify) return over.verify(secret); if (secret !== TOKEN) throw new Error("no session"); return { userId: OWNER }; } };
  return { calls, handlers: supportHttpHandlers(config, { sessions, cases: over.casesNull ? null : cases, limiter }) };
}
const cookies = (session: string | null = TOKEN, csrf: string | null = CSRF) => [session ? `__Host-vynvori_session=${session}` : "", csrf ? `__Host-vynvori_csrf=${csrf}` : ""].filter(Boolean).join("; ");
function post(path: string, body: unknown, headers: Record<string, string | null> = {}) {
  const base: Record<string, string> = { origin: ORIGIN, "content-type": "application/json", "x-vynvori-csrf": CSRF, cookie: cookies(), "idempotency-key": KEY, "sec-fetch-site": "same-origin" };
  for (const [name, value] of Object.entries(headers)) { if (value === null) delete base[name]; else base[name] = value; }
  return new Request(ORIGIN + path, { method: "POST", headers: base, body: typeof body === "string" ? body : JSON.stringify(body) });
}
const get = (path: string, headers: Record<string, string> = { cookie: cookies() }) => new Request(ORIGIN + path, { headers });
const errorCode = async (response: Response) => ((await response.json()) as { error: { code: string } }).error.code;

// ---- the closed gate (no database call, no session read) -----------------------------------------------------------------------------------------------------

test("closed by default: every operation answers 503 SUPPORT_DISABLED before the session is read, and the runtime builds without any database or identity service", async () => {
  const handlers = createSupportRuntime({}); // no identity runtime, no pool: a closed deployment cannot reach a database
  const all = [
    ["openCase", post("/api/v1/support/cases", { subjectRef: "op1" })], ["listCases", get("/api/v1/support/cases")], ["readCase", get(`/api/v1/support/cases/${CASE_ID}`)],
    ["addEvidence", post(`/api/v1/support/cases/${CASE_ID}/evidence`, { kind: "customer_message", body: "x" })], ["listNotices", get("/api/v1/support/notices")],
  ] as const;
  for (const [operation, request] of all) {
    const response = await handlers[operation](request, { caseId: CASE_ID });
    assert.equal(response.status, 503, operation);
    assert.equal(await errorCode(response), "SUPPORT_DISABLED", operation);
  }
});

test("a closed gate makes no port call at all, even for a request that carries a valid-looking session and every header", async () => {
  let touched = 0;
  const boom = async () => { touched += 1; throw new Error("db"); };
  const closed = supportHttpHandlers({ gateOpen: false, appOrigin: "", storefrontId: "vynvori", maxJsonBytes: 4096, pageSizeMax: 20, rates: { CASE_OPEN: { windowSeconds: 60, max: 5 }, CASE_READ: { windowSeconds: 60, max: 30 } }, evidenceLimits: {} },
    { sessions: { verify: async () => { touched += 1; return { userId: OWNER }; } }, cases: { openCase: boom, addMessage: boom, getCase: boom, listCases: boom, listNotices: boom }, limiter: { consume: boom } });
  for (const response of [
    await closed.openCase(post("/api/v1/support/cases", { subjectRef: "op1" })), await closed.listCases(get("/api/v1/support/cases")), await closed.readCase(get("/x"), { caseId: CASE_ID }),
    await closed.addEvidence(post("/x", { kind: "customer_message", body: "x" }), { caseId: CASE_ID }), await closed.listNotices(get("/api/v1/support/notices")),
  ]) { assert.equal(response.status, 503); assert.equal(await errorCode(response), "SUPPORT_DISABLED"); }
  assert.equal(touched, 0, "neither the session service nor any database port is consulted");
});

const row1: ActivationRow = { flag: "support.routes", brand: "vynvori", deployment: "preview", decision: "cmsg_SyntheticFounderDecision0000000000000000001", evidence: ["synthetic"], note: "synthetic" };
const scoped: FlagDeps = { ...defaultFlagDeps, registry: { ...flagRegistry, "support.routes": { ...flagRegistry["support.routes"], brands: ["vynvori"], deployments: ["preview"], requires: { flags: [], config: [] } } }, activations: [row1] };
const PREVIEW = { VERCEL: "1", VERCEL_ENV: "preview", BRAND: "vynvori" };

test("support.routes is a closed registry flag with no scope; the gate needs the flag AND the staging identity canary and is closed in production and by FLAGS_KILL", () => {
  assert.equal(flagRegistry["support.routes"].brands.length, 0);
  assert.equal(flagRegistry["support.routes"].deployments.length, 0);
  assert.deepEqual(flagRegistry["support.routes"].requires, { flags: ["identity.central_sso"], config: [] });
  assert.equal(supportGateOpen({}), false);
  assert.equal(supportGateOpen(PREVIEW), false);
  assert.equal(supportGateOpen(PREVIEW, scoped), false, "the flag alone is not enough: the staging identity canary must be on");
  assert.equal(supportGateOpen({ ...PREVIEW, VERCEL_ENV: "production" }, scoped), false);
  assert.equal(supportGateOpen({ ...PREVIEW, FLAGS_KILL: "support.routes" }, scoped), false);
});

test("the M8A_LIMIT_RATE_* policy needs both keys, a positive whole number each, within the structural ceilings; anything else leaves that operation without a policy", () => {
  assert.deepEqual(parseSupportRates({}), {});
  assert.deepEqual(parseSupportRates({ M8A_LIMIT_RATE_CASE_OPEN_WINDOW_SECONDS: "60", M8A_LIMIT_RATE_CASE_OPEN_MAX: "5" }), { CASE_OPEN: { windowSeconds: 60, max: 5 } });
  for (const bad of ["0", "-1", "1.5", "abc", "", "86401", " 5", "05"]) assert.deepEqual(parseSupportRates({ M8A_LIMIT_RATE_CASE_READ_WINDOW_SECONDS: bad, M8A_LIMIT_RATE_CASE_READ_MAX: "5" }), {}, JSON.stringify(bad));
  assert.deepEqual(parseSupportRates({ M8A_LIMIT_RATE_CASE_READ_WINDOW_SECONDS: "60" }), {}, "a window alone is not a policy");
  assert.deepEqual(parseSupportRates({ M8A_LIMIT_RATE_CASE_READ_MAX: "1000001", M8A_LIMIT_RATE_CASE_READ_WINDOW_SECONDS: "60" }), {});
});

// ---- order of checks ------------------------------------------------------------------------------------------------------------------------------------------

test("a mutation is refused 403 for a wrong origin, a cross-site fetch or a missing or mismatched CSRF token, before the session service or any port is called", async () => {
  const { handlers, calls } = harness();
  const bad: [string, Request][] = [
    ["origin", post("/api/v1/support/cases", { subjectRef: "op1" }, { origin: "https://evil.example" })],
    ["no origin", post("/api/v1/support/cases", { subjectRef: "op1" }, { origin: null })],
    ["cross-site", post("/api/v1/support/cases", { subjectRef: "op1" }, { "sec-fetch-site": "cross-site" })],
    ["no csrf header", post("/api/v1/support/cases", { subjectRef: "op1" }, { "x-vynvori-csrf": null })],
    ["wrong csrf", post("/api/v1/support/cases", { subjectRef: "op1" }, { "x-vynvori-csrf": "C".repeat(43) })],
    ["no csrf cookie", post("/api/v1/support/cases", { subjectRef: "op1" }, { cookie: cookies(TOKEN, null) })],
    ["short csrf", post("/api/v1/support/cases", { subjectRef: "op1" }, { "x-vynvori-csrf": "B" })],
  ];
  for (const [name, request] of bad) { const response = await handlers.openCase(request); assert.equal(response.status, 403, name); assert.equal(await errorCode(response), "SUPPORT_FORBIDDEN", name); }
  assert.equal(calls.verify, 0);
  assert.deepEqual([calls.limiter.length, calls.open.length], [0, 0]);
});

test("no session, a malformed session cookie, a duplicated cookie or a session the service rejects is 401 (400 for a duplicated cookie), and nothing is counted or written", async () => {
  const { handlers, calls } = harness();
  for (const cookie of ["", `__Host-vynvori_session=short; __Host-vynvori_csrf=${CSRF}`, `__Host-vynvori_session=${"Z".repeat(43)}; __Host-vynvori_csrf=${CSRF}`]) assert.equal((await handlers.listCases(get("/api/v1/support/cases", { cookie }))).status, 401, cookie);
  assert.equal((await handlers.listCases(get("/api/v1/support/cases", { cookie: `__Host-vynvori_session=${TOKEN}; __Host-vynvori_session=${TOKEN}` }))).status, 400);
  assert.deepEqual([calls.limiter.length, calls.list.length], [0, 0]);
});

test("unset configuration answers 503 NOT_CONFIGURED only to an authenticated caller; an anonymous caller learns nothing (401)", async () => {
  const unset = harness({ config: { maxJsonBytes: undefined, pageSizeMax: undefined, rates: {}, evidenceLimits: {} } });
  assert.equal((await unset.handlers.listCases(get("/api/v1/support/cases", { cookie: "" }))).status, 401);
  for (const response of [await unset.handlers.listCases(get("/api/v1/support/cases")), await unset.handlers.openCase(post("/api/v1/support/cases", { subjectRef: "op1" })), await unset.handlers.readCase(get("/x"), { caseId: CASE_ID }), await unset.handlers.listNotices(get("/api/v1/support/notices"))]) {
    assert.equal(response.status, 503); assert.equal(await errorCode(response), "SUPPORT_NOT_CONFIGURED");
  }
  assert.equal(unset.calls.limiter.length + unset.calls.open.length + unset.calls.list.length + unset.calls.get.length, 0);
  const noLimiter = harness({ limiter: null });
  assert.equal(await errorCode(await noLimiter.handlers.listCases(get("/api/v1/support/cases"))), "SUPPORT_NOT_CONFIGURED");
  const noCases = harness({ casesNull: true });
  assert.equal(await errorCode(await noCases.handlers.listCases(get("/api/v1/support/cases"))), "SUPPORT_NOT_CONFIGURED");
  const onlyRead = harness({ config: { rates: { CASE_READ: { windowSeconds: 60, max: 30 } } } });
  assert.equal(await errorCode(await onlyRead.handlers.openCase(post("/api/v1/support/cases", { subjectRef: "op1" }))), "SUPPORT_NOT_CONFIGURED", "no open policy closes intake only");
  assert.equal((await onlyRead.handlers.readCase(get("/x"), { caseId: CASE_ID })).status, 200, "reads still work");
});

test("the rate limit refuses with 429 before any case call, passes the founder policy and the session owner, and a failing counter closes the route (503), never admits", async () => {
  const refused = harness({ limiter: { async consume() { return false; } } });
  const response = await refused.handlers.openCase(post("/api/v1/support/cases", { subjectRef: "op1" }));
  assert.equal(response.status, 429); assert.equal(await errorCode(response), "SUPPORT_RATE_LIMITED");
  assert.equal(refused.calls.open.length, 0);
  const broken = harness({ limiter: { async consume() { throw new Error("password authentication failed for user secret-role"); } } });
  const closed = await broken.handlers.listCases(get("/api/v1/support/cases"));
  assert.equal(closed.status, 503);
  assert.doesNotMatch(JSON.stringify(await closed.json()), /secret-role|password/);
  assert.equal(broken.calls.list.length, 0);
  const ok = harness();
  await ok.handlers.openCase(post("/api/v1/support/cases", { subjectRef: "op1" }));
  await ok.handlers.listCases(get("/api/v1/support/cases"));
  assert.deepEqual(ok.calls.limiter, [{ operation: "CASE_OPEN", ownerProfileId: OWNER, windowSeconds: 60, max: 5 }, { operation: "CASE_READ", ownerProfileId: OWNER, windowSeconds: 60, max: 30 }]);
});

// ---- intake -----------------------------------------------------------------------------------------------------------------------------------------------------

test("opening a case: the owner is the session profile, the brand is this deploy's, the intake key is the Idempotency-Key; 201 for a new case and 200 for a replay or the same open subject", async () => {
  const { handlers, calls } = harness();
  const created = await handlers.openCase(post("/api/v1/support/cases", { subjectRef: "operation:abc", projectId: "proj_1", packageId: "pkg_1" }));
  assert.equal(created.status, 201);
  assert.deepEqual(calls.open, [{ ownerProfileId: OWNER, storefrontId: "vynvori", subjectRef: "operation:abc", projectId: "proj_1", packageId: "pkg_1", intakeKey: KEY }]);
  assert.deepEqual(await created.json(), { case: { caseId: CASE_ID, kind: "quality_issue", state: "open", publicMessage: row.view.publicMessage, storefrontId: "vynvori", createdAt: row.createdAt } });
  assert.equal(created.headers.get("cache-control"), "private, no-store, max-age=0");
  const replay = harness({ cases: { async openCase() { return { ok: true, caseId: CASE_ID, state: "open", revision: 1, replayed: true, deduplicated: false }; } } });
  assert.equal((await replay.handlers.openCase(post("/api/v1/support/cases", { subjectRef: "op1" }))).status, 200);
  const dedup = harness({ cases: { async openCase() { return { ok: true, caseId: CASE_ID, state: "open", revision: 1, replayed: false, deduplicated: true }; } } });
  assert.equal((await dedup.handlers.openCase(post("/api/v1/support/cases", { subjectRef: "op1" }))).status, 200);
  const optional = harness();
  assert.equal((await optional.handlers.openCase(post("/api/v1/support/cases", { subjectRef: "op1" }))).status, 201);
  assert.deepEqual((optional.calls.open[0] as { projectId: unknown; packageId: unknown }).projectId, null);
});

test("opening a case never reads an owner, a profile, a brand, a state or a kind from the body; unknown keys, wrong types, bad references and a missing or bad Idempotency-Key are 400 and write nothing", async () => {
  const { handlers, calls } = harness();
  const bodies: unknown[] = [
    { subjectRef: "op1", ownerProfileId: OTHER_OWNER }, { subjectRef: "op1", storefrontId: "memeskins" }, { subjectRef: "op1", state: "resolved_upheld" }, { subjectRef: "op1", kind: "financial_reconciliation" },
    { subjectRef: "op1", staffNote: "x" }, {}, { subjectRef: 5 }, { subjectRef: "" }, { subjectRef: "a b" }, { subjectRef: "x".repeat(129) }, { subjectRef: "op1", projectId: "bad id" }, { subjectRef: "op1", packageId: null },
    [], "text", null, 7,
  ];
  for (const body of bodies) assert.equal((await handlers.openCase(post("/api/v1/support/cases", body))).status, 400, JSON.stringify(body));
  for (const key of [null, "short", "has space key", "x".repeat(129), "bad/key!!"]) assert.equal((await handlers.openCase(post("/api/v1/support/cases", { subjectRef: "op1" }, { "idempotency-key": key }))).status, 400, String(key));
  assert.equal((await handlers.openCase(post("/api/v1/support/cases", "{not json"))).status, 400);
  assert.equal((await handlers.openCase(post("/api/v1/support/cases", { subjectRef: "op1" }, { "content-type": "text/plain" }))).status, 400);
  assert.equal(calls.open.length, 0);
});

test("an oversized body is 413 (declared or streamed), and the limit is the configured one", async () => {
  const { handlers, calls } = harness({ config: { maxJsonBytes: 64 } });
  const big = JSON.stringify({ subjectRef: "x".repeat(100) });
  assert.equal((await handlers.openCase(post("/api/v1/support/cases", big, { "content-length": String(big.length) }))).status, 413);
  assert.equal((await handlers.openCase(post("/api/v1/support/cases", big))).status, 413);
  assert.equal(calls.open.length, 0);
});

test("library refusals map to fixed HTTP codes; a code the route does not know, including DENIED, is a plain 503 with no detail", async () => {
  const code = async (value: string) => { const h = harness({ cases: { async openCase() { return { ok: false, code: value }; } } }); return h.handlers.openCase(post("/api/v1/support/cases", { subjectRef: "op1" })); };
  assert.equal((await code("IDEMPOTENCY_CONFLICT")).status, 409);
  assert.equal((await code("INVALID_REQUEST")).status, 400);
  assert.equal((await code("NOT_FOUND")).status, 404);
  for (const unknown of ["DENIED", "STALE_REVISION", "SOMETHING_NEW", "UNAVAILABLE"]) {
    const response = await code(unknown); assert.equal(response.status, 503, unknown);
    assert.deepEqual(Object.keys(((await response.json()) as { error: object }).error).sort(), ["code", "correlationId", "message", "retryable"]);
  }
  const thrown = harness({ cases: { async openCase() { throw new Error("connect ECONNREFUSED 10.0.0.1:5432 user=synthetic"); } } });
  const failure = await thrown.handlers.openCase(post("/api/v1/support/cases", { subjectRef: "op1" }));
  assert.equal(failure.status, 503); assert.doesNotMatch(JSON.stringify(await failure.json()), /ECONNREFUSED|10\.0\.0\.1|synthetic/);
});

// ---- ownership (BOLA / IDOR at the route layer) -----------------------------------------------------------------------------------------------------------------

test("reading a case: the owner id passed to the store is always the session profile; a foreign, staff-only, absent or malformed id is the same 404 with the same body shape", async () => {
  const { handlers, calls } = harness();
  const mine = await handlers.readCase(get(`/api/v1/support/cases/${CASE_ID}`), { caseId: CASE_ID });
  assert.equal(mine.status, 200);
  const answers: Response[] = [await handlers.readCase(get("/x"), { caseId: FOREIGN_CASE }), await handlers.readCase(get("/x"), { caseId: "not-a-uuid" }), await handlers.readCase(get("/x"), { caseId: CASE_ID.toUpperCase() }), await handlers.readCase(get("/x"), {})];
  const bodies: unknown[] = [];
  for (const response of answers) { assert.equal(response.status, 404); const body = (await response.json()) as { error: { code: string; message: string; retryable: boolean } }; bodies.push({ code: body.error.code, message: body.error.message, retryable: body.error.retryable }); }
  assert.ok(bodies.every(body => JSON.stringify(body) === JSON.stringify(bodies[0])), "indistinguishable answers");
  assert.deepEqual(calls.get.map(([owner]) => owner), [OWNER, OWNER], "only well-formed ids reach the store, always as the session owner");
  const other = harness({ verify: async () => ({ userId: OTHER_OWNER }) });
  assert.equal((await other.handlers.readCase(get("/x"), { caseId: CASE_ID })).status, 404, "another customer's session cannot read this case");
});

test("a query string or a header can never name another owner: the owner is only the session", async () => {
  const { handlers, calls } = harness();
  assert.equal((await handlers.listCases(get(`/api/v1/support/cases?owner=${OTHER_OWNER}`))).status, 400, "an unknown query parameter is refused");
  await handlers.listCases(get("/api/v1/support/cases", { cookie: cookies(), "x-owner": OTHER_OWNER, "x-user-id": OTHER_OWNER }));
  assert.deepEqual(calls.list.map(([owner]) => owner), [OWNER], "only the clean request reached the store, as the session owner");
});

test("a session whose subject is not a profile uuid is a closed 503, never passed on as an owner", async () => {
  const { handlers, calls } = harness({ verify: async () => ({ userId: "not-a-uuid" }) });
  assert.equal((await handlers.listCases(get("/api/v1/support/cases"))).status, 503);
  assert.equal(calls.list.length, 0);
});

test("the customer answer is an allow-list: staff, provider, evidence and key fields a store returned are dropped", async () => {
  const leaky = stored({ assignee: "staff-profile", providerCost: 12, internalNote: "secret", idempotencyKey: "k", signedUrl: "https://r2.example/x?sig=1", ownerProfileId: OWNER, view: { ...row.view, staffId: "s1", evidenceRef: "e1" } });
  const { handlers } = harness({ cases: { async getCase() { return { ok: true, case: leaky }; }, async listCases() { return { ok: true, items: [leaky], next: null }; } } });
  const one = JSON.stringify(await (await handlers.readCase(get("/x"), { caseId: CASE_ID })).json()), many = JSON.stringify(await (await handlers.listCases(get("/api/v1/support/cases"))).json());
  for (const text of [one, many]) assert.doesNotMatch(text, /staff|provider|secret|idempotency|signedUrl|r2\.example|ownerProfileId|evidenceRef|assignee|internalNote/i);
  assert.deepEqual(Object.keys(JSON.parse(one).case).sort(), ["caseId", "createdAt", "kind", "publicMessage", "state", "storefrontId"]);
  const mismatch = harness({ cases: { async getCase() { return { ok: true, case: row }; } } });
  assert.equal((await mismatch.handlers.readCase(get("/x"), { caseId: FOREIGN_CASE })).status, 503, "a store that answers a different case than asked for is never relayed");
});

// ---- lists -------------------------------------------------------------------------------------------------------------------------------------------------------

test("lists: the page size is the configured size, a limit above it or a bad limit is 400, unknown or repeated parameters are 400, and the cursor is opaque and strict", async () => {
  const { handlers, calls } = harness();
  await handlers.listCases(get("/api/v1/support/cases"));
  await handlers.listCases(get("/api/v1/support/cases?limit=7"));
  assert.deepEqual(calls.list.map(([, page]) => page.limit), [20, 7]);
  for (const query of ["limit=21", "limit=0", "limit=-1", "limit=1.5", "limit=abc", "limit=1&limit=2", "unknown=1", "after=!!!", "after=" + encodeCursor("2026-12-06T10:00:00.000000Z", "not-a-uuid"), "after=" + encodeCursor("yesterday", CASE_ID), `after=${Buffer.from("a|b|c").toString("base64url")}`]) {
    assert.equal((await handlers.listCases(get("/api/v1/support/cases?" + query))).status, 400, query);
  }
  assert.equal(calls.list.length, 2, "rejected before the store");
  const cursor = encodeCursor("2026-12-06T10:00:00.000000Z", CASE_ID);
  assert.deepEqual(decodeCursor(cursor), { first: "2026-12-06T10:00:00.000000Z", id: CASE_ID });
  await handlers.listCases(get("/api/v1/support/cases?after=" + cursor));
  assert.deepEqual(calls.list[2]![1].after, { createdAt: "2026-12-06T10:00:00.000000Z", caseId: CASE_ID });
  const paged = harness({ cases: { async listCases() { return { ok: true, items: [row], next: { createdAt: "2026-12-06T09:00:00.000000Z", caseId: FOREIGN_CASE } }; } } });
  const body = (await (await paged.handlers.listCases(get("/api/v1/support/cases"))).json()) as { cases: unknown[]; next: string };
  assert.equal(body.cases.length, 1); assert.deepEqual(decodeCursor(body.next), { first: "2026-12-06T09:00:00.000000Z", id: FOREIGN_CASE });
});

test("notices: the case filter must be a uuid, the owner is the session, and a rendered notice keeps only title, body, brand, legal line and text", async () => {
  const notice = { noticeId: CASE_ID, caseId: CASE_ID, templateKey: "case_created", storefrontId: "vynvori", createdAt: row.createdAt, deliveryState: "failed", attempts: [1], rendered: { title: "T", body: "B", brandName: "VYNVORI", legalEntityLine: null, text: "T B", providerCost: 9 } };
  const seen: unknown[] = [];
  const { handlers } = harness({ cases: { async listNotices(owner, page) { seen.push([owner, page]); return { ok: true, items: [notice as never], next: null }; } } });
  assert.equal((await handlers.listNotices(get(`/api/v1/support/notices?caseId=${CASE_ID}`))).status, 200);
  assert.equal((await handlers.listNotices(get("/api/v1/support/notices?caseId=nope"))).status, 400);
  const text = JSON.stringify(await (await handlers.listNotices(get("/api/v1/support/notices"))).json());
  assert.doesNotMatch(text, /deliveryState|attempts|providerCost/);
  assert.deepEqual(seen.map(entry => (entry as [string])[0]), [OWNER, OWNER]);
  assert.equal(((seen[0] as [string, { caseId: string }])[1]).caseId, CASE_ID);
});

// ---- evidence ----------------------------------------------------------------------------------------------------------------------------------------------------

test("a customer message: owner from the session, the case from the path, the key as the command key, the configured length limit passed to the store; only customer_message is accepted", async () => {
  const { handlers, calls } = harness();
  const created = await handlers.addEvidence(post(`/api/v1/support/cases/${CASE_ID}/evidence`, { kind: "customer_message", body: "Hello" }), { caseId: CASE_ID });
  assert.equal(created.status, 201);
  assert.deepEqual(calls.message, [{ input: { kind: "customer_message", ownerProfileId: OWNER, caseId: CASE_ID, body: "Hello", commandKey: KEY }, limits: { messageMaxChars: 500 } }]);
  for (const body of [{ kind: "customer_attachment_ref", reference: "r2/key", sha256: "a".repeat(64) }, { kind: "staff_note", body: "x" }, { kind: "customer_message" }, { kind: "customer_message", body: "" }, { kind: "customer_message", body: "x", ownerProfileId: OTHER_OWNER }, { body: "x" }]) {
    assert.equal((await handlers.addEvidence(post("/x", body), { caseId: CASE_ID })).status, 400, JSON.stringify(body));
  }
  assert.equal((await handlers.addEvidence(post("/x", { kind: "customer_message", body: "x" }), { caseId: "nope" })).status, 404);
  assert.equal(calls.message.length, 1);
});

test("evidence refusals: unset message limit is 503 NOT_CONFIGURED, an over-long message 422, a closed case 409, a foreign case 404, a replay 200", async () => {
  const code = async (value: string) => (await harness({ cases: { async addMessage() { return { ok: false, code: value }; } } }).handlers.addEvidence(post("/x", { kind: "customer_message", body: "x" }), { caseId: CASE_ID }));
  assert.equal((await code("LIMITS_UNSET")).status, 503);
  assert.equal(await errorCode(await code("LIMITS_UNSET")), "SUPPORT_NOT_CONFIGURED");
  assert.equal((await code("LIMIT_EXCEEDED")).status, 422);
  assert.equal((await code("CASE_CLOSED")).status, 409);
  assert.equal((await code("NOT_FOUND")).status, 404);
  const replay = harness({ cases: { async addMessage() { return { ok: true, caseId: CASE_ID, state: "under_review", revision: 2, replayed: true, deduplicated: false }; } } });
  assert.equal((await replay.handlers.addEvidence(post("/x", { kind: "customer_message", body: "x" }), { caseId: CASE_ID })).status, 200);
});

test("review fixes: the handler invents no message length cap (the library enforces the configured one), the content type must be exactly application/json, and an identity outage is 503, not 'sign in'", async () => {
  const big = harness({ config: { maxJsonBytes: 1_000_000, evidenceLimits: { messageMaxChars: 1_000_000 } } });
  const long = "x".repeat(150_000);
  assert.equal((await big.handlers.addEvidence(post("/x", { kind: "customer_message", body: long }), { caseId: CASE_ID })).status, 201);
  assert.equal((big.calls.message[0] as { input: { body: string } }).input.body.length, 150_000);
  const { handlers, calls } = harness();
  for (const type of ["application/jsonx", "text/plain", "application/json-patch+json", ""]) {
    assert.equal((await handlers.addEvidence(post("/x", { kind: "customer_message", body: "x" }, { "content-type": type }), { caseId: CASE_ID })).status, 400, type);
  }
  assert.equal((await handlers.addEvidence(post("/x", { kind: "customer_message", body: "x" }, { "content-type": "application/json; charset=utf-8" }), { caseId: CASE_ID })).status, 201);
  assert.equal(calls.message.length, 1);
  const outage = harness({ verify: async () => { throw Object.assign(new Error("db"), { code: "unavailable" }); } });
  const refused = await outage.handlers.listCases(get("/api/v1/support/cases"));
  assert.equal(refused.status, 503);
  assert.equal(outage.calls.list.length, 0);
});

// ---- static: route files and import boundaries ------------------------------------------------------------------------------------------------------------------------

const webSrc = new URL("../src/", import.meta.url).pathname;
const walk = (directory: string): string[] => readdirSync(directory).flatMap(name => { const path = join(directory, name); return statSync(path).isDirectory() ? walk(path) : [path]; });

test("route files: exactly the five customer and fifteen staff route files, each forwards to its runtime operations, runs on nodejs and is never cached", () => {
  const base = join(webSrc, "app/api/v1/support");
  const files = walk(base).map(file => relative(base, file)).sort();
  assert.deepEqual(files, [
    "cases/[caseId]/evidence/route.ts", "cases/[caseId]/hold/route.ts", "cases/[caseId]/route.ts", "cases/route.ts", "notices/route.ts",
    "staff/cases/[caseId]/assign/route.ts", "staff/cases/[caseId]/notes/route.ts", "staff/cases/[caseId]/notices/route.ts", "staff/cases/[caseId]/quarantine-decision/route.ts",
    "staff/cases/[caseId]/reconciliation/approve/route.ts", "staff/cases/[caseId]/reconciliation/escalate/route.ts", "staff/cases/[caseId]/reconciliation/propose/route.ts", "staff/cases/[caseId]/reconciliation/route.ts",
    "staff/cases/[caseId]/remedy/dry-run/route.ts", "staff/cases/[caseId]/remedy/route.ts", "staff/cases/[caseId]/route.ts", "staff/cases/[caseId]/transition/route.ts", "staff/cases/[caseId]/vendor-cost/route.ts", "staff/cases/route.ts", "staff/reconciliation/overview/route.ts",
  ]);
  const expected: Record<string, string[]> = { "cases/route.ts": ["openCase", "listCases"], "cases/[caseId]/route.ts": ["readCase"], "cases/[caseId]/evidence/route.ts": ["addEvidence"], "cases/[caseId]/hold/route.ts": ["readHold"], "notices/route.ts": ["listNotices"],
    "staff/reconciliation/overview/route.ts": ["staffReconciliationOverview"], "staff/cases/[caseId]/vendor-cost/route.ts": ["staffReadVendorCost"],
    "staff/cases/route.ts": ["staffInbox"], "staff/cases/[caseId]/route.ts": ["staffReadCase"], "staff/cases/[caseId]/assign/route.ts": ["staffAssign"], "staff/cases/[caseId]/transition/route.ts": ["staffTransition"],
    "staff/cases/[caseId]/notes/route.ts": ["staffAddNote"], "staff/cases/[caseId]/notices/route.ts": ["staffNotices"], "staff/cases/[caseId]/remedy/route.ts": ["staffReadRemedy", "staffAuthorizeRemedy"],
    "staff/cases/[caseId]/remedy/dry-run/route.ts": ["staffDryRunRemedy"], "staff/cases/[caseId]/quarantine-decision/route.ts": ["staffDecideQuarantine"],
    "staff/cases/[caseId]/reconciliation/route.ts": ["staffReadReconciliation"], "staff/cases/[caseId]/reconciliation/propose/route.ts": ["staffProposeReconciliation"],
    "staff/cases/[caseId]/reconciliation/approve/route.ts": ["staffApproveReconciliation"], "staff/cases/[caseId]/reconciliation/escalate/route.ts": ["staffEscalateReconciliation"] };
  for (const [file, operations] of Object.entries(expected)) {
    const source = readFileSync(join(base, file), "utf8");
    assert.match(source, /export const runtime = "nodejs"/); assert.match(source, /export const dynamic = "force-dynamic"/); assert.match(source, /export const revalidate = 0/);
    assert.deepEqual([...source.matchAll(/invokeSupportRoute\("(\w+)"/g)].map(m => m[1]), operations, file);
    assert.doesNotMatch(source, /@vynvori\/db|process\.env|fetch\(/);
  }
});

test("import boundary: only support-runtime.ts and production-staff-runtime.ts import @vynvori/db/support*, the handler module imports no database or provider module and has no retry or outbound call; the key names are documented", () => {
  const offenders = walk(webSrc).filter(file => /\.(ts|tsx)$/.test(file) && /@vynvori\/db\/support/.test(readFileSync(file, "utf8"))).map(file => relative(webSrc, file));
  assert.deepEqual(offenders.sort(), ["server/production-staff-runtime.ts", "server/support-runtime.ts"]); // M5 S8: the staff QA composition root uses the SA2 staff directory and SA10 rate store
  const handler = readFileSync(new URL("../src/support/support-http.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(handler, /@vynvori\/db|from "pg"|process\.env|\bfetch\(|setInterval|setImmediate|\bretry\b|new Date\(|Date\.now/);
  assert.equal((handler.match(/setTimeout\(/g) ?? []).length, 1, "the one body-read deadline");
  const runtime = readFileSync(new URL("../src/server/support-runtime.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(runtime, /setTimeout|setInterval|\bfetch\(/);
  const example = readFileSync(new URL("../../../.env.example", import.meta.url), "utf8");
  for (const key of ["M8A_LIMIT_JSON_MAX_BYTES", "M8A_LIMIT_PAGE_SIZE", "M8A_LIMIT_RATE_CASE_OPEN_WINDOW_SECONDS", "M8A_LIMIT_RATE_CASE_OPEN_MAX", "M8A_LIMIT_RATE_CASE_READ_WINDOW_SECONDS", "M8A_LIMIT_RATE_CASE_READ_MAX"]) assert.ok(example.includes(`# ${key}=`), key);
});
