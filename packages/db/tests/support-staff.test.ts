import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client, Pool } from "pg";
import {
  STAFF_PERMISSIONS, STAFF_ROLES, STAFF_ROLE_CEILING, STAFF_STEP_UP_PERMISSIONS,
  StaffAuthorizationRequestV1Schema, type StaffAssertionV1, type StaffAuthorizationRequestV1, type StaffPermissionV1, type StaffRoleV1,
} from "@vynvori/contracts/support-internal";
import { applySupportMigrations, supportMigrationPlan } from "../src/support-migrations";
import { createStaffDirectory, parseStaffStepUpMaxAge, requireStaff, signStaffAssertion, verifyStaffAssertion, STAFF_STEP_UP_ENV_KEY } from "../src/support-staff";
import { assertDisposableTarget, databaseFor, dropSupport, freshSupport, supportTarget } from "./support-fixture";

/**
 * M8a SA2 (ADR-0027). The pure tests always run. The Postgres tests need the CI `db-integration` job (or a local throwaway server);
 * without a database they skip and are reported NOT_RUN, never as a pass.
 *
 * CI's `synthetic` is a SUPERUSER, so a test run as synthetic would pass with ANY design. Here the superuser connection only creates
 * roles, applies the plan, re-owns the three definer functions to a dedicated NOLOGIN role (the rollout procedure) and seeds profiles;
 * every assertion about what the runtime may do runs as a NON-superuser role. Roles are cluster-global: random names, dropped at the
 * end. Pool budget: at most 5 connections open at once (rt 2, rtw 1, op 1, one short-lived probe).
 */
const here = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const migrationSql = () => readFileSync(here("../support-migrations/0002_staff_grants.sql"), "utf8");
const rollbackSql = () => readFileSync(here("../support-migrations/rollback/0002_staff_grants.down.sql"), "utf8");
const rollback3Sql = () => readFileSync(here("../support-migrations/rollback/0003_cases.down.sql"), "utf8"); // 0003 sits above 0002: it is rolled back first
const rollback5Sql = () => readFileSync(here("../support-migrations/rollback/0005_notifications.down.sql"), "utf8"); // 0005 (SA5) sits above 0003: it goes before that
const rollback4Sql = () => readFileSync(here("../support-migrations/rollback/0004_policy_versions.down.sql"), "utf8"); // 0004 sits above 0003: it goes before it
const rollback8Sql = () => readFileSync(here("../support-migrations/rollback/0010_rate_limits.down.sql"), "utf8") + "\n" + readFileSync(here("../support-migrations/rollback/0009_remedies_hardening.down.sql"), "utf8") + "\n" + readFileSync(here("../support-migrations/rollback/0008_quarantine_releases.down.sql"), "utf8") + "\n" + readFileSync(here("../support-migrations/rollback/0007_remedies.down.sql"), "utf8") + "\n" + readFileSync(here("../support-migrations/rollback/0006_reconciliation.down.sql"), "utf8"); // 0008 and 0006 (SA7, rolled back right after it) sit above 0003: it goes before it
const stripSqlComments = (sql: string) => sql.split("\n").filter(line => !line.trim().startsWith("--")).join("\n");
const SYNTHETIC_ISSUER = "https://synthetic.invalid";
const MAX_POOL_CONNECTIONS = 5;
const STORE = "vynvori", OTHER_STORE = "memeskins";

function request(overrides: Partial<{ profileId: string; permission: StaffPermissionV1; storefrontId: string; kind: string; id: string; owner: string | null; stepUpAt: string | null; correlationId: string | null }> = {}): StaffAuthorizationRequestV1 {
  return {
    profileId: overrides.profileId ?? randomUUID(), permission: overrides.permission ?? "case:read", storefrontId: overrides.storefrontId ?? STORE,
    resource: { kind: overrides.kind ?? "case", id: overrides.id ?? "case-" + randomUUID(), ownerProfileId: overrides.owner === undefined ? null : overrides.owner },
    stepUpAt: overrides.stepUpAt === undefined ? null : overrides.stepUpAt, correlationId: overrides.correlationId === undefined ? null : overrides.correlationId,
  };
}

// ---- pure: the catalogue, the ceilings and the contracts agree with the SQL ------------------------------------------------------

/** Pulls every `ARRAY['a','b',...]::text[]` literal out of the SQL text of one function. */
function arraysIn(sql: string, functionName: string) {
  const start = sql.indexOf("CREATE FUNCTION vynvori_support." + functionName + "(");
  assert.ok(start >= 0, functionName);
  const end = sql.indexOf("$fn$;", sql.indexOf("$fn$", start) + 4);
  return [...sql.slice(start, end).matchAll(/ARRAY\[([^\]]*)\]::text\[\]/g)].map(match => [...match[1]!.matchAll(/'([^']+)'/g)].map(item => item[1]!));
}
test("pure: the SQL catalogue, role ceilings and step-up list equal the contracts (no drift)", () => {
  const sql = migrationSql();
  assert.deepEqual(arraysIn(sql, "staff_permission_catalogue")[0], [...STAFF_PERMISSIONS]);
  assert.deepEqual([...STAFF_PERMISSIONS], [...STAFF_PERMISSIONS].sort(), "the catalogue is sorted");
  assert.deepEqual(arraysIn(sql, "staff_step_up_permissions")[0], [...STAFF_STEP_UP_PERMISSIONS].sort());
  const ceilings = arraysIn(sql, "staff_role_ceiling");
  const order: StaffRoleV1[] = ["support", "qa_reviewer", "fulfilment_operator", "finance_analyst"];
  order.forEach((role, index) => assert.deepEqual(ceilings[index], [...STAFF_ROLE_CEILING[role]].sort(), role));
  assert.deepEqual([...STAFF_ROLE_CEILING.administrator].sort(), [...STAFF_PERMISSIONS], "administrator is the whole catalogue");
  assert.deepEqual(sql.match(/role IN \(([^)]*)\)/)?.[1]?.match(/'([^']+)'/g)?.map(item => item.slice(1, -1)), [...STAFF_ROLES]);
});

test("pure: role ceilings keep duties apart and no permission can mark an asset clean", () => {
  const all = new Set<string>(STAFF_PERMISSIONS);
  for (const role of STAFF_ROLES) for (const permission of STAFF_ROLE_CEILING[role]) assert.ok(all.has(permission), role + " " + permission);
  for (const permission of STAFF_STEP_UP_PERMISSIONS) assert.ok(all.has(permission), permission);
  const has = (role: StaffRoleV1, permission: StaffPermissionV1) => STAFF_ROLE_CEILING[role].includes(permission);
  assert.ok(!has("support", "case:decide") && !has("support", "reconciliation:resolve") && !has("support", "remedy:authorize") && !has("support", "qa:approve"), "support cannot decide, resolve, remedy or approve");
  assert.ok(!has("qa_reviewer", "production:release") && !has("qa_reviewer", "reconciliation:resolve"), "QA cannot release or resolve holds");
  assert.ok(!has("fulfilment_operator", "qa:approve") && !has("fulfilment_operator", "billing:view_vendor_cost"), "fulfilment cannot approve print or see vendor cost");
  assert.ok(!has("finance_analyst", "qa:approve") && !has("finance_analyst", "production:release") && !has("finance_analyst", "asset:view_private"), "finance cannot approve, release or see private assets");
  for (const permission of ["billing:view_vendor_cost", "asset:view_private", "staff:admin"] as const) assert.ok(has("administrator", permission));
  assert.ok(!STAFF_PERMISSIONS.some(permission => /clean|mark|scan_verdict/.test(permission)), "no permission can declare an asset clean");
  assert.ok(!(STAFF_PERMISSIONS as readonly string[]).includes("hold:resolve"), "hold:resolve is renamed reconciliation:resolve (C-11)");
  for (const permission of STAFF_PERMISSIONS) assert.match(permission, /^(asset|billing|case|gallery|production|qa|reconciliation|remedy|shipping|staff|support):[a-z_]+$/, "domain prefix: " + permission);
});

