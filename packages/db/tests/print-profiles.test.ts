import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { PREFLIGHT_CHECK_CODES, PrintProfileV2Schema } from "@vynvori/contracts/print-profile-v2";
import { applyProductionMigrations, productionMigrationPlan } from "../src/production-migrations";
import { isPrintReleaseEligible, printProfileV2Sha256, PrintProfileError, recordPrintProfileApproval, storePrintProfileV2 } from "../src/print-profiles";
import { dropProduction, freshProduction, productionDatabaseFor, productionTarget } from "./production-fixture";

// M5 S2 (ADR-0031 S2 addendum): supplier print profile v2 storage, approval record and live eligibility. Every number, id and hash below
// is SYNTHETIC test data and none is a supplier value. The first group always runs; the PostgreSQL group skips locally (NOT_RUN) and
// counts only when CI `db-integration` runs it.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const strip = (sql: string) => sql.replace(/--.*$/gm, "");
const COMPOSITION_UP = () => read("../composition-migrations/0006_print_profile_approval_refs.sql");
const COMPOSITION_DOWN = () => read("../composition-migrations/rollback/0006_print_profile_approval_refs.down.sql");
const PRODUCTION_UP = () => read("../production-migrations/0002_print_profile_approvals.sql");
const PRODUCTION_DOWN = () => read("../production-migrations/rollback/0002_print_profile_approvals.down.sql");
// 0003 (M5 S5), 0004 (M5 S6), 0005 (M5 S11) 0006 (M5 S13) and 0008 (M5 S8) sit above 0002 and refuse its rollback until they are down, so they go down first (newest first).
const PRODUCTION_DOWN_ABOVE = () => [read("../production-migrations/rollback/0008_staff_assertion_nonces.down.sql"), read("../production-migrations/rollback/0006_shipping_rate_tables_batches.down.sql"), read("../production-migrations/rollback/0005_partner_access.down.sql"), read("../production-migrations/rollback/0004_production_job_guards.down.sql"), read("../production-migrations/rollback/0003_render_artifact_manifests.down.sql")];
const RECORD_FN = "vynvori_production.record_print_profile_approval";
const RECORD_SIG = RECORD_FN + "(text,text,text,text,text,text,text,uuid,text)";

const HASH_D = "d".repeat(64);
const SYNTHETIC_CHECKS = Object.fromEntries(PREFLIGHT_CHECK_CODES.map(code => [code, code === "LOW_EFFECTIVE_PPI" ? "hard" : "advisory"]));
const syntheticProfile = (over: Record<string, unknown> = {}) => ({
  schemaVersion: "print-profile.v2", profileId: "synthetic-profile", version: "1", status: "draft_unapproved", supplierRef: "synthetic-supplier",
  label: "Synthetic profile", productFamily: "synthetic-tee",
  zones: [{ zoneId: "zone-a", widthMm: 100, heightMm: 120, safeMarginMm: 5, bleedMm: 2, platenWidthMm: null, platenHeightMm: null }],
  minEffectivePpi: 111, minEffectivePpiBasis: "synthetic basis", acceptedFormats: ["png"], colour: { kind: "srgb" },
  transparentBackground: "required", whiteUnderbase: "supplier_generates", checks: { ...SYNTHETIC_CHECKS }, smallStrokeMinMm: 1,
  approvalRef: null, approvalSha256: null, ...over,
});
const approvedProfile = (version: string, over: Record<string, unknown> = {}) =>
  syntheticProfile({ version, status: "supplier_approved", approvalRef: "synthetic-approval-" + version, approvalSha256: HASH_D, ...over });

test("pure: composition 0006 only widens two column CHECKs and adds two nullable columns; it seeds, grants and defaults nothing", () => {
  const sql = strip(COMPOSITION_UP());
  assert.doesNotMatch(sql, /\b(GRANT|REVOKE|INSERT|UPDATE|DELETE|TRUNCATE|CREATE\s+(ROLE|USER|FUNCTION|TABLE|SCHEMA|TRIGGER)|OWNER)\b/i, "no seed, grant or new object");
  assert.doesNotMatch(sql, /\bDEFAULT\b/i, "no default");
  assert.deepEqual([...sql.matchAll(/DROP CONSTRAINT (\w+)/g)].map(m => m[1]), ["print_profiles_status_check", "print_profiles_supplier_approved_check"], "only the two 0001 column checks go");
  assert.deepEqual([...sql.matchAll(/ADD COLUMN (\w+) text NULL/g)].map(m => m[1]), ["approval_ref", "approval_sha256"]);
  assert.doesNotMatch(sql, /print_release_eligible/, "that column and its CHECK (= false) are untouched: eligibility is live, in production 0002");
  assert.doesNotMatch(sql, /print_profiles_immutable|reject_mutation/, "the M3 immutability trigger is not touched");
});

