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
delete env.M4_CATALOG_SEED_FILE; // the S5 section sets it per run; an inherited path must never reach the seed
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

// 1b. M4 S5: the sandbox catalogue seed. It refuses without a file, seeds the SYNTHETIC two-storefront fixture, and a
//     second run with the same file creates nothing (idempotent). The fixture is in the repository, so it seeds only a local Medusa.
const seedScript = path.join("src", "scripts", "seed-sandbox-catalog.ts");
const seedFixture = path.join(cwd, "tests", "commerce-surface", "fixtures", "SYNTHETIC_sandbox-catalog.v1.json");
async function seed(extra) {
  const handle = startProcess(process.execPath, [cli, "exec", seedScript], { cwd, env: { ...env, ...extra } });
  let output = "";
  for (const stream of [handle.child.stdout, handle.child.stderr]) stream.on("data", bytes => { output += bytes; log += bytes; });
  let code;
  try { code = (await Promise.race([handle.completion, new Promise((_, reject) => setTimeout(() => reject(new Error("seed timed out")), 240000))])).code; }
  finally { await stopProcess(handle); }
  const line = (prefix) => { const match = output.split("\n").find(l => l.startsWith(`${prefix} `)); return match ? JSON.parse(match.slice(prefix.length + 1)) : undefined; };
  return { code, report: line("SANDBOX_CATALOG_SEED"), refused: line("SANDBOX_CATALOG_SEED_REFUSED") };
}
const unset = await seed({});
assert.equal(unset.code, 2);
assert.equal(unset.refused?.code, "CATALOG_FILE_NOT_CONFIGURED");
const stagingFixture = await seed({ M2_ENV: "staging", M4_CATALOG_SEED_FILE: seedFixture });
// On a staging-labelled run Medusa's own config refuses to load first (it needs the staging-only settings), so nothing seeds;
// the seed's own refusal of a repository file on staging is unit-tested in apps/medusa/tests/sandbox-catalog-file.test.ts.
assert.notEqual(stagingFixture.code, 0, "a repository fixture never seeds a deployed sandbox");
assert.equal(stagingFixture.report, undefined);
const first = await seed({ M4_CATALOG_SEED_FILE: seedFixture });
const second = await seed({ M4_CATALOG_SEED_FILE: seedFixture });
assert.equal(first.code, 0); assert.equal(second.code, 0);
assert.ok(first.report.created.length > 0 && first.report.synthetic === true);
assert.deepEqual(second.report.created, [], "a second run with the same file creates nothing");
assert.deepEqual(second.report.existing.slice().sort(), first.report.created.filter(entry => !/_link:/.test(entry)).sort());
assert.deepEqual(second.report.storefronts, first.report.storefronts);
const seeded = Object.fromEntries(first.report.storefronts.map(storefront => [storefront.storefrontId, storefront]));
record("s5.seed_refuses_without_file", { code: unset.refused.code, exit: unset.code });
record("s5.seed_refuses_repository_fixture_on_staging", { exit: stagingFixture.code, seeded: false, refusedBy: stagingFixture.refused?.code ?? "Medusa staging config" });
record("s5.seed_is_idempotent", { firstCreated: first.report.created.length, secondCreated: second.report.created.length, sameKeysAndChannels: true });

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

  // Upstream issue #18112: on 2.23.1 the four taxonomy routes, with products expanded, return other channels' products (S1
  // executed this: every route leaked). Since M4 S6 (ADR-0030 D6; founder grant 2026-12-06) the foundation boundary denies them,
  // so the built server can no longer show the leak itself; ADR-0030 requires re-checking upstream at every Medusa upgrade.
  const denied = {};
  for (const [name, route] of [
    ["collection", `/store/collections/${ids.collection}?fields=*products`], ["category", `/store/product-categories/${ids.category}?fields=*products`],
    ["collections_list", "/store/collections?fields=*products"], ["categories_list", "/store/product-categories?fields=*products"],
    ["tags_list", "/store/product-tags?fields=*products"], ["types_list", "/store/product-types?fields=*products"],
  ]) {
    const response = await request(route, { key: a.key });
    assert.equal(response.status, 403, name); assert.equal(response.json?.code, "M2_OPERATION_DISABLED", name);
    assert.equal(response.text.includes(b.product), false, name);
    denied[name] = response.status;
  }
  record("store.issue_18112_routes_denied_by_boundary", { status: denied, upstreamLeak: "reproduced in S1 on 2.23.1; re-check at every Medusa upgrade (ADR-0030)" });
  const regions = await request("/store/regions", { key: a.key });
  record("store.regions_are_not_channel_scoped", { aKeyListsRegionOfB: regions.json.regions.some(region => region.id === b.region) });

  // M4 S5: the seeded catalogue is channel scoped and carries no catalogue price.
  const s5 = { a: seeded.vynvori, b: seeded.memeskins };
  const s5Products = async key => (await request("/store/products?limit=50&fields=id,handle,*variants,+variants.inventory_quantity", { key })).json.products ?? [];
  const [aProducts, bProducts] = [await s5Products(s5.a.publishableKey), await s5Products(s5.b.publishableKey)];
  assert.deepEqual(aProducts.map(p => p.handle), ["synthetic-s5-tee-a"]);
  assert.deepEqual(bProducts.map(p => p.handle), ["synthetic-s5-tee-b"]);
  assert.equal((await request(`/store/products/${bProducts[0].id}`, { key: s5.a.publishableKey })).status, 404);
  assert.equal((await request(`/store/products/${aProducts[0].id}`, { key: s5.b.publishableKey })).status, 404);
  assert.deepEqual(aProducts[0].variants.map(v => [v.sku, v.inventory_quantity]).sort(), [["SYNTHETIC-S5-A-1", 3], ["SYNTHETIC-S5-A-2", 0]]);
  record("s5.store_products_are_channel_scoped", { aSeesOnlyA: true, bSeesOnlyB: true, crossReadStatus: 404 });
  const s5Region = (await request("/store/regions?limit=100", { key: s5.a.publishableKey })).json.regions.find(region => region.name === "SYNTHETIC_S5_REGION_1");
  const priced = await request(`/store/products?handle=synthetic-s5-tee-a&region_id=${s5Region.id}&fields=id,*variants.calculated_price`, { key: s5.a.publishableKey });
  assert.equal(priced.status, 200);
  for (const variant of priced.json.products[0].variants) assert.ok(variant.calculated_price == null || variant.calculated_price.calculated_amount == null, "a seeded variant has no catalogue price");
  record("s5.variants_have_no_catalogue_price", { calculatedPrice: "absent for every seeded variant" });
  const core = startProcess(process.execPath, ["--conditions=react-server", "--import", "tsx", path.join(cwd, probes, "p6-catalog-core.mts")], {
    cwd: root, env: { ...env, M4_PROBE_ORIGIN: `${base}/`, M4_PROBE_KEY_A: s5.a.publishableKey, M4_PROBE_KEY_B: s5.b.publishableKey },
  });
  let coreOutput = "";
  for (const stream of [core.child.stdout, core.child.stderr]) stream.on("data", bytes => { coreOutput += bytes; log += bytes; });
  try { await waitProcess(core, 60000, "p6-catalog-core"); } finally { await stopProcess(core); }
  for (const line of coreOutput.split("\n")) {
    const match = /^PROBE (\S+) (.*)$/.exec(line);
    if (match) { facts.push({ name: match[1], value: JSON.parse(match[2]) }); console.log(line); }
  }
  assert.ok(facts.some(f => f.name === "s5.catalog_core_cannot_read_other_channel"), "the catalogue core probe ran");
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

