import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { ProductionJobError, getProductionJob, recordRerender, releaseToPartner } from "../src/production-jobs";
import { recordQaDecision, setQaPolicy } from "../src/production-qa";
import { placeHold } from "../src/production-holds";
import { dropProduction, freshProduction, productionPool, productionTarget } from "./production-fixture";
import { SYNTHETIC_STEP_UP_MAX_AGE_SECONDS, jobAwaitingQa, paidState, releaseDeps, renderPair, seedWorld, sha } from "./production-jobs-fixture";

// M5 S6 concurrency (ADR-0031 S6 addendum): the job row lock makes release, re-render and QA approval serialise, so every job ends in one
// consistent state. SYNTHETIC data only. Skips locally (NOT_RUN); counts only when CI `db-integration` runs it. Pool cap: 30 (concurrency).
const skip = productionTarget.skip ? "no PostgreSQL URL (NOT_RUN; counts only in CI db-integration)" : false;
const JOBS = 12;
const withClient = async <T>(pool: Pool, body: (c: PoolClient) => Promise<T>) => { const c = await pool.connect(); try { return await body(c); } finally { c.release(); } };
const codeOf = (r: PromiseSettledResult<unknown>) => (r.status === "rejected" ? (r.reason instanceof ProductionJobError ? r.reason.code : String(r.reason)) : "ok");

