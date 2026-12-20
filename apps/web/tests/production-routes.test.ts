import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { type ActivationRow, defaultFlagDeps, type FlagDeps } from "@vynvori/shared/flags";
import { findLeakedInternalFields } from "@vynvori/contracts";
import { flagRegistry } from "../../../packages/shared/src/flags/registry";
import { createProductionRuntime, parseProofGrantTtl, productionGateOpen } from "../src/server/production-runtime";
import {
  approvalIdFor, orderHttpHandlers, PROOF_GRANT_HEADER, type ApproveOutcome, type OrderHttpConfig, type OrderJobRow, type OrderProductionPort, type OrderProofGrantPort,
} from "../src/production/production-http";

// M5 S10: the customer order status and proof reapproval routes (ADR-0031 D8, D14). Every value here is SYNTHETIC; no real id, hash, lifetime or customer exists.
const ORIGIN = "https://staging.vynvori.com";
const OWNER = "00000000-0000-4000-8000-0000000000a1";
const JOB = "00000000-0000-4000-8000-0000000000b1", MANIFEST = "00000000-0000-4000-8000-0000000000c1";
const TOKEN = "A".repeat(43), CSRF = "B".repeat(43), GRANT = "G".repeat(43);
const ORDER = "order_01", LINE = "line_01", KEY = "approve-key-0001";
const PROOF = "a".repeat(64);
const AT = "2026-12-20T11:00:00.000Z";
const waiting: OrderJobRow = { jobId: JOB, medusaLineItemId: LINE, state: "needs_customer_reapproval", stateAt: AT, proofManifestId: MANIFEST, humanQaApproved: false, onHold: false };

type Calls = { verify: number; jobs: unknown[]; approve: unknown[]; mint: unknown[]; redeem: unknown[] };
function harness(over: { rows?: readonly OrderJobRow[]; approve?: ApproveOutcome; config?: Partial<OrderHttpConfig>; grants?: Partial<OrderProofGrantPort>; jobs?: OrderProductionPort["jobs"] } = {}) {
  const calls: Calls = { verify: 0, jobs: [], approve: [], mint: [], redeem: [] };
  const rows = over.rows ?? [waiting];
  const production: OrderProductionPort = {
    async jobs(input) { calls.jobs.push(input); return over.jobs ? over.jobs(input) : input.ownerUserId === OWNER && input.medusaOrderId === ORDER && input.storefrontId === "vynvori" ? rows : []; },
    async approve(input) { calls.approve.push(input); return over.approve ?? { ok: true, recorded: true }; },
  };
  const grants: OrderProofGrantPort = {
    async mint(manifestId, owner) { calls.mint.push([manifestId, owner]); return { token: GRANT, expiresAt: new Date("2026-12-20T11:05:00.000Z") }; },
    async redeem(manifestId, owner, token) { calls.redeem.push([manifestId, owner, token]); if (token !== GRANT) throw Object.assign(new Error("x"), { code: "NOT_FOUND" }); return { bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), sha256: PROOF }; },
    ...over.grants,
  };
  const config: OrderHttpConfig = { gateOpen: true, appOrigin: ORIGIN, storefrontId: "vynvori", proofGrantsOpen: true, ...over.config };
  const sessions = { async verify(secret: string) { calls.verify += 1; if (secret !== TOKEN) throw new Error("no session"); return { userId: OWNER }; } };
  return { calls, handlers: orderHttpHandlers(config, { sessions, production, grants, evidence: null }) };
}
const cookies = (session: string | null = TOKEN, csrf: string | null = CSRF) => [session ? `__Host-vynvori_session=${session}` : "", csrf ? `__Host-vynvori_csrf=${csrf}` : ""].filter(Boolean).join("; ");
const PATH = `/api/v1/orders/${ORDER}/lines/${LINE}`;
const params = { id: ORDER, lineId: LINE };
function post(path: string, body: unknown, headers: Record<string, string | null> = {}) {
  const base: Record<string, string> = { origin: ORIGIN, "content-type": "application/json", "x-vynvori-csrf": CSRF, cookie: cookies(), "idempotency-key": KEY, "sec-fetch-site": "same-origin" };
  for (const [name, value] of Object.entries(headers)) { if (value === null) delete base[name]; else base[name] = value; }
  const init: RequestInit = { method: "POST", headers: base };
  if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
  return new Request(ORIGIN + path, init);
}
const get = (path: string, headers: Record<string, string> = { cookie: cookies() }) => new Request(ORIGIN + path, { headers });
const errorCode = async (response: Response) => ((await response.json()) as { error: { code: string } }).error.code;
const approval = (over: Record<string, unknown> = {}) => ({ schemaVersion: "customer-proof-approval.v1", medusaLineItemId: LINE, shownProofSha256: PROOF, decision: "approve", ...over });

