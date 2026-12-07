import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createSupportRuntime } from "../src/server/support-runtime";
import { supportHttpHandlers, type SupportHttpConfig, type SupportLimiterPort, type SupportStaffPort, type SupportStepUpPort } from "../src/support/support-http";

// M8a SA10b: the staff support routes (ADR-0027 D11, plan SA10). Every value is SYNTHETIC. The database decides authority; these tests prove what the HTTP layer adds:
// the actor is only the verified session profile, nothing is read from the body or query that names an actor or storefront, and every refusal is a fixed code.
const ORIGIN = "https://staging.vynvori.com";
const STAFF = "00000000-0000-4000-8000-0000000000b1", ASSIGNEE = "00000000-0000-4000-8000-0000000000b2", OWNER = "00000000-0000-4000-8000-0000000000a1";
const CASE_ID = "00000000-0000-4000-8000-0000000000c1", DECISION_ID = "00000000-0000-4000-8000-0000000000d1";
const TOKEN = "A".repeat(43), CSRF = "B".repeat(43), KEY = "staff-key-0001";
const caseRow = { caseId: CASE_ID, ownerProfileId: OWNER, storefrontId: "vynvori", kind: "quality_issue", state: "open", revision: 1, subjectRef: "op1", projectId: null, packageId: null, sourceKind: "customer", sourceRef: null, previousCaseId: null, assigneeProfileId: null, createdAt: "2026-12-06T10:00:00.000000Z", updatedAt: "2026-12-06T10:00:00.000000Z" };
const okCommand = (extra: Record<string, unknown> = {}) => ({ ok: true as const, caseId: CASE_ID, state: "triaged", revision: 2, replayed: false, deduplicated: false, ...extra });

