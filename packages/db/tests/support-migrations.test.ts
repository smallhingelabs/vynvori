import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { applySupportMigrations, supportMigrationPlan, SupportMigrationError } from "../src/support-migrations";
import { assertDisposableTarget, assertServerIsDisposableSynthetic, databaseFor, dropSupport, freshSupport, poolBudget, POOL_CAPS, resolveSupportTestUrl, supportPool, supportTarget } from "./support-fixture";

const planDir = new URL("../support-migrations", import.meta.url).pathname;
const code = (c: string) => (e: unknown) => e instanceof SupportMigrationError && e.code === c;

test("support plan loads, pins the reviewed SQL and lists 0001 (schema), 0002 (staff grants, SA2), 0003 (cases, SA3), 0004 (policy versions, SA4), 0005 (notifications, SA5), 0006 (reconciliation, SA7), 0007 (remedies, SA8) and 0008 (quarantine decisions, SA9)", () => {
  const plan = supportMigrationPlan();
  assert.deepEqual(plan.migrations.map(m => m.file), ["0001_support_schema.sql", "0002_staff_grants.sql", "0003_cases.sql", "0004_policy_versions.sql", "0005_notifications.sql", "0006_reconciliation.sql", "0007_remedies.sql", "0008_quarantine_releases.sql", "0009_remedies_hardening.sql", "0010_rate_limits.sql"]);
  assert.match(plan.digest, /^[a-f0-9]{64}$/); assert.deepEqual(plan.plan.requires, ["vynvori_identity"]);
  assert.equal(plan.plan.purpose, "vynvori-support"); assert.equal(plan.plan.journalSchema, "vynvori_support_migrations");
});

// Golden digests: ANY change to plan.json or the pinned SQL forces a visible edit here (the planSha256 argument alone is circular).
const GOLDEN_PLAN_JSON_SHA256 = "6fcdcf16eb33f8a6ec0ce45d7c01364a548fa399c8bb9f8e6573b13be6823784";
const GOLDEN_0001_SQL_SHA256 = "0dcdd51094fd10e01e587a3cd68db311e9a723a68c8d91a3748bedc8c08edf8d";
const GOLDEN_0002_SQL_SHA256 = "9d968ea7baac1a98955c86d46dc9a6d63e35b73cbc87fc091baaf6e44e255333";
const GOLDEN_0003_SQL_SHA256 = "e7dccdaac7fbfd440d34e89f65163fe2fc5df025fef138f4b6d6617f97124a88";
const GOLDEN_0004_SQL_SHA256 = "00b9e7a9490d172c0424b44b5e8902bdabc5c735dd34ac8f09d7aacd2519250e";
const GOLDEN_0005_SQL_SHA256 = "4f15dd9871b3519b1320e57f7b3ed17d0f0d0687efe5b384b70947e0fcaa5565";
const GOLDEN_0006_SQL_SHA256 = "d4a06bf9de59aa732f75e2b346efa5530191a74ed5afb318b4fa420896072f12";
const GOLDEN_0007_SQL_SHA256 = "3f260a40ace63e4c470ef30a31fa5c62da03f6557cef8a691430566e4a7c3a45";
const GOLDEN_0008_SQL_SHA256 = "5f724526aa90752cb3dc2af1c231f10c8ec2558c40b6b878617ae0dbba4dd7fc";
const GOLDEN_0009_SQL_SHA256 = "ad1e1b8dcfb56613df6e60122610c14f16f75dcb8381a0b4089d088a035fa2f9";
const GOLDEN_0010_SQL_SHA256 = "192a36afe92b6333eb3d9da23d26378719b2aa7efcc16420e9d45fb26cd6d1cb";
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
test("golden digests pin plan.json and 0001 independently of the loader", () => {
  assert.equal(sha(join(planDir, "plan.json")), GOLDEN_PLAN_JSON_SHA256);
  assert.equal(sha(join(planDir, "0001_support_schema.sql")), GOLDEN_0001_SQL_SHA256);
  assert.equal(supportMigrationPlan().digest, GOLDEN_PLAN_JSON_SHA256);
  assert.equal(sha(join(planDir, "0002_staff_grants.sql")), GOLDEN_0002_SQL_SHA256);
  assert.equal(supportMigrationPlan().migrations[0]!.sha256, GOLDEN_0001_SQL_SHA256);
  assert.equal(supportMigrationPlan().migrations[1]!.sha256, GOLDEN_0002_SQL_SHA256);
  assert.equal(sha(join(planDir, "0003_cases.sql")), GOLDEN_0003_SQL_SHA256);
  assert.equal(supportMigrationPlan().migrations[2]!.sha256, GOLDEN_0003_SQL_SHA256);
  assert.equal(sha(join(planDir, "0004_policy_versions.sql")), GOLDEN_0004_SQL_SHA256);
  assert.equal(supportMigrationPlan().migrations[3]!.sha256, GOLDEN_0004_SQL_SHA256);
  assert.equal(sha(join(planDir, "0005_notifications.sql")), GOLDEN_0005_SQL_SHA256);
  assert.equal(supportMigrationPlan().migrations[4]!.sha256, GOLDEN_0005_SQL_SHA256);
  assert.equal(sha(join(planDir, "0006_reconciliation.sql")), GOLDEN_0006_SQL_SHA256);
  assert.equal(supportMigrationPlan().migrations[5]!.sha256, GOLDEN_0006_SQL_SHA256);
  assert.equal(sha(join(planDir, "0007_remedies.sql")), GOLDEN_0007_SQL_SHA256);
  assert.equal(supportMigrationPlan().migrations[6]!.sha256, GOLDEN_0007_SQL_SHA256);
  assert.equal(sha(join(planDir, "0008_quarantine_releases.sql")), GOLDEN_0008_SQL_SHA256);
  assert.equal(supportMigrationPlan().migrations[7]!.sha256, GOLDEN_0008_SQL_SHA256);
  assert.equal(sha(join(planDir, "0009_remedies_hardening.sql")), GOLDEN_0009_SQL_SHA256);
  assert.equal(supportMigrationPlan().migrations[8]!.sha256, GOLDEN_0009_SQL_SHA256);
  assert.equal(sha(join(planDir, "0010_rate_limits.sql")), GOLDEN_0010_SQL_SHA256);
  assert.equal(supportMigrationPlan().migrations[9]!.sha256, GOLDEN_0010_SQL_SHA256);
});

