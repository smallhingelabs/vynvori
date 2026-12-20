import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import type { RightsDecisionPort } from "@vynvori/contracts/production-internal";
import type { StaffAuthorizationRequestV1, StaffDirectoryPort } from "@vynvori/contracts/support-internal";
import { signStaffAssertion, verifyStaffAssertion } from "@vynvori/db/support-staff";
import {
  derivedId, productionStaffHttpHandlers, type ProductionStaffHttpConfig, type ProductionStaffHttpDeps, type ProductionStaffStore, type QaDecisionCommand,
  type StaffJobView,
} from "../src/production-http";
import { PRODUCTION_ACTION_PERMISSIONS, authorizeProductionStaff } from "../src/staff-authorization";

// M5 S8 (ADR-0031 S8 addendum): the staff QA API over fake ports. The staff directory fake mirrors the SA2 rules the handlers rely on
// (grant per permission and storefront, step-up for qa:approve and production:release, owner denied); the real SA2 definer is covered by
// packages/db/tests/support-staff.test.ts in CI db-integration.

const NOW = 1_800_000_000_000;
const KEY = randomBytes(32), OTHER_KEY = randomBytes(32);
const TOKEN = `svc_${"t".repeat(40)}`;
const SF = "vynvori", SF2 = "memeskins";
const OWNER = "00000000-0000-4000-8000-0000000000aa";
const QA = "00000000-0000-4000-8000-000000000001";       // qa:review + qa:approve on SF
const SUPPORT = "00000000-0000-4000-8000-000000000002";  // support:read only
const FULFIL = "00000000-0000-4000-8000-000000000003";   // production:release + production:hold on SF
const ADMIN = "00000000-0000-4000-8000-000000000004";    // everything on SF and SF2
const PROOF = new Uint8Array(randomBytes(64));
const hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const JOB_ID = "11111111-1111-4111-8111-111111111111";
const VERSION = "22222222-2222-4222-8222-222222222222";
const MASTER = "b".repeat(64), SCENE = "c".repeat(64);
const STEP_UP = "2027-01-15T08:00:00.000Z";

const ALL = ["qa:review", "qa:approve", "asset:view_private", "production:hold", "production:release"] as const;
const GRANTS: Record<string, readonly string[]> = {
  [QA]: ["qa:review@vynvori", "qa:approve@vynvori", "asset:view_private@vynvori"],
  [SUPPORT]: ["support:read@vynvori"],
  [FULFIL]: ["production:release@vynvori", "production:hold@vynvori", "qa:review@vynvori"],
  [ADMIN]: [...ALL.map(p => `${p}@${SF}`), ...ALL.map(p => `${p}@${SF2}`)],
  [OWNER]: [...ALL.map(p => `${p}@${SF}`)],
};
const STEP_UP_PERMISSIONS = new Set(["qa:approve", "production:release"]);

function staffDirectory() {
  const asked: StaffAuthorizationRequestV1[] = [];
  const port: StaffDirectoryPort = {
    async require(request) {
      asked.push(request);
      const granted = (GRANTS[request.profileId] ?? []).includes(`${request.permission}@${request.storefrontId}`);
      if (!granted || request.resource.ownerProfileId === request.profileId) return { ok: false, code: "STAFF_DENIED" };
      if (STEP_UP_PERMISSIONS.has(request.permission) && request.stepUpAt === null) return { ok: false, code: "STAFF_DENIED" };
      return { ok: true, staffGrantId: `grant-${request.profileId.slice(-2)}-${request.permission}`, policyVersion: "m8a.sa2.v1", auditId: `audit-${asked.length}` };
    },
  };
  return { port, asked };
}

function job(overrides: Partial<StaffJobView> = {}): StaffJobView {
  return {
    jobId: JOB_ID, ownerUserId: OWNER, storefrontId: SF, medusaOrderId: "order_1", medusaLineItemId: "item_1",
    state: "awaiting_qa", stateReason: null, createdAt: "2027-01-15T07:00:00.000000Z", stateAt: "2027-01-15T07:05:00.000000Z",
    compositionVersionId: VERSION, sceneSha256: SCENE, printProfileId: "tee-front", printProfileVersion: "1",
    binding: { seq: 1, proofSha256: hex(PROOF), masterSha256: MASTER, proofManifestId: "33333333-3333-4333-8333-333333333333", preflightReportSha256: "d".repeat(64) },
    validApprovals: 0, requiredApprovals: 1, requiredApprovalsSnapshot: null, customerApprovalMissing: false, onHold: false,
    decisions: [], activeHolds: [], assetSubjects: [{ assetId: "asset_1", sha256: "e".repeat(64) }], fontSubjects: [],
    ...overrides,
  };
}