type Calls = { verify: number; limiter: { operation: string }[]; staff: { name: string; input: Record<string, unknown> }[] };
function harness(over: { staff?: Partial<SupportStaffPort>; staffNull?: boolean; limiter?: SupportLimiterPort | null; config?: Partial<SupportHttpConfig>; stepUp?: SupportStepUpPort | null } = {}) {
  const calls: Calls = { verify: 0, limiter: [], staff: [] };
  const rec = <T>(name: string, value: T) => async (input: Record<string, unknown>) => { calls.staff.push({ name, input }); return value; };
  const staff = {
    inbox: rec("inbox", { ok: true, items: [{ caseId: CASE_ID, kind: "quality_issue", state: "open", revision: 1, assigneeProfileId: null, createdAt: caseRow.createdAt, updatedAt: caseRow.updatedAt, secret: "leak" }], next: null }),
    readCase: rec("readCase", { ok: true, detail: { case: { ...caseRow, commandKey: "leak" }, events: [{ seq: 1, eventKind: "opened", fromState: null, toState: "open", actorKind: "customer", actorRef: "ref", reasonCode: "intake", at: caseRow.createdAt, auditId: "leak" }],
      evidence: [{ evidenceId: CASE_ID, eventSeq: 1, kind: "customer_attachment_ref", visibility: "internal", body: null, reference: "r2/private/key", sha256: "a".repeat(64), addedByKind: "customer", addedByRef: "r", at: caseRow.createdAt, signedUrl: "https://r2.example/x?sig=1" }] } }),
    assign: rec("assign", okCommand()), transition: rec("transition", okCommand()), addNote: async (input: Record<string, unknown>, limits: unknown) => { calls.staff.push({ name: "addNote", input: { ...input, limits } }); return okCommand(); },
    notices: rec("notices", { ok: true, items: [{ noticeId: CASE_ID, eventSeq: 1, templateKey: "case_received", templateVersion: 1, noticeClass: null, heldUnits: null, settledUnits: null, releasedUnits: null, enqueuedByKind: "system", createdAt: caseRow.createdAt, deliveryState: "queued", attempts: [], recipient: "leak@example.test" }] }),
    readRemedy: rec("readRemedy", { ok: true, remedy: { caseId: CASE_ID, caseState: "remedy_pending", caseRevision: 3, termsInForce: false, decision: null, dryRuns: [] } }),
    authorizeRemedy: rec("authorizeRemedy", { ok: true, caseId: CASE_ID, remedyDecisionId: DECISION_ID, remedyKind: "credit_adjustment", status: "authorized", replayed: false }),
    dryRunRemedy: rec("dryRunRemedy", { ok: true, caseId: CASE_ID, remedyDecisionId: DECISION_ID, dryRunId: CASE_ID, intendedEffect: "synthetic effect", replayed: false }),
    readReconciliation: rec("readReconciliation", { ok: true, view: { caseId: CASE_ID, state: "reconciling", revision: 4, operationId: "op-1", ownerProfileId: OWNER,
      proposals: [{ proposalId: DECISION_ID, subjectKind: "reservation", subjectId: CASE_ID, outcome: "reconciled_delivered", evidenceKind: "persisted_delivered", evidenceRef: "evidence-1", proposerGrantId: "leak-grant", createdAt: "t" }],
      decision: { decisionId: DECISION_ID, proposalId: DECISION_ID, outcome: "reconciled_delivered", subjectKind: "reservation", subjectId: CASE_ID, evidenceKind: "persisted_delivered", evidenceRef: "evidence-1", proposerGrantId: "leak-grant", approverGrantId: "leak-grant", createdAt: "t" },
      escalation: { escalationId: DECISION_ID, reasonCode: "needs_human", grantId: "leak-grant", createdAt: "t" } } }),
    proposeReconciliation: rec("proposeReconciliation", { ok: true, caseId: CASE_ID, proposalId: DECISION_ID, outcome: "reconciled_delivered", replayed: false }),
    approveReconciliation: rec("approveReconciliation", { ok: true, caseId: CASE_ID, state: "resolved_upheld", revision: 5, decisionId: DECISION_ID, outcome: "reconciled_delivered", replayed: false }),
    escalateReconciliation: rec("escalateReconciliation", { ok: true, caseId: CASE_ID, escalationId: DECISION_ID, replayed: false }),
    decideQuarantine: rec("decideQuarantine", { ok: true, caseId: CASE_ID, state: "resolved_upheld", revision: 4, decisionId: DECISION_ID, outcome: "confirmed_threat", replayed: false }),
    ...over.staff,
  } as unknown as SupportStaffPort;
  const limiter: SupportLimiterPort | null = over.limiter === undefined ? { async consume(input) { calls.limiter.push({ operation: input.operation }); return true; } } : over.limiter;
  const config: SupportHttpConfig = {
    gateOpen: true, appOrigin: ORIGIN, storefrontId: "vynvori", maxJsonBytes: 4096, pageSizeMax: 20,
    rates: { STAFF_READ: { windowSeconds: 60, max: 30 }, STAFF_WRITE: { windowSeconds: 60, max: 10 } }, evidenceLimits: { messageMaxChars: 500 }, ...over.config,
  };
  const sessions = { async verify(secret: string) { calls.verify += 1; if (secret !== TOKEN) throw new Error("no session"); return { userId: STAFF }; } };
  const stepUp = over.stepUp === undefined ? null : over.stepUp;
  return { calls, handlers: supportHttpHandlers(config, { sessions, cases: null, limiter, staff: over.staffNull ? null : staff, stepUp }) };
}
const cookies = (session: string | null = TOKEN, csrf: string | null = CSRF) => [session ? `__Host-vynvori_session=${session}` : "", csrf ? `__Host-vynvori_csrf=${csrf}` : ""].filter(Boolean).join("; ");
function post(body: unknown, headers: Record<string, string | null> = {}) {
  const base: Record<string, string> = { origin: ORIGIN, "content-type": "application/json", "x-vynvori-csrf": CSRF, cookie: cookies(), "idempotency-key": KEY, "sec-fetch-site": "same-origin" };
  for (const [name, value] of Object.entries(headers)) { if (value === null) delete base[name]; else base[name] = value; }
  return new Request(`${ORIGIN}/api/v1/support/staff/x`, { method: "POST", headers: base, body: typeof body === "string" ? body : JSON.stringify(body) });
}
const get = (path = "/api/v1/support/staff/cases", headers: Record<string, string> = { cookie: cookies() }) => new Request(ORIGIN + path, { headers });
type Body = { error: { code: string; reason?: string; currentRevision?: number }; next: unknown; dryRun: Record<string, unknown> };
const json = async (response: Response) => (await response.json()) as Body;
const code = async (response: Response) => (await json(response)).error.code as string;
const P = { caseId: CASE_ID };
const input = (calls: Calls, name: string) => calls.staff.find(c => c.name === name)!.input;

test("closed by default: every staff operation answers 503 SUPPORT_DISABLED with no session read and no port call, and the closed runtime builds nothing", async () => {
  const handlers = createSupportRuntime({});
  for (const operation of ["staffInbox", "staffReadCase", "staffAssign", "staffTransition", "staffAddNote", "staffNotices", "staffReadRemedy", "staffAuthorizeRemedy", "staffDryRunRemedy", "staffDecideQuarantine", "staffReadReconciliation", "staffProposeReconciliation", "staffApproveReconciliation", "staffEscalateReconciliation"] as const) {
    const response = await handlers[operation](post({}), P);
    assert.equal(response.status, 503, operation);
    assert.equal(await code(response), "SUPPORT_DISABLED", operation);
  }
  let touched = 0;
  const boom = async () => { touched += 1; throw new Error("db"); };
  const closed = supportHttpHandlers({ gateOpen: false, appOrigin: "", storefrontId: "vynvori", maxJsonBytes: 4096, pageSizeMax: 20, rates: {}, evidenceLimits: {} },
    { sessions: { verify: async () => { touched += 1; return { userId: STAFF }; } }, cases: null, limiter: { consume: boom }, staff: { inbox: boom, readCase: boom, assign: boom, transition: boom, addNote: boom, notices: boom, readRemedy: boom, authorizeRemedy: boom, dryRunRemedy: boom, decideQuarantine: boom, readReconciliation: boom, proposeReconciliation: boom, approveReconciliation: boom, escalateReconciliation: boom } as unknown as SupportStaffPort });
  assert.equal((await closed.staffInbox(get())).status, 503);
  assert.equal((await closed.staffAssign(post({ assigneeProfileId: ASSIGNEE, expectedRevision: 1 }), P)).status, 503);
  assert.equal(touched, 0);
});

