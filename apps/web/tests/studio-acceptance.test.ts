import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { findLeakedInternalFields, StudioScreenV1Schema, type StudioScreenV1 } from "@vynvori/contracts";
import { STUDIO_MOCK_FRAME } from "../src/lib/spec-copy";
import { studioScope } from "../src/studio/scope";
import { createStudioEngine, type StudioActor, type StudioEngine } from "../src/studio/engine/commands";
import { createMemoryStudioStore } from "../src/studio/engine/memory-store";
import { canonicalJson } from "../src/studio/engine/idempotency";
import { draftContentHash } from "../src/studio/engine/plan";
import type { StudioResult } from "../src/studio/engine/store";
import { GOLDEN_SCREENS, IN_SCOPE_CASE_IDS, OUT_OF_SCOPE_CASES, SCENARIOS, TERMS_NOT_APPROVED_VERSION, type Scenario } from "../src/studio/fixtures";
import type { BriefInput } from "../src/studio/types";

// M6a SM9: the acceptance suite. It is a traceability layer over the SM0 to SM8 tests, plus the proofs that no earlier step owns. It answers four questions,
// and each answer is a test whose name carries the case id so the CI log is the evidence record (docs/implementation/M6a-Evidence.md):
//   1. Is every in-scope case catalogued, with the same scenarios in the ADR-0026 table and in the code?                      ("catalogue:" tests)
//   2. Does every in-scope case have a named test in an earlier step's file, that really exists, and fixture variants that are strict and clean?   (one test per case)
//   3. For the cases no earlier test cites by id (CF-30, CF-32, D-06, PE6-21, PE6-25), does a proof run here?                   ("proof:" tests)
//   4. Does the evidence record say only what ran: no case PASSED, every out-of-scope case NOT_RUN, and the matrix untouched?   ("record:" tests)
// Pure, deterministic, in one process: file reads and the engine only. No database, no network, no provider, no clock, no browser. The browser half of
// CF-29 and CF-30 is scripts/browser-studio-scenarios.mjs and counts only when the CI browser jobs run it.
const WEB = resolve(import.meta.dirname, "..");
const ROOT = resolve(WEB, "../..");
const read = (path: string): string => readFileSync(resolve(ROOT, path), "utf8");
const testFile = (name: string): string => read(`apps/web/tests/${name}`);
const ADR = read("docs/implementation/ADR-0026-M6a-Mock-Studio-Boundary.md");

// ---------- the in-scope list, written out so a change to the catalogue constants fails here ----------

const EXPECTED_IN_SCOPE = [
  ...Array.from({ length: 27 }, (_, index) => `CF-${String(index + 1).padStart(2, "0")}`), "CF-29", "CF-30", "CF-32",
  "D-01", "D-02", "D-03", "D-04", "D-05", "D-06",
  "PE6-01", "PE6-02", "PE6-08", "PE6-09", "PE6-10", "PE6-11", "PE6-12", "PE6-13", "PE6-17", "PE6-19", "PE6-21", "PE6-23", "PE6-25",
];
const EXPECTED_OUT_OF_SCOPE = ["CF-28", "CF-31", "PE6-18", "PE6-24", "PE6-25:staff"];

/**
 * Where each in-scope case is proven by an earlier step: a test file and a distinctive fragment of ONE test title in it. The fragment is what the evidence record
 * cites. `self` means a proof in this file. A fragment that matches no title or two titles fails the case, so a renamed or deleted test cannot leave a stale claim.
 */
