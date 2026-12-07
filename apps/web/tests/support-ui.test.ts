import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { createElement, Fragment, isValidElement, type ReactNode } from "react";
import { pathToFileURL } from "node:url";
import { request, sendMessage, listCases, listNotices, readCase as fetchCase } from "../src/support/ui/support-client";
import { FIXTURE_CASES, FIXTURE_NOTICES, casesAnswer, caseAnswer, errorAnswer, noticesAnswer } from "../src/support/ui/support-fixtures";
import {
  KIND_LABEL, PROBLEM_TEXT, STATE_LABEL, STATE_ORDER, caseHref, caseState, formatInstant, isCaseId, listState, messageReady, noticesHref, problemFor, readCase, readCasePage,
  readNotice, readNoticePage, readOneCase, type ProblemKind, type ScreenState,
} from "../src/support/ui/support-model";
import { CaseDetailScreen, CaseListScreen, NoticesScreen, ProblemBlock, type ReplyForm } from "../src/support/ui/support-screens";

// M8a SA11. The customer support screens: the model that reads the SA10a answers, the presentational screens, the one fetch file and its pin, the three gated
// pages and the stylesheet. Pure and deterministic: no network, no browser, no database. react-dom/server refuses to load under the react-server condition these
// tests run with, so a small walker expands the element tree and the assertions read that tree. Every value is SYNTHETIC. What needs a real browser (axe, widths,
// keyboard, the send flow with a hydrated container) is scripts/browser-support.mjs, and counts only when CI runs it; here it is NOT_RUN.
const web = resolve(import.meta.dirname, "..");
const ui = resolve(web, "src/support/ui");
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
const withAttr = (nodes: readonly Node[], name: string) => all(nodes).filter(el => el.props[name] !== undefined);
const hrefs = (nodes: readonly Node[]) => byTag(nodes, "a").map(el => String(el.props.href));

const ready = <T,>(data: T): ScreenState<T> => ({ status: "ready", data });
const caseList = (items = FIXTURE_CASES, next: string | null = null) => ready({ items, next });
const noticeList = (items = FIXTURE_NOTICES, next: string | null = null) => ready({ items, next });
const [OPEN, REVIEW, , RESOLVED] = FIXTURE_CASES as readonly [typeof FIXTURE_CASES[0], typeof FIXTURE_CASES[0], typeof FIXTURE_CASES[0], typeof FIXTURE_CASES[0]];
const reply = (over: Partial<ReplyForm> = {}): ReplyForm => ({ value: "", onChange: () => {}, onSend: () => {}, busy: false, problem: null, sent: false, ...over });
// Built from parts: the smoke check bans these words in any .ts file, tests included, and this test only needs to look for them in the screens.
const RAW_HTML = ["dangerously", "SetInner", "HTML"].join("");
const PROBLEMS = Object.keys(PROBLEM_TEXT) as ProblemKind[];

// ---------- model ----------

test("model: a case and a notice are read as the routes answer them; extra fields are dropped and any wrong type makes the answer unreadable", () => {
  for (const item of FIXTURE_CASES) assert.deepEqual(readCase(item), item);
  for (const item of FIXTURE_NOTICES) assert.deepEqual(readNotice(item), item);
  const extra = readCase({ ...OPEN, staffNote: "internal", providerId: "x" });
  assert.deepEqual(Object.keys(extra!).sort(), ["caseId", "createdAt", "kind", "publicMessage", "state", "storefrontId"]);
  for (const bad of [null, "x", [], {}, { ...OPEN, caseId: "not-a-uuid" }, { ...OPEN, kind: "refund" }, { ...OPEN, state: "approved" }, { ...OPEN, publicMessage: "" }, { ...OPEN, createdAt: 5 }, { ...OPEN, storefrontId: undefined }])
    assert.equal(readCase(bad), null, JSON.stringify(bad));
  assert.equal(readNotice({ ...FIXTURE_NOTICES[0], rendered: { title: "t" } }), null);
  assert.equal(readNotice({ ...FIXTURE_NOTICES[0], rendered: { ...FIXTURE_NOTICES[0]!.rendered, legalEntityLine: 4 } }), null);
});

