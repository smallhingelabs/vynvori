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
const UP2 = () => readFileSync(join(planDir, "0002_bff_limits.sql"), "utf8");
const DOWN2 = () => readFileSync(join(planDir, "rollback/0002_bff_limits.down.sql"), "utf8");
const UP3 = () => readFileSync(join(planDir, "0003_order_intake.sql"), "utf8");
const DOWN3 = () => readFileSync(join(planDir, "rollback/0003_order_intake.down.sql"), "utf8");
const UP4 = () => readFileSync(join(planDir, "0004_reconcile_cursor.sql"), "utf8");
const DOWN4 = () => readFileSync(join(planDir, "rollback/0004_reconcile_cursor.down.sql"), "utf8");
const strip = (sql: string) => sql.replace(/--.*$/gm, "");

// Golden digests: ANY change to plan.json or the pinned SQL forces a visible edit here (the planSha256 argument alone is circular).
const GOLDEN_PLAN_JSON_SHA256 = "cfedbd97e92420832d6dd444e65d4172808878e4ea4de4db4e80b78e3a125fe0";
const GOLDEN_0001_SQL_SHA256 = "9f939d55d4c22b8e180d12d5f043d86540aa8db0d473b1f864a02dbb04ea5b72";
const GOLDEN_0002_SQL_SHA256 = "bb5c49d7d8d0832161c32585c41185d43cc29dc5f261be447ea6862428677a21";
const GOLDEN_0003_SQL_SHA256 = "7873b0619e9819f7150d2af0907e66227a78344ed06588790cf7f84cd9946716";
const GOLDEN_0004_SQL_SHA256 = "f5f1a6ba550e47213ffd17fab111d87bb4c0b682fe21709689e9655ed1de6582";

test("commerce plan loads, pins the reviewed SQL and lists 0001 (S3), 0002 (S7; Root swap 2026-12-06), 0003 (S8 order intake) then 0004 (S9 cursor)", () => {
  const plan = commerceMigrationPlan();
  assert.deepEqual(plan.migrations.map(m => m.file), ["0001_commerce_core.sql", "0002_bff_limits.sql", "0003_order_intake.sql", "0004_reconcile_cursor.sql"]);
  assert.deepEqual(plan.plan.requires, ["vynvori_identity", "vynvori_composition"]);
  assert.equal(plan.plan.purpose, "vynvori-commerce"); assert.equal(plan.plan.journalSchema, "vynvori_commerce_migrations");
  assert.equal(sha(join(planDir, "plan.json")), GOLDEN_PLAN_JSON_SHA256);
  assert.equal(plan.digest, GOLDEN_PLAN_JSON_SHA256);
  assert.equal(sha(join(planDir, "0001_commerce_core.sql")), GOLDEN_0001_SQL_SHA256);
  assert.equal(plan.migrations[0]!.sha256, GOLDEN_0001_SQL_SHA256);
  assert.equal(sha(join(planDir, "0002_bff_limits.sql")), GOLDEN_0002_SQL_SHA256);
  assert.equal(plan.migrations[1]!.sha256, GOLDEN_0002_SQL_SHA256);
  assert.equal(sha(join(planDir, "0003_order_intake.sql")), GOLDEN_0003_SQL_SHA256);
  assert.equal(plan.migrations[2]!.sha256, GOLDEN_0003_SQL_SHA256);
  assert.equal(sha(join(planDir, "0004_reconcile_cursor.sql")), GOLDEN_0004_SQL_SHA256);
  assert.equal(plan.migrations[3]!.sha256, GOLDEN_0004_SQL_SHA256);
});

