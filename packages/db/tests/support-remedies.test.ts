import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client, Pool } from "pg";
import { SUPPORT_DEFERRED_CAPABILITIES } from "@vynvori/contracts/support-internal";
import { classifyLinkedRemedy, createDryRunRemedyExecutor, FakeLinkedRemedySide, linkedRemedyKeys, RemedyDryRunError } from "../src/remedy-dry-run";
import { openCustomerCase,openSystemCase, transitionCase } from "../src/support-cases";
import { authorizeRemedy, customerRemedyStatus, dryRunRemedy, readRemedyForStaff, REMEDY_CODES, type AuthorizeRemedyInput } from "../src/support-remedies";
import { OTHER_STORE, STORE, dropCaseRoles, insertProfile, iso, issueGrant, newCaseRoles, poolAsRole, prepareCaseRuntime, q } from "./support-cases-fixture";
import { dropSupport, freshSupport, supportTarget } from "./support-fixture";

/**
 * M8a SA8 remedy authority and dry runs (ADR-0027 D7 and its "M8a SA8" section; support 0007) and the provider_unknown kind rule.
 * CI's `synthetic` is a SUPERUSER, so every claim about what the runtime may do runs as a NON-superuser role after the same rollout
 * re-own the founder-run rollout performs: support functions to one NOLOGIN definer (granted exactly SELECT/INSERT on the remedy tables
 * and SELECT on the two policy tables), EXECUTE on exactly the four SA8 commands to the runtime. Pool budget: runtime 3, wide 6, writer 1,
 * plus the admin client = 11 connections. Every value is SYNTHETIC; the step-up window is a test value, not a product value. Database
 * tests count only when CI's db-integration job runs them.
 */

const here = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const read = (relative: string) => readFileSync(here(relative), "utf8");
const strip = (sql: string) => sql.split("\n").filter(line => !line.trim().startsWith("--")).join("\n");
const sqlCode = (code: string) => (error: unknown) => (error as { code?: string }).code === code;
const MIGRATION = () => read("../support-migrations/0007_remedies.sql");
const ROLLBACK = () => read("../support-migrations/rollback/0007_remedies.down.sql");
const CONFIG = { stepUpMaxAgeSeconds: 600 } as const;
const TABLES = ["remedy_terms_versions", "remedy_terms_approvals", "remedy_decisions", "remedy_execution_states", "remedy_dry_runs"] as const;
const COMMANDS = [
  "support_remedy_authorize(uuid,uuid,text,uuid,text,text,text,integer,text,text,text,text,integer,text,bigint,text,text,text,timestamptz,integer,text)",
  "support_remedy_dry_run(uuid,uuid,text,uuid,text,timestamptz,integer,text)",
  "support_remedy_staff_get(uuid,uuid,text,text)",
  "support_remedy_customer_get(uuid,uuid)",
] as const;
const SHA = "a".repeat(64);

// ---- pure: migration and rollback -------------------------------------------------------------------------------------------------

