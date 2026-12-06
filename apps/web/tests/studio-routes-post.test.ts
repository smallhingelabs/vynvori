import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { findLeakedInternalFields, PublicOperationV3Schema, RefinementSlotV1Schema, StudioScreenV1Schema, SupportCaseViewV1Schema } from "@vynvori/contracts";
import { BRANDS } from "../src/brands";
import { createStudioMockRuntime, STUDIO_MOCK_OPERATIONS, type StudioMockOperation, type StudioMockRuntime } from "../src/server/studio-mock-runtime";
import { canonicalJson } from "../src/studio/engine/idempotency";
import { createMemoryStudioStore } from "../src/studio/engine/memory-store";
import { draftContentHash } from "../src/studio/engine/plan";
import type { StudioStorePort } from "../src/studio/engine/store";
import { STUDIO_MOCK_COOKIES, STUDIO_MOCK_CSRF_HEADER } from "../src/studio/server/session";
import { type BriefInput, MOCK_OPERATION_ID_MAX_LENGTH, MOCK_OPERATION_ID_PATTERN } from "../src/studio/types";

// M6a SM3b: the post-authorization routes over HTTP (ADR-0026 D2 to D6; plan section 7 SM3b). Same harness as SM3a: every request goes
// through the real runtime handler with a real Request, so the guard, the session, the uniform 404 and the engine run exactly as a route file
// runs them. One process, no network, no database, no clock. The simulation moves only on the HTTP `advance` route.
const ORIGIN = "https://studio.mock.test";
const OPEN = Object.freeze({ M6A_STUDIO_MOCK: "true" });
const BRIEF_MARKER = "Quillzephyr";
const CASE_MARKER = "Marrowlinden";
let counter = 0;
const key = () => `post-key-${String(++counter).padStart(6, "0")}`;
const guided = (): BriefInput => ({
  entryMode: "guided", niche: "night markets", aesthetic: "quiet geometry", palette: ["ink", "bone"], motif: `a folded arch ${BRIEF_MARKER}`, exactText: ["SAMPLE"],
  referenceMood: null, restrictions: [], rightsAcknowledged: true,
});

// biome-ignore lint/suspicious/noExplicitAny: reply bodies are walked by path in assertions; every screen is still parsed with the strict public schema
type Json = Record<string, any>;
type Reply = Readonly<{ status: number; text: string; json: Json; headers: Headers; setCookies: string[] }>;
type SendOptions = Readonly<{ body?: unknown; rawBody?: BodyInit; key?: string; headers?: Readonly<Record<string, string | null>>; params?: Readonly<Record<string, string>> }>;

/** Every reply any test saw, with the keys and capabilities that browser held, for the global checks at the end. */
const replies: { reply: Reply; keys: string[]; capability: string | null }[] = [];

/** A minimal browser: a cookie jar, same-origin headers and the CSRF header on mutations. Tests override any header to attack the guard. */
class Browser {
  readonly jar = new Map<string, string>();
  readonly keys: string[] = [];
  constructor(readonly runtime: StudioMockRuntime) {}
  cookieHeader(): string { return [...this.jar].map(([name, value]) => `${name}=${value}`).join("; "); }
  async send(operation: StudioMockOperation, method: string, path: string, options: SendOptions = {}): Promise<Reply> {
    const headers = new Headers({ origin: ORIGIN, "sec-fetch-site": "same-origin" });
    if (this.jar.size) headers.set("cookie", this.cookieHeader());
    const csrf = this.jar.get(STUDIO_MOCK_COOKIES.csrf);
    if (method !== "GET" && csrf) headers.set(STUDIO_MOCK_CSRF_HEADER, csrf);
    if (options.body !== undefined || options.rawBody !== undefined) headers.set("content-type", "application/json");
    if (options.key) { headers.set("idempotency-key", options.key); this.keys.push(options.key); }
    for (const [name, value] of Object.entries(options.headers ?? {})) { if (value === null) headers.delete(name); else headers.set(name, value); }
    const init: RequestInit = { method, headers };
    if (method !== "GET") init.body = options.rawBody ?? (options.body === undefined ? null : JSON.stringify(options.body));
    const capabilityBefore = this.jar.get(STUDIO_MOCK_COOKIES.session) ?? null;
    const response = await this.runtime.handle(operation, new Request(`${ORIGIN}${path}`, init), options.params ?? {});
    const setCookies = response.headers.getSetCookie();
    for (const line of setCookies) {
      const [pair = "", ...attributes] = line.split(";"), name = pair.slice(0, pair.indexOf("=")), value = pair.slice(pair.indexOf("=") + 1);
      if (attributes.some(attribute => /^max-age=0$/i.test(attribute.trim()))) this.jar.delete(name); else this.jar.set(name, value);
    }
    const text = await response.text(), reply = { status: response.status, text, json: text ? JSON.parse(text) : {}, headers: response.headers, setCookies };
    replies.push({ reply, keys: [...this.keys], capability: capabilityBefore });
    return reply;
  }
}

/** A store that counts every call, so a test can prove a rejected request never reached the engine and a read never wrote. */
function countingStore(): StudioStorePort & { calls: () => number; commits: () => number } {
  const inner = createMemoryStudioStore();
  let calls = 0, commits = 0;
  return {
    getProject: (...args) => { calls += 1; return inner.getProject(...args); },
    getIdempotency: (...args) => { calls += 1; return inner.getIdempotency(...args); },
    listClaims: (...args) => { calls += 1; return inner.listClaims(...args); },
    commit: (...args) => { calls += 1; commits += 1; return inner.commit(...args); },
    calls: () => calls, commits: () => commits,
  };
}

const runtimeFor = (store?: StudioStorePort, brand = BRANDS.vynvori!) => createStudioMockRuntime(OPEN, brand, store ? { store } : {});
const project = (id: string, tail: string) => `/api/v1/studio/projects/${id}/${tail}`;
const screenOf = (reply: Reply) => StudioScreenV1Schema.parse(reply.json.screen);

