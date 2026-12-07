import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { createElement, Fragment, isValidElement, type ReactNode } from "react";
import { request, staffAssign, staffCase, staffEscalate, staffInbox, staffNote, staffNotices, staffReconciliation, staffRemedy, staffTransition } from "../src/support/ui/support-client";
import {
  STAFF_CASES, staffCaseAnswer, staffCommandAnswer, staffErrorAnswer, staffInboxAnswer, staffNoticesAnswer, staffReconciliationAnswer, staffRemedyAnswer,
} from "../src/support/ui/support-fixtures";
import {
  CASE_KINDS, CASE_STATES, REFUSAL_TEXT, STAFF_KIND_LABEL, STAFF_PROBLEM_TEXT, STAFF_STATE_LABEL, TRANSITION_TARGETS, commandOutcome, noteReady, problemBody, profileIdReady, readCaseDetail,
  readCommand, readEscalation, readInbox, readNotices, readReconciliation, readRemedy, readState, reasonReady, staffCaseHref, staffProblemFor, type StaffProblemKind, type StaffScreen,
} from "../src/support/ui/staff-model";
import { StaffCaseScreen, StaffInboxScreen, StaffProblemBlock, type CaseForms, type CaseSections, type CommandForm } from "../src/support/ui/staff-screens";

// M8a SA11 (staff). The staff screens: the model that reads the SA10b/SA10c answers, the presentational screens, the staff paths of the one fetch file, the two gated pages.
// Pure and deterministic: no network, no browser, no database. Every value is SYNTHETIC. axe, widths, keyboard and the hydrated container are scripts/browser-support.mjs and
// count only when CI runs it; here they are NOT_RUN.
const web = resolve(import.meta.dirname, "..");
const read = (file: string) => readFileSync(resolve(web, file), "utf8");
type El = Readonly<{ tag: string; props: Record<string, unknown>; kids: readonly Node[] }>;
type Node = El | string;
function expand(node: ReactNode): Node[] {
  if (node === null || node === undefined || typeof node === "boolean") return [];
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (Array.isArray(node)) return node.flatMap(expand);
  if (!isValidElement(node)) return [];
  const { type, props } = node as unknown as { type: unknown; props: Record<string, unknown> };
  if (type === Fragment) return expand(props.children as ReactNode);
  if (typeof type === "function") return expand((type as (p: unknown) => ReactNode)(props));
  return [{ tag: String(type), props, kids: expand(props.children as ReactNode) }];
}
const isEl = (node: Node): node is El => typeof node !== "string";
function all(nodes: readonly Node[], out: El[] = []): El[] { for (const node of nodes) if (isEl(node)) { out.push(node); all(node.kids, out); } return out; }
const text = (node: Node): string => isEl(node) ? node.kids.map(text).join("") : node;
const flat = (nodes: readonly Node[]) => nodes.map(text).join(" ").replace(/\s+/g, " ").trim();
const byTag = (nodes: readonly Node[], ...tags: string[]) => all(nodes).filter(el => tags.includes(el.tag));
const hrefs = (nodes: readonly Node[]) => byTag(nodes, "a").map(el => String(el.props.href));
const ready = <T,>(data: T): StaffScreen<T> => ({ status: "ready", data });
const [OPEN, RECON, QUARANTINE, DONE] = STAFF_CASES as unknown as readonly [(typeof STAFF_CASES)[0], (typeof STAFF_CASES)[0], (typeof STAFF_CASES)[0], (typeof STAFF_CASES)[0]];
const detail = (row: (typeof STAFF_CASES)[number], evidence = false) => readCaseDetail(staffCaseAnswer(row, evidence))!;
const form = (over: Partial<CommandForm> = {}): CommandForm => ({ values: {}, onChange: () => {}, onSend: () => {}, ready: false, busy: false, problem: null, done: false, ...over });
const forms = (over: Partial<CaseForms> = {}): CaseForms => ({ assign: form(), transition: form({ values: { toState: "" } }), note: form(), escalate: form(), ...over });
const wrap = <T,>(state: StaffScreen<T>) => ({ state, onLoad: () => {} });
const sections = (over: Partial<{ [K in keyof CaseSections]: StaffScreen<unknown> }> = {}): CaseSections => ({
  evidence: wrap({ status: "idle" }), notices: wrap({ status: "idle" }), remedy: wrap({ status: "idle" }), reconciliation: wrap({ status: "idle" }),
  ...(Object.fromEntries(Object.entries(over).map(([name, state]) => [name, wrap(state as StaffScreen<unknown>)])) as Partial<CaseSections>),
});
const PROBLEMS = Object.keys(STAFF_PROBLEM_TEXT) as StaffProblemKind[];

