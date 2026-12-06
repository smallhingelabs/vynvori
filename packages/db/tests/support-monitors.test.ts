import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { Client, Pool } from "pg";
import type { OrphanFinderPort } from "../src/support-reconciliation";
import {
  DOC13_COVERAGE, MONITOR_NAMES, MONITOR_REACH, REMEDY_STATES_KNOWN, findInvariantViolations, findOrphanedReservationsViaPort, findOverdueAgainstApprovedPolicy, findPromoDecisionsNotApplied,
  findRemedyNotExecuted, findStaleNoticesAgainstPolicy, findStalledOpenCases, findUnknownHoldClosedWithoutDecision, runSupportMonitors,
  type ExternalFindingPort, type MonitorPorts, type MonitorQuery,
} from "../src/support-monitors";
import { openSystemCase } from "../src/support-cases";
import { OTHER_STORE, STORE, dropCaseRoles, insertProfile, newCaseRoles, poolAsRole, prepareCaseRuntime, q } from "./support-cases-fixture";
import { dropSupport, freshSupport, supportTarget } from "./support-fixture";

/**
 * M8a SA12 monitoring finders and runbooks (ADR-0027 D13; doc 13). The pure tests always run: they pin the report-only shape of the module (read-only
 * transaction, no write keyword, no timer, no ledger import, no system clock), redaction, the not_configured honesty rule, and the five runbooks. The Postgres
 * test seeds one synthetic fault per finder and runs the finders as a NON-superuser monitor role holding SELECT only; it skips without a database and is then
 * reported NOT_RUN, never as a pass. Every value is SYNTHETIC: the age cut-offs, limits and policy numbers below are test inputs, not product values.
 */

const here = (relativePath: string) => fileURLToPath(new URL(relativePath, import.meta.url));
const read = (relativePath: string) => readFileSync(here(relativePath), "utf8");
const SOURCE = () => read("../src/support-monitors.ts");
const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
const RUNBOOKS = ["unknown-ai-billing", "payment-missing-credit", "medusa-neon-reconciliation", "support-case-handling", "quarantine-release"] as const;
const runbook = (name: string) => readFileSync(here(`../../../docs/runbooks/${name}.md`), "utf8");

const T0 = new Date("2026-12-01T00:00:00.000Z"), T1 = new Date("2026-12-02T00:00:00.000Z"), T2 = new Date("2026-12-03T00:00:00.000Z");
const QUERY: MonitorQuery = { asOf: T2, windowStart: T0, olderThan: T1, limit: 5 };

// ---- a fake pool that records every statement -----------------------------------------------------------------------------------------

type Handler = (sql: string, values: unknown[]) => unknown[] | Error;
function fakePool(handler: Handler, options: { rollbackFails?: boolean } = {}) {
  const calls: string[] = [], released: unknown[] = [];
  let connects = 0;
  const run = async (sql: string, values: unknown[] = []) => {
    calls.push(sql.trim().replace(/\s+/g, " ").slice(0, 60));
    if (/^(BEGIN READ ONLY|ROLLBACK)$/.test(sql.trim())) {
      if (sql.trim() === "ROLLBACK" && options.rollbackFails) throw new Error("rollback failed");
      return { rows: [] };
    }
    const result = handler(sql, values);
    if (result instanceof Error) throw result;
    return { rows: result };
  };
  const pool = {
    connect: async () => { connects++; return { query: run, release: (arg?: unknown) => { released.push(arg); } }; },
    query: run,
  } as unknown as Pool;
  return { pool, calls, released, connects: () => connects };
}
const rowsFor = (patterns: Record<string, unknown[]>): Handler => sql => {
  for (const [pattern, rows] of Object.entries(patterns)) if (sql.includes(pattern)) return rows;
  return [];
};
const POLICY_NONE = { r: { inForce: false } };
const policyRow = (staleNoticeSeconds: number | null, firstResponseSeconds: number | null = 60) => ({ r: { inForce: true, approvedAt: "2026-11-30T00:00:00.000000Z", approvalSeq: 1, policy: {
  policyVersion: "synthetic-v1", maxHoldSeconds: null, firstResponseSeconds, remedyDecisionSeconds: null, remedyExecutionSeconds: null, stepUpMaxAgeSeconds: null,
  twoPersonThresholdUnits: null, notificationRetryCount: null, staleNoticeSeconds, caseMessageMaxChars: null, caseAttachmentMax: null } } });

// ---- pure: the module's shape ---------------------------------------------------------------------------------------------------------

