import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { createElement, Fragment, isValidElement, type ReactNode } from "react";
import { PRODUCTION_STATUS_LABELS } from "@vynvori/contracts/production-public";
import { PROOF_GRANT_HEADER as HANDLER_GRANT_HEADER } from "../src/production/production-http";
import { approveProof, mintProofGrant, orderStatus, PROOF_GRANT_HEADER, readProof, request } from "../src/production/ui/order-client";
import {
  isOrderId, LABEL_NOTE, looksLikePng, orderState, owesApproval, PROBLEM_TEXT, pngDataUrl, problemFor, QA_DISCLOSURE, readOrder, sha256Hex, type LineView, type ProblemKind, type ScreenState, type OrderView,
} from "../src/production/ui/order-model";
import { Disclosure, OrderScreen, ProblemBlock, type ProofUi } from "../src/production/ui/order-screens";

// M5 S10. The customer order screen: the model that reads the order routes' answers, the presentational screens, the one fetch file and its pin, the gated page and the
// stylesheet. Pure and deterministic: no network (fetch is replaced by a recorder), no browser, no database. react-dom/server refuses to load under the react-server
// condition these tests run with, so a small walker expands the element tree and the assertions read that tree. Every value is SYNTHETIC. What needs a real browser
// (axe wcag21a, widths, keyboard, the proof flow with a hydrated container) is scripts/browser-order-status.mjs, and counts only when CI runs it; here it is NOT_RUN.
const web = resolve(import.meta.dirname, "..");
const ui = resolve(web, "src/production/ui");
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
const withAttr = (nodes: readonly Node[], name: string, value?: string) => all(nodes).filter(el => (value === undefined ? el.props[name] !== undefined : el.props[name] === value));

const ORDER = "order_01SYNTHETIC", LINE = "line_01SYNTHETIC", LINE2 = "line_02SYNTHETIC";
const SHA = "a".repeat(64);
const NOW = "2026-12-20T12:00:00.000Z";
const line = (over: Partial<LineView> = {}): LineView => ({ lineId: LINE, label: "Preparing proof", proofApprovalPending: false, updatedAt: NOW, ...over });
const order = (lines: readonly LineView[]): OrderView => ({ orderId: ORDER, lines });
const ready = (lines: readonly LineView[]): ScreenState<OrderView> => ({ status: "ready", data: order(lines) });
const wire = (lines: readonly LineView[]) => ({ schemaVersion: "production-order-status.v1", medusaOrderId: ORDER, storefrontId: "vynvori", lines: lines.map(l => ({ medusaLineItemId: l.lineId, label: l.label, proofApprovalPending: l.proofApprovalPending, updatedAt: l.updatedAt })) });
const render = (state: ScreenState<OrderView>, proofs: Record<string, ProofUi> = {}) => expand(createElement(OrderScreen, { state, proofs }));
const OWING = line({ label: "Awaiting customer proof approval", proofApprovalPending: true });
const SHOWN: ProofUi = { status: "shown", dataUrl: "data:image/png;base64,AAAA", sha256: SHA, busy: false, problem: null };
const PROBLEMS = Object.keys(PROBLEM_TEXT) as ProblemKind[];

// ---------- model ----------

test("model: an order is read as the route answers it; extra fields are dropped and any wrong type or unknown label makes the answer unreadable", () => {
  const good = readOrder(wire([line(), OWING]));
  assert.deepEqual(good, order([line(), OWING]));
  const base = wire([line()]);
  const extra = readOrder({ ...base, lines: [{ ...base.lines[0], proofManifestId: "x", artifactSha256: SHA }], staffId: "s" });
  assert.deepEqual(Object.keys(extra!.lines[0]!).sort(), ["label", "lineId", "proofApprovalPending", "updatedAt"]);
  for (const bad of [null, "x", [], {}, { ...base, schemaVersion: "v2" }, { ...base, medusaOrderId: "bad id" }, { ...base, lines: [] }, { ...base, lines: [null] },
    { ...base, lines: [{ ...base.lines[0], label: "Printing soon" }] }, { ...base, lines: [{ ...base.lines[0], proofApprovalPending: "yes" }] },
    { ...base, lines: [{ ...base.lines[0], medusaLineItemId: "../x" }] }, { ...base, lines: [{ ...base.lines[0], updatedAt: "" }] }])
    assert.equal(readOrder(bad), null, JSON.stringify(bad));
});