function fakeStore(view: StaffJobView | null = job()) {
  const decisions = new Map<string, QaDecisionCommand>();
  const calls = { qa: [] as QaDecisionCommand[], policy: [] as unknown[], holds: [] as unknown[], lifts: [] as unknown[], releases: [] as unknown[] };
  const releases = new Set<string>();
  const store: ProductionStaffStore = {
    async getJob(id) { return view && id === view.jobId ? view : null; },
    async listQueue(query) {
      return { items: [{ jobId: JOB_ID, state: "awaiting_qa", stateReason: null, createdAt: "2027-01-15T07:00:00.000000Z", stateAt: "2027-01-15T07:05:00.000000Z", bindingSeq: 1, validApprovals: 0, requiredApprovals: 1, onHold: false }],
        next: query.after === null ? { createdAt: "2027-01-15T07:00:00.000000Z", jobId: JOB_ID } : null, counts: { awaiting_qa: 1 } };
    },
    async getHold(holdId) { return holdId === "44444444-4444-4444-8444-444444444444" ? { holdId, scope: "line_item", lifted: false, storefrontIds: [SF, SF2], ownerUserIds: [OWNER] } : null; },
    async getLineItem(order, item) { return order === "order_1" && item === "item_1" ? { storefrontIds: [SF], ownerUserIds: [OWNER] } : order === "order_2" ? { storefrontIds: [SF, SF2], ownerUserIds: [OWNER] } : { storefrontIds: [], ownerUserIds: [] }; },
    async setQaPolicy(jobId, required, actor) { calls.policy.push({ jobId, required, actor }); return true; },
    async recordQaDecision(command) {
      calls.qa.push(command);
      if (command.proofSha256 !== view!.binding!.proofSha256 || command.masterSha256 !== view!.binding!.masterSha256) throw Object.assign(new Error("x"), { name: "ProductionJobError", code: "HASH_MISMATCH" });
      const existing = decisions.get(command.decisionId);
      if (existing) {
        if (existing.decision !== command.decision) throw Object.assign(new Error("x"), { name: "ProductionJobError", code: "REPLAY_CONTENT_MISMATCH" });
        return { decisionId: command.decisionId, created: false, jobState: "qa_approved" };
      }
      decisions.set(command.decisionId, command);
      return { decisionId: command.decisionId, created: true, jobState: command.decision === "approved" ? "qa_approved" : "qa_rejected" };
    },
    async placeHold(command) { calls.holds.push(command); return true; },
    async liftHold(command) { calls.lifts.push(command); return true; },
    async release(command) { calls.releases.push(command); const created = !releases.has(command.releaseId); releases.add(command.releaseId); return { releaseId: command.releaseId, created }; },
  };
  return { store, calls };
}

const approvedRights: RightsDecisionPort = {
  async decide(question) {
    return { kind: "decided", value: { schemaVersion: "rights-decision.v1", subject: question.subject, storefrontId: question.storefrontId, use: "print", decision: "approved", policyVersion: "r1", decidedAt: "2027-01-15T07:00:00.000Z" } } as never;
  },
};

function harness(options: { config?: Partial<ProductionStaffHttpConfig>; deps?: Partial<ProductionStaffHttpDeps>; view?: StaffJobView | null } = {}) {
  const staff = staffDirectory(), { store, calls } = fakeStore(options.view === undefined ? job() : options.view);
  const nonces = new Set<string>(), logs: Record<string, unknown>[] = [], rateCalls: unknown[] = [];
  let correlation = 0;
  const config: ProductionStaffHttpConfig = {
    gateOpen: true, serviceTokenSha256: createHash("sha256").update(TOKEN).digest(), assertionKeys: new Map([["k1", KEY]]), assertionMaxLifetimeSeconds: 300,
    maxJsonBytes: 8192, pageSizeMax: 50, requiredApprovals: undefined,
    rates: { STAFF_READ: { windowSeconds: 60, max: 100 }, STAFF_WRITE: { windowSeconds: 60, max: 100 } }, ...options.config,
  };
  const deps: ProductionStaffHttpDeps = {
    now: () => NOW, correlationId: () => `corr-${++correlation}`, verifyAssertion: verifyStaffAssertion, staff: staff.port,
    nonces: { async consume(input) { if (nonces.has(input.nonce)) return false; nonces.add(input.nonce); return true; } },
    limiter: { async consume(input) { rateCalls.push(input); return true; } },
    store, log: entry => { logs.push(entry); }, ...options.deps,
  };
  return { handlers: productionStaffHttpHandlers(config, deps), staff, calls, logs, rateCalls };
}

