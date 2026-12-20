import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { applyProductionMigrations, productionMigrationPlan } from "../src/production-migrations";
import { placeHold } from "../src/production-holds";
import { consumeStaffAssertionNonce, getHoldForStaff, getJobForStaff, getLineItemForStaff, listQaQueue, PRODUCTION_JOB_STATES } from "../src/production-staff";
import { dropProduction, freshProduction, productionDatabaseFor, productionTarget } from "./production-fixture";
import { jobAwaitingQa, seedWorld, sha } from "./production-jobs-fixture";

// M5 S8 (ADR-0031 S8 addendum): production 0008 (the staff assertion nonce store) and the staff-side reads. Every id and hash is SYNTHETIC.
// The pure group always runs; the PostgreSQL group skips locally (NOT_RUN) and counts only when CI `db-integration` runs it.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const strip = (sql: string) => sql.replace(/--.*$/gm, "");
const noLiterals = (sql: string) => sql.replace(/'(?:[^']|'')*'/g, "''");
const FILE = "0008_staff_assertion_nonces.sql";
const UP = () => read(`../production-migrations/${FILE}`);
const DOWN = () => read("../production-migrations/rollback/0008_staff_assertion_nonces.down.sql");

test("pure: production 0008 grants nothing, pins search_path, revokes every function from PUBLIC and keeps every guard ENABLE ALWAYS", () => {
  const sql = strip(UP());
  assert.doesNotMatch(noLiterals(sql), /\b(GRANT|CREATE\s+(ROLE|USER|EXTENSION)|OWNER\s+TO|vynvori_ledger|vynvori_commerce|vynvori_support|vynvori_composition)\b/i);
  assert.doesNotMatch(noLiterals(sql), /\bINSERT\s+INTO\s+vynvori_(?!production\.staff_assertion_nonces)|UPDATE\s+vynvori|DELETE\s+FROM\s+vynvori_(?!production\.staff_assertion_nonces)/i, "writes only its own table");
  assert.deepEqual([...sql.matchAll(/CREATE TABLE vynvori_production\.(\w+)/g)].map(m => m[1]), ["staff_assertion_nonces"]);
  assert.equal([...sql.matchAll(/SECURITY DEFINER/g)].length, 2);
  for (const body of sql.split(/CREATE (?:OR REPLACE )?FUNCTION/).slice(1)) assert.match(body, /SET search_path = pg_catalog, pg_temp/);
  for (const fn of ["check_staff_nonce_delete", "consume_staff_assertion_nonce", "prune_staff_assertion_nonces"]) assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION vynvori_production\\.${fn}\\([^)]*\\) FROM PUBLIC`), fn);
  const triggers = [...sql.matchAll(/CREATE TRIGGER (\w+)/g)].map(m => m[1]);
  assert.equal(triggers.length, 4, "insert, update, delete and truncate guards");
  const always = new Set([...sql.matchAll(/ENABLE ALWAYS TRIGGER (\w+)/g)].map(m => m[1]));
  for (const trigger of triggers) assert.ok(always.has(trigger), trigger);
  assert.match(sql, /'vynvori_production\.consume_staff_assertion_nonce\(text,uuid,timestamp with time zone,integer\)'/, "the insert guard names the writer by exact signature");
  assert.doesNotMatch(sql, /interval\s+'\d/i, "no hard-coded lifetime: the maximum is the caller's founder value");
  assert.match(sql, /ON CONFLICT \(nonce\) DO NOTHING/, "a replay is answered, never an error and never an overwrite");
});

test("pure: the 0008 rollback is one guarded block that refuses on unexpired nonces and later migrations and drops only what 0008 created", () => {
  const down = strip(DOWN());
  assert.equal([...down.matchAll(/DO \$rollback\$/g)].length, 1);
  assert.match(down, /pg_advisory_xact_lock\(742110, 6\)/);
  assert.match(down, /refusing rollback: a later production migration is still applied/);
  assert.match(down, /refusing rollback: unexpired staff assertion nonces exist/);
  assert.doesNotMatch(down, /CASCADE/i);
  assert.deepEqual([...down.matchAll(/DROP (TABLE|FUNCTION) vynvori_production\.(\w+)/g)].map(m => m[2]).sort(),
    ["check_staff_nonce_delete", "consume_staff_assertion_nonce", "prune_staff_assertion_nonces", "staff_assertion_nonces"]);
  assert.match(down, /DELETE FROM vynvori_production_migrations\.applied WHERE file = '0008_staff_assertion_nonces\.sql'/);
});

test("pure: the plan pins 0008; the staff module writes no table directly, reads no environment and has no clock", () => {
  assert.equal(productionMigrationPlan().plan.migrations.find(m => m.file === FILE)?.sha256, sha(UP()));
  const code = read("../src/production-staff.ts").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(code, /\b(INSERT\s+INTO|UPDATE\s+vynvori|DELETE\s+FROM)\b/i);
  assert.doesNotMatch(code, /process\.env|Date\.now|new Date\(/);
  assert.equal(PRODUCTION_JOB_STATES.length, 15, "the Plane E states");
});

test("pure: malformed nonce input is refused before any statement", async () => {
  let called = 0;
  const db = { query: async () => { called++; return { rows: [] }; } } as never;
  for (const input of [
    { nonce: "short", profileId: randomUUID(), expiresAtSeconds: 2_000_000_000, maxLifetimeSeconds: 300 },
    { nonce: "a".repeat(22), profileId: "not-a-uuid", expiresAtSeconds: 2_000_000_000, maxLifetimeSeconds: 300 },
    { nonce: "a".repeat(22), profileId: randomUUID(), expiresAtSeconds: 1.5, maxLifetimeSeconds: 300 },
    { nonce: "a".repeat(22), profileId: randomUUID(), expiresAtSeconds: 2_000_000_000, maxLifetimeSeconds: 0 },
  ]) await assert.rejects(consumeStaffAssertionNonce(db, input));
  assert.equal(called, 0);
});

// ---- PostgreSQL -------------------------------------------------------------------------------------------------------------------------------
const skip = productionTarget.skip ? "no PostgreSQL URL (NOT_RUN; counts only in CI db-integration)" : false;

test("PostgreSQL: staff assertion nonces (production 0008) and staff reads", { skip }, async t => {
  const client = await freshProduction("staff");
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  const nowSeconds = async () => Number((await q("SELECT floor(extract(epoch FROM clock_timestamp()))::bigint AS s")).rows[0].s);
  const nonce = () => `n_${randomUUID().replace(/-/g, "")}`;
  try {
    await t.test("rollback: up, down, up on an empty store; journal row removed", async () => {
      await q(DOWN());
      assert.equal((await q("SELECT to_regclass('vynvori_production.staff_assertion_nonces') AS t")).rows[0].t, null);
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production_migrations.applied WHERE file=$1", [FILE])).rows[0].n, 0);
      assert.equal((await q("SELECT to_regprocedure('vynvori_production.consume_staff_assertion_nonce(text,uuid,timestamptz,integer)') AS f")).rows[0].f, null);
      assert.equal((await applyProductionMigrations(client, { database: productionDatabaseFor("staff"), role: "synthetic", planSha256: productionMigrationPlan().digest })).applied, 1);
      assert.ok((await q("SELECT to_regclass('vynvori_production.staff_assertion_nonces') AS t")).rows[0].t);
    });

    await t.test("a nonce is consumed once; a replay answers false; the window is enforced by the database clock; eight consumers of one nonce get one winner", async () => {
      const profileId = randomUUID(), now = await nowSeconds(), n = nonce();
      assert.equal(await consumeStaffAssertionNonce(client, { nonce: n, profileId, expiresAtSeconds: now + 60, maxLifetimeSeconds: 300 }), true);
      assert.equal(await consumeStaffAssertionNonce(client, { nonce: n, profileId, expiresAtSeconds: now + 60, maxLifetimeSeconds: 300 }), false, "replay");
      assert.equal(await consumeStaffAssertionNonce(client, { nonce: n, profileId: randomUUID(), expiresAtSeconds: now + 90, maxLifetimeSeconds: 300 }), false, "same nonce, other profile");
      assert.equal(await consumeStaffAssertionNonce(client, { nonce: nonce(), profileId, expiresAtSeconds: now - 5, maxLifetimeSeconds: 300 }), false, "already expired");
      assert.equal(await consumeStaffAssertionNonce(client, { nonce: nonce(), profileId, expiresAtSeconds: now + 3600, maxLifetimeSeconds: 300 }), false, "further ahead than the maximum lifetime");
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production.staff_assertion_nonces")).rows[0].n, 1);
      const racer = nonce();
      const results = await Promise.all(Array.from({ length: 8 }, () => consumeStaffAssertionNonce(client, { nonce: racer, profileId, expiresAtSeconds: now + 60, maxLifetimeSeconds: 300 })));
      assert.equal(results.filter(Boolean).length, 1);
    });

    await t.test("guards: an outsider with table grants cannot consume, insert or delete; nobody updates or truncates; an unexpired nonce is never deleted; prune only past cut-offs", async () => {
      // An outsider holding every table grant still cannot write, delete or consume (the S6 pattern: grants are not authority).
      const outsider = "m5_staff_outsider";
      await q(`DROP ROLE IF EXISTS ${outsider}`); await q(`CREATE ROLE ${outsider} NOLOGIN`);
      await q(`GRANT USAGE ON SCHEMA vynvori_production TO ${outsider}`);
      await q(`GRANT INSERT, UPDATE, DELETE, SELECT, TRUNCATE ON vynvori_production.staff_assertion_nonces TO ${outsider}`);
      const as = async (sql: string, values: unknown[] = []) => {
        await q("BEGIN");
        try { await q(`SET LOCAL ROLE ${outsider}`); await q(sql, values); } finally { await q("ROLLBACK"); }
      };
      try {
        await assert.rejects(as("SELECT vynvori_production.consume_staff_assertion_nonce($1,$2,clock_timestamp() + interval '1 minute',300)", [nonce(), randomUUID()]), /permission denied/);
        await assert.rejects(as("INSERT INTO vynvori_production.staff_assertion_nonces(nonce,profile_id,expires_at) VALUES($1,$2,clock_timestamp() + interval '1 minute')", [nonce(), randomUUID()]), /only its production command/);
        await assert.rejects(as("DELETE FROM vynvori_production.staff_assertion_nonces"), /only prune_staff_assertion_nonces/);
        await assert.rejects(as("UPDATE vynvori_production.staff_assertion_nonces SET expires_at = expires_at + interval '1 hour'"));
        await assert.rejects(as("TRUNCATE vynvori_production.staff_assertion_nonces"));
        await assert.rejects(as("SELECT vynvori_production.prune_staff_assertion_nonces(clock_timestamp())"), /permission denied/);
      } finally {
        await q(`REVOKE ALL ON vynvori_production.staff_assertion_nonces FROM ${outsider}`).catch(() => undefined);
        await q(`REVOKE ALL ON SCHEMA vynvori_production FROM ${outsider}`).catch(() => undefined);
        await q(`DROP ROLE IF EXISTS ${outsider}`).catch(() => undefined);
      }
      // Even the owner cannot change a row, truncate, or delete an unexpired nonce.
      await assert.rejects(q("UPDATE vynvori_production.staff_assertion_nonces SET expires_at = expires_at + interval '1 hour'"));
      await assert.rejects(q("TRUNCATE vynvori_production.staff_assertion_nonces"));
      await assert.rejects(q("DELETE FROM vynvori_production.staff_assertion_nonces"), /unexpired nonce is never deleted/);
      await assert.rejects(q("SELECT vynvori_production.prune_staff_assertion_nonces(clock_timestamp() + interval '1 day')"), /past instant/);
      await assert.rejects(q("SELECT vynvori_production.prune_staff_assertion_nonces(NULL)"), /past instant/);
      assert.equal((await q("SELECT vynvori_production.prune_staff_assertion_nonces(clock_timestamp()) AS n")).rows[0].n, 0, "nothing has expired yet");
      assert.ok((await q("SELECT count(*)::int AS n FROM vynvori_production.staff_assertion_nonces")).rows[0].n > 0);
      await assert.rejects(q(DOWN()), /unexpired staff assertion nonces exist/);
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production_migrations.applied WHERE file=$1", [FILE])).rows[0].n, 1);
      assert.deepEqual((await q("SELECT DISTINCT tgenabled FROM pg_trigger WHERE tgrelid='vynvori_production.staff_assertion_nonces'::regclass AND NOT tgisinternal")).rows.map(r => r.tgenabled), ["A"]);
    });

    await t.test("an expired nonce is pruned by the prune command", async () => {
      const profileId = randomUUID(), n = nonce();
      assert.equal(await consumeStaffAssertionNonce(client, { nonce: n, profileId, expiresAtSeconds: (await nowSeconds()) + 2, maxLifetimeSeconds: 300 }), true);
      await new Promise(resolve => setTimeout(resolve, 3200));
      assert.ok(Number((await q("SELECT vynvori_production.prune_staff_assertion_nonces(clock_timestamp()) AS n")).rows[0].n) >= 1);
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production.staff_assertion_nonces WHERE nonce=$1", [n])).rows[0].n, 0);
    });

    await t.test("staff reads: job detail mirrors the release lock's rights subjects; queue pages by (created_at, id); holds name storefronts and owners", async () => {
      const world = await seedWorld(client);
      const a = await jobAwaitingQa(client, world), b = await jobAwaitingQa(client, world), c = await jobAwaitingQa(client, world);
      const detail = await getJobForStaff(client, a.job);
      assert.ok(detail);
      assert.equal(detail.ownerUserId, world.owner);
      assert.equal(detail.state, "awaiting_human_qa");
      assert.equal(detail.binding?.proofManifestId, a.proof);
      assert.equal(detail.binding?.masterManifestId, a.master);
      assert.equal(detail.binding?.preflightReportSha256, a.report);
      assert.equal(detail.requiredApprovals, 1, "unset threshold: one approver");
      assert.equal(detail.requiredApprovalsSnapshot, null);
      assert.deepEqual(detail.decisions, []);
      await q("BEGIN");
      try {
        const locked = (await q("SELECT asset_subjects, font_subjects FROM vynvori_production.lock_production_job_for_release($1)", [a.job])).rows[0];
        assert.deepEqual(detail.assetSubjects, locked.asset_subjects);
        assert.deepEqual(detail.fontSubjects, locked.font_subjects);
        assert.equal(detail.assetSubjects.length, 1);
        assert.equal(detail.fontSubjects.length, 1);
      } finally { await q("ROLLBACK"); }
      assert.equal(await getJobForStaff(client, randomUUID()), null);
      assert.equal(await getJobForStaff(client, "not-a-uuid"), null);

      const first = await listQaQueue(client, { storefrontId: "vynvori", state: "awaiting_human_qa", after: null, limit: 2 });
      assert.equal(first.items.length, 2);
      assert.ok(first.next);
      const second = await listQaQueue(client, { storefrontId: "vynvori", state: "awaiting_human_qa", after: first.next, limit: 2 });
      const seen = [...first.items, ...second.items].map(i => i.jobId);
      for (const id of [a.job, b.job, c.job]) assert.ok(seen.includes(id));
      assert.equal(new Set(seen).size, seen.length, "no job on two pages");
      assert.ok((first.counts.awaiting_human_qa ?? 0) >= 3);
      assert.deepEqual((await listQaQueue(client, { storefrontId: "memeskins", state: null, after: null, limit: 5 })).items, []);

      const holdId = randomUUID();
      assert.equal(await placeHold(client, { holdId, target: { scope: "line_item", medusaOrderId: a.order, medusaLineItemId: "line_1" }, reasonCode: "SYNTHETIC_HOLD", evidenceRef: "ev-1", actorUserId: world.operator, actorRole: "qa_reviewer" }), true);
      assert.deepEqual(await getHoldForStaff(client, holdId), { holdId, scope: "line_item", lifted: false, storefrontIds: ["vynvori"], ownerUserIds: [world.owner] });
      assert.equal(await getHoldForStaff(client, randomUUID()), null);
      assert.deepEqual(await getLineItemForStaff(client, a.order, "line_1"), { storefrontIds: ["vynvori"], ownerUserIds: [world.owner] });
      assert.deepEqual(await getLineItemForStaff(client, "order_none", "line_1"), { storefrontIds: [], ownerUserIds: [] });
      const held = await getJobForStaff(client, a.job);
      assert.equal(held?.onHold, true);
      assert.deepEqual(held?.activeHolds.map(h => h.holdId), [holdId]);
    });
  } finally {
    await client.end();
    await dropProduction("staff");
  }
});