test("model: every doc 11 label has fixed words, and no label before human quality approval talks about printing as happening", () => {
  assert.deepEqual(Object.keys(LABEL_NOTE).sort(), [...PRODUCTION_STATUS_LABELS].sort());
  const before = ["Checking artwork", "Preparing proof", "Awaiting human quality approval", "Awaiting customer proof approval"] as const;
  for (const label of before) assert.doesNotMatch(LABEL_NOTE[label], /\bprinting\b|\bpacked\b|\bshipped\b|\bdispatch|\bdelivered\b|\bhanded\b|carrier/i, label);
  for (const note of Object.values(LABEL_NOTE)) assert.doesNotMatch(note, /\b\d+\s*(day|hour|minute|week)s?\b|\$|€|£|\bETA\b|arrive/i, "no time, price or promise");
});

test("model: a proof is owed only when the server says so AND the label agrees", () => {
  assert.equal(owesApproval(OWING), true);
  assert.equal(owesApproval(line({ label: "Awaiting customer proof approval", proofApprovalPending: false })), false);
  assert.equal(owesApproval(line({ label: "Printing", proofApprovalPending: true })), false);
  assert.equal(owesApproval(line({ label: "Support review", proofApprovalPending: true })), false);
});

test("model: failed answers become fixed problems; an unknown answer is 'unavailable', never a guess", () => {
  const table: readonly (readonly [number, unknown, ProblemKind])[] = [
    [401, { error: { code: "ORDER_AUTH_REQUIRED" } }, "sign_in"], [404, { error: { code: "ORDER_NOT_FOUND" } }, "not_found"], [503, { error: { code: "ORDER_DISABLED" } }, "closed"],
    [503, { error: { code: "ORDER_NOT_CONFIGURED" } }, "not_configured"], [409, { error: { code: "ORDER_PROOF_HASH_MISMATCH" } }, "stale_proof"], [429, null, "rate_limited"],
    [403, null, "invalid"], [400, null, "invalid"], [503, { error: { code: "ORDER_UNAVAILABLE" } }, "unavailable"], [500, "<html>", "unavailable"], [418, undefined, "unavailable"],
  ];
  for (const [status, body, kind] of table) assert.equal(problemFor(status, body).kind, kind, `${status} ${JSON.stringify(body)}`);
  assert.equal(orderState(null).status, "problem");
  assert.equal(orderState({ status: 200, body: { nope: true } }).status, "problem");
  assert.equal(orderState({ status: 200, body: wire([line()]) }).status, "ready");
  assert.equal(isOrderId(ORDER), true);
  for (const bad of ["", "a b", "../x", "x".repeat(129), "é"]) assert.equal(isOrderId(bad), false, bad);
});

test("model: sha256 of the shown bytes, the data URL and the PNG signature check", async () => {
  const abc = new TextEncoder().encode("abc").buffer.slice(0) as ArrayBuffer;
  assert.equal(await sha256Hex(abc), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).buffer;
  assert.equal(looksLikePng(png), true);
  assert.equal(looksLikePng(abc), false);
  assert.match(pngDataUrl(png), /^data:image\/png;base64,[A-Za-z0-9+/=]+$/);
});

// ---------- screens ----------

test("screens: each line shows its server label and fixed note; the disclosure is on every state", () => {
  for (const label of PRODUCTION_STATUS_LABELS) {
    const tree = render(ready([line({ label })]));
    assert.ok(flat(tree).includes(label), label);
    assert.ok(flat(tree).includes(LABEL_NOTE[label]), label);
    assert.equal(withAttr(tree, "data-op-label", label).length, 1);
  }
  for (const state of [{ status: "loading" } as const, { status: "problem", problem: { kind: "closed", retryable: false } } as const, ready([line()])])
    assert.equal(withAttr(render(state), "data-op-disclosure", "qa").length, 1, state.status);
});

test("screens: a label other than the server's never appears, and 'Printing' shows only for a line the server labelled Printing", () => {
  for (const label of PRODUCTION_STATUS_LABELS.filter(l => l !== "Printing")) {
    const pills = withAttr(render(ready([line({ label })])), "className", "op-pill").map(text).join(" ");
    assert.doesNotMatch(pills, /Printing/, label);
  }
  assert.match(withAttr(render(ready([line({ label: "Printing" })])), "className", "op-pill").map(text).join(" "), /Printing/);
});

