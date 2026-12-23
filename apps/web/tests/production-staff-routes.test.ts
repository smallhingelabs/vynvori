import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { type ActivationRow, defaultFlagDeps, type FlagDeps } from "@vynvori/shared/flags";
import { flagRegistry } from "../../../packages/shared/src/flags/registry";
import {
  createProductionStaffRuntime, parseAssertionKeys, parseServiceToken, parseStaffRates, productionStaffConfig, productionStaffGateOpen,
} from "../src/server/production-staff-runtime";

// M5 S8 (ADR-0031 S8 addendum): the staff QA API composition root and route files. Every value here is SYNTHETIC.
const PREVIEW = { VERCEL: "1", VERCEL_ENV: "preview", BRAND: "vynvori" };
const row: ActivationRow = { flag: "production.qa_routes", brand: "vynvori", deployment: "preview", decision: "cmsg_SyntheticFounderDecision0000000000000000001", evidence: ["synthetic"], note: "synthetic" };
const scoped: FlagDeps = {
  ...defaultFlagDeps,
  registry: { ...flagRegistry, "production.qa_routes": { ...flagRegistry["production.qa_routes"], brands: ["vynvori"], deployments: ["preview"], requires: { flags: [], config: [] } } },
  activations: [row],
};
const KEY = Buffer.alloc(32, 7).toString("base64url");
const webSrc = new URL("../src/", import.meta.url).pathname;

test("production.qa_routes is a closed registry flag with no scope; the gate needs the flag AND the staging identity canary and is closed in production and by FLAGS_KILL", () => {
  assert.equal(flagRegistry["production.qa_routes"].brands.length, 0);
  assert.equal(flagRegistry["production.qa_routes"].deployments.length, 0);
  assert.deepEqual(flagRegistry["production.qa_routes"].requires, { flags: ["identity.central_sso"], config: [] });
  assert.equal(productionStaffGateOpen({}), false);
  assert.equal(productionStaffGateOpen(PREVIEW), false);
  assert.equal(productionStaffGateOpen(PREVIEW, scoped), false, "the flag alone is not enough: the staging identity canary must be on");
  assert.equal(productionStaffGateOpen({ ...PREVIEW, VERCEL_ENV: "production" }, scoped), false);
  assert.equal(productionStaffGateOpen({ ...PREVIEW, FLAGS_KILL: "production.qa_routes" }, scoped), false);
});

test("closed by default: every route answers 404 and no database connection is built", async () => {
  const handlers = createProductionStaffRuntime({ ...PREVIEW, M5_QA_SERVICE_TOKEN: "s".repeat(40), M5_QA_STAFF_ASSERTION_KEYS: `k1:${KEY}` });
  const jobId = "11111111-1111-4111-8111-111111111111";
  const cases: [keyof typeof handlers, string, string, Record<string, string>][] = [
    ["queue", "GET", "/api/v1/production/queue?storefront=vynvori", {}], ["job", "GET", `/api/v1/production/${jobId}`, { jobId }],
    ["proof", "GET", `/api/v1/production/${jobId}/proof`, { jobId }], ["qaDecision", "POST", `/api/v1/production/${jobId}/qa-decisions`, { jobId }],
    ["release", "POST", `/api/v1/production/${jobId}/release`, { jobId }], ["placeHold", "POST", "/api/v1/production/holds", {}],
    ["liftHold", "POST", `/api/v1/production/holds/${jobId}/lift`, { holdId: jobId }],
  ];
  for (const [operation, method, path, params] of cases) {
    const response = await handlers[operation](new Request(`https://staging.vynvori.com${path}`, { method, headers: { authorization: `Bearer ${"s".repeat(40)}` } }), params);
    assert.equal(response.status, 404, operation);
  }
});

test("founder values have no default: unset or malformed configuration leaves each value unset", () => {
  const empty = productionStaffConfig({}, true);
  assert.equal(empty.serviceTokenSha256, undefined);
  assert.equal(empty.assertionKeys, undefined);
  assert.equal(empty.assertionMaxLifetimeSeconds, undefined);
  assert.equal(empty.maxJsonBytes, undefined);
  assert.equal(empty.pageSizeMax, undefined);
  assert.equal(empty.requiredApprovals, undefined, "unset threshold: the database rule (one approver) applies");
  assert.deepEqual(empty.rates, {});
  for (const bad of ["short", "x".repeat(31), "has space " + "x".repeat(32), "x".repeat(513)]) assert.equal(parseServiceToken({ M5_QA_SERVICE_TOKEN: bad }), undefined, bad.slice(0, 12));
  assert.equal(parseServiceToken({ M5_QA_SERVICE_TOKEN: "x".repeat(32) })?.byteLength, 32, "kept only as a SHA-256 digest");
  assert.equal(parseAssertionKeys({ M5_QA_STAFF_ASSERTION_KEYS: `k1:${KEY}` })?.get("k1")?.byteLength, 32);
  for (const bad of [`k1:${Buffer.alloc(31, 1).toString("base64url")}`, `k1:${KEY},k1:${KEY}`, `k1:${KEY},broken`, `k1:${KEY}=`, "", `bad key:${KEY}`]) assert.equal(parseAssertionKeys({ M5_QA_STAFF_ASSERTION_KEYS: bad }), undefined, bad.slice(0, 16));
  assert.equal(productionStaffConfig({ M5_QA_REQUIRED_APPROVALS: "2" }, true).requiredApprovals, 2);
  for (const bad of ["0", "3", "two", " 1"]) assert.equal(productionStaffConfig({ M5_QA_REQUIRED_APPROVALS: bad }, true).requiredApprovals, undefined, bad);
  for (const bad of ["0", "-1", "1.5", "86401", "05"]) assert.equal(productionStaffConfig({ M5_QA_STAFF_ASSERTION_MAX_LIFETIME_SECONDS: bad }, true).assertionMaxLifetimeSeconds, undefined, bad);
  assert.deepEqual(parseStaffRates({ M8A_LIMIT_RATE_STAFF_READ_WINDOW_SECONDS: "60", M8A_LIMIT_RATE_STAFF_READ_MAX: "30" }), { STAFF_READ: { windowSeconds: 60, max: 30 } });
  assert.deepEqual(parseStaffRates({ M8A_LIMIT_RATE_STAFF_WRITE_WINDOW_SECONDS: "60" }), {}, "a window alone is not a policy");
});

