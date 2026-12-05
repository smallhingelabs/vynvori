import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { applyCommerceMigrations, commerceMigrationPlan, CommerceMigrationError } from "../src/commerce-migrations";
import { assertDisposableTarget, commerceTarget, databaseFor, dropCommerce, freshPrerequisitesOnly, poolBudget, POOL_CAPS, resolveCommerceTestUrl } from "./commerce-fixture";

const planDir = new URL("../commerce-migrations", import.meta.url).pathname;
const code = (c: string) => (e: unknown) => e instanceof CommerceMigrationError && e.code === c;
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const UP = () => readFileSync(join(planDir, "0001_commerce_core.sql"), "utf8");
const DOWN = () => readFileSync(join(planDir, "rollback/0001_commerce_core.down.sql"), "utf8");
const strip = (sql: string) => sql.replace(/--.*$/gm, "");

// Golden digests: ANY change to plan.json or the pinned SQL forces a visible edit here (the planSha256 argument alone is circular).
const GOLDEN_PLAN_JSON_SHA256 = "be475e9f6d924989bac433d6be1898572ec2597901157ed60793d573e36494aa";
const GOLDEN_0001_SQL_SHA256 = "4a586d3b541b5a329e2961a8f5dfd29fc9661e125adcf0db1c3f186350256f63";

test("commerce plan loads, pins the reviewed SQL and lists 0001 only (journal 0001, ADR-0030 S3)", () => {
  const plan = commerceMigrationPlan();
  assert.deepEqual(plan.migrations.map(m => m.file), ["0001_commerce_core.sql"]);
  assert.deepEqual(plan.plan.requires, ["vynvori_identity", "vynvori_composition"]);
  assert.equal(plan.plan.purpose, "vynvori-commerce"); assert.equal(plan.plan.journalSchema, "vynvori_commerce_migrations");
  assert.equal(sha(join(planDir, "plan.json")), GOLDEN_PLAN_JSON_SHA256);
  assert.equal(plan.digest, GOLDEN_PLAN_JSON_SHA256);
  assert.equal(sha(join(planDir, "0001_commerce_core.sql")), GOLDEN_0001_SQL_SHA256);
  assert.equal(plan.migrations[0]!.sha256, GOLDEN_0001_SQL_SHA256);
});

