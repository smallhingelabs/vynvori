import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { applyLedgerMigrations, ledgerMigrationPlan, LedgerMigrationError } from "../src/ledger-migrations";
import { assertDisposableTarget, assertServerIsDisposableSynthetic, databaseFor, dropLedger, freshLedger, ledgerPool, ledgerTarget, resolveLedgerTestUrl, POOL_CAPS, poolBudget } from "./ledger-fixture";

const planDir = new URL("../ledger-migrations", import.meta.url).pathname;
const code = (c: string) => (e: unknown) => e instanceof LedgerMigrationError && e.code === c;

test("ledger plan loads, pins the reviewed SQL and lists 0001 (schema only), 0002 (wallet + ledger), 0003 (quotes), 0004 (promo claims), 0005 (reservations) then 0006 (settlement + vendor-cost evidence) then 0007 (refinement slots) then 0008 (definer commands) then 0009 (close and delivery evidence) then 0010 (promo event command kinds) then 0011 (definer promo commands) then 0012 (attested hold resolution) then 0013 (reopen after hold release; every trigger ENABLE ALWAYS)", () => {
  const plan = ledgerMigrationPlan();
  assert.deepEqual(plan.migrations.map(m => m.file), ["0001_ledger_schema.sql", "0002_wallet_ledger.sql", "0003_quotes.sql", "0004_promo_claims.sql", "0005_reservations.sql", "0006_vendor_cost_evidence.sql", "0007_refinement_slots.sql", "0008_definer_commands.sql", "0009_close_delivery_evidence.sql", "0010_promo_event_command_kinds.sql", "0011_definer_promo_commands.sql", "0012_hold_resolution.sql", "0013_reopen_and_enable_always.sql"]);
  assert.match(plan.digest, /^[a-f0-9]{64}$/); assert.deepEqual(plan.plan.requires, ["vynvori_identity"]);
});

// Golden digests: ANY change to plan.json or the pinned SQL forces a visible edit here (the planSha256 argument alone is circular).
const GOLDEN_PLAN_JSON_SHA256 = "d08a09b83f90af3ed810da7091b4a185de43eb0e97c7372b484f38aaf550409b";
const GOLDEN_0001_SQL_SHA256 = "a8273f3fac59de2d0c2f1a661a852d22b9a360c9d9c83e672bd7f0d25d74ef4e";
const GOLDEN_0002_SQL_SHA256 = "28a6d0e3727bf8c8cd20d98586d2f2564cb57df31412cd655c150e720ea2ea82";
const GOLDEN_0003_SQL_SHA256 = "f32217a8a099728e5956a2166cf6ecc163cb2ea12af4511879fd0e282ba46159";
const GOLDEN_0004_SQL_SHA256 = "0ceee68eb748af0ed0ddb86558bb652900c15f64fe6a8185a6de358e31dba397";
const GOLDEN_0005_SQL_SHA256 = "07948d4f934cdee709da3b7cded3d36919185075991594f6f3e112f2eb8e1ddf";
const GOLDEN_0006_SQL_SHA256 = "2eb40569cc4a5cf3d226dca3a8bf63c393999b4ffd087e9411900cba59c8267a";
const GOLDEN_0007_SQL_SHA256 = "f0ca7b72f280b507e68accab25eaa3b712fe0bfca389ace965b01d1d9df06cfb";
const GOLDEN_0008_SQL_SHA256 = "c92f5f439267aafad451daf4221233289c41d0b9292eb2f17b9b0c72ee21d4c5";
const GOLDEN_0009_SQL_SHA256 = "ea59fccf89dfe1abf4e54aa37b098ea776375ed0ff656f098133ab91f057c1dd";
const GOLDEN_0010_SQL_SHA256 = "1dd0658e1894db4504835ef8cbc8b24696ae7a793831a01f7bf4158532674df0";
const GOLDEN_0011_SQL_SHA256 = "2f783f7f9ea06ef50350ead34e0933c993fdd3d945f4a9957df3737e164fe58d";
const GOLDEN_0012_SQL_SHA256 = "9ee09a89c2cc9f3a43d37dadb1d43f763d9844583a24c680265c854a5f09621f";
const GOLDEN_0013_SQL_SHA256 = "cef4239b0c66de9e2ea3789623abd92c40356ad0cd88d4e708b49a8a3c20be60";
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
test("golden digests pin plan.json, 0001, 0002, 0003, 0004, 0005, 0006, 0007, 0008, 0009, 0010, 0011, 0012 and 0013 independently of the loader", () => {
  assert.equal(sha(join(planDir, "plan.json")), GOLDEN_PLAN_JSON_SHA256);
  assert.equal(sha(join(planDir, "0001_ledger_schema.sql")), GOLDEN_0001_SQL_SHA256);
  assert.equal(ledgerMigrationPlan().digest, GOLDEN_PLAN_JSON_SHA256);
  assert.equal(ledgerMigrationPlan().migrations[0]!.sha256, GOLDEN_0001_SQL_SHA256);
  assert.equal(sha(join(planDir, "0002_wallet_ledger.sql")), GOLDEN_0002_SQL_SHA256);
  assert.equal(ledgerMigrationPlan().migrations[1]!.sha256, GOLDEN_0002_SQL_SHA256);
  assert.equal(sha(join(planDir, "0003_quotes.sql")), GOLDEN_0003_SQL_SHA256);
  assert.equal(ledgerMigrationPlan().migrations[2]!.sha256, GOLDEN_0003_SQL_SHA256);
  assert.equal(sha(join(planDir, "0004_promo_claims.sql")), GOLDEN_0004_SQL_SHA256);
  assert.equal(ledgerMigrationPlan().migrations[3]!.sha256, GOLDEN_0004_SQL_SHA256);
  assert.equal(sha(join(planDir, "0005_reservations.sql")), GOLDEN_0005_SQL_SHA256);
  assert.equal(ledgerMigrationPlan().migrations[4]!.sha256, GOLDEN_0005_SQL_SHA256);
  assert.equal(sha(join(planDir, "0006_vendor_cost_evidence.sql")), GOLDEN_0006_SQL_SHA256);
  assert.equal(ledgerMigrationPlan().migrations[5]!.sha256, GOLDEN_0006_SQL_SHA256);
  assert.equal(sha(join(planDir, "0007_refinement_slots.sql")), GOLDEN_0007_SQL_SHA256);
  assert.equal(ledgerMigrationPlan().migrations[6]!.sha256, GOLDEN_0007_SQL_SHA256);
  assert.equal(sha(join(planDir, "0008_definer_commands.sql")), GOLDEN_0008_SQL_SHA256);
  assert.equal(ledgerMigrationPlan().migrations[7]!.sha256, GOLDEN_0008_SQL_SHA256);
  assert.equal(sha(join(planDir, "0009_close_delivery_evidence.sql")), GOLDEN_0009_SQL_SHA256);
  assert.equal(ledgerMigrationPlan().migrations[8]!.sha256, GOLDEN_0009_SQL_SHA256);
  assert.equal(sha(join(planDir, "0010_promo_event_command_kinds.sql")), GOLDEN_0010_SQL_SHA256);
  assert.equal(ledgerMigrationPlan().migrations[9]!.sha256, GOLDEN_0010_SQL_SHA256);
  assert.equal(sha(join(planDir, "0011_definer_promo_commands.sql")), GOLDEN_0011_SQL_SHA256);
  assert.equal(ledgerMigrationPlan().migrations[10]!.sha256, GOLDEN_0011_SQL_SHA256);
  assert.equal(sha(join(planDir, "0012_hold_resolution.sql")), GOLDEN_0012_SQL_SHA256);
  assert.equal(ledgerMigrationPlan().migrations[11]!.sha256, GOLDEN_0012_SQL_SHA256);
  assert.equal(sha(join(planDir, "0013_reopen_and_enable_always.sql")), GOLDEN_0013_SQL_SHA256);
  assert.equal(ledgerMigrationPlan().migrations[12]!.sha256, GOLDEN_0013_SQL_SHA256);
});

