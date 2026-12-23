import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { applyProductionMigrations, productionMigrationPlan, ProductionMigrationError } from "../src/production-migrations";
import { commerceTarget, dropCommerce, freshPrerequisitesOnly, seedFrozenVersion } from "./commerce-fixture";

// M4 S8, production journal 0001 (Root allocation 2026-12-06: journal 0001_production_jobs_intake, advisory lock 742110/6).
const planDir = new URL("../production-migrations", import.meta.url).pathname;
const code = (c: string) => (e: unknown) => e instanceof ProductionMigrationError && e.code === c;
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const UP = () => readFileSync(join(planDir, "0001_production_jobs_intake.sql"), "utf8");
const DOWN = () => readFileSync(join(planDir, "rollback/0001_production_jobs_intake.down.sql"), "utf8");
const DOWN_0002 = () => readFileSync(join(planDir, "rollback/0002_print_profile_approvals.down.sql"), "utf8"); // M5 S2: sits above 0001, so it goes down first
const DOWN_0003 = () => readFileSync(join(planDir, "rollback/0003_render_artifact_manifests.down.sql"), "utf8"); // M5 S5: above 0002
const DOWN_0004 = () => readFileSync(join(planDir, "rollback/0004_production_job_guards.down.sql"), "utf8"); // M5 S6: above 0003
const DOWN_0005 = () => readFileSync(join(planDir, "rollback/0005_partner_access.down.sql"), "utf8"); // M5 S11: above 0004
const DOWN_0006 = () => readFileSync(join(planDir, "rollback/0006_shipping_rate_tables_batches.down.sql"), "utf8"); // M5 S13: above 0005
const DOWN_0008 = () => readFileSync(join(planDir, "rollback/0008_staff_assertion_nonces.down.sql"), "utf8"); // M5 S8: the newest, goes down first
/** Rolls back every migration above 0001, newest first (each refuses while a later one is applied). */
const downAbove0001 = async (q: (sql: string) => Promise<unknown>) => { await q(DOWN_0008()); await q(DOWN_0006()); await q(DOWN_0005()); await q(DOWN_0004()); await q(DOWN_0003()); await q(DOWN_0002()); };
const strip = (sql: string) => sql.replace(/--.*$/gm, "");

// Golden digests: ANY change to plan.json or the pinned SQL forces a visible edit here.
const GOLDEN_PLAN_JSON_SHA256 = "c82c0f87dffb917350859d4ca6ca0cafa922fc58223f8612a65846d8dc845553";
const GOLDEN_0001_SQL_SHA256 = "088b94a6981d5b9ae0ffa9fba44b88417b3a1a7f38b54460b3c6c97177abcc73";
const GOLDEN_0002_SQL_SHA256 = "7b13232bd4c01c71490b220b2ccd1a78100f4e89ae916bb6e37a983ebd406182"; // M5 S2
const GOLDEN_0003_SQL_SHA256 = "ff38a88cea7967d313a8369a01991d90d4680364a5945f7aa3c57b086496ea5b"; // M5 S5
const GOLDEN_0004_SQL_SHA256 = "08c0ba3476edc05a4d1dcb7870681f484129fedb0b9a2f3b2462ae91888bd419"; // M5 S6
const GOLDEN_0005_SQL_SHA256 = "eeeab432f9e4576661a36dc9bb2abaed1159aebd774aa3a2bf97cc759922cc0a"; // M5 S11
const GOLDEN_0006_SQL_SHA256 = "4cab8abf6c4baa513c3c5ebc66bda83743c87e8bc8732d082b9f685ba6eb6a54"; // M5 S13
const GOLDEN_0008_SQL_SHA256 = "696eb373b2ee7115e656b2d64e9a5c8c9b27c3650bb8ffd823c8e34c9bc5e81b"; // M5 S8
const INTAKE_FN = "vynvori_production.intake_production_job";
const STATES = ["pending_asset_verification", "cancelled_before_release", "production_exception"]; // 0001 as written
// M5 S6 (0004) widened the state CHECK to the fifteen Plane E states, additively.
const STATES_AFTER_0004 = ["pending_asset_verification", "preflight_pending", "preflight_blocked", "awaiting_human_qa", "needs_customer_reapproval", "approved_for_print", "released_to_partner", "printing", "printed", "packed", "awaiting_dispatch", "shipped", "delivered", "cancelled_before_release", "production_exception"];