test("order of checks: a mutation is refused 403 for origin, cross-site or CSRF before the session or any port, an anonymous caller is 401, and configuration is 503 only after authentication", async () => {
  const { handlers, calls } = harness();
  const good = { assigneeProfileId: ASSIGNEE, expectedRevision: 1 };
  for (const headers of [{ origin: "https://evil.example" }, { "sec-fetch-site": "same-site" }, { "x-vynvori-csrf": null }, { "x-vynvori-csrf": "C".repeat(43) }]) assert.equal((await handlers.staffAssign(post(good, headers), P)).status, 403, JSON.stringify(headers));
  assert.deepEqual([calls.verify, calls.limiter.length, calls.staff.length], [0, 0, 0]);
  assert.equal((await handlers.staffInbox(get("/x", { cookie: "" }))).status, 401);
  assert.equal((await handlers.staffInbox(get("/x", { cookie: cookies("Z".repeat(43)) }))).status, 401);
  const unset = harness({ config: { rates: {}, maxJsonBytes: undefined, pageSizeMax: undefined } });
  assert.equal((await unset.handlers.staffInbox(get("/x", { cookie: "" }))).status, 401, "an anonymous caller learns nothing about configuration");
  assert.equal(await code(await unset.handlers.staffInbox(get())), "SUPPORT_NOT_CONFIGURED");
  assert.equal(await code(await unset.handlers.staffAssign(post(good), P)), "SUPPORT_NOT_CONFIGURED");
  assert.equal(unset.calls.staff.length, 0);
  const noPort = harness({ staffNull: true });
  assert.equal(await code(await noPort.handlers.staffInbox(get())), "SUPPORT_NOT_CONFIGURED");
});

test("the actor is the session profile and the storefront is the deploy's: no body or query key can name either, and every command carries a correlation id", async () => {
  const { handlers, calls } = harness();
  assert.equal((await handlers.staffAssign(post({ assigneeProfileId: ASSIGNEE, expectedRevision: 1 }), P)).status, 201);
  const sent = input(calls, "assign");
  assert.equal(sent.actorProfileId, STAFF); assert.equal(sent.storefrontId, "vynvori"); assert.equal(sent.caseId, CASE_ID); assert.equal(sent.commandKey, KEY);
  assert.match(String(sent.correlationId), /^[0-9a-f-]{36}$/);
  for (const extra of [{ actorProfileId: OWNER }, { storefrontId: "memeskins" }, { staffGrantId: "x" }, { stepUpAt: "2026-12-06T10:00:00Z" }]) {
    assert.equal((await handlers.staffAssign(post({ assigneeProfileId: ASSIGNEE, expectedRevision: 1, ...extra }), P)).status, 400, JSON.stringify(extra));
  }
  assert.equal((await handlers.staffAssign(post(`{"assigneeProfileId":"${ASSIGNEE}","expectedRevision":1,"__proto__":{"actorProfileId":"x"}}`), P)).status, 400);
  assert.equal(calls.staff.filter(c => c.name === "assign").length, 1);
  assert.equal((await handlers.staffInbox(get("/api/v1/support/staff/cases?actor=" + OWNER))).status, 400);
  assert.equal((await handlers.staffInbox(get("/api/v1/support/staff/cases?storefront=memeskins"))).status, 400);
});

test("the database's refusal is the answer: DENIED is a plain 403, not found 404, a stale revision 409 with the current revision, a rule refusal 409 with its fixed reason; an unknown code is 503", async () => {
  const out = async (value: Record<string, unknown>) => {
    const response = await harness({ staff: { assign: async () => value as never } }).handlers.staffAssign(post({ assigneeProfileId: ASSIGNEE, expectedRevision: 1 }), P);
    return [response.status, await json(response)] as const;
  };
  assert.equal((await out({ ok: false, code: "DENIED" }))[0], 403);
  assert.equal((await out({ ok: false, code: "NOT_FOUND" }))[0], 404);
  assert.equal((await out({ ok: false, code: "IDEMPOTENCY_CONFLICT" }))[0], 409);
  const stale = await out({ ok: false, code: "STALE_REVISION", currentRevision: 7 });
  assert.equal(stale[0], 409); assert.equal(stale[1].error.code, "SUPPORT_CONFLICT"); assert.equal(stale[1].error.currentRevision, 7);
  const illegal = await out({ ok: false, code: "ILLEGAL_TRANSITION" });
  assert.equal(illegal[0], 409); assert.equal(illegal[1].error.code, "SUPPORT_REFUSED"); assert.equal(illegal[1].error.reason, "ILLEGAL_TRANSITION");
  const unknown = await out({ ok: false, code: "SQLSTATE_42501 permission denied for table", detail: "secret" });
  assert.equal(unknown[0], 503); assert.doesNotMatch(JSON.stringify(unknown[1]), /SQLSTATE|permission|secret/);
  const thrown = await harness({ staff: { assign: async () => { throw new Error("password=hunter2"); } } }).handlers.staffAssign(post({ assigneeProfileId: ASSIGNEE, expectedRevision: 1 }), P);
  assert.equal(thrown.status, 503); assert.doesNotMatch(JSON.stringify(await json(thrown)), /hunter2/);
});

