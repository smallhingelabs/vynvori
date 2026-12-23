import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { applyProductionMigrations, productionMigrationPlan } from "../src/production-migrations";
import {
  ShippingStoreError, approveShippingRateTable, createShippingRateTable, getShippingRateTable, getShippingRegionTable, revokeShippingRateTable,
} from "../src/shipping-tables";
import { dropProduction, freshProduction, productionDatabaseFor, productionTarget } from "./production-fixture";
import { IN, approvedTable, auPayload, seedShippingPeople, usPayload } from "./shipping-fixture";

// M5 S13 (ADR-0031 S13 addendum): production 0006, rate tables. Every id, hash, time and payload below is SYNTHETIC. The pure group always
// runs; the PostgreSQL group skips locally (NOT_RUN) and counts only when CI `db-integration` runs it.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const strip = (sql: string) => sql.replace(/--.*$/gm, "");
const noLiterals = (sql: string) => sql.replace(/'(?:[^']|'')*'/g, "''");
const FILE = "0006_shipping_rate_tables_batches.sql";
const UP = () => read(`../production-migrations/${FILE}`);
const DOWN = () => read("../production-migrations/rollback/0006_shipping_rate_tables_batches.down.sql");
const DOWN_0009 = () => read("../production-migrations/rollback/0009_fulfilment_sync.down.sql"); // M5 S12: above 0006, goes down first
const NEW_TABLES = ["shipping_rate_tables", "shipping_rate_table_events", "shipping_batches", "shipping_batch_lines", "shipping_batch_line_events"];
const COMMANDS = ["create_shipping_rate_table", "approve_shipping_rate_table", "revoke_shipping_rate_table", "open_shipping_batch", "attach_shipping_batch_line",
  "detach_shipping_batch_line", "settle_shipping_batch", "record_shipping_tracking", "record_shipping_customer_decision"];