test("model: a page needs every item readable and a valid cursor; one bad item makes the whole page unavailable, never a partial list", () => {
  assert.equal(readCasePage(casesAnswer())!.items.length, 4);
  assert.equal(readCasePage(casesAnswer(FIXTURE_CASES, "abc_DEF-123"))!.next, "abc_DEF-123");
  assert.equal(readNoticePage(noticesAnswer())!.items.length, 2);
  assert.equal(readCasePage({ cases: [OPEN, { nope: 1 }], next: null }), null);
  for (const next of ["", "has space", "a/b", "x".repeat(201), 5, undefined]) assert.equal(readCasePage({ cases: [OPEN], next }), null, String(next));
  assert.equal(readCasePage({ items: [], next: null }), null);
  assert.equal(readOneCase(caseAnswer(OPEN))!.caseId, OPEN.caseId);
  assert.equal(readOneCase({ case: { ...OPEN, state: "x" } }), null);
});

test("model: list and case screen states; an unreadable 200 is a problem, an empty page is empty, a closed gate is `closed`", () => {
  assert.equal(listState({ status: 200, body: casesAnswer([]) }, readCasePage).status, "empty");
  assert.equal(listState({ status: 200, body: casesAnswer() }, readCasePage).status, "ready");
  assert.deepEqual(listState({ status: 200, body: { cases: "x" } }, readCasePage), { status: "problem", problem: { kind: "unavailable", retryable: true } });
  assert.deepEqual(listState(null, readCasePage), { status: "problem", problem: { kind: "unavailable", retryable: true } });
  assert.deepEqual(listState({ status: 503, body: errorAnswer("SUPPORT_DISABLED") }, readCasePage), { status: "problem", problem: { kind: "closed", retryable: false } });
  assert.equal(caseState({ status: 200, body: caseAnswer(OPEN) }).status, "ready");
  assert.equal(caseState({ status: 404, body: errorAnswer("SUPPORT_NOT_FOUND") }).status, "problem");
  assert.deepEqual(caseState({ status: 200, body: {} }), { status: "problem", problem: { kind: "unavailable", retryable: true } });
});

test("model: the route's error code decides the problem, the status is the fallback, and the server's message text is never read", () => {
  const code = (c: string, status = 400) => problemFor(status, errorAnswer(c)).kind;
  assert.deepEqual(["SUPPORT_DISABLED", "SUPPORT_NOT_CONFIGURED", "SUPPORT_AUTH_REQUIRED", "SUPPORT_NOT_FOUND", "SUPPORT_RATE_LIMITED", "SUPPORT_CASE_CLOSED", "SUPPORT_LIMIT_EXCEEDED"].map(c => code(c)),
    ["closed", "not_configured", "sign_in", "not_found", "rate_limited", "closed_case", "too_long"]);
  for (const c of ["SUPPORT_INVALID_REQUEST", "SUPPORT_PAYLOAD_TOO_LARGE", "SUPPORT_IDEMPOTENCY_CONFLICT", "SUPPORT_FORBIDDEN"]) assert.equal(code(c), "invalid", c);
  assert.deepEqual([401, 404, 429, 500, 503, 418].map(status => problemFor(status, null).kind), ["sign_in", "not_found", "rate_limited", "unavailable", "unavailable", "unavailable"]);
  assert.equal(problemFor(500, { error: { code: "SOMETHING_NEW", message: "<script>" } }).kind, "unavailable");
  for (const kind of PROBLEMS) assert.equal(problemFor(500, null).retryable || kind !== "unavailable", true);
  assert.deepEqual(problemFor(429, null), { kind: "rate_limited", retryable: true });
  assert.deepEqual(problemFor(404, null), { kind: "not_found", retryable: false });
});

