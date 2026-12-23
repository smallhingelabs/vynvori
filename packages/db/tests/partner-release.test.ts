import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { applyProductionMigrations, productionMigrationPlan } from "../src/production-migrations";
import { getProductionJob, releaseToPartner } from "../src/production-jobs";
import { recordQaDecision } from "../src/production-qa";
import { liftHold, placeHold } from "../src/production-holds";
import {
  PartnerReleaseError, beginPartnerDispatch, consumePartnerArtifactGrant, getPartnerRelease, issuePartnerAccessGrant, listPartnerDispatches,
  listPartnerEvidence, partnerDispatchSendable, recordPartnerDispatchOutcome, recordPartnerEvidence, resolvePartnerDispatch, validatePartnerAccessGrant,
} from "../src/partner-release";
import { dropProduction, freshProduction, productionDatabaseFor, productionPool, productionTarget } from "./production-fixture";
import { SYNTHETIC_STEP_UP_MAX_AGE_SECONDS, jobAwaitingQa, releaseDeps, seedWorld, sha, type World } from "./production-jobs-fixture";

// M5 S11 (ADR-0031 S11 addendum): production 0005, transport attempts, reconciliation, scoped partner grants and partner evidence.
// Every id, hash, TTL and amount below is SYNTHETIC (no founder value). The pure group always runs; the PostgreSQL group skips locally
// (NOT_RUN) and counts only when CI `db-integration` runs it.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const strip = (sql: string) => sql.replace(/--.*$/gm, "");
const noLiterals = (sql: string) => sql.replace(/'(?:[^']|'')*'/g, "''");
const FILE = "0005_partner_access.sql";
const UP = () => read(`../production-migrations/${FILE}`);
const DOWN = () => read("../production-migrations/rollback/0005_partner_access.down.sql");
// 0008 (M5 S8) sits above 0005 and goes down before it; it re-applies with it.
const DOWN_0008 = () => read("../production-migrations/rollback/0008_staff_assertion_nonces.down.sql");
const NEW_TABLES = ["partner_dispatches", "partner_dispatch_outcomes", "partner_dispatch_resolutions", "partner_access_grants", "partner_access_redemptions", "partner_evidence"];
const COMMANDS = ["partner_grant_usable", "begin_partner_dispatch", "record_partner_dispatch_outcome", "resolve_partner_dispatch", "issue_partner_access_grant",
  "validate_partner_access_grant", "consume_partner_artifact_grant", "record_partner_evidence", "partner_release_acknowledged", "partner_dispatch_sendable"];
const SYNTHETIC_GRANT_TTL_SECONDS = 120;