test("pure: composition 0006 rollback is one guarded block, refuses on any approved row, and restores the 0001 CHECKs word for word", () => {
  const down = strip(COMPOSITION_DOWN());
  assert.equal([...down.matchAll(/^DO \$rollback\$/gm)].length, 1, "one DO block: a failed guard is never followed by a surviving statement");
  assert.match(down, /pg_advisory_xact_lock\(742110, 3\)/);
  assert.match(down, /transaction_isolation/);
  assert.match(down, /refusing rollback: a later migration is still applied/);
  assert.match(down, /refusing rollback: a supplier-approved profile version exists/);
  assert.doesNotMatch(down, /\b(CASCADE|GRANT|TRUNCATE)\b/i);
  const original = strip(read("../composition-migrations/0001_composition_scene.sql"));
  assert.match(original, /status text NOT NULL CHECK \(status IN \('synthetic_unapproved', 'draft_unapproved'\)\)/);
  assert.match(down, /ADD CONSTRAINT print_profiles_status_check CHECK \(status IN \('synthetic_unapproved', 'draft_unapproved'\)\)/);
  assert.match(original, /supplier_approved boolean NOT NULL DEFAULT false CHECK \(supplier_approved = false\)/);
  assert.match(down, /ADD CONSTRAINT print_profiles_supplier_approved_check CHECK \(supplier_approved = false\)/);
});