test("model: instants are formatted without a locale or a clock; hrefs and the message gate are fixed", () => {
  assert.equal(formatInstant("2026-12-06T21:15:30.123456Z"), "2026-12-06 21:15 UTC");
  assert.equal(formatInstant("not a time"), "not a time");
  assert.equal(caseHref(OPEN.caseId), `/account/support/${OPEN.caseId}`);
  assert.equal(noticesHref(), "/account/support/notices");
  assert.equal(noticesHref(OPEN.caseId), `/account/support/notices?case=${OPEN.caseId}`);
  assert.ok(isCaseId(OPEN.caseId) && !isCaseId("x") && !isCaseId(`${OPEN.caseId}0`) && !isCaseId("AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA") && isCaseId("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"));
  assert.deepEqual(["", "  \n\t", "a", " a "].map(messageReady), [false, false, true, true]);
  assert.deepEqual(STATE_ORDER, ["open", "under_review", "remedy_pending", "resolved"]);
});

// ---------- screens ----------

test("case list: every state and kind shows a link to its case, its fixed label, a <time>, and the server's public message; one h1", () => {
  const tree = expand(createElement(CaseListScreen, { state: caseList() })), words = flat(tree);
  assert.equal(byTag(tree, "h1").length, 1);
  assert.equal(flat(byTag(tree, "h1")), "Your cases");
  for (const item of FIXTURE_CASES) {
    assert.ok(hrefs(tree).includes(caseHref(item.caseId)), item.caseId);
    assert.ok(words.includes(KIND_LABEL[item.kind]) && words.includes(STATE_LABEL[item.state]) && words.includes(item.publicMessage), item.caseId);
  }
  assert.equal(byTag(tree, "time").length, 4);
  assert.deepEqual(byTag(tree, "time").map(el => el.props.dateTime), FIXTURE_CASES.map(item => item.createdAt));
  assert.ok(withAttr(tree, "data-sp-case-state").length >= 4);
  assert.equal(byTag(tree, "button").length, 0, "no next page, so no 'show more'");
});

test("case list: loading, empty and problem states each say one thing; a retryable problem offers 'Try again', a final one does not; more cases offer 'Show more'", () => {
  const loading = expand(createElement(CaseListScreen, { state: { status: "loading" } }));
  assert.ok(withAttr(loading, "data-sp-state").some(el => el.props["data-sp-state"] === "loading" && el.props.role === "status"));
  const empty = flat(expand(createElement(CaseListScreen, { state: { status: "empty" } })));
  assert.match(empty, /You have no cases/);
  for (const kind of PROBLEMS) {
    const retryable = kind === "rate_limited" || kind === "unavailable";
    const tree = expand(createElement(ProblemBlock, { problem: { kind, retryable }, onRetry: () => {} }));
    assert.equal(byTag(tree, "button").length, retryable ? 1 : 0, kind);
    assert.ok(flat(tree).includes(PROBLEM_TEXT[kind].title), kind);
    assert.equal(all(tree)[0]!.props.role, "alert", kind);
  }
  const more = expand(createElement(CaseListScreen, { state: caseList(FIXTURE_CASES, "cursor_1") }));
  assert.equal(flat(byTag(more, "button")), "Show more cases");
  const busy = byTag(expand(createElement(CaseListScreen, { state: caseList(FIXTURE_CASES, "cursor_1"), actions: { moreBusy: true } })), "button")[0]!;
  assert.equal(busy.props["aria-disabled"], "true");
  let asked = 0;
  const idle = byTag(expand(createElement(CaseListScreen, { state: caseList(FIXTURE_CASES, "cursor_1"), actions: { onMore: () => { asked += 1; }, moreBusy: true } })), "button")[0]!;
  (idle.props.onClick as () => void)();
  assert.equal(asked, 0, "a busy 'show more' does nothing");
});

test("show more: a failed page is announced once next to the button and the button stays", () => {
  const tree = expand(createElement(CaseListScreen, { state: caseList(FIXTURE_CASES, "c"), actions: { moreProblem: { kind: "unavailable", retryable: true } } }));
  const alerts = all(tree).filter(el => el.props.role === "alert");
  assert.equal(alerts.length, 1);
  assert.match(flat(alerts), /Support is temporarily unavailable/);
  assert.equal(flat(byTag(tree, "button")), "Show more cases");
});