let nonceCounter = 0;
function assertion(profileId: string, options: { key?: Uint8Array; nonce?: string; expiresIn?: number; issuedAgo?: number } = {}) {
  const now = Math.floor(NOW / 1000);
  return signStaffAssertion({ version: 1, audience: "vynvori-staff-api", profileId, issuedAt: now - (options.issuedAgo ?? 1), expiresAt: now + (options.expiresIn ?? 60),
    nonce: options.nonce ?? `nonce_${String(++nonceCounter).padStart(20, "0")}`, keyId: "k1" }, options.key ?? KEY);
}
function request(method: string, path: string, profileId: string | null, options: { body?: unknown; headers?: Record<string, string>; token?: string; assertion?: string } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.token ?? TOKEN}`, ...options.headers };
  if (profileId !== null) headers["x-vynvori-staff-assertion"] = options.assertion ?? assertion(profileId);
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://staff.internal${path}`, options.body === undefined ? { method, headers } : { method, headers, body: JSON.stringify(options.body) });
}
const decisionBody = (overrides: Record<string, unknown> = {}) => ({
  decision: "approved", reason: null, proofSha256: hex(PROOF), masterSha256: MASTER, printProfileId: "tee-front", printProfileVersion: "1",
  compositionVersionId: VERSION, sceneSha256: SCENE, evidenceRefs: [], ...overrides,
});
const params = { jobId: JOB_ID };
const errorOf = async (response: Response) => ((await response.json()) as { error: { code: string; reason?: string } }).error;

test("closed gate answers 404 as if the route did not exist, before reading anything", async () => {
  const h = harness({ config: { gateOpen: false } });
  const response = await h.handlers.job(request("GET", `/api/v1/production/${JOB_ID}`, QA), params);
  assert.equal(response.status, 404);
  assert.equal(h.staff.asked.length, 0);
  assert.equal(h.rateCalls.length, 0);
});

test("missing founder configuration answers 503 NOT_CONFIGURED for every route", async () => {
  for (const config of [{ serviceTokenSha256: undefined }, { assertionKeys: undefined }, { assertionMaxLifetimeSeconds: undefined }, { rates: {} }] as Partial<ProductionStaffHttpConfig>[]) {
    const h = harness({ config });
    const response = await h.handlers.job(request("GET", `/api/v1/production/${JOB_ID}`, QA), params);
    assert.equal(response.status, 503);
    assert.equal((await errorOf(response)).code, "NOT_CONFIGURED");
  }
  const noStore = harness({ deps: { store: undefined } });
  assert.equal((await noStore.handlers.job(request("GET", `/api/v1/production/${JOB_ID}`, QA), params)).status, 503);
  const noCap = harness({ config: { maxJsonBytes: undefined }, deps: { stepUp: { current: async () => STEP_UP } } });
  assert.equal((await noCap.handlers.qaDecision(request("POST", `/api/v1/production/${JOB_ID}/qa-decisions`, QA, { body: decisionBody(), headers: { "idempotency-key": "key-00000001" } }), params)).status, 503);
});

test("browser-shaped requests are refused (no cookie, no origin), so cross-site request forgery has nothing to ride on", async () => {
  const h = harness();
  for (const extra of [{ cookie: "session=abc" }, { origin: "https://evil.example" }]) {
    const response = await h.handlers.job(request("GET", `/api/v1/production/${JOB_ID}`, QA, { headers: extra }), params);
    assert.equal(response.status, 401);
  }
  assert.equal(h.staff.asked.length, 0);
});

test("wrong bearer, forged, expired, over-long and replayed assertions are refused before the staff foundation is asked", async () => {
  const h = harness();
  const get = (options: Parameters<typeof request>[3]) => h.handlers.job(request("GET", `/api/v1/production/${JOB_ID}`, QA, options), params);
  assert.equal((await get({ token: `svc_${"x".repeat(40)}` })).status, 401);
  assert.equal((await get({ assertion: assertion(QA, { key: OTHER_KEY }) })).status, 401, "signed with another key");
  assert.equal((await get({ assertion: assertion(QA, { issuedAgo: 120, expiresIn: -10 }) })).status, 401, "expired");
  assert.equal((await get({ assertion: assertion(QA, { expiresIn: 3600 }) })).status, 401, "longer than the maximum lifetime");
  const [payload, mac] = assertion(QA).split(".") as [string, string];
  const tampered = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString("utf8")), profileId: ADMIN })).toString("base64url");
  assert.equal((await get({ assertion: `${tampered}.${mac}` })).status, 401, "profile swapped under the same signature");
  assert.equal(h.staff.asked.length, 0);
  const once = assertion(QA);
  assert.equal((await get({ assertion: once })).status, 200);
  const replay = await get({ assertion: once });
  assert.equal(replay.status, 401, "the same nonce never works twice");
  const missing = await h.handlers.job(request("GET", `/api/v1/production/${JOB_ID}`, null), params);
  assert.equal(missing.status, 401);
});