// ---------- model ----------

test("staff model: the inbox, the case, notices, remedy and reconciliation read as the routes answer them; extra fields are dropped; one bad item makes the answer unreadable", () => {
  assert.equal(readInbox(staffInboxAnswer())!.items.length, 4);
  assert.equal(readInbox(staffInboxAnswer(STAFF_CASES, "abc_1"))!.next, "abc_1");
  assert.equal(readInbox({ cases: [{ ...OPEN, secret: "leak" }, { nope: 1 }], next: null }), null);
  assert.deepEqual(Object.keys(readInbox({ cases: [{ ...OPEN, secret: "leak" }], next: null })!.items[0]!).sort(), ["assigneeProfileId", "caseId", "createdAt", "kind", "revision", "state", "updatedAt"]);
  for (const bad of [{ ...OPEN, kind: "refund" }, { ...OPEN, state: "approved" }, { ...OPEN, revision: -1 }, { ...OPEN, caseId: "x" }, { ...OPEN, assigneeProfileId: "x" }]) assert.equal(readInbox({ cases: [bad], next: null }), null, JSON.stringify(bad));
  for (const next of ["", "a b", 5]) assert.equal(readInbox({ cases: [], next }), null);
  const withEvidence = detail(OPEN, true);
  assert.equal(withEvidence.evidence!.length, 1);
  assert.equal(detail(OPEN).evidence, null);
  assert.equal(readCaseDetail({ ...staffCaseAnswer(OPEN, true), evidence: [{ nope: 1 }] }), null);
  assert.equal(readCaseDetail({ ...staffCaseAnswer(OPEN), events: [{ seq: 1 }] }), null);
  assert.equal(readNotices(staffNoticesAnswer())!.length, 1);
  assert.equal(readNotices({ notices: [{ noticeId: "x" }] }), null);
  assert.equal(readRemedy(staffRemedyAnswer())!.termsInForce, false);
  assert.equal(readRemedy({ remedy: { ...staffRemedyAnswer().remedy, decision: { nope: 1 } } }), null);
  assert.equal(readReconciliation(staffReconciliationAnswer())!.proposals.length, 1);
  assert.equal(readReconciliation({ reconciliation: { ...staffReconciliationAnswer().reconciliation, escalation: { escalationId: "x" } } }), null);
  assert.deepEqual(readCommand(staffCommandAnswer(OPEN)), { caseId: OPEN.caseId, state: "triaged", revision: 2, replayed: false });
  assert.equal(readCommand({ case: { caseId: OPEN.caseId, state: "approved", revision: 2, replayed: false } }), null);
  assert.equal(readEscalation({ escalation: { escalationId: OPEN.caseId, caseId: OPEN.caseId, replayed: false } }), true);
  assert.equal(readEscalation({ escalation: { escalationId: "x" } }), false);
  assert.equal(CASE_KINDS.length, Object.keys(STAFF_KIND_LABEL).length);
  assert.equal(CASE_STATES.length, Object.keys(STAFF_STATE_LABEL).length);
  assert.ok(!TRANSITION_TARGETS.includes("assigned" as never) && TRANSITION_TARGETS.length === CASE_STATES.length - 1, "assigned only through assign");
});