test("rate limits: reads use STAFF_READ, commands STAFF_WRITE; a refusal is 429 before any port, a failing or absent limiter closes the route", async () => {
  const { handlers, calls } = harness();
  await handlers.staffInbox(get()); await handlers.staffReadCase(get(), P); await handlers.staffNotices(get(), P); await handlers.staffReadRemedy(get(), P);
  await handlers.staffAssign(post({ assigneeProfileId: ASSIGNEE, expectedRevision: 1 }), P);
  assert.deepEqual(calls.limiter.map(l => l.operation), ["STAFF_READ", "STAFF_READ", "STAFF_READ", "STAFF_READ", "STAFF_WRITE"]);
  const refused = harness({ limiter: { consume: async () => false } });
  assert.equal((await refused.handlers.staffInbox(get())).status, 429);
  assert.equal((await refused.handlers.staffTransition(post({ toState: "triaged", reasonCode: "triage", expectedRevision: 1 }), P)).status, 429);
  assert.equal(refused.calls.staff.length, 0);
  assert.equal((await harness({ limiter: { consume: async () => { throw new Error("db"); } } }).handlers.staffInbox(get())).status, 503);
  assert.equal((await harness({ limiter: null }).handlers.staffInbox(get())).status, 503);
});

test("inbox: configured page size, strict query (state enum, assignee uuid, opaque cursor), allow-list rows", async () => {
  const { handlers, calls } = harness();
  const ok = await handlers.staffInbox(get("/api/v1/support/staff/cases?limit=5&state=open&assignee=" + ASSIGNEE));
  assert.equal(ok.status, 200);
  const sent = input(calls, "inbox");
  assert.deepEqual([sent.state, sent.assigneeProfileId, (sent.page as { limit: number }).limit], ["open", ASSIGNEE, 5]);
  const body = await json(ok);
  assert.equal(body.next, null);
  assert.doesNotMatch(JSON.stringify(body), /leak|secret/);
  for (const query of ["limit=21", "limit=0", "state=hacked", "assignee=nope", "after=@@", "limit=1&limit=2", "x=1"]) assert.equal((await handlers.staffInbox(get("/api/v1/support/staff/cases?" + query))).status, 400, query);
});

test("case read: events always, evidence only on evidence=true, and the answer is an allow-list with no command key, audit id, private reference or signed URL", async () => {
  const { handlers, calls } = harness();
  assert.equal((await handlers.staffReadCase(get(), P)).status, 200);
  assert.equal(input(calls, "readCase").includeEvidence, false);
  const withEvidence = await handlers.staffReadCase(get(`/api/v1/support/staff/cases/${CASE_ID}?evidence=true`), P);
  assert.equal(calls.staff.filter(c => c.name === "readCase")[1]!.input.includeEvidence, true);
  const text = JSON.stringify(await json(withEvidence));
  assert.doesNotMatch(text, /leak|r2\/private|signedUrl|r2\.example|commandKey|auditId/);
  assert.match(text, /sha256/);
  assert.equal((await handlers.staffReadCase(get("/x?evidence=1"), P)).status, 400);
  assert.equal((await handlers.staffReadCase(get(), { caseId: "nope" })).status, 404);
  const wrong = harness({ staff: { readCase: async () => ({ ok: true, detail: { case: { ...caseRow, caseId: "00000000-0000-4000-8000-0000000000c9" }, events: [], evidence: null } }) as never } });
  assert.equal((await wrong.handlers.staffReadCase(get(), P)).status, 503, "a result for another case is never passed on");
});