test("screens: the proof panel exists only for a line that owes an approval (or just approved one); a disagreement shows no proof", () => {
  assert.equal(withAttr(render(ready([line()])), "data-op-proof").length, 0);
  assert.equal(withAttr(render(ready([line({ label: "Awaiting customer proof approval", proofApprovalPending: false })])), "data-op-proof").length, 0);
  assert.equal(withAttr(render(ready([line({ label: "Printing", proofApprovalPending: true })])), "data-op-proof").length, 0);
  const idle = render(ready([OWING]));
  assert.equal(withAttr(idle, "data-op-proof", "idle").length, 1);
  assert.deepEqual(byTag(idle, "button").map(text), ["View the new proof"]);
  const two = render(ready([OWING, { ...OWING, lineId: LINE2 }]), { [LINE]: SHOWN });
  assert.equal(withAttr(two, "data-op-proof").length, 2, "each line has its own proof state");
  assert.equal(withAttr(two, "data-op-proof", "shown").length, 1);
});

test("screens: a shown proof is an image with alt text from a data URL, with a fingerprint, one approve button and no decline button", () => {
  const tree = render(ready([OWING]), { [LINE]: SHOWN });
  const [img] = byTag(tree, "img");
  assert.ok(img && String(img.props.src).startsWith("data:image/png;base64,") && String(img.props.alt).length > 10);
  assert.ok(flat(tree).includes(SHA.slice(0, 12)) && !flat(tree).includes(SHA), "only a short fingerprint is shown");
  assert.deepEqual(byTag(tree, "button").map(text), ["I approve this proof"]);
  assert.ok(!/decline|reject/i.test(flat(tree)), "no decline path exists in the UI");
  assert.ok(byTag(tree, "a").some(a => a.props.href === "/account/support"), "a wrong proof is routed to support");
  const busy = byTag(render(ready([OWING]), { [LINE]: { ...SHOWN, busy: true } }), "button")[0]!;
  assert.equal(busy.props["aria-disabled"], "true");
});

test("screens: approval success says a person still checks it; a problem under a shown proof keeps the proof", () => {
  const done = flat(render(ready([OWING]), { [LINE]: { status: "approved" } }));
  assert.match(done, /approval is recorded/i);
  assert.match(done, /person on our team now checks the proof before anything is printed/i);
  const failed = render(ready([OWING]), { [LINE]: { ...SHOWN, problem: { kind: "approve_unconfirmed", retryable: true } } });
  assert.equal(byTag(failed, "img").length, 1);
  assert.equal(withAttr(failed, "data-op-problem", "approve_unconfirmed").length, 1);
});

test("screens: each line has one persistent live region, the proof group can take focus, and a problem inside the proof panel is an h4", () => {
  const tree = render(ready([OWING, line({ lineId: LINE2 })]), { [LINE]: { status: "failed", problem: { kind: "stale_proof", retryable: true } } });
  assert.equal(withAttr(tree, "data-op-live").length, 2, "one live region per line, rendered even when empty");
  const [group] = withAttr(tree, "data-op-proof");
  assert.equal(group!.props.tabIndex, -1);
  assert.match(String(group!.props.id), /^op-group-/);
  const inside = all(group!.kids).filter(el => el.props["data-op-problem"] !== undefined);
  assert.equal(inside.length, 1);
  assert.deepEqual(byTag(inside, "h4").length, 1);
  assert.equal(byTag(group!.kids, "button").map(text).join(), "Try again", "a stale proof can be looked at again without reloading");
});

test("screens: every problem has words, role=alert, a retry only when retryable, and a sign-in link only for sign_in", () => {
  for (const kind of PROBLEMS) {
    for (const retryable of [true, false]) {
      const tree = expand(createElement(ProblemBlock, { problem: { kind, retryable }, onRetry: () => {} }));
      assert.equal(withAttr(tree, "role", "alert").length, 1, kind);
      assert.ok(flat(tree).includes(PROBLEM_TEXT[kind].title), kind);
      assert.equal(byTag(tree, "button").length, retryable ? 1 : 0, `${kind} ${retryable}`);
      assert.equal(byTag(tree, "a").length, kind === "sign_in" ? 1 : 0, kind);
    }
  }
});