async function boot(browser: Browser, scenarioId: string | null = null): Promise<void> {
  assert.equal((await browser.send("config", "GET", "/api/v1/studio/config")).status, 200);
  if (scenarioId !== null) assert.equal((await browser.send("session", "POST", "/api/v1/studio/config/session", { body: { action: "start", scenarioId } })).status, 200);
  assert.equal((await browser.send("session", "POST", "/api/v1/studio/config/session", { body: { action: "sign_in" } })).status, 200);
}
const status = (browser: Browser, id: string, query = "") => browser.send("status", "GET", `${project(id, "status")}${query}`, { params: { id } });
const revisionOf = async (browser: Browser, id: string): Promise<number> => (await status(browser, id)).json.revision as number;
const advance = (browser: Browser, id: string, operationId: string) =>
  browser.send("advance", "POST", project(id, "advance"), { key: key(), params: { id }, body: { operationId } });
const readOperation = (browser: Browser, id: string, opId: string) => browser.send("operationView", "GET", project(id, `operations/${opId}`), { params: { id, opId } });
const readCase = (browser: Browser, id: string, caseId: string) => browser.send("caseView", "GET", project(id, `cases/${caseId}`), { params: { id, caseId } });

type CommandOptions = Readonly<{ key?: string; revision?: number | null; extraParams?: Readonly<Record<string, string>> }>;
/** POST a project command with the current revision (or the given one; null sends none). */
async function command(browser: Browser, operation: StudioMockOperation, id: string, tail: string, body: Json, options: CommandOptions = {}): Promise<Reply> {
  const revision = options.revision === undefined ? await revisionOf(browser, id) : options.revision;
  const payload = revision === null ? body : { expectedRevision: revision, ...body };
  return browser.send(operation, "POST", project(id, tail), { key: options.key ?? key(), params: { id, ...(options.extraParams ?? {}) }, body: payload });
}

/** Brief -> Director (advanced over HTTP) -> plan approval -> bundle quote. Returns what bundle authorize needs. */
async function quotedFlow(browser: Browser) {
  const created = await browser.send("createDraft", "POST", "/api/v1/studio/drafts", { key: key(), body: { expectedRevision: 0, brief: guided() } });
  assert.equal(created.status, 201, created.text);
  const id = created.json.projectId as string;
  const started = await command(browser, "directorPlans", id, "director-plans", { briefRevision: 1 });
  assert.equal(started.status, 200, started.text);
  const jobId = started.json.screen.plannerJobId as string;
  const planned = await advance(browser, id, jobId);
  assert.equal(planned.status, 200, planned.text);
  assert.equal(screenOf(planned).screenId, "ST-05", "the Director job moves on the HTTP advance route");
  const plan = planned.json.screen.plan, directionIds = plan.directions.map((direction: Json) => direction.directionId) as string[];
  const approval = {
    draftPlanId: plan.draftPlanId, planRevision: plan.planRevision, briefRevision: 1, directionIds,
    contentHash: draftContentHash({ draftPlanId: plan.draftPlanId, planRevision: plan.planRevision, briefRevision: 1, directions: plan.directions }),
  };
  const approved = await command(browser, "planApproval", id, "plan-approval", { approval });
  assert.equal(approved.status, 200, approved.text);
  const quoted = await command(browser, "bundleQuote", id, "bundles/quote", { approvedPlanVersionId: approved.json.screen.status.plan.planVersionId, directionIds });
  assert.equal(quoted.status, 200, quoted.text);
  assert.equal(screenOf(quoted).screenId, "ST-08");
  return { id, jobId, quoteId: quoted.json.screen.quote.quoteId as string, revision: quoted.json.revision as number };
}

const cardsOf = (reply: Reply): Json[] => reply.json.screen.conceptCards as Json[];

/** Authorize the bundle over HTTP and advance every concept three explicit steps. */
async function conceptsFlow(browser: Browser) {
  const flow = await quotedFlow(browser);
  const authorized = await command(browser, "bundleAuthorize", flow.id, "bundles/authorize", { quoteId: flow.quoteId, consentId: "consent-sample-1" }, { revision: flow.revision });
  assert.equal(authorized.status, 200, authorized.text);
  assert.equal(screenOf(authorized).screenId, "ST-09");
  let last = authorized;
  for (const card of cardsOf(authorized)) for (let i = 0; i < 3; i += 1) { last = await advance(browser, flow.id, card.operation.operationId); assert.equal(last.status, 200, last.text); }
  return { ...flow, authorized, last, operationIds: cardsOf(authorized).map(card => card.operation.operationId as string) };
}

/** Concepts delivered and the first one selected over the path route: the package is open for refinements. */
async function openedFlow(browser: Browser) {
  const flow = await conceptsFlow(browser);
  assert.equal(screenOf(flow.last).screenId, "ST-11");
  const versions = cardsOf(flow.last).map(card => card.versionId as string);
  const selected = await command(browser, "versionSelect", flow.id, `versions/${versions[0]}/select`, {}, { extraParams: { version: versions[0]! } });
  assert.equal(selected.status, 200, selected.text);
  return { ...flow, versions, selected };
}

/** The customer receipts on a screen: the package summary and every operation's receipt. A non-financial action leaves this byte-identical. */
const receiptsOf = (reply: Reply) => canonicalJson({
  bundle: reply.json.screen.status.bundleFinancials,
  operations: (reply.json.screen.status.customerOperations as Json[]).map(operation => [operation.operationId, operation.receipt]),
});
const refinementIntent = (sourceVersionId: string) => ({ sourceVersionId, change: "Make the arch bolder", keep: ["the palette"], exactTypography: null, constraints: [] });

// ---------- the journey ----------