test("the seven route files only delegate to the composition root, run on Node and are never cached", () => {
  const dir = new URL("../src/app/api/v1/production/", import.meta.url).pathname;
  const walk = (d: string): string[] => readdirSync(d).flatMap(name => { const p = join(d, name); return statSync(p).isDirectory() ? walk(p) : [p]; });
  const routes = walk(dir).map(p => relative(dir, p)).sort();
  assert.deepEqual(routes, ["[jobId]/proof/route.ts", "[jobId]/qa-decisions/route.ts", "[jobId]/release/route.ts", "[jobId]/route.ts", "holds/[holdId]/lift/route.ts", "holds/route.ts", "queue/route.ts"]);
  const expected: Record<string, [string, string]> = {
    "[jobId]/proof/route.ts": ["GET", "proof"], "[jobId]/qa-decisions/route.ts": ["POST", "qaDecision"], "[jobId]/release/route.ts": ["POST", "release"],
    "[jobId]/route.ts": ["GET", "job"], "holds/[holdId]/lift/route.ts": ["POST", "liftHold"], "holds/route.ts": ["POST", "placeHold"], "queue/route.ts": ["GET", "queue"],
  };
  for (const route of routes) {
    const source = readFileSync(join(dir, route), "utf8");
    const imports = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map(m => m[1]);
    assert.deepEqual(imports, ["@/server/production-staff-runtime"], route);
    assert.match(source, /export const runtime = "nodejs";/, route);
    assert.match(source, /export const dynamic = "force-dynamic";/, route);
    assert.match(source, /export const revalidate = 0;/, route);
    const [method, operation] = expected[route]!;
    assert.match(source, new RegExp(`export async function ${method}\\(`), route);
    assert.match(source, new RegExp(`invokeProductionStaffRoute\\("${operation}"`), route);
    assert.equal([...source.matchAll(/export async function (GET|POST|PUT|PATCH|DELETE)/g)].length, 1, `${route}: one method only`);
  }
});

test("import boundary: only the staff composition root imports the production QA, hold and staff modules; it builds no connection of its own and wires no step-up or rights source", () => {
  const walk = (d: string): string[] => readdirSync(d).flatMap(name => { const p = join(d, name); return statSync(p).isDirectory() ? walk(p) : [p]; });
  const offenders = walk(webSrc).filter(file => /\.(ts|tsx)$/.test(file) && /@vynvori\/db\/production-(staff|qa|holds)|@vynvori\/commerce\/production-http/.test(readFileSync(file, "utf8"))).map(file => relative(webSrc, file));
  assert.deepEqual(offenders, ["server/production-staff-runtime.ts"]);
  const runtime = readFileSync(join(webSrc, "server/production-staff-runtime.ts"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(runtime, /new (Pool|Client)\(|from "pg"/, "the identity runtime's pool only");
  assert.doesNotMatch(runtime, /stepUp\s*:/, "no step-up source is wired: every step-up action is denied");
  assert.doesNotMatch(runtime, /rights\s*:/, "no rights port is wired: approvals are refused");
  assert.doesNotMatch(runtime, /\bfetch\(|setInterval|\bretry\b/);
  const example = readFileSync(new URL("../../../.env.example", import.meta.url), "utf8");
  for (const key of ["M5_QA_SERVICE_TOKEN", "M5_QA_STAFF_ASSERTION_KEYS", "M5_QA_STAFF_ASSERTION_MAX_LIFETIME_SECONDS", "M5_QA_JSON_MAX_BYTES", "M5_QA_PAGE_SIZE", "M5_QA_REQUIRED_APPROVALS", "M5_PAYMENT_MAX_AGE_SECONDS"]) {
    assert.match(example, new RegExp(`^# ${key}=(?: #.*)?$`, "m"), `${key} documented as a commented name with no value`);
  }
});