test("assign, transition and notes: strict bodies, the expected revision is required, states and reason codes are checked, the Idempotency-Key is the command key, 201 new and 200 replay", async () => {
  const { handlers, calls } = harness();
  assert.equal((await handlers.staffTransition(post({ toState: "triaged", reasonCode: "triage_done", expectedRevision: 1 }), P)).status, 201);
  assert.deepEqual([input(calls, "transition").toState, input(calls, "transition").reasonCode, input(calls, "transition").expectedRevision], ["triaged", "triage_done", 1]);
  for (const body of [{ toState: "bogus", reasonCode: "x", expectedRevision: 1 }, { toState: "triaged", reasonCode: "Not Valid", expectedRevision: 1 }, { toState: "triaged", reasonCode: "x" }, { toState: "triaged", reasonCode: "x", expectedRevision: "1" }, { toState: "triaged", reasonCode: "x", expectedRevision: 0 }, { toState: "triaged", reasonCode: "x", expectedRevision: 1.5 }]) {
    assert.equal((await handlers.staffTransition(post(body), P)).status, 400, JSON.stringify(body));
  }
  for (const body of [{ assigneeProfileId: "nope", expectedRevision: 1 }, { expectedRevision: 1 }]) assert.equal((await handlers.staffAssign(post(body), P)).status, 400);
  assert.equal((await handlers.staffAssign(post({ assigneeProfileId: ASSIGNEE, expectedRevision: 1 }, { "idempotency-key": null }), P)).status, 400);
  assert.equal((await handlers.staffAssign(post({ assigneeProfileId: ASSIGNEE, expectedRevision: 1 }, { "idempotency-key": "short" }), P)).status, 400);
  const replay = harness({ staff: { assign: async () => okCommand({ replayed: true }) as never } });
  assert.equal((await replay.handlers.staffAssign(post({ assigneeProfileId: ASSIGNEE, expectedRevision: 1 }), P)).status, 200);
  assert.equal((await handlers.staffAddNote(post({ kind: "staff_note", body: "checked the artwork" }), P)).status, 201);
  assert.deepEqual(input(calls, "addNote").limits, { messageMaxChars: 500 });
  for (const body of [{ kind: "staff_evidence_ref", reference: "r2/key" }, { kind: "customer_message", body: "x" }, { kind: "staff_note", body: "" }, { kind: "staff_note", body: "x", reference: "r2/key" }]) assert.equal((await handlers.staffAddNote(post(body), P)).status, 400, JSON.stringify(body));
  const small = harness({ config: { maxJsonBytes: 100 } });
  assert.equal((await small.handlers.staffAddNote(post({ kind: "staff_note", body: "x".repeat(500) }), P)).status, 413);
});

test("notices and remedy reads are metadata allow-lists: no recipient, no rendered text, no staff, grant or key ids", async () => {
  const { handlers } = harness({ staff: { readRemedy: async () => ({ ok: true, remedy: { caseId: CASE_ID, caseState: "remedy_pending", caseRevision: 3, termsInForce: true, dryRuns: [{ dryRunId: CASE_ID, intendedEffect: "e", recordedAt: "t", staffGrantId: "leak" }],
    decision: { remedyDecisionId: DECISION_ID, remedyKind: "credit_adjustment", status: "authorized", originalPackageId: "p", originalFinalVersionId: "v", noticePlanId: "n", consentId: null, creditUnits: 5, orderLineId: null, refundMinorUnits: null, refundCurrency: null,
      replacementSourceVersionId: null, replacementSourceSha256: null, policyVersion: "pv", termsVersion: "tv", authorizedAt: "t", idempotencyKey: "leak", staffGrantId: "leak" } } }) as never } });
  const notices = await handlers.staffNotices(get(), P);
  assert.equal(notices.status, 200);
  assert.doesNotMatch(JSON.stringify(await json(notices)), /leak|recipient/);
  const remedy = await handlers.staffReadRemedy(get(), P);
  assert.equal(remedy.status, 200);
  const text = JSON.stringify(await json(remedy));
  assert.doesNotMatch(text, /leak/);
  assert.match(text, /creditUnits/);
  assert.equal((await handlers.staffNotices(get("/x?actor=1"), P)).status, 400);
});

const credit = { remedyKind: "credit_adjustment", remedyDecisionId: DECISION_ID, expectedRevision: 3, originalPackageId: "pkg-1", originalFinalVersionId: "ver-1", customerNoticePlanId: "plan-1", customerConsentId: null, creditUnits: 5 };
const refund = { remedyKind: "monetary_refund", remedyDecisionId: DECISION_ID, expectedRevision: 3, originalPackageId: "pkg-1", originalFinalVersionId: "ver-1", customerNoticePlanId: "plan-1", customerConsentId: "consent-1", medusaOrderLineId: "line-1", refundAmountMinorUnits: 1234, refundCurrency: "USD" };
const replacement = { remedyKind: "replacement_service", remedyDecisionId: DECISION_ID, expectedRevision: 3, originalPackageId: "pkg-1", originalFinalVersionId: "ver-1", customerNoticePlanId: "plan-1", customerConsentId: null, replacementSourceVersionId: "ver-2", replacementSourceSha256: "a".repeat(64) };

test("remedy authorization: exactly the kind's fields, the scope is derived from the case, the key is the Idempotency-Key, and with no step-up source the database receives stepUpAt null", async () => {
  const { handlers, calls } = harness();
  for (const body of [credit, refund, replacement]) assert.equal((await handlers.staffAuthorizeRemedy(post(body), P)).status, 201, body.remedyKind);
  const sent = calls.staff.filter(c => c.name === "authorizeRemedy").map(c => c.input);
  assert.deepEqual(sent.map(s => (s.remedy as { remedyKind: string }).remedyKind), ["credit_adjustment", "monetary_refund", "replacement_service"]);
  assert.equal(sent[0]!.idempotencyScope, `support-staff:remedy:${CASE_ID}`); assert.equal(sent[0]!.idempotencyKey, KEY); assert.equal(sent[0]!.stepUpAt, null);
  assert.deepEqual(sent[1]!.remedy, { remedyKind: "monetary_refund", medusaOrderLineId: "line-1", refundAmountMinorUnits: 1234, refundCurrency: "USD" });
  const bad = [
    { ...credit, creditUnits: 0 }, { ...credit, creditUnits: "5" }, { ...credit, refundCurrency: "USD" }, { ...refund, refundCurrency: "usd" }, { ...refund, refundAmountMinorUnits: 1.5 }, { ...refund, creditUnits: 5 },
    { ...replacement, replacementSourceSha256: "short" }, { ...credit, remedyKind: "gift" }, { ...credit, remedyDecisionId: "nope" }, { ...credit, stepUpAt: "2026-12-06T10:00:00Z" }, { ...credit, actorProfileId: OWNER }, { ...credit, expectedRevision: undefined },
  ];
  for (const body of bad) assert.equal((await handlers.staffAuthorizeRemedy(post(body), P)).status, 400, JSON.stringify(body));
  assert.equal((await handlers.staffAuthorizeRemedy(post([credit]), P)).status, 400);
  assert.equal(calls.staff.filter(c => c.name === "authorizeRemedy").length, 3);
});