test("routes: authorize, advance to 3/3, select, refine, skip and restore, final quote and authorize, use, report and read back, all over HTTP", async () => {
  const runtime = runtimeFor(), browser = new Browser(runtime);
  await boot(browser, "final-delivered-saved");
  const flow = await openedFlow(browser), { id, versions } = flow;
  assert.equal(flow.selected.json.screen.status.packageState, "refinements_open");

  // Refinement slot 1 runs from the selected concept; slot 2 is skipped and restored. The slot comes from the path only.
  const refined = await command(browser, "refinementAuthorize", id, "refinements/1/authorize", { intent: refinementIntent(versions[0]!), consentId: "consent-refine-1" }, { extraParams: { slot: "1" } });
  assert.equal(refined.status, 200, refined.text);
  assert.equal(screenOf(refined).screenId, "ST-12");
  const slotOp = refined.json.screen.status.refinements[0].operationId as string;
  for (let i = 0; i < 3; i += 1) assert.equal((await advance(browser, id, slotOp)).status, 200);
  assert.equal((await status(browser, id, "?view=refinement_1")).json.screen.status.refinements[0].state, "used");
  const skipped = await command(browser, "refinementSkip", id, "refinements/2/skip", {}, { extraParams: { slot: "2" } });
  assert.equal(skipped.status, 200, skipped.text);
  assert.equal(skipped.json.screen.status.refinements[1].state, "skipped");
  const restored = await command(browser, "refinementRestore", id, "refinements/2/restore", {}, { extraParams: { slot: "2" } });
  assert.equal(restored.status, 200, restored.text);
  assert.equal(restored.json.screen.status.refinements[1].state, "available");

  // The final: a separate quote, then consent; the slot states it discloses are on the quote screen before consent.
  const finalQuote = await command(browser, "finalQuote", id, "finals/quote", { sourceVersionId: versions[0], tier: "standard" });
  assert.equal(finalQuote.status, 200, finalQuote.text);
  assert.equal(screenOf(finalQuote).screenId, "ST-14");
  assert.deepEqual((finalQuote.json.screen.status.refinements as Json[]).map(slot => slot.state), ["used", "available"], "the unused-slot disclosure is on screen before consent");
  const finalKey = key(), finalRevision = finalQuote.json.revision as number, finalBody = { quoteId: finalQuote.json.screen.quote.quoteId, consentId: "consent-final-1" };
  const confirmed = await command(browser, "finalAuthorize", id, "finals/authorize", finalBody, { key: finalKey, revision: finalRevision });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(screenOf(confirmed).screenId, "ST-16");
  const replay = await command(browser, "finalAuthorize", id, "finals/authorize", finalBody, { key: finalKey, revision: finalRevision });
  assert.equal(replay.json.replayed, true, "the final authorize replays");
  assert.equal(JSON.stringify(replay.json.screen), JSON.stringify(confirmed.json.screen));
  const finalOp = confirmed.json.screen.finalOperation.operationId as string;
  let delivered = confirmed;
  for (let i = 0; i < 3; i += 1) { delivered = await advance(browser, id, finalOp); assert.equal(delivered.status, 200, delivered.text); }
  assert.equal(delivered.json.screen.finalOperation.state, "delivered");
  const finalVersion = delivered.json.screen.finalOperation.persistedVersionId as string;

  // Use and a quality report are non-financial at the HTTP layer too: no receipt moves.
  const before = receiptsOf(await status(browser, id));
  const used = await command(browser, "versionUse", id, `versions/${finalVersion}/use`, {}, { extraParams: { version: finalVersion } });
  assert.equal(used.status, 200, used.text);
  assert.equal(receiptsOf(used), before, "Use changes no receipt");
  const reported = await command(browser, "openCase", id, "cases", { caseKind: "quality_issue", versionId: finalVersion, description: `The hem text is cut off ${CASE_MARKER}` }, { revision: null });
  assert.equal(reported.status, 200, reported.text);
  assert.equal(receiptsOf(reported), before, "a quality report changes no receipt");
  const created = (reported.json.screen.supportCases as Json[]).at(-1)!;
  const caseView = await readCase(browser, id, created.caseId);
  assert.equal(caseView.status, 200, caseView.text);
  assert.deepEqual(SupportCaseViewV1Schema.parse(caseView.json.case), created);
  assert.deepEqual(Object.keys(caseView.json).sort(), ["case", "projectId", "revision"]);

  // One operation reads back as its public projection; a refinement operation reads back as the slot that names it.
  const opView = await readOperation(browser, id, finalOp);
  assert.equal(opView.status, 200, opView.text);
  assert.equal(PublicOperationV3Schema.parse(opView.json.operation).state, "delivered");
  assert.equal(opView.json.refinement, null);
  const slotView = await readOperation(browser, id, slotOp);
  assert.equal(slotView.status, 200, slotView.text);
  assert.equal(slotView.json.operation, null);
  assert.equal(RefinementSlotV1Schema.parse(slotView.json.refinement).state, "used");
  for (const concept of flow.operationIds) assert.equal(PublicOperationV3Schema.parse((await readOperation(browser, id, concept)).json.operation).state, "delivered");
  assert.equal(screenOf(await status(browser, id, "?view=history")).screenId, "ST-17");
});

// ---------- authorize replays and conflicts ----------

test("routes: bundle authorize replays the stored screen, conflicts on a different body, refuses a new press, and two concurrent presses make one package", async () => {
  const runtime = runtimeFor(), browser = new Browser(runtime);
  await boot(browser, "batch-0-1-2-3");
  const flow = await quotedFlow(browser), authorizeKey = key(), body = { quoteId: flow.quoteId, consentId: "consent-sample-1" };
  const first = await command(browser, "bundleAuthorize", flow.id, "bundles/authorize", body, { key: authorizeKey, revision: flow.revision });
  assert.equal(first.status, 200, first.text);
  const replay = await command(browser, "bundleAuthorize", flow.id, "bundles/authorize", body, { key: authorizeKey, revision: flow.revision });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.replayed, true);
  assert.equal(JSON.stringify(replay.json.screen), JSON.stringify(first.json.screen), "the replay is the stored screen, with the same operation ids");
  const conflict = await command(browser, "bundleAuthorize", flow.id, "bundles/authorize", { ...body, consentId: "consent-sample-2" }, { key: authorizeKey, revision: flow.revision });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error.code, "IDEMPOTENCY_CONFLICT");
  assert.equal(conflict.json.revision, first.json.revision, "a conflict changes nothing");
  const again = await command(browser, "bundleAuthorize", flow.id, "bundles/authorize", body, { revision: first.json.revision });
  assert.equal(again.status, 409, `a new press on an authorized package is refused: ${again.text}`);
  assert.equal(JSON.stringify(cardsOf(await status(browser, flow.id)).map(card => card.operation.operationId)), JSON.stringify(cardsOf(first).map(card => card.operation.operationId)));

  const other = new Browser(runtime);
  await boot(other, "batch-0-1-2-3");
  const race = await quotedFlow(other);
  const presses = await Promise.all([0, 1].map(() => command(other, "bundleAuthorize", race.id, "bundles/authorize", { quoteId: race.quoteId, consentId: "consent-sample-1" }, { revision: race.revision })));
  assert.equal(presses.filter(reply => reply.status === 200).length, 1, "two presses, one package");
  assert.equal(presses.find(reply => reply.status !== 200)!.status, 409);
});