test("an outage of the nonce store or limiter denies (503), and an exhausted budget answers 429", async () => {
  const down = harness({ deps: { nonces: { consume: async () => { throw new Error("db down"); } } } });
  assert.equal((await down.handlers.job(request("GET", `/api/v1/production/${JOB_ID}`, QA), params)).status, 503);
  const limited = harness({ deps: { limiter: { consume: async () => false } } });
  assert.equal((await limited.handlers.job(request("GET", `/api/v1/production/${JOB_ID}`, QA), params)).status, 429);
  const h = harness();
  await h.handlers.job(request("GET", `/api/v1/production/${JOB_ID}`, QA), params);
  assert.deepEqual(h.rateCalls, [{ operation: "STAFF_READ", ownerId: QA, windowSeconds: 60, max: 100 }], "rate limited per staff profile");
});

test("an employee without QA permission cannot see or approve a job; the job looks absent", async () => {
  const h = harness({ deps: { stepUp: { current: async () => STEP_UP }, rights: approvedRights } });
  assert.equal((await h.handlers.job(request("GET", `/api/v1/production/${JOB_ID}`, SUPPORT), params)).status, 404);
  const approve = await h.handlers.qaDecision(request("POST", `/api/v1/production/${JOB_ID}/qa-decisions`, SUPPORT, { body: decisionBody(), headers: { "idempotency-key": "key-00000001" } }), params);
  assert.equal(approve.status, 404);
  assert.deepEqual(await errorOf(approve), { code: "NOT_FOUND", correlationId: "corr-2" });
  const unknown = await h.handlers.job(request("GET", "/api/v1/production/99999999-9999-4999-8999-999999999999", QA), { jobId: "99999999-9999-4999-8999-999999999999" });
  assert.equal(unknown.status, 404);
  assert.equal(h.calls.qa.length, 0);
});

test("a fulfilment operator cannot QA-approve and a QA reviewer cannot release", async () => {
  const h = harness({ deps: { stepUp: { current: async () => STEP_UP }, rights: approvedRights } });
  const approve = await h.handlers.qaDecision(request("POST", `/api/v1/production/${JOB_ID}/qa-decisions`, FULFIL, { body: decisionBody(), headers: { "idempotency-key": "key-00000001" } }), params);
  assert.equal(approve.status, 404);
  const release = await h.handlers.release(request("POST", `/api/v1/production/${JOB_ID}/release`, QA, { body: { partnerRef: "partner-1" }, headers: { "idempotency-key": "key-00000002" } }), params);
  assert.equal(release.status, 404);
  assert.equal(h.calls.qa.length + h.calls.releases.length, 0);
});

test("the order's own customer cannot act on their job even with every grant (self-dealing)", async () => {
  const h = harness({ deps: { stepUp: { current: async () => STEP_UP }, rights: approvedRights } });
  assert.equal((await h.handlers.job(request("GET", `/api/v1/production/${JOB_ID}`, OWNER), params)).status, 404);
  assert.equal((await h.handlers.qaDecision(request("POST", `/api/v1/production/${JOB_ID}/qa-decisions`, OWNER, { body: decisionBody(), headers: { "idempotency-key": "key-00000001" } }), params)).status, 404);
  assert.equal(h.staff.asked.length, 0, "the adapter refuses before SA2 is asked");
  assert.equal(h.calls.qa.length, 0);
});

test("every QA decision kind needs step-up: with no step-up source, approve, reject and hold are all denied", async () => {
  const h = harness({ deps: { rights: approvedRights } });
  for (const body of [decisionBody(), decisionBody({ decision: "rejected", reason: "ink bleeds" }), decisionBody({ decision: "hold", reason: "check" })]) {
    const response = await h.handlers.qaDecision(request("POST", `/api/v1/production/${JOB_ID}/qa-decisions`, QA, { body, headers: { "idempotency-key": `key-${randomBytes(6).toString("hex")}` } }), params);
    assert.equal(response.status, 404);
  }
  assert.equal(h.staff.asked.length, 3);
  assert.ok(h.staff.asked.every(q => q.permission === "qa:approve" && q.stepUpAt === null));
  assert.equal(h.calls.qa.length, 0);
});