test("staff model: the error code decides the problem; a refusal shows only the fixed phrase of a known reason; the server message and an unknown code are never shown", () => {
  const code = (c: string, status = 409, extra: Record<string, unknown> = {}) => staffProblemFor(status, staffErrorAnswer(c, extra));
  assert.deepEqual(["SUPPORT_DISABLED", "SUPPORT_NOT_CONFIGURED", "SUPPORT_AUTH_REQUIRED", "SUPPORT_FORBIDDEN", "SUPPORT_NOT_FOUND", "SUPPORT_RATE_LIMITED", "SUPPORT_CASE_CLOSED", "SUPPORT_LIMIT_EXCEEDED", "SUPPORT_UNAVAILABLE"].map(c => code(c).kind),
    ["closed", "not_configured", "sign_in", "no_access", "not_found", "rate_limited", "case_closed", "too_long", "unavailable"]);
  assert.deepEqual(code("SUPPORT_CONFLICT", 409, { currentRevision: 7 }), { kind: "conflict", retryable: false, currentRevision: 7 });
  assert.equal(code("SUPPORT_CONFLICT", 409, { currentRevision: "7" }).currentRevision, undefined);
  const refused = code("SUPPORT_REFUSED", 409, { reason: "ILLEGAL_TRANSITION" });
  assert.equal(problemBody(refused), REFUSAL_TEXT.ILLEGAL_TRANSITION);
  assert.equal(problemBody(code("SUPPORT_REFUSED", 409, { reason: "SOMETHING_NEW" })), STAFF_PROBLEM_TEXT.refused.body);
  assert.equal(problemBody(code("SUPPORT_REFUSED", 409, { reason: "<script>alert(1)</script>" })), STAFF_PROBLEM_TEXT.refused.body);
  assert.deepEqual([401, 403, 404, 429, 500, 503, 418].map(status => staffProblemFor(status, null).kind), ["sign_in", "no_access", "not_found", "rate_limited", "unavailable", "unavailable", "unavailable"]);
  assert.equal(staffProblemFor(500, { error: { code: "SOMETHING_NEW", message: "<b>" } }).kind, "unavailable");
});

test("staff model: a read's screen state; a lost or faulted command is 'unconfirmed', a refusal keeps its kind, and an unexpected 2xx shape is never success", () => {
  assert.equal(readState({ status: 200, body: staffInboxAnswer([]) }, readInbox, page => page.items.length === 0).status, "empty");
  assert.equal(readState({ status: 200, body: staffInboxAnswer() }, readInbox).status, "ready");
  assert.deepEqual(readState({ status: 200, body: { cases: 1 } }, readInbox), { status: "problem", problem: { kind: "unavailable", retryable: true } });
  assert.deepEqual(readState(null, readInbox), { status: "problem", problem: { kind: "unavailable", retryable: true } });
  assert.deepEqual(readState({ status: 403, body: staffErrorAnswer("SUPPORT_FORBIDDEN") }, readInbox), { status: "problem", problem: { kind: "no_access", retryable: false } });
  assert.equal(commandOutcome({ status: 201, body: staffCommandAnswer(OPEN) }).ok, true);
  assert.equal(commandOutcome({ status: 200, body: {} }).ok, false);
  assert.deepEqual(commandOutcome(null), { ok: false, problem: { kind: "send_unconfirmed", retryable: true } });
  assert.deepEqual(commandOutcome({ status: 503, body: staffErrorAnswer("SUPPORT_UNAVAILABLE") }), { ok: false, problem: { kind: "send_unconfirmed", retryable: true } });
  const refused = commandOutcome({ status: 409, body: staffErrorAnswer("SUPPORT_REFUSED", { reason: "USE_ASSIGN" }) });
  assert.ok(!refused.ok && refused.problem.kind === "refused" && refused.problem.reason === "USE_ASSIGN");
  assert.equal(commandOutcome({ status: 201, body: { escalation: { escalationId: OPEN.caseId, caseId: OPEN.caseId, replayed: false } } }, readEscalation).ok, true);
  assert.equal(commandOutcome({ status: 201, body: {} }, readEscalation).ok, false);
});

test("staff model: form gates accept only what the routes accept", () => {
  assert.deepEqual(["needs_human", "a", "Needs", "1x", "", "has space", "x".repeat(65)].map(reasonReady), [true, true, false, false, false, false, false]);
  assert.deepEqual([OPEN.caseId, OPEN.caseId.toUpperCase(), "x", ""].map(profileIdReady), [true, true, false, false]);
  assert.deepEqual(["", "  ", "a"].map(noteReady), [false, false, true]);
  assert.equal(staffCaseHref(OPEN.caseId), `/staff/support/${OPEN.caseId}`);
});

// ---------- screens ----------