test("routes: an insufficient sample wallet answers 402 and holds nothing; a final authorize conflicts like the bundle; an unknown final is never advanced or retried", async () => {
  const runtime = runtimeFor(), browser = new Browser(runtime);
  await boot(browser, "insufficient-credits");
  const flow = await quotedFlow(browser);
  const refused = await command(browser, "bundleAuthorize", flow.id, "bundles/authorize", { quoteId: flow.quoteId, consentId: "consent-sample-1" }, { revision: flow.revision });
  assert.equal(refused.status, 402, refused.text);
  assert.equal(refused.json.error.code, "INSUFFICIENT_CREDITS");
  assert.equal(refused.json.revision, flow.revision, "nothing was held");
  assert.equal(refused.json.screen.status.packageState, null, "no package");

  const other = new Browser(runtime);
  await boot(other, "final-unknown");
  const opened = await openedFlow(other);
  const shown = await command(other, "finalQuote", opened.id, "finals/quote", { sourceVersionId: opened.versions[1], tier: "standard" });
  assert.equal(shown.status, 200, shown.text);
  const finalKey = key(), body = { quoteId: shown.json.screen.quote.quoteId, consentId: "consent-final-1" };
  const first = await command(other, "finalAuthorize", opened.id, "finals/authorize", body, { key: finalKey, revision: shown.json.revision });
  assert.equal(first.status, 200, first.text);
  const conflict = await command(other, "finalAuthorize", opened.id, "finals/authorize", { ...body, consentId: "consent-final-2" }, { key: finalKey, revision: shown.json.revision });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error.code, "IDEMPOTENCY_CONFLICT");
  const operationId = first.json.screen.finalOperation.operationId as string, operationCount = first.json.screen.status.customerOperations.length;
  for (let i = 0; i < 3; i += 1) await advance(other, opened.id, operationId);
  assert.equal((await readOperation(other, opened.id, operationId)).json.operation.state, "under_review");
  const settled = await status(other, opened.id);
  assert.equal((await advance(other, opened.id, operationId)).json.revision, settled.json.revision, "an unknown outcome is never moved again");
  assert.equal((await status(other, opened.id)).json.screen.status.customerOperations.length, operationCount, "no second final attempt was started");
});

// ---------- advance ----------

test("routes: advance is mock-only, needs the session and the owner's project, and cannot move another owner's or another project's operation", async () => {
  const store = countingStore(), runtime = runtimeFor(store), owner = new Browser(runtime), stranger = new Browser(runtime), nobody = new Browser(runtime);
  await boot(owner, "batch-0-1-2-3"); await boot(stranger, "batch-0-1-2-3");
  assert.equal((await nobody.send("config", "GET", "/api/v1/studio/config")).status, 200);
  const flow = await quotedFlow(owner);
  const authorized = await command(owner, "bundleAuthorize", flow.id, "bundles/authorize", { quoteId: flow.quoteId, consentId: "consent-sample-1" }, { revision: flow.revision });
  const operationId = cardsOf(authorized)[0]!.operation.operationId as string, revision = authorized.json.revision as number;
  const strangerProject = (await quotedFlow(stranger)).id, ownerSecond = (await quotedFlow(owner)).id;
  const commits = store.commits();
  const attempts: [string, Reply][] = [
    ["stranger on the owner's project", await advance(stranger, flow.id, operationId)],
    ["stranger on their own project with the owner's operation", await advance(stranger, strangerProject, operationId)],
    ["the owner's other project", await advance(owner, ownerSecond, operationId)],
    ["no session", await advance(nobody, flow.id, operationId)],
    ["unknown operation", await advance(owner, flow.id, "op-00000000000000000000")],
    ["closed runtime", await advance(new Browser(createStudioMockRuntime({}, BRANDS.vynvori!)), flow.id, operationId)],
  ];
  for (const [name, reply] of attempts) {
    assert.equal(reply.status, 404, `${name}: ${reply.text}`);
    assert.equal(reply.json.error.code, "NOT_FOUND", name);
  }
  assert.equal(store.commits(), commits, "no attempt wrote anything");
  assert.equal((await status(owner, flow.id)).json.revision, revision, "the owner's operation did not move");
  for (const extra of [{ steps: 3 }, { outcome: "delivered" }, { stage: "concepts_review" }, { expectedRevision: revision }]) {
    const reply = await owner.send("advance", "POST", project(flow.id, "advance"), { key: key(), params: { id: flow.id }, body: { operationId, ...extra } });
    assert.equal(reply.status, 400, JSON.stringify(extra));
    assert.equal(reply.json.error.code, "INVALID_COMMAND");
  }
  const moved = await advance(owner, flow.id, operationId);
  assert.equal(moved.status, 200, moved.text);
  assert.equal(moved.json.revision, revision + 1, "one advance, one step");
});

test("routes: advance refuses a malformed operation id before it reads anything, and changes nothing", async () => {
  const store = countingStore(), runtime = runtimeFor(store), owner = new Browser(runtime);
  await boot(owner, "batch-0-1-2-3");
  const flow = await quotedFlow(owner);
  const authorized = await command(owner, "bundleAuthorize", flow.id, "bundles/authorize", { quoteId: flow.quoteId, consentId: "consent-sample-1" }, { revision: flow.revision });
  const operationId = cardsOf(authorized)[0]!.operation.operationId as string, revision = authorized.json.revision as number;
  assert.match(operationId, MOCK_OPERATION_ID_PATTERN, "a real mock operation id fits the bound");
  assert.ok(operationId.length <= MOCK_OPERATION_ID_MAX_LENGTH);
  const commits = store.commits();
  const bad = ["", "a b", `${operationId} `, `${operationId}\n`, `../${operationId}`, `${operationId}/..`, "op:0000", "op.0000", "op%2e", "op\u0000x", "<script>", "ob\u00e9", "o".repeat(MOCK_OPERATION_ID_MAX_LENGTH + 1), "o".repeat(5000)];
  for (const operationId of bad) {
    const reply = await advance(owner, flow.id, operationId);
    assert.equal(reply.status, 400, JSON.stringify(operationId.slice(0, 20)));
    assert.equal(reply.json.error.code, "INVALID_COMMAND");
    assert.ok(!reply.text.includes("<script>"), "the refusal does not echo the id");
  }
  for (const operationId of [7, null, ["x"], { id: "x" }]) {
    const reply = await owner.send("advance", "POST", project(flow.id, "advance"), { key: key(), params: { id: flow.id }, body: { operationId } });
    assert.equal(reply.status, 400, JSON.stringify(operationId));
  }
  assert.equal(store.commits(), commits, "no refusal wrote anything");
  assert.equal((await status(owner, flow.id)).json.revision, revision, "nothing moved");
  assert.equal((await advance(owner, flow.id, "o".repeat(MOCK_OPERATION_ID_MAX_LENGTH))).status, 404, "a well-formed id of the longest length is a plain unknown operation");
  assert.equal((await advance(owner, flow.id, operationId)).status, 200, "the real id still advances");
});