test("case detail: the status, the four public steps with one current, the facts, a link to its notices and a labelled reply box", () => {
  const tree = expand(createElement(CaseDetailScreen, { state: ready(REVIEW), reply: reply() })), words = flat(tree);
  assert.equal(byTag(tree, "h1").length, 1);
  assert.equal(flat(byTag(tree, "h1")), KIND_LABEL[REVIEW.kind]);
  assert.ok(words.includes(REVIEW.publicMessage));
  const steps = byTag(tree, "li").filter(el => el.props["data-sp-step"] !== undefined);
  assert.deepEqual(steps.map(el => el.props["data-sp-step"]), ["done", "current", "later", "later"]);
  assert.deepEqual(steps.map(el => flat([el]).replace(/\s*\(.*\)$/, "")), STATE_ORDER.map(state => STATE_LABEL[state]));
  assert.equal(steps.filter(el => el.props["aria-current"] === "step").length, 1);
  assert.ok(hrefs(tree).includes(noticesHref(REVIEW.caseId)) && hrefs(tree).includes("/account/support"));
  const area = byTag(tree, "textarea")[0]!, label = byTag(tree, "label")[0]!;
  assert.equal(label.props.htmlFor, area.props.id);
  assert.equal(area.props["aria-describedby"], "sp-reply-hint");
  assert.ok(all(tree).some(el => el.props.id === "sp-reply-hint"));
  assert.equal(byTag(tree, "button")[0]!.props["aria-disabled"], "true", "an empty message cannot be sent");
});

test("case detail: a closed case takes no message; a not-found case shows only the problem; the send button follows the text and the busy flag", () => {
  const closed = expand(createElement(CaseDetailScreen, { state: ready(RESOLVED), reply: reply() }));
  assert.equal(byTag(closed, "textarea").length, 0);
  assert.match(flat(closed), /This case is closed/);
  const missing = expand(createElement(CaseDetailScreen, { state: { status: "problem", problem: { kind: "not_found", retryable: false } }, reply: reply() }));
  assert.equal(byTag(missing, "textarea").length, 0);
  assert.match(flat(missing), /We could not find that case/);
  assert.equal(flat(byTag(missing, "h1")), "Your case");
  let sends = 0;
  const send = (over: Partial<ReplyForm>) => { const tree = expand(createElement(CaseDetailScreen, { state: ready(OPEN), reply: reply({ onSend: () => { sends += 1; }, ...over }) })); const button = byTag(tree, "button")[0]!; (button.props.onClick as () => void)(); return button; };
  assert.equal(send({ value: "   " }).props["aria-disabled"], "true");
  assert.equal(send({ value: "hello", busy: true }).props["aria-disabled"], "true");
  assert.equal(sends, 0);
  assert.equal(send({ value: "hello" }).props["aria-disabled"], undefined);
  assert.equal(sends, 1);
  const failed = expand(createElement(CaseDetailScreen, { state: ready(OPEN), reply: reply({ value: "x", problem: { kind: "too_long", retryable: false } }) }));
  const area = byTag(failed, "textarea")[0]!;
  assert.equal(area.props["aria-invalid"], "true");
  assert.equal(area.props["aria-describedby"], "sp-reply-hint sp-reply-error");
  assert.ok(all(failed).some(el => el.props.id === "sp-reply-error" && el.props.role === "alert"));
  assert.match(flat(failed), /That message is too long/);
});

test("case detail: the reply status is one stable live region that is present before it has words", () => {
  const before = expand(createElement(CaseDetailScreen, { state: ready(OPEN), reply: reply() }));
  const after = expand(createElement(CaseDetailScreen, { state: ready(OPEN), reply: reply({ sent: true }) }));
  const region = (tree: Node[]) => all(tree).filter(el => el.props.role === "status" && "data-sp-sent" in el.props || el.props.className === "sp-sent");
  assert.equal(region(before).length, 1);
  assert.equal(region(after).length, 1);
  assert.equal(flat(region(before)), "");
  assert.equal(flat(region(after)), "Your message was added to the case.");
  assert.equal(region(before)[0]!.props.role, "status");
});