test("0001 is additive and stays in vynvori_commerce: no grants, roles, drops, alters, data, Medusa or edits to other schemas", () => {
  const sql = strip(UP());
  assert.doesNotMatch(sql, /\b(GRANT|REVOKE|DROP|TRUNCATE\s+(TABLE\s+)?vynvori|ALTER|INSERT\s+INTO|DELETE\s+FROM|CREATE\s+(ROLE|USER|EXTENSION)|SECURITY\s+DEFINER|medusa\w*\.)/i);
  for (const match of sql.matchAll(/CREATE\s+(?:TABLE|FUNCTION|INDEX\s+\w+\s+ON|TRIGGER\s+\w+\s+[\s\S]*?\bON)\s+(\w+)\./gi)) assert.equal(match[1], "vynvori_commerce", match[0]);
  assert.match(sql, /^CREATE SCHEMA vynvori_commerce;/m);
  // No business value has a default: no interval, lifetime, lease, retry count or price default in the DDL.
  assert.doesNotMatch(sql, /DEFAULT\s+(now\(\)\s*\+|interval|'\d)/i);
  for (const column of ["unit_price_minor", "expires_at", "lease_until", "quantity"]) assert.doesNotMatch(sql, new RegExp(`\\b${column}\\b[^,\\n]*DEFAULT`, "i"), column);
  // Every table is protected against DELETE and TRUNCATE; quotes are fully immutable.
  for (const table of ["commerce_quotes", "integration_inbox", "integration_outbox"]) {
    assert.match(sql, new RegExp(`BEFORE TRUNCATE ON vynvori_commerce\\.${table}`), table + " truncate");
    assert.match(sql, new RegExp(`BEFORE (UPDATE OR )?DELETE ON vynvori_commerce\\.${table}`), table + " delete");
  }
  assert.match(sql, /commerce_quotes_immutable BEFORE UPDATE OR DELETE/);
});

test("0001 rollback takes the runner's lock, refuses while rows or later migrations exist, drops explicitly and deletes no data", () => {
  const down = strip(DOWN());
  assert.match(down, /pg_advisory_xact_lock\(742110, 5\)/, "lock key 5 (registry, M4)");
  assert.match(down, /refusing rollback: a later commerce migration/);
  assert.match(down, /refusing rollback: commerce rows exist/);
  assert.doesNotMatch(down, /\b(TRUNCATE|DELETE\s+FROM|GRANT|UPDATE)\b/i);
  assert.doesNotMatch(down, /vynvori_(identity|composition|ledger|support)\b/, "never touches another schema");
  const cascades = [...down.matchAll(/DROP\s+SCHEMA\s+(\w+)(\s+CASCADE)?/gi)].map(m => [m[1], !!m[2]]);
  assert.deepEqual(cascades, [["vynvori_commerce", false], ["vynvori_commerce_migrations", true]], "only the journal schema is dropped with CASCADE");
  assert.equal((down.match(/\bDO \$rollback\$/g) ?? []).length, 1, "guard and drops are one statement");
  assert.match(readFileSync(join(import.meta.dirname, "../src/commerce-migrations.ts"), "utf8"), /pg_advisory_xact_lock\(742110,5\)/, "the runner takes the same key");
});

test("plan validation: requires is exactly identity + composition; files unique and strictly increasing; tampering is PLAN_INVALID", () => {
  const variant = (mutate: (plan: Record<string, unknown>) => void) => {
    const dir = mkdtempSync(join(tmpdir(), "commerce-plan-")); cpSync(planDir, dir, { recursive: true });
    const plan = JSON.parse(readFileSync(join(dir, "plan.json"), "utf8")); mutate(plan); writeFileSync(join(dir, "plan.json"), JSON.stringify(plan));
    cpSync(join(dir, "0001_commerce_core.sql"), join(dir, "0002_second_step.sql"));
    return dir;
  };
  const entry = (file: string) => ({ file, sha256: GOLDEN_0001_SQL_SHA256 });
  assert.ok(commerceMigrationPlan(variant(() => undefined)), "baseline copy loads");
  for (const requires of [[], ["vynvori_identity"], ["vynvori_composition", "vynvori_identity"], ["vynvori_identity", "vynvori_composition", "x"]])
    assert.throws(() => commerceMigrationPlan(variant(p => { p["requires"] = requires; })), code("PLAN_INVALID"), JSON.stringify(requires));
  assert.throws(() => commerceMigrationPlan(variant(p => { p["migrations"] = [entry("0001_commerce_core.sql"), entry("0001_commerce_core.sql")]; })), code("PLAN_INVALID"), "duplicate");
  assert.throws(() => commerceMigrationPlan(variant(p => { p["migrations"] = [entry("0002_second_step.sql"), entry("0001_commerce_core.sql")]; })), code("PLAN_INVALID"), "decreasing");
  assert.throws(() => commerceMigrationPlan(variant(p => { p["journalSchema"] = "vynvori_support_migrations"; })), code("PLAN_INVALID"), "shared journal");
  assert.throws(() => commerceMigrationPlan(variant(p => { p["purpose"] = "other"; })), code("PLAN_INVALID"));
  assert.throws(() => commerceMigrationPlan(variant(p => { p["migrations"] = [{ file: "../0001_commerce_core.sql", sha256: GOLDEN_0001_SQL_SHA256 }]; })), code("PLAN_INVALID"), "path escape");
  const tampered = mkdtempSync(join(tmpdir(), "commerce-plan-")); cpSync(planDir, tampered, { recursive: true });
  writeFileSync(join(tampered, "0001_commerce_core.sql"), UP() + "\nCREATE TABLE vynvori_commerce.x();");
  assert.throws(() => commerceMigrationPlan(tampered), code("PLAN_INVALID"));
  assert.throws(() => commerceMigrationPlan(mkdtempSync(join(tmpdir(), "commerce-empty-"))), code("PLAN_INVALID"));
});

test("every non-allow-listed, non-loopback or non-synthetic target is TARGET_REJECTED before any statement", async () => {
  const digest = commerceMigrationPlan().digest;
  const remote = new Client({ host: "db.example.neon.tech", ssl: true }), local = new Client({ host: "127.0.0.1" });
  const base = { role: "synthetic", planSha256: digest };
  for (const database of ["vynvori_creative_staging", "vynvori_medusa_staging", "production", "vynvori_m3_migration_test", "vynvori_m8a_migrations_test", "vynvori_m4__test", "vynvori_m4_x_test; DROP", "vynvori_m4_UPPER_test", "vynvori_m4_ab_test", "vynvori_m4_" + "a".repeat(26) + "_test"]) {
    await assert.rejects(applyCommerceMigrations(remote, { ...base, database }), code("TARGET_REJECTED"), database);
    await assert.rejects(applyCommerceMigrations(local, { ...base, database }), code("TARGET_REJECTED"), database);
  }
  const good = databaseFor("migrations");
  await assert.rejects(applyCommerceMigrations(remote, { ...base, database: good }), code("TARGET_REJECTED"), "non-loopback host");
  await assert.rejects(applyCommerceMigrations(local, { database: good, role: "vynvori_staging_app", planSha256: digest }), code("TARGET_REJECTED"), "non-synthetic role");
  await assert.rejects(applyCommerceMigrations(local, { database: good, role: "synthetic", planSha256: "0".repeat(64) }), code("TARGET_REJECTED"), "wrong plan digest");
  await assert.rejects(applyCommerceMigrations({} as Client, { database: good, ...base }), code("TARGET_REJECTED"), "not a pg Client");
});

test("fixture: URL decision, disposable-target refusal and pool caps", () => {
  assert.deepEqual(resolveCommerceTestUrl({ M4_TEST_POSTGRES_URL: "postgres://a" }), { url: "postgres://a", required: false, skip: false });
  assert.equal(resolveCommerceTestUrl({ M2_CREATIVE_DATABASE_URL: "postgres://b" }).url, "postgres://b");
  assert.deepEqual(resolveCommerceTestUrl({}), { url: undefined, required: false, skip: true });
  assert.deepEqual(resolveCommerceTestUrl({ CI_REQUIRE_PG_TESTS: "1" }), { url: undefined, required: true, skip: false });
  const name = databaseFor("migrations");
  assert.ok(assertDisposableTarget("postgres://synthetic:x@127.0.0.1:5432/postgres", name, {}));
  assert.throws(() => assertDisposableTarget("postgres://synthetic:x@127.0.0.1:5433/postgres", name, {}), /non-disposable/);
  assert.ok(assertDisposableTarget("postgres://synthetic:x@127.0.0.1:5433/postgres", name, { M4_TEST_POSTGRES_PORT_ACK: "5433" }));
  for (const url of ["postgres://synthetic:x@db.neon.tech:5432/postgres", "postgres://postgres:x@127.0.0.1:5432/postgres", "postgres://synthetic:x@localhost:5432/postgres", "postgres://synthetic:x@127.0.0.1:5432/postgres?host=prod", "not a url secret"])
    assert.throws(() => assertDisposableTarget(url, name, {}), (e: unknown) => e instanceof Error && e.message === "Refusing non-disposable database", url);
  for (const bad of ["vynvori_m4_other_test", "vynvori_m8a_migrations_test", "postgres"]) assert.throws(() => assertDisposableTarget("postgres://synthetic:x@127.0.0.1:5432/postgres", bad, {}), /non-disposable/);
  assert.deepEqual({ ...POOL_CAPS }, { concurrency: 60, standard: 5 });
  assert.deepEqual(poolBudget(250, "concurrency"), { max: 60, degraded: false });
  assert.deepEqual(poolBudget(50, "concurrency"), { max: 47, degraded: true });
});

test("commerce journal: prerequisites, apply, replay, drift, rollback guards and up-down-up in disposable PostgreSQL", { skip: commerceTarget.skip }, async t => {
  assert.ok(commerceTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M4_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const { client, database } = await freshPrerequisitesOnly("migrations");
  const apply = () => applyCommerceMigrations(client, { database, role: "synthetic", planSha256: commerceMigrationPlan().digest });
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  const exists = async (schema: string) => !!(await q("SELECT to_regnamespace($1) AS ns", [schema])).rows[0].ns;
  try {
    await t.test("a missing prerequisite schema is PREREQUISITE_MISSING and leaves nothing behind", async () => {
      await q("ALTER SCHEMA vynvori_composition RENAME TO vynvori_composition_hidden");
      try { await assert.rejects(apply(), code("PREREQUISITE_MISSING")); } finally { await q("ALTER SCHEMA vynvori_composition_hidden RENAME TO vynvori_composition"); }
      assert.equal(await exists("vynvori_commerce"), false); assert.equal(await exists("vynvori_commerce_migrations"), false);
    });
    await t.test("apply creates the schema and journal once; replay applies nothing", async () => {
      assert.deepEqual(await apply(), { applied: 1, total: 1, planSha256: commerceMigrationPlan().digest });
      assert.equal((await apply()).applied, 0);
      const tables = (await q("SELECT table_name FROM information_schema.tables WHERE table_schema='vynvori_commerce' ORDER BY 1")).rows.map(r => r.table_name);
      assert.deepEqual(tables, ["commerce_quotes", "integration_inbox", "integration_outbox"]);
    });
    await t.test("a tampered journal or a journal without its schema is HISTORY_OR_SCHEMA_DRIFT", async () => {
      await q("UPDATE vynvori_commerce_migrations.applied SET sha256=$1", ["0".repeat(64)]);
      await assert.rejects(apply(), code("HISTORY_OR_SCHEMA_DRIFT"));
      await q("UPDATE vynvori_commerce_migrations.applied SET sha256=$1", [GOLDEN_0001_SQL_SHA256]);
      await q("ALTER SCHEMA vynvori_commerce_migrations RENAME TO vynvori_commerce_migrations_hidden");
      try { await assert.rejects(apply(), code("HISTORY_OR_SCHEMA_DRIFT"), "schema without journal"); }
      finally { await q("ALTER SCHEMA vynvori_commerce_migrations_hidden RENAME TO vynvori_commerce_migrations"); }
      assert.equal((await apply()).applied, 0);
    });
    await t.test("rollback on an empty schema removes it and its journal; up again passes the drift check", async () => {
      await q(DOWN());
      assert.equal(await exists("vynvori_commerce"), false); assert.equal(await exists("vynvori_commerce_migrations"), false);
      assert.ok(await exists("vynvori_composition") && await exists("vynvori_identity"), "prerequisites untouched");
      assert.equal((await apply()).applied, 1);
    });
    await t.test("rollback refuses while a later migration is journaled or any commerce row exists", async () => {
      await q("INSERT INTO vynvori_commerce_migrations.applied(file,sha256) VALUES('0002_later.sql',$1)", ["1".repeat(64)]);
      await assert.rejects(q(DOWN()), /later commerce migration/);
      await q("DELETE FROM vynvori_commerce_migrations.applied WHERE file='0002_later.sql'");
      await q("INSERT INTO vynvori_commerce.integration_outbox(id,topic,aggregate_id,idempotency_key,payload,payload_sha256) VALUES(gen_random_uuid(),'commerce.test','agg-1','key-00000001','{}',$1)", ["2".repeat(64)]);
      await assert.rejects(q(DOWN()), /commerce rows exist/);
      assert.ok(await exists("vynvori_commerce"), "a refused rollback drops nothing");
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_commerce.integration_outbox")).rows[0].n, 1);
    });
  } finally {
    await client.end();
    await dropCommerce("migrations");
  }
});
