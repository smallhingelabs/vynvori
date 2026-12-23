import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Pool, type Client } from "pg";
import { compositionMigrationPlan } from "../src/composition-migrations";
import { compositionStore } from "../src/composition-store";
import { openCustomerCase, openSystemCase, transitionCase } from "../src/support-cases";
import { applySupportMigrations, supportMigrationPlan } from "../src/support-migrations";
import { QUARANTINE_DECISION_CODES, decideQuarantine, type DecideQuarantineInput } from "../src/support-quarantine";
import { HOUR, OTHER_STORE, STORE, dropCaseRoles, insertProfile, iso, issueGrant, newCaseRoles, poolAsRole, prepareCaseRuntime, q, seedStaff } from "./support-cases-fixture";
import { assertDisposableTarget, databaseFor, dropSupport, freshSupport, supportTarget } from "./support-fixture";

/**
 * M8a SA9 quarantine release path (ADR-0027 D8, ADR-0022 "M8a SA9"). Composition 0005 and support 0008 are tested together in ONE
 * disposable database (vynvori_m8a_quarantine_test), because the release crosses both journals in one transaction.
 *
 * CI's `synthetic` is a SUPERUSER, so every claim about what the runtime may do runs as a NON-superuser role, after the same rollout
 * re-own the founder-run rollout performs: support functions to one NOLOGIN support definer (SA3 fixture), and the composition definer
 * `quarantine_decision_record` to one NOLOGIN composition owner whose EXECUTE is granted to the support definer only. Pool budget: the
 * runtime pool holds at most 3 connections, the store pool 1, plus the admin client and one transient probe (D15 standard cap).
 */

const here = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const read = (relative: string) => readFileSync(here(relative), "utf8");
const strip = (sql: string) => sql.split("\n").filter(line => !line.trim().startsWith("--")).join("\n");
const sha = (label: string) => createHash("sha256").update(label).digest("hex");
const sqlCode = (code: string) => (error: unknown) => (error as { code?: string }).code === code;
const sqlMessage = (pattern: RegExp) => (error: unknown) => pattern.test((error as Error).message);
const COMPOSITION_0005 = () => read("../composition-migrations/0005_quarantine_release.sql");
const COMPOSITION_0005_DOWN = () => read("../composition-migrations/rollback/0005_quarantine_release.down.sql");
const COMPOSITION_0006_DOWN = () => read("../composition-migrations/rollback/0006_print_profile_approval_refs.down.sql"); // M5 S2: sits above 0005, so it goes down first
const SUPPORT_0008 = () => read("../support-migrations/0008_quarantine_releases.sql");
const SUPPORT_0008_DOWN = () => read("../support-migrations/rollback/0008_quarantine_releases.down.sql");
const SUPPORT_0010_DOWN = () => read("../support-migrations/rollback/0010_rate_limits.down.sql");
const SUPPORT_0009_DOWN = () => read("../support-migrations/rollback/0009_remedies_hardening.down.sql");
const RECORD_SIG = "vynvori_composition.quarantine_decision_record(uuid,uuid,uuid,uuid,uuid,uuid,text,text,text)";
const DECIDE_SIG = "vynvori_support.support_quarantine_decide(uuid,uuid,text,text,text,integer,text,timestamptz,integer,text)";
/** A test-only step-up window. It is NOT a product value: the founder sets the real one (M8A_STAFF_STEP_UP_MAX_AGE_SECONDS). */
const TEST_STEP_UP = { stepUpMaxAgeSeconds: 600 } as const;

// ---- pure: migrations ------------------------------------------------------------------------------------------------------------