test("inbox: each case shows its kind, status, assignee, revision and a link to the case; filter and 'show more' behave; one h1", () => {
  const tree = expand(createElement(StaffInboxScreen, { state: ready({ items: readInbox(staffInboxAnswer())!.items, next: "c1" }), filter: { value: "", onChange: () => {}, onApply: () => {} } }));
  assert.equal(flat(byTag(tree, "h1")), "Case inbox");
  for (const row of STAFF_CASES) assert.ok(hrefs(tree).includes(staffCaseHref(row.caseId)), row.caseId);
  const words = flat(tree);
  assert.ok(words.includes("Unassigned") && words.includes("Assigned to 00000000") && words.includes("Revision 4"));
  assert.equal(byTag(tree, "label").length, 1);
  assert.equal(byTag(tree, "select")[0]!.props.id, byTag(tree, "label")[0]!.props.htmlFor);
  assert.equal(byTag(tree, "option").length, CASE_STATES.length + 1);
  assert.deepEqual(byTag(tree, "button").map(el => flat([el])), ["Apply filter", "Show more cases"]);
  const failed = expand(createElement(StaffInboxScreen, { state: ready({ items: readInbox(staffInboxAnswer())!.items, next: "c1" }), actions: { moreProblem: { kind: "unavailable", retryable: true } } }));
  assert.equal(all(failed).filter(el => el.props.role === "alert").length, 1);
  for (const status of ["loading", "idle"] as const) assert.ok(all(expand(createElement(StaffInboxScreen, { state: { status } }))).some(el => el.props.role === "status"));
  assert.match(flat(expand(createElement(StaffInboxScreen, { state: { status: "empty" } }))), /No cases/);
});

test("inbox: a caller without the grant sees the closed state of the screen and no case; each problem has one alert and a retry only when retrying can help", () => {
  const denied = expand(createElement(StaffInboxScreen, { state: { status: "problem", problem: { kind: "no_access", retryable: false } } }));
  assert.match(flat(denied), /This area is not open to your account/);
  assert.equal(byTag(denied, "a").length, 1, "only the navigation");
  for (const kind of PROBLEMS) {
    const retryable = kind === "rate_limited" || kind === "unavailable" || kind === "send_unconfirmed";
    const tree = expand(createElement(StaffProblemBlock, { problem: { kind, retryable }, onRetry: () => {} }));
    assert.equal(byTag(tree, "button").length, retryable ? 1 : 0, kind);
    assert.equal(all(tree)[0]!.props.role, "alert", kind);
    assert.ok(flat(tree).includes(STAFF_PROBLEM_TEXT[kind].title), kind);
  }
});

test("case: summary, timeline and the three commands with labelled fields; a resolved case says so; the reconciliation section and escalate show only where they apply", () => {
  const tree = expand(createElement(StaffCaseScreen, { state: ready(detail(OPEN)), forms: forms(), sections: sections() }));
  assert.equal(byTag(tree, "h1").length, 1);
  assert.equal(flat(byTag(tree, "h1")), STAFF_KIND_LABEL.quality_issue);
  assert.ok(flat(tree).includes("Revision 1") || flat(tree).includes("Revision"));
  const labels = byTag(tree, "label"), fields = byTag(tree, "input", "textarea", "select");
  assert.equal(labels.length, fields.length);
  for (const label of labels) assert.ok(fields.some(field => field.props.id === label.props.htmlFor), String(label.props.htmlFor));
  const ids = all(tree).map(el => el.props.id).filter((id): id is string => typeof id === "string");
  assert.equal(new Set(ids).size, ids.length, "ids unique");
  assert.deepEqual(byTag(tree, "button").map(el => flat([el])).filter(name => /Assign|Move|Add note|Escalate/.test(name)), ["Assign case", "Move case", "Add note"]);
  assert.equal(all(tree).filter(el => el.props["data-sp-section"] === "sp-reconciliation").length, 0);
  assert.equal(all(tree).filter(el => el.props["data-sp-section"] === "quarantine").length, 0);
  const recon = expand(createElement(StaffCaseScreen, { state: ready(detail(RECON)), forms: forms(), sections: sections() }));
  assert.equal(all(recon).filter(el => el.props["data-sp-section"] === "sp-reconciliation").length, 1);
  assert.ok(byTag(recon, "button").some(el => flat([el]) === "Escalate case"));
  const held = expand(createElement(StaffCaseScreen, { state: ready(detail(QUARANTINE)), forms: forms(), sections: sections() }));
  assert.equal(all(held).filter(el => el.props["data-sp-section"] === "quarantine").length, 1);
  assert.match(flat(expand(createElement(StaffCaseScreen, { state: ready(detail(DONE)), forms: forms(), sections: sections() }))), /This case is resolved/);
  assert.match(flat(tree), /Decisions not available here/);
});

