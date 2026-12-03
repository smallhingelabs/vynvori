import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import type { Pool } from "pg";
import { LedgerError, ensureWallet } from "../src/ledger-core";
import { ledgerMigrationPlan } from "../src/ledger-migrations";
import { authorizeQuote, getReservation, recordWorkflowRef, releaseReservation } from "../src/ledger-reservations";
import { holdReservation, settleReservation } from "../src/ledger-settlement";
import { databaseFor, dropLedger, freshEmptyDatabase, grantSyntheticCredits, ledgerPoolAs, ledgerTarget, registerSyntheticGrantSource } from "./ledger-fixture";
import { SYNTHETIC_BUNDLE_HOLD, consent, currentPricePolicy, eligibilityPort, issueTestQuote, releaseEvidence } from "./ledger-reservation-fixture";

/**
 * ADR-0021 S10 addendum: the five reservation commands run only as definer command functions (migration 0008).
 * CI's `synthetic` is a SUPERUSER, so every assertion about what a caller may do runs as a NON-superuser role created here:
 * `rt` (the customer path: EXECUTE on ledger_command_authorize only), `sys` (the system path: EXECUTE on dispatch, release, settle and
 * hold only), `funder` (synthetic funding only), and two deliberately over-privileged roles, `forger` (table-level INSERT and UPDATE
 * on the command and reservation tables) and `forgerW` (pg_write_all_data), which the two 0008 triggers must still stop.
 * Here the migration owner owns the functions (the pre-S9 model); the S9 re-own to a dedicated command definer role is proved by
 * ledger-acceptance.test.ts. Pool budget: at most 5 pooled connections at any time. SYNTHETIC_* values are test-only.
 */
