import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import {
  SUPPORT_TERMINAL_STATES, SupportCaseStateV1Schema, SupportDeliveryStateV1Schema, SupportTemplateKeyV1Schema,
  type NotificationTransportPort, type SupportNotificationIntentV1,
} from "@vynvori/contracts/support-internal";
import { applySupportMigrations, supportMigrationPlan } from "../src/support-migrations";
import { addCustomerEvidence, assignCase, openCustomerCase, openSystemCase, transitionCase, type CaseCommandResult } from "../src/support-cases";
import {
  NOTICE_CODES, dispatchPendingNotices, enqueueNotice, findStaleNotices, getNoticeLogForStaff, listCustomerNotices, type BrandNoticeMap,
} from "../src/support-notifications";
import {
  CASELESS_TEMPLATE_KEYS, CASE_BOUND_TEMPLATE_KEYS, EXPLICIT_TEMPLATE_KEYS, NOTICE_CONTENT_RULE_IDS, NoticeRenderError, supportNoticeTemplateVersion, TERM_PLACEHOLDER,
  noticeContentViolations, renderNotice, type NoticeRenderInput,
} from "../src/support-templates";
import { NOTICE_TABLES, STORE, TEST_LIMITS, dropCaseRoles, insertProfile, newCaseRoles, poolAsRole, prepareCaseRuntime, seedStaff } from "./support-cases-fixture";
import { databaseFor, dropSupport, freshSupport, supportTarget } from "./support-fixture";

/**
 * M8a SA5 (ADR-0027 D9): notices, templates, the outbox and the attempt log. The pure tests always run. The Postgres tests need the CI `db-integration` job (or a
 * local throwaway server); without a database they skip and are reported NOT_RUN, never as a pass. Pool budget: runtime 3, writer 1, one admin (5 at most).
 */
const here = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const migrationSql = () => readFileSync(here("../support-migrations/0005_notifications.sql"), "utf8");
const rollbackSql = () => readFileSync(here("../support-migrations/rollback/0005_notifications.down.sql"), "utf8");
const rollback8Sql = () => readFileSync(here("../support-migrations/rollback/0010_rate_limits.down.sql"), "utf8") + "\n" + readFileSync(here("../support-migrations/rollback/0009_remedies_hardening.down.sql"), "utf8") + "\n" + readFileSync(here("../support-migrations/rollback/0008_quarantine_releases.down.sql"), "utf8") + "\n" + readFileSync(here("../support-migrations/rollback/0007_remedies.down.sql"), "utf8") + "\n" + readFileSync(here("../support-migrations/rollback/0006_reconciliation.down.sql"), "utf8"); // 0008 (SA9) and 0006 (SA7, rolled back right after it) sit above 0005: it goes first
const strip = (sql: string) => sql.split("\n").filter(line => !line.trim().startsWith("--")).join("\n");
const stripSource = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").filter(line => !line.trim().startsWith("//")).join("\n");
const STATES = SupportCaseStateV1Schema.options, KEYS = SupportTemplateKeyV1Schema.options;
const BRAND = Object.freeze({ brandName: "Vynvori" });
const BRANDS: BrandNoticeMap = Object.freeze({ [STORE]: BRAND });

/** The quoted items of one array-returning SQL function, sorted. */
function arrayOf(sql: string, functionName: string) {
  const start = sql.indexOf("CREATE FUNCTION vynvori_support." + functionName + "(");
  assert.ok(start >= 0, functionName);
  const body = sql.slice(start, sql.indexOf("$fn$;", start + 10));
  return [...body.matchAll(/'([^']+)'/g)].map(match => match[1]!).sort();
}

const inputFor = (templateKey: string, over: Partial<NoticeRenderInput> = {}): NoticeRenderInput => {
  const base = { templateKey, templateVersion: supportNoticeTemplateVersion(), noticeClass: null, amounts: null, brand: BRAND };
  if (templateKey === "case_status_changed") return { ...base, noticeClass: "review", ...over };
  if (templateKey === "objective_nonconformance_decision") return { ...base, noticeClass: "upheld", ...over };
  if (templateKey === "reconciliation_resolved_verified") return { ...base, amounts: { heldUnits: 10, settledUnits: 7, releasedUnits: 3 }, ...over };
  return { ...base, ...over };
};
const renderCode = (input: NoticeRenderInput) => { try { renderNotice(input); } catch (error) { assert.ok(error instanceof NoticeRenderError); return error.code; } return "rendered"; };

// ---- pure: templates -------------------------------------------------------------------------------------------------------------------------

test("pure: every contract template key has fixed text, the case-bound and caseless sets partition the keys, and the explicit set is a subset of the case-bound one", () => {
  assert.deepEqual([...CASE_BOUND_TEMPLATE_KEYS, ...CASELESS_TEMPLATE_KEYS].sort(), [...KEYS].sort());
  assert.equal(new Set([...CASE_BOUND_TEMPLATE_KEYS, ...CASELESS_TEMPLATE_KEYS]).size, KEYS.length, "disjoint");
  for (const key of EXPLICIT_TEMPLATE_KEYS) assert.ok((CASE_BOUND_TEMPLATE_KEYS as readonly string[]).includes(key), key);
  for (const key of KEYS) {
    const rendered = renderNotice(inputFor(key));
    assert.ok(rendered.title.length > 0 && rendered.body.length > 0, key);
    assert.ok(rendered.text.startsWith(rendered.title + "\n\n" + rendered.body) && rendered.text.endsWith("\n\nVynvori"), "brand last: " + key);
    assert.ok(Object.isFrozen(rendered), key);
  }
  for (const noticeClass of ["review", "needs_info", "next_step", "closed"]) assert.ok(renderNotice(inputFor("case_status_changed", { noticeClass })).body.length > 0, noticeClass);
  for (const noticeClass of ["upheld", "not_upheld"]) assert.ok(renderNotice(inputFor("objective_nonconformance_decision", { noticeClass })).body.length > 0, noticeClass);
});

test("pure: a term the founder has not approved shows the marked placeholder, in exactly the four notices that need one, and nowhere else", () => {
  const withPlaceholder = KEYS.filter(key => renderNotice(inputFor(key)).text.includes(TERM_PLACEHOLDER)).sort();
  assert.deepEqual(withPlaceholder, ["case_remedied", "objective_nonconformance_decision", "package_authorization_receipt", "remaining_slot_forfeiture_disclosed"]);
  assert.ok(!renderNotice(inputFor("objective_nonconformance_decision", { noticeClass: "not_upheld" })).text.includes(TERM_PLACEHOLDER), "the not-upheld decision promises nothing");
  assert.equal(TERM_PLACEHOLDER, "[terms not yet approved]");
});

test("pure: the content rules each fire on their own input, digits are allowed only where an amount is named, and every shipped template is clean", () => {
  assert.deepEqual([...NOTICE_CONTENT_RULE_IDS].sort(), ["email", "internal_detail", "link", "long_hex", "number", "provider_or_cost", "time_promise", "unapproved_remedy", "uuid"]);
  const bad: [string, string][] = [
    ["see https://example.invalid/x", "link"], ["open www.example.invalid", "link"], ["write to someone@example.invalid", "email"],
    ["case 0b7e1a54-2c3d-4e5f-8a9b-0c1d2e3f4a5b", "uuid"], ["ref deadbeefdeadbeef0123", "long_hex"], ["we reply within a day", "time_promise"], ["done soon", "time_promise"],
    ["the provider charged us", "provider_or_cost"], ["our cost was high", "provider_or_cost"], ["your idempotency value", "internal_detail"], ["a staff member", "internal_detail"],
    ["we will refund you", "unapproved_remedy"], ["a compensation plan", "unapproved_remedy"], ["you have 3 credits", "number"],
  ];
  for (const [text, rule] of bad) assert.ok(noticeContentViolations(text).includes(rule), text + " -> " + rule);
  assert.deepEqual(noticeContentViolations("You have 3 credits.", ["3"]), [], "the named amount is allowed");
  assert.ok(noticeContentViolations("You have 30 credits.", ["3"]).includes("number"), "an amount that is not named is not allowed, even as part of another number");
  assert.deepEqual(noticeContentViolations("We are looking at your case."), []);
  for (const key of KEYS) assert.deepEqual(noticeContentViolations(renderNotice(inputFor(key)).title + "\n" + renderNotice(inputFor(key)).body, key === "reconciliation_resolved_verified" ? ["10", "7", "3"] : []), [], key);
});

test("pure: a render failure is a code and nothing else; brand and legal-entity strings are validated; amounts must add up", () => {
  assert.equal(renderCode(inputFor("nonsense")), "UNKNOWN_TEMPLATE");
  assert.equal(renderCode(inputFor("case_created", { templateVersion: 2 })), "UNKNOWN_VERSION");
  assert.equal(renderCode(inputFor("case_created", { brand: undefined })), "NO_BRAND");
  for (const brandName of ["", "   ", "x".repeat(81), "Bad<b>", "two\nlines", "tab\there", "nul\u0000", "sep x"]) assert.equal(renderCode(inputFor("case_created", { brand: { brandName } })), "BAD_BRAND", JSON.stringify(brandName));
  for (const legalEntityLine of ["", "x".repeat(201), "<i>Co</i>", "a\u0085b"]) assert.equal(renderCode(inputFor("case_created", { brand: { brandName: "Vynvori", legalEntityLine } })), "BAD_BRAND", JSON.stringify(legalEntityLine));
  assert.equal(renderCode(inputFor("case_created", { brand: { brandName: "x".repeat(80) } })), "rendered");
  const withLegal = renderNotice(inputFor("case_created", { brand: { brandName: "Vynvori", legalEntityLine: "Example Entity 12" } }));
  assert.equal(withLegal.legalEntityLine, "Example Entity 12"); assert.ok(withLegal.text.endsWith("\n\nVynvori\nExample Entity 12"), "a digit in a founder legal line is not a content hit");
  assert.equal(renderNotice(inputFor("case_created", { brand: { brandName: "Vynvori", legalEntityLine: null } })).legalEntityLine, null);
  assert.equal(renderCode(inputFor("case_status_changed", { noticeClass: null })), "BAD_CLASS");
  assert.equal(renderCode(inputFor("case_status_changed", { noticeClass: "received" })), "BAD_CLASS", "'received' is never a status notice");
  assert.equal(renderCode(inputFor("case_status_changed", { noticeClass: "constructor" })), "BAD_CLASS", "a class is looked up as an own key");
  assert.equal(renderCode(inputFor("objective_nonconformance_decision", { noticeClass: "closed" })), "BAD_CLASS");
  assert.equal(renderCode(inputFor("case_created", { noticeClass: "review" })), "BAD_CLASS");
  assert.equal(renderCode(inputFor("reconciliation_resolved_verified", { noticeClass: "review" })), "BAD_CLASS");
  assert.equal(renderCode(inputFor("case_created", { amounts: { heldUnits: 1, settledUnits: 1, releasedUnits: 0 } })), "BAD_AMOUNTS");
  assert.equal(renderCode(inputFor("case_status_changed", { amounts: { heldUnits: 1, settledUnits: 1, releasedUnits: 0 } })), "BAD_AMOUNTS");
  for (const amounts of [null, { heldUnits: 10, settledUnits: 7, releasedUnits: 2 }, { heldUnits: -1, settledUnits: -1, releasedUnits: 0 }, { heldUnits: 1.5, settledUnits: 1, releasedUnits: 0.5 }, { heldUnits: Number.MAX_SAFE_INTEGER + 1, settledUnits: Number.MAX_SAFE_INTEGER + 1, releasedUnits: 0 }])
    assert.equal(renderCode(inputFor("reconciliation_resolved_verified", { amounts })), "BAD_AMOUNTS", JSON.stringify(amounts));
  const rendered = renderNotice(inputFor("reconciliation_resolved_verified"));
  assert.ok(rendered.body.includes("Credits held: 10.") && rendered.body.includes("Credits settled: 7.") && rendered.body.includes("Credits released back to you: 3."));
  try { renderNotice(inputFor("case_created", { brand: { brandName: "SECRET-BRAND-<x>" } })); assert.fail("must throw"); } catch (error) {
    assert.ok(error instanceof NoticeRenderError); assert.equal(error.message, error.code); assert.ok(!String(error.stack).includes("SECRET-BRAND"), "the brand string never reaches an error");
  }
});