test("case: no control exists for the decisions that need a fresh sign-in check, and the screen says so", () => {
  const trees = [OPEN, RECON, QUARANTINE, DONE].map(row => expand(createElement(StaffCaseScreen, { state: ready(detail(row)), forms: forms(), sections: sections() })));
  const banned = [/authori[sz]e remedy/i, /dry run/i, /propose/i, /approve/i, /decide/i, /release/i, /refund/i];
  for (const tree of trees) {
    const controls = [...byTag(tree, "button"), ...byTag(tree, "input", "select", "textarea")].map(el => `${flat([el])} ${String(el.props.id ?? "")}`).join(" | ");
    for (const word of banned) assert.doesNotMatch(controls, word, controls);
  }
});

test("case: each lazy section starts idle with one load button, then shows loading, empty, problem or its rows, and the live region of a command is stable", () => {
  const base = (over: Parameters<typeof sections>[0]) => expand(createElement(StaffCaseScreen, { state: ready(detail(RECON)), forms: forms(), sections: sections(over) }));
  const idleTree = base({});
  assert.deepEqual(byTag(idleTree, "button").map(el => flat([el])).filter(name => /^Load/.test(name)), ["Load evidence", "Load notices", "Load remedy record", "Load reconciliation"]);
  assert.equal(all(base({ evidence: { status: "loading" } })).filter(el => el.props["data-sp-section-state"] === "loading").length, 1);
  assert.equal(all(base({ remedy: { status: "problem", problem: { kind: "unavailable", retryable: true } } })).filter(el => el.tag === "h4" && el.props.className === "sp-h2").length, 1, "a section's problem heading is one level below the section");
  const failed = base({ remedy: { status: "problem", problem: { kind: "no_access", retryable: false } } });
  assert.match(flat(failed), /This area is not open to your account/);
  const evidence = expand(createElement(StaffCaseScreen, { state: ready(detail(OPEN, true)), forms: forms(), sections: { ...sections(), evidence: { state: ready(detail(OPEN, true).evidence!), onLoad: () => {} } } }));
  assert.match(flat(evidence), /The print has a mark on it\./);
  assert.ok(all(evidence).some(el => el.props.className === "sp-message" && el.props.dir === "auto"), "a body is a text node in a pre-wrap paragraph with its own direction, never markup");
  const before = expand(createElement(StaffCaseScreen, { state: ready(detail(OPEN)), forms: forms(), sections: sections() }));
  const after = expand(createElement(StaffCaseScreen, { state: ready(detail(OPEN)), forms: forms({ note: form({ done: true }) }), sections: sections() }));
  const live = (tree: Node[]) => all(tree).filter(el => el.props.role === "status" && el.props.className === "sp-sent");
  assert.equal(live(before).length, 3);
  assert.equal(live(after).length, 3);
  assert.equal(flat(live(after).filter(el => el.props["data-sp-sent"] === "true")), "The note was added.");
  assert.equal(flat(live(before)), "");
});

test("case: a command's button follows its gate and busy flag, shows its failure once as an alert, and sends only when allowed", () => {
  let sends = 0;
  const run = (over: Partial<CommandForm>) => {
    const tree = expand(createElement(StaffCaseScreen, { state: ready(detail(OPEN)), forms: forms({ note: form({ onSend: () => { sends += 1; }, ...over }) }), sections: sections() }));
    const button = byTag(tree, "button").find(el => flat([el]) === (over.busy ? "Sending…" : "Add note"))!;
    (button.props.onClick as () => void)();
    return { tree, button };
  };
  assert.equal(run({ ready: false }).button.props["aria-disabled"], "true");
  assert.equal(run({ ready: true, busy: true }).button.props["aria-disabled"], "true");
  assert.equal(sends, 0);
  assert.equal(run({ ready: true }).button.props["aria-disabled"], undefined);
  assert.equal(sends, 1);
  const failing = run({ ready: true, problem: { kind: "refused", retryable: false, reason: "USE_ASSIGN" } }).tree;
  assert.equal(all(failing).filter(el => el.props.role === "alert").length, 1);
  assert.match(flat(failing), /Use Assign to set the assignee\./);
});