test("a QA decision of kind hold also needs production:hold, since it places a job hold", async () => {
  const h = harness({ deps: { stepUp: { current: async () => STEP_UP }, rights: approvedRights } });
  const send = (profile: string) => h.handlers.qaDecision(request("POST", `/api/v1/production/${JOB_ID}/qa-decisions`, profile, { body: decisionBody({ decision: "hold", reason: "check ink" }), headers: { "idempotency-key": "key-00000001" } }), params);
  assert.equal((await send(QA)).status, 404, "qa:approve without production:hold");
  assert.equal(h.calls.qa.length, 0);
  assert.equal((await send(ADMIN)).status, 201);
});

test("an approval without cleared rights is refused (no rights port means not cleared)", async () => {
  const h = harness({ deps: { stepUp: { current: async () => STEP_UP } } });
  const response = await h.handlers.qaDecision(request("POST", `/api/v1/production/${JOB_ID}/qa-decisions`, QA, { body: decisionBody(), headers: { "idempotency-key": "key-00000001" } }), params);
  assert.equal(response.status, 409);
  assert.deepEqual(await errorOf(response), { code: "REFUSED", reason: "RIGHTS_NOT_APPROVED", correlationId: "corr-1" });
  const denied: RightsDecisionPort = { decide: async q => ({ kind: "decided", value: { schemaVersion: "rights-decision.v1", subject: q.subject, storefrontId: q.storefrontId, use: "print", decision: "denied", policyVersion: "r1", decidedAt: "2027-01-15T07:00:00.000Z" } }) as never };
  const h2 = harness({ deps: { stepUp: { current: async () => STEP_UP }, rights: denied } });
  assert.equal((await h2.handlers.qaDecision(request("POST", `/api/v1/production/${JOB_ID}/qa-decisions`, QA, { body: decisionBody(), headers: { "idempotency-key": "key-00000001" } }), params)).status, 409);
  const reject = await h.handlers.qaDecision(request("POST", `/api/v1/production/${JOB_ID}/qa-decisions`, QA, { body: decisionBody({ decision: "rejected", reason: "ink bleeds" }), headers: { "idempotency-key": "key-00000002" } }), params);
  assert.equal(reject.status, 201, "a rejection does not need cleared rights");
  assert.equal(h.calls.qa[0]!.rights.outcome, "not_cleared");
});

test("an approval binds the exact hashes shown: a different proof hash is a 409 HASH_MISMATCH", async () => {
  const h = harness({ deps: { stepUp: { current: async () => STEP_UP }, rights: approvedRights } });
  const response = await h.handlers.qaDecision(request("POST", `/api/v1/production/${JOB_ID}/qa-decisions`, QA, { body: decisionBody({ proofSha256: "f".repeat(64) }), headers: { "idempotency-key": "key-00000001" } }), params);
  assert.equal(response.status, 409);
  assert.equal((await errorOf(response)).reason, "HASH_MISMATCH");
});

test("approval succeeds with step-up and cleared rights; a replay of the same key converges on the same decision", async () => {
  const h = harness({ deps: { stepUp: { current: async () => STEP_UP }, rights: approvedRights } });
  const send = (key: string) => h.handlers.qaDecision(request("POST", `/api/v1/production/${JOB_ID}/qa-decisions`, QA, { body: decisionBody({ evidenceRefs: ["checklist:1"] }), headers: { "idempotency-key": key } }), params);
  const first = await send("key-00000001"), second = await send("key-00000001");
  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  const a = await first.json() as { decisionId: string }, b = await second.json() as { decisionId: string };
  assert.equal(a.decisionId, b.decisionId);
  assert.equal(a.decisionId, derivedId("qa-decision", JOB_ID, QA, "key-00000001"));
  const command = h.calls.qa[0]!;
  assert.equal(command.roleSnapshot, "qa_reviewer");
  assert.equal(command.actorUserId, QA);
  assert.equal(command.stepUpAt, STEP_UP);
  assert.deepEqual(command.rights, { outcome: "cleared", storefrontShown: SF });
  assert.deepEqual(command.evidenceRefs, ["checklist:1", "staff-grant:grant-01-qa:approve"]);
  assert.equal(h.calls.policy.length, 0, "unset threshold: no snapshot, one approver (founder 2026-12-20)");
  const other = await send("key-00000002");
  assert.notEqual((await other.json() as { decisionId: string }).decisionId, a.decisionId);
});