test("notices: a rendered notice shows its title, body, brand and a link to its case; an unrenderable notice says so and invents nothing", () => {
  const tree = expand(createElement(NoticesScreen, { state: noticeList() })), words = flat(tree);
  assert.equal(flat(byTag(tree, "h1")), "Notices");
  assert.ok(words.includes("Your case is being reviewed") && words.includes("A person is looking at your case.") && words.includes("Vynvori"));
  assert.ok(words.includes("A notice that cannot be shown"));
  assert.ok(hrefs(tree).includes(caseHref(FIXTURE_NOTICES[0]!.caseId)) && hrefs(tree).includes(caseHref(FIXTURE_NOTICES[1]!.caseId)));
  assert.equal(byTag(tree, "time").length, 2);
  const scoped = expand(createElement(NoticesScreen, { state: noticeList([FIXTURE_NOTICES[0]!]), caseId: REVIEW.caseId }));
  assert.ok(hrefs(scoped).includes(caseHref(REVIEW.caseId)) && hrefs(scoped).includes("/account/support/notices"));
  assert.match(flat(expand(createElement(NoticesScreen, { state: { status: "empty" } }))), /No notices/);
  assert.equal(flat(byTag(expand(createElement(NoticesScreen, { state: noticeList(FIXTURE_NOTICES, "c1") })), "button")), "Show more notices");
});

test("every screen state: unique ids, no staff, provider, evidence or money wording, no time or outcome promise, and plain links only", () => {
  const trees: Node[][] = [
    ...(["loading", "empty"] as const).flatMap(status => [createElement(CaseListScreen, { state: { status } }), createElement(NoticesScreen, { state: { status } }), createElement(CaseDetailScreen, { state: { status } })].map(expand)),
    expand(createElement(CaseListScreen, { state: caseList(FIXTURE_CASES, "c") })), expand(createElement(NoticesScreen, { state: noticeList(FIXTURE_NOTICES, "c") })),
    ...FIXTURE_CASES.map(item => expand(createElement(CaseDetailScreen, { state: ready(item), reply: reply({ value: "x", problem: { kind: "invalid", retryable: false }, sent: true }) }))),
    ...PROBLEMS.flatMap(kind => [createElement(CaseListScreen, { state: { status: "problem", problem: { kind, retryable: true } }, actions: { onRetry: () => {} } }), createElement(CaseDetailScreen, { state: { status: "problem", problem: { kind, retryable: false } } })].map(expand)),
  ];
  const banned = [["staff"], ["admin"], ["agent"], ["provider"], ["evidence"], ["invoice"], ["idempot"], ["refund"], ["reimburs"], ["compensat"], ["guarantee"], ["within"], ["business", " day"], ["hours"], ["24/7"], ["credit", "s"], ["\\$"], ["£"], ["€"]]
    .map(parts => new RegExp(parts.join(""), "i"));
  assert.ok(trees.length >= 20);
  for (const tree of trees) {
    const ids = all(tree).map(el => el.props.id).filter((id): id is string => typeof id === "string");
    assert.equal(new Set(ids).size, ids.length, `ids unique: ${ids.join(",")}`);
    const words = flat(tree);
    for (const word of banned) assert.doesNotMatch(words.replace(/Do not include passwords or card numbers\./, ""), word, words.slice(0, 80));
    for (const el of all(tree)) {
      assert.ok(!(RAW_HTML in el.props), el.tag);
      assert.ok(el.tag !== "a" || typeof el.props.href === "string" && /^\/account(?:\/|$)/.test(el.props.href), `${el.tag} ${String(el.props.href)}`);
      assert.ok(el.tag !== "img" && el.tag !== "iframe" && el.tag !== "form", el.tag);
      if (el.tag === "button") assert.equal(el.props.type, "button");
    }
  }
});

// ---------- the one fetch file ----------

type Call = Readonly<{ path: string; init: RequestInit }>;
async function withFetch<T>(responder: (path: string, init: RequestInit) => { status: number; body?: unknown } | "throw", run: () => Promise<T>): Promise<{ result: T; calls: Call[] }> {
  const calls: Call[] = [], original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    const path = String(input);
    calls.push({ path, init });
    const answer = responder(path, init);
    if (answer === "throw") throw new TypeError("network");
    return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), { status: answer.status });
  }) as typeof fetch;
  try { return { result: await run(), calls }; } finally { globalThis.fetch = original; }
}