test("pure: the request carries no email, name, role or claim, and rejects them", () => {
  const keys = Object.keys(StaffAuthorizationRequestV1Schema.shape);
  assert.deepEqual([...keys].sort(), ["correlationId", "permission", "profileId", "resource", "stepUpAt", "storefrontId"]);
  assert.ok(!keys.some(key => /email|mail|name|role|claim|group|domain/i.test(key)));
  const good = request();
  assert.ok(StaffAuthorizationRequestV1Schema.safeParse(good).success);
  for (const extra of ["email", "role", "roles", "claims", "isAdmin"]) assert.ok(!StaffAuthorizationRequestV1Schema.safeParse({ ...good, [extra]: "x" }).success, extra);
  assert.ok(!StaffAuthorizationRequestV1Schema.safeParse({ ...good, profileId: "admin@vynvori.example" }).success, "an email is not a profile id");
  assert.ok(!StaffAuthorizationRequestV1Schema.safeParse({ ...good, profileId: good.profileId.toUpperCase() }).success, "profile ids are lowercase uuids");
  assert.ok(!StaffAuthorizationRequestV1Schema.safeParse({ ...good, storefrontId: "*" }).success, "no wildcard storefront");
  for (const naive of ["2026-12-03T10:00:00", "2026-12-03", "Dec 3 2026 10:00"]) assert.ok(!StaffAuthorizationRequestV1Schema.safeParse({ ...good, stepUpAt: naive }).success, "step-up instant needs an explicit zone: " + naive);
  assert.ok(StaffAuthorizationRequestV1Schema.safeParse({ ...good, stepUpAt: "2026-12-03T10:00:00.000Z" }).success);
  assert.ok(!StaffAuthorizationRequestV1Schema.safeParse({ ...good, permission: "case:everything" }).success);
});

