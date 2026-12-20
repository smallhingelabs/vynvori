import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { SupportCaseViewV1Schema } from "@vynvori/contracts";
import {
  SUPPORT_CASE_TRANSITIONS, SUPPORT_PUBLIC_KIND, SUPPORT_PUBLIC_STATE, SUPPORT_TERMINAL_STATES, SupportCaseKindV1Schema, SupportCaseStateV1Schema, SupportSourceKindV1Schema,
  type SupportCaseKindV1, type SupportCaseStateV1,
} from "@vynvori/contracts/support-internal";
import { applySupportMigrations, supportMigrationPlan } from "../src/support-migrations";
import {
  CASE_ATTACHMENT_MAX_ENV_KEY, CASE_MESSAGE_MAX_ENV_KEY, CUSTOMER_CASE_MESSAGES, SUPPORT_CASE_CODES, parseCaseEvidenceLimits, addCustomerEvidence, addStaffEvidence, assignCase, getCaseForStaff, getCustomerCase, listCasesForStaff, listCustomerCases,
  openCustomerCase, openSystemCase, projectCustomerCase, transitionCase, type SupportEvidenceLimits,
} from "../src/support-cases";
import { CASE_COMMANDS, CASE_TABLES, OTHER_STORE, STORE, TEST_LIMITS, dropCaseRoles, insertProfile, issueGrant, newCaseRoles, poolAsRole, prepareCaseRuntime, seedStaff } from "./support-cases-fixture";
import { databaseFor, dropSupport, freshSupport, supportTarget } from "./support-fixture";

/**
 * M8a SA3 (ADR-0027). The pure tests always run. The Postgres tests need the CI `db-integration` job (or a local throwaway server); without a
 * database they skip and are reported NOT_RUN, never as a pass. Pool budget: at most 5 connections open at once (runtime 3, writer 1, one admin).
 */
const here = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const migrationSql = () => readFileSync(here("../support-migrations/0003_cases.sql"), "utf8");
const rollbackSql = () => readFileSync(here("../support-migrations/rollback/0003_cases.down.sql"), "utf8");
const rollback5Sql = () => readFileSync(here("../support-migrations/rollback/0005_notifications.down.sql"), "utf8");
const rollback4Sql = () => readFileSync(here("../support-migrations/rollback/0004_policy_versions.down.sql"), "utf8"); // 0004 sits above 0003: it goes first
const rollback8Sql = () => readFileSync(here("../support-migrations/rollback/0010_rate_limits.down.sql"), "utf8") + "\n" + readFileSync(here("../support-migrations/rollback/0009_remedies_hardening.down.sql"), "utf8") + "\n" + readFileSync(here("../support-migrations/rollback/0008_quarantine_releases.down.sql"), "utf8") + "\n" + readFileSync(here("../support-migrations/rollback/0007_remedies.down.sql"), "utf8") + "\n" + readFileSync(here("../support-migrations/rollback/0006_reconciliation.down.sql"), "utf8"); // 0008 (SA9) and 0006 (SA7, rolled back right after it) sit above 0003: it goes first
const strip = (sql: string) => sql.split("\n").filter(line => !line.trim().startsWith("--")).join("\n");
const STATES = SupportCaseStateV1Schema.options, KINDS = SupportCaseKindV1Schema.options;

// ---- pure: the SQL catalogue and the state graph equal the contracts ---------------------------------------------------------------

/** The text between `ARRAY[` and `]::text[]` of one function, split into its quoted items. */
function arrayOf(sql: string, functionName: string) {
  const start = sql.indexOf("CREATE FUNCTION vynvori_support." + functionName + "(");
  assert.ok(start >= 0, functionName);
  const body = sql.slice(start, sql.indexOf("$fn$;", start + 10));
  return [...body.matchAll(/'([^']+)'/g)].map(match => match[1]!);
}
test("pure: SQL kinds, states, terminal states and source kinds equal the contracts", () => {
  const sql = migrationSql();
  assert.deepEqual(arrayOf(sql, "support_case_kinds"), [...KINDS].sort());
  assert.deepEqual(arrayOf(sql, "support_case_states"), [...STATES].sort());
  assert.deepEqual(arrayOf(sql, "support_case_terminal_states"), [...SUPPORT_TERMINAL_STATES].sort());
  assert.deepEqual(arrayOf(sql, "support_case_source_kinds"), [...SupportSourceKindV1Schema.options].sort());
});

test("pure: the contract graph is closed (terminal states have no edge, every edge ends in a known state) and a closed case never reopens", () => {
  for (const state of STATES) for (const target of SUPPORT_CASE_TRANSITIONS[state]) assert.ok(STATES.includes(target), state + " -> " + target);
  for (const state of SUPPORT_TERMINAL_STATES) assert.deepEqual([...SUPPORT_CASE_TRANSITIONS[state]], [], state);
  for (const state of STATES) assert.ok(!SUPPORT_CASE_TRANSITIONS[state].includes(state), "no self edge: " + state);
  for (const state of STATES.filter(s => !SUPPORT_TERMINAL_STATES.includes(s))) assert.ok(SUPPORT_CASE_TRANSITIONS[state].includes("resolved_no_action") || state === "remedy_pending", "every open state can close: " + state);
});

test("pure: the customer wording is fixed, total, and carries no promise, number, amount or provider detail", () => {
  assert.deepEqual(Object.keys(CUSTOMER_CASE_MESSAGES).sort(), [...STATES].sort());
  for (const [state, message] of Object.entries(CUSTOMER_CASE_MESSAGES)) {
    assert.ok(!/\d/.test(message), "no digit, so no time or amount promise: " + state);
    assert.ok(!/\b(hour|hours|day|days|week|soon|within|refund|refunded|credit|credits|compensat|guarantee|promise|approved|rejected|denied|upheld|fault|sorry|apolog|provider|staff|agent|reviewer|price|cost|cent|dollar|usd)\b/i.test(message), "no promise or outcome word: " + message);
    assert.ok(message.length > 0 && message.length <= 120, state);
    assert.ok(SupportCaseViewV1Schema.safeParse({ caseId: randomUUID(), kind: "quality_issue", state: SUPPORT_PUBLIC_STATE[state as SupportCaseStateV1], publicMessage: message }).success, "fits the public contract: " + state);
  }
  assert.equal(CUSTOMER_CASE_MESSAGES.resolved_upheld, CUSTOMER_CASE_MESSAGES.resolved_not_upheld, "a closed case does not reveal which way it was decided");
  assert.equal(CUSTOMER_CASE_MESSAGES.resolved_upheld, CUSTOMER_CASE_MESSAGES.resolved_no_action);
});

test("pure: quarantine_review has no customer-visible kind and the projection never invents one", () => {
  assert.equal(SUPPORT_PUBLIC_KIND.quarantine_review, null);
  const sql = strip(migrationSql());
  const visible = [...sql.slice(sql.indexOf("support_case_kind_is_customer_visible")).matchAll(/ARRAY\[([^\]]*)\]/g)][0]![1]!.match(/'([^']+)'/g)!.map(item => item.slice(1, -1));
  assert.deepEqual(visible, KINDS.filter(kind => SUPPORT_PUBLIC_KIND[kind] !== null).sort());
  const row = { caseId: randomUUID(), kind: "quarantine_review" as SupportCaseKindV1, state: "open" as SupportCaseStateV1, storefrontId: STORE, createdAt: "2026-12-03T10:00:00.000000Z" };
  assert.equal(projectCustomerCase(row), null);
  const projected = projectCustomerCase({ ...row, kind: "provider_unknown" })!;
  assert.deepEqual(Object.keys(projected).sort(), ["createdAt", "storefrontId", "view"]);
  assert.deepEqual(Object.keys(projected.view).sort(), ["caseId", "kind", "publicMessage", "state"]);
  assert.equal(projected.view.kind, "financial_reconciliation");
  assert.throws(() => projectCustomerCase({ ...row, kind: "quality_issue", owner: "x" } as never), "an unexpected field is refused, never forwarded");
});