test("PostgreSQL race: release vs re-render, duplicate release, and parallel two-person approvals stay consistent", { skip }, async t => {
  const client = await freshProduction("jobs_race");
  const { pool } = await productionPool("jobs_race", "concurrency");
  try {
    const world = await seedWorld(client);
    const deps = releaseDeps();
    const cfg = { stepUpMaxAgeSeconds: SYNTHETIC_STEP_UP_MAX_AGE_SECONDS };
    const approve = async (job: Awaited<ReturnType<typeof jobAwaitingQa>>, actor: string) => {
      const s = (await getProductionJob(client, job.job))!;
      return recordQaDecision(pool, cfg, {
        decisionId: randomUUID(), jobId: job.job, actorUserId: actor, roleSnapshot: "qa_reviewer", stepUpAt: new Date().toISOString(), proofSha256: s.proofSha256!,
        masterSha256: s.masterSha256!, printProfileId: "synthetic-s6", printProfileVersion: "1", compositionVersionId: job.comp.version, sceneSha256: job.comp.sceneSha,
        rights: { outcome: "cleared", storefrontShown: "vynvori" }, decision: "approved", reason: null, evidenceRefs: [],
      });
    };
    const release = (jobId: string, releaseId = randomUUID(), key = "race-" + jobId) => withClient(pool, c => releaseToPartner(c, deps, {
      releaseId, jobId, idempotencyKey: key, partnerRef: "partner-synthetic", actorUserId: world.operator, actorRole: "fulfilment_operator", stepUpAt: new Date().toISOString(),
    }));

    await t.test("release vs re-render on many jobs: exactly one wins per job and the state matches the winner", async () => {
      const jobs = [];
      for (let i = 0; i < JOBS; i++) { const job = await jobAwaitingQa(client, world); await approve(job, world.reviewerA); jobs.push(job); }
      const pairs = await Promise.all(jobs.map(job => renderPair(client, world, job.comp, job.job, sha("race-rr-" + job.job))));
      const results = await Promise.all(jobs.map((job, i) => Promise.allSettled([release(job.job), recordRerender(pool, job.job, pairs[i]!.proof, pairs[i]!.master, null)])));
      for (const [i, [rel, rr]] of results.entries()) {
        const state: string = (await getProductionJob(client, jobs[i]!.job))!.state;
        if (rel.status === "fulfilled") {
          assert.equal(codeOf(rr), "STATE_CONFLICT");
          assert.equal(state, "released_to_partner");
        } else {
          assert.equal(codeOf(rel), "STATE_CONFLICT");
          assert.equal(rr.status === "fulfilled" && rr.value, "awaiting_human_qa");
          assert.equal(state, "awaiting_human_qa");
          assert.equal((await getProductionJob(client, jobs[i]!.job))!.validApprovals, 0, "the stale approval is invalidated");
        }
      }
      assert.equal((await client.query("SELECT count(*)::int AS n FROM vynvori_production.partner_releases r JOIN vynvori_production.production_jobs j ON j.id=r.production_job_id WHERE j.state <> 'released_to_partner'")).rows[0].n, 0);
    });

    await t.test("a hold placed while a release is in flight either lands after the release or blocks it, never in between", async () => {
      for (const scope of ["job", "storefront"] as const) {
        const job = await jobAwaitingQa(client, world); await approve(job, world.reviewerA);
        let placed: Promise<boolean> | undefined;
        const slowDeps = releaseDeps({ state: o => paidState(o) });
        const slow = { ...slowDeps, payments: { async fetchPaymentState(order: string) {
          const target = scope === "job" ? { scope, jobId: job.job } : { scope, storefrontId: "vynvori" };
          placed = placeHold(pool, { holdId: randomUUID(), target, reasonCode: "RACE_HOLD", evidenceRef: "ev", actorUserId: world.operator, actorRole: "administrator" });
          await new Promise(r => setTimeout(r, 150));
          return { kind: "found" as const, value: paidState(order) };
        } } };
        const rel = await withClient(pool, c => releaseToPartner(c, slow, { releaseId: randomUUID(), jobId: job.job, idempotencyKey: "hold-race-" + job.job, partnerRef: "p", actorUserId: world.operator, actorRole: "fulfilment_operator", stepUpAt: new Date().toISOString() }));
        assert.equal(rel.created, true, "the hold waited on the job lock, so the release that checked first completes");
        assert.equal(await placed, true);
        const held = (await client.query("SELECT h.placed_at > r.released_at AS after FROM vynvori_production.production_holds h, vynvori_production.partner_releases r WHERE h.reason_code='RACE_HOLD' AND r.production_job_id=$1 ORDER BY h.placed_at DESC LIMIT 1", [job.job])).rows[0];
        assert.equal(held?.after, true, scope);
        await client.query("SELECT vynvori_production.lift_production_hold(id,$1,'administrator','RACE_LIFT','ev') FROM vynvori_production.production_holds h WHERE h.reason_code='RACE_HOLD' AND NOT EXISTS (SELECT 1 FROM vynvori_production.production_hold_lifts l WHERE l.hold_id=h.id)", [world.operator]);
      }
    });

    await t.test("the same release sent many times at once: one created, the rest replays of it", async () => {
      const job = await jobAwaitingQa(client, world); await approve(job, world.reviewerA);
      const releaseId = randomUUID(), key = "dup-" + job.job;
      const results = await Promise.all(Array.from({ length: 8 }, () => release(job.job, releaseId, key)));
      assert.equal(results.filter(r => r.created).length, 1);
      assert.ok(results.every(r => r.releaseId === releaseId));
      const other = await Promise.allSettled(Array.from({ length: 4 }, () => release(job.job)));
      assert.ok(other.every(r => codeOf(r) === "ALREADY_RELEASED"));
    });

    await t.test("two reviewers approving in parallel under a two-person policy approve the job exactly once", async () => {
      const jobs = [];
      for (let i = 0; i < JOBS; i++) { const job = await jobAwaitingQa(client, world); await setQaPolicy(client, job.job, 2, world.operator); jobs.push(job); }
      await Promise.all(jobs.map(job => Promise.all([approve(job, world.reviewerA), approve(job, world.reviewerB)])));
      for (const job of jobs) {
        assert.equal((await getProductionJob(client, job.job))!.state, "approved_for_print");
        const moves = (await client.query("SELECT count(*)::int AS n FROM vynvori_production.production_job_transitions WHERE production_job_id=$1 AND to_state='approved_for_print'", [job.job])).rows[0].n;
        assert.equal(moves, 1);
      }
    });
  } finally {
    await pool.end();
    await client.end();
    await dropProduction("jobs_race");
  }
});
