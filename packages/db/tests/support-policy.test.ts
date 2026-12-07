import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { SupportPolicyVersionV1Schema, type SupportCaseStateV1 } from "@vynvori/contracts/support-internal";
import { applySupportMigrations, supportMigrationPlan } from "../src/support-migrations";
import { openCustomerCase, openSystemCase, transitionCase } from "../src/support-cases";
import { SUPPORT_DEADLINE_KINDS, SUPPORT_DEADLINE_STATUSES, findOverdueCases, getCaseDeadlines, getPolicyInForce } from "../src/support-policy";
import { STORE, dropCaseRoles, insertProfile, newCaseRoles, poolAsRole, prepareCaseRuntime, q, seedStaff } from "./support-cases-fixture";
import { databaseFor, dropSupport, freshSupport, supportPool, supportTarget } from "./support-fixture";

/**
 * M8a SA4 (ADR-0027 D10). The pure tests always run. The Postgres tests need the CI `db-integration` job (or a local throwaway server); without a
 * database they skip and are reported NOT_RUN, never as a pass. Every number below is a SYNTHETIC test fixture: the founder sets the real values and
 * no production file exports any of them.
 */
const here = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const migrationSql = () => readFileSync(here("../support-migrations/0004_policy_versions.sql"), "utf8");
const rollbackSql = () => readFileSync(here("../support-migrations/rollback/0004_policy_versions.down.sql"), "utf8");
const rollback5Sql = () => readFileSync(here("../support-migrations/rollback/0005_notifications.down.sql"), "utf8"); // 0005 (SA5) sits above 0004: it goes first
const rollback8Sql = () => readFileSync(here("../support-migrations/rollback/0010_rate_limits.down.sql"), "utf8") + "\n" + readFileSync(here("../support-migrations/rollback/0009_remedies_hardening.down.sql"), "utf8") + "\n" + readFileSync(here("../support-migrations/rollback/0008_quarantine_releases.down.sql"), "utf8") + "\n" + readFileSync(here("../support-migrations/rollback/0007_remedies.down.sql"), "utf8") + "\n" + readFileSync(here("../support-migrations/rollback/0006_reconciliation.down.sql"), "utf8"); // 0008 (SA9) and 0006 (SA7, rolled back right after it) sit above 0005: it goes before it
const strip = (sql: string) => sql.split("\n").filter(line => !line.trim().startsWith("--")).join("\n");
type Row = Record<string, unknown>;
const sqlMessage = (pattern: RegExp) => (error: unknown) => pattern.test((error as Error).message);
const sqlCode = (code: string) => (error: unknown) => (error as { code?: string }).code === code;

const SYNTHETIC_FIRST_RESPONSE_SECONDS = 3600, SYNTHETIC_MAX_HOLD_SECONDS = 7200, SYNTHETIC_TINY_FIRST_RESPONSE_SECONDS = 1;
const NUMERIC_COLUMNS = ["max_hold_seconds", "first_response_seconds", "remedy_decision_seconds", "remedy_execution_seconds", "step_up_max_age_seconds",
  "two_person_threshold_units", "notification_retry_count", "stale_notice_seconds", "case_message_max_chars", "case_attachment_max"] as const;
const camel = (name: string) => name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
const POLICY_FUNCTIONS = ["support_policy_write_guard", "support_policy_approval_check", "support_policy_version_create", "support_policy_decide", "support_policy_in_force",
  "support_case_deadlines", "support_policy_invariant_violations"];
const CREATE_ARGS = "$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12";
type Numbers = Partial<Record<(typeof NUMERIC_COLUMNS)[number], number>>;
const createArgs = (version: string, numbers: Numbers, actor = "founder-synthetic") => [version, ...NUMERIC_COLUMNS.map(column => numbers[column] ?? null), actor];
/** State shared by the order-dependent sub-tests of the Postgres test (they walk ONE approval chain on purpose). */
const ctx: { noPolicyCases: string[]; gapCases: string[]; guardCases: string[]; b: string; h: string } = { noPolicyCases: [], gapCases: [], guardCases: [], b: "", h: "" };

// ---- pure: the migration, the contract and the library ----------------------------------------------------------------------------------

test("pure: the SQL numeric columns equal the contract's no-values policy shape, all nullable, none with a default", () => {
  const sql = strip(migrationSql());
  const table = sql.slice(sql.indexOf("CREATE TABLE vynvori_support.support_policy_versions("), sql.indexOf("CREATE TABLE vynvori_support.policy_approvals("));
  const columns = [...table.matchAll(/^\s{2}([a-z_]+) integer NULL CONSTRAINT/gm)].map(match => match[1]!);
  assert.deepEqual(columns, [...NUMERIC_COLUMNS]);
  assert.deepEqual([...columns.map(camel)].sort(), Object.keys(SupportPolicyVersionV1Schema.shape).filter(key => key !== "policyVersion").sort(), "the SQL columns and SupportPolicyVersionV1 are the same ten fields");
  assert.ok(!/integer[^,\n]*\bDEFAULT\b/i.test(table), "no numeric column has a default");
  assert.ok(!/integer NOT NULL/i.test(table), "no numeric column is mandatory: unset is a legal value");
  const unset = Object.fromEntries([["policyVersion", "syn"], ...NUMERIC_COLUMNS.map(column => [camel(column), null])]);
  assert.deepEqual(SupportPolicyVersionV1Schema.parse(unset), unset);
  assert.throws(() => SupportPolicyVersionV1Schema.parse({ ...unset, maxHoldSeconds: 0 }), "zero is not a value");
});