test("a set threshold is written once, before the job's first decision", async () => {
  const h = harness({ config: { requiredApprovals: 2 }, deps: { stepUp: { current: async () => STEP_UP }, rights: approvedRights } });
  await h.handlers.qaDecision(request("POST", `/api/v1/production/${JOB_ID}/qa-decisions`, QA, { body: decisionBody(), headers: { "idempotency-key": "key-00000001" } }), params);
  assert.deepEqual(h.calls.policy, [{ jobId: JOB_ID, required: 2, actor: QA }]);
  const decided = harness({ config: { requiredApprovals: 2 }, view: job({ decisions: [{ decisionId: "d1", bindingSeq: 1, decision: "approved", roleSnapshot: "qa_reviewer", actorUserId: ADMIN, reason: null, decidedAt: "2027-01-15T07:10:00.000000Z", invalidated: false }] }), deps: { stepUp: { current: async () => STEP_UP }, rights: approvedRights } });
  await decided.handlers.qaDecision(request("POST", `/api/v1/production/${JOB_ID}/qa-decisions`, QA, { body: decisionBody(), headers: { "idempotency-key": "key-00000001" } }), params);
  assert.equal(decided.calls.policy.length, 0);
});

test("request shapes are exact: unknown keys, reasons on approval, reserved evidence prefixes and missing idempotency keys are refused", async () => {
  const h = harness({ deps: { stepUp: { current: async () => STEP_UP }, rights: approvedRights } });
  const post = (body: unknown, headers: Record<string, string> = { "idempotency-key": "key-00000001" }) => h.handlers.qaDecision(request("POST", `/api/v1/production/${JOB_ID}/qa-decisions`, QA, { body, headers }), params);
  assert.equal((await post(decisionBody(), {})).status, 400);
  assert.equal((await post({ ...decisionBody(), extra: 1 })).status, 400);
  assert.equal((await post(decisionBody({ reason: "fine" }))).status, 400, "an approval carries no reason");
  assert.equal((await post(decisionBody({ decision: "rejected" }))).status, 400, "a rejection needs one");
  assert.equal((await post(decisionBody({ evidenceRefs: ["staff-grant:forged"] }))).status, 400);
  assert.equal((await post(decisionBody({ evidenceRefs: ["STAFF-GRANT:forged"] }))).status, 400, "the reserved prefix in any case");
  assert.equal((await post(decisionBody({ evidenceRefs: Array.from({ length: 20 }, (_, i) => `ref-${i}`) }))).status, 400);
  assert.equal((await post(decisionBody({ decision: "ship_it" }))).status, 400);
  assert.equal(h.calls.qa.length, 0);
});

test("the same person may QA-approve and release (founder 2026-12-20); release is recorded in the fulfilment capacity", async () => {
  const h = harness({ deps: { stepUp: { current: async () => STEP_UP }, rights: approvedRights } });
  assert.equal((await h.handlers.qaDecision(request("POST", `/api/v1/production/${JOB_ID}/qa-decisions`, ADMIN, { body: decisionBody(), headers: { "idempotency-key": "key-00000001" } }), params)).status, 201);
  const send = () => h.handlers.release(request("POST", `/api/v1/production/${JOB_ID}/release`, ADMIN, { body: { partnerRef: "partner-1" }, headers: { "idempotency-key": "key-00000009" } }), params);
  const first = await send(), replay = await send();
  assert.equal(first.status, 201);
  assert.equal(replay.status, 200);
  const command = h.calls.releases[0] as Record<string, unknown>;
  assert.equal(command.actorRole, "fulfilment_operator");
  assert.equal(command.stepUpAt, STEP_UP);
  assert.match(String(command.idempotencyKey), /^qa-release:[0-9a-f]{64}$/);
  assert.ok(!String(command.idempotencyKey).includes("key-00000009"), "the caller's key is never stored raw");
});

test("release without step-up is denied by the staff foundation", async () => {
  const h = harness();
  const response = await h.handlers.release(request("POST", `/api/v1/production/${JOB_ID}/release`, FULFIL, { body: { partnerRef: "partner-1" }, headers: { "idempotency-key": "key-00000009" } }), params);
  assert.equal(response.status, 404);
  assert.equal(h.calls.releases.length, 0);
});

