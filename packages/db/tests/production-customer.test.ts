import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { approveCustomerProof, readCustomerOrderJobs } from "../src/production-customer";
import { getProductionJob, recordRerender } from "../src/production-jobs";
import { recordQaDecision, type QaDecisionInput } from "../src/production-qa";
import { placeHold } from "../src/production-holds";
import { dropProduction, freshProduction, productionTarget } from "./production-fixture";
import { SYNTHETIC_STEP_UP_MAX_AGE_SECONDS, jobAwaitingQa, renderPair, seedWorld, sha } from "./production-jobs-fixture";

// M5 S10 (ADR-0031 S10 addendum): the owner-scoped customer reads and the hash-bound customer approval. Every id and hash is SYNTHETIC. The pure group always
// runs; the PostgreSQL group skips locally (NOT_RUN) and counts only when CI `db-integration` runs it.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const code = (path: string) => read(path).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

test("pure: the customer module only reads, never writes a table, never reads the environment and selects no master, staff or evidence column", () => {
  const source = code("../src/production-customer.ts");
  assert.doesNotMatch(source, /\b(INSERT\s+INTO|UPDATE\s+vynvori|DELETE\s+FROM|TRUNCATE)\b/i);
  assert.doesNotMatch(source, /process\.env/);
  assert.doesNotMatch(source, /print_master|master_sha256|master_manifest_id|partner_releases|qa_decisions|actor_user_id|evidence/i);
  assert.match(source, /j\.owner_user_id = \$1 AND j\.medusa_order_id = \$2 AND j\.storefront_id = \$3/, "scoped by owner, order and brand");
  assert.match(source, /j\.state = 'needs_customer_reapproval' AND m\.render_state = 'rendered' AND m\.output_variant = 'qa_proof'/, "a proof is only ever exposed while the customer owes an approval");
});

test("pure: only the gated production runtime imports the customer database module, and no other apps/ file imports a production database module", () => {
  const root = new URL("../../../apps", import.meta.url).pathname;
  const walk = (dir: string): string[] => readdirSync(dir).flatMap(name => {
    if (name === "node_modules" || name === ".next") return [];
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : /\.(ts|tsx|mjs)$/.test(name) ? [full] : [];
  });
  const files = walk(root).filter(file => !relative(root, file).startsWith("web/tests/"));
  const customer = files.filter(file => /@vynvori\/db\/production-customer/.test(readFileSync(file, "utf8"))).map(file => relative(root, file));
  assert.deepEqual(customer, ["web/src/server/production-runtime.ts"], "only the S10 gated composition root imports it");
  const others = files.filter(file => /@vynvori\/db\/production(?!-customer)/.test(readFileSync(file, "utf8")) && !/web\/src\/server\/production-[a-z-]*runtime\.ts$/.test(file)).map(file => relative(root, file));
  assert.deepEqual(others, [], "no other apps/ file imports a production database module");
});

test("pure: bad input is an empty read or a typed outcome, never a database call", async () => {
  const never = { query: async () => { throw new Error("must not be called"); } };
  const ok = { ownerUserId: randomUUID(), medusaOrderId: "order_01", storefrontId: "vynvori" };
  assert.deepEqual(await readCustomerOrderJobs(never, { ...ok, ownerUserId: "not-a-uuid" }), []);
  assert.deepEqual(await readCustomerOrderJobs(never, { ...ok, medusaOrderId: "order 01;--" }), []);
  assert.deepEqual(await readCustomerOrderJobs(never, { ...ok, storefrontId: "Vynvori" }), []);
  const approval = { approvalId: randomUUID(), jobId: randomUUID(), ownerUserId: randomUUID(), proofSha256: "a".repeat(64) };
  assert.deepEqual(await approveCustomerProof(never, { ...approval, jobId: "x" }), { ok: false, code: "NOT_FOUND" });
  assert.deepEqual(await approveCustomerProof(never, { ...approval, proofSha256: "A".repeat(64) }), { ok: false, code: "INVALID" });
  await assert.rejects(approveCustomerProof({ query: async () => { throw Object.assign(new Error("db down"), { code: "08006" }); } }, approval), /db down/, "an unknown failure is rethrown, never mapped to a guess");
});