// ---- the closed gate -------------------------------------------------------------------------------------------------------------------------------------

test("closed by default: every operation answers 503 ORDER_DISABLED, and the runtime builds without any database, identity or storage service", async () => {
  const handlers = createProductionRuntime({});
  const all = [
    ["status", get(`/api/v1/orders/${ORDER}/status`)], ["mintProofGrant", post(`${PATH}/proof-grants`, undefined)],
    ["readProof", get(`${PATH}/proof`, { cookie: cookies(), [PROOF_GRANT_HEADER]: GRANT })], ["approveProof", post(`${PATH}/proof-approval`, approval())],
  ] as const;
  for (const [operation, request] of all) {
    const response = await handlers[operation](request, params);
    assert.equal(response.status, 503, operation);
    assert.equal(await errorCode(response), "ORDER_DISABLED", operation);
  }
});

test("a closed gate makes no port call at all, even for a request that carries a valid-looking session and every header", async () => {
  let touched = 0;
  const boom = async () => { touched += 1; throw new Error("boundary"); };
  const closed = orderHttpHandlers({ gateOpen: false, appOrigin: "", storefrontId: "vynvori", proofGrantsOpen: false },
    { sessions: { verify: async () => { touched += 1; return { userId: OWNER }; } }, production: { jobs: boom, approve: boom }, grants: { mint: boom, redeem: boom } });
  for (const response of [await closed.status(get("/x"), params), await closed.mintProofGrant(post("/x", undefined), params), await closed.readProof(get("/x"), params), await closed.approveProof(post("/x", approval()), params)]) {
    assert.equal(response.status, 503);
    assert.equal(await errorCode(response), "ORDER_DISABLED");
  }
  assert.equal(touched, 0, "neither the session service nor any production or storage port is consulted");
});

const row1: ActivationRow = { flag: "production.customer_routes", brand: "vynvori", deployment: "preview", decision: "cmsg_SyntheticFounderDecision0000000000000000001", evidence: ["synthetic"], note: "synthetic" };
const scoped: FlagDeps = { ...defaultFlagDeps, registry: { ...flagRegistry, "production.customer_routes": { ...flagRegistry["production.customer_routes"], brands: ["vynvori"], deployments: ["preview"], requires: { flags: [], config: [] } } }, activations: [row1] };
const PREVIEW = { VERCEL: "1", VERCEL_ENV: "preview", BRAND: "vynvori" };

test("production.customer_routes is a closed registry flag with no scope; the gate needs the flag AND the staging identity canary and is closed in production and by FLAGS_KILL", () => {
  assert.equal(flagRegistry["production.customer_routes"].brands.length, 0);
  assert.equal(flagRegistry["production.customer_routes"].deployments.length, 0);
  assert.deepEqual(flagRegistry["production.customer_routes"].requires, { flags: ["identity.central_sso"], config: [] });
  assert.equal(flagRegistry["production.customer_routes"].owner, "M5");
  assert.equal(productionGateOpen({}), false);
  assert.equal(productionGateOpen(PREVIEW), false);
  assert.equal(productionGateOpen(PREVIEW, scoped), false, "the flag alone is not enough: the staging identity canary must be on");
  assert.equal(productionGateOpen({ ...PREVIEW, VERCEL_ENV: "production" }, scoped), false);
  assert.equal(productionGateOpen({ ...PREVIEW, FLAGS_KILL: "production.customer_routes" }, scoped), false);
  assert.equal(flagRegistry["production.print_release"].brands.length, 0, "this step never touches the print release flag");
});

test("the proof grant lifetime has no default: unset, zero, negative, fractional, padded and over-the-ceiling values all leave it undefined", () => {
  assert.equal(parseProofGrantTtl({}), undefined);
  assert.equal(parseProofGrantTtl({ M5_PROOF_GRANT_TTL_SECONDS: "120" }), 120);
  for (const bad of ["0", "-1", "1.5", "abc", "", "86401", " 5", "05", "1e3"]) assert.equal(parseProofGrantTtl({ M5_PROOF_GRANT_TTL_SECONDS: bad }), undefined, JSON.stringify(bad));
});