// ---------- non-financial and read-only ----------

test("routes: select, use, skip, restore and cases never change a receipt or the package state; a repeated case press adds no case", async () => {
  const runtime = runtimeFor(), browser = new Browser(runtime);
  await boot(browser, "refinement-disliked");
  const flow = await openedFlow(browser), before = receiptsOf(flow.selected);
  const changes: Reply[] = [
    await command(browser, "versionSelect", flow.id, `versions/${flow.versions[2]}/select`, {}, { extraParams: { version: flow.versions[2]! } }),
    await command(browser, "refinementSkip", flow.id, "refinements/1/skip", {}, { extraParams: { slot: "1" } }),
    await command(browser, "refinementRestore", flow.id, "refinements/1/restore", {}, { extraParams: { slot: "1" } }),
    await command(browser, "versionUse", flow.id, `versions/${flow.versions[2]}/use`, {}, { extraParams: { version: flow.versions[2]! } }),
  ];
  const caseKey = key(), caseBody = { caseKind: "quality_issue", versionId: flow.versions[2], description: `Colours look dull ${CASE_MARKER}` };
  const opened = await command(browser, "openCase", flow.id, "cases", caseBody, { key: caseKey, revision: null });
  const replay = await command(browser, "openCase", flow.id, "cases", caseBody, { key: caseKey, revision: null });
  const pressedAgain = await command(browser, "openCase", flow.id, "cases", caseBody, { revision: null });
  const support = await command(browser, "openCase", flow.id, "cases", { caseKind: "financial_reconciliation", versionId: null, description: `Check the hold ${CASE_MARKER}` }, { revision: null });
  for (const reply of [...changes, opened, replay, pressedAgain, support]) {
    assert.equal(reply.status, 200, reply.text);
    assert.equal(receiptsOf(reply), before, "no receipt moved");
    assert.equal(reply.json.screen.status.packageState, "refinements_open", "no package state moved");
  }
  assert.equal(replay.json.replayed, true);
  assert.equal(pressedAgain.json.screen.supportCases.length, opened.json.screen.supportCases.length, "the same open case is returned, not a second one");
  assert.equal(support.json.screen.supportCases.length, opened.json.screen.supportCases.length + 1);
  for (const item of support.json.screen.supportCases as Json[]) {
    const read = await readCase(browser, flow.id, item.caseId);
    assert.equal(read.status, 200);
    assert.deepEqual(read.json.case, item);
  }
});

test("routes: status, the finish views and the operation reads are read-only on two devices during a run, and never advance or start anything (CF-29)", async () => {
  const store = countingStore(), runtime = runtimeFor(store), phone = new Browser(runtime);
  await boot(phone, "reconnect-two-devices");
  const flow = await quotedFlow(phone);
  const authorized = await command(phone, "bundleAuthorize", flow.id, "bundles/authorize", { quoteId: flow.quoteId, consentId: "consent-sample-1" }, { revision: flow.revision });
  const operationIds = cardsOf(authorized).map(card => card.operation.operationId as string);
  await advance(phone, flow.id, operationIds[0]!);
  // A second device holding the same simulated session: it reads the same project and the same operation ids, and moves nothing.
  const laptop = new Browser(runtime);
  for (const [name, value] of phone.jar) laptop.jar.set(name, value);
  const snapshot = await status(phone, flow.id), commits = store.commits();
  const views = ["", "?view=concepts", "?view=refinement_1", "?view=refinement_2", "?view=final", "?view=history", "?view=brief_review", "?view=director_review"];
  for (let round = 0; round < 3; round += 1) {
    for (const device of [phone, laptop]) {
      for (const view of views) {
        const read = await status(device, flow.id, view);
        assert.equal(read.status, 200, `${view}: ${read.text}`);
        assert.equal(read.json.revision, snapshot.json.revision, `${view}: no write`);
        if (view === "") assert.equal(JSON.stringify(read.json.screen), JSON.stringify(snapshot.json.screen), "a reload shows the same screen with the same operation ids");
      }
      for (const operationId of operationIds) assert.equal((await readOperation(device, flow.id, operationId)).status, 200);
    }
  }
  assert.equal(store.commits(), commits, "no read committed anything");
  assert.equal((await status(laptop, flow.id, "?view=offer_choice")).status, 400, "only the read-only views are accepted");
  assert.equal((await status(laptop, flow.id, "?view=final&view=final")).status, 400);
});

test("routes: every status view answers on every stage of a journey without an internal error", async () => {
  const runtime = runtimeFor(), browser = new Browser(runtime);
  await boot(browser, "final-uncharged-failure");
  const views = ["", "?view=concepts", "?view=refinement_1", "?view=refinement_2", "?view=final", "?view=history", "?view=brief_review", "?view=director_review"];
  const sweep = async (id: string) => { for (const view of views) { const read = await status(browser, id, view); assert.equal(read.status, 200, `${view}: ${read.text}`); screenOf(read); } };
  const flow = await quotedFlow(browser);
  await sweep(flow.id);
  const authorized = await command(browser, "bundleAuthorize", flow.id, "bundles/authorize", { quoteId: flow.quoteId, consentId: "consent-sample-1" }, { revision: flow.revision });
  await sweep(flow.id);
  for (const card of cardsOf(authorized)) for (let i = 0; i < 3; i += 1) { await advance(browser, flow.id, card.operation.operationId); await sweep(flow.id); }
  const versions = cardsOf(await status(browser, flow.id)).map(card => card.versionId as string);
  assert.equal((await command(browser, "versionSelect", flow.id, `versions/${versions[0]}/select`, {}, { extraParams: { version: versions[0]! } })).status, 200);
  await sweep(flow.id);
  const shown = await command(browser, "finalQuote", flow.id, "finals/quote", { sourceVersionId: versions[0], tier: "standard" });
  assert.equal(shown.status, 200, shown.text);
  await sweep(flow.id);
  const confirmed = await command(browser, "finalAuthorize", flow.id, "finals/authorize", { quoteId: shown.json.screen.quote.quoteId, consentId: "consent-final-1" });
  assert.equal(confirmed.status, 200, confirmed.text);
  for (let i = 0; i < 3; i += 1) { await advance(browser, flow.id, confirmed.json.screen.finalOperation.operationId); await sweep(flow.id); }
});