test("database refusals map to coarse codes; anything unexpected is a 503 without detail", async () => {
  const throwing = (error: unknown) => harness({ deps: { stepUp: { current: async () => STEP_UP }, rights: approvedRights, store: { ...fakeStore().store, release: async () => { throw error; } } } });
  const send = (h: ReturnType<typeof harness>) => h.handlers.release(request("POST", `/api/v1/production/${JOB_ID}/release`, FULFIL, { body: { partnerRef: "partner-1" }, headers: { "idempotency-key": "key-00000009" } }), params);
  const refused = await send(throwing(Object.assign(new Error("x"), { name: "ProductionJobError", code: "PAYMENT_STALE" })));
  assert.equal(refused.status, 409);
  assert.equal((await errorOf(refused)).reason, "PAYMENT_STALE");
  const outage = throwing(new Error("connection refused: postgres://user:pw@host/db"));
  const failed = await send(outage);
  assert.equal(failed.status, 503);
  const text = JSON.stringify(await failed.json());
  assert.doesNotMatch(text, /postgres|pw@|connection/);
  assert.ok(outage.logs.length > 0);
  assert.ok(outage.logs.every(entry => Object.keys(entry).sort().join() === "code,correlationId,event"), "logs carry a correlation id and a coarse code only");
});

test("responses carry no URL, object key, manifest id, owner id, staff identity, token, assertion or idempotency key", async () => {
  const h = harness({ deps: { stepUp: { current: async () => STEP_UP }, rights: approvedRights } });
  const sent = assertion(QA);
  const response = await h.handlers.job(request("GET", `/api/v1/production/${JOB_ID}`, QA, { assertion: sent }), params);
  const text = await response.text();
  assert.equal(response.status, 200);
  for (const secret of [TOKEN, sent, OWNER, QA, "33333333-3333-4333-8333-333333333333", "private/production", "http", "asset_1"]) assert.ok(!text.includes(secret), `leaked ${secret}`);
  assert.equal(response.headers.get("cache-control"), "private, no-store, max-age=0");
  const decided = harness({ view: job({ decisions: [{ decisionId: "d1", bindingSeq: 1, decision: "approved", roleSnapshot: "qa_reviewer", actorUserId: QA, reason: null, decidedAt: "2027-01-15T07:10:00.000000Z", invalidated: false }] }) });
  const body = await (await decided.handlers.job(request("GET", `/api/v1/production/${JOB_ID}`, QA), params)).json() as { job: { decisions: { byViewer: boolean }[] } };
  assert.equal(body.job.decisions[0]!.byViewer, true);
  assert.ok(!JSON.stringify(body).includes(QA));
  const created = await h.handlers.qaDecision(request("POST", `/api/v1/production/${JOB_ID}/qa-decisions`, QA, { body: decisionBody(), headers: { "idempotency-key": "key-secret-777" } }), params);
  assert.ok(!(await created.text()).includes("key-secret-777"));
});

test("the proof image is streamed only after its SHA-256 matches the current binding, and needs asset:view_private", async () => {
  const reads: unknown[] = [];
  const good = harness({ deps: { proofs: { read: async (proof) => { reads.push(proof); return PROOF; } } } });
  const ok = await good.handlers.proof(request("GET", `/api/v1/production/${JOB_ID}/proof`, QA), params);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "image/png");
  assert.deepEqual(new Uint8Array(await ok.arrayBuffer()), PROOF);
  assert.deepEqual(reads, [{ manifestId: "33333333-3333-4333-8333-333333333333", sha256: hex(PROOF) }]);
  const swapped = harness({ deps: { proofs: { read: async () => new Uint8Array(randomBytes(64)) } } });
  assert.equal((await swapped.handlers.proof(request("GET", `/api/v1/production/${JOB_ID}/proof`, QA), params)).status, 503);
  const noView = harness({ deps: { proofs: { read: async () => PROOF } } });
  assert.equal((await noView.handlers.proof(request("GET", `/api/v1/production/${JOB_ID}/proof`, FULFIL), params)).status, 404, "qa:review without asset:view_private");
  const unbound = harness({ view: job({ binding: null }), deps: { proofs: { read: async () => PROOF } } });
  assert.equal((await unbound.handlers.proof(request("GET", `/api/v1/production/${JOB_ID}/proof`, QA), params)).status, 404);
  const absent = harness();
  assert.equal((await absent.handlers.proof(request("GET", `/api/v1/production/${JOB_ID}/proof`, QA), params)).status, 503, "no proof reader wired");
});