test("pure: the migration is additive, grants nothing, keeps ten definer functions pinned to a safe search_path, and holds no money, ledger or Medusa reference", () => {
  const code = strip(migrationSql());
  assert.ok(!/^\s*GRANT\b/im.test(code) && !/\bCREATE\s+ROLE\b/i.test(code) && !/\bALTER\s+(ROLE|USER|SYSTEM|FUNCTION|TABLE\s+vynvori_support\.staff)/i.test(code) && !/\bOWNER\s+TO\b/i.test(code));
  assert.ok(!/\bCASCADE\b/i.test(code) && !/\bEXECUTE\s+(format|'|\$)/i.test(code) && !/\bTRUNCATE\b(?!.*reject)/i.test(code.replace(/BEFORE TRUNCATE/g, "")), "no CASCADE, no dynamic SQL");
  assert.equal([...code.matchAll(/SECURITY DEFINER/g)].length, 10, "exactly the ten commands");
  assert.equal([...code.matchAll(/CREATE FUNCTION vynvori_support\.\w+\(/g)].length, 27);
  assert.equal([...code.matchAll(/SET search_path = pg_catalog, pg_temp/g)].length, 27, "every function pins search_path with pg_temp last");
  assert.equal([...code.matchAll(/CREATE TABLE vynvori_support\.\w+\(/g)].length, 5);
  assert.ok(!/\b(amount|price|cents|currency|credit|balance|refund|payment|invoice|cost|slot|quota)\w*\s+(integer|bigint|numeric|int|text|decimal|money)/i.test(code), "no money column or argument exists: a case never moves money");
  assert.ok(!/vynvori_ledger|vynvori_composition|medusa|stripe/i.test(code), "no reference to the ledger, composition store, Medusa or a payment processor");
  assert.ok(!/\bemail\b/i.test(code), "no email column or reference");
  assert.ok(!/\bDEFAULT\s+\d/i.test(code) && !/\bDEFAULT\s+'\d/.test(code), "no numeric default: founder values stay unset");
  assert.ok(!/\bDELETE\s+FROM\b|\bDROP\b|\bALTER\s+TABLE\s+vynvori_(identity|support\.staff)/i.test(code.replace(/ALTER TABLE vynvori_support\.(support_cases|case_\w+) ENABLE ALWAYS TRIGGER/g, "")), "no delete or drop; no change to an earlier table");
  const down = strip(rollbackSql());
  assert.ok(!/^\s*GRANT\b/im.test(down) && !/\bCASCADE\b/i.test(down) && !/DELETE\s+FROM\s+vynvori_support\./i.test(down) && !/\bTRUNCATE\b/i.test(down));
  assert.equal([...down.matchAll(/DROP FUNCTION/g)].length, 27, "the rollback drops every function the migration created");
  assert.equal([...down.matchAll(/DROP TABLE/g)].length, 5);
  assert.match(down, /pg_advisory_xact_lock\(742110, 8\)/);
  for (const command of CASE_COMMANDS) assert.ok(code.includes("REVOKE ALL ON FUNCTION vynvori_support." + command + " FROM PUBLIC"), command);
});

test("pure: the library never accepts an owner for a staff command, an amount, an email or a free-form kind", () => {
  const source = readFileSync(here("../src/support-cases.ts"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").split("\n").filter(line => !line.trim().startsWith("//")).join("\n");
  assert.ok(!/process\.env/.test(source), "configuration is passed in");
  assert.ok(!/setInterval|setTimeout|retry|from "(openai|@anthropic-ai|stripe|@medusajs)/i.test(source), "no timers, no retry, no provider clients");
  assert.ok(!/\b(amount|price|cents|currency|refund|credit|balance)\b/i.test(source), "no money argument exists");
  assert.ok(!/vynvori_ledger|vynvori_composition|medusa/i.test(source), "no ledger, composition or Medusa access");
  assert.ok(!/INSERT\s+INTO|UPDATE\s+vynvori|DELETE\s+FROM/i.test(source), "the library issues no table write: only definer functions");
  const staffSchemas = [...source.matchAll(/const (Transition|Assign|StaffEvidence|StaffGet|Inbox)Schema = [\s\S]*?\.strict\(\);/g)].map(match => match[0]);
  assert.ok(staffSchemas.length >= 5);
  for (const schema of staffSchemas) assert.ok(!/ownerProfileId|owner/.test(schema), "a staff command carries no owner argument: the database reads it from the case row");
  assert.ok(/ProfileIdSchema = z\.guid\(\)\.refine/.test(source), "identity is a lowercase uuid profile id, never an email");
});

test("pure: nothing under apps/ or packages/commerce imports the case module", () => {
  const roots = [here("../../../apps"), here("../../commerce/src")];
  const offenders: string[] = [];
  const walk = (directory: string) => {
    for (const name of readdirSync(directory)) {
      if (name === "node_modules" || name === ".next") continue;
      const path = join(directory, name), info = statSync(path);
      if (info.isDirectory()) { walk(path); continue; }
      if (!/\.(ts|tsx|mjs|js)$/.test(name) || /\.test\.|[\\/]tests[\\/]/.test(path)) continue;
      if (/@vynvori\/db\/support/.test(readFileSync(path, "utf8")) && !/[\\/]apps[\\/]web[\\/]src[\\/]server[\\/](?:support-runtime|production-staff-runtime)\.ts$/.test(path)) offenders.push(path); // SA10 and M5 S8: the gated composition roots
    }
  };
  for (const root of roots) walk(root);
  assert.deepEqual(offenders, [], "no runtime module imports @vynvori/db/support* except the gated composition roots (apps/web/src/server/support-runtime.ts, M5 S8 apps/web/src/server/production-staff-runtime.ts)");
});

// ---- pure: library behaviour without a database ------------------------------------------------------------------------------------

const fakePool = (behaviour: (sql: string, values: unknown[]) => Promise<{ rows: unknown[] }>) => { const calls: { sql: string; values: unknown[] }[] = []; const pool = { query: async (sql: string, values: unknown[]) => { calls.push({ sql, values }); return behaviour(sql, values); } } as unknown as Pool; return { pool, calls }; };
const goodOpen = () => ({ ownerProfileId: randomUUID(), storefrontId: STORE, subjectRef: "op-1", intakeKey: "key-1" });

test("pure: malformed input is INVALID_REQUEST before any SQL; an email, an uppercase uuid and an unknown field never reach the database", async () => {
  const { pool, calls } = fakePool(async () => ({ rows: [] }));
  for (const bad of [
    { ...goodOpen(), ownerProfileId: "admin@vynvori.example" }, { ...goodOpen(), ownerProfileId: randomUUID().toUpperCase() }, { ...goodOpen(), storefrontId: "*" }, { ...goodOpen(), storefrontId: "Vynvori" },
    { ...goodOpen(), subjectRef: "a b" }, { ...goodOpen(), subjectRef: "" }, { ...goodOpen(), intakeKey: "x".repeat(129) }, { ...goodOpen(), extra: "x" }, { ...goodOpen(), kind: "provider_unknown" },
  ]) assert.deepEqual(await openCustomerCase(pool, bad as never), { ok: false, code: "INVALID_REQUEST" }, JSON.stringify(bad));
  assert.deepEqual(await openSystemCase(pool, { ownerProfileId: randomUUID(), storefrontId: STORE, kind: "quality_issue", sourceKind: "customer_report", sourceRef: "r", subjectRef: "s", actor: "ledger" } as never), { ok: false, code: "INVALID_REQUEST" }, "a customer report is not a system fact");
  assert.deepEqual(await openSystemCase(pool, { ownerProfileId: randomUUID(), storefrontId: STORE, kind: "provider_unknown", sourceKind: "unknown_hold", sourceRef: "r", subjectRef: "s", actor: "Ledger Service" } as never), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await transitionCase(pool, { actorProfileId: randomUUID(), caseId: randomUUID(), storefrontId: STORE, toState: "reopened", expectedRevision: 1, reasonCode: "x", commandKey: "k" } as never), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await transitionCase(pool, { actorProfileId: randomUUID(), caseId: randomUUID(), storefrontId: STORE, toState: "triaged", expectedRevision: 0, reasonCode: "x", commandKey: "k" }), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await transitionCase(pool, { actorProfileId: randomUUID(), caseId: randomUUID(), storefrontId: STORE, toState: "triaged", expectedRevision: 1, reasonCode: "Not Snake", commandKey: "k" }), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await transitionCase(pool, { actorProfileId: randomUUID(), caseId: randomUUID(), storefrontId: STORE, toState: "triaged", expectedRevision: 1, reasonCode: "x", commandKey: "k", ownerProfileId: randomUUID() } as never), { ok: false, code: "INVALID_REQUEST" }, "an owner argument is refused");
  assert.deepEqual(await assignCase(pool, { actorProfileId: randomUUID(), caseId: randomUUID(), storefrontId: STORE, assigneeProfileId: "staff@vynvori.example", expectedRevision: 1, commandKey: "k" }), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await addCustomerEvidence(pool, { kind: "customer_message", ownerProfileId: randomUUID(), caseId: randomUUID(), body: "hi", commandKey: "k" }, { messageMaxChars: 0 }), { ok: false, code: "INVALID_REQUEST" }, "a zero limit is not a limit");
  assert.deepEqual(await addCustomerEvidence(pool, { kind: "customer_message", ownerProfileId: randomUUID(), caseId: randomUUID(), body: "", commandKey: "k" }, TEST_LIMITS), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await addCustomerEvidence(pool, { kind: "customer_attachment_ref", ownerProfileId: randomUUID(), caseId: randomUUID(), reference: "../etc/passwd x", commandKey: "k" } as never, TEST_LIMITS), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await addStaffEvidence(pool, { actorProfileId: randomUUID(), caseId: randomUUID(), storefrontId: STORE, kind: "staff_note", body: "", commandKey: "k" }, TEST_LIMITS), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await getCustomerCase(pool, "nope", randomUUID()), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await listCustomerCases(pool, randomUUID(), { limit: 0 }), { ok: false, code: "INVALID_REQUEST" }, "a page size has no default and zero is refused");
  assert.deepEqual(await listCustomerCases(pool, randomUUID(), { limit: 5, after: { createdAt: "yesterday", caseId: randomUUID() } }), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await getCaseForStaff(pool, { actorProfileId: randomUUID(), caseId: randomUUID(), storefrontId: STORE } as never), { ok: false, code: "INVALID_REQUEST" }, "includeEvidence is a required decision");
  assert.deepEqual(await listCasesForStaff(pool, { actorProfileId: randomUUID(), storefrontId: STORE, page: { limit: 1.5 } } as never), { ok: false, code: "INVALID_REQUEST" });
  assert.equal(calls.length, 0, "nothing malformed reaches the database");
});

test("pure: founder evidence limits come only from two named keys, as positive whole numbers; anything else leaves the capability closed", async () => {
  assert.equal(CASE_MESSAGE_MAX_ENV_KEY, "M8A_CASE_MESSAGE_MAX_CHARS"); assert.equal(CASE_ATTACHMENT_MAX_ENV_KEY, "M8A_CASE_ATTACHMENT_MAX");
  assert.deepEqual({ ...parseCaseEvidenceLimits({}) }, { messageMaxChars: undefined, attachmentMax: undefined }, "no default exists");
  for (const bad of ["", "0", "-1", "1.5", "1e3", " 5", "5 ", "0x10", "abc", "2147483648", "٣٠"]) assert.deepEqual({ ...parseCaseEvidenceLimits({ [CASE_MESSAGE_MAX_ENV_KEY]: bad, [CASE_ATTACHMENT_MAX_ENV_KEY]: bad }) }, { messageMaxChars: undefined, attachmentMax: undefined }, JSON.stringify(bad));
  assert.deepEqual({ ...parseCaseEvidenceLimits({ [CASE_MESSAGE_MAX_ENV_KEY]: "7", [CASE_ATTACHMENT_MAX_ENV_KEY]: "2147483647" }) }, { messageMaxChars: 7, attachmentMax: 2147483647 });
  const { pool, calls } = fakePool(async () => ({ rows: [] }));
  assert.deepEqual(await addCustomerEvidence(pool, { kind: "customer_message", ownerProfileId: randomUUID(), caseId: randomUUID(), body: "hi", commandKey: "k" }, parseCaseEvidenceLimits({})), { ok: false, code: "UNAVAILABLE" }, "an unset limit still reaches the database, which answers LIMITS_UNSET");
  assert.equal(calls.length, 1); assert.deepEqual(calls[0]!.values.slice(-2), [null, null], "unset travels as null, never a number");
});

test("pure: database answers map to typed results; the raw driver error is dropped; 22023 is INVALID_REQUEST; a malformed row is UNAVAILABLE", async () => {
  const caseId = randomUUID();
  const ok = { ok: true, code: "OK", caseId, state: "open", revision: 1, replayed: false, deduplicated: false };
  assert.deepEqual(await openCustomerCase(fakePool(async () => ({ rows: [{ r: ok }] })).pool, goodOpen()), { ok: true, caseId, state: "open", revision: 1, replayed: false, deduplicated: false });
  assert.deepEqual(await openCustomerCase(fakePool(async () => ({ rows: [{ r: { ok: false, code: "STALE_REVISION", currentRevision: 4 } }] })).pool, goodOpen()), { ok: false, code: "STALE_REVISION", currentRevision: 4 });
  for (const row of [undefined, { r: null }, { r: { ok: true } }, { r: { ...ok, state: "reopened" } }, { r: { ...ok, revision: 0 } }, { r: { ...ok, extra: "x" } }, { r: { ok: false, code: "SQL_STATE_LEAK" } }, { r: { ok: true, code: "OK", caseId, state: "open", revision: 1, replayed: false, balance: 9 } }])
    assert.deepEqual(await openCustomerCase(fakePool(async () => ({ rows: row === undefined ? [] : [row] })).pool, goodOpen()), { ok: false, code: "UNAVAILABLE" }, JSON.stringify(row));
  const outage = await openCustomerCase(fakePool(async () => { throw Object.assign(new Error("connection string postgres://secret"), { code: "57P01" }); }).pool, goodOpen());
  assert.deepEqual(outage, { ok: false, code: "UNAVAILABLE" }); assert.ok(!JSON.stringify(outage).includes("secret"));
  assert.deepEqual(await openCustomerCase(fakePool(async () => { throw Object.assign(new Error("x"), { code: "22023" }); }).pool, goodOpen()), { ok: false, code: "INVALID_REQUEST" });
  const staff = fakePool(async () => ({ rows: [{ r: { ok: false, code: "DENIED" } }] }));
  assert.deepEqual(await getCaseForStaff(staff.pool, { actorProfileId: randomUUID(), caseId: randomUUID(), storefrontId: STORE, includeEvidence: false }), { ok: false, code: "DENIED" });
  assert.ok(SUPPORT_CASE_CODES.includes("DENIED") && !SUPPORT_CASE_CODES.some(code => /DENIED_|NO_GRANT|REVOKED|EXPIRED|SELF/.test(code)), "a denial has one code: the reason lives only in the audit row");
  const stored = fakePool(async () => ({ rows: [{ r: { ok: true, code: "OK", case: { caseId, kind: "quarantine_review", state: "open", storefrontId: STORE, createdAt: "2026-12-03T10:00:00.000000Z" } } }] }));
  assert.deepEqual(await getCustomerCase(stored.pool, randomUUID(), caseId), { ok: false, code: "NOT_FOUND" }, "defence in depth: a staff-only kind is absent even if the database returned it");
});

// ---- Postgres ----------------------------------------------------------------------------------------------------------------------

type Row = Record<string, unknown>;
const sqlMessage = (pattern: RegExp) => (error: unknown) => pattern.test((error as Error).message);
const GUARD = /written only by the case functions/;
const APPEND_ONLY = /append-only|cannot truncate a table referenced in a foreign key|reject/i;

test("0003 cases: journal, five empty tables, ten definers, privileges and rollback up -> down -> up (Postgres)", { skip: supportTarget.skip }, async t => {
  assert.ok(supportTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M8A_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  let admin = await freshSupport("cases");
  try {
    await t.test("the plan applied through the runner; the five case tables start empty; the definer set and search_path pins are exact", async () => {
      const journal = (await admin.query("SELECT file, sha256 FROM vynvori_support_migrations.applied ORDER BY file")).rows as { file: string; sha256: string }[];
      assert.deepEqual(journal, supportMigrationPlan().migrations.map(migration => ({ file: migration.file, sha256: migration.sha256 })));
      for (const table of CASE_TABLES) assert.equal((await admin.query(`SELECT count(*)::int AS n FROM vynvori_support.${table}`)).rows[0].n, 0, table + " starts empty");
      const definers = (await admin.query("SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support' AND prosecdef AND proname LIKE 'support_case_%' ORDER BY proname")).rows.map(row => row.proname);
      assert.deepEqual(definers, CASE_COMMANDS.map(command => command.split("(")[0]).sort());
      const unpinned = (await admin.query("SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support' AND NOT ('search_path=pg_catalog, pg_temp' = ANY (COALESCE(proconfig, ARRAY[]::text[])))")).rows;
      assert.deepEqual(unpinned, [], "every support function pins search_path");
      const publicExec = (await admin.query("SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support' AND proname LIKE 'support_%' AND has_function_privilege('public', p.oid, 'EXECUTE') ORDER BY proname")).rows.map(row => row.proname);
      const pureCaseHelpers = ["support_case_command_hash", "support_case_kind_is_customer_visible", "support_case_kind_source_ok", "support_case_kinds", "support_case_source_kinds", "support_case_states",
        "support_case_terminal_states", "support_case_transition_allowed", "support_case_transition_permission", "support_ts"];
      // 0005 (SA5) adds fourteen more pure helpers (support-notifications.test.ts pins them); the case helpers must still be exactly these ten.
      assert.deepEqual(publicExec.filter(name => String(name).startsWith("support_case_") || name === "support_ts"), pureCaseHelpers, "PUBLIC executes only the ten pure case helpers");
      const columns = (await admin.query("SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'vynvori_support' AND table_name = ANY ($1)", [[...CASE_TABLES]])).rows;
      assert.ok(!columns.some(row => /email|mail|claim|amount|price|cents|currency|credit|balance|refund|cost/i.test(String(row.column_name))), "no email, claim or money column exists");
      const triggers = (await admin.query(`SELECT c.relname, t.tgname, t.tgenabled FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'vynvori_support' AND NOT t.tgisinternal AND c.relname = ANY ($1)`, [[...CASE_TABLES]])).rows as { tgenabled: string }[];
      assert.ok(triggers.length >= 19 && triggers.every(trigger => trigger.tgenabled === "A"), "every guard is ENABLE ALWAYS (fires even under session_replication_role = replica)");
    });

    await t.test("the pure SQL helpers agree with the contracts on all 100 state pairs, the kind/source matrix and the permission map", async () => {
      for (const from of STATES) for (const to of STATES) {
        const answer = (await admin.query("SELECT vynvori_support.support_case_transition_allowed($1,$2) AS a", [from, to])).rows[0].a;
        assert.equal(answer, SUPPORT_CASE_TRANSITIONS[from].includes(to), from + " -> " + to);
      }
      assert.equal((await admin.query("SELECT vynvori_support.support_case_transition_allowed('open','nonsense') AS a")).rows[0].a, false);
      const allowedPairs = [["quality_issue", "customer_report"], ["provider_unknown", "unknown_hold"], ["persistence_failure", "persistence_failure"], ["route_revoked", "route_revoked"], ["bundle_partial", "partial_bundle"], ["quarantine_review", "scan_timeout"]];
      for (const kind of KINDS) for (const source of SupportSourceKindV1Schema.options) {
        const expected = allowedPairs.some(pair => pair[0] === kind && pair[1] === source);
        assert.equal((await admin.query("SELECT vynvori_support.support_case_kind_source_ok($1,$2) AS a", [kind, source])).rows[0].a, expected, kind + "/" + source);
      }
      const decide = ["reconciling", "remedy_pending", "resolved_upheld", "resolved_not_upheld", "resolved_no_action"], route = ["triaged", "assigned", "under_review", "awaiting_customer"];
      for (const state of decide) assert.equal((await admin.query("SELECT vynvori_support.support_case_transition_permission($1) AS p", [state])).rows[0].p, "case:decide", state);
      for (const state of route) assert.equal((await admin.query("SELECT vynvori_support.support_case_transition_permission($1) AS p", [state])).rows[0].p, "case:assign", state);
      assert.equal((await admin.query("SELECT vynvori_support.support_case_transition_permission('open') AS p")).rows[0].p, null, "nothing moves INTO open");
      assert.equal(decide.length + route.length + 1, STATES.length, "every state is covered by exactly one permission rule");
    });

    await t.test("rollback refuses while a later migration is journaled, while any case row exists, and below READ COMMITTED, and deletes nothing", async () => {
      const profile = await insertProfile(admin);
      await admin.query("INSERT INTO vynvori_support_migrations.applied(file, sha256) VALUES ('0009_later.sql', repeat('c',64))");
      await assert.rejects(admin.query(rollbackSql()), sqlMessage(/later support migration is applied/));
      await admin.query("DELETE FROM vynvori_support_migrations.applied WHERE file = '0009_later.sql'");
      await assert.rejects(admin.query(rollbackSql()), sqlMessage(/later support migration is applied/), "the real 0004, 0005 and 0008 are journaled too, so 0003 cannot go first");
      await admin.query(rollback8Sql()); // empty quarantine table: the SA9 rollback succeeds first
      await admin.query(rollback5Sql()); // empty database: the notice rollback succeeds, then 0004's, and the case guards below are reached exactly as before SA4, SA5 and SA9
      await admin.query(rollback4Sql());
      const roles = newCaseRoles();
      try {
        await prepareCaseRuntime(admin, roles);
        const pool = await poolAsRole("cases", roles.runtime, 1);
        try { assert.equal((await openCustomerCase(pool, { ownerProfileId: profile, storefrontId: STORE, subjectRef: "op-rb", intakeKey: "k-rb" })).ok, true); } finally { await pool.end(); }
        await assert.rejects(admin.query(rollbackSql()), sqlMessage(/rows exist in the case tables/));
        assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support.support_cases")).rows[0].n, 1, "nothing was deleted");
        await admin.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        await assert.rejects(admin.query(rollbackSql()), sqlMessage(/READ COMMITTED/));
        await admin.query("ROLLBACK");
      } finally { await dropCaseRoles(admin, roles).catch(() => undefined); }
    });

    await t.test("rollback on an empty database, a refused second rollback, and up -> down -> up leaves 0002 untouched", async () => {
      await admin.end();
      admin = await freshSupport("cases");
      await admin.query(rollback8Sql());
      await admin.query(rollback5Sql());
      await admin.query(rollback4Sql());
      await admin.query(rollbackSql());
      assert.deepEqual((await admin.query("SELECT file FROM vynvori_support_migrations.applied ORDER BY file")).rows.map(row => row.file), ["0001_support_schema.sql", "0002_staff_grants.sql"]);
      for (const table of CASE_TABLES) assert.equal((await admin.query("SELECT to_regclass($1) AS t", ["vynvori_support." + table])).rows[0].t, null, table + " is gone");
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support' AND proname LIKE 'support_case_%' OR proname = 'support_ts'")).rows[0].n, 0, "no case function is left behind");
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support'")).rows[0].n, 11, "the eleven staff functions remain");
      assert.ok((await admin.query("SELECT to_regclass('vynvori_support.staff_grants') AS t")).rows[0].t !== null, "the staff tables remain");
      await assert.rejects(admin.query(rollbackSql()), sqlMessage(/is not applied/), "a second rollback refuses");
      const result = await applySupportMigrations(admin, { database: databaseFor("cases"), role: "synthetic", planSha256: supportMigrationPlan().digest });
      assert.equal(result.applied, 8, "0003, 0004, 0005, 0006, 0007, 0008, 0009 and 0010 apply again");
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support_migrations.applied")).rows[0].n, 10);
      for (const table of CASE_TABLES) assert.equal((await admin.query(`SELECT count(*)::int AS n FROM vynvori_support.${table}`)).rows[0].n, 0);
    });
  } finally { await admin.end().catch(() => undefined); await dropSupport("cases").catch(() => undefined); }
});

test("customer and staff case commands under dedicated non-superuser roles (Postgres)", { skip: supportTarget.skip }, async t => {
  assert.ok(supportTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M8A_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const roles = newCaseRoles();
  const admin = await freshSupport("cases");
  let rt: Pool | undefined, rtw: Pool | undefined;
  try {
    const owner = await prepareCaseRuntime(admin, roles);
    assert.ok(owner >= 15, "the rollout re-own reached the case functions, the guards and the staff definers");
    rt = await poolAsRole("cases", roles.runtime, 3); rtw = await poolAsRole("cases", roles.writer, 1);
    const db = rt;
    const staff = await seedStaff(admin);
    const outsider = await insertProfile(admin);
    const customer = await insertProfile(admin), other = await insertProfile(admin);
    const counts = async () => Object.fromEntries(await Promise.all(["support_cases", "case_events", "case_evidence", "case_assignments", "case_intake_keys", "staff_audit"].map(async table => [table, (await admin.query(`SELECT count(*)::int AS n FROM vynvori_support.${table}`)).rows[0].n as number])));
    const audit = async (actor: string) => (await admin.query("SELECT decision, reason_code, resource_kind, resource_id, grant_id FROM vynvori_support.staff_audit WHERE actor_profile_id = $1 ORDER BY occurred_at, audit_id", [actor])).rows as Row[];
    const invariants = async () => (await admin.query("SELECT v_case_id, v_invariant FROM vynvori_support.support_case_invariant_violations()")).rows;
    let seq = 0; const key = (label: string) => `${label}-${++seq}-${randomUUID().slice(0, 8)}`;
    const open = async (owner = customer, subjectRef = "op-" + randomUUID().slice(0, 8)) => {
      const result = await openCustomerCase(db, { ownerProfileId: owner, storefrontId: STORE, subjectRef, intakeKey: key("intake") });
      assert.ok(result.ok, JSON.stringify(result)); return { ...result, subjectRef };
    };
    const move = (caseId: string, to: SupportCaseStateV1, expectedRevision: number, actor = staff.decider, extra: Partial<{ commandKey: string; storefrontId: string }> = {}) =>
      transitionCase(db, { actorProfileId: actor, caseId, storefrontId: extra.storefrontId ?? STORE, toState: to, expectedRevision, reasonCode: "synthetic_test", commandKey: extra.commandKey ?? key("move") });

    await t.test("customer intake: idempotent on the key, one open case per subject, conflict on a changed request, replay stays stable", async () => {
      const intakeKey = key("intake"), subjectRef = "op-intake-1";
      const first = await openCustomerCase(db, { ownerProfileId: customer, storefrontId: STORE, subjectRef, projectId: "proj-1", intakeKey });
      assert.ok(first.ok && first.state === "open" && first.revision === 1 && !first.replayed && !first.deduplicated, JSON.stringify(first));
      const replay = await openCustomerCase(db, { ownerProfileId: customer, storefrontId: STORE, subjectRef, projectId: "proj-1", intakeKey });
      assert.ok(replay.ok && replay.replayed && replay.caseId === first.caseId, JSON.stringify(replay));
      assert.deepEqual(await openCustomerCase(db, { ownerProfileId: customer, storefrontId: STORE, subjectRef: "op-intake-other", projectId: "proj-1", intakeKey }), { ok: false, code: "IDEMPOTENCY_CONFLICT" }, "same key, different request");
      const dedup = await openCustomerCase(db, { ownerProfileId: customer, storefrontId: STORE, subjectRef, projectId: "proj-1", intakeKey: key("second") });
      assert.ok(dedup.ok && dedup.caseId === first.caseId && dedup.deduplicated && !dedup.replayed, "a second key for the same open subject converges on one case");
      const secondKey = key("third");
      const again = await openCustomerCase(db, { ownerProfileId: customer, storefrontId: STORE, subjectRef, projectId: "proj-1", intakeKey: secondKey });
      const againReplay = await openCustomerCase(db, { ownerProfileId: customer, storefrontId: STORE, subjectRef, projectId: "proj-1", intakeKey: secondKey });
      assert.ok(again.ok && againReplay.ok && againReplay.replayed && againReplay.caseId === first.caseId);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support.support_cases WHERE owner_profile_id=$1 AND subject_ref=$2", [customer, subjectRef])).rows[0].n, 1);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support.case_events WHERE case_id=$1", [first.caseId])).rows[0].n, 1, "one opened event, however many intake keys");
      const sameKeyOtherOwner = await openCustomerCase(db, { ownerProfileId: other, storefrontId: STORE, subjectRef, projectId: "proj-1", intakeKey });
      assert.ok(sameKeyOtherOwner.ok && sameKeyOtherOwner.caseId !== first.caseId && !sameKeyOtherOwner.replayed, "an intake key belongs to its owner: another owner's key space is separate");
      assert.deepEqual(await openCustomerCase(db, { ownerProfileId: randomUUID(), storefrontId: STORE, subjectRef: "op-ghost", intakeKey: key("ghost") }), { ok: false, code: "UNAVAILABLE" }, "an unknown profile opens nothing");
      assert.deepEqual(await invariants(), []);
    });

    await t.test("system intake: the fact opens a case, replays by source_ref, conflicts on a changed fact, converges on the open subject, never opens a customer_report", async () => {
      const sourceRef = "hold-" + randomUUID().slice(0, 8), subjectRef = "op-sys-1";
      const input = { ownerProfileId: customer, storefrontId: STORE, kind: "provider_unknown" as const, sourceKind: "unknown_hold" as const, sourceRef, subjectRef, actor: "ledger-observer" };
      const first = await openSystemCase(db, input);
      assert.ok(first.ok && first.state === "open" && !first.replayed, JSON.stringify(first));
      const replay = await openSystemCase(db, input);
      assert.ok(replay.ok && replay.replayed && replay.caseId === first.caseId);
      assert.deepEqual(await openSystemCase(db, { ...input, subjectRef: "op-sys-other" }), { ok: false, code: "IDEMPOTENCY_CONFLICT" });
      assert.deepEqual(await openSystemCase(db, { ...input, ownerProfileId: other }), { ok: false, code: "IDEMPOTENCY_CONFLICT" }, "the attested owner is part of the fact");
      const next = await openSystemCase(db, { ...input, sourceRef: sourceRef + "-2" });
      assert.ok(next.ok && next.caseId === first.caseId && next.deduplicated, "a new occurrence for the same open subject converges");
      assert.deepEqual(await openSystemCase(db, { ...input, kind: "quality_issue" }), { ok: false, code: "INVALID_REQUEST" }, "the fact must match the kind");
      assert.deepEqual(await openSystemCase(db, { ...input, sourceKind: "customer_report" as never }), { ok: false, code: "INVALID_REQUEST" });
      const event = (await admin.query("SELECT actor_kind, actor_ref, reason_code, audit_id FROM vynvori_support.case_events WHERE case_id=$1", [first.caseId])).rows[0];
      assert.deepEqual(event, { actor_kind: "system", actor_ref: "ledger-observer", reason_code: "unknown_hold", audit_id: null }, "a system component attests; it decides nothing and has no grant");
      for (const [kind, sourceKind] of [["persistence_failure", "persistence_failure"], ["route_revoked", "route_revoked"], ["bundle_partial", "partial_bundle"], ["quarantine_review", "scan_timeout"]] as const) {
        const opened = await openSystemCase(db, { ownerProfileId: customer, storefrontId: STORE, kind, sourceKind, sourceRef: kind + "-" + randomUUID().slice(0, 6), subjectRef: "subj-" + kind, actor: "observer" });
        assert.ok(opened.ok && opened.state === "open", kind);
      }
      assert.deepEqual(await invariants(), []);
    });

    await t.test("customer reads: owner only; a foreign, absent or staff-only case is the same NOT_FOUND; the view is the unchanged public contract", async () => {
      const mine = await open(customer, "op-read-1");
      const got = await getCustomerCase(db, customer, mine.caseId);
      assert.ok(got.ok); if (!got.ok) return;
      assert.deepEqual(got.case.view, { caseId: mine.caseId, kind: "quality_issue", state: "open", publicMessage: CUSTOMER_CASE_MESSAGES.open });
      assert.ok(SupportCaseViewV1Schema.safeParse(got.case.view).success);
      assert.equal(got.case.storefrontId, STORE);
      const text = JSON.stringify(got);
      for (const secret of [other, "op-read-1", "staff", "audit", "grant", "revision", "assignee", "command", "intake"]) assert.ok(!text.includes(secret), "the customer projection carries no " + secret);
      assert.deepEqual(await getCustomerCase(db, other, mine.caseId), { ok: false, code: "NOT_FOUND" });
      assert.deepEqual(await getCustomerCase(db, customer, randomUUID()), { ok: false, code: "NOT_FOUND" }, "absent and foreign are indistinguishable");
      const quarantine = await openSystemCase(db, { ownerProfileId: customer, storefrontId: STORE, kind: "quarantine_review", sourceKind: "scan_timeout", sourceRef: "scan-" + randomUUID().slice(0, 6), subjectRef: "asset-1", actor: "scanner" });
      assert.ok(quarantine.ok);
      if (quarantine.ok) {
        assert.deepEqual(await getCustomerCase(db, customer, quarantine.caseId), { ok: false, code: "NOT_FOUND" }, "quarantine_review has no customer-visible kind");
        const listed = await listCustomerCases(db, customer, { limit: 100 });
        assert.ok(listed.ok && !listed.items.some(item => item.view.caseId === quarantine.caseId), "and never appears in the list");
        assert.deepEqual(await addCustomerEvidence(db, { kind: "customer_message", ownerProfileId: customer, caseId: quarantine.caseId, body: "hi", commandKey: key("e") }, TEST_LIMITS), { ok: false, code: "NOT_FOUND" });
      }
      const foreignOwnerView = await openCustomerCase(db, { ownerProfileId: customer, storefrontId: OTHER_STORE, subjectRef: "op-other-brand", intakeKey: key("brand") });
      assert.ok(foreignOwnerView.ok);
      if (foreignOwnerView.ok) { const fromAnyDeploy = await getCustomerCase(db, customer, foreignOwnerView.caseId); assert.ok(fromAnyDeploy.ok && fromAnyDeploy.case.storefrontId === OTHER_STORE, "the owner reads a case opened on another brand (shared wallet); the brand is never an access rule"); }
    });

    await t.test("customer list: newest first, keyset pages with no overlap or gap, owner only", async () => {
      const lister = await insertProfile(admin);
      const ids: string[] = [];
      for (let index = 0; index < 5; index++) ids.unshift((await open(lister, "op-list-" + index)).caseId);
      const seen: string[] = []; let after: { createdAt: string; caseId: string } | undefined; let pages = 0;
      for (;;) {
        const page = await listCustomerCases(db, lister, after ? { limit: 2, after } : { limit: 2 });
        assert.ok(page.ok); if (!page.ok) return;
        assert.ok(page.items.length <= 2); seen.push(...page.items.map(item => item.view.caseId)); pages++;
        if (!page.next) break; after = page.next;
        assert.ok(pages < 10);
      }
      assert.deepEqual(seen, ids, "newest first, every case exactly once");
      assert.equal(pages, 3);
      const nobody = await listCustomerCases(db, outsider, { limit: 10 });
      assert.ok(nobody.ok && nobody.items.length === 0 && nobody.next === null);
      const huge = await listCustomerCases(db, lister, { limit: 100 });
      assert.ok(huge.ok && huge.items.length === 5 && huge.next === null);
    });

    await t.test("staff authority is checked fresh in the database: no grant, wrong permission, wrong brand, revoked, expired and a self-owned case are all DENIED and audited; denial reveals nothing", async () => {
      const subject = await open(customer, "op-auth-1");
      const before = await counts();
      const deniedActors = [outsider, staff.reader];
      assert.deepEqual(await move(subject.caseId, "triaged", 1, outsider), { ok: false, code: "DENIED" }, "no grant at all");
      assert.deepEqual(await move(subject.caseId, "triaged", 1, staff.reader), { ok: false, code: "DENIED" }, "case:read alone cannot route");
      assert.deepEqual(await move(subject.caseId, "resolved_no_action", 1, staff.support), { ok: false, code: "DENIED" }, "support may route but never decide or close");
      assert.deepEqual(await move(subject.caseId, "reconciling", 1, staff.support), { ok: false, code: "DENIED" });
      assert.deepEqual(await move(subject.caseId, "triaged", 1, staff.decider), { ok: false, code: "DENIED" }, "deciding is not routing: each permission is its own");
      assert.deepEqual(await move(subject.caseId, "triaged", 1, staff.support, { storefrontId: OTHER_STORE }), { ok: false, code: "DENIED" }, "a grant scoped to one brand does not reach another");
      assert.deepEqual(await getCaseForStaff(db, { actorProfileId: staff.reader, caseId: subject.caseId, storefrontId: STORE, includeEvidence: true }), { ok: false, code: "DENIED" }, "case:read does not open evidence");
      const after = await counts();
      assert.equal(after.support_cases, before.support_cases); assert.equal(after.case_events, before.case_events, "a denied command writes no case event");
      assert.equal(after.staff_audit - before.staff_audit, 7, "but every denial writes exactly one audit row");
      for (const actor of deniedActors) assert.ok((await audit(actor)).every(row => row.decision === "deny"), "only denials for " + actor);
      const reasons = (await audit(staff.support)).map(row => row.reason_code);
      assert.ok(reasons.length >= 3 && reasons.every(reason => typeof reason === "string"), "the precise reason is only in the audit row: " + reasons.join(","));
      const view = await getCustomerCase(db, customer, subject.caseId); assert.ok(view.ok && view.case.view.state === "open", "the case is untouched");

      const ownerAsStaff = await insertProfile(admin);
      await issueGrant(admin, { profileId: ownerAsStaff, role: "support", permissions: ["case:assign", "case:read"] });
      const own = await open(ownerAsStaff, "op-own-1");
      assert.deepEqual(await move(own.caseId, "triaged", 1, ownerAsStaff), { ok: false, code: "DENIED" }, "a staff member can never act on their own case: the owner is read from the case row");
      assert.deepEqual(await getCaseForStaff(db, { actorProfileId: ownerAsStaff, caseId: own.caseId, storefrontId: STORE, includeEvidence: false }), { ok: false, code: "DENIED" });
      assert.deepEqual(await assignCase(db, { actorProfileId: ownerAsStaff, caseId: own.caseId, storefrontId: STORE, assigneeProfileId: staff.support, expectedRevision: 1, commandKey: key("a") }), { ok: false, code: "DENIED" });

      const revoked = await insertProfile(admin);
      const revokedGrant = await issueGrant(admin, { profileId: revoked, role: "support", permissions: ["case:assign", "case:read"] });
      assert.deepEqual(await move(subject.caseId, "triaged", 1, revoked), { ok: true, caseId: subject.caseId, state: "triaged", revision: 2, replayed: false, deduplicated: false } as never, "a live grant works");
      await admin.query("SELECT vynvori_support.staff_grant_revoke($1,$2,$3)", [revokedGrant, "synthetic_revocation", "founder-synthetic"]);
      assert.deepEqual(await move(subject.caseId, "under_review", 2, revoked), { ok: false, code: "DENIED" }, "revocation takes effect on the very next call");
      const expired = await insertProfile(admin);
      await issueGrant(admin, { profileId: expired, role: "support", permissions: ["case:assign", "case:read"], from: new Date(Date.now() - 2 * 3_600_000).toISOString(), until: new Date(Date.now() + 1500).toISOString() });
      assert.equal((await move(subject.caseId, "under_review", 2, expired)).ok, true, "inside the window");
      await new Promise(resolve => setTimeout(resolve, 1700));
      assert.deepEqual(await move(subject.caseId, "awaiting_customer", 3, expired), { ok: false, code: "DENIED" }, "outside the window");
      assert.deepEqual(await invariants(), []);
    });

    await t.test("the state graph through the library: routing, replies, decisions; ILLEGAL_TRANSITION, USE_ASSIGN, STALE_REVISION with the current revision, and a closed case never changes", async () => {
      const c = await open(customer, "op-flow-1");
      let revision = 1;
      assert.deepEqual(await move(c.caseId, "reconciling", revision, staff.decider), { ok: false, code: "ILLEGAL_TRANSITION" }, "open -> reconciling is not an edge");
      assert.deepEqual(await move(c.caseId, "assigned", revision, staff.support), { ok: false, code: "USE_ASSIGN" }, "assigned is reached only through the assign command");
      assert.deepEqual(await move(c.caseId, "triaged", 7, staff.support), { ok: false, code: "STALE_REVISION", currentRevision: 1 });
      const triaged = await move(c.caseId, "triaged", revision, staff.support); assert.ok(triaged.ok && triaged.state === "triaged" && triaged.revision === 2); revision = 2;
      const assigned = await assignCase(db, { actorProfileId: staff.support, caseId: c.caseId, storefrontId: STORE, assigneeProfileId: staff.reader, expectedRevision: revision, commandKey: key("assign") });
      assert.ok(assigned.ok && assigned.state === "assigned" && assigned.revision === 3, JSON.stringify(assigned)); revision = 3;
      const review = await move(c.caseId, "under_review", revision, staff.support); assert.ok(review.ok && review.revision === 4); revision = 4;
      const wait = await move(c.caseId, "awaiting_customer", revision, staff.support); assert.ok(wait.ok && wait.state === "awaiting_customer"); revision = 5;
      const reply = await addCustomerEvidence(db, { kind: "customer_message", ownerProfileId: customer, caseId: c.caseId, body: "here is more", commandKey: key("reply") }, TEST_LIMITS);
      assert.ok(reply.ok && reply.state === "under_review" && reply.revision === 6, "a customer reply returns the case to review in the same event: " + JSON.stringify(reply)); revision = 6;
      assert.deepEqual(await move(c.caseId, "reconciling", revision, staff.support), { ok: false, code: "DENIED" });
      const reconciling = await move(c.caseId, "reconciling", revision, staff.decider); assert.ok(reconciling.ok); revision = 7;
      const back = await move(c.caseId, "under_review", revision, staff.support); assert.ok(back.ok); revision = 8;
      const remedy = await move(c.caseId, "remedy_pending", revision, staff.decider); assert.ok(remedy.ok); revision = 9;
      const closed = await move(c.caseId, "resolved_upheld", revision, staff.decider); assert.ok(closed.ok && closed.state === "resolved_upheld"); revision = 10;
      assert.deepEqual(await move(c.caseId, "under_review", revision, staff.support), { ok: false, code: "CASE_CLOSED" });
      assert.deepEqual(await assignCase(db, { actorProfileId: staff.support, caseId: c.caseId, storefrontId: STORE, assigneeProfileId: staff.decider, expectedRevision: revision, commandKey: key("a2") }), { ok: false, code: "CASE_CLOSED" });
      assert.deepEqual(await addStaffEvidence(db, { actorProfileId: staff.support, caseId: c.caseId, storefrontId: STORE, kind: "staff_note", body: "late", commandKey: key("n") }, TEST_LIMITS), { ok: false, code: "CASE_CLOSED" });
      assert.deepEqual(await addCustomerEvidence(db, { kind: "customer_message", ownerProfileId: customer, caseId: c.caseId, body: "late", commandKey: key("late") }, TEST_LIMITS), { ok: false, code: "CASE_CLOSED" });
      const publicView = await getCustomerCase(db, customer, c.caseId);
      assert.ok(publicView.ok && publicView.case.view.state === "resolved" && publicView.case.view.publicMessage === CUSTOMER_CASE_MESSAGES.resolved_upheld);
      const events = (await admin.query("SELECT seq, event_kind, from_state, to_state, actor_kind FROM vynvori_support.case_events WHERE case_id=$1 ORDER BY seq", [c.caseId])).rows;
      assert.equal(events.length, 10); assert.deepEqual(events.map(event => event.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      assert.deepEqual(events.map(event => event.event_kind), ["opened", "state_changed", "assigned", "state_changed", "state_changed", "evidence_added", "state_changed", "state_changed", "state_changed", "state_changed"]);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support.case_assignments WHERE case_id=$1", [c.caseId])).rows[0].n, 1);
      // a closed case is frozen even for the database owner path: the update guard refuses
      await assert.rejects(admin.query("UPDATE vynvori_support.support_cases SET updated_at = now() WHERE case_id=$1", [c.caseId]), GUARD);
      // a new case for the same subject links to the closed one, never reopens it
      const next = await openCustomerCase(db, { ownerProfileId: customer, storefrontId: STORE, subjectRef: "op-flow-1", intakeKey: key("again") });
      assert.ok(next.ok && next.caseId !== c.caseId && next.state === "open" && !next.deduplicated);
      if (next.ok) assert.equal((await admin.query("SELECT previous_case_id FROM vynvori_support.support_cases WHERE case_id=$1", [next.caseId])).rows[0].previous_case_id, c.caseId);
      assert.deepEqual(await invariants(), []);
    });

    await t.test("every closing route works for the decider (no action from open, not upheld from review) and a staff decision never touches money: the case tables hold no amount", async () => {
      const a = await open(customer, "op-close-a"); const closedA = await move(a.caseId, "resolved_no_action", 1, staff.decider); assert.ok(closedA.ok && closedA.state === "resolved_no_action");
      const b = await open(customer, "op-close-b"); assert.ok((await move(b.caseId, "under_review", 1, staff.support)).ok);
      const closedB = await move(b.caseId, "resolved_not_upheld", 2, staff.decider); assert.ok(closedB.ok && closedB.state === "resolved_not_upheld");
      const view = await getCustomerCase(db, customer, b.caseId); assert.ok(view.ok && view.case.view.state === "resolved" && view.case.view.publicMessage === CUSTOMER_CASE_MESSAGES.resolved_no_action, "closed wording is identical whichever way it was decided");
      const columns = (await admin.query("SELECT column_name, data_type FROM information_schema.columns WHERE table_schema='vynvori_support' AND table_name = ANY($1)", [[...CASE_TABLES]])).rows;
      assert.ok(!columns.some(column => ["numeric", "money", "double precision", "real", "bigint"].includes(String(column.data_type))), "no money-shaped column in any case table");
    });

    await t.test("staff idempotency: the same key and payload replays the recorded effect; a changed payload is IDEMPOTENCY_CONFLICT; a key belongs to one case", async () => {
      const c = await open(customer, "op-idem-1"), d = await open(customer, "op-idem-2");
      const commandKey = key("idem");
      const first = await move(c.caseId, "triaged", 1, staff.support, { commandKey }); assert.ok(first.ok && !first.replayed && first.revision === 2);
      const replay = await move(c.caseId, "triaged", 1, staff.support, { commandKey });
      assert.ok(replay.ok && replay.replayed && replay.revision === 2 && replay.state === "triaged", "a replay returns the recorded effect, not a stale-revision error");
      assert.ok((await move(c.caseId, "under_review", 2, staff.support)).ok);
      const lateReplay = await move(c.caseId, "triaged", 1, staff.support, { commandKey });
      assert.ok(lateReplay.ok && lateReplay.replayed && lateReplay.state === "triaged" && lateReplay.revision === 2, "still the recorded effect after the case moved on");
      assert.deepEqual(await move(c.caseId, "under_review", 1, staff.support, { commandKey }), { ok: false, code: "IDEMPOTENCY_CONFLICT" });
      const elsewhere = await move(d.caseId, "triaged", 1, staff.support, { commandKey });
      assert.ok(elsewhere.ok && !elsewhere.replayed, "the key is per case");
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support.case_events WHERE case_id=$1 AND command_key=$2", [c.caseId, commandKey])).rows[0].n, 1);
      assert.deepEqual(await move(randomUUID(), "triaged", 1, staff.support), { ok: false, code: "NOT_FOUND" }, "an unknown case is NOT_FOUND after the grant check");
      assert.deepEqual(await move(c.caseId, "triaged", 1, staff.support, { storefrontId: "unknown-brand" }), { ok: false, code: "DENIED" }, "a brand outside the grant scope is DENIED, never NOT_FOUND");
    });

    await t.test("assignment: eligibility is a fresh grant with case:read for the brand, never the owner; history is appended; the assignee column follows the last assignment", async () => {
      const c = await open(customer, "op-assign-1");
      const assign = (assignee: string, revision: number, actor = staff.support) => assignCase(db, { actorProfileId: actor, caseId: c.caseId, storefrontId: STORE, assigneeProfileId: assignee, expectedRevision: revision, commandKey: key("as") });
      assert.deepEqual(await assign(outsider, 1), { ok: false, code: "INVALID_ASSIGNEE" }, "no grant");
      assert.deepEqual(await assign(customer, 1), { ok: false, code: "INVALID_ASSIGNEE" }, "the owner cannot be the assignee");
      const otherBrandStaff = await insertProfile(admin); await issueGrant(admin, { profileId: otherBrandStaff, role: "support", permissions: ["case:read", "case:assign"], scope: [OTHER_STORE] });
      assert.deepEqual(await assign(otherBrandStaff, 1), { ok: false, code: "INVALID_ASSIGNEE" }, "a grant for another brand");
      assert.deepEqual(await assign(staff.decider, 1, staff.reader), { ok: false, code: "DENIED" }, "assigning needs case:assign");
      assert.deepEqual(await assign(staff.decider, 9), { ok: false, code: "STALE_REVISION", currentRevision: 1 });
      const first = await assign(staff.reader, 1); assert.ok(first.ok && first.state === "assigned" && first.revision === 2);
      assert.deepEqual(await assign(staff.reader, 2), { ok: false, code: "ALREADY_ASSIGNED" });
      const second = await assign(staff.decider, 2); assert.ok(second.ok && second.state === "assigned" && second.revision === 3, "reassigning keeps the state and adds an event");
      assert.deepEqual((await admin.query("SELECT assignee_profile_id FROM vynvori_support.support_cases WHERE case_id=$1", [c.caseId])).rows[0], { assignee_profile_id: staff.decider });
      const history = (await admin.query("SELECT a.assignee_profile_id, a.assigned_by_grant_id, e.seq FROM vynvori_support.case_assignments a JOIN vynvori_support.case_events e ON e.event_id=a.event_id WHERE a.case_id=$1 ORDER BY e.seq", [c.caseId])).rows;
      assert.deepEqual(history, [{ assignee_profile_id: staff.reader, assigned_by_grant_id: staff.grants.support, seq: 2 }, { assignee_profile_id: staff.decider, assigned_by_grant_id: staff.grants.support, seq: 3 }]);
      assert.ok((await move(c.caseId, "under_review", 3, staff.support)).ok);
      const later = await assign(staff.reader, 4); assert.ok(later.ok && later.state === "under_review", "later states keep their state");
      await admin.query("SELECT vynvori_support.staff_grant_revoke($1,$2,$3)", [staff.grants.reader, "synthetic_revocation", "founder-synthetic"]);
      const fresh = await open(customer, "op-assign-2");
      assert.deepEqual(await assignCase(db, { actorProfileId: staff.support, caseId: fresh.caseId, storefrontId: STORE, assigneeProfileId: staff.reader, expectedRevision: 1, commandKey: key("rv") }), { ok: false, code: "INVALID_ASSIGNEE" }, "a revoked grant is not an assignee");
      staff.grants.reader = await issueGrant(admin, { profileId: staff.reader, role: "fulfilment_operator", permissions: ["case:read"] });
      assert.deepEqual(await invariants(), []);
    });

    await t.test("evidence: founder limits are unset by default (LIMITS_UNSET) and enforced when given; a reply on awaiting_customer reopens review; staff evidence is internal and needs case:read_evidence", async () => {
      const c = await open(customer, "op-evid-1");
      const say = (body: string, limits: SupportEvidenceLimits = TEST_LIMITS, commandKey = key("msg")) => addCustomerEvidence(db, { kind: "customer_message", ownerProfileId: customer, caseId: c.caseId, body, commandKey }, limits);
      assert.deepEqual(await say("hello", {}), { ok: false, code: "LIMITS_UNSET" }, "free text stays closed until the founder sets a length");
      assert.deepEqual(await addCustomerEvidence(db, { kind: "customer_attachment_ref", ownerProfileId: customer, caseId: c.caseId, reference: "upload-1", commandKey: key("att") }, { messageMaxChars: 40 }), { ok: false, code: "LIMITS_UNSET" }, "attachments need their own limit");
      assert.deepEqual(await say("x".repeat(TEST_LIMITS.messageMaxChars + 1)), { ok: false, code: "LIMIT_EXCEEDED" });
      assert.deepEqual(await say("   "), { ok: false, code: "INVALID_REQUEST" });
      const msgKey = key("msg"); const said = await say("short note", TEST_LIMITS, msgKey); assert.ok(said.ok && !said.replayed && said.state === "open" && said.revision === 2);
      const saidAgain = await say("short note", TEST_LIMITS, msgKey); assert.ok(saidAgain.ok && saidAgain.replayed && saidAgain.revision === 2);
      assert.deepEqual(await say("a different note", TEST_LIMITS, msgKey), { ok: false, code: "IDEMPOTENCY_CONFLICT" });
      const sha = "a".repeat(64);
      for (let index = 0; index < TEST_LIMITS.attachmentMax; index++) assert.ok((await addCustomerEvidence(db, { kind: "customer_attachment_ref", ownerProfileId: customer, caseId: c.caseId, reference: "upload-" + index, sha256: sha, commandKey: key("att") }, TEST_LIMITS)).ok);
      assert.deepEqual(await addCustomerEvidence(db, { kind: "customer_attachment_ref", ownerProfileId: customer, caseId: c.caseId, reference: "upload-x", commandKey: key("att") }, TEST_LIMITS), { ok: false, code: "LIMIT_EXCEEDED" }, "the founder's attachment count is enforced");
      assert.deepEqual(await addCustomerEvidence(db, { kind: "customer_message", ownerProfileId: other, caseId: c.caseId, body: "not mine", commandKey: key("x") }, TEST_LIMITS), { ok: false, code: "NOT_FOUND" }, "only the owner adds evidence");

      assert.deepEqual(await addStaffEvidence(db, { actorProfileId: staff.support, caseId: c.caseId, storefrontId: STORE, kind: "staff_note", body: "checking", commandKey: key("n") }, {}), { ok: false, code: "LIMITS_UNSET" });
      assert.deepEqual(await addStaffEvidence(db, { actorProfileId: staff.reader, caseId: c.caseId, storefrontId: STORE, kind: "staff_note", body: "checking", commandKey: key("n") }, TEST_LIMITS), { ok: false, code: "DENIED" }, "case:read cannot write evidence");
      const note = await addStaffEvidence(db, { actorProfileId: staff.support, caseId: c.caseId, storefrontId: STORE, kind: "staff_note", body: "internal checking", commandKey: key("n") }, TEST_LIMITS);
      assert.ok(note.ok && note.state === "open");
      const ref = await addStaffEvidence(db, { actorProfileId: staff.support, caseId: c.caseId, storefrontId: STORE, kind: "staff_evidence_ref", reference: "ledger/op-1", sha256: sha, commandKey: key("r") }, {});
      assert.ok(ref.ok, "a reference needs no length limit");

      const withoutEvidence = await getCaseForStaff(db, { actorProfileId: staff.reader, caseId: c.caseId, storefrontId: STORE, includeEvidence: false });
      assert.ok(withoutEvidence.ok && withoutEvidence.detail.evidence === null && withoutEvidence.detail.events.length >= 6);
      const full = await getCaseForStaff(db, { actorProfileId: staff.support, caseId: c.caseId, storefrontId: STORE, includeEvidence: true });
      assert.ok(full.ok && full.detail.evidence !== null); if (!full.ok || !full.detail.evidence) return;
      assert.equal(full.detail.case.ownerProfileId, customer);
      assert.deepEqual(full.detail.evidence.map(item => item.kind), ["customer_message", "customer_attachment_ref", "customer_attachment_ref", "staff_note", "staff_evidence_ref"]);
      assert.deepEqual(full.detail.evidence.map(item => item.visibility), ["customer", "customer", "customer", "internal", "internal"]);
      const dump = JSON.stringify(full);
      assert.ok(!/command_?key|command_?hash|commandKey|signed|provider|cost|amount/i.test(dump), "no command key, hash, signed URL, provider cost or amount in the staff read");
      assert.ok((await audit(staff.support)).some(row => row.resource_kind === "case_evidence" && row.resource_id === c.caseId && row.decision === "allow"), "an evidence read is audited as its own resource kind");
      // a customer reply on awaiting_customer returns to review (covered in the flow test); the customer API never returns evidence
      const customerView = JSON.stringify(await getCustomerCase(db, customer, c.caseId));
      assert.ok(!customerView.includes("internal checking") && !customerView.includes("ledger/op-1") && !customerView.includes("short note"), "no evidence text ever reaches the customer projection");
      assert.deepEqual(await getCaseForStaff(db, { actorProfileId: staff.support, caseId: randomUUID(), storefrontId: STORE, includeEvidence: false }), { ok: false, code: "NOT_FOUND" });
      assert.deepEqual(await invariants(), []);
    });

    await t.test("staff inbox: one brand per queue, newest first, keyset pages, filters; another brand or no grant is DENIED", async () => {
      const lister = await insertProfile(admin); const ids: string[] = [];
      for (let index = 0; index < 5; index++) ids.unshift((await open(lister, "op-inbox-" + index)).caseId);
      const first = await openCustomerCase(db, { ownerProfileId: lister, storefrontId: OTHER_STORE, subjectRef: "op-inbox-other", intakeKey: key("ib") }); assert.ok(first.ok);
      const all: string[] = []; let after: { createdAt: string; caseId: string } | undefined; let pages = 0;
      for (;;) {
        const page = await listCasesForStaff(db, { actorProfileId: staff.reader, storefrontId: STORE, page: after ? { limit: 50, after } : { limit: 50 } });
        assert.ok(page.ok); if (!page.ok) return; all.push(...page.items.map(item => item.caseId)); pages++; if (!page.next) break; after = page.next; assert.ok(pages < 50);
      }
      for (const id of ids) assert.ok(all.includes(id));
      if (first.ok) assert.ok(!all.includes(first.caseId), "another brand's case is not in this queue");
      const small = await listCasesForStaff(db, { actorProfileId: staff.reader, storefrontId: STORE, page: { limit: 2 } });
      assert.ok(small.ok && small.items.length === 2 && small.next !== null && small.items[0]!.createdAt >= small.items[1]!.createdAt);
      const filtered = await listCasesForStaff(db, { actorProfileId: staff.reader, storefrontId: STORE, state: "resolved_upheld", page: { limit: 50 } });
      assert.ok(filtered.ok && filtered.items.every(item => item.state === "resolved_upheld"));
      const mine = await listCasesForStaff(db, { actorProfileId: staff.reader, storefrontId: STORE, assigneeProfileId: staff.decider, page: { limit: 50 } });
      assert.ok(mine.ok && mine.items.every(item => item.assigneeProfileId === staff.decider));
      assert.deepEqual(await listCasesForStaff(db, { actorProfileId: staff.reader, storefrontId: OTHER_STORE, page: { limit: 5 } }), { ok: false, code: "DENIED" });
      assert.deepEqual(await listCasesForStaff(db, { actorProfileId: outsider, storefrontId: STORE, page: { limit: 5 } }), { ok: false, code: "DENIED" });
      const dump = JSON.stringify(small); assert.ok(!dump.includes(lister) && !dump.includes("op-inbox"), "the inbox row carries no owner and no subject");
    });

    await t.test("direct writes are refused for every role, including the table writer, pg_write_all_data, a superuser and replica mode; history cannot be edited or removed", async () => {
      const c = await open(customer, "op-direct-1");
      const insertCase = `INSERT INTO vynvori_support.support_cases(case_id, owner_profile_id, storefront_id, kind, state, revision, subject_ref, source_kind, source_ref)
        VALUES (gen_random_uuid(), '${customer}', '${STORE}', 'provider_unknown', 'open', 1, 'op-evil', 'unknown_hold', 'evil-1')`;
      await assert.rejects(rtw!.query(insertCase), (error: unknown) => /permission denied|written only by the case functions/.test((error as Error).message), "the pg_write_all_data role");
      await assert.rejects(admin.query(insertCase), GUARD, "a superuser that does not own the functions");
      await admin.query("SET session_replication_role = replica");
      await assert.rejects(admin.query(insertCase), GUARD, "replica mode does not silence the guards");
      await assert.rejects(admin.query("UPDATE vynvori_support.support_cases SET state = 'resolved_upheld' WHERE case_id = $1", [c.caseId]), GUARD);
      await assert.rejects(admin.query("DELETE FROM vynvori_support.support_cases WHERE case_id = $1", [c.caseId]), APPEND_ONLY);
      await assert.rejects(admin.query("DELETE FROM vynvori_support.case_events WHERE case_id = $1", [c.caseId]), APPEND_ONLY);
      await assert.rejects(admin.query("UPDATE vynvori_support.case_events SET reason_code = 'x' WHERE case_id = $1", [c.caseId]), APPEND_ONLY);
      await assert.rejects(admin.query("TRUNCATE vynvori_support.case_events, vynvori_support.case_evidence, vynvori_support.case_assignments, vynvori_support.support_cases, vynvori_support.case_intake_keys"), APPEND_ONLY);
      for (const table of ["case_evidence", "case_assignments", "case_intake_keys"]) {
        await assert.rejects(admin.query(`DELETE FROM vynvori_support.${table}`), APPEND_ONLY, table);
        await assert.rejects(admin.query(`UPDATE vynvori_support.${table} SET created_at = now()`), APPEND_ONLY, table);
      }
      await admin.query("SET session_replication_role = origin");
      await assert.rejects(admin.query(`INSERT INTO vynvori_support.case_events(event_id, case_id, seq, event_kind, from_state, to_state, actor_kind, actor_ref, reason_code, command_key, command_hash)
        VALUES (gen_random_uuid(), $1, 99, 'evidence_added', 'open', 'open', 'customer', 'x', 'x', 'k', repeat('a',64))`, [c.caseId]), GUARD, "a forged event is refused before any other check");
      await assert.rejects(admin.query("INSERT INTO vynvori_support.case_intake_keys(owner_profile_id, intake_key, intake_hash, case_id) VALUES ($1,'forged',repeat('a',64),$2)", [customer, c.caseId]), GUARD);
      // a copy of the guard attached to a TEMP table proves nothing: the trigger refuses any table but the real one
      await admin.query("CREATE TEMP TABLE support_cases (LIKE vynvori_support.support_cases)");
      await admin.query("CREATE TRIGGER evil BEFORE INSERT ON pg_temp.support_cases FOR EACH ROW EXECUTE FUNCTION vynvori_support.support_case_write_guard()");
      await assert.rejects(admin.query(`INSERT INTO pg_temp.support_cases(case_id, owner_profile_id, storefront_id, kind, state, revision, subject_ref, source_kind) VALUES (gen_random_uuid(), '${customer}', '${STORE}', 'quality_issue', 'open', 1, 's', 'customer_report')`), /unexpected context/);
      await admin.query("DROP TABLE pg_temp.support_cases");
      assert.deepEqual(await invariants(), []);
    });

    await t.test("review regressions: a replayed system fact never reopens a closed case; key spaces are per actor kind; a staff replay is bound to its actor; blank, oversized and malformed values are refused", async () => {
      // 1. an occurrence deduplicated onto an open case is remembered: replaying it after the case closed returns that case, never a new one
      const sys = { ownerProfileId: customer, storefrontId: STORE, kind: "persistence_failure" as const, sourceKind: "persistence_failure" as const, subjectRef: "op-review-1", actor: "ledger-observer" }; // not provider_unknown: that kind closes only through reconciliation (support 0007)
      const ref1 = "r1-" + randomUUID().slice(0, 6), ref2 = "r2-" + randomUUID().slice(0, 6);
      const first = await openSystemCase(db, { ...sys, sourceRef: ref1 }); assert.ok(first.ok); if (!first.ok) return;
      const second = await openSystemCase(db, { ...sys, sourceRef: ref2 }); assert.ok(second.ok && second.caseId === first.caseId && second.deduplicated);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support.case_intake_keys WHERE case_id=$1 AND intake_key LIKE 'sys:%'", [first.caseId])).rows[0].n, 1, "the deduplicated occurrence is recorded");
      assert.ok((await move(first.caseId, "resolved_no_action", 1, staff.decider)).ok);
      const before = await counts();
      const replay = await openSystemCase(db, { ...sys, sourceRef: ref2 });
      assert.ok(replay.ok && replay.replayed && replay.caseId === first.caseId && replay.state === "resolved_no_action", "the replay returns the closed case: " + JSON.stringify(replay));
      assert.deepEqual(await openSystemCase(db, { ...sys, sourceRef: ref2, subjectRef: "op-review-other" }), { ok: false, code: "IDEMPOTENCY_CONFLICT" }, "and a changed fact under the same ref conflicts");
      assert.equal((await counts()).support_cases, before.support_cases, "no case appeared");
      const fresh = await openSystemCase(db, { ...sys, sourceRef: "r4-" + randomUUID().slice(0, 6) });
      assert.ok(fresh.ok && fresh.caseId !== first.caseId && !fresh.replayed, "a genuinely new occurrence after the close opens a new case linked to the old one");
      // 2. key spaces per actor kind
      const c = await open(customer, "op-review-2"); const shared = "same-key-" + randomUUID().slice(0, 6);
      assert.ok((await addCustomerEvidence(db, { kind: "customer_message", ownerProfileId: customer, caseId: c.caseId, body: "hello", commandKey: shared }, TEST_LIMITS)).ok);
      const staffMove = await move(c.caseId, "triaged", 2, staff.support, { commandKey: shared });
      assert.ok(staffMove.ok && !staffMove.replayed, "a customer cannot squat a staff command key");
      const sysCase = await openSystemCase(db, { ...sys, subjectRef: "op-review-3", sourceRef: "r3-" + randomUUID().slice(0, 6) }); assert.ok(sysCase.ok);
      if (sysCase.ok) assert.ok((await move(sysCase.caseId, "triaged", 1, staff.support, { commandKey: "open" })).ok, "the system 'open' key does not block staff");
      // 3. a replay is bound to the staff member who sent the command
      const d = await open(customer, "op-review-4"), boundKey = key("bound");
      assert.ok((await move(d.caseId, "triaged", 1, staff.support, { commandKey: boundKey })).ok);
      const otherSupport = await insertProfile(admin); await issueGrant(admin, { profileId: otherSupport, role: "support", permissions: ["case:assign", "case:read", "case:read_evidence"] });
      assert.deepEqual(await move(d.caseId, "triaged", 1, otherSupport, { commandKey: boundKey }), { ok: false, code: "IDEMPOTENCY_CONFLICT" }, "another actor cannot replay my key");
      const same = await move(d.caseId, "triaged", 1, staff.support, { commandKey: boundKey }); assert.ok(same.ok && same.replayed);
      // 4. page size: the integer maximum is refused before SQL; the SQL refuses it too
      assert.deepEqual(await listCustomerCases(db, customer, { limit: 2_147_483_647 }), { ok: false, code: "INVALID_REQUEST" });
      await assert.rejects(db.query("SELECT vynvori_support.support_case_customer_list($1, NULL, NULL, 2147483647)", [customer]), (error: unknown) => (error as { code?: string }).code === "22023");
      // 5. blank bodies of every kind of whitespace
      for (const blank of ["\n\t ", "\u00a0", "\u200b", "\ufeff \u2028", "   "]) {
        assert.deepEqual(await addCustomerEvidence(db, { kind: "customer_message", ownerProfileId: customer, caseId: c.caseId, body: blank, commandKey: key("b") }, TEST_LIMITS), { ok: false, code: "INVALID_REQUEST" }, JSON.stringify(blank));
        await assert.rejects(db.query("SELECT vynvori_support.support_case_add_evidence_customer($1,$2,'customer_message',$3,NULL,NULL,'k',40,2)", [customer, c.caseId, blank]), (error: unknown) => (error as { code?: string }).code === "22023");
      }
      assert.deepEqual(await addCustomerEvidence(db, { kind: "customer_message", ownerProfileId: customer, caseId: c.caseId, body: "bad\u0000byte", commandKey: key("b") }, TEST_LIMITS), { ok: false, code: "INVALID_REQUEST" }, "NUL never reaches the database");
      // 6. a malformed cursor is INVALID_REQUEST in the library and 22023 in SQL, never an outage
      assert.deepEqual(await listCustomerCases(db, customer, { limit: 5, after: { createdAt: "2026-13-45T99:99:99.000000Z", caseId: randomUUID() } }), { ok: false, code: "INVALID_REQUEST" });
      await assert.rejects(db.query("SELECT vynvori_support.support_case_customer_list($1,'2026-13-45T99:99:99.000000Z',$2,5)", [customer, randomUUID()]), (error: unknown) => (error as { code?: string }).code === "22023");
      await assert.rejects(db.query("SELECT vynvori_support.support_case_staff_list($1,$2,NULL,NULL,'2026-13-45T99:99:99.000000Z',$3,5,NULL)", [staff.reader, STORE, randomUUID()]), (error: unknown) => (error as { code?: string }).code === "22023");
      // 7. the customer projection carries no updatedAt
      const view = await getCustomerCase(db, customer, c.caseId); assert.ok(view.ok && !("updatedAt" in view.case) && !JSON.stringify(view).includes("updatedAt"));
      // a customer intake key may not use the database's own prefix
      assert.deepEqual(await openCustomerCase(db, { ownerProfileId: customer, storefrontId: STORE, subjectRef: "op-review-5", intakeKey: "sys:" + "a".repeat(64) }), { ok: false, code: "INVALID_REQUEST" });
      assert.deepEqual(await invariants(), []);
    });

    await t.test("privileges: the runtime role executes exactly the ten commands, reads no table, and cannot call a helper, a guard or the staff operator functions", async () => {
      const privilege = (sig: string) => db.query(`SELECT has_function_privilege(current_user, 'vynvori_support.${sig}', 'EXECUTE') AS a`).then(result => result.rows[0].a as boolean);
      for (const command of CASE_COMMANDS) assert.equal(await privilege(command), true, command);
      for (const sig of ["support_case_staff_gate(uuid,text,text,text,uuid,text,text)", "support_case_apply_event(uuid,text,text,text,text,text,text,text,uuid,boolean,uuid)", "support_case_write_guard()", "support_case_invariant_violations()",
        "staff_grant_issue(uuid,uuid,text,text[],text[],text,boolean,timestamptz,timestamptz,text)", "staff_grant_revoke(uuid,text,text)"]) assert.equal(await privilege(sig), false, sig);
      for (const table of CASE_TABLES) await assert.rejects(db.query(`SELECT 1 FROM vynvori_support.${table} LIMIT 1`), (error: unknown) => (error as { code?: string }).code === "42501", table);
      await assert.rejects(db.query("SELECT * FROM vynvori_support.staff_audit LIMIT 1"), (error: unknown) => (error as { code?: string }).code === "42501");
      await assert.rejects(db.query("SELECT vynvori_support.support_case_apply_event($1,'x','open','staff','x','x','x','x',NULL,false,NULL)", [randomUUID()]), (error: unknown) => (error as { code?: string }).code === "42501");
      const owners = (await admin.query(`SELECT DISTINCT pg_get_userbyid(p.proowner) AS o FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='vynvori_support' AND p.prosecdef`)).rows.map(row => row.o);
      assert.deepEqual(owners, [roles.definer], "all definer functions belong to the one NOLOGIN owner after the rollout re-own");
      assert.equal((await admin.query("SELECT rolcanlogin FROM pg_roles WHERE rolname=$1", [roles.definer])).rows[0].rolcanlogin, false);
    });

    await t.test("the invariant checker reports a broken case (state drift, a missing audit, a skipped event) and is empty after every test above", async () => {
      assert.deepEqual(await invariants(), []);
      const c = await open(customer, "op-invariant-1");
      await admin.query("ALTER TABLE vynvori_support.support_cases DISABLE TRIGGER USER");
      await admin.query("UPDATE vynvori_support.support_cases SET state = 'under_review', revision = 5 WHERE case_id = $1", [c.caseId]);
      const broken = (await invariants()).filter(row => row.v_case_id === c.caseId).map(row => row.v_invariant).sort();
      assert.deepEqual(broken, ["revision_equals_event_count", "state_matches_last_event"]);
      await admin.query("UPDATE vynvori_support.support_cases SET state = 'open', revision = 1 WHERE case_id = $1", [c.caseId]);
      await admin.query("ALTER TABLE vynvori_support.support_cases ENABLE ALWAYS TRIGGER support_cases_write_guard, ENABLE ALWAYS TRIGGER support_cases_zz_update_guard, ENABLE ALWAYS TRIGGER support_cases_no_delete, ENABLE ALWAYS TRIGGER support_cases_no_truncate");
      assert.deepEqual(await invariants(), []);
    });

    const final = await counts();
    assert.ok(final.support_cases > 20 && final.case_events > final.support_cases && final.staff_audit > 40, "the run produced real rows: " + JSON.stringify(final));
  } finally {
    await rt?.end().catch(() => undefined); await rtw?.end().catch(() => undefined);
    await dropCaseRoles(admin, roles).catch(() => undefined);
    await admin.end().catch(() => undefined); await dropSupport("cases").catch(() => undefined);
  }
});