// ---------- no client authority ----------

/** Every SM3b mutating route with a well-formed body at `revision`, for the boundary tests. */
function mutatingRoutes(flow: Awaited<ReturnType<typeof openedFlow>>, revision: number): [StudioMockOperation, string, Json, Record<string, string>][] {
  const { versions } = flow;
  return [
    ["bundleAuthorize", "bundles/authorize", { expectedRevision: revision, quoteId: flow.quoteId, consentId: "c-1" }, {}],
    ["refinementAuthorize", "refinements/1/authorize", { expectedRevision: revision, intent: refinementIntent(versions[0]!), consentId: "c-1" }, { slot: "1" }],
    ["refinementSkip", "refinements/1/skip", { expectedRevision: revision }, { slot: "1" }],
    ["refinementRestore", "refinements/2/restore", { expectedRevision: revision }, { slot: "2" }],
    ["versionSelect", `versions/${versions[1]}/select`, { expectedRevision: revision }, { version: versions[1]! }],
    ["versionUse", `versions/${versions[1]}/use`, { expectedRevision: revision }, { version: versions[1]! }],
    ["finalQuote", "finals/quote", { expectedRevision: revision, sourceVersionId: versions[0], tier: "standard" }, {}],
    ["finalAuthorize", "finals/authorize", { expectedRevision: revision, quoteId: "q-x", consentId: "c-1" }, {}],
    ["openCase", "cases", { caseKind: "quality_issue", versionId: null, description: "x" }, {}],
    ["advance", "advance", { operationId: flow.operationIds[0] }, {}],
  ];
}

test("routes: no SM3b route accepts a client-sent eligibility, price, quote body, stage, owner, storefront or path field as authority", async () => {
  const store = countingStore(), runtime = runtimeFor(store), browser = new Browser(runtime);
  await boot(browser, "skip-1-use-2");
  const flow = await openedFlow(browser), { id, versions } = flow, revision = await revisionOf(browser, id);
  const smuggled = [
    { storefrontId: "memeskins" }, { ownerKey: "owner-bbbbbbbb" }, { price: 1 }, { amount: 1 }, { canAuthorize: true }, { eligible: true }, { stage: "final_review" },
    { packageState: "refinements_open" }, { quote: { quoteId: flow.quoteId, total: 0 } }, { receipt: {} }, { projectId: "mp-x" }, { signedIn: true },
  ];
  const commits = store.commits();
  for (const [operation, tail, body, extraParams] of mutatingRoutes(flow, revision)) {
    for (const extra of smuggled) {
      const reply = await browser.send(operation, "POST", project(id, tail), { key: key(), params: { id, ...extraParams }, body: { ...body, ...extra } });
      assert.equal(reply.status, 400, `${operation} ${JSON.stringify(extra)}: ${reply.text}`);
      assert.equal(reply.json.error.code, "INVALID_COMMAND", operation);
    }
  }
  // A path field may not also come from the body: the slot and the version are the path's alone. Nor may the body name the command.
  const pathFields: [StudioMockOperation, string, Json, Record<string, string>][] = [
    ["refinementSkip", "refinements/1/skip", { expectedRevision: revision, slot: 2 }, { slot: "1" }],
    ["refinementSkip", "refinements/1/skip", { expectedRevision: revision, slot: 1 }, { slot: "1" }],
    ["versionSelect", `versions/${versions[1]}/select`, { expectedRevision: revision, versionId: versions[2] }, { version: versions[1]! }],
    ["versionUse", `versions/${versions[1]}/use`, { expectedRevision: revision, versionId: versions[1] }, { version: versions[1]! }],
    ["versionUse", `versions/${versions[1]}/use`, { expectedRevision: revision, kind: "save_version" }, { version: versions[1]! }],
    ["openCase", "cases", { caseKind: "quality_issue", versionId: null, description: "x", kind: "use_version" }, {}],
  ];
  for (const [operation, tail, body, extraParams] of pathFields) {
    const reply = await browser.send(operation, "POST", project(id, tail), { key: key(), params: { id, ...extraParams }, body });
    assert.equal(reply.status, 400, `${operation} ${JSON.stringify(body)}`);
    assert.equal(reply.json.error.code, "INVALID_REQUEST");
  }
  assert.equal(store.commits(), commits, "nothing was written");
  assert.equal(await revisionOf(browser, id), revision);
});

// ---------- the uniform 404 ----------