test("holds: every covered storefront is authorized, owners of covered jobs are excluded, and replays name the same hold", async () => {
  const h = harness();
  const place = (profile: string, target: unknown, key = "key-00000001") => h.handlers.placeHold(request("POST", "/api/v1/production/holds", profile, { body: { target, reasonCode: "INK_CHECK", evidenceRef: "note:1" }, headers: { "idempotency-key": key } }), {});
  const first = await place(FULFIL, { scope: "job", jobId: JOB_ID });
  assert.equal(first.status, 201);
  assert.equal((await first.json() as { holdId: string }).holdId, derivedId("hold", FULFIL, "key-00000001"));
  assert.equal((h.calls.holds[0] as { actorRole: string }).actorRole, "qa_reviewer");
  assert.equal((await place(FULFIL, { scope: "line_item", medusaOrderId: "order_2", medusaLineItemId: "item_9" })).status, 404, "covers a storefront the operator has no grant on");
  assert.equal((await place(ADMIN, { scope: "line_item", medusaOrderId: "order_2", medusaLineItemId: "item_9" })).status, 201);
  assert.equal((await place(OWNER, { scope: "job", jobId: JOB_ID })).status, 404, "owner of the covered job");
  assert.equal((await place(QA, { scope: "storefront", storefrontId: SF })).status, 403, "this QA reviewer has no production:hold");
  assert.equal((await place(FULFIL, { scope: "everything" })).status, 400);
  const lift = (profile: string) => h.handlers.liftHold(request("POST", "/api/v1/production/holds/44444444-4444-4444-8444-444444444444/lift", profile, { body: { reasonCode: "INK_OK", evidenceRef: "note:2" } }), { holdId: "44444444-4444-4444-8444-444444444444" });
  assert.equal((await lift(FULFIL)).status, 404, "the hold covers a second storefront");
  assert.equal((await lift(ADMIN)).status, 201);
});

test("the queue needs qa:review on the named storefront, refuses unknown parameters and pages with an opaque cursor", async () => {
  const h = harness();
  const get = (query: string, profile = QA) => h.handlers.queue(request("GET", `/api/v1/production/queue${query}`, profile), {});
  assert.equal((await get("?storefront=vynvori&debug=1")).status, 400);
  assert.equal((await get("")).status, 400);
  assert.equal((await get("?storefront=memeskins")).status, 403);
  const page = await (await get("?storefront=vynvori&state=awaiting_qa")).json() as { nextCursor: string; items: unknown[] };
  assert.equal(page.items.length, 1);
  assert.match(page.nextCursor, /^[A-Za-z0-9_-]+$/);
  const next = await (await get(`?storefront=vynvori&cursor=${page.nextCursor}`)).json() as { nextCursor: string | null };
  assert.equal(next.nextCursor, null);
  assert.equal((await get("?storefront=vynvori&cursor=bm90LWEtY3Vyc29y")).status, 400);
});

test("the adapter asks SA2 every permission on every storefront, stops at the first denial and denies without a port", async () => {
  assert.deepEqual(await authorizeProductionStaff(undefined, { profileId: QA, action: "job_read", storefrontIds: [SF], resource: { kind: "production_job", id: JOB_ID }, ownerProfileIds: [], stepUpAt: null, correlationId: null }), { ok: false, code: "STAFF_DENIED" });
  const { port, asked } = staffDirectory();
  const denied = await authorizeProductionStaff(port, { profileId: FULFIL, action: "hold", storefrontIds: [SF2, SF], resource: { kind: "production_hold", id: "h" }, ownerProfileIds: [], stepUpAt: null, correlationId: "c" });
  assert.equal(denied.ok, false);
  assert.deepEqual(asked.map(q => q.storefrontId), [SF2], "sorted; stopped at the first denial");
  assert.equal((await authorizeProductionStaff(port, { profileId: ADMIN, action: "hold", storefrontIds: [], resource: { kind: "production_hold", id: "h" }, ownerProfileIds: [], stepUpAt: null, correlationId: null })).ok, false, "no storefront denies");
  const throwing: StaffDirectoryPort = { require: async () => { throw new Error("down"); } };
  assert.deepEqual(await authorizeProductionStaff(throwing, { profileId: QA, action: "job_read", storefrontIds: [SF], resource: { kind: "production_job", id: JOB_ID }, ownerProfileIds: [], stepUpAt: null, correlationId: null }), { ok: false, code: "STAFF_UNAVAILABLE" });
  assert.deepEqual(PRODUCTION_ACTION_PERMISSIONS.qa_decide, ["qa:approve"], "every QA decision kind, rejection included, needs qa:approve and its step-up");
});

test("the handler module reads no environment, clock, database or network of its own and never retries", async () => {
  const { readFileSync } = await import("node:fs");
  for (const file of ["../src/production-http.ts", "../src/staff-authorization.ts"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(source, /process\.env|@vynvori\/db|from "pg"|\bfetch\(|Date\.now|new Date\(|setTimeout|setInterval|\bretry\b/i, file);
  }
});