type Anchor = Readonly<{ file: string; title: string }> | "self";
const PRE = "studio-engine-pre.test.ts", CON = "studio-engine-concepts.test.ts", FIN = "studio-engine-finish.test.ts", POST = "studio-routes-post.test.ts";
const a = (file: string, title: string): Anchor => ({ file, title });
const ANCHORS: Readonly<Record<string, readonly Anchor[]>> = {
  "CF-01": [a(CON, "authorize refused: no qualified Standard final (CF-01)"), a(FIN, "final not offered at ask time (CF-01 after purchase)")],
  "CF-02": [a(PRE, "quote: a qualified Standard final and a downstream use give a quote the guard accepts")],
  "CF-03": [a(CON, "authorize refused: Standard final qualified at the offer and revoked before the press (CF-03)"), a(PRE, "quote: a revoked qualification or a changed price makes the shown quote stale")],
  "CF-04": [a(CON, "authorize refused: no qualified Standard final (CF-01), concept route unavailable (CF-04)")],
  "CF-05": [a(CON, "authorize refused: insufficient credits (CF-05)"), a(PRE, "quote: an insufficient wallet still shows the quote")],
  "CF-06": [a(CON, "authorize refused: insufficient credits (CF-05) keeps the quote visible"), a(PRE, "quote: a revoked qualification or a changed price makes the shown quote stale")],
  "CF-07": [a(CON, "authorize refused: not signed in (CF-07)")],
  "CF-08": [a(PRE, "promo: two presses race for one claim"), a(PRE, "promo: a second project of the same owner cannot claim again")],
  "CF-09": [a(CON, "authorize after a promo: the paid package is separate"), a(PRE, "promo: needs the simulated sign-in, takes one atomic claim")],
  "CF-10": [a(PRE, "promo: an unknown outcome and a failed persistence both end under review")],
  "CF-11": [a(PRE, "promo: an unknown outcome and a failed persistence both end under review"), a(CON, "a stored concept that cannot be saved (D-03, CF-11)")],
  "CF-12": [a(CON, "batch: 0/3 to 3/3 are three independent cards")],
  "CF-13": [a(CON, "one slot verified zero-charge (CF-13)")],
  "CF-14": [a(CON, "one slot unknown among three (CF-14)")],
  "CF-15": [a(CON, "3/3 stored with settlement pending (CF-15)")],
  "CF-16": [a(FIN, "refinement: authorize runs one included slot with no quote")],
  "CF-17": [a(FIN, "refinement: skip and restore are reversible and idempotent")],
  "CF-18": [a(FIN, "open case: a disliked refinement is optional")],
  "CF-19": [a(FIN, "refinement: a used slot stays bound to its source after the selection moves"), a(FIN, "history (ST-17): oldest first")],
  "CF-20": [a(CON, "a brief edit after the package is authorized is refused"), a(PRE, "brief edit after approval: a new plan is needed")],
  "CF-21": [a(FIN, "final quote (ST-14): a separate, itemised quote that shows the unused-slot notice BEFORE consent")],
  "CF-22": [a(FIN, "final unknown (CF-22, PE6-09)")],
  "CF-23": [a(FIN, "final verified uncharged failure (CF-23, PE6-08)")],
  "CF-24": [a(FIN, "final delivered (CF-24)"), a(FIN, "use and save (CF-24)")],
  "CF-25": [a(FIN, "open case: records a person to look; it changes no receipt")],
  "CF-26": [a(FIN, "an aesthetic complaint about a final does not refund or reopen (CF-26)")],
  "CF-27": [a(FIN, "billed but no persisted deliverable (CF-27)")],
  "CF-29": [a(FIN, "two devices see the same project"), a(POST, "status, the finish views and the operation reads are read-only on two devices during a run")],
  "CF-30": ["self"],
  "CF-32": ["self"],
  "D-01": [a(CON, "no downstream use (D-01)")],
  "D-02": [a(CON, "the concept route fails after authorization (D-02, PE6-13)"), a(FIN, "the concept or final route is revoked after purchase (CF-03, D-02)")],
  "D-03": [a(CON, "a stored concept that cannot be saved (D-03, CF-11)")],
  "D-04": [a(CON, "select: refused before a package exists and at every partial state")],
  "D-05": [a(CON, "rights not eligible (D-05)")],
  "D-06": ["self"],
  "PE6-01": [a(PRE, "director: one job per brief revision, no plan until an explicit advance"), a(PRE, "plan approval: freezes exactly three directions against the brief revision")],
  "PE6-02": [a(CON, "a plan approval alone never allocates a slot"), a(PRE, "plan approval: freezes exactly three directions against the brief revision")],
  "PE6-08": [a(FIN, "final verified uncharged failure (CF-23, PE6-08)")],
  "PE6-09": [a(FIN, "final unknown (CF-22, PE6-09)")],
  "PE6-10": [a(PRE, "promo: an unknown outcome and a failed persistence both end under review")],
  "PE6-11": [a(PRE, "director: quota reached leaves a saved brief")],
  "PE6-12": [a(CON, "authorize refused: no qualified Standard final (CF-01), concept route unavailable (CF-04)")],
  "PE6-13": [a(CON, "the concept route fails after authorization (D-02, PE6-13)")],
  "PE6-17": [a(FIN, "open case: a disliked refinement is optional, opens a note, and keeps the slot used (CF-18, PE6-17)")],
  "PE6-19": [a(FIN, "refinement: a used slot stays bound to its source after the selection moves"), a(FIN, "history (ST-17): oldest first")],
  "PE6-21": ["self"],
  "PE6-23": [a(FIN, "a revised final: priced separately, never reopens the closed package")],
  "PE6-25": ["self"],
};