test("every staff screen state: unique ids, plain /staff links only, no raw markup, no money or time promise wording", () => {
  const trees: Node[][] = [
    ...(["loading", "idle", "empty"] as const).map(status => expand(createElement(StaffInboxScreen, { state: { status } }))),
    ...(["loading", "idle"] as const).map(status => expand(createElement(StaffCaseScreen, { state: { status } }))),
    ...PROBLEMS.flatMap(kind => [createElement(StaffInboxScreen, { state: { status: "problem", problem: { kind, retryable: true } }, actions: { onRetry: () => {} } }), createElement(StaffCaseScreen, { state: { status: "problem", problem: { kind, retryable: false } } })].map(expand)),
    ...STAFF_CASES.map(row => expand(createElement(StaffCaseScreen, { state: ready(detail(row, true)), forms: forms({ transition: form({ problem: { kind: "conflict", retryable: false, currentRevision: 3 } }) }),
      sections: { evidence: { state: ready(detail(row, true).evidence!), onLoad: () => {} }, notices: { state: ready(readNotices(staffNoticesAnswer())!), onLoad: () => {} },
        remedy: { state: ready(readRemedy(staffRemedyAnswer())!), onLoad: () => {} }, reconciliation: { state: ready(readReconciliation(staffReconciliationAnswer())!), onLoad: () => {} } } }))),
  ];
  const rawHtml = ["dangerously", "SetInner", "HTML"].join("");
  const banned = [/guarantee/i, /within \d/i, /business day/i, /\$|£|€/];
  for (const tree of trees) {
    const ids = all(tree).map(el => el.props.id).filter((id): id is string => typeof id === "string");
    assert.equal(new Set(ids).size, ids.length, ids.join(","));
    for (const word of banned) assert.doesNotMatch(flat(tree), word);
    for (const el of all(tree)) {
      assert.ok(!(rawHtml in el.props), el.tag);
      assert.ok(el.tag !== "a" || (typeof el.props.href === "string" && /^\/staff\/support(?:\/|$)/.test(el.props.href)), `${el.tag} ${String(el.props.href)}`);
      assert.ok(!["img", "iframe", "form"].includes(el.tag), el.tag);
      if (el.tag === "button") assert.equal(el.props.type, "button");
    }
  }
});

// ---------- the staff paths of the one fetch file ----------

async function withFetch<T>(responder: (path: string) => { status: number; body?: unknown } | "throw", run: () => Promise<T>): Promise<{ result: T; calls: { path: string; init: RequestInit }[] }> {
  const calls: { path: string; init: RequestInit }[] = [], original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    calls.push({ path: String(input), init });
    const answer = responder(String(input));
    if (answer === "throw") throw new TypeError("network");
    return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), { status: answer.status });
  }) as typeof fetch;
  try { return { result: await run(), calls }; } finally { globalThis.fetch = original; }
}
const ID = OPEN.caseId, KEY = "11111111-2222-4333-8444-555555555555";

test("staff client: only the fixed staff paths go out, with the right method; anything else is refused without a request", async () => {
  const refused: [string, "GET" | "POST"][] = [
    [`/api/v1/support/staff/cases/${ID}/assign`, "GET"], [`/api/v1/support/staff/cases/${ID}`, "POST"], [`/api/v1/support/staff/cases/${ID}/remedy`, "POST"],
    [`/api/v1/support/staff/cases/${ID}/remedy/dry-run`, "POST"], [`/api/v1/support/staff/cases/${ID}/quarantine-decision`, "POST"], [`/api/v1/support/staff/cases/${ID}/reconciliation/propose`, "POST"],
    [`/api/v1/support/staff/cases/${ID}/reconciliation/approve`, "POST"], [`/api/v1/support/staff/cases/${ID}/transition?x=1`, "POST"], [`/api/v1/support/staff/cases/${ID}?evidence=yes`, "GET"],
    ["/api/v1/support/staff/cases?state=a&state=b", "GET"], ["/api/v1/support/staff/cases?foo=1", "GET"], ["/api/v1/support/staff/cases?assignee=x", "GET"], ["/api/v1/support/staff/../cases", "GET"],
    ["/api/v1/support/staff/cases/not-an-id", "GET"], ["https://evil.example/api/v1/support/staff/cases", "GET"], ["/api/v1/support/staff", "GET"], [`/api/v1/support/cases/${ID}/evidence`, "GET"],
  ];
  const { calls, result } = await withFetch(() => ({ status: 200, body: {} }), () => Promise.all(refused.map(([path, method]) => request(path, { method }))));
  assert.deepEqual(result, refused.map(() => null));
  assert.equal(calls.length, 0);
  const allowed: [string, "GET" | "POST"][] = [
    ["/api/v1/support/staff/cases", "GET"], ["/api/v1/support/staff/cases?state=open", "GET"], [`/api/v1/support/staff/cases?state=open&assignee=${ID}&after=abc_1`, "GET"], [`/api/v1/support/staff/cases/${ID}`, "GET"],
    [`/api/v1/support/staff/cases/${ID}?evidence=true`, "GET"], [`/api/v1/support/staff/cases/${ID}/notices`, "GET"], [`/api/v1/support/staff/cases/${ID}/remedy`, "GET"], [`/api/v1/support/staff/cases/${ID}/reconciliation`, "GET"],
    [`/api/v1/support/staff/cases/${ID}/assign`, "POST"], [`/api/v1/support/staff/cases/${ID}/transition`, "POST"], [`/api/v1/support/staff/cases/${ID}/notes`, "POST"], [`/api/v1/support/staff/cases/${ID}/reconciliation/escalate`, "POST"],
  ];
  const sent = await withFetch(() => ({ status: 200, body: { ok: true } }), () => Promise.all(allowed.map(([path, method]) => request(path, { method }))));
  assert.deepEqual(sent.result, allowed.map(() => ({ status: 200, body: { ok: true } })));
  assert.deepEqual(sent.calls.map(call => call.path), allowed.map(([path]) => path));
  for (const call of sent.calls) { assert.equal(call.init.cache, "no-store"); assert.equal(call.init.credentials, "same-origin"); assert.equal(call.init.redirect, "error"); }
});