test("pure: production 0002 is additive, pins every search_path, has exactly one definer revoked from PUBLIC, and its guards fire under replica mode", () => {
  const sql = strip(PRODUCTION_UP());
  assert.doesNotMatch(sql, /\b(GRANT|DROP|TRUNCATE\s+(TABLE\s+)?vynvori|DELETE\s+FROM|CREATE\s+(ROLE|USER|EXTENSION)|OWNER\s+TO|vynvori_ledger|vynvori_commerce|vynvori_support)\b/i);
  assert.doesNotMatch(sql, /\bALTER\s+TABLE\s+vynvori_(production\.production_|composition|identity)/i, "no earlier table is altered");
  assert.equal([...sql.matchAll(/INSERT INTO/g)].length, 1, "the only INSERT is inside the one definer command: nothing seeds an approval");
  assert.equal([...sql.matchAll(/SECURITY DEFINER/g)].length, 1);
  for (const body of sql.split(/CREATE FUNCTION/).slice(1)) assert.match(body, /SET search_path = pg_catalog, pg_temp/);
  assert.equal([...sql.matchAll(/CREATE FUNCTION vynvori_production\.\w+\(/g)].length, 4);
  assert.equal([...sql.matchAll(/ENABLE ALWAYS TRIGGER/g)].length, 3, "insert guard, immutability and no-truncate");
  for (const fn of ["record_print_profile_approval", "print_profile_release_eligible"]) assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION vynvori_production\\.${fn}\\([^)]*\\) FROM PUBLIC`), fn);
  assert.match(sql, /function_owner\('vynvori_production\.record_print_profile_approval\(text,text,text,text,text,text,text,uuid,text\)'\)/, "the guard compares the owner of the real definer by its exact signature");
});

test("pure: the SQL completeness floor lists exactly the contract's keys and check classes (no drift between schema and database)", () => {
  const sql = strip(PRODUCTION_UP());
  const keys = /def \?& ARRAY\[([^\]]*)\]/.exec(sql)![1]!.split(",").map(s => s.trim().replace(/'/g, ""));
  const shape = Object.keys((PrintProfileV2Schema as unknown as { shape: Record<string, unknown> }).shape).sort();
  assert.deepEqual([...keys, "schemaVersion"].sort(), shape, "every required top-level key of PrintProfileV2 is checked, and nothing else");
  const codes = /k\.code IN \(([^)]*)\)/.exec(sql)![1]!.split(",").map(s => s.trim().replace(/'/g, ""));
  assert.deepEqual([...codes].sort(), [...PREFLIGHT_CHECK_CODES]);
  assert.match(sql, /jsonb_object_keys\(def -> 'checks'\)\) = 12/);
  assert.equal(PREFLIGHT_CHECK_CODES.length, 12);
  assert.match(sql, /SELECT COALESCE\(/, "the completeness answer is never NULL (a NULL would let an incomplete definition through an IF)");
});

test("pure: production 0002 rollback refuses while any approval or later migration exists and drops only what 0002 created", () => {
  const down = strip(PRODUCTION_DOWN());
  assert.equal([...down.matchAll(/^DO \$rollback\$/gm)].length, 1);
  assert.match(down, /pg_advisory_xact_lock\(742110, 6\)/);
  assert.match(down, /refusing rollback: a later production migration/);
  assert.match(down, /refusing rollback: print profile approvals exist/);
  assert.doesNotMatch(down, /\b(CASCADE|GRANT|TRUNCATE)\b/i);
  assert.deepEqual([...down.matchAll(/DROP (?:FUNCTION|TABLE) ([\w.]+)/g)].map(m => m[1]), [
    "vynvori_production.print_profile_release_eligible", "vynvori_production.record_print_profile_approval", "vynvori_production.print_profile_approvals",
    "vynvori_production.print_profile_approval_check", "vynvori_production.print_profile_definition_complete",
  ]);
  assert.doesNotMatch(down, /DROP SCHEMA/, "0001's rollback owns the schemas");
});

test("the store module validates before it touches the database and never accepts what the contract rejects", async () => {
  const calls: string[] = [];
  const db = { query: async (text: string) => { calls.push(text); return { rows: [], rowCount: 0 }; } };
  const lacking = syntheticProfile(); delete (lacking.checks as Record<string, unknown>).OVERSIZE;
  for (const bad of [{}, null, "x", lacking, syntheticProfile({ status: "supplier_approved" }), syntheticProfile({ approvalRef: "x" }), syntheticProfile({ extra: 1 }), { ...syntheticProfile(), schemaVersion: "print-profile.v1" }]) {
    await assert.rejects(storePrintProfileV2(db, bad), (e: unknown) => e instanceof PrintProfileError && e.code === "PROFILE_INVALID");
  }
  const approval = { schemaVersion: "print-profile-approval.v1", profileId: "synthetic-profile", version: "1", definitionSha256: HASH_D, kind: "approve", supplierRef: "synthetic-supplier", approvalRef: "r", approvalSha256: HASH_D, actorUserId: "not-a-uuid", reason: null, recordedAt: "2026-01-01T00:00:00.000Z" };
  await assert.rejects(recordPrintProfileApproval(db, approval), (e: unknown) => e instanceof PrintProfileError && e.code === "APPROVAL_INVALID", "actor must be a profile id");
  await assert.rejects(recordPrintProfileApproval(db, { ...approval, actorUserId: randomUUID(), kind: "revoke" }), (e: unknown) => e instanceof PrintProfileError, "a revoke needs a reason");
  assert.equal(await isPrintReleaseEligible(db, "bad id!", "1"), false);
  assert.equal(await isPrintReleaseEligible(db, "synthetic-profile", ""), false);
  assert.equal(await isPrintReleaseEligible(db, undefined as unknown as string, "1"), false);
  assert.deepEqual(calls, [], "nothing reached the database");
});

test("the profile hash is canonical: the same profile hashes the same whatever order its keys were built in, and any change moves it", () => {
  const a = PrintProfileV2Schema.parse(syntheticProfile());
  const shuffled = PrintProfileV2Schema.parse(Object.fromEntries(Object.entries(syntheticProfile()).reverse()));
  assert.equal(printProfileV2Sha256(a), printProfileV2Sha256(shuffled));
  assert.match(printProfileV2Sha256(a), /^[a-f0-9]{64}$/);
  assert.notEqual(printProfileV2Sha256(a), printProfileV2Sha256(PrintProfileV2Schema.parse(syntheticProfile({ minEffectivePpi: 112 }))));
  // Parity with the S3 preflight engine (packages/commerce/tests/print-preflight.test.ts asserts the same golden): the report binds to this exact hash.
  assert.equal(printProfileV2Sha256(a), "c915b08850cf063df8bfdff97a2aae637e4ab4ac8a4b8cca2c728eabf65ef4f4");
});

type PgError = { code?: string; message?: string };
const rejectsWith = (promise: Promise<unknown>, code: string, message?: RegExp) =>
  assert.rejects(promise, (e: PgError) => e.code === code && (message ? message.test(e.message ?? "") : true), `expected ${code}${message ? " " + message : ""}`);

test("print profile v2 and approvals in disposable PostgreSQL", { skip: productionTarget.skip }, async t => {
  assert.ok(productionTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M5_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const client = await freshProduction("profiles");
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  const db = { query: (text: string, values?: unknown[]) => client.query(text, values) };
  const outsider = "vynvori_m5_outsider_" + randomUUID().replace(/-/g, "").slice(0, 12);
  const newActor = async (subject: string) => (await q("INSERT INTO vynvori_identity.profiles(id,issuer,subject) VALUES(gen_random_uuid(),'https://synthetic.invalid',$1) RETURNING id::text AS id", [subject])).rows[0].id as string;
  const actor = await newActor("s-actor"), otherActor = await newActor("s-other");
  const approvalRecord = (profile: ReturnType<typeof syntheticProfile>, sha: string, over: Record<string, unknown> = {}) => ({
    schemaVersion: "print-profile-approval.v1", profileId: profile.profileId, version: profile.version, definitionSha256: sha, kind: "approve",
    supplierRef: profile.supplierRef, approvalRef: profile.approvalRef ?? "synthetic-approval-" + profile.version, approvalSha256: profile.approvalSha256 ?? HASH_D,
    actorUserId: actor, reason: null, recordedAt: "2026-01-01T00:00:00.000Z", ...over,
  });
  const rawInsert = (over: Partial<Record<string, unknown>>) => {
    const row = { profile_id: "raw", version: "1", status: "draft_unapproved", supplier_approved: false, print_release_eligible: false, definition: "{}", definition_sha256: "a".repeat(64), approval_ref: null, approval_sha256: null, ...over };
    return q("INSERT INTO vynvori_composition.print_profiles(profile_id,version,status,supplier_approved,print_release_eligible,definition,definition_sha256,approval_ref,approval_sha256) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9)",
      [row.profile_id, row.version, row.status, row.supplier_approved, row.print_release_eligible, row.definition, row.definition_sha256, row.approval_ref, row.approval_sha256]);
  };
  const checkListing = async () => (await q("SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'vynvori_composition.print_profiles'::regclass AND contype = 'c' ORDER BY conname")).rows;
  try {
    await t.test("nothing is seeded: a fresh database holds no approved profile and no approval row", async () => {
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_composition.print_profiles WHERE supplier_approved OR status = 'supplier_approved' OR approval_ref IS NOT NULL")).rows[0].n, 0);
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production.print_profile_approvals")).rows[0].n, 0);
    });

    await t.test("a draft v2 profile stores once, replays idempotently, and a different body for the same version is refused", async () => {
      const first = await storePrintProfileV2(db, syntheticProfile());
      assert.equal(first.created, true); assert.equal(first.status, "draft_unapproved");
      const row = (await q("SELECT status, supplier_approved, print_release_eligible, approval_ref, approval_sha256, definition_sha256 FROM vynvori_composition.print_profiles WHERE profile_id='synthetic-profile' AND version='1'")).rows[0];
      assert.deepEqual(row, { status: "draft_unapproved", supplier_approved: false, print_release_eligible: false, approval_ref: null, approval_sha256: null, definition_sha256: first.definitionSha256 });
      assert.deepEqual(await storePrintProfileV2(db, syntheticProfile()), { ...first, created: false });
      await assert.rejects(storePrintProfileV2(db, syntheticProfile({ minEffectivePpi: 222 })), (e: unknown) => e instanceof PrintProfileError && e.code === "PROFILE_CONFLICT");
      assert.equal(await isPrintReleaseEligible(db, "synthetic-profile", "1"), false, "a draft is never eligible");
    });

    await t.test("a stored version cannot be edited or deleted, whoever asks", async () => {
      await rejectsWith(q("UPDATE vynvori_composition.print_profiles SET definition_sha256 = definition_sha256"), "23001", /immutable/);
      await rejectsWith(q("DELETE FROM vynvori_composition.print_profiles WHERE profile_id = 'synthetic-profile'"), "23001", /immutable/);
    });

    await t.test("the database refuses an approved row without its approval references, and every inconsistent combination", async () => {
      const def = (status: string, ref: string | null, sha: string | null, over: Record<string, unknown> = {}) => JSON.stringify({ ...syntheticProfile({ profileId: "raw", version: "r", status, approvalRef: ref, approvalSha256: sha }), ...over });
      await rejectsWith(rawInsert({ version: "r", status: "supplier_approved", supplier_approved: true, definition: def("supplier_approved", null, null) }), "23514", /print_profiles_approval_evidence/);
      await rejectsWith(rawInsert({ version: "r", status: "supplier_approved", supplier_approved: true, approval_ref: "ref", approval_sha256: "not-hex", definition: def("supplier_approved", "ref", "not-hex") }), "23514", /print_profiles_approval_evidence/);
      await rejectsWith(rawInsert({ version: "r", status: "draft_unapproved", supplier_approved: true, approval_ref: "ref", approval_sha256: HASH_D, definition: def("draft_unapproved", "ref", HASH_D) }), "23514", /print_profiles_approval_agrees/);
      await rejectsWith(rawInsert({ version: "r", status: "supplier_approved", supplier_approved: false, definition: def("supplier_approved", "ref", HASH_D) }), "23514", /print_profiles_approval_agrees/);
      await rejectsWith(rawInsert({ version: "r", status: "draft_unapproved", supplier_approved: false, approval_ref: "ref", approval_sha256: HASH_D, definition: def("draft_unapproved", null, null) }), "23514", /print_profiles_approval_evidence/);
      await rejectsWith(rawInsert({ version: "r", status: "supplier_approved", supplier_approved: true, approval_ref: "ref", approval_sha256: HASH_D, definition: "{}" }), "23514", /print_profiles_approved_is_v2/);
      await rejectsWith(rawInsert({ version: "r", status: "supplier_approved", supplier_approved: true, approval_ref: "ref", approval_sha256: HASH_D, definition: JSON.stringify({ profileId: "raw" }) }), "23514", /print_profiles_approved_is_v2/);
      await rejectsWith(rawInsert({ version: "r", status: "supplier_approved", supplier_approved: true, approval_ref: "other-ref", approval_sha256: HASH_D, definition: def("supplier_approved", "ref", HASH_D) }), "23514", /print_profiles_v2_definition_agrees/);
      await rejectsWith(rawInsert({ version: "r", status: "draft_unapproved", definition: def("draft_unapproved", null, null, { profileId: "someone-else" }) }), "23514", /print_profiles_v2_definition_agrees/);
      const noId = JSON.parse(def("draft_unapproved", null, null)); delete noId.profileId;
      await rejectsWith(rawInsert({ version: "r", status: "draft_unapproved", definition: JSON.stringify(noId) }), "23514", /print_profiles_v2_definition_agrees/);
      await rejectsWith(rawInsert({ version: "r", status: "supplier_approved", supplier_approved: true, print_release_eligible: true, approval_ref: "ref", approval_sha256: HASH_D, definition: def("supplier_approved", "ref", HASH_D) }), "23514", /print_release_eligible/);
      await rejectsWith(rawInsert({ version: "r", status: "retired", definition: "{}" }), "23514", /print_profiles_status_v2/);
      await rawInsert({ profile_id: "raw", version: "legacy", definition: "{}" }); // a V1-style row ('{}' definition, draft status) is still accepted
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_composition.print_profiles WHERE profile_id = 'raw'")).rows[0].n, 1, "only the legacy-shaped row was written");
    });

    await t.test("a supplier-approved version stored through the module is NOT eligible until the founder's approval row exists", async () => {
      const profile = approvedProfile("2");
      const stored = await storePrintProfileV2(db, profile);
      assert.equal(stored.status, "supplier_approved");
      const row = (await q("SELECT supplier_approved, print_release_eligible, approval_ref, approval_sha256 FROM vynvori_composition.print_profiles WHERE profile_id='synthetic-profile' AND version='2'")).rows[0];
      assert.deepEqual(row, { supplier_approved: true, print_release_eligible: false, approval_ref: "synthetic-approval-2", approval_sha256: HASH_D }, "the stored column stays false for ever");
      assert.equal(await isPrintReleaseEligible(db, "synthetic-profile", "2"), false);
      const recorded = await recordPrintProfileApproval(db, approvalRecord(profile, stored.definitionSha256));
      assert.equal(recorded.created, true);
      assert.equal(await isPrintReleaseEligible(db, "synthetic-profile", "2"), true);
      assert.deepEqual(await recordPrintProfileApproval(db, approvalRecord(profile, stored.definitionSha256)), { approvalId: recorded.approvalId, created: false }, "replay returns the same row");
      await rejectsWith(recordPrintProfileApproval(db, approvalRecord(profile, stored.definitionSha256, { actorUserId: otherActor })), "23505", /already has a different approve record/);
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production.print_profile_approvals WHERE version = '2'")).rows[0].n, 1);
      assert.equal(await isPrintReleaseEligible(db, "synthetic-profile", "1"), false, "another version is unaffected");
    });

    await t.test("the database refuses an approval that does not match the stored version: hash, status, references, supplier, completeness, unknown version", async () => {
      const draft = syntheticProfile(); const draftSha = printProfileV2Sha256(PrintProfileV2Schema.parse(draft));
      await rejectsWith(recordPrintProfileApproval(db, approvalRecord(draft, draftSha)), "23514", /not supplier_approved/);
      const profile = approvedProfile("3"); const stored = await storePrintProfileV2(db, profile);
      await rejectsWith(recordPrintProfileApproval(db, approvalRecord(profile, "e".repeat(64))), "23514", /not the stored definition/);
      await rejectsWith(recordPrintProfileApproval(db, approvalRecord(profile, stored.definitionSha256, { approvalRef: "someone-elses-ref" })), "23514", /not supplier_approved with these references/);
      await rejectsWith(recordPrintProfileApproval(db, approvalRecord(profile, stored.definitionSha256, { approvalSha256: "f".repeat(64) })), "23514", /not supplier_approved with these references/);
      await rejectsWith(recordPrintProfileApproval(db, approvalRecord(profile, stored.definitionSha256, { supplierRef: "another-supplier" })), "23514", /not supplier_approved with these references/);
      await rejectsWith(recordPrintProfileApproval(db, approvalRecord(profile, stored.definitionSha256, { version: "99" })), "23503", /unknown profile version/);
      // A row written AROUND the module (valid for the table's CHECKs) with a definition that lacks required keys can never be approved.
      const incomplete = JSON.stringify({ schemaVersion: "print-profile.v2", profileId: "raw", version: "inc", status: "supplier_approved", supplierRef: "synthetic-supplier", approvalRef: "ref", approvalSha256: HASH_D });
      await rawInsert({ profile_id: "raw", version: "inc", status: "supplier_approved", supplier_approved: true, approval_ref: "ref", approval_sha256: HASH_D, definition: incomplete, definition_sha256: "b".repeat(64) });
      await rejectsWith(recordPrintProfileApproval(db, approvalRecord(profile, "b".repeat(64), { profileId: "raw", version: "inc", approvalRef: "ref" })), "23514", /incomplete/);
      assert.equal(await isPrintReleaseEligible(db, "raw", "inc"), false, "an incomplete approved row is never eligible");
      assert.equal(await isPrintReleaseEligible(db, "synthetic-profile", "3"), false, "nothing was recorded for version 3");
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production.print_profile_approvals WHERE version IN ('3','99','inc')")).rows[0].n, 0);
    });

    await t.test("a revoke needs the approval and a reason; after it the version is never eligible again, and the revoke replays idempotently", async () => {
      const profile = approvedProfile("4"); const stored = await storePrintProfileV2(db, profile);
      const revoke = approvalRecord(profile, stored.definitionSha256, { kind: "revoke", reason: "synthetic supplier withdrew sign-off" });
      await rejectsWith(recordPrintProfileApproval(db, revoke), "23514", /needs the approval it revokes/);
      await recordPrintProfileApproval(db, approvalRecord(profile, stored.definitionSha256));
      assert.equal(await isPrintReleaseEligible(db, "synthetic-profile", "4"), true);
      await rejectsWith(q(`SELECT * FROM ${RECORD_FN}($1,$2,'revoke',$3,$4,$5,$6,$7,NULL)`, [profile.profileId, "4", stored.definitionSha256, profile.supplierRef, "synthetic-approval-4", HASH_D, actor]), "23514", /print_profile_approvals_reason/);
      const revoked = await recordPrintProfileApproval(db, revoke);
      assert.equal(revoked.created, true);
      assert.equal(await isPrintReleaseEligible(db, "synthetic-profile", "4"), false, "revoke blocks eligibility");
      assert.deepEqual(await recordPrintProfileApproval(db, revoke), { approvalId: revoked.approvalId, created: false });
      assert.equal((await recordPrintProfileApproval(db, approvalRecord(profile, stored.definitionSha256))).created, false, "a re-approve replays the first row and does not reopen the version");
      assert.equal(await isPrintReleaseEligible(db, "synthetic-profile", "4"), false, "a revoked version stays revoked; a new version needs a new sign-off");
      assert.deepEqual((await q("SELECT seq, kind FROM vynvori_production.print_profile_approvals WHERE version = '4' ORDER BY seq")).rows, [{ seq: 1, kind: "approve" }, { seq: 2, kind: "revoke" }]);
    });

    await t.test("approval rows are append-only, also under session_replication_role = replica", async () => {
      for (const sql of ["UPDATE vynvori_production.print_profile_approvals SET reason = 'x'", "DELETE FROM vynvori_production.print_profile_approvals", "TRUNCATE vynvori_production.print_profile_approvals"]) {
        await rejectsWith(q(sql), "23001", /append-only/);
        await q("BEGIN"); await q("SET LOCAL session_replication_role = replica");
        try { await rejectsWith(q(sql), "23001", /append-only/); } finally { await q("ROLLBACK"); }
      }
    });

    await t.test("only the definer's owner can write: a role with INSERT is refused, a missing definer fails closed, and nothing is callable by PUBLIC", async () => {
      const profile = approvedProfile("5"); const stored = await storePrintProfileV2(db, profile);
      const direct = "INSERT INTO vynvori_production.print_profile_approvals(profile_id,version,seq,kind,definition_sha256,supplier_ref,approval_ref,approval_sha256,actor_user_id) VALUES('synthetic-profile','5',1,'approve',$1,'synthetic-supplier','synthetic-approval-5',$2,$3)";
      await q(`CREATE ROLE ${outsider} NOLOGIN`);
      await q(`GRANT USAGE ON SCHEMA vynvori_production TO ${outsider}`);
      await q(`GRANT INSERT ON vynvori_production.print_profile_approvals TO ${outsider}`);
      await q("BEGIN");
      try {
        await q(`SET LOCAL ROLE ${outsider}`);
        await rejectsWith(q(direct, [stored.definitionSha256, HASH_D, actor]), "42501", /only record_print_profile_approval may write/);
      } finally { await q("ROLLBACK"); }
      await q("BEGIN");
      try {
        await q(`DROP FUNCTION ${RECORD_SIG}`);
        await rejectsWith(q(direct, [stored.definitionSha256, HASH_D, actor]), "42501", /only record_print_profile_approval may write/);
      } finally { await q("ROLLBACK"); }
      for (const sig of [RECORD_SIG, "vynvori_production.print_profile_release_eligible(text,text)"]) {
        const acl = (await q("SELECT proacl::text AS acl FROM pg_proc WHERE oid = $1::regprocedure", [sig])).rows[0].acl as string | null;
        assert.ok(acl !== null && !acl.replace(/[{}"]/g, "").split(",").some(entry => entry.startsWith("=")), `${sig} is not executable by PUBLIC`);
      }
      assert.equal(await isPrintReleaseEligible(db, "synthetic-profile", "5"), false, "nothing was written");
    });

    await t.test("two concurrent approvals of one version: exactly one wins, the other is refused, one row", async () => {
      const profile = approvedProfile("6"); const stored = await storePrintProfileV2(db, profile);
      const url = new URL(productionTarget.url!); url.pathname = "/" + productionDatabaseFor("profiles");
      const pool = new Pool({ connectionString: url.toString(), max: 2 }); pool.on("error", () => undefined);
      try {
        const run = (actorUserId: string) => recordPrintProfileApproval({ query: (text, values) => pool.query(text, values) }, approvalRecord(profile, stored.definitionSha256, { actorUserId }));
        const results = await Promise.allSettled([run(actor), run(otherActor)]);
        assert.equal(results.filter(r => r.status === "fulfilled").length, 1, JSON.stringify(results.map(r => r.status)));
        const lost = results.find(r => r.status === "rejected") as PromiseRejectedResult;
        assert.equal((lost.reason as PgError).code, "23505", String((lost.reason as PgError).message));
      } finally { await pool.end(); }
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production.print_profile_approvals WHERE version = '6'")).rows[0].n, 1);
      assert.equal(await isPrintReleaseEligible(db, "synthetic-profile", "6"), true);
    });

    await t.test("both rollbacks refuse while an approval or an approved version exists, at REPEATABLE READ too, and change nothing", async () => {
      // This database was built from the plan files without journals; give the composition journal its rows so its rollback script has a journal to read.
      const compositionPlan = JSON.parse(read("../composition-migrations/plan.json")) as { migrations: { file: string; sha256: string }[] };
      await q("CREATE SCHEMA vynvori_composition_migrations; CREATE TABLE vynvori_composition_migrations.applied(file text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
      for (const m of compositionPlan.migrations) await q("INSERT INTO vynvori_composition_migrations.applied(file, sha256) VALUES($1,$2)", [m.file, m.sha256]);
      const before = await checkListing();
      for (const script of PRODUCTION_DOWN_ABOVE()) await q(script);
      await assert.rejects(q(PRODUCTION_DOWN()), /print profile approvals exist/);
      await assert.rejects(q(COMPOSITION_DOWN()), /supplier-approved profile version exists/);
      assert.deepEqual(await checkListing(), before, "a refused rollback changes nothing");
      assert.ok((await q("SELECT to_regclass('vynvori_production.print_profile_approvals') AS t")).rows[0].t);
      for (const script of [PRODUCTION_DOWN(), COMPOSITION_DOWN()]) {
        await q("BEGIN ISOLATION LEVEL REPEATABLE READ");
        try { await assert.rejects(q(script), /READ COMMITTED/); } finally { await q("ROLLBACK"); }
      }
    });
  } finally {
    await q(`DROP OWNED BY ${outsider}`).catch(() => undefined);
    await q(`DROP ROLE IF EXISTS ${outsider}`).catch(() => undefined);
    await client.end();
    await dropProduction("profiles");
  }
});

test("on a database with no approved profile, rollbacks restore the 0001 CHECKs and both migrations re-apply (PostgreSQL)", { skip: productionTarget.skip }, async () => {
  assert.ok(productionTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M5_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const client = await freshProduction("profiles");
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  try {
    const compositionPlan = JSON.parse(read("../composition-migrations/plan.json")) as { migrations: { file: string; sha256: string }[] };
    const last = compositionPlan.migrations[compositionPlan.migrations.length - 1]!;
    assert.equal(last.file, "0006_print_profile_approval_refs.sql");
    await q("CREATE SCHEMA vynvori_composition_migrations; CREATE TABLE vynvori_composition_migrations.applied(file text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
    for (const m of compositionPlan.migrations) await q("INSERT INTO vynvori_composition_migrations.applied(file, sha256) VALUES($1,$2)", [m.file, m.sha256]);
    const listing = async () => (await q("SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'vynvori_composition.print_profiles'::regclass AND contype = 'c' ORDER BY conname")).rows;
    const before = await listing();
    // Order matters: production 0002 reads the columns composition 0006 adds, so it goes down first.
    for (const script of PRODUCTION_DOWN_ABOVE()) await q(script);
    await q(PRODUCTION_DOWN());
    assert.equal((await q("SELECT to_regclass('vynvori_production.print_profile_approvals') AS t")).rows[0].t, null);
    assert.equal((await q("SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_production' AND proname LIKE '%print_profile%'")).rows[0].n, 0);
    assert.deepEqual((await q("SELECT file FROM vynvori_production_migrations.applied ORDER BY file")).rows.map(r => r.file), ["0001_production_jobs_intake.sql"]);
    await q(COMPOSITION_DOWN());
    assert.deepEqual((await q("SELECT column_name FROM information_schema.columns WHERE table_schema='vynvori_composition' AND table_name='print_profiles' AND column_name LIKE 'approval_%'")).rows, []);
    const byName = Object.fromEntries((await listing()).map(r => [r.conname, r.def]));
    assert.equal(byName.print_profiles_status_check, "CHECK ((status = ANY (ARRAY['synthetic_unapproved'::text, 'draft_unapproved'::text])))");
    assert.equal(byName.print_profiles_supplier_approved_check, "CHECK ((supplier_approved = false))");
    assert.equal(byName.print_profiles_print_release_eligible_check, "CHECK ((print_release_eligible = false))");
    assert.equal(byName.print_profiles_approval_evidence, undefined);
    await q("INSERT INTO vynvori_composition.print_profiles(profile_id,version,status,definition,definition_sha256) VALUES('p','v','draft_unapproved','{}', $1)", ["a".repeat(64)]);
    await assert.rejects(q("INSERT INTO vynvori_composition.print_profiles(profile_id,version,status,supplier_approved,definition,definition_sha256) VALUES('p','w','draft_unapproved',true,'{}', $1)", ["a".repeat(64)]), (e: PgError) => e.code === "23514", "the old check is back");
    // Up again: composition 0006 by its file (plus the journal row the runner would write), then production 0002 through the runner.
    await q(COMPOSITION_UP());
    await q("INSERT INTO vynvori_composition_migrations.applied(file, sha256) VALUES($1,$2)", [last.file, last.sha256]);
    const database = productionDatabaseFor("profiles");
    assert.equal((await applyProductionMigrations(client, { database, role: "synthetic", planSha256: productionMigrationPlan().digest })).applied, 6, "production 0002, 0003, 0004, 0005, 0006 and 0008 re-apply");
    assert.deepEqual(await listing(), before, "up, down, up leaves the same checks as the first up");
  } finally {
    await client.end();
    await dropProduction("profiles");
  }
});