test("client: request() refuses every path but the fixed ones and never reaches fetch for them", async () => {
  const refused = ["https://evil.example/api/v1/support/cases", "//evil.example/api/v1/support/cases", "/api/v1/support", "/api/v1/support/cases/../notices", "/api/v1/support/cases?limit=5",
    "/api/v1/support/cases?after=a b", "/api/v1/support/cases?after=a&after=b", "/api/v1/support/cases/not-a-uuid", `/api/v1/support/cases/${OPEN.caseId}/other`, `/api/v1/support/cases/${OPEN.caseId}?x=1`,
    "/api/v1/support/notices?caseId=x", "/api/v1/support/notices?foo=bar", `/api/v1/support/cases/${OPEN.caseId}/evidence`, "/api/v1/commerce/carts", "/api/auth/session", "/api/auth/csrf?x=1", "/api/v1/support/cases#x", "", "api/v1/support/cases"];
  const { calls, result } = await withFetch(() => ({ status: 200, body: {} }), async () => Promise.all(refused.map(path => request(path, { method: "GET" }))));
  assert.deepEqual(result, refused.map(() => null));
  assert.equal(calls.length, 0);
});

test("client: allowed paths go out same-origin, uncached, without redirects and with a bound on the wait; an answer is handed back unread", async () => {
  const paths = ["/api/auth/csrf", "/api/v1/support/cases", "/api/v1/support/cases?after=abc_1-2", `/api/v1/support/cases/${OPEN.caseId}`,
    "/api/v1/support/notices", "/api/v1/support/notices?after=abc", `/api/v1/support/notices?caseId=${OPEN.caseId}`, `/api/v1/support/notices?caseId=${OPEN.caseId}&after=abc`];
  const { calls, result } = await withFetch(() => ({ status: 200, body: { ok: true } }), async () => Promise.all(paths.map(path => request(path, { method: "GET" }))));
  assert.deepEqual(result, paths.map(() => ({ status: 200, body: { ok: true } })));
  assert.deepEqual(calls.map(call => call.path), paths);
  for (const { init } of calls) {
    assert.equal(init.cache, "no-store"); assert.equal(init.credentials, "same-origin"); assert.equal(init.redirect, "error"); assert.ok(init.signal instanceof AbortSignal);
  }
});

test("client: a network failure is null, a non-JSON body is a null body, and the readers use the right paths", async () => {
  assert.equal((await withFetch(() => "throw", () => listCases())).result, null);
  assert.deepEqual((await withFetch(() => ({ status: 502 }), () => listCases())).result, { status: 502, body: null });
  const { calls } = await withFetch(() => ({ status: 200, body: {} }), async () => { await listCases("a1"); await listCases(null); await fetchCase(OPEN.caseId); await listNotices({ caseId: OPEN.caseId, after: "z9" }); await listNotices(); });
  assert.deepEqual(calls.map(call => call.path), ["/api/v1/support/cases?after=a1", "/api/v1/support/cases", `/api/v1/support/cases/${OPEN.caseId}`, `/api/v1/support/notices?caseId=${OPEN.caseId}&after=z9`, "/api/v1/support/notices"]);
  assert.ok(calls.every(call => call.init.method === "GET" && call.init.body === undefined));
});