test("pure: support 0007 is additive, grants nothing, has no execute function, pins search_path, and guards fire under replica mode", () => {
  const code = strip(MIGRATION());
  assert.ok(!/^\s*GRANT\b/im.test(code) && !/\bCREATE\s+ROLE\b/i.test(code) && !/\bOWNER\s+TO\b/i.test(code), "no grant, role or owner change");
  assert.ok(!/\bCASCADE\b/i.test(code) && !/\bDROP\b/i.test(code) && !/\bDELETE\s+FROM\b/i.test(code) && !/\bTRUNCATE\b/i.test(code.replace(/BEFORE TRUNCATE/g, "")), "no drop, delete or truncate");
  assert.ok(!/\bUPDATE\s+vynvori/i.test(code) && !/\bLOCK\s+TABLE\b/i.test(code), "no update and no table lock on an append-only table");
  assert.ok(!/\bEXECUTE\s+(format|'|\$)/i.test(code), "no dynamic SQL");
  assert.ok(!/support_remedy_execute|remedy_execute|live_remedy/i.test(code), "no execute function exists: live execution is denied by absence");
  assert.equal([...code.matchAll(/CREATE TABLE vynvori_support\.\w+\(/g)].length, 5, "five remedy tables");
  assert.equal([...code.matchAll(/CREATE FUNCTION vynvori_support\.\w+\(/g)].length, 10, "ten new functions");
  assert.equal([...code.matchAll(/CREATE OR REPLACE FUNCTION/g)].length, 1, "exactly one replaced function: support_case_transition");
  assert.equal([...code.matchAll(/SECURITY DEFINER/g)].length, 8, "the replaced transition plus seven new definer functions");
  assert.equal([...code.matchAll(/SET search_path = pg_catalog, pg_temp/g)].length, 11, "every function pins search_path");
  assert.equal([...code.matchAll(/ENABLE ALWAYS TRIGGER/g)].length, 19, "every guard fires under session_replication_role = replica");
  assert.equal([...code.matchAll(/REVOKE ALL ON FUNCTION[^;]*FROM PUBLIC/g)].length, 10, "every new function is revoked from PUBLIC");
  assert.match(code, /CONSTRAINT remedy_decisions_case_once UNIQUE \(case_id\)/, "at most one remedy per case");
  assert.match(code, /status text NOT NULL CONSTRAINT \w+ CHECK \(status = 'authorized'\)/, "only the authorized state can exist");
});

test("pure: the kind rule is the only change to the transition body, and the rollback restores the 0003 body verbatim", () => {
  const migration = MIGRATION(), rollback = ROLLBACK();
  const signature = "FUNCTION vynvori_support.support_case_transition(";
  const body = (sql: string) => sql.slice(sql.indexOf(signature), sql.indexOf("$fn$;", sql.indexOf(signature)) + 5);
  const original = read("../support-migrations/0003_cases.sql");
  const oldBody = body(original), newBody = body(migration), restored = body(rollback);
  assert.ok(oldBody.length > 500 && newBody.length > oldBody.length, "bodies found");
  assert.equal(restored, oldBody, "the rollback carries the 0003 function text byte for byte");
  const rule = "IF v_case.kind = 'provider_unknown' AND p_to_state = ANY (vynvori_support.support_case_terminal_states()) THEN";
  assert.ok(newBody.includes(rule) && newBody.includes("USE_RECONCILIATION"), "the new body has the rule");
  const withoutRule = newBody.split("\n").filter(line => !/USE_RECONCILIATION|0007/.test(line)).join("\n");
  const originalLines = oldBody.split("\n").filter(line => !/0007/.test(line));
  const remaining = withoutRule.split("\n");
  // Removing the rule's three lines (comment, IF, RETURN, END IF) from the new body leaves the old body plus at most the IF/END IF pair.
  assert.ok(originalLines.every(line => remaining.includes(line)), "every line of the 0003 body is still in the new body");
  assert.ok(remaining.length - originalLines.length <= 2, "the new body adds at most the rule's own two structural lines");
});

test("pure: the rollback is one guarded block that refuses data, a later migration and a non-applied state, and never drops a column of an older table", () => {
  const code = strip(ROLLBACK());
  assert.equal([...code.matchAll(/^\s*DO \$/gm)].length, 1, "one DO block");
  assert.equal([...code.matchAll(/DROP TABLE vynvori_support\.remedy_\w+;/g)].length, 5, "drops exactly the five new tables");
  assert.equal([...code.matchAll(/DROP FUNCTION vynvori_support\.support_remedy_\w+\(/g)].length, 10, "drops exactly the ten new functions");
  for (const table of TABLES) assert.match(code, new RegExp(`DROP TABLE vynvori_support\\.${table};`));
  assert.match(code, /refusing rollback: remedy records exist/);
  assert.match(code, /a later support migration is applied/);
  assert.match(code, /0007_remedies is not applied/);
  assert.match(code, /pg_advisory_xact_lock\(742110, 8\)/, "the runner's lock");
  assert.ok(!/ALTER TABLE|DROP COLUMN|CASCADE|TRUNCATE/i.test(code), "no change to any older table");
});

test("pure: the plan lists 0007 between 0006 and 0008 with the pinned digest", () => {
  const plan = JSON.parse(read("../support-migrations/plan.json")) as { migrations: { file: string; sha256: string }[] };
  const files = plan.migrations.map(m => m.file);
  assert.ok(files.indexOf("0006_reconciliation.sql") < files.indexOf("0007_remedies.sql") && files.indexOf("0007_remedies.sql") < files.indexOf("0008_quarantine_releases.sql"));
});

test("pure (review M1): authorize takes its terms and policy instant AFTER the case lock, never in the declarations", () => {
  const sql = MIGRATION();
  const start = sql.indexOf("CREATE FUNCTION vynvori_support.support_remedy_authorize(");
  const body = strip(sql.slice(start, sql.indexOf("$fn$;", sql.indexOf("BEGIN", start)) + 5));
  assert.ok(!/v_now timestamptz :=/.test(body), "no clock reading in the declarations");
  const lock = body.indexOf("FROM vynvori_support.support_cases c WHERE c.case_id = p_case_id AND c.storefront_id = p_storefront FOR UPDATE");
  const clock = body.indexOf("v_now := pg_catalog.clock_timestamp();");
  const firstUse = body.indexOf("support_policy_in_force(v_now)");
  assert.ok(lock > 0 && clock > lock && firstUse > clock, "lock, then clock, then the in-force checks");
});

test("pure (review L2): every SQL path that can move a case to a terminal state is known, and a provider_unknown case reaches one only through the reconciliation approve", () => {
  const dir = "../support-migrations/";
  const files = ["0003_cases.sql", "0006_reconciliation.sql", "0007_remedies.sql", "0008_quarantine_releases.sql"];
  const callers = files.flatMap(file => {
    const sql = read(dir + file);
    return [...sql.matchAll(/CREATE (?:OR REPLACE )?FUNCTION vynvori_support\.(\w+)\([\s\S]*?\n\$fn\$;/g)]
      .filter(match => /support_case_apply_event\(/.test(match[0]) && match[1] !== "support_case_apply_event").map(match => `${match[1]}@${file}`);
  });
  assert.deepEqual(callers.sort(), [
    "support_case_add_evidence_customer@0003_cases.sql", "support_case_add_evidence_staff@0003_cases.sql", "support_case_assign@0003_cases.sql", "support_case_transition@0003_cases.sql",
    "support_case_transition@0007_remedies.sql", "support_quarantine_decide@0008_quarantine_releases.sql", "support_reconciliation_approve@0006_reconciliation.sql",
  ].sort(), "a NEW caller of support_case_apply_event must be reviewed against the provider_unknown kind rule and added here");
  assert.match(read(dir + "0006_reconciliation.sql"), /c\.kind = 'provider_unknown'|v_case\.kind\s*(<>|IS DISTINCT FROM|=)\s*'provider_unknown'/, "the approve is the provider_unknown closer");
  assert.match(read(dir + "0008_quarantine_releases.sql"), /v_case\.kind <> 'quarantine_review'/, "the quarantine decision is for quarantine_review cases only");
});

// ---- pure: 0009 remedies hardening (SA8 follow-up) ----------------------------------------------------------------------------------

const SQL9 = () => read("../support-migrations/0009_remedies_hardening.sql");
const DOWN9 = () => read("../support-migrations/rollback/0009_remedies_hardening.down.sql");
const fnText = (sql: string, name: string) => {
  const start = sql.search(new RegExp(`CREATE (?:OR REPLACE )?FUNCTION vynvori_support\\.${name}\\(`));
  assert.ok(start >= 0, "function found: " + name);
  return sql.slice(start, sql.indexOf("\n$fn$;", start) + "\n$fn$;".length);
};
const HARDENED = ["support_remedy_authorize", "support_remedy_terms_decide", "support_remedy_staff_get"] as const;

test("pure (0009): additive, no grant, no new table or function, one constraint swap, and the only functions it touches are the three it names", () => {
  const code = strip(SQL9());
  assert.ok(!/^\s*GRANT\b/im.test(code) && !/\bCREATE\s+ROLE\b/i.test(code) && !/\bOWNER\s+TO\b/i.test(code) && !/\bCASCADE\b/i.test(code) && !/\bTRUNCATE\b/i.test(code), "no grant, role, owner change, cascade or truncate");
  assert.ok(!/\bCREATE\s+TABLE\b/i.test(code) && !/\bDROP\s+TABLE\b/i.test(code) && !/\bDROP\s+FUNCTION\b/i.test(code) && !/\bDELETE\s+FROM\b/i.test(code) && !/\bINSERT\s+INTO\s+vynvori_support_migrations/i.test(code), "no table, no drop of an object, no delete");
  assert.equal([...code.matchAll(/CREATE FUNCTION/g)].length, 0, "no new function");
  assert.deepEqual([...code.matchAll(/CREATE OR REPLACE FUNCTION vynvori_support\.(\w+)\(/g)].map(match => match[1]), [...HARDENED], "exactly the three hardened functions are replaced");
  assert.equal([...code.matchAll(/\bALTER TABLE\b/g)].length, 1, "one table change");
  assert.match(code, /ALTER TABLE vynvori_support\.remedy_decisions DROP CONSTRAINT remedy_decisions_refund_units, ADD CONSTRAINT remedy_decisions_refund_units CHECK \(refund_minor_units IS NULL OR \(refund_minor_units >= 1 AND refund_minor_units <= 9007199254740991\)\);/);
  assert.equal([...code.matchAll(/SET search_path = pg_catalog, pg_temp/g)].length, 3, "every replaced function keeps its pinned search_path");
  assert.ok(!/\b(?:REVOKE|GRANT)\b/i.test(code), "privileges are those of 0007: CREATE OR REPLACE keeps owner and ACL");
});

test("pure (0009): the plan lists 0009 after 0008, with the pinned digest", () => {
  const plan = JSON.parse(read("../support-migrations/plan.json")) as { migrations: { file: string; sha256: string }[] };
  const files = plan.migrations.map(m => m.file);
  assert.equal(files[files.length - 2], "0009_remedies_hardening.sql", "0010 (SA10a rate limits) is the only later file");
  assert.equal(files[files.length - 1], "0010_rate_limits.sql");
  assert.ok(files.indexOf("0008_quarantine_releases.sql") < files.indexOf("0009_remedies_hardening.sql"));
});

test("pure (0009): the rollback restores the 0007 text of the three functions byte for byte and the 0007 constraint, and removes nothing else", () => {
  const down = DOWN9(), code = strip(down), sql7 = MIGRATION();
  for (const name of HARDENED) {
    const original = fnText(sql7, name).replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION");
    assert.ok(down.includes("EXECUTE $restore$" + original + "$restore$;"), "the 0007 body of " + name + " is restored verbatim");
    assert.notEqual(fnText(SQL9(), name), original, name + " really changed in 0009");
  }
  assert.ok(down.includes("ADD CONSTRAINT remedy_decisions_refund_units CHECK (refund_minor_units IS NULL OR refund_minor_units >= 1);"), "the 0007 constraint");
  assert.equal([...code.matchAll(/^\s*DO \$/gm)].length, 1, "one DO block");
  assert.ok(!/\bDROP\s+(TABLE|FUNCTION|SCHEMA)\b|CASCADE|TRUNCATE|\bGRANT\b|\bREVOKE\b/i.test(code), "no object, record or privilege is removed");
  assert.match(code, /pg_advisory_xact_lock\(742110, 8\)/, "the runner's lock");
  assert.match(code, /a later support migration is applied/);
  assert.match(code, /0009_remedies_hardening is not applied/);
  assert.match(code, /READ COMMITTED/);
  assert.equal([...code.matchAll(/DELETE FROM vynvori_support_migrations\.applied WHERE file = '0009_remedies_hardening\.sql'/g)].length, 1, "only its own journal row");
});

test("pure (0009): authorize takes the shared terms lock before any other lock, the clock after the case lock, and converts a concurrent unique violation into IDEMPOTENCY_CONFLICT", () => {
  const body = strip(fnText(SQL9(), "support_remedy_authorize"));
  const at = (needle: string) => { const index = body.indexOf(needle); assert.ok(index >= 0, "present: " + needle); return index; };
  const shared = at("pg_advisory_xact_lock_shared(742110, 8)"), gate = at("staff_authorize("), caseLock = at("FOR UPDATE"), clock = at("v_now := pg_catalog.clock_timestamp();"), policy = at("support_policy_in_force(v_now)");
  assert.ok(!/v_now timestamptz :=/.test(body), "no clock reading in the declarations");
  assert.ok(shared < gate && gate < caseLock && caseLock < clock && clock < policy, "shared lock, staff gate, case lock, clock, then the in-force checks");
  const insert = at("INSERT INTO vynvori_support.remedy_decisions("), handler = at("EXCEPTION WHEN unique_violation THEN");
  assert.ok(at("BEGIN\n    INSERT INTO") < insert && insert < handler, "both inserts sit inside the sub-block with the handler");
  assert.ok(body.slice(handler).includes("'code', 'IDEMPOTENCY_CONFLICT'"), "the handler answers IDEMPOTENCY_CONFLICT");
  assert.match(body, /p_refund_minor_units >= 1 AND p_refund_minor_units <= 9007199254740991/, "the command refuses a refund above 2^53 - 1");
  const decide = strip(fnText(SQL9(), "support_remedy_terms_decide"));
  assert.ok(decide.indexOf("pg_advisory_xact_lock(742110, 8)") > decide.indexOf("END IF;") && decide.indexOf("pg_advisory_xact_lock(742110, 8)") < decide.indexOf("SELECT * INTO v_existing"), "the exclusive lock comes after validation and before any read");
  assert.ok(!/pg_advisory_xact_lock_shared/.test(decide), "approvals take the exclusive half only");
  for (const [name, text] of [["authorize", body], ["terms_decide", decide]] as const) {
    const lock = text.search(/pg_advisory_xact_lock(?:_shared)?\(742110, 8\)/);
    const set = text.indexOf("set_config('lock_timeout', '3s', true)"), restore = text.indexOf("set_config('lock_timeout', v_lock_timeout, true)");
    assert.ok(set >= 0 && set < lock && lock < restore, name + ": the wait for the terms lock is bounded to 3 s and the caller's setting is restored right after");
  }
  assert.ok(body.indexOf("current_setting('transaction_isolation') <> 'read committed'") > body.indexOf("set_config('lock_timeout', v_lock_timeout, true)") && body.indexOf("current_setting('transaction_isolation') <> 'read committed'") < gate, "authorize refuses a non-READ-COMMITTED transaction after the lock and before the staff gate");
  assert.match(strip(fnText(SQL9(), "support_remedy_staff_get")), /ORDER BY x\.created_at DESC, x\.dry_run_id LIMIT 1000\) r;/, "the staff read is bounded to the 1000 newest dry runs");
});

// ---- pure: library ---------------------------------------------------------------------------------------------------------------

const noDb = (): Pool => ({ query: async () => { throw new Error("the database must not be reached for a refused request"); } }) as unknown as Pool;
const base = (over: Record<string, unknown> = {}) => ({
  actorProfileId: randomUUID(), caseId: randomUUID(), storefrontId: STORE, remedyDecisionId: randomUUID(), idempotencyScope: "scope-1", idempotencyKey: "key-1", expectedRevision: 3,
  originalPackageId: "pkg-1", originalFinalVersionId: "final-1", customerNoticePlanId: "notice-1", customerConsentId: null, remedy: { remedyKind: "credit_adjustment", creditUnits: 5 },
  stepUpAt: iso(-1000), correlationId: null, ...over,
}) as AuthorizeRemedyInput;

test("pure: authorizeRemedy refuses malformed input and unknown keys before the database (no owner, grant, audit, version, status or effect can be supplied)", async () => {
  const db = noDb();
  for (const extra of ["ownerProfileId", "grantId", "auditId", "policyVersion", "termsVersion", "status", "intendedEffect", "commandHash", "effect"]) {
    assert.deepEqual(await authorizeRemedy(db, base({ [extra]: "x" }), CONFIG), { ok: false, code: "INVALID_REQUEST" }, extra);
  }
  assert.deepEqual(await authorizeRemedy(db, base({ remedy: { remedyKind: "credit_adjustment", creditUnits: 0 } }), CONFIG), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await authorizeRemedy(db, base({ remedy: { remedyKind: "credit_adjustment", creditUnits: 5, orderLineId: "x" } }), CONFIG), { ok: false, code: "INVALID_REQUEST" }, "a field of another kind");
  assert.deepEqual(await authorizeRemedy(db, base({ remedy: { remedyKind: "monetary_refund", medusaOrderLineId: "line-1", refundAmountMinorUnits: 100, refundCurrency: "usd" } }), CONFIG), { ok: false, code: "INVALID_REQUEST" }, "currency shape");
  assert.deepEqual(await authorizeRemedy(db, base({ remedy: { remedyKind: "replacement_service", replacementSourceVersionId: "v", replacementSourceSha256: "zz" } }), CONFIG), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await authorizeRemedy(db, base({ remedy: { remedyKind: "live_execute" } }), CONFIG), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await authorizeRemedy(db, base({ caseId: "NOT-A-UUID" }), CONFIG), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await authorizeRemedy(db, base({ caseId: randomUUID().toUpperCase() }), CONFIG), { ok: false, code: "INVALID_REQUEST" }, "uuids are lowercase");
  assert.deepEqual(await authorizeRemedy(db, base({ stepUpAt: "yesterday" }), CONFIG), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await authorizeRemedy(db, base(), { stepUpMaxAgeSeconds: 0 }), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await authorizeRemedy(db, base(), { stepUpMaxAgeSeconds: 1.5 }), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await dryRunRemedy(db, { actorProfileId: randomUUID(), caseId: randomUUID(), storefrontId: STORE, remedyDecisionId: randomUUID(), commandKey: "k", stepUpAt: null, effect: "{}" } as never, CONFIG), { ok: false, code: "INVALID_REQUEST" }, "a caller can never name an effect");
  assert.deepEqual(await readRemedyForStaff(db, { actorProfileId: "x", caseId: randomUUID(), storefrontId: STORE } as never), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await customerRemedyStatus(db, "x", randomUUID()), { ok: false, code: "INVALID_REQUEST" });
});

test("pure: authorizeRemedy maps one input to the 21 positional arguments, drops driver errors and refuses a row of the wrong shape", async () => {
  const calls: unknown[][] = [];
  const reply = (row: unknown) => ({ query: async (_sql: string, values: unknown[]) => { calls.push(values); return { rows: [{ r: row }] }; } }) as unknown as Pool;
  const input = base({ remedy: { remedyKind: "monetary_refund", medusaOrderLineId: "line-1", refundAmountMinorUnits: 1234, refundCurrency: "USD" }, customerConsentId: "consent-1" });
  const ok = { ok: true, code: "OK", caseId: input.caseId, remedyDecisionId: input.remedyDecisionId, remedyKind: "monetary_refund", status: "authorized", replayed: false };
  const result = await authorizeRemedy(reply(ok), input, CONFIG);
  assert.deepEqual(result, { ok: true, caseId: input.caseId, remedyDecisionId: input.remedyDecisionId, remedyKind: "monetary_refund", status: "authorized", replayed: false });
  assert.equal(calls[0]?.length, 21);
  assert.deepEqual(calls[0]?.slice(4, 5), ["monetary_refund"]);
  assert.deepEqual(calls[0]?.slice(12, 18), [null, "line-1", "1234", "USD", null, null], "kind-specific fields, others null, the amount as text for bigint");
  assert.equal(calls[0]?.[19], 600);
  assert.deepEqual(await authorizeRemedy(reply({ ok: true, code: "OK", extra: 1 }), input, CONFIG), { ok: false, code: "UNAVAILABLE" }, "an unexpected shape is UNAVAILABLE");
  assert.deepEqual(await authorizeRemedy(reply({ ok: false, code: "SOMETHING_NEW" }), input, CONFIG), { ok: false, code: "UNAVAILABLE" });
  assert.deepEqual(await authorizeRemedy(reply({ ok: false, code: "STALE_REVISION", currentRevision: 9 }), input, CONFIG), { ok: false, code: "STALE_REVISION", currentRevision: 9 });
  const throwing = (code: string) => ({ query: async () => { throw Object.assign(new Error("secret host=db.internal password=x"), { code }); } }) as unknown as Pool;
  assert.deepEqual(await authorizeRemedy(throwing("53300"), input, CONFIG), { ok: false, code: "UNAVAILABLE" });
  assert.deepEqual(await authorizeRemedy(throwing("22023"), input, CONFIG), { ok: false, code: "INVALID_REQUEST" });
  const unset = await authorizeRemedy(reply({ ok: false, code: "DENIED" }), input, { stepUpMaxAgeSeconds: undefined });
  assert.deepEqual(unset, { ok: false, code: "DENIED" }, "an unset step-up window is passed as NULL and the database denies");
  assert.equal(calls.at(-1)?.[19], null);
  for (const code of REMEDY_CODES) assert.match(code, /^[A-Z_]+$/);
});

test("pure: the dry-run executor has exactly one method, no execute exists anywhere, and the library is not imported by any app", async () => {
  const executor = createDryRunRemedyExecutor({ db: noDb(), actorProfileId: randomUUID(), storefrontId: STORE, commandKey: "k", stepUpAt: null, config: CONFIG });
  assert.deepEqual(Object.keys(executor), ["dryRun"]);
  assert.ok(Object.isFrozen(executor));
  await assert.rejects(executor.dryRun({ caseId: "bad", remedyDecisionId: randomUUID() }), (error: unknown) => error instanceof RemedyDryRunError && error.code === "INVALID_REQUEST");
  assert.ok(SUPPORT_DEFERRED_CAPABILITIES.some(item => item.capability === "live_remedy_executor" && item.status === "not_implemented"), "live execution stays a deferred capability");
  const sources = ["../src/support-remedies.ts", "../src/remedy-dry-run.ts"].map(read).join("\n");
  assert.ok(!/\bexecute\s*\(|\bexecute:|liveExecute|\.refund\(|fetch\(|@medusajs|medusa-client/i.test(strip(sources.replace(/\/\*[\s\S]*?\*\//g, "")).replace(/\/\/.*$/gm, "")), "no execute path, no network, no Medusa client");
  const appsRoot = here("../../../apps");
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === ".next") continue;
      const path = join(dir, name), info = statSync(path);
      if (info.isDirectory()) walk(path);
      else if (/\.(ts|tsx|mjs|js)$/.test(name) && /support-remedies|remedy-dry-run/.test(readFileSync(path, "utf8")) && !/[\\/]apps[\\/]web[\\/]src[\\/]server[\\/]support-runtime\.ts$/.test(path)) offenders.push(path);
    }
  };
  walk(appsRoot);
  assert.deepEqual(offenders, [], "only the reviewed SA10 runtime (support-runtime.ts) imports the remedy library; dry-run executor and live execution stay absent");
});

test("pure: linked idempotency keys come from the one decision id; classification never retries and sends unknown to a human (fakes only)", async () => {
  const id = randomUUID(), keys = linkedRemedyKeys(id);
  assert.deepEqual(linkedRemedyKeys(id), keys, "stable");
  assert.notEqual(keys.medusaRefundKey, keys.neonRecordKey);
  assert.notDeepEqual(linkedRemedyKeys(randomUUID()), keys);
  const medusa = new FakeLinkedRemedySide("m"), neon = new FakeLinkedRemedySide("n");
  assert.deepEqual(await classifyLinkedRemedy(keys, medusa, neon), { state: "nothing_done", next: "execute_medusa_then_neon" });
  const first = await medusa.apply(keys.medusaRefundKey, "payload");
  assert.deepEqual(await classifyLinkedRemedy(keys, medusa, neon), { state: "medusa_only", next: "complete_neon_only" }, "the crash window: finish Neon under its key");
  const replay = await medusa.apply(keys.medusaRefundKey, "payload");
  assert.deepEqual(replay, { reference: first.reference, replayed: true });
  assert.equal(medusa.applyCount, 1, "a replay does not do the side effect twice");
  await assert.rejects(medusa.apply(keys.medusaRefundKey, "other payload"), /IDEMPOTENCY_CONFLICT/);
  await neon.apply(keys.neonRecordKey, "payload");
  assert.deepEqual(await classifyLinkedRemedy(keys, medusa, neon), { state: "both_done", next: "none" });
  const onlyNeon = new FakeLinkedRemedySide("n2"); await onlyNeon.apply(keys.neonRecordKey, "x");
  assert.deepEqual(await classifyLinkedRemedy(keys, new FakeLinkedRemedySide("m2"), onlyNeon), { state: "neon_only", next: "human_review" }, "Neon without Medusa should be impossible");
  const broken = { find: async () => { throw new Error("timeout"); } };
  assert.deepEqual(await classifyLinkedRemedy(keys, broken, neon), { state: "unknown", next: "human_review" }, "an unknown lookup is never 'not found'");
});

// ---- Postgres ---------------------------------------------------------------------------------------------------------------------

test("SA8 remedy authority and dry runs under support 0007 with dedicated non-superuser roles (Postgres)", { skip: supportTarget.skip }, async t => {
  assert.ok(supportTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M8A_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const admin: Client = await freshSupport("remedies");
  const roles = newCaseRoles();
  const pools: Pool[] = [];
  try {
    await prepareCaseRuntime(admin, roles);
    await admin.query(`GRANT SELECT, INSERT ON ${TABLES.map(table => "vynvori_support." + table).join(", ")} TO ${q(roles.definer)}`);
    await admin.query(`GRANT SELECT, INSERT ON vynvori_support.support_policy_versions, vynvori_support.policy_approvals TO ${q(roles.definer)}`);
    for (const command of COMMANDS) await admin.query(`GRANT EXECUTE ON FUNCTION vynvori_support.${command} TO ${q(roles.runtime)}`);
    const runtime = await poolAsRole("remedies", roles.runtime, 3); pools.push(runtime);
    const wide = await poolAsRole("remedies", roles.runtime, 6); pools.push(wide);
    const writer = await poolAsRole("remedies", roles.writer, 1); pools.push(writer);

    const owner = await insertProfile(admin);
    const staff = { router: await insertProfile(admin), fin: await insertProfile(admin), fin2: await insertProfile(admin), support: await insertProfile(admin), other: await insertProfile(admin), noStep: await insertProfile(admin) };
    const resolver = ["case:decide", "case:read", "case:read_evidence", "remedy:authorize"];
    await issueGrant(admin, { profileId: staff.router, role: "support", permissions: ["case:assign", "case:read", "case:read_evidence"] });
    await issueGrant(admin, { profileId: staff.fin, role: "finance_analyst", permissions: resolver });
    await issueGrant(admin, { profileId: staff.fin2, role: "finance_analyst", permissions: resolver });
    await issueGrant(admin, { profileId: staff.support, role: "support", permissions: ["case:assign", "case:read", "case:read_evidence"] });
    await issueGrant(admin, { profileId: staff.other, role: "finance_analyst", permissions: resolver, scope: [OTHER_STORE] });
    let seq = 0;
    const key = (label = "k") => `${label}-${++seq}-${randomUUID().slice(0, 6)}`;
    const step = () => iso(-30_000);

    /** A case brought to remedy_pending through the real commands (open, routed to review, decided). Returns its id and revision (3). */
    const remedyCase = async (kind: "quality_issue" | "persistence_failure" | "route_revoked" | "bundle_partial" | "provider_unknown" = "persistence_failure", packageId: string | null = "pkg-1", ownerId = owner) => {
      const sourceKind = { persistence_failure: "persistence_failure", route_revoked: "route_revoked", bundle_partial: "partial_bundle", provider_unknown: "unknown_hold" } as const;
      const opened = kind === "quality_issue"
        ? await openCustomerCase(runtime, { ownerProfileId: ownerId, storefrontId: STORE, subjectRef: "op-" + randomUUID().slice(0, 8), packageId, intakeKey: key("intake") })
        : await openSystemCase(runtime, { ownerProfileId: ownerId, storefrontId: STORE, kind, sourceKind: sourceKind[kind], sourceRef: "ref-" + randomUUID().slice(0, 10), subjectRef: "op-" + randomUUID().slice(0, 8), packageId, actor: "synthetic-observer" });
      assert.ok(opened.ok, JSON.stringify(opened));
      const toReview = await transitionCase(runtime, { actorProfileId: staff.router, caseId: opened.caseId, storefrontId: STORE, toState: "under_review", expectedRevision: 1, reasonCode: "synthetic_test", commandKey: key("rev") });
      assert.ok(toReview.ok, JSON.stringify(toReview));
      const pending = await transitionCase(runtime, { actorProfileId: staff.fin, caseId: opened.caseId, storefrontId: STORE, toState: "remedy_pending", expectedRevision: 2, reasonCode: "synthetic_test", commandKey: key("pend") });
      assert.ok(pending.ok, JSON.stringify(pending));
      return { caseId: opened.caseId, revision: 3 };
    };
    const credit = (units = 5) => ({ remedyKind: "credit_adjustment" as const, creditUnits: units });
    const authorize = (db: Pool, c: { caseId: string; revision: number }, over: Partial<Record<string, unknown>> = {}) => authorizeRemedy(db, {
      actorProfileId: staff.fin, caseId: c.caseId, storefrontId: STORE, remedyDecisionId: randomUUID(), idempotencyScope: "scope-" + c.caseId.slice(0, 8), idempotencyKey: key("auth"),
      expectedRevision: c.revision, originalPackageId: "pkg-1", originalFinalVersionId: "final-1", customerNoticePlanId: "notice-1", customerConsentId: "consent-1", remedy: credit(), stepUpAt: step(), correlationId: null, ...over,
    } as AuthorizeRemedyInput, CONFIG);
    const counts = async () => (await admin.query(`SELECT (SELECT count(*) FROM vynvori_support.remedy_decisions)::int d, (SELECT count(*) FROM vynvori_support.remedy_execution_states)::int s,
      (SELECT count(*) FROM vynvori_support.remedy_dry_runs)::int r, (SELECT count(*) FROM vynvori_support.remedy_terms_versions)::int tv, (SELECT count(*) FROM vynvori_support.remedy_terms_approvals)::int ta,
      (SELECT count(*) FROM vynvori_support.case_events)::int ce`)).rows[0] as Record<string, number>;
    const caseRow = async (caseId: string) => (await admin.query("SELECT state, revision FROM vynvori_support.support_cases WHERE case_id = $1", [caseId])).rows[0] as { state: string; revision: number };
    const lastAudit = async (caseId: string) => (await admin.query("SELECT decision, reason_code FROM vynvori_support.staff_audit WHERE resource_id = $1 AND permission = 'remedy:authorize' ORDER BY occurred_at DESC LIMIT 1", [caseId])).rows[0] as { decision: string; reason_code: string } | undefined;
    const lastAuditFor = async (caseId: string) => (await admin.query("SELECT decision FROM vynvori_support.staff_audit WHERE resource_id = $1 AND permission = 'case:read_evidence' ORDER BY occurred_at DESC LIMIT 1", [caseId])).rows[0] as { decision: string } | undefined;
    const policy = async (version: string, approve = true) => {
      await admin.query("SELECT vynvori_support.support_policy_version_create($1,NULL,NULL,NULL,1,NULL,NULL,NULL,NULL,NULL,NULL,'founder-synthetic')", [version]);
      if (approve) await admin.query("SELECT vynvori_support.support_policy_decide($1,$2,'approve','founder-synthetic','founder_decision')", [randomUUID(), version]);
    };
    const terms = async (version: string, policyVersion: string, allowed: string[], consent: string[], approve = true) => {
      await admin.query("SELECT vynvori_support.support_remedy_terms_create($1,$2,$3,$4,'terms-ref-synthetic','founder-synthetic')", [version, policyVersion, allowed, consent]);
      if (approve) await admin.query("SELECT vynvori_support.support_remedy_terms_decide($1,$2,'approve','founder-synthetic','founder_decision')", [randomUUID(), version]);
    };

    await t.test("fresh: the five tables are empty, nothing is in force, and every authorization answers TERMS_NOT_APPROVED (fail closed), also with a policy but no terms", async () => {
      assert.deepEqual(await counts(), { d: 0, s: 0, r: 0, tv: 0, ta: 0, ce: 0 });
      const c = await remedyCase();
      const before = await counts();
      assert.deepEqual(await authorize(runtime, c), { ok: false, code: "TERMS_NOT_APPROVED" }, "neither policy nor terms");
      await policy("pol-1");
      assert.deepEqual(await authorize(runtime, c), { ok: false, code: "TERMS_NOT_APPROVED" }, "a policy in force but no remedy terms");
      assert.deepEqual((await counts()).d, 0);
      assert.deepEqual((await counts()).ce, before.ce, "no case event was written");
      assert.deepEqual(await caseRow(c.caseId), { state: "remedy_pending", revision: 3 });
      await terms("terms-unapproved", "pol-1", ["credit_adjustment"], [], false);
      assert.deepEqual(await authorize(runtime, c), { ok: false, code: "TERMS_NOT_APPROVED" }, "terms created but never approved");
      await policy("pol-2", false);
      await terms("terms-other-policy", "pol-2", ["credit_adjustment"], []);
      assert.equal((await admin.query("SELECT vynvori_support.support_remedy_terms_in_force(clock_timestamp()) AS r")).rows[0].r.inForce, true, "terms are in force");
      assert.deepEqual(await authorize(runtime, c), { ok: false, code: "TERMS_NOT_APPROVED" }, "terms of policy 2 while policy 1 is the one in force (mismatched versions)");
    });

    await t.test("terms withdrawal closes it again; a withdrawn version cannot be approved twice in a row and approval needs the chain to continue", async () => {
      await terms("terms-ok", "pol-1", ["credit_adjustment", "monetary_refund", "replacement_service"], ["monetary_refund"], false);
      const approval = randomUUID();
      const seq1 = await admin.query("SELECT vynvori_support.support_remedy_terms_decide($1,'terms-ok','approve','founder-synthetic','founder_decision') AS s", [approval]);
      const replay = await admin.query("SELECT vynvori_support.support_remedy_terms_decide($1,'terms-ok','approve','founder-synthetic','founder_decision') AS s", [approval]);
      assert.equal(replay.rows[0].s, seq1.rows[0].s, "idempotent on the approval id");
      await assert.rejects(admin.query("SELECT vynvori_support.support_remedy_terms_decide($1,'terms-ok','withdraw','founder-synthetic','founder_decision')", [approval]), sqlCode("23505"), "same id other payload");
      await assert.rejects(admin.query("SELECT vynvori_support.support_remedy_terms_decide(gen_random_uuid(),'terms-ok','approve','founder-synthetic','founder_decision')"), sqlCode("23514"), "already in force");
      await assert.rejects(admin.query("SELECT vynvori_support.support_remedy_terms_decide(gen_random_uuid(),'terms-other-policy','withdraw','founder-synthetic','founder_decision')"), sqlCode("23514"), "only the version in force can be withdrawn");
      await assert.rejects(admin.query("SELECT vynvori_support.support_remedy_terms_create('terms-ok','pol-1',ARRAY['credit_adjustment'],ARRAY[]::text[],'terms-ref-synthetic','founder-synthetic')"), sqlCode("23505"), "different content under an existing version");
      await admin.query("SELECT vynvori_support.support_remedy_terms_decide(gen_random_uuid(),'terms-ok','withdraw','founder-synthetic','founder_decision')");
      const c = await remedyCase();
      assert.deepEqual(await authorize(runtime, c), { ok: false, code: "TERMS_NOT_APPROVED" }, "withdrawn terms close the gate");
      await admin.query("SELECT vynvori_support.support_remedy_terms_decide(gen_random_uuid(),'terms-ok','approve','founder-synthetic','founder_decision')");
      assert.equal((await admin.query("SELECT (vynvori_support.support_remedy_terms_in_force(clock_timestamp())->>'termsVersion') AS v")).rows[0].v, "terms-ok");
    });

    await t.test("denials are one code and leave no remedy: wrong storefront grant, no remedy:authorize, no step-up, stale step-up, unset window, the case owner, an unknown actor", async () => {
      const c = await remedyCase();
      const before = await counts();
      assert.deepEqual(await authorize(runtime, c, { actorProfileId: staff.router }), { ok: false, code: "DENIED" }, "support without remedy:authorize");
      assert.deepEqual((await lastAudit(c.caseId))?.decision, "deny");
      assert.deepEqual(await authorize(runtime, c, { actorProfileId: staff.other }), { ok: false, code: "DENIED" }, "a grant for another storefront");
      assert.deepEqual(await authorize(runtime, c, { stepUpAt: null }), { ok: false, code: "DENIED" }, "no step-up");
      assert.deepEqual(await authorize(runtime, c, { stepUpAt: iso(-3_600_000) }), { ok: false, code: "DENIED" }, "a stale step-up");
      assert.deepEqual(await authorizeRemedy(runtime, { actorProfileId: staff.fin, caseId: c.caseId, storefrontId: STORE, remedyDecisionId: randomUUID(), idempotencyScope: "s", idempotencyKey: "k", expectedRevision: 3, originalPackageId: "pkg-1", originalFinalVersionId: "f", customerNoticePlanId: "n", customerConsentId: null, remedy: credit(), stepUpAt: step() }, { stepUpMaxAgeSeconds: undefined }), { ok: false, code: "DENIED" }, "founder value unset: every call is DENIED");
      assert.deepEqual(await authorize(runtime, c, { actorProfileId: randomUUID() }), { ok: false, code: "DENIED" }, "an unknown actor");
      const ownerCase = await remedyCase("persistence_failure", "pkg-1", staff.fin2);
      assert.deepEqual(await authorize(runtime, ownerCase, { actorProfileId: staff.fin2 }), { ok: false, code: "DENIED" }, "the owner of the case is never an allowed actor");
      assert.equal((await counts()).d, before.d);
    });

    // From here on terms-ok (all three kinds, consent required for refunds) and policy pol-1 are in force.
    await t.test("PE6-18: a remedy needs an authorized step-up actor, terms in force and the case's own package; the decision stores the versions and moves nothing else", async () => {
      const c = await remedyCase();
      const decisionId = randomUUID();
      const first = await authorize(runtime, c, { remedyDecisionId: decisionId, idempotencyScope: "scope-a", idempotencyKey: "key-a" });
      assert.deepEqual(first, { ok: true, caseId: c.caseId, remedyDecisionId: decisionId, remedyKind: "credit_adjustment", status: "authorized", replayed: false });
      const row = (await admin.query("SELECT * FROM vynvori_support.remedy_decisions WHERE remedy_decision_id = $1", [decisionId])).rows[0];
      assert.equal(row.policy_version, "pol-1"); assert.equal(row.terms_version, "terms-ok"); assert.equal(row.credit_units, 5); assert.equal(row.original_package_id, "pkg-1");
      assert.equal((await admin.query("SELECT status, seq FROM vynvori_support.remedy_execution_states WHERE remedy_decision_id = $1", [decisionId])).rows.length, 1, "exactly the first execution state");
      assert.deepEqual(await caseRow(c.caseId), { state: "remedy_pending", revision: 3 }, "the case did not move (no case event, same revision)");
      assert.equal((await lastAudit(c.caseId))?.decision, "allow");
      const replay = await authorize(runtime, c, { remedyDecisionId: decisionId, idempotencyScope: "scope-a", idempotencyKey: "key-a" });
      assert.deepEqual(replay, { ok: true, caseId: c.caseId, remedyDecisionId: decisionId, remedyKind: "credit_adjustment", status: "authorized", replayed: true });
      assert.deepEqual(await authorize(runtime, c, { remedyDecisionId: decisionId, idempotencyScope: "scope-a", idempotencyKey: "key-a", remedy: credit(6) }), { ok: false, code: "IDEMPOTENCY_CONFLICT" }, "same key, changed payload");
      assert.deepEqual(await authorize(runtime, c, { remedyDecisionId: decisionId, idempotencyScope: "scope-a", idempotencyKey: "key-a", actorProfileId: staff.fin2 }), { ok: false, code: "IDEMPOTENCY_CONFLICT" }, "same key, another staff member");
      assert.deepEqual(await authorize(runtime, c, { remedyDecisionId: decisionId }), { ok: false, code: "IDEMPOTENCY_CONFLICT" }, "a decision id already used under another key");
      assert.deepEqual(await authorize(runtime, c), { ok: false, code: "REMEDY_EXISTS" }, "a second, differently keyed remedy for the case");
    });

    await t.test("state and shape guards: not remediable kinds, closed case, stale revision, not remedy_pending, package mismatch, kind not allowed, consent, malformed", async () => {
      const unknown = await remedyCase("provider_unknown");
      assert.deepEqual(await authorize(runtime, unknown), { ok: false, code: "NOT_REMEDIABLE_CASE" }, "provider_unknown resolves through reconciliation");
      const c = await remedyCase();
      assert.deepEqual(await authorize(runtime, c, { expectedRevision: 2 }), { ok: false, code: "STALE_REVISION", currentRevision: 3 });
      assert.deepEqual(await authorize(runtime, c, { originalPackageId: "pkg-other" }), { ok: false, code: "PACKAGE_MISMATCH" });
      assert.deepEqual(await authorize(runtime, c, { storefrontId: OTHER_STORE }), { ok: false, code: "DENIED" }, "a grant that does not cover the other storefront");
      assert.deepEqual(await authorize(runtime, { caseId: randomUUID(), revision: 3 }), { ok: false, code: "NOT_FOUND" });
      assert.deepEqual(await authorize(runtime, c, { remedy: { remedyKind: "monetary_refund", medusaOrderLineId: "line-1", refundAmountMinorUnits: 1000, refundCurrency: "USD" }, customerConsentId: null }), { ok: false, code: "CONSENT_REQUIRED" }, "terms require consent for refunds");
      const refund = await authorize(runtime, c, { remedy: { remedyKind: "monetary_refund", medusaOrderLineId: "line-1", refundAmountMinorUnits: 1000, refundCurrency: "USD" }, customerConsentId: "consent-9" });
      assert.ok(refund.ok && refund.remedyKind === "monetary_refund", JSON.stringify(refund));
      const review = await remedyCase();
      const back = await transitionCase(runtime, { actorProfileId: staff.router, caseId: review.caseId, storefrontId: STORE, toState: "under_review", expectedRevision: 3, reasonCode: "synthetic_test", commandKey: key("back") });
      assert.ok(back.ok, JSON.stringify(back));
      assert.deepEqual(await authorize(runtime, { caseId: review.caseId, revision: 4 }), { ok: false, code: "NOT_REMEDY_PENDING" });
      const closed = await remedyCase();
      assert.ok((await transitionCase(runtime, { actorProfileId: staff.fin, caseId: closed.caseId, storefrontId: STORE, toState: "resolved_upheld", expectedRevision: 3, reasonCode: "synthetic_test", commandKey: key("close") })).ok);
      assert.deepEqual(await authorize(runtime, { caseId: closed.caseId, revision: 4 }), { ok: false, code: "CASE_CLOSED" });
      const noPackage = await remedyCase("persistence_failure", null);
      assert.deepEqual(await authorize(runtime, noPackage), { ok: false, code: "PACKAGE_MISMATCH" }, "a case without a package has nothing to remedy");
    });

    await t.test("PE6-24: 12 concurrent identical authorizations write exactly one decision; 12 differently keyed ones write exactly one and the rest are REMEDY_EXISTS", async () => {
      const same = await remedyCase();
      const decisionId = randomUUID();
      const results = await Promise.all(Array.from({ length: 12 }, () => authorize(wide, same, { remedyDecisionId: decisionId, idempotencyScope: "scope-race", idempotencyKey: "key-race" })));
      assert.ok(results.every(r => r.ok && r.remedyDecisionId === decisionId), JSON.stringify(results));
      assert.equal(results.filter(r => r.ok && !r.replayed).length, 1, "one first call, the rest replays");
      assert.equal((await admin.query("SELECT count(*)::int n FROM vynvori_support.remedy_decisions WHERE case_id = $1", [same.caseId])).rows[0].n, 1);
      const other = await remedyCase();
      const mixed = await Promise.all(Array.from({ length: 12 }, () => authorize(wide, other)));
      assert.equal(mixed.filter(r => r.ok).length, 1, JSON.stringify(mixed));
      assert.ok(mixed.filter(r => !r.ok).every(r => !r.ok && r.code === "REMEDY_EXISTS"));
      assert.equal((await admin.query("SELECT count(*)::int n FROM vynvori_support.remedy_execution_states WHERE case_id = $1", [other.caseId])).rows[0].n, 1);
    });

    await t.test("dry run: the database computes the effect from the decision; replay is stable, a changed decision or staff member conflicts, and nothing outside remedy_dry_runs changes", async () => {
      const c = await remedyCase();
      const decisionId = randomUUID();
      assert.ok((await authorize(runtime, c, { remedyDecisionId: decisionId, remedy: { remedyKind: "replacement_service", replacementSourceVersionId: "src-v1", replacementSourceSha256: SHA } })).ok);
      const hashAll = async () => (await admin.query(`SELECT (SELECT md5(string_agg(x::text, '|' ORDER BY x::text)) FROM vynvori_support.support_cases x) AS cases,
        (SELECT md5(string_agg(x::text, '|' ORDER BY x::text)) FROM vynvori_support.case_events x) AS events,
        (SELECT md5(string_agg(x::text, '|' ORDER BY x::text)) FROM vynvori_support.remedy_decisions x) AS decisions,
        (SELECT md5(string_agg(x::text, '|' ORDER BY x::text)) FROM vynvori_support.remedy_execution_states x) AS states,
        (SELECT md5(string_agg(x::text, '|' ORDER BY x::text)) FROM vynvori_identity.profiles x) AS profiles`)).rows[0];
      const before = await hashAll();
      const run = await dryRunRemedy(runtime, { actorProfileId: staff.fin, caseId: c.caseId, storefrontId: STORE, remedyDecisionId: decisionId, commandKey: "dry-1", stepUpAt: step() }, CONFIG);
      assert.ok(run.ok && !run.replayed, JSON.stringify(run));
      if (run.ok) {
        const effect = JSON.parse(run.intendedEffect) as Record<string, unknown>;
        assert.deepEqual(effect, { dryRun: true, remedyKind: "replacement_service", blockedBy: ["replacement_entitlement_owner_unassigned"], changesLedger: false, changesEntitlement: false, changesMedusa: false, originalPackageRemainsClosed: true });
        const replay = await dryRunRemedy(runtime, { actorProfileId: staff.fin, caseId: c.caseId, storefrontId: STORE, remedyDecisionId: decisionId, commandKey: "dry-1", stepUpAt: step() }, CONFIG);
        assert.ok(replay.ok && replay.replayed && replay.dryRunId === run.dryRunId && replay.intendedEffect === run.intendedEffect);
      }
      assert.deepEqual(await hashAll(), before, "no case, event, decision, state or profile row changed");
      assert.equal((await counts()).r, 1);
      assert.deepEqual(await dryRunRemedy(runtime, { actorProfileId: staff.fin2, caseId: c.caseId, storefrontId: STORE, remedyDecisionId: decisionId, commandKey: "dry-1", stepUpAt: step() }, CONFIG), { ok: false, code: "IDEMPOTENCY_CONFLICT" });
      assert.deepEqual(await dryRunRemedy(runtime, { actorProfileId: staff.fin, caseId: c.caseId, storefrontId: STORE, remedyDecisionId: randomUUID(), commandKey: "dry-2", stepUpAt: step() }, CONFIG), { ok: false, code: "REMEDY_NOT_FOUND" });
      assert.deepEqual(await dryRunRemedy(runtime, { actorProfileId: staff.router, caseId: c.caseId, storefrontId: STORE, remedyDecisionId: decisionId, commandKey: "dry-3", stepUpAt: step() }, CONFIG), { ok: false, code: "DENIED" });
      assert.deepEqual(await dryRunRemedy(runtime, { actorProfileId: staff.fin, caseId: c.caseId, storefrontId: STORE, remedyDecisionId: decisionId, commandKey: "dry-4", stepUpAt: null }, CONFIG), { ok: false, code: "DENIED" }, "dry runs need a fresh step-up too");
      const executor = createDryRunRemedyExecutor({ db: runtime, actorProfileId: staff.fin, storefrontId: STORE, commandKey: "dry-exec", stepUpAt: step(), config: CONFIG });
      const viaPort = await executor.dryRun({ caseId: c.caseId, remedyDecisionId: decisionId });
      assert.deepEqual(JSON.parse(viaPort.intendedEffect), JSON.parse(run.ok ? run.intendedEffect : "{}"), "the port returns the database's effect");
      await assert.rejects(createDryRunRemedyExecutor({ db: runtime, actorProfileId: staff.fin, storefrontId: STORE, commandKey: "dry-exec-2", stepUpAt: null, config: CONFIG }).dryRun({ caseId: c.caseId, remedyDecisionId: decisionId }), (error: unknown) => error instanceof RemedyDryRunError && error.code === "DENIED");
      const credits = await remedyCase();
      const creditDecision = randomUUID();
      assert.ok((await authorize(runtime, credits, { remedyDecisionId: creditDecision, remedy: credit(7) })).ok);
      const creditRun = await dryRunRemedy(runtime, { actorProfileId: staff.fin, caseId: credits.caseId, storefrontId: STORE, remedyDecisionId: creditDecision, commandKey: "dry-c", stepUpAt: step() }, CONFIG);
      assert.ok(creditRun.ok && JSON.parse(creditRun.intendedEffect).wouldAdjustCreditUnits === 7 && JSON.parse(creditRun.intendedEffect).blockedBy[0] === "ledger_grant_source_remedy_adjustment_not_registered");
      const refunds = await remedyCase();
      const refundDecision = randomUUID();
      assert.ok((await authorize(runtime, refunds, { remedyDecisionId: refundDecision, remedy: { remedyKind: "monetary_refund", medusaOrderLineId: "line-2", refundAmountMinorUnits: 4321, refundCurrency: "EUR" } })).ok);
      const refundRun = await dryRunRemedy(runtime, { actorProfileId: staff.fin, caseId: refunds.caseId, storefrontId: STORE, remedyDecisionId: refundDecision, commandKey: "dry-r", stepUpAt: step() }, CONFIG);
      assert.ok(refundRun.ok && JSON.parse(refundRun.intendedEffect).wouldRefundMinorUnits === 4321 && JSON.parse(refundRun.intendedEffect).blockedBy[0] === "medusa_refund_adapter_not_available");
    });

    await t.test("M1 residual: a provider_unknown case cannot reach any resolved_* through the generic transition while it is open; other kinds still close", async () => {
      const unknown = await openSystemCase(runtime, { ownerProfileId: owner, storefrontId: STORE, kind: "provider_unknown", sourceKind: "unknown_hold", sourceRef: "hold-" + randomUUID().slice(0, 8), subjectRef: "op-m1", actor: "synthetic-observer" });
      assert.ok(unknown.ok);
      const move = (to: "under_review" | "reconciling" | "resolved_upheld" | "resolved_not_upheld" | "resolved_no_action", revision: number, actor = staff.fin) =>
        transitionCase(runtime, { actorProfileId: actor, caseId: unknown.caseId, storefrontId: STORE, toState: to, expectedRevision: revision, reasonCode: "synthetic_test", commandKey: key("m1") });
      assert.ok((await move("under_review", 1, staff.router)).ok);
      assert.ok((await move("reconciling", 2)).ok);
      for (const terminal of ["resolved_upheld", "resolved_not_upheld", "resolved_no_action"] as const) {
        assert.deepEqual(await move(terminal, 3), { ok: false, code: "USE_RECONCILIATION" }, terminal);
      }
      assert.deepEqual(await caseRow(unknown.caseId), { state: "reconciling", revision: 3 }, "nothing moved");
      assert.deepEqual(await move("resolved_upheld", 9), { ok: false, code: "STALE_REVISION", currentRevision: 3 }, "the replay and CAS checks still come first");
      const back = await move("under_review", 3, staff.router); assert.ok(back.ok, "non-terminal moves still work: " + JSON.stringify(back));
      const other = await remedyCase("route_revoked");
      assert.ok((await transitionCase(runtime, { actorProfileId: staff.fin, caseId: other.caseId, storefrontId: STORE, toState: "resolved_upheld", expectedRevision: 3, reasonCode: "synthetic_test", commandKey: key("ok") })).ok, "another kind closes as before");
    });

    await t.test("reads: staff read is gated and audited and carries no identity or key; the customer projection is owner-only, fixed wording, and leaks nothing (PE6-25)", async () => {
      const c = await remedyCase();
      const decisionId = randomUUID();
      const before = await customerRemedyStatus(runtime, owner, c.caseId);
      assert.ok(before.ok && before.status.state === "under_review" && before.status.remedyKind === null && before.status.publicRemedyReference === null, JSON.stringify(before));
      assert.ok((await authorize(runtime, c, { remedyDecisionId: decisionId, remedy: credit(11) })).ok);
      const after = await customerRemedyStatus(runtime, owner, c.caseId);
      assert.ok(after.ok && after.status.state === "approved" && after.status.remedyKind === "credit_adjustment" && after.status.originalPackageRemainsClosed === true && after.status.customerNoticeStatus === "not_sent", JSON.stringify(after));
      const text = JSON.stringify(after);
      for (const secret of [decisionId, staff.fin, "consent-1", "notice-1", "final-1", "pkg-1", "pol-1", "terms-ok", "scope-", "key-"]) assert.ok(!text.includes(secret), "leak: " + secret);
      // The credit units (11) must not appear as a value. A bare substring check also matches inside the random case-reference UUID (about one run in eight), so it must not touch hex digits.
      assert.ok(!/(?<![0-9a-fA-F])11(?![0-9a-fA-F])/.test(text), "leak: credit units");
      assert.deepEqual(await customerRemedyStatus(runtime, staff.fin2, c.caseId), { ok: false, code: "NOT_FOUND" }, "a foreign case");
      assert.deepEqual(await customerRemedyStatus(runtime, owner, randomUUID()), { ok: false, code: "NOT_FOUND" });
      const view = await readRemedyForStaff(runtime, { actorProfileId: staff.fin, caseId: c.caseId, storefrontId: STORE });
      assert.ok(view.ok && view.remedy.termsInForce === true && view.remedy.decision?.creditUnits === 11 && view.remedy.decision.remedyDecisionId === decisionId, JSON.stringify(view));
      const staffText = JSON.stringify(view);
      for (const secret of [staff.fin, "scope-", "key-auth", "command_hash", "audit", "grant"]) assert.ok(!staffText.includes(secret), "staff leak: " + secret);
      assert.equal((await lastAuditFor(c.caseId))?.decision, "allow", "the read is audited");
      assert.deepEqual(await readRemedyForStaff(runtime, { actorProfileId: staff.other, caseId: c.caseId, storefrontId: STORE }), { ok: false, code: "DENIED" });
      assert.equal((await lastAuditFor(c.caseId))?.decision, "deny", "and so is the refusal");
      const closedNoRemedy = await remedyCase();
      await transitionCase(runtime, { actorProfileId: staff.fin, caseId: closedNoRemedy.caseId, storefrontId: STORE, toState: "resolved_upheld", expectedRevision: 3, reasonCode: "synthetic_test", commandKey: key("c") });
      assert.deepEqual(await customerRemedyStatus(runtime, owner, closedNoRemedy.caseId), { ok: false, code: "NO_REMEDY" }, "a closed case without a remedy has no remedy status");
    });

    await t.test("immutability and privileges: no direct write works for any role, forged rows are refused, the writer role and the runtime cannot touch the tables, TRUNCATE is refused", async () => {
      const c = await remedyCase();
      assert.ok((await authorize(runtime, c)).ok);
      const decision = (await admin.query("SELECT * FROM vynvori_support.remedy_decisions WHERE case_id = $1", [c.caseId])).rows[0];
      for (const table of TABLES) {
        await assert.rejects(admin.query(`UPDATE vynvori_support.${table} SET created_at = created_at`), (error: unknown) => (error as { code?: string }).code !== undefined, "update " + table);
        await assert.rejects(admin.query(`TRUNCATE vynvori_support.${table} CASCADE`), (error: unknown) => /append-only|immutable|reject/i.test((error as Error).message) || (error as { code?: string }).code === "23000", "truncate " + table);
        await assert.rejects(writer.query(`INSERT INTO vynvori_support.${table} SELECT * FROM vynvori_support.${table} LIMIT 1`), (error: unknown) => (error as { code?: string }).code === "42501", "writer insert " + table);
        await assert.rejects(runtime.query(`SELECT 1 FROM vynvori_support.${table}`), sqlCode("42501"), "the runtime cannot even read " + table);
      }
      await assert.rejects(admin.query(`DELETE FROM vynvori_support.remedy_decisions WHERE case_id = $1`, [c.caseId]), (error: unknown) => (error as { code?: string }).code !== undefined);
      // A forged decision as the superuser (not the function owner): the write guard refuses any context but the command function.
      await assert.rejects(admin.query(`INSERT INTO vynvori_support.remedy_decisions(remedy_decision_id, case_id, storefront_id, remedy_kind, original_package_id, original_final_version_id, notice_plan_id, credit_units, idempotency_scope, idempotency_key, command_hash, expected_revision, policy_version, terms_version, grant_id, audit_id)
        VALUES (gen_random_uuid(), $1, $2, 'credit_adjustment', 'pkg-1', 'f', 'n', 1, 's', 'k', $3, 3, 'pol-1', 'terms-ok', $4, $5)`, [randomUUID(), STORE, "b".repeat(64), decision.grant_id, decision.audit_id]), (error: unknown) => (error as { code?: string }).code !== undefined, "forged decision");
      await admin.query("SET session_replication_role = replica");
      await assert.rejects(admin.query(`INSERT INTO vynvori_support.remedy_terms_versions(terms_version, policy_version, allowed_kinds, consent_required_kinds, terms_ref, created_by) VALUES ('forged','pol-1',ARRAY['monetary_refund'],ARRAY[]::text[],'r','x')`), /written only by their command functions/, "ENABLE ALWAYS: replica mode does not silence the guard");
      await admin.query("SET session_replication_role = origin");
      // the definer, as the function owner outside its function, still hits the check trigger: a second remedy row for this case violates the unique key, and a state other than authorized violates the CHECK.
      await assert.rejects(admin.query(`SET LOCAL ROLE ${q(roles.definer)}`).then(() => admin.query(`INSERT INTO vynvori_support.remedy_execution_states(case_id, remedy_decision_id, seq, status, audit_id) VALUES ($1, $2, 2, 'executed', $3)`, [c.caseId, decision.remedy_decision_id, decision.audit_id])), (error: unknown) => (error as { code?: string }).code !== undefined);
      await admin.query("RESET ROLE").catch(() => undefined);
    });

    // ---- 0009 remedies hardening (SA8 follow-up): each fix is proven against the real database as the restricted runtime role ----------------
    let termsSeq = 0;
    /** Puts a fresh remedy terms version in force (all three kinds; no consent required) under the support policy that is in force, creating one when none is. */
    const ensureTerms = async () => {
      const inForce = (await admin.query("SELECT vynvori_support.support_policy_in_force(clock_timestamp()) AS r")).rows[0].r as { inForce: boolean; policy?: { policyVersion: string } };
      let policyVersion = inForce.inForce ? inForce.policy!.policyVersion : "";
      if (!policyVersion) { policyVersion = "pol-h-" + ++termsSeq; await policy(policyVersion); }
      const version = "terms-h-" + ++termsSeq;
      await terms(version, policyVersion, ["credit_adjustment", "monetary_refund", "replacement_service"], []);
      assert.equal((await admin.query("SELECT vynvori_support.support_remedy_terms_in_force(clock_timestamp()) AS r")).rows[0].r.termsVersion, version);
      return version;
    };
    const sleep = (ms: number) => new Promise<"blocked">(resolve => setTimeout(() => resolve("blocked"), ms));
    /** "blocked" when the promise is still pending after the delay (a lock holder is still holding), else "done". */
    const stillPending = (promise: Promise<unknown>, ms = 600) => Promise.race([promise.then(() => "done" as const, () => "done" as const), sleep(ms)]);

    await t.test("0009 refund bound: the command and the table refuse a refund above 2^53 - 1; the largest representable amount is stored and read back exactly", async () => {
      await ensureTerms();
      const c = await remedyCase();
      const call = (units: string) => runtime.query("SELECT vynvori_support.support_remedy_authorize($1,$2,$3,$4,'monetary_refund',$5,$6,3,'pkg-1','f','n','c',NULL,'line-1',$7,'USD',NULL,NULL,$8,600,NULL) AS r",
        [staff.fin, c.caseId, STORE, randomUUID(), "scope-r-" + c.caseId.slice(0, 8), key("rf"), units, step()]);
      await assert.rejects(call("9007199254740992"), sqlCode("22023"), "above 2^53 - 1 is refused");
      assert.equal((await admin.query("SELECT count(*)::int n FROM vynvori_support.remedy_decisions WHERE case_id = $1", [c.caseId])).rows[0].n, 0, "nothing was written");
      const ok = (await call("9007199254740991")).rows[0].r as { ok: boolean };
      assert.equal(ok.ok, true, JSON.stringify(ok));
      assert.equal((await admin.query("SELECT refund_minor_units::text AS v FROM vynvori_support.remedy_decisions WHERE case_id = $1", [c.caseId])).rows[0].v, "9007199254740991");
      const view = await readRemedyForStaff(runtime, { actorProfileId: staff.fin, caseId: c.caseId, storefrontId: STORE });
      assert.ok(view.ok && view.remedy.decision?.refundMinorUnits === Number.MAX_SAFE_INTEGER, JSON.stringify(view));
      assert.match((await admin.query("SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'remedy_decisions_refund_units' AND conrelid = 'vynvori_support.remedy_decisions'::regclass")).rows[0].d, /9007199254740991/, "the table itself carries the bound");
    });

    await t.test("0009 concurrent reuse across cases: the same scope and key, or the same decision id, committed meanwhile for ANOTHER case answers IDEMPOTENCY_CONFLICT, never a raw error", async () => {
      await ensureTerms();
      for (const variant of ["scope-and-key", "decision-id"] as const) {
        const a = await remedyCase(), b = await remedyCase();
        const shared = { remedyDecisionId: randomUUID(), idempotencyScope: "scope-x-" + randomUUID().slice(0, 8), idempotencyKey: key("xk") };
        const holder = await wide.connect();
        try {
          await holder.query("BEGIN");
          const first = await authorize(holder as unknown as Pool, a, shared);
          assert.ok(first.ok, JSON.stringify(first));
          // Case B cannot see A's uncommitted row, so it passes every lookup and blocks on the unique index until A commits.
          const pending = authorize(wide, b, variant === "scope-and-key" ? { idempotencyScope: shared.idempotencyScope, idempotencyKey: shared.idempotencyKey } : { remedyDecisionId: shared.remedyDecisionId });
          assert.equal(await stillPending(pending), "blocked", "the second call is waiting on the first");
          await holder.query("COMMIT");
          assert.deepEqual(await pending, { ok: false, code: "IDEMPOTENCY_CONFLICT" }, variant);
        } finally { await holder.query("ROLLBACK").catch(() => undefined); holder.release(); }
        assert.equal((await admin.query("SELECT count(*)::int n FROM vynvori_support.remedy_decisions WHERE case_id = $1", [a.caseId])).rows[0].n, 1, "the first decision stands");
        assert.equal((await admin.query("SELECT count(*)::int n FROM vynvori_support.remedy_decisions WHERE case_id = $1", [b.caseId])).rows[0].n, 0, "the second wrote nothing");
        assert.equal((await admin.query("SELECT count(*)::int n FROM vynvori_support.remedy_execution_states WHERE case_id = $1", [b.caseId])).rows[0].n, 0);
        assert.equal((await lastAudit(b.caseId))?.decision, "allow", "the staff gate's audit row of the refused command stays");
      }
    });

    await t.test("0009 terms lock: a withdrawal that has not committed holds authorizations back, and the authorization then reads it; an authorization in flight holds a withdrawal back", async () => {
      const v1 = await ensureTerms();
      const c1 = await remedyCase();
      await admin.query("BEGIN");
      try {
        await admin.query("SELECT vynvori_support.support_remedy_terms_decide($1,$2,'withdraw','founder-synthetic','founder_decision')", [randomUUID(), v1]);
        const pending = authorize(wide, c1);
        assert.equal(await stillPending(pending), "blocked", "the authorization waits for the withdrawal to commit");
        await admin.query("COMMIT");
        assert.deepEqual(await pending, { ok: false, code: "TERMS_NOT_APPROVED" }, "and then reads the withdrawal instead of the stale terms");
      } finally { await admin.query("ROLLBACK").catch(() => undefined); }
      assert.equal((await admin.query("SELECT count(*)::int n FROM vynvori_support.remedy_decisions WHERE case_id = $1", [c1.caseId])).rows[0].n, 0);
      // The other direction: an authorization that is in flight finishes first; a withdrawal started meanwhile waits and is stamped after it.
      const v2 = await ensureTerms();
      const c2 = await remedyCase();
      const holder = await wide.connect();
      let withdrawal: Promise<unknown> | undefined;
      // The withdrawal is a founder-side command the runtime role may not execute: it runs on its own superuser connection.
      const spareUrl = new URL(supportTarget.url as string); spareUrl.pathname = "/" + (await admin.query("SELECT current_database() AS d")).rows[0].d;
      const spare = new Client({ connectionString: spareUrl.toString() }); await spare.connect();
      try {
        await holder.query("BEGIN");
        const done = await authorize(holder as unknown as Pool, c2);
        assert.ok(done.ok, JSON.stringify(done));
        withdrawal = spare.query("SELECT vynvori_support.support_remedy_terms_decide($1,$2,'withdraw','founder-synthetic','founder_decision')", [randomUUID(), v2]).catch(error => error);
        assert.equal(await stillPending(withdrawal), "blocked", "the withdrawal waits for the authorization to finish");
        await holder.query("COMMIT");
        await withdrawal;
      } finally { await holder.query("ROLLBACK").catch(() => undefined); holder.release(); await spare.end().catch(() => undefined); }
      const rows = (await admin.query("SELECT a.action, a.decided_at >= d.created_at AS after FROM vynvori_support.remedy_terms_approvals a, vynvori_support.remedy_decisions d WHERE d.case_id = $1 AND a.terms_version = $2 ORDER BY a.approval_seq DESC LIMIT 1", [c2.caseId, v2])).rows[0];
      assert.deepEqual(rows, { action: "withdraw", after: true }, "the withdrawal is stamped after the decision it waited for");
    });

    await t.test("0009 bounded wait and isolation: a stalled terms command makes an authorization fail with UNAVAILABLE after about 3 s and write nothing; a non-READ-COMMITTED transaction is refused", async () => {
      await ensureTerms();
      const c = await remedyCase();
      const holder = await wide.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT pg_advisory_xact_lock(742110, 8)");
        const started = Date.now();
        const result = await authorize(runtime, c);
        const waited = Date.now() - started;
        assert.deepEqual(result, { ok: false, code: "UNAVAILABLE" });
        assert.ok(waited >= 2500 && waited < 8000, "the wait is bounded at about 3 s: " + waited);
        await holder.query("ROLLBACK");
        assert.equal((await admin.query("SELECT count(*)::int n FROM vynvori_support.remedy_decisions WHERE case_id = $1", [c.caseId])).rows[0].n, 0, "nothing was written");
        assert.ok((await authorize(runtime, c)).ok, "and the same command succeeds once the lock is free (the timeout was local to the failed call)");
      } finally { await holder.query("ROLLBACK").catch(() => undefined); holder.release(); }
      const c2 = await remedyCase();
      const rr = await wide.connect();
      try {
        await rr.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        await assert.rejects(rr.query("SELECT vynvori_support.support_remedy_authorize($1,$2,$3,$4,'credit_adjustment',$5,$6,3,'pkg-1','f','n','c',5,NULL,NULL,NULL,NULL,NULL,$7,600,NULL) AS r",
          [staff.fin, c2.caseId, STORE, randomUUID(), "scope-rr-" + c2.caseId.slice(0, 8), key("rr"), step()]), sqlCode("25000"));
      } finally { await rr.query("ROLLBACK").catch(() => undefined); rr.release(); }
      assert.equal((await admin.query("SELECT count(*)::int n FROM vynvori_support.remedy_decisions WHERE case_id = $1", [c2.caseId])).rows[0].n, 0);
    });

    await t.test("0009 dry-run cap: the staff read returns the 1000 newest dry runs of a case, oldest first within them", async () => {
      await ensureTerms();
      const c = await remedyCase();
      const decisionId = randomUUID();
      assert.ok((await authorize(runtime, c, { remedyDecisionId: decisionId })).ok);
      const total = 1004;
      for (let start = 0; start < total; start += 6) {
        const batch = Array.from({ length: Math.min(6, total - start) }, () => dryRunRemedy(wide, { actorProfileId: staff.fin, caseId: c.caseId, storefrontId: STORE, remedyDecisionId: decisionId, commandKey: key("dr"), stepUpAt: step() }, CONFIG));
        for (const result of await Promise.all(batch)) assert.ok(result.ok, JSON.stringify(result));
      }
      assert.equal((await admin.query("SELECT count(*)::int n FROM vynvori_support.remedy_dry_runs WHERE case_id = $1", [c.caseId])).rows[0].n, total);
      const view = await readRemedyForStaff(runtime, { actorProfileId: staff.fin, caseId: c.caseId, storefrontId: STORE });
      assert.ok(view.ok, JSON.stringify(view));
      const listed = view.remedy.dryRuns.map(run => run.dryRunId);
      const expected = (await admin.query("SELECT dry_run_id FROM (SELECT dry_run_id, created_at FROM vynvori_support.remedy_dry_runs WHERE case_id = $1 ORDER BY created_at DESC, dry_run_id LIMIT 1000) x ORDER BY created_at, dry_run_id", [c.caseId])).rows.map(row => row.dry_run_id as string);
      assert.equal(listed.length, 1000);
      assert.deepEqual(listed, expected, "exactly the newest 1000, ascending");
      const oldest = (await admin.query("SELECT dry_run_id FROM vynvori_support.remedy_dry_runs WHERE case_id = $1 ORDER BY created_at, dry_run_id LIMIT 4", [c.caseId])).rows.map(row => row.dry_run_id as string);
      assert.ok(oldest.every(id => !listed.includes(id)), "the four oldest are not returned");
    });

    await t.test("rollback with data: refuses while remedy rows exist and while a later migration is applied; nothing is dropped and the rule stays", async () => {
      await assert.rejects(admin.query(ROLLBACK()), /later support migration is applied/);
      await admin.query(read("../support-migrations/rollback/0010_rate_limits.down.sql") + "\n" + read("../support-migrations/rollback/0009_remedies_hardening.down.sql") + "\n" + read("../support-migrations/rollback/0008_quarantine_releases.down.sql"));
      await assert.rejects(admin.query(ROLLBACK()), /remedy records exist/);
      assert.ok((await admin.query("SELECT count(*)::int n FROM vynvori_support.remedy_decisions")).rows[0].n > 0, "rows survived the refused rollback");
      assert.equal((await admin.query("SELECT count(*)::int n FROM vynvori_support_migrations.applied WHERE file = '0007_remedies.sql'")).rows[0].n, 1, "the journal row stays");
      assert.match((await admin.query("SELECT pg_get_functiondef('vynvori_support.support_case_transition(uuid,uuid,text,text,integer,text,text,text)'::regprocedure) AS d")).rows[0].d, /USE_RECONCILIATION/);
    });
  } finally {
    await Promise.all(pools.map(pool => pool.end().catch(() => undefined)));
    await dropCaseRoles(admin, roles).catch(() => undefined);
    await admin.end().catch(() => undefined);
    await dropSupport("remedies").catch(() => undefined);
  }
});

test("SA8 rollback of an empty 0007 restores the 0003 transition, removes every remedy object and the journal row, and re-applying brings the rule back (Postgres)", { skip: supportTarget.skip }, async () => {
  assert.ok(supportTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M8A_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const admin: Client = await freshSupport("remedies");
  try {
    const definition = async () => (await admin.query("SELECT pg_get_functiondef('vynvori_support.support_case_transition(uuid,uuid,text,text,integer,text,text,text)'::regprocedure) AS d")).rows[0].d as string;
    assert.match(await definition(), /USE_RECONCILIATION/);
    await admin.query(read("../support-migrations/rollback/0010_rate_limits.down.sql") + "\n" + read("../support-migrations/rollback/0009_remedies_hardening.down.sql") + "\n" + read("../support-migrations/rollback/0008_quarantine_releases.down.sql"));
    await admin.query(ROLLBACK());
    assert.doesNotMatch(await definition(), /USE_RECONCILIATION/, "the 0003 body is back");
    const left = (await admin.query(`SELECT (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support' AND p.proname LIKE 'support_remedy_%')::int f,
      (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'vynvori_support' AND c.relname LIKE 'remedy_%')::int t,
      (SELECT count(*) FROM vynvori_support_migrations.applied WHERE file = '0007_remedies.sql')::int j`)).rows[0];
    assert.deepEqual(left, { f: 0, t: 0, j: 0 });
    const plan = (await import("../src/support-migrations")).supportMigrationPlan();
    const { applySupportMigrations } = await import("../src/support-migrations");
    const database = (await admin.query("SELECT current_database() AS d")).rows[0].d as string;
    await applySupportMigrations(admin, { database, role: "synthetic", planSha256: plan.digest });
    assert.match(await definition(), /USE_RECONCILIATION/, "re-applied");
    assert.equal((await admin.query("SELECT count(*)::int n FROM vynvori_support_migrations.applied WHERE file = '0007_remedies.sql'")).rows[0].n, 1);
  } finally {
    await admin.end().catch(() => undefined);
    await dropSupport("remedies").catch(() => undefined);
  }
});

test("SA8 hardening rollback of 0009 restores the 0007 constraint and function bodies, keeps 0007 and its rows, removes only its own journal row, and re-applying brings the hardening back (Postgres)", { skip: supportTarget.skip }, async () => {
  assert.ok(supportTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M8A_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const admin: Client = await freshSupport("remedies");
  try {
    const def = async (signature: string) => (await admin.query("SELECT pg_get_functiondef($1::regprocedure) AS d", [signature])).rows[0].d as string;
    const constraint = async () => (await admin.query("SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'remedy_decisions_refund_units' AND conrelid = 'vynvori_support.remedy_decisions'::regclass")).rows[0].d as string;
    const staffGet = "vynvori_support.support_remedy_staff_get(uuid,uuid,text,text)";
    const termsDecide = "vynvori_support.support_remedy_terms_decide(uuid,text,text,text,text)";
    assert.match(await constraint(), /9007199254740991/);
    assert.match(await def(staffGet), /LIMIT 1000/);
    assert.match(await def(termsDecide), /pg_advisory_xact_lock\(742110, 8\)/);
    const journal = async (file: string) => (await admin.query("SELECT count(*)::int n FROM vynvori_support_migrations.applied WHERE file = $1", [file])).rows[0].n as number;
    assert.equal(await journal("0009_remedies_hardening.sql"), 1);
    await admin.query(read("../support-migrations/rollback/0010_rate_limits.down.sql")); // 0010 sits above 0009
    await admin.query(DOWN9());
    assert.doesNotMatch(await constraint(), /9007199254740991/, "the 0007 bound is back");
    assert.doesNotMatch(await def(staffGet), /LIMIT 1000/);
    assert.doesNotMatch(await def(termsDecide), /pg_advisory_xact_lock/);
    assert.equal(await journal("0009_remedies_hardening.sql"), 0);
    assert.equal(await journal("0007_remedies.sql"), 1, "0007 stays applied");
    assert.match(await def("vynvori_support.support_case_transition(uuid,uuid,text,text,integer,text,text,text)"), /USE_RECONCILIATION/, "the kind rule stays");
    await assert.rejects(admin.query(DOWN9()), /0009_remedies_hardening is not applied/, "a second rollback refuses");
    const { applySupportMigrations, supportMigrationPlan } = await import("../src/support-migrations");
    const database = (await admin.query("SELECT current_database() AS d")).rows[0].d as string;
    await applySupportMigrations(admin, { database, role: "synthetic", planSha256: supportMigrationPlan().digest });
    assert.match(await constraint(), /9007199254740991/, "re-applied");
    assert.match(await def(staffGet), /LIMIT 1000/);
    assert.equal(await journal("0009_remedies_hardening.sql"), 1);
  } finally {
    await admin.end().catch(() => undefined);
    await dropSupport("remedies").catch(() => undefined);
  }
});