test("0001 is additive: one CREATE SCHEMA vynvori_support and nothing else (no grants, drops, tables, functions, roles, rows, identity, ledger, composition or Medusa)", () => {
  const sql = readFileSync(join(planDir, "0001_support_schema.sql"), "utf8").replace(/--.*$/gm, "");
  assert.doesNotMatch(sql, /\b(GRANT|REVOKE|DROP|TRUNCATE|ALTER|INSERT|DELETE|UPDATE|CASCADE|CREATE\s+(TABLE|FUNCTION|TRIGGER|ROLE|EXTENSION|USER|INDEX|VIEW|TYPE)|vynvori_identity|vynvori_ledger|vynvori_composition|medusa)\b/i);
  assert.deepEqual(sql.split(";").map(s => s.trim()).filter(Boolean).map(s => s.replace(/\s+/g, " ")), ["CREATE SCHEMA vynvori_support"]);
});

test("0001 rollback guards on the same lock as the runner, refuses while objects exist, has no CASCADE on the data schema and no data deletion", () => {
  const down = readFileSync(join(planDir, "rollback/0001_support_schema.down.sql"), "utf8").replace(/--.*$/gm, "");
  assert.match(down, /pg_advisory_xact_lock\(742110, 8\)/, "runner lock key 8");
  assert.match(down, /refusing rollback/);
  assert.doesNotMatch(down, /\b(TRUNCATE|DELETE\s+FROM|GRANT)\b/i);
  const cascades = [...down.matchAll(/DROP\s+SCHEMA\s+(\w+)(\s+CASCADE)?/gi)].map(m => [m[1], !!m[2]]);
  assert.deepEqual(cascades, [["vynvori_support", false], ["vynvori_support_migrations", true]], "only the journal schema is dropped with CASCADE");
  assert.match(readFileSync(join(import.meta.dirname, "../src/support-migrations.ts"), "utf8"), /pg_advisory_xact_lock\(742110,8\)/, "the runner takes the same key");
});