// ---- order of checks ---------------------------------------------------------------------------------------------------------------------------------------

test("a mutation is refused 403 for a wrong origin, a cross-site fetch or a missing or mismatched CSRF token, before the session service or any port is called", async () => {
  const { handlers, calls } = harness();
  const bad: Record<string, string | null>[] = [{ origin: "https://evil.example" }, { origin: null }, { "sec-fetch-site": "cross-site" }, { "x-vynvori-csrf": null }, { "x-vynvori-csrf": "C".repeat(43) }, { cookie: cookies(TOKEN, null) }];
  for (const headers of bad) {
    for (const [operation, path] of [["approveProof", `${PATH}/proof-approval`], ["mintProofGrant", `${PATH}/proof-grants`]] as const) {
      const response = await handlers[operation](post(path, approval(), headers), params);
      assert.equal(response.status, 403, `${operation} ${JSON.stringify(headers)}`);
    }
  }
  assert.equal(calls.verify, 0);
  assert.equal(calls.jobs.length + calls.approve.length + calls.mint.length, 0);
});

test("a missing, malformed or unverifiable session is 401; an identity outage is 503, never 'sign in'", async () => {
  const { handlers } = harness();
  assert.equal((await handlers.status(get("/x", {}), params)).status, 401);
  assert.equal((await handlers.status(get("/x", { cookie: cookies("short") }), params)).status, 401);
  assert.equal((await handlers.status(get("/x", { cookie: cookies("Z".repeat(43)) }), params)).status, 401);
  const outage = orderHttpHandlers({ gateOpen: true, appOrigin: ORIGIN, storefrontId: "vynvori", proofGrantsOpen: true }, {
    sessions: { verify: async () => { throw Object.assign(new Error("db"), { code: "unavailable" }); } }, production: { jobs: async () => [], approve: async () => ({ ok: false, code: "NOT_FOUND" }) }, grants: {} as never });
  assert.equal((await outage.status(get("/x"), params)).status, 503);
});

// ---- status ---------------------------------------------------------------------------------------------------------------------------------------------------

test("status: the caller's own order is projected to the doc 11 labels with the public shape only; scope comes from the session and the deploy's brand", async () => {
  const { handlers, calls } = harness();
  const response = await handlers.status(get(`/api/v1/orders/${ORDER}/status`), params);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control") ?? "", /no-store/);
  const body = await response.json() as Record<string, unknown>;
  assert.deepEqual(body, {
    schemaVersion: "production-order-status.v1", medusaOrderId: ORDER, storefrontId: "vynvori",
    lines: [{ medusaLineItemId: LINE, label: "Awaiting customer proof approval", proofApprovalPending: true, updatedAt: AT }],
  });
  assert.deepEqual(findLeakedInternalFields(body), []);
  assert.doesNotMatch(JSON.stringify(body), new RegExp(`${MANIFEST}|${JOB}|${PROOF}|proofManifest|sha256|eta`, "i"), "no manifest, job id, hash or ETA leaves the route");
  assert.deepEqual(calls.jobs, [{ ownerUserId: OWNER, medusaOrderId: ORDER, storefrontId: "vynvori" }]);
});

test("status: a foreign order, another brand's order, an unknown order and a malformed id are the same 404", async () => {
  const { handlers } = harness();
  for (const id of ["order_other", "order_01;--", "x".repeat(129), "%00"]) {
    const response = await handlers.status(get(`/api/v1/orders/${id}/status`), { id });
    assert.equal(response.status, 404, id);
    assert.equal(await errorCode(response), "ORDER_NOT_FOUND");
  }
  const otherBrand = harness({ config: { storefrontId: "memeskins" } });
  assert.equal((await otherBrand.handlers.status(get("/x"), params)).status, 404);
});