const q = (identifier: string) => '"' + identifier.replace(/"/g, '""') + '"';
const sqlstate = (c: string, pattern?: RegExp) => (e: unknown) => (e as { code?: string }).code === c && (!pattern || pattern.test((e as Error).message));
const SIGS = {
  authorize: "vynvori_ledger.ledger_command_authorize(uuid, text, text, boolean, text, uuid, timestamptz, text)",
  dispatch: "vynvori_ledger.ledger_command_dispatch(uuid, text, uuid, text)",
  release: "vynvori_ledger.ledger_command_release(uuid, text, uuid, text, text, text)",
  settle: "vynvori_ledger.ledger_command_settle(uuid, text, uuid, text, text, text, boolean, boolean)",
  hold: "vynvori_ledger.ledger_command_hold(uuid, text, uuid, text, text, text, text)",
} as const;
const KINDS = ["reservation_authorize", "reservation_dispatch", "reservation_release", "reservation_settle", "reservation_hold"] as const;

test("S10 command path: the customer role can only authorize, the system role can only dispatch, release, settle and hold, and no role can forge a command row or a dispatch marker", { skip: ledgerTarget.skip }, async t => {
  assert.ok(ledgerTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M7_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const suffix = randomBytes(6).toString("hex");
  const owner = "m7c_own_" + suffix, rt = "m7c_rt_" + suffix, sys = "m7c_sys_" + suffix, funder = "m7c_fund_" + suffix, forger = "m7c_forge_" + suffix, forgerW = "m7c_forgew_" + suffix;
  const database = databaseFor("commands");
  const admin = await freshEmptyDatabase("commands");
  const pools: Pool[] = [];
  const rolesCreated: string[] = [];
  const mkRole = async (name: string) => { await admin.query(`CREATE ROLE ${q(name)} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB`); rolesCreated.push(name); };
  const open = async (role: string, max = 1) => { const pool = await ledgerPoolAs("commands", role, { max }); pools.push(pool); return pool; };
  try {
    for (const role of [owner, rt, sys, funder, forger, forgerW]) await mkRole(role);
    await admin.query(`GRANT pg_write_all_data, pg_read_all_data TO ${q(forgerW)}`); // writes need reads in a WHERE clause
    for (const sql of JSON.parse(readFileSync(new URL("../auth-migrations/plan.json", import.meta.url), "utf8")).migrations.map((m: { file: string }) => readFileSync(new URL("../auth-migrations/" + m.file, import.meta.url), "utf8"))) await admin.query(sql);
    await admin.query(`GRANT CREATE ON DATABASE ${database} TO ${q(owner)}`);
    await admin.query(`GRANT USAGE ON SCHEMA vynvori_identity TO ${q(owner)}`);
    await admin.query(`GRANT REFERENCES ON vynvori_identity.profiles TO ${q(owner)}`);
    await admin.query(`SET ROLE ${q(owner)}`);
    try { for (const m of ledgerMigrationPlan().migrations) await admin.query(m.sql); } finally { await admin.query("RESET ROLE"); }
    for (const role of [rt, sys, funder, forger, forgerW]) await admin.query(`GRANT USAGE ON SCHEMA vynvori_ledger TO ${q(role)}`);
    // customer path: the S9 shape after S10 (quote commands and reads; EXECUTE on authorize only)
    await admin.query(`GRANT SELECT, INSERT ON vynvori_ledger.wallets, vynvori_ledger.ledger_commands, vynvori_ledger.ledger_quote_lineages, vynvori_ledger.ledger_quotes, vynvori_ledger.ledger_quote_allocations TO ${q(rt)}`);
    await admin.query(`GRANT UPDATE (user_id) ON vynvori_ledger.wallets TO ${q(rt)}`);
    await admin.query(`GRANT SELECT ON vynvori_ledger.ledger_entries, vynvori_ledger.ledger_authorizations, vynvori_ledger.ledger_packages, vynvori_ledger.credit_reservations TO ${q(rt)}`);
    await admin.query(`GRANT EXECUTE ON FUNCTION ${SIGS.authorize} TO ${q(rt)}`);
    // system path: read the reservation back, execute the four system commands
    await admin.query(`GRANT SELECT ON vynvori_ledger.credit_reservations TO ${q(sys)}`);
    for (const fn of [SIGS.dispatch, SIGS.release, SIGS.settle, SIGS.hold]) await admin.query(`GRANT EXECUTE ON FUNCTION ${fn} TO ${q(sys)}`);
    // synthetic funding only
    await admin.query(`GRANT SELECT, INSERT ON vynvori_ledger.wallets, vynvori_ledger.ledger_commands, vynvori_ledger.ledger_entries TO ${q(funder)}`);
    await admin.query(`GRANT UPDATE (user_id) ON vynvori_ledger.wallets TO ${q(funder)}`);
    await admin.query(`GRANT SELECT ON vynvori_ledger.ledger_grant_sources TO ${q(funder)}`);
    // the over-privileged forger: table-level INSERT and UPDATE exactly where a raw forgery would need them
    await admin.query(`GRANT SELECT, INSERT, UPDATE ON vynvori_ledger.ledger_commands, vynvori_ledger.credit_reservations, vynvori_ledger.ledger_entries TO ${q(forger)}`);

    const rtPool = await open(rt, 2), sysPool = await open(sys), funderPool = await open(funder), forgerPool = await open(forger), forgerWPool = await open(forgerW);
    const profile = async () => { const id = randomUUID(); await admin.query("INSERT INTO vynvori_identity.profiles(id,issuer,subject) VALUES($1,'https://synthetic.invalid',$2)", [id, "s-" + id]); return id; };
    const reservationRow = async (id: string) => (await admin.query("SELECT state, hold_units::text h, charge_units::text c, workflow_ref w FROM vynvori_ledger.credit_reservations WHERE reservation_id=$1", [id])).rows[0];
    const buckets = async (user: string) => (await admin.query("SELECT available_units::text a, reserved_units::text r, held_for_review_units::text h, consumed_units::text c, revision::text rev FROM vynvori_ledger.wallets WHERE user_id=$1", [user])).rows[0];
    const commandCount = async () => (await admin.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_commands")).rows[0].n as number;
    const source = await registerSyntheticGrantSource(admin);
    let keys = 0;
    const key = (label: string) => `${label}-${String(keys++).padStart(5, "0")}-${randomUUID().slice(0, 8)}`;
    const authorize = (user: string, quoteVersionId: string) => authorizeQuote(rtPool, { userId: user, quoteVersionId, idempotencyKey: key("s10-auth"), consent: consent(), now: new Date(), pricePolicy: currentPricePolicy, eligibility: eligibilityPort() });
    const user = await profile();
    await ensureWallet(funderPool, user);
    await grantSyntheticCredits(funderPool, { userId: user, grantSourceId: source, sourceRef: "s10-funds", units: SYNTHETIC_BUNDLE_HOLD });
    const bundle = await authorize(user, await issueTestQuote(rtPool, user, "bundle", "s10-bundle-" + randomUUID()));
    const [first, second, third] = bundle.reservations;
    assert.ok(first && second && third, "a bundle authorizes three reservations");

    await t.test("role split: the customer role authorizes and nothing else; the system role runs its four commands and nothing else", async () => {
      assert.deepEqual(await buckets(user), { a: "0", r: String(SYNTHETIC_BUNDLE_HOLD), h: "0", c: "0", rev: "4" }, "authorize as the customer role moved the units");
      const ref = (value: string) => ({ userId: user, component: "s10-test", workflowRef: value });
      // the customer role cannot call any system command, through the library or as raw SQL
      await assert.rejects(recordWorkflowRef(rtPool, { ...ref("wf/s10-denied"), reservationId: first.reservationId, idempotencyKey: key("s10-d") }), (e: unknown) => e instanceof LedgerError);
      await assert.rejects(releaseReservation(rtPool, { userId: user, component: "s10-test", reservationId: first.reservationId, evidence: releaseEvidence(first.operationId), idempotencyKey: key("s10-r") }), (e: unknown) => e instanceof LedgerError);
      for (const fn of [SIGS.dispatch, SIGS.release, SIGS.settle, SIGS.hold]) assert.equal((await admin.query("SELECT has_function_privilege($1, $2, 'EXECUTE') AS x", [rt, fn])).rows[0].x, false, `rt: ${fn}`);
      await assert.rejects(rtPool.query(`SELECT * FROM vynvori_ledger.ledger_command_dispatch($1, 'abcdefghijklmnop', $2, 'wf/raw')`, [user, first.reservationId]), sqlstate("42501"));
      await assert.rejects(rtPool.query(`SELECT * FROM vynvori_ledger.ledger_command_settle($1, 'abcdefghijklmnop', $2, $3, 'persisted_delivered', 'x', true, true)`, [user, first.reservationId, first.operationId]), sqlstate("42501"));
      // the system role cannot authorize
      assert.equal((await admin.query("SELECT has_function_privilege($1, $2, 'EXECUTE') AS x", [sys, SIGS.authorize])).rows[0].x, false);
      await assert.rejects(sysPool.query(`SELECT * FROM vynvori_ledger.ledger_command_authorize($1, 'abcdefghijklmnop', 'q-v1', true, 'ctv', null, now(), 'x')`, [user]), sqlstate("42501"));
      assert.deepEqual(await reservationRow(first.reservationId), { state: "reserved", h: String(first.holdUnits), c: String(first.chargeUnits), w: null }, "nothing moved");
      // the system role runs dispatch, release, settle and hold, and has no table privilege to do the same by hand
      assert.equal((await recordWorkflowRef(sysPool, { ...ref("wf/s10-1"), reservationId: first.reservationId, idempotencyKey: key("s10-d") })).workflowRef, "wf/s10-1");
      assert.equal((await releaseReservation(sysPool, { userId: user, component: "s10-test", reservationId: first.reservationId, evidence: releaseEvidence(first.operationId), idempotencyKey: key("s10-r") })).state, "released");
      await recordWorkflowRef(sysPool, { ...ref("wf/s10-2"), reservationId: second.reservationId, idempotencyKey: key("s10-d") });
      assert.equal((await settleReservation(sysPool, { userId: user, component: "s10-test", reservationId: second.reservationId, evidence: { transition: "settle", operationId: second.operationId, evidenceKind: "persisted_delivered", evidenceRef: "s10-settle", hasVerifiedManifestHash: true, ownerAndRightsVerified: true }, idempotencyKey: key("s10-s") })).state, "settled");
      await recordWorkflowRef(sysPool, { ...ref("wf/s10-3"), reservationId: third.reservationId, idempotencyKey: key("s10-d") });
      assert.equal((await holdReservation(sysPool, { userId: user, component: "s10-test", reservationId: third.reservationId, evidence: { transition: "hold", operationId: third.operationId, evidenceKind: "persistence_failed_under_review", evidenceRef: "s10-hold", reason: "persistence_unconfirmed" }, idempotencyKey: key("s10-h") })).state, "reconciliation_hold");
      for (const sql of ["INSERT INTO vynvori_ledger.ledger_commands(command_id) VALUES (gen_random_uuid())", "UPDATE vynvori_ledger.credit_reservations SET workflow_ref = 'wf/x'", "INSERT INTO vynvori_ledger.ledger_entries(entry_id) VALUES (gen_random_uuid())", "UPDATE vynvori_ledger.wallets SET available_units = available_units"]) await assert.rejects(sysPool.query(sql), sqlstate("42501"), sql);
      assert.equal((await getReservation(sysPool, user, second.reservationId)).state, "settled", "the system role can read what it changed");
    });

    await t.test("forgery: even with table-level INSERT, UPDATE or pg_write_all_data, no role can record one of the five command kinds, nor write a dispatch marker, except a function owner", async () => {
      const probe = await profile(); await ensureWallet(funderPool, probe);
      await grantSyntheticCredits(funderPool, { userId: probe, grantSourceId: source, sourceRef: "s10-probe", units: SYNTHETIC_BUNDLE_HOLD });
      const probeBundle = await authorize(probe, await issueTestQuote(rtPool, probe, "bundle", "s10-probe-" + randomUUID()));
      const target = probeBundle.reservations[0]!;
      const before = [await buckets(probe), await reservationRow(target.reservationId), await commandCount()];
      for (const [name, pool] of [["forger", forgerPool], ["forgerW", forgerWPool]] as const) {
        for (const kind of KINDS) {
          await assert.rejects(pool.query("INSERT INTO vynvori_ledger.ledger_commands(command_id,scope,idempotency_key,request_sha256,user_id,command_kind,outcome) VALUES($1,$2,$3,repeat('a',64),$4,$5,'applied')", [randomUUID(), `${probe}:${kind}`, `forged-${name}-0001`, probe, kind]), sqlstate("23000", /recorded only by its definer command function/), `${name}: ${kind}`);
        }
        await assert.rejects(pool.query("UPDATE vynvori_ledger.credit_reservations SET workflow_ref = 'wf/forged' WHERE reservation_id = $1", [target.reservationId]), sqlstate("23000", /dispatch marker is written only by its definer command function/), `${name}: dispatch marker`);
        await assert.rejects(pool.query("UPDATE vynvori_ledger.credit_reservations SET state = 'released' WHERE reservation_id = $1", [target.reservationId]), sqlstate("23000"), `${name}: state`);
      }
      // a rejected outcome is a command row too: the kinds are guarded whatever the outcome
      await assert.rejects(forgerPool.query("INSERT INTO vynvori_ledger.ledger_commands(command_id,scope,idempotency_key,request_sha256,user_id,command_kind,outcome,rejection_code) VALUES($1,$2,$3,repeat('b',64),$4,'reservation_authorize','rejected','INSUFFICIENT_CREDITS')", [randomUUID(), `${probe}:reservation_authorize`, "forged-rejected-0001", probe]), sqlstate("23000", /definer command function/));
      assert.deepEqual([await buckets(probe), await reservationRow(target.reservationId), await commandCount()], before, "every forgery left nothing behind");
      // other command kinds are not affected by the guard (quotes and promo keep working for the customer role)
      await issueTestQuote(rtPool, probe, "bundle", "s10-still-works-" + randomUUID());
    });

    await t.test("raw calls with bad input leave nothing behind: a stable SQLSTATE, no command row, no state change", async () => {
      const before = [await buckets(user), await reservationRow(third.reservationId), await commandCount()];
      await assert.rejects(sysPool.query("SELECT * FROM vynvori_ledger.ledger_command_dispatch(NULL, 'abcdefghijklmnop', $1, 'wf/x')", [third.reservationId]), sqlstate("VY004"), "null user");
      await assert.rejects(sysPool.query("SELECT * FROM vynvori_ledger.ledger_command_dispatch($1, 'short', $2, 'wf/x')", [user, third.reservationId]), sqlstate("VY004"), "short key");
      await assert.rejects(sysPool.query("SELECT * FROM vynvori_ledger.ledger_command_dispatch($1, 'abcdefghijklmnop', $2, 'wf/x')", [randomUUID(), third.reservationId]), sqlstate("VY001"), "unknown user");
      await assert.rejects(sysPool.query("SELECT * FROM vynvori_ledger.ledger_command_dispatch($1, 'abcdefghijklmnop', $2, 'wf/x')", [user, randomUUID()]), sqlstate("VY001"), "unknown reservation");
      await assert.rejects(sysPool.query("SELECT * FROM vynvori_ledger.ledger_command_settle($1, 'abcdefghijklmnop', $2, $3, 'not_delivered', 'x', true, true)", [user, third.reservationId, third.operationId]), sqlstate("VY005"), "evidence the function does not accept");
      assert.deepEqual([await buckets(user), await reservationRow(third.reservationId), await commandCount()], before);
    });
  } finally {
    const leaked: string[] = [];
    try {
      for (const pool of pools) await pool.end().catch(() => undefined);
      await admin.end().catch(() => undefined);
      await dropLedger("commands");
    } finally {
      const cleaner = new Client({ connectionString: (() => { const u = new URL(ledgerTarget.url!); u.pathname = "/postgres"; return u.toString(); })() });
      await cleaner.connect();
      try { for (const role of rolesCreated) { try { await cleaner.query(`DROP ROLE IF EXISTS ${q(role)}`); } catch { leaked.push(role); } } } finally { await cleaner.end().catch(() => undefined); }
      if (leaked.length) { console.error("LEAKED ROLES (drop manually): " + leaked.join(", ")); throw new Error("leaked cluster roles: " + leaked.join(", ")); }
    }
  }
});
