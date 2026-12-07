import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createSupportRuntime } from "../src/server/support-runtime";
import { NO_LEDGER_PORTS, supportLedgerPorts } from "../src/server/support-ledger-ports";
import { supportHttpHandlers, type SupportCasesPort, type SupportHttpConfig, type SupportLimiterPort, type SupportStaffPort } from "../src/support/support-http";

// M8a SA10d (ADR-0027; founder decision D13 option A): the three ledger-backed support routes. Every value is SYNTHETIC. The ledger reads are ports here; their SQL is proven in
// packages/db (ledger-read-adapters.test.ts). These tests prove what the HTTP layer adds: allow-lists, the actor and owner being only the verified session, fixed refusals, closed by default.
const ORIGIN = "https://staging.vynvori.com";
const STAFF = "00000000-0000-4000-8000-0000000000b1", OWNER = "00000000-0000-4000-8000-0000000000a1", OTHER = "00000000-0000-4000-8000-0000000000a2";
const CASE_ID = "00000000-0000-4000-8000-0000000000c1";
const TOKEN = "A".repeat(43);
const cookie = `__Host-vynvori_session=${TOKEN}; __Host-vynvori_csrf=${"B".repeat(43)}`;
const get = (path: string, headers: Record<string, string> = { cookie }) => new Request(ORIGIN + path, { headers });
type Body = { error: { code: string }; hold: Record<string, unknown>; overview: { held: Record<string, unknown>[]; truncated: boolean }; vendorCost: { caseId: string; lines: Record<string, unknown>[] } };
const json = async (response: Response) => (await response.json()) as Body;
const code = async (response: Response) => (await json(response)).error.code;
const P = { caseId: CASE_ID };

function harness(over: { holdView?: SupportCasesPort["holdView"] | null; overview?: SupportStaffPort["overview"] | null; vendorCost?: SupportStaffPort["vendorCost"] | null; userId?: string; rates?: SupportHttpConfig["rates"] } = {}) {
  const calls = { limiter: [] as string[], hold: [] as unknown[][], overview: [] as Record<string, unknown>[], cost: [] as Record<string, unknown>[] };
  const holdView: SupportCasesPort["holdView"] = async (...args) => { calls.hold.push(args); return { ok: true, view: { caseId: CASE_ID, status: "open", heldUnits: 40, settledUnits: 0, releasedUnits: 0, ...{ staffNote: "leak", vendorCost: 7 } } }; };
  const overview: SupportStaffPort["overview"] = async input => { calls.overview.push(input); return { ok: true, overview: { held: [{ reservationId: CASE_ID, operationId: "op-1", userId: OTHER, orphanClass: "hold_present" } as never], truncated: false } }; };
  const vendorCost: SupportStaffPort["vendorCost"] = async input => { calls.cost.push(input); return { ok: true, lines: [{ evidenceKind: "usage", evidenceRef: "usage-1", amountUsdMicros: 1200, recordedAt: "2026-12-07T00:00:00.000Z", providerAccount: "leak" } as never] }; };
  const cases = { holdView: over.holdView === null ? undefined : over.holdView ?? holdView } as unknown as SupportCasesPort;
  const staff = { overview: over.overview === null ? undefined : over.overview ?? overview, vendorCost: over.vendorCost === null ? undefined : over.vendorCost ?? vendorCost } as unknown as SupportStaffPort;
  const limiter: SupportLimiterPort = { async consume(input) { calls.limiter.push(input.operation); return true; } };
  const config: SupportHttpConfig = { gateOpen: true, appOrigin: ORIGIN, storefrontId: "vynvori", maxJsonBytes: 4096, pageSizeMax: 20,
    rates: over.rates ?? { CASE_READ: { windowSeconds: 60, max: 30 }, STAFF_READ: { windowSeconds: 60, max: 30 } }, evidenceLimits: {} };
  const sessions = { async verify(secret: string) { if (secret !== TOKEN) throw new Error("no session"); return { userId: over.userId ?? STAFF }; } };
  return { calls, handlers: supportHttpHandlers(config, { sessions, cases, limiter, staff }) };
}

test("closed by default: the three ledger routes answer 503 SUPPORT_DISABLED with the closed runtime", async () => {
  const handlers = createSupportRuntime({});
  for (const operation of ["readHold", "staffReconciliationOverview", "staffReadVendorCost"] as const) {
    const response = await handlers[operation](get("/x?olderThan=2026-12-07T00:00:00Z"), P);
    assert.equal(response.status, 503, operation);
    assert.equal(await code(response), "SUPPORT_DISABLED", operation);
  }
});