test("plan validation: requires must be exactly the identity schema; files unique and strictly increasing", () => {
  const variant = (mutate: (plan: Record<string, unknown>) => void) => {
    const dir = mkdtempSync(join(tmpdir(), "support-plan-")); cpSync(planDir, dir, { recursive: true });
    const plan = JSON.parse(readFileSync(join(dir, "plan.json"), "utf8")); mutate(plan); writeFileSync(join(dir, "plan.json"), JSON.stringify(plan));
    cpSync(join(dir, "0001_support_schema.sql"), join(dir, "0002_second_step.sql"));
    return dir;
  };
  const entry = (file: string) => ({ file, sha256: GOLDEN_0001_SQL_SHA256 });
  assert.ok(supportMigrationPlan(variant(() => undefined)), "baseline copy loads");
  for (const requires of [[], ["vynvori_identity", "extra"], ["other"], "vynvori_identity"]) assert.throws(() => supportMigrationPlan(variant(p => { p["requires"] = requires; })), code("PLAN_INVALID"), JSON.stringify(requires));
  assert.throws(() => supportMigrationPlan(variant(p => { p["migrations"] = [entry("0001_support_schema.sql"), entry("0001_support_schema.sql")]; })), code("PLAN_INVALID"), "duplicate");
  assert.throws(() => supportMigrationPlan(variant(p => { p["migrations"] = [entry("0002_second_step.sql"), entry("0001_support_schema.sql")]; })), code("PLAN_INVALID"), "decreasing");
  assert.ok(supportMigrationPlan(variant(p => { p["migrations"] = [entry("0001_support_schema.sql"), entry("0002_second_step.sql")]; })).migrations.length === 2, "increasing is accepted");
});

test("tampered SQL, plan or file name is PLAN_INVALID", () => {
  const dir = mkdtempSync(join(tmpdir(), "support-plan-")); cpSync(planDir, dir, { recursive: true });
  writeFileSync(join(dir, "0001_support_schema.sql"), readFileSync(join(dir, "0001_support_schema.sql"), "utf8") + "\nCREATE TABLE vynvori_support.x();");
  assert.throws(() => supportMigrationPlan(dir), code("PLAN_INVALID"));
  const other = mkdtempSync(join(tmpdir(), "support-plan-")); cpSync(planDir, other, { recursive: true });
  const raw = JSON.parse(readFileSync(join(other, "plan.json"), "utf8")); raw.purpose = "other";
  writeFileSync(join(other, "plan.json"), JSON.stringify(raw)); assert.throws(() => supportMigrationPlan(other), code("PLAN_INVALID"));
  raw.purpose = "vynvori-support"; raw.journalSchema = "vynvori_ledger_migrations";
  writeFileSync(join(other, "plan.json"), JSON.stringify(raw)); assert.throws(() => supportMigrationPlan(other), code("PLAN_INVALID"), "a journal shared with another milestone is not the reviewed plan");
  raw.journalSchema = "vynvori_support_migrations"; raw.migrations[0].file = "../0001_support_schema.sql";
  writeFileSync(join(other, "plan.json"), JSON.stringify(raw)); assert.throws(() => supportMigrationPlan(other), code("PLAN_INVALID"));
  assert.throws(() => supportMigrationPlan(mkdtempSync(join(tmpdir(), "support-empty-"))), code("PLAN_INVALID"));
});

test("every non-allow-listed, non-loopback or non-synthetic target is TARGET_REJECTED before any statement", async () => {
  const digest = supportMigrationPlan().digest;
  const remote = new Client({ host: "db.example.neon.tech", ssl: true });
  const local = new Client({ host: "127.0.0.1" });
  const base = { role: "synthetic", planSha256: digest };
  for (const database of ["vynvori_creative_staging", "production", "vynvori_m3_migration_test", "vynvori_m7_migrations_test", "vynvori_m8a__test", "vynvori_m8a_x_test; DROP", "vynvori_m8a_UPPER_test", "vynvori_m8a_x", "vynvori_m8a_1abc_test", "vynvori_m8a_ab_test", "vynvori_m8a_" + "a".repeat(26) + "_test"]) {
    await assert.rejects(applySupportMigrations(remote, { ...base, database }), code("TARGET_REJECTED"));
    await assert.rejects(applySupportMigrations(local, { ...base, database }), code("TARGET_REJECTED"));
  }
  const good = databaseFor("migrations");
  await assert.rejects(applySupportMigrations(remote, { ...base, database: good }), code("TARGET_REJECTED"), "non-loopback host");
  await assert.rejects(applySupportMigrations(local, { database: good, role: "vynvori_staging_app", planSha256: digest }), code("TARGET_REJECTED"), "non-synthetic role");
  await assert.rejects(applySupportMigrations(local, { database: good, role: "synthetic", planSha256: "0".repeat(64) }), code("TARGET_REJECTED"), "wrong plan digest");
  await assert.rejects(applySupportMigrations({} as Client, { database: good, ...base }), code("TARGET_REJECTED"), "not a pg Client");
});