// 5. Payments P1 (ADR-0029). Append-only section granted by Root on 2026-12-05 for the payments track. It runs the payment-
//    surface facts on a copy of the built server whose config adds a test-only probe provider (pp_vynprobe_probe), in
//    regions us and it, which no section above uses. Facts are asserted inside the probes; any change fails this run.
{
  const { runPaymentsSurface } = await import("../apps/medusa/tests/payments-surface/harness.mjs");
  let paymentsFailure;
  try { facts.push(...await runPaymentsSurface({ env, onLog: text => { log += text; } })); }
  catch (error) { paymentsFailure = error; }
  await fs.writeFile(path.join(evidence, "runtime.log"), log);
  await fs.writeFile(path.join(evidence, "facts.json"), JSON.stringify(facts, null, 1));
  console.log(`Payments-surface facts recorded: ${facts.filter(f => f.name.startsWith("pay.")).length}`);
  if (paymentsFailure) throw paymentsFailure;
}

// 6. M4 S6 (ADR-0030). Append-only section granted by the founder on 2026-12-06. Personalized checkout in-process on the same
//    disposable database: the locked add-line workflow, the completion guard and the fulfilment release guard. The probe uses
//    its own synthetic channel and region and registers test-only settings in its own process; it asserts every fact it prints.
{
  let s6Failure;
  try { await exec("p7-s6-personalization.cjs"); } catch (error) { s6Failure = error; }
  await fs.writeFile(path.join(evidence, "runtime.log"), log);
  await fs.writeFile(path.join(evidence, "facts.json"), JSON.stringify(facts, null, 1));
  console.log(`S6 facts recorded: ${facts.filter(f => f.name.startsWith("s6.")).length}`);
  if (s6Failure) throw s6Failure;
  assert.ok(facts.filter(f => f.name.startsWith("s6.")).length >= 14, "every S6 fact ran");
}