// ---- PostgreSQL -------------------------------------------------------------------------------------------------------------------------------
const skip = productionTarget.skip ? "no PostgreSQL URL (NOT_RUN; counts only in CI db-integration)" : false;
const now = () => new Date().toISOString();

test("PostgreSQL: owner-scoped customer reads and hash-bound approval (production 0004)", { skip }, async t => {
  const client = await freshProduction("customer");
  try {
    const world = await seedWorld(client);
    const cfg = { stepUpMaxAgeSeconds: SYNTHETIC_STEP_UP_MAX_AGE_SECONDS };
    const qa = (job: Awaited<ReturnType<typeof jobAwaitingQa>>, proofSha: string, masterSha: string, over: Partial<QaDecisionInput> = {}): QaDecisionInput => ({
      decisionId: randomUUID(), jobId: job.job, actorUserId: world.reviewerA, roleSnapshot: "qa_reviewer", stepUpAt: now(), proofSha256: proofSha, masterSha256: masterSha,
      printProfileId: "synthetic-s6", printProfileVersion: job.comp.profileVersion, compositionVersionId: job.comp.version, sceneSha256: job.comp.sceneSha,
      rights: { outcome: "cleared", storefrontShown: "vynvori" }, decision: "approved", reason: null, evidenceRefs: ["evidence-1"], ...over,
    });
    const hashes = async (job: string) => { const s = (await getProductionJob(client, job))!; return { proofSha: s.proofSha256!, masterSha: s.masterSha256! }; };
    // A job that waits for the customer: a changed proof while awaiting QA.
    const reapproval = async () => {
      const job = await jobAwaitingQa(client, world);
      const pair = await renderPair(client, world, job.comp, job.job, sha("s10-rerender-" + job.job));
      assert.equal(await recordRerender(client, job.job, pair.proof, pair.master, null), "needs_customer_reapproval");
      return { job, pair, hash: await hashes(job.job) };
    };
    const ask = (order: string, over: Partial<Parameters<typeof readCustomerOrderJobs>[1]> = {}) => readCustomerOrderJobs(client, { ownerUserId: world.owner, medusaOrderId: order, storefrontId: "vynvori", ...over });

    await t.test("an order with a changed proof shows the proof only to its owner on its own storefront, and only while the customer owes an approval", async () => {
      const { job, pair, hash } = await reapproval();
      const [row] = await ask(job.order);
      assert.equal(row?.state, "needs_customer_reapproval");
      assert.equal(row?.proofManifestId, pair.proof);
      assert.equal(row?.proofSha256, hash.proofSha);
      assert.equal(row?.humanQaApproved, false);
      assert.match(row?.stateAt ?? "", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      assert.deepEqual(Object.keys(row ?? {}).sort(), ["humanQaApproved", "jobId", "medusaLineItemId", "onHold", "proofManifestId", "proofSha256", "state", "stateAt", "storefrontId"]);
      assert.deepEqual(await ask(job.order, { ownerUserId: world.reviewerA }), [], "another customer");
      assert.deepEqual(await ask(job.order, { storefrontId: "memeskins" }), [], "another brand");
      assert.deepEqual(await ask("order_does_not_exist"), []);
      // A job that is not waiting for the customer never exposes a proof.
      const other = await jobAwaitingQa(client, world);
      const [waiting] = await ask(other.order);
      assert.equal(waiting?.state, "awaiting_human_qa");
      assert.equal(waiting?.proofManifestId, null);
      assert.equal(waiting?.proofSha256, null);
    });

    await t.test("approval: the owner and the exact current proof only; a stale hash, a foreign owner and a replay with other content are refused; an exact replay is idempotent", async () => {
      const { job, hash } = await reapproval();
      const approvalId = randomUUID();
      assert.deepEqual(await approveCustomerProof(client, { approvalId: randomUUID(), jobId: job.job, ownerUserId: world.reviewerA, proofSha256: hash.proofSha }), { ok: false, code: "NOT_FOUND" });
      assert.deepEqual(await approveCustomerProof(client, { approvalId: randomUUID(), jobId: job.job, ownerUserId: world.owner, proofSha256: sha("not the proof") }), { ok: false, code: "PROOF_NOT_CURRENT" });
      assert.deepEqual(await approveCustomerProof(client, { approvalId, jobId: job.job, ownerUserId: world.owner, proofSha256: hash.proofSha }), { ok: true, recorded: true });
      assert.deepEqual(await approveCustomerProof(client, { approvalId, jobId: job.job, ownerUserId: world.owner, proofSha256: hash.proofSha }), { ok: true, recorded: false });
      assert.deepEqual(await approveCustomerProof(client, { approvalId, jobId: job.job, ownerUserId: world.owner, proofSha256: sha("other") }), { ok: false, code: "IDEMPOTENCY_CONFLICT" });
      assert.equal((await getProductionJob(client, job.job))!.state, "awaiting_human_qa", "the customer's approval is not QA: the job goes back to human review, never to print");
      // Once the job moved on, no new approval is possible (the same NOT_FOUND as a foreign job).
      assert.deepEqual(await approveCustomerProof(client, { approvalId: randomUUID(), jobId: job.job, ownerUserId: world.owner, proofSha256: hash.proofSha }), { ok: false, code: "NOT_FOUND" });
      const [row] = await ask(job.order);
      assert.equal(row?.state, "awaiting_human_qa");
      assert.equal(row?.proofManifestId, null);
    });

    await t.test("a re-render after the customer was asked replaces the proof: the old hash can no longer be approved", async () => {
      const { job, hash: first } = await reapproval();
      const pair = await renderPair(client, world, job.comp, job.job, sha("s10-rerender-2-" + job.job));
      assert.equal(await recordRerender(client, job.job, pair.proof, pair.master, null), "rebound");
      const second = await hashes(job.job);
      assert.notEqual(second.proofSha, first.proofSha);
      assert.deepEqual(await approveCustomerProof(client, { approvalId: randomUUID(), jobId: job.job, ownerUserId: world.owner, proofSha256: first.proofSha }), { ok: false, code: "PROOF_NOT_CURRENT" });
      const [row] = await ask(job.order);
      assert.equal(row?.proofSha256, second.proofSha);
      assert.deepEqual(await approveCustomerProof(client, { approvalId: randomUUID(), jobId: job.job, ownerUserId: world.owner, proofSha256: second.proofSha }), { ok: true, recorded: true });
    });

    await t.test("humanQaApproved and onHold follow the database authority for the current binding", async () => {
      const job = await jobAwaitingQa(client, world);
      const h = await hashes(job.job);
      assert.equal((await ask(job.order))[0]?.humanQaApproved, false);
      assert.equal((await recordQaDecision(client, cfg, qa(job, h.proofSha, h.masterSha))).jobState, "approved_for_print");
      const [approved] = await ask(job.order);
      assert.equal(approved?.state, "approved_for_print");
      assert.equal(approved?.humanQaApproved, true);
      assert.equal(approved?.onHold, false);
      assert.equal(await placeHold(client, { holdId: randomUUID(), target: { scope: "job", jobId: job.job }, reasonCode: "SYNTHETIC_HOLD", evidenceRef: "ev-1", actorUserId: world.operator, actorRole: "fulfilment_operator" }), true);
      assert.equal((await ask(job.order))[0]?.onHold, true);
      // A re-render that changes the proof invalidates the approval, and the read says so.
      const pair = await renderPair(client, world, job.comp, job.job, sha("s10-rerender-3-" + job.job));
      await recordRerender(client, job.job, pair.proof, pair.master, null);
      assert.equal((await ask(job.order))[0]?.humanQaApproved, false);
    });
  } finally {
    await client.end();
    await dropProduction("customer");
  }
});