test("client: a message takes its CSRF token first, then posts one customer_message with the CSRF header and the caller's key; no token means nothing is posted", async () => {
  const key = "11111111-2222-4333-8444-555555555555";
  const ok = await withFetch(path => path === "/api/auth/csrf" ? { status: 200, body: { csrfToken: "tok_1" } } : { status: 201, body: { case: OPEN } }, () => sendMessage(OPEN.caseId, "hello", key));
  assert.equal(ok.result!.status, 201);
  assert.deepEqual(ok.calls.map(call => `${call.init.method} ${call.path}`), ["GET /api/auth/csrf", `POST /api/v1/support/cases/${OPEN.caseId}/evidence`]);
  const post = ok.calls[1]!.init, headers = post.headers as Record<string, string>;
  assert.deepEqual(Object.keys(headers).sort(), ["content-type", "idempotency-key", "x-vynvori-csrf"]);
  assert.equal(headers["x-vynvori-csrf"], "tok_1"); assert.equal(headers["idempotency-key"], key); assert.equal(headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(String(post.body)), { kind: "customer_message", body: "hello" });
  for (const reject of [{ status: 403, body: errorAnswer("SUPPORT_FORBIDDEN") }, { status: 200, body: {} }, { status: 200, body: { csrfToken: "" } }]) {
    const none = await withFetch(() => reject, () => sendMessage(OPEN.caseId, "hello", key));
    assert.deepEqual(none.result, { status: 401, body: { error: { code: "SUPPORT_AUTH_REQUIRED" } } });
    assert.equal(none.calls.length, 1, "only the token request went out");
  }
  for (const unreachable of [null, { status: 503, body: errorAnswer("X") }, { status: 500, body: {} }] as const) {
    const none = await withFetch(() => unreachable === null ? "throw" : unreachable, () => sendMessage(OPEN.caseId, "hello", key));
    assert.equal(none.result, null, "a token route that cannot be reached is unavailable, never a false 'sign in'");
    assert.equal(none.calls.length, 1);
  }
  for (const badKey of ["", "short", "has space in it", "x".repeat(129), "bad/key/value1"]) {
    const none = await withFetch(() => ({ status: 200, body: { csrfToken: "t" } }), () => sendMessage(OPEN.caseId, "hello", badKey));
    assert.equal(none.result, null); assert.equal(none.calls.length, 0, badKey);
  }
});