// 7. Payments P4/P5a (ADR-0029). Append-only section granted by Root on 2026-12-06 (overnight run 2). The real ctokens provider
//    on a copy of the built server, against the P3 fake relics in its own process, with the provider input built by the P5a
//    server code. Its own synthetic channel and region (country pa); it asserts every fact it prints.
{
  const { runTenderSurface } = await import("../apps/medusa/tests/payments-surface/tender-harness.mjs");
  let tenderFailure;
  try { facts.push(...await runTenderSurface({ env, onLog: text => { log += text; } })); }
  catch (error) { tenderFailure = error; }
  await fs.writeFile(path.join(evidence, "runtime.log"), log);
  await fs.writeFile(path.join(evidence, "facts.json"), JSON.stringify(facts, null, 1));
  console.log(`Payments tender facts recorded: ${facts.filter(f => f.name.startsWith("pay5.")).length}`);
  if (tenderFailure) throw tenderFailure;
  assert.ok(facts.filter(f => f.name.startsWith("pay5.")).length >= 6, "every tender fact ran");
}

// 8. M4 S9 (ADR-0030 D8). Append-only section granted by Root on 2026-12-06 under the founder's delegated go. Signed hints and
//    the service-read routes in-process on the same disposable database: real events through the real subscriber to a loopback
//    stub, the read and changed-orders routes on the real container, and the exact cursor. Test-only keys; every fact is asserted.
{
  let s9Failure;
  try { await exec("p8-s9-events.cjs"); } catch (error) { s9Failure = error; }
  await fs.writeFile(path.join(evidence, "runtime.log"), log);
  await fs.writeFile(path.join(evidence, "facts.json"), JSON.stringify(facts, null, 1));
  console.log(`S9 facts recorded: ${facts.filter(f => f.name.startsWith("s9.")).length}`);
  if (s9Failure) throw s9Failure;
  assert.ok(facts.filter(f => f.name.startsWith("s9.")).length >= 11, "every S9 fact ran");
}

// 9. Payments P6 (ADR-0029 D10, D5). Append-only section granted by Root on 2026-12-06 (overnight run 2). The reconcile pass,
//    the operator refund route and the dispute status of the service read, on a copy of the built server with the real ctokens
//    provider against a fresh fake relics process. Its own synthetic channel and region (country py); every fact is asserted.
{
  const { runTenderSurface } = await import("../apps/medusa/tests/payments-surface/tender-harness.mjs");
  let reconcileFailure;
  try { facts.push(...await runTenderSurface({ env, probe: "reconcile-probes.cjs", onLog: text => { log += text; } })); }
  catch (error) { reconcileFailure = error; }
  await fs.writeFile(path.join(evidence, "runtime.log"), log);
  await fs.writeFile(path.join(evidence, "facts.json"), JSON.stringify(facts, null, 1));
  console.log(`Payments reconcile facts recorded: ${facts.filter(f => f.name.startsWith("pay6.")).length}`);
  if (reconcileFailure) throw reconcileFailure;
  assert.ok(facts.filter(f => f.name.startsWith("pay6.")).length >= 7, "every reconcile fact ran");
}