test("staff client: the readers use the right paths and send no body", async () => {
  const { calls } = await withFetch(() => ({ status: 200, body: {} }), async () => {
    await staffInbox(); await staffInbox({ state: "open", after: "a1" }); await staffCase(ID); await staffCase(ID, true); await staffNotices(ID); await staffRemedy(ID); await staffReconciliation(ID);
  });
  assert.deepEqual(calls.map(call => call.path), ["/api/v1/support/staff/cases", "/api/v1/support/staff/cases?state=open&after=a1", `/api/v1/support/staff/cases/${ID}`, `/api/v1/support/staff/cases/${ID}?evidence=true`,
    `/api/v1/support/staff/cases/${ID}/notices`, `/api/v1/support/staff/cases/${ID}/remedy`, `/api/v1/support/staff/cases/${ID}/reconciliation`]);
  assert.ok(calls.every(call => call.init.method === "GET" && call.init.body === undefined));
});

test("staff client: a command takes the CSRF token first, posts exactly its body with the key; an unreachable token route posts nothing and is unavailable, a refusal is 'sign in'", async () => {
  const csrf = (path: string) => (path === "/api/auth/csrf" ? { status: 200, body: { csrfToken: "tok" } } : { status: 201, body: {} });
  const cases: [() => Promise<unknown>, string, unknown][] = [
    [() => staffAssign(ID, OPEN.caseId, 3, KEY), "assign", { assigneeProfileId: OPEN.caseId, expectedRevision: 3 }],
    [() => staffTransition(ID, "triaged", "needs_more_detail", 3, KEY), "transition", { toState: "triaged", reasonCode: "needs_more_detail", expectedRevision: 3 }],
    [() => staffNote(ID, "a note", KEY), "notes", { kind: "staff_note", body: "a note" }],
    [() => staffEscalate(ID, "needs_human", 4, KEY), "reconciliation/escalate", { reasonCode: "needs_human", expectedRevision: 4 }],
  ];
  for (const [run, suffix, body] of cases) {
    const sent = await withFetch(csrf, run);
    assert.deepEqual(sent.calls.map(call => `${call.init.method} ${call.path}`), ["GET /api/auth/csrf", `POST /api/v1/support/staff/cases/${ID}/${suffix}`], suffix);
    const post = sent.calls[1]!.init, headers = post.headers as Record<string, string>;
    assert.deepEqual(Object.keys(headers).sort(), ["content-type", "idempotency-key", "x-vynvori-csrf"]);
    assert.equal(headers["x-vynvori-csrf"], "tok"); assert.equal(headers["idempotency-key"], KEY);
    assert.deepEqual(JSON.parse(String(post.body)), body, suffix);
    for (const down of ["throw", { status: 503, body: {} }] as const) {
      const none = await withFetch(() => down, run);
      assert.equal(none.result, null, suffix); assert.equal(none.calls.length, 1);
    }
    const refusedToken = await withFetch(() => ({ status: 403, body: {} }), run);
    assert.deepEqual(refusedToken.result, { status: 401, body: { error: { code: "SUPPORT_AUTH_REQUIRED" } } });
    assert.equal(refusedToken.calls.length, 1);
    const badKey = await withFetch(csrf, () => (cases.find(([, name]) => name === suffix)![0] === run ? staffNote(ID, "x", "short") : Promise.resolve(null)));
    assert.equal(badKey.calls.length, 0, "a malformed key sends nothing");
  }
});