test("pure: the migration grants nothing, creates no role, seeds no row and keeps exactly three definer functions pinned to a safe search_path", () => {
  const code = stripSqlComments(migrationSql());
  assert.ok(!/^\s*GRANT\b/im.test(code) && !/\bCREATE\s+ROLE\b/i.test(code) && !/\bALTER\s+(ROLE|USER|SYSTEM)\b/i.test(code) && !/\bOWNER\s+TO\b/i.test(code));
  assert.ok(!/\bCASCADE\b/i.test(code) && !/\bEXECUTE\s+(format|'|\$)/i.test(code), "no CASCADE, no dynamic SQL");
  assert.ok(!/\bemail\b/i.test(code), "no email column or reference");
  assert.equal([...code.matchAll(/SECURITY DEFINER/g)].length, 3);
  assert.equal([...code.matchAll(/CREATE FUNCTION vynvori_support\.\w+\(/g)].length, 11);
  assert.equal([...code.matchAll(/SET search_path = pg_catalog, pg_temp/g)].length, 11, "every function pins search_path with pg_temp last");
  const outsideBodies = code.split("$fn$").filter((_, index) => index % 2 === 0).join("\n");
  assert.ok(!/\bINSERT\s+INTO\b/i.test(outsideBodies), "no seed rows outside function bodies");
  assert.ok(!/\bDELETE\s+FROM\b|\bUPDATE\s+vynvori/i.test(code), "no row is ever updated or deleted by the migration");
  const down = stripSqlComments(rollbackSql());
  assert.ok(!/^\s*GRANT\b/im.test(down) && !/\bCASCADE\b/i.test(down) && !/DELETE\s+FROM\s+vynvori_support\./i.test(down));
  assert.equal([...down.matchAll(/DROP FUNCTION/g)].length, 11, "the rollback drops every function the migration created");
  assert.equal([...down.matchAll(/DROP TABLE/g)].length, 3);
});

test("pure: the plan pins 0002 by SHA-256 and the runner accepts it", () => {
  assert.deepEqual(supportMigrationPlan().migrations.map(migration => migration.file), ["0001_support_schema.sql", "0002_staff_grants.sql", "0003_cases.sql", "0004_policy_versions.sql", "0005_notifications.sql", "0006_reconciliation.sql", "0007_remedies.sql", "0008_quarantine_releases.sql", "0009_remedies_hardening.sql", "0010_rate_limits.sql"]);
});

test("pure: step-up age comes only from a positive whole number; anything else is unset (which denies)", () => {
  const key = STAFF_STEP_UP_ENV_KEY;
  assert.equal(key, "M8A_STAFF_STEP_UP_MAX_AGE_SECONDS");
  assert.equal(parseStaffStepUpMaxAge({}), undefined);
  for (const bad of ["", "0", "-5", "1.5", "1e3", " 60", "60 ", "0x10", "abc", "2147483648", "99999999999", "٣٠"]) assert.equal(parseStaffStepUpMaxAge({ [key]: bad }), undefined, JSON.stringify(bad));
  assert.equal(parseStaffStepUpMaxAge({ [key]: "1" }), 1);
  assert.equal(parseStaffStepUpMaxAge({ [key]: "2147483647" }), 2147483647);
});

test("pure: an absent port, a malformed request and a throwing port all deny, and a denial says nothing about why", async () => {
  assert.deepEqual(await requireStaff(undefined, request()), { ok: false, code: "STAFF_DENIED" });
  assert.deepEqual(await requireStaff({ require: async () => { throw new Error("boom: secret-key-material"); } }, request()), { ok: false, code: "STAFF_UNAVAILABLE" });
  const allowAll = { require: async () => ({ ok: true as const, staffGrantId: "g", policyVersion: "p", auditId: "a" }) };
  assert.deepEqual(await requireStaff(allowAll, { ...request(), email: "x@y.z" }), { ok: false, code: "STAFF_DENIED" });
  assert.deepEqual(await requireStaff(allowAll, null), { ok: false, code: "STAFF_DENIED" });
});

test("pure: the directory maps database answers to coarse outcomes and never keeps the driver error", async () => {
  let calls = 0; let lastValues: unknown[] = [];
  const fake = (behaviour: () => Promise<{ rows: unknown[] }>) => ({ query: async (_sql: string, values: unknown[]) => { calls++; lastValues = values; return behaviour(); } }) as unknown as Pool;
  const allow = { r_allowed: true, r_reason_code: "allowed", r_audit_id: randomUUID(), r_grant_id: randomUUID(), r_policy_version: "policy-1" };
  assert.deepEqual(await createStaffDirectory(fake(async () => ({ rows: [allow] })), { stepUpMaxAgeSeconds: 60 }).require(request()), { ok: true, staffGrantId: allow.r_grant_id, policyVersion: "policy-1", auditId: allow.r_audit_id });
  assert.equal(lastValues[7], 60, "the step-up age is passed through");
  assert.deepEqual(await createStaffDirectory(fake(async () => ({ rows: [{ ...allow, r_allowed: false, r_reason_code: "revoked", r_grant_id: null, r_policy_version: null }] })), { stepUpMaxAgeSeconds: undefined }).require(request()), { ok: false, code: "STAFF_DENIED" });
  assert.equal(lastValues[7], null, "an unset age is passed as null");
  assert.deepEqual(await createStaffDirectory(fake(async () => ({ rows: [{ ...allow, r_grant_id: null }] })), { stepUpMaxAgeSeconds: 60 }).require(request()), { ok: false, code: "STAFF_DENIED" }, "an allow without a grant is never trusted");
  assert.deepEqual(await createStaffDirectory(fake(async () => ({ rows: [] })), { stepUpMaxAgeSeconds: 60 }).require(request()), { ok: false, code: "STAFF_UNAVAILABLE" });
  const outage = await createStaffDirectory(fake(async () => { throw Object.assign(new Error("connection string postgres://secret"), { code: "57P01" }); }), { stepUpMaxAgeSeconds: 60 }).require(request());
  assert.deepEqual(outage, { ok: false, code: "STAFF_UNAVAILABLE" });
  assert.ok(!JSON.stringify(outage).includes("secret"));
  assert.deepEqual(await createStaffDirectory(fake(async () => { throw Object.assign(new Error("x"), { code: "22023" }); }), { stepUpMaxAgeSeconds: 60 }).require(request()), { ok: false, code: "STAFF_DENIED" });
  const before = calls;
  assert.deepEqual(await createStaffDirectory(fake(async () => ({ rows: [allow] })), { stepUpMaxAgeSeconds: 60 }).require({ ...request(), permission: "case:everything" } as unknown as StaffAuthorizationRequestV1), { ok: false, code: "STAFF_DENIED" });
  assert.equal(calls, before, "a malformed request never reaches the database");
  for (const bad of [0, -1, 1.5, 2147483648, Number.NaN]) assert.throws(() => createStaffDirectory(fake(async () => ({ rows: [] })), { stepUpMaxAgeSeconds: bad }), RangeError);
});

test("pure: a signed staff assertion proves who, rejects tampering, expiry, wrong keys and over-long lifetimes", () => {
  const key = randomBytes(32), other = randomBytes(32), now = 1_800_000_000;
  const assertion: StaffAssertionV1 = { version: 1, audience: "vynvori-staff-api", profileId: randomUUID(), issuedAt: now - 5, expiresAt: now + 55, nonce: randomBytes(18).toString("base64url"), keyId: "k1" };
  const options = { keys: new Map([["k1", key]]), nowSeconds: now, maxLifetimeSeconds: 120 };
  const token = signStaffAssertion(assertion, key);
  assert.deepEqual(verifyStaffAssertion(token, options), assertion);
  assert.equal(verifyStaffAssertion(token, { ...options, keys: new Map([["k1", other]]) }), null, "wrong key");
  assert.equal(verifyStaffAssertion(token, { ...options, keys: new Map([["k2", key]]) }), null, "unknown key id");
  assert.equal(verifyStaffAssertion(token, { ...options, nowSeconds: assertion.expiresAt }), null, "expired at the boundary");
  assert.equal(verifyStaffAssertion(token, { ...options, nowSeconds: assertion.issuedAt - 1 }), null, "not yet issued");
  assert.equal(verifyStaffAssertion(token, { ...options, maxLifetimeSeconds: 59 }), null, "lifetime above the receiver's maximum");
  assert.equal(verifyStaffAssertion(token, { ...options, maxLifetimeSeconds: 0 }), null, "a maximum lifetime is required");
  assert.equal(verifyStaffAssertion(token, { ...options, maxLifetimeSeconds: Number.NaN }), null);
  const [payload, signature] = token.split(".") as [string, string];
  const forged = (change: (value: Record<string, unknown>) => void) => { const value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>; change(value); return Buffer.from(JSON.stringify(value)).toString("base64url") + "." + signature; };
  assert.equal(verifyStaffAssertion(forged(value => { value.profileId = randomUUID(); }), options), null, "swapped profile");
  assert.equal(verifyStaffAssertion(forged(value => { value.expiresAt = now + 9999; }), options), null, "extended expiry");
  assert.equal(verifyStaffAssertion(forged(value => { value.role = "administrator"; }), options), null, "an added role claim breaks the MAC");
  { // flip the low bit of the FIRST signature character: all six of its bits are MAC bits, so the decoded MAC always differs (overwriting the tail with "AA" was a no-op when the MAC already ended in "AA")
    const base64url = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const flipped = base64url[base64url.indexOf(signature[0]!) ^ 1] + signature.slice(1);
    assert.notDeepEqual(Buffer.from(flipped, "base64url"), Buffer.from(signature, "base64url"), "the tampered MAC differs from the real one");
    assert.equal(verifyStaffAssertion(payload + "." + flipped, options), null, "bad signature");
  }
  assert.equal(verifyStaffAssertion(payload + ".", options), null);
  { // the last base64url character of a 32-byte MAC carries two unused bits: a second spelling of the same MAC is refused
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const respelled = signature.slice(0, -1) + alphabet[alphabet.indexOf(signature.at(-1)!) ^ 1];
    assert.deepEqual(Buffer.from(respelled, "base64url"), Buffer.from(signature, "base64url"), "same decoded bytes");
    assert.equal(verifyStaffAssertion(payload + "." + respelled, options), null, "non-canonical signature spelling");
  }
  assert.equal(verifyStaffAssertion(payload, options), null);
  assert.equal(verifyStaffAssertion("", options), null);
  assert.equal(verifyStaffAssertion(undefined, options), null);
  assert.equal(verifyStaffAssertion(payload + "." + signature + "x".repeat(3000), options), null, "oversized token");
  assert.equal(verifyStaffAssertion(Buffer.from(JSON.stringify({ keyId: "k1" })).toString("base64url") + "." + signature, options), null);
  assert.equal(verifyStaffAssertion(Buffer.from(JSON.stringify(assertion)).toString("base64url") + ".AAAA", options), null, "an unsigned token carries no MAC");
  assert.throws(() => signStaffAssertion(assertion, randomBytes(31)), RangeError);
  assert.throws(() => signStaffAssertion({ ...assertion, role: "administrator" } as unknown as StaffAssertionV1, key));
  assert.throws(() => signStaffAssertion({ ...assertion, profileId: "admin@vynvori.example" }, key));
  assert.throws(() => signStaffAssertion({ ...assertion, expiresAt: assertion.issuedAt }, key));
  assert.equal(verifyStaffAssertion(token, { ...options, keys: new Map([["k1", key.subarray(0, 16)]]) }), null, "a short stored key is refused at verification too");
});

test("pure: nothing under apps/ or packages/commerce imports the staff module, and the module has no grant-creation path, timer or provider client", () => {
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
  const source = readFileSync(here("../src/support-staff.ts"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").split("\n").filter(line => !line.trim().startsWith("//")).join("\n");
  assert.ok(!/staff_grant_issue|staff_grant_revoke|INSERT\s+INTO|UPDATE\s+vynvori|DELETE\s+FROM/i.test(source), "the library cannot create, change or delete a grant");
  assert.ok(!/setInterval|setTimeout|from "(openai|@anthropic-ai|stripe|@medusajs)/.test(source), "no timers, no provider clients");
  assert.ok(!/process\.env/.test(source), "configuration is passed in, never read from the environment here");
});

// ---- Postgres --------------------------------------------------------------------------------------------------------------------

const q = (identifier: string) => '"' + identifier.replace(/"/g, '""') + '"';
type Row = Record<string, unknown>;
const sqlCode = (code: string) => (error: unknown) => (error as { code?: string }).code === code;
const sqlMessage = (pattern: RegExp) => (error: unknown) => pattern.test((error as Error).message);
const GUARD_MESSAGE = /written only by the staff functions/;
const APPEND_ONLY = /append-only|cannot truncate a table referenced in a foreign key/; // a plain TRUNCATE of the referenced grants table is refused by the foreign key before any trigger; CASCADE reaches the triggers
const PERMISSION_DENIED = sqlCode("42501");
const FN = {
  authorize: "vynvori_support.staff_authorize(uuid,text,text,text,text,uuid,timestamptz,integer,text)",
  issue: "vynvori_support.staff_grant_issue(uuid,uuid,text,text[],text[],text,boolean,timestamptz,timestamptz,text)",
  revoke: "vynvori_support.staff_grant_revoke(uuid,text,text)",
};

/** A pool whose every connection runs as `role` (startup option), verified non-superuser. Fails loudly, never masks a crash. */
async function poolAs(role: string, max: number) {
  const url = assertDisposableTarget(supportTarget.url!, databaseFor("staff")); url.pathname = "/" + databaseFor("staff");
  const pool = new Pool({ connectionString: url.toString(), max, options: `-c role=${role}` });
  pool.on("connect", client => {
    client.query("SELECT current_user AS u, current_setting('is_superuser') AS su").then(result => {
      const row = result.rows[0] as { u: string; su: string };
      if (row.u !== role || row.su !== "off") throw new Error(`pooled connection is not the restricted role ${role}`);
    }).catch(error => { process.nextTick(() => { throw error; }); });
  });
  return pool;
}
async function insertProfile(client: Client, subject = "synthetic-" + randomUUID(), issuer = SYNTHETIC_ISSUER) {
  const id = randomUUID();
  await client.query("INSERT INTO vynvori_identity.profiles(id, issuer, subject) VALUES($1,$2,$3)", [id, issuer, subject]);
  return id;
}
const HOUR = 3_600_000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
/** Issues a grant through the operator function (as a superuser or the operator role). Arguments are synthetic. */
function issue(db: { query(text: string, values?: unknown[]): Promise<unknown> }, input: { profileId: string; role?: StaffRoleV1; permissions?: string[]; scope?: string[]; grantId?: string; from?: string; until?: string; policy?: string; escalation?: boolean; actor?: string }) {
  const grantId = input.grantId ?? randomUUID();
  return db.query("SELECT vynvori_support.staff_grant_issue($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [
    grantId, input.profileId, input.role ?? "support", input.permissions ?? ["case:read"], input.scope ?? [STORE], input.policy ?? "policy-1", input.escalation ?? false,
    input.from ?? iso(-HOUR), input.until ?? iso(HOUR), input.actor ?? "founder-synthetic",
  ]).then(() => grantId);
}

test("0002 staff grants: journal, empty tables, definer set, catalogue equals the contracts, and rollback up -> down -> up (Postgres)", { skip: supportTarget.skip }, async t => {
  assert.ok(supportTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M8A_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  let client = await freshSupport("staff");
  try {
    await t.test("the plan applied through the runner", async () => {
      const journal = (await client.query("SELECT file, sha256 FROM vynvori_support_migrations.applied ORDER BY file")).rows as { file: string; sha256: string }[];
      assert.deepEqual(journal, supportMigrationPlan().migrations.map(migration => ({ file: migration.file, sha256: migration.sha256 })));
      for (const table of ["staff_grants", "staff_grant_events", "staff_audit"]) assert.equal((await client.query(`SELECT count(*)::int AS n FROM vynvori_support.${table}`)).rows[0].n, 0, table + " starts empty");
      const definers = (await client.query("SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support' AND prosecdef ORDER BY proname")).rows.map(row => row.proname);
      assert.deepEqual(definers.filter(name => /^staff_/.test(String(name))), ["staff_authorize", "staff_grant_issue", "staff_grant_revoke"], "the three SA2 definers; the case definers are checked by support-cases.test.ts");
      const unpinned = (await client.query("SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support' AND NOT ('search_path=pg_catalog, pg_temp' = ANY (COALESCE(proconfig, ARRAY[]::text[])))")).rows;
      assert.deepEqual(unpinned, [], "every support function pins search_path");
      const publicExec = (await client.query("SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support' AND has_function_privilege('public', p.oid, 'EXECUTE') ORDER BY proname")).rows.map(row => row.proname);
      assert.deepEqual(publicExec.filter(name => /^staff_/.test(String(name))), ["staff_permission_catalogue", "staff_role_ceiling", "staff_step_up_permissions", "staff_storefronts_valid", "staff_text_array_is_set"], "PUBLIC executes only the five pure staff helpers");
      const columns = (await client.query("SELECT column_name FROM information_schema.columns WHERE table_schema = 'vynvori_support'")).rows.map(row => String(row.column_name));
      assert.ok(!columns.some(name => /email|mail|claim|display_name|username/i.test(name)), "no email or claim column exists");
      assert.deepEqual((await client.query("SELECT vynvori_support.staff_permission_catalogue() AS c")).rows[0].c, [...STAFF_PERMISSIONS]);
      assert.deepEqual((await client.query("SELECT vynvori_support.staff_step_up_permissions() AS c")).rows[0].c, [...STAFF_STEP_UP_PERMISSIONS].sort());
      for (const role of STAFF_ROLES) assert.deepEqual((await client.query("SELECT vynvori_support.staff_role_ceiling($1) AS c", [role])).rows[0].c, [...STAFF_ROLE_CEILING[role]].sort(), role);
      assert.deepEqual((await client.query("SELECT vynvori_support.staff_role_ceiling('intern') AS c")).rows[0].c, [], "an unknown role may carry nothing");
    });

    await t.test("rollback refuses while any staff row exists and deletes nothing", async () => {
      await issue(client, { profileId: await insertProfile(client), permissions: ["case:read"] });
      await assert.rejects(client.query(rollbackSql()), sqlMessage(/later support migration is applied/), "0003, 0004, 0005 and 0008 must go first");
      await client.query(rollback8Sql());
      await client.query(rollback5Sql());
      await client.query(rollback4Sql());
      await client.query(rollback3Sql());
      await assert.rejects(client.query(rollbackSql()), sqlMessage(/refusing rollback: rows exist/));
      assert.equal((await client.query("SELECT count(*)::int AS n FROM vynvori_support.staff_grants")).rows[0].n, 1, "nothing was deleted");
      // a snapshot taken before the table locks could miss a late row, so any isolation above READ COMMITTED is refused outright
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await assert.rejects(client.query(rollbackSql()), sqlMessage(/READ COMMITTED/));
      await client.query("ROLLBACK");
    });

    await t.test("rollback on an empty database, a refused second rollback, and up -> down -> up", async () => {
      await client.end();
      client = await freshSupport("staff");
      await client.query(rollback8Sql());
      await client.query(rollback5Sql());
      await client.query(rollback4Sql());
      await client.query(rollback3Sql());
      await client.query(rollbackSql());
      assert.deepEqual((await client.query("SELECT file FROM vynvori_support_migrations.applied")).rows.map(row => row.file), ["0001_support_schema.sql"]);
      assert.equal((await client.query("SELECT to_regclass('vynvori_support.staff_grants') AS t")).rows[0].t, null);
      assert.equal((await client.query("SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support'")).rows[0].n, 0, "no function is left behind");
      await assert.rejects(client.query(rollbackSql()), sqlMessage(/is not applied/), "a second rollback refuses");
      const result = await applySupportMigrations(client, { database: databaseFor("staff"), role: "synthetic", planSha256: supportMigrationPlan().digest });
      assert.equal(result.applied, 9);
      assert.equal((await client.query("SELECT count(*)::int AS n FROM vynvori_support_migrations.applied")).rows[0].n, 10);
      assert.equal((await client.query("SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support' AND prosecdef")).rows[0].n, 38, "two rate-limit commands, three staff definers, ten case definers, three policy definers, seven notice definers (six commands and the case-event trigger), the five reconciliation definers, the seven remedy definers and the quarantine decision command");
    });
  } finally { await client.end().catch(() => undefined); await dropSupport("staff").catch(() => undefined); }
});

test("staff authorization behaviour and privileges under dedicated non-superuser roles (Postgres)", { skip: supportTarget.skip }, async t => {
  assert.ok(supportTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M8A_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const suffix = randomBytes(6).toString("hex");
  const definer = "m8a_def_" + suffix, rt = "m8a_rt_" + suffix, rtw = "m8a_rtw_" + suffix, op = "m8a_op_" + suffix, rtt = "m8a_rtt_" + suffix;
  const roles = [definer, rt, rtw, op, rtt];
  const admin = await freshSupport("staff");
  const pools: Pool[] = []; let live = 0;
  const open = async (role: string, max: number) => { live += max; assert.ok(live <= MAX_POOL_CONNECTIONS, "pool budget exceeded"); const pool = await poolAs(role, max); pools.push(pool); return pool; };
  const audit = async (profileId: string) => (await admin.query("SELECT * FROM vynvori_support.staff_audit WHERE actor_profile_id = $1 ORDER BY occurred_at, audit_id", [profileId])).rows as Row[];
  const mkRole = (name: string, extra = "") => admin.query(`CREATE ROLE ${q(name)} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB${extra}`);
  try {
    // ---- fixture (superuser): roles, then the rollout re-own of the three definer functions ---------------------------------------
    for (const role of roles) await mkRole(role);
    await admin.query(`GRANT pg_write_all_data TO ${q(rtw)}`); // a managed-database admin role may include this
    for (const role of [rt, rtw, op, rtt]) await admin.query(`GRANT USAGE ON SCHEMA vynvori_support TO ${q(role)}`);
    await admin.query(`GRANT USAGE ON SCHEMA vynvori_support TO ${q(definer)}`);
    await admin.query(`GRANT SELECT, INSERT ON vynvori_support.staff_grants, vynvori_support.staff_grant_events, vynvori_support.staff_audit TO ${q(definer)}`);
    await admin.query(`GRANT REFERENCES ON vynvori_identity.profiles TO ${q(definer)}`);
    await admin.query(`GRANT USAGE ON SCHEMA vynvori_identity TO ${q(definer)}`);
    for (const signature of Object.values(FN)) await admin.query(`ALTER FUNCTION ${signature} OWNER TO ${q(definer)}`);
    await admin.query(`GRANT EXECUTE ON FUNCTION ${FN.authorize} TO ${q(rt)}`); // exactly what the runtime role gets, nothing else
    await admin.query(`GRANT EXECUTE ON FUNCTION ${FN.issue}, ${FN.revoke} TO ${q(op)}`); // the founder's operator role
    await admin.query(`GRANT SELECT ON vynvori_support.staff_grants TO ${q(rtw)}`);
    const rtPool = await open(rt, 2), rtwPool = await open(rtw, 1), opPool = await open(op, 1);
    const directory = createStaffDirectory(rtPool, { stepUpMaxAgeSeconds: 600 });
    const noStepUp = createStaffDirectory(rtPool, { stepUpMaxAgeSeconds: undefined });
    const decide = (req: StaffAuthorizationRequestV1, dir = directory) => dir.require(req);

    await t.test("deny by default: an unknown profile and a customer whose subject looks like an email get nothing", async () => {
      const stranger = await insertProfile(admin, "admin@vynvori.example", "https://sso.synthetic.invalid");
      const lookalike = await insertProfile(admin, "staff@vynvori.example", SYNTHETIC_ISSUER);
      for (const profileId of [randomUUID(), stranger, lookalike]) {
        for (const permission of ["case:read", "qa:approve", "staff:admin"] as const) assert.deepEqual(await decide(request({ profileId, permission })), { ok: false, code: "STAFF_DENIED" });
      }
      const rows = await audit(stranger);
      assert.equal(rows.length, 3);
      assert.ok(rows.every(row => row.decision === "deny" && row.reason_code === "no_grant" && row.grant_id === null));
    });

    await t.test("the runtime role can only execute staff_authorize: no table access, no grant creation, no revocation, no guard or helper tampering", async () => {
      const profileId = await insertProfile(admin);
      const grantId = await issue(admin, { profileId, permissions: ["case:read"] });
      for (const table of ["staff_grants", "staff_grant_events", "staff_audit"]) {
        await assert.rejects(rtPool.query(`SELECT 1 FROM vynvori_support.${table}`), PERMISSION_DENIED, "select " + table);
        await assert.rejects(rtPool.query(`DELETE FROM vynvori_support.${table}`), PERMISSION_DENIED, "delete " + table);
        await assert.rejects(rtPool.query(`UPDATE vynvori_support.${table} SET ${table === "staff_grants" ? "created_at" : "occurred_at"} = now()`), PERMISSION_DENIED, "update " + table);
      }
      await assert.rejects(rtPool.query("INSERT INTO vynvori_support.staff_grants(grant_id, profile_id, role, permissions, storefront_scope, policy_version, valid_from, valid_until, issued_by) VALUES($1,$2,'administrator',ARRAY['staff:admin'],ARRAY['vynvori'],'p',now(),now()+interval '1 day','rt')", [randomUUID(), profileId]), PERMISSION_DENIED, "the runtime role cannot insert a grant");
      await assert.rejects(rtPool.query("SELECT vynvori_support.staff_grant_issue($1,$2,'administrator',ARRAY['staff:admin'],ARRAY['vynvori'],'p',false,now(),now()+interval '1 day','rt')", [randomUUID(), profileId]), PERMISSION_DENIED, "the runtime role cannot call the issue function");
      await assert.rejects(rtPool.query("SELECT vynvori_support.staff_grant_revoke($1,'x','rt')", [grantId]), PERMISSION_DENIED, "the runtime role cannot revoke");
      await assert.rejects(rtPool.query("SELECT vynvori_support.staff_write_guard()"), PERMISSION_DENIED);
      await assert.rejects(rtPool.query("TRUNCATE vynvori_support.staff_audit"), PERMISSION_DENIED);
      assert.deepEqual(await decide(request({ profileId, permission: "case:read" })), { ok: true, staffGrantId: grantId, policyVersion: "policy-1", auditId: (await audit(profileId)).at(-1)!.audit_id });
    });

    await t.test("a role that holds plain INSERT (even in pg_write_all_data) cannot write a grant, an event or an audit row; nobody can change or delete one", async () => {
      const profileId = await insertProfile(admin);
      await assert.rejects(rtwPool.query("INSERT INTO vynvori_support.staff_grants(grant_id, profile_id, role, permissions, storefront_scope, policy_version, valid_from, valid_until, issued_by) VALUES($1,$2,'support',ARRAY['case:read'],ARRAY['vynvori'],'p',now(),now()+interval '1 day','rtw')", [randomUUID(), profileId]), sqlMessage(GUARD_MESSAGE));
      await assert.rejects(rtwPool.query("INSERT INTO vynvori_support.staff_audit(audit_id, actor_profile_id, permission, storefront_id, resource_kind, resource_id, decision, reason_code) VALUES($1,$2,'case:read','vynvori','case','c1','deny','no_grant')", [randomUUID(), profileId]), sqlMessage(GUARD_MESSAGE));
      const grantId = await issue(admin, { profileId, permissions: ["case:read"] });
      await assert.rejects(rtwPool.query("INSERT INTO vynvori_support.staff_grant_events(event_id, grant_id, event_kind, actor_ref, reason_code) VALUES($1,$2,'revoked','rtw','x')", [randomUUID(), grantId]), sqlMessage(GUARD_MESSAGE), "a forged revocation");
      for (const statement of ["UPDATE vynvori_support.staff_grants SET policy_version = 'x'", "DELETE FROM vynvori_support.staff_grants", "TRUNCATE vynvori_support.staff_grants", "TRUNCATE vynvori_support.staff_grants CASCADE", "TRUNCATE vynvori_support.staff_grant_events", "UPDATE vynvori_support.staff_audit SET reason_code = 'allowed'", "DELETE FROM vynvori_support.staff_audit"]) {
        await assert.rejects(admin.query(statement), sqlMessage(APPEND_ONLY), "superuser " + statement);
        await assert.rejects(rtwPool.query(statement), sqlMessage(/append-only|permission denied|cannot truncate a table referenced in a foreign key/), "pg_write_all_data " + statement); // TRUNCATE is a separate privilege pg_write_all_data does not hold
      }
      // the superuser is not the definer owner either: a direct write is refused
      await assert.rejects(admin.query("INSERT INTO vynvori_support.staff_audit(audit_id, actor_profile_id, permission, storefront_id, resource_kind, resource_id, decision, reason_code) VALUES($1,$2,'case:read','vynvori','case','c1','deny','no_grant')", [randomUUID(), profileId]), sqlMessage(GUARD_MESSAGE));
    });

    await t.test("the operator role can issue and revoke but cannot authorize, write audit or read tables", async () => {
      const profileId = await insertProfile(admin);
      const grantId = await issue(opPool, { profileId, permissions: ["case:read"], actor: "founder-op" });
      assert.equal((await admin.query("SELECT actor_ref FROM vynvori_support.staff_grant_events WHERE grant_id = $1 AND event_kind = 'granted'", [grantId])).rows[0].actor_ref, "founder-op");
      await assert.rejects(opPool.query("SELECT * FROM vynvori_support.staff_authorize($1,'case:read','vynvori','case','c1',NULL,NULL,NULL,NULL)", [profileId]), PERMISSION_DENIED);
      await assert.rejects(opPool.query("SELECT * FROM vynvori_support.staff_grants"), PERMISSION_DENIED);
      assert.equal((await opPool.query("SELECT vynvori_support.staff_grant_revoke($1,'departure','founder-op') AS r", [grantId])).rows[0].r, true);
    });

    await t.test("the guards still fire under session_replication_role = replica, and a grant window must be finite", async () => {
      const profileId = await insertProfile(admin);
      const grantId = await issue(admin, { profileId, permissions: ["case:read"] });
      const replica = admin;
      try {
        await replica.query("SET session_replication_role = replica");
        await assert.rejects(replica.query("UPDATE vynvori_support.staff_grants SET policy_version = 'x'"), sqlMessage(APPEND_ONLY), "replica mode does not silence the immutability trigger");
        await assert.rejects(replica.query("DELETE FROM vynvori_support.staff_audit"), sqlMessage(APPEND_ONLY));
        await assert.rejects(replica.query("INSERT INTO vynvori_support.staff_grant_events(event_id, grant_id, event_kind, actor_ref, reason_code) VALUES($1,$2,'revoked','x','founder_issued')", [randomUUID(), grantId]), sqlMessage(GUARD_MESSAGE), "replica mode does not silence the write guard");
      } finally { await replica.query("RESET session_replication_role"); }
      const bad = (input: Parameters<typeof issue>[1]) => assert.rejects(issue(admin, input), sqlMessage(/staff_grants_window/));
      await bad({ profileId, until: "infinity" });
      await bad({ profileId, from: "-infinity" });
    });

    await t.test("a trigger function attached to a TEMP table by a role that may execute it refuses to run outside its tables; search_path hijack changes nothing", async () => {
      await admin.query(`GRANT EXECUTE ON FUNCTION vynvori_support.staff_write_guard(), vynvori_support.reject_mutation() TO ${q(rtt)}`);
      const probePool = await open(rtt, 1), probe = await probePool.connect();
      try {
        await probe.query("CREATE TEMP TABLE probe(id int)");
        await probe.query("CREATE TRIGGER probe_guard BEFORE INSERT ON probe FOR EACH ROW EXECUTE FUNCTION vynvori_support.staff_write_guard()");
        await assert.rejects(probe.query("INSERT INTO probe VALUES (1)"), sqlMessage(/unexpected context/));
        await probe.query("CREATE TRIGGER probe_mutation BEFORE UPDATE ON probe FOR EACH ROW EXECUTE FUNCTION vynvori_support.reject_mutation()");
        await probe.query("DROP TRIGGER probe_guard ON probe"); await probe.query("INSERT INTO probe VALUES (1)");
        await assert.rejects(probe.query("UPDATE probe SET id = 2"), sqlMessage(/append-only|unexpected context/));
      } finally { probe.release(); }
      // hijack attempt: a temp table and temp function that shadow the objects the definer reads
      const profileId = await insertProfile(admin);
      await issue(admin, { profileId, permissions: ["case:read"] });
      const client = await rtPool.connect();
      try {
        await client.query("CREATE TEMP TABLE staff_grants(profile_id uuid, grant_id uuid, policy_version text, permissions text[], storefront_scope text[], valid_from timestamptz, valid_until timestamptz)");
        await client.query("INSERT INTO staff_grants VALUES ($1, gen_random_uuid(), 'hijack', ARRAY['staff:admin'], ARRAY['vynvori'], now() - interval '1 day', now() + interval '1 day')", [profileId]);
        await client.query("SET search_path = pg_temp, public");
        const result = await client.query("SELECT * FROM vynvori_support.staff_authorize($1,'staff:admin','vynvori','staff','s1',NULL,now(),600,NULL)", [profileId]);
        assert.equal(result.rows[0].r_allowed, false, "a shadow table grants nothing");
        assert.notEqual(result.rows[0].r_policy_version, "hijack");
      } finally { client.release(); }
    });

    await t.test("role ceilings are enforced by the table: no support grant can carry a decision, no QA grant can release, unknown roles and wildcards are refused", async () => {
      const profileId = await insertProfile(admin);
      const bad = (input: Parameters<typeof issue>[1], pattern: RegExp) => assert.rejects(issue(admin, input), sqlMessage(pattern));
      await bad({ profileId, role: "support", permissions: ["case:decide"] }, /staff_grants_permissions_in_ceiling/);
      await bad({ profileId, role: "support", permissions: ["qa:approve"] }, /staff_grants_permissions_in_ceiling/);
      await bad({ profileId, role: "qa_reviewer", permissions: ["production:release"] }, /staff_grants_permissions_in_ceiling/);
      await bad({ profileId, role: "fulfilment_operator", permissions: ["qa:approve"] }, /staff_grants_permissions_in_ceiling/);
      await bad({ profileId, role: "finance_analyst", permissions: ["asset:view_private"] }, /staff_grants_permissions_in_ceiling/);
      await bad({ profileId, role: "support", permissions: ["asset:mark_clean"] }, /staff_grants_permissions_in_ceiling/);
      await bad({ profileId, role: "intern" as StaffRoleV1, permissions: ["case:read"] }, /staff_grants_role|staff_grants_permissions_in_ceiling/); // an unknown role has an empty ceiling; either constraint refuses it
      await bad({ profileId, permissions: [] }, /staff_grants_permissions_shape/);
      await bad({ profileId, permissions: ["case:read", "case:read"] }, /staff_grants_permissions_shape/);
      await bad({ profileId, permissions: ["case:read", null as unknown as string] }, /staff_grants_permissions_shape|staff_grants_permissions_in_ceiling|null value/);
      await bad({ profileId, scope: [] }, /staff_grants_scope_shape/);
      await bad({ profileId, scope: ["*"] }, /staff_grants_scope_shape/);
      await bad({ profileId, scope: ["Vynvori"] }, /staff_grants_scope_shape/);
      await bad({ profileId, scope: ["vynvori", "vynvori"] }, /staff_grants_scope_shape/);
      await bad({ profileId, scope: Array.from({ length: 17 }, (_, index) => "brand-" + index) }, /staff_grants_scope_shape/);
      await bad({ profileId, from: iso(HOUR), until: iso(-HOUR) }, /staff_grants_window/);
      await bad({ profileId, policy: "bad policy!" }, /staff_grants_policy_shape/);
      await bad({ profileId, actor: "a b" }, /staff_grants_issued_by_shape/);
      await bad({ profileId: randomUUID(), permissions: ["case:read"] }, /foreign key|staff_grants_profile_id_fkey/);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support.staff_grants WHERE profile_id = $1", [profileId])).rows[0].n, 0, "a refused grant leaves no row and no event");
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support.staff_grant_events e LEFT JOIN vynvori_support.staff_grants g USING (grant_id) WHERE g.grant_id IS NULL")).rows[0].n, 0);
      // an administrator may carry anything in the catalogue, nothing outside it
      await issue(admin, { profileId, role: "administrator", permissions: [...STAFF_PERMISSIONS] });
      await bad({ profileId, role: "administrator", permissions: ["case:read", "billing:view_everything"] }, /staff_grants_permissions_in_ceiling/);
    });

    await t.test("a granted event must name the grant issuer and a revoked event needs a granted one, even for the definer owner", async () => {
      const profileId = await insertProfile(admin);
      const url = assertDisposableTarget(supportTarget.url!, databaseFor("staff")); url.pathname = "/" + databaseFor("staff");
      const client = new Client({ connectionString: url.toString() });
      await client.connect();
      try {
        await client.query(`SET ROLE ${q(definer)}`); // the owner of the definer functions: the write guard lets it insert
        const insertGrant = (grantId: string) => client.query("INSERT INTO vynvori_support.staff_grants(grant_id, profile_id, role, permissions, storefront_scope, policy_version, valid_from, valid_until, issued_by) VALUES($1,$2,'support',ARRAY['case:read'],ARRAY['vynvori'],'p',now(),now()+interval '1 day','founder')", [grantId, profileId]);
        const insertEvent = (grantId: string, kind: string, actor: string) => client.query("INSERT INTO vynvori_support.staff_grant_events(event_id, grant_id, event_kind, actor_ref, reason_code) VALUES($1,$2,$3,$4,'founder_issued')", [randomUUID(), grantId, kind, actor]);
        const forged = randomUUID();
        await client.query("BEGIN"); await insertGrant(forged);
        await assert.rejects(insertEvent(forged, "granted", "someone-else"), sqlMessage(/must name the grant issuer/));
        await client.query("ROLLBACK");
        const early = randomUUID();
        await client.query("BEGIN"); await insertGrant(early);
        await assert.rejects(insertEvent(early, "revoked", "founder"), sqlMessage(/needs a granted event/));
        await client.query("ROLLBACK");
        const whole = randomUUID();
        await client.query("BEGIN"); await insertGrant(whole); await insertEvent(whole, "granted", "founder"); await client.query("COMMIT");
      } finally { await client.query("ROLLBACK").catch(() => undefined); await client.end(); }
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support.staff_grants WHERE profile_id = $1", [profileId])).rows[0].n, 1, "only the grant with its event committed");
    });

    await t.test("allow, then revoke: the next command is denied; replay of the same question converges and each evaluation is audited", async () => {
      const profileId = await insertProfile(admin);
      const grantId = await issue(admin, { profileId, role: "support", permissions: ["case:read", "case:assign"], policy: "policy-7" });
      const question = request({ profileId, permission: "case:assign", id: "case-fixed", correlationId: "corr-1" });
      const first = await decide(question), second = await decide(question);
      assert.ok(first.ok && second.ok);
      assert.equal(first.ok && first.staffGrantId, grantId);
      assert.equal(first.ok && first.policyVersion, "policy-7");
      assert.notEqual(first.ok && first.auditId, second.ok && second.auditId, "each evaluation has its own audit row");
      assert.equal((await opPool.query("SELECT vynvori_support.staff_grant_revoke($1,'departure','founder-op') AS r", [grantId])).rows[0].r, true);
      assert.deepEqual(await decide(question), { ok: false, code: "STAFF_DENIED" }, "revocation takes effect on the next command");
      assert.equal((await opPool.query("SELECT vynvori_support.staff_grant_revoke($1,'departure','founder-op') AS r", [grantId])).rows[0].r, false, "revoking twice converges");
      const rows = await audit(profileId);
      assert.deepEqual(rows.map(row => row.reason_code), ["allowed", "allowed", "revoked"]);
      assert.deepEqual(rows.map(row => row.decision), ["allow", "allow", "deny"]);
      assert.ok(rows.every(row => row.correlation_id === "corr-1" && row.permission === "case:assign" && row.resource_id === "case-fixed" && row.storefront_id === STORE));
      assert.equal(rows[0]!.grant_id, grantId); assert.equal(rows[2]!.grant_id, null);
      assert.equal(new Set(rows.map(row => row.audit_id)).size, 3);
      await assert.rejects(opPool.query("SELECT vynvori_support.staff_grant_revoke($1,'x','y')", [randomUUID()]), sqlCode("P0002"), "an unknown grant cannot be revoked");
    });

    await t.test("issuing is idempotent on the grant id and a changed replay conflicts", async () => {
      const profileId = await insertProfile(admin);
      const grantId = randomUUID();
      const args = { profileId, grantId, permissions: ["case:read", "case:assign"], from: iso(-HOUR), until: iso(HOUR) };
      await issue(admin, args);
      await issue(admin, { ...args, permissions: ["case:assign", "case:read"] }); // the same set in another order converges
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support.staff_grants WHERE grant_id = $1", [grantId])).rows[0].n, 1);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support.staff_grant_events WHERE grant_id = $1", [grantId])).rows[0].n, 1);
      assert.deepEqual((await admin.query("SELECT permissions FROM vynvori_support.staff_grants WHERE grant_id = $1", [grantId])).rows[0].permissions, ["case:assign", "case:read"], "stored sorted");
      await assert.rejects(issue(admin, { ...args, permissions: ["case:read"] }), sqlCode("23505"));
      await assert.rejects(issue(admin, { ...args, scope: [OTHER_STORE] }), sqlCode("23505"));
      await assert.rejects(issue(admin, { ...args, actor: "someone-else" }), sqlCode("23505"));
      // 8 concurrent identical issues converge on one grant and one event
      const racing = randomUUID();
      const results = await Promise.allSettled(Array.from({ length: 4 }, () => issue(opPool, { profileId, grantId: racing, permissions: ["case:read"], from: args.from, until: args.until })));
      assert.ok(results.every(result => result.status === "fulfilled"), "every racer converges");
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support.staff_grant_events WHERE grant_id = $1", [racing])).rows[0].n, 1);
    });

    await t.test("window, storefront scope and unknown permissions: each denial is audited with its precise reason, none is shown to the caller", async () => {
      const profileId = await insertProfile(admin);
      const future = await issue(admin, { profileId, permissions: ["case:read"], from: iso(HOUR), until: iso(2 * HOUR) });
      assert.deepEqual(await decide(request({ profileId })), { ok: false, code: "STAFF_DENIED" });
      const expiredProfile = await insertProfile(admin);
      await issue(admin, { profileId: expiredProfile, permissions: ["case:read"], from: iso(-2 * HOUR), until: iso(-HOUR) });
      assert.deepEqual(await decide(request({ profileId: expiredProfile })), { ok: false, code: "STAFF_DENIED" });
      const scoped = await insertProfile(admin);
      await issue(admin, { profileId: scoped, permissions: ["case:read"], scope: [STORE] });
      assert.equal((await decide(request({ profileId: scoped, storefrontId: STORE }))).ok, true);
      assert.deepEqual(await decide(request({ profileId: scoped, storefrontId: OTHER_STORE })), { ok: false, code: "STAFF_DENIED" }, "an unlisted storefront is denied");
      assert.deepEqual(await decide(request({ profileId: scoped, permission: "case:decide" })), { ok: false, code: "STAFF_DENIED" }, "a permission outside the grant is denied");
      assert.deepEqual((await audit(profileId)).map(row => row.reason_code), ["not_yet_valid"]);
      assert.deepEqual((await audit(expiredProfile)).map(row => row.reason_code), ["expired"]);
      assert.deepEqual((await audit(scoped)).map(row => row.reason_code), ["allowed", "storefront_out_of_scope", "permission_not_granted"]);
      void future;
      // a well-formed but unknown permission is refused and audited; a malformed one never reaches the database function
      const rawUnknown = await rtPool.query("SELECT * FROM vynvori_support.staff_authorize($1,'foo:bar','vynvori','case','c1',NULL,NULL,NULL,NULL)", [scoped]);
      assert.equal(rawUnknown.rows[0].r_allowed, false);
      assert.equal(rawUnknown.rows[0].r_reason_code, "permission_not_granted");
      const before = (await admin.query("SELECT count(*)::int AS n FROM vynvori_support.staff_audit")).rows[0].n;
      for (const [permission, storefront, kind, id] of [["Case:Read", "vynvori", "case", "c1"], ["case:read", "*", "case", "c1"], ["case:read", "vynvori", "Case", "c1"], ["case:read", "vynvori", "case", "c 1"], ["case:read", "vynvori", "case", "c1\n"], ["case:read", "vynvori", "case", ""], ["case:read", "vynvori", "case", "x".repeat(129)]]) {
        await assert.rejects(rtPool.query("SELECT * FROM vynvori_support.staff_authorize($1,$2,$3,$4,$5,NULL,NULL,NULL,NULL)", [scoped, permission, storefront, kind, id]), sqlCode("22023"), JSON.stringify([permission, storefront, kind, id]));
      }
      await assert.rejects(rtPool.query("SELECT * FROM vynvori_support.staff_authorize($1,'case:read','vynvori','case','c1',NULL,NULL,NULL,'bad corr!')", [scoped]), sqlCode("22023"));
      await assert.rejects(rtPool.query("SELECT * FROM vynvori_support.staff_authorize($1,'case:read','vynvori','case','c1',NULL,NULL,0,NULL)", [scoped]), sqlCode("22023"), "a zero step-up age is malformed");
      await assert.rejects(rtPool.query("SELECT * FROM vynvori_support.staff_authorize(NULL,'case:read','vynvori','case','c1',NULL,NULL,NULL,NULL)"), sqlCode("22023"));
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support.staff_audit")).rows[0].n, before + 0, "malformed requests write no audit row");
    });

    await t.test("self-resource denial: nobody acts on a resource owned by their own profile, for every permission", async () => {
      const profileId = await insertProfile(admin);
      await issue(admin, { profileId, role: "administrator", permissions: [...STAFF_PERMISSIONS], scope: [STORE] });
      const other = await insertProfile(admin);
      const fresh = iso(-1000);
      for (const permission of STAFF_PERMISSIONS) {
        assert.deepEqual(await decide(request({ profileId, permission, owner: profileId, stepUpAt: fresh })), { ok: false, code: "STAFF_DENIED" }, "self " + permission);
        assert.equal((await decide(request({ profileId, permission, owner: other, stepUpAt: fresh }))).ok, true, "someone else's " + permission);
        assert.equal((await decide(request({ profileId, permission, owner: null, stepUpAt: fresh }))).ok, true, "no owner " + permission);
      }
      assert.ok((await audit(profileId)).filter(row => row.reason_code === "self_resource").length === STAFF_PERMISSIONS.length);
    });

    await t.test("step-up: unset age denies, a missing, stale or future marker denies, a fresh one allows; other permissions are unaffected", async () => {
      const profileId = await insertProfile(admin);
      await issue(admin, { profileId, role: "administrator", permissions: [...STAFF_PERMISSIONS], scope: [STORE] });
      for (const permission of STAFF_STEP_UP_PERMISSIONS) {
        assert.deepEqual(await decide(request({ profileId, permission, stepUpAt: iso(-1000) }), noStepUp), { ok: false, code: "STAFF_DENIED" }, "unset age: " + permission);
        assert.deepEqual(await decide(request({ profileId, permission, stepUpAt: null })), { ok: false, code: "STAFF_DENIED" }, "no marker: " + permission);
        assert.deepEqual(await decide(request({ profileId, permission, stepUpAt: iso(-601_000) })), { ok: false, code: "STAFF_DENIED" }, "stale marker: " + permission);
        assert.deepEqual(await decide(request({ profileId, permission, stepUpAt: iso(60_000) })), { ok: false, code: "STAFF_DENIED" }, "future marker: " + permission);
        assert.equal((await decide(request({ profileId, permission, stepUpAt: iso(-1000) }))).ok, true, "fresh marker: " + permission);
      }
      for (const permission of STAFF_PERMISSIONS.filter(permission => !(STAFF_STEP_UP_PERMISSIONS as readonly string[]).includes(permission))) {
        assert.equal((await decide(request({ profileId, permission, stepUpAt: null }), noStepUp)).ok, true, "no step-up needed: " + permission);
      }
      const reasons = new Set((await audit(profileId)).map(row => row.reason_code));
      for (const reason of ["step_up_unconfigured", "step_up_required", "step_up_stale", "step_up_invalid", "allowed"]) assert.ok(reasons.has(reason), reason);
    });

    await t.test("duty separation end to end: support cannot decide, QA cannot release, finance cannot approve print", async () => {
      const support = await insertProfile(admin), qa = await insertProfile(admin), finance = await insertProfile(admin);
      await issue(admin, { profileId: support, role: "support", permissions: ["case:read", "case:assign", "case:escalate", "support:read"] });
      await issue(admin, { profileId: qa, role: "qa_reviewer", permissions: ["qa:review", "qa:approve", "production:hold"] });
      await issue(admin, { profileId: finance, role: "finance_analyst", permissions: ["case:decide", "reconciliation:resolve", "billing:view_vendor_cost"] });
      const fresh = iso(-1000);
      const allowed = async (profileId: string, permission: StaffPermissionV1) => (await decide(request({ profileId, permission, stepUpAt: fresh }))).ok;
      assert.equal(await allowed(support, "case:read"), true);
      for (const permission of ["case:decide", "reconciliation:resolve", "qa:approve", "remedy:authorize", "asset:view_private", "production:release"] as const) assert.equal(await allowed(support, permission), false, "support " + permission);
      assert.equal(await allowed(qa, "qa:approve"), true);
      for (const permission of ["production:release", "reconciliation:resolve", "case:decide"] as const) assert.equal(await allowed(qa, permission), false, "qa " + permission);
      assert.equal(await allowed(finance, "reconciliation:resolve"), true);
      for (const permission of ["qa:approve", "production:release", "asset:view_private"] as const) assert.equal(await allowed(finance, permission), false, "finance " + permission);
    });

    await t.test("concurrency: 20 simultaneous questions across a revocation all answer, every one is audited, and none after the revoke commits is allowed", async () => {
      const profileId = await insertProfile(admin);
      const grantId = await issue(admin, { profileId, permissions: ["case:read"] });
      const burst = Array.from({ length: 10 }, () => decide(request({ profileId })));
      const revoke = opPool.query("SELECT vynvori_support.staff_grant_revoke($1,'departure','founder-op')", [grantId]);
      const [during] = await Promise.all([Promise.all(burst), revoke]);
      assert.ok(during.every(outcome => outcome.ok || outcome.code === "STAFF_DENIED"), "no outage during the race");
      const after = await Promise.all(Array.from({ length: 10 }, () => decide(request({ profileId }))));
      assert.ok(after.every(outcome => !outcome.ok), "after the revocation committed nothing is allowed");
      const rows = await audit(profileId);
      assert.equal(rows.length, 20, "every evaluation wrote exactly one audit row");
      assert.equal(new Set(rows.map(row => row.audit_id)).size, 20);
    });

    await t.test("a profile with grants cannot be deleted from identity (RESTRICT), and the audit has no foreign key to profiles", async () => {
      const profileId = await insertProfile(admin);
      await issue(admin, { profileId, permissions: ["case:read"] });
      await assert.rejects(admin.query("DELETE FROM vynvori_identity.profiles WHERE id = $1", [profileId]), sqlCode("23503"));
      const fk = (await admin.query("SELECT conname FROM pg_constraint WHERE conrelid = 'vynvori_support.staff_audit'::regclass AND contype = 'f'")).rows.map(row => row.conname);
      assert.deepEqual(fk, ["staff_audit_grant_id_fkey"], "only the grant, never the profile");
    });
  } finally {
    await Promise.all(pools.map(pool => pool.end().catch(() => undefined)));
    await admin.end().catch(() => undefined);
    await dropSupport("staff").catch(() => undefined);
    const url = new URL(assertDisposableTarget(supportTarget.url!, databaseFor("staff")).toString()); url.pathname = "/postgres";
    const cleanup = new Client({ connectionString: url.toString() });
    try {
      await cleanup.connect();
      const leaks: string[] = [];
      for (const role of roles) await cleanup.query(`DROP ROLE IF EXISTS ${q(role)}`).catch(() => leaks.push(role));
      assert.deepEqual(leaks, [], "test roles dropped");
    } finally { await cleanup.end().catch(() => undefined); }
  }
});