test("pure: 0004 is additive and holds no value: no GRANT, role, owner change, drop, seed row, default number, clock read in a reader, or foreign schema", () => {
  const sql = strip(migrationSql());
  assert.doesNotMatch(sql, /\b(GRANT|CREATE\s+ROLE|OWNER\s+TO|DROP|CASCADE|CREATE\s+OR\s+REPLACE|CREATE\s+EXTENSION|vynvori_ledger|vynvori_composition|medusa)\b/i);
  assert.ok(!/\bALTER\s+TABLE\s+vynvori_support\.(support_cases|case_events|case_evidence|case_assignments|case_intake_keys|staff_grants|staff_grant_events|staff_audit)\b/i.test(sql), "no existing table is altered");
  assert.deepEqual([...new Set([...sql.matchAll(/ALTER\s+TABLE\s+(\S+)\s+ENABLE\s+ALWAYS\s+TRIGGER/gi)].map(match => match[1]!.split(".")[1]))].sort(), ["policy_approvals", "support_policy_versions"]);
  const inserts = [...sql.matchAll(/INSERT\s+INTO\s+(\S+)/gi)].map(match => match[1]);
  assert.deepEqual(inserts, ["vynvori_support.support_policy_versions(policy_version,", "vynvori_support.policy_approvals(approval_id,"], "the only INSERTs are inside the two operator functions");
  for (const name of ["support_policy_in_force", "support_case_deadlines"]) {
    const start = sql.indexOf("CREATE FUNCTION vynvori_support." + name + "("), body = sql.slice(start, sql.indexOf("$fn$;", sql.indexOf("$fn$", start) + 4));
    assert.ok(body.length > 100, name);
    assert.doesNotMatch(body, /\bnow\s*\(|\bclock_timestamp|\bcurrent_timestamp|\bstatement_timestamp|\btransaction_timestamp|\b(INSERT|UPDATE|DELETE)\b/i, name + " reads no clock and writes nothing");
  }
  assert.ok(!/DEFAULT\s+-?\d/.test(sql), "no numeric default anywhere");
  assert.ok(!/\bVALUES\s*\(\s*'?\d/.test(sql), "no seeded value");
  const functions = [...sql.matchAll(/CREATE FUNCTION vynvori_support\.([a-z_]+)\(/g)].map(match => match[1]);
  assert.deepEqual([...functions].sort(), [...POLICY_FUNCTIONS].sort());
  assert.equal([...sql.matchAll(/SECURITY DEFINER/g)].length, 3, "exactly three definers: two operator functions and the policy reader");
});

test("pure: the rollback is guarded, non-destructive, and drops exactly what the migration created", () => {
  const up = strip(migrationSql()), down = strip(rollbackSql());
  assert.match(down, /pg_advisory_xact_lock\(742110, 8\)/, "runner lock key 8");
  assert.match(down, /refusing rollback/);
  assert.match(down, /READ COMMITTED/);
  assert.ok(!/\b(GRANT|CASCADE|TRUNCATE)\b/i.test(down) && !/DELETE\s+FROM\s+vynvori_support\./i.test(down), "no grant, no cascade, no row deletion (only the journal row)");
  assert.equal([...down.matchAll(/DROP TABLE/g)].length, 2);
  const created = [...up.matchAll(/CREATE FUNCTION vynvori_support\.([a-z_]+)\(/g)].map(match => match[1]!).sort();
  const dropped = [...down.matchAll(/DROP FUNCTION vynvori_support\.([a-z_]+)\(/g)].map(match => match[1]!).sort();
  assert.deepEqual(dropped, created, "the rollback drops every function the migration created, and nothing else");
  assert.equal([...down.matchAll(/DELETE FROM vynvori_support_migrations\.applied WHERE file = '0004_policy_versions\.sql'/g)].length, 1);
});

test("pure: nothing under apps/ or packages/commerce imports the policy module, and the module is read-only with no approval path, timer or clock", () => {
  const roots = [here("../../../apps"), here("../../commerce/src")];
  const offenders: string[] = [];
  const walk = (directory: string) => {
    for (const name of readdirSync(directory)) {
      if (name === "node_modules" || name === ".next") continue;
      const path = join(directory, name), info = statSync(path);
      if (info.isDirectory()) { walk(path); continue; }
      if (!/\.(ts|tsx|mjs|js)$/.test(name) || /\.test\.|[\\/]tests[\\/]/.test(path)) continue;
      if (/@vynvori\/db\/support-policy/.test(readFileSync(path, "utf8"))) offenders.push(path);
    }
  };
  for (const root of roots) walk(root);
  assert.deepEqual(offenders, [], "no runtime module imports @vynvori/db/support-policy until a gated route step does");
  const source = readFileSync(here("../src/support-policy.ts"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").split("\n").filter(line => !line.trim().startsWith("//")).join("\n");
  assert.ok(!/support_policy_decide|support_policy_version_create|INSERT\s+INTO|UPDATE\s+vynvori|DELETE\s+FROM|\bGRANT\b/i.test(source), "the library cannot create, approve, withdraw, change or delete a policy");
  assert.ok(!/Date\.now|new Date\(\)|now\(\)|clock_timestamp|setInterval|setTimeout/.test(source), "no clock and no timer: the caller supplies the instant");
  assert.ok(!/process\.env/.test(source), "no configuration is read from the environment: every number lives in the database and is null until the founder sets it");
  assert.ok(!/from "(openai|@anthropic-ai|stripe|@medusajs)/.test(source), "no provider client");
  assert.deepEqual([...SUPPORT_DEADLINE_KINDS], ["first_response", "hold_resolution"]);
  assert.deepEqual([...SUPPORT_DEADLINE_STATUSES], ["pending", "overdue", "met", "missed"]);
});

class FakePool {
  readonly calls: { text: string; values: unknown[] }[] = [];
  constructor(private readonly answer: (text: string, values: unknown[]) => unknown) {}
  async query(text: string, values: unknown[] = []) {
    this.calls.push({ text, values });
    const result = this.answer(text, values);
    if (result instanceof Error) throw result;
    return { rows: result as unknown[] };
  }
}
const fake = (answer: (text: string, values: unknown[]) => unknown) => { const pool = new FakePool(answer); return { pool: pool as unknown as Pool, calls: pool.calls }; };
const CASE_ID = "00000000-0000-4000-8000-0000000000c1";
const deadlineRow = (overrides: Row = {}): Row => ({ case_id: CASE_ID, storefront_id: STORE, case_kind: "quality_issue", case_state: "open", deadline_kind: "first_response", policy_version: "syn-v1",
  started_at: "2026-01-01T00:00:00.000000Z", due_at: "2026-01-01T01:00:00.000000Z", met_at: null, status: "overdue", ...overrides });

test("library: malformed input is refused before any SQL; the clock, the limit and the storefront are required and checked", async () => {
  const { pool, calls } = fake(() => []);
  const bad: unknown[] = [undefined, {}, { at: "2026-01-01" }, { at: new Date("nope") }, { at: new Date(), extra: 1 }];
  for (const input of bad) assert.deepEqual(await getPolicyInForce(pool, input as never), { ok: false, code: "INVALID_REQUEST" });
  const asOf = new Date("2026-01-01T02:00:00Z");
  for (const input of [undefined, {}, { asOf }, { limit: 5 }, { asOf: new Date("x"), limit: 5 }, { asOf, limit: 0 }, { asOf, limit: -1 }, { asOf, limit: 1.5 }, { asOf, limit: 2_147_483_647 }, { asOf, limit: 5, storefrontId: "Bad_Store" }, { asOf, limit: 5, extra: true }])
    assert.deepEqual(await findOverdueCases(pool, input as never), { ok: false, code: "INVALID_REQUEST" }, JSON.stringify(input));
  for (const input of [undefined, {}, { caseId: CASE_ID }, { asOf }, { caseId: "not-a-uuid", asOf }, { caseId: CASE_ID, asOf, extra: 1 }])
    assert.deepEqual(await getCaseDeadlines(pool, input as never), { ok: false, code: "INVALID_REQUEST" });
  for (const text of ["2026-01-01", "2026-01-01T02:00:00", "2026-01-01 02:00:00Z", "2026-13-01T02:00:00Z", "2026-01-01T02:00:00.1234567Z", "now"])
    assert.deepEqual(await getPolicyInForce(pool, { at: text }), { ok: false, code: "INVALID_REQUEST" }, text);
  assert.equal(calls.length, 0, "no SQL ran for any malformed input");
  const micro = fake(() => [{ r: { inForce: false } }]);
  await getPolicyInForce(micro.pool, { at: "2026-01-01T02:00:00.123456Z" });
  assert.deepEqual(micro.calls[0]!.values, ["2026-01-01T02:00:00.123456Z"], "a stored microsecond instant reaches the database untruncated");
});

test("library: the finder asks for one extra row, reports truncation, returns frozen results and never passes a default clock or limit", async () => {
  const rows = [deadlineRow(), deadlineRow({ case_id: "00000000-0000-4000-8000-0000000000c2" }), deadlineRow({ case_id: "00000000-0000-4000-8000-0000000000c3" })];
  const { pool, calls } = fake(() => rows);
  const asOf = new Date("2026-01-01T02:00:00Z");
  const cut = await findOverdueCases(pool, { asOf, limit: 2 });
  assert.ok(cut.ok && cut.truncated && cut.overdue.length === 2 && cut.asOf === asOf.toISOString());
  assert.deepEqual(calls[0]!.values, [asOf.toISOString(), null, null, true, 3], "limit + 1 rows are requested; overdue only; no case; no storefront");
  assert.ok(Object.isFrozen(cut) && Object.isFrozen(cut.overdue) && Object.isFrozen(cut.overdue[0]));
  const whole = await findOverdueCases(pool, { asOf, limit: 3, storefrontId: STORE });
  assert.ok(whole.ok && !whole.truncated && whole.overdue.length === 3);
  assert.deepEqual(calls[1]!.values, [asOf.toISOString(), null, STORE, true, 4]);
  const one = await getCaseDeadlines(pool, { caseId: CASE_ID, asOf });
  assert.ok(one.ok && one.deadlines.length === 3);
  assert.deepEqual(calls[2]!.values, [asOf.toISOString(), CASE_ID, null, false, SUPPORT_DEADLINE_KINDS.length]);
  assert.match(calls[0]!.text, /FROM vynvori_support\.support_case_deadlines\(/);
  assert.ok(!/INSERT|UPDATE|DELETE/i.test(calls[0]!.text), "a SELECT of one report function");
});

test("library: a database failure is UNAVAILABLE without the driver error, a data exception is INVALID_REQUEST, and an unexpected row shape is UNAVAILABLE", async () => {
  const asOf = new Date("2026-01-01T02:00:00Z");
  const boom = Object.assign(new Error("password=hunter2 host=db.internal"), { code: "08006" });
  const unavailable = await findOverdueCases(fake(() => boom).pool, { asOf, limit: 1 });
  assert.deepEqual(unavailable, { ok: false, code: "UNAVAILABLE" });
  assert.ok(!JSON.stringify(unavailable).includes("hunter2"), "the raw driver error is dropped");
  assert.deepEqual(await getPolicyInForce(fake(() => boom).pool, { at: asOf }), { ok: false, code: "UNAVAILABLE" });
  const malformed = Object.assign(new Error("bad"), { code: "22023" });
  assert.deepEqual(await findOverdueCases(fake(() => malformed).pool, { asOf, limit: 1 }), { ok: false, code: "INVALID_REQUEST" });
  for (const row of [{ ...deadlineRow(), owner_profile_id: randomUUID() }, deadlineRow({ status: "late" }), deadlineRow({ deadline_kind: "remedy_decision" }), deadlineRow({ policy_version: "has space" }), deadlineRow({ due_at: null })])
    assert.deepEqual(await findOverdueCases(fake(() => [row]).pool, { asOf, limit: 1 }), { ok: false, code: "UNAVAILABLE" }, JSON.stringify(row));
  const zeroes = Object.fromEntries(NUMERIC_COLUMNS.map(column => [camel(column), 0]));
  for (const r of [null, undefined, { inForce: true }, { inForce: true, approvedAt: "x", approvalSeq: 0, policy: {} }, { inForce: false, extra: 1 },
    { inForce: true, approvedAt: "2026-01-01T00:00:00.000000Z", approvalSeq: 1, policy: { policyVersion: "syn", ...zeroes } }])
    assert.deepEqual(await getPolicyInForce(fake(() => [{ r }]).pool, { at: asOf }), { ok: false, code: "UNAVAILABLE" }, JSON.stringify(r));
  const none = await getPolicyInForce(fake(() => [{ r: { inForce: false } }]).pool, { at: asOf });
  assert.deepEqual(none, { ok: true, inForce: false });
  const set = await getPolicyInForce(fake(() => [{ r: { inForce: true, approvedAt: "2026-01-01T00:00:00.000000Z", approvalSeq: 2,
    policy: { policyVersion: "syn-v1", ...Object.fromEntries(NUMERIC_COLUMNS.map(column => [camel(column), column === "first_response_seconds" ? 5 : null])) } } }]).pool, { at: asOf });
  assert.ok(set.ok && set.inForce && set.policy.firstResponseSeconds === 5 && set.policy.maxHoldSeconds === null && Object.isFrozen(set.policy));
});

// ---- Postgres --------------------------------------------------------------------------------------------------------------------

test("0004 policy: journal, empty tables, definer set, privileges, approval state machine, binding, deadlines, finder, forged rows and rollback (Postgres)", { skip: supportTarget.skip }, async t => {
  assert.ok(supportTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M8A_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const roles = newCaseRoles();
  const monitorRole = "m8a_pmon_" + randomBytes(6).toString("hex");
  let admin = await freshSupport("policy");
  let rt: Pool | undefined, monitor: Pool | undefined, writer: Pool | undefined, boss: Pool | undefined;
  const all = <T,>(sql: string, values: unknown[] = []) => admin.query(sql, values).then(result => result.rows as T[]);
  const scalar = async (sql: string, values: unknown[] = []) => Object.values((await admin.query(sql, values)).rows[0] as Row)[0];
  try {
    const owned = await prepareCaseRuntime(admin, roles);
    assert.ok(owned >= 20, "the rollout re-own reached the policy functions too: " + owned);
    // What the founder-run rollout would add for SA4 (proposal only; this migration grants nothing): the definer may write the two tables, the runtime
    // role may read the policy in force, and ONE monitor role may run the report-only readers.
    await admin.query(`GRANT SELECT, INSERT ON vynvori_support.support_policy_versions, vynvori_support.policy_approvals TO ${q(roles.definer)}`);
    await admin.query(`GRANT EXECUTE ON FUNCTION vynvori_support.support_policy_in_force(timestamptz) TO ${q(roles.runtime)}`);
    await admin.query(`CREATE ROLE ${q(monitorRole)} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB`);
    await admin.query(`GRANT USAGE ON SCHEMA vynvori_support TO ${q(monitorRole)}`);
    await admin.query(`GRANT SELECT ON vynvori_support.support_cases, vynvori_support.case_events, vynvori_support.support_policy_versions, vynvori_support.policy_approvals TO ${q(monitorRole)}`);
    await admin.query(`GRANT EXECUTE ON FUNCTION vynvori_support.support_case_deadlines(timestamptz,uuid,text,boolean,integer), vynvori_support.support_policy_invariant_violations() TO ${q(monitorRole)}`);
    rt = await poolAsRole("policy", roles.runtime, 3); monitor = await poolAsRole("policy", monitorRole, 2); writer = await poolAsRole("policy", roles.writer, 1);
    const staff = await seedStaff(admin);
    const customer = await insertProfile(admin);
    let seq = 0; const key = (label: string) => `${label}-${++seq}-${randomUUID().slice(0, 8)}`;
    const counts = async () => Object.fromEntries(await Promise.all(["support_cases", "case_events", "case_evidence", "case_assignments", "case_intake_keys", "staff_audit", "support_policy_versions", "policy_approvals"].map(
      async table => [table, await scalar(`SELECT count(*)::int FROM vynvori_support.${table}`)])));
    const policyInvariants = async () => (await all<Row>("SELECT v_ref, v_invariant FROM vynvori_support.support_policy_invariant_violations()")).map(row => row.v_invariant);
    const caseInvariants = async () => all<Row>("SELECT v_case_id, v_invariant FROM vynvori_support.support_case_invariant_violations()");
    const createVersion = (version: string, numbers: Numbers, actor?: string) => admin.query(`SELECT vynvori_support.support_policy_version_create(${CREATE_ARGS}) AS v`, createArgs(version, numbers, actor));
    const decide = (id: string, version: string, action: "approve" | "withdraw", reason = "founder_decision", actor = "founder-synthetic") =>
      admin.query("SELECT vynvori_support.support_policy_decide($1,$2,$3,$4,$5) AS s", [id, version, action, actor, reason]).then(result => Number((result.rows[0] as Row).s));
    const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const inForce = (at: Date) => getPolicyInForce(rt!, { at });
    const soon = (offsetMs = 0) => new Date(Date.now() + 50 + offsetMs); // a small positive margin: the JS clock truncates to milliseconds, the database keeps microseconds
    const openCustomer = async (subject = "op-" + randomUUID().slice(0, 8)) => {
      const result = await openCustomerCase(rt!, { ownerProfileId: customer, storefrontId: STORE, subjectRef: subject, intakeKey: key("intake") });
      assert.ok(result.ok, JSON.stringify(result)); return result;
    };
    const openHold = async () => {
      const result = await openSystemCase(rt!, { ownerProfileId: customer, storefrontId: STORE, kind: "provider_unknown", sourceKind: "unknown_hold", sourceRef: "hold-" + randomUUID().slice(0, 8), subjectRef: "op-" + randomUUID().slice(0, 8), actor: "ledger-observer" });
      assert.ok(result.ok, JSON.stringify(result)); return result;
    };
    const move = (caseId: string, to: SupportCaseStateV1, expectedRevision: number, actor = staff.support) =>
      transitionCase(rt!, { actorProfileId: actor, caseId, storefrontId: STORE, toState: to, expectedRevision, reasonCode: "synthetic_test", commandKey: key("move") });
    const deadlines = async (caseId: string, asOf = soon()) => { const result = await getCaseDeadlines(monitor!, { caseId, asOf }); assert.ok(result.ok, JSON.stringify(result)); return result.deadlines; };
    const dueIn = async (caseId: string, seconds: number) => scalar("SELECT vynvori_support.support_ts(created_at + make_interval(secs => $2)) FROM vynvori_support.support_cases WHERE case_id = $1", [caseId, seconds]);
    const ids = { a1: randomUUID(), w1: randomUUID(), a3: randomUUID(), a4: randomUUID(), w5: randomUUID() };

    await t.test("the plan applied through the runner; both tables start empty; every number column is nullable with no default; the definer set and privileges are exact", async () => {
      const journal = (await all<{ file: string; sha256: string }>("SELECT file, sha256 FROM vynvori_support_migrations.applied ORDER BY file"));
      assert.deepEqual(journal, supportMigrationPlan().migrations.map(migration => ({ file: migration.file, sha256: migration.sha256 })));
      assert.ok(journal.some(row => row.file === "0004_policy_versions.sql"));
      assert.equal(await scalar("SELECT count(*)::int FROM vynvori_support.support_policy_versions"), 0, "no version is seeded");
      assert.equal(await scalar("SELECT count(*)::int FROM vynvori_support.policy_approvals"), 0, "no approval is seeded");
      const columns = await all<Row>("SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'vynvori_support' AND table_name = 'support_policy_versions' AND column_name = ANY ($1)", [[...NUMERIC_COLUMNS]]);
      assert.equal(columns.length, NUMERIC_COLUMNS.length);
      for (const column of columns) assert.ok(column.data_type === "integer" && column.is_nullable === "YES" && column.column_default === null, String(column.column_name) + " is a nullable integer with no default");
      const policyFunctions = await all<Row>("SELECT proname, prosecdef, provolatile, (proconfig @> ARRAY['search_path=pg_catalog, pg_temp']::text[]) AS pinned, has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support' AND proname = ANY ($1) ORDER BY proname", [POLICY_FUNCTIONS]);
      assert.deepEqual(policyFunctions.map(row => row.proname), [...POLICY_FUNCTIONS].sort());
      assert.deepEqual(policyFunctions.filter(row => row.prosecdef).map(row => row.proname), ["support_policy_decide", "support_policy_in_force", "support_policy_version_create"]);
      assert.ok(policyFunctions.every(row => row.pinned === true && row.public_exec === false), "every policy function pins search_path and is closed to PUBLIC");
      assert.deepEqual(policyFunctions.filter(row => row.provolatile === "s").map(row => row.proname), ["support_case_deadlines", "support_policy_in_force", "support_policy_invariant_violations"], "the readers are STABLE");
      const triggers = await all<{ tgenabled: string }>(`SELECT t.tgenabled FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'vynvori_support' AND NOT t.tgisinternal AND c.relname IN ('support_policy_versions','policy_approvals')`);
      assert.equal(triggers.length, 7);
      assert.ok(triggers.every(trigger => trigger.tgenabled === "A"), "every guard is ENABLE ALWAYS");
      assert.ok(!(await all<Row>("SELECT column_name FROM information_schema.columns WHERE table_schema = 'vynvori_support' AND table_name IN ('support_policy_versions','policy_approvals')")).some(row => /email|mail|claim|amount|price|currency|credit|balance|refund|cost/i.test(String(row.column_name))), "no email, claim or money column");
    });

    await t.test("the runtime role can read the policy but can never create, approve or withdraw one; neither can a role that merely holds INSERT or pg_write_all_data, nor a superuser", async () => {
      assert.deepEqual(await inForce(soon()), { ok: true, inForce: false }, "no policy is the closed state");
      for (const sql of ["SELECT vynvori_support.support_policy_version_create('syn-x',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'rt')", "SELECT vynvori_support.support_policy_decide(gen_random_uuid(),'syn-x','approve','rt','founder_decision')"])
        await assert.rejects(rt!.query(sql), sqlCode("42501"), "the runtime role has no EXECUTE on an operator function");
      await assert.rejects(rt!.query("INSERT INTO vynvori_support.support_policy_versions(policy_version, created_by) VALUES ('syn-x','rt')"), sqlCode("42501"), "no table privilege");
      await assert.rejects(writer!.query("INSERT INTO vynvori_support.support_policy_versions(policy_version, created_by) VALUES ('syn-x','writer')"), sqlMessage(/written only by the policy functions/), "pg_write_all_data is refused by the guard");
      await assert.rejects(admin.query("INSERT INTO vynvori_support.support_policy_versions(policy_version, created_by) VALUES ('syn-x','superuser')"), sqlMessage(/written only by the policy functions/), "a superuser's direct write is refused too");
      await assert.rejects(admin.query("INSERT INTO vynvori_support.policy_approvals(approval_id, approval_seq, policy_version, action, approved_by, reason_code) VALUES (gen_random_uuid(),1,'syn-x','approve','su','founder_decision')"), sqlMessage(/written only by the policy functions/));
      await assert.rejects(rt!.query("SELECT * FROM vynvori_support.support_case_deadlines(now(), NULL, NULL, true, 5)"), sqlCode("42501"), "the reports need SELECT, which the runtime role lacks (invoker rights)");
      assert.deepEqual(await findOverdueCases(rt!, { asOf: soon(), limit: 5 }), { ok: false, code: "UNAVAILABLE" }, "the library maps that to UNAVAILABLE");
      const written = await counts();
      assert.deepEqual([written.support_policy_versions, written.policy_approvals], [0, 0], "nothing was written");
    });

    await t.test("with no approved policy there is no deadline and no overdue finding, however old the case", async () => {
      const a = await openCustomer(), h = await openHold();
      const farFuture = new Date(Date.now() + 400 * 24 * 3_600_000);
      assert.deepEqual((await getCaseDeadlines(monitor!, { caseId: a.caseId, asOf: farFuture })), { ok: true, deadlines: [] });
      assert.deepEqual((await getCaseDeadlines(monitor!, { caseId: h.caseId, asOf: farFuture })), { ok: true, deadlines: [] });
      assert.deepEqual(await findOverdueCases(monitor!, { asOf: farFuture, limit: 10 }), { ok: true, asOf: farFuture.toISOString(), truncated: false, overdue: [] });
      ctx.noPolicyCases = [a.caseId, h.caseId];
    });

    await t.test("versions are immutable and idempotent; every number is a positive integer or unset; an empty version cannot be approved", async () => {
      assert.equal((await createVersion("syn-v0", {})).rows[0]!.v, "syn-v0", "an all-unset version may exist");
      assert.equal((await createVersion("syn-v0", {})).rows[0]!.v, "syn-v0", "the same call again converges");
      await assert.rejects(createVersion("syn-v0", {}, "someone-else"), sqlCode("23505"), "same version, different actor");
      await createVersion("syn-v1", { first_response_seconds: SYNTHETIC_FIRST_RESPONSE_SECONDS, max_hold_seconds: SYNTHETIC_MAX_HOLD_SECONDS });
      await assert.rejects(createVersion("syn-v1", { first_response_seconds: SYNTHETIC_FIRST_RESPONSE_SECONDS + 1, max_hold_seconds: SYNTHETIC_MAX_HOLD_SECONDS }), sqlCode("23505"), "same version, different number");
      await createVersion("syn-v2", { first_response_seconds: SYNTHETIC_TINY_FIRST_RESPONSE_SECONDS, max_hold_seconds: SYNTHETIC_MAX_HOLD_SECONDS });
      for (const column of NUMERIC_COLUMNS) for (const bad of [0, -1]) await assert.rejects(createVersion("syn-bad", { [column]: bad } as Numbers), sqlCode("23514"), column + " = " + bad);
      await assert.rejects(createVersion("bad version", {}), sqlCode("23514"), "version shape");
      await assert.rejects(admin.query("SELECT vynvori_support.support_policy_version_create(NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'x')"), sqlCode("22023"));
      await assert.rejects(admin.query("UPDATE vynvori_support.support_policy_versions SET first_response_seconds = 5 WHERE policy_version = 'syn-v1'"), sqlMessage(/append-only/));
      await assert.rejects(admin.query("UPDATE vynvori_support.support_policy_versions SET first_response_seconds = NULL WHERE policy_version = 'syn-v1'"), sqlMessage(/append-only/), "a number can not be unset after the fact");
      await assert.rejects(admin.query("DELETE FROM vynvori_support.support_policy_versions WHERE policy_version = 'syn-v1'"), sqlMessage(/append-only/));
      await assert.rejects(admin.query("TRUNCATE vynvori_support.support_policy_versions"), sqlMessage(/append-only|cannot truncate a table referenced in a foreign key constraint/));
      await assert.rejects(decide(randomUUID(), "syn-v0", "approve"), sqlMessage(/no value set/), "an approval of nothing is refused");
      await assert.rejects(decide(randomUUID(), "syn-missing", "approve"), sqlCode("23514"), "an unknown version cannot be approved");
      await assert.rejects(admin.query("SELECT vynvori_support.support_policy_decide(gen_random_uuid(),'syn-v1','delete','x','founder_decision')"), sqlCode("22023"));
      await assert.rejects(decide(randomUUID(), "syn-v1", "approve", "Bad Reason"), sqlCode("23514"));
      assert.equal(await scalar("SELECT count(*)::int FROM vynvori_support.policy_approvals"), 0, "every refusal left no approval");
    });

    await t.test("a withdrawal can never be the first approval row, and an approval time can only be the time of its own statement", async () => {
      await assert.rejects(decide(randomUUID(), "syn-v1", "withdraw"), sqlMessage(/only the policy version in force can be withdrawn/), "nothing is in force to withdraw on an empty chain");
      assert.equal(await scalar("SELECT count(*)::int FROM vynvori_support.policy_approvals"), 0);
      // Even the function owner cannot back-date or future-date a row (the chain check compares with the statement clock).
      await admin.query("ALTER TABLE vynvori_support.policy_approvals DISABLE TRIGGER policy_approvals_write_guard");
      try {
        for (const at of ["now() - interval '1 hour'", "now() + interval '10 years'"])
          await assert.rejects(admin.query(`INSERT INTO vynvori_support.policy_approvals(approval_id, approval_seq, policy_version, action, approved_by, reason_code, decided_at) VALUES (gen_random_uuid(),1,'syn-v1','approve','owner','founder_decision',${at})`), sqlMessage(/time of this statement/), at);
      } finally { await admin.query("ALTER TABLE vynvori_support.policy_approvals ENABLE ALWAYS TRIGGER policy_approvals_write_guard"); }
      assert.equal(await scalar("SELECT count(*)::int FROM vynvori_support.policy_approvals"), 0);
    });

    await t.test("the approval chain is a state machine: approve, replay, conflict, repeat refused, withdraw only the version in force, nothing older resurrects; time is database time", async () => {
      assert.equal(await decide(ids.a1, "syn-v1", "approve"), 1);
      assert.equal(await decide(ids.a1, "syn-v1", "approve"), 1, "a replay converges on the same number");
      assert.equal(await scalar("SELECT count(*)::int FROM vynvori_support.policy_approvals"), 1, "a replay writes nothing");
      await assert.rejects(decide(ids.a1, "syn-v2", "approve"), sqlCode("23505"), "same id, different version");
      await assert.rejects(decide(ids.a1, "syn-v1", "approve", "other_reason"), sqlCode("23505"), "same id, different reason");
      await assert.rejects(decide(ids.a1, "syn-v1", "approve", "founder_decision", "someone-else"), sqlCode("23505"), "same id, different actor");
      await assert.rejects(decide(randomUUID(), "syn-v1", "approve"), sqlMessage(/already in force/), "a second approval of the version in force");
      await assert.rejects(decide(randomUUID(), "syn-v2", "withdraw"), sqlMessage(/only the policy version in force can be withdrawn/));
      // Exact instants (microsecond arithmetic in SQL): the policy in force is a pure function of the two immutable tables and the instant asked.
      const atSeq = async (n: number, shift: string) => (await admin.query("SELECT vynvori_support.support_policy_in_force(decided_at + $2::interval) AS r FROM vynvori_support.policy_approvals WHERE approval_seq = $1", [n, shift])).rows[0]!.r as Row;
      assert.deepEqual(await atSeq(1, "-1 microsecond"), { inForce: false }, "before the approval nothing is in force");
      const at = await inForce(soon());
      assert.ok(at.ok && at.inForce && at.approvalSeq === 1 && at.policy.policyVersion === "syn-v1", JSON.stringify(at));
      assert.ok(at.ok && at.inForce && at.policy.firstResponseSeconds === SYNTHETIC_FIRST_RESPONSE_SECONDS && at.policy.maxHoldSeconds === SYNTHETIC_MAX_HOLD_SECONDS, "the stored numbers come back");
      for (const column of NUMERIC_COLUMNS.filter(name => name !== "first_response_seconds" && name !== "max_hold_seconds"))
        assert.equal((at as unknown as { policy: Row }).policy[camel(column)], null, column + " stays unset");
      assert.equal((await atSeq(1, "0 microsecond") as { inForce: boolean }).inForce, true, "in force from the instant it was decided");

      assert.equal(await decide(ids.w1, "syn-v1", "withdraw"), 2);
      assert.equal(await decide(ids.w1, "syn-v1", "withdraw"), 2, "a withdrawal replays too");
      await assert.rejects(decide(randomUUID(), "syn-v1", "withdraw"), sqlMessage(/only the policy version in force can be withdrawn/), "nothing is in force to withdraw");
      assert.deepEqual(await inForce(soon()), { ok: true, inForce: false }, "a withdrawal leaves no policy in force");
      assert.deepEqual(await atSeq(2, "0 microsecond"), { inForce: false });
      assert.equal((await atSeq(2, "-1 microsecond") as { approvalSeq: number }).approvalSeq, 1, "the past stays as it was");

      // A case opened while the policy is withdrawn has no deadline, though a policy was approved before and is approved again after.
      const gapCase = await openCustomer(), gapHold = await openHold();
      assert.equal(await decide(ids.a3, "syn-v1", "approve"), 3, "re-approval after a withdrawal is a new decision");
      ctx.gapCases = [gapCase.caseId, gapHold.caseId];
      const now = await inForce(soon());
      assert.ok(now.ok && now.inForce && now.approvalSeq === 3 && now.policy.policyVersion === "syn-v1");
      assert.deepEqual(await policyInvariants(), [], "the chain is healthy");
      assert.deepEqual(await inForce(new Date("2000-01-01T00:00:00Z")), { ok: true, inForce: false });
      await assert.rejects(admin.query("UPDATE vynvori_support.policy_approvals SET action = 'withdraw' WHERE approval_seq = 3"), sqlMessage(/append-only/));
      await assert.rejects(admin.query("DELETE FROM vynvori_support.policy_approvals WHERE approval_seq = 3"), sqlMessage(/append-only/));
      await assert.rejects(admin.query("TRUNCATE vynvori_support.policy_approvals"), sqlMessage(/append-only/));
      await assert.rejects(admin.query("DELETE FROM vynvori_support.support_policy_versions WHERE policy_version = 'syn-v1'"), sqlMessage(/append-only/), "an approved version can not be edited or removed");
      await assert.rejects(admin.query("SET LOCAL session_replication_role = replica; UPDATE vynvori_support.policy_approvals SET action = 'withdraw' WHERE approval_seq = 3"), sqlMessage(/append-only/), "replica mode does not silence the guards");
    });

    await t.test("commit-order guard: a decision waits for in-flight case writes and holds new ones until it ends, so no case binds to an approval it could not see", async () => {
      const { pool: locker } = await supportPool("policy", "standard");
      const known = new Set((await admin.query("SELECT case_id FROM vynvori_support.support_cases")).rows.map(row => String((row as Row).case_id)));
      const settled = (promise: Promise<unknown>) => Promise.race([promise.then(() => true, () => true), sleep(400).then(() => false)]);
      try {
        // (1) an open case write holds the decision back (a replay of an existing decision takes the same lock before it reads, and writes nothing)
        const holder = await locker.connect();
        try {
          await holder.query("BEGIN");
          await holder.query("SELECT vynvori_support.support_case_open_system($1,$2,'provider_unknown','unknown_hold',$3,$4,NULL,NULL,'ledger-observer')", [customer, STORE, "hold-" + randomUUID().slice(0, 8), "op-" + randomUUID().slice(0, 8)]);
          const waiting = decide(ids.a1, "syn-v1", "approve");
          assert.equal(await settled(waiting), false, "the decision waits while a case write is open");
          await holder.query("COMMIT");
          assert.equal(await waiting, 1, "then it completes (here: converges on the existing decision)");
        } finally { holder.release(); }
        // (2) an open decision holds new case writes back
        const decider = await locker.connect();
        try {
          await decider.query("BEGIN");
          await decider.query("SELECT vynvori_support.support_policy_decide($1,'syn-v1','approve','founder-synthetic','founder_decision')", [ids.a1]);
          const blocked = openCustomer();
          assert.equal(await settled(blocked), false, "a new case waits while a decision is open");
          await decider.query("COMMIT");
          await blocked;
        } finally { decider.release(); }
      } finally { await locker.end().catch(() => undefined); }
      ctx.guardCases = (await admin.query("SELECT case_id FROM vynvori_support.support_cases")).rows.map(row => String((row as Row).case_id)).filter(id => !known.has(id));
      assert.equal(ctx.guardCases.length, 2, "the two cases this test opened");
      assert.deepEqual(await caseInvariants(), []);
    });

    await t.test("deadlines come only from the version bound at the case's creation: none before an approval or in a withdrawn gap, a later version never rewrites an earlier case, the staff-only kind has no first-response clock", async () => {
      for (const caseId of [...ctx.noPolicyCases, ...ctx.gapCases]) assert.deepEqual(await deadlines(caseId, soon(400 * 24 * 3_600_000)), [], "opened with no approved policy in force");
      const b = await openCustomer(), h = await openHold();
      ctx.b = b.caseId; ctx.h = h.caseId;
      const quarantine = await openSystemCase(rt!, { ownerProfileId: customer, storefrontId: STORE, kind: "quarantine_review", sourceKind: "scan_timeout", sourceRef: "scan-" + randomUUID().slice(0, 8), subjectRef: "asset-" + randomUUID().slice(0, 8), actor: "scan-observer" });
      assert.ok(quarantine.ok);
      const bd = await deadlines(b.caseId);
      assert.equal(bd.length, 1, "a quality issue has the first-response clock only");
      assert.equal(bd[0]!.dueAt, await dueIn(b.caseId, SYNTHETIC_FIRST_RESPONSE_SECONDS));
      assert.deepEqual({ ...bd[0]!, startedAt: "", dueAt: "" }, { caseId: b.caseId, storefrontId: STORE, caseKind: "quality_issue", caseState: "open", deadlineKind: "first_response", policyVersion: "syn-v1", startedAt: "", dueAt: "", metAt: null, status: "pending" });
      const hd = await deadlines(h.caseId);
      assert.deepEqual(hd.map(row => [row.deadlineKind, row.status, row.policyVersion]), [["first_response", "pending", "syn-v1"], ["hold_resolution", "pending", "syn-v1"]]);
      assert.equal(hd[1]!.dueAt, await dueIn(h.caseId, SYNTHETIC_MAX_HOLD_SECONDS), "the hold clock uses the hold number");
      assert.deepEqual(await deadlines(quarantine.caseId), [], "a staff-only quarantine_review case has no customer to answer, so no first-response clock, and it is not a hold");

      // overdue only at its own instant: 90 minutes in, the first-response clock is past due and the hold clock is not
      const ninety = soon(90 * 60_000);
      assert.deepEqual((await deadlines(h.caseId, ninety)).map(row => [row.deadlineKind, row.status]), [["first_response", "overdue"], ["hold_resolution", "pending"]]);
      assert.deepEqual((await deadlines(h.caseId, soon(3 * 3_600_000))).map(row => row.status), ["overdue", "overdue"]);
      assert.deepEqual((await deadlines(b.caseId, soon(3599_000 - 5000))).map(row => row.status), ["pending"], "just before the due instant");
      assert.deepEqual((await deadlines(b.caseId, new Date(Date.parse(bd[0]!.dueAt) + 5))).map(row => row.status), ["overdue"], "just after it");
      const report = await findOverdueCases(monitor!, { asOf: ninety, limit: 10 });
      assert.ok(report.ok && !report.truncated);
      assert.deepEqual(report.overdue.map(row => [row.caseId, row.deadlineKind]).sort(), [[b.caseId, "first_response"], [h.caseId, "first_response"], ...ctx.guardCases.map(id => [id, "first_response"])].sort(), "only unmet, past-due clocks; none of the no-policy cases");
      assert.ok(report.overdue.every(row => row.status === "overdue" && row.policyVersion === "syn-v1" && row.storefrontId === STORE));
      assert.ok(report.overdue.every((row, index, rows) => index === 0 || rows[index - 1]!.dueAt <= row.dueAt), "oldest due first");
      assert.ok(!JSON.stringify(report).includes(customer), "the report names no owner");
      const page = await findOverdueCases(monitor!, { asOf: ninety, limit: 1 });
      assert.ok(page.ok && page.truncated && page.overdue.length === 1, "a cut page says so");
      assert.deepEqual(await findOverdueCases(monitor!, { asOf: ninety, limit: 10, storefrontId: "memeskins" }), { ok: true, asOf: ninety.toISOString(), truncated: false, overdue: [] }, "storefront filter");
      const quiet = await findOverdueCases(monitor!, { asOf: soon(), limit: 10 });
      assert.ok(quiet.ok && quiet.overdue.length === 0, "nothing is overdue right now");

      // a clock in the past hides the case: a case that does not yet exist at asOf has no row
      assert.deepEqual(await deadlines(b.caseId, new Date(Date.now() - 24 * 3_600_000)), []);

      // supersession: v2 approved later never rewrites the cases already bound to v1
      assert.equal(await decide(ids.a4, "syn-v2", "approve"), 4);
      assert.equal((await deadlines(b.caseId))[0]!.policyVersion, "syn-v1");
      assert.equal((await deadlines(b.caseId))[0]!.dueAt, await dueIn(b.caseId, SYNTHETIC_FIRST_RESPONSE_SECONDS), "still the v1 number");
    });

    await t.test("staff action stops the clocks: met in time, and missed when it comes after the due instant; a closed hold case is met; the finder drops what is met", async () => {
      const b = ctx.b, h = ctx.h;
      assert.deepEqual(await move(b, "under_review", 1, staff.support), { ok: true, caseId: b, state: "under_review", revision: 2, replayed: false, deduplicated: false });
      const metB = await deadlines(b);
      assert.deepEqual(metB.map(row => [row.deadlineKind, row.status, row.metAt !== null && row.metAt <= row.dueAt]), [["first_response", "met", true]]);
      assert.equal(metB[0]!.caseState, "under_review");
      assert.ok((await move(h, "under_review", 1, staff.support)).ok);
      assert.deepEqual((await deadlines(h, soon(3 * 3_600_000))).map(row => [row.deadlineKind, row.status]), [["first_response", "met"], ["hold_resolution", "overdue"]], "an open hold case is overdue until it closes");
      // support 0007: a provider_unknown case no longer closes through the plain command (it closes through the reconciliation approve, which needs the ledger).
      assert.deepEqual(await move(h, "resolved_no_action", 2, staff.decider), { ok: false, code: "USE_RECONCILIATION" });
      assert.deepEqual((await deadlines(h, soon(3 * 3_600_000))).map(row => [row.deadlineKind, row.status]), [["first_response", "met"], ["hold_resolution", "overdue"]], "a refused close leaves the hold clock running");
      // Stand-in for the approve path, which closes the case through the same event function: this database has no ledger journal.
      const owner = (await admin.query("SELECT pg_catalog.pg_get_userbyid(proowner) AS o FROM pg_proc WHERE oid = 'vynvori_support.support_case_transition(uuid,uuid,text,text,integer,text,text,text)'::regprocedure")).rows[0].o as string;
      await admin.query("BEGIN");
      try {
        await admin.query(`SET LOCAL ROLE ${JSON.stringify(owner)}`); // the case functions' owner, as the definer body runs
        const gate = (await admin.query("SELECT * FROM vynvori_support.staff_authorize($1, 'case:decide', $2, 'case', $3, NULL, NULL, NULL, NULL)", [staff.decider, STORE, h])).rows[0] as Row;
        assert.equal(gate.r_allowed, true);
        await admin.query("SELECT * FROM vynvori_support.support_case_apply_event($1, 'state_changed', 'resolved_no_action', 'staff', $2, 'reconciled', 'close-hold-1', repeat('c', 64), $3, false, NULL)", [h, String(gate.r_grant_id), gate.r_audit_id]);
        await admin.query("COMMIT");
      } catch (error) { await admin.query("ROLLBACK").catch(() => undefined); throw error; }
      assert.deepEqual((await deadlines(h, soon(3 * 3_600_000))).map(row => [row.deadlineKind, row.status]), [["first_response", "met"], ["hold_resolution", "met"]], "closing the case stops the hold clock");
      const later = await findOverdueCases(monitor!, { asOf: soon(3 * 3_600_000), limit: 10 });
      assert.ok(later.ok && !later.overdue.some(row => row.caseId === b || row.caseId === h), "met clocks are not overdue");

      // v2 (one second) is in force: a case opened under it is late if the first staff event comes after the second
      const c = await openCustomer(), d = await openCustomer();
      assert.equal((await deadlines(c.caseId))[0]!.policyVersion, "syn-v2");
      await sleep(1300);
      assert.ok((await move(c.caseId, "under_review", 1, staff.support)).ok);
      const missed = await deadlines(c.caseId);
      assert.deepEqual(missed.map(row => [row.status, row.metAt !== null && row.metAt > row.dueAt]), [["missed", true]]);
      const untouched = await findOverdueCases(monitor!, { asOf: soon(), limit: 10 });
      assert.ok(untouched.ok && untouched.overdue.some(row => row.caseId === d.caseId && row.policyVersion === "syn-v2") && !untouched.overdue.some(row => row.caseId === c.caseId), "an unanswered v2 case is overdue now; a missed one is history, not a finding");
      // a clock set before the staff event sees the clock still running (the stop event is ignored after asOf)
      assert.deepEqual((await deadlines(c.caseId, new Date(Date.parse(missed[0]!.dueAt) + 1))).map(row => row.status), ["overdue"]);
      // withdrawn again: new cases have nothing, earlier ones keep theirs
      assert.equal(await decide(ids.w5, "syn-v2", "withdraw"), 5);
      const e = await openCustomer();
      assert.deepEqual(await deadlines(e.caseId, soon(3_600_000)), []);
      assert.equal((await deadlines(d.caseId))[0]!.policyVersion, "syn-v2", "an earlier case keeps the version it was opened under");
    });

    await t.test("the readers write nothing: a READ ONLY transaction runs them, counts and invariants do not move", async () => {
      const before = await counts();
      const client = await monitor!.connect();
      try {
        await client.query("BEGIN READ ONLY");
        const result = await client.query("SELECT count(*)::int AS n FROM vynvori_support.support_case_deadlines($1, NULL, NULL, false, 100)", [soon(3_600_000)]);
        assert.ok(Number((result.rows[0] as Row).n) >= 3);
        await client.query("ROLLBACK");
      } finally { client.release(); }
      assert.deepEqual(await counts(), before);
      assert.deepEqual(await caseInvariants(), []);
      assert.deepEqual(await policyInvariants(), []);
    });

    await t.test("concurrency: identical replays converge on one row and one number; competing decisions never share a number or reorder", async () => {
      const { pool } = await supportPool("policy", "standard"); boss = pool;
      const same = randomUUID();
      const replays = await Promise.allSettled(Array.from({ length: 8 }, () => boss!.query("SELECT vynvori_support.support_policy_decide($1,'syn-v1','approve','founder-synthetic','founder_decision') AS s", [same])));
      assert.ok(replays.every(result => result.status === "fulfilled"), JSON.stringify(replays.filter(result => result.status === "rejected").map(result => (result as PromiseRejectedResult).reason?.message)));
      assert.deepEqual([...new Set(replays.map(result => Number(((result as PromiseFulfilledResult<{ rows: Row[] }>).value.rows[0] as Row).s)))], [6], "every replay returns the same number");
      assert.equal(await scalar("SELECT count(*)::int FROM vynvori_support.policy_approvals WHERE approval_id = $1", [same]), 1);
      const racers = await Promise.allSettled(Array.from({ length: 6 }, (_, index) => boss!.query("SELECT vynvori_support.support_policy_decide($1,$2,'approve','founder-synthetic','founder_decision') AS s",
        [randomUUID(), index % 2 === 0 ? "syn-v2" : "syn-v1"])));
      assert.ok(racers.some(result => result.status === "fulfilled"), "at least one racer wins");
      for (const result of racers) if (result.status === "rejected") assert.ok(["23505", "23514"].includes(String((result.reason as { code?: string }).code)), "a loser fails loudly: " + (result.reason as Error).message);
      assert.deepEqual(await policyInvariants(), [], "the chain is contiguous, ordered in time and consistent after the race");
      const seqs = (await all<Row>("SELECT approval_seq FROM vynvori_support.policy_approvals ORDER BY approval_seq")).map(row => Number(row.approval_seq));
      assert.deepEqual(seqs, seqs.map((_, index) => index + 1));
    });

    await t.test("forged rows are reported by the invariant checker: gap, time going backwards, an empty version approved, a repeat approval, a withdrawal of nothing", async () => {
      const last = Number(await scalar("SELECT max(approval_seq) FROM vynvori_support.policy_approvals"));
      await admin.query("ALTER TABLE vynvori_support.policy_approvals DISABLE TRIGGER policy_approvals_write_guard, DISABLE TRIGGER policy_approvals_zz_check");
      try {
        const insert = (seqNo: number, version: string, action: string, at: string) => admin.query("INSERT INTO vynvori_support.policy_approvals(approval_id, approval_seq, policy_version, action, approved_by, reason_code, decided_at) VALUES ($1,$2,$3,$4,'forger','founder_decision',$5)",
          [randomUUID(), seqNo, version, action, at]);
        await insert(last + 2, "syn-v0", "approve", "2000-01-01T00:00:00Z"); // a gap, time going backwards, an empty version
        await insert(last + 3, "syn-v0", "approve", "2999-01-01T00:00:00Z"); // a repeat approval
        await insert(last + 4, "syn-v1", "withdraw", "2999-01-02T00:00:00Z"); // a withdrawal of a version that is not in force
        const found = new Set(await policyInvariants());
        for (const name of ["approval_seq_contiguous", "approval_time_monotonic", "approved_version_has_a_value", "approve_is_not_a_repeat", "withdraw_matches_version_in_force"]) assert.ok(found.has(name), name + " is reported: " + [...found].join(","));
      } finally {
        await admin.query("ALTER TABLE vynvori_support.policy_approvals ENABLE ALWAYS TRIGGER policy_approvals_write_guard, ENABLE ALWAYS TRIGGER policy_approvals_zz_check");
      }
    });

    await t.test("rollback refuses while any policy row exists and below READ COMMITTED, deletes nothing; on an empty database it removes exactly 0004 and up -> down -> up works", async () => {
      const before = await counts();
      await assert.rejects(admin.query(rollbackSql()), sqlMessage(/later support migration is applied/), "0005 (notifications, SA5) and 0008 (quarantine decisions, SA9) are journaled above 0004 and go first");
      await admin.query(rollback8Sql()); // no quarantine decision exists here, so 0008 rolls back for real
      // This database holds notices (its cases wrote them), so 0005 cannot be rolled back here. To reach 0004's own guards, hide its journal row for the checks below and put it back.
      const notices = (await admin.query("SELECT sha256 FROM vynvori_support_migrations.applied WHERE file = '0005_notifications.sql'")).rows[0].sha256 as string;
      await admin.query("DELETE FROM vynvori_support_migrations.applied WHERE file = '0005_notifications.sql'");
      await assert.rejects(admin.query(rollbackSql()), sqlMessage(/rows exist in the policy tables/));
      assert.deepEqual(await counts(), before, "nothing was deleted");
      await admin.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await assert.rejects(admin.query(rollbackSql()), sqlMessage(/READ COMMITTED/));
      await admin.query("ROLLBACK");
      await admin.query("INSERT INTO vynvori_support_migrations.applied(file, sha256) VALUES ('0009_later.sql', repeat('c',64))");
      await assert.rejects(admin.query(rollbackSql()), sqlMessage(/later support migration is applied/));
      await admin.query("DELETE FROM vynvori_support_migrations.applied WHERE file = '0009_later.sql'");
      await admin.query("INSERT INTO vynvori_support_migrations.applied(file, sha256) VALUES ('0005_notifications.sql', $1)", [notices]);

      await admin.end();
      admin = await freshSupport("policy");
      await admin.query(rollback8Sql());
      await admin.query(rollback5Sql());
      await admin.query(rollbackSql());
      assert.deepEqual((await admin.query("SELECT file FROM vynvori_support_migrations.applied ORDER BY file")).rows.map(row => row.file), ["0001_support_schema.sql", "0002_staff_grants.sql", "0003_cases.sql"]);
      for (const table of ["support_policy_versions", "policy_approvals"]) assert.equal(await scalar("SELECT to_regclass($1)", ["vynvori_support." + table]), null, table + " is gone");
      assert.equal(await scalar("SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support' AND proname = ANY ($1)", [POLICY_FUNCTIONS]), 0, "no policy function is left behind");
      assert.equal(await scalar("SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support'"), 38, "the eleven staff and twenty-seven case functions remain");
      assert.notEqual(await scalar("SELECT to_regclass('vynvori_support.support_cases')"), null, "the case tables remain");
      await assert.rejects(admin.query(rollbackSql()), sqlMessage(/is not applied/), "a second rollback refuses");
      const result = await applySupportMigrations(admin, { database: databaseFor("policy"), role: "synthetic", planSha256: supportMigrationPlan().digest });
      assert.equal(result.applied, 7, "0004, 0005, 0006, 0007, 0008, 0009 and 0010 apply again");
      assert.equal(await scalar("SELECT count(*)::int FROM vynvori_support.support_policy_versions"), 0);
      assert.equal(await scalar("SELECT count(*)::int FROM vynvori_support.policy_approvals"), 0);
    });
  } finally {
    for (const pool of [rt, monitor, writer, boss]) await pool?.end().catch(() => undefined);
    await dropCaseRoles(admin, roles).catch(() => undefined);
    await admin.query(`DROP OWNED BY ${q(monitorRole)}`).catch(() => undefined);
    await admin.query(`DROP ROLE IF EXISTS ${q(monitorRole)}`).catch(() => undefined);
    await admin.end().catch(() => undefined); await dropSupport("policy").catch(() => undefined);
  }
});