test("customer hold view: owner is only the session; an allow-list of five fields; foreign or non-hold case is the same 404; CASE_READ rate", async () => {
  const { handlers, calls } = harness({ userId: OWNER });
  const response = await handlers.readHold(get(`/api/v1/support/cases/${CASE_ID}/hold`), P);
  assert.equal(response.status, 200);
  assert.deepEqual((await json(response)).hold, { caseId: CASE_ID, status: "open", heldUnits: 40, settledUnits: 0, releasedUnits: 0 });
  assert.deepEqual(calls.hold, [[OWNER, CASE_ID]]);
  assert.deepEqual(calls.limiter, ["CASE_READ"]);
  assert.match(response.headers.get("cache-control") ?? "", /no-store/);
  const foreign = harness({ holdView: async () => ({ ok: false, code: "NOT_FOUND" }) });
  const notFound = await foreign.handlers.readHold(get("/x"), P);
  assert.equal(notFound.status, 404);
  assert.equal(await code(notFound), "SUPPORT_NOT_FOUND");
  assert.equal((await harness().handlers.readHold(get("/x"), { caseId: "not-a-uuid" })).status, 404);
  assert.equal((await harness().handlers.readHold(get("/x", {}), P)).status, 401);
});

test("customer hold view: port absent is NOT_CONFIGURED, an unknown status or another case id is a plain 503, a refusal code is not echoed", async () => {
  const absent = harness({ holdView: null });
  const response = await absent.handlers.readHold(get("/x"), P);
  assert.equal(response.status, 503);
  assert.equal(await code(response), "SUPPORT_NOT_CONFIGURED");
  const weird = await harness({ holdView: async () => ({ ok: true, view: { caseId: CASE_ID, status: "mystery", heldUnits: 1, settledUnits: 0, releasedUnits: 0 } }) }).handlers.readHold(get("/x"), P);
  assert.equal(weird.status, 503);
  const wrongCase = await harness({ holdView: async () => ({ ok: true, view: { caseId: OTHER, status: "open", heldUnits: 1, settledUnits: 0, releasedUnits: 0 } }) }).handlers.readHold(get("/x"), P);
  assert.equal(wrongCase.status, 503);
  const refused = await harness({ holdView: async () => ({ ok: false, code: "DENIED" }) }).handlers.readHold(get("/x"), P);
  assert.equal(refused.status, 503);
  assert.doesNotMatch(JSON.stringify(await json(refused)), /DENIED/);
  assert.equal((await harness({ rates: {} }).handlers.readHold(get("/x"), P)).status, 503);
});

test("staff overview: the cut-off is required and strict; the actor is only the session; ids only; STAFF_READ rate; cross-site and prefetch are refused", async () => {
  const { handlers, calls } = harness();
  const ok = await handlers.staffReconciliationOverview(get("/api/v1/support/staff/reconciliation/overview?olderThan=2026-12-07T00:00:00Z"));
  assert.equal(ok.status, 200);
  const body = await json(ok);
  assert.deepEqual(body.overview, { held: [{ reservationId: CASE_ID, operationId: "op-1" }], truncated: false });
  assert.equal(calls.overview.length, 1);
  assert.deepEqual(calls.overview[0], { actorProfileId: STAFF, storefrontId: "vynvori", correlationId: calls.overview[0]!.correlationId, olderThan: "2026-12-07T00:00:00Z" });
  assert.deepEqual(calls.limiter, ["STAFF_READ"]);
  for (const bad of ["", "?olderThan=", "?olderThan=yesterday", "?olderThan=2026-12-07", "?olderThan=2026-12-07T00:00:00+02:00", "?olderThan=2026-13-45T99:00:00Z", "?olderThan=2026-02-31T00:00:00Z", "?olderThan=2026-12-07T24:00:00Z", "?olderThan=2026-12-07T00:00:00Z&olderThan=2026-12-06T00:00:00Z", "?olderThan=2026-12-07T00:00:00Z&storefrontId=memeskins", "?olderThan=2026-12-07T00:00:00Z&actorProfileId=" + OTHER]) {
    assert.equal((await handlers.staffReconciliationOverview(get("/x" + bad))).status, 400, bad);
  }
  for (const headers of [{ cookie, "sec-fetch-site": "cross-site" }, { cookie, "sec-purpose": "prefetch" }]) {
    assert.equal((await harness().handlers.staffReconciliationOverview(get("/x?olderThan=2026-12-07T00:00:00Z", headers))).status, 403);
  }
  assert.equal((await handlers.staffReconciliationOverview(get("/x?olderThan=2026-12-07T00:00:00Z", {}))).status, 401);
});

test("staff overview: DENIED is 403, an absent finder is NOT_CONFIGURED, a throwing finder is a plain 503", async () => {
  const query = "/x?olderThan=2026-12-07T00:00:00Z";
  const denied = await harness({ overview: async () => ({ ok: false, code: "DENIED" }) }).handlers.staffReconciliationOverview(get(query));
  assert.equal(denied.status, 403);
  const absent = await harness({ overview: null }).handlers.staffReconciliationOverview(get(query));
  assert.equal(absent.status, 503);
  assert.equal(await code(absent), "SUPPORT_NOT_CONFIGURED");
  const quiet = console.error; console.error = () => undefined;
  try {
    const down = await harness({ overview: async () => { throw new Error("ledger down: postgres://secret@host/db"); } }).handlers.staffReconciliationOverview(get(query));
    assert.equal(down.status, 503);
    assert.doesNotMatch(JSON.stringify(await json(down)), /secret|postgres/);
  } finally { console.error = quiet; }
});