test("routes: on every SM3b route an absent, foreign, other-brand, malformed, sessionless or closed request gives the same 404", async () => {
  const runtime = runtimeFor(), owner = new Browser(runtime), stranger = new Browser(runtime), nobody = new Browser(runtime);
  await boot(owner, "final-objective-defect"); await boot(stranger);
  assert.equal((await nobody.send("config", "GET", "/api/v1/studio/config")).status, 200);
  const flow = await openedFlow(owner), { id, versions } = flow;
  const caseReply = await command(owner, "openCase", id, "cases", { caseKind: "financial_reconciliation", versionId: null, description: "x" }, { revision: null });
  const caseId = (caseReply.json.screen.supportCases as Json[])[0]!.caseId as string, opId = flow.operationIds[0]!;
  const closed = new Browser(createStudioMockRuntime({}, BRANDS.vynvori!));
  const memeskins = new Browser(runtimeFor(undefined, BRANDS.memeskins!));
  for (const [name, value] of owner.jar) memeskins.jar.set(name, value);
  const revision = await revisionOf(owner, id);
  const post = (browser: Browser, operation: StudioMockOperation, target: string, tail: string, body: Json, extra: Record<string, string> = {}) =>
    browser.send(operation, "POST", project(target, tail), { key: key(), params: { id: target, ...extra }, body });
  const get = (browser: Browser, operation: StudioMockOperation, target: string, tail: string, extra: Record<string, string>) =>
    browser.send(operation, "GET", project(target, tail), { params: { id: target, ...extra } });
  const absent = "mp-00000000000000000000";
  const cases: [string, Promise<Reply>][] = [];
  for (const [label, browser, target] of [["foreign", stranger, id], ["absent", owner, absent], ["no session", nobody, id], ["closed", closed, id], ["other brand", memeskins, id]] as const) {
    cases.push(
      [`${label} bundle authorize`, post(browser, "bundleAuthorize", target, "bundles/authorize", { expectedRevision: revision, quoteId: flow.quoteId, consentId: "c-1" })],
      [`${label} refinement authorize`, post(browser, "refinementAuthorize", target, "refinements/2/authorize", { expectedRevision: revision, intent: refinementIntent(versions[0]!), consentId: "c-1" }, { slot: "2" })],
      [`${label} skip`, post(browser, "refinementSkip", target, "refinements/1/skip", { expectedRevision: revision }, { slot: "1" })],
      [`${label} restore`, post(browser, "refinementRestore", target, "refinements/1/restore", { expectedRevision: revision }, { slot: "1" })],
      [`${label} select`, post(browser, "versionSelect", target, `versions/${versions[1]}/select`, { expectedRevision: revision }, { version: versions[1]! })],
      [`${label} use`, post(browser, "versionUse", target, `versions/${versions[1]}/use`, { expectedRevision: revision }, { version: versions[1]! })],
      [`${label} final quote`, post(browser, "finalQuote", target, "finals/quote", { expectedRevision: revision, sourceVersionId: versions[0], tier: "standard" })],
      [`${label} final authorize`, post(browser, "finalAuthorize", target, "finals/authorize", { expectedRevision: revision, quoteId: "q-x", consentId: "c-1" })],
      [`${label} case`, post(browser, "openCase", target, "cases", { caseKind: "quality_issue", versionId: null, description: "x" })],
      [`${label} advance`, post(browser, "advance", target, "advance", { operationId: opId })],
      [`${label} case view`, get(browser, "caseView", target, `cases/${caseId}`, { caseId })],
      [`${label} operation view`, get(browser, "operationView", target, `operations/${opId}`, { opId })],
    );
  }
  cases.push(
    ["slot 3", post(owner, "refinementSkip", id, "refinements/3/skip", { expectedRevision: revision }, { slot: "3" })],
    ["slot 0", post(owner, "refinementRestore", id, "refinements/0/restore", { expectedRevision: revision }, { slot: "0" })],
    ["slot 01", post(owner, "refinementSkip", id, "refinements/01/skip", { expectedRevision: revision }, { slot: "01" })],
    ["slot word", post(owner, "refinementSkip", id, "refinements/one/skip", { expectedRevision: revision }, { slot: "one" })],
    ["slot __proto__", post(owner, "refinementSkip", id, "refinements/__proto__/skip", { expectedRevision: revision }, { slot: "__proto__" })],
    ["no slot param", post(owner, "refinementSkip", id, "refinements/1/skip", { expectedRevision: revision })],
    ["malformed version", post(owner, "versionSelect", id, "versions/x/select", { expectedRevision: revision }, { version: "../x" })],
    ["unknown version select", post(owner, "versionSelect", id, "versions/v-x/select", { expectedRevision: revision }, { version: "v-00000000000000000000" })],
    ["unknown version use", post(owner, "versionUse", id, "versions/v-x/use", { expectedRevision: revision }, { version: "v-00000000000000000000" })],
    ["malformed case", get(owner, "caseView", id, "cases/x", { caseId: "a/b" })],
    ["unknown case", get(owner, "caseView", id, "cases/case-x", { caseId: "case-00000000000000000000" })],
    ["malformed operation", get(owner, "operationView", id, "operations/x", { opId: "a b" })],
    ["unknown operation", get(owner, "operationView", id, "operations/op-x", { opId: "op-00000000000000000000" })],
    ["a Director job is not an operation", get(owner, "operationView", id, `operations/${flow.jobId}`, { opId: flow.jobId })],
    ["malformed project", post(owner, "advance", "x", "advance", { operationId: opId }, { id: "../x" })],
  );
  const results = await Promise.all(cases.map(async ([name, pending]) => [name, await pending] as const));
  const first = results[0]![1];
  for (const [name, reply] of results) {
    assert.equal(reply.status, 404, `${name}: ${reply.text}`);
    assert.equal(reply.text, first.text, `${name}: same body`);
    assert.deepEqual([...reply.headers.entries()], [...first.headers.entries()], `${name}: same headers`);
    assert.deepEqual(reply.setCookies, [], `${name}: no cookie`);
  }
  assert.equal(await revisionOf(owner, id), revision, "nothing changed for the owner");
});

// ---------- the guard runs before the engine ----------

