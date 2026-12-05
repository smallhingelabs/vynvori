// M4 S1: executed facts about the Medusa 2.23.1 commerce surface, as a harness the later M4 steps extend.
// Synthetic only: every fixture value is SYNTHETIC_* and lives under apps/medusa/tests/commerce-surface. No product code runs here.
// Needs the same environment as scripts/test-medusa.mjs (built Medusa, a disposable local Postgres, M2_* variables).
// The Medusa database must be disposable: the probes add synthetic regions, channels and orders and do not remove them.
import { startProcess, stopProcess, waitProcess } from "./process-lifecycle.mjs";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const cwd = fileURLToPath(new URL("../apps/medusa", import.meta.url));
const root = fileURLToPath(new URL("..", import.meta.url));
const cli = fileURLToPath(new URL("../node_modules/@medusajs/cli/cli.js", import.meta.url));
const tsc = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url));
const probes = path.join("tests", "commerce-surface", "probes");
const port = 19002;
const evidence = await fs.mkdtemp(path.join(os.tmpdir(), "VYNVORI-M4-commerce-surface-"));
const idsFile = path.join(evidence, "two-channel-ids.json");
const env = {
  ...process.env, NODE_ENV: "test", MEDUSA_DISABLE_TELEMETRY: "true", M2_ENV: "local", PORT: String(port),
  M2_MEDUSA_DATABASE_NAME: "vynvori_medusa_staging",
  M2_MEDUSA_JWT_SECRET: randomBytes(32).toString("hex"), M2_MEDUSA_COOKIE_SECRET: randomBytes(32).toString("hex"),
  M2_MEDUSA_STORE_CORS: "http://localhost:3000", M2_MEDUSA_ADMIN_CORS: `http://localhost:${port}`, M2_MEDUSA_AUTH_CORS: `http://localhost:${port}`,
  M4_PROBE_OUT: idsFile,
};
if (!env.M2_MEDUSA_DATABASE_URL) throw new Error("A disposable local Medusa database is required (M2_MEDUSA_DATABASE_URL)");
await fs.access(path.join(cwd, ".medusa/server/medusa-config.js")).catch(() => { throw new Error("Build Medusa first (npm run build:medusa)"); });

let log = "";
const facts = [];
async function run(args, { cwd: where = cwd, timeout = 240000, label = args.join(" ") } = {}) {
  const handle = startProcess(process.execPath, args, { cwd: where, env });
  let output = "";
  for (const stream of [handle.child.stdout, handle.child.stderr]) stream.on("data", bytes => { output += bytes; log += bytes; });
  try { await waitProcess(handle, timeout, label); }
  finally { await stopProcess(handle); await fs.writeFile(path.join(evidence, "runtime.log"), log); }
  for (const line of output.split("\n")) {
    const match = /^PROBE (\S+) (.*)$/.exec(line);
    if (match) { facts.push({ name: match[1], value: JSON.parse(match[2]) }); console.log(line); }
  }
  return output;
}
const exec = (script, ...args) => run([cli, "exec", path.join(probes, script), ...args], { label: `medusa exec ${script} ${args.join(" ")}`.trim() });
const record = (name, value) => { facts.push({ name, value }); console.log(`PROBE ${name} ${JSON.stringify(value)}`); };

// 1. Workflow-level facts: cart lines and merge rule, hooks, completion, capture, refund, cancel, fulfilment guard, event bus.
await run([cli, "db:migrate"], { label: "medusa db:migrate" });
await exec("p1-cart-order.cjs");
await exec("p2-cancel-fulfil-events.cjs");
await exec("p5-nested-lock.cjs");
await exec("p4-event-restart.cjs", "emit");
await exec("p4-event-restart.cjs", "release"); // a new process: the queued event group must be gone