// ---- pure: the SQL catalogue equals the TypeScript catalogue ----------------------------------------------------------------------------------

test("pure: the SQL template, class, state and version catalogues equal the contracts and the template module", () => {
  const sql = migrationSql();
  assert.deepEqual(arrayOf(sql, "support_notice_template_keys"), [...KEYS].sort());
  assert.deepEqual(arrayOf(sql, "support_notice_case_template_keys"), [...CASE_BOUND_TEMPLATE_KEYS].sort());
  assert.deepEqual(arrayOf(sql, "support_notice_explicit_template_keys"), [...EXPLICIT_TEMPLATE_KEYS].sort());
  assert.deepEqual(arrayOf(sql, "support_notice_delivery_states"), [...SupportDeliveryStateV1Schema.options].sort());
  assert.deepEqual(arrayOf(sql, "support_notice_classes"), ["closed", "needs_info", "next_step", "not_upheld", "review", "upheld"]);
  assert.match(sql, /support_notice_template_version\(\) RETURNS integer[^$]*\$fn\$\s*SELECT (\d+)\s*\$fn\$;/);
  assert.equal(Number(/support_notice_template_version\(\) RETURNS integer[^$]*\$fn\$\s*SELECT (\d+)/.exec(sql)![1]), supportNoticeTemplateVersion(), "SQL and TypeScript carry the same template version");
  const body = sql.slice(sql.indexOf("support_notice_state_class(p_state text)"), sql.indexOf("$fn$;", sql.indexOf("support_notice_state_class(p_state text)")));
  const map = new Map([...body.matchAll(/WHEN '(\w+)' THEN '(\w+)'/g)].map(match => [match[1]!, match[2]!] as const));
  assert.deepEqual([...map.keys()].sort(), [...STATES].sort(), "the class map is total over the ten case states");
  assert.deepEqual([...map].filter(([, cls]) => cls === "closed").map(([state]) => state).sort(), [...SUPPORT_TERMINAL_STATES].sort(), "the closed class is exactly the terminal states");
  assert.ok([...map.values()].every(cls => ["received", "review", "needs_info", "next_step", "closed"].includes(cls)));
});

// ---- pure: the migration and its rollback ------------------------------------------------------------------------------------------------------