test("production plan loads, pins the reviewed SQL, requires identity + composition and lists 0001 to 0006", () => {
  const plan = productionMigrationPlan();
  assert.deepEqual(plan.migrations.map(m => m.file), ["0001_production_jobs_intake.sql", "0002_print_profile_approvals.sql", "0003_render_artifact_manifests.sql", "0004_production_job_guards.sql", "0005_partner_access.sql", "0006_shipping_rate_tables_batches.sql", "0008_staff_assertion_nonces.sql"]);
  assert.equal(sha(join(planDir, "plan.json")), GOLDEN_PLAN_JSON_SHA256);
  assert.equal(plan.digest, GOLDEN_PLAN_JSON_SHA256);
  assert.equal(sha(join(planDir, "0001_production_jobs_intake.sql")), GOLDEN_0001_SQL_SHA256);
  assert.equal(plan.migrations[0]!.sha256, GOLDEN_0001_SQL_SHA256);
  assert.equal(sha(join(planDir, "0002_print_profile_approvals.sql")), GOLDEN_0002_SQL_SHA256);
  assert.equal(plan.migrations[1]!.sha256, GOLDEN_0002_SQL_SHA256);
  assert.equal(sha(join(planDir, "0003_render_artifact_manifests.sql")), GOLDEN_0003_SQL_SHA256);
  assert.equal(plan.migrations[2]!.sha256, GOLDEN_0003_SQL_SHA256);
  assert.equal(sha(join(planDir, "0004_production_job_guards.sql")), GOLDEN_0004_SQL_SHA256);
  assert.equal(plan.migrations[3]!.sha256, GOLDEN_0004_SQL_SHA256);
  assert.equal(sha(join(planDir, "0005_partner_access.sql")), GOLDEN_0005_SQL_SHA256);
  assert.equal(plan.migrations[4]!.sha256, GOLDEN_0005_SQL_SHA256);
  assert.equal(sha(join(planDir, "0006_shipping_rate_tables_batches.sql")), GOLDEN_0006_SQL_SHA256);
  assert.equal(plan.migrations[5]!.sha256, GOLDEN_0006_SQL_SHA256);
  assert.equal(sha(join(planDir, "0008_staff_assertion_nonces.sql")), GOLDEN_0008_SQL_SHA256);
  assert.equal(plan.migrations[6]!.sha256, GOLDEN_0008_SQL_SHA256);
  const raw = JSON.parse(readFileSync(join(planDir, "plan.json"), "utf8")) as { requires: string[]; journalSchema: string };
  assert.deepEqual(raw.requires, ["vynvori_identity", "vynvori_composition"]);
  assert.equal(raw.journalSchema, "vynvori_production_migrations");
});

test("runner takes lock 742110/6 and refuses non-disposable targets before any statement", async () => {
  const runner = readFileSync(new URL("../src/production-migrations.ts", import.meta.url), "utf8");
  assert.match(runner, /pg_advisory_xact_lock\(742110, ?6\)/);
  assert.doesNotMatch(runner, /742110, ?[0-57-9]\)/, "no other lock key");
  const digest = productionMigrationPlan().digest;
  await assert.rejects(applyProductionMigrations({} as Client, { database: "vynvori_m4_production_test", role: "synthetic", planSha256: digest }), code("TARGET_REJECTED"));
  const remote = new Client({ host: "db.example.invalid", database: "vynvori_m4_production_test", user: "synthetic" });
  await assert.rejects(applyProductionMigrations(remote, { database: "vynvori_m4_production_test", role: "synthetic", planSha256: digest }), code("TARGET_REJECTED"));
  const local = new Client({ host: "127.0.0.1", database: "vynvori_production", user: "synthetic" });
  await assert.rejects(applyProductionMigrations(local, { database: "vynvori_production", role: "synthetic", planSha256: digest }), code("TARGET_REJECTED"), "non-test database name");
  await assert.rejects(applyProductionMigrations(local, { database: "vynvori_m4_production_test", role: "synthetic", planSha256: "0".repeat(64) }), code("TARGET_REJECTED"), "stale plan digest");
});