// 10. M4 S11b (ADR-0030 D15). Append-only section granted by Root on 2026-12-06 under the founder's delegated go. The delivery-
//     option read in-process on the same disposable database: the route's own mapping over Medusa's real list workflow, channel
//     scoping, and that a listed option sets exactly the amount it showed. Its own synthetic channels (ec, bo); every fact is asserted.
{
  let s11bFailure;
  try { await exec("p10-s11b-shipping-options.cjs"); } catch (error) { s11bFailure = error; }
  await fs.writeFile(path.join(evidence, "runtime.log"), log);
  await fs.writeFile(path.join(evidence, "facts.json"), JSON.stringify(facts, null, 1));
  console.log(`S11b facts recorded: ${facts.filter(f => f.name.startsWith("s11b.")).length}`);
  if (s11bFailure) throw s11bFailure;
  assert.ok(facts.filter(f => f.name.startsWith("s11b.")).length >= 4, "every S11b fact ran");
}

// 11. M4 S11c (ADR-0030). Append-only section granted by Root on 2026-12-06 under the founder's delegated go (S11b grants).
//     The confirmed-total check and the order-by-cart read run inside the section 6 probe (p7), at the one point where a guarded
//     cart completes; this section asserts that every S11c fact was printed there. No new process or database state.
{
  console.log(`S11c facts recorded: ${facts.filter(f => f.name.startsWith("s11c.")).length}`);
  assert.ok(facts.filter(f => f.name.startsWith("s11c.")).length >= 3, "every S11c fact ran");
}

// 12. M4 S11b-2 (ADR-0030 D15). Append-only section under Root's S11b grant (2026-12-06 18:35Z) and the summary-step approval
//     (19:09Z). The cart summary is read in the section 6 probe (p7) through the summary route's own mapping over Medusa's cart, and
//     its total is the one that completion then accepts; this section asserts that fact was printed there. No new process or state.
{
  console.log(`S11b-2 facts recorded: ${facts.filter(f => f.name.startsWith("s11b2.")).length}`);
  assert.ok(facts.filter(f => f.name.startsWith("s11b2.")).length >= 1, "every S11b-2 fact ran");
}

// 13. Payments P8 (ADR-0029). Append-only section granted by Root on 2026-12-06 (22:52Z). The payments acceptance facts: both REAL
//     providers on a copy of the built server, on two brands (synthetic channels fj and ws): vynvori-stripe over an in-process fake
//     Stripe transport (test mode; no key is real) and ctokens against a fresh fake relics process. Card and ctokens orders, replay,
//     an open card confirmation, card and ctokens refunds through the operator route, webhook service filtering and one clean
//     reconcile pass. Every fact is asserted.
{
  const { runTenderSurface } = await import("../apps/medusa/tests/payments-surface/tender-harness.mjs");
  let acceptanceFailure;
  try { facts.push(...await runTenderSurface({ env, probe: "acceptance-probes.cjs", card: true, onLog: text => { log += text; } })); }
  catch (error) { acceptanceFailure = error; }
  await fs.writeFile(path.join(evidence, "runtime.log"), log);
  await fs.writeFile(path.join(evidence, "facts.json"), JSON.stringify(facts, null, 1));
  console.log(`Payments acceptance facts recorded: ${facts.filter(f => f.name.startsWith("pay8.")).length}`);
  if (acceptanceFailure) throw acceptanceFailure;
  assert.ok(facts.filter(f => f.name.startsWith("pay8.")).length >= 9, "every payments acceptance fact ran");
}

// 14. M5 S12 (ADR-0031 S12 addendum). Append-only section granted by Root on 2026-12-22. The fulfilment sync's Medusa side in-process on
//     the same disposable database: signed release, ship and deliver commands through Medusa's own workflows, the order lock, the undo of
//     a failed fulfilment and the refund case. Its own synthetic channel and region (country cr); every fact is asserted.
{
  let m5s12Failure;
  try { await exec("p14-m5-s12-fulfilment.cjs"); } catch (error) { m5s12Failure = error; }
  await fs.writeFile(path.join(evidence, "runtime.log"), log);
  await fs.writeFile(path.join(evidence, "facts.json"), JSON.stringify(facts, null, 1));
  console.log(`M5 S12 facts recorded: ${facts.filter(f => f.name.startsWith("m5s12.")).length}`);
  if (m5s12Failure) throw m5s12Failure;
  assert.equal(facts.filter(f => f.name.startsWith("m5s12.")).length, 10, "every M5 S12 fact ran");
}