test("step-up: only the session's marker reaches the database, a malformed marker is null, a failing source is 503, and a body can never carry one", async () => {
  const marked = harness({ stepUp: { current: async () => "2026-12-06T10:00:00.000Z" } });
  await marked.handlers.staffAuthorizeRemedy(post(credit), P);
  await marked.handlers.staffDryRunRemedy(post({ remedyDecisionId: DECISION_ID }), P);
  await marked.handlers.staffDecideQuarantine(post({ outcome: "released_for_rescan", reasonCode: "scan_clean", expectedRevision: 2 }), P);
  assert.deepEqual(["authorizeRemedy", "dryRunRemedy", "decideQuarantine"].map(name => input(marked.calls, name).stepUpAt), Array(3).fill("2026-12-06T10:00:00.000Z"));
  const junk = harness({ stepUp: { current: async () => "yesterday" } });
  await junk.handlers.staffDryRunRemedy(post({ remedyDecisionId: DECISION_ID }), P);
  assert.equal(input(junk.calls, "dryRunRemedy").stepUpAt, null);
  const broken = harness({ stepUp: { current: async () => { throw new Error("x"); } } });
  assert.equal((await broken.handlers.staffDryRunRemedy(post({ remedyDecisionId: DECISION_ID }), P)).status, 503);
  assert.equal(broken.calls.staff.length, 0);
  assert.equal((await marked.handlers.staffDryRunRemedy(post({ remedyDecisionId: DECISION_ID, stepUpAt: "2026-12-06T10:00:00Z" }), P)).status, 400);
  assert.equal((await marked.handlers.staffDecideQuarantine(post({ outcome: "confirmed_threat", reasonCode: "x", expectedRevision: 1, stepUpAt: "2026-12-06T10:00:00Z" }), P)).status, 400);
});

test("dry run and quarantine decision: strict bodies, fixed projections, replays are 200", async () => {
  const { handlers, calls } = harness();
  const dry = await handlers.staffDryRunRemedy(post({ remedyDecisionId: DECISION_ID }), P);
  assert.equal(dry.status, 201);
  assert.deepEqual(Object.keys((await json(dry)).dryRun).sort(), ["caseId", "dryRunId", "intendedEffect", "remedyDecisionId", "replayed"]);
  assert.equal((await handlers.staffDecideQuarantine(post({ outcome: "confirmed_threat", reasonCode: "scan_hit", expectedRevision: 3 }), P)).status, 201);
  assert.equal(input(calls, "decideQuarantine").outcome, "confirmed_threat");
  for (const body of [{ outcome: "released", reasonCode: "x", expectedRevision: 1 }, { outcome: "confirmed_threat", reasonCode: "BAD", expectedRevision: 1 }, { outcome: "confirmed_threat", reasonCode: "x" }]) assert.equal((await handlers.staffDecideQuarantine(post(body), P)).status, 400, JSON.stringify(body));
  assert.equal((await handlers.staffDryRunRemedy(post({}), P)).status, 400);
  const replay = harness({ staff: { dryRunRemedy: async () => ({ ok: true, caseId: CASE_ID, remedyDecisionId: DECISION_ID, dryRunId: CASE_ID, intendedEffect: "e", replayed: true }) as never } });
  assert.equal((await replay.handlers.staffDryRunRemedy(post({ remedyDecisionId: DECISION_ID }), P)).status, 200);
});