test("status: a post-release database state reads Support review while no payment evidence is wired (S10), and a QA-pending state reads its own label", async () => {
  for (const state of ["printing", "released_to_partner", "shipped", "delivered"]) {
    const { handlers } = harness({ rows: [{ ...waiting, state, proofManifestId: null, humanQaApproved: true }] });
    const body = await (await handlers.status(get("/x"), params)).json() as { lines: { label: string }[] };
    assert.equal(body.lines[0]?.label, "Support review", `${state}: no payment evidence is wired, so every post-release label fails closed`);
  }
  const { handlers } = harness({ rows: [{ ...waiting, state: "awaiting_human_qa", proofManifestId: null }] });
  assert.equal(((await (await handlers.status(get("/x"), params)).json()) as { lines: { label: string }[] }).lines[0]?.label, "Awaiting human quality approval");
});

test("status: a database failure is 503 and never a guess", async () => {
  const { handlers } = harness({ jobs: async () => { throw new Error("db down"); } });
  const response = await handlers.status(get("/x"), params);
  assert.equal(response.status, 503);
  assert.equal(await errorCode(response), "ORDER_UNAVAILABLE");
});

// ---- proof grant and proof ------------------------------------------------------------------------------------------------------------------------------

test("proof grant: only for the owner's line that waits for the customer; the grant is for the CURRENT proof manifest and the session owner", async () => {
  const { handlers, calls } = harness();
  const response = await handlers.mintProofGrant(post(`${PATH}/proof-grants`, undefined), params);
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { schemaVersion: "proof-grant.v1", token: GRANT, expiresAt: "2026-12-20T11:05:00.000Z" });
  assert.deepEqual(calls.mint, [[MANIFEST, OWNER]]);
  for (const row of [{ ...waiting, state: "awaiting_human_qa", proofManifestId: null }, { ...waiting, state: "approved_for_print", proofManifestId: null }, { ...waiting, proofManifestId: null }, { ...waiting, onHold: true }, { ...waiting, medusaLineItemId: "line_other" }]) {
    const other = harness({ rows: [row] });
    assert.equal((await other.handlers.mintProofGrant(post(`${PATH}/proof-grants`, undefined), params)).status, 404, JSON.stringify(row));
    assert.equal(other.calls.mint.length, 0);
  }
});

test("proof grant: an unset lifetime closes it 503 ORDER_NOT_CONFIGURED only after authentication; the storage-layer CLOSED answer maps the same way", async () => {
  const closed = harness({ config: { proofGrantsOpen: false } });
  assert.equal((await closed.handlers.mintProofGrant(post(`${PATH}/proof-grants`, undefined, { cookie: cookies("Z".repeat(43)) }), params)).status, 401, "an anonymous caller learns nothing about configuration");
  const response = await closed.handlers.mintProofGrant(post(`${PATH}/proof-grants`, undefined), params);
  assert.equal(response.status, 503);
  assert.equal(await errorCode(response), "ORDER_NOT_CONFIGURED");
  assert.equal(closed.calls.mint.length, 0);
  const service = harness({ grants: { async mint() { throw Object.assign(new Error("closed"), { code: "CLOSED" }); } } });
  assert.equal(await errorCode(await service.handlers.mintProofGrant(post(`${PATH}/proof-grants`, undefined), params)), "ORDER_NOT_CONFIGURED");
  const notFound = harness({ grants: { async mint() { throw Object.assign(new Error("x"), { code: "NOT_FOUND" }); } } });
  assert.equal((await notFound.handlers.mintProofGrant(post(`${PATH}/proof-grants`, undefined), params)).status, 404);
});