test("pure: production 0005 grants nothing, pins search_path, revokes every function from PUBLIC and keeps every guard ENABLE ALWAYS", () => {
  const sql = strip(UP());
  assert.doesNotMatch(noLiterals(sql), /\b(GRANT|CREATE\s+(ROLE|USER|EXTENSION)|OWNER\s+TO|ALTER\s+FUNCTION|CREATE\s+OR\s+REPLACE|TRUNCATE\s+vynvori)\b/i);
  assert.doesNotMatch(noLiterals(sql), /\b(UPDATE\s+vynvori_\w+\.\w+\s+SET|DELETE\s+FROM)\b/i, "append-only: no command updates or deletes a row");
  assert.doesNotMatch(sql, /apply_production_transition|UPDATE\s+vynvori_production\.production_jobs/i, "evidence and dispatch never move a job");
  assert.doesNotMatch(noLiterals(sql), /INSERT\s+INTO\s+vynvori_(composition|identity|ledger|commerce|support)/i);
  assert.deepEqual([...sql.matchAll(/CREATE TABLE vynvori_production\.(\w+)/g)].map(m => m[1]), NEW_TABLES);
  assert.equal([...sql.matchAll(/SECURITY DEFINER/g)].length, 8);
  assert.equal([...sql.matchAll(/READ_COMMITTED_REQUIRED/g)].length, 6, "every writer refuses a snapshot older than its job lock");
  for (const body of sql.split(/CREATE FUNCTION/).slice(1)) assert.match(body, /SET search_path = pg_catalog, pg_temp/);
  for (const fn of COMMANDS) assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION vynvori_production\\.${fn}\\([^)]*\\) FROM PUBLIC`), fn);
  assert.equal([...sql.matchAll(/CREATE TRIGGER/g)].length, 18, "three guards on each of the six new tables");
  const always = new Set([...sql.matchAll(/ENABLE ALWAYS TRIGGER (\w+)/g)].map(m => m[1]));
  for (const trigger of [...sql.matchAll(/CREATE TRIGGER (\w+)/g)].map(m => m[1])) assert.ok(always.has(trigger), trigger);
  assert.doesNotMatch(sql, /interval\s+'\d|make_interval\(secs => \d/i, "no hard-coded lifetime: the grant TTL is a caller-supplied founder value");
  // Every guard names its writer by exact signature, and every named signature is a function this migration creates.
  const created = new Map([...sql.matchAll(/CREATE FUNCTION vynvori_production\.(\w+)\(([^)]*)\)/g)].map(m => [m[1], m[2]]));
  for (const named of sql.matchAll(/check_production_writer\(([^;]*?)\);/g)) {
    for (const sig of named[1]!.matchAll(/'vynvori_production\.(\w+)\(([^)]*)\)'/g)) {
      const params = created.get(sig[1]!);
      assert.ok(params !== undefined, sig[1]);
      assert.equal(sig[2], params!.split(",").map(p => p.trim().split(/\s+/).slice(1).join(" ")).join(","), `${sig[1]} signature`);
    }
  }
});

test("pure: the rollback is one guarded block that refuses on any row and drops exactly what 0005 created", () => {
  const down = strip(DOWN());
  assert.equal([...down.matchAll(/^DO \$rollback\$/gm)].length, 1);
  assert.match(down, /pg_advisory_xact_lock\(742110, 6\)/);
  assert.match(down, /transaction_isolation/);
  assert.match(down, /refusing rollback: a later production migration is still applied/);
  assert.match(down, /refusing rollback: partner dispatch, grant or evidence rows exist/);
  assert.doesNotMatch(noLiterals(down), /\b(CASCADE|GRANT|TRUNCATE)\b/i);
  const created = new Set([...strip(UP()).matchAll(/CREATE (?:TABLE|FUNCTION) vynvori_production\.(\w+)/g)].map(m => m[1]));
  const dropped = new Set([...down.matchAll(/DROP (?:TABLE|FUNCTION) vynvori_production\.(\w+)/g)].map(m => m[1]));
  assert.deepEqual([...created].sort(), [...dropped].sort());
  for (const table of NEW_TABLES) assert.match(down, new RegExp(`EXISTS \\(SELECT 1 FROM vynvori_production\\.${table}\\)`), `${table} guarded`);
});

test("pure: the plan pins 0005; the partner module never writes a table directly, never reads the environment and never moves a job", () => {
  const entry = productionMigrationPlan().plan.migrations.find(m => m.file === FILE);
  assert.equal(entry?.sha256, sha(UP()));
  const code = read("../src/partner-release.ts").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(code, /\b(INSERT\s+INTO|UPDATE\s+vynvori|DELETE\s+FROM)\b/i);
  assert.doesNotMatch(code, /process\.env/);
  assert.doesNotMatch(code, /apply_production_transition|release_production_job_to_partner|mark_production_exception/);
});

// ---- PostgreSQL -------------------------------------------------------------------------------------------------------------------------------
const skip = productionTarget.skip ? "no PostgreSQL URL (NOT_RUN; counts only in CI db-integration)" : false;
const refused = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (e: unknown) => e instanceof PartnerReleaseError && e.code === code, code);
const now = () => new Date().toISOString();
const tokenHash = () => createHash("sha256").update(randomUUID()).digest("hex");

test("PostgreSQL: partner dispatch, reconciliation, scoped grants and evidence (production 0005)", { skip }, async t => {
  const client = await freshProduction("partner");
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  const { pool } = await productionPool("partner", "standard");
  const outsider = "m5_partner_outsider";
  try {
    await t.test("rollback: up, down, up on an empty store; journal row removed", async () => {
      const tables = async () => Number((await q(`SELECT count(*) AS n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='vynvori_production' AND c.relname = ANY($1)`, [NEW_TABLES])).rows[0].n);
      assert.equal(await tables(), NEW_TABLES.length);
      await q(DOWN_0008()); // M5 S8 (0008) sits above 0006 and goes down first
      await q(read("../production-migrations/rollback/0006_shipping_rate_tables_batches.down.sql")); // M5 S13 (0006) sits above 0005 and goes down first
      await q(DOWN());
      assert.equal(await tables(), 0);
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production_migrations.applied WHERE file=$1", [FILE])).rows[0].n, 0);
      assert.equal((await applyProductionMigrations(client, { database: productionDatabaseFor("partner"), role: "synthetic", planSha256: productionMigrationPlan().digest })).applied, 3, "0005, 0006 and 0008 re-apply");
      assert.equal(await tables(), NEW_TABLES.length);
    });

    const world: World = await seedWorld(client);
    const operator = { actorUserId: world.operator, actorRole: "fulfilment_operator" };
    const cfg = { stepUpMaxAgeSeconds: SYNTHETIC_STEP_UP_MAX_AGE_SECONDS };
    /** A job taken all the way to released_to_partner through the S6 commands (synthetic payment, rights and flag). */
    const released = async () => {
      const job = await jobAwaitingQa(client, world);
      const s = (await getProductionJob(client, job.job))!;
      await recordQaDecision(client, cfg, {
        decisionId: randomUUID(), jobId: job.job, actorUserId: world.reviewerA, roleSnapshot: "qa_reviewer", stepUpAt: now(), proofSha256: s.proofSha256!, masterSha256: s.masterSha256!,
        printProfileId: "synthetic-s6", printProfileVersion: job.comp.profileVersion, compositionVersionId: job.comp.version, sceneSha256: job.comp.sceneSha,
        rights: { outcome: "cleared", storefrontShown: "vynvori" }, decision: "approved", reason: null, evidenceRefs: ["evidence-1"],
      });
      const input = { releaseId: randomUUID(), jobId: job.job, idempotencyKey: "release-" + job.job, partnerRef: "partner-synthetic", actorUserId: world.operator, actorRole: "fulfilment_operator", stepUpAt: now() };
      const c = await pool.connect();
      try {
        const r = await releaseToPartner(c, releaseDeps(), input);
        assert.equal(r.created, true);
        return { ...job, releaseId: r.releaseId, input };
      } finally { c.release(); }
    };
    const snapshot = async (job: string) => ({
      state: (await getProductionJob(client, job))!.state,
      history: Number((await q("SELECT count(*)::int AS n FROM vynvori_production.production_job_transitions WHERE production_job_id=$1", [job])).rows[0].n),
    });

    await t.test("double release is ignored: the same release replays created false and the job stays released", async () => {
      const job = await released();
      const c = await pool.connect();
      try { assert.deepEqual(await releaseToPartner(c, releaseDeps(), job.input), { releaseId: job.releaseId, created: false }); } finally { c.release(); }
      const stored = (await getPartnerRelease(client, job.job))!;
      assert.equal(stored.state, "released_to_partner");
      assert.equal(stored.releaseId, job.releaseId);
      assert.equal(stored.partnerRef, "partner-synthetic");
    });

    await t.test("dispatch: an unknown outcome goes to reconciliation, never a blind resend; a human resolution unlocks the next attempt", async () => {
      const job = await released();
      const before = await snapshot(job.job);
      const first = await beginPartnerDispatch(client, { dispatchId: randomUUID(), jobId: job.job });
      assert.deepEqual([first.attempt, first.created, first.releaseId], [1, true, job.releaseId]);
      assert.equal((await beginPartnerDispatch(client, { dispatchId: first.dispatchId, jobId: job.job })).created, false, "a replayed claim is the same attempt");
      // in flight (no answer yet, or a crash): a second attempt is refused
      await refused(beginPartnerDispatch(client, { dispatchId: randomUUID(), jobId: job.job }), "RECONCILIATION_REQUIRED");
      assert.equal(await recordPartnerDispatchOutcome(client, first.dispatchId, { outcome: "unknown" }), true);
      assert.equal(await recordPartnerDispatchOutcome(client, first.dispatchId, { outcome: "unknown" }), false, "identical replay");
      await refused(recordPartnerDispatchOutcome(client, first.dispatchId, { outcome: "accepted", partnerAckRef: "ack-1" }), "REPLAY_CONTENT_MISMATCH");
      await refused(beginPartnerDispatch(client, { dispatchId: randomUUID(), jobId: job.job }), "RECONCILIATION_REQUIRED");
      // reconciliation: never by the job's owner, never by a non-release role
      await refused(resolvePartnerDispatch(client, { dispatchId: first.dispatchId, resolution: "confirmed_not_received", partnerAckRef: null, actorUserId: world.owner, actorRole: "administrator", evidenceRef: "call-1" }), "ACTOR_NOT_ALLOWED");
      await refused(resolvePartnerDispatch(client, { dispatchId: first.dispatchId, resolution: "confirmed_not_received", partnerAckRef: null, actorUserId: world.reviewerA, actorRole: "qa_reviewer", evidenceRef: "call-1" }), "ACTOR_NOT_ALLOWED");
      const resolution = { dispatchId: first.dispatchId, resolution: "confirmed_not_received" as const, partnerAckRef: null, ...operator, evidenceRef: "partner-call-1" };
      assert.equal(await resolvePartnerDispatch(client, resolution), true);
      assert.equal(await resolvePartnerDispatch(client, resolution), false, "identical replay");
      await refused(resolvePartnerDispatch(client, { ...resolution, evidenceRef: "other" }), "REPLAY_CONTENT_MISMATCH");
      await refused(recordPartnerDispatchOutcome(client, randomUUID(), { outcome: "unknown" }), "NOT_FOUND");
      const second = await beginPartnerDispatch(client, { dispatchId: randomUUID(), jobId: job.job });
      assert.equal(second.attempt, 2);
      assert.equal(await recordPartnerDispatchOutcome(client, second.dispatchId, { outcome: "rejected", rejectionCode: "PARTNER_UNSUPPORTED" }), true);
      await refused(resolvePartnerDispatch(client, { ...resolution, dispatchId: second.dispatchId }), "NOTHING_TO_RECONCILE");
      const third = await beginPartnerDispatch(client, { dispatchId: randomUUID(), jobId: job.job });
      assert.equal(third.attempt, 3, "a partner rejection is a known answer: a new, deliberate attempt may follow");
      assert.equal(await recordPartnerDispatchOutcome(client, third.dispatchId, { outcome: "accepted", partnerAckRef: "ack-3" }), true);
      await refused(beginPartnerDispatch(client, { dispatchId: randomUUID(), jobId: job.job }), "ALREADY_ACCEPTED");
      await refused(resolvePartnerDispatch(client, { ...resolution, dispatchId: third.dispatchId }), "NOTHING_TO_RECONCILE");
      assert.deepEqual((await listPartnerDispatches(client, job.job)).map(d => [d.attempt, d.outcome, d.resolution]),
        [[1, "unknown", "confirmed_not_received"], [2, "rejected", null], [3, "accepted", null]]);
      assert.deepEqual(await snapshot(job.job), before, "dispatch, outcomes and reconciliation never change the job");
    });

    await t.test("dispatch: a crash with no answer can be confirmed received; a late transport answer after resolution is stored and still blocks a resend", async () => {
      const job = await released();
      const first = await beginPartnerDispatch(client, { dispatchId: randomUUID(), jobId: job.job });
      assert.equal(await resolvePartnerDispatch(client, { dispatchId: first.dispatchId, resolution: "confirmed_received", partnerAckRef: "ack-phone", ...operator, evidenceRef: "partner-email-7" }), true);
      assert.equal(await recordPartnerDispatchOutcome(client, first.dispatchId, { outcome: "accepted", partnerAckRef: "ack-late" }), true, "a late answer is kept, never lost");
      await refused(beginPartnerDispatch(client, { dispatchId: randomUUID(), jobId: job.job }), "ALREADY_ACCEPTED");
    });

    await t.test("dispatch: a late acceptance or an acknowledgement on any attempt blocks a resend; the pre-send re-check sees holds", async () => {
      const job = await released();
      const first = await beginPartnerDispatch(client, { dispatchId: randomUUID(), jobId: job.job });
      assert.equal(await partnerDispatchSendable(client, first.dispatchId), true);
      const holdId = randomUUID();
      await placeHold(client, { holdId, target: { scope: "job", jobId: job.job }, reasonCode: "IP_COMPLAINT", evidenceRef: "case-9", ...operator });
      assert.equal(await partnerDispatchSendable(client, first.dispatchId), false, "a hold placed after the claim withholds the send");
      await liftHold(client, { holdId, ...operator, reasonCode: "RESOLVED", evidenceRef: "case-9-closed" });
      assert.equal(await partnerDispatchSendable(client, first.dispatchId), true);
      assert.equal(await recordPartnerDispatchOutcome(client, first.dispatchId, { outcome: "unknown" }), true);
      assert.equal(await partnerDispatchSendable(client, first.dispatchId), false, "an answered attempt is never sent again");
      assert.equal(await resolvePartnerDispatch(client, { dispatchId: first.dispatchId, resolution: "confirmed_not_received", partnerAckRef: null, ...operator, evidenceRef: "call-9" }), true);
      const second = await beginPartnerDispatch(client, { dispatchId: randomUUID(), jobId: job.job });
      assert.equal(await partnerDispatchSendable(client, first.dispatchId), false, "only the latest attempt is sendable");
      // The partner turns out to have had the release after all: an acknowledgement recorded as evidence.
      await recordPartnerEvidence(client, { evidenceId: randomUUID(), jobId: job.job, kind: "acknowledgement", evidenceRef: "partner-email-9", evidenceSha256: null, source: "staff", ...operator });
      assert.equal(await partnerDispatchSendable(client, second.dispatchId), false, "an acknowledgement withholds the pending send");
      await refused(resolvePartnerDispatch(client, { dispatchId: second.dispatchId, resolution: "confirmed_not_received", partnerAckRef: null, ...operator, evidenceRef: "call-10" }), "ALREADY_ACCEPTED");
      assert.equal(await resolvePartnerDispatch(client, { dispatchId: second.dispatchId, resolution: "confirmed_received", partnerAckRef: "ack-9", ...operator, evidenceRef: "partner-email-9" }), true);
      await refused(beginPartnerDispatch(client, { dispatchId: randomUUID(), jobId: job.job }), "ALREADY_ACCEPTED");
      assert.equal(await partnerDispatchSendable(client, randomUUID()), false);
    });

    await t.test("writers refuse a snapshot older than the job lock (REPEATABLE READ)", async () => {
      const job = await released();
      await q("BEGIN ISOLATION LEVEL REPEATABLE READ");
      try { await refused(beginPartnerDispatch(client, { dispatchId: randomUUID(), jobId: job.job }), "READ_COMMITTED_REQUIRED"); } finally { await q("ROLLBACK"); }
      await q("BEGIN ISOLATION LEVEL SERIALIZABLE");
      try { await refused(issuePartnerAccessGrant(client, { grantId: randomUUID(), tokenHash: tokenHash(), jobId: job.job, purpose: "artifact", ...operator, ttlSeconds: SYNTHETIC_GRANT_TTL_SECONDS }), "READ_COMMITTED_REQUIRED"); } finally { await q("ROLLBACK"); }
      assert.equal((await beginPartnerDispatch(client, { dispatchId: randomUUID(), jobId: job.job })).attempt, 1, "nothing was written");
    });

    await t.test("dispatch: unreleased, unknown and held jobs are refused", async () => {
      const waiting = await jobAwaitingQa(client, world);
      await refused(beginPartnerDispatch(client, { dispatchId: randomUUID(), jobId: waiting.job }), "NOT_FOUND");
      await refused(beginPartnerDispatch(client, { dispatchId: randomUUID(), jobId: randomUUID() }), "NOT_FOUND");
      const job = await released();
      const holdId = randomUUID();
      await placeHold(client, { holdId, target: { scope: "job", jobId: job.job }, reasonCode: "IP_COMPLAINT", evidenceRef: "case-1", ...operator });
      await refused(beginPartnerDispatch(client, { dispatchId: randomUUID(), jobId: job.job }), "ON_HOLD");
      await liftHold(client, { holdId, ...operator, reasonCode: "RESOLVED", evidenceRef: "case-1-closed" });
      assert.equal((await beginPartnerDispatch(client, { dispatchId: randomUUID(), jobId: job.job })).attempt, 1);
    });

    await t.test("grants: one job, one purpose, single use, expiring; unset TTL and wrong actors refused", async () => {
      const job = await released(), other = await released();
      const issue = (over: Partial<Parameters<typeof issuePartnerAccessGrant>[1]> = {}) => issuePartnerAccessGrant(client, {
        grantId: randomUUID(), tokenHash: tokenHash(), jobId: job.job, purpose: "artifact", ...operator, ttlSeconds: SYNTHETIC_GRANT_TTL_SECONDS, ...over,
      });
      await refused(issue({ ttlSeconds: null }), "GRANT_TTL_UNCONFIGURED");
      await refused(issue({ ttlSeconds: 0 }), "GRANT_TTL_UNCONFIGURED");
      await assert.rejects(q("SELECT * FROM vynvori_production.issue_partner_access_grant(gen_random_uuid(),$1,$2,'artifact',$3,'administrator',NULL)", [tokenHash(), job.job, world.operator]), /GRANT_TTL_UNCONFIGURED/);
      await refused(issue({ actorUserId: world.owner, actorRole: "administrator" }), "ACTOR_NOT_ALLOWED");
      await refused(issue({ actorUserId: world.reviewerA, actorRole: "qa_reviewer" }), "ACTOR_NOT_ALLOWED");
      await refused(issue({ jobId: (await jobAwaitingQa(client, world)).job }), "NOT_FOUND");
      const hash = tokenHash();
      const issued = await issue({ tokenHash: hash });
      assert.ok(issued.expiresAt.getTime() > Date.now());
      const valid = (await validatePartnerAccessGrant(client, hash, job.job, "artifact"))!;
      assert.deepEqual(Object.keys(valid).sort(), ["masterBytes", "masterSha256", "releaseId"], "the grant reveals the released master's hash and size only");
      const stored = (await getPartnerRelease(client, job.job))!;
      assert.equal(valid.masterSha256, stored.printMasterSha256);
      assert.notEqual(valid.masterSha256, stored.proofSha256, "never the proof");
      // the grant covers one job and one purpose
      assert.equal(await validatePartnerAccessGrant(client, hash, other.job, "artifact"), null);
      assert.equal(await consumePartnerArtifactGrant(client, hash, other.job), null, "an unrelated job is unreachable");
      assert.equal(await validatePartnerAccessGrant(client, hash, job.job, "evidence"), null);
      assert.equal(await validatePartnerAccessGrant(client, tokenHash(), job.job, "artifact"), null);
      // single use, one winner under concurrency
      const winners = (await Promise.all(Array.from({ length: 5 }, () => consumePartnerArtifactGrant(pool, hash, job.job)))).filter(Boolean);
      assert.equal(winners.length, 1);
      assert.equal(await validatePartnerAccessGrant(client, hash, job.job, "artifact"), null);
      assert.equal(await consumePartnerArtifactGrant(client, hash, job.job), null);
      // expiry on the database clock
      const short = tokenHash();
      await issue({ tokenHash: short, ttlSeconds: 1 });
      await new Promise(resolve => setTimeout(resolve, 1300));
      assert.equal(await validatePartnerAccessGrant(client, short, job.job, "artifact"), null);
      assert.equal(await consumePartnerArtifactGrant(client, short, job.job), null);
      // the stored row holds the hash, never a raw token
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production.partner_access_grants WHERE token_hash !~ '^[a-f0-9]{64}$'")).rows[0].n, 0);
    });

    await t.test("grants: a hold blocks artifact access at issue and at redemption; evidence grants still work", async () => {
      const job = await released();
      const hash = tokenHash();
      await issuePartnerAccessGrant(client, { grantId: randomUUID(), tokenHash: hash, jobId: job.job, purpose: "artifact", ...operator, ttlSeconds: SYNTHETIC_GRANT_TTL_SECONDS });
      const holdId = randomUUID();
      await placeHold(client, { holdId, target: { scope: "storefront", storefrontId: "vynvori" }, reasonCode: "IP_COMPLAINT", evidenceRef: "case-2", ...operator });
      try {
        assert.equal(await validatePartnerAccessGrant(client, hash, job.job, "artifact"), null);
        assert.equal(await consumePartnerArtifactGrant(client, hash, job.job), null);
        await refused(issuePartnerAccessGrant(client, { grantId: randomUUID(), tokenHash: tokenHash(), jobId: job.job, purpose: "artifact", ...operator, ttlSeconds: SYNTHETIC_GRANT_TTL_SECONDS }), "ON_HOLD");
        const evidenceHash = tokenHash();
        await issuePartnerAccessGrant(client, { grantId: randomUUID(), tokenHash: evidenceHash, jobId: job.job, purpose: "evidence", ...operator, ttlSeconds: SYNTHETIC_GRANT_TTL_SECONDS });
        assert.ok(await validatePartnerAccessGrant(client, evidenceHash, job.job, "evidence"));
      } finally {
        await liftHold(client, { holdId, ...operator, reasonCode: "RESOLVED", evidenceRef: "case-2-closed" });
      }
      assert.ok(await consumePartnerArtifactGrant(client, hash, job.job), "the unspent grant works again once the hold is lifted");
    });

    await t.test("evidence: events never change the job; a partner submission spends its grant; replays converge", async () => {
      const job = await released();
      const before = await snapshot(job.job);
      const staff = await recordPartnerEvidence(client, { evidenceId: randomUUID(), jobId: job.job, kind: "inspection", evidenceRef: "inspect-1", evidenceSha256: null, source: "staff", ...operator });
      assert.equal(staff.created, true);
      await refused(recordPartnerEvidence(client, { evidenceId: randomUUID(), jobId: job.job, kind: "inspection", evidenceRef: "inspect-2", evidenceSha256: null, source: "staff", actorUserId: world.owner, actorRole: "administrator" }), "ACTOR_NOT_ALLOWED");
      await refused(recordPartnerEvidence(client, { evidenceId: randomUUID(), jobId: job.job, kind: "printed_proof_photo", evidenceRef: "photo-0", evidenceSha256: null, source: "staff", ...operator }), "INPUT_INVALID");
      await assert.rejects(q("SELECT * FROM vynvori_production.record_partner_evidence(gen_random_uuid(),$1,'printed_proof_photo','photo-x',NULL,$2,'administrator',NULL)", [job.job, world.operator]), /partner_evidence_photo/);
      const hash = tokenHash();
      await issuePartnerAccessGrant(client, { grantId: randomUUID(), tokenHash: hash, jobId: job.job, purpose: "evidence", ...operator, ttlSeconds: SYNTHETIC_GRANT_TTL_SECONDS });
      const evidence = { evidenceId: randomUUID(), jobId: job.job, kind: "printed_proof_photo" as const, evidenceRef: "photo-1", evidenceSha256: sha("synthetic-photo"), source: "partner_grant" as const, tokenHash: hash };
      assert.equal((await recordPartnerEvidence(client, evidence)).created, true);
      assert.equal((await recordPartnerEvidence(client, evidence)).created, false, "identical replay converges without a second grant");
      await refused(recordPartnerEvidence(client, { ...evidence, evidenceRef: "photo-other" }), "REPLAY_CONTENT_MISMATCH");
      await refused(recordPartnerEvidence(client, { ...evidence, evidenceId: randomUUID() }), "NOT_FOUND"); // the grant is spent
      // an artifact grant is not an evidence grant, and an evidence grant for one job does not reach another
      const artifactHash = tokenHash();
      await issuePartnerAccessGrant(client, { grantId: randomUUID(), tokenHash: artifactHash, jobId: job.job, purpose: "artifact", ...operator, ttlSeconds: SYNTHETIC_GRANT_TTL_SECONDS });
      await refused(recordPartnerEvidence(client, { ...evidence, evidenceId: randomUUID(), tokenHash: artifactHash }), "NOT_FOUND");
      const other = await released(), otherHash = tokenHash();
      await issuePartnerAccessGrant(client, { grantId: randomUUID(), tokenHash: otherHash, jobId: other.job, purpose: "evidence", ...operator, ttlSeconds: SYNTHETIC_GRANT_TTL_SECONDS });
      await refused(recordPartnerEvidence(client, { ...evidence, evidenceId: randomUUID(), tokenHash: otherHash }), "NOT_FOUND");
      for (const kind of ["acknowledgement", "packing", "courier_handoff"] as const) {
        await recordPartnerEvidence(client, { evidenceId: randomUUID(), jobId: job.job, kind, evidenceRef: `${kind}-1`, evidenceSha256: null, source: "staff", ...operator });
      }
      assert.deepEqual((await listPartnerEvidence(client, job.job)).map(e => e.kind), ["inspection", "printed_proof_photo", "acknowledgement", "packing", "courier_handoff"]);
      assert.deepEqual(await snapshot(job.job), before, "acknowledgement and evidence are events, never job states");
      // no evidence before a release exists
      await refused(recordPartnerEvidence(client, { evidenceId: randomUUID(), jobId: (await jobAwaitingQa(client, world)).job, kind: "inspection", evidenceRef: "x-1", evidenceSha256: null, source: "staff", ...operator }), "NOT_FOUND");
    });

    await t.test("an outsider role with table grants cannot write, cannot execute, cannot redeem; owner writes outside the commands are refused", async () => {
      await q(`CREATE ROLE ${outsider} NOLOGIN`);
      await q(`GRANT USAGE ON SCHEMA vynvori_production TO ${outsider}`);
      await q(`GRANT INSERT, UPDATE, DELETE, SELECT ON ALL TABLES IN SCHEMA vynvori_production TO ${outsider}`);
      const job = await released();
      const as = async (sql: string, values: unknown[] = []) => {
        await q("BEGIN");
        try { await q(`SET LOCAL ROLE ${outsider}`); await q(sql, values); } finally { await q("ROLLBACK"); }
      };
      await assert.rejects(as("INSERT INTO vynvori_production.partner_dispatches(id,release_id,production_job_id,attempt) VALUES(gen_random_uuid(),$1,$2,9)", [job.releaseId, job.job]), /only its production command/);
      await assert.rejects(as("INSERT INTO vynvori_production.partner_access_grants(grant_id,token_hash,production_job_id,release_id,partner_ref,purpose,issued_by,issued_by_role,expires_at) VALUES(gen_random_uuid(),$1,$2,$3,'partner-synthetic','artifact',$4,'administrator',now()+interval '1 day')", [tokenHash(), job.job, job.releaseId, world.operator]), /only its production command/);
      await assert.rejects(as("INSERT INTO vynvori_production.partner_evidence(id,production_job_id,release_id,kind,source,actor_user_id,actor_role,evidence_ref) VALUES(gen_random_uuid(),$1,$2,'packing','staff',$3,'administrator','x')", [job.job, job.releaseId, world.operator]), /only its production command/);
      await assert.rejects(as("SELECT * FROM vynvori_production.consume_partner_artifact_grant($1,$2)", [tokenHash(), job.job]), /permission denied/);
      await assert.rejects(as("SELECT * FROM vynvori_production.begin_partner_dispatch(gen_random_uuid(),$1)", [job.job]), /permission denied/);
      await assert.rejects(as("SELECT * FROM vynvori_production.partner_grant_usable($1,$2,'artifact')", [tokenHash(), job.job]), /permission denied/);
      // The migration owner is the trust boundary (as in 0001 to 0004): it owns the commands, so its INSERT passes the writer check until
      // the rollout re-owns them to a NOLOGIN role. It still cannot update, delete or truncate, also in replica mode.
      await recordPartnerEvidence(client, { evidenceId: randomUUID(), jobId: job.job, kind: "packing", evidenceRef: "pack-1", evidenceSha256: null, source: "staff", ...operator });
      await q("BEGIN");
      try {
        await q("SET LOCAL session_replication_role = replica");
        await assert.rejects(q("UPDATE vynvori_production.partner_evidence SET evidence_ref='forged'"));
      } finally { await q("ROLLBACK"); }
      await assert.rejects(q("DELETE FROM vynvori_production.partner_evidence"));
      await assert.rejects(q("TRUNCATE vynvori_production.partner_access_redemptions"));
      const enabled = (await q(`SELECT DISTINCT t.tgenabled FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
                                WHERE n.nspname='vynvori_production' AND c.relname = ANY($1) AND NOT t.tgisinternal`, [NEW_TABLES])).rows.map(r => r.tgenabled);
      assert.deepEqual(enabled, ["A"], "every 0005 guard is ENABLE ALWAYS");
      // a missing command fails closed
      await q("BEGIN");
      try {
        await q("ALTER FUNCTION vynvori_production.record_partner_evidence(uuid,uuid,text,text,text,uuid,text,text) RENAME TO record_partner_evidence_gone");
        await assert.rejects(q("SELECT * FROM vynvori_production.record_partner_evidence_gone(gen_random_uuid(),$1,'packing','pack-2',NULL,$2,'administrator',NULL)", [job.job, world.operator]), /only its production command/);
      } finally { await q("ROLLBACK"); }
    });

    await t.test("rollback refuses once dispatch, grant or evidence rows exist", async () => {
      await q(DOWN_0008()); // M5 S8: no nonce here, so 0008 goes down and 0005's own refusal is reachable
      await q(read("../production-migrations/rollback/0006_shipping_rate_tables_batches.down.sql")); // M5 S13: 0006 holds no row here and goes down first
      await assert.rejects(q(DOWN()), /refusing rollback: partner dispatch, grant or evidence rows exist/);
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production_migrations.applied WHERE file=$1", [FILE])).rows[0].n, 1);
    });
  } finally {
    await pool.end();
    await q(`DROP OWNED BY ${outsider}`).catch(() => undefined);
    await q(`DROP ROLE IF EXISTS ${outsider}`).catch(() => undefined);
    await client.end();
    await dropProduction("partner");
  }
});
