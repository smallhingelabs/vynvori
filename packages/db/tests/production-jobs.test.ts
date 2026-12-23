import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PLANE_E_GRAPH } from "@vynvori/contracts/state-machines";
import { applyProductionMigrations, productionMigrationPlan } from "../src/production-migrations";
import {
  ProductionJobError, cancelBeforeRelease, getProductionJob, markException, recordCustomerProofApproval, recordPreflight, recordRerender, releaseToPartner,
  startPreflight,
} from "../src/production-jobs";
import { recordQaDecision, setQaPolicy, type QaDecisionInput } from "../src/production-qa";
import { isJobOnHold, liftHold, placeHold } from "../src/production-holds";
import { dropProduction, freshProduction, productionDatabaseFor, productionPool, productionTarget } from "./production-fixture";
import { H, SYNTHETIC_STEP_UP_MAX_AGE_SECONDS, jobAwaitingQa, paidState, releaseDeps, renderPair, seedWorld, sha, type World } from "./production-jobs-fixture";

// M5 S6 (ADR-0031 S6 addendum): production 0004, the job store, Plane E guards, QA decisions, holds and the release guard.
// Every id, hash, age and amount below is SYNTHETIC. The pure group always runs; the PostgreSQL group skips locally (NOT_RUN) and counts
// only when CI `db-integration` runs it.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const strip = (sql: string) => sql.replace(/--.*$/gm, "");
const noLiterals = (sql: string) => sql.replace(/'(?:[^']|'')*'/g, "''");
const FILE = "0004_production_job_guards.sql";
const UP = () => read(`../production-migrations/${FILE}`);
const DOWN = () => read(`../production-migrations/rollback/0004_production_job_guards.down.sql`);
const DOWN_0005 = () => read("../production-migrations/rollback/0005_partner_access.down.sql"); // M5 S11: above 0004, goes down first
// 0008 (M5 S8) sits above 0004 and goes down before it; it re-applies with it.
const DOWN_0008 = () => read(`../production-migrations/rollback/0008_staff_assertion_nonces.down.sql`);
const ONE = () => read("../production-migrations/0001_production_jobs_intake.sql");
const NEW_TABLES = ["production_job_bindings", "production_qa_policies", "qa_decisions", "qa_approval_invalidations", "customer_proof_approvals", "production_holds", "production_hold_lifts", "partner_releases"];
const COMMANDS = ["apply_production_transition", "start_production_preflight", "record_production_preflight", "record_production_rerender", "record_customer_proof_approval",
  "set_production_qa_policy", "place_production_hold", "lift_production_hold", "record_qa_decision", "mark_production_exception", "cancel_production_job_before_release",
  "lock_production_job_for_release", "release_production_job_to_partner", "lock_production_job"];

