import test from "node:test";
import assert from "node:assert/strict";
import {
  PRODUCTION_POOL_CAPS, PRODUCTION_TEST_NAMES, assertProductionDisposableTarget, dropProduction, freshProduction, freshProductionPrerequisitesOnly,
  productionDatabaseFor, productionPoolBudget, productionTarget, resolveProductionTestUrl,
} from "./production-fixture";
import { applyProductionMigrations, productionMigrationPlan, PRODUCTION_TEST_DATABASE } from "../src/production-migrations";

// M5 S1: the fixture's own safety rules (always run) and one disposable-database smoke test (skips locally = NOT_RUN; CI db-integration runs it).
const GOOD = "postgres://synthetic:synthetic-local-only@127.0.0.1:5432/vynvori_creative_staging";

test("every M5 test database name passes M4 S8's runner allow-list and differs from every M4 name", () => {
  for (const name of PRODUCTION_TEST_NAMES) {
    assert.match(productionDatabaseFor(name), PRODUCTION_TEST_DATABASE);
    assert.match(productionDatabaseFor(name), /^vynvori_m4_m5_/);
  }
  assert.equal(new Set(PRODUCTION_TEST_NAMES).size, PRODUCTION_TEST_NAMES.length);
});

test("the fixture refuses anything but a loopback synthetic disposable target before any statement", () => {
  const db = productionDatabaseFor("fixture");
  assert.doesNotThrow(() => assertProductionDisposableTarget(GOOD, db));
  for (const bad of [
    "postgres://synthetic:x@db.example.invalid:5432/vynvori_creative_staging", "postgres://postgres:x@127.0.0.1:5432/vynvori_creative_staging",
    "postgres://synthetic:x@127.0.0.1/vynvori_creative_staging", "postgres://synthetic:x@127.0.0.1:6543/vynvori_creative_staging",
    "postgres://synthetic:x@127.0.0.1:5432/vynvori_creative_staging?sslmode=require", "not a url",
  ]) assert.throws(() => assertProductionDisposableTarget(bad, db), /Refusing non-disposable database/, bad.replace(/:\/\/[^@]*@/, "://"));
  assert.throws(() => assertProductionDisposableTarget(GOOD, "vynvori_production"), /Refusing/);
  assert.throws(() => assertProductionDisposableTarget(GOOD, "vynvori_m4_production_test"), /Refusing/, "an M4 database is not an M5 one");
  assert.doesNotThrow(() => assertProductionDisposableTarget(GOOD.replace(":5432", ":6543"), db, { M5_TEST_POSTGRES_PORT_ACK: "6543" }), "an acknowledged local port");
  try { assertProductionDisposableTarget("postgres://synthetic:secret-value@evil.invalid:5432/x", db); } catch (error) { assert.doesNotMatch(String(error), /secret-value/); }
});

test("an absent URL skips unless CI requires Postgres, in which case the file must fail rather than skip", () => {
  assert.deepEqual(resolveProductionTestUrl({}), { url: undefined, required: false, skip: true });
  assert.deepEqual(resolveProductionTestUrl({ CI_REQUIRE_PG_TESTS: "1" }), { url: undefined, required: true, skip: false });
  assert.equal(resolveProductionTestUrl({ M5_TEST_POSTGRES_URL: "a", M2_CREATIVE_DATABASE_URL: "b" }).url, "a");
  assert.equal(resolveProductionTestUrl({ M2_CREATIVE_DATABASE_URL: "b" }).url, "b");
});

test("the connection budget is enforced: the declared peak, never the server's reserved slots", () => {
  assert.deepEqual(PRODUCTION_POOL_CAPS, { concurrency: 30, standard: 5 });
  assert.deepEqual(productionPoolBudget(250, "concurrency"), { max: 30, degraded: false });
  assert.deepEqual(productionPoolBudget(250, "standard"), { max: 5, degraded: false });
  assert.deepEqual(productionPoolBudget(20, "concurrency"), { max: 17, degraded: true });
  assert.deepEqual(productionPoolBudget(2, "standard"), { max: 1, degraded: true });
});

test("production journal: fixture builds a fresh database, applies M4 S8's plan once and re-applies as a no-op", { skip: productionTarget.skip }, async () => {
  assert.ok(productionTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M5_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const database = productionDatabaseFor("fixture"), digest = productionMigrationPlan().digest;
  const bare = await freshProductionPrerequisitesOnly("fixture");
  try {
    assert.equal((await bare.client.query("SELECT to_regnamespace('vynvori_production') AS ns")).rows[0].ns, null, "no production schema before the plan");
    const first = await applyProductionMigrations(bare.client, { database, role: "synthetic", planSha256: digest });
    assert.equal(first.applied, first.total);
    assert.equal((await applyProductionMigrations(bare.client, { database, role: "synthetic", planSha256: digest })).applied, 0);
  } finally { await bare.client.end(); }
  const client = await freshProduction("fixture");
  try {
    const tables = (await client.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'vynvori_production' ORDER BY table_name")).rows.map(row => row.table_name);
    assert.ok(tables.includes("production_jobs") && tables.includes("production_job_transitions"), tables.join(","));
    assert.equal((await client.query("SELECT count(*)::int AS n FROM vynvori_production.production_jobs")).rows[0].n, 0, "no job is seeded");
  } finally { await client.end(); await dropProduction("fixture"); }
});