test("0001 is additive and stays in vynvori_production: no grants, roles, drops, alters, data, Medusa, commerce writes or ledger", () => {
  const sql = strip(UP());
  assert.doesNotMatch(sql, /\b(GRANT|DROP|TRUNCATE\s+(TABLE\s+)?vynvori|ALTER|DELETE\s+FROM|CREATE\s+(ROLE|USER|EXTENSION)|medusa\w*\.|vynvori_ledger|vynvori_commerce)\b/i);
  for (const match of sql.matchAll(/CREATE\s+(?:TABLE|FUNCTION|INDEX\s+\w+\s+ON|TRIGGER\s+\w+\s+[\s\S]*?\bON)\s+(\w+)\./gi)) assert.equal(match[1], "vynvori_production", match[0]);
  assert.deepEqual([...sql.matchAll(/INSERT INTO ([\w.]+)/g)].map(m => m[1]).sort(), ["vynvori_production.production_job_transitions", "vynvori_production.production_job_transitions", "vynvori_production.production_jobs"]);
  assert.match(sql, /^CREATE SCHEMA vynvori_production;/m);
  assert.doesNotMatch(sql, /DEFAULT\s+(now\(\)\s*\+|interval|'\d|\d)/i);
  // The D9 state CHECK names exactly three states; nothing that means "released", "printed" or "shipped".
  const check = /state text NOT NULL CHECK \(state IN \(([^)]*)\)\)/.exec(sql);
  assert.ok(check); assert.deepEqual(check[1]!.split(",").map(s => s.trim().replace(/'/g, "")), STATES);
  assert.match(sql, /CONSTRAINT production_jobs_order_line UNIQUE \(medusa_order_id, medusa_line_item_id\)/);
  // Exactly two SECURITY DEFINER functions, revoked from PUBLIC; every function pins its search_path.
  assert.equal((sql.match(/SECURITY DEFINER/g) ?? []).length, 2);
  for (const fn of ["intake_production_job", "cancel_production_jobs_before_release"]) {
    assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION vynvori_production\\.${fn}\\([^)]*\\) FROM PUBLIC`), fn);
  }
  for (const body of sql.split(/CREATE FUNCTION/).slice(1)) assert.match(body, /SET search_path = pg_catalog, pg_temp/);
  assert.match(sql, /production_jobs_no_delete BEFORE DELETE/);
  assert.match(sql, /production_jobs_no_truncate BEFORE TRUNCATE/);
  assert.match(sql, /production_job_transitions_immutable BEFORE UPDATE OR DELETE/);
});

test("0001 rollback takes lock 6, refuses while a later migration or any job exists, and drops only what 0001 created", () => {
  const down = strip(DOWN());
  assert.match(down, /pg_advisory_xact_lock\(742110, 6\)/);
  assert.match(down, /refusing rollback: a later production migration/);
  assert.match(down, /refusing rollback: production jobs exist/);
  assert.doesNotMatch(down, /\b(TRUNCATE|GRANT|UPDATE|DELETE\s+FROM)\b/i);
  assert.equal((down.match(/CASCADE/g) ?? []).length, 1, "only the journal schema cascades");
  assert.match(down, /DROP SCHEMA vynvori_production_migrations CASCADE;/);
  assert.doesNotMatch(down, /vynvori_(identity|composition|ledger|support|commerce)\b/);
  assert.equal((down.match(/\bDO \$rollback\$/g) ?? []).length, 1);
});

test("production journal and the job guards in disposable PostgreSQL", { skip: commerceTarget.skip }, async t => {
  assert.ok(commerceTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M4_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const { client, database } = await freshPrerequisitesOnly("production");
  const apply = () => applyProductionMigrations(client, { database, role: "synthetic", planSha256: productionMigrationPlan().digest });
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  const exists = async (schema: string) => !!(await q("SELECT to_regnamespace($1) AS ns", [schema])).rows[0].ns;
  const outsider = "vynvori_m4_outsider_" + randomUUID().replace(/-/g, "").slice(0, 12);
  try {
    await t.test("a missing prerequisite is PREREQUISITE_MISSING and leaves nothing behind", async () => {
      await q("ALTER SCHEMA vynvori_composition RENAME TO vynvori_composition_hidden");
      try { await assert.rejects(apply(), code("PREREQUISITE_MISSING")); } finally { await q("ALTER SCHEMA vynvori_composition_hidden RENAME TO vynvori_composition"); }
      assert.equal(await exists("vynvori_production"), false); assert.equal(await exists("vynvori_production_migrations"), false);
    });
    await t.test("apply once, replay nothing, tampering is drift; up-down-up", async () => {
      assert.deepEqual(await apply(), { applied: 7, total: 7, planSha256: productionMigrationPlan().digest });
      assert.equal((await apply()).applied, 0);
      await q("UPDATE vynvori_production_migrations.applied SET sha256=$1", ["0".repeat(64)]);
      await assert.rejects(apply(), code("HISTORY_OR_SCHEMA_DRIFT"));
      await q("UPDATE vynvori_production_migrations.applied SET sha256=$1 WHERE file='0001_production_jobs_intake.sql'", [GOLDEN_0001_SQL_SHA256]);
      await q("UPDATE vynvori_production_migrations.applied SET sha256=$1 WHERE file='0002_print_profile_approvals.sql'", [GOLDEN_0002_SQL_SHA256]);
      await q("UPDATE vynvori_production_migrations.applied SET sha256=$1 WHERE file='0003_render_artifact_manifests.sql'", [GOLDEN_0003_SQL_SHA256]);
      await q("UPDATE vynvori_production_migrations.applied SET sha256=$1 WHERE file='0004_production_job_guards.sql'", [GOLDEN_0004_SQL_SHA256]);
      await q("UPDATE vynvori_production_migrations.applied SET sha256=$1 WHERE file='0005_partner_access.sql'", [GOLDEN_0005_SQL_SHA256]);
      await q("UPDATE vynvori_production_migrations.applied SET sha256=$1 WHERE file='0006_shipping_rate_tables_batches.sql'", [GOLDEN_0006_SQL_SHA256]);
      await q("UPDATE vynvori_production_migrations.applied SET sha256=$1 WHERE file='0008_staff_assertion_nonces.sql'", [GOLDEN_0008_SQL_SHA256]);
      await downAbove0001(q);
      await q(DOWN());
      assert.equal(await exists("vynvori_production"), false); assert.equal(await exists("vynvori_production_migrations"), false);
      assert.ok(await exists("vynvori_composition") && await exists("vynvori_identity"), "prerequisites untouched");
      assert.equal((await apply()).applied, 7);
    });

    const seed = await seedFrozenVersion(client);
    const quote = randomUUID();
    const intake = (job: string, order: string, line: string, over: { scene?: string; quote?: string; owner?: string; storefront?: string } = {}) =>
      q(`SELECT * FROM ${INTAKE_FN}($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [job, order, line, over.owner ?? seed.owner, over.storefront ?? seed.storefront, over.quote ?? quotes[line] ?? quote, seed.composition, seed.version, over.scene ?? seed.scene, seed.profileId, seed.profileVersion]);
    const quotes: Record<string, string> = { line_1: quote, line_2: randomUUID() };
    const directRow = (state: string, reason: string | null) => q(
      "INSERT INTO vynvori_production.production_jobs(id,medusa_order_id,medusa_line_item_id,owner_user_id,storefront_id,quote_id,composition_id,composition_version_id,scene_sha256,print_profile_id,print_profile_version,state,state_reason) VALUES(gen_random_uuid(),'order_x',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
      [randomUUID().replace(/-/g, ""), seed.owner, seed.storefront, quote, seed.composition, seed.version, seed.scene, seed.profileId, seed.profileVersion, state, reason]);
    const asOutsider = async (body: () => Promise<void>) => {
      await q("BEGIN");
      try { await q(`SET LOCAL ROLE ${outsider}`); await body(); } finally { await q("ROLLBACK"); }
    };

    await t.test("intake_production_job creates once per (order, line) and is idempotent; different content is refused", async () => {
      const first = (await intake(randomUUID(), "order_1", "line_1")).rows[0];
      assert.equal(first.created, true);
      const again = (await intake(randomUUID(), "order_1", "line_1")).rows[0];
      assert.deepEqual(again, { job_id: first.job_id, created: false });
      await assert.rejects(intake(randomUUID(), "order_1", "line_1", { quote: randomUUID() }), (e: { code?: string }) => e.code === "23505", "same line, different quote");
      // The definer does not trust its caller: scene, owner and brand must be the frozen version's own.
      await assert.rejects(intake(randomUUID(), "order_9", "line_9", { scene: "c".repeat(64), quote: randomUUID() }), /does not match/);
      await assert.rejects(intake(randomUUID(), "order_9", "line_9", { owner: (await q("INSERT INTO vynvori_identity.profiles(id,issuer,subject) VALUES(gen_random_uuid(),'https://synthetic.invalid','s-other') RETURNING id::text AS id")).rows[0].id, quote: randomUUID() }), /does not match/);
      await assert.rejects(intake(randomUUID(), "order_9", "line_9", { storefront: "memeskins", quote: randomUUID() }), /does not match/);
      // One signed quote backs one job only: reusing it on another order is refused by the production_jobs_quote_once index.
      await assert.rejects(intake(randomUUID(), "order_2", "line_1", { quote }), (e: { code?: string; constraint?: string }) => e.code === "23505" && e.constraint === "production_jobs_quote_once");
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production.production_jobs")).rows[0].n, 1);
      const history = (await q("SELECT from_state, to_state FROM vynvori_production.production_job_transitions WHERE production_job_id=$1", [first.job_id])).rows;
      assert.deepEqual(history, [{ from_state: null, to_state: "pending_asset_verification" }]);
    });

    await t.test("no job can be written outside the CHECK or outside the definer functions", async () => {
      // The synthetic test role owns the definer functions, so the owner guard admits it: the state rules still hold.
      for (const state of ["released", "printed", "shipped", "cancelled_before_release", "production_exception"]) {
        await assert.rejects(directRow(state, "MANUAL_WRITE"), /born pending_asset_verification|violates check constraint/, state);
      }
      const constraint = (await q("SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid='vynvori_production.production_jobs'::regclass AND contype='c' AND conname='production_jobs_state_check'")).rows;
      assert.equal(constraint.length, 1);
      for (const state of STATES_AFTER_0004) assert.ok(constraint[0].d.includes(state), state);
      assert.equal((constraint[0].d.match(/'[a-z_]+'::text/g) ?? []).length, STATES_AFTER_0004.length, "exactly the fifteen Plane E states (0004)");
      // A role that does not own the definer functions is refused by the owner guard even with table privileges.
      await q(`CREATE ROLE ${outsider} NOLOGIN`);
      await q(`GRANT USAGE ON SCHEMA vynvori_production TO ${outsider}`);
      await q(`GRANT INSERT, UPDATE, DELETE, SELECT ON vynvori_production.production_jobs, vynvori_production.production_job_transitions TO ${outsider}`);
      await asOutsider(async () => { await assert.rejects(directRow("pending_asset_verification", null), /only intake_production_job may create a job/); });
      await asOutsider(async () => { await assert.rejects(q("UPDATE vynvori_production.production_jobs SET state='cancelled_before_release', state_reason='X_Y'"), /only cancel_production_jobs_before_release may change a job/); });
      await asOutsider(async () => { await assert.rejects(q("INSERT INTO vynvori_production.production_job_transitions(production_job_id,from_state,to_state) SELECT id,NULL,'pending_asset_verification' FROM vynvori_production.production_jobs LIMIT 1"), /only the production functions record history/); });
      await asOutsider(async () => { await assert.rejects(intake(randomUUID(), "order_2", "line_1", { quote: randomUUID() }), /permission denied for function/); });
      // Direct changes by the owner role still obey the only legal transition, the immutable columns and append-only history.
      // (0004 made pending_asset_verification -> production_exception a legal edge, G1, so the illegal one here is a jump to printing.)
      await assert.rejects(q("UPDATE vynvori_production.production_jobs SET state='printing'"), /illegal transition/);
      await assert.rejects(q("UPDATE vynvori_production.production_jobs SET scene_sha256=$1", ["d".repeat(64)]), /only the state may change/);
      await assert.rejects(q("DELETE FROM vynvori_production.production_jobs"), /append-only/);
      await assert.rejects(q("TRUNCATE vynvori_production.production_jobs CASCADE"), /append-only/);
      await assert.rejects(q("UPDATE vynvori_production.production_job_transitions SET reason='X_Y'"), /append-only/);
    });

    await t.test("cancel_production_jobs_before_release moves pending jobs once, records history, and needs a coarse reason", async () => {
      await intake(randomUUID(), "order_1", "line_2");
      await assert.rejects(q("SELECT vynvori_production.cancel_production_jobs_before_release('order_1', 'not coarse')"), /coarse reason/);
      assert.equal((await q("SELECT vynvori_production.cancel_production_jobs_before_release('order_1', 'ORDER_CANCELED') AS n")).rows[0].n, 2);
      assert.equal((await q("SELECT vynvori_production.cancel_production_jobs_before_release('order_1', 'ORDER_CANCELED') AS n")).rows[0].n, 0, "replay moves nothing");
      const states = (await q("SELECT DISTINCT state, state_reason FROM vynvori_production.production_jobs WHERE medusa_order_id='order_1'")).rows;
      assert.deepEqual(states, [{ state: "cancelled_before_release", state_reason: "ORDER_CANCELED" }]);
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production.production_job_transitions WHERE to_state='cancelled_before_release'")).rows[0].n, 2);
      await assert.rejects(q("UPDATE vynvori_production.production_jobs SET state='pending_asset_verification', state_reason=NULL"), /illegal transition/, "no way back");
      assert.equal((await intake(randomUUID(), "order_1", "line_1")).rows[0].created, false, "intake after cancel does not resurrect a job");
    });

    await t.test("rollback refuses while a later migration or any job exists and drops nothing", async () => {
      await q("INSERT INTO vynvori_production_migrations.applied(file,sha256) VALUES('0007_later.sql',$1)", ["1".repeat(64)]);
      await assert.rejects(q(DOWN()), /later production migration/);
      await q("DELETE FROM vynvori_production_migrations.applied WHERE file='0007_later.sql'");
      // M5 S6 (0004): the cancellation history above now carries 0004 columns, so 0004 itself refuses to go down while any job exists, and 0001
      // cannot be reached from here. The "production jobs exist" refusal of 0001 itself is pinned by the static rollback-text test above.
      await q(DOWN_0008()); // M5 S8: 0008 holds no nonce here and goes down first so 0004's own refusal is reachable
      await q(DOWN_0006()); // M5 S13: 0006 holds no row here and sits above 0004, so it goes down first
      await q(DOWN_0005()); // M5 S11: 0005 holds no partner rows here, so it goes down first and 0004's own refusal is what is tested
      await assert.rejects(q(DOWN_0004()), /uses a 0004 state or column/);
      await assert.rejects(q(DOWN()), /later production migration/);
      assert.ok(await exists("vynvori_production"), "a refused rollback drops nothing");
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production.production_jobs")).rows[0].n, 2);
    });
  } finally {
    await q(`DROP OWNED BY ${outsider}`).catch(() => undefined);
    await q(`DROP ROLE IF EXISTS ${outsider}`).catch(() => undefined);
    await client.end();
    await dropCommerce("production");
  }
});