test("pure: the module is report-only by construction (no write keyword, no commit, no timer, no system clock, no environment, no ledger)", () => {
  const code = stripComments(SOURCE());
  assert.doesNotMatch(code, /\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|GRANT|REVOKE|CREATE|COPY|VACUUM|LOCK|COMMIT|SAVEPOINT|CALL)\b/, "no SQL write or transaction-ending keyword");
  assert.doesNotMatch(code, /\bupdate\b|\binsert\b|\bdelete\b/i, "no write verb even in lower case");
  assert.doesNotMatch(code, /setTimeout|setInterval|setImmediate|queueMicrotask|cron|schedule\(/i, "nothing schedules or retries");
  assert.doesNotMatch(code, /Date\.now\(|new Date\(\)|performance\.now/, "no system clock: every instant is an argument");
  assert.doesNotMatch(code, /process\.env|fetch\(|https?:\/\/|console\./, "no environment read, no network, no logging");
  assert.doesNotMatch(code, /from "\.\/ledger|@vynvori\/db\/ledger|vynvori_ledger|vendor_cost|reconciliation_hold/i, "no ledger import and no ledger table or vendor cost named (D13 isolation)");
  assert.ok(!/export\s+const\s+\w+\s*(?::[^=]+)?=\s*-?\d/.test(code), "no numeric constant is exported");
  assert.equal([...code.matchAll(/\.connect\(\)/g)].length, 1, "one connection helper");
  assert.ok(code.includes('"BEGIN READ ONLY"') && code.includes('"ROLLBACK"'), "every direct read runs inside BEGIN READ ONLY ... ROLLBACK");
  assert.equal([...code.matchAll(/\b(?:db|pool)\.query\(/g)].length, 0, "no direct pool.query: only the SA4 and SA5 finders (STABLE functions) run outside the read-only helper");
});

test("pure: no non-test module under apps/ imports the monitors, and the package exports them", () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const walk = (dir: string): string[] => readdirSync(dir).flatMap(name => {
    if (["node_modules", ".next", "dist", ".git", "tests"].includes(name)) return [];
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : /\.(ts|tsx|mts|mjs|js)$/.test(name) ? [full] : [];
  });
  const offenders = walk(join(root, "apps")).filter(file => /support-monitors/.test(readFileSync(file, "utf8"))).map(file => relative(root, file));
  assert.deepEqual(offenders, [], "ADR-0027 D14");
  const exportsMap = (JSON.parse(read("../package.json")) as { exports: Record<string, string> }).exports;
  assert.equal(exportsMap["./support-monitors"], "./src/support-monitors.ts");
});

test("pure: the monitor list is complete and every doc 13 item is covered by a named monitor", () => {
  assert.equal(new Set(MONITOR_NAMES).size, MONITOR_NAMES.length);
  const doc13 = readFileSync(here("../../../docs/technical/13-observability-and-deploy.md"), "utf8");
  for (const phrase of ["provider submissions with missing job IDs", "unpersisted delivered artifacts", "orphaned reservations", "repeated quote authorization", "partial 0/3", "lost qualification after purchase",
    "stale case notifications", "escalation overdue", "double grant", "failed remedy"]) assert.ok(doc13.includes(phrase), "doc 13 still lists: " + phrase);
  assert.equal(Object.keys(DOC13_COVERAGE).length, 10, "ten doc 13 items");
  for (const entry of Object.values(DOC13_COVERAGE)) for (const monitor of entry.monitors) assert.ok((MONITOR_NAMES as readonly string[]).includes(monitor), monitor);
  const covered = new Set<string>(Object.values(DOC13_COVERAGE).flatMap(entry => entry.monitors));
  const extras = ["invariant_violations", "unknown_hold_closed_without_decision", "promo_decision_not_applied"];
  for (const extra of extras) assert.ok((MONITOR_NAMES as readonly string[]).includes(extra) && !covered.has(extra), extra + " is a support-specific extra");
  for (const name of MONITOR_NAMES.filter(name => !extras.includes(name))) assert.ok(covered.has(name), name + " answers a doc 13 item");
});

test("pure: the remedy finder knows exactly the states the journal can hold, and a widened status constraint forces this module to change", () => {
  const files = (JSON.parse(read("../support-migrations/plan.json")) as { migrations: { file: string }[] }).migrations.map(migration => migration.file);
  const definers = files.filter(file => /remedy_execution_states_status/.test(read("../support-migrations/" + file)) || /ALTER TABLE vynvori_support\.remedy_execution_states/i.test(read("../support-migrations/" + file)));
  assert.deepEqual(definers, ["0007_remedies.sql"], "only 0007 defines or alters the execution status: a later journal that widens it must extend findRemedyNotExecuted in the same change");
  const check = /status text NOT NULL CONSTRAINT remedy_execution_states_status CHECK \(status = '([a-z_]+)'\)/.exec(read("../support-migrations/0007_remedies.sql"));
  assert.ok(check, "found the status CHECK");
  assert.deepEqual([check![1]], [...REMEDY_STATES_KNOWN]);
});

// ---- pure: read-only transaction and input validation ------------------------------------------------------------------------------------

test("pure: every direct read runs BEGIN READ ONLY, one SELECT, ROLLBACK; never COMMIT; the connection is always released", async () => {
  const fake = fakePool(rowsFor({}));
  const results = await Promise.all([findInvariantViolations(fake.pool, QUERY), findUnknownHoldClosedWithoutDecision(fake.pool, QUERY), findStalledOpenCases(fake.pool, QUERY), findRemedyNotExecuted(fake.pool, QUERY)]);
  for (const result of results) assert.deepEqual(result, { ok: true, truncated: false, findings: [] });
  assert.equal(fake.connects(), 4);
  assert.equal(fake.released.length, 4, "every connection released");
  assert.equal(fake.calls.filter(call => call === "BEGIN READ ONLY").length, 4);
  assert.equal(fake.calls.filter(call => call === "ROLLBACK").length, 4);
  assert.ok(fake.calls.every(call => /^(BEGIN READ ONLY|ROLLBACK|SELECT)/.test(call)), JSON.stringify(fake.calls));
  assert.ok(!fake.calls.some(call => /COMMIT/.test(call)));
});

test("pure: a failing read rolls back, releases, and answers UNAVAILABLE without the driver text; a failed ROLLBACK discards the connection", async () => {
  const fake = fakePool(() => Object.assign(new Error("connection string postgres://user:secret@host/db"), { code: "57P01" }));
  const result = await findStalledOpenCases(fake.pool, QUERY);
  assert.deepEqual(result, { ok: false, code: "UNAVAILABLE" });
  assert.ok(!JSON.stringify(result).includes("secret"));
  assert.deepEqual(fake.calls.filter(call => /BEGIN|ROLLBACK/.test(call)), ["BEGIN READ ONLY", "ROLLBACK"]);
  assert.equal(fake.released.length, 1);
  const broken = fakePool(rowsFor({}), { rollbackFails: true });
  await findRemedyNotExecuted(broken.pool, QUERY);
  assert.deepEqual(broken.released, [true], "a connection whose rollback failed is destroyed, not returned to the pool");
  const malformed = fakePool(() => Object.assign(new Error("bad"), { code: "22023" }));
  assert.deepEqual(await findInvariantViolations(malformed.pool, QUERY), { ok: false, code: "INVALID_REQUEST" });
});

test("pure: a malformed row from the database is UNAVAILABLE, never passed through", async () => {
  const fake = fakePool(rowsFor({ support_cases: [{ case_id: "not-a-uuid", storefront_id: STORE, kind: "provider_unknown", state: "open", since: "x" }] }));
  assert.deepEqual(await findStalledOpenCases(fake.pool, QUERY), { ok: false, code: "UNAVAILABLE" });
});

test("pure: clock, window, cut-off and limit are required and validated before any connection is opened", async () => {
  const fake = fakePool(rowsFor({}));
  const bad: unknown[] = [
    {}, { ...QUERY, limit: undefined }, { ...QUERY, asOf: undefined }, { ...QUERY, windowStart: undefined }, { ...QUERY, olderThan: undefined },
    { ...QUERY, limit: 0 }, { ...QUERY, limit: 1.5 }, { ...QUERY, limit: 2_147_483_647 }, { ...QUERY, asOf: new Date("nope") }, { ...QUERY, asOf: "2026-12-03T00:00:00Z" },
    { ...QUERY, windowStart: T2, olderThan: T1 }, { ...QUERY, olderThan: T2, asOf: T1 }, { ...QUERY, storefrontId: "Bad Store" }, { ...QUERY, extra: true },
  ];
  for (const input of bad) {
    for (const finder of [findInvariantViolations, findUnknownHoldClosedWithoutDecision, findStalledOpenCases, findRemedyNotExecuted]) assert.deepEqual(await finder(fake.pool, input as never), { ok: false, code: "INVALID_REQUEST" }, JSON.stringify(input));
    assert.deepEqual(await findOverdueAgainstApprovedPolicy(fake.pool, input as never), { ok: false, code: "INVALID_REQUEST" });
    assert.deepEqual(await findStaleNoticesAgainstPolicy(fake.pool, input as never), { ok: false, code: "INVALID_REQUEST" });
    assert.deepEqual(await findOrphanedReservationsViaPort({ findOrphans: async () => ({ orphans: [], truncated: false }) }, input as never), { ok: false, code: "INVALID_REQUEST" });
    assert.deepEqual(await runSupportMonitors(fake.pool, {}, input as never), { ok: false, code: "INVALID_REQUEST" });
  }
  assert.equal((await findStalledOpenCases(fake.pool, { ...QUERY, kinds: ["not_a_kind" as never] })).ok, false);
  assert.equal((await findStalledOpenCases(fake.pool, { ...QUERY, kinds: [] })).ok, false);
  assert.equal(fake.connects(), 0, "nothing was sent for a rejected request");
  assert.equal(fake.calls.length, 0);
});

test("pure: the page is cut at the limit and says so", async () => {
  const rows = Array.from({ length: 6 }, (_, index) => ({ case_id: randomUUID(), storefront_id: STORE, kind: "bundle_partial", state: "open", since: `2026-12-01T00:00:0${index}.000000Z` }));
  const fake = fakePool(rowsFor({ support_cases: rows }));
  const result = await findStalledOpenCases(fake.pool, { ...QUERY, limit: 5 });
  assert.ok(result.ok && result.truncated && result.findings.length === 5);
  const exact = await findStalledOpenCases(fakePool(rowsFor({ support_cases: rows.slice(0, 5) })).pool, { ...QUERY, limit: 5 });
  assert.ok(exact.ok && !exact.truncated && exact.findings.length === 5);
});

// ---- pure: redaction and the not_configured rule --------------------------------------------------------------------------------------

test("pure: a port's extra fields (user id, email, amount) never reach a finding, and a value that is not a plain id or code fails the monitor", async () => {
  const leaky = {
    find: async () => ({ truncated: false, findings: [{ correlationId: "op-abc_1", detail: "missing_job_id", observedAt: "2026-12-01T01:02:03.000Z", userId: randomUUID(), email: "customer@example.invalid", amountUsdMicros: 12345, idempotencyKey: "key-secret" }] }),
  } as unknown as ExternalFindingPort;
  const report = await runSupportMonitors(fakePool(rowsFor({})).pool, { providerSubmissionMissingJobId: leaky }, QUERY);
  assert.ok(report.ok);
  const outcome = report.report.monitors.provider_submission_missing_job_id;
  assert.ok(outcome.status === "checked" && outcome.findings.length === 1);
  assert.deepEqual(outcome.findings[0], { monitor: "provider_submission_missing_job_id", code: "provider_submission_missing_job_id", caseId: null, correlationId: "op-abc_1", storefrontId: null, detail: "missing_job_id", since: "2026-12-01T01:02:03.000Z" });
  const serialized = JSON.stringify(report);
  for (const secret of ["customer@example.invalid", "12345", "key-secret"]) assert.ok(!serialized.includes(secret), secret);
  for (const correlationId of ["customer@example.invalid", "has space", "sig=abc&token=1", "", "x".repeat(129)]) {
    const port: ExternalFindingPort = { find: async () => ({ truncated: false, findings: [{ correlationId, detail: "ok_code" }] }) };
    const result = await runSupportMonitors(fakePool(rowsFor({})).pool, { doubleGrant: port }, QUERY);
    assert.ok(result.ok && result.report.monitors.double_grant.status === "unavailable", JSON.stringify(correlationId));
  }
  for (const detail of ["Has Capital", "has space", "", "1starts_with_digit"]) {
    const port: ExternalFindingPort = { find: async () => ({ truncated: false, findings: [{ correlationId: "op-1", detail }] }) };
    const result = await runSupportMonitors(fakePool(rowsFor({})).pool, { doubleGrant: port }, QUERY);
    assert.ok(result.ok && result.report.monitors.double_grant.status === "unavailable", detail);
  }
});

test("pure: the orphan port is reduced to operation id and class; user and reservation ids are dropped; a throwing or malformed port is unavailable", async () => {
  const userId = randomUUID(), reservationId = randomUUID();
  const port: OrphanFinderPort = { findOrphans: async () => ({ truncated: true, orphans: [{ reservationId, userId, operationId: "op-77", orphanClass: "hold_present" }] }) };
  const result = await findOrphanedReservationsViaPort(port, QUERY);
  assert.deepEqual(result, { ok: true, truncated: true, findings: [{ monitor: "orphaned_reservations", code: "reservation_orphaned", caseId: null, correlationId: "op-77", storefrontId: null, detail: "hold_present", since: null }] });
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes(userId) && !serialized.includes(reservationId));
  assert.deepEqual(await findOrphanedReservationsViaPort({ findOrphans: async () => { throw new Error("db down postgres://u:p@h/d"); } }, QUERY), { ok: false, code: "UNAVAILABLE" });
  assert.deepEqual(await findOrphanedReservationsViaPort({ findOrphans: async () => ({ orphans: [{ operationId: "a b", orphanClass: "x" }], truncated: false }) } as never, QUERY), { ok: false, code: "UNAVAILABLE" });
  let seen: Date | undefined;
  await findOrphanedReservationsViaPort({ findOrphans: async olderThan => { seen = olderThan; olderThan.setTime(0); return { orphans: [], truncated: false }; } }, QUERY);
  assert.equal(seen!.getTime(), 0);
  assert.equal(QUERY.olderThan.getTime(), T1.getTime(), "the caller's instant was not mutated by the port");
});

test("pure: promo decisions are listed only when the promo port does not report them applied; an unknowable answer is unavailable", async () => {
  const [applied, open] = [randomUUID(), randomUUID()];
  const row = (decisionId: string) => ({ decision_id: decisionId, case_id: randomUUID(), storefront_id: STORE, operation_id: "op-" + decisionId.slice(0, 6), since: "2026-12-01T10:00:00.000000Z" });
  const fake = fakePool(rowsFor({ reconciliation_decisions: [row(applied), row(open)] }));
  const result = await findPromoDecisionsNotApplied(fake.pool, { appliedAmong: async () => [applied] }, QUERY);
  assert.ok(result.ok && !result.truncated && result.findings.length === 1 && result.findings[0]!.correlationId === "op-" + open.slice(0, 6) && result.findings[0]!.monitor === "promo_decision_not_applied");
  assert.deepEqual(await findPromoDecisionsNotApplied(fake.pool, { appliedAmong: async () => [randomUUID()] }, QUERY), { ok: false, code: "UNAVAILABLE" }, "an id nobody asked about");
  assert.deepEqual(await findPromoDecisionsNotApplied(fake.pool, { appliedAmong: async () => { throw new Error("x"); } }, QUERY), { ok: false, code: "UNAVAILABLE" });
  assert.deepEqual(await findPromoDecisionsNotApplied(fake.pool, {} as never, QUERY), { ok: false, code: "INVALID_REQUEST" });
  const empty = fakePool(rowsFor({}));
  let called = false;
  assert.deepEqual(await findPromoDecisionsNotApplied(empty.pool, { appliedAmong: async () => { called = true; return []; } }, QUERY), { ok: true, truncated: false, findings: [] });
  assert.equal(called, false, "the port is not asked about nothing");
});

test("pure: a monitor that could not look is never reported as clean, and one failure never hides another", async () => {
  const none = fakePool(rowsFor({ support_policy_in_force: [POLICY_NONE] }));
  const bare = await runSupportMonitors(none.pool, {}, QUERY);
  assert.ok(bare.ok);
  assert.equal(bare.report.complete, false, "empty ports and no policy: incomplete");
  for (const name of ["promo_decision_not_applied", "overdue_cases", "stale_notices", "orphaned_reservations", "provider_submission_missing_job_id", "unpersisted_delivered_artifact", "repeated_quote_authorization", "double_grant"] as const)
    assert.deepEqual(bare.report.monitors[name], { status: "not_configured" }, name);
  for (const name of ["invariant_violations", "unknown_hold_closed_without_decision", "stalled_open_cases", "remedy_not_executed"] as const) assert.equal(bare.report.monitors[name].status, "checked", name);
  assert.equal(bare.report.findingCount, 0);
  assert.deepEqual(Object.keys(bare.report.monitors), [...MONITOR_NAMES]);
  // A connection failure turns the database monitors unavailable; the port monitors still answer.
  const down = { connect: async () => { throw new Error("down"); }, query: async () => { throw new Error("down"); } } as unknown as Pool;
  const port: ExternalFindingPort = { find: async () => ({ truncated: false, findings: [{ correlationId: "op-9", detail: "dup" }] }) };
  const partial = await runSupportMonitors(down, { doubleGrant: port }, QUERY);
  assert.ok(partial.ok && !partial.report.complete);
  assert.equal(partial.report.monitors.invariant_violations.status, "unavailable");
  assert.equal(partial.report.monitors.overdue_cases.status, "unavailable");
  assert.equal(partial.report.monitors.double_grant.status, "checked");
  assert.equal(partial.report.findingCount, 1);
});

test("pure: the report is complete only when every monitor looked; policy values are read from the approved version and never defaulted", async () => {
  const allPorts: MonitorPorts = {
    orphanFinder: { findOrphans: async () => ({ orphans: [], truncated: false }) }, promoApplication: { appliedAmong: async () => [] },
    providerSubmissionMissingJobId: { find: async () => ({ findings: [], truncated: false }) }, unpersistedDeliveredArtifact: { find: async () => ({ findings: [], truncated: false }) },
    repeatedQuoteAuthorization: { find: async () => ({ findings: [], truncated: false }) }, doubleGrant: { find: async () => ({ findings: [], truncated: false }) },
  };
  const withStale = fakePool(rowsFor({ support_policy_in_force: [policyRow(60)], support_notice_find_stale: [{ r: { ok: true, code: "OK", items: [] } }] }));
  const full = await runSupportMonitors(withStale.pool, allPorts, QUERY);
  assert.ok(full.ok && full.report.complete && full.report.findingCount === 0);
  const unset = fakePool(rowsFor({ support_policy_in_force: [policyRow(null)] }));
  const partial = await runSupportMonitors(unset.pool, allPorts, QUERY);
  assert.ok(partial.ok && !partial.report.complete && partial.report.monitors.stale_notices.status === "not_configured" && partial.report.monitors.overdue_cases.status === "checked", "an unset founder value is unchecked, not clean");
  assert.ok(!unset.calls.some(call => /support_notice_find_stale/.test(call)), "no stale query runs without a cut-off");
});

test("pure: a policy with no clock number set leaves the overdue monitor unchecked, so a stale-notice-only version never reads as an all-clear", async () => {
  const fake = fakePool(rowsFor({ support_policy_in_force: [policyRow(60, null)] }));
  assert.deepEqual(await findOverdueAgainstApprovedPolicy(fake.pool, QUERY), { ok: true, notConfigured: true });
  assert.ok(!fake.calls.some(call => /support_case_deadlines/.test(call)), "no deadline query runs without a clock number");
  const bare = await runSupportMonitors(fake.pool, {}, QUERY);
  assert.ok(bare.ok && bare.report.monitors.overdue_cases.status === "not_configured" && !bare.report.complete);
});

test("pure: the report echoes the window and each monitor's reach; truncation is visible at report level; stale notices honour the storefront", async () => {
  const stale = (storefrontId: string) => ({ noticeId: randomUUID(), caseId: randomUUID(), templateKey: "case_created", storefrontId, latestState: "queued", ageSeconds: 100 });
  const fake = fakePool(rowsFor({ support_policy_in_force: [policyRow(60)], support_notice_find_stale: [{ r: { ok: true, code: "OK", items: [stale(STORE), stale(OTHER_STORE)] } }] }));
  const result = await runSupportMonitors(fake.pool, {}, { ...QUERY, storefrontId: STORE, limit: 2 });
  assert.ok(result.ok);
  assert.deepEqual(result.report.window, { windowStart: T0.toISOString(), olderThan: T1.toISOString(), storefrontId: STORE });
  const outcome = result.report.monitors.stale_notices;
  assert.ok(outcome.status === "checked" && outcome.findings.length === 1 && outcome.findings[0]!.storefrontId === STORE && outcome.storefrontScoped && !outcome.windowed);
  assert.ok(outcome.status === "checked" && outcome.truncated, "two items returned for a limit of two: the page may be cut");
  assert.equal(result.report.anyTruncated, true);
  const invariants = result.report.monitors.invariant_violations;
  assert.ok(invariants.status === "checked" && !invariants.storefrontScoped && !invariants.windowed, "the invariant checker always covers every storefront");
  assert.deepEqual(Object.keys(MONITOR_REACH), [...MONITOR_NAMES]);
});

test("pure: a caller timeout is set for the transaction only; a failed BEGIN destroys the connection; null inputs return a code instead of throwing", async () => {
  const fake = fakePool(rowsFor({}));
  await findRemedyNotExecuted(fake.pool, { ...QUERY, timeoutMs: 1500 });
  assert.deepEqual(fake.calls.map(call => call.split(" ").slice(0, 2).join(" ")), ["BEGIN READ", "SELECT set_config('statement_timeout',", "SELECT r.case_id,", "ROLLBACK"].map(x => x.split(" ").slice(0, 2).join(" ")));
  const none = fakePool(rowsFor({}));
  await findRemedyNotExecuted(none.pool, QUERY);
  assert.ok(!none.calls.some(call => /set_config/.test(call)), "no timeout unless the caller gives one");
  assert.deepEqual(await findRemedyNotExecuted(none.pool, { ...QUERY, timeoutMs: 0 }), { ok: false, code: "INVALID_REQUEST" });
  const beginFails = { connect: async () => ({ query: async () => { throw new Error("begin failed"); }, release: (arg?: unknown) => { destroyed.push(arg); } }) } as unknown as Pool;
  const destroyed: unknown[] = [];
  assert.deepEqual(await findInvariantViolations(beginFails, QUERY), { ok: false, code: "UNAVAILABLE" });
  assert.deepEqual(destroyed, [true]);
  assert.deepEqual(await findStalledOpenCases(none.pool, null as never), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await findOrphanedReservationsViaPort(null as never, QUERY), { ok: false, code: "INVALID_REQUEST" });
  const nullPort = await runSupportMonitors(none.pool, { doubleGrant: null as never }, QUERY);
  assert.ok(nullPort.ok && nullPort.report.monitors.double_grant.status === "unavailable");
});

test("pure: a URL or a storage path can never pass as a correlation id", async () => {
  for (const correlationId of ["https://host/path", "r2://bucket/key", "bucket/key"]) {
    const port: ExternalFindingPort = { find: async () => ({ truncated: false, findings: [{ correlationId, detail: "x_code" }] }) };
    const result = await runSupportMonitors(fakePool(rowsFor({})).pool, { doubleGrant: port }, QUERY);
    assert.ok(result.ok && result.report.monitors.double_grant.status === "unavailable", correlationId);
  }
});

// ---- pure: the runbooks ------------------------------------------------------------------------------------------------------------------

test("pure: five runbooks exist, each names the escalation owner as an unset placeholder, and none invents a deadline or a value", () => {
  assert.deepEqual(readdirSync(here("../../../docs/runbooks")).sort(), RUNBOOKS.map(name => name + ".md").sort());
  for (const name of RUNBOOKS) {
    const text = runbook(name);
    assert.match(text, /^# Runbook: /, name);
    assert.ok(text.includes("Escalation owner: [escalation owner: UNSET"), name + ": the owner is a placeholder");
    for (const heading of ["## When to use it", "## Safe diagnostic queries", "## What this runbook cannot do yet"]) assert.ok(text.includes(heading), name + ": " + heading);
    assert.match(text, /Status: draft for founder review\./, name);
    const prose = text.replace(/```[\s\S]*?```/g, "");
    assert.doesNotMatch(prose, /\b\d+\s*(seconds?|minutes?|hours?|days?|weeks?)\b/i, name + ": no invented time limit");
    assert.doesNotMatch(prose, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}|https?:\/\/|postgres(ql)?:\/\/|sk_(live|test)|whsec_|BEGIN (RSA )?PRIVATE/i, name + ": no address, URL, DSN or key");
  }
  const handling = runbook("support-case-handling");
  for (const permission of ["case:read", "case:assign", "case:decide", "case:escalate", "reconciliation:resolve", "remedy:authorize"]) assert.ok(handling.includes(permission), permission);
  assert.match(runbook("unknown-ai-billing"), /Drill 1[\s\S]*Drill 2/, "both recovery drills are written");
  assert.match(runbook("unknown-ai-billing"), /Never retry a billable provider call/);
  assert.match(runbook("quarantine-release"), /no path to `clean`/);
});

test("pure: every SQL block in the runbooks is a single read-only statement over redaction-safe columns", () => {
  const forbiddenColumns = /\b(evidence_ref|command_key|command_hash|idempotency_key|idempotency_scope|actor_ref|grant_id|audit_id|owner_profile_id|recipient_profile_id|assignee_profile_id|credit_units|refund_minor_units|refund_currency|order_line_id|held_units|settled_units|released_units|consent_id|notice_plan_id|terms_ref|vendor|email|source_ref|subject_id)\b/i;
  let blocks = 0;
  for (const name of RUNBOOKS) {
    for (const match of runbook(name).matchAll(/```sql\n([\s\S]*?)```/g)) {
      blocks++;
      const statement = match[1]!.trim();
      assert.ok(statement.endsWith(";") && statement.indexOf(";") === statement.length - 1, name + ": one statement per block");
      assert.match(statement, /^(SELECT|WITH)\b/, name);
      assert.doesNotMatch(statement, /\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|GRANT|REVOKE|CREATE|COPY|CALL|EXECUTE|SET|COMMIT)\b/, name + ": " + statement);
      assert.doesNotMatch(statement, forbiddenColumns, name + ": " + statement);
      assert.match(statement, /vynvori_support\./, name);
    }
  }
  assert.ok(blocks >= 10, "the runbooks carry their diagnostic queries: " + blocks);
});

// ---- Postgres: one synthetic fault per finder, run as a NON-superuser monitor role ------------------------------------------------------

type Row = Record<string, unknown>;
const SKIP = supportTarget.skip ? "no database: NOT_RUN (the CI db-integration job runs it)" : false;
const MONITOR_TABLES = ["support_cases", "case_events", "case_assignments", "staff_audit", "reconciliation_decisions", "reconciliation_escalations", "remedy_decisions", "remedy_execution_states", "support_policy_versions", "policy_approvals", "support_outbox", "notification_attempts"] as const;
const MONITOR_FUNCTIONS = ["support_case_invariant_violations()", "support_case_deadlines(timestamptz,uuid,text,boolean,integer)", "support_policy_in_force(timestamptz)", "support_notice_find_stale(timestamptz,integer,integer)"] as const;

test("postgres: each finder reports its seeded fault, as a SELECT-only role, without changing a row", { skip: SKIP }, async t => {
  const roles = newCaseRoles(), monitorRole = "m8a_mon_" + randomBytes(6).toString("hex");
  const admin: Client = await freshSupport("monitors");
  let rt: Pool | undefined, monitor: Pool | undefined;
  const all = <T,>(sql: string, values: unknown[] = []) => admin.query(sql, values).then(result => result.rows as T[]);
  const scalar = async (sql: string, values: unknown[] = []) => Object.values((await admin.query(sql, values)).rows[0] as Row)[0];
  /** Fixture-only: the superuser edits a table with its guards off to plant a fault the commands cannot produce, then restores each trigger's exact enablement. */
  const withoutGuards = async (tables: string[], plant: () => Promise<void>) => {
    const saved = await all<{ rel: string; name: string; mode: string }>(`SELECT c.relname AS rel, t.tgname AS name, t.tgenabled AS mode FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'vynvori_support' AND c.relname = ANY ($1) AND NOT t.tgisinternal`, [tables]);
    for (const table of tables) await admin.query(`ALTER TABLE vynvori_support.${table} DISABLE TRIGGER ALL`);
    try { await plant(); } finally {
      for (const table of tables) await admin.query(`ALTER TABLE vynvori_support.${table} ENABLE TRIGGER ALL`);
      for (const trigger of saved.filter(row => row.mode === "A")) await admin.query(`ALTER TABLE vynvori_support.${trigger.rel} ENABLE ALWAYS TRIGGER ${q(trigger.name)}`);
    }
  };
  try {
    await prepareCaseRuntime(admin, roles);
    await admin.query(`GRANT SELECT, INSERT ON vynvori_support.support_policy_versions, vynvori_support.policy_approvals TO ${q(roles.definer)}`);
    await admin.query(`GRANT SELECT ON vynvori_support.staff_audit TO ${q(roles.definer)}`);
    // The monitor role the SA13 proposal will define: SELECT on the tables the finders read and EXECUTE on four report-only functions. Nothing else.
    await admin.query(`CREATE ROLE ${q(monitorRole)} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB`);
    await admin.query(`GRANT USAGE ON SCHEMA vynvori_support TO ${q(monitorRole)}`);
    await admin.query(`GRANT SELECT ON ${MONITOR_TABLES.map(table => "vynvori_support." + table).join(", ")} TO ${q(monitorRole)}`);
    await admin.query(`GRANT EXECUTE ON FUNCTION ${MONITOR_FUNCTIONS.map(fn => "vynvori_support." + fn).join(", ")} TO ${q(monitorRole)}`);
    rt = await poolAsRole("monitors", roles.runtime, 3); monitor = await poolAsRole("monitors", monitorRole, 3);
    const customer = await insertProfile(admin);
    const tag = () => randomUUID().slice(0, 8);
    const open = async (kind: "provider_unknown" | "persistence_failure" | "bundle_partial" | "route_revoked" | "quarantine_review", storefrontId = STORE) => {
      const sourceKind = { provider_unknown: "unknown_hold", persistence_failure: "persistence_failure", bundle_partial: "partial_bundle", route_revoked: "route_revoked", quarantine_review: "scan_timeout" }[kind] as "unknown_hold";
      const result = await openSystemCase(rt!, { ownerProfileId: customer, storefrontId, kind, sourceKind, sourceRef: "fact-" + tag(), subjectRef: "op-" + tag(), actor: "synthetic-observer" });
      assert.ok(result.ok, JSON.stringify(result));
      return (result as unknown as { caseId: string }).caseId;
    };
    const backdate = (caseId: string, at: Date) => withoutGuards(["support_cases"], async () => { await admin.query("UPDATE vynvori_support.support_cases SET created_at = $2, updated_at = $2 WHERE case_id = $1", [caseId, at.toISOString()]); });
    const setState = (caseId: string, state: string) => withoutGuards(["support_cases"], async () => { await admin.query("UPDATE vynvori_support.support_cases SET state = $2 WHERE case_id = $1", [caseId, state]); });
    const counts = async () => JSON.stringify(await Promise.all((["support_cases", "case_events", "support_outbox", "notification_attempts", "staff_audit", "reconciliation_decisions", "remedy_decisions", "remedy_execution_states", "support_policy_versions", "policy_approvals"] as const).map(
      async table => [table, await scalar(`SELECT count(*)::int FROM vynvori_support.${table}`), await scalar(`SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) FROM vynvori_support.${table} t`)])));
    const wide = (overrides: Partial<MonitorQuery> = {}): MonitorQuery => ({ asOf: new Date(Date.now() + 3_600_000), windowStart: new Date("2020-01-01T00:00:00Z"), olderThan: new Date(Date.now() + 1000), limit: 1000, ...overrides });
    const insertDecision = (decisionId: string, caseId: string, kind: "reservation" | "promo_claim", operationId: string) => withoutGuards(["reconciliation_decisions"], async () => {
      await admin.query(`INSERT INTO vynvori_support.reconciliation_decisions(decision_id, case_id, proposal_id, event_id, user_id, storefront_id, subject_kind, subject_id, outcome, evidence_kind, evidence_ref,
        operation_id, proposer_grant_id, approver_grant_id, audit_id, ledger_command_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'reconciled_uncharged_failure','verified_zero_charge_failure','SECRET-evidence-ref',$9,$10,$11,$12,$13)`,
      [decisionId, caseId, randomUUID(), randomUUID(), customer, STORE, kind, randomUUID(), operationId, randomUUID(), randomUUID(), randomUUID(), randomUUID()]);
    });

    await t.test("the finders see nothing on clean command-made cases, and the role is SELECT-only", async () => {
      await open("provider_unknown"); await open("persistence_failure"); await open("bundle_partial");
      assert.deepEqual(await findInvariantViolations(monitor!, wide()), { ok: true, truncated: false, findings: [] }, "cases made by the commands satisfy every invariant");
      assert.deepEqual(await findUnknownHoldClosedWithoutDecision(monitor!, wide()), { ok: true, truncated: false, findings: [] });
      assert.deepEqual(await findRemedyNotExecuted(monitor!, wide()), { ok: true, truncated: false, findings: [] });
      await assert.rejects(monitor!.query("UPDATE vynvori_support.support_cases SET state = 'open'"), (error: unknown) => (error as { code?: string }).code === "42501");
      assert.equal(await scalar("SELECT has_table_privilege($1, 'vynvori_support.support_cases', 'INSERT') OR has_table_privilege($1, 'vynvori_support.support_cases', 'UPDATE') OR has_table_privilege($1, 'vynvori_support.support_cases', 'DELETE') OR has_table_privilege($1, 'vynvori_support.support_cases', 'TRUNCATE')", [monitorRole]), false);
    });

    await t.test("an invariant violation is reported with its invariant name and nothing else", async () => {
      const victim = await open("quarantine_review");
      await setState(victim, "triaged");
      const result = await findInvariantViolations(monitor!, wide());
      assert.ok(result.ok);
      const mine = result.findings.filter(item => item.caseId === victim);
      assert.deepEqual(mine.map(item => [item.monitor, item.code, item.detail, item.storefrontId, item.correlationId]), [["invariant_violations", "case_invariant_violated", "state_matches_last_event", null, null]]);
      const small = await findInvariantViolations(monitor!, wide({ limit: 1 }));
      assert.ok(small.ok && small.findings.length === 1);
      await setState(victim, "open");
      const healed = await findInvariantViolations(monitor!, wide());
      assert.ok(healed.ok && !healed.findings.some(item => item.caseId === victim));
    });

    await t.test("a provider_unknown case closed without a reconciliation decision is found; one with a decision, an open one and another kind are not", async () => {
      const stranded = await open("provider_unknown"), decided = await open("provider_unknown"), stillOpen = await open("provider_unknown"), other = await open("route_revoked");
      await setState(stranded, "resolved_upheld"); await setState(decided, "resolved_upheld"); await setState(other, "resolved_upheld");
      await insertDecision(randomUUID(), decided, "reservation", "op-decided");
      const result = await findUnknownHoldClosedWithoutDecision(monitor!, wide());
      assert.ok(result.ok);
      const found = result.findings.map(item => item.caseId);
      assert.ok(found.includes(stranded) && !found.includes(decided) && !found.includes(stillOpen) && !found.includes(other));
      const item = result.findings.find(candidate => candidate.caseId === stranded)!;
      assert.deepEqual([item.monitor, item.code, item.storefrontId, item.detail], ["unknown_hold_closed_without_decision", "closed_without_reconciliation_decision", STORE, "resolved_upheld"]);
      assert.match(item.since!, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
      assert.ok(!JSON.stringify(result).includes("SECRET-evidence-ref"));
      const scoped = await findUnknownHoldClosedWithoutDecision(monitor!, wide({ storefrontId: OTHER_STORE }));
      assert.ok(scoped.ok && scoped.findings.length === 0, "storefront scope");
    });

    await t.test("stalled open cases honour the window, the age cut-off, the kind filter, the storefront scope and the limit; closed cases never appear", async () => {
      const old = new Date("2026-11-01T00:00:00Z"), older = new Date("2026-10-01T00:00:00Z"), recent = new Date("2026-11-20T00:00:00Z");
      const inWindow = await open("persistence_failure"), tooOld = await open("persistence_failure"), tooNew = await open("bundle_partial"), closedOne = await open("persistence_failure"), elsewhere = await open("route_revoked", OTHER_STORE);
      await backdate(inWindow, old); await backdate(tooOld, older); await backdate(tooNew, recent); await backdate(closedOne, old); await setState(closedOne, "resolved_no_action"); await backdate(elsewhere, old);
      const query = { asOf: new Date("2026-12-05T00:00:00Z"), windowStart: new Date("2026-10-15T00:00:00Z"), olderThan: new Date("2026-11-10T00:00:00Z"), limit: 100 };
      const result = await findStalledOpenCases(monitor!, query);
      assert.ok(result.ok);
      const ids = result.findings.map(item => item.caseId);
      assert.ok(ids.includes(inWindow) && ids.includes(elsewhere), "inside the window and older than the cut-off");
      assert.ok(!ids.includes(tooOld) && !ids.includes(tooNew) && !ids.includes(closedOne), "before the window, newer than the cut-off, or closed");
      assert.equal(result.findings.find(item => item.caseId === inWindow)!.detail, "persistence_failure");
      const filtered = await findStalledOpenCases(monitor!, { ...query, kinds: ["route_revoked"] });
      assert.ok(filtered.ok && filtered.findings.every(item => item.detail === "route_revoked") && filtered.findings.some(item => item.caseId === elsewhere));
      const scoped = await findStalledOpenCases(monitor!, { ...query, storefrontId: OTHER_STORE });
      assert.ok(scoped.ok && scoped.findings.length === 1 && scoped.findings[0]!.caseId === elsewhere && scoped.findings[0]!.storefrontId === OTHER_STORE);
      const cut = await findStalledOpenCases(monitor!, { ...query, limit: 1 });
      assert.ok(cut.ok && cut.truncated && cut.findings.length === 1, "oldest first, page cut");
    });

    await t.test("an authorized remedy that never executed is found by kind only; no amount, line or refund figure is read", async () => {
      const remedyCase = await open("bundle_partial"), noStateCase = await open("persistence_failure"), decisionId = randomUUID(), noState = randomUUID();
      await withoutGuards(["support_policy_versions"], async () => {
        await admin.query("INSERT INTO vynvori_support.support_policy_versions(policy_version, created_by) VALUES ('synthetic-fk', 'founder-synthetic')");
      });
      const insertRemedy = (id: string, caseId: string, withState: boolean) => withoutGuards(["remedy_decisions", "remedy_execution_states"], async () => {
        await admin.query(`INSERT INTO vynvori_support.remedy_decisions(remedy_decision_id, case_id, storefront_id, remedy_kind, original_package_id, original_final_version_id, notice_plan_id, consent_id, credit_units,
          idempotency_scope, idempotency_key, command_hash, expected_revision, policy_version, terms_version, grant_id, audit_id) VALUES ($1,$2,$3,'credit_adjustment','pkg-1','final-1','plan-1','SECRET-consent',777,
          'scope-1',$4,$5,1,'synthetic-fk','terms-1',$6,$7)`, [id, caseId, STORE, "key-" + id, "a".repeat(64), randomUUID(), randomUUID()]);
        if (withState) await admin.query("INSERT INTO vynvori_support.remedy_execution_states(state_id, case_id, remedy_decision_id, seq, status, audit_id) VALUES ($1,$2,$3,1,'authorized',$4)", [randomUUID(), caseId, id, randomUUID()]);
      });
      await insertRemedy(decisionId, remedyCase, true);
      await insertRemedy(noState, noStateCase, false);
      const result = await findRemedyNotExecuted(monitor!, wide());
      assert.ok(result.ok);
      const mine = result.findings.filter(item => [remedyCase, noStateCase].includes(item.caseId!));
      assert.deepEqual(mine.map(item => [item.caseId, item.code, item.detail]).sort(), [[remedyCase, "remedy_authorized_not_executed", "credit_adjustment"], [noStateCase, "remedy_decision_without_state", "credit_adjustment"]].sort());
      const serialized = JSON.stringify(result);
      for (const secret of ["777", "SECRET-consent", "pkg-1", "scope-1", "key-"]) assert.ok(!serialized.includes(secret), secret);
      const early = await findRemedyNotExecuted(monitor!, { asOf: new Date("2020-06-01T00:00:00Z"), windowStart: new Date("2020-01-01T00:00:00Z"), olderThan: new Date("2020-06-01T00:00:00Z"), limit: 100 });
      assert.ok(early.ok && early.findings.length === 0, "a remedy newer than the cut-off is not yet stalled");
    });

    await t.test("promo decisions the claim never applied are found through the port; a reservation decision is never a candidate", async () => {
      const applied = randomUUID(), pending = randomUUID(), reservation = randomUUID();
      const [caseA, caseB, caseC] = [await open("provider_unknown"), await open("provider_unknown"), await open("provider_unknown")];
      await insertDecision(applied, caseA, "promo_claim", "op-" + applied.slice(0, 8));
      await insertDecision(pending, caseB, "promo_claim", "op-" + pending.slice(0, 8));
      await insertDecision(reservation, caseC, "reservation", "op-" + reservation.slice(0, 8));
      const asked: string[][] = [];
      const result = await findPromoDecisionsNotApplied(monitor!, { appliedAmong: async ids => { asked.push([...ids]); return ids.filter(id => id === applied); } }, wide());
      assert.ok(result.ok);
      const ids = result.findings.map(item => item.caseId);
      assert.ok(ids.includes(caseB) && !ids.includes(caseA) && !ids.includes(caseC));
      assert.equal(result.findings.find(item => item.caseId === caseB)!.correlationId, "op-" + pending.slice(0, 8));
      assert.ok(asked.flat().includes(applied) && asked.flat().includes(pending) && !asked.flat().includes(reservation));
      assert.ok(!JSON.stringify(result).includes("SECRET-evidence-ref"));
    });

    await t.test("with no approved policy, overdue and stale are not_configured; with an approved version they find an overdue case and an unsent notice", async () => {
      const before = await runSupportMonitors(monitor!, {}, wide());
      assert.ok(before.ok && before.report.monitors.overdue_cases.status === "not_configured" && before.report.monitors.stale_notices.status === "not_configured" && !before.report.complete);
      await admin.query("SELECT vynvori_support.support_policy_version_create($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)", ["synthetic-live", null, 60, null, null, null, null, null, 60, null, null, "founder-synthetic"]);
      await admin.query("SELECT vynvori_support.support_policy_decide($1,$2,$3,$4,$5)", [randomUUID(), "synthetic-live", "approve", "founder-synthetic", "founder_decision"]);
      await new Promise(resolve => setTimeout(resolve, 30));
      const slow = await open("provider_unknown");
      const result = await runSupportMonitors(monitor!, {}, wide({ asOf: new Date(Date.now() + 86_400_000), olderThan: new Date(Date.now() + 1000) }));
      assert.ok(result.ok);
      const overdue = result.report.monitors.overdue_cases, stale = result.report.monitors.stale_notices;
      assert.ok(overdue.status === "checked" && overdue.findings.some(item => item.caseId === slow && item.code === "deadline_overdue" && item.detail === "first_response"));
      assert.ok(stale.status === "checked" && stale.findings.some(item => item.caseId === slow && item.code === "notice_unsent_past_cutoff"), "the case-open notice is unsent past the cut-off");
      assert.ok(!JSON.stringify(result).includes(customer), "the owner never appears in a report");
    });

    await t.test("the suite changes no row, leaves no transaction open, and a report carries ids only", async () => {
      const before = await counts();
      const port: ExternalFindingPort = { find: async () => ({ truncated: false, findings: [{ correlationId: "op-ext", detail: "dup_grant" }] }) };
      const orphans: OrphanFinderPort = { findOrphans: async () => ({ orphans: [{ reservationId: randomUUID(), userId: customer, operationId: "op-orphan", orphanClass: "hold_present" }], truncated: false }) };
      const report = await runSupportMonitors(monitor!, { doubleGrant: port, orphanFinder: orphans }, wide());
      assert.ok(report.ok && report.report.findingCount > 0);
      assert.equal(await counts(), before, "no table changed");
      assert.equal(await scalar("SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'"), 0, "no transaction left open");
      const text = JSON.stringify(report);
      for (const secret of [customer, "SECRET-evidence-ref", "SECRET-consent", "synthetic-observer"]) assert.ok(!text.includes(secret), secret);
      const keys = new Set<string>();
      const walk = (value: unknown) => { if (value && typeof value === "object") for (const [key, inner] of Object.entries(value)) { keys.add(key); walk(inner); } };
      walk(report);
      for (const forbidden of ["owner", "staff", "actor", "evidenceref", "idempotency", "email", "amount", "cost", "url"]) assert.ok(![...keys].some(key => key.toLowerCase().includes(forbidden)), "no field named " + forbidden);
    });
  } finally {
    await rt?.end().catch(() => undefined); await monitor?.end().catch(() => undefined);
    await dropCaseRoles(admin, { ...roles, all: [...roles.all, monitorRole] }).catch(() => undefined);
    await admin.end().catch(() => undefined); await dropSupport("monitors").catch(() => undefined);
  }
});