test("0007 is additive: ledger-schema objects only; exactly two new SECURITY DEFINER apply functions; the only DROP is S5's package-immutable trigger; function-level REVOKE only; no grants, roles, owners, ALTERs, identity alteration or Medusa", () => {
  const original = readFileSync(join(planDir, "0007_refinement_slots.sql"), "utf8").replace(/--.*$/gm, "");
  const sql = original.replace(/'[^']*'/g, "''");
  const pure = ["vynvori_ledger.ledger_package_edge_allowed(text,text)", "vynvori_ledger.refinement_slot_edge_allowed(text,text)"];
  const revokes = [...sql.matchAll(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+(vynvori_ledger\.\w+)\(([a-z, ]*)\)\s+FROM\s+PUBLIC\s*;/gi)].map(m => m[1]! + "(" + m[2]!.replace(/\s+/g, "") + ")");
  const functions = [...sql.matchAll(/CREATE\s+FUNCTION\s+(vynvori_ledger\.\w+)\(([^)]*)\)/gi)].map(m => m[1]! + "(" + m[2]!.split(",").map(a => a.trim().split(/\s+/).pop()).filter(Boolean).join(",") + ")");
  assert.equal(functions.length, 11, "0007 adds exactly eleven functions (two pure edge functions, nine trigger functions)");
  assert.deepEqual([...revokes].sort(), functions.filter(f => !pure.includes(f)).sort(), "every trigger function is revoked from PUBLIC, nothing else is; the pure edge functions are the documented exception (a CHECK calls them as the invoker)");
  const rest = sql.replace(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+vynvori_ledger\.\w+\([a-z, ]*\)\s+FROM\s+PUBLIC\s*;/gi, "");
  assert.doesNotMatch(rest, /\b(GRANT|REVOKE|ALTER|OWNER\s+TO|CREATE\s+(SCHEMA|ROLE|EXTENSION|USER)|DELETE\s+FROM|medusa|CASCADE)\b/i, "no grant, role, owner, ALTER, delete or Medusa reference in a migration");
  assert.doesNotMatch(rest, /^\s*TRUNCATE\b/im, "TRUNCATE appears only as a trigger event");
  assert.deepEqual([...rest.matchAll(/\bDROP\b[^;]*;/gi)].map(m => m[0].replace(/\s+/g, " ")), ["DROP TRIGGER ledger_packages_immutable ON vynvori_ledger.ledger_packages;"], "the single DROP replaces S5's every-UPDATE-rejected package trigger");
  assert.deepEqual([...rest.matchAll(/INSERT\s+INTO\s+([\w.]+)/gi)].map(m => m[1]), ["vynvori_ledger.refinement_slots"], "the only INSERT is the package-open definer creating the two slots; no ledger entry, no seed row");
  const definers = [...rest.matchAll(/CREATE\s+FUNCTION\s+(vynvori_ledger\.\w+)\(\)[^$]*SECURITY\s+DEFINER/gi)].map(m => m[1]);
  assert.deepEqual(definers.sort(), ["vynvori_ledger.ledger_package_events_apply", "vynvori_ledger.refinement_slot_events_apply"], "exactly the two apply functions are SECURITY DEFINER");
  assert.equal([...rest.matchAll(/SECURITY\s+DEFINER/gi)].length, 2);
  for (const fn of rest.matchAll(/CREATE\s+FUNCTION[^$]*?AS\s+\$fn\$/gi)) assert.match(fn[0], /SET\s+search_path\s*=\s*pg_catalog,\s*pg_temp\s+AS/i, "every function pins search_path, pg_temp last");
  assert.doesNotMatch(rest, /\bEXECUTE\s+(format|'|\$)/i, "no dynamic SQL");
  assert.doesNotMatch(original, /regrole/i, "no identifier-parsing role cast");
  for (const match of sql.matchAll(/CREATE\s+(?:TABLE|FUNCTION|(?:UNIQUE\s+)?INDEX)\s+([\w.]+)/gi)) assert.match(match[1]!, /^vynvori_ledger\.|^refinement_slots_(operation|delivered)_unique$/, "every created object lives in vynvori_ledger");
  assert.doesNotMatch(sql, /vynvori_identity/, "0007 does not reference the identity schema at all");
  for (const match of sql.matchAll(/REFERENCES\s+(\S+?)\s*\(/g)) assert.match(match[1]!, /^vynvori_ledger\./);
  assert.equal([...original.matchAll(/fired from an unexpected context/g)].length, 9, "every trigger function verifies what fired it");
  for (const apply of ["ledger_package_events_apply", "refinement_slot_events_apply"]) assert.match(original, new RegExp("pg_get_userbyid\\(\\(SELECT p\\.proowner FROM pg_catalog\\.pg_proc p WHERE p\\.oid = pg_catalog\\.to_regprocedure\\('vynvori_ledger\\." + apply + "\\(\\)'\\)\\)\\)"), `a guard follows the owner of ${apply}(), compared by name`);
  assert.doesNotMatch(original, /approved_expiry/, "no expiry cause");
  const down = readFileSync(join(planDir, "rollback/0007_refinement_slots.down.sql"), "utf8").replace(/--.*$/gm, "");
  assert.doesNotMatch(down.replace(/'[^']*'/g, "''"), /\b(CASCADE|TRUNCATE|GRANT|DELETE\s+FROM\s+vynvori_ledger\.)/i);
  assert.match(down, /CREATE TRIGGER ledger_packages_immutable BEFORE UPDATE OR DELETE ON vynvori_ledger\.ledger_packages FOR EACH ROW EXECUTE FUNCTION vynvori_ledger\.reject_mutation\(\)/, "the rollback restores S5's trigger");
  assert.doesNotMatch(down, /DROP FUNCTION vynvori_ledger\.reject_mutation/, "0002's reject_mutation() is owned by 0002 and never dropped here");
});


test("0008 is additive: ledger-schema functions and two triggers only; exactly five new SECURITY DEFINER command functions; every function revoked from PUBLIC; no grants, roles, owners, ALTERs, DROPs, deletes, dynamic SQL or identity alteration", () => {
  const original = readFileSync(join(planDir, "0008_definer_commands.sql"), "utf8").replace(/--.*$/gm, "");
  const sql = original.replace(/'[^']*'/g, "''");
  const revokes = [...sql.matchAll(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+(vynvori_ledger\.\w+)\(([a-z, ]*)\)\s+FROM\s+PUBLIC\s*;/gi)].map(m => m[1]! + "(" + m[2]!.replace(/\s+/g, "") + ")");
  const functions = [...sql.matchAll(/CREATE\s+FUNCTION\s+(vynvori_ledger\.\w+)\(([^)]*)\)/gi)].map(m => m[1]! + "(" + m[2]!.split(",").map(a => a.trim().split(/\s+/).pop()).filter(Boolean).join(",") + ")");
  assert.equal(functions.length, 9, "0008 adds exactly nine functions (five definer commands, two invoker helpers, two trigger functions)");
  assert.deepEqual([...revokes].sort(), [...functions].sort(), "every function is revoked from PUBLIC and nothing else is");
  const rest = sql.replace(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+vynvori_ledger\.\w+\([a-z, ]*\)\s+FROM\s+PUBLIC\s*;/gi, "");
  assert.doesNotMatch(rest, /\b(GRANT|REVOKE|ALTER|DROP|OWNER\s+TO|CREATE\s+(SCHEMA|ROLE|EXTENSION|USER|TABLE|INDEX)|DELETE\s+FROM|TRUNCATE\s+TABLE|medusa|CASCADE)\b/i, "no grant, role, owner, ALTER, DROP, delete, table DDL or Medusa reference in a migration");
  assert.doesNotMatch(rest, /\bEXECUTE\s+(format|'|\$)/i, "no dynamic SQL");
  assert.doesNotMatch(original, /regrole/i, "no identifier-parsing role cast");
  assert.doesNotMatch(sql, /vynvori_identity/, "0008 does not reference the identity schema at all");
  assert.equal([...rest.matchAll(/SECURITY\s+DEFINER/gi)].length, 5, "exactly the five command functions are SECURITY DEFINER");
  const definers = [...rest.matchAll(/CREATE\s+FUNCTION\s+(vynvori_ledger\.\w+)\([^$]*?SECURITY\s+DEFINER/gi)].map(m => m[1]);
  assert.deepEqual(definers.sort(), ["vynvori_ledger.ledger_command_authorize", "vynvori_ledger.ledger_command_dispatch", "vynvori_ledger.ledger_command_hold", "vynvori_ledger.ledger_command_release", "vynvori_ledger.ledger_command_settle"]);
  for (const fn of rest.matchAll(/CREATE\s+FUNCTION[^$]*?AS\s+\$fn\$/gi)) assert.match(fn[0], /SET\s+search_path\s*=\s*pg_catalog,\s*pg_temp\s+AS/i, "every function pins search_path, pg_temp last");
  assert.deepEqual([...rest.matchAll(/CREATE\s+TRIGGER\s+(\w+)\s+(BEFORE\s+\w+)\s+ON\s+([\w.]+)/gi)].map(m => `${m[1]} ${m[2]} ${m[3]}`), ["ledger_commands_definer_kinds_guard BEFORE INSERT vynvori_ledger.ledger_commands", "credit_reservations_workflow_ref_guard BEFORE UPDATE vynvori_ledger.credit_reservations"]);
  for (const match of sql.matchAll(/CREATE\s+FUNCTION\s+([\w.]+)/gi)) assert.match(match[1]!, /^vynvori_ledger\./, "every created function lives in vynvori_ledger");
  assert.deepEqual([...rest.matchAll(/INSERT\s+INTO\s+([\w.]+)/gi)].map(m => m[1]).sort(), ["vynvori_ledger.credit_reservations", "vynvori_ledger.ledger_authorizations", "vynvori_ledger.ledger_commands", "vynvori_ledger.ledger_entries", "vynvori_ledger.ledger_entries", "vynvori_ledger.ledger_entries", "vynvori_ledger.ledger_entries", "vynvori_ledger.ledger_packages"], "inserts exist only inside the command functions; no seed row");
  const down = readFileSync(join(planDir, "rollback/0008_definer_commands.down.sql"), "utf8").replace(/--.*$/gm, "");
  assert.doesNotMatch(down.replace(/'[^']*'/g, "''"), /\b(CASCADE|TRUNCATE|GRANT|DELETE\s+FROM\s+vynvori_ledger\.)/i);
  assert.equal([...down.matchAll(/DROP\s+FUNCTION\s+/gi)].length, 9, "the rollback drops exactly nine functions");
  assert.equal([...down.matchAll(/DROP\s+TRIGGER\s+/gi)].length, 2, "and exactly two triggers");
});

test("0009 is additive: one insert-only table, five functions (exactly two SECURITY DEFINER commands), three guard triggers, and the one ALTER adds a nullable column with its constraints; every function revoked from PUBLIC; no grants, roles, owners, DROPs, deletes, dynamic SQL or Medusa", () => {
  const original = readFileSync(join(planDir, "0009_close_delivery_evidence.sql"), "utf8").replace(/--.*$/gm, "");
  const sql = original.replace(/'[^']*'/g, "''");
  const revokes = [...sql.matchAll(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+(vynvori_ledger\.\w+)\(([a-z, ]*)\)\s+FROM\s+PUBLIC\s*;/gi)].map(m => m[1]! + "(" + m[2]!.replace(/\s+/g, "") + ")");
  const functions = [...sql.matchAll(/CREATE\s+FUNCTION\s+(vynvori_ledger\.\w+)\(([^)]*)\)/gi)].map(m => m[1]! + "(" + m[2]!.split(",").map(a => a.trim().split(/\s+/).pop()).filter(Boolean).join(",") + ")");
  assert.equal(functions.length, 5, "0009 adds exactly five functions (two definer commands, three trigger functions)");
  assert.deepEqual([...revokes].sort(), [...functions].sort(), "every function is revoked from PUBLIC and nothing else is");
  const rest = sql.replace(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+vynvori_ledger\.\w+\([a-z, ]*\)\s+FROM\s+PUBLIC\s*;/gi, "");
  assert.doesNotMatch(rest, /\b(GRANT|REVOKE|DROP|OWNER\s+TO|CREATE\s+(SCHEMA|ROLE|EXTENSION|USER)|DELETE\s+FROM|TRUNCATE\s+TABLE|medusa|CASCADE)\b/i, "no grant, role, owner, DROP, delete or Medusa reference in a migration");
  assert.doesNotMatch(rest, /\bEXECUTE\s+(format|'|\$)/i, "no dynamic SQL");
  assert.doesNotMatch(original, /regrole/i, "no identifier-parsing role cast");
  assert.deepEqual([...rest.matchAll(/CREATE\s+TABLE\s+([\w.]+)/gi)].map(m => m[1]), ["vynvori_ledger.ledger_evidence_records"], "exactly one new table");
  assert.deepEqual([...rest.matchAll(/ALTER\s+TABLE\s+([\w.]+)\s+(ADD\s+COLUMN|ADD\s+CONSTRAINT)\s+(\w+)/gi)].map(m => `${m[1]} ${m[2]!.replace(/\s+/g, " ")} ${m[3]}`), [
    "vynvori_ledger.ledger_package_events ADD COLUMN close_request_evidence_id", "vynvori_ledger.ledger_package_events ADD CONSTRAINT ledger_package_events_close_request_fk",
    "vynvori_ledger.ledger_package_events ADD CONSTRAINT ledger_package_events_close_request_unique", "vynvori_ledger.ledger_package_events ADD CONSTRAINT ledger_package_events_close_request_shape"], "the only ALTERs add one nullable column and its constraints");
  assert.equal([...rest.matchAll(/\bALTER\b/gi)].length, 5, "no other ALTER (the fifth is the conditional VALIDATE CONSTRAINT of the new check)");
  assert.match(rest, /ALTER TABLE vynvori_ledger\.ledger_package_events VALIDATE CONSTRAINT ledger_package_events_close_request_shape;/, "the new check is validated when no older row violates it");
  assert.match(rest, /ADD COLUMN close_request_evidence_id uuid NULL;/, "the column is nullable with no default");
  assert.match(rest, /ledger_package_events_close_request_shape\s+CHECK \([^;]*\) NOT VALID;/, "the new check is NOT VALID so older rows are not rewritten or re-checked");
  assert.equal([...rest.matchAll(/SECURITY\s+DEFINER/gi)].length, 2, "exactly the two evidence command functions are SECURITY DEFINER");
  const definers = [...rest.matchAll(/CREATE\s+FUNCTION\s+(vynvori_ledger\.\w+)\([^$]*?SECURITY\s+DEFINER/gi)].map(m => m[1]);
  assert.deepEqual(definers.sort(), ["vynvori_ledger.ledger_command_record_close_request", "vynvori_ledger.ledger_command_record_delivery"]);
  for (const fn of rest.matchAll(/CREATE\s+FUNCTION[^$]*?AS\s+\$fn\$/gi)) assert.match(fn[0], /SET\s+search_path\s*=\s*pg_catalog,\s*pg_temp\s+AS/i, "every function pins search_path, pg_temp last");
  assert.deepEqual([...rest.matchAll(/CREATE\s+(?:CONSTRAINT\s+)?TRIGGER\s+(\w+)\s+((?:BEFORE|AFTER)\s+[\w ]+?)\s+ON\s+([\w.]+)/gi)].map(m => `${m[1]} ${m[2]} ${m[3]}`), [
    "ledger_evidence_records_immutable BEFORE UPDATE OR DELETE vynvori_ledger.ledger_evidence_records", "ledger_evidence_records_no_truncate BEFORE TRUNCATE vynvori_ledger.ledger_evidence_records",
    "ledger_evidence_records_guard BEFORE INSERT vynvori_ledger.ledger_evidence_records", "ledger_commands_evidence_kinds_guard BEFORE INSERT vynvori_ledger.ledger_commands",
    "ledger_package_events_evidence_bind BEFORE INSERT vynvori_ledger.ledger_package_events"]);
  for (const match of sql.matchAll(/CREATE\s+FUNCTION\s+([\w.]+)/gi)) assert.match(match[1]!, /^vynvori_ledger\./, "every created function lives in vynvori_ledger");
  assert.deepEqual([...rest.matchAll(/INSERT\s+INTO\s+([\w.]+)/gi)].map(m => m[1]).sort(), ["vynvori_ledger.ledger_evidence_records", "vynvori_ledger.ledger_evidence_records"], "inserts exist only inside the two commands, into the evidence table; no seed row");
  assert.equal([...original.matchAll(/fired from an unexpected context/g)].length, 3, "every trigger function verifies what fired it");
  const down = readFileSync(join(planDir, "rollback/0009_close_delivery_evidence.down.sql"), "utf8").replace(/--.*$/gm, "");
  assert.doesNotMatch(down.replace(/'[^']*'/g, "''"), /\b(CASCADE|TRUNCATE|GRANT|DELETE\s+FROM\s+vynvori_ledger\.)/i);
  assert.equal([...down.matchAll(/DROP\s+FUNCTION\s+/gi)].length, 5, "the rollback drops exactly five functions");
  assert.equal([...down.matchAll(/DROP\s+TRIGGER\s+/gi)].length, 2, "two triggers on existing tables (the table's own triggers go with it)");
  assert.equal([...down.matchAll(/DROP\s+TABLE\s+/gi)].length, 1);
  assert.equal([...down.matchAll(/DROP\s+COLUMN\s+/gi)].length, 1);
});
test("0010 is additive: exactly one invoker-rights trigger function and one BEFORE INSERT trigger on promo_claim_events; revoked from PUBLIC; no table, column, constraint, grant, role, owner, DROP, delete, insert, dynamic SQL, SECURITY DEFINER or Medusa; the rollback only drops those two objects and the journal row", () => {
  const original = readFileSync(join(planDir, "0010_promo_event_command_kinds.sql"), "utf8").replace(/--.*$/gm, "");
  const sql = original.replace(/'[^']*'/g, "''");
  const revokes = [...sql.matchAll(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+(vynvori_ledger\.\w+)\(([a-z, ]*)\)\s+FROM\s+PUBLIC\s*;/gi)].map(m => m[1]! + "(" + m[2]!.replace(/\s+/g, "") + ")");
  const functions = [...sql.matchAll(/CREATE\s+FUNCTION\s+(vynvori_ledger\.\w+)\(([^)]*)\)/gi)].map(m => m[1]! + "(" + m[2]!.split(",").map(a => a.trim().split(/\s+/).pop()).filter(Boolean).join(",") + ")");
  assert.deepEqual(functions, ["vynvori_ledger.promo_claim_events_command_kind_bind()"], "0010 adds exactly one function");
  assert.deepEqual(revokes, functions, "the function is revoked from PUBLIC and nothing else is");
  const rest = sql.replace(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+vynvori_ledger\.\w+\([a-z, ]*\)\s+FROM\s+PUBLIC\s*;/gi, "");
  assert.doesNotMatch(rest, /\b(GRANT|REVOKE|DROP|ALTER|OWNER\s+TO|CREATE\s+(SCHEMA|ROLE|EXTENSION|USER|TABLE|INDEX)|INSERT\s+INTO|UPDATE\s+vynvori|DELETE\s+FROM|TRUNCATE\s+TABLE|medusa|CASCADE|vynvori_identity)\b/i, "no grant, role, owner, DDL on tables, seed row, delete, identity or Medusa reference in a migration");
  assert.doesNotMatch(rest, /\bEXECUTE\s+(format|'|\$)/i, "no dynamic SQL");
  assert.doesNotMatch(original, /regrole|SECURITY\s+DEFINER/i, "an invoker-rights guard: no definer, no identifier-parsing role cast");
  assert.match(rest, /SET\s+search_path\s*=\s*pg_catalog,\s*pg_temp\s+AS/i, "the function pins search_path, pg_temp last");
  assert.deepEqual([...rest.matchAll(/CREATE\s+(?:CONSTRAINT\s+)?TRIGGER\s+(\w+)\s+((?:BEFORE|AFTER)\s+[\w ]+?)\s+ON\s+([\w.]+)/gi)].map(m => `${m[1]} ${m[2]} ${m[3]}`), ["promo_claim_events_command_kind_bind BEFORE INSERT vynvori_ledger.promo_claim_events"]);
  assert.equal([...original.matchAll(/fired from an unexpected context/g)].length, 1, "the trigger function verifies what fired it");
  const down = readFileSync(join(planDir, "rollback/0010_promo_event_command_kinds.down.sql"), "utf8").replace(/--.*$/gm, "").replace(/'[^']*'/g, "''");
  assert.doesNotMatch(down, /\b(CASCADE|TRUNCATE|GRANT|INSERT|UPDATE|ALTER|DROP\s+TABLE|DROP\s+COLUMN|DELETE\s+FROM\s+vynvori_ledger\.)/i, "the rollback never touches a ledger row, table or column");
  assert.equal([...down.matchAll(/DROP\s+FUNCTION\s+/gi)].length, 1, "the rollback drops exactly one function");
  assert.equal([...down.matchAll(/DROP\s+TRIGGER\s+/gi)].length, 1, "and exactly one trigger");
  assert.deepEqual([...down.matchAll(/DELETE\s+FROM\s+([\w.]+)/gi)].map(m => m[1]), ["vynvori_ledger_migrations.applied"], "the only delete is the journal row");
});
test("0013 is a tightening only: one restated invoker-rights function (the 0007 body with one predicate widened) and one catalog-driven ENABLE ALWAYS loop; no new object, grant, role, owner, row change or Medusa; the rollback restores 0007 verbatim and the default firing mode and changes no row", () => {
  const raw = readFileSync(join(planDir, "0013_reopen_and_enable_always.sql"), "utf8");
  const original = raw.replace(/--.*$/gm, "");
  const sql = original.replace(/'[^']*'/g, "''");
  assert.deepEqual([...sql.matchAll(/CREATE\s+OR\s+REPLACE\s+FUNCTION\s+(vynvori_ledger\.\w+)\(/gi)].map(m => m[1]), ["vynvori_ledger.ledger_package_events_bind"], "restates exactly one function");
  assert.doesNotMatch(sql, /CREATE\s+(?!OR\s+REPLACE\s+FUNCTION)(FUNCTION|TABLE|INDEX|UNIQUE|TRIGGER|SCHEMA|ROLE|EXTENSION|USER|CONSTRAINT)/i, "creates no new object");
  const rest = sql.replace(/CREATE\s+OR\s+REPLACE\s+FUNCTION[\s\S]*?\$fn\$;/i, "");
  assert.doesNotMatch(rest, /\b(GRANT|REVOKE|OWNER\s+TO|DROP|DELETE|INSERT|UPDATE|TRUNCATE|medusa|CASCADE|regrole|DISABLE|session_replication_role)\b/i, "no grant, role, owner, row change, drop or Medusa reference");
  assert.equal([...original.matchAll(/ENABLE\s+ALWAYS\s+TRIGGER/gi)].length, 1, "one ENABLE ALWAYS statement, run for every trigger the catalog lists");
  assert.equal([...rest.matchAll(/\bEXECUTE\b/gi)].length, 1, "the one dynamic statement is that loop");
  assert.match(original, /g\.tgisinternal/, "internal (foreign key) triggers are never touched");
  assert.match(original, /to_regnamespace\('vynvori_ledger'\)/, "only the ledger schema");
  const s7 = functionBody(readFileSync(join(planDir, "0007_refinement_slots.sql"), "utf8"), "ledger_package_events_bind");
  const widened = "e.entry_kind IN ('release', 'hold_release')";
  assert.ok(raw.includes(widened) && !s7.includes(widened));
  assert.equal(functionBody(raw, "ledger_package_events_bind").replace(widened, "e.entry_kind = 'release'").replace(/\s*-- 0013:[^\n]*/, ""), s7, "the ONLY change from the 0007 body is the widened predicate (and one comment)");
  assert.match(raw, /CREATE OR REPLACE FUNCTION vynvori_ledger\.ledger_package_events_bind\(\) RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS \$fn\$/, "invoker rights, search_path pinned, pg_temp last");
  const downRaw = readFileSync(join(planDir, "rollback/0013_reopen_and_enable_always.down.sql"), "utf8");
  const down = downRaw.replace(/--.*$/gm, "").replace(/\$fn\$[\s\S]*?\$fn\$/g, "$fn$$fn$").replace(/'[^']*'/g, "''");
  assert.doesNotMatch(down, /\b(CASCADE|TRUNCATE\s+TABLE|GRANT|INSERT|UPDATE\s+vynvori_ledger|DROP|DISABLE|DELETE\s+FROM\s+vynvori_ledger\.)/i, "the rollback never removes or changes a ledger row, grants or drops");
  assert.deepEqual([...down.matchAll(/DELETE\s+FROM\s+([\w.]+)/gi)].map(m => m[1]), ["vynvori_ledger_migrations.applied"], "the only delete is the journal row");
  assert.equal(functionBody(downRaw, "ledger_package_events_bind"), s7, "the rollback restores the body verbatim from 0007");
  assert.equal([...downRaw.replace(/--.*$/gm, "").matchAll(/ENABLE\s+TRIGGER/gi)].length, 1, "and the default firing mode, once, for every trigger the catalog lists");
});
test("0012 is additive: one table, one index, two SECURITY DEFINER attested commands, three invoker-rights guards and three restated 0006 functions; every new function revoked from PUBLIC and pinned; the only ALTERs replace the two ledger_entries CHECKs; no grant, role, owner, row removal, dynamic SQL, regrole or Medusa; the rollback restores the 0006 bodies verbatim and removes only 0012's objects", () => {
  const original = readFileSync(join(planDir, "0012_hold_resolution.sql"), "utf8").replace(/--.*$/gm, "");
  const sql = original.replace(/'[^']*'/g, "''");
  assert.deepEqual([...sql.matchAll(/CREATE\s+FUNCTION\s+(vynvori_ledger\.\w+)\(/gi)].map(m => m[1]).sort(), ["vynvori_ledger.ledger_command_record_promo_decision", "vynvori_ledger.ledger_command_resolve_hold", "vynvori_ledger.ledger_commands_resolution_kinds_guard",
    "vynvori_ledger.ledger_hold_resolutions_guard", "vynvori_ledger.promo_claim_events_reconciliation_bind"], "0012 creates exactly five functions");
  assert.deepEqual([...sql.matchAll(/CREATE\s+OR\s+REPLACE\s+FUNCTION\s+(vynvori_ledger\.\w+)\(/gi)].map(m => m[1]).sort(), S6_REPLACED.map(n => `vynvori_ledger.${n}`).sort(), "and restates exactly the three 0006 functions");
  const revokes = [...sql.matchAll(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+(vynvori_ledger\.\w+)\([a-z, ]*\)\s+FROM\s+PUBLIC\s*;/gi)].map(m => m[1]);
  assert.equal(new Set(revokes).size, 8, "every one of the eight functions is revoked from PUBLIC");
  const rest = sql.replace(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+vynvori_ledger\.\w+\([a-z, ]*\)\s+FROM\s+PUBLIC\s*;/gi, "");
  assert.doesNotMatch(rest, /\b(GRANT|REVOKE|OWNER\s+TO|CREATE\s+(SCHEMA|ROLE|EXTENSION|USER)|DELETE\s+FROM|medusa|CASCADE|session_replication_role|DISABLE\s+TRIGGER|vendor_cost|regrole)\b/i, "no grant, role, owner, delete, Medusa, vendor cost or identifier-parsing cast");
  assert.doesNotMatch(rest, /\bEXECUTE\s+(format|'|\$)/i, "no dynamic SQL");
  assert.doesNotMatch(rest, /^\s*TRUNCATE\b/im, "TRUNCATE appears only as a trigger event");
  assert.deepEqual([...rest.matchAll(/ALTER\s+TABLE\s+[^;]*?(?:DROP|ADD)\s+CONSTRAINT\s+\w+/gi)].map(m => m[0].replace(/\s+/g, " ")), [
    "ALTER TABLE vynvori_ledger.ledger_entries DROP CONSTRAINT ledger_entries_kind", "ALTER TABLE vynvori_ledger.ledger_entries ADD CONSTRAINT ledger_entries_kind",
    "ALTER TABLE vynvori_ledger.ledger_entries DROP CONSTRAINT ledger_entries_sign_shape", "ALTER TABLE vynvori_ledger.ledger_entries ADD CONSTRAINT ledger_entries_sign_shape"], "the only ALTERs replace 0002's two CHECK constraints (strict supersets)");
  assert.equal([...rest.matchAll(/\bALTER\s+/gi)].length, 4);
  assert.equal([...rest.matchAll(/\bDROP\b/gi)].length, 2, "the only DROPs are the two replaced constraints");
  assert.deepEqual([...rest.matchAll(/CREATE\s+TABLE\s+([\w.]+)/gi)].map(m => m[1]), ["vynvori_ledger.ledger_hold_resolutions"], "exactly one new table");
  assert.deepEqual([...rest.matchAll(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+(\w+)/gi)].map(m => m[1]), ["ledger_entries_one_hold_resolution_per_reservation"], "exactly one new index");
  assert.deepEqual([...rest.matchAll(/INSERT\s+INTO\s+([\w.]+)/gi)].map(m => m[1]).sort(), ["vynvori_ledger.ledger_entries", "vynvori_ledger.ledger_hold_resolutions", "vynvori_ledger.ledger_hold_resolutions"], "the only INSERTs are the resolution rows and the one hold_settle/hold_release entry, written by the two definers");
  assert.equal([...rest.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION[^$]*?SECURITY\s+DEFINER/gi)].length, 3, "exactly three SECURITY DEFINER functions: the two commands and the restated reservation apply function");
  assert.match(rest, /CREATE\s+OR\s+REPLACE\s+FUNCTION\s+vynvori_ledger\.ledger_entries_apply_to_reservation\(\)[^$]*SECURITY\s+DEFINER\s+SET\s+search_path\s*=\s*pg_catalog,\s*pg_temp\s+AS/i);
  for (const fn of rest.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION[^$]*?AS\s+\$fn\$/gi)) assert.match(fn[0], /SET\s+search_path\s*=\s*pg_catalog,\s*pg_temp\s+AS/i, "every function pins search_path");
  assert.deepEqual([...rest.matchAll(/CREATE\s+TRIGGER\s+(\w+)/gi)].map(m => m[1]).sort(), ["ledger_commands_resolution_kinds_guard", "ledger_hold_resolutions_guard", "ledger_hold_resolutions_immutable", "ledger_hold_resolutions_no_truncate", "promo_claim_events_reconciliation_bind"], "five triggers");
  assert.doesNotMatch(original, /ledger_command_promo_outcome/, "the 0011 promo outcome definer is NOT replaced (the database trigger enforces the decision citation instead)");
  // Each restated body only ADDS to its 0006 counterpart: no 0006 refusal message disappears.
  const s6 = readFileSync(join(planDir, "0006_vendor_cost_evidence.sql"), "utf8");
  for (const name of S6_REPLACED) for (const message of functionBody(s6, name).matchAll(/RAISE EXCEPTION '([^']+)'/g)) assert.ok(functionBody(original, name).includes(message[1]!), `${name} keeps "${message[1]}"`);
  for (const name of S6_REPLACED) assert.match(functionBody(original, name), /pg_trigger_depth\(\)|fired from an unexpected context/, `${name} keeps verifying what fired it`);
  const downRaw = readFileSync(join(planDir, "rollback/0012_hold_resolution.down.sql"), "utf8");
  const down = downRaw.replace(/--.*$/gm, "").replace(/\$fn\$[\s\S]*?\$fn\$/g, "$fn$$fn$").replace(/'[^']*'/g, "''"); // the restored 0006 bodies are checked verbatim below, not here
  assert.doesNotMatch(down, /\b(CASCADE|TRUNCATE|GRANT|INSERT|DELETE\s+FROM\s+vynvori_ledger\.|UPDATE\s+vynvori_ledger\.)/i, "the rollback never removes or changes a ledger row, grants or cascades");
  assert.equal([...down.matchAll(/DROP\s+FUNCTION\s+/gi)].length, 5, "the rollback removes exactly five functions");
  assert.equal([...down.matchAll(/DROP\s+TABLE\s+/gi)].length, 1);
  for (const name of S6_REPLACED) assert.equal(functionBody(downRaw, name), functionBody(s6, name), `the rollback restores ${name} verbatim from 0006`);
  assert.match(downRaw, /ledger_entries_kind CHECK \(entry_kind IN \('grant','reserve','release','settle','hold'\)\)/, "and 0002's kind constraint");
});

test("0011 is additive: exactly two SECURITY DEFINER promo commands and three invoker-rights guard functions with three BEFORE INSERT triggers; every function revoked from PUBLIC and pinned; no grant, role, owner, ALTER, DROP, delete, update, dynamic SQL or Medusa; only the promo tables are inserted; the rollback drops only those objects and the journal row", () => {
  const original = readFileSync(join(planDir, "0011_definer_promo_commands.sql"), "utf8").replace(/--.*$/gm, "");
  const sql = original.replace(/'[^']*'/g, "''");
  const revokes = [...sql.matchAll(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+(vynvori_ledger\.\w+)\(([a-z, ]*)\)\s+FROM\s+PUBLIC\s*;/gi)].map(m => m[1]! + "(" + m[2]!.replace(/\s+/g, "") + ")");
  const functions = [...sql.matchAll(/CREATE\s+FUNCTION\s+(vynvori_ledger\.\w+)\(([^)]*)\)/gi)].map(m => m[1]! + "(" + m[2]!.split(",").map(a => a.trim().split(/\s+/).pop()).filter(Boolean).join(",") + ")");
  assert.deepEqual([...functions].sort(), ["vynvori_ledger.ledger_command_promo_claim(uuid,text,text)", "vynvori_ledger.ledger_command_promo_outcome(uuid,text,uuid,text,text,text,text,boolean,boolean)",
    "vynvori_ledger.ledger_commands_promo_kinds_guard()", "vynvori_ledger.promo_claim_events_definer_guard()", "vynvori_ledger.promo_claims_definer_guard()"], "0011 adds exactly five functions");
  assert.deepEqual([...revokes].sort(), [...functions].sort(), "every function is revoked from PUBLIC and nothing else is");
  const rest = sql.replace(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+vynvori_ledger\.\w+\([a-z, ]*\)\s+FROM\s+PUBLIC\s*;/gi, "");
  assert.doesNotMatch(rest, /\b(GRANT|REVOKE|ALTER|DROP|OWNER\s+TO|CREATE\s+(SCHEMA|ROLE|EXTENSION|USER|TABLE|INDEX)|DELETE\s+FROM|UPDATE\s+vynvori|TRUNCATE\s+TABLE|medusa|CASCADE)\b/i, "no grant, role, owner, ALTER, DROP, delete, update, table DDL or Medusa reference in a migration");
  assert.doesNotMatch(rest, /\bEXECUTE\s+(format|'|\$)/i, "no dynamic SQL");
  assert.doesNotMatch(original, /regrole/i, "no identifier-parsing role cast");
  assert.deepEqual([...rest.matchAll(/vynvori_identity\.\w+/g)].map(m => m[0]), ["vynvori_identity.profiles"], "the identity schema is read once (the claimant's issuer and subject) and never altered");
  assert.equal([...rest.matchAll(/SECURITY\s+DEFINER/gi)].length, 2, "exactly the two command functions are SECURITY DEFINER");
  assert.deepEqual([...rest.matchAll(/CREATE\s+FUNCTION\s+(vynvori_ledger\.\w+)\([^$]*?SECURITY\s+DEFINER/gi)].map(m => m[1]).sort(), ["vynvori_ledger.ledger_command_promo_claim", "vynvori_ledger.ledger_command_promo_outcome"]);
  for (const fn of rest.matchAll(/CREATE\s+FUNCTION[^$]*?AS\s+\$fn\$/gi)) assert.match(fn[0], /SET\s+search_path\s*=\s*pg_catalog,\s*pg_temp\s+AS/i, "every function pins search_path, pg_temp last");
  assert.deepEqual([...rest.matchAll(/CREATE\s+TRIGGER\s+(\w+)\s+(BEFORE\s+\w+)\s+ON\s+([\w.]+)/gi)].map(m => `${m[1]} ${m[2]} ${m[3]}`),
    ["ledger_commands_promo_kinds_guard BEFORE INSERT vynvori_ledger.ledger_commands", "promo_claims_definer_guard BEFORE INSERT vynvori_ledger.promo_claims", "promo_claim_events_definer_guard BEFORE INSERT vynvori_ledger.promo_claim_events"]);
  assert.equal([...original.matchAll(/fired from an unexpected context/g)].length, 3, "each of the three guard functions verifies what fired it");
  for (const match of sql.matchAll(/CREATE\s+FUNCTION\s+([\w.]+)/gi)) assert.match(match[1]!, /^vynvori_ledger\./, "every created function lives in vynvori_ledger");
  assert.deepEqual([...rest.matchAll(/INSERT\s+INTO\s+([\w.]+)/gi)].map(m => m[1]).sort(), ["vynvori_ledger.promo_claim_events", "vynvori_ledger.promo_claim_events", "vynvori_ledger.promo_claims"], "inserts exist only inside the command functions and only into the promo tables (the command row goes through the 0008 helper); no seed row");
  assert.equal([...rest.matchAll(/ledger_command_begin\(/g)].length, 2, "both commands take the wallet lock first through the 0008 helper");
  const down = readFileSync(join(planDir, "rollback/0011_definer_promo_commands.down.sql"), "utf8").replace(/--.*$/gm, "").replace(/'[^']*'/g, "''");
  assert.doesNotMatch(down, /\b(CASCADE|TRUNCATE|GRANT|INSERT|UPDATE|ALTER|DROP\s+TABLE|DROP\s+COLUMN|DELETE\s+FROM\s+vynvori_ledger\.)/i, "the rollback never touches a ledger row, table or column");
  assert.equal([...down.matchAll(/DROP\s+FUNCTION\s+/gi)].length, 5, "the rollback drops exactly five functions");
  assert.equal([...down.matchAll(/DROP\s+TRIGGER\s+/gi)].length, 3, "and exactly three triggers");
  assert.deepEqual([...down.matchAll(/DELETE\s+FROM\s+([\w.]+)/gi)].map(m => m[1]), ["vynvori_ledger_migrations.applied"], "the only delete is the journal row");
});
test("plan validation: requires must be exactly the identity schema; files unique and strictly increasing", () => {
  const variant = (mutate: (plan: Record<string, unknown>) => void) => {
    const dir = mkdtempSync(join(tmpdir(), "ledger-plan-")); cpSync(planDir, dir, { recursive: true });
    const plan = JSON.parse(readFileSync(join(dir, "plan.json"), "utf8")); mutate(plan); writeFileSync(join(dir, "plan.json"), JSON.stringify(plan));
    cpSync(join(dir, "0001_ledger_schema.sql"), join(dir, "0002_second_step.sql"));
    return dir;
  };
  const entry = (file: string) => ({ file, sha256: GOLDEN_0001_SQL_SHA256 });
  assert.ok(ledgerMigrationPlan(variant(() => undefined)), "baseline copy loads");
  for (const requires of [[], ["vynvori_identity", "extra"], ["other"], "vynvori_identity"]) assert.throws(() => ledgerMigrationPlan(variant(p => { p["requires"] = requires; })), code("PLAN_INVALID"), JSON.stringify(requires));
  assert.throws(() => ledgerMigrationPlan(variant(p => { p["migrations"] = [entry("0001_ledger_schema.sql"), entry("0001_ledger_schema.sql")]; })), code("PLAN_INVALID"), "duplicate");
  assert.throws(() => ledgerMigrationPlan(variant(p => { p["migrations"] = [entry("0002_second_step.sql"), entry("0001_ledger_schema.sql")]; })), code("PLAN_INVALID"), "decreasing");
  assert.ok(ledgerMigrationPlan(variant(p => { p["migrations"] = [entry("0001_ledger_schema.sql"), entry("0002_second_step.sql")]; })).migrations.length === 2, "increasing is accepted");
});

test("tampered SQL, plan or file name is PLAN_INVALID", () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-plan-")); cpSync(planDir, dir, { recursive: true });
  writeFileSync(join(dir, "0001_ledger_schema.sql"), readFileSync(join(dir, "0001_ledger_schema.sql"), "utf8") + "\nCREATE TABLE vynvori_ledger.x();");
  assert.throws(() => ledgerMigrationPlan(dir), code("PLAN_INVALID"));
  const other = mkdtempSync(join(tmpdir(), "ledger-plan-")); cpSync(planDir, other, { recursive: true });
  const raw = JSON.parse(readFileSync(join(other, "plan.json"), "utf8")); raw.purpose = "other";
  writeFileSync(join(other, "plan.json"), JSON.stringify(raw)); assert.throws(() => ledgerMigrationPlan(other), code("PLAN_INVALID"));
  raw.purpose = "vynvori-credit-ledger"; raw.migrations[0].file = "../0001_ledger_schema.sql";
  writeFileSync(join(other, "plan.json"), JSON.stringify(raw)); assert.throws(() => ledgerMigrationPlan(other), code("PLAN_INVALID"));
  assert.throws(() => ledgerMigrationPlan(mkdtempSync(join(tmpdir(), "ledger-empty-"))), code("PLAN_INVALID"));
});

test("every non-allow-listed, non-loopback or non-synthetic target is TARGET_REJECTED before any statement", async () => {
  const digest = ledgerMigrationPlan().digest;
  const remote = new Client({ host: "db.example.neon.tech", ssl: true });
  const local = new Client({ host: "127.0.0.1" });
  const base = { role: "synthetic", planSha256: digest };
  for (const database of ["vynvori_creative_staging", "production", "vynvori_m3_migration_test", "vynvori_m7__test", "vynvori_m7_x_test; DROP", "vynvori_m7_UPPER_test", "vynvori_m7_x", "vynvori_m7_1abc_test", "vynvori_m7__abc_test", "vynvori_m7_ab_test", "vynvori_m7_" + "a".repeat(26) + "_test"]) {
    await assert.rejects(applyLedgerMigrations(remote, { ...base, database }), code("TARGET_REJECTED"));
    await assert.rejects(applyLedgerMigrations(local, { ...base, database }), code("TARGET_REJECTED"));
  }
  const good = databaseFor("migrations");
  await assert.rejects(applyLedgerMigrations(remote, { ...base, database: good }), code("TARGET_REJECTED"), "non-loopback host");
  await assert.rejects(applyLedgerMigrations(local, { database: good, role: "vynvori_staging_app", planSha256: digest }), code("TARGET_REJECTED"), "non-synthetic role");
  await assert.rejects(applyLedgerMigrations(local, { database: good, role: "synthetic", planSha256: "0".repeat(64) }), code("TARGET_REJECTED"), "wrong plan digest");
  await assert.rejects(applyLedgerMigrations({} as Client, { database: good, ...base }), code("TARGET_REJECTED"), "not a pg Client");
});

test("0001 is additive: schema only, no grants, drops, table DDL or identity alterations", () => {
  const sql = readFileSync(join(planDir, "0001_ledger_schema.sql"), "utf8").replace(/--.*$/gm, "");
  assert.doesNotMatch(sql, /\b(GRANT|REVOKE|DROP|TRUNCATE|ALTER|CREATE\s+(TABLE|FUNCTION|TRIGGER|ROLE|EXTENSION)|vynvori_identity)\b/i);
  assert.match(sql, /CREATE\s+SCHEMA\s+vynvori_ledger\s*;/i);
});

test("0002 is additive: ledger-schema objects only; exactly one SECURITY DEFINER; only function-level REVOKE FROM PUBLIC; no grants, roles, owners, rows, identity alteration or Medusa", () => {
  const original = readFileSync(join(planDir, "0002_wallet_ledger.sql"), "utf8").replace(/--.*$/gm, "");
  const sql = original.replace(/'[^']*'/g, "''");
  const revokes = [...sql.matchAll(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+(vynvori_ledger\.\w+\(\))\s+FROM\s+PUBLIC\s*;/gi)].map(m => m[1]!);
  const functions = [...sql.matchAll(/CREATE\s+FUNCTION\s+(vynvori_ledger\.\w+\(\))/gi)].map(m => m[1]!);
  assert.ok(functions.length >= 5);
  assert.deepEqual([...revokes].sort(), [...functions].sort(), "every created function is revoked from PUBLIC, and nothing else is revoked");
  const rest = sql.replace(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+vynvori_ledger\.\w+\(\)\s+FROM\s+PUBLIC\s*;/gi, "");
  assert.doesNotMatch(rest, /\b(GRANT|REVOKE|DROP|ALTER|OWNER\s+TO|CREATE\s+(SCHEMA|ROLE|EXTENSION|USER)|INSERT\s+INTO|DELETE\s+FROM|medusa)\b/i);
  assert.equal([...rest.matchAll(/SECURITY\s+DEFINER/gi)].length, 1, "exactly one SECURITY DEFINER function");
  assert.match(rest, /CREATE\s+FUNCTION\s+vynvori_ledger\.ledger_entries_apply_to_wallet\(\)[^$]*SECURITY\s+DEFINER\s+SET\s+search_path\s*=\s*pg_catalog,\s*pg_temp\s+AS/i, "the definer is the apply function and pins search_path with pg_temp last");
  for (const fn of rest.matchAll(/CREATE\s+FUNCTION[^$]*?AS\s+\$fn\$/gi)) assert.match(fn[0], /SET\s+search_path\s*=\s*pg_catalog,\s*pg_temp\s+AS/i, "every function pins search_path");
  assert.doesNotMatch(rest, /\bEXECUTE\s+(format|'|\$)/i, "no dynamic SQL");
  // Every created object is schema-qualified into vynvori_ledger; the identity schema is only ever the target of a foreign key.
  for (const match of sql.matchAll(/CREATE\s+(?:TABLE|FUNCTION)\s+([\w.]+)/gi)) assert.match(match[1]!, /^vynvori_ledger\./);
  for (const match of sql.matchAll(/vynvori_identity[\w.]*/g)) assert.equal(match[0], "vynvori_identity.profiles");
  for (const match of sql.matchAll(/REFERENCES\s+(\S+?)\s*\(/g)) assert.match(match[1]!, /^vynvori_(ledger|identity)\./);
  assert.match(original, /CONSTRAINT\s+ledger_entries_s2_grant_only\s+CHECK\s*\(entry_kind = 'grant'\)/, "temporary S5-droppable constraint present");
  assert.match(original, /current_user IS DISTINCT FROM pg_catalog\.pg_get_userbyid\(\(SELECT p\.proowner FROM pg_catalog\.pg_proc p WHERE p\.oid = pg_catalog\.to_regprocedure\('vynvori_ledger\.ledger_entries_apply_to_wallet\(\)'\)\)\)/, "wallet guard requires the owner of the apply FUNCTION, compared by name");
  assert.doesNotMatch(original, /regrole/i, "no identifier-parsing role cast");
  assert.equal([...original.matchAll(/fired from an unexpected context/g)].length, 5, "every trigger function verifies what fired it");
  assert.doesNotMatch(readFileSync(join(planDir, "rollback/0002_wallet_ledger.down.sql"), "utf8").replace(/--.*$/gm, ""), /\b(CASCADE|TRUNCATE|DELETE\s+FROM\s+vynvori_ledger\.)/i);
});

test("0003 is additive: ledger-schema objects only; no SECURITY DEFINER; only function-level REVOKE FROM PUBLIC; no grants, roles, owners, rows, identity alteration or Medusa", () => {
  const original = readFileSync(join(planDir, "0003_quotes.sql"), "utf8").replace(/--.*$/gm, "");
  const sql = original.replace(/'[^']*'/g, "''");
  const revokes = [...sql.matchAll(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+(vynvori_ledger\.\w+\(\))\s+FROM\s+PUBLIC\s*;/gi)].map(m => m[1]!);
  const functions = [...sql.matchAll(/CREATE\s+FUNCTION\s+(vynvori_ledger\.\w+\(\))/gi)].map(m => m[1]!);
  assert.equal(functions.length, 2, "0003 adds exactly two functions");
  assert.deepEqual([...revokes].sort(), [...functions].sort(), "every created function is revoked from PUBLIC, and nothing else is revoked");
  const rest = sql.replace(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+vynvori_ledger\.\w+\(\)\s+FROM\s+PUBLIC\s*;/gi, "");
  assert.doesNotMatch(rest, /\b(GRANT|REVOKE|DROP|ALTER|OWNER\s+TO|CREATE\s+(SCHEMA|ROLE|EXTENSION|USER)|INSERT\s+INTO|DELETE\s+FROM|medusa)\b/i);
  assert.equal([...rest.matchAll(/SECURITY\s+DEFINER/gi)].length, 0, "0003 adds no SECURITY DEFINER function (the migration set keeps exactly S2's one)");
  for (const fn of rest.matchAll(/CREATE\s+FUNCTION[^$]*?AS\s+\$fn\$/gi)) assert.match(fn[0], /SET\s+search_path\s*=\s*pg_catalog,\s*pg_temp\s+AS/i, "every function pins search_path, pg_temp last");
  assert.doesNotMatch(rest, /\bEXECUTE\s+(format|'|\$)/i, "no dynamic SQL");
  for (const match of sql.matchAll(/CREATE\s+(?:TABLE|FUNCTION)\s+([\w.]+)/gi)) assert.match(match[1]!, /^vynvori_ledger\./, "every created object is schema-qualified into vynvori_ledger");
  for (const match of sql.matchAll(/vynvori_identity[\w.]*/g)) assert.equal(match[0], "vynvori_identity.profiles", "the identity schema is only ever the target of a foreign key");
  for (const match of sql.matchAll(/REFERENCES\s+(\S+?)\s*\(/g)) assert.match(match[1]!, /^vynvori_(ledger|identity)\./);
  assert.equal([...original.matchAll(/fired from an unexpected context/g)].length, 2, "both new trigger functions verify what fired them");
  assert.doesNotMatch(readFileSync(join(planDir, "rollback/0003_quotes.down.sql"), "utf8").replace(/--.*$/gm, ""), /\b(CASCADE|TRUNCATE|DELETE\s+FROM\s+vynvori_ledger\.)/i);
});

test("0005 is additive: ledger-schema objects only; exactly one new SECURITY DEFINER (owner-checked guard); the only ALTERs swap S2's temporary kind constraint and add the reservation FK; no grants, roles, owners, rows, identity alteration or Medusa", () => {
  const original = readFileSync(join(planDir, "0005_reservations.sql"), "utf8").replace(/--.*$/gm, "");
  const sql = original.replace(/'[^']*'/g, "''");
  const revokes = [...sql.matchAll(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+(vynvori_ledger\.\w+\(\))\s+FROM\s+PUBLIC\s*;/gi)].map(m => m[1]!);
  const functions = [...sql.matchAll(/CREATE\s+FUNCTION\s+(vynvori_ledger\.\w+\(\))/gi)].map(m => m[1]!);
  assert.equal(functions.length, 9, "0005 adds exactly nine functions");
  assert.deepEqual([...revokes].sort(), [...functions].sort(), "every created function is revoked from PUBLIC, and nothing else is revoked");
  const rest = sql.replace(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+vynvori_ledger\.\w+\(\)\s+FROM\s+PUBLIC\s*;/gi, "");
  assert.doesNotMatch(rest, /\b(GRANT|REVOKE|OWNER\s+TO|CREATE\s+(SCHEMA|ROLE|EXTENSION|USER)|INSERT\s+INTO|DELETE\s+FROM|medusa|CASCADE)\b/i);
  assert.doesNotMatch(rest, /^\s*TRUNCATE\b/im, "TRUNCATE appears only as a trigger event, never as a statement");
  const alters = [...rest.matchAll(/ALTER\s+TABLE\s+[^;]+;/gi)].map(m => m[0].replace(/\s+/g, " "));
  assert.deepEqual(alters, [
    "ALTER TABLE vynvori_ledger.ledger_entries DROP CONSTRAINT ledger_entries_s2_grant_only;",
    "ALTER TABLE vynvori_ledger.ledger_entries ADD CONSTRAINT ledger_entries_s5_kinds CHECK (entry_kind IN ('', '', ''));",
    "ALTER TABLE vynvori_ledger.ledger_entries ADD CONSTRAINT ledger_entries_reservation_fk FOREIGN KEY (reservation_id, user_id) REFERENCES vynvori_ledger.credit_reservations(reservation_id, user_id) ON DELETE RESTRICT;",
  ], "the only ALTERs: drop S2's temporary constraint, add the S5 kind set, add the reservation FK");
  assert.match(original, /CONSTRAINT ledger_entries_s5_kinds CHECK \(entry_kind IN \('grant', 'reserve', 'release'\)\)/, "S5 admits grant, reserve and release only (settle and hold wait for S6)");
  assert.equal([...rest.matchAll(/\bDROP\b/gi)].length, 1, "the single DROP is S2's temporary constraint");
  assert.equal([...rest.matchAll(/SECURITY\s+DEFINER/gi)].length, 1, "exactly one new SECURITY DEFINER function");
  assert.match(rest, /CREATE\s+FUNCTION\s+vynvori_ledger\.ledger_entries_apply_to_reservation\(\)[^$]*SECURITY\s+DEFINER\s+SET\s+search_path\s*=\s*pg_catalog,\s*pg_temp\s+AS/i, "the definer is the reservation apply function and pins search_path with pg_temp last");
  for (const fn of rest.matchAll(/CREATE\s+FUNCTION[^$]*?AS\s+\$fn\$/gi)) assert.match(fn[0], /SET\s+search_path\s*=\s*pg_catalog,\s*pg_temp\s+AS/i, "every function pins search_path");
  assert.doesNotMatch(rest, /\bEXECUTE\s+(format|'|\$)/i, "no dynamic SQL");
  for (const match of sql.matchAll(/CREATE\s+(?:TABLE|FUNCTION|(?:UNIQUE\s+)?INDEX)\s+([\w.]+)/gi)) assert.match(match[1]!, /^vynvori_ledger\.|^ledger_entries_one_terminal_per_reservation$/, "every created object lives in vynvori_ledger");
  assert.doesNotMatch(sql, /vynvori_identity/, "0005 does not reference the identity schema at all");
  for (const match of sql.matchAll(/REFERENCES\s+(\S+?)\s*\(/g)) assert.match(match[1]!, /^vynvori_ledger\./);
  assert.match(original, /pg_trigger_depth\(\) <= 1 OR current_user IS DISTINCT FROM pg_catalog\.pg_get_userbyid\(\(SELECT p\.proowner FROM pg_catalog\.pg_proc p WHERE p\.oid = pg_catalog\.to_regprocedure\('vynvori_ledger\.ledger_entries_apply_to_reservation\(\)'\)\)\)/, "reservation state guard requires trigger depth AND the owner of the apply FUNCTION, compared by name");
  assert.doesNotMatch(original, /regrole/i, "no identifier-parsing role cast");
  assert.equal([...original.matchAll(/fired from an unexpected context/g)].length, 9, "every trigger function verifies what fired it");
  const down = readFileSync(join(planDir, "rollback/0005_reservations.down.sql"), "utf8").replace(/--.*$/gm, "");
  assert.doesNotMatch(down.replace(/'[^']*'/g, "''"), /\b(CASCADE|TRUNCATE|GRANT|DELETE\s+FROM\s+vynvori_ledger\.)/i);
  assert.match(down, /ADD CONSTRAINT ledger_entries_s2_grant_only CHECK \(entry_kind = 'grant'\)/, "the rollback re-adds S2's temporary constraint (ADR-0021 S2 addendum)");
  assert.doesNotMatch(down, /reject_mutation/, "0002's reject_mutation() is owned by 0002 and never dropped here");
});

/** The $fn$ body of `vynvori_ledger.<name>()` exactly as a migration file declares it (what pg_proc.prosrc stores). */
const functionBody = (sqlText: string, name: string) => {
  const match = new RegExp(`CREATE(?: OR REPLACE)? FUNCTION vynvori_ledger\\.${name}\\(\\)[^$]*AS \\$fn\\$([\\s\\S]*?)\\$fn\\$`).exec(sqlText);
  assert.ok(match, `${name} body found`);
  return match[1]!;
};
const S6_REPLACED = ["ledger_entries_bind_reservation", "ledger_entries_apply_to_reservation", "credit_reservations_update_guard"] as const;

test("0006 is additive: one new table; replaces exactly three S5 functions (no new SECURITY DEFINER, the reservation definer restated); the only ALTER drops S5's temporary kind constraint; no grants, roles, owners, rows, identity alteration or Medusa", () => {
  const original = readFileSync(join(planDir, "0006_vendor_cost_evidence.sql"), "utf8").replace(/--.*$/gm, "");
  const sql = original.replace(/'[^']*'/g, "''");
  assert.equal([...sql.matchAll(/CREATE\s+FUNCTION/gi)].length, 0, "0006 creates no new function");
  const replaced = [...sql.matchAll(/CREATE\s+OR\s+REPLACE\s+FUNCTION\s+vynvori_ledger\.(\w+)\(\)/gi)].map(m => m[1]!);
  assert.deepEqual([...replaced].sort(), [...S6_REPLACED].sort(), "exactly the three S5 functions that gain the settle/hold edges");
  const revokes = [...sql.matchAll(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+vynvori_ledger\.(\w+)\(\)\s+FROM\s+PUBLIC\s*;/gi)].map(m => m[1]!);
  assert.deepEqual([...revokes].sort(), [...S6_REPLACED].sort(), "every replaced function is revoked from PUBLIC, and nothing else is revoked");
  const rest = sql.replace(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+vynvori_ledger\.\w+\(\)\s+FROM\s+PUBLIC\s*;/gi, "");
  assert.doesNotMatch(rest, /\b(GRANT|REVOKE|OWNER\s+TO|CREATE\s+(SCHEMA|ROLE|EXTENSION|USER|INDEX)|INSERT\s+INTO|DELETE\s+FROM|UPDATE\s+vynvori_ledger\.(?!credit_reservations\s+r\s+SET\s+state\b)|medusa|CASCADE|session_replication_role|DISABLE\s+TRIGGER)\b/i);
  assert.doesNotMatch(rest, /^\s*TRUNCATE\b/im, "TRUNCATE appears only as a trigger event, never as a statement");
  const alters = [...rest.matchAll(/ALTER\s+TABLE\s+[^;]+;/gi)].map(m => m[0].replace(/\s+/g, " "));
  assert.deepEqual(alters, ["ALTER TABLE vynvori_ledger.ledger_entries DROP CONSTRAINT ledger_entries_s5_kinds;"], "the only ALTER drops S5's temporary kind constraint (the binding trigger lists the admitted kinds)");
  assert.equal([...rest.matchAll(/\bDROP\b/gi)].length, 1, "the single DROP is S5's temporary constraint");
  assert.deepEqual([...rest.matchAll(/CREATE\s+TABLE\s+([\w.]+)/gi)].map(m => m[1]), ["vynvori_ledger.vendor_cost_evidence"], "exactly one new table");
  assert.equal([...rest.matchAll(/SECURITY\s+DEFINER/gi)].length, 1, "only the existing reservation definer, restated");
  assert.match(rest, /CREATE\s+OR\s+REPLACE\s+FUNCTION\s+vynvori_ledger\.ledger_entries_apply_to_reservation\(\)[^$]*SECURITY\s+DEFINER\s+SET\s+search_path\s*=\s*pg_catalog,\s*pg_temp\s+AS/i);
  for (const fn of rest.matchAll(/CREATE\s+OR\s+REPLACE\s+FUNCTION[^$]*?AS\s+\$fn\$/gi)) assert.match(fn[0], /SET\s+search_path\s*=\s*pg_catalog,\s*pg_temp\s+AS/i, "every function pins search_path");
  assert.doesNotMatch(rest, /\bEXECUTE\s+(format|'|\$)/i, "no dynamic SQL");
  assert.doesNotMatch(sql, /vynvori_identity/, "0006 does not reference the identity schema");
  assert.doesNotMatch(sql, /\bREFERENCES\b/i, "vendor_cost_evidence has no foreign key to anything (isolation)");
  assert.match(original, /pg_trigger_depth\(\) <= 1 OR current_user IS DISTINCT FROM pg_catalog\.pg_get_userbyid\(\(SELECT p\.proowner FROM pg_catalog\.pg_proc p WHERE p\.oid = pg_catalog\.to_regprocedure\('vynvori_ledger\.ledger_entries_apply_to_reservation\(\)'\)\)\)/, "the state guard keeps trigger depth AND the apply function's owner, compared by name");
  assert.doesNotMatch(original, /regrole/i, "no identifier-parsing role cast");
  assert.equal([...original.matchAll(/fired from an unexpected context/g)].length, 3, "every replaced trigger function verifies what fired it");
  // Each body only ADDS to its S5 counterpart: no S5 refusal message disappears (the kind messages drop only the word "yet").
  const s5 = readFileSync(join(planDir, "0005_reservations.sql"), "utf8");
  for (const name of S6_REPLACED) for (const message of functionBody(s5, name).matchAll(/RAISE EXCEPTION '([^']+)'/g))
    assert.ok(functionBody(original, name).includes(message[1]!.replace(" yet", "")), `${name} keeps "${message[1]}"`);
  for (const name of S6_REPLACED) assert.doesNotMatch(functionBody(original, name), /vendor_cost/, `${name} never reads vendor-cost evidence`);
  const down = readFileSync(join(planDir, "rollback/0006_vendor_cost_evidence.down.sql"), "utf8").replace(/--.*$/gm, "");
  assert.doesNotMatch(down.replace(/'[^']*'/g, "''"), /\b(CASCADE|TRUNCATE|GRANT|DELETE\s+FROM\s+vynvori_ledger\.)/i);
  assert.match(down, /ADD CONSTRAINT ledger_entries_s5_kinds CHECK \(entry_kind IN \('grant', 'reserve', 'release'\)\)/, "the rollback re-adds S5's temporary kind constraint");
  const downRaw = readFileSync(join(planDir, "rollback/0006_vendor_cost_evidence.down.sql"), "utf8");
  for (const name of S6_REPLACED) assert.equal(functionBody(downRaw, name), functionBody(s5, name), `the rollback restores ${name} verbatim from 0005`);
  assert.doesNotMatch(down, /reject_mutation/, "0002's reject_mutation() is owned by 0002 and never dropped here");
});

test("0004 is additive: ledger-schema objects only; no SECURITY DEFINER; only function-level REVOKE FROM PUBLIC; no grants, roles, owners, rows, identity alteration or Medusa", () => {
  const original = readFileSync(join(planDir, "0004_promo_claims.sql"), "utf8").replace(/--.*$/gm, "");
  const sql = original.replace(/'[^']*'/g, "''");
  const revokes = [...sql.matchAll(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+(vynvori_ledger\.\w+)\(([a-z, ]*)\)\s+FROM\s+PUBLIC\s*;/gi)].map(m => m[1]! + "(" + m[2]!.replace(/\s+/g, "") + ")");
  const functions = [...sql.matchAll(/CREATE\s+FUNCTION\s+(vynvori_ledger\.\w+)\(([^)]*)\)/gi)].map(m => m[1]! + "(" + m[2]!.split(",").map(a => a.trim().split(/\s+/).pop()).filter(Boolean).join(",") + ")");
  assert.equal(functions.length, 5, "0004 adds exactly five functions (one pure edge function and four trigger functions)");
  assert.deepEqual([...revokes].sort(), functions.filter(f => f !== "vynvori_ledger.promo_claim_edge_allowed(text,text)").sort(), "every trigger function is revoked from PUBLIC, and nothing else is revoked; the pure edge function is the one documented exception (a CHECK calls it as the invoker)");
  const rest = sql.replace(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+vynvori_ledger\.\w+\([a-z, ]*\)\s+FROM\s+PUBLIC\s*;/gi, "");
  assert.doesNotMatch(rest, /\b(GRANT|REVOKE|DROP|ALTER|OWNER\s+TO|CREATE\s+(SCHEMA|ROLE|EXTENSION|USER)|INSERT\s+INTO|DELETE\s+FROM|medusa)\b/i);
  assert.equal([...rest.matchAll(/SECURITY\s+DEFINER/gi)].length, 0, "0004 adds no SECURITY DEFINER function (the migration set keeps exactly S2's one)");
  for (const fn of rest.matchAll(/CREATE\s+FUNCTION[^$]*?AS\s+\$fn\$/gi)) assert.match(fn[0], /SET\s+search_path\s*=\s*pg_catalog,\s*pg_temp\s+AS/i, "every function pins search_path, pg_temp last");
  assert.doesNotMatch(rest, /\bEXECUTE\s+(format|'|\$)/i, "no dynamic SQL");
  for (const match of sql.matchAll(/CREATE\s+(?:TABLE|FUNCTION)\s+([\w.]+)/gi)) assert.match(match[1]!, /^vynvori_ledger\./, "every created object is schema-qualified into vynvori_ledger");
  for (const match of sql.matchAll(/vynvori_identity[\w.]*/g)) assert.equal(match[0], "vynvori_identity.profiles", "the identity schema is only ever the target of a foreign key or a read of profiles");
  for (const match of sql.matchAll(/REFERENCES\s+(\S+?)\s*\(/g)) assert.match(match[1]!, /^vynvori_(ledger|identity)\./);
  assert.doesNotMatch(rest, /\b(wallets|ledger_entries|ledger_grant_sources|ledger_quotes|credit_reservations)\b/, "no wallet, entry, grant-source, quote or reservation object is read or written: a promo is an entitlement");
  assert.equal([...original.matchAll(/fired from an unexpected context/g)].length, 4, "all four trigger functions verify what fired them");
  assert.doesNotMatch(readFileSync(join(planDir, "rollback/0004_promo_claims.down.sql"), "utf8").replace(/--.*$/gm, ""), /\b(CASCADE|TRUNCATE|DELETE\s+FROM\s+vynvori_ledger\.)/i);
});

test("fixture decision covers URL present, absent, and absent with CI_REQUIRE_PG_TESTS=1", () => {
  assert.deepEqual(resolveLedgerTestUrl({ M7_TEST_POSTGRES_URL: "postgres://a" }), { url: "postgres://a", required: false, skip: false });
  assert.deepEqual(resolveLedgerTestUrl({ M2_CREATIVE_DATABASE_URL: "postgres://b" }).url, "postgres://b");
  assert.equal(resolveLedgerTestUrl({ M7_TEST_POSTGRES_URL: "postgres://a", M2_CREATIVE_DATABASE_URL: "postgres://b" }).url, "postgres://a");
  assert.deepEqual(resolveLedgerTestUrl({}), { url: undefined, required: false, skip: true });
  assert.deepEqual(resolveLedgerTestUrl({ CI_REQUIRE_PG_TESTS: "1" }), { url: undefined, required: true, skip: false });
  assert.equal(resolveLedgerTestUrl({ CI_REQUIRE_PG_TESTS: "true" }).required, false);
});

test("fixture refuses non-loopback, non-synthetic and non-allow-listed targets and has the D15 caps", () => {
  const name = databaseFor("migrations");
  assert.ok(assertDisposableTarget("postgres://synthetic:x@127.0.0.1:5432/postgres", name, {}));
  for (const url of ["postgres://synthetic:x@127.0.0.1/postgres", "postgres://synthetic:x@127.0.0.1:5433/postgres", "postgres://synthetic:x@127.0.0.1:6543/postgres"])
    assert.throws(() => assertDisposableTarget(url, name, {}), /non-disposable/, "explicit CI port required: " + url);
  assert.ok(assertDisposableTarget("postgres://synthetic:x@127.0.0.1:5433/postgres", name, { M7_TEST_POSTGRES_PORT_ACK: "5433" }), "explicit acknowledgement names the port");
  assert.throws(() => assertDisposableTarget("postgres://synthetic:x@127.0.0.1:5434/postgres", name, { M7_TEST_POSTGRES_PORT_ACK: "5433" }), /non-disposable/, "acknowledgement must match exactly");
  assert.throws(() => assertDisposableTarget("postgres://synthetic:x@127.0.0.1/postgres", name, { M7_TEST_POSTGRES_PORT_ACK: "" }), /non-disposable/, "no port is never acceptable");
  for (const url of ["postgres://synthetic:x@db.neon.tech/postgres", "postgres://localhost/postgres", "postgres://postgres:x@127.0.0.1/postgres", "postgres://synthetic:x@localhost/postgres"])
    assert.throws(() => assertDisposableTarget(url, name), /non-disposable/);
  for (const bad of ["vynvori_m7_other_test", "vynvori_creative_staging", "postgres"]) assert.throws(() => assertDisposableTarget("postgres://synthetic:x@127.0.0.1:5432/postgres", bad), /non-disposable/);
  const sneaky = ["?host=prod.example.com", "?user=app", "?port=5433", "?options=-c%20x", "?sslmode=require", "#frag"].map(q => "postgres://synthetic:x@127.0.0.1:5432/postgres" + q);
  for (const url of [...sneaky, "not a url with secret-password"]) assert.throws(() => assertDisposableTarget(url, name), (e: unknown) => e instanceof Error && e.message === "Refusing non-disposable database", url);
  assert.deepEqual(poolBudget(250, "concurrency"), { max: 110, degraded: false });
  assert.deepEqual(poolBudget(250, "standard"), { max: 5, degraded: false });
  assert.deepEqual(poolBudget(100, "concurrency"), { max: 97, degraded: true });
  assert.deepEqual(poolBudget(6, "standard"), { max: 3, degraded: true });
  assert.deepEqual(poolBudget(1, "standard"), { max: 1, degraded: true });
  assert.deepEqual({ ...POOL_CAPS }, { concurrency: 110, standard: 5 });
});

test("ledger migration journal: apply, replay, drift, rollback guards, up-down-up in disposable PostgreSQL", { skip: ledgerTarget.skip }, async t => {
  assert.ok(ledgerTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M7_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  let client = await freshLedger("migrations");
  const closeAll = async () => { await client.end().catch(() => undefined); await dropLedger("migrations"); };
  const plan = ledgerMigrationPlan(), expected = { database: databaseFor("migrations"), role: "synthetic", planSha256: plan.digest };
  const down1 = readFileSync(join(planDir, "rollback/0001_ledger_schema.down.sql"), "utf8");
  const down2 = readFileSync(join(planDir, "rollback/0002_wallet_ledger.down.sql"), "utf8");
  const down3 = readFileSync(join(planDir, "rollback/0003_quotes.down.sql"), "utf8");
  const down4 = readFileSync(join(planDir, "rollback/0004_promo_claims.down.sql"), "utf8");
  const down5 = readFileSync(join(planDir, "rollback/0005_reservations.down.sql"), "utf8");
  const down6 = readFileSync(join(planDir, "rollback/0006_vendor_cost_evidence.down.sql"), "utf8");
  const down7 = readFileSync(join(planDir, "rollback/0007_refinement_slots.down.sql"), "utf8");
  const down8 = readFileSync(join(planDir, "rollback/0008_definer_commands.down.sql"), "utf8");
  const down9 = readFileSync(join(planDir, "rollback/0009_close_delivery_evidence.down.sql"), "utf8");
  const down10 = readFileSync(join(planDir, "rollback/0010_promo_event_command_kinds.down.sql"), "utf8");
  const down11 = readFileSync(join(planDir, "rollback/0011_definer_promo_commands.down.sql"), "utf8");
  const down12 = readFileSync(join(planDir, "rollback/0012_hold_resolution.down.sql"), "utf8");
  const down13 = readFileSync(join(planDir, "rollback/0013_reopen_and_enable_always.down.sql"), "utf8");
  const s5Sql = readFileSync(join(planDir, "0005_reservations.sql"), "utf8");
  const schemas = async () => (await client.query("SELECT nspname FROM pg_namespace WHERE nspname LIKE 'vynvori_ledger%' ORDER BY 1")).rows.map(r => r.nspname);
  const relations = async () => (await client.query("SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='vynvori_ledger'")).rows[0].n as number;
  const functions = async () => (await client.query("SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='vynvori_ledger'")).rows[0].n as number;
  try {
    await t.test("fresh apply created the ledger schema, its tables and the journal, and registered no grant source", async () => {
      assert.deepEqual(await schemas(), ["vynvori_ledger", "vynvori_ledger_migrations"]);
      assert.ok(await relations() > 0);
      assert.deepEqual((await client.query("SELECT file, sha256 FROM vynvori_ledger_migrations.applied ORDER BY file")).rows, plan.migrations.map(m => ({ file: m.file, sha256: m.sha256 })));
      assert.equal((await client.query("SELECT count(*)::int AS n FROM vynvori_ledger.ledger_grant_sources")).rows[0].n, 0, "0002 registers no grant source");
    });
    await t.test("replay applies nothing; journal drift is HISTORY_OR_SCHEMA_DRIFT", async () => {
      assert.equal((await applyLedgerMigrations(client, expected)).applied, 0);
      await client.query("UPDATE vynvori_ledger_migrations.applied SET sha256='0'||substr(sha256,2) WHERE file='0002_wallet_ledger.sql'");
      await assert.rejects(applyLedgerMigrations(client, expected), code("HISTORY_OR_SCHEMA_DRIFT"));
      await client.query("UPDATE vynvori_ledger_migrations.applied SET sha256=$1 WHERE file='0002_wallet_ledger.sql'", [plan.migrations[1]!.sha256]);
    });
    await t.test("0013 rollback refuses while a later migration is journaled and on schema drift; it changes no row, restores the 0007 body and the default firing mode; up again re-applies exactly it and every ledger trigger is ENABLE ALWAYS", async () => {
      const state = async () => (await client.query(`SELECT
        (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.pronamespace = 'vynvori_ledger'::regnamespace AND p.proname = 'ledger_package_events_bind') AS bind,
        (SELECT coalesce(string_agg(DISTINCT t.tgenabled::text, ',' ORDER BY t.tgenabled::text), '') FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = 'vynvori_ledger'::regnamespace AND NOT t.tgisinternal) AS modes,
        (SELECT count(*)::int FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = 'vynvori_ledger'::regnamespace AND NOT t.tgisinternal) AS n,
        (SELECT count(*)::int FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = 'vynvori_ledger'::regnamespace AND t.tgisinternal AND t.tgenabled <> 'O') AS internal_changed`)).rows[0] as { bind: string; modes: string; n: number; internal_changed: number };
      const withIt = await state();
      assert.equal(withIt.modes, "A", "after 0013 every ledger trigger is ENABLE ALWAYS");
      assert.ok(withIt.n >= 77, "the whole set was enumerated (77 at 0013)");
      assert.equal(withIt.internal_changed, 0, "internal (constraint) triggers are untouched");
      await client.query("INSERT INTO vynvori_ledger_migrations.applied(file,sha256) VALUES('0014_future_step.sql', repeat('b',64))");
      await assert.rejects(client.query(down13), /later ledger migration is applied/);
      await client.query("DELETE FROM vynvori_ledger_migrations.applied WHERE file='0014_future_step.sql'");
      await client.query("BEGIN");
      try { await client.query("DROP TRIGGER ledger_package_events_bind ON vynvori_ledger.ledger_package_events"); await assert.rejects(client.query(down13), /schema drift/); } finally { await client.query("ROLLBACK"); }
      assert.deepEqual(await state(), withIt, "refused rollbacks change nothing");
      await client.query(down13);
      const without = await state();
      assert.equal(without.modes, "O", "the default firing mode is restored on every trigger");
      assert.equal(without.n, withIt.n, "no trigger was added or removed");
      assert.notEqual(without.bind, withIt.bind, "the 0007 body is back");
      assert.equal(without.bind, "ddc31d616056590c79387e25107e87c9", "byte for byte the body 0007 created (md5 of prosrc)");
      assert.deepEqual((await client.query("SELECT file FROM vynvori_ledger_migrations.applied ORDER BY file")).rows.map(r => r.file), plan.migrations.slice(0, 12).map(m => m.file));
      await assert.rejects(client.query(down13), /not applied/);
      assert.equal((await applyLedgerMigrations(client, expected)).applied, 1, "up again applies exactly 0013");
      assert.deepEqual(await state(), withIt, "the same body and firing modes as before the rollback");
      assert.equal((await applyLedgerMigrations(client, expected)).applied, 0, "replay applies nothing");
    });
    await t.test("a guard left disabled when 0013 runs is re-armed and made ENABLE ALWAYS", async () => {
      await client.query(down13);
      await client.query("ALTER TABLE vynvori_ledger.wallets DISABLE TRIGGER wallets_update_guard");
      assert.equal((await applyLedgerMigrations(client, expected)).applied, 1);
      assert.equal((await client.query("SELECT tgenabled::text AS m FROM pg_trigger WHERE tgrelid = 'vynvori_ledger.wallets'::regclass AND tgname = 'wallets_update_guard'")).rows[0].m, "A", "a disabled guard is re-armed and made ALWAYS");
      assert.equal((await client.query("SELECT count(*)::int AS n FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = 'vynvori_ledger'::regnamespace AND NOT t.tgisinternal AND t.tgenabled <> 'A'")).rows[0].n, 0);
    });
    await t.test("0012 rollback refuses while a later migration is journaled and on schema drift, and is NOT refused while no resolution exists: it changes no row (non-destructive); a command row of a resolution kind makes it refuse", async () => {
      await assert.rejects(client.query(down12), /later ledger migration is applied/, "0013 is journaled: 0012 cannot be rolled back before it");
      await client.query(down13);
      await client.query("INSERT INTO vynvori_ledger_migrations.applied(file,sha256) VALUES('0013_future_step.sql', repeat('b',64))");
      await assert.rejects(client.query(down12), /later ledger migration is applied/);
      await client.query("DELETE FROM vynvori_ledger_migrations.applied WHERE file='0013_future_step.sql'");
      for (const drop of [
        "DROP TRIGGER ledger_commands_resolution_kinds_guard ON vynvori_ledger.ledger_commands",
        "DROP TRIGGER promo_claim_events_reconciliation_bind ON vynvori_ledger.promo_claim_events",
        "DROP INDEX vynvori_ledger.ledger_entries_one_hold_resolution_per_reservation",
        "DROP FUNCTION vynvori_ledger.ledger_command_resolve_hold(uuid, text, uuid, text, uuid, text, text, text, boolean, boolean)",
        "DROP FUNCTION vynvori_ledger.ledger_command_record_promo_decision(uuid, text, uuid, text, uuid, text, text, text, boolean, boolean)",
      ]) {
        await client.query("BEGIN");
        try { await client.query(drop); await assert.rejects(client.query(down12), /schema drift/, drop); } finally { await client.query("ROLLBACK"); }
      }
      assert.equal((await client.query("SELECT to_regprocedure('vynvori_ledger.ledger_command_resolve_hold(uuid,text,uuid,text,uuid,text,text,text,boolean,boolean)') IS NULL AS gone")).rows[0].gone, false, "refused rollbacks leave the functions intact");
      // A command row of a resolution kind (inside a transaction that is rolled back, because ledger tables are append-only) makes the rollback refuse; nothing is deleted.
      const u = "00000000-0000-4000-8000-00000000c012", c1 = "00000000-0000-4000-8000-00000000c013";
      await client.query("BEGIN");
      try {
        await client.query("INSERT INTO vynvori_identity.profiles(id, issuer, subject) VALUES($1, 'https://synthetic.invalid', 'rollback-probe-0012')", [u]);
        await client.query("INSERT INTO vynvori_ledger.ledger_commands(command_id,scope,idempotency_key,request_sha256,user_id,command_kind,outcome) VALUES($1,$2,'rollback-probe-key-0012',repeat('a',64),$3,'reservation_hold_resolve','applied')", [c1, `${u}:reservation_hold_resolve`, u]);
        await assert.rejects(client.query(down12), /refusing rollback: hold resolutions exist/);
      } finally { await client.query("ROLLBACK"); }
      assert.equal((await client.query("SELECT count(*)::int AS n FROM vynvori_ledger.ledger_commands WHERE command_kind = 'reservation_hold_resolve'")).rows[0].n, 0, "the probe rolled back; the refusal deleted nothing");
    });
    await t.test("0012 down removes exactly its table, index, five functions and five triggers and nothing of 0002 to 0011, restores the three 0006 bodies and the 0002 constraints; up again re-applies exactly it", async () => {
      const names = async () => (await client.query(`SELECT
        (SELECT coalesce(string_agg(p.proname || ':' || md5(p.prosrc), ',' ORDER BY p.proname), '') FROM pg_proc p WHERE p.pronamespace = 'vynvori_ledger'::regnamespace) AS fns,
        (SELECT coalesce(string_agg(t.tgname || '@' || t.tgrelid::regclass::text, ',' ORDER BY t.tgname, t.tgrelid::regclass::text), '') FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgrelid IN (SELECT c.oid FROM pg_class c WHERE c.relnamespace = 'vynvori_ledger'::regnamespace)) AS trgs,
        (SELECT coalesce(string_agg(conname || '=' || pg_get_constraintdef(oid), ' | ' ORDER BY conname), '') FROM pg_constraint WHERE conrelid = 'vynvori_ledger.ledger_entries'::regclass AND conname IN ('ledger_entries_kind', 'ledger_entries_sign_shape')) AS cons,
        (SELECT coalesce(string_agg(c.relname, ',' ORDER BY c.relname), '') FROM pg_class c WHERE c.relnamespace = 'vynvori_ledger'::regnamespace AND c.relkind IN ('r', 'i')) AS rels`)).rows[0] as { fns: string; trgs: string; cons: string; rels: string };
      const mine = ["ledger_command_resolve_hold", "ledger_command_record_promo_decision", "ledger_hold_resolutions_guard", "ledger_commands_resolution_kinds_guard", "promo_claim_events_reconciliation_bind"];
      const withIt = await names();
      const fnNames = (s: string) => s.split(",").map(f => f.split(":")[0]!);
      for (const fn of mine) assert.ok(fnNames(withIt.fns).includes(fn), fn + " exists");
      await client.query(down12);
      const without = await names();
      assert.deepEqual(fnNames(without.fns), fnNames(withIt.fns).filter(n => !mine.includes(n)), "exactly five functions are gone");
      assert.equal(without.trgs.split(",").filter(Boolean).length, withIt.trgs.split(",").filter(Boolean).length - 5, "exactly five triggers are gone (three go with the table)");
      const gone = withIt.rels.split(",").filter(n => !without.rels.split(",").includes(n)).sort();
      assert.deepEqual(gone.filter(n => !n.startsWith("ledger_hold_resolutions")), ["ledger_entries_one_hold_resolution_per_reservation"], "the table's own relations and the one entry index are the only relations gone");
      assert.ok(gone.includes("ledger_hold_resolutions") && gone.length >= 6, "the table and its pkey and unique indexes are gone");
      assert.match(without.cons, /ledger_entries_kind=CHECK \(\(entry_kind = ANY \(ARRAY\['grant'::text, 'reserve'::text, 'release'::text, 'settle'::text, 'hold'::text\]\)\)\)/, "0002's kind constraint is restored");
      assert.doesNotMatch(without.cons, /hold_settle|hold_release/, "and its sign-shape constraint");
      assert.deepEqual((await client.query("SELECT file FROM vynvori_ledger_migrations.applied ORDER BY file")).rows.map(r => r.file), plan.migrations.slice(0, 11).map(m => m.file));
      await assert.rejects(client.query(down12), /not applied/);
      assert.equal((await applyLedgerMigrations(client, expected)).applied, 2, "up again applies 0012 and the pending 0013");
      await client.query(down13); // withIt was taken with 0013 rolled back, so compare after rolling it back again
      assert.deepEqual(await names(), withIt, "the same functions (bodies included), triggers, constraints and relations as before the rollback");
      assert.equal((await applyLedgerMigrations(client, expected)).applied, 1, "0013 applies again");
      assert.equal((await applyLedgerMigrations(client, expected)).applied, 0, "replay applies nothing");
      assert.deepEqual((await client.query("SELECT file FROM vynvori_ledger_migrations.applied ORDER BY file")).rows.map(r => r.file), plan.migrations.map(m => m.file));
    });
    await t.test("0011 rollback refuses while a later migration is journaled and while an object is missing; it is NOT refused by existing promo rows and deletes or changes none of them (non-destructive)", async () => {
      await assert.rejects(client.query(down11), /later ledger migration is applied/, "0012 is journaled: 0011 cannot be rolled back before it");
      await client.query(down13); await client.query(down12); // the 0012 tests above leave 0012 applied; the rollback order is newest first
      await client.query("INSERT INTO vynvori_ledger_migrations.applied(file,sha256) VALUES('0012_future_step.sql', repeat('b',64))");
      await assert.rejects(client.query(down11), /later ledger migration is applied/);
      await client.query("DELETE FROM vynvori_ledger_migrations.applied WHERE file='0012_future_step.sql'");
      for (const drop of [
        "DROP TRIGGER promo_claims_definer_guard ON vynvori_ledger.promo_claims",
        "DROP TRIGGER promo_claim_events_definer_guard ON vynvori_ledger.promo_claim_events",
        "DROP TRIGGER ledger_commands_promo_kinds_guard ON vynvori_ledger.ledger_commands",
        "DROP FUNCTION vynvori_ledger.ledger_command_promo_claim(uuid, text, text)",
        "DROP FUNCTION vynvori_ledger.ledger_command_promo_outcome(uuid, text, uuid, text, text, text, text, boolean, boolean)",
      ]) {
        await client.query("BEGIN");
        try { await client.query(drop); await assert.rejects(client.query(down11), /schema drift/, drop); } finally { await client.query("ROLLBACK"); }
      }
      assert.equal((await client.query("SELECT to_regprocedure('vynvori_ledger.ledger_command_promo_claim(uuid,text,text)') IS NULL AS gone")).rows[0].gone, false, "refused rollbacks leave the functions intact");
      assert.equal((await client.query("SELECT count(*)::int AS n FROM pg_trigger WHERE tgname IN ('ledger_commands_promo_kinds_guard','promo_claims_definer_guard','promo_claim_events_definer_guard') AND NOT tgisinternal")).rows[0].n, 3, "and the three guards");

      // Real promo rows exist (inside a transaction that is rolled back, because the ledger tables are append-only): the rollback still runs and leaves every row as it was.
      const u = "00000000-0000-4000-8000-00000000b011", claim = "00000000-0000-4000-8000-00000000b012", c1 = "00000000-0000-4000-8000-00000000b013", c2 = "00000000-0000-4000-8000-00000000b014";
      const counts = async () => (await client.query("SELECT (SELECT count(*) FROM vynvori_ledger.promo_claims)::int AS claims, (SELECT count(*) FROM vynvori_ledger.promo_claim_events)::int AS events, (SELECT count(*) FROM vynvori_ledger.ledger_commands)::int AS commands, (SELECT state FROM vynvori_ledger.promo_claims WHERE claim_id = $1) AS state", [claim])).rows[0];
      await client.query("BEGIN");
      try {
        await client.query("INSERT INTO vynvori_identity.profiles(id, issuer, subject) VALUES($1, 'https://synthetic.invalid', 'rollback-probe-0011')", [u]);
        for (const [id, kind] of [[c1, "promo_claim"], [c2, "promo_outcome"]] as const) await client.query("INSERT INTO vynvori_ledger.ledger_commands(command_id,scope,idempotency_key,request_sha256,user_id,command_kind,outcome) VALUES($1,$2,$3,repeat('a',64),$4,$5,'applied')", [id, `${u}:${kind}`, "rollback-probe-key-" + kind, u, kind]);
        await client.query("INSERT INTO vynvori_ledger.promo_claims(claim_id,user_id,issuer,subject,operation_id,state,event_seq) VALUES($1,$2,'https://synthetic.invalid','rollback-probe-0011','rollback-probe-op-0011','eligible',0)", [claim, u]);
        await client.query("INSERT INTO vynvori_ledger.promo_claim_events(event_id,claim_id,user_id,operation_id,seq,from_state,to_state,evidence_kind,evidence_ref,command_id) VALUES(gen_random_uuid(),$1,$2,'rollback-probe-op-0011',1,'eligible','claim_reserved','claim_requested','probe',$3)", [claim, u, c1]);
        await client.query("INSERT INTO vynvori_ledger.promo_claim_events(event_id,claim_id,user_id,operation_id,seq,from_state,to_state,evidence_kind,evidence_ref,command_id) VALUES(gen_random_uuid(),$1,$2,'rollback-probe-op-0011',2,'claim_reserved','claim_unknown','outcome_unknown','probe',$3)", [claim, u, c2]);
        const before = await counts();
        assert.equal(before.state, "claim_unknown");
        await client.query(down11);
        assert.deepEqual(await counts(), before, "the rollback changes no promo claim, event or command row");
        assert.equal((await client.query("SELECT to_regprocedure('vynvori_ledger.ledger_command_promo_claim(uuid,text,text)') IS NULL AS gone")).rows[0].gone, true);
        assert.equal((await client.query("SELECT count(*)::int AS n FROM vynvori_ledger_migrations.applied WHERE file = '0011_definer_promo_commands.sql'")).rows[0].n, 0, "the journal row is removed");
      } finally { await client.query("ROLLBACK"); }
      assert.equal((await client.query("SELECT to_regprocedure('vynvori_ledger.ledger_command_promo_claim(uuid,text,text)') IS NULL AS gone")).rows[0].gone, false, "the probe transaction rolled back, so the commands are back");
    });
    await t.test("0011 down removes exactly its five functions and three triggers and nothing of 0004 to 0010; up again re-applies exactly it and leaves 0011 applied", async () => {
      const names = async () => (await client.query(`SELECT
        (SELECT coalesce(string_agg(p.proname, ',' ORDER BY p.proname), '') FROM pg_proc p WHERE p.pronamespace = 'vynvori_ledger'::regnamespace) AS fns,
        (SELECT coalesce(string_agg(t.tgname || '@' || t.tgrelid::regclass::text, ',' ORDER BY t.tgname, t.tgrelid::regclass::text), '') FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgrelid IN (SELECT c.oid FROM pg_class c WHERE c.relnamespace = 'vynvori_ledger'::regnamespace)) AS trgs`)).rows[0] as { fns: string; trgs: string };
      const mine = ["ledger_command_promo_claim", "ledger_command_promo_outcome", "ledger_commands_promo_kinds_guard", "promo_claim_events_definer_guard", "promo_claims_definer_guard"];
      const withIt = await names();
      for (const fn of mine) assert.ok(withIt.fns.split(",").includes(fn), fn + " exists");
      await client.query(down11);
      const without = await names();
      assert.equal(without.fns, withIt.fns.split(",").filter(n => !mine.includes(n)).join(","), "exactly five functions are gone");
      assert.equal(without.trgs.split(",").filter(Boolean).length, withIt.trgs.split(",").filter(Boolean).length - 3, "exactly three triggers are gone");
      for (const fn of ["promo_claim_events_command_kind_bind()", "promo_claim_events_check()", "promo_claim_events_apply()", "promo_claims_update_guard()", "ledger_command_begin(uuid, text, text, text)"]) assert.equal((await client.query("SELECT to_regprocedure($1) IS NULL AS gone", [`vynvori_ledger.${fn}`])).rows[0].gone, false, fn + " remains");
      assert.deepEqual((await client.query("SELECT file FROM vynvori_ledger_migrations.applied ORDER BY file")).rows.map(r => r.file), plan.migrations.slice(0, 10).map(m => m.file));
      await assert.rejects(client.query(down11), /not applied/);
      assert.equal((await applyLedgerMigrations(client, expected)).applied, 3, "up again applies the pending tail: 0011, 0012 then 0013");
      await client.query(down13); await client.query(down12); // withIt was taken with 0012 rolled back (the previous test), so compare after rolling it back again
      assert.deepEqual(await names(), withIt, "the same functions and triggers as before the rollback");
      assert.equal((await applyLedgerMigrations(client, expected)).applied, 2, "0012 and 0013 apply again");
      assert.equal((await applyLedgerMigrations(client, expected)).applied, 0, "replay applies nothing");
      assert.deepEqual((await client.query("SELECT file FROM vynvori_ledger_migrations.applied ORDER BY file")).rows.map(r => r.file), plan.migrations.map(m => m.file));
    });
    await t.test("0010 rollback refuses while a later migration is journaled and while an object is missing; it is NOT refused by existing promo rows and deletes or changes none of them (non-destructive)", async () => {
      await assert.rejects(client.query(down10), /later ledger migration is applied/, "0011 is journaled: 0010 cannot be rolled back before it");
      await client.query(down13); await client.query(down12); await client.query(down11); // the 0011 tests above leave 0011 and 0012 applied; the rollback order is newest first
      await client.query("INSERT INTO vynvori_ledger_migrations.applied(file,sha256) VALUES('0011_future_step.sql', repeat('b',64))");
      await assert.rejects(client.query(down10), /later ledger migration is applied/);
      await client.query("DELETE FROM vynvori_ledger_migrations.applied WHERE file='0011_future_step.sql'");
      await client.query("BEGIN");
      try { await client.query("DROP TRIGGER promo_claim_events_command_kind_bind ON vynvori_ledger.promo_claim_events"); await assert.rejects(client.query(down10), /schema drift/); } finally { await client.query("ROLLBACK"); }
      await client.query("BEGIN");
      try { await client.query("DROP TRIGGER promo_claim_events_command_kind_bind ON vynvori_ledger.promo_claim_events"); await client.query("DROP FUNCTION vynvori_ledger.promo_claim_events_command_kind_bind()"); await assert.rejects(client.query(down10), /schema drift/); } finally { await client.query("ROLLBACK"); }
      assert.equal((await client.query("SELECT to_regprocedure('vynvori_ledger.promo_claim_events_command_kind_bind()') IS NULL AS gone")).rows[0].gone, false, "refused rollbacks leave the function intact");
      assert.equal((await client.query("SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'promo_claim_events_command_kind_bind' AND NOT tgisinternal")).rows[0].n, 1, "and the trigger");

      // Real promo rows exist (inside a transaction that is rolled back, because the ledger tables are append-only): the rollback still runs and leaves every row as it was.
      const u = "00000000-0000-4000-8000-00000000a010", claim = "00000000-0000-4000-8000-00000000a011", c1 = "00000000-0000-4000-8000-00000000a012", c2 = "00000000-0000-4000-8000-00000000a013";
      const counts = async () => (await client.query("SELECT (SELECT count(*) FROM vynvori_ledger.promo_claims)::int AS claims, (SELECT count(*) FROM vynvori_ledger.promo_claim_events)::int AS events, (SELECT count(*) FROM vynvori_ledger.ledger_commands)::int AS commands, (SELECT state FROM vynvori_ledger.promo_claims WHERE claim_id = $1) AS state", [claim])).rows[0];
      await client.query("BEGIN");
      try {
        await client.query("INSERT INTO vynvori_identity.profiles(id, issuer, subject) VALUES($1, 'https://synthetic.invalid', 'rollback-probe-0010')", [u]);
        for (const [id, kind] of [[c1, "promo_claim"], [c2, "promo_outcome"]] as const) await client.query("INSERT INTO vynvori_ledger.ledger_commands(command_id,scope,idempotency_key,request_sha256,user_id,command_kind,outcome) VALUES($1,$2,$3,repeat('a',64),$4,$5,'applied')", [id, `${u}:${kind}`, "rollback-probe-key-" + kind, u, kind]);
        await client.query("INSERT INTO vynvori_ledger.promo_claims(claim_id,user_id,issuer,subject,operation_id,state,event_seq) VALUES($1,$2,'https://synthetic.invalid','rollback-probe-0010','rollback-probe-op','eligible',0)", [claim, u]);
        await client.query("INSERT INTO vynvori_ledger.promo_claim_events(event_id,claim_id,user_id,operation_id,seq,from_state,to_state,evidence_kind,evidence_ref,command_id) VALUES(gen_random_uuid(),$1,$2,'rollback-probe-op',1,'eligible','claim_reserved','claim_requested','probe',$3)", [claim, u, c1]);
        await client.query("INSERT INTO vynvori_ledger.promo_claim_events(event_id,claim_id,user_id,operation_id,seq,from_state,to_state,evidence_kind,evidence_ref,command_id) VALUES(gen_random_uuid(),$1,$2,'rollback-probe-op',2,'claim_reserved','claim_unknown','outcome_unknown','probe',$3)", [claim, u, c2]);
        const before = await counts();
        assert.equal(before.state, "claim_unknown");
        await client.query(down10);
        assert.deepEqual(await counts(), before, "the rollback changes no promo claim, event or command row");
        assert.equal((await client.query("SELECT to_regprocedure('vynvori_ledger.promo_claim_events_command_kind_bind()') IS NULL AS gone")).rows[0].gone, true);
        assert.equal((await client.query("SELECT count(*)::int AS n FROM vynvori_ledger_migrations.applied WHERE file = '0010_promo_event_command_kinds.sql'")).rows[0].n, 0, "the journal row is removed");
      } finally { await client.query("ROLLBACK"); }
      assert.equal((await client.query("SELECT to_regprocedure('vynvori_ledger.promo_claim_events_command_kind_bind()') IS NULL AS gone")).rows[0].gone, false, "the probe transaction rolled back, so the guard is back");
    });
    await t.test("0010 down removes exactly its function and trigger and nothing of 0004 to 0009; up again re-applies exactly it; the final state is rolled back for the older steps", async () => {
      const names = async () => (await client.query(`SELECT
        (SELECT coalesce(string_agg(p.proname, ',' ORDER BY p.proname), '') FROM pg_proc p WHERE p.pronamespace = 'vynvori_ledger'::regnamespace) AS fns,
        (SELECT coalesce(string_agg(t.tgname || '@' || t.tgrelid::regclass::text, ',' ORDER BY t.tgname, t.tgrelid::regclass::text), '') FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgrelid IN (SELECT c.oid FROM pg_class c WHERE c.relnamespace = 'vynvori_ledger'::regnamespace)) AS trgs`)).rows[0] as { fns: string; trgs: string };
      const withGuard = await names();
      assert.match(withGuard.fns, /promo_claim_events_command_kind_bind/);
      assert.match(withGuard.trgs, /promo_claim_events_command_kind_bind@vynvori_ledger\.promo_claim_events/);
      await client.query(down10);
      const without = await names();
      assert.equal(without.fns, withGuard.fns.split(",").filter(n => n !== "promo_claim_events_command_kind_bind").join(","), "exactly one function is gone");
      assert.equal(without.trgs, withGuard.trgs.split(",").filter(n => !n.startsWith("promo_claim_events_command_kind_bind@")).join(","), "exactly one trigger is gone");
      for (const fn of ["promo_claim_events_check()", "promo_claim_events_apply()", "promo_claims_update_guard()", "ledger_evidence_records_guard()", "ledger_command_authorize(uuid, text, text, boolean, text, uuid, timestamptz, text)"]) assert.equal((await client.query("SELECT to_regprocedure($1) IS NULL AS gone", [`vynvori_ledger.${fn}`])).rows[0].gone, false, fn + " remains");
      assert.deepEqual((await client.query("SELECT file FROM vynvori_ledger_migrations.applied ORDER BY file")).rows.map(r => r.file), ["0001_ledger_schema.sql", "0002_wallet_ledger.sql", "0003_quotes.sql", "0004_promo_claims.sql", "0005_reservations.sql", "0006_vendor_cost_evidence.sql", "0007_refinement_slots.sql", "0008_definer_commands.sql", "0009_close_delivery_evidence.sql"]);
      await assert.rejects(client.query(down10), /not applied/);
      assert.equal((await applyLedgerMigrations(client, expected)).applied, 4, "up again applies the pending tail: 0010, 0011, 0012 then 0013");
      await client.query(down13); await client.query(down12); await client.query(down11); // withGuard was taken with 0011 and 0012 rolled back (the previous test), so compare after rolling them back again
      assert.deepEqual(await names(), withGuard, "the same functions and triggers as before the rollback");
      assert.equal((await applyLedgerMigrations(client, expected)).applied, 3, "0011, 0012 and 0013 apply again");
      assert.equal((await applyLedgerMigrations(client, expected)).applied, 0, "replay applies nothing");
      await client.query(down13); await client.query(down12); await client.query(down11); await client.query(down10); // the older rollback steps below assume 0009 is the newest applied migration
    });
    await t.test("0009 rollback refuses while an evidence row, a package event citing one, or a command of the two evidence kinds exists, while a later migration is journaled, and while an object is missing", async () => {
      // As for 0008: replica mode inside a rolled-back transaction lets one probe row exist per case; CHECK constraints stay active.
      const u = "00000000-0000-4000-8000-000000000009", e = "00000000-0000-4000-8000-0000000009e1", p = "00000000-0000-4000-8000-0000000009b1", c = "00000000-0000-4000-8000-0000000009c1";
      const seed: Record<string, string> = {
        evidence_row: `INSERT INTO vynvori_ledger.ledger_evidence_records(evidence_id,evidence_kind,user_id,package_id,command_id,actor_kind,actor_component,source_event_id,artifact_ref) VALUES('${e}','delivery_event','${u}','${p}','${c}','system','probe','probe-source','probe-artifact')`,
        citing_event: `INSERT INTO vynvori_ledger.ledger_package_events(package_event_id,user_id,package_id,command_id,from_state,to_state,begin_reason,close_request_evidence_id) VALUES('${e}','${u}','${p}','${c}','open_for_refinements','closure_pending','explicit_close_request','${e}')`,
        close_command: `INSERT INTO vynvori_ledger.ledger_commands(command_id,scope,idempotency_key,request_sha256,user_id,command_kind,outcome) VALUES('${c}','${u}:bundle_close_request','rollback-probe-key-0009',repeat('a',64),'${u}','bundle_close_request','applied')`,
        delivery_command: `INSERT INTO vynvori_ledger.ledger_commands(command_id,scope,idempotency_key,request_sha256,user_id,command_kind,outcome,rejection_code) VALUES('${c}','${u}:bundle_delivery_event','rollback-probe-key-0009',repeat('a',64),'${u}','bundle_delivery_event','rejected','INVALID_TRANSITION')`,
      };
      for (const [label, sql] of Object.entries(seed)) {
        await client.query("BEGIN");
        try {
          await client.query("SET LOCAL session_replication_role = replica");
          await client.query(sql);
          await assert.rejects(client.query(down9), /refusing rollback: evidence rows or the commands that wrote them exist/, label);
        } finally { await client.query("ROLLBACK"); }
      }
      assert.equal((await client.query("SELECT to_regclass('vynvori_ledger.ledger_evidence_records') IS NULL AS gone")).rows[0].gone, false, "refused rollbacks leave the table intact");
      await client.query("INSERT INTO vynvori_ledger_migrations.applied(file,sha256) VALUES('0010_future_step.sql', repeat('b',64))");
      await assert.rejects(client.query(down9), /later ledger migration is applied/);
      await client.query("DELETE FROM vynvori_ledger_migrations.applied WHERE file='0010_future_step.sql'");
      await client.query("BEGIN");
      try { await client.query("DROP FUNCTION vynvori_ledger.ledger_command_record_delivery(uuid, text, uuid, text, text, text)"); await assert.rejects(client.query(down9), /schema drift/); } finally { await client.query("ROLLBACK"); }
      await client.query("BEGIN");
      try { await client.query("ALTER TABLE vynvori_ledger.ledger_package_events DROP COLUMN close_request_evidence_id"); await assert.rejects(client.query(down9), /schema drift/); } finally { await client.query("ROLLBACK"); }
      assert.equal((await client.query("SELECT to_regprocedure('vynvori_ledger.ledger_command_record_close_request(uuid,text,uuid,text,text,text)') IS NULL AS gone")).rows[0].gone, false, "refused rollbacks leave the functions intact");
    });
    await t.test("0009 down removes its table, column, five functions and two triggers and nothing of 0005 to 0008; up again re-applies exactly it", async () => {
      const fns = ["ledger_command_record_close_request(uuid, text, uuid, text, text, text)", "ledger_command_record_delivery(uuid, text, uuid, text, text, text)", "ledger_evidence_records_guard()", "ledger_commands_evidence_kinds_guard()", "ledger_package_events_evidence_bind()"];
      const objects = async () => (await client.query(`SELECT
        to_regclass('vynvori_ledger.ledger_evidence_records') IS NOT NULL AS tbl,
        EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = 'vynvori_ledger.ledger_package_events'::regclass AND a.attname = 'close_request_evidence_id' AND NOT a.attisdropped) AS col,
        (SELECT count(*)::int FROM pg_trigger WHERE tgname IN ('ledger_evidence_records_guard', 'ledger_commands_evidence_kinds_guard', 'ledger_package_events_evidence_bind') AND NOT tgisinternal) AS triggers,
        (SELECT count(*)::int FROM pg_constraint WHERE conname LIKE 'ledger_package_events_close_request_%') AS constraints`)).rows[0];
      assert.deepEqual(await objects(), { tbl: true, col: true, triggers: 3, constraints: 3 });
      const definerCount = async () => (await client.query("SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='vynvori_ledger' AND p.prosecdef")).rows[0].n as number;
      const before = await definerCount();
      await client.query(down9);
      assert.deepEqual(await objects(), { tbl: false, col: false, triggers: 0, constraints: 0 });
      for (const fn of fns) assert.equal((await client.query("SELECT to_regprocedure($1) IS NULL AS gone", [`vynvori_ledger.${fn}`])).rows[0].gone, true, fn);
      assert.equal(await definerCount(), before - 2, "exactly the two evidence definers are gone");
      for (const fn of ["reject_mutation()", "ledger_command_authorize(uuid, text, text, boolean, text, uuid, timestamptz, text)", "ledger_commands_definer_kinds_guard()", "ledger_package_events_bind()", "ledger_package_events_apply()"]) assert.equal((await client.query("SELECT to_regprocedure($1) IS NULL AS gone", [`vynvori_ledger.${fn}`])).rows[0].gone, false, fn + " remains");
      assert.deepEqual((await client.query("SELECT file FROM vynvori_ledger_migrations.applied ORDER BY file")).rows.map(r => r.file), ["0001_ledger_schema.sql", "0002_wallet_ledger.sql", "0003_quotes.sql", "0004_promo_claims.sql", "0005_reservations.sql", "0006_vendor_cost_evidence.sql", "0007_refinement_slots.sql", "0008_definer_commands.sql"]);
      await assert.rejects(client.query(down9), /not applied/);
      assert.equal((await applyLedgerMigrations(client, expected)).applied, 5, "up again applies the pending tail: 0009, 0010, 0011, 0012 then 0013");
      assert.deepEqual(await objects(), { tbl: true, col: true, triggers: 3, constraints: 3 });
      assert.equal((await applyLedgerMigrations(client, expected)).applied, 0, "replay applies nothing");
      await client.query(down13); await client.query(down12); await client.query(down11); await client.query(down10); await client.query(down9); // the older rollback steps below assume 0008 is the newest applied migration
    });
    await t.test("0008 rollback refuses while any command row of the five definer kinds exists, while a later migration is journaled, and while an object is missing", async () => {
      const u = "00000000-0000-4000-8000-000000000008";
      const kinds = ["reservation_authorize", "reservation_dispatch", "reservation_release", "reservation_settle", "reservation_hold"];
      for (const kind of kinds) {
        await client.query("BEGIN");
        try {
          // replica mode disables the 0008 definer-kinds guard and the FK inside this rolled-back transaction, so one probe row can exist; the rollback's own guard must still refuse.
          await client.query("SET LOCAL session_replication_role = replica");
          await client.query("INSERT INTO vynvori_ledger.ledger_commands(command_id,scope,idempotency_key,request_sha256,user_id,command_kind,outcome) VALUES($1,$2,$3,repeat('a',64),$4,$5,'applied')", ["00000000-0000-4000-8000-0000000008a1", `${u}:${kind}`, "rollback-probe-key-0008", u, kind]);
          await assert.rejects(client.query(down8), /refusing rollback: command rows of the five definer kinds exist/, kind);
        } finally { await client.query("ROLLBACK"); }
      }
      await client.query("INSERT INTO vynvori_ledger_migrations.applied(file,sha256) VALUES('0009_future_step.sql', repeat('b',64))");
      await assert.rejects(client.query(down8), /later ledger migration is applied/);
      await client.query("DELETE FROM vynvori_ledger_migrations.applied WHERE file='0009_future_step.sql'");
      await client.query("BEGIN");
      try { await client.query("DROP FUNCTION vynvori_ledger.ledger_command_hold(uuid, text, uuid, text, text, text, text)"); await assert.rejects(client.query(down8), /schema drift/); } finally { await client.query("ROLLBACK"); }
      assert.equal((await client.query("SELECT to_regprocedure('vynvori_ledger.ledger_command_authorize(uuid,text,text,boolean,text,uuid,timestamp with time zone,text)') IS NULL AS gone")).rows[0].gone, false, "refused rollbacks leave the functions intact");
    });
    await t.test("0008 down removes its nine functions and two triggers and nothing of 0005, 0006 or 0007; up again re-applies exactly it", async () => {
      const fns = ["ledger_command_begin(uuid, text, text, text)", "ledger_command_record(uuid, uuid, text, text, text, text, text)", "ledger_command_authorize(uuid, text, text, boolean, text, uuid, timestamptz, text)", "ledger_command_dispatch(uuid, text, uuid, text)", "ledger_command_release(uuid, text, uuid, text, text, text)", "ledger_command_settle(uuid, text, uuid, text, text, text, boolean, boolean)", "ledger_command_hold(uuid, text, uuid, text, text, text, text)", "ledger_commands_definer_kinds_guard()", "credit_reservations_workflow_ref_guard()"];
      const triggerNames = async () => (await client.query("SELECT tgname FROM pg_trigger WHERE tgname IN ('ledger_commands_definer_kinds_guard','credit_reservations_workflow_ref_guard') AND NOT tgisinternal ORDER BY 1")).rows.map(r => r.tgname);
      const definerCount = async () => (await client.query("SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='vynvori_ledger' AND p.prosecdef")).rows[0].n as number;
      assert.deepEqual(await triggerNames(), ["credit_reservations_workflow_ref_guard", "ledger_commands_definer_kinds_guard"]);
      const before = await definerCount();
      await client.query(down8);
      for (const fn of fns) assert.equal((await client.query("SELECT to_regprocedure($1) IS NULL AS gone", [`vynvori_ledger.${fn}`])).rows[0].gone, true, fn);
      assert.deepEqual(await triggerNames(), []);
      assert.equal(await definerCount(), before - 5, "exactly the five command definers are gone");
      for (const fn of ["reject_mutation()", "ledger_entries_apply_to_reservation()", "credit_reservations_update_guard()", "ledger_package_events_apply()", "refinement_slot_events_apply()"]) assert.equal((await client.query("SELECT to_regprocedure($1) IS NULL AS gone", [`vynvori_ledger.${fn}`])).rows[0].gone, false, fn + " remains");
      assert.deepEqual((await client.query("SELECT file FROM vynvori_ledger_migrations.applied ORDER BY file")).rows.map(r => r.file), ["0001_ledger_schema.sql", "0002_wallet_ledger.sql", "0003_quotes.sql", "0004_promo_claims.sql", "0005_reservations.sql", "0006_vendor_cost_evidence.sql", "0007_refinement_slots.sql"]);
      await assert.rejects(client.query(down8), /not applied/);
      assert.equal((await applyLedgerMigrations(client, expected)).applied, 6, "up again applies the pending tail: 0008, 0009, 0010, 0011, 0012 then 0013");
      assert.deepEqual(await triggerNames(), ["credit_reservations_workflow_ref_guard", "ledger_commands_definer_kinds_guard"]);
      assert.equal((await applyLedgerMigrations(client, expected)).applied, 0, "replay applies nothing");
      await client.query(down13); await client.query(down12); await client.query(down11); await client.query(down10); await client.query(down9); await client.query(down8); // the older rollback steps below assume 0007 is the newest applied migration
    });
    await t.test("0007 rollback refuses while any event or slot row exists, while a package has moved off authorized, and while a later migration is journaled", async () => {
      // As for 0005: replica mode disables triggers and FK checks inside each rolled-back transaction so one probe row can exist;
      // the rollback's own guard (a DO block) must still refuse. CHECK constraints stay active, so each probe row is shape-valid.
      const u = "00000000-0000-4000-8000-000000000007", a = "00000000-0000-4000-8000-0000000007a1", p = "00000000-0000-4000-8000-0000000007b1", c = "00000000-0000-4000-8000-0000000007c1", sl = "00000000-0000-4000-8000-0000000007d1";
      const seed: Record<string, string> = {
        ledger_package_events: `INSERT INTO vynvori_ledger.ledger_package_events(package_event_id,user_id,package_id,command_id,from_state,to_state,artifact_count,evidence_ref) VALUES('${a}','${u}','${p}','${c}','authorized','partial',1,'probe')`,
        refinement_slots: `INSERT INTO vynvori_ledger.refinement_slots(slot_id,user_id,package_id,ordinal,state) VALUES('${sl}','${u}','${p}',1,'available')`,
        refinement_slot_events: `INSERT INTO vynvori_ledger.refinement_slot_events(slot_event_id,user_id,slot_id,package_id,command_id,from_state,to_state) VALUES('${a}','${u}','${sl}','${p}','${c}','available','skipped')`,
        moved_package: `INSERT INTO vynvori_ledger.ledger_packages(package_id,user_id,authorization_id,state) VALUES('${p}','${u}','${a}','partial')`,
      };
      for (const [label, sql] of Object.entries(seed)) {
        await client.query("BEGIN");
        try { await client.query("SET LOCAL session_replication_role = replica"); await client.query(sql); await assert.rejects(client.query(down7), /refusing rollback: package events, refinement slots or moved packages exist/, label); } finally { await client.query("ROLLBACK"); }
      }
      for (const table of ["ledger_package_events", "refinement_slots", "refinement_slot_events"]) assert.equal((await client.query(`SELECT to_regclass('vynvori_ledger.${table}') IS NULL AS gone`)).rows[0].gone, false, "refused rollbacks leave the tables intact");
      await client.query("INSERT INTO vynvori_ledger_migrations.applied(file,sha256) VALUES('0008_future_step.sql', repeat('b',64))");
      await assert.rejects(client.query(down7), /later ledger migration is applied/);
      await client.query("DELETE FROM vynvori_ledger_migrations.applied WHERE file='0008_future_step.sql'");
    });
    await t.test("0007 down removes its tables and functions and restores S5's package-immutable trigger; 0005's objects are untouched; up again re-applies exactly it; the final state is rolled back for the older steps", async () => {
      const gone = async () => (await Promise.all(["ledger_package_events", "refinement_slots", "refinement_slot_events"].map(async table => (await client.query(`SELECT to_regclass('vynvori_ledger.${table}') IS NULL AS gone`)).rows[0].gone as boolean)));
      const fns = ["ledger_package_edge_allowed(text, text)", "refinement_slot_edge_allowed(text, text)", "ledger_packages_update_guard()", "ledger_package_events_bind()", "ledger_package_events_apply()", "ledger_package_events_check_complete()", "refinement_slots_insert_guard()", "refinement_slots_update_guard()", "refinement_slot_events_bind()", "refinement_slot_events_apply()", "refinement_slot_events_check_complete()"];
      const triggers = async () => (await client.query("SELECT tgname FROM pg_trigger WHERE tgrelid='vynvori_ledger.ledger_packages'::regclass AND NOT tgisinternal ORDER BY 1")).rows.map(r => r.tgname);
      assert.deepEqual(await triggers(), ["ledger_packages_check_insert", "ledger_packages_no_delete", "ledger_packages_no_truncate", "ledger_packages_update_guard"]);
      await client.query(down7);
      assert.deepEqual(await gone(), [true, true, true]);
      for (const fn of fns) assert.equal((await client.query("SELECT to_regprocedure($1) IS NULL AS gone", [`vynvori_ledger.${fn}`])).rows[0].gone, true, fn);
      assert.deepEqual(await triggers(), ["ledger_packages_check_insert", "ledger_packages_immutable", "ledger_packages_no_truncate"], "S5's trigger is back");
      for (const fn of ["reject_mutation()", "ledger_entries_apply_to_reservation()", "credit_reservations_update_guard()"]) assert.equal((await client.query("SELECT to_regprocedure($1) IS NULL AS gone", [`vynvori_ledger.${fn}`])).rows[0].gone, false, fn + " (0002/0005) remains");
      assert.deepEqual((await client.query("SELECT file FROM vynvori_ledger_migrations.applied ORDER BY file")).rows.map(r => r.file), ["0001_ledger_schema.sql", "0002_wallet_ledger.sql", "0003_quotes.sql", "0004_promo_claims.sql", "0005_reservations.sql", "0006_vendor_cost_evidence.sql"]);
      await assert.rejects(client.query(down7), /not applied/);
      assert.equal((await applyLedgerMigrations(client, expected)).applied, 7, "up again applies the pending tail: 0007, 0008, 0009, 0010, 0011, 0012 then 0013");
      assert.deepEqual(await gone(), [false, false, false]);
      assert.deepEqual(await triggers(), ["ledger_packages_check_insert", "ledger_packages_no_delete", "ledger_packages_no_truncate", "ledger_packages_update_guard"]);
      assert.equal((await applyLedgerMigrations(client, expected)).applied, 0, "replay applies nothing");
      await client.query(down13); await client.query(down12); await client.query(down11); await client.query(down10); await client.query(down9); await client.query(down8); await client.query(down7); // the older rollback steps below assume 0006 is the newest applied migration
    });
    await t.test("0006 rollback refuses while vendor-cost evidence, a settle or hold entry, or a settled or held reservation exists, and while a later migration is journaled", async () => {
      // As for 0005: session_replication_role = replica inside a rolled-back transaction lets one probe row exist per case.
      const u = "00000000-0000-4000-8000-000000000006", a = "00000000-0000-4000-8000-0000000006a1", r = "00000000-0000-4000-8000-0000000006b1";
      const reservation = (state: string) => `INSERT INTO vynvori_ledger.credit_reservations(reservation_id,user_id,authorization_id,quote_version_id,operation_index,operation_kind,operation_id,hold_units,charge_units,state,original_package_id,pre_attempt_package_state) VALUES('${r}','${u}','${a}','probe-v1',0,'final_standard','op_probe',1,1,'${state}','${a}','partial')`;
      const entry = (kind: string, shape: string, ek: string) => `INSERT INTO vynvori_ledger.ledger_entries(entry_id,user_id,command_id,entry_kind,delta_available,delta_reserved,delta_held,delta_consumed,delta_external,reservation_id,evidence_kind,evidence_ref,cause_kind,cause_ref) VALUES('${r}','${u}','${a}','${kind}',${shape},'${r}','${ek}','probe','reservation','${r}:${kind}')`;
      const seed: Record<string, string> = {
        vendor_cost_evidence: "INSERT INTO vynvori_ledger.vendor_cost_evidence(evidence_id,operation_id,evidence_kind,evidence_ref,amount_usd_micros,recorded_by) VALUES('00000000-0000-4000-8000-0000000006c1','op_probe','unknown','probe',NULL,'probe')",
        "settle entry": entry("settle", "0,-1,0,1,0", "persisted_delivered"),
        "hold entry": entry("hold", "0,-1,1,0,0", "outcome_unknown"),
        "settled reservation": reservation("settled"),
        "held reservation": reservation("reconciliation_hold"),
      };
      for (const [what, sql] of Object.entries(seed)) {
        await client.query("BEGIN");
        try { await client.query("SET LOCAL session_replication_role = replica"); await client.query(sql); await assert.rejects(client.query(down6), /refusing rollback: rows exist in the settlement tables/, what); } finally { await client.query("ROLLBACK"); }
      }
      assert.equal((await client.query("SELECT to_regclass('vynvori_ledger.vendor_cost_evidence') IS NULL AS gone")).rows[0].gone, false, "refused rollbacks leave the table intact");
      await client.query("INSERT INTO vynvori_ledger_migrations.applied(file,sha256) VALUES('0007_future_step.sql', repeat('b',64))");
      await assert.rejects(client.query(down6), /later ledger migration is applied/);
      await client.query("DELETE FROM vynvori_ledger_migrations.applied WHERE file='0007_future_step.sql'");
    });
    await t.test("0006 rollback keeps S5 rows: reserved and released reservations and their reserve/release entries survive it", async () => {
      const u = "00000000-0000-4000-8000-0000000006d1", a = "00000000-0000-4000-8000-0000000006d2", r = "00000000-0000-4000-8000-0000000006d3";
      await client.query("BEGIN");
      try {
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query(`INSERT INTO vynvori_ledger.credit_reservations(reservation_id,user_id,authorization_id,quote_version_id,operation_index,operation_kind,operation_id,hold_units,charge_units,state,original_package_id,pre_attempt_package_state) VALUES('${r}','${u}','${a}','probe-v1',0,'final_standard','op_probe',1,1,'released','${a}','partial')`);
        await client.query(`INSERT INTO vynvori_ledger.ledger_entries(entry_id,user_id,command_id,entry_kind,delta_available,delta_reserved,delta_held,delta_consumed,delta_external,reservation_id,evidence_kind,evidence_ref,cause_kind,cause_ref) VALUES('${r}','${u}','${a}','release',1,-1,0,0,0,'${r}','verified_zero_charge_failure','probe','reservation','${r}:release')`);
        await client.query("SET LOCAL session_replication_role = origin");
        await client.query(down6);
        assert.equal((await client.query(`SELECT count(*)::int AS n FROM vynvori_ledger.ledger_entries WHERE user_id='${u}'`)).rows[0].n, 1, "the release entry survives");
        assert.equal((await client.query(`SELECT state FROM vynvori_ledger.credit_reservations WHERE reservation_id='${r}'`)).rows[0].state, "released");
      } finally { await client.query("ROLLBACK"); }
    });
    await t.test("0006 down removes vendor_cost_evidence, restores the three S5 functions verbatim (the reservation definer stays SECURITY DEFINER) and S5's kind constraint; up again re-applies it", async () => {
      await client.query(down6);
      assert.equal((await client.query("SELECT to_regclass('vynvori_ledger.vendor_cost_evidence') IS NULL AS gone")).rows[0].gone, true);
      for (const name of S6_REPLACED) {
        const row = (await client.query("SELECT prosrc, prosecdef FROM pg_proc WHERE oid = to_regprocedure($1)", [`vynvori_ledger.${name}()`])).rows[0];
        assert.equal(row.prosrc, functionBody(s5Sql, name), `${name} is the 0005 body again`);
        assert.equal(row.prosecdef, name === "ledger_entries_apply_to_reservation", `${name} definer flag`);
      }
      assert.equal((await client.query("SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='vynvori_ledger' AND p.prosecdef")).rows[0].n, 2, "still exactly two definers");
      assert.equal((await client.query("SELECT count(*)::int AS n FROM pg_constraint WHERE conname='ledger_entries_s5_kinds'")).rows[0].n, 1, "S5's kind constraint is back");
      for (const fn of ["reject_mutation", "ledger_entries_apply_to_wallet", "credit_reservations_check_insert"]) assert.equal((await client.query("SELECT to_regprocedure($1) IS NULL AS gone", [`vynvori_ledger.${fn}()`])).rows[0].gone, false, fn + " remains");
      assert.deepEqual((await client.query("SELECT file FROM vynvori_ledger_migrations.applied ORDER BY file")).rows.map(r => r.file), ["0001_ledger_schema.sql", "0002_wallet_ledger.sql", "0003_quotes.sql", "0004_promo_claims.sql", "0005_reservations.sql"]);
      await assert.rejects(client.query(down6), /not applied/);
      assert.equal((await applyLedgerMigrations(client, expected)).applied, 8, "up again applies the pending tail: 0006, 0007, 0008, 0009, 0010, 0011, 0012 then 0013");
      assert.equal((await client.query("SELECT count(*)::int AS n FROM pg_constraint WHERE conname='ledger_entries_s5_kinds'")).rows[0].n, 0);
      await client.query(down13); await client.query(down12); await client.query(down11); await client.query(down10); await client.query(down9); await client.query(down8); await client.query(down7); await client.query(down6);
    });
    await t.test("0005 rollback refuses while any reservation table holds a row or a non-grant entry exists, and while a later migration is journaled", async () => {
      // session_replication_role = replica disables ordinary triggers and FK checks INSIDE this rolled-back transaction only, so
      // each table can hold exactly one probe row; the rollback's own guard (a DO block) still runs and must refuse.
      const u = "00000000-0000-4000-8000-000000000005", a = "00000000-0000-4000-8000-0000000005a1", r = "00000000-0000-4000-8000-0000000005b1";
      const seed: Record<string, string> = {
        ledger_authorizations: `INSERT INTO vynvori_ledger.ledger_authorizations(authorization_id,user_id,command_id,quote_version_id,quote_id,operation_kind,consent_text_version) VALUES('${a}','${u}','${a}','probe-v1','probe','final_standard','probe-ctv')`,
        ledger_packages: `INSERT INTO vynvori_ledger.ledger_packages(package_id,user_id,authorization_id,state) VALUES('${r}','${u}','${a}','authorized')`,
        credit_reservations: `INSERT INTO vynvori_ledger.credit_reservations(reservation_id,user_id,authorization_id,quote_version_id,operation_index,operation_kind,operation_id,hold_units,charge_units,state,original_package_id,pre_attempt_package_state) VALUES('${r}','${u}','${a}','probe-v1',0,'final_standard','op_probe',1,1,'reserved','${a}','partial')`,
        ledger_entries: `INSERT INTO vynvori_ledger.ledger_entries(entry_id,user_id,command_id,entry_kind,delta_available,delta_reserved,delta_held,delta_consumed,delta_external,reservation_id,evidence_kind,evidence_ref,cause_kind,cause_ref) VALUES('${r}','${u}','${a}','reserve',-1,1,0,0,0,'${r}','authorization','${a}','reservation','${r}:reserve')`,
      };
      for (const [table, sql] of Object.entries(seed)) {
        await client.query("BEGIN");
        try { await client.query("SET LOCAL session_replication_role = replica"); await client.query(sql); await assert.rejects(client.query(down5), /refusing rollback: rows exist/, table); } finally { await client.query("ROLLBACK"); }
      }
      for (const table of ["ledger_authorizations", "ledger_packages", "credit_reservations"]) assert.equal((await client.query(`SELECT to_regclass('vynvori_ledger.${table}') IS NULL AS gone`)).rows[0].gone, false, "refused rollbacks leave the tables intact");
      await client.query("INSERT INTO vynvori_ledger_migrations.applied(file,sha256) VALUES('0006_future_step.sql', repeat('b',64))");
      await assert.rejects(client.query(down5), /later ledger migration is applied/);
      await client.query("DELETE FROM vynvori_ledger_migrations.applied WHERE file='0006_future_step.sql'");
    });
    await t.test("0005 rollback keeps S2 grant entries: a ledger holding only grants rolls back without touching them", async () => {
      const g = "00000000-0000-4000-8000-0000000005c1";
      await client.query("BEGIN");
      try {
        await client.query(`INSERT INTO vynvori_identity.profiles(id,issuer,subject) VALUES('${g}','https://synthetic.invalid','rollback-probe-grants'); INSERT INTO vynvori_ledger.wallets(user_id) VALUES('${g}'); INSERT INTO vynvori_ledger.ledger_commands(command_id,scope,idempotency_key,request_sha256,user_id,command_kind,outcome) VALUES('${g}','${g}:probe','probe-key-0123456789',repeat('a',64),'${g}','probe','applied'); INSERT INTO vynvori_ledger.ledger_grant_sources(grant_source_id,kind,label) VALUES('${g}','synthetic_test','probe'); INSERT INTO vynvori_ledger.ledger_entries(entry_id,user_id,command_id,entry_kind,delta_available,delta_reserved,delta_held,delta_consumed,delta_external,grant_source_id,source_ref,cause_kind,cause_ref) VALUES('${g}','${g}','${g}','grant',5,0,0,0,-5,'${g}','probe','grant','${g}:probe')`);
        await client.query(down5);
        assert.equal((await client.query(`SELECT count(*)::int AS n FROM vynvori_ledger.ledger_entries WHERE user_id='${g}'`)).rows[0].n, 1, "the grant entry survives");
        assert.equal((await client.query(`SELECT available_units FROM vynvori_ledger.wallets WHERE user_id='${g}'`)).rows[0].available_units, "5", "the wallet is untouched");
        assert.equal((await client.query("SELECT count(*)::int AS n FROM pg_constraint WHERE conname='ledger_entries_s2_grant_only'")).rows[0].n, 1);
      } finally { await client.query("ROLLBACK"); }
    });
    await t.test("0005 down removes the reservation tables, triggers and functions, restores S2's grant-only constraint; 0002's, 0003's and 0004's objects are untouched", async () => {
      await client.query(down5);
      for (const table of ["ledger_authorizations", "ledger_packages", "credit_reservations"]) assert.equal((await client.query(`SELECT to_regclass('vynvori_ledger.${table}') IS NULL AS gone`)).rows[0].gone, true, table);
      for (const fn of ["ledger_authorizations_check_insert", "ledger_packages_check_insert", "credit_reservations_check_insert", "credit_reservations_update_guard", "credit_reservations_check_not_pending", "ledger_authorizations_check_complete", "ledger_entries_bind_reservation", "ledger_entries_apply_to_reservation", "ledger_quotes_refuse_authorized_lineage"])
        assert.equal((await client.query("SELECT to_regprocedure($1) IS NULL AS gone", [`vynvori_ledger.${fn}()`])).rows[0].gone, true, fn);
      const constraints = (await client.query("SELECT conname FROM pg_constraint WHERE conrelid='vynvori_ledger.ledger_entries'::regclass AND conname IN ('ledger_entries_s2_grant_only','ledger_entries_s5_kinds','ledger_entries_reservation_fk') ORDER BY 1")).rows.map(r => r.conname);
      assert.deepEqual(constraints, ["ledger_entries_s2_grant_only"], "S2's temporary constraint is back; S5's constraints are gone");
      assert.equal((await client.query("SELECT to_regclass('vynvori_ledger.ledger_entries_one_terminal_per_reservation') IS NULL AS gone")).rows[0].gone, true);
      assert.equal((await client.query("SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid='vynvori_ledger.ledger_quotes'::regclass AND tgname='ledger_quotes_refuse_authorized_lineage'")).rows[0].n, 0);
      for (const fn of ["reject_mutation", "ledger_entries_apply_to_wallet", "ledger_quotes_check_version"]) assert.equal((await client.query("SELECT to_regprocedure($1) IS NULL AS gone", [`vynvori_ledger.${fn}()`])).rows[0].gone, false, fn + " (0002/0003) remains");
      assert.deepEqual((await client.query("SELECT file FROM vynvori_ledger_migrations.applied ORDER BY file")).rows.map(r => r.file), ["0001_ledger_schema.sql", "0002_wallet_ledger.sql", "0003_quotes.sql", "0004_promo_claims.sql"]);
      await assert.rejects(client.query(down5), /not applied/);
    });
    await t.test("0004 rollback refuses while any promo table holds a row, and while a later migration is journaled; down removes its tables and functions; up again re-applies it", async () => {
      const profile = "INSERT INTO vynvori_identity.profiles(id,issuer,subject) VALUES('00000000-0000-4000-8000-000000000003','https://synthetic.invalid','rollback-probe-promo')";
      const command = "INSERT INTO vynvori_ledger.ledger_commands(command_id,scope,idempotency_key,request_sha256,user_id,command_kind,outcome) VALUES('00000000-0000-4000-8000-0000000000d1','00000000-0000-4000-8000-000000000003:promo_claim','rollback-probe-key-0001',repeat('a',64),'00000000-0000-4000-8000-000000000003','promo_claim','applied')";
      const claim = "INSERT INTO vynvori_ledger.promo_claims(claim_id,user_id,issuer,subject,operation_id,state,event_seq) VALUES('00000000-0000-4000-8000-0000000000c1','00000000-0000-4000-8000-000000000003','https://synthetic.invalid','rollback-probe-promo','rollback-probe-op','eligible',0)";
      const event = "INSERT INTO vynvori_ledger.promo_claim_events(event_id,claim_id,user_id,operation_id,seq,from_state,to_state,evidence_kind,evidence_ref,command_id) VALUES('00000000-0000-4000-8000-0000000000e1','00000000-0000-4000-8000-0000000000c1','00000000-0000-4000-8000-000000000003','rollback-probe-op',1,'eligible','claim_reserved','claim_requested','rollback-probe-ref','00000000-0000-4000-8000-0000000000d1')";
      const seed: Record<string, string> = { promo_claims: `${profile}; ${claim}`, promo_claim_events: `${profile}; ${command}; ${claim}; ${event}` };
      for (const [table, sql] of Object.entries(seed)) {
        await client.query("BEGIN");
        try { await client.query(sql); await assert.rejects(client.query(down4), /refusing rollback: rows exist/, table); } finally { await client.query("ROLLBACK"); }
      }
      for (const table of ["promo_claims", "promo_claim_events"]) assert.equal((await client.query(`SELECT to_regclass('vynvori_ledger.${table}') IS NULL AS gone`)).rows[0].gone, false, "refused rollbacks leave the tables intact");
      await client.query("INSERT INTO vynvori_ledger_migrations.applied(file,sha256) VALUES('0005_future_step.sql', repeat('b',64))");
      await assert.rejects(client.query(down4), /later ledger migration is applied/);
      await client.query("DELETE FROM vynvori_ledger_migrations.applied WHERE file='0005_future_step.sql'");
      await client.query(down4);
      for (const table of ["promo_claims", "promo_claim_events"]) assert.equal((await client.query(`SELECT to_regclass('vynvori_ledger.${table}') IS NULL AS gone`)).rows[0].gone, true, table);
      for (const fn of ["promo_claim_edge_allowed(text, text)", "promo_claims_insert_guard()", "promo_claims_update_guard()", "promo_claim_events_check()", "promo_claim_events_apply()"]) assert.equal((await client.query("SELECT to_regprocedure($1) IS NULL AS gone", [`vynvori_ledger.${fn}`])).rows[0].gone, true, fn);
      assert.equal((await client.query("SELECT to_regclass('vynvori_ledger.ledger_quotes') IS NULL AS gone")).rows[0].gone, false, "0003's objects remain");
      assert.deepEqual((await client.query("SELECT file FROM vynvori_ledger_migrations.applied ORDER BY file")).rows.map(r => r.file), ["0001_ledger_schema.sql", "0002_wallet_ledger.sql", "0003_quotes.sql"]);
      await assert.rejects(client.query(down4), /not applied/);
      assert.equal((await applyLedgerMigrations(client, expected)).applied, 10, "up again applies exactly the pending tail, 0004, 0005, 0006, 0007, 0008, 0009, 0010, 0011, 0012 then 0013");
      await client.query(down13); await client.query(down12); await client.query(down11); await client.query(down10); await client.query(down9); await client.query(down8); await client.query(down7); await client.query(down6); await client.query(down5); await client.query(down4);
    });
    await t.test("0003 rollback refuses while any quote table holds a row, and while a later migration is journaled", async () => {
      const quoteProfile = "INSERT INTO vynvori_identity.profiles(id,issuer,subject) VALUES('00000000-0000-4000-8000-000000000002','https://synthetic.invalid','rollback-probe-quotes')";
      const lineage = "INSERT INTO vynvori_ledger.ledger_quote_lineages(quote_id,user_id) VALUES('seed-quote-probe','00000000-0000-4000-8000-000000000002')";
      const promoQuote = "INSERT INTO vynvori_ledger.ledger_quotes(quote_version_id,quote_id,version_no,user_id,operation_kind,model_ref,max_charge_units,credits_quoted,issued_at,expires_at,price_version,capability_snapshot_id,consent_text_version,quote_view,content_sha256) VALUES('seed-quote-probe-v1','seed-quote-probe',1,'00000000-0000-4000-8000-000000000002','promo_single_preview','seed-model',0,0,now(),now() + interval '1 hour','seed-pv','seed-cap','seed-ctv','{}'::jsonb,repeat('a',64))";
      const bundleQuote = "INSERT INTO vynvori_ledger.ledger_quotes(quote_version_id,quote_id,version_no,user_id,operation_kind,model_ref,max_charge_units,credits_quoted,issued_at,expires_at,price_version,capability_snapshot_id,consent_text_version,quote_view,content_sha256) VALUES('seed-quote-probe-v1','seed-quote-probe',1,'00000000-0000-4000-8000-000000000002','concept_bundle_3x2','seed-model',1,1,now(),now() + interval '1 hour','seed-pv','seed-cap','seed-ctv','{}'::jsonb,repeat('a',64))";
      const allocation = "INSERT INTO vynvori_ledger.ledger_quote_allocations(quote_version_id,operation_index,hold_units,charge_units) VALUES('seed-quote-probe-v1',0,1,1)";
      const seed: Record<string, string> = {
        ledger_quote_lineages: `${quoteProfile}; ${lineage}`,
        ledger_quotes: `${quoteProfile}; ${lineage}; ${promoQuote}`,
        ledger_quote_allocations: `${quoteProfile}; ${lineage}; ${bundleQuote}; ${allocation}`,
      };
      for (const [table, sql] of Object.entries(seed)) {
        await client.query("BEGIN");
        try { await client.query(sql); await assert.rejects(client.query(down3), /refusing rollback: rows exist/, table); } finally { await client.query("ROLLBACK"); }
      }
      for (const table of ["ledger_quote_lineages", "ledger_quotes", "ledger_quote_allocations"]) assert.equal((await client.query(`SELECT to_regclass('vynvori_ledger.${table}') IS NULL AS gone`)).rows[0].gone, false, "refused rollbacks leave the tables intact");
      await client.query("INSERT INTO vynvori_ledger_migrations.applied(file,sha256) VALUES('0004_future_step.sql', repeat('b',64))");
      await assert.rejects(client.query(down3), /later ledger migration is applied/);
      await client.query("DELETE FROM vynvori_ledger_migrations.applied WHERE file='0004_future_step.sql'");
    });
    await t.test("0003 down removes the quote tables and their functions; 0002's objects are untouched", async () => {
      await client.query(down3);
      for (const table of ["ledger_quote_lineages", "ledger_quotes", "ledger_quote_allocations"]) assert.equal((await client.query(`SELECT to_regclass('vynvori_ledger.${table}') IS NULL AS gone`)).rows[0].gone, true, table);
      for (const fn of ["ledger_quotes_check_version", "ledger_quote_check_allocation_sums"]) assert.equal((await client.query("SELECT to_regprocedure($1) IS NULL AS gone", [`vynvori_ledger.${fn}()`])).rows[0].gone, true, fn);
      assert.equal((await client.query("SELECT to_regclass('vynvori_ledger.wallets') IS NULL AS gone")).rows[0].gone, false, "0002's objects remain");
      assert.deepEqual((await client.query("SELECT file FROM vynvori_ledger_migrations.applied ORDER BY file")).rows.map(r => r.file), ["0001_ledger_schema.sql", "0002_wallet_ledger.sql"]);
      await assert.rejects(client.query(down3), /not applied/);
    });
    await t.test("0002 rollback refuses while any ledger table holds a row, and while a later migration is journaled", async () => {
      const seed: Record<string, string> = {
        wallets: "INSERT INTO vynvori_identity.profiles(id,issuer,subject) VALUES('00000000-0000-4000-8000-000000000001','https://synthetic.invalid','rollback-probe'); INSERT INTO vynvori_ledger.wallets(user_id) VALUES('00000000-0000-4000-8000-000000000001')",
        ledger_commands: "INSERT INTO vynvori_identity.profiles(id,issuer,subject) VALUES('00000000-0000-4000-8000-000000000001','https://synthetic.invalid','rollback-probe'); INSERT INTO vynvori_ledger.ledger_commands(command_id,scope,idempotency_key,request_sha256,user_id,command_kind,outcome) VALUES('00000000-0000-4000-8000-0000000000c1','00000000-0000-4000-8000-000000000001:probe','probe-key-0123456789',repeat('a',64),'00000000-0000-4000-8000-000000000001','probe','applied')",
        ledger_grant_sources: "INSERT INTO vynvori_ledger.ledger_grant_sources(grant_source_id,kind,label) VALUES('00000000-0000-4000-8000-0000000000a1','synthetic_test','probe')",
        ledger_entries: "INSERT INTO vynvori_identity.profiles(id,issuer,subject) VALUES('00000000-0000-4000-8000-000000000001','https://synthetic.invalid','rollback-probe'); INSERT INTO vynvori_ledger.wallets(user_id) VALUES('00000000-0000-4000-8000-000000000001'); INSERT INTO vynvori_ledger.ledger_commands(command_id,scope,idempotency_key,request_sha256,user_id,command_kind,outcome) VALUES('00000000-0000-4000-8000-0000000000c1','00000000-0000-4000-8000-000000000001:probe','probe-key-0123456789',repeat('a',64),'00000000-0000-4000-8000-000000000001','probe','applied'); INSERT INTO vynvori_ledger.ledger_grant_sources(grant_source_id,kind,label) VALUES('00000000-0000-4000-8000-0000000000a1','synthetic_test','probe'); INSERT INTO vynvori_ledger.ledger_entries(entry_id,user_id,command_id,entry_kind,delta_available,delta_reserved,delta_held,delta_consumed,delta_external,grant_source_id,source_ref,cause_kind,cause_ref) VALUES('00000000-0000-4000-8000-0000000000e1','00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-0000000000c1','grant',5,0,0,0,-5,'00000000-0000-4000-8000-0000000000a1','probe','grant','00000000-0000-4000-8000-0000000000a1:probe')",
      };
      for (const [table, sql] of Object.entries(seed)) {
        await client.query("BEGIN");
        try { await client.query(sql); await assert.rejects(client.query(down2), /refusing rollback: rows exist/, table); } finally { await client.query("ROLLBACK"); }
      }
      assert.ok(await relations() > 0, "refused rollbacks leave the tables intact");
      await client.query("INSERT INTO vynvori_ledger_migrations.applied(file,sha256) VALUES('0003_future_step.sql', repeat('b',64))");
      await assert.rejects(client.query(down2), /later ledger migration is applied/);
      await client.query("DELETE FROM vynvori_ledger_migrations.applied WHERE file='0003_future_step.sql'");
    });
    await t.test("up -> down -> up on an empty ledger: 0002 down removes tables and functions; 0001 down then removes both schemas", async () => {
      await client.query(down2);
      assert.equal(await relations(), 0); assert.equal(await functions(), 0);
      assert.deepEqual((await client.query("SELECT file FROM vynvori_ledger_migrations.applied")).rows.map(r => r.file), ["0001_ledger_schema.sql"]);
      await assert.rejects(client.query(down2), /not applied/);
      await client.query("CREATE TABLE vynvori_ledger.synthetic_probe(id int)");
      await assert.rejects(client.query(down1), /refusing rollback/);
      assert.equal((await schemas()).length, 2, "a refused rollback leaves both schemas intact");
      await client.query("DROP TABLE vynvori_ledger.synthetic_probe");
      await client.query(down1);
      assert.deepEqual(await schemas(), []);
      assert.equal((await applyLedgerMigrations(client, expected)).applied, 13);
      assert.deepEqual(await schemas(), ["vynvori_ledger", "vynvori_ledger_migrations"]);
      await client.query(down13); await client.query(down12); await client.query(down11); await client.query(down10); await client.query(down9); await client.query(down8); await client.query(down7); await client.query(down6); await client.query(down5); await client.query(down4); await client.query(down3); await client.query(down2); await client.query(down1); await assert.rejects(client.query(down1), /schema not present/);
      assert.equal((await applyLedgerMigrations(client, expected)).applied, 13);
    });
    await t.test("the in-transaction identity check rejects a different database or role than expected", async () => {
      await assert.rejects(applyLedgerMigrations(client, { ...expected, database: databaseFor("fixture") }), code("TARGET_REJECTED"));
      const role = "m7_probe_" + randomBytes(6).toString("hex"); // roles are cluster-global: never a fixed name
      await client.query(`CREATE ROLE ${role} NOLOGIN`); await client.query(`SET ROLE ${role}`);
      try { await assert.rejects(applyLedgerMigrations(client, expected), code("TARGET_REJECTED")); } finally { await client.query("RESET ROLE"); await client.query(`DROP ROLE ${role}`); }
      const fake = (u: string, su: string) => ({ query: async () => ({ rows: [{ u, su }] }) });
      await assert.rejects(assertServerIsDisposableSynthetic(fake("postgres", "on")), /non-disposable server/, "wrong user");
      await assert.rejects(assertServerIsDisposableSynthetic(fake("app", "on")), /non-disposable server/, "wrong user");
      await assert.rejects(assertServerIsDisposableSynthetic(fake("synthetic", "off")), /non-disposable server/, "not a superuser");
      await assert.rejects(assertServerIsDisposableSynthetic({ query: async () => ({ rows: [] }) }), /non-disposable server/, "no row");
      await assertServerIsDisposableSynthetic(fake("synthetic", "on"));
      await assertServerIsDisposableSynthetic(client);
    });
    await t.test("half state (schema without journal) is HISTORY_OR_SCHEMA_DRIFT", async () => {
      await client.query("DROP SCHEMA vynvori_ledger_migrations CASCADE");
      await assert.rejects(applyLedgerMigrations(client, expected), code("HISTORY_OR_SCHEMA_DRIFT"));
      await client.end(); client = await freshLedger("migrations");
    });
    await t.test("the identity prerequisite is enforced and the pool honours the D15 cap", async () => {
      await client.query(down13); await client.query(down12); await client.query(down11); await client.query(down10); await client.query(down9); await client.query(down8); await client.query(down7); await client.query(down6); await client.query(down5); await client.query(down4); await client.query(down3); await client.query(down2); await client.query(down1); await client.query("DROP SCHEMA vynvori_identity CASCADE");
      await assert.rejects(applyLedgerMigrations(client, expected), code("PREREQUISITE_MISSING"));
      const { pool, max, serverMax, degraded } = await ledgerPool("migrations", "standard");
      try { assert.ok(max <= POOL_CAPS.standard); assert.equal(degraded, serverMax - 3 < POOL_CAPS.standard); } finally { await pool.end(); }
    });
  } finally { await closeAll(); }
});