test("proof read: the grant travels in a header only; the answer is the PNG with no-store, a sandboxing CSP and nosniff; every bad grant is the same 404", async () => {
  const { handlers, calls } = harness();
  const ok = await handlers.readProof(get(`${PATH}/proof`, { cookie: cookies(), [PROOF_GRANT_HEADER]: GRANT }), params);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "image/png");
  assert.match(ok.headers.get("cache-control") ?? "", /no-store/);
  assert.equal(ok.headers.get("x-content-type-options"), "nosniff");
  assert.match(ok.headers.get("content-security-policy") ?? "", /sandbox/);
  assert.deepEqual([...new Uint8Array(await ok.arrayBuffer())], [0x89, 0x50, 0x4e, 0x47]);
  assert.deepEqual(calls.redeem, [[MANIFEST, OWNER, GRANT]]);
  for (const header of [undefined, "short", "H".repeat(43), GRANT + "x"]) {
    const response = await handlers.readProof(get(`${PATH}/proof`, header === undefined ? { cookie: cookies() } : { cookie: cookies(), [PROOF_GRANT_HEADER]: header }), params);
    assert.equal(response.status, 404, String(header));
  }
  // The token is never accepted from the URL.
  assert.equal((await handlers.readProof(get(`${PATH}/proof?grant=${GRANT}&token=${GRANT}`), params)).status, 404);
  assert.equal((await handlers.readProof(get(`${PATH}/proof`, { cookie: cookies(), [PROOF_GRANT_HEADER]: GRANT, "sec-fetch-site": "cross-site" }), params)).status, 403);
  const wrongState = harness({ rows: [{ ...waiting, state: "awaiting_human_qa", proofManifestId: null }] });
  assert.equal((await wrongState.handlers.readProof(get(`${PATH}/proof`, { cookie: cookies(), [PROOF_GRANT_HEADER]: GRANT }), params)).status, 404);
  assert.equal(wrongState.calls.redeem.length, 0, "a proof is never fetched for a line that is not waiting for the customer");
  const storage = harness({ grants: { async redeem() { throw Object.assign(new Error("x"), { code: "STORAGE_UNAVAILABLE" }); } } });
  assert.equal((await storage.handlers.readProof(get(`${PATH}/proof`, { cookie: cookies(), [PROOF_GRANT_HEADER]: GRANT }), params)).status, 503);
});

// ---- approval --------------------------------------------------------------------------------------------------------------------------------------------------

test("approval: the exact proof hash is sent with the session owner and a deterministic approval id; the answer says the job returns to human quality review, never 'approved for print'", async () => {
  const { handlers, calls } = harness();
  const response = await handlers.approveProof(post(`${PATH}/proof-approval`, approval()), params);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { schemaVersion: "customer-proof-approval-result.v1", medusaLineItemId: LINE, recorded: true, label: "Awaiting human quality approval" });
  assert.deepEqual(calls.approve, [{ approvalId: approvalIdFor(OWNER, JOB, KEY), jobId: JOB, ownerUserId: OWNER, proofSha256: PROOF }]);
  assert.match(approvalIdFor(OWNER, JOB, KEY), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(approvalIdFor(OWNER, JOB, KEY), approvalIdFor(OWNER, JOB, KEY), "a retry of the same request is the same approval");
  assert.notEqual(approvalIdFor(OWNER, JOB, KEY), approvalIdFor(OWNER, JOB, "approve-key-0002"));
  assert.notEqual(approvalIdFor(OWNER, JOB, KEY), approvalIdFor("00000000-0000-4000-8000-0000000000a2", JOB, KEY));
});

test("approval: the database outcomes map to fixed answers (stale proof 409, foreign or wrong-state 404, replay 200, key reuse 409, failure 503)", async () => {
  const outcomes: [ApproveOutcome, number, string | null][] = [
    [{ ok: true, recorded: false }, 200, null], [{ ok: false, code: "PROOF_NOT_CURRENT" }, 409, "ORDER_PROOF_HASH_MISMATCH"], [{ ok: false, code: "NOT_FOUND" }, 404, "ORDER_NOT_FOUND"],
    [{ ok: false, code: "IDEMPOTENCY_CONFLICT" }, 409, "ORDER_IDEMPOTENCY_CONFLICT"], [{ ok: false, code: "INVALID" }, 400, "ORDER_INVALID_REQUEST"],
  ];
  for (const [approve, status, code] of outcomes) {
    const { handlers } = harness({ approve });
    const response = await handlers.approveProof(post(`${PATH}/proof-approval`, approval()), params);
    assert.equal(response.status, status, JSON.stringify(approve));
    if (code) assert.equal(await errorCode(response), code);
  }
  const failing = orderHttpHandlers({ gateOpen: true, appOrigin: ORIGIN, storefrontId: "vynvori", proofGrantsOpen: true }, { sessions: { verify: async () => ({ userId: OWNER }) },
    production: { jobs: async () => [waiting], approve: async () => { throw new Error("db"); } }, grants: {} as never });
  assert.equal((await failing.approveProof(post(`${PATH}/proof-approval`, approval()), params)).status, 503);
});