test("a customer is not staff by being signed in: the handler never decides authority itself, so a profile with no grant gets the database's answer (DENIED is 403) and no role check lives in the HTTP layer", async () => {
  const denied = harness({ staff: { inbox: async () => ({ ok: false, code: "DENIED" }) as never, readCase: async () => ({ ok: false, code: "DENIED" }) as never } });
  for (const response of [await denied.handlers.staffInbox(get()), await denied.handlers.staffReadCase(get(), P)]) {
    assert.equal(response.status, 403);
    assert.equal(await code(response), "SUPPORT_FORBIDDEN");
  }
  const source = readFileSync(new URL("../src/support/support-http.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(source, /isStaff|isAdmin|\brole\b|hasPermission/i);
});

test("review fixes: a staff actor's grant reference never leaves, a cross-site or prefetch staff read is refused before the session is read, and permanent refusals are 409 not retryable 503", async () => {
  const GRANT = "00000000-0000-4000-8000-0000000000e1";
  const { handlers } = harness({ staff: { readCase: async () => ({ ok: true, detail: { case: caseRow, evidence: [{ evidenceId: CASE_ID, eventSeq: 2, kind: "staff_note", visibility: "internal", body: "n", sha256: null, addedByKind: "staff", addedByRef: GRANT, at: "t" }],
    events: [{ seq: 2, eventKind: "state_changed", fromState: "open", toState: "triaged", actorKind: "staff", actorRef: GRANT, reasonCode: "triage", at: "t" }, { seq: 1, eventKind: "opened", fromState: null, toState: "open", actorKind: "customer", actorRef: OWNER, reasonCode: "intake", at: "t" }] } }) as never } });
  const text = JSON.stringify(await json(await handlers.staffReadCase(get(`/api/v1/support/staff/cases/${CASE_ID}?evidence=true`), P)));
  assert.doesNotMatch(text, new RegExp(GRANT));
  const hostile = harness();
  for (const headers of [{ cookie: cookies(), "sec-fetch-site": "cross-site" }, { cookie: cookies(), "sec-fetch-site": "same-site" }, { cookie: cookies(), "sec-purpose": "prefetch" }, { cookie: cookies(), purpose: "prefetch" }]) {
    assert.equal((await hostile.handlers.staffReadCase(get("/x", headers), P)).status, 403, JSON.stringify(headers));
  }
  assert.deepEqual([hostile.calls.verify, hostile.calls.limiter.length, hostile.calls.staff.length], [0, 0, 0]);
  for (const headers of [{ cookie: cookies(), "sec-fetch-site": "same-origin" }, { cookie: cookies(), "sec-fetch-site": "none" }]) assert.equal((await hostile.handlers.staffInbox(get("/x", headers))).status, 200);
  for (const reason of ["INVALID_ASSIGNEE", "ALREADY_ASSIGNED", "USE_ASSIGN", "USE_RECONCILIATION"]) {
    const response = await harness({ staff: { transition: async () => ({ ok: false, code: reason }) as never } }).handlers.staffTransition(post({ toState: "triaged", reasonCode: "x", expectedRevision: 1 }), P);
    assert.equal(response.status, 409, reason);
    assert.equal((await json(response)).error.reason, reason);
  }
});

const OP = "op-1";
test("SA10c reconciliation: read is an allow-list with no grant ids, propose and approve carry only named fields plus the session step-up, escalate needs no step-up, and the actor is never from the request", async () => {
  const { handlers, calls } = harness({ stepUp: { current: async () => "2026-12-06T10:00:00.000Z" } });
  const read = await handlers.staffReadReconciliation(get(), P);
  assert.equal(read.status, 200);
  const text = JSON.stringify(await json(read));
  assert.doesNotMatch(text, /leak|GrantId/);
  assert.match(text, /evidence-1/);
  const proposal = { subjectKind: "reservation", subjectId: CASE_ID, outcome: "reconciled_delivered", operationId: OP, expectedRevision: 4 };
  assert.equal((await handlers.staffProposeReconciliation(post(proposal), P)).status, 201);
  assert.deepEqual([input(calls, "proposeReconciliation").stepUpAt, input(calls, "proposeReconciliation").actorProfileId, input(calls, "proposeReconciliation").commandKey], ["2026-12-06T10:00:00.000Z", STAFF, KEY]);
  assert.equal((await handlers.staffApproveReconciliation(post({ proposalId: DECISION_ID, operationId: OP, expectedRevision: 4 }), P)).status, 201);
  assert.equal(input(calls, "approveReconciliation").proposalId, DECISION_ID);
  assert.equal((await handlers.staffEscalateReconciliation(post({ reasonCode: "needs_human", expectedRevision: 4 }), P)).status, 201);
  assert.equal("stepUpAt" in input(calls, "escalateReconciliation"), false, "escalation is not a step-up command");
  const bad = [
    [handlers.staffProposeReconciliation, { ...proposal, outcome: "released" }], [handlers.staffProposeReconciliation, { ...proposal, subjectKind: "wallet" }], [handlers.staffProposeReconciliation, { ...proposal, evidenceRef: "x" }],
    [handlers.staffProposeReconciliation, { ...proposal, evidenceKind: "persisted_delivered" }], [handlers.staffProposeReconciliation, { ...proposal, operationId: "bad id" }], [handlers.staffProposeReconciliation, { ...proposal, amount: 5 }],
    [handlers.staffApproveReconciliation, { proposalId: "nope", operationId: OP, expectedRevision: 4 }], [handlers.staffApproveReconciliation, { proposalId: DECISION_ID, operationId: OP, expectedRevision: 4, outcome: "reconciled_delivered" }],
    [handlers.staffEscalateReconciliation, { reasonCode: "Bad Code", expectedRevision: 4 }], [handlers.staffEscalateReconciliation, { reasonCode: "x", expectedRevision: 4, actorProfileId: OWNER }],
  ] as const;
  for (const [handler, body] of bad) assert.equal((await handler(post(body), P)).status, 400, JSON.stringify(body));
  assert.equal(calls.staff.filter(c => /Reconciliation/.test(c.name)).length, 4);
});

test("SA10c reconciliation refusals: evidence and approver rules are 409 with their fixed reason, missing proposal or subject 404, and a hold never moves from this layer", async () => {
  const run = async (name: "proposeReconciliation" | "approveReconciliation", code: string) => {
    const { handlers } = harness({ staff: { [name]: async () => ({ ok: false, code }) as never } });
    return name === "proposeReconciliation"
      ? handlers.staffProposeReconciliation(post({ subjectKind: "reservation", subjectId: CASE_ID, outcome: "reconciled_uncharged_failure", operationId: OP, expectedRevision: 1 }), P)
      : handlers.staffApproveReconciliation(post({ proposalId: DECISION_ID, operationId: OP, expectedRevision: 1 }), P);
  };
  for (const reason of ["EVIDENCE_REQUIRED", "EVIDENCE_CHANGED", "EVIDENCE_INVALID", "SAME_APPROVER", "PROPOSER_NOT_ACTIVE", "NOT_RECONCILING", "OPERATION_MISMATCH", "LEDGER_IDEMPOTENCY_CONFLICT", "ALREADY_ESCALATED"]) {
    const response = await run("approveReconciliation", reason);
    assert.equal(response.status, 409, reason);
    assert.equal((await json(response)).error.reason, reason);
  }
  assert.equal((await run("approveReconciliation", "PROPOSAL_NOT_FOUND")).status, 404);
  assert.equal((await run("proposeReconciliation", "SUBJECT_NOT_FOUND")).status, 404);
  assert.equal((await run("proposeReconciliation", "DENIED")).status, 403);
  const source = readFileSync(new URL("../src/support/support-http.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(source, /vynvori_ledger|hold_settle|hold_release|@vynvori\/db\/ledger/i, "the HTTP layer names no ledger table, function or module");
  const runtime = readFileSync(new URL("../src/server/support-runtime.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(runtime, /@vynvori\/db\/ledger|vynvori_ledger/);
  // SA10d: the runtime takes the evidence port from the one ledger composition file, and that file pins it to undefined: no provider-outcome evidence source exists, so propose and approve stay EVIDENCE_REQUIRED.
  const composition = readFileSync(new URL("../src/server/support-ledger-ports.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.equal([...composition.matchAll(/providerEvidence/g)].length, 3, "declared, defaulted and returned, nowhere assigned a value");
  assert.doesNotMatch(composition, /providerEvidence:\s*(?!undefined)[^\s]/, "no provider-outcome evidence port is wired");
  assert.match(runtime, /\{ providerEvidence \}, \{ stepUpMaxAgeSeconds \}/, "propose and approve are given only the composition's evidence port");
});

test("SA10c: the reconciliation read refuses a cross-site or prefetch request before the session, and stale revision, closed case and a repeated escalation are fixed answers", async () => {
  const hostile = harness();
  for (const headers of [{ cookie: cookies(), "sec-fetch-site": "cross-site" }, { cookie: cookies(), "sec-purpose": "prefetch" }]) assert.equal((await hostile.handlers.staffReadReconciliation(get("/x", headers), P)).status, 403);
  assert.deepEqual([hostile.calls.verify, hostile.calls.limiter.length, hostile.calls.staff.length], [0, 0, 0]);
  const escalate = async (value: Record<string, unknown>) => {
    const response = await harness({ staff: { escalateReconciliation: async () => value as never } }).handlers.staffEscalateReconciliation(post({ reasonCode: "needs_human", expectedRevision: 2 }), P);
    return [response.status, await json(response)] as const;
  };
  const stale = await escalate({ ok: false, code: "STALE_REVISION", currentRevision: 9 });
  assert.deepEqual([stale[0], stale[1].error.code, stale[1].error.currentRevision], [409, "SUPPORT_CONFLICT", 9]);
  assert.deepEqual([(await escalate({ ok: false, code: "CASE_CLOSED" }))[0], (await escalate({ ok: false, code: "ALREADY_ESCALATED", escalationId: DECISION_ID }))[0]], [409, 409]);
  assert.doesNotMatch(JSON.stringify((await escalate({ ok: false, code: "ALREADY_ESCALATED", escalationId: DECISION_ID }))[1]), new RegExp(DECISION_ID));
  const replay = await escalate({ ok: true, caseId: CASE_ID, escalationId: DECISION_ID, replayed: true });
  assert.equal(replay[0], 200);
  for (const extra of [{ stepUpAt: "2026-12-06T10:00:00Z" }, { ledgerId: "x" }]) assert.equal((await harness().handlers.staffProposeReconciliation(post({ subjectKind: "reservation", subjectId: CASE_ID, outcome: "reconciled_delivered", operationId: OP, expectedRevision: 1, ...extra }), P)).status, 400);
});
