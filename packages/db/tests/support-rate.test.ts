import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Client, Pool } from "pg";
import { applySupportMigrations, supportMigrationPlan } from "../src/support-migrations";
import { consumeSupportRate, pruneSupportRate, SupportRateError, SUPPORT_RATE_OPERATIONS } from "../src/support-rate";
import { databaseFor, dropSupport, freshSupport, supportPool, supportTarget } from "./support-fixture";

const here = (path: string) => new URL(path, import.meta.url).pathname;
const read = (path: string) => readFileSync(here(path), "utf8");
const strip = (sql: string) => sql.replace(/--.*$/gm, "");
const SQL = () => read("../support-migrations/0010_rate_limits.sql");
const DOWN = () => read("../support-migrations/rollback/0010_rate_limits.down.sql");
const OWNER = "00000000-0000-4000-8000-0000000010a1", OTHER = "00000000-0000-4000-8000-0000000010a2";

// ---- pure: the migration, its rollback and the library --------------------------------------------------------------------------------------------------

test("pure (0010): additive, one table, three functions, no grant, no role, no row, no default window or maximum, and PUBLIC is revoked on both commands", () => {
  const code = strip(SQL());
  assert.deepEqual([...code.matchAll(/CREATE\s+TABLE\s+([\w.]+)/gi)].map(m => m[1]), ["vynvori_support.rate_limit_buckets"]);
  assert.deepEqual([...code.matchAll(/CREATE\s+FUNCTION\s+([\w.]+)/gi)].map(m => m[1]), ["vynvori_support.support_rate_operations", "vynvori_support.support_rate_consume", "vynvori_support.support_rate_prune"]);
  assert.doesNotMatch(code, /\b(GRANT|ALTER|TRUNCATE|CASCADE|CREATE\s+(ROLE|USER|EXTENSION|TRIGGER|VIEW|TYPE)|INSERT\s+INTO\s+vynvori_support_migrations)\b/i);
  assert.doesNotMatch(code, /\bDEFAULT\b/i, "no stored default for a window, a maximum or a count");
  assert.doesNotMatch(code, /vynvori_(identity|ledger|composition|commerce)\./, "reads and writes no other schema");
  assert.equal([...code.matchAll(/SECURITY DEFINER SET search_path = pg_catalog, pg_temp/g)].length, 2, "both commands pin the search path");
  assert.match(code, /REVOKE ALL ON FUNCTION vynvori_support\.support_rate_consume\(text,uuid,integer,integer\) FROM PUBLIC/);
  assert.match(code, /REVOKE ALL ON FUNCTION vynvori_support\.support_rate_prune\(timestamptz,integer\) FROM PUBLIC/);
  assert.match(code, /RETURNING b\.count INTO v_count/);
  assert.match(code, /WHERE b\.count < p_max/, "a refused request does not raise the count");
});