test("pure: the migration is additive, grants nothing, pins search_path on every function, keeps seven definers, and holds no email, money, ledger or Medusa reference", () => {
  const code = strip(migrationSql());
  assert.ok(!/^\s*GRANT\b/im.test(code) && !/\bCREATE\s+ROLE\b/i.test(code) && !/\bALTER\s+(ROLE|USER|SYSTEM|FUNCTION)/i.test(code) && !/\bOWNER\s+TO\b/i.test(code), "no grant, role or owner change");
  assert.ok(!/\bCASCADE\b/i.test(code) && !/\bEXECUTE\s+(format|'|\$)/i.test(code) && !/\bTRUNCATE\b/i.test(code.replace(/BEFORE TRUNCATE/g, "")), "no CASCADE, no dynamic SQL, no truncate");
  assert.ok(!/\bDELETE\s+FROM\b|\bDROP\b|\bUPDATE\s+vynvori/i.test(code), "no delete, drop or update of an earlier row or table");
  const alters = [...code.matchAll(/ALTER TABLE ([\w.]+) ENABLE ALWAYS TRIGGER (\w+)/g)];
  assert.equal(alters.length, 9, "every guard and the case-event trigger is ENABLE ALWAYS");
  assert.equal([...code.matchAll(/\bALTER\s+TABLE\b/gi)].length, 9, "the only ALTER TABLE statements are those nine");
  assert.deepEqual(alters.filter(match => match[1] === "vynvori_support.case_events").map(match => match[2]), ["case_events_zzz_notice"], "the only change to an earlier table is its one new trigger");
  assert.equal([...code.matchAll(/CREATE FUNCTION vynvori_support\.\w+\(/g)].length, 25);
  assert.equal([...code.matchAll(/SET search_path = pg_catalog, pg_temp/g)].length, 25, "every function pins search_path with pg_temp last");
  assert.equal([...code.matchAll(/SECURITY DEFINER/g)].length, 7, "the case-event trigger and the six commands");
  assert.equal([...code.matchAll(/CREATE TABLE vynvori_support\.\w+\(/g)].length, 2);
  assert.equal([...code.matchAll(/REVOKE ALL ON FUNCTION vynvori_support\.\w+\([^)]*\) FROM PUBLIC/g)].length, 11, "every non-pure function is revoked from PUBLIC");
  assert.ok(!/\bemail\b|\bmail\b|\baddress\b|\bphone\b/i.test(code), "no recipient address exists anywhere");
  assert.ok(!/\b(price|cents|currency|invoice|payment|cost)\w*\s+(integer|bigint|numeric|int|text|decimal|money)/i.test(code), "no money or provider-cost column");
  assert.ok(!/vynvori_ledger|vynvori_composition|medusa|stripe/i.test(code), "no reference to the ledger, composition store, Medusa or a payment processor");
  assert.ok(!/\bDEFAULT\s+\d/i.test(code) && !/\bDEFAULT\s+'\d/.test(code), "no numeric default: founder values stay unset");
  assert.ok(!/\b(body|subject|content|text_body|html|message|recipient_email|token|secret|signed)\w*\s+text/i.test(code.replace(/template_key text|notice_class text|state text|reason_code text|storefront_id text|enqueued_by_\w+ text/g, "")), "no free-text content column");
});

test("pure: the rollback is one guarded block, refuses real notice data, drops exactly what the migration created, grants nothing and deletes nothing but its own journal row", () => {
  const down = strip(rollbackSql()), up = strip(migrationSql());
  assert.ok(!/^\s*GRANT\b/im.test(down) && !/\bCASCADE\b/i.test(down) && !/\bTRUNCATE\b/i.test(down) && !/DELETE\s+FROM\s+vynvori_support\./i.test(down));
  assert.deepEqual([...down.matchAll(/DELETE FROM ([\w.]+)/g)].map(match => match[1]), ["vynvori_support_migrations.applied"], "only the journal row");
  assert.equal([...down.matchAll(/^DO \$rollback\$/gm)].length, 1, "one DO block: a failed guard is never followed by a surviving DROP");
  assert.match(down, /pg_advisory_xact_lock\(742110, 8\)/);
  assert.match(down, /transaction_isolation'\) <> 'read committed'/);
  assert.match(down, /LOCK TABLE vynvori_support\.case_events, vynvori_support\.support_outbox, vynvori_support\.notification_attempts IN ACCESS EXCLUSIVE MODE/);
  assert.match(down, /EXISTS \(SELECT 1 FROM vynvori_support\.support_outbox\) OR EXISTS \(SELECT 1 FROM vynvori_support\.notification_attempts\)/);
  assert.ok(down.indexOf("LOCK TABLE") < down.indexOf("rows exist in the notice tables") && down.indexOf("rows exist in the notice tables") < down.indexOf("DROP TRIGGER"), "lock, then the emptiness check, then any drop");
  assert.equal([...down.matchAll(/DROP TRIGGER/g)].length, 1); assert.equal([...down.matchAll(/DROP TABLE/g)].length, 2);
  const created = [...up.matchAll(/CREATE FUNCTION vynvori_support\.(\w+)\(([^)]*)\)/g)].map(match => match[1]! + "(" + match[2]!.split(",").map(part => part.trim().split(/\s+/).slice(1).join(" ")).filter(Boolean).join(",") + ")").sort();
  const dropped = [...down.matchAll(/DROP FUNCTION vynvori_support\.(\w+)\(([^)]*)\)/g)].map(match => match[1]! + "(" + match[2] + ")").sort();
  assert.equal(dropped.length, 25);
  assert.deepEqual(dropped, created, "the rollback drops every function the migration created, with its signature, and nothing else");
  assert.ok(down.indexOf("DROP TABLE vynvori_support.notification_attempts") < down.indexOf("DROP TABLE vynvori_support.support_outbox"), "the child table goes first");
});

// ---- pure: the library -----------------------------------------------------------------------------------------------------------------------

test("pure: the library and the templates never read the environment, a clock or the network, never write a table, and are server-only", () => {
  for (const file of ["../src/support-notifications.ts", "../src/support-templates.ts"]) {
    const raw = readFileSync(here(file), "utf8"), source = stripSource(raw);
    assert.ok(raw.startsWith('import "server-only";'), file + " is server-only");
    assert.ok(!/process\.env|import\.meta\.env/.test(source), "configuration is passed in: " + file);
    assert.ok(!/setInterval|setTimeout|setImmediate|Date\.now|new Date\(\)|performance\.now|Math\.random/.test(source), "no timer, no clock, no randomness: " + file);
    assert.ok(!/\bfetch\(|node:(http|https|net|tls|dns|child_process)|from "(nodemailer|@sendgrid|resend|postmark|twilio|aws-sdk|@aws-sdk|openai|@anthropic-ai|stripe|@medusajs)/i.test(source), "no network, no mail or provider client: " + file);
    assert.ok(!/INSERT\s+INTO|UPDATE\s+vynvori|DELETE\s+FROM|TRUNCATE/i.test(source), "the library issues no table write, only definer functions: " + file);
    assert.ok(!/vynvori_ledger|vynvori_composition|medusa/i.test(source), "no ledger, composition or Medusa access: " + file);
    assert.ok(!/\bretry\s*\(|while\s*\(true\)|for\s*\(\s*;\s*;\s*\)/i.test(source), "no retry loop: " + file);
  }
  const library = stripSource(readFileSync(here("../src/support-notifications.ts"), "utf8"));
  assert.ok(!/DEFAULT_|\blimit\s*=\s*\d|retryLimit\s*=\s*\d|cutoffSeconds\s*=\s*\d/.test(library), "no founder value has a default");
  assert.ok(/ProfileIdSchema = z\.guid\(\)\.refine/.test(library), "identity is a lowercase uuid profile id, never an email");
  assert.ok(!/\bemail\b|\baddress\b/i.test(library.replace(/identity is[^\n]*/g, "")), "the library resolves no address");
  const manifest = JSON.parse(readFileSync(here("../package.json"), "utf8")) as { exports: Record<string, string> };
  assert.equal(manifest.exports["./support-notifications"], "./src/support-notifications.ts"); assert.equal(manifest.exports["./support-templates"], "./src/support-templates.ts");
});

test("pure: nothing under apps/ or packages/commerce imports the notice modules yet", () => {
  const offenders: string[] = [];
  const walk = (directory: string) => {
    for (const name of readdirSync(directory)) {
      if (name === "node_modules" || name === ".next") continue;
      const path = join(directory, name), info = statSync(path);
      if (info.isDirectory()) { walk(path); continue; }
      if (!/\.(ts|tsx|mjs|js)$/.test(name) || /\.test\.|[\\/]tests[\\/]/.test(path)) continue;
      if (/@vynvori\/db\/support-(notifications|templates)/.test(readFileSync(path, "utf8")) && !/[\\/]apps[\\/]web[\\/]src[\\/]server[\\/]support-runtime\.ts$/.test(path)) offenders.push(path); // SA10: the one gated composition root
    }
  };
  for (const root of [here("../../../apps"), here("../../commerce/src")]) walk(root);
  assert.deepEqual(offenders, [], "no runtime module imports the notice modules except the SA10 gated composition root (apps/web/src/server/support-runtime.ts)");
});

// ---- pure: the library against a scripted pool -------------------------------------------------------------------------------------------------

const fakePool = (behaviour: (sql: string, values: unknown[]) => Promise<{ rows: unknown[] }>) => { const calls: { sql: string; values: unknown[] }[] = []; const pool = { query: async (sql: string, values: unknown[]) => { calls.push({ sql, values }); return behaviour(sql, values); } } as unknown as Pool; return { pool, calls }; };
const ts = "2026-12-04T10:00:00.000000Z";
const noticeRow = (over: Record<string, unknown> = {}) => ({ noticeId: randomUUID(), caseId: randomUUID(), templateKey: "case_created", templateVersion: 1, noticeClass: null, heldUnits: null, settledUnits: null, releasedUnits: null, storefrontId: STORE, createdAt: ts, ...over });
const pendingRow = (over: Record<string, unknown> = {}) => ({ ...noticeRow(), eventSeq: 1, recipientProfileId: randomUUID(), latestState: null, ...over });

test("pure: malformed input is INVALID_REQUEST before any SQL; an email, an uppercase uuid, an unknown field and a missing page size never reach the database", async () => {
  const { pool, calls } = fakePool(async () => ({ rows: [] }));
  const good = { caseId: randomUUID(), eventSeq: 1, templateKey: "case_remedied" as const, actor: "closer" };
  for (const bad of [{ ...good, caseId: "x" }, { ...good, eventSeq: 0 }, { ...good, eventSeq: 1.5 }, { ...good, templateKey: "case_assigned" }, { ...good, templateKey: "package_authorization_receipt" }, { ...good, actor: "Bad Actor" }, { ...good, actor: "" }, { ...good, extra: 1 }, { ...good, amounts: { heldUnits: -1, settledUnits: 0, releasedUnits: 0 } }, { ...good, amounts: { heldUnits: 1, settledUnits: 1 } }, { ...good, recipient: "a@b.example" }])
    assert.deepEqual(await enqueueNotice(pool, bad as never), { ok: false, code: "INVALID_REQUEST" }, JSON.stringify(bad));
  const owner = randomUUID();
  for (const [who, page] of [["admin@vynvori.example", { limit: 5 }], [owner.toUpperCase(), { limit: 5 }], [owner, { limit: 0 }], [owner, { limit: 2147483647 }], [owner, {}], [owner, { limit: 5, after: { createdAt: "yesterday", noticeId: randomUUID() } }], [owner, { limit: 5, after: { createdAt: ts } }], [owner, { limit: 5, caseId: "nope" }], [owner, { limit: 5, extra: 1 }]] as const)
    assert.deepEqual(await listCustomerNotices(pool, who, page as never, BRANDS), { ok: false, code: "INVALID_REQUEST" }, JSON.stringify([who, page]));
  const staff = { actorProfileId: randomUUID(), caseId: randomUUID(), storefrontId: STORE };
  for (const bad of [{ ...staff, actorProfileId: "staff@vynvori.example" }, { ...staff, storefrontId: "*" }, { ...staff, storefrontId: "Vynvori" }, { ...staff, caseId: "x" }, { ...staff, correlationId: "a b" }, { ...staff, extra: 1 }, { ...staff, ownerProfileId: randomUUID() }])
    assert.deepEqual(await getNoticeLogForStaff(pool, bad as never), { ok: false, code: "INVALID_REQUEST" }, JSON.stringify(bad));
  for (const bad of [{ brands: BRANDS }, { brands: BRANDS, limit: 0 }, { brands: BRANDS, limit: 1.5 }, { brands: BRANDS, limit: 5, retryLimit: 0 }, { brands: BRANDS, limit: 5, retryLimit: -1 }, { limit: 5 }, { brands: { [STORE]: "Vynvori" }, limit: 5 }])
    assert.deepEqual(await dispatchPendingNotices(pool, bad as never), { code: "INVALID_REQUEST", outcomes: [] }, JSON.stringify(bad));
  for (const bad of [{ asOf: "2026-12-04", limit: 5 }, { asOf: new Date("nope"), limit: 5 }, { asOf: new Date(), limit: 0 }, { asOf: new Date(), limit: 5, cutoffSeconds: 0 }, { asOf: new Date(), limit: 5, cutoffSeconds: 1.5 }, { asOf: new Date(), limit: 5, extra: 1 }])
    assert.deepEqual(await findStaleNotices(pool, bad as never), { ok: false, code: "INVALID_REQUEST" }, JSON.stringify(bad));
  assert.equal(calls.length, 0, "nothing malformed reaches the database");
  assert.ok(!NOTICE_CODES.some(code => /DENIED_|NO_GRANT|REVOKED|EXPIRED|SELF/.test(code)), "a denial has one code");
});

test("pure: database answers map to typed results; a raw driver error is dropped; 22023 is INVALID_REQUEST; a malformed row is UNAVAILABLE; an unset stale cut-off runs no query", async () => {
  const caseId = randomUUID(), noticeId = randomUUID(), good = { caseId, eventSeq: 2, templateKey: "case_remedied" as const, actor: "closer" };
  assert.deepEqual(await enqueueNotice(fakePool(async () => ({ rows: [{ r: { ok: true, code: "OK", noticeId, replayed: false } }] })).pool, good), { ok: true, noticeId, replayed: false });
  for (const code of ["NOT_FOUND", "TEMPLATE_MISMATCH", "IDEMPOTENCY_CONFLICT"]) assert.deepEqual(await enqueueNotice(fakePool(async () => ({ rows: [{ r: { ok: false, code } }] })).pool, good), { ok: false, code });
  for (const row of [undefined, { r: null }, { r: { ok: true } }, { r: { ok: false, code: "DENIED" } }, { r: { ok: true, code: "OK", noticeId, replayed: false, extra: 1 } }, { r: { ok: false, code: "SQL_LEAK" } }])
    assert.deepEqual(await enqueueNotice(fakePool(async () => ({ rows: row === undefined ? [] : [row] })).pool, good), { ok: false, code: "UNAVAILABLE" }, JSON.stringify(row));
  const outage = await enqueueNotice(fakePool(async () => { throw Object.assign(new Error("connection string postgres://secret"), { code: "57P01" }); }).pool, good);
  assert.deepEqual(outage, { ok: false, code: "UNAVAILABLE" }); assert.ok(!JSON.stringify(outage).includes("secret"));
  assert.deepEqual(await enqueueNotice(fakePool(async () => { throw Object.assign(new Error("x"), { code: "22023" }); }).pool, good), { ok: false, code: "INVALID_REQUEST" });

  const owner = randomUUID(), row = noticeRow({ noticeId, caseId });
  const listed = await listCustomerNotices(fakePool(async () => ({ rows: [{ r: { ok: true, code: "OK", items: [row], next: null } }] })).pool, owner, { limit: 5 }, BRANDS);
  assert.ok(listed.ok && listed.items.length === 1 && listed.next === null);
  if (listed.ok) { const item = listed.items[0]!; assert.deepEqual(Object.keys(item).sort(), ["caseId", "createdAt", "noticeId", "rendered", "storefrontId", "templateKey"]); assert.ok(item.rendered !== null && item.rendered.text.includes("We received your report") && item.rendered.brandName === "Vynvori"); }
  const unrenderable = async (over: Record<string, unknown>, brands: BrandNoticeMap) => { const result = await listCustomerNotices(fakePool(async () => ({ rows: [{ r: { ok: true, code: "OK", items: [noticeRow(over)], next: null } }] })).pool, owner, { limit: 5 }, brands); assert.ok(result.ok); return result.ok ? result.items[0]!.rendered : undefined; };
  assert.equal(await unrenderable({}, {}), null, "an unknown brand is a notice that exists but cannot be worded: the page says so");
  assert.equal(await unrenderable({ storefrontId: "constructor" }, {}), null, "a brand is looked up as an own key");
  assert.equal(await unrenderable({ templateVersion: 7 }, BRANDS), null, "an unknown template version is never guessed");
  assert.equal(await unrenderable({ templateKey: "case_status_changed", noticeClass: null }, BRANDS), null);
  assert.equal(await unrenderable({ templateKey: "case_created", heldUnits: 1, settledUnits: 1, releasedUnits: 0 }, BRANDS), null, "amounts on a template that takes none");
  assert.equal(await unrenderable({}, { [STORE]: { brandName: "Vynvori<b>" } }), null);
  for (const bad of [undefined, { r: null }, { r: { ok: true, code: "OK", items: [{ ...row, recipient: "a@b.example" }], next: null } }, { r: { ok: true, code: "OK", items: [{ ...row, templateKey: "nope" }], next: null } }, { r: { ok: true, code: "OK", items: [], next: { createdAt: "x", noticeId } } }])
    assert.deepEqual(await listCustomerNotices(fakePool(async () => ({ rows: bad === undefined ? [] : [bad] })).pool, owner, { limit: 5 }, BRANDS), { ok: false, code: "UNAVAILABLE" }, JSON.stringify(bad));
  const staffArgs = { actorProfileId: randomUUID(), caseId, storefrontId: STORE };
  assert.deepEqual(await getNoticeLogForStaff(fakePool(async () => ({ rows: [{ r: { ok: false, code: "DENIED" } }] })).pool, staffArgs), { ok: false, code: "DENIED" });
  assert.deepEqual(await getNoticeLogForStaff(fakePool(async () => ({ rows: [{ r: { ok: false, code: "SQL_LEAK" } }] })).pool, staffArgs), { ok: false, code: "UNAVAILABLE" });

  const { pool, calls } = fakePool(async () => ({ rows: [] }));
  assert.deepEqual(await findStaleNotices(pool, { asOf: new Date(), limit: 5 }), { ok: true, configured: false, items: [] });
  assert.deepEqual(await findStaleNotices(pool, { asOf: new Date(), limit: 5, cutoffSeconds: null }), { ok: true, configured: false, items: [] });
  assert.equal(calls.length, 0, "an unset cut-off means no finding and no query");
  const stale = fakePool(async () => ({ rows: [{ r: { ok: true, code: "OK", items: [{ noticeId, caseId, templateKey: "case_created", storefrontId: STORE, latestState: "not_configured", ageSeconds: 99 }] } }] }));
  const found = await findStaleNotices(stale.pool, { asOf: new Date("2026-12-04T10:00:00.000Z"), limit: 5, cutoffSeconds: 60 });
  assert.ok(found.ok && found.configured && found.items.length === 1); assert.deepEqual(stale.calls[0]!.values, ["2026-12-04T10:00:00.000Z", 60, 5]);
});

/** A scripted database for the dispatcher: `pending` is what the work list returns, `record` answers each attempt write in order, and every step is logged in order. */
function scriptedDispatcher(pending: unknown[], record: (state: string, reason: string, step: number) => unknown, order: string[]) {
  let step = 0;
  return fakePool(async (sql, values) => {
    if (sql.includes("support_notice_pending")) { order.push("pending"); return { rows: [{ r: { ok: true, code: "OK", items: pending } }] }; }
    if (sql.includes("support_notice_attempt_record")) {
      order.push("record:" + String(values[1]) + "/" + String(values[2]));
      const answer = record(String(values[1]), String(values[2]), ++step);
      if (answer instanceof Error) throw answer;
      return { rows: [{ r: answer }] };
    }
    throw new Error("unexpected statement");
  });
}
const OK_ATTEMPT = (state: string) => ({ ok: true, code: "OK", attemptNo: 1, state });
const transportOf = (deliver: NotificationTransportPort["deliver"]): NotificationTransportPort => ({ deliver });

test("pure: dispatcher with no transport records not_configured once; a notice that is wrong in itself is a poison intent that is never sent, while a missing brand or newer template version is skipped without a record; the work list is asked for transport=false", async () => {
  const order: string[] = [], good = pendingRow(), orphan = pendingRow({ storefrontId: "memeskins" }), future = pendingRow({ templateVersion: 2 }), broken = pendingRow({ templateKey: "case_status_changed", noticeClass: null });
  const { pool, calls } = scriptedDispatcher([good, orphan, future, broken], state => OK_ATTEMPT(state), order);
  const report = await dispatchPendingNotices(pool, { brands: BRANDS, limit: 10 });
  assert.deepEqual(report, { code: "OK", outcomes: [{ noticeId: good.noticeId, outcome: "not_configured" }, { noticeId: orphan.noticeId, outcome: "skipped" }, { noticeId: future.noticeId, outcome: "skipped" }, { noticeId: broken.noticeId, outcome: "poison" }] });
  assert.deepEqual(order, ["pending", "record:not_configured/no_transport", "record:failed/poison_intent"], "a brand that is not configured yet and a template version newer than this code are skipped WITHOUT a record (configuration fixes them); only a notice that is wrong in itself is a permanent poison intent");
  assert.deepEqual(calls[0]!.values, [false, null, 10], "no transport, no retry limit (unset), the caller's page size");
  assert.ok(!JSON.stringify(report).includes("Vynvori"), "the report carries ids and outcome words only");
});

test("pure: dispatcher with a transport claims first (committed), then delivers references only, then records; a retry claim carries the retry reason and the founder limit", async () => {
  const order: string[] = [], fresh = pendingRow(), retry = pendingRow({ latestState: "failed" }), intents: SupportNotificationIntentV1[] = [];
  const { pool, calls } = scriptedDispatcher([fresh, retry], state => OK_ATTEMPT(state), order);
  const transport = transportOf(async intent => { order.push("deliver"); intents.push(intent); return { state: "sent" }; });
  const report = await dispatchPendingNotices(pool, { transport, brands: BRANDS, limit: 10, retryLimit: 3 });
  assert.deepEqual(report.outcomes.map(outcome => outcome.outcome), ["sent", "sent"]);
  assert.deepEqual(order, ["pending", "record:queued/claimed", "deliver", "record:sent/sent_by_transport", "record:queued/retry_claimed", "deliver", "record:sent/sent_by_transport"], "claim, deliver, record: one notice at a time");
  assert.deepEqual(calls[0]!.values, [true, 3, 10]); assert.ok(calls.filter(call => call.sql.includes("attempt_record")).every(call => call.values[3] === 3));
  assert.deepEqual(Object.keys(intents[0]!).sort(), ["caseId", "eventSeq", "recipientUserId", "storefrontId", "templateKey"], "the transport gets references only: no body, no address, no brand");
  assert.equal(intents[0]!.recipientUserId, fresh.recipientProfileId);
});

test("pure: a transport that throws or answers nonsense is an unknown outcome, recorded and never repeated; its message never reaches the report", async () => {
  const behaviours: ((intent: SupportNotificationIntentV1) => Promise<unknown>)[] = [async () => { throw new Error("smtp password hunter2"); }, async () => ({ state: "queued" }), async () => ({ state: "delivered", extra: 1, body: "x" }), async () => undefined, async () => ({})];
  for (const behave of behaviours) {
    const order: string[] = [], notice = pendingRow();
    const { pool } = scriptedDispatcher([notice], state => OK_ATTEMPT(state), order);
    let delivered = 0;
    const report = await dispatchPendingNotices(pool, { transport: transportOf(async intent => { delivered += 1; return (await behave(intent)) as never; }), brands: BRANDS, limit: 5, retryLimit: 5 });
    assert.equal(delivered, 1, "called once, never again");
    if (report.outcomes[0]!.outcome === "delivered") { assert.deepEqual(order, ["pending", "record:queued/claimed", "record:delivered/delivered_by_transport"], "extra fields on a valid answer are ignored, never stored"); continue; }
    assert.deepEqual(report.outcomes, [{ noticeId: notice.noticeId, outcome: "outcome_unknown" }]);
    assert.deepEqual(order, ["pending", "record:queued/claimed", "record:failed/outcome_unknown"]);
    assert.ok(!JSON.stringify(report).includes("hunter2"));
  }
});

test("pure: a lost claim race is skipped and nothing is sent; a result that cannot be recorded is unrecorded; a database failure stops the run by id only", async () => {
  for (const refusal of ["NOT_ALLOWED", "CONFLICT", "RETRY_NOT_ALLOWED", "NOT_FOUND"]) {
    const order: string[] = [], notice = pendingRow();
    let delivered = 0;
    const { pool } = scriptedDispatcher([notice], () => ({ ok: false, code: refusal }), order);
    const report = await dispatchPendingNotices(pool, { transport: transportOf(async () => { delivered += 1; return { state: "sent" }; }), brands: BRANDS, limit: 5 });
    assert.deepEqual(report.outcomes, [{ noticeId: notice.noticeId, outcome: "skipped" }], refusal); assert.equal(delivered, 0, "a refused claim sends nothing");
  }
  const notice = pendingRow();
  const lost = await dispatchPendingNotices(scriptedDispatcher([notice], (state, reason) => (reason === "claimed" ? OK_ATTEMPT(state) : { ok: false, code: "CONFLICT" }), []).pool, { transport: transportOf(async () => ({ state: "sent" })), brands: BRANDS, limit: 5 });
  assert.deepEqual(lost.outcomes, [{ noticeId: notice.noticeId, outcome: "unrecorded" }]);
  const [first, second] = [pendingRow(), pendingRow()];
  let delivered = 0;
  const crashed = await dispatchPendingNotices(scriptedDispatcher([first, second], () => new Error("postgres://user:secret@host/db"), []).pool, { transport: transportOf(async () => { delivered += 1; return { state: "sent" }; }), brands: BRANDS, limit: 5 });
  assert.deepEqual(crashed, { code: "UNAVAILABLE", outcomes: [{ noticeId: first.noticeId, outcome: "unrecorded" }] }, "stops at the first database failure: the second notice is untouched");
  assert.equal(delivered, 0); assert.ok(!JSON.stringify(crashed).includes("secret"));
  assert.deepEqual(await dispatchPendingNotices(fakePool(async () => ({ rows: [{ r: { ok: true, code: "OK", items: [{ ...pendingRow(), email: "a@b.example" }] } }] })).pool, { brands: BRANDS, limit: 5 }), { code: "UNAVAILABLE", outcomes: [] });
  assert.deepEqual(await dispatchPendingNotices(fakePool(async () => { throw Object.assign(new Error("x"), { code: "22023" }); }).pool, { brands: BRANDS, limit: 5 }), { code: "INVALID_REQUEST", outcomes: [] });
});

test("pure: the dispatcher never has two deliveries in flight", async () => {
  const notices = [pendingRow(), pendingRow(), pendingRow()];
  let inFlight = 0, peak = 0;
  const { pool } = scriptedDispatcher(notices, state => OK_ATTEMPT(state), []);
  const transport = transportOf(async () => { inFlight += 1; peak = Math.max(peak, inFlight); await new Promise(resolve => setImmediate(resolve)); inFlight -= 1; return { state: "sent" }; });
  const report = await dispatchPendingNotices(pool, { transport, brands: BRANDS, limit: 5 });
  assert.equal(report.outcomes.length, 3); assert.equal(peak, 1, "no burst: one notice at a time");
});

// ---- Postgres ----------------------------------------------------------------------------------------------------------------------------------

type Row = Record<string, unknown>;
const sqlMessage = (pattern: RegExp) => (error: unknown) => pattern.test((error as Error).message);
const GUARD = /notices are written only by the notice functions/;
const APPEND_ONLY = /append-only|reject|cannot truncate a table referenced in a foreign key/i;

test("0005 notifications: journal, empty tables, privileges and the case-event notices, end to end (Postgres)", { skip: supportTarget.skip }, async t => {
  assert.ok(supportTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M8A_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const roles = newCaseRoles();
  const admin = await freshSupport("notifications");
  let rt: Pool | undefined, rtw: Pool | undefined;
  try {
    await prepareCaseRuntime(admin, roles);
    rt = await poolAsRole("notifications", roles.runtime, 3); rtw = await poolAsRole("notifications", roles.writer, 1);
    const db = rt;
    const staff = await seedStaff(admin);
    const customer = await insertProfile(admin), other = await insertProfile(admin);
    let seq = 0; const key = (label: string) => `${label}-${++seq}-${randomUUID().slice(0, 8)}`;
    const rows = async (sql: string, values: unknown[] = []) => (await admin.query(sql, values)).rows as Row[];
    const outbox = async (caseId: string) => rows("SELECT event_seq, template_key, notice_class, recipient_profile_id, storefront_id, enqueued_by_kind, enqueued_by_ref, held_units, settled_units, released_units FROM vynvori_support.support_outbox WHERE case_id=$1 ORDER BY event_seq, template_key", [caseId]);
    const noticeCount = async () => (await admin.query("SELECT count(*)::int AS n FROM vynvori_support.support_outbox")).rows[0].n as number;
    const attemptStates = async (noticeId: string) => (await rows("SELECT state, reason_code FROM vynvori_support.notification_attempts WHERE notice_id=$1 ORDER BY attempt_no", [noticeId])).map(row => row.state + "/" + row.reason_code);
    const invariants = async () => rows("SELECT v_case_id, v_invariant FROM vynvori_support.support_notice_invariant_violations()");
    const open = async (owner = customer, subjectRef = "op-" + randomUUID().slice(0, 8)) => { const result = await openCustomerCase(db, { ownerProfileId: owner, storefrontId: STORE, subjectRef, intakeKey: key("intake") }); assert.ok(result.ok, JSON.stringify(result)); return result.ok ? result.caseId : ""; };
    const move = async (caseId: string, to: Parameters<typeof transitionCase>[1]["toState"], expectedRevision: number, actor = staff.decider) => {
      const result = await transitionCase(db, { actorProfileId: actor, caseId, storefrontId: STORE, toState: to, expectedRevision, reasonCode: "synthetic_test", commandKey: key("move") });
      assert.ok(result.ok, JSON.stringify(result)); return result;
    };
    /** The full ten-event lifecycle of one customer case; returns its id. */
    const lifecycle = async (owner = customer) => {
      const caseId = await open(owner, "op-life-" + randomUUID().slice(0, 8));
      await move(caseId, "triaged", 1, staff.support);
      const assigned = await assignCase(db, { actorProfileId: staff.support, caseId, storefrontId: STORE, assigneeProfileId: staff.reader, expectedRevision: 2, commandKey: key("assign") }); assert.ok(assigned.ok);
      await move(caseId, "under_review", 3, staff.support); await move(caseId, "awaiting_customer", 4, staff.support);
      const reply = await addCustomerEvidence(db, { kind: "customer_message", ownerProfileId: owner, caseId, body: "more", commandKey: key("reply") }, TEST_LIMITS); assert.ok(reply.ok);
      await move(caseId, "reconciling", 6, staff.decider); await move(caseId, "under_review", 7, staff.support); await move(caseId, "remedy_pending", 8, staff.decider); await move(caseId, "resolved_upheld", 9, staff.decider);
      return caseId;
    };
    const transportAnswering = (answer: "sent" | "delivered" | "failed" | "throw", log: SupportNotificationIntentV1[] = []): NotificationTransportPort => ({ deliver: async intent => { log.push(intent); if (answer === "throw") throw new Error("synthetic transport outage"); return { state: answer }; } });

    await t.test("the plan applied through the runner; the two notice tables start empty; the function catalogue, search_path pins, PUBLIC privileges and guards are exact", async () => {
      const journal = (await rows("SELECT file, sha256 FROM vynvori_support_migrations.applied ORDER BY file")) as { file: string; sha256: string }[];
      assert.deepEqual(journal, supportMigrationPlan().migrations.map(migration => ({ file: migration.file, sha256: migration.sha256 })));
      assert.ok(journal.some(row => row.file === "0005_notifications.sql"));
      for (const table of NOTICE_TABLES) assert.equal((await admin.query(`SELECT count(*)::int AS n FROM vynvori_support.${table}`)).rows[0].n, 0, table + " starts empty");
      const fns = (await rows("SELECT proname, prosecdef, has_function_privilege('public', p.oid, 'EXECUTE') AS pub, proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support' AND proname LIKE 'support_notice_%' ORDER BY proname")) as { proname: string; prosecdef: boolean; pub: boolean; proconfig: string[] | null }[];
      assert.equal(fns.length, 25);
      assert.ok(fns.every(fn => (fn.proconfig ?? []).includes("search_path=pg_catalog, pg_temp")), "every notice function pins search_path");
      assert.deepEqual(fns.filter(fn => fn.prosecdef).map(fn => fn.proname), ["support_notice_attempt_record", "support_notice_customer_list", "support_notice_enqueue", "support_notice_find_stale", "support_notice_on_case_event", "support_notice_pending", "support_notice_staff_log"]);
      assert.deepEqual(fns.filter(fn => !fn.pub).map(fn => fn.proname), ["support_notice_attempt_check", "support_notice_attempt_record", "support_notice_customer_list", "support_notice_enqueue", "support_notice_find_stale", "support_notice_invariant_violations", "support_notice_on_case_event", "support_notice_pending", "support_notice_row_check", "support_notice_staff_log", "support_notice_write_guard"], "the eleven non-pure functions are revoked from PUBLIC");
      assert.equal(fns.filter(fn => fn.pub).length, 14, "the fourteen pure helpers stay executable by PUBLIC (constraints evaluate them as the writing role)");
      const triggers = (await rows(`SELECT c.relname, t.tgname, t.tgenabled FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'vynvori_support' AND NOT t.tgisinternal AND (c.relname = ANY($1) OR t.tgname = 'case_events_zzz_notice')`, [[...NOTICE_TABLES]])) as { tgenabled: string }[];
      assert.equal(triggers.length, 9); assert.ok(triggers.every(trigger => trigger.tgenabled === "A"), "every guard is ENABLE ALWAYS");
      assert.ok(!(await rows("SELECT column_name FROM information_schema.columns WHERE table_schema='vynvori_support' AND table_name = ANY($1)", [[...NOTICE_TABLES]])).some(row => /email|mail|address|body|content|subject|token|secret|cost|price|amount/i.test(String(row.column_name))), "no address, content, secret or money column");
      assert.deepEqual(await invariants(), []);
    });

    await t.test("the SQL helpers agree with the contract catalogue on every case state, kind and event", async () => {
      for (const state of STATES) {
        const expected = state === "open" || state === "triaged" || state === "assigned" ? "received" : state === "under_review" || state === "reconciling" ? "review" : state === "awaiting_customer" ? "needs_info" : state === "remedy_pending" ? "next_step" : "closed";
        assert.equal((await admin.query("SELECT vynvori_support.support_notice_state_class($1) AS c", [state])).rows[0].c, expected, state);
      }
      assert.equal((await admin.query("SELECT vynvori_support.support_notice_state_class('nonsense') AS c")).rows[0].c, null);
      assert.equal((await admin.query("SELECT vynvori_support.support_notice_template_version() AS v")).rows[0].v, supportNoticeTemplateVersion());
      for (const key of KEYS) {
        const fitsSomeKind = (await admin.query("SELECT bool_or(vynvori_support.support_notice_template_fits_kind($1, k)) AS f FROM unnest(ARRAY['quality_issue','provider_unknown','persistence_failure','route_revoked','bundle_partial']) AS k", [key])).rows[0].f as boolean;
        assert.equal(fitsSomeKind, !(CASELESS_TEMPLATE_KEYS as readonly string[]).includes(key), "a case-less template fits no case kind: " + key);
      }
      assert.equal((await admin.query("SELECT vynvori_support.support_notice_template_fits_kind('case_assigned','quarantine_review') AS f")).rows[0].f, false, "a staff-only case never notifies");
      for (const [edge, ok] of [[[null, "queued"], true], [[null, "sent"], false], [["queued", "sent"], true], [["queued", "queued"], false], [["sent", "delivered"], true], [["delivered", "failed"], false], [["failed", "queued"], true], [["failed", "sent"], false], [["not_configured", "queued"], true]] as const)
        assert.equal((await admin.query("SELECT vynvori_support.support_notice_attempt_edge_ok($1,$2) AS ok", [edge[0], edge[1]])).rows[0].ok, ok, JSON.stringify(edge));
    });

    let lifeCase = "";
    await t.test("a case writes its notice in the same statement as the event: the lifecycle produces exactly the six expected notices, to the owner, in the case's brand", async () => {
      lifeCase = await lifecycle();
      const notices = await outbox(lifeCase);
      assert.deepEqual(notices.map(row => [row.event_seq, row.template_key, row.notice_class]), [
        [1, "case_created", null], [3, "case_assigned", null], [4, "case_status_changed", "review"], [5, "case_status_changed", "needs_info"], [9, "case_status_changed", "next_step"], [10, "case_status_changed", "closed"],
      ], "a move inside one class (triaged, reconciling, a customer reply) says nothing new; an assignment and each change of class do");
      assert.ok(notices.every(row => row.recipient_profile_id === customer && row.storefront_id === STORE && row.enqueued_by_kind === "case_event" && row.enqueued_by_ref === "case_event" && row.held_units === null));
      assert.deepEqual(await invariants(), []);
    });

    await t.test("a duplicate intake, a replay and a dedup write no second notice; a staff-only case writes none; a system case writes its own opening notice", async () => {
      const subject = "op-dup-" + randomUUID().slice(0, 8), intakeKey = key("intake");
      const first = await openCustomerCase(db, { ownerProfileId: customer, storefrontId: STORE, subjectRef: subject, intakeKey }); assert.ok(first.ok);
      await openCustomerCase(db, { ownerProfileId: customer, storefrontId: STORE, subjectRef: subject, intakeKey });
      await openCustomerCase(db, { ownerProfileId: customer, storefrontId: STORE, subjectRef: subject, intakeKey: key("second") });
      if (first.ok) assert.equal((await outbox(first.caseId)).length, 1, "one opened event, one notice");
      const quarantine = await openSystemCase(db, { ownerProfileId: customer, storefrontId: STORE, kind: "quarantine_review", sourceKind: "scan_timeout", sourceRef: "scan-" + randomUUID().slice(0, 6), subjectRef: "asset-1", actor: "scanner" });
      assert.ok(quarantine.ok);
      if (quarantine.ok) { assert.deepEqual(await outbox(quarantine.caseId), [], "a staff-only case never notifies the customer"); await move(quarantine.caseId, "under_review", 1, staff.support); assert.deepEqual(await outbox(quarantine.caseId), [], "not even when it moves"); }
      for (const [kind, sourceKind, template] of [["provider_unknown", "unknown_hold", "provider_unknown_under_reconciliation"], ["persistence_failure", "persistence_failure", "artifact_persistence_failure"], ["route_revoked", "route_revoked", "route_qualification_revoked"], ["bundle_partial", "partial_bundle", "slot_partial_failure"]] as const) {
        const result = await openSystemCase(db, { ownerProfileId: customer, storefrontId: STORE, kind, sourceKind, sourceRef: "ref-" + randomUUID().slice(0, 8), subjectRef: "op-" + kind, actor: "ledger-observer" }); assert.ok(result.ok);
        if (result.ok) assert.deepEqual((await outbox(result.caseId)).map(row => row.template_key), [template], kind);
      }
      assert.deepEqual(await invariants(), []);
    });

    await t.test("the in-app read model: owner only, newest first, keyset paging without a gap or a repeat, case filter, rendered text with the brand, no delivery state", async () => {
      const mine = await listCustomerNotices(db, customer, { limit: 100 }, BRANDS);
      assert.ok(mine.ok && mine.items.length >= 6);
      const everything = mine.ok ? mine.items : [];
      assert.ok(everything.every(item => item.rendered !== null && item.rendered.brandName === "Vynvori" && item.rendered.text.length > 0));
      assert.deepEqual(everything.map(item => item.createdAt), [...everything.map(item => item.createdAt)].sort().reverse(), "newest first");
      assert.ok(!JSON.stringify(everything).match(/delivery|attempt|recipient|actor|eventSeq|not_configured/i), "the shape is an allow-list");
      const lifeItems = await listCustomerNotices(db, customer, { limit: 100, caseId: lifeCase }, BRANDS);
      assert.ok(lifeItems.ok && lifeItems.items.length === 6 && lifeItems.items.every(item => item.caseId === lifeCase));
      const seen: string[] = []; let after: { createdAt: string; noticeId: string } | undefined, pages = 0;
      for (;;) {
        const page = await listCustomerNotices(db, customer, { limit: 4, ...(after ? { after } : {}) }, BRANDS); assert.ok(page.ok); if (!page.ok) break;
        seen.push(...page.items.map(item => item.noticeId)); pages += 1; assert.ok(pages < 50, "terminates");
        if (page.next === null) break; assert.equal(page.items.length, 4, "a full page when there is a next one"); after = page.next;
      }
      assert.deepEqual(seen, everything.map(item => item.noticeId), "paging reproduces the full list exactly once, in order");
      assert.deepEqual(await listCustomerNotices(db, other, { limit: 100 }, BRANDS), { ok: true, items: [], next: null }, "another owner sees nothing");
      assert.deepEqual(await listCustomerNotices(db, other, { limit: 100, caseId: lifeCase }, BRANDS), { ok: true, items: [], next: null }, "a foreign case id gives the same empty page as a case without notices");
      assert.deepEqual(await listCustomerNotices(db, customer, { limit: 100, caseId: randomUUID() }, BRANDS), { ok: true, items: [], next: null });
      const unbranded = await listCustomerNotices(db, customer, { limit: 100, caseId: lifeCase }, {});
      assert.ok(unbranded.ok && unbranded.items.length === 6 && unbranded.items.every(item => item.rendered === null), "an unknown brand still lists the notice, unworded");
      const closed = lifeItems.ok ? lifeItems.items.find(item => item.templateKey === "case_status_changed" && item.rendered?.body === "Your case is closed.") : undefined;
      assert.ok(closed, "the closing notice says only that the case is closed");
    });

    await t.test("explicit enqueue: fits the event, is idempotent, refuses a mismatch and bad amounts, and derives the recipient and brand from the case", async () => {
      const at = (eventSeq: number, templateKey: string, amounts?: { heldUnits: number; settledUnits: number; releasedUnits: number }) => enqueueNotice(db, { caseId: lifeCase, eventSeq, templateKey: templateKey as never, actor: "case-closer", ...(amounts ? { amounts } : {}) });
      const remedied = await at(10, "case_remedied"); assert.ok(remedied.ok && !remedied.replayed, JSON.stringify(remedied));
      const replay = await at(10, "case_remedied"); assert.ok(replay.ok && replay.replayed && remedied.ok && replay.noticeId === remedied.noticeId);
      const decision = await at(10, "objective_nonconformance_decision"); assert.ok(decision.ok);
      const verified = await at(10, "closure_verified"); assert.ok(verified.ok);
      const delivered = await at(10, "final_delivered"); assert.ok(delivered.ok);
      const pending = await at(9, "closure_pending"); assert.ok(pending.ok, "remedy_pending fits closure_pending");
      assert.deepEqual(await at(10, "closure_pending"), { ok: false, code: "TEMPLATE_MISMATCH" }, "a closed case is not pending closure");
      assert.deepEqual(await at(9, "case_remedied"), { ok: false, code: "TEMPLATE_MISMATCH" }, "no remedy before the decision");
      assert.deepEqual(await at(1, "final_delivered"), { ok: false, code: "TEMPLATE_MISMATCH" });
      assert.deepEqual(await at(10, "reconciliation_resolved_verified", { heldUnits: 3, settledUnits: 3, releasedUnits: 0 }), { ok: false, code: "TEMPLATE_MISMATCH" }, "a quality case has no ledger outcome");
      assert.deepEqual(await at(99, "case_remedied"), { ok: false, code: "NOT_FOUND" });
      assert.deepEqual(await enqueueNotice(db, { caseId: randomUUID(), eventSeq: 1, templateKey: "case_remedied", actor: "case-closer" }), { ok: false, code: "NOT_FOUND" });
      assert.deepEqual(await at(10, "case_remedied", { heldUnits: 1, settledUnits: 1, releasedUnits: 0 }), { ok: false, code: "INVALID_REQUEST" }, "amounts belong to one template only");
      assert.deepEqual(await enqueueNotice(db, { caseId: lifeCase, eventSeq: 10, templateKey: "case_remedied", actor: "case_event" }), { ok: false, code: "INVALID_REQUEST" }, "the database trigger's own origin name is reserved");
      await assert.rejects(db.query("SELECT vynvori_support.support_notice_enqueue($1::uuid,10,'case_remedied','case_event',NULL,NULL,NULL)", [lifeCase]), (error: unknown) => (error as { code?: string }).code === "22023", "and the SQL refuses it as malformed, not with a constraint error that quotes a row");
      const decisionRow = (await outbox(lifeCase)).find(row => row.template_key === "objective_nonconformance_decision");
      assert.equal(decisionRow?.notice_class, "upheld", "the class follows the cited event, never the caller");
      assert.ok((await outbox(lifeCase)).filter(row => row.enqueued_by_kind === "system").every(row => row.enqueued_by_ref === "case-closer" && row.recipient_profile_id === customer && row.storefront_id === STORE));

      const unknown = await openSystemCase(db, { ownerProfileId: other, storefrontId: STORE, kind: "provider_unknown", sourceKind: "unknown_hold", sourceRef: "hold-" + randomUUID().slice(0, 8), subjectRef: "op-recon", actor: "ledger-observer" });
      assert.ok(unknown.ok); if (!unknown.ok) return;
      await move(unknown.caseId, "under_review", 1, staff.support);
      const amounts = { heldUnits: 10, settledUnits: 7, releasedUnits: 3 };
      const sent = await enqueueNotice(db, { caseId: unknown.caseId, eventSeq: 2, templateKey: "reconciliation_resolved_verified", actor: "ledger-observer", amounts }); assert.ok(sent.ok && !sent.replayed, JSON.stringify(sent));
      const again = await enqueueNotice(db, { caseId: unknown.caseId, eventSeq: 2, templateKey: "reconciliation_resolved_verified", actor: "ledger-observer", amounts }); assert.ok(again.ok && again.replayed && sent.ok && again.noticeId === sent.noticeId);
      assert.deepEqual(await enqueueNotice(db, { caseId: unknown.caseId, eventSeq: 2, templateKey: "reconciliation_resolved_verified", actor: "ledger-observer", amounts: { heldUnits: 10, settledUnits: 6, releasedUnits: 4 } }), { ok: false, code: "IDEMPOTENCY_CONFLICT" }, "same notice, different amounts");
      assert.deepEqual(await enqueueNotice(db, { caseId: unknown.caseId, eventSeq: 2, templateKey: "reconciliation_resolved_verified", actor: "ledger-observer", amounts: { heldUnits: 10, settledUnits: 6, releasedUnits: 5 } }), { ok: false, code: "INVALID_REQUEST" }, "held must equal settled plus released");
      assert.deepEqual(await enqueueNotice(db, { caseId: unknown.caseId, eventSeq: 2, templateKey: "reconciliation_resolved_verified", actor: "ledger-observer" }), { ok: false, code: "INVALID_REQUEST" }, "the verified outcome needs its amounts");
      assert.deepEqual(await enqueueNotice(db, { caseId: unknown.caseId, eventSeq: 1, templateKey: "reconciliation_resolved_verified", actor: "ledger-observer", amounts }), { ok: false, code: "TEMPLATE_MISMATCH" }, "an open case has no verified outcome yet");
      const verifiedNotice = await listCustomerNotices(db, other, { limit: 10, caseId: unknown.caseId }, BRANDS);
      assert.ok(verifiedNotice.ok); const text = verifiedNotice.ok ? verifiedNotice.items.find(item => item.templateKey === "reconciliation_resolved_verified")?.rendered?.body : undefined;
      assert.ok(text?.includes("Credits held: 10.") && text.includes("Credits settled: 7.") && text.includes("Credits released back to you: 3."), String(text));
      const quarantine = await openSystemCase(db, { ownerProfileId: other, storefrontId: STORE, kind: "quarantine_review", sourceKind: "scan_timeout", sourceRef: "scan-" + randomUUID().slice(0, 6), subjectRef: "asset-2", actor: "scanner" });
      assert.ok(quarantine.ok); if (quarantine.ok) assert.deepEqual(await enqueueNotice(db, { caseId: quarantine.caseId, eventSeq: 1, templateKey: "case_remedied", actor: "case-closer" }), { ok: false, code: "NOT_FOUND" }, "a staff-only case has no notice, and says nothing about its existence");
      assert.deepEqual(await invariants(), []);
    });

    await t.test("dispatch with no transport records not_configured once, shows nothing less in-app, and a second run finds nothing to do", async () => {
      const total = await noticeCount();
      const report = await dispatchPendingNotices(db, { brands: BRANDS, limit: 1000 });
      assert.equal(report.code, "OK"); assert.equal(report.outcomes.length, total); assert.ok(report.outcomes.every(outcome => outcome.outcome === "not_configured"), JSON.stringify(report.outcomes.slice(0, 3)));
      assert.deepEqual(await dispatchPendingNotices(db, { brands: BRANDS, limit: 1000 }), { code: "OK", outcomes: [] }, "recorded once");
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support.notification_attempts")).rows[0].n, total);
      assert.deepEqual(await attemptStates(report.outcomes[0]!.noticeId), ["not_configured/no_transport"]);
      const listed = await listCustomerNotices(db, customer, { limit: 100, caseId: lifeCase }, BRANDS);
      assert.ok(listed.ok && listed.items.length >= 6, "the in-app list is unchanged by delivery state");
      assert.deepEqual(await invariants(), []);
    });

    await t.test("dispatch with a transport: not_configured notices are claimed (claim row, then result row) and sent once; the transport sees references only; nothing is sent twice", async () => {
      const total = await noticeCount(), log: SupportNotificationIntentV1[] = [];
      const report = await dispatchPendingNotices(db, { transport: transportAnswering("sent", log), brands: BRANDS, limit: 1000 });
      assert.equal(report.code, "OK"); assert.equal(report.outcomes.length, total); assert.ok(report.outcomes.every(outcome => outcome.outcome === "sent"));
      assert.equal(log.length, total); assert.ok(log.every(intent => Object.keys(intent).sort().join() === "caseId,eventSeq,recipientUserId,storefrontId,templateKey"));
      assert.deepEqual(await attemptStates(report.outcomes[0]!.noticeId), ["not_configured/no_transport", "queued/claimed", "sent/sent_by_transport"]);
      assert.deepEqual(await dispatchPendingNotices(db, { transport: transportAnswering("sent", log), brands: BRANDS, limit: 1000 }), { code: "OK", outcomes: [] }, "a sent notice is never claimed again");
      assert.equal(log.length, total);
      assert.deepEqual(await invariants(), []);
    });

    await t.test("a rejected notice is retried only while the founder's retry limit allows; with no limit set it is never retried", async () => {
      const caseId = await open(customer, "op-retry-" + randomUUID().slice(0, 8));
      const log: SupportNotificationIntentV1[] = [];
      const first = await dispatchPendingNotices(db, { transport: transportAnswering("failed", log), brands: BRANDS, limit: 1000 });
      assert.deepEqual(first.outcomes.map(outcome => outcome.outcome), ["failed"]); const noticeId = first.outcomes[0]!.noticeId;
      assert.deepEqual(await dispatchPendingNotices(db, { transport: transportAnswering("failed", log), brands: BRANDS, limit: 1000 }), { code: "OK", outcomes: [] }, "retry limit unset: closed");
      const second = await dispatchPendingNotices(db, { transport: transportAnswering("failed", log), brands: BRANDS, limit: 1000, retryLimit: 1 });
      assert.deepEqual(second.outcomes, [{ noticeId, outcome: "failed" }], "one retry allowed");
      assert.deepEqual(await dispatchPendingNotices(db, { transport: transportAnswering("failed", log), brands: BRANDS, limit: 1000, retryLimit: 1 }), { code: "OK", outcomes: [] }, "the allowance is spent");
      assert.deepEqual(await attemptStates(noticeId), ["queued/claimed", "failed/transport_rejected", "queued/retry_claimed", "failed/transport_rejected"]);
      assert.equal(log.length, 2); assert.equal(log[0]!.caseId, caseId);
      const third = await dispatchPendingNotices(db, { transport: transportAnswering("delivered", log), brands: BRANDS, limit: 1000, retryLimit: 2 });
      assert.deepEqual(third.outcomes, [{ noticeId, outcome: "delivered" }], "a larger limit allows another claim");
      assert.deepEqual(await attemptStates(noticeId), ["queued/claimed", "failed/transport_rejected", "queued/retry_claimed", "failed/transport_rejected", "queued/retry_claimed", "delivered/delivered_by_transport"]);
      assert.deepEqual(await invariants(), []);
    });

    await t.test("an unknown transport outcome is recorded, never retried by code, and shows in the stale report; a missing brand is skipped without a record and the notice goes out once the brand exists", async () => {
      await open(customer, "op-unknown-" + randomUUID().slice(0, 8));
      const log: SupportNotificationIntentV1[] = [];
      const run = await dispatchPendingNotices(db, { transport: transportAnswering("throw", log), brands: BRANDS, limit: 1000, retryLimit: 9 });
      assert.deepEqual(run.outcomes.map(outcome => outcome.outcome), ["outcome_unknown"]); const noticeId = run.outcomes[0]!.noticeId;
      assert.deepEqual(await attemptStates(noticeId), ["queued/claimed", "failed/outcome_unknown"]);
      assert.deepEqual(await dispatchPendingNotices(db, { transport: transportAnswering("sent", log), brands: BRANDS, limit: 1000, retryLimit: 9 }), { code: "OK", outcomes: [] }, "the email may have gone out: a person decides, code does not");
      assert.equal(log.length, 1);
      const stale = await findStaleNotices(db, { asOf: new Date(Date.now() + 3_600_000), limit: 1000, cutoffSeconds: 60 });
      assert.ok(stale.ok && stale.configured && stale.items.some(item => item.noticeId === noticeId && item.latestState === "failed"), "the unknown outcome is reported, not hidden");

      await open(customer, "op-poison-" + randomUUID().slice(0, 8));
      const skipped = await dispatchPendingNotices(db, { transport: transportAnswering("sent", log), brands: {}, limit: 1000 });
      assert.deepEqual(skipped.outcomes.map(outcome => outcome.outcome), ["skipped"], "a brand that is not set up is a configuration gap, not a failed notice");
      assert.deepEqual(await attemptStates(skipped.outcomes[0]!.noticeId), [], "nothing is recorded, so nothing is lost");
      assert.equal(log.length, 1, "and nothing is sent");
      const later = await dispatchPendingNotices(db, { transport: transportAnswering("sent", log), brands: BRANDS, limit: 1000 });
      assert.deepEqual(later.outcomes, [{ noticeId: skipped.outcomes[0]!.noticeId, outcome: "sent" }], "once the brand is configured the same notice goes out");
      assert.equal(log.length, 2);
    });

    await t.test("the attempt log is a state machine in the database: illegal edges, reasons that do not fit and unknown notices are refused as results, malformed input as 22023, and the log is gapless", async () => {
      const caseId = await open(customer, "op-edges-" + randomUUID().slice(0, 8));
      const noticeId = (await outbox(caseId)).length === 1 ? (await rows("SELECT notice_id FROM vynvori_support.support_outbox WHERE case_id=$1", [caseId]))[0]!.notice_id as string : "";
      const record = async (state: string, reason: string, limit: number | null = null) => (await db.query("SELECT vynvori_support.support_notice_attempt_record($1::uuid,$2,$3,$4::integer) AS r", [noticeId, state, reason, limit])).rows[0].r as Row;
      assert.deepEqual(await record("sent", "sent_by_transport"), { ok: false, code: "NOT_ALLOWED", currentState: "queued" }, "no send without a claim");
      assert.deepEqual(await record("queued", "retry_claimed", 3), { ok: false, code: "NOT_ALLOWED", currentState: "queued" }, "no retry claim without a rejection");
      assert.deepEqual(await record("queued", "no_transport"), { ok: false, code: "NOT_ALLOWED", currentState: "queued" }, "a reason must fit its state");
      assert.equal((await record("queued", "claimed")).ok, true);
      assert.deepEqual(await record("queued", "claimed"), { ok: false, code: "NOT_ALLOWED", currentState: "queued" }, "a second claim of a claimed notice");
      assert.equal((await record("failed", "outcome_unknown")).ok, true);
      assert.deepEqual(await record("queued", "retry_claimed", 5), { ok: false, code: "NOT_ALLOWED", currentState: "failed" }, "an unknown outcome is not a rejection: it never becomes a retry");
      assert.deepEqual(await record("sent", "sent_by_transport"), { ok: false, code: "NOT_ALLOWED", currentState: "failed" });
      assert.deepEqual((await db.query("SELECT vynvori_support.support_notice_attempt_record($1::uuid,'sent','sent_by_transport',NULL) AS r", [randomUUID()])).rows[0].r, { ok: false, code: "NOT_FOUND" });
      for (const args of [[noticeId, "bogus", "claimed", null], [noticeId, "queued", "bogus", null], [noticeId, "queued", "claimed", 0], [noticeId, "queued", "claimed", -1], [null, "queued", "claimed", null]])
        await assert.rejects(db.query("SELECT vynvori_support.support_notice_attempt_record($1::uuid,$2,$3,$4::integer)", args as unknown[]), (error: unknown) => (error as { code?: string }).code === "22023", JSON.stringify(args));
      assert.deepEqual(await attemptStates(noticeId), ["queued/claimed", "failed/outcome_unknown"]);
      assert.deepEqual((await rows("SELECT attempt_no FROM vynvori_support.notification_attempts WHERE notice_id=$1 ORDER BY attempt_no", [noticeId])).map(row => row.attempt_no), [1, 2], "gapless");
      assert.deepEqual(await invariants(), []);
    });

    await t.test("the tables are append-only and writable only through the notice functions: a superuser, the writer role, the runtime role and even the function owner are refused an inconsistent or direct write", async () => {
      const noticeId = (await rows("SELECT notice_id FROM vynvori_support.support_outbox ORDER BY created_at LIMIT 1"))[0]!.notice_id as string;
      const sample = (await rows("SELECT * FROM vynvori_support.support_outbox WHERE notice_id=$1", [noticeId]))[0]!;
      const insertOutbox = (caseId: unknown, eventSeq: unknown, templateKey: string, recipient: unknown, storefront: string, noticeClass: unknown = null): [string, unknown[]] => [
        "INSERT INTO vynvori_support.support_outbox(notice_id, case_id, event_seq, template_key, template_version, recipient_profile_id, storefront_id, notice_class, enqueued_by_kind, enqueued_by_ref) VALUES ($1,$2,$3,$4,1,$5,$6,$7,'case_event','case_event')",
        [randomUUID(), caseId, eventSeq, templateKey, recipient, storefront, noticeClass]];
      const direct = insertOutbox(sample.case_id, 1, "case_created", sample.recipient_profile_id, STORE);
      await assert.rejects(admin.query(...direct), sqlMessage(GUARD), "a superuser's direct insert is refused (the re-owned functions belong to the notice role)");
      await assert.rejects(rtw!.query(...direct), sqlMessage(/permission denied|notices are written only/), "the writer role (pg_write_all_data) cannot write either");
      await assert.rejects(db.query(...direct), sqlMessage(/permission denied/), "the runtime role has no table privilege at all");
      await assert.rejects(db.query("SELECT * FROM vynvori_support.support_outbox"), sqlMessage(/permission denied/), "nor can it read the tables directly");
      await assert.rejects(admin.query("INSERT INTO vynvori_support.notification_attempts(attempt_id, notice_id, attempt_no, state, reason_code) VALUES ($1,$2,50,'queued','claimed')", [randomUUID(), noticeId]), sqlMessage(GUARD));
      await assert.rejects(admin.query("UPDATE vynvori_support.support_outbox SET enqueued_by_ref = 'x' WHERE notice_id=$1", [noticeId]), sqlMessage(APPEND_ONLY));
      await assert.rejects(admin.query("DELETE FROM vynvori_support.support_outbox WHERE notice_id=$1", [noticeId]), sqlMessage(APPEND_ONLY));
      await assert.rejects(admin.query("UPDATE vynvori_support.notification_attempts SET state = 'delivered'"), sqlMessage(APPEND_ONLY));
      await assert.rejects(admin.query("DELETE FROM vynvori_support.notification_attempts"), sqlMessage(APPEND_ONLY));
      await assert.rejects(admin.query("TRUNCATE vynvori_support.notification_attempts"), sqlMessage(APPEND_ONLY));
      await assert.rejects(admin.query("TRUNCATE vynvori_support.support_outbox CASCADE"), sqlMessage(APPEND_ONLY));
      // Even under session_replication_role = replica, which silences ordinary triggers, the guards still fire (ENABLE ALWAYS).
      await admin.query("BEGIN"); try { await admin.query("SET LOCAL session_replication_role = replica"); await assert.rejects(admin.query(...direct), sqlMessage(GUARD)); } finally { await admin.query("ROLLBACK"); }
      // The function owner itself: the row check refuses a row that disagrees with its case.
      const refuse = async (label: string, args: [string, unknown[]], pattern: RegExp) => {
        await admin.query("BEGIN");
        try { await admin.query(`SET LOCAL ROLE ${roles.definer}`); await assert.rejects(admin.query(args[0], [...args[1]]), sqlMessage(pattern), label); } finally { await admin.query("ROLLBACK"); }
      };
      // The function owner: a bare session of that role passes the write guard (it owns the functions), so the ROW CHECK is what refuses a row that disagrees with its case.
      const caseId = lifeCase;
      await refuse("a notice to somebody who does not own the case", insertOutbox(caseId, 3, "case_assigned", other, STORE), /a notice goes to the case owner, in the brand of the case/);
      await refuse("a notice in another brand than the case's", insertOutbox(caseId, 3, "case_assigned", customer, "memeskins"), /a notice goes to the case owner, in the brand of the case/);
      await refuse("an automatic notice that is not the one its event produces", insertOutbox(caseId, 3, "case_created", customer, STORE), /an automatic notice is the one its case event produces/);
      await refuse("a template that does not fit the kind of case", insertOutbox(caseId, 1, "route_qualification_revoked", customer, STORE), /this template does not fit this case/);
      await refuse("a notice for an event that does not exist", insertOutbox(caseId, 99, "case_assigned", customer, STORE), /a notice cites an existing case event|violates foreign key/);
      await refuse("a class that does not follow the event", insertOutbox(caseId, 4, "case_status_changed", customer, STORE, "closed"), /the notice class must follow the case event/);
      await refuse("an attempt that skips the log", ["INSERT INTO vynvori_support.notification_attempts(attempt_id, notice_id, attempt_no, state, reason_code) VALUES ($1,$2,9,'queued','claimed')", [randomUUID(), noticeId]], /an attempt continues the delivery log of its notice/);
      await refuse("an attempt whose edge is illegal", ["INSERT INTO vynvori_support.notification_attempts(attempt_id, notice_id, attempt_no, state, reason_code) VALUES ($1,$2,1,'delivered','delivered_by_transport')", [randomUUID(), randomUUID()]], /violates foreign key|an attempt continues/);
    });

    await t.test("fail closed: while the case owner role cannot write the outbox a case command fails and leaves no case, no event and no notice behind; restoring the grant restores it", async () => {
      const profile = await insertProfile(admin);
      const before = { cases: (await admin.query("SELECT count(*)::int AS n FROM vynvori_support.support_cases")).rows[0].n, events: (await admin.query("SELECT count(*)::int AS n FROM vynvori_support.case_events")).rows[0].n, notices: await noticeCount() };
      await admin.query(`REVOKE INSERT ON vynvori_support.support_outbox FROM ${roles.definer}`);
      try {
        assert.deepEqual(await openCustomerCase(db, { ownerProfileId: profile, storefrontId: STORE, subjectRef: "op-closed", intakeKey: key("closed") }), { ok: false, code: "UNAVAILABLE" });
        assert.deepEqual({ cases: (await admin.query("SELECT count(*)::int AS n FROM vynvori_support.support_cases")).rows[0].n, events: (await admin.query("SELECT count(*)::int AS n FROM vynvori_support.case_events")).rows[0].n, notices: await noticeCount() }, before, "all or nothing: no silent case");
      } finally { await admin.query(`GRANT INSERT ON vynvori_support.support_outbox TO ${roles.definer}`); }
      const result = await openCustomerCase(db, { ownerProfileId: profile, storefrontId: STORE, subjectRef: "op-closed", intakeKey: key("open-again") }); assert.ok(result.ok);
      if (result.ok) assert.equal((await outbox(result.caseId)).length, 1);
      assert.deepEqual(await invariants(), []);
    });

    await t.test("the invariant checker reports a case event written while the trigger was off (the documented break-glass), and reports nothing once the notice exists or the trigger is back", async () => {
      const caseId = await open(customer, "op-glass-" + randomUUID().slice(0, 8));
      await admin.query("ALTER TABLE vynvori_support.case_events DISABLE TRIGGER case_events_zzz_notice");
      try { await move(caseId, "triaged", 1, staff.support); await move(caseId, "under_review", 2, staff.support); } finally { await admin.query("ALTER TABLE vynvori_support.case_events ENABLE ALWAYS TRIGGER case_events_zzz_notice"); }
      assert.deepEqual(await invariants(), [{ v_case_id: caseId, v_invariant: "case_event_without_notice" }], "the silent event is reported, with its case");
      assert.equal((await admin.query("SELECT tgenabled FROM pg_trigger WHERE tgname = 'case_events_zzz_notice'")).rows[0].tgenabled, "A");
      const enqueued = await enqueueNotice(db, { caseId, eventSeq: 3, templateKey: "closure_pending", actor: "case-closer" });
      assert.deepEqual(enqueued, { ok: false, code: "TEMPLATE_MISMATCH" }, "an explicit enqueue cannot paper over a missing automatic notice");
      assert.equal((await rows("SELECT 1 FROM vynvori_support.support_outbox WHERE case_id=$1 AND template_key = 'case_status_changed'", [caseId])).length, 0);
    });

    await t.test("staff log: case:read for the brand reads notices and attempt logs (audited); a stranger, a missing grant, a wrong brand and the case owner get one answer", async () => {
      const readAudit = async (actor: string) => rows("SELECT decision, resource_kind, resource_id FROM vynvori_support.staff_audit WHERE actor_profile_id = $1 AND resource_kind = 'case_notices' ORDER BY occurred_at, audit_id", [actor]);
      const read = await getNoticeLogForStaff(db, { actorProfileId: staff.reader, caseId: lifeCase, storefrontId: STORE });
      assert.ok(read.ok, JSON.stringify(read)); if (!read.ok) return;
      assert.ok(read.items.length >= 6 && read.items.every(item => item.attempts.length >= 1 && item.deliveryState === item.attempts[item.attempts.length - 1]!.state));
      assert.deepEqual(Object.keys(read.items[0]!).sort(), ["attempts", "createdAt", "deliveryState", "enqueuedByKind", "eventSeq", "heldUnits", "noticeClass", "noticeId", "releasedUnits", "settledUnits", "templateKey", "templateVersion"], "metadata only: no recipient, no content");
      assert.deepEqual((await readAudit(staff.reader)).map(row => [row.decision, row.resource_id]), [["allow", lifeCase]]);
      for (const actor of [await insertProfile(admin), customer]) assert.deepEqual(await getNoticeLogForStaff(db, { actorProfileId: actor, caseId: lifeCase, storefrontId: STORE }), { ok: false, code: "DENIED" });
      assert.deepEqual(await getNoticeLogForStaff(db, { actorProfileId: staff.reader, caseId: lifeCase, storefrontId: "memeskins" }), { ok: false, code: "DENIED" }, "a grant is scoped to its brand");
      assert.deepEqual(await getNoticeLogForStaff(db, { actorProfileId: staff.reader, caseId: randomUUID(), storefrontId: STORE }), { ok: false, code: "NOT_FOUND" }, "an authorised read of an absent case");
      assert.ok((await readAudit(customer)).every(row => row.decision !== "allow"), "the owner's attempt to read their own case as staff is denied and audited");
    });

    await t.test("the stale finder is read-only, needs the founder's cut-off and the caller's clock, and lists only notices still queued, failed or not_configured", async () => {
      const caseId = await open(customer, "op-stale-" + randomUUID().slice(0, 8));
      const noticeId = (await rows("SELECT notice_id FROM vynvori_support.support_outbox WHERE case_id=$1", [caseId]))[0]!.notice_id as string;
      const before = await noticeCount(), attemptsBefore = (await admin.query("SELECT count(*)::int AS n FROM vynvori_support.notification_attempts")).rows[0].n;
      assert.deepEqual(await findStaleNotices(db, { asOf: new Date(Date.now() + 3_600_000), limit: 10 }), { ok: true, configured: false, items: [] }, "no cut-off, no finding");
      const young = await findStaleNotices(db, { asOf: new Date(), limit: 1000, cutoffSeconds: 86_400 });
      assert.ok(young.ok && young.configured && !young.items.some(item => item.noticeId === noticeId), "younger than the cut-off");
      const old = await findStaleNotices(db, { asOf: new Date(Date.now() + 3_600_000), limit: 1000, cutoffSeconds: 60 });
      assert.ok(old.ok && old.items.some(item => item.noticeId === noticeId && item.latestState === "queued" && item.ageSeconds >= 3_500), "never attempted counts as queued");
      assert.ok(old.ok && !old.items.some(item => item.latestState !== "queued" && item.latestState !== "failed" && item.latestState !== "not_configured"));
      const sentRows = (await rows("SELECT o.notice_id FROM vynvori_support.support_outbox o WHERE (SELECT state FROM vynvori_support.notification_attempts a WHERE a.notice_id = o.notice_id ORDER BY attempt_no DESC LIMIT 1) IN ('sent','delivered') LIMIT 1"))[0]!;
      assert.ok(old.ok && !old.items.some(item => item.noticeId === sentRows.notice_id), "a sent notice is not stale");
      const paged = await findStaleNotices(db, { asOf: new Date(Date.now() + 3_600_000), limit: 1, cutoffSeconds: 60 }); assert.ok(paged.ok && paged.items.length === 1);
      assert.equal(await noticeCount(), before); assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support.notification_attempts")).rows[0].n, attemptsBefore, "report only");
    });

    await t.test("rollback refuses real notice data, a later journaled migration and a snapshot isolation level, and deletes nothing", async () => {
      const total = await noticeCount(); assert.ok(total > 0);
      await assert.rejects(admin.query(rollbackSql()), sqlMessage(/later support migration is applied/), "0008 (quarantine decisions, SA9) is journaled above 0005 and goes first");
      await admin.query(rollback8Sql()); // no quarantine decision exists here, so 0008 rolls back for real and 0005's own guards are reached
      await assert.rejects(admin.query(rollbackSql()), sqlMessage(/rows exist in the notice tables/));
      await admin.query("INSERT INTO vynvori_support_migrations.applied(file, sha256) VALUES ('0006_later.sql', repeat('d',64))");
      try { await assert.rejects(admin.query(rollbackSql()), sqlMessage(/later support migration is applied/)); } finally { await admin.query("DELETE FROM vynvori_support_migrations.applied WHERE file = '0006_later.sql'"); }
      await admin.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      try { await assert.rejects(admin.query(rollbackSql()), sqlMessage(/READ COMMITTED/)); } finally { await admin.query("ROLLBACK"); }
      assert.equal(await noticeCount(), total, "nothing was deleted");
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support_migrations.applied WHERE file = '0005_notifications.sql'")).rows[0].n, 1);
      assert.ok(!(await admin.query("SELECT to_regclass('vynvori_support.support_outbox') AS t")).rows[0].t === false);
    });
  } finally {
    await rt?.end().catch(() => undefined); await rtw?.end().catch(() => undefined);
    await dropCaseRoles(admin, roles).catch(() => undefined); await admin.end().catch(() => undefined); await dropSupport("notifications").catch(() => undefined);
  }
});

test("0005 notifications: rollback on an empty database (after 0008) drops only what it added, leaves 0002, 0003 and 0004 untouched, refuses twice, and up -> down -> up applies again (Postgres)", { skip: supportTarget.skip }, async () => {
  assert.ok(supportTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M8A_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  let admin = await freshSupport("notifications");
  try {
    const functionCount = async () => (await admin.query("SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support'")).rows[0].n as number;
    const caseTriggers = async () => (await admin.query("SELECT t.tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname='vynvori_support' AND c.relname='case_events' AND NOT t.tgisinternal ORDER BY t.tgname")).rows.map(row => row.tgname as string);
    const triggersBefore = await caseTriggers(), functionsBefore = await functionCount();
    assert.ok(triggersBefore.includes("case_events_zzz_notice")); assert.equal(functionsBefore, 93);
    await assert.rejects(admin.query(rollbackSql()), sqlMessage(/later support migration is applied/), "0008 must be rolled back before 0005");
    await admin.query(rollback8Sql());
    await admin.query(rollbackSql());
    assert.deepEqual((await admin.query("SELECT file FROM vynvori_support_migrations.applied ORDER BY file")).rows.map(row => row.file), ["0001_support_schema.sql", "0002_staff_grants.sql", "0003_cases.sql", "0004_policy_versions.sql"]);
    for (const table of NOTICE_TABLES) assert.equal((await admin.query("SELECT to_regclass($1) AS t", ["vynvori_support." + table])).rows[0].t, null, table + " is gone");
    assert.equal(await functionCount(), 45, "the 25 notice, 7 reconciliation and 3 quarantine functions are gone and the 45 earlier ones (staff, cases, policy) remain");
    assert.deepEqual(await caseTriggers(), triggersBefore.filter(name => name !== "case_events_zzz_notice"), "case_events keeps every other trigger");
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support' AND proname LIKE 'support_notice_%'")).rows[0].n, 0);
    await assert.rejects(admin.query(rollbackSql()), sqlMessage(/is not applied/), "a second rollback refuses");
    const result = await applySupportMigrations(admin, { database: databaseFor("notifications"), role: "synthetic", planSha256: supportMigrationPlan().digest });
    assert.equal(result.applied, 6, "only 0005, 0006, 0007, 0008, 0009 and 0010 apply again");
    assert.equal(await functionCount(), functionsBefore); assert.deepEqual(await caseTriggers(), triggersBefore);
    for (const table of NOTICE_TABLES) assert.equal((await admin.query(`SELECT count(*)::int AS n FROM vynvori_support.${table}`)).rows[0].n, 0);
    await admin.end(); admin = await freshSupport("notifications");
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support_migrations.applied")).rows[0].n, 10);
  } finally { await admin.end().catch(() => undefined); await dropSupport("notifications").catch(() => undefined); }
});

// Keeps the type import used in both pure and Postgres sections.
export type { CaseCommandResult };