test("0004 is additive: one cursor table and its guard in vynvori_commerce; no grants, alters, drops, data or lease default", () => {
  const sql = strip(UP4());
  assert.doesNotMatch(sql, /\b(GRANT|REVOKE|DROP|TRUNCATE\s+(TABLE\s+)?vynvori|ALTER|INSERT\s+INTO|DELETE\s+FROM|CREATE\s+(SCHEMA|ROLE|USER|EXTENSION)|SECURITY\s+DEFINER|medusa\w*\.)/i);
  for (const match of sql.matchAll(/CREATE\s+(?:TABLE|FUNCTION|INDEX\s+\w+\s+ON|TRIGGER\s+\w+\s+[\s\S]*?\bON)\s+(\w+)\./gi)) assert.equal(match[1], "vynvori_commerce", match[0]);
  assert.deepEqual([...sql.matchAll(/CREATE TABLE vynvori_commerce\.(\w+)/g)].map(m => m[1]), ["reconcile_cursors"]);
  assert.doesNotMatch(sql, /DEFAULT\s+(now\(\)\s*\+|interval|'\d|\d)/i, "no lease length default");
  assert.match(sql, /never moves backward/);
  assert.match(sql, /reconcile_cursors_no_delete BEFORE DELETE/);
  assert.match(sql, /reconcile_cursors_no_truncate BEFORE TRUNCATE/);
});

test("0004 rollback takes the runner's lock, refuses a later migration or a live lease, and touches only 0004", () => {
  const down = DOWN4();
  assert.match(down, /pg_advisory_xact_lock\(742110, ?5\)/);
  assert.match(down, /refusing rollback: a later commerce migration/);
  assert.match(down, /refusing rollback: a reconciler run holds a live lease/);
  assert.match(down, /DELETE FROM vynvori_commerce_migrations\.applied WHERE file = '0004_reconcile_cursor\.sql'/);
  const drops = [...strip(down).matchAll(/DROP\s+(TABLE|FUNCTION)\s+([\w.]+)/g)].map(m => m[2]);
  assert.deepEqual(drops, ["vynvori_commerce.reconcile_cursors", "vynvori_commerce.check_cursor_update"]);
  assert.doesNotMatch(strip(down), /\bCASCADE\b/);
});

test("0002 is additive: two new vynvori_commerce tables, no grants, alters, drops, data or defaults for any limit", () => {
  const sql = strip(UP2());
  assert.doesNotMatch(sql, /\b(GRANT|REVOKE|DROP|TRUNCATE\s+(TABLE\s+)?vynvori|ALTER|INSERT\s+INTO|DELETE\s+FROM|CREATE\s+(SCHEMA|ROLE|USER|EXTENSION)|SECURITY\s+DEFINER|medusa\w*\.)/i);
  for (const match of sql.matchAll(/CREATE\s+(?:TABLE|FUNCTION|INDEX\s+\w+\s+ON|TRIGGER\s+\w+\s+[\s\S]*?\bON)\s+(\w+)\./gi)) assert.equal(match[1], "vynvori_commerce", match[0]);
  assert.deepEqual([...sql.matchAll(/CREATE TABLE vynvori_commerce\.(\w+)/g)].map(m => m[1]), ["rate_limit_buckets", "bff_idempotency"]);
  assert.doesNotMatch(sql, /DEFAULT\s+(now\(\)\s*\+|interval|'\d|\d)/i, "no window, count or lifetime default");
  assert.match(sql, /BEFORE TRUNCATE ON vynvori_commerce\.bff_idempotency/);
  assert.match(sql, /bff_idempotency_delete BEFORE DELETE/);
  assert.match(sql, /\^\(QUOTE\|CART_WRITE\|CHECKOUT\|READ\):/, "bucket keys are commerce operations by owner uuid only");
});

test("0002 rollback takes the runner's lock, refuses while a later migration or any idempotency row exists, and touches only 0002", () => {
  const down = strip(DOWN2());
  assert.match(down, /pg_advisory_xact_lock\(742110, 5\)/);
  assert.match(down, /refusing rollback: a later commerce migration/);
  assert.match(down, /refusing rollback: idempotency rows exist/);
  assert.doesNotMatch(down, /\b(TRUNCATE|GRANT|UPDATE|CASCADE|DROP\s+SCHEMA)\b/i);
  assert.deepEqual([...down.matchAll(/DELETE\s+FROM\s+([\w.]+)/gi)].map(m => m[1]), ["vynvori_commerce_migrations.applied"], "only its own journal row");
  assert.doesNotMatch(down, /vynvori_(identity|composition|ledger|support)\b/);
  assert.equal((down.match(/\bDO \$rollback\$/g) ?? []).length, 1);
});

test("0003 is additive: four new vynvori_commerce tables, no grants, alters, drops, data, definers, Medusa or ledger", () => {
  const sql = strip(UP3());
  assert.doesNotMatch(sql, /\b(GRANT|REVOKE|DROP|TRUNCATE\s+(TABLE\s+)?vynvori|ALTER|INSERT\s+INTO|DELETE\s+FROM|CREATE\s+(SCHEMA|ROLE|USER|EXTENSION)|SECURITY\s+DEFINER|medusa\w*\.|vynvori_ledger)\b/i, "keywords as whole words: the contract status 'revoked' is data");
  for (const match of sql.matchAll(/CREATE\s+(?:TABLE|FUNCTION|INDEX\s+\w+\s+ON|TRIGGER\s+\w+\s+[\s\S]*?\bON)\s+(\w+)\./gi)) assert.equal(match[1], "vynvori_commerce", match[0]);
  assert.deepEqual([...sql.matchAll(/CREATE TABLE vynvori_commerce\.(\w+)/g)].map(m => m[1]), ["commerce_orders", "commerce_order_events", "digital_entitlements", "reconciliation_findings"]);
  assert.doesNotMatch(sql, /DEFAULT\s+(now\(\)\s*\+|interval|'\d|\d)/i, "no price, amount, lifetime or count default");
  for (const table of ["commerce_orders", "commerce_order_events", "digital_entitlements", "reconciliation_findings"]) assert.match(sql, new RegExp(`BEFORE TRUNCATE ON vynvori_commerce\\.${table}`), table + " truncate");
  assert.match(sql, /commerce_orders_immutable BEFORE UPDATE OR DELETE/);
  assert.match(sql, /commerce_order_events_immutable BEFORE UPDATE OR DELETE/);
  assert.match(sql, /digital_entitlements_no_delete BEFORE DELETE/);
  assert.match(sql, /reconciliation_findings_no_delete BEFORE DELETE/);
});

test("0003 rollback takes the runner's lock, refuses while a later migration or any intake row exists, and touches only 0003", () => {
  const down = strip(DOWN3());
  assert.match(down, /pg_advisory_xact_lock\(742110, 5\)/);
  assert.match(down, /refusing rollback: a later commerce migration/);
  assert.match(down, /refusing rollback: intake rows exist/);
  assert.doesNotMatch(down, /\b(TRUNCATE|GRANT|UPDATE|CASCADE|DROP\s+SCHEMA)\b/i);
  assert.deepEqual([...down.matchAll(/DELETE\s+FROM\s+([\w.]+)/gi)].map(m => m[1]), ["vynvori_commerce_migrations.applied"], "only its own journal row");
  assert.deepEqual([...down.matchAll(/DROP\s+TABLE\s+([\w.]+)/gi)].map(m => m[1]).sort(), ["vynvori_commerce.commerce_order_events", "vynvori_commerce.commerce_orders", "vynvori_commerce.digital_entitlements", "vynvori_commerce.reconciliation_findings"]);
  assert.doesNotMatch(down, /vynvori_(identity|composition|ledger|support|production)\b/);
  assert.equal((down.match(/\bDO \$rollback\$/g) ?? []).length, 1);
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
      assert.deepEqual(await apply(), { applied: 4, total: 4, planSha256: commerceMigrationPlan().digest });
      assert.equal((await apply()).applied, 0);
      const tables = (await q("SELECT table_name FROM information_schema.tables WHERE table_schema='vynvori_commerce' ORDER BY 1")).rows.map(r => r.table_name);
      assert.deepEqual(tables, ["bff_idempotency", "commerce_order_events", "commerce_orders", "commerce_quotes", "digital_entitlements", "integration_inbox", "integration_outbox", "rate_limit_buckets", "reconcile_cursors", "reconciliation_findings"]);
    });
    await t.test("a tampered journal or a journal without its schema is HISTORY_OR_SCHEMA_DRIFT", async () => {
      await q("UPDATE vynvori_commerce_migrations.applied SET sha256=$1 WHERE file='0001_commerce_core.sql'", ["0".repeat(64)]);
      await assert.rejects(apply(), code("HISTORY_OR_SCHEMA_DRIFT"));
      await q("UPDATE vynvori_commerce_migrations.applied SET sha256=$1 WHERE file='0001_commerce_core.sql'", [GOLDEN_0001_SQL_SHA256]);
      await q("ALTER SCHEMA vynvori_commerce_migrations RENAME TO vynvori_commerce_migrations_hidden");
      try { await assert.rejects(apply(), code("HISTORY_OR_SCHEMA_DRIFT"), "schema without journal"); }
      finally { await q("ALTER SCHEMA vynvori_commerce_migrations_hidden RENAME TO vynvori_commerce_migrations"); }
      assert.equal((await apply()).applied, 0);
    });
    await t.test("rollback on an empty schema removes it and its journal; up again passes the drift check", async () => {
      await assert.rejects(q(DOWN()), /later commerce migration/, "0001 down refuses while 0002 is applied");
      await assert.rejects(q(DOWN2()), /later commerce migration/, "0002 down refuses while 0003 is applied");
      await assert.rejects(q(DOWN3()), /later commerce migration/, "0003 down refuses while 0004 is applied");
      await q(DOWN4());
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_commerce_migrations.applied")).rows[0].n, 3, "0004 down removes only its own journal row");
      assert.equal((await q("SELECT to_regclass('vynvori_commerce.reconcile_cursors') AS t")).rows[0].t, null);
      assert.equal((await apply()).applied, 1, "0004 re-applies after its own rollback");
      await q(DOWN4());
      await q(DOWN3());
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_commerce_migrations.applied")).rows[0].n, 2, "0003 down removes only its own journal row");
      assert.equal((await q("SELECT to_regclass('vynvori_commerce.commerce_orders') AS t")).rows[0].t, null);
      assert.equal((await apply()).applied, 2, "0003 and 0004 re-apply after their rollbacks");
      await q(DOWN4());
      await q(DOWN3());
      await q(DOWN2());
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_commerce_migrations.applied")).rows[0].n, 1, "0002 down removes only its own journal row");
      assert.equal((await q("SELECT to_regclass('vynvori_commerce.bff_idempotency') AS t")).rows[0].t, null);
      assert.equal((await apply()).applied, 3, "0002, 0003 and 0004 re-apply after their rollbacks");
      await q(DOWN4());
      await q(DOWN3());
      await q(DOWN2());
      await q(DOWN());
      assert.equal(await exists("vynvori_commerce"), false); assert.equal(await exists("vynvori_commerce_migrations"), false);
      assert.ok(await exists("vynvori_composition") && await exists("vynvori_identity"), "prerequisites untouched");
      assert.equal((await apply()).applied, 4);
    });
    await t.test("the cursor only moves forward, is never removed, and a live lease blocks the 0004 rollback", async () => {
      await q("INSERT INTO vynvori_commerce.reconcile_cursors(stream) VALUES('main')");
      await q("UPDATE vynvori_commerce.reconcile_cursors SET after_updated_at='2026-12-06T10:00:00Z', after_id='order_b' WHERE stream='main'");
      await assert.rejects(q("UPDATE vynvori_commerce.reconcile_cursors SET after_updated_at='2026-12-06T09:00:00Z', after_id='order_z' WHERE stream='main'"), /never moves backward/);
      await assert.rejects(q("UPDATE vynvori_commerce.reconcile_cursors SET after_updated_at='2026-12-06T10:00:00Z', after_id='order_a' WHERE stream='main'"), /never moves backward/, "same time, smaller id");
      await assert.rejects(q("UPDATE vynvori_commerce.reconcile_cursors SET after_updated_at=NULL, after_id=NULL WHERE stream='main'"), /never moves backward/);
      await assert.rejects(q("UPDATE vynvori_commerce.reconcile_cursors SET stream='other' WHERE stream='main'"), /stream never changes/);
      await q("UPDATE vynvori_commerce.reconcile_cursors SET after_updated_at='2026-12-06T10:00:00Z', after_id='order_c' WHERE stream='main'");
      await assert.rejects(q("DELETE FROM vynvori_commerce.reconcile_cursors WHERE stream='main'"));
      await assert.rejects(q("TRUNCATE vynvori_commerce.reconcile_cursors"));
      await assert.rejects(q("INSERT INTO vynvori_commerce.reconcile_cursors(stream, after_updated_at) VALUES('half', now())"), /reconcile_cursors_position/);
      await assert.rejects(q("INSERT INTO vynvori_commerce.reconcile_cursors(stream, lease_token) VALUES('half', gen_random_uuid())"), /reconcile_cursors_lease/);
      await q("UPDATE vynvori_commerce.reconcile_cursors SET lease_token=gen_random_uuid(), lease_until=now() + make_interval(secs => 60) WHERE stream='main'");
      await assert.rejects(q(DOWN4()), /live lease/);
      assert.ok((await q("SELECT to_regclass('vynvori_commerce.reconcile_cursors') AS t")).rows[0].t, "a refused rollback keeps the table");
      await q("UPDATE vynvori_commerce.reconcile_cursors SET lease_token=NULL, lease_until=NULL WHERE stream='main'");
      await q(DOWN4());
      assert.equal((await apply()).applied, 1);
    });
    await t.test("rollback refuses while a later migration is journaled or any commerce row exists", async () => {
      await q("INSERT INTO vynvori_commerce_migrations.applied(file,sha256) VALUES('0005_later.sql',$1)", ["1".repeat(64)]);
      await assert.rejects(q(DOWN4()), /later commerce migration/);
      await assert.rejects(q(DOWN3()), /later commerce migration/);
      await assert.rejects(q(DOWN2()), /later commerce migration/);
      await assert.rejects(q(DOWN()), /later commerce migration/);
      await q("DELETE FROM vynvori_commerce_migrations.applied WHERE file='0005_later.sql'");
      await q(DOWN4());
      const owner = (await q("INSERT INTO vynvori_identity.profiles(id,issuer,subject) VALUES(gen_random_uuid(),'https://synthetic.invalid','s-rollback') RETURNING id")).rows[0].id;
      await q("BEGIN");
      try {
        await q("INSERT INTO vynvori_commerce.reconciliation_findings(id,finding_key,code,medusa_order_id,detail,state) VALUES(gen_random_uuid(),'inbox:x:quarantine','ORDER_MISMATCH','order_x','{}','open')");
        await assert.rejects(q(DOWN3()), /intake rows exist/);
      } finally { await q("ROLLBACK"); }
      await q(DOWN3());
      await q("INSERT INTO vynvori_commerce.bff_idempotency(owner_user_id,operation,idempotency_key,request_sha256,state,claim_token) VALUES($1,'CHECKOUT','key-00000001',$2,'pending',gen_random_uuid())", [owner, "3".repeat(64)]);
      await assert.rejects(q(DOWN2()), /idempotency rows exist/);
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_commerce.bff_idempotency")).rows[0].n, 1, "a refused 0002 rollback drops nothing");
      await q("DELETE FROM vynvori_commerce.bff_idempotency WHERE owner_user_id=$1", [owner]); // a pending claim may be released
      await q(DOWN2());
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