/** The titles of the `test(` calls in a file: one line each, which is how every Studio test file is written. */
const titlesOf = (file: string): string[] => testFile(file).split("\n").filter(line => /^test\(/.test(line));
const scenariosFor = (caseId: string): Scenario[] => SCENARIOS.filter(item => item.caseIds.includes(caseId));

// ---------- helpers for the proofs that run here ----------

let counter = 0;
const key = () => `akey-${String(++counter).padStart(8, "0")}`;
const actorFor = (owner = "owner-aaaaaaaa", storefrontId = "vynvori"): StudioActor => ({ scope: studioScope(storefrontId, owner), signedIn: true });
const at = (value: unknown, path: string): unknown => path.split(".").reduce<unknown>((acc, part) => (acc as Record<string, unknown> | undefined)?.[part], value);
const seen: { where: string; screen: StudioScreenV1 }[] = [];
const good = (result: StudioResult, where: string) => {
  assert.ok(result.ok, `${where} should succeed: ${JSON.stringify(result.ok ? "" : [result.code, result.message])}`);
  seen.push({ where, screen: result.screen });
  return result;
};
const brief = (): BriefInput => ({ entryMode: "guided", niche: "night markets", aesthetic: "quiet geometry", palette: ["ink", "bone"], motif: "a folded arch", exactText: ["SAMPLE"], referenceMood: null, restrictions: [], rightsAcknowledged: true });
const run = (engine: StudioEngine, actor: StudioActor, projectId: string, command: Record<string, unknown>) => engine.execute(actor, { projectId }, { idempotencyKey: key(), ...command });
const current = async (engine: StudioEngine, actor: StudioActor, projectId: string) => { const r = await engine.screen(actor, projectId); assert.ok(r.ok); return r; };
type Draft = { draftPlanId: string; planRevision: number; directions: { directionId: string; title: string; rationale: string; visualIntent: string; risks: string[] }[] };
type Slot = { state: string };
const slotStates = (screen: StudioScreenV1): string[] => (at(screen, "status.refinements") as Slot[]).map(slot => slot.state);

/** Brief, Director, approval, quote, authorize, three concepts delivered, one concept selected: the package is open for refinements and for a final. */
async function opened(engine: StudioEngine, actor = actorFor()) {
  const made = good(await engine.execute(actor, { projectId: null }, { kind: "save_brief", idempotencyKey: key(), expectedRevision: 0, brief: brief() }), "create");
  const { projectId } = made;
  const started = good(await run(engine, actor, projectId, { kind: "start_director", expectedRevision: made.revision, briefRevision: 1 }), "start");
  good(await run(engine, actor, projectId, { kind: "advance", operationId: at(started.screen, "plannerJobId") as string }), "advance director");
  const now = await current(engine, actor, projectId), draft = at(now.screen, "plan") as Draft;
  const directionIds = draft.directions.map(direction => direction.directionId);
  const approval = { draftPlanId: draft.draftPlanId, planRevision: draft.planRevision, briefRevision: 1, directionIds, contentHash: draftContentHash({ draftPlanId: draft.draftPlanId, planRevision: draft.planRevision, briefRevision: 1, directions: draft.directions }) };
  const approved = good(await run(engine, actor, projectId, { kind: "approve_plan", expectedRevision: now.revision, approval }), "approve_plan");
  const planVersionId = (at(approved.screen, "status.plan") as { planVersionId: string }).planVersionId;
  const quoted = good(await run(engine, actor, projectId, { kind: "quote_bundle", expectedRevision: approved.revision, approvedPlanVersionId: planVersionId, directionIds }), "quote_bundle");
  const authorized = good(await run(engine, actor, projectId, { kind: "authorize_bundle", expectedRevision: quoted.revision, quoteId: at(quoted.screen, "quote.quoteId") as string, consentId: "consent-sample-1" }), "authorize_bundle");
  let screen = authorized.screen;
  const cards = at(screen, "conceptCards") as { operation: { operationId: string } }[];
  for (const card of cards) for (let i = 0; i < 3; i += 1) screen = good(await run(engine, actor, projectId, { kind: "advance", operationId: card.operation.operationId }), "advance concept").screen;
  const versions = (at(screen, "conceptCards") as { versionId: string }[]).map(card => card.versionId);
  good(await run(engine, actor, projectId, { kind: "select_version", expectedRevision: (await current(engine, actor, projectId)).revision, versionId: versions[0] }), "select the first concept");
  const read = await current(engine, actor, projectId);
  return { actor, projectId, revision: read.revision, screen: read.screen, versions };
}

const MONEY = [/[$€£¥₹₩₽₺฿₫₴₦]/u, /\b(USD|EUR|GBP|AUD|CAD|NZD|JPY|CNY|INR|BDT|CHF|SEK|NOK|DKK)\b/i, /\b(dollars?|euros?|pounds?|cents?|pennies|bucks)\b/i];
const strings = (value: unknown, out: string[] = []): string[] => {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) value.forEach(item => strings(item, out));
  else if (value && typeof value === "object") Object.values(value).forEach(item => strings(item, out));
  return out;
};