test("routes: on every SM3b route the guard (site, origin, CSRF, content type, Idempotency-Key, query) refuses before any engine call", async () => {
  const store = countingStore(), runtime = runtimeFor(store), browser = new Browser(runtime);
  await boot(browser, "skip-1-use-2");
  const flow = await openedFlow(browser), { id } = flow, revision = await revisionOf(browser, id);
  const csrf = browser.jar.get(STUDIO_MOCK_COOKIES.csrf)!, flipped = `${csrf.slice(0, -1)}${csrf.endsWith("A") ? "B" : "A"}`;
  const attacks: [string, SendOptions, number, string, string?][] = [
    ["cross-site", { headers: { "sec-fetch-site": "cross-site" } }, 403, "FORBIDDEN"],
    ["foreign origin", { headers: { origin: "https://evil.test" } }, 403, "FORBIDDEN"],
    ["no CSRF header", { headers: { [STUDIO_MOCK_CSRF_HEADER]: null } }, 403, "FORBIDDEN"],
    ["wrong CSRF header", { headers: { [STUDIO_MOCK_CSRF_HEADER]: flipped } }, 403, "FORBIDDEN"],
    ["text/plain", { headers: { "content-type": "text/plain" } }, 415, "UNSUPPORTED_MEDIA_TYPE"],
    ["malformed JSON", { rawBody: "{" }, 400, "INVALID_REQUEST"],
    ["no Idempotency-Key", { headers: { "idempotency-key": null } }, 400, "INVALID_REQUEST"],
    ["a query string", {}, 400, "INVALID_REQUEST", "?step=3"],
  ];
  const before = store.calls();
  for (const [operation, tail, body, extraParams] of mutatingRoutes(flow, revision)) {
    for (const [name, options, expected, code, query = ""] of attacks) {
      const reply = await browser.send(operation, "POST", `${project(id, tail)}${query}`, { params: { id, ...extraParams }, key: key(), body, ...options });
      assert.equal(reply.status, expected, `${operation} ${name}: ${reply.text}`);
      assert.equal(reply.json.error.code, code, `${operation} ${name}`);
      assert.deepEqual(reply.setCookies, [], `${operation} ${name}: no cookie`);
    }
  }
  for (const [operation, tail, extraParams] of [["caseView", "cases/case-x", { caseId: "case-x" }], ["operationView", `operations/${flow.operationIds[0]}`, { opId: flow.operationIds[0]! }]] as const) {
    assert.equal((await browser.send(operation, "GET", project(id, tail), { params: { id, ...extraParams }, headers: { "sec-fetch-site": "cross-site" } })).status, 403);
    assert.equal((await browser.send(operation, "GET", `${project(id, tail)}?x=1`, { params: { id, ...extraParams } })).status, 400);
  }
  assert.equal(store.calls(), before, "no rejected request reached the store or the engine");
});

// ---------- route files ----------

const API = resolve(import.meta.dirname, "../src/app/api/v1/studio");
const SM3B_ROUTES: Readonly<Record<string, readonly (readonly [string, StudioMockOperation])[]>> = Object.freeze({
  "projects/[id]/bundles/authorize/route.ts": [["POST", "bundleAuthorize"]],
  "projects/[id]/refinements/[slot]/authorize/route.ts": [["POST", "refinementAuthorize"]],
  "projects/[id]/refinements/[slot]/skip/route.ts": [["POST", "refinementSkip"]],
  "projects/[id]/refinements/[slot]/restore/route.ts": [["POST", "refinementRestore"]],
  "projects/[id]/versions/[version]/select/route.ts": [["POST", "versionSelect"]],
  "projects/[id]/versions/[version]/use/route.ts": [["POST", "versionUse"]],
  "projects/[id]/finals/quote/route.ts": [["POST", "finalQuote"]],
  "projects/[id]/finals/authorize/route.ts": [["POST", "finalAuthorize"]],
  "projects/[id]/cases/route.ts": [["POST", "openCase"]],
  "projects/[id]/cases/[caseId]/route.ts": [["GET", "caseView"]],
  "projects/[id]/operations/[opId]/route.ts": [["GET", "operationView"]],
  "projects/[id]/advance/route.ts": [["POST", "advance"]],
});
const routeFiles = (dir: string, out: string[] = []): string[] => {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) { const full = join(dir, name); if (statSync(full).isDirectory()) routeFiles(full, out); else if (name === "route.ts") out.push(full); }
  return out;
};

test("routes: every SM3b route file exists, exports only its methods and only forwards to the mock runtime; every runtime operation has exactly one route", () => {
  for (const [file, exported] of Object.entries(SM3B_ROUTES)) {
    const source = readFileSync(join(API, file), "utf8");
    assert.match(source, /^import \{ invokeStudioMockRoute \} from "@\/server\/studio-mock-runtime";$/m, file);
    assert.equal((source.match(/^import /gm) ?? []).length, 1, `${file}: one import`);
    assert.match(source, /^export const runtime = "nodejs";$/m, file);
    assert.match(source, /^export const dynamic = "force-dynamic";$/m, file);
    const methods = [...source.matchAll(/^export async function (\w+)\(/gm)].map(match => match[1]);
    assert.deepEqual(methods, exported.map(([method]) => method), file);
    for (const [, operation] of exported) assert.match(source, new RegExp(`invokeStudioMockRoute\\("${operation}", request, await params\\)`), file);
  }
  const used = new Set<string>();
  for (const file of routeFiles(API)) {
    const source = readFileSync(file, "utf8"), rel = relative(API, file).split(sep).join("/");
    assert.match(source, /from "@\/server\/studio-mock-runtime"/, `${rel}: every studio route goes through the mock runtime`);
    for (const match of source.matchAll(/invokeStudioMockRoute\("(\w+)"/g)) { assert.ok(!used.has(match[1]!), `${match[1]} is served by one route`); used.add(match[1]!); }
  }
  assert.deepEqual([...used].sort(), [...STUDIO_MOCK_OPERATIONS].sort(), "every runtime operation has exactly one route, and no route names an unknown one");
});

// ---------- global checks over every reply this file produced ----------

test("routes: every SM3b reply is JSON, no-store and noindex; every screen parses and leaks nothing; no key, capability, brief or case text is echoed", () => {
  assert.ok(replies.length > 300, `enough replies were checked (${replies.length})`);
  for (const { reply, keys, capability } of replies) {
    assert.match(reply.headers.get("cache-control") ?? "", /no-store/);
    assert.equal(reply.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.equal(reply.headers.get("content-type")?.split(";")[0], "application/json");
    for (const secret of capability ? [...keys, capability] : keys) assert.ok(!reply.text.includes(secret), "no Idempotency-Key or session capability in a body");
    for (const line of reply.setCookies) for (const secret of keys) assert.ok(!line.includes(secret), "no Idempotency-Key in a cookie");
    assert.ok(!reply.text.includes(CASE_MARKER), "the customer's case text is never stored or echoed");
    assert.notEqual(reply.status, 503, `no route failed internally: ${reply.text}`);
    if (reply.json.screen) {
      StudioScreenV1Schema.parse(reply.json.screen);
      assert.deepEqual(findLeakedInternalFields(reply.json.screen), []);
    }
    if (reply.json.case || reply.json.operation || reply.json.refinement) assert.deepEqual(findLeakedInternalFields(reply.json), []);
    if (reply.json.error) {
      assert.ok(!JSON.stringify(reply.json.error).includes(BRIEF_MARKER), "no brief text in an error");
      assert.deepEqual(Object.keys(reply.json.error).sort(), ["code", "customerCode", "message"]);
    }
  }
});