test("fixture decision covers URL present, absent, and absent with CI_REQUIRE_PG_TESTS=1", () => {
  assert.deepEqual(resolveSupportTestUrl({ M8A_TEST_POSTGRES_URL: "postgres://a" }), { url: "postgres://a", required: false, skip: false });
  assert.deepEqual(resolveSupportTestUrl({ M2_CREATIVE_DATABASE_URL: "postgres://b" }).url, "postgres://b");
  assert.equal(resolveSupportTestUrl({ M8A_TEST_POSTGRES_URL: "postgres://a", M2_CREATIVE_DATABASE_URL: "postgres://b" }).url, "postgres://a");
  assert.deepEqual(resolveSupportTestUrl({}), { url: undefined, required: false, skip: true });
  assert.deepEqual(resolveSupportTestUrl({ CI_REQUIRE_PG_TESTS: "1" }), { url: undefined, required: true, skip: false });
  assert.equal(resolveSupportTestUrl({ CI_REQUIRE_PG_TESTS: "true" }).required, false);
});

test("fixture refuses non-loopback, non-synthetic and non-allow-listed targets and has the D15 caps", () => {
  const name = databaseFor("migrations");
  assert.ok(assertDisposableTarget("postgres://synthetic:x@127.0.0.1:5432/postgres", name, {}));
  for (const url of ["postgres://synthetic:x@127.0.0.1/postgres", "postgres://synthetic:x@127.0.0.1:5433/postgres", "postgres://synthetic:x@127.0.0.1:6543/postgres"])
    assert.throws(() => assertDisposableTarget(url, name, {}), /non-disposable/, "explicit CI port required: " + url);
  assert.ok(assertDisposableTarget("postgres://synthetic:x@127.0.0.1:5433/postgres", name, { M8A_TEST_POSTGRES_PORT_ACK: "5433" }), "explicit acknowledgement names the port");
  assert.throws(() => assertDisposableTarget("postgres://synthetic:x@127.0.0.1:5434/postgres", name, { M8A_TEST_POSTGRES_PORT_ACK: "5433" }), /non-disposable/, "acknowledgement must match exactly");
  assert.throws(() => assertDisposableTarget("postgres://synthetic:x@127.0.0.1/postgres", name, { M8A_TEST_POSTGRES_PORT_ACK: "" }), /non-disposable/, "no port is never acceptable");
  for (const url of ["postgres://synthetic:x@db.neon.tech/postgres", "postgres://localhost/postgres", "postgres://postgres:x@127.0.0.1/postgres", "postgres://synthetic:x@localhost/postgres"])
    assert.throws(() => assertDisposableTarget(url, name), /non-disposable/);
  for (const bad of ["vynvori_m7_migrations_test", "vynvori_m8a_other_test", "vynvori_creative_staging", "postgres"]) assert.throws(() => assertDisposableTarget("postgres://synthetic:x@127.0.0.1:5432/postgres", bad), /non-disposable/);
  const sneaky = ["?host=prod.example.com", "?user=app", "?port=5433", "?options=-c%20x", "?sslmode=require", "#frag"].map(q => "postgres://synthetic:x@127.0.0.1:5432/postgres" + q);
  for (const url of [...sneaky, "not a url with secret-password"]) assert.throws(() => assertDisposableTarget(url, name), (e: unknown) => e instanceof Error && e.message === "Refusing non-disposable database", url);
  assert.deepEqual(poolBudget(250, "concurrency"), { max: 60, degraded: false });
  assert.deepEqual(poolBudget(250, "standard"), { max: 5, degraded: false });
  assert.deepEqual(poolBudget(50, "concurrency"), { max: 47, degraded: true });
  assert.deepEqual(poolBudget(6, "standard"), { max: 3, degraded: true });
  assert.deepEqual(poolBudget(1, "standard"), { max: 1, degraded: true });
  assert.deepEqual({ ...POOL_CAPS }, { concurrency: 60, standard: 5 });
});