test("approval: an exact retry after the job already moved on replays through the database (the line need not still be waiting); a first approval of the wrong state is the database's 404", async () => {
  const moved = harness({ rows: [{ ...waiting, state: "awaiting_human_qa", proofManifestId: null }], approve: { ok: true, recorded: false } });
  const response = await moved.handlers.approveProof(post(`${PATH}/proof-approval`, approval()), params);
  assert.equal(response.status, 200);
  assert.equal((await response.json() as { recorded: boolean }).recorded, false);
  const wrong = harness({ rows: [{ ...waiting, state: "awaiting_human_qa", proofManifestId: null }], approve: { ok: false, code: "NOT_FOUND" } });
  assert.equal((await wrong.handlers.approveProof(post(`${PATH}/proof-approval`, approval()), params)).status, 404);
  const foreign = harness({ rows: [] });
  assert.equal((await foreign.handlers.approveProof(post(`${PATH}/proof-approval`, approval()), params)).status, 404);
  assert.equal(foreign.calls.approve.length, 0, "a line the caller does not own never reaches the approval command");
});

test("approval: strict body, matching line, required idempotency key and JSON content type; a decline is refused 501 and never stored", async () => {
  const { handlers, calls } = harness();
  const bad: [string, Request][] = [
    ["extra key", post(`${PATH}/proof-approval`, { ...approval(), ownerUserId: OWNER })],
    ["uppercase hash", post(`${PATH}/proof-approval`, approval({ shownProofSha256: "A".repeat(64) }))],
    ["short hash", post(`${PATH}/proof-approval`, approval({ shownProofSha256: "a".repeat(63) }))],
    ["other line", post(`${PATH}/proof-approval`, approval({ medusaLineItemId: "line_other" }))],
    ["wrong schema", post(`${PATH}/proof-approval`, approval({ schemaVersion: "customer-proof-approval.v2" }))],
    ["unknown decision", post(`${PATH}/proof-approval`, approval({ decision: "maybe" }))],
    ["not json", post(`${PATH}/proof-approval`, "{")],
    ["array", post(`${PATH}/proof-approval`, [approval()])],
    ["no key", post(`${PATH}/proof-approval`, approval(), { "idempotency-key": null })],
    ["short key", post(`${PATH}/proof-approval`, approval(), { "idempotency-key": "short" })],
    ["text type", post(`${PATH}/proof-approval`, approval(), { "content-type": "text/plain" })],
  ];
  for (const [name, request] of bad) assert.equal((await handlers.approveProof(request, params)).status, 400, name);
  assert.equal((await handlers.approveProof(post(`${PATH}/proof-approval`, "x".repeat(5000)), params)).status, 413);
  const decline = await handlers.approveProof(post(`${PATH}/proof-approval`, approval({ decision: "decline" })), params);
  assert.equal(decline.status, 501);
  assert.equal(await errorCode(decline), "ORDER_DECLINE_UNAVAILABLE");
  assert.equal(calls.approve.length, 0, "no refused request reaches the approval command");
});

// ---- static ---------------------------------------------------------------------------------------------------------------------------------------------------

const walk = (directory: string): string[] => readdirSync(directory).flatMap(name => { const path = join(directory, name); return statSync(path).isDirectory() ? walk(path) : [path]; });
const SRC = new URL("../src", import.meta.url).pathname;
const ORDERS_API = join("app", "api", "v1", "orders");

test("isolation: only the gated runtime imports production database modules; the HTTP boundary imports none; no route reads the environment or a brand", () => {
  const files = walk(SRC).filter(file => /\.(ts|tsx)$/.test(file));
  const importers = files.filter(file => /@vynvori\/db\/production/.test(readFileSync(file, "utf8"))).map(file => relative(SRC, file));
  assert.deepEqual(importers, ["server/production-runtime.ts"]);
  const http = readFileSync(join(SRC, "production/production-http.ts"), "utf8");
  assert.doesNotMatch(http, /@vynvori\/db\//);
  assert.doesNotMatch(http, /process\.env/);
  const routes = files.filter(file => file.includes(ORDERS_API));
  assert.equal(routes.length, 4, "four order routes and no more");
  for (const route of routes) {
    const source = readFileSync(route, "utf8");
    assert.match(source, /invokeOrderRoute/, relative(SRC, route));
    assert.doesNotMatch(source, /process\.env|@vynvori\/db|activeBrand/, relative(SRC, route));
  }
});

test("no part of the customer boundary names a print master, a partner or a staff field (source scan)", () => {
  const http = readFileSync(join(SRC, "production/production-http.ts"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(http, /master|partner|evidence_ref|evidenceRef|actor_user|staff/i);
});