test("screens: one h1, labelled regions, no positive tabindex, no raw HTML, no brand or staff words", () => {
  const tree = render(ready([OWING, line({ lineId: LINE2 })]), { [LINE]: SHOWN });
  assert.equal(byTag(tree, "h1").length, 1);
  for (const section of byTag(tree, "section")) assert.ok(section.props["aria-labelledby"] || section.props["data-op-screen"], "a section is labelled");
  for (const el of all(tree)) assert.ok(!(typeof el.props.tabIndex === "number" && el.props.tabIndex > 0), "no positive tabindex");
  const rawHtml = ["dangerously", "SetInner", "HTML"].join("");
  for (const file of readdirSync(ui)) assert.ok(!read(`src/production/ui/${file}`).includes(rawHtml), file);
  assert.doesNotMatch(flat(tree), /staff|partner|evidence|manifest|master|nonce|idempotency/i);
});

test("disclosure: the same words in every case, never conditional, and brand tokens or names cannot reach it", () => {
  const first = flat(expand(createElement(Disclosure)));
  assert.ok(first.includes(QA_DISCLOSURE.title));
  for (const point of QA_DISCLOSURE.points) assert.ok(first.includes(point));
  assert.match(QA_DISCLOSURE.points.join(" "), /not permission to print/);
  // The component takes no prop, so no brand can change it; and no file of the screen reads a brand.
  assert.equal((Disclosure as unknown as (...args: unknown[]) => unknown).length, 0);
  const brandWords = /"(?:vynvori|memeskins)"|activeBrand|storefront|BRAND/;
  for (const file of ["order-model.ts", "order-screens.tsx", "order-app.tsx", "order-client.ts", "order.css"]) {
    const source = read(`src/production/ui/${file}`);
    assert.doesNotMatch(source.replace(/@vynvori\/[a-z-]+(\/[a-z-]+)?/g, ""), brandWords, `${file} must not branch on a brand`);
  }
  const css = read("src/production/ui/order.css");
  assert.ok(/--foreground/.test(css) && !/#[0-9a-f]{3,8}\b/i.test(css), "role variables only: no colour literal in the stylesheet");
});

// ---------- the one transport ----------

type Call = { path: string; init: RequestInit };
function withFetch<T>(answers: readonly (Response | Error)[], run: (calls: Call[]) => Promise<T>): Promise<T> {
  const calls: Call[] = [];
  const queue = [...answers];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ path: String(input), init: init ?? {} });
    const next = queue.shift();
    if (next === undefined) throw new Error("unexpected extra request");
    if (next instanceof Error) throw next;
    return next;
  }) as typeof fetch;
  return run(calls).finally(() => { globalThis.fetch = original; });
}
const json = (body: unknown, status = 200) => Response.json(body, { status });
const CSRF = "csrf-token-synthetic";
const GRANT = "g".repeat(43);

test("client: only the fixed same-origin order and csrf paths, by method; nothing else is ever requested", async () => {
  await withFetch([], async calls => {
    for (const bad of ["https://evil.example/api/v1/orders/o/status", "/api/v1/orders/o/status?x=1", "/api/v1/orders/o/../status", "/api/v1/support/cases", "/api/v1/orders/o/lines/l/proof-approval", "//evil.example/x", ""])
      assert.equal(await request(bad, { method: "GET" }), null, bad);
    for (const bad of ["/api/v1/orders/o/status", "/api/v1/orders/o/lines/l/proof", "/api/auth/csrf", "/api/v1/orders/o/lines/l/proof-approval?x=1"])
      assert.equal(await request(bad, { method: "POST" }), null, bad);
    assert.equal(calls.length, 0, "a refused path makes no request");
  });
});

test("client: status is a plain GET with no cache, no redirect, same-origin credentials", async () => {
  await withFetch([json(wire([line()]))], async calls => {
    const answer = await orderStatus(ORDER);
    assert.equal(answer?.status, 200);
    assert.equal(calls[0]!.path, `/api/v1/orders/${ORDER}/status`);
    assert.equal(calls[0]!.init.method, "GET");
    assert.equal(calls[0]!.init.cache, "no-store");
    assert.equal(calls[0]!.init.credentials, "same-origin");
    assert.equal(calls[0]!.init.redirect, "error");
    assert.ok(calls[0]!.init.signal);
  });
});