test("pure (0010): the rollback guards on the runner's lock, READ COMMITTED, journal and later migrations, has no CASCADE and no grant, and removes only its own objects", () => {
  const code = strip(DOWN());
  assert.match(code, /pg_advisory_xact_lock\(742110, 8\)/);
  assert.match(code, /transaction_isolation'\) <> 'read committed'/);
  assert.match(code, /0010_rate_limits is not applied/);
  assert.match(code, /file > '0010_rate_limits\.sql'/);
  assert.doesNotMatch(code, /\b(CASCADE|GRANT|TRUNCATE)\b/i);
  assert.deepEqual([...code.matchAll(/DROP\s+(FUNCTION|TABLE)\s+([\w.]+)/gi)].map(m => m[2]), ["vynvori_support.support_rate_prune", "vynvori_support.support_rate_consume", "vynvori_support.rate_limit_buckets", "vynvori_support.support_rate_operations"]);
  assert.deepEqual([...code.matchAll(/DELETE FROM ([\w.]+) WHERE file = '([\w.]+)'/g)].map(m => [m[1], m[2]]), [["vynvori_support_migrations.applied", "0010_rate_limits.sql"]], "only its own journal row");
});

test("pure (0010): the plan lists 0010 last", () => {
  const files = supportMigrationPlan().migrations;
  assert.equal(files[files.length - 1]!.file, "0010_rate_limits.sql");
});

test("pure: the library validates before any query and never leaks a driver error", async () => {
  let calls = 0;
  const pool = { query: async () => { calls += 1; return { rows: [{ admitted: true }] }; } } as unknown as Pool;
  const good = { operation: "CASE_OPEN" as const, ownerProfileId: OWNER, windowSeconds: 60, max: 3 };
  for (const bad of [{ ...good, operation: "OTHER" }, { ...good, ownerProfileId: OWNER.toUpperCase() }, { ...good, ownerProfileId: "x" }, { ...good, windowSeconds: 0 }, { ...good, windowSeconds: 86_401 },
    { ...good, windowSeconds: 1.5 }, { ...good, max: 0 }, { ...good, max: 1_000_001 }, { ...good, extra: 1 }, { ...good, max: undefined }, { ...good, windowSeconds: "60" }]) {
    await assert.rejects(consumeSupportRate(pool, bad as never), (error: unknown) => error instanceof SupportRateError && error.code === "INVALID_REQUEST");
  }
  assert.equal(calls, 0, "no query for a malformed call");
  assert.equal(await consumeSupportRate(pool, good), true);
  const unexpected = { query: async () => ({ rows: [{ admitted: "yes" }] }) } as unknown as Pool;
  await assert.rejects(consumeSupportRate(unexpected, good), (error: unknown) => error instanceof SupportRateError && error.code === "UNAVAILABLE");
  const failing = { query: async () => { throw Object.assign(new Error("password authentication failed for user secret-role"), { code: "28P01" }); } } as unknown as Pool;
  await assert.rejects(consumeSupportRate(failing, good), (error: unknown) => error instanceof SupportRateError && error.code === "UNAVAILABLE" && !/secret-role/.test(String((error as Error).message)));
  const malformed = { query: async () => { throw Object.assign(new Error("malformed rate request"), { code: "22023" }); } } as unknown as Pool;
  await assert.rejects(consumeSupportRate(malformed, good), (error: unknown) => error instanceof SupportRateError && error.code === "INVALID_REQUEST");
  assert.deepEqual([...SUPPORT_RATE_OPERATIONS], ["CASE_OPEN", "CASE_READ", "STAFF_READ", "STAFF_WRITE"]);
});

test("pure: the module has no timer, no retry, no default window and no provider client", () => {
  const code = read("../src/support-rate.ts").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(code, /\b(setTimeout|setInterval|setImmediate|retry|fetch\()/i);
  assert.doesNotMatch(code, /windowSeconds\s*=\s*\d|max\s*=\s*\d/, "no numeric default for a limit");
});

// ---- Postgres: behaviour as a restricted role -----------------------------------------------------------------------------------------------------------

test("0010 rate limits on a disposable database: admission, windows, isolation per owner and operation, bounds, privileges and rollback up -> down -> up (Postgres)", { skip: supportTarget.skip }, async () => {
  assert.ok(supportTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M8A_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const admin: Client = await freshSupport("rate");
  const role = "m8a_rate_" + randomBytes(6).toString("hex"); // roles are cluster-global: never a fixed name
  let pool: Pool | undefined;
  try {
    pool = (await supportPool("rate", "standard")).pool;
    const count = async () => (await admin.query("SELECT coalesce(sum(count),0)::int AS n FROM vynvori_support.rate_limit_buckets")).rows[0].n as number;
    const call = (client: Pick<Client, "query">, op: string, owner: string | null, window: number | null, max: number | null) =>
      client.query("SELECT vynvori_support.support_rate_consume($1::text,$2::uuid,$3::integer,$4::integer) AS r", [op, owner, window, max]).then(result => result.rows[0].r as boolean);

    // PUBLIC cannot execute either command: a role with no grant is refused, a role granted EXECUTE (the rollout's runtime role) is admitted.
    await admin.query(`CREATE ROLE ${role} NOLOGIN`);
    await admin.query(`GRANT USAGE ON SCHEMA vynvori_support TO ${role}`);
    await admin.query(`SET ROLE ${role}`);
    try {
      await assert.rejects(call(admin, "CASE_OPEN", OWNER, 60, 2), /permission denied for function support_rate_consume/);
      await assert.rejects(admin.query("SELECT vynvori_support.support_rate_prune(now() - interval '1 day', 60)"), /permission denied for function support_rate_prune/);
      await assert.rejects(admin.query("SELECT * FROM vynvori_support.rate_limit_buckets"), /permission denied for table rate_limit_buckets/, "the table is reachable only through the commands");
    } finally { await admin.query("RESET ROLE"); }
    await admin.query(`GRANT EXECUTE ON FUNCTION vynvori_support.support_rate_consume(text,uuid,integer,integer), vynvori_support.support_rate_prune(timestamptz,integer) TO ${role}`);
    await admin.query(`SET ROLE ${role}`);
    try {
      assert.equal(await call(admin, "CASE_OPEN", OWNER, 3600, 2), true, "the granted role may count");
      await assert.rejects(admin.query("SELECT * FROM vynvori_support.rate_limit_buckets"), /permission denied/);
    } finally { await admin.query("RESET ROLE"); }
    await admin.query("DELETE FROM vynvori_support.rate_limit_buckets");

    // Admission up to the maximum, then refusal; a refusal never raises the count.
    assert.deepEqual([await call(admin, "CASE_OPEN", OWNER, 3600, 3), await call(admin, "CASE_OPEN", OWNER, 3600, 3), await call(admin, "CASE_OPEN", OWNER, 3600, 3)], [true, true, true]);
    assert.equal(await call(admin, "CASE_OPEN", OWNER, 3600, 3), false);
    assert.equal(await call(admin, "CASE_OPEN", OWNER, 3600, 3), false);
    assert.equal(await count(), 3, "refusals do not raise the count");
    // Another owner and another operation have their own bucket.
    assert.equal(await call(admin, "CASE_OPEN", OTHER, 3600, 3), true);
    assert.equal(await call(admin, "CASE_READ", OWNER, 3600, 3), true);
    assert.equal(await call(admin, "STAFF_READ", OWNER, 3600, 3), true);
    assert.equal(await call(admin, "STAFF_WRITE", OWNER, 3600, 3), true);
    assert.equal(await call(admin, "CASE_OPEN", OWNER, 3600, 4), true, "a raised maximum admits within the same window");
    assert.equal(await call(admin, "CASE_OPEN", OWNER, 3600, 4), false);

    // Concurrency: 40 simultaneous requests against a maximum of 10 admit exactly 10.
    const racers = await Promise.all(Array.from({ length: 40 }, () => call(pool!, "CASE_READ", OTHER, 3600, 10)));
    assert.equal(racers.filter(Boolean).length, 10, "exactly the maximum is admitted under contention");

    // Bounds and malformed input: SQLSTATE 22023 (the library maps class 22 to INVALID_REQUEST), nothing written.
    const before = await count();
    const bad: [string, string | null, number | null, number | null][] = [["NOPE", OWNER, 60, 1], ["CASE_OPEN", OWNER, 0, 1], ["CASE_OPEN", OWNER, 86401, 1], ["CASE_OPEN", OWNER, 60, 0], ["CASE_OPEN", OWNER, 60, 1000001],
      ["CASE_OPEN", null, 60, 1], ["CASE_OPEN", OWNER, null, 1], ["CASE_OPEN", OWNER, 60, null]];
    for (const args of bad) await assert.rejects(call(admin, args[0], args[1], args[2], args[3]), (error: unknown) => (error as { code?: string }).code === "22023", JSON.stringify(args));
    assert.equal(await count(), before);
    assert.equal(await call(admin, "CASE_OPEN", OTHER, 86400, 1_000_000), true, "the structural ceilings themselves are accepted");
    await admin.query("DELETE FROM vynvori_support.rate_limit_buckets WHERE bucket_key = 'CASE_OPEN:' || $1::text AND window_start < now() - interval '1 hour'", [OTHER]); // a day-long window may start before the prune cut-off below

    // Through the library on the real pool.
    assert.equal(await consumeSupportRate(pool, { operation: "STAFF_WRITE", ownerProfileId: OTHER, windowSeconds: 3600, max: 1 }), true);
    assert.equal(await consumeSupportRate(pool, { operation: "STAFF_WRITE", ownerProfileId: OTHER, windowSeconds: 3600, max: 1 }), false);

    // Prune: refuses a cut-off inside the longest window, removes only ended windows.
    await admin.query("INSERT INTO vynvori_support.rate_limit_buckets(bucket_key, window_start, count) VALUES ('CASE_OPEN:' || $1::text, now() - interval '2 days', 5)", [OTHER]);
    await assert.rejects(pruneSupportRate(pool, { olderThan: new Date(Date.now() - 1000), longestWindowSeconds: 3600 }), (error: unknown) => error instanceof SupportRateError && error.code === "INVALID_REQUEST", "a live window is never reset");
    const removed = await pruneSupportRate(pool, { olderThan: new Date(Date.now() - 2 * 3600 * 1000), longestWindowSeconds: 3600 });
    assert.equal(removed, 1, "only the two-day-old window");
    assert.ok(await count() > 0, "live windows stay");

    // Rollback: refuses below READ COMMITTED; up -> down -> up leaves 0001 to 0009 in place and the journal consistent.
    await admin.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    await assert.rejects(admin.query(DOWN()), /READ COMMITTED/);
    await admin.query("ROLLBACK");
    await admin.query(`DROP OWNED BY ${role}`); // the probe role's grants would otherwise block the drop of the functions
    await admin.query(DOWN());
    assert.equal((await admin.query("SELECT to_regclass('vynvori_support.rate_limit_buckets') AS t")).rows[0].t, null);
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support' AND p.proname LIKE 'support_rate_%'")).rows[0].n, 0);
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support_migrations.applied WHERE file = '0010_rate_limits.sql'")).rows[0].n, 0);
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support_migrations.applied")).rows[0].n, 9, "0001 to 0009 stay applied");
    await assert.rejects(admin.query(DOWN()), /0010_rate_limits is not applied/, "a second rollback refuses");
    const result = await applySupportMigrations(admin, { database: databaseFor("rate"), role: "synthetic", planSha256: supportMigrationPlan().digest });
    assert.equal(result.applied, 1, "only 0010 applies again");
    assert.equal(await call(admin, "CASE_OPEN", OWNER, 60, 1), true, "usable again");
    // A later journaled migration blocks the rollback.
    await admin.query("INSERT INTO vynvori_support_migrations.applied(file, sha256) VALUES ('0011_later.sql', repeat('c',64))");
    await assert.rejects(admin.query(DOWN()), /later support migration is applied/);
    await admin.query("DELETE FROM vynvori_support_migrations.applied WHERE file = '0011_later.sql'");
  } finally {
    await pool?.end().catch(() => undefined);
    await admin.query("RESET ROLE").catch(() => undefined);
    await admin.query(`DROP OWNED BY ${role}`).catch(() => undefined);
    await admin.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
    await admin.end().catch(() => undefined);
    await dropSupport("rate").catch(() => undefined);
  }
});