// ---------- the container, the pages and the stylesheet ----------

test("staff container: client boundary, no environment, storage or second transport, one key per unchanged input, a conflict reloads, a stale answer is dropped", () => {
  const app = read("src/support/ui/staff-app.tsx");
  assert.ok(app.startsWith("\"use client\""));
  assert.doesNotMatch(app, /process\.env|server-only|@vynvori\/shared|local\u0053torage|sessionStorage|dangerously\u0053etInnerHTML|\bfetch\s*\(|document\.cookie/);
  assert.match(app, /command\.fingerprint !== fingerprint/, "the same values after a lost answer are the same command; other values are a new one");
  assert.match(app, /revision: current\.revision\(\)/, "the revision is frozen at the first send of a command");
  assert.match(app, /current\.run\(values, command\.key, command\.revision\)/, "a retry carries the same key and the same revision");
  assert.match(app, /if \(outcome\.problem\.kind !== "send_unconfirmed"\) sent\.current = null/, "a definite answer ends the command");
  assert.match(app, /if \(current\.gate\.current \|\| !current\.ready\(values\)\) return/, "one command in flight per case");
  assert.match(app, /outcome\.problem\.kind === "conflict"\) optionsRef\.current\.after\("conflict"\)/);
  assert.match(app, /if \(kind === "ok"\) for \(const refresh of refreshers\.current\) refresh\(\)/, "loaded sections are read again after a command");
  assert.match(app, /document\.getElementById\(headingId\)\?\.focus\(\)/, "a pressed load button hands focus to its heading");
  assert.match(app, /if \(generation\.current === mine\)/);
  assert.match(app, /revision\(\)/, "every command carries the revision on screen");
  assert.ok((app.match(/titleRef\.current\?\.focus\(\)/g) ?? []).length >= 3);
  for (const file of ["staff-model.ts", "staff-screens.tsx"]) {
    const source = read(`src/support/ui/${file}`);
    assert.ok(!source.startsWith("\"use client\""), file);
    assert.doesNotMatch(source, /process\.env|server-only|\buse(?:State|Effect|Ref|Callback|Memo|Transition)\b|window\.|document\.|\bfetch\s*\(/, file);
  }
  const fetchers = readdirSync(resolve(web, "src/support/ui")).filter(file => /fetch\s*\(/.test(read(`src/support/ui/${file}`)));
  assert.deepEqual(fetchers, ["support-client.ts"]);
});

test("staff pages: closed behind the support gate (404) before any markup, private, stylesheet imported, id validated", () => {
  for (const page of ["src/app/staff/support/page.tsx", "src/app/staff/support/[caseId]/page.tsx"]) {
    const source = read(page);
    assert.match(source, /if \(!supportGateOpen\(process\.env\)/, page);
    assert.match(source, /notFound\(\)/, page);
    assert.match(source, /import "@\/support\/ui\/support\.css"/, page);
    assert.match(source, /privatePageMetadata\(/, page);
    assert.match(source, /export const dynamic = "force-dynamic"/, page);
    assert.ok(source.indexOf("supportGateOpen(process.env)") < source.indexOf("return <"), page);
  }
  assert.match(read("src/app/staff/support/[caseId]/page.tsx"), /!isCaseId\(caseId\)\) notFound\(\)/);
});

test("staff stylesheet: every class the staff screens use is styled in the scoped sheet", () => {
  const css = read("src/support/ui/support.css").replace(/\/\*[\s\S]*?\*\//g, "");
  const styled = new Set([...css.matchAll(/\.(sp-[a-z0-9-]+|sp)\b/g)].map(match => match[1]!));
  const used = new Set([...read("src/support/ui/staff-screens.tsx").matchAll(/className="([^"]+)"/g)].flatMap(match => match[1]!.split(/\s+/)).filter(name => name.startsWith("sp")));
  for (const name of used) assert.ok(styled.has(name), `${name} is styled`);
});