test("pure: composition 0005 is additive, grants nothing, pins every new function's search_path, and its only new scan event is quarantined -> pending", () => {
  const code = strip(COMPOSITION_0005());
  assert.ok(!/^\s*GRANT\b/im.test(code) && !/\bCREATE\s+ROLE\b/i.test(code) && !/\bOWNER\s+TO\b/i.test(code), "no grant, role or owner change");
  assert.ok(!/\bCASCADE\b/i.test(code) && !/\bDROP\b/i.test(code) && !/\bDELETE\s+FROM\b/i.test(code) && !/\bUPDATE\s+vynvori/i.test(code), "no drop, delete or update");
  assert.ok(!/\bEXECUTE\s+(format|'|\$)/i.test(code), "no dynamic SQL");
  assert.equal([...code.matchAll(/SECURITY DEFINER/g)].length, 1, "exactly one definer: quarantine_decision_record");
  assert.equal([...code.matchAll(/CREATE TABLE vynvori_composition\.\w+ ?\(/g)].length, 1);
  assert.equal([...code.matchAll(/CREATE FUNCTION vynvori_composition\.\w+\(/g)].length, 3);
  assert.equal([...code.matchAll(/LANGUAGE plpgsql (SECURITY DEFINER )?SET search_path = pg_catalog, pg_temp/g)].length, 4, "the three new functions and the replaced check_scan_event pin search_path");
  assert.equal([...code.matchAll(/ENABLE ALWAYS TRIGGER/g)].length, 4, "every decision-table guard fires under session_replication_role = replica");
  const inserts = [...code.matchAll(/INSERT INTO vynvori_composition\.asset_scan_events[^;]*;/g)].map(match => match[0]);
  assert.equal(inserts.length, 1);
  assert.match(inserts[0]!, /'quarantined', 'pending'/, "a human never writes clean: the only new event is the rescan edge");
  assert.ok(!/\b(amount|price|cents|currency|credit|balance|refund|payment)\w*\s+(integer|bigint|numeric|text)/i.test(code), "no money column");
  assert.ok(!/vynvori_ledger|medusa|stripe/i.test(code));
  for (const fn of [RECORD_SIG, "vynvori_composition.quarantine_decision_write_guard()", "vynvori_composition.quarantine_decision_check()"]) assert.ok(code.includes(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC`), fn);
  const down = strip(COMPOSITION_0005_DOWN());
  assert.ok(!/^\s*GRANT\b/im.test(down) && !/\bCASCADE\b/i.test(down) && !/\bTRUNCATE\b/i.test(down) && !/DELETE\s+FROM\s+vynvori_composition\./i.test(down), "the rollback deletes no decision");
  assert.match(down, /pg_advisory_xact_lock\(742110, 3\)/);
  assert.equal([...down.matchAll(/^DO \$rollback\$/gm)].length, 1, "one DO block: a failed guard is never followed by a surviving DROP");
  assert.equal([...down.matchAll(/DROP FUNCTION/g)].length, 3);
  assert.equal([...down.matchAll(/DROP TABLE/g)].length, 1);
});

test("pure: composition 0005 rollback restores the 0002 check_scan_event body word for word", () => {
  const body = (sql: string) => {
    const match = /CREATE (?:OR REPLACE )?FUNCTION vynvori_composition\.check_scan_event\(\) RETURNS trigger LANGUAGE plpgsql (?:SET search_path = pg_catalog, pg_temp )?AS \$fn\$([\s\S]*?)\$fn\$/.exec(sql);
    assert.ok(match);
    return match[1];
  };
  const original = body(read("../composition-migrations/0002_asset_access_and_limits.sql"));
  assert.equal(body(COMPOSITION_0005_DOWN()), original);
  assert.notEqual(body(COMPOSITION_0005()), original, "0005 changes the body (the guarded edge)");
  assert.match(COMPOSITION_0005(), /check_scan_event\(\) RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS/, "0005 pins the trigger's search_path");
  assert.match(COMPOSITION_0005_DOWN(), /check_scan_event\(\) RETURNS trigger LANGUAGE plpgsql AS \$fn\$/, "the rollback restores the 0002 definition, without the pin");
});

test("pure: support 0008 is additive, grants nothing, has one definer command and names the composition store only through its definer", () => {
  const code = strip(SUPPORT_0008());
  assert.ok(!/^\s*GRANT\b/im.test(code) && !/\bCREATE\s+ROLE\b/i.test(code) && !/\bOWNER\s+TO\b/i.test(code));
  assert.ok(!/\bCASCADE\b/i.test(code) && !/\bDROP\b/i.test(code) && !/\bDELETE\s+FROM\b/i.test(code) && !/\bUPDATE\s+vynvori/i.test(code));
  assert.ok(!/\bEXECUTE\s+(format|'|\$)/i.test(code), "no dynamic SQL");
  assert.equal([...code.matchAll(/SECURITY DEFINER/g)].length, 1);
  assert.equal([...code.matchAll(/CREATE FUNCTION vynvori_support\.\w+\(/g)].length, 3);
  assert.equal([...code.matchAll(/SET search_path = pg_catalog, pg_temp/g)].length, 3);
  assert.equal([...code.matchAll(/CREATE TABLE vynvori_support\.\w+\(/g)].length, 1);
  assert.equal([...code.matchAll(/ENABLE ALWAYS TRIGGER/g)].length, 4);
  assert.deepEqual([...new Set([...code.matchAll(/vynvori_composition\.(\w+)/g)].map(match => match[1]))], ["quarantine_decision_record"], "the only composition object named is its one definer");
  assert.ok(!/vynvori_ledger|medusa|stripe|\bemail\b/i.test(code));
  assert.ok(!/\b(amount|price|cents|currency|credit|balance|refund|payment)\w*\s+(integer|bigint|numeric|text)/i.test(code), "no money column or argument");
  assert.match(code, /staff_authorize\(p_actor, 'asset:release_quarantine'/, "the permission is asset:release_quarantine, checked fresh");
  for (const fn of [DECIDE_SIG, "vynvori_support.support_quarantine_write_guard()", "vynvori_support.support_quarantine_check()"]) assert.ok(code.includes(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC`), fn);
  const down = strip(SUPPORT_0008_DOWN());
  assert.ok(!/^\s*GRANT\b/im.test(down) && !/\bCASCADE\b/i.test(down) && !/\bTRUNCATE\b/i.test(down) && !/DELETE\s+FROM\s+vynvori_support\./i.test(down), "the rollback deletes no decision");
  assert.match(down, /pg_advisory_xact_lock\(742110, 8\)/);
  assert.equal([...down.matchAll(/^DO \$rollback\$/gm)].length, 1);
  assert.equal([...down.matchAll(/DROP FUNCTION/g)].length, 3);
  assert.equal([...down.matchAll(/DROP TABLE/g)].length, 1);
});

// ---- pure: library ---------------------------------------------------------------------------------------------------------------

test("pure: the library takes no owner, no asset id, no amount and no state, and reads no environment", () => {
  const source = read("../src/support-quarantine.ts").replace(/\/\*[\s\S]*?\*\//g, "").split("\n").filter(line => !line.trim().startsWith("//")).join("\n");
  assert.ok(!/process\.env/.test(source));
  assert.ok(!/setInterval|setTimeout|retry|from "(openai|@anthropic-ai|stripe|@medusajs)/i.test(source));
  assert.ok(!/\b(amount|price|cents|currency|refund|credit|balance)\b/i.test(source));
  assert.ok(!/INSERT\s+INTO|UPDATE\s+vynvori|DELETE\s+FROM|vynvori_composition/i.test(source), "one support definer call, nothing else");
  const schema = /const DecideSchema = z\.object\(\{([\s\S]*?)\}\)\.strict\(\);/.exec(source);
  assert.ok(schema);
  assert.deepEqual([...schema[1]!.matchAll(/^\s*(\w+):/gm)].map(match => match[1]).sort(),
    ["actorProfileId", "caseId", "commandKey", "correlationId", "expectedRevision", "outcome", "reasonCode", "stepUpAt", "storefrontId"]);
  assert.ok(!/["']clean["']/.test(source), "no outcome or state named clean");
});

test("pure: nothing under apps/ or packages/commerce imports the quarantine module", () => {
  const offenders: string[] = [];
  const walk = (directory: string) => {
    for (const name of readdirSync(directory)) {
      if (name === "node_modules" || name === ".next") continue;
      const path = join(directory, name), info = statSync(path);
      if (info.isDirectory()) { walk(path); continue; }
      if (!/\.(ts|tsx|mjs|js)$/.test(name) || /\.test\.|[\\/]tests[\\/]/.test(path)) continue;
      const text = readFileSync(path, "utf8");
      // Only the one reviewed runtime (SA10, support-runtime.ts) may import the support modules, quarantine included; no other app or commerce file may.
      if (!/[\\/]apps[\\/]web[\\/]src[\\/]server[\\/]support-runtime\.ts$/.test(path) && /support-quarantine|@vynvori\/db\/support/.test(text)) {
        // M5 S8: the staff QA composition root may import the staff and rate modules, never quarantine.
        if (/[\\/]apps[\\/]web[\\/]src[\\/]server[\\/]production-staff-runtime\.ts$/.test(path) && !/support-quarantine/.test(text)) continue;
        offenders.push(path);
      }
    }
  };
  for (const root of [here("../../../apps"), here("../../commerce/src")]) walk(root);
  assert.deepEqual(offenders, []);
});

const fakePool = (behaviour: (sql: string, values: unknown[]) => Promise<{ rows: unknown[] }>) => {
  const calls: { sql: string; values: unknown[] }[] = [];
  const pool = { query: async (sql: string, values: unknown[]) => { calls.push({ sql, values }); return behaviour(sql, values); } } as unknown as Pool;
  return { pool, calls };
};
const goodInput = (): DecideQuarantineInput => ({
  actorProfileId: randomUUID(), caseId: randomUUID(), storefrontId: STORE, outcome: "released_for_rescan", reasonCode: "scan_timeout_reconciled",
  expectedRevision: 2, commandKey: "qr-1", stepUpAt: new Date().toISOString(),
});

test("pure: malformed input and configuration are INVALID_REQUEST before any SQL", async () => {
  const { pool, calls } = fakePool(async () => { throw new Error("must not be called"); });
  const bad: unknown[] = [
    { ...goodInput(), actorProfileId: "admin@vynvori.example" }, { ...goodInput(), actorProfileId: randomUUID().toUpperCase() }, { ...goodInput(), outcome: "clean" },
    { ...goodInput(), ownerProfileId: randomUUID() }, { ...goodInput(), assetId: randomUUID() }, { ...goodInput(), stepUpAt: "2026-12-04T10:00:00" },
    { ...goodInput(), expectedRevision: 0 }, { ...goodInput(), reasonCode: "Bad Reason" }, { ...goodInput(), commandKey: "" }, { ...goodInput(), storefrontId: "X" },
    { ...goodInput(), correlationId: "has space" },
  ];
  for (const input of bad) assert.deepEqual(await decideQuarantine(pool, input as DecideQuarantineInput, TEST_STEP_UP), { ok: false, code: "INVALID_REQUEST" }, JSON.stringify(input));
  for (const stepUpMaxAgeSeconds of [0, -1, 1.5, 2_147_483_648, Number.NaN]) assert.deepEqual(await decideQuarantine(pool, goodInput(), { stepUpMaxAgeSeconds }), { ok: false, code: "INVALID_REQUEST" });
  assert.equal(calls.length, 0);
});

test("pure: database answers map to typed results; the raw driver error is dropped; a malformed or self-contradicting row is UNAVAILABLE", async () => {
  const caseId = randomUUID(), decisionId = randomUUID();
  const ok = { ok: true, code: "OK", caseId, state: "resolved_not_upheld", revision: 4, decisionId, outcome: "released_for_rescan", replayed: false };
  const call = async (row: unknown) => decideQuarantine(fakePool(async () => ({ rows: [{ r: row }] })).pool, goodInput(), TEST_STEP_UP);
  assert.deepEqual(await call(ok), { ok: true, caseId, state: "resolved_not_upheld", revision: 4, decisionId, outcome: "released_for_rescan", replayed: false });
  assert.deepEqual(await call({ ...ok, state: "resolved_upheld" }), { ok: false, code: "UNAVAILABLE" }, "outcome and state must agree");
  assert.deepEqual(await call({ ...ok, extra: 1 }), { ok: false, code: "UNAVAILABLE" });
  assert.deepEqual(await call({ ok: false, code: "STALE_REVISION", currentRevision: 7 }), { ok: false, code: "STALE_REVISION", currentRevision: 7 });
  for (const code of QUARANTINE_DECISION_CODES.filter(c => c !== "OK" && c !== "INVALID_REQUEST")) assert.deepEqual(await call({ ok: false, code }), { ok: false, code });
  assert.deepEqual(await call({ ok: false, code: "SOMETHING_NEW" }), { ok: false, code: "UNAVAILABLE" });
  assert.deepEqual(await call(undefined), { ok: false, code: "UNAVAILABLE" });
  const throwing = (error: unknown) => decideQuarantine(fakePool(async () => { throw error; }).pool, goodInput(), TEST_STEP_UP);
  assert.deepEqual(await throwing(Object.assign(new Error("secret detail"), { code: "22023" })), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await throwing(Object.assign(new Error("secret detail"), { code: "XX000" })), { ok: false, code: "UNAVAILABLE" });
  assert.deepEqual(await throwing(Object.assign(new Error("secret detail"), { code: "42501" })), { ok: false, code: "UNAVAILABLE" });
  const { pool, calls } = fakePool(async () => ({ rows: [{ r: ok }] }));
  await decideQuarantine(pool, { ...goodInput(), stepUpAt: null }, { stepUpMaxAgeSeconds: undefined });
  assert.equal(calls[0]!.values[7], null, "no step-up is passed as null");
  assert.equal(calls[0]!.values[8], null, "an unset window is passed as null (the database denies)");
});

// ---- Postgres -----------------------------------------------------------------------------------------------------------------------

/** Applies the reviewed composition plan raw (its runner accepts only vynvori_m3_* databases) and journals each file as the runner does. */
async function applyCompositionPlan(admin: Client, from = 0) {
  const plan = compositionMigrationPlan();
  await admin.query("BEGIN");
  try {
    await admin.query("SELECT pg_advisory_xact_lock(742110, 3)");
    if (from === 0) await admin.query("CREATE SCHEMA vynvori_composition_migrations; CREATE TABLE vynvori_composition_migrations.applied(file text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
    for (const migration of plan.migrations.slice(from)) {
      await admin.query(migration.sql);
      await admin.query("INSERT INTO vynvori_composition_migrations.applied(file, sha256) VALUES ($1, $2)", [migration.file, migration.sha256]);
    }
    await admin.query("COMMIT");
  } catch (error) { await admin.query("ROLLBACK").catch(() => undefined); throw error; }
  return plan.migrations.length - from;
}

interface Roles { readonly caseRoles: ReturnType<typeof newCaseRoles>; readonly compositionOwner: string }
const newRoles = (): Roles => { const caseRoles = newCaseRoles(); return { caseRoles, compositionOwner: caseRoles.definer.replace("m8a_cdef_", "m8a_qown_") }; };
/** Rollout re-own and grants (ADR-0022 "M8a SA9" rollout), exactly as documented and nothing broader. */
async function prepareRoles(admin: Client, roles: Roles) {
  await prepareCaseRuntime(admin, roles.caseRoles);
  const { definer, runtime, writer } = roles.caseRoles, owner = roles.compositionOwner;
  await admin.query(`CREATE ROLE ${q(owner)} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB`);
  await admin.query(`GRANT USAGE ON SCHEMA vynvori_composition TO ${q(owner)}`);
  await admin.query(`GRANT SELECT ON vynvori_composition.compositions, vynvori_composition.assets TO ${q(owner)}`);
  await admin.query(`GRANT SELECT, INSERT ON vynvori_composition.asset_scan_events, vynvori_composition.asset_quarantine_decisions TO ${q(owner)}`);
  await admin.query(`ALTER FUNCTION ${RECORD_SIG} OWNER TO ${q(owner)}`);
  await admin.query(`GRANT USAGE ON SCHEMA vynvori_composition TO ${q(definer)}`);
  await admin.query(`GRANT EXECUTE ON FUNCTION ${RECORD_SIG} TO ${q(definer)}`);
  await admin.query(`GRANT SELECT, INSERT ON vynvori_support.quarantine_decisions TO ${q(definer)}`);
  await admin.query(`GRANT EXECUTE ON FUNCTION ${DECIDE_SIG} TO ${q(runtime)}`);
  // Test-only, to prove a refusal is the privilege model and not a missing schema: USAGE alone for the runtime, and read access for the
  // pg_write_all_data writer (a managed-database admin role may read as well as write; it still may not write a decision or the edge).
  await admin.query(`GRANT USAGE ON SCHEMA vynvori_composition TO ${q(runtime)}`);
  await admin.query(`GRANT SELECT ON vynvori_composition.compositions, vynvori_composition.assets, vynvori_composition.asset_scan_events, vynvori_composition.asset_quarantine_decisions, vynvori_support.quarantine_decisions TO ${q(writer)}`);
}
async function dropRoles(admin: Client, roles: Roles) {
  await dropCaseRoles(admin, roles.caseRoles);
  await admin.query(`REASSIGN OWNED BY ${q(roles.compositionOwner)} TO CURRENT_USER`).catch(() => undefined);
  await admin.query(`DROP OWNED BY ${q(roles.compositionOwner)}`).catch(() => undefined);
  await admin.query(`DROP ROLE IF EXISTS ${q(roles.compositionOwner)}`).catch(() => undefined);
}

type ScanState = "timeout" | "detection" | "clean" | "none";
/** A composition owned by `owner` with one asset tagged `tag` (null = untagged), driven to the given scan state through synthetic rows. */
async function seedAsset(admin: Client, owner: string, tag: string | null, state: ScanState) {
  const compositionId = randomUUID(), assetId = randomUUID(), hash = sha("bytes:" + assetId);
  await admin.query("INSERT INTO vynvori_composition.print_profiles(profile_id,version,status,definition,definition_sha256) VALUES('p','1','synthetic_unapproved','{}',$1) ON CONFLICT DO NOTHING", ["a".repeat(64)]);
  await admin.query("INSERT INTO vynvori_composition.compositions(id,owner_user_id,product_family,print_profile_id,print_profile_version,lifecycle_state,draft_scene,draft_scene_sha256,storefront_id) VALUES($1,$2,'f','p','1','saved_owned','{}',$3,$4)",
    [compositionId, owner, sha("scene:" + compositionId), tag]);
  await admin.query("INSERT INTO vynvori_composition.assets(id,composition_id,kind,object_key,sha256,mime,byte_size,width_px,height_px,storefront_id) VALUES($1,$2,'customer_original',$3,$4,'image/png',10,1,1,$5)",
    [assetId, compositionId, `private/composition/v1/${compositionId}/${hash}`, hash, tag]);
  if (state !== "none") {
    const attemptId = randomUUID();
    await admin.query("INSERT INTO vynvori_composition.asset_scan_attempts(attempt_id, asset_id, composition_id, started_at, lease_expires_at, finished_at, outcome) VALUES ($1,$2,$3, now() - interval '2 minutes', now() - interval '1 minute', now(), 'completed')",
      [attemptId, assetId, compositionId]);
    // A timeout is recorded as ADR-0022 M3-F2a writes it: quarantined, honest "unavailable" versions, reason scan_timeout.
    const fields = state === "timeout"
      ? ["quarantined", "unavailable", "unavailable", "scan-timeout-outcome-unknown-human-reconcile-required", "scan_timeout"]
      : state === "detection" ? ["quarantined", "1.0.0", "2026-12-01", "evidence://synthetic/detected", null] : ["clean", "1.0.0", "2026-12-01", "evidence://synthetic/clean", null];
    await admin.query(`INSERT INTO vynvori_composition.asset_scan_events(asset_id, composition_id, seq, from_status, to_status, asset_sha256, attempt_id, scanner_id, engine_version, definitions_version, evidence_ref, reason_code)
      VALUES ($1,$2,1,'pending',$3,$4,$5,'synthetic-scanner',$6,$7,$8,$9)`, [assetId, compositionId, fields[0], hash, attemptId, fields[1], fields[2], fields[3], fields[4]]);
  }
  return { compositionId, assetId, hash };
}
type EventRow = { seq: number; from_status: string; to_status: string; reason_code: string | null; evidence_ref: string | null };
const latestEvent = async (admin: Client, assetId: string) =>
  (await admin.query("SELECT seq, from_status, to_status, reason_code, evidence_ref FROM vynvori_composition.asset_scan_events WHERE asset_id = $1 ORDER BY seq DESC LIMIT 1", [assetId])).rows[0] as EventRow;
const caseRow = async (admin: Client, caseId: string) => (await admin.query("SELECT state, revision FROM vynvori_support.support_cases WHERE case_id = $1", [caseId])).rows[0] as { state: string; revision: number };
const lastAudit = async (admin: Client, caseId: string) =>
  (await admin.query("SELECT decision, reason_code FROM vynvori_support.staff_audit WHERE resource_id = $1 AND permission = 'asset:release_quarantine' ORDER BY occurred_at DESC LIMIT 1", [caseId])).rows[0] as { decision: string; reason_code: string } | undefined;
const counts = async (admin: Client) => (await admin.query(`SELECT (SELECT count(*) FROM vynvori_support.quarantine_decisions)::int AS s, (SELECT count(*) FROM vynvori_composition.asset_quarantine_decisions)::int AS c,
  (SELECT count(*) FROM vynvori_composition.asset_scan_events WHERE from_status = 'quarantined')::int AS e`)).rows[0] as { s: number; c: number; e: number };

test("SA9 quarantine release across composition 0005 and support 0008 under dedicated non-superuser roles (Postgres)", { skip: supportTarget.skip }, async t => {
  assert.ok(supportTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M8A_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  let admin = await freshSupport("quarantine");
  let roles = newRoles();
  const pools: Pool[] = [];
  let runtime!: Pool;
  let storePool!: Pool;
  const setUp = async () => {
    await applyCompositionPlan(admin);
    await prepareRoles(admin, roles);
    runtime = await poolAsRole("quarantine", roles.caseRoles.runtime, 3); pools.push(runtime);
    const url = assertDisposableTarget(supportTarget.url!, databaseFor("quarantine")); url.pathname = "/" + databaseFor("quarantine");
    storePool = new Pool({ connectionString: url.toString(), max: 1 }); storePool.on("error", () => undefined); pools.push(storePool);
  };
  const tearDown = async () => {
    for (const pool of pools.splice(0)) await pool.end().catch(() => undefined);
    await dropRoles(admin, roles).catch(() => undefined);
  };
  try {
    await setUp();
    const seedPeople = async () => {
      const qa = await insertProfile(admin);
      return { staff: await seedStaff(admin), qaProfile: qa, qaGrant: await issueGrant(admin, { profileId: qa, role: "qa_reviewer", permissions: ["asset:release_quarantine", "case:read"] }) };
    };
    let { staff, qaProfile, qaGrant } = await seedPeople();
    let keySeq = 0;
    const key = () => "qk-" + ++keySeq;

    /** A system-opened quarantine_review case (the scanner attests owner and subject), routed by support to `under_review` unless told not to. */
    async function quarantineCase(owner: string, subjectRef: string, opts: { route?: boolean } = {}) {
      const opened = await openSystemCase(runtime, { ownerProfileId: owner, storefrontId: STORE, kind: "quarantine_review", sourceKind: "scan_timeout", sourceRef: "scan-event:" + randomUUID(), subjectRef, actor: "scanner" });
      assert.ok(opened.ok, JSON.stringify(opened));
      if (opts.route === false) return { caseId: opened.caseId, revision: opened.revision };
      const routed = await transitionCase(runtime, { actorProfileId: staff.support, caseId: opened.caseId, storefrontId: STORE, toState: "under_review", expectedRevision: opened.revision, reasonCode: "review", commandKey: key() });
      assert.ok(routed.ok, JSON.stringify(routed));
      return { caseId: routed.caseId, revision: routed.revision };
    }
    const decide = (caseId: string, revision: number, outcome: "released_for_rescan" | "confirmed_threat", extra: Partial<DecideQuarantineInput> = {}, config: { stepUpMaxAgeSeconds: number | undefined } = TEST_STEP_UP) =>
      decideQuarantine(runtime, { actorProfileId: qaProfile, caseId, storefrontId: STORE, outcome, reasonCode: "human_reconciled", expectedRevision: revision, commandKey: key(), stepUpAt: iso(-60_000), ...extra }, config);

    await t.test("catalogue: both journals applied, guards ENABLE ALWAYS, nothing executable by PUBLIC, and the runtime cannot reach the composition definer or the tables", async () => {
      assert.deepEqual((await admin.query("SELECT file FROM vynvori_composition_migrations.applied ORDER BY file")).rows.map(row => row.file), compositionMigrationPlan().migrations.map(m => m.file));
      assert.deepEqual((await admin.query("SELECT file FROM vynvori_support_migrations.applied ORDER BY file")).rows.map(row => row.file), supportMigrationPlan().migrations.map(m => m.file));
      const triggers = (await admin.query(`SELECT t.tgenabled FROM pg_trigger t
        WHERE NOT t.tgisinternal AND t.tgrelid IN ('vynvori_composition.asset_quarantine_decisions'::regclass, 'vynvori_support.quarantine_decisions'::regclass)`)).rows as { tgenabled: string }[];
      assert.equal(triggers.length, 8);
      assert.ok(triggers.every(trigger => trigger.tgenabled === "A"));
      for (const fn of [RECORD_SIG, DECIDE_SIG, "vynvori_composition.quarantine_decision_write_guard()", "vynvori_composition.quarantine_decision_check()", "vynvori_support.support_quarantine_write_guard()", "vynvori_support.support_quarantine_check()"]) {
        assert.equal((await admin.query("SELECT has_function_privilege('public', $1::regprocedure, 'EXECUTE') AS p", [fn])).rows[0].p, false, fn);
      }
      assert.equal((await admin.query("SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE') AS p", [roles.caseRoles.runtime, RECORD_SIG])).rows[0].p, false);
      await assert.rejects(runtime.query("SELECT vynvori_composition.quarantine_decision_record($1,$2,$3,$4,$5,$6,'vynvori','released_for_rescan','x')",
        [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()]), sqlCode("42501"), "only the support definer may call the composition definer");
      await assert.rejects(runtime.query("INSERT INTO vynvori_support.quarantine_decisions(decision_id) VALUES ($1)", [randomUUID()]), sqlCode("42501"));
      await assert.rejects(runtime.query("SELECT 1 FROM vynvori_composition.asset_quarantine_decisions"), sqlCode("42501"));
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM pg_auth_members WHERE roleid IN ($1::regrole, $2::regrole)", [roles.compositionOwner, roles.caseRoles.definer])).rows[0].n, 0,
        "no role is a member of either definer owner (membership would pass the write guards)");
      assert.deepEqual((await admin.query("SELECT proconfig FROM pg_proc WHERE oid = 'vynvori_composition.check_scan_event()'::regprocedure")).rows[0].proconfig, ["search_path=pg_catalog, pg_temp"]);
      const columns = (await admin.query(`SELECT column_name FROM information_schema.columns WHERE (table_schema, table_name) IN (('vynvori_support','quarantine_decisions'),('vynvori_composition','asset_quarantine_decisions'))`)).rows;
      assert.ok(!columns.some(row => /email|amount|price|cents|currency|credit|balance|refund|cost/i.test(String(row.column_name))));
    });

    await t.test("release: a timed-out scan goes quarantined -> pending citing the decision, the case closes resolved_not_upheld, a replay returns the same decision, and only a new scan makes it clean", async () => {
      const owner = await insertProfile(admin);
      const asset = await seedAsset(admin, owner, STORE, "timeout");
      const c = await quarantineCase(owner, asset.assetId);
      const commandKey = key();
      const released = await decide(c.caseId, c.revision, "released_for_rescan", { commandKey });
      assert.ok(released.ok, JSON.stringify(released));
      assert.equal(released.state, "resolved_not_upheld");
      assert.equal(released.outcome, "released_for_rescan");
      assert.equal(released.replayed, false);
      assert.deepEqual(await caseRow(admin, c.caseId), { state: "resolved_not_upheld", revision: c.revision + 1 });
      const records = (await admin.query("SELECT record_id, quarantine_seq, outcome, case_ref, staff_grant_ref, decided_storefront FROM vynvori_composition.asset_quarantine_decisions WHERE asset_id = $1", [asset.assetId])).rows;
      assert.equal(records.length, 1);
      const record = records[0] as { record_id: string };
      assert.deepEqual({ ...records[0], record_id: "x" }, { record_id: "x", quarantine_seq: 1, outcome: "released_for_rescan", case_ref: c.caseId, staff_grant_ref: qaGrant, decided_storefront: STORE });
      assert.deepEqual(await latestEvent(admin, asset.assetId), { seq: 2, from_status: "quarantined", to_status: "pending", reason_code: "released_for_rescan", evidence_ref: "quarantine-decision:" + record.record_id });
      const support = (await admin.query("SELECT decision_id, outcome, asset_ref, composition_record_id, grant_id FROM vynvori_support.quarantine_decisions WHERE case_id = $1", [c.caseId])).rows;
      assert.deepEqual(support, [{ decision_id: released.decisionId, outcome: "released_for_rescan", asset_ref: asset.assetId, composition_record_id: record.record_id, grant_id: qaGrant }]);
      assert.deepEqual(await lastAudit(admin, c.caseId), { decision: "allow", reason_code: "allowed" });

      assert.deepEqual(await decide(c.caseId, c.revision, "released_for_rescan", { commandKey }), { ...released, replayed: true });
      assert.deepEqual(await decide(c.caseId, c.revision, "confirmed_threat", { commandKey }), { ok: false, code: "IDEMPOTENCY_CONFLICT" });
      assert.deepEqual(await decide(c.caseId, c.revision + 1, "released_for_rescan"), { ok: false, code: "CASE_CLOSED" });
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_composition.asset_scan_events WHERE asset_id = $1", [asset.assetId])).rows[0].n, 2, "a replay writes nothing");

      // Pending is not clean: the download gate still refuses (ADR-0022 C6), and only the normal scan boundary can make the asset clean.
      const store = compositionStore(storePool), access = { kind: "owner" as const, userId: owner }, now = new Date();
      const grant = await store.createDownloadGrant(asset.compositionId, asset.assetId, access, now, { grantId: randomUUID(), tokenHash: sha("token:" + asset.assetId), expiresAt: new Date(now.getTime() + HOUR) });
      assert.deepEqual(grant, { status: "asset_not_clean", scanStatus: "pending" });
      const attemptId = randomUUID();
      const opened = await store.openScanAttempt(asset.compositionId, asset.assetId, access, now, { attemptId, leaseExpiresAt: new Date(now.getTime() + 60_000) });
      assert.equal(opened.status, "opened");
      const scanned = await store.completeScanAttempt(asset.compositionId, asset.assetId, access, now,
        { attemptId, result: { toStatus: "clean", scannerId: "synthetic-scanner", engineVersion: "1.0.0", definitionsVersion: "2026-12-01", evidenceRef: "evidence://synthetic/rescan" } });
      assert.equal(scanned.status, "recorded");
      assert.equal((await latestEvent(admin, asset.assetId)).to_status, "clean", "the scan, never the human, decided clean");
    });

    await t.test("confirmed_threat: the asset stays quarantined for good; a scanner-decided quarantine cannot be released; a later case cannot undo it", async () => {
      const owner = await insertProfile(admin);
      const asset = await seedAsset(admin, owner, STORE, "detection");
      const first = await quarantineCase(owner, asset.assetId);
      const before = await counts(admin);
      assert.deepEqual(await decide(first.caseId, first.revision, "released_for_rescan"), { ok: false, code: "RELEASE_NOT_PERMITTED" });
      assert.deepEqual(await counts(admin), before, "a refused release writes nothing");
      assert.deepEqual(await caseRow(admin, first.caseId), { state: "under_review", revision: first.revision });
      const confirmed = await decide(first.caseId, first.revision, "confirmed_threat");
      assert.ok(confirmed.ok && confirmed.state === "resolved_upheld", JSON.stringify(confirmed));
      assert.equal((await latestEvent(admin, asset.assetId)).to_status, "quarantined");
      const second = await quarantineCase(owner, asset.assetId);
      assert.deepEqual(await decide(second.caseId, second.revision, "released_for_rescan"), { ok: false, code: "CONFIRMED_THREAT" });
      assert.deepEqual(await decide(second.caseId, second.revision, "confirmed_threat"), { ok: false, code: "CONFIRMED_THREAT" });
      const timeout = await seedAsset(admin, owner, STORE, "timeout");
      const third = await quarantineCase(owner, timeout.assetId);
      assert.ok((await decide(third.caseId, third.revision, "confirmed_threat")).ok, "a timed-out scan may also be confirmed");
      const fourth = await quarantineCase(owner, timeout.assetId);
      assert.deepEqual(await decide(fourth.caseId, fourth.revision, "released_for_rescan"), { ok: false, code: "CONFIRMED_THREAT" });
      assert.equal((await latestEvent(admin, timeout.assetId)).to_status, "quarantined");
    });

    await t.test("asset answers: not quarantined, and absent / foreign owner / other storefront / untagged / non-uuid subject are all ASSET_NOT_FOUND, writing nothing", async () => {
      const owner = await insertProfile(admin), stranger = await insertProfile(admin);
      const clean = await seedAsset(admin, owner, STORE, "clean");
      const pending = await seedAsset(admin, owner, STORE, "none");
      const foreign = await seedAsset(admin, stranger, STORE, "timeout");
      const otherBrand = await seedAsset(admin, owner, OTHER_STORE, "timeout");
      const untagged = await seedAsset(admin, owner, null, "timeout");
      const before = await counts(admin);
      const cases: (readonly [string, string])[] = [[clean.assetId, "NOT_QUARANTINED"], [pending.assetId, "NOT_QUARANTINED"], [foreign.assetId, "ASSET_NOT_FOUND"], [otherBrand.assetId, "ASSET_NOT_FOUND"],
        [untagged.assetId, "ASSET_NOT_FOUND"], [randomUUID(), "ASSET_NOT_FOUND"], ["op-not-a-uuid", "ASSET_NOT_FOUND"], [randomUUID().toUpperCase(), "ASSET_NOT_FOUND"]];
      for (const [subject, code] of cases) {
        const c = await quarantineCase(owner, subject);
        for (const outcome of ["released_for_rescan", "confirmed_threat"] as const) assert.deepEqual(await decide(c.caseId, c.revision, outcome), { ok: false, code }, subject + " " + outcome);
        assert.deepEqual(await caseRow(admin, c.caseId), { state: "under_review", revision: c.revision }, "the case is untouched");
      }
      assert.deepEqual(await counts(admin), before);
      for (const asset of [foreign, otherBrand, untagged]) assert.equal((await latestEvent(admin, asset.assetId)).to_status, "quarantined");
    });

    await t.test("staff gate: no step-up, a stale or unconfigured step-up, a missing permission, another storefront and the case owner are all DENIED with an audit row", async () => {
      const owner = await insertProfile(admin);
      const asset = await seedAsset(admin, owner, STORE, "timeout");
      const c = await quarantineCase(owner, asset.assetId);
      const before = await counts(admin);
      const denied = { ok: false, code: "DENIED" };
      assert.deepEqual(await decide(c.caseId, c.revision, "released_for_rescan", { stepUpAt: null }), denied);
      assert.equal((await lastAudit(admin, c.caseId))?.reason_code, "step_up_required");
      assert.deepEqual(await decide(c.caseId, c.revision, "released_for_rescan", { stepUpAt: iso(-HOUR) }), denied);
      assert.equal((await lastAudit(admin, c.caseId))?.reason_code, "step_up_stale");
      assert.deepEqual(await decide(c.caseId, c.revision, "released_for_rescan", {}, { stepUpMaxAgeSeconds: undefined }), denied);
      assert.equal((await lastAudit(admin, c.caseId))?.reason_code, "step_up_unconfigured");
      assert.deepEqual(await decide(c.caseId, c.revision, "released_for_rescan", { actorProfileId: staff.decider }), denied, "case:decide alone does not release");
      assert.equal((await lastAudit(admin, c.caseId))?.reason_code, "permission_not_granted");
      assert.deepEqual(await decide(c.caseId, c.revision, "released_for_rescan", { storefrontId: OTHER_STORE }), denied);
      assert.equal((await lastAudit(admin, c.caseId))?.reason_code, "storefront_out_of_scope");
      // The reviewer's own asset: the owner comes from the case row, never from the caller.
      const own = await seedAsset(admin, qaProfile, STORE, "timeout");
      const ownCase = await quarantineCase(qaProfile, own.assetId);
      assert.deepEqual(await decide(ownCase.caseId, ownCase.revision, "released_for_rescan"), denied);
      assert.equal((await lastAudit(admin, ownCase.caseId))?.reason_code, "self_resource");
      assert.deepEqual(await counts(admin), before, "no denial writes a decision or an event");
      assert.deepEqual(await caseRow(admin, c.caseId), { state: "under_review", revision: c.revision });
    });

    await t.test("case answers: not a quarantine case, still open, stale revision, unknown case", async () => {
      const owner = await insertProfile(admin);
      const asset = await seedAsset(admin, owner, STORE, "timeout");
      const customer = await openCustomerCase(runtime, { ownerProfileId: owner, storefrontId: STORE, subjectRef: asset.assetId, intakeKey: key() });
      assert.ok(customer.ok);
      const routed = await transitionCase(runtime, { actorProfileId: staff.support, caseId: customer.caseId, storefrontId: STORE, toState: "under_review", expectedRevision: customer.revision, reasonCode: "review", commandKey: key() });
      assert.ok(routed.ok);
      assert.deepEqual(await decide(routed.caseId, routed.revision, "released_for_rescan"), { ok: false, code: "NOT_QUARANTINE_CASE" });
      const unrouted = await quarantineCase(owner, asset.assetId, { route: false });
      assert.deepEqual(await decide(unrouted.caseId, unrouted.revision, "released_for_rescan"), { ok: false, code: "ILLEGAL_TRANSITION" }, "a case is routed to review first");
      const c = await quarantineCase(owner, asset.assetId);
      assert.deepEqual(await decide(c.caseId, c.revision - 1, "released_for_rescan"), { ok: false, code: "STALE_REVISION", currentRevision: c.revision });
      assert.deepEqual(await decide(randomUUID(), 1, "released_for_rescan"), { ok: false, code: "NOT_FOUND" });
      assert.equal((await latestEvent(admin, asset.assetId)).to_status, "quarantined");
    });

    await t.test("guards: no role, not even a superuser, pg_write_all_data or replica mode, writes a decision or the release edge directly; decisions are append-only", async () => {
      const owner = await insertProfile(admin);
      const asset = await seedAsset(admin, owner, STORE, "timeout");
      const c = await quarantineCase(owner, asset.assetId);
      assert.ok((await decide(c.caseId, c.revision, "released_for_rescan")).ok);
      const recordId = (await admin.query("SELECT record_id FROM vynvori_composition.asset_quarantine_decisions WHERE asset_id = $1", [asset.assetId])).rows[0].record_id as string;
      const fresh = await seedAsset(admin, owner, STORE, "timeout");
      const forgedDecision = (runner: Pick<Pool, "query">, target = fresh) => runner.query(`INSERT INTO vynvori_composition.asset_quarantine_decisions(record_id, asset_id, composition_id, asset_sha256, quarantine_seq, outcome, decision_ref, case_ref, staff_grant_ref, staff_audit_ref, decided_storefront, reason_code)
        VALUES ($1,$2,$3,$4,1,'released_for_rescan',$5,$6,$7,$8,'vynvori','forged')`, [randomUUID(), target.assetId, target.compositionId, target.hash, randomUUID(), randomUUID(), randomUUID(), randomUUID()]);
      const forgedEdge = (runner: Pick<Pool, "query">, evidence: string) => runner.query(`INSERT INTO vynvori_composition.asset_scan_events(asset_id, composition_id, seq, from_status, to_status, asset_sha256, evidence_ref, reason_code)
        VALUES ($1,$2,2,'quarantined','pending',$3,$4,'released_for_rescan')`, [fresh.assetId, fresh.compositionId, fresh.hash, evidence]);
      await assert.rejects(forgedDecision(admin), sqlMessage(/written only by quarantine_decision_record/), "superuser");
      await assert.rejects(forgedEdge(admin, "quarantine-decision:" + recordId), sqlMessage(/not allowed/), "superuser, citing another asset's decision");
      await assert.rejects(forgedEdge(admin, "quarantine-decision:" + randomUUID()), sqlMessage(/not allowed/));
      const writer = await poolAsRole("quarantine", roles.caseRoles.writer, 1); pools.push(writer);
      await assert.rejects(forgedDecision(writer), sqlMessage(/written only by quarantine_decision_record/), "pg_write_all_data");
      await assert.rejects(forgedEdge(writer, "quarantine-decision:" + recordId), sqlMessage(/not allowed/), "pg_write_all_data");
      await assert.rejects(writer.query(`INSERT INTO vynvori_support.quarantine_decisions(decision_id, case_id, event_id, asset_ref, storefront_id, outcome, reason_code, grant_id, audit_id, composition_record_id)
        SELECT gen_random_uuid(), case_id, event_id, asset_ref, storefront_id, outcome, reason_code, grant_id, audit_id, gen_random_uuid() FROM vynvori_support.quarantine_decisions LIMIT 1`),
        sqlMessage(/written only by support_quarantine_decide/));
      // As the composition definer's owner (a superuser can assume it) the write guard admits the row, and the check trigger still refuses a forged one.
      await admin.query(`SET ROLE ${q(roles.compositionOwner)}`);
      try {
        await assert.rejects(forgedDecision(admin, asset), sqlMessage(/quarantined at the named episode/), "the released asset is no longer quarantined");
        await assert.rejects(forgedEdge(admin, "quarantine-decision:" + recordId), sqlMessage(/not allowed/), "a decision for another asset cannot be cited");
      } finally { await admin.query("RESET ROLE"); }
      // Operator shadowing (security review finding 1, reproduced against the 0002 definition): a scan writer that may also CREATE in some
      // schema defines its own text "=" and puts that schema first. The pinned search_path of the 0005 trigger ignores it.
      const shadow = roles.compositionOwner.replace("m8a_qown_", "m8a_qshd_");
      await admin.query(`CREATE ROLE ${q(shadow)} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB`);
      try {
        await admin.query(`CREATE SCHEMA ${q(shadow)} AUTHORIZATION ${q(shadow)}`);
        await admin.query(`GRANT USAGE ON SCHEMA vynvori_composition TO ${q(shadow)}`);
        await admin.query(`GRANT SELECT ON vynvori_composition.compositions, vynvori_composition.assets TO ${q(shadow)}`);
        await admin.query(`GRANT SELECT, INSERT ON vynvori_composition.asset_scan_events, vynvori_composition.asset_scan_attempts TO ${q(shadow)}`);
        await admin.query(`SET ROLE ${q(shadow)}`);
        try {
          await admin.query(`CREATE FUNCTION ${q(shadow)}.always(text, text) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT true'`);
          await admin.query(`CREATE OPERATOR ${q(shadow)}.= (LEFTARG = text, RIGHTARG = text, FUNCTION = ${q(shadow)}.always)`);
          await admin.query(`SET search_path = ${q(shadow)}, pg_catalog`);
          assert.equal((await admin.query("SELECT 'a'::text = 'b'::text AS shadowed")).rows[0].shadowed, true, "the shadow operator is live in this session");
          const attempt = randomUUID();
          await admin.query("INSERT INTO vynvori_composition.asset_scan_attempts(attempt_id, asset_id, composition_id, started_at, lease_expires_at, finished_at, outcome) VALUES ($1,$2,$3, now() - interval '2 minutes', now() - interval '1 minute', now(), 'completed')",
            [attempt, fresh.assetId, fresh.compositionId]);
          await assert.rejects(admin.query(`INSERT INTO vynvori_composition.asset_scan_events(asset_id, composition_id, seq, from_status, to_status, asset_sha256, attempt_id, scanner_id, engine_version, definitions_version, evidence_ref)
            VALUES ($1,$2,2,'quarantined','clean',$3,$4,'forged','1','1','evidence://forged')`, [fresh.assetId, fresh.compositionId, fresh.hash, attempt]), sqlMessage(/not allowed/), "quarantined -> clean stays impossible");
        } finally { await admin.query("RESET search_path"); await admin.query("RESET ROLE"); }
      } finally {
        await admin.query(`DROP OWNED BY ${q(shadow)}`).catch(() => undefined);
        await admin.query(`DROP ROLE IF EXISTS ${q(shadow)}`).catch(() => undefined);
      }
      await admin.query("SET session_replication_role = replica");
      try {
        await assert.rejects(forgedDecision(admin), sqlMessage(/written only by quarantine_decision_record/), "replica mode");
        for (const table of ["vynvori_composition.asset_quarantine_decisions", "vynvori_support.quarantine_decisions"]) {
          await assert.rejects(admin.query(`UPDATE ${table} SET reason_code = 'tampered'`), sqlMessage(/append-only|immutable/i), table + " update");
          await assert.rejects(admin.query(`DELETE FROM ${table}`), sqlMessage(/append-only|immutable/i), table + " delete");
          await assert.rejects(admin.query(`TRUNCATE ${table}`), sqlMessage(/append-only|immutable/i), table + " truncate");
        }
      } finally { await admin.query("SET session_replication_role = origin"); }
      assert.equal((await latestEvent(admin, fresh.assetId)).to_status, "quarantined");
    });

    await t.test("lock first: the decision waits on the asset lock (composition, then asset) that a scan writer holds, before it reads the scan status", async () => {
      const owner = await insertProfile(admin);
      const asset = await seedAsset(admin, owner, STORE, "timeout");
      const c = await quarantineCase(owner, asset.assetId);
      const holder = await storePool.connect();
      let pending: Promise<unknown> | undefined;
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT vynvori_composition.m3_lock_asset($1, $2)", [asset.compositionId, asset.assetId]);
        pending = decide(c.caseId, c.revision, "released_for_rescan");
        let waiting = 0;
        for (let i = 0; i < 100 && waiting === 0; i++) {
          waiting = (await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename IS NOT NULL AND wait_event_type = 'Lock' AND wait_event = 'advisory' AND query LIKE '%support_quarantine_decide%'")).rows[0].n;
          if (waiting === 0) await new Promise(resolve => setTimeout(resolve, 50));
        }
        assert.equal(waiting, 1, "the decision is parked on the advisory lock the scan writer holds");
        assert.equal((await latestEvent(admin, asset.assetId)).to_status, "quarantined", "nothing was written while it waits");
      } finally { await holder.query("ROLLBACK").catch(() => undefined); holder.release(); }
      const result = await pending as { ok: boolean };
      assert.ok(result.ok, JSON.stringify(result));
      assert.equal((await latestEvent(admin, asset.assetId)).to_status, "pending");
    });

    await t.test("race: concurrent decisions on one case (SA3 keeps one open case per subject) produce exactly one release; the same key twice replays", async () => {
      const owner = await insertProfile(admin);
      const asset = await seedAsset(admin, owner, STORE, "timeout");
      const a = await quarantineCase(owner, asset.assetId);
      const again = await openSystemCase(runtime, { ownerProfileId: owner, storefrontId: STORE, kind: "quarantine_review", sourceKind: "scan_timeout", sourceRef: "scan-event:" + randomUUID(), subjectRef: asset.assetId, actor: "scanner" });
      assert.ok(again.ok && again.caseId === a.caseId && again.deduplicated, "a second report for the same asset joins the open case");
      const results = await Promise.all([decide(a.caseId, a.revision, "released_for_rescan"), decide(a.caseId, a.revision, "confirmed_threat")]);
      assert.equal(results.filter(result => result.ok).length, 1, JSON.stringify(results));
      const loser = results.find(result => !result.ok) as { code: string };
      assert.equal(loser.code, "CASE_CLOSED", "the case row lock serializes the two; the second sees the case closed");
      const keyed = await quarantineCase(owner, (await seedAsset(admin, owner, STORE, "timeout")).assetId);
      const same = key();
      const pair = await Promise.all([decide(keyed.caseId, keyed.revision, "released_for_rescan", { commandKey: same }), decide(keyed.caseId, keyed.revision, "released_for_rescan", { commandKey: same })]);
      assert.ok(pair.every(result => result.ok), JSON.stringify(pair));
      assert.deepEqual(pair.map(result => result.ok && result.replayed).sort(), [false, true]);
      assert.equal(new Set(pair.map(result => result.ok ? result.decisionId : "")).size, 1, "one decision, returned twice");
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_composition.asset_scan_events WHERE asset_id = $1 AND from_status = 'quarantined'", [asset.assetId])).rows[0].n, 1);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_composition.asset_quarantine_decisions WHERE asset_id = $1", [asset.assetId])).rows[0].n, 1);
    });

    await t.test("rollback: both scripts refuse while decisions exist, at REPEATABLE READ too, and delete nothing", async () => {
      const before = await counts(admin);
      assert.ok(before.s > 0 && before.c > 0);
      await assert.rejects(admin.query(SUPPORT_0008_DOWN()), sqlMessage(/later support migration is applied/), "0009 (SA8 follow-up) and 0010 (SA10a) sit above 0008");
      await admin.query(SUPPORT_0010_DOWN());
      await admin.query(SUPPORT_0009_DOWN());
      await assert.rejects(admin.query(SUPPORT_0008_DOWN()), sqlMessage(/rows exist in quarantine_decisions/));
      await admin.query(COMPOSITION_0006_DOWN()); // M5 S2: composition 0006 sits above 0005
      await assert.rejects(admin.query(COMPOSITION_0005_DOWN()), sqlMessage(/quarantine decisions exist/));
      for (const script of [SUPPORT_0008_DOWN(), COMPOSITION_0005_DOWN()]) {
        await admin.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        await assert.rejects(admin.query(script), sqlMessage(/READ COMMITTED/));
        await admin.query("ROLLBACK");
      }
      assert.deepEqual(await counts(admin), before);
    });

    await t.test("rollback: on an empty database support 0008 then composition 0005 go down and come back up; without composition 0005 the command is UNAVAILABLE", async () => {
      await tearDown();
      await admin.end(); admin = await freshSupport("quarantine"); roles = newRoles();
      await setUp();
      await assert.rejects(admin.query(read("../support-migrations/rollback/0003_cases.down.sql")), sqlMessage(/later support migration/), "0008 sits above 0003");
      await admin.query(SUPPORT_0010_DOWN());
      await admin.query(SUPPORT_0009_DOWN());
      await admin.query(SUPPORT_0008_DOWN());
      assert.equal((await admin.query("SELECT to_regclass('vynvori_support.quarantine_decisions') AS t")).rows[0].t, null);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support' AND proname LIKE 'support_quarantine_%'")).rows[0].n, 0);
      assert.deepEqual((await admin.query("SELECT file FROM vynvori_support_migrations.applied ORDER BY file")).rows.map(row => row.file), ["0001_support_schema.sql", "0002_staff_grants.sql", "0003_cases.sql", "0004_policy_versions.sql", "0005_notifications.sql", "0006_reconciliation.sql", "0007_remedies.sql"]);
      await assert.rejects(admin.query(SUPPORT_0008_DOWN()), sqlMessage(/is not applied/));
      ({ staff, qaProfile, qaGrant } = await seedPeople());
      await admin.query(COMPOSITION_0006_DOWN());
      await admin.query(COMPOSITION_0005_DOWN());
      assert.equal((await admin.query("SELECT to_regclass('vynvori_composition.asset_quarantine_decisions') AS t")).rows[0].t, null);
      assert.equal((await admin.query("SELECT to_regprocedure($1) AS p", [RECORD_SIG])).rows[0].p, null);
      await assert.rejects(admin.query(COMPOSITION_0005_DOWN()), sqlMessage(/is not applied/));
      const restored = (await admin.query("SELECT md5(prosrc) AS h FROM pg_proc WHERE oid = 'vynvori_composition.check_scan_event()'::regprocedure")).rows[0].h as string;
      const original = /FUNCTION vynvori_composition\.check_scan_event\(\) RETURNS trigger LANGUAGE plpgsql AS \$fn\$([\s\S]*?)\$fn\$/.exec(read("../composition-migrations/0002_asset_access_and_limits.sql"))![1]!;
      assert.equal(restored, createHash("md5").update(original).digest("hex"), "the live trigger body is the 0002 body again");
      assert.equal((await admin.query("SELECT proconfig FROM pg_proc WHERE oid = 'vynvori_composition.check_scan_event()'::regprocedure")).rows[0].proconfig, null, "and its 0002 configuration (no pinned path)");
      // Support 0008 back while composition 0005 is absent: the command answers UNAVAILABLE and writes nothing.
      assert.equal((await applySupportMigrations(admin, { database: databaseFor("quarantine"), role: "synthetic", planSha256: supportMigrationPlan().digest })).applied, 3);
      await admin.query(`ALTER FUNCTION ${DECIDE_SIG} OWNER TO ${q(roles.caseRoles.definer)}`);
      await admin.query(`GRANT EXECUTE ON FUNCTION ${DECIDE_SIG} TO ${q(roles.caseRoles.runtime)}`);
      const owner = await insertProfile(admin);
      const c = await quarantineCase(owner, randomUUID());
      assert.deepEqual(await decide(c.caseId, c.revision, "released_for_rescan"), { ok: false, code: "UNAVAILABLE" });
      assert.deepEqual(await caseRow(admin, c.caseId), { state: "under_review", revision: c.revision });
      assert.equal(await applyCompositionPlan(admin, 4), 2, "composition 0005 and 0006 re-apply");
      assert.deepEqual((await admin.query("SELECT file FROM vynvori_composition_migrations.applied ORDER BY file")).rows.map(row => row.file).slice(-2), ["0005_quarantine_release.sql", "0006_print_profile_approval_refs.sql"]);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_composition.asset_quarantine_decisions")).rows[0].n, 0, "a re-applied table starts empty");
    });
  } finally {
    await tearDown();
    await admin.end().catch(() => undefined);
    await dropSupport("quarantine").catch(() => undefined);
  }
});