test("staff vendor cost: lines are an allow-list; the case id is the path only; no query is accepted; DENIED is 403; absent port is NOT_CONFIGURED", async () => {
  const { handlers, calls } = harness();
  const ok = await handlers.staffReadVendorCost(get(`/api/v1/support/staff/cases/${CASE_ID}/vendor-cost`), P);
  assert.equal(ok.status, 200);
  assert.deepEqual((await json(ok)).vendorCost, { caseId: CASE_ID, lines: [{ evidenceKind: "usage", evidenceRef: "usage-1", amountUsdMicros: 1200, recordedAt: "2026-12-07T00:00:00.000Z" }] });
  assert.equal(calls.cost[0]!.actorProfileId, STAFF);
  assert.equal(calls.cost[0]!.caseId, CASE_ID);
  assert.deepEqual(calls.limiter, ["STAFF_READ"]);
  assert.equal((await handlers.staffReadVendorCost(get("/x?caseId=" + OTHER), P)).status, 400);
  assert.equal((await handlers.staffReadVendorCost(get("/x"), { caseId: "nope" })).status, 404);
  assert.equal((await harness({ vendorCost: async () => ({ ok: false, code: "DENIED" }) }).handlers.staffReadVendorCost(get("/x"), P)).status, 403);
  assert.equal(await code(await harness({ vendorCost: null }).handlers.staffReadVendorCost(get("/x"), P)), "SUPPORT_NOT_CONFIGURED");
  assert.equal((await harness().handlers.staffReadVendorCost(get("/x", { cookie, "sec-fetch-site": "cross-site" }), P)).status, 403);
});

test("the ledger composition is closed per port: unset keys give no ports, one bad or shared role gives none, distinct roles give exactly the configured ports, and there is no evidence source", () => {
  assert.equal(supportLedgerPorts({}), NO_LEDGER_PORTS);
  assert.equal(supportLedgerPorts({ M8A_LEDGER_FINDER_DATABASE_URL: "" }), NO_LEDGER_PORTS);
  const quiet = console.error; console.error = () => undefined;
  try {
    assert.equal(supportLedgerPorts({ M8A_LEDGER_FINDER_DATABASE_URL: "not a url" }), NO_LEDGER_PORTS);
    assert.equal(supportLedgerPorts({ M8A_LEDGER_FINDER_DATABASE_URL: "mysql://a@h/d" }), NO_LEDGER_PORTS);
    assert.equal(supportLedgerPorts({ M8A_LEDGER_FINDER_DATABASE_URL: "postgres://same@h/d?sslmode=require", M8A_LEDGER_COST_DATABASE_URL: "postgres://same@h/d?sslmode=require" }), NO_LEDGER_PORTS);
    assert.equal(supportLedgerPorts({ M8A_LEDGER_FINDER_DATABASE_URL: "postgres://f@remote.example/d" }), NO_LEDGER_PORTS, "a remote host without TLS is refused");
  } finally { console.error = quiet; }
  const only = supportLedgerPorts({ M8A_LEDGER_COST_DATABASE_URL: "postgres://cost_reader:pw@127.0.0.1:1/d" });
  assert.ok(only.cost !== undefined && only.finder === undefined && only.amounts === undefined);
  const all = supportLedgerPorts({ M8A_LEDGER_FINDER_DATABASE_URL: "postgres://finder_reader@127.0.0.1:1/d", M8A_LEDGER_COST_DATABASE_URL: "postgres://cost_reader@127.0.0.1:1/d", M8A_LEDGER_AMOUNTS_DATABASE_URL: "postgres://amounts_reader@127.0.0.1:1/d" });
  assert.ok(all.finder !== undefined && all.cost !== undefined && all.amounts !== undefined);
  assert.equal(all.providerEvidence, undefined, "no provider-outcome evidence source exists");
});

test("static: the runtime imports no ledger module, reaches the ledger only through the composition file, and the handler module imports no database module", () => {
  const runtime = readFileSync(new URL("../src/server/support-runtime.ts", import.meta.url), "utf8");
  assert.doesNotMatch(runtime, /@vynvori\/db\/ledger|vynvori_ledger/);
  assert.match(runtime, /from "\.\/support-ledger-ports"/);
  assert.equal([...runtime.matchAll(/providerEvidence/g)].length >= 3, true, "propose and approve are given the composition's evidence port (absent today)");
  assert.doesNotMatch(runtime, /providerEvidence:\s*(?!\s)[^\s,}]/, "no inline evidence port is invented in the runtime");
  const http = readFileSync(new URL("../src/support/support-http.ts", import.meta.url), "utf8");
  assert.doesNotMatch(http, /@vynvori\/db|vynvori_ledger/);
});