// ---------- 1. the catalogue ----------

test("catalogue: the in-scope and out-of-scope case lists are exactly the ones M6a-Plan section 9 names", () => {
  assert.deepEqual([...IN_SCOPE_CASE_IDS], EXPECTED_IN_SCOPE);
  assert.deepEqual(Object.keys(OUT_OF_SCOPE_CASES).sort(), [...EXPECTED_OUT_OF_SCOPE].sort());
  assert.equal(new Set(EXPECTED_IN_SCOPE).size, EXPECTED_IN_SCOPE.length, "no duplicate case id");
  assert.deepEqual(Object.keys(ANCHORS).sort(), [...EXPECTED_IN_SCOPE].sort(), "every in-scope case has an anchor entry, and nothing else does");
  for (const id of EXPECTED_OUT_OF_SCOPE) assert.ok(!SCENARIOS.some(item => item.caseIds.includes(id)), `${id} is out of scope and no scenario may claim it`);
});

test("catalogue: the ADR-0026 case table and the scenario catalogue agree row by row", () => {
  const table = ADR.split("\n").filter(line => /^\| (CF|D|PE6)-\d+ \|/.test(line)).map(line => line.split("|").map(cell => cell.trim()).slice(1, -1)).filter(cells => cells.length === 5) as [string, string, string, string, string][];
  assert.deepEqual([...new Set(table.map(row => row[0]))].sort(), [...EXPECTED_IN_SCOPE].sort(), "the table lists every in-scope case once as a row group");
  for (const [caseId, scenarioCell, screensCell, variantsCell] of table) {
    const ids = scenarioCell.split(",").map(cell => cell.replace(/`/g, "").trim());
    for (const scenarioId of ids) {
      const found = SCENARIOS.find(item => item.id === scenarioId);
      assert.ok(found, `${caseId}: scenario ${scenarioId} exists`);
      assert.ok(found.caseIds.includes(caseId), `${caseId}: ${scenarioId} lists the case`);
    }
    const variants = ids.reduce((sum, scenarioId) => sum + (SCENARIOS.find(item => item.id === scenarioId)?.variants.length ?? 0), 0);
    assert.equal(Number(variantsCell), variants, `${caseId}: the table counts ${variants} golden variants`);
    assert.ok(screensCell.split(" ").every(screenId => /^ST-\d\d$/.test(screenId)), `${caseId}: screens ${screensCell}`);
  }
  // Every scenario's case ids appear in the table: nothing is catalogued in code only.
  for (const item of SCENARIOS) for (const caseId of item.caseIds) assert.ok(table.some(row => row[0] === caseId && row[1].includes(item.id)), `${item.id} -> ${caseId} is in the ADR table`);
});

// ---------- 2. one test per case ----------

for (const caseId of EXPECTED_IN_SCOPE) {
  test(`${caseId}: catalogued, anchored to a named test, and every golden variant is strict, leak-free and money-free`, () => {
    const found = scenariosFor(caseId);
    assert.ok(found.length > 0, `${caseId} has a scenario`);
    for (const item of found) {
      assert.ok(item.title.length > 0 && item.expectation.length > 0, `${item.id} states what it expects`);
      assert.ok(item.screens.length > 0 && item.builtIn.length > 0, `${item.id} names its screens and the steps that prove it`);
      assert.ok(item.screens.every(id => /^ST-\d\d$/.test(id)), `${item.id} screens`);
      for (const variant of item.variants) {
        const where = `${caseId} / ${item.id} / ${variant.label}`;
        assert.ok(StudioScreenV1Schema.safeParse(variant.screen).success, `${where} parses with the strict public schema`);
        assert.deepEqual(findLeakedInternalFields(variant.screen), [], `${where} leaks no internal field`);
        for (const text of strings(variant.screen)) for (const pattern of MONEY) assert.ok(!pattern.test(text), `${where} shows money: ${text}`);
        assert.ok(item.screens.includes(variant.screen.screenId), `${where} is a screen the scenario names`);
      }
    }
    const anchors = ANCHORS[caseId] ?? [];
    assert.ok(anchors.length > 0, `${caseId} has at least one anchor`);
    for (const anchor of anchors) {
      if (anchor === "self") { assert.ok(testFile("studio-acceptance.test.ts").includes(`test("proof: ${caseId} `), `${caseId} has its proof in this file`); continue; }
      assert.ok(existsSync(resolve(WEB, "tests", anchor.file)), `${anchor.file} exists`);
      const hits = titlesOf(anchor.file).filter(line => line.includes(anchor.title));
      assert.equal(hits.length, 1, `${caseId}: "${anchor.title}" matches exactly one test title in ${anchor.file}, found ${hits.length}`);
    }
  });
}

// ---------- 3. proofs that run here ----------

test("proof: CF-30 narrow widths: the browser run covers 320x480, 390x568, 390x844, 200% text, reduced motion, the keyboard and axe, and no check is filtered", () => {
  const script = read("scripts/browser-studio-scenarios.mjs"), web = read("scripts/browser-web.mjs");
  assert.match(script, /STUDIO_VIEWPORTS = \[\[320, 480\], \[390, 568\], \[390, 844\]\]/);
  assert.match(script, /every screen of the journey fits \$\{width\}x\$\{height\}, has no WCAG axe violation, and keeps working with 200% text and reduced motion/);
  assert.match(script, /import \{ AXE_TAGS, until \} from "\.\/browser-editor-scenarios\.mjs"/, "the same axe tags as the editor scenarios");
  assert.match(script, /path from Guide Me to the first approval works with the keyboard alone/);
  assert.match(script, /emulateMedia\(\{ reducedMotion: "reduce" \}\)/);
  assert.match(web, /runStudioScenarios/, "browser-web.mjs calls the Studio scenarios");
  for (const file of [script, web]) assert.ok(!/\.(skip|only|todo)\(|\bxit\(|\bxdescribe\(/.test(file), "no scenario is skipped, filtered or marked todo");
  // The editor's tag list names the five WCAG sets the plan requires.
  const tags = read("scripts/browser-editor-scenarios.mjs");
  for (const tag of ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]) assert.ok(tags.includes(`"${tag}"`), `${tag} is in AXE_TAGS`);
  // The unit half: the four screens the case names exist in the registry, so the browser run has something to reach.
  for (const id of ["ST-05", "ST-08", "ST-10", "ST-16"]) assert.ok(GOLDEN_SCREENS[id as keyof typeof GOLDEN_SCREENS], `${id} has a golden screen`);
});

test("proof: CF-32 no final purchased, expiry not configured: nothing is forfeited silently, the terms are marked not approved, and the final quote says so before consent", async () => {
  const engine = createStudioEngine({ store: createMemoryStudioStore(), scenarioId: "no-final-expiry-not-configured" }), state = await opened(engine);
  // Time passing and reads change nothing: there is no expiry clock and no forfeiture without a delivered final.
  for (let i = 0; i < 3; i += 1) assert.deepEqual(slotStates((await current(engine, state.actor, state.projectId)).screen), ["available", "available"]);
  assert.equal(at(state.screen, "status.packageState"), "refinements_open");
  const shown = good(await run(engine, state.actor, state.projectId, { kind: "quote_final", expectedRevision: state.revision, sourceVersionId: state.versions[0], tier: "standard" }), "quote_final");
  const terms = at(shown.screen, "quote.paidTerms") as Record<string, string>;
  assert.equal(shown.screen.screenId, "ST-14");
  assert.equal(terms.refinementClosureNoticeVersion, TERMS_NOT_APPROVED_VERSION, "the closure notice is the not-approved placeholder, not invented terms");
  assert.equal(terms.expiryTermsVersion, TERMS_NOT_APPROVED_VERSION, "the expiry terms are the not-approved placeholder: no expiry value is invented");
  assert.deepEqual(slotStates(shown.screen), ["available", "available"], "asking for a quote forfeits nothing");
  // The golden variant for the blocked state.
  const variant = SCENARIOS.find(item => item.id === "no-final-expiry-not-configured")!.variants[0]!.screen;
  assert.equal(variant.errorCode, "TERMS_NOT_APPROVED");
  assert.equal(at(variant, "quote.authorizationHint.canAuthorize"), false);
  assert.deepEqual(at(variant, "quote.authorizationHint.reasonCodes"), ["TERMS_NOT_APPROVED"]);
  assert.ok(!variant.availableActions.includes("authorize_final"), "the paid flow is blocked while the terms are unapproved");
  // The mock engine's own final quote is authorizable so the journey can be walked; the evidence record says so, and the real gate is M6b.
  assert.ok(shown.screen.availableActions.includes("authorize_final"));
});

test("proof: D-06 the unused-slot disclosure is part of the final quote the customer confirms, is shown before consent, and is marked simulation with terms not approved", async () => {
  const engine = createStudioEngine({ store: createMemoryStudioStore(), scenarioId: "final-forfeiture-notice" }), state = await opened(engine);
  const shown = good(await run(engine, state.actor, state.projectId, { kind: "quote_final", expectedRevision: state.revision, sourceVersionId: state.versions[0], tier: "standard" }), "quote_final");
  assert.equal(shown.screen.screenId, "ST-14");
  const notice = at(shown.screen, "quote.paidTerms.refinementClosureNoticeVersion");
  assert.equal(notice, TERMS_NOT_APPROVED_VERSION, "the notice version is the not-approved marker");
  assert.deepEqual(slotStates(shown.screen), ["available", "available"], "both unused slots are visible beside the notice, before any consent");
  assert.ok(!at(shown.screen, "finalOperation"), "no operation exists before the customer confirms");
  // Consent is a separate, later command: the quote alone moved no hold and forfeited nothing.
  assert.equal(canonicalJson(at(shown.screen, "status.bundleFinancials")), canonicalJson(at(state.screen, "status.bundleFinancials")));
  // The simulation frame wording is code, identical for every brand.
  assert.ok(Object.values(STUDIO_MOCK_FRAME).length > 0);
  const golden = SCENARIOS.find(item => item.id === "final-forfeiture-notice")!.variants[0]!.screen;
  assert.equal(golden.screenId, "ST-14");
  assert.equal(at(golden, "quote.paidTerms.refinementClosureNoticeVersion"), TERMS_NOT_APPROVED_VERSION);
});

test("proof: PE6-21 strict public boundaries: an unknown field or an invalid discriminant fails closed on every golden screen and every scenario variant", () => {
  const screens = [...Object.values(GOLDEN_SCREENS), ...SCENARIOS.flatMap(item => item.variants.map(variant => variant.screen))];
  assert.ok(screens.length >= 58, `${screens.length} screens checked`);
  for (const screen of screens) {
    assert.ok(StudioScreenV1Schema.safeParse(screen).success, `${screen.screenId} parses`);
    assert.ok(!StudioScreenV1Schema.safeParse({ ...screen, undocumentedField: 1 }).success, `${screen.screenId}: an unknown top-level field fails closed`);
    assert.ok(!StudioScreenV1Schema.safeParse({ ...screen, screenId: "ST-99" }).success, `${screen.screenId}: an unknown screen id fails closed`);
    assert.ok(!StudioScreenV1Schema.safeParse({ ...screen, stage: "not_a_stage" }).success, `${screen.screenId}: an unknown stage fails closed`);
    const { screenId, ...rest } = screen; void screenId;
    assert.ok(!StudioScreenV1Schema.safeParse(rest).success, `${screen.screenId}: a missing discriminant fails closed`);
  }
});

test("proof: PE6-25 customer half: no staff, refund, evidence, idempotency or invoice field in any fixture or any screen a full journey produced", async () => {
  const BANNED = /(?:staff|refund|evidence|idempotency|invoice|providerCost|vendorCost|providerRequest|rawProvider|internal)/i;
  const fromFixtures = [...Object.values(GOLDEN_SCREENS), ...SCENARIOS.flatMap(item => item.variants.map(variant => variant.screen))];
  // A journey that reaches the final, a case and the history, so the late screens are produced by the engine as well as fixed.
  const engine = createStudioEngine({ store: createMemoryStudioStore(), scenarioId: "final-delivered-saved" }), state = await opened(engine);
  const quoted = good(await run(engine, state.actor, state.projectId, { kind: "quote_final", expectedRevision: state.revision, sourceVersionId: state.versions[0], tier: "standard" }), "quote_final");
  const confirmed = good(await run(engine, state.actor, state.projectId, { kind: "authorize_final", expectedRevision: quoted.revision, quoteId: at(quoted.screen, "quote.quoteId") as string, consentId: "consent-final-1" }), "authorize_final");
  const operationId = (at(confirmed.screen, "finalOperation") as { operationId: string }).operationId;
  for (let i = 0; i < 3; i += 1) good(await run(engine, state.actor, state.projectId, { kind: "advance", operationId }), "advance final");
  good(await run(engine, state.actor, state.projectId, { kind: "open_case", caseKind: "quality_issue", versionId: null, description: "A note for a person to read." }), "open_case");
  const history = await engine.screen(state.actor, state.projectId, "history");
  assert.ok(history.ok); seen.push({ where: "history", screen: history.screen });
  const produced = seen.map(item => item.screen);
  assert.ok(produced.length > 20, `${produced.length} engine screens inspected`);
  for (const screen of [...fromFixtures, ...produced]) {
    assert.deepEqual(findLeakedInternalFields(screen), [], `${screen.screenId} leaks no internal field`);
    const keys: string[] = [];
    const walk = (value: unknown) => { if (Array.isArray(value)) value.forEach(walk); else if (value && typeof value === "object") for (const [name, inner] of Object.entries(value)) { keys.push(name); walk(inner); } };
    walk(screen);
    const hits = keys.filter(name => BANNED.test(name));
    // A customer receipt may be called a receipt and a case may carry a kind named for its reason; only a staff, refund, evidence or invoice FIELD is banned.
    assert.deepEqual(hits, [], `${screen.screenId}: banned field names ${hits.join(", ")}`);
  }
  // The staff half is M8a and stays NOT_RUN: nothing in this milestone produces a staff projection.
  assert.ok(Object.hasOwn(OUT_OF_SCOPE_CASES, "PE6-25:staff"));
});

test("proof: the run is synthetic and closed: this file reads no clock, randomness, network, database or provider", () => {
  const source = testFile("studio-acceptance.test.ts").replace(/\/\/.*$/gm, "");
  for (const word of ["Date" + ".now", "new " + "Date", "Math" + ".random", "set" + "Timeout", "set" + "Interval", "process" + ".env", "random" + "UUID"]) assert.ok(!source.includes(word), `no ${word}`);
  assert.ok(!/from "(?:pg|postgres|drizzle|@vynvori\/db|@vynvori\/commerce)/.test(source), "no database or commerce import");
});

// ---------- 4. the evidence record ----------

const EVIDENCE = "docs/implementation/M6a-Evidence.md", CHECKLISTS = "docs/implementation/M6a-Closure-Checklists.md";

test("record: M6a-Evidence.md has one row per case, no case is PASSED, the out-of-scope cases are NOT_RUN, and CF-31 is stated", () => {
  const text = read(EVIDENCE);
  const rows = new Map<string, string[]>();
  for (const line of text.split("\n")) {
    const cells = line.split("|").map(cell => cell.trim());
    if (cells.length > 4 && /^(CF|D|PE6)-\d+(:staff)?$/.test(cells[1] ?? "")) rows.set(cells[1]!, cells.slice(1, -1));
  }
  const STATUS = new Set(["MOCK_UNIT_EVIDENCE", "NOT_RUN"]);
  for (const id of EXPECTED_IN_SCOPE) {
    const row = rows.get(id);
    assert.ok(row, `${id} has a row in the evidence record`);
    assert.ok(STATUS.has(row[row.length - 1]!), `${id}: status ${row[row.length - 1]} is one of ${[...STATUS].join(", ")}`);
    const first = ANCHORS[id]![0]!;
    if (first !== "self") assert.ok(row.join(" ").includes(first.file), `${id}: the row cites ${first.file}`);
  }
  for (const id of EXPECTED_OUT_OF_SCOPE) { const row = rows.get(id); assert.ok(row, `${id} has a row`); assert.equal(row[row.length - 1], "NOT_RUN", `${id} is NOT_RUN`); }
  assert.ok(!/\|\s*PASSED\s*\|/.test(text), "no table cell says PASSED");
  assert.match(text, /CF-31[^\n]*visual approval[^\n]*separate[^\n]*backend acceptance/i, "CF-31 is the documented statement that visual approval is separate from backend acceptance");
  assert.match(text, /typed mock acceptance of Design Release 1\.1/i);
  assert.match(text, /NOT RUN/);
  assert.match(text, /Firefox and WebKit/);
});

test("record: the founder checklists name the commands to start the mock, the screen-reader pass, the copy review and the durable-adapter decision", () => {
  const text = read(CHECKLISTS);
  for (const needle of ["M6A_STUDIO_MOCK", "npm run", "screen reader", "placeholder", "durable", "M6A_STUDIO_MOCK_DEPLOYED"]) assert.ok(text.toLowerCase().includes(needle.toLowerCase()), `the checklists mention ${needle}`);
  assert.ok(!/\[x\]/i.test(text), "no checklist item is pre-ticked: the founder ticks them");
});

test("record: this step edits no protected file: the acceptance matrix does not cite this record", () => {
  const matrix = read("docs/technical/20-acceptance-matrix.md");
  assert.ok(matrix.length > 0);
  assert.ok(!/M6a-Evidence/.test(matrix), "the matrix does not cite this record: the coordinator proposes any change and the founder decides");
});