// 2. Build-layout fact (reconciliation R9): a Medusa source file cannot import a packages/commerce *-core.ts module directly.
//    packages/commerce is an ES module package and apps/medusa compiles to CommonJS, so tsc stops at TS1479. The compiled
//    layout would also move (the output root becomes the repository root), which is why a copied, test-pinned verifier is used.
{
  const dir = path.join(cwd, ".medusa", "m4-core-import-probe");
  await fs.mkdir(dir, { recursive: true });
  const source = path.join(dir, "import-core.ts");
  await fs.writeFile(source, `import { centralEntityId } from ${JSON.stringify(path.join(root, "packages/commerce/src/central-identity-core"))};\nexport const probe = centralEntityId("i", "s");\n`);
  await fs.writeFile(path.join(dir, "tsconfig.json"), JSON.stringify({ extends: "../../tsconfig.json", compilerOptions: { noEmit: true }, include: ["import-core.ts"], exclude: [] }));
  let output = "";
  const handle = startProcess(process.execPath, [tsc, "-p", path.join(dir, "tsconfig.json")], { cwd, env });
  for (const stream of [handle.child.stdout, handle.child.stderr]) stream.on("data", bytes => { output += bytes; });
  await handle.completion;
  await stopProcess(handle);
  await fs.rm(dir, { recursive: true, force: true });
  assert.match(output, /TS1479/, "a direct import of a packages/commerce core module must be rejected by the CommonJS Medusa compiler");
  record("build.direct_import_of_commerce_core_rejected", { code: "TS1479", fallback: "copied, test-pinned verifier" });
}

// 3. Admin extension facts (reconciliation C-10): a custom Admin API route is a file under src/api/admin and is authenticated by
//    Medusa; widgets need the admin build, which VYNVORI disables, and the admin SDK package, which is not installed.
{
  const config = await fs.readFile(path.join(cwd, "medusa-config.ts"), "utf8");
  const adminSdk = await fs.access(path.join(root, "node_modules/@medusajs/admin-sdk")).then(() => true, () => false);
  const adminRoute = await fs.access(path.join(cwd, "src/api/admin/m2-readiness/route.ts")).then(() => true, () => false);
  assert.match(config, /admin:\s*\{\s*disable:\s*true\s*\}/);
  assert.equal(adminRoute, true);
  record("admin.mechanism", { apiRoute: "src/api/admin/<path>/route.ts, native Admin authentication applies", adminBuildDisabled: true, adminSdkInstalled: adminSdk, widgetsNeed: "admin.disable false plus the admin SDK dependency (not granted)" });
}