test("pure: the SQL edge list is exactly the contract's PLANE_E_GRAPH (G1 in, G2 out of the graph)", () => {
  const body = /CREATE FUNCTION vynvori_production\.plane_e_edge[\s\S]*?\$fn\$;/.exec(UP())![0];
  const sqlEdges = [...body.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map(m => `${m[1]}>${m[2]}`).sort();
  const graphEdges = [...PLANE_E_GRAPH].flatMap(([from, to]) => [...to].map(t => `${from}>${t}`)).sort();
  assert.deepEqual(sqlEdges, graphEdges);
  assert.ok(!sqlEdges.includes("approved_for_print>awaiting_human_qa"), "G2 is guarded by evidence in check_job_update, never a plain edge");
  assert.ok(!sqlEdges.includes("preflight_blocked>production_exception"));
});

test("pure: production 0004 grants nothing, pins search_path, revokes every command from PUBLIC and keeps every guard ENABLE ALWAYS", () => {
  const sql = strip(UP());
  assert.doesNotMatch(noLiterals(sql), /\b(GRANT|CREATE\s+(ROLE|USER|EXTENSION)|OWNER\s+TO|vynvori_ledger|vynvori_commerce|vynvori_support|TRUNCATE\s+vynvori)\b/i);
  assert.doesNotMatch(noLiterals(sql), /\bINSERT\s+INTO\s+vynvori_composition|UPDATE\s+vynvori_composition|DELETE\s+FROM/i, "no seed and no write outside production");
  assert.deepEqual([...sql.matchAll(/CREATE TABLE vynvori_production\.(\w+)/g)].map(m => m[1]), NEW_TABLES);
  assert.equal([...sql.matchAll(/SECURITY DEFINER/g)].length, 15);
  for (const body of sql.split(/CREATE (?:OR REPLACE )?FUNCTION/).slice(1)) assert.match(body, /SET search_path = pg_catalog, pg_temp/);
  for (const fn of COMMANDS) assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION vynvori_production\\.${fn}\\([^)]*\\) FROM PUBLIC`), fn);
  assert.equal([...sql.matchAll(/CREATE TRIGGER/g)].length, 24, "three guards on each of the eight new tables");
  const always = new Set([...sql.matchAll(/ENABLE ALWAYS TRIGGER (\w+)/g)].map(m => m[1]));
  for (const trigger of [...sql.matchAll(/CREATE TRIGGER (\w+)/g)].map(m => m[1])) assert.ok(always.has(trigger), trigger);
  for (const trigger of [...strip(ONE()).matchAll(/CREATE TRIGGER (\w+)/g)].map(m => m[1])) assert.ok(always.has(trigger), `0001 guard ${trigger} becomes ENABLE ALWAYS`);
  assert.doesNotMatch(sql, /interval\s+'\d/i, "no hard-coded age: payment and step-up ages are caller-supplied founder values");
  assert.doesNotMatch(noLiterals(sql).replace(/'vynvori'/g, ""), /'vynvori'/, "no storefront literal");
  assert.match(sql, /IS DISTINCT FROM vynvori_production\.function_owner/);
  assert.doesNotMatch(sql, /current_user::text\s*<>/);
  // The guards name the real writers by exact signature: a same-named overload never passes.
  assert.match(sql, /'vynvori_production\.apply_production_transition\(uuid,text,text,text,uuid,text\)'/);
  assert.match(sql, /'vynvori_production\.cancel_production_jobs_before_release\(text,text\)'/);
});

test("pure: the rollback is one guarded block that refuses on evidence, drops exactly what 0004 created and restores the 0001 bodies", () => {
  const down = strip(DOWN());
  assert.equal([...down.matchAll(/^DO \$rollback\$/gm)].length, 1);
  assert.match(down, /pg_advisory_xact_lock\(742110, 6\)/);
  assert.match(down, /transaction_isolation/);
  assert.match(down, /refusing rollback: a later production migration is still applied/);
  assert.match(down, /refusing rollback: production QA, hold or release evidence exists/);
  assert.doesNotMatch(down, /\b(CASCADE|GRANT|TRUNCATE)\b/i);
  const created = new Set([...strip(UP()).matchAll(/CREATE (?:TABLE|FUNCTION) vynvori_production\.(\w+)/g)].map(m => m[1]));
  const dropped = new Set([...down.matchAll(/DROP (?:TABLE|FUNCTION) vynvori_production\.(\w+)/g)].map(m => m[1]));
  assert.deepEqual([...created].sort(), [...dropped].sort());
  // The three 0001 functions that 0004 replaces come back byte for byte.
  for (const fn of ["check_job_update", "check_transition_insert", "cancel_production_jobs_before_release"]) {
    const original = new RegExp(`CREATE FUNCTION vynvori_production\\.${fn}\\([\\s\\S]*?\\$fn\\$;`).exec(ONE())![0].replace(/^CREATE FUNCTION/, "CREATE OR REPLACE FUNCTION");
    assert.ok(DOWN().includes(original), `${fn} restored from 0001`);
  }
});

test("pure: the plan pins 0004; the job, QA and hold modules never write a table directly and never read the environment", () => {
  const entry = productionMigrationPlan().plan.migrations.find(m => m.file === FILE);
  assert.equal(entry?.sha256, sha(UP()));
  for (const file of ["production-jobs.ts", "production-qa.ts", "production-holds.ts"]) {
    const code = read(`../src/${file}`).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(code, /\b(INSERT\s+INTO|UPDATE\s+vynvori|DELETE\s+FROM)\b/i, file);
    assert.doesNotMatch(code, /process\.env/, file);
  }
});

// ---- PostgreSQL -------------------------------------------------------------------------------------------------------------------------------
const skip = productionTarget.skip ? "no PostgreSQL URL (NOT_RUN; counts only in CI db-integration)" : false;
const refused = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (e: unknown) => e instanceof ProductionJobError && e.code === code, code);
const now = () => new Date().toISOString();

test("PostgreSQL: job store, Plane E guards, QA decisions, holds and the release guard (production 0004)", { skip }, async t => {
  const client = await freshProduction("jobs");
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  const { pool } = await productionPool("jobs", "standard");
  const outsider = "m5_jobs_outsider";
  try {
    await t.test("rollback: up, down, up on an empty store; 0001 cancel restored; journal row removed", async () => {
      const tables = async () => Number((await q(`SELECT count(*) AS n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='vynvori_production' AND c.relname = ANY($1)`, [NEW_TABLES])).rows[0].n);
      assert.equal(await tables(), NEW_TABLES.length);
      await q(DOWN_0008());
      await q(read("../production-migrations/rollback/0006_shipping_rate_tables_batches.down.sql")); // M5 S13 (0006) sits above 0004 and goes down first
      await q(DOWN_0005());
      await q(DOWN());
      assert.equal(await tables(), 0);
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production_migrations.applied WHERE file=$1", [FILE])).rows[0].n, 0);
      const def = String((await q("SELECT pg_get_functiondef('vynvori_production.cancel_production_jobs_before_release(text,text)'::regprocedure) AS d")).rows[0].d);
      assert.doesNotMatch(def, /apply_production_transition/);
      assert.deepEqual((await q("SELECT DISTINCT tgenabled FROM pg_trigger WHERE tgrelid='vynvori_production.production_jobs'::regclass AND NOT tgisinternal")).rows.map(r => r.tgenabled), ["O"]);
      assert.equal((await applyProductionMigrations(client, { database: productionDatabaseFor("jobs"), role: "synthetic", planSha256: productionMigrationPlan().digest })).applied, 4, "0004, 0005, 0006 and 0008 re-apply");
      assert.equal(await tables(), NEW_TABLES.length);
    });

    const world: World = await seedWorld(client);
    const deps = releaseDeps();
    const qa = (job: Awaited<ReturnType<typeof jobAwaitingQa>>, proof: { proofSha: string; masterSha: string }, over: Partial<QaDecisionInput> = {}): QaDecisionInput => ({
      decisionId: randomUUID(), jobId: job.job, actorUserId: world.reviewerA, roleSnapshot: "qa_reviewer", stepUpAt: now(), proofSha256: proof.proofSha, masterSha256: proof.masterSha,
      printProfileId: "synthetic-s6", printProfileVersion: job.comp.profileVersion, compositionVersionId: job.comp.version, sceneSha256: job.comp.sceneSha,
      rights: { outcome: "cleared", storefrontShown: "vynvori" }, decision: "approved", reason: null, evidenceRefs: ["evidence-1"], ...over,
    });
    const hashes = async (job: string) => { const s = (await getProductionJob(client, job))!; return { proofSha: s.proofSha256!, masterSha: s.masterSha256! }; };
    const cfg = { stepUpMaxAgeSeconds: SYNTHETIC_STEP_UP_MAX_AGE_SECONDS };
    const release = (job: string, over: Partial<Parameters<typeof releaseToPartner>[2]> = {}, d = deps) => {
      const input = { releaseId: randomUUID(), jobId: job, idempotencyKey: "release-" + job, partnerRef: "partner-synthetic", actorUserId: world.operator, actorRole: "fulfilment_operator", stepUpAt: now(), ...over };
      return pool.connect().then(async c => { try { return await releaseToPartner(c, d, input); } finally { c.release(); } });
    };
    const approved = async () => {
      const job = await jobAwaitingQa(client, world);
      const r = await recordQaDecision(client, cfg, qa(job, await hashes(job.job)));
      assert.equal(r.jobState, "approved_for_print");
      return job;
    };
    const states = async (job: string) => (await q("SELECT from_state, to_state, command FROM vynvori_production.production_job_transitions WHERE production_job_id=$1 ORDER BY id", [job])).rows;

    await t.test("happy path: intake -> preflight -> QA -> approved -> released, history carries commands; a resend is idempotent", async () => {
      const job = await approved();
      const input = { releaseId: randomUUID(), idempotencyKey: "release-happy-" + job.job };
      const first = await release(job.job, input);
      assert.equal(first.created, true);
      const again = await release(job.job, input);
      assert.deepEqual(again, { releaseId: first.releaseId, created: false });
      await refused(release(job.job, { idempotencyKey: "release-other-" + job.job }), "ALREADY_RELEASED");
      assert.equal((await getProductionJob(client, job.job))!.state, "released_to_partner");
      const history = await states(job.job);
      assert.deepEqual(history.map(r => r.to_state), ["pending_asset_verification", "preflight_pending", "awaiting_human_qa", "approved_for_print", "released_to_partner"]);
      assert.deepEqual(history.slice(1).map(r => r.command), ["start_production_preflight", "record_production_preflight", "record_qa_decision", "release_production_job_to_partner"]);
      const row = (await q("SELECT payment_evidence, rights_evidence, released_by_role FROM vynvori_production.partner_releases WHERE production_job_id=$1", [job.job])).rows[0];
      assert.equal(row.released_by_role, "fulfilment_operator");
      assert.equal(row.payment_evidence.disputeStatus, "none");
      assert.equal(row.rights_evidence.length, 2, "one asset and one font decision");
    });

    await t.test("release denials, in order, each leaving the job approved_for_print", async () => {
      const job = await approved();
      const denied = async (code: string, over: Parameters<typeof release>[1] = {}, d = deps) => {
        await refused(release(job.job, over, d), code);
        assert.equal((await getProductionJob(client, job.job))!.state, "approved_for_print", code);
      };
      await denied("ACTOR_NOT_ALLOWED", { actorRole: "qa_reviewer" });
      await denied("ACTOR_NOT_ALLOWED", { actorUserId: world.owner });
      await denied("STEP_UP_UNCONFIGURED", {}, releaseDeps({ stepUpMaxAgeSeconds: undefined }));
      await denied("STEP_UP_REQUIRED", { stepUpAt: null });
      await denied("STEP_UP_REQUIRED", { stepUpAt: new Date(Date.now() - 3_600_000).toISOString() });
      await denied("PAYMENT_UNVERIFIED", {}, releaseDeps({ payments: undefined }));
      await denied("PAYMENT_UNVERIFIED", {}, { ...deps, payments: { async fetchPaymentState() { return { kind: "unavailable" } as never; } } });
      await denied("PAYMENT_UNVERIFIED", {}, { ...deps, payments: { async fetchPaymentState() { throw new Error("network"); } } });
      await denied("PAYMENT_MAX_AGE_UNCONFIGURED", {}, releaseDeps({ paymentMaxAgeSeconds: undefined }));
      await denied("PAYMENT_STALE", {}, releaseDeps({ state: o => paidState(o, { fetchedAt: new Date(Date.now() - 3_600_000).toISOString() }) }));
      await denied("PAYMENT_UNVERIFIED", {}, releaseDeps({ state: () => paidState("order_someone_else") }));
      await denied("ORDER_CANCELED", {}, releaseDeps({ state: o => paidState(o, { orderCanceled: true }) }));
      await denied("PAYMENT_NOT_CAPTURED", {}, releaseDeps({ state: o => paidState(o, { capturedMinor: 0, captures: [] }) }));
      await denied("PAYMENT_REFUNDED", {}, releaseDeps({ state: o => paidState(o, { refundedMinor: 100, refunds: [{ amountMinor: 100, createdAt: "2026-01-01T00:00:00.000Z", medusaPaymentId: "pay_s6", medusaRefundId: "ref_s6" }] }) }));
      for (const dispute of ["open", "unknown"] as const) await denied("DISPUTE_NOT_CLEAR", {}, releaseDeps({ state: o => paidState(o, { disputeStatus: dispute }) }));
      await denied("PAYMENT_UNVERIFIED", {}, releaseDeps({ state: o => paidState(o, { disputeStatus: "lost" } as never) }));
      await denied("RIGHTS_NOT_APPROVED", {}, releaseDeps({ rights: undefined }));
      await denied("RIGHTS_NOT_APPROVED", {}, { ...deps, rights: { async decide(r) { return { kind: "decided", value: { schemaVersion: "rights-decision.v1", subject: r.subject, storefrontId: r.storefrontId, use: "print", decision: "denied", policyVersion: "p", decidedAt: now() } } as never; } } });
      await denied("RIGHTS_NOT_APPROVED", {}, { ...deps, rights: { async decide() { return { kind: "unavailable" } as never; } } });
      await denied("FLAG_CLOSED", {}, releaseDeps({ printReleaseEnabled: () => false }));
      await denied("FLAG_CLOSED", {}, releaseDeps({ printReleaseEnabled: () => { throw new Error("flag store down"); } }));
      await denied("INPUT_INVALID", { idempotencyKey: "short" });
      assert.equal((await release(job.job)).created, true, "the same job releases once every check passes");
    });

    await t.test("release refuses a job that is not approved (a paid order is not permission to print)", async () => {
      const job = await jobAwaitingQa(client, world);
      await refused(release(job.job), "STATE_CONFLICT");
      await refused(release(randomUUID()), "NOT_FOUND");
    });

    await t.test("holds: job, line item and storefront scopes each block release; a lift releases it; lifts are once only", async () => {
      for (const scope of ["job", "line_item", "storefront"] as const) {
        const job = await approved(), holdId = randomUUID();
        const target = scope === "job" ? { scope, jobId: job.job } : scope === "line_item" ? { scope, medusaOrderId: job.order, medusaLineItemId: "line_1" } : { scope, storefrontId: "vynvori" };
        assert.equal(await placeHold(client, { holdId, target, reasonCode: "SYNTHETIC_HOLD", evidenceRef: "ev-1", actorUserId: world.operator, actorRole: "fulfilment_operator" }), true);
        assert.equal(await placeHold(client, { holdId, target, reasonCode: "SYNTHETIC_HOLD", evidenceRef: "ev-1", actorUserId: world.operator, actorRole: "fulfilment_operator" }), false, "replay");
        assert.equal(await isJobOnHold(client, job.job), true, scope);
        await refused(release(job.job), "ON_HOLD");
        await refused(liftHold(client, { holdId, actorUserId: world.operator, actorRole: "customer", reasonCode: "SYNTHETIC_LIFT", evidenceRef: "ev-2" }), "ACTOR_NOT_ALLOWED");
        assert.equal(await liftHold(client, { holdId, actorUserId: world.operator, actorRole: "administrator", reasonCode: "SYNTHETIC_LIFT", evidenceRef: "ev-2" }), true);
        assert.equal(await liftHold(client, { holdId, actorUserId: world.operator, actorRole: "administrator", reasonCode: "SYNTHETIC_LIFT", evidenceRef: "ev-2" }), false);
        assert.equal(await isJobOnHold(client, job.job), false);
        assert.equal((await release(job.job)).created, true, scope);
      }
      await refused(placeHold(client, { holdId: randomUUID(), target: { scope: "storefront", storefrontId: "vynvori" }, reasonCode: "X_HOLD", evidenceRef: "ev", actorUserId: world.operator, actorRole: "customer" }), "ACTOR_NOT_ALLOWED");
      const sf = randomUUID();
      await placeHold(client, { holdId: sf, target: { scope: "storefront", storefrontId: "vynvori" }, reasonCode: "SF_HOLD", evidenceRef: "ev", actorUserId: world.operator, actorRole: "administrator" });
      await refused(liftHold(client, { holdId: sf, actorUserId: world.owner, actorRole: "administrator", reasonCode: "SF_LIFT", evidenceRef: "ev" }), "ACTOR_NOT_ALLOWED");
      await liftHold(client, { holdId: sf, actorUserId: world.operator, actorRole: "administrator", reasonCode: "SF_LIFT", evidenceRef: "ev" });
    });

    await t.test("QA decisions: bound to the current hashes, role and step-up checked, the owner never reviews, replays are exact", async () => {
      const job = await jobAwaitingQa(client, world), h = await hashes(job.job);
      await refused(recordQaDecision(client, cfg, qa(job, h, { actorUserId: world.owner })), "ACTOR_NOT_ALLOWED");
      await refused(recordQaDecision(client, cfg, qa(job, h, { roleSnapshot: "fulfilment_operator" })), "ACTOR_NOT_ALLOWED");
      await refused(recordQaDecision(client, cfg, qa(job, { ...h, proofSha: H("e") })), "HASH_MISMATCH");
      await refused(recordQaDecision(client, cfg, qa(job, h, { rights: { outcome: "cleared", storefrontShown: "memeskins" } })), "HASH_MISMATCH");
      await refused(recordQaDecision(client, {}, qa(job, h)), "STEP_UP_UNCONFIGURED");
      await refused(recordQaDecision(client, cfg, qa(job, h, { stepUpAt: null })), "STEP_UP_REQUIRED");
      await refused(recordQaDecision(client, cfg, qa(job, h, { reason: "an approval carries no reason" })), "INPUT_INVALID");
      await refused(recordQaDecision(client, cfg, qa(job, h, { rights: { outcome: "not_cleared", storefrontShown: "vynvori" } })), "INPUT_INVALID");
      await refused(recordQaDecision(client, cfg, qa(job, h, { decision: "rejected", reason: null })), "INPUT_INVALID");
      const hold = qa(job, h, { decision: "hold", reason: "needs a closer look", stepUpAt: null });
      assert.equal((await recordQaDecision(client, cfg, hold)).jobState, "awaiting_human_qa");
      assert.equal(await isJobOnHold(client, job.job), true);
      assert.equal((await recordQaDecision(client, cfg, hold)).created, false);
      await refused(recordQaDecision(client, cfg, { ...hold, reason: "different" }), "REPLAY_CONTENT_MISMATCH");
      const rejected = await recordQaDecision(client, cfg, qa(job, h, { actorUserId: world.reviewerB, decision: "rejected", reason: "print defect", stepUpAt: null }));
      assert.equal(rejected.jobState, "production_exception");
      assert.equal((await getProductionJob(client, job.job))!.stateReason, "QA_REJECTED");
      await refused(recordQaDecision(client, cfg, qa(job, h, { actorUserId: world.reviewerB })), "STATE_CONFLICT");
    });

    await t.test("two-person policy: one reviewer twice never counts twice; the policy is set once, before decisions", async () => {
      const job = await jobAwaitingQa(client, world), h = await hashes(job.job);
      await refused(setQaPolicy(client, job.job, 2, world.owner), "ACTOR_NOT_ALLOWED");
      assert.equal(await setQaPolicy(client, job.job, 2, world.operator), true);
      assert.equal(await setQaPolicy(client, job.job, 2, world.operator), false);
      await refused(setQaPolicy(client, job.job, 1, world.operator), "POLICY_ALREADY_SET");
      assert.equal((await recordQaDecision(client, cfg, qa(job, h))).jobState, "awaiting_human_qa");
      await refused(recordQaDecision(client, cfg, qa(job, h)), "INPUT_INVALID");
      assert.equal((await getProductionJob(client, job.job))!.validApprovals, 1);
      assert.equal((await recordQaDecision(client, cfg, qa(job, h, { actorUserId: world.reviewerB, roleSnapshot: "administrator" }))).jobState, "approved_for_print");
      const late = await jobAwaitingQa(client, world);
      await recordQaDecision(client, cfg, qa(late, await hashes(late.job), { decision: "hold", reason: "wait", stepUpAt: null }));
      await refused(setQaPolicy(client, late.job, 2, world.operator), "STATE_CONFLICT");
    });

    await t.test("re-render (D8, G2): approvals invalidated; customer approval of the exact proof; a stale approval never releases", async () => {
      const job = await approved();
      const same = await hashes(job.job);
      const pair = await renderPair(client, world, job.comp, job.job, sha("rerender-" + job.job));
      assert.equal(await recordRerender(client, job.job, pair.proof, pair.master, "rerender-1"), "awaiting_human_qa", "G2 with recorded invalidation");
      const fresh = await hashes(job.job);
      assert.notEqual(fresh.proofSha, same.proofSha);
      assert.equal((await getProductionJob(client, job.job))!.validApprovals, 0);
      await refused(release(job.job), "STATE_CONFLICT");
      // QA asks the customer; only the owner, only the exact current proof.
      assert.equal((await recordQaDecision(client, cfg, qa(job, fresh, { decision: "request_customer_reapproval", reason: "colour changed", stepUpAt: null }))).jobState, "needs_customer_reapproval");
      await refused(recordCustomerProofApproval(client, { approvalId: randomUUID(), jobId: job.job, ownerUserId: world.reviewerA, proofSha256: fresh.proofSha }), "NOT_FOUND");
      await refused(recordCustomerProofApproval(client, { approvalId: randomUUID(), jobId: job.job, ownerUserId: world.owner, proofSha256: same.proofSha }), "PROOF_NOT_CURRENT");
      const approval = { approvalId: randomUUID(), jobId: job.job, ownerUserId: world.owner, proofSha256: fresh.proofSha };
      assert.equal(await recordCustomerProofApproval(client, approval), true);
      assert.equal(await recordCustomerProofApproval(client, approval), false);
      assert.equal((await getProductionJob(client, job.job))!.state, "awaiting_human_qa");
      assert.equal((await recordQaDecision(client, cfg, qa(job, fresh, { actorUserId: world.reviewerB }))).jobState, "approved_for_print");
      assert.equal((await release(job.job)).created, true);
    });

    await t.test("re-render while awaiting QA needs the customer; an identical render changes nothing", async () => {
      const job = await jobAwaitingQa(client, world);
      assert.equal(await recordRerender(client, job.job, job.proof, job.master, null), "unchanged");
      const pair = await renderPair(client, world, job.comp, job.job, sha("rr2-" + job.job));
      assert.equal(await recordRerender(client, job.job, pair.proof, pair.master, null), "needs_customer_reapproval");
      const h = await hashes(job.job);
      await refused(recordQaDecision(client, cfg, qa(job, h)), "STATE_CONFLICT");
      await recordCustomerProofApproval(client, { approvalId: randomUUID(), jobId: job.job, ownerUserId: world.owner, proofSha256: h.proofSha });
      // A second re-render after the customer approved needs a new customer approval before QA can approve.
      const third = await renderPair(client, world, job.comp, job.job, sha("rr3-" + job.job));
      assert.equal(await recordRerender(client, job.job, third.proof, third.master, null), "needs_customer_reapproval");
      await refused(recordCustomerProofApproval(client, { approvalId: randomUUID(), jobId: job.job, ownerUserId: world.owner, proofSha256: h.proofSha }), "PROOF_NOT_CURRENT");
    });

    await t.test("binding: a manifest of another job or an unpaired manifest is refused", async () => {
      const a = await jobAwaitingQa(client, world), b = await jobAwaitingQa(client, world);
      await refused(recordRerender(client, a.job, b.proof, b.master, null), "BINDING_INVALID");
      await refused(recordRerender(client, a.job, a.master, a.proof, null), "BINDING_INVALID");
    });

    await t.test("preflight: blocked needs a reason, blocked has no exception edge (G1 excludes it), retry goes back to pending", async () => {
      const job = randomUUID(), comp = world.approvedComposition;
      await q("SELECT * FROM vynvori_production.intake_production_job($1,$2,'line_1',$3,'vynvori',$4,$5,$6,$7,'synthetic-s6','1')", [job, "order_pf_" + job.slice(0, 8), world.owner, randomUUID(), comp.id, comp.version, comp.sceneSha]);
      await refused(recordPreflight(client, job, { outcome: "passed", reportSha256: H("1"), proofManifestId: randomUUID(), masterManifestId: randomUUID(), evidenceRef: null }), "STATE_CONFLICT");
      await startPreflight(client, job, "assets-ok");
      assert.equal(await recordPreflight(client, job, { outcome: "blocked", reportSha256: H("1"), reason: "LOW_EFFECTIVE_PPI" } as never), "preflight_blocked");
      await refused(markException(client, job, "SYNTHETIC_FAULT", null, "ev"), "STATE_CONFLICT");
      assert.equal(await startPreflight(client, job, "retry"), "preflight_pending");
      assert.equal(await markException(client, job, "RENDER_FAILED", null, "ev-render"), "production_exception");
      assert.equal(await markException(client, job, "SECOND_REASON", world.operator, "ev-2"), "production_exception", "the exception self-loop");
      await refused(cancelBeforeRelease(client, job, "CUSTOMER_REQUEST", null), "STATE_CONFLICT");
    });

    await t.test("G1: every listed state reaches production_exception", async () => {
      const pending = randomUUID(), comp = world.approvedComposition;
      await q("SELECT * FROM vynvori_production.intake_production_job($1,$2,'line_1',$3,'vynvori',$4,$5,$6,$7,'synthetic-s6','1')", [pending, "order_g1_" + pending.slice(0, 8), world.owner, randomUUID(), comp.id, comp.version, comp.sceneSha]);
      assert.equal(await markException(client, pending, "ASSET_MISSING", null, "ev"), "production_exception");
      const awaiting = await jobAwaitingQa(client, world);
      assert.equal(await markException(client, awaiting.job, "SYNTHETIC_FAULT", null, "ev"), "production_exception");
      const approvedJob = await approved();
      assert.equal(await markException(client, approvedJob.job, "SYNTHETIC_FAULT", null, "ev"), "production_exception");
      await refused(markException(client, approvedJob.job, "lowercase", null, "ev"), "INPUT_INVALID");
    });

    await t.test("order cancel: the 0001 bulk cancel now moves every pre-release job through the core; released jobs stay", async () => {
      const a = await jobAwaitingQa(client, world), released = await approved();
      await release(released.job);
      const moved = (await q("SELECT vynvori_production.cancel_production_jobs_before_release($1,'ORDER_CANCELED') AS n", [a.order])).rows[0].n;
      assert.equal(moved, 1);
      assert.equal((await getProductionJob(client, a.job))!.state, "cancelled_before_release");
      assert.equal((await q("SELECT vynvori_production.cancel_production_jobs_before_release($1,'ORDER_CANCELED') AS n", [released.order])).rows[0].n, 0);
      assert.equal((await getProductionJob(client, released.job))!.state, "released_to_partner");
      const single = await approved();
      assert.equal(await cancelBeforeRelease(client, single.job, "CUSTOMER_REQUEST", world.operator), "cancelled_before_release");
      assert.equal(await cancelBeforeRelease(client, single.job, "CUSTOMER_REQUEST", world.operator), "cancelled_before_release");
    });

    await t.test("a job on a draft (unapproved) profile never releases", async () => {
      const job = await jobAwaitingQa(client, world, world.draftComposition);
      assert.equal((await recordQaDecision(client, cfg, qa(job, await hashes(job.job)))).jobState, "approved_for_print");
      await refused(release(job.job), "PROFILE_NOT_APPROVED");
    });

    await t.test("an outsider role with table grants cannot write, cannot execute, and cannot forge with a TEMP trigger", async () => {
      await q(`CREATE ROLE ${outsider} NOLOGIN`);
      await q(`GRANT USAGE ON SCHEMA vynvori_production TO ${outsider}`);
      await q(`GRANT INSERT, UPDATE, DELETE, SELECT ON ALL TABLES IN SCHEMA vynvori_production TO ${outsider}`);
      await q(`GRANT TEMPORARY ON DATABASE ${productionDatabaseFor("jobs")} TO ${outsider}`);
      const job = await approved();
      const as = async (sql: string, values: unknown[] = []) => {
        await q("BEGIN");
        try { await q(`SET LOCAL ROLE ${outsider}`); await q(sql, values); } finally { await q("ROLLBACK"); }
      };
      await assert.rejects(as("UPDATE vynvori_production.production_jobs SET state='released_to_partner' WHERE id=$1", [job.job]));
      await assert.rejects(as("INSERT INTO vynvori_production.partner_releases(id,production_job_id) VALUES(gen_random_uuid(),$1)", [job.job]));
      await assert.rejects(as("INSERT INTO vynvori_production.qa_decisions(id) VALUES(gen_random_uuid())"));
      await assert.rejects(as("DELETE FROM vynvori_production.production_holds"));
      await assert.rejects(as("SELECT vynvori_production.apply_production_transition($1,'released_to_partner',NULL,'x',NULL,NULL)", [job.job]), /permission denied/);
      await assert.rejects(as("SELECT * FROM vynvori_production.release_production_job_to_partner(gen_random_uuid(),$1,'k-12345678','p',gen_random_uuid(),'administrator',now(),300,'{}'::jsonb,300,'[]'::jsonb,true)", [job.job]), /permission denied/);
      await assert.rejects(as(`CREATE TEMP TABLE production_jobs (LIKE vynvori_production.production_jobs); UPDATE vynvori_production.production_jobs SET state='released_to_partner' WHERE id='${job.job}'`));
      assert.equal((await getProductionJob(client, job.job))!.state, "approved_for_print");
    });

    await t.test("owner probes: evidence checks hold even for the owner, in replica mode too; history is immutable; a missing core fails closed", async () => {
      // The migration owner is the trust boundary (as in 0001-0003): its writer check passes, but the evidence checks still refuse.
      const job = await approved();
      await assert.rejects(q("UPDATE vynvori_production.production_jobs SET state='released_to_partner' WHERE id=$1", [job.job]), /needs the release record/);
      await assert.rejects(q("UPDATE vynvori_production.production_jobs SET state='delivered' WHERE id=$1", [job.job]), /illegal transition/);
      await q("BEGIN");
      try {
        await q("SET LOCAL session_replication_role = replica");
        await assert.rejects(q("UPDATE vynvori_production.production_jobs SET state='released_to_partner' WHERE id=$1", [job.job]), /needs the release record/);
      } finally { await q("ROLLBACK"); }
      await assert.rejects(q("UPDATE vynvori_production.qa_decisions SET reason='x'"));
      await assert.rejects(q("TRUNCATE vynvori_production.partner_releases"));
      await q("BEGIN");
      try {
        await q("ALTER FUNCTION vynvori_production.apply_production_transition(uuid,text,text,text,uuid,text) RENAME TO apply_production_transition_gone");
        await assert.rejects(q("UPDATE vynvori_production.production_jobs SET state='released_to_partner' WHERE id=$1", [job.job]));
      } finally { await q("ROLLBACK"); }
    });

    await t.test("rollback refuses once QA, hold or release evidence exists", async () => {
      await q(DOWN_0008()); // M5 S8: no nonce in this store, so 0008 goes down and 0004's own refusal is reachable
      await q(read("../production-migrations/rollback/0006_shipping_rate_tables_batches.down.sql")); // M5 S13: 0006 holds no row here and goes down first
      await q(DOWN_0005()); // M5 S11: 0005 holds no partner rows here; it goes down first so 0004's own refusal is what is tested
      await assert.rejects(q(DOWN()), /refusing rollback: production QA, hold or release evidence exists/);
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production_migrations.applied WHERE file=$1", [FILE])).rows[0].n, 1);
    });
  } finally {
    await pool.end();
    await q(`DROP OWNED BY ${outsider}`).catch(() => undefined);
    await q(`DROP ROLE IF EXISTS ${outsider}`).catch(() => undefined);
    await client.end();
    await dropProduction("jobs");
  }
});