test("client: a grant is minted with the csrf header, and a refused token sends nothing", async () => {
  await withFetch([json({ csrfToken: CSRF }), json({ token: GRANT }, 201)], async calls => {
    const answer = await mintProofGrant(ORDER, LINE);
    assert.equal(answer?.status, 201);
    assert.equal(calls[1]!.path, `/api/v1/orders/${ORDER}/lines/${LINE}/proof-grants`);
    assert.equal((calls[1]!.init.headers as Record<string, string>)["x-vynvori-csrf"], CSRF);
  });
  await withFetch([json({}, 401)], async calls => {
    assert.equal((await mintProofGrant(ORDER, LINE))?.status, 401);
    assert.equal(calls.length, 1, "only the csrf request was made");
  });
  await withFetch([new Error("down")], async () => { assert.equal(await mintProofGrant(ORDER, LINE), null); });
});

test("client: the grant travels in a header only, with the same name the handler reads, and only PNG bytes are accepted", async () => {
  assert.equal(PROOF_GRANT_HEADER, HANDLER_GRANT_HEADER);
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]);
  await withFetch([new Response(png, { status: 200, headers: { "content-type": "image/png" } })], async calls => {
    const answer = await readProof(ORDER, LINE, GRANT);
    assert.equal(answer?.status, 200);
    assert.equal(answer?.bytes?.byteLength, png.byteLength);
    assert.equal(calls[0]!.path, `/api/v1/orders/${ORDER}/lines/${LINE}/proof`, "no token in the URL");
    assert.equal((calls[0]!.init.headers as Record<string, string>)[PROOF_GRANT_HEADER], GRANT);
  });
  await withFetch([new Response("<svg/>", { status: 200, headers: { "content-type": "image/svg+xml" } })], async () => { assert.equal((await readProof(ORDER, LINE, GRANT))?.bytes, null); });
  await withFetch([json({}, 404)], async () => { assert.deepEqual(await readProof(ORDER, LINE, GRANT), { status: 404, bytes: null }); });
  await withFetch([], async calls => { assert.equal(await readProof(ORDER, LINE, "short"), null); assert.equal(calls.length, 0); });
});

test("client: an approval sends the exact schema, the csrf header and the idempotency key, and refuses a bad key or hash without a request", async () => {
  const key = "approval-key-0001";
  await withFetch([json({ csrfToken: CSRF }), json({ recorded: true })], async calls => {
    assert.equal((await approveProof(ORDER, LINE, SHA, key))?.status, 200);
    const headers = calls[1]!.init.headers as Record<string, string>;
    assert.equal(calls[1]!.path, `/api/v1/orders/${ORDER}/lines/${LINE}/proof-approval`);
    assert.equal(headers["idempotency-key"], key);
    assert.equal(headers["x-vynvori-csrf"], CSRF);
    assert.equal(headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(String(calls[1]!.init.body)), { schemaVersion: "customer-proof-approval.v1", medusaLineItemId: LINE, shownProofSha256: SHA, decision: "approve" });
  });
  await withFetch([], async calls => {
    assert.equal(await approveProof(ORDER, LINE, SHA, "short"), null);
    assert.equal(await approveProof(ORDER, LINE, "A".repeat(64), key), null);
    assert.equal(calls.length, 0);
  });
});

test("client: fetch is called in order-client.ts and nowhere else of the customer order boundary", () => {
  const files = [...readdirSync(ui).map(file => `src/production/ui/${file}`), "src/production/production-http.ts", "src/server/production-runtime.ts", "src/app/account/orders/[id]/page.tsx"];
  const callers = files.filter(file => /\bfetch\s*\(/.test(read(file)));
  assert.deepEqual(callers, ["src/production/ui/order-client.ts"]);
  const client = read("src/production/ui/order-client.ts");
  assert.equal([...client.matchAll(/\bfetch\s*\(/g)].length, 2, "two call sites: the JSON transport and the PNG read, both with the same options");
  assert.ok(!/XMLHttpRequest|WebSocket|sendBeacon|EventSource|localStorage|sessionStorage|document\.cookie/.test(client));
});

// ---------- the gated page ----------

test("page: closed by default (404), an id that is not an order id is a 404, and the stylesheet is imported by the page only", () => {
  const page = read("src/app/account/orders/[id]/page.tsx");
  assert.match(page, /if \(!productionGateOpen\(process\.env\) \|\| !isOrderId\(id\)\) notFound\(\);/);
  assert.match(page, /force-dynamic/);
  assert.match(page, /privatePageMetadata/);
  assert.match(page, /import "@\/production\/ui\/order\.css";/);
  for (const file of readdirSync(ui).filter(name => /\.tsx?$/.test(name))) assert.ok(!/order\.css/.test(read(`src/production/ui/${file}`)), `${file} must not import the stylesheet`);
});