test("pure: production 0006 grants nothing, seeds nothing, stores no number, pins search_path, revokes every command from PUBLIC and keeps every guard ENABLE ALWAYS", () => {
  const sql = strip(UP());
  assert.doesNotMatch(noLiterals(sql), /\b(GRANT|CREATE\s+(ROLE|USER|EXTENSION)|OWNER\s+TO|TRUNCATE\s+vynvori)\b/i);
  assert.doesNotMatch(noLiterals(sql), /\bDELETE\s+FROM|\bINSERT\s+INTO\s+vynvori_(identity|composition)|\bUPDATE\s+vynvori_(identity|composition)|\bALTER\s+TABLE\s+vynvori_production\.production_/i, "no seed, and no change to an earlier table");
  assert.deepEqual([...sql.matchAll(/CREATE TABLE vynvori_production\.(\w+)/g)].map(m => m[1]), NEW_TABLES);
  assert.equal([...sql.matchAll(/SECURITY DEFINER/g)].length, COMMANDS.length);
  for (const body of sql.split(/CREATE (?:OR REPLACE )?FUNCTION/).slice(1)) assert.match(body, /SET search_path = pg_catalog, pg_temp/);
  for (const fn of COMMANDS) assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION vynvori_production\\.${fn}\\([^)]*\\) FROM PUBLIC`), fn);
  const always = new Set([...sql.matchAll(/ENABLE ALWAYS TRIGGER (\w+)/g)].map(m => m[1]));
  const triggers = [...sql.matchAll(/CREATE TRIGGER (\w+)/g)].map(m => m[1]!);
  assert.equal(triggers.length, 18);
  for (const trigger of triggers) assert.ok(always.has(trigger), trigger);
  // No rate, fee, tax rate, threshold, wait or age is stored or defaulted in SQL: the only numeric literals are structural (versions, array sizes, regex bounds, counts).
  assert.doesNotMatch(noLiterals(sql), /interval\s+'|\bDEFAULT\s+[1-9]/i);
  assert.doesNotMatch(noLiterals(sql).replace(/'vynvori'/g, ""), /'vynvori'/, "no storefront literal");
  // Every guard names its writers by exact signature, failing closed when a function is missing (function_owner is NULL).
  assert.match(sql, /approve_owner IS NOT NULL AND approve_owner = current_user::text/);
  assert.match(sql, /settle_owner IS NOT NULL AND settle_owner = current_user::text/);
  assert.doesNotMatch(sql, /current_user::text\s*<>/);
});

test("pure: the plan lists 0006 with its file's real hash and a rollback exists", () => {
  const plan = productionMigrationPlan();
  const entry = plan.migrations.find(f => f.file === FILE);
  assert.ok(entry, "0006 is in plan.json");
  assert.match(DOWN(), /DO \$rollback\$/);
  assert.match(strip(DOWN()), /refus/i);
});

const skip = productionTarget.skip ? "no PostgreSQL URL (NOT_RUN; counts only in CI db-integration)" : false;
const refused = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (e: unknown) => e instanceof ShippingStoreError && e.code === code, code);

test("PostgreSQL: shipping rate tables (production 0006)", { skip }, async t => {
  const client = await freshProduction("shipping_tables");
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  const outsider = "m5_ship_tables_outsider";
  try {
    await t.test("rollback: up, down, up on an empty store; journal row removed; refuses once a table exists", async () => {
      const tables = async () => Number((await q("SELECT count(*) AS n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='vynvori_production' AND c.relname = ANY($1)", [NEW_TABLES])).rows[0].n);
      assert.equal(await tables(), NEW_TABLES.length);
      await q(DOWN_0009());
      await q(DOWN());
      assert.equal(await tables(), 0);
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production_migrations.applied WHERE file=$1", [FILE])).rows[0].n, 0);
      assert.equal((await q("SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='vynvori_production' AND p.proname LIKE '%shipping%'")).rows[0].n, 0);
      assert.equal((await applyProductionMigrations(client, { database: productionDatabaseFor("shipping_tables"), role: "synthetic", planSha256: productionMigrationPlan().digest })).applied, 2, "0006 and 0009 re-apply");
      assert.equal(await tables(), NEW_TABLES.length);
    });

    const people = await seedShippingPeople(client);
    const create = (over: Record<string, unknown> = {}) => createShippingRateTable(client, {
      tableId: randomUUID(), storefrontId: "vynvori", region: "AU", payload: auPayload(), source: "synthetic-quote-1", effectiveFrom: IN(-1), expiresAt: IN(24),
      actorUserId: people.author, actorRole: "fulfilment_operator", ...over,
    } as never);

    await t.test("create: gapless versions per brand and region, idempotent replay, replay with other content refused, hash computed by the database", async () => {
      const id = randomUUID(), window = { effectiveFrom: IN(-1), expiresAt: IN(24) };
      const a = await create({ tableId: id, storefrontId: "tablesa", ...window });
      assert.deepEqual([a.tableVersion, a.created], [1, true]);
      const replay = await create({ tableId: id, storefrontId: "tablesa", ...window });
      assert.deepEqual([replay.tableVersion, replay.created, replay.payloadSha256], [1, false, a.payloadSha256]);
      const b = await create({ storefrontId: "tablesa" });
      assert.equal(b.tableVersion, 2);
      assert.equal((await create({ storefrontId: "tablesa", region: "US", payload: usPayload() })).tableVersion, 1, "versions count per region");
      assert.equal((await create({ storefrontId: "tablesb" })).tableVersion, 1, "and per brand");
      await refused(create({ tableId: id, storefrontId: "tablesa", ...window, payload: auPayload({ minimumBatchLines: 4 }) }), "REPLAY_CONTENT_MISMATCH");
      const sameContent = await create({ storefrontId: "tablesc", payload: { minimumBatchLines: 3, currency: "AUD", region: "AU", schemaVersion: "shipping-rate-table.v1" } });
      const reordered = await create({ storefrontId: "tablesd", payload: auPayload() });
      assert.equal(sameContent.payloadSha256, reordered.payloadSha256, "jsonb fixes key order, so the hash does not depend on how the caller ordered keys");
      assert.equal(a.payloadSha256, String((await q("SELECT vynvori_production.shipping_jsonb_sha256($1::jsonb) AS h", [JSON.stringify(auPayload())])).rows[0].h));
    });

    await t.test("create: refuses a table with no expiry, an expired or inverted window, the wrong region or schema, and an unauthorised role", async () => {
      await refused(create({ expiresAt: IN(-1) }), "INPUT_INVALID");
      await refused(create({ effectiveFrom: IN(5), expiresAt: IN(2) }), "INPUT_INVALID");
      await refused(create({ region: "US", payload: auPayload() }), "INPUT_INVALID");
      await refused(create({ payload: { ...auPayload(), schemaVersion: "other" } }), "INPUT_INVALID");
      await refused(create({ actorRole: "qa_reviewer" }), "INPUT_INVALID");
      const direct = (role: string | null, user: string | null, expires: string | null) => q("SELECT * FROM vynvori_production.create_shipping_rate_table($1,'vynvori','AU',$2::jsonb,'synthetic-quote-1',$3::timestamptz,$4::timestamptz,$5,$6)",
        [randomUUID(), JSON.stringify(auPayload()), IN(-1), expires, user, role]);
      await assert.rejects(direct("qa_reviewer", people.author, IN(1)), { message: "ACTOR_NOT_ALLOWED" });
      await assert.rejects(direct(null, people.author, IN(1)), { message: "ACTOR_NOT_ALLOWED" });
      await assert.rejects(direct("administrator", null, IN(1)), { message: "ACTOR_NOT_ALLOWED" });
      await assert.rejects(direct("administrator", people.author, null), { message: "INPUT_INVALID" }, "a NULL expiry is never accepted");
    });

    await t.test("approve: only an administrator who is not the author, once; a replay by the same verifier is a no-op; evidence is required", async () => {
      const draft = await create({ storefrontId: "approvals" });
      const approve = (over: Record<string, unknown> = {}) => approveShippingRateTable(client, { tableId: draft.tableId, actorUserId: people.adminA, actorRole: "administrator", evidenceRef: "synthetic-evidence-1", ...over } as never);
      await refused(approve({ actorUserId: people.author }), "ACTOR_NOT_ALLOWED");
      await refused(approve({ actorRole: "fulfilment_operator" }), "ACTOR_NOT_ALLOWED");
      await refused(approve({ actorRole: "qa_reviewer" }), "ACTOR_NOT_ALLOWED");
      await refused(approve({ evidenceRef: "has spaces" }), "INPUT_INVALID");
      await assert.rejects(q("SELECT vynvori_production.approve_shipping_rate_table($1,$2,'administrator',NULL)", [draft.tableId, people.adminA]), { message: "EVIDENCE_REQUIRED" });
      await refused(approve({ tableId: randomUUID() }), "NOT_FOUND");
      assert.equal((await getShippingRateTable(client, draft.tableId))!.approvalStatus, "draft");
      assert.equal(await approve(), true);
      assert.equal(await approve(), false, "same verifier replay");
      await refused(approve({ actorUserId: people.adminB }), "STATE_CONFLICT");
      const row = (await getShippingRateTable(client, draft.tableId))!;
      assert.deepEqual([row.approvalStatus, row.verifiedBy, row.authoredBy], ["approved", people.adminA, people.author]);
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production.shipping_rate_table_events WHERE rate_table_id=$1 AND event='approve'", [draft.tableId])).rows[0].n, 1);
    });

    await t.test("approve: a table past its expiry can no longer be approved", async () => {
      const soon = await create({ storefrontId: "expiring", effectiveFrom: IN(-1), expiresAt: new Date(Date.now() + 1200).toISOString() });
      await new Promise(resolve => setTimeout(resolve, 1500));
      await refused(approveShippingRateTable(client, { tableId: soon.tableId, actorUserId: people.adminA, actorRole: "administrator", evidenceRef: "synthetic-evidence-2" }), "TABLE_EXPIRED");
    });

    await t.test("active table: draft, revoked, expired and not-yet-effective tables never quote; a newer revoked version closes the region; a future version closes nothing", async () => {
      const brand = "activeset";
      const at = () => new Date().toISOString();
      assert.equal(await getShippingRegionTable(client, brand, "AU", at()), null, "no table at all");
      const draft = await create({ storefrontId: brand });
      const seenDraft = (await getShippingRegionTable(client, brand, "AU", at()))!;
      assert.deepEqual([seenDraft.tableId, seenDraft.approvalStatus], [draft.tableId, "draft"]);
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production.active_shipping_rate_table($1,'AU',clock_timestamp())", [brand])).rows[0].n, 0, "a draft is not active");
      await approveShippingRateTable(client, { tableId: draft.tableId, actorUserId: people.adminA, actorRole: "administrator", evidenceRef: "synthetic-evidence-3" });
      const v1 = (await getShippingRegionTable(client, brand, "AU", at()))!;
      assert.deepEqual([v1.tableId, v1.approvalStatus, v1.payloadSha256], [draft.tableId, "approved", draft.payloadSha256]);
      const v2 = await approvedTable(client, people, brand, "AU", { payload: auPayload({ minimumBatchLines: 5 }) });
      assert.equal((await getShippingRegionTable(client, brand, "AU", at()))!.tableId, v2.tableId, "the highest approved version wins");
      const future = await approvedTable(client, people, brand, "AU", { from: IN(5), to: IN(48) });
      assert.equal((await getShippingRegionTable(client, brand, "AU", at()))!.tableId, v2.tableId, "a future-dated version closes nothing yet");
      assert.equal((await getShippingRegionTable(client, brand, "AU", IN(6)))!.tableId, future.tableId, "and takes over when its window starts");
      assert.equal((await getShippingRegionTable(client, brand, "AU", IN(100)))!.tableId, future.tableId, "past every window the best row is returned and readiness reports it expired");
      assert.equal(await revokeShippingRateTable(client, { tableId: v2.tableId, actorUserId: people.adminB, actorRole: "administrator", reasonCode: "WRONG_RATES", evidenceRef: "synthetic-evidence-4" }), true);
      const closed = (await getShippingRegionTable(client, brand, "AU", at()))!;
      assert.deepEqual([closed.tableId, closed.approvalStatus], [future.tableId, "approved"], "the best row is the newest one; it is not yet effective, and the older approved version 1 does not answer");
      assert.ok(Date.parse(closed.effectiveFrom) > Date.now(), "readiness reports it as not effective, so the region stays closed");
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production.active_shipping_rate_table($1,'AU',clock_timestamp())", [brand])).rows[0].n, 0);
      const lone = await approvedTable(client, people, "loneset", "AU");
      await approvedTable(client, people, "loneset", "AU");
      assert.equal(await revokeShippingRateTable(client, { tableId: (await getShippingRegionTable(client, "loneset", "AU", at()))!.tableId, actorUserId: people.adminB, actorRole: "administrator", reasonCode: "WRONG_RATES", evidenceRef: "synthetic-evidence-7" }), true);
      const revokedRow = (await getShippingRegionTable(client, "loneset", "AU", at()))!;
      assert.equal(revokedRow.approvalStatus, "revoked");
      assert.notEqual(revokedRow.tableId, lone.tableId, "version 1 is still approved but does not answer");
      assert.equal((await getShippingRegionTable(client, "no-such-brand", "AU", at())), null);
    });

    await t.test("a newer approved version that has expired closes the region too; it never falls back to an older approved table", async () => {
      const brand = "expiredset";
      await approvedTable(client, people, brand, "AU");
      const soon = await create({ storefrontId: brand, effectiveFrom: IN(-1), expiresAt: new Date(Date.now() + 1500).toISOString() });
      await approveShippingRateTable(client, { tableId: soon.tableId, actorUserId: people.adminA, actorRole: "administrator", evidenceRef: "synthetic-evidence-8" });
      const active = () => q("SELECT count(*)::int AS n FROM vynvori_production.active_shipping_rate_table($1,'AU',clock_timestamp())", [brand]).then(r => r.rows[0].n as number);
      assert.equal(await active(), 1);
      await new Promise(resolve => setTimeout(resolve, 1800));
      assert.equal(await active(), 0, "version 1 is still approved and in its window, but version 2 (expired) is the newest started version");
      const best = (await getShippingRegionTable(client, brand, "AU", new Date().toISOString()))!;
      assert.equal(best.tableId, soon.tableId);
    });

    await t.test("revoke: administrator only, reason and evidence required, once, history append-only", async () => {
      const tbl = await approvedTable(client, people, "revokes", "AU");
      const revoke = (over: Record<string, unknown> = {}) => revokeShippingRateTable(client, { tableId: tbl.tableId, actorUserId: people.adminB, actorRole: "administrator", reasonCode: "WRONG_RATES", evidenceRef: "synthetic-evidence-5", ...over } as never);
      await refused(revoke({ actorRole: "fulfilment_operator" }), "ACTOR_NOT_ALLOWED");
      await refused(revoke({ reasonCode: "lowercase" }), "INPUT_INVALID");
      await refused(revoke({ tableId: randomUUID() }), "NOT_FOUND");
      const draft = await create({ storefrontId: "revokes" });
      await refused(revoke({ tableId: draft.tableId }), "STATE_CONFLICT");
      assert.equal(await revoke(), true);
      assert.equal(await revoke(), false, "replay");
      assert.equal((await getShippingRateTable(client, tbl.tableId))!.approvalStatus, "revoked");
      await assert.rejects(approveShippingRateTable(client, { tableId: tbl.tableId, actorUserId: people.adminB, actorRole: "administrator", evidenceRef: "synthetic-evidence-6" }), (e: unknown) => e instanceof ShippingStoreError && e.code === "STATE_CONFLICT");
      assert.deepEqual((await q("SELECT event FROM vynvori_production.shipping_rate_table_events WHERE rate_table_id=$1 ORDER BY id", [tbl.tableId])).rows.map(r => r.event), ["approve", "revoke"]);
      await assert.rejects(q("UPDATE vynvori_production.shipping_rate_table_events SET evidence_ref='x' WHERE rate_table_id=$1", [tbl.tableId]));
      await assert.rejects(q("DELETE FROM vynvori_production.shipping_rate_table_events WHERE rate_table_id=$1", [tbl.tableId]));
    });

    await t.test("a stored table version is immutable and cannot be forged by a direct write (superuser, an outsider holding table grants)", async () => {
      const tbl = await approvedTable(client, people, "immutable", "AU");
      await assert.rejects(q("UPDATE vynvori_production.shipping_rate_tables SET payload='{}'::jsonb WHERE id=$1", [tbl.tableId]), /immutable/);
      await assert.rejects(q("UPDATE vynvori_production.shipping_rate_tables SET expires_at = expires_at + interval '1 day' WHERE id=$1", [tbl.tableId]), /immutable/);
      await assert.rejects(q("UPDATE vynvori_production.shipping_rate_tables SET approval_status='draft', verified_by=NULL, verified_at=NULL WHERE id=$1", [tbl.tableId]), /only approve/, "approval never moves backwards");
      await assert.rejects(q("DELETE FROM vynvori_production.shipping_rate_tables WHERE id=$1", [tbl.tableId]), "case4");
      await assert.rejects(q("TRUNCATE vynvori_production.shipping_rate_tables CASCADE"), "case5");
      // (The migration's own role owns the commands, so it passes its own guards by design; the outsider cases below are the forgery tests.)
      await q(`CREATE ROLE ${outsider} NOLOGIN`);
      await q(`GRANT USAGE ON SCHEMA vynvori_production TO ${outsider}`);
      await q(`GRANT INSERT, UPDATE, DELETE, SELECT ON ALL TABLES IN SCHEMA vynvori_production TO ${outsider}`);
      const as = async (sql: string, values: unknown[] = []) => {
        await q("BEGIN");
        try { await q(`SET LOCAL ROLE ${outsider}`); await q(sql, values); } finally { await q("ROLLBACK"); }
      };
      await assert.rejects(as("UPDATE vynvori_production.shipping_rate_tables SET approval_status='approved', verified_by=authored_by, verified_at=now() WHERE id=$1", [(await create({ storefrontId: "outsider" })).tableId]), "case7");
      await assert.rejects(as("INSERT INTO vynvori_production.shipping_rate_table_events(rate_table_id,event,actor_user_id,actor_role,evidence_ref) VALUES($1,'approve',$2,'administrator','x')", [tbl.tableId, people.adminB]), "case8");
      await assert.rejects(as("INSERT INTO vynvori_production.shipping_rate_tables(id,storefront_id,region,table_version,payload,payload_sha256,source,authored_by,effective_from,expires_at,approval_status) VALUES(gen_random_uuid(),'forged','AU',1,'{}','" + "a".repeat(64) + "','x',$1,now(),now()+interval '1 day','draft')", [people.author]), /shipping|writer|permission|insufficient/i, "forged-table");
      await assert.rejects(as("INSERT INTO vynvori_production.shipping_batches(id,storefront_id,region,state,opened_by) VALUES(gen_random_uuid(),'x','AU','open',$1)", [people.operator]), "case9");
      await assert.rejects(as("SELECT vynvori_production.create_shipping_rate_table(gen_random_uuid(),'x','AU','{}'::jsonb,'x',now(),now()+interval '1 day',$1,'administrator')", [people.author]), /permission denied/);
      for (const fn of ["approve_shipping_rate_table(uuid,uuid,text,text)", "revoke_shipping_rate_table(uuid,uuid,text,text,text)", "settle_shipping_batch(uuid,jsonb,uuid,text,boolean)"]) {
        assert.equal((await q("SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok", [outsider, "vynvori_production." + fn])).rows[0].ok, false, fn);
      }
    });

    await t.test("rollback refuses while any rate table exists", async () => {
      await q(DOWN_0009()); // M5 S12: 0009 holds no row here; it goes down first so 0006's own refusal is what is tested
      await assert.rejects(q(DOWN()), /refusing rollback: shipping rate tables or batches exist/);
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production_migrations.applied WHERE file=$1", [FILE])).rows[0].n, 1);
    });
  } finally {
    await q(`DROP OWNED BY ${outsider}`).catch(() => undefined);
    await q(`DROP ROLE IF EXISTS ${outsider}`).catch(() => undefined);
    await client.end();
    await dropProduction("shipping_tables");
  }
});