test("support migration journal: apply, replay, drift, rollback guards, up-down-up in disposable PostgreSQL", { skip: supportTarget.skip }, async t => {
  assert.ok(supportTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M8A_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  let client = await freshSupport("migrations");
  const closeAll = async () => { await client.end().catch(() => undefined); await dropSupport("migrations"); };
  const plan = supportMigrationPlan(), expected = { database: databaseFor("migrations"), role: "synthetic", planSha256: plan.digest };
  const down1 = readFileSync(join(planDir, "rollback/0001_support_schema.down.sql"), "utf8");
  const down2 = readFileSync(join(planDir, "rollback/0002_staff_grants.down.sql"), "utf8");
  const down3 = readFileSync(join(planDir, "rollback/0003_cases.down.sql"), "utf8");
  const down4 = readFileSync(join(planDir, "rollback/0004_policy_versions.down.sql"), "utf8");
  const down5 = readFileSync(join(planDir, "rollback/0005_notifications.down.sql"), "utf8");
  const down6 = readFileSync(join(planDir, "rollback/0006_reconciliation.down.sql"), "utf8");
  const down7 = readFileSync(join(planDir, "rollback/0007_remedies.down.sql"), "utf8");
  const down8 = readFileSync(join(planDir, "rollback/0008_quarantine_releases.down.sql"), "utf8");
  const down9 = readFileSync(join(planDir, "rollback/0009_remedies_hardening.down.sql"), "utf8");
  const down10 = readFileSync(join(planDir, "rollback/0010_rate_limits.down.sql"), "utf8");
  const downAll = down10 + "\n" + down9 + "\n" + down8 + "\n" + down7 + "\n" + down6 + "\n" + down5 + "\n" + down4 + "\n" + down3 + "\n" + down2 + "\n" + down1; // reverse order: 0010, 0009, 0008, 0007, 0006, 0005, 0004, 0003, 0002, then 0001
  const schemas = async () => (await client.query("SELECT nspname FROM pg_namespace WHERE nspname LIKE 'vynvori_support%' ORDER BY 1")).rows.map(r => r.nspname);
  try {
    await t.test("fresh apply created the support schema and the journal, and nothing else in it", async () => {
      assert.deepEqual(await schemas(), ["vynvori_support", "vynvori_support_migrations"]);
      assert.deepEqual((await client.query("SELECT file, sha256 FROM vynvori_support_migrations.applied ORDER BY file")).rows, plan.migrations.map(m => ({ file: m.file, sha256: m.sha256 })));
      // 0001 itself creates nothing; the only objects are the ones 0002 (SA2, staff grants) adds: three tables and eleven functions; 0003 (SA3, cases) adds five tables and twenty-seven functions; 0004 (SA4, policy) adds two tables and seven functions; 0005 (SA5, notifications) adds two tables and twenty-five functions; 0006 (SA7, reconciliation) adds three tables and seven functions; 0008 (SA9, quarantine decisions) adds one table and three functions.
      assert.deepEqual((await client.query("SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='vynvori_support' AND c.relkind='r' ORDER BY 1")).rows.map(r => r.relname), ["case_assignments", "case_events", "case_evidence", "case_intake_keys", "notification_attempts", "policy_approvals", "quarantine_decisions", "rate_limit_buckets", "reconciliation_decisions", "reconciliation_escalations", "reconciliation_proposals", "remedy_decisions", "remedy_dry_runs", "remedy_execution_states", "remedy_terms_approvals", "remedy_terms_versions", "staff_audit", "staff_grant_events", "staff_grants", "support_cases", "support_outbox", "support_policy_versions"]);
      assert.equal((await client.query("SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='vynvori_support'")).rows[0].n, 93, "eleven staff, twenty-seven case, seven policy, twenty-five notice, seven reconciliation, ten remedy, three quarantine and three rate-limit functions");
    });
    await t.test("replay applies nothing; journal drift is HISTORY_OR_SCHEMA_DRIFT", async () => {
      assert.equal((await applySupportMigrations(client, expected)).applied, 0);
      await client.query("UPDATE vynvori_support_migrations.applied SET sha256=repeat('b',64) WHERE file='0001_support_schema.sql'");
      await assert.rejects(applySupportMigrations(client, expected), code("HISTORY_OR_SCHEMA_DRIFT"));
      await client.query("UPDATE vynvori_support_migrations.applied SET sha256=$1 WHERE file='0001_support_schema.sql'", [plan.migrations[0]!.sha256]);
    });
    await t.test("0001 rollback refuses while a relation or a function exists and leaves both schemas intact", async () => {
      await client.query("CREATE TABLE vynvori_support.synthetic_probe(id int)");
      await assert.rejects(client.query(down1), /refusing rollback/);
      await client.query("DROP TABLE vynvori_support.synthetic_probe");
      await client.query("CREATE FUNCTION vynvori_support.synthetic_probe() RETURNS int LANGUAGE sql AS 'SELECT 1'");
      await assert.rejects(client.query(down1), /refusing rollback/);
      assert.deepEqual(await schemas(), ["vynvori_support", "vynvori_support_migrations"], "a refused rollback leaves both schemas intact");
      await client.query("DROP FUNCTION vynvori_support.synthetic_probe()");
    });
    await t.test("0001 down refuses while 0002, 0003, 0004, 0005, 0006, 0007 and 0008 are applied; 0008, 0007, 0006, 0005, 0004, 0003, 0002 then 0001 down remove both schemas; a second down says schema not present; apply re-applies both", async () => {
      await assert.rejects(client.query(down1), /refusing rollback/, "0002, 0003, 0004, 0005, 0006, 0007 and 0008 must be rolled back first");
      await assert.rejects(client.query(down2), /refusing rollback/, "0003, 0004, 0005, 0006, 0007 and 0008 must be rolled back before 0002");
      await assert.rejects(client.query(down3), /refusing rollback/, "0004, 0005, 0006, 0007 and 0008 must be rolled back before 0003");
      await assert.rejects(client.query(down4), /refusing rollback/, "0005, 0006, 0007 and 0008 must be rolled back before 0004");
      await assert.rejects(client.query(down5), /refusing rollback/, "0006, 0007 and 0008 must be rolled back before 0005");
      await client.query(downAll);
      assert.deepEqual(await schemas(), []);
      await assert.rejects(client.query(down1), /schema not present/);
      assert.equal((await applySupportMigrations(client, expected)).applied, 10);
      assert.deepEqual(await schemas(), ["vynvori_support", "vynvori_support_migrations"]);
    });
    await t.test("the rollback does not touch the identity schema or any other journal", async () => {
      const profile = "00000000-0000-4000-8000-000000000008";
      await client.query("INSERT INTO vynvori_identity.profiles(id,issuer,subject) VALUES($1,'https://synthetic.invalid','support-rollback-probe')", [profile]);
      await client.query(downAll);
      assert.equal((await client.query("SELECT count(*)::int AS n FROM vynvori_identity.profiles WHERE id=$1", [profile])).rows[0].n, 1);
      assert.equal((await applySupportMigrations(client, expected)).applied, 10);
    });
    await t.test("the in-transaction identity check rejects a different database or role than expected", async () => {
      await assert.rejects(applySupportMigrations(client, { ...expected, database: databaseFor("fixture") }), code("TARGET_REJECTED"));
      const role = "m8a_probe_" + randomBytes(6).toString("hex"); // roles are cluster-global: never a fixed name
      await client.query(`CREATE ROLE ${role} NOLOGIN`); await client.query(`SET ROLE ${role}`);
      try { await assert.rejects(applySupportMigrations(client, expected), code("TARGET_REJECTED")); } finally { await client.query("RESET ROLE"); await client.query(`DROP ROLE ${role}`); }
      const fake = (u: string, su: string) => ({ query: async () => ({ rows: [{ u, su }] }) });
      await assert.rejects(assertServerIsDisposableSynthetic(fake("postgres", "on")), /non-disposable server/, "wrong user");
      await assert.rejects(assertServerIsDisposableSynthetic(fake("synthetic", "off")), /non-disposable server/, "not a superuser");
      await assert.rejects(assertServerIsDisposableSynthetic({ query: async () => ({ rows: [] }) }), /non-disposable server/, "no row");
      await assertServerIsDisposableSynthetic(fake("synthetic", "on"));
      await assertServerIsDisposableSynthetic(client);
    });
    await t.test("half state (schema without journal) is HISTORY_OR_SCHEMA_DRIFT", async () => {
      await client.query("DROP SCHEMA vynvori_support_migrations CASCADE");
      await assert.rejects(applySupportMigrations(client, expected), code("HISTORY_OR_SCHEMA_DRIFT"));
      await client.end(); client = await freshSupport("migrations");
    });
    await t.test("the identity prerequisite is enforced and the pool honours the D15 cap", async () => {
      await client.query(downAll); await client.query("DROP SCHEMA vynvori_identity CASCADE");
      await assert.rejects(applySupportMigrations(client, expected), code("PREREQUISITE_MISSING"));
      const { pool, max, serverMax, degraded } = await supportPool("migrations", "standard");
      try { assert.ok(max <= POOL_CAPS.standard); assert.equal(degraded, serverMax - 3 < POOL_CAPS.standard); } finally { await pool.end(); }
    });
  } finally { await closeAll(); }
});