// 4. HTTP-level facts on the built server: publishable-key context on a custom Store route, the foundation boundary on
//    a custom Store write, channel scoping, and upstream issue #18112 (taxonomy routes with expanded products).
await exec("p3-seed-two-channels.cjs");
const ids = JSON.parse(await fs.readFile(idsFile, "utf8"));
const routeDir = path.join(cwd, ".medusa/server/src/api/store/m4-probe");
await fs.mkdir(routeDir, { recursive: true });
await fs.writeFile(path.join(routeDir, "route.js"), `"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.POST = exports.GET = void 0;
// Test-only route copied into the generated build output (never into src/): it echoes the publishable key context.
const GET = async (req, res) => { res.json({ ctx: req.publishable_key_context ?? null }); };
exports.GET = GET;
const POST = async (_req, res) => { res.json({ wrote: true }); };
exports.POST = POST;
`);
const serverHandle = startProcess(process.execPath, [cli, "start", "--port", String(port)], { cwd: path.join(cwd, ".medusa/server"), env: { ...env, NODE_ENV: "production" } });
for (const stream of [serverHandle.child.stdout, serverHandle.child.stderr]) stream.on("data", bytes => { log += bytes; });
const base = `http://127.0.0.1:${port}`;
async function request(url, { key, method = "GET", body } = {}) {
  const response = await fetch(base + url, { method, signal: AbortSignal.timeout(8000), redirect: "error", headers: { connection: "close", ...(key ? { "x-publishable-api-key": key } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body });
  const text = await response.text();
  let json; try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: response.status, text, json };
}
let failure;
try {
  let ready = false;
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline && !serverHandle.closed) {
    try { ready = (await request("/health")).status === 200; } catch {}
    if (ready) break;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  assert.ok(ready, "Medusa must boot for the HTTP facts");
  const [a, b] = [ids.a, ids.b];

  const context = await request("/store/m4-probe", { key: a.key });
  assert.deepEqual(context.json.ctx.sales_channel_ids, [a.channel]);
  assert.equal(context.json.ctx.key, a.key);
  assert.equal((await request("/store/m4-probe")).status, 400);
  assert.equal((await request("/store/m4-probe", { key: "pk_synthetic_not_a_key" })).status, 400);
  record("store.publishable_key_context", { sales_channel_ids: "exactly the channels linked to the key", missingKeyStatus: 400, unknownKeyStatus: 400 });

  const write = await request("/store/m4-probe", { key: a.key, method: "POST", body: "{}" });
  assert.equal(write.status, 403); assert.equal(write.json.code, "M2_OPERATION_DISABLED");
  record("store.custom_write_route_is_blocked_by_foundation_boundary", { status: write.status, code: write.json.code, consequence: "S6 must replace the blanket Store-write denial with a narrow allowlist" });

  const productIds = async key => ((await request("/store/products?limit=50&fields=id", { key })).json.products ?? []).map(product => product.id);
  assert.deepEqual(await productIds(a.key), [a.product]);
  assert.deepEqual(await productIds(b.key), [b.product]);
  assert.equal((await request(`/store/products/${b.product}`, { key: a.key })).status, 404);
  record("store.products_are_channel_scoped", { aSeesOnlyA: true, bSeesOnlyB: true, aReadingBProductStatus: 404 });

  // Upstream issue #18112: on 2.23.1 the four taxonomy routes, with products expanded, return other channels' products.
  const leaks = {};
  for (const [name, route] of [
    ["collection", `/store/collections/${ids.collection}?fields=*products`], ["category", `/store/product-categories/${ids.category}?fields=*products`],
    ["collections_list", "/store/collections?fields=*products"], ["categories_list", "/store/product-categories?fields=*products"],
    ["tags_list", "/store/product-tags?fields=*products"], ["types_list", "/store/product-types?fields=*products"],
  ]) {
    const response = await request(route, { key: a.key });
    assert.equal(response.status, 200, name);
    leaks[name] = response.text.includes(b.product);
  }
  // Assert the current behaviour: the day this stops being true (an upstream fix), this fails and the ADR must be revisited.
  assert.deepEqual(Object.values(leaks), [true, true, true, true, true, true], "issue #18112 is expected to reproduce on 2.23.1");
  record("store.issue_18112_reproduces_on_2_23_1", { channelAKeyReturnsChannelBProduct: leaks, mitigation: "serve the public catalogue from /store/products only and deny the taxonomy routes in the foundation boundary" });
  const regions = await request("/store/regions", { key: a.key });
  record("store.regions_are_not_channel_scoped", { aKeyListsRegionOfB: regions.json.regions.some(region => region.id === b.region) });
} catch (error) { failure = error; }
finally {
  try {
    await stopProcess(serverHandle);
    await fs.rm(routeDir, { recursive: true, force: true });
    await assert.rejects(request("/health"), "Medusa port must be closed after cleanup");
  } catch (error) { failure = failure ? new AggregateError([failure, error], "assertions and cleanup failed") : error; }
  await fs.writeFile(path.join(evidence, "runtime.log"), log);
  await fs.writeFile(path.join(evidence, "facts.json"), JSON.stringify(facts, null, 1));
  console.log(`Medusa commerce-surface evidence: ${evidence} (${facts.length} facts)`);
}
if (failure) throw failure;