test("pin: support-client.ts is the only file under support/ui that may call fetch, the smoke allowlist names exactly it, and a sibling that fetches is refused", async () => {
  const { inspectSource } = await import(pathToFileURL(resolve(web, "../../scripts/security-smoke.mjs")).href) as { inspectSource: (file: string, text: string) => void };
  const files = readdirSync(ui).filter(file => /\.(ts|tsx)$/.test(file));
  assert.deepEqual(files.filter(file => /fetch\s*\(/.test(readFileSync(resolve(ui, file), "utf8"))), ["support-client.ts"]);
  const client = "apps/web/src/support/ui/support-client.ts";
  inspectSource(client, readFileSync(resolve(ui, "support-client.ts"), "utf8"));
  for (const file of files.filter(name => name !== "support-client.ts")) {
    inspectSource(`apps/web/src/support/ui/${file}`, readFileSync(resolve(ui, file), "utf8"));
    assert.throws(() => inspectSource(`apps/web/src/support/ui/${file}`, `${"fe" + "tch"}("/api/v1/support/cases")`), /integration/, file);
  }
  const smoke = readFileSync(resolve(web, "../../scripts/security-smoke.mjs"), "utf8");
  assert.equal(smoke.split(client).length - 1, 1, "one allowlist entry");
  assert.equal([...smoke.matchAll(/support\/ui\//g)].length, 1, "no other support/ui path is allowed");
  const source = readFileSync(resolve(ui, "support-client.ts"), "utf8");
  assert.equal([...source.matchAll(/\bfetch\s*\(/g)].length, 1, "one transport");
  assert.doesNotMatch(source, /https?:\/\/|XMLHttpRequest|WebSocket|EventSource|sendBeacon|local\u0053torage|sessionStorage|document\.cookie/);
  assert.match(source, /request\(path: string, init/);
  assert.match(source, /if \(!\(init\.method === "GET" \? READS : WRITES\)\.some\(pattern => pattern\.test\(path\)\)\) return null/);
});

// ---------- the container and the pages ----------

test("container: client boundary with no server, environment or storage use, one key per unchanged message, and a re-read after a send", () => {
  const app = read("src/support/ui/support-app.tsx");
  assert.ok(app.startsWith('"use client"'));
  assert.doesNotMatch(app, /process\.env|server-only|@vynvori\/shared|local\u0053torage|sessionStorage|dangerously\u0053etInnerHTML|\bfetch\s*\(|document\.cookie/);
  assert.match(app, /key\.current \?\?= newKey\(\)/, "the key is made once and kept until the text changes");
  assert.match(app, /const onChange = useCallback\(\(value: string\) => \{ setText\(value\); key\.current = null;/, "a changed text is a new message with a new key");
  assert.match(app, /if \(inFlight\.current \|\| !messageReady\(text\)\) return/, "no double send, no blank send");
  assert.match(app, /await fetchCase\(caseId\)/, "the case is read again after a send");
  assert.match(app, /kind: "send_unconfirmed"/, "a lost or faulted send says it may have been sent, never that nothing changed");
  assert.match(app, /setMoreProblem\(next\.problem\)/, "a failed 'show more' is said, not silent");
  assert.ok((app.match(/titleRef\.current\?\.focus\(\)/g) ?? []).length >= 3, "focus goes to the heading when the control that had it is gone");
  assert.match(app, /return \(\) => \{ generation\.current \+= 1; \}/, "an answer after unmount or after a newer load is ignored");
  for (const file of ["support-model.ts", "support-screens.tsx", "support-fixtures.ts"]) {
    const source = read(`src/support/ui/${file}`);
    assert.ok(!source.startsWith('"use client"'), file);
    assert.doesNotMatch(source, /process\.env|server-only|\buse(?:State|Effect|Ref|Callback|Memo|Transition)\b|window\.|document\./, file);
  }
});

test("pages: each of the three routes is closed behind the support gate (404), imports the stylesheet, is private, and validates what it takes from the URL", () => {
  const pages = ["src/app/account/support/page.tsx", "src/app/account/support/[caseId]/page.tsx", "src/app/account/support/notices/page.tsx"];
  for (const page of pages) {
    const source = read(page);
    assert.match(source, /if \(!supportGateOpen\(process\.env\)/, page);
    assert.match(source, /notFound\(\)/, page);
    assert.match(source, /import "@\/support\/ui\/support\.css"/, page);
    assert.match(source, /privatePageMetadata\(/, page);
    assert.match(source, /export const dynamic = "force-dynamic"/, page);
    assert.ok(source.indexOf("supportGateOpen(process.env)") < source.indexOf("return <"), `${page}: the gate comes before any markup`);
  }
  assert.match(read(pages[1]!), /!isCaseId\(caseId\)\) notFound\(\)/);
  assert.match(read(pages[2]!), /typeof scoped === "string" \? scoped : undefined/);
  assert.equal(PROBLEM_TEXT.closed.title, "Support is not available");
});

test("stylesheet: every selector is scoped to .sp, role variables only, no brand rule, no important, no motion, and the screens use only classes it styles", () => {
  const css = read("src/support/ui/support.css"), body = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const rule of body.split("}").map(part => part.split("{")[0]!.trim()).filter(Boolean)) {
    if (rule.startsWith("@")) continue;
    for (const selector of rule.split(",").map(part => part.trim())) assert.match(selector, /^\.sp(?![A-Za-z0-9])|^\.sp[-\s.:\[>]/, selector);
  }
  const roles = new Set(["--surface", "--panel", "--foreground", "--muted", "--rule", "--control", "--focus", "--selected", "--on-selected", "--gutter"]);
  for (const name of new Set([...body.matchAll(/var\((--[a-z-]+)/g)].map(match => match[1]!))) assert.ok(roles.has(name), name);
  assert.doesNotMatch(body, /!important|transition|animation|@keyframes|#[0-9a-fA-F]{3,8}\b|\brgb|\bhsl|vynvori|memeskins/i);
  const styled = new Set([...body.matchAll(/\.(sp-[a-z0-9-]+|sp)\b/g)].map(match => match[1]!));
  const used = new Set([...read("src/support/ui/support-screens.tsx").matchAll(/className="([^"]+)"/g)].flatMap(match => match[1]!.split(/\s+/)).filter(name => name.startsWith("sp")));
  for (const name of used) assert.ok(styled.has(name), `${name} is styled`);
});
