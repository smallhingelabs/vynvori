import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  canTransitionPlaneCBundle, findLeakedInternalFields, planHasValidConceptSlotMapping, StudioScreenV1Schema, toCustomerPackageState, type StudioScreenV1,
} from "@vynvori/contracts";
import { studioScope } from "../src/studio/scope";
import { createStudioEngine, type StudioActor, type StudioEngine } from "../src/studio/engine/commands";
import { createMemoryStudioStore } from "../src/studio/engine/memory-store";
import { canonicalJson } from "../src/studio/engine/idempotency";
import { draftContentHash } from "../src/studio/engine/plan";
import type { StudioResult } from "../src/studio/engine/store";
import type { BriefInput } from "../src/studio/types";

// M6a SM2a (ADR-0026 D5 items 7 and 8): authorize the bundle, allocate three slots, scripted outcomes, partial states, select.
// Pure, deterministic, in one process: no database, no network, no provider, no clock. Every outcome moves only on an explicit `advance`.
const POST_DIR = resolve(import.meta.dirname, "../src/studio/engine/post");
let counter = 0;
const key = () => `key-${String(++counter).padStart(8, "0")}`;
const actorFor = (owner = "owner-aaaaaaaa", storefrontId = "vynvori", signedIn = true): StudioActor => ({ scope: studioScope(storefrontId, owner), signedIn });
const at = (value: unknown, path: string): unknown => path.split(".").reduce<unknown>((acc, part) => (acc as Record<string, unknown> | undefined)?.[part], value);
const seen: { where: string; screen: StudioScreenV1 }[] = [];
const good = (result: StudioResult, where = "result") => {
  assert.ok(result.ok, `${where} should succeed: ${JSON.stringify(result.ok ? "" : [result.code, result.message])}`);
  seen.push({ where, screen: result.screen });
  return result;
};
const bad = (result: StudioResult, code: string, where = "result") => {
  assert.ok(!result.ok, `${where} should be rejected`);
  if (!result.ok) { assert.equal(result.code, code, where); if (result.screen) seen.push({ where, screen: result.screen }); }
  return result;
};

const brief = (): BriefInput => ({ entryMode: "guided", niche: "night markets", aesthetic: "quiet geometry", palette: ["ink", "bone"], motif: "a folded arch", exactText: ["SAMPLE"], referenceMood: null, restrictions: [], rightsAcknowledged: true });
const engineFor = (scenarioId: string | null = null) => createStudioEngine({ store: createMemoryStudioStore(), scenarioId });
const current = async (engine: StudioEngine, actor: StudioActor, projectId: string) => { const r = await engine.screen(actor, projectId); assert.ok(r.ok); return r; };

type Draft = { draftPlanId: string; planRevision: number; directions: { directionId: string; title: string; rationale: string; visualIntent: string; risks: string[] }[] };

/** Brief, Director, approval: the offer choice (ST-06) with an approved plan. */
async function approved(engine: StudioEngine, actor = actorFor()) {
  const made = good(await engine.execute(actor, { projectId: null }, { kind: "save_brief", idempotencyKey: key(), expectedRevision: 0, brief: brief() }), "create");
  const { projectId } = made;
  const started = good(await engine.execute(actor, { projectId }, { kind: "start_director", idempotencyKey: key(), expectedRevision: made.revision, briefRevision: 1 }), "start");
  good(await engine.execute(actor, { projectId }, { kind: "advance", idempotencyKey: key(), operationId: at(started.screen, "plannerJobId") as string }), "advance director");
  const now = await current(engine, actor, projectId), draft = at(now.screen, "plan") as Draft;
  const approval = {
    draftPlanId: draft.draftPlanId, planRevision: draft.planRevision, briefRevision: 1, directionIds: draft.directions.map(direction => direction.directionId),
    contentHash: draftContentHash({ draftPlanId: draft.draftPlanId, planRevision: draft.planRevision, briefRevision: 1, directions: draft.directions }),
  };
  const result = good(await engine.execute(actor, { projectId }, { kind: "approve_plan", idempotencyKey: key(), expectedRevision: now.revision, approval }), "approve_plan");
  const plan = at(result.screen, "status.plan") as { planVersionId: string };
  return { projectId, revision: result.revision, planVersionId: plan.planVersionId, directionIds: draft.directions.map(direction => direction.directionId) as [string, string, string] };
}
type Flow = Awaited<ReturnType<typeof approved>>;

const quote = async (engine: StudioEngine, actor: StudioActor, flow: Flow, revision = flow.revision) =>
  engine.execute(actor, { projectId: flow.projectId }, { kind: "quote_bundle", idempotencyKey: key(), expectedRevision: revision, approvedPlanVersionId: flow.planVersionId, directionIds: flow.directionIds });
const authorize = (engine: StudioEngine, actor: StudioActor, projectId: string, revision: number, quoteId: string, idempotencyKey = key(), consentId = "consent-sample-1") =>
  engine.execute(actor, { projectId }, { kind: "authorize_bundle", idempotencyKey, expectedRevision: revision, quoteId, consentId });

/** Reach the quote (ST-08) and read its id. */
async function quotedFlow(engine: StudioEngine, actor = actorFor()) {
  const flow = await approved(engine, actor), shown = good(await quote(engine, actor, flow), "quote_bundle");
  return { flow, shown, quoteId: (at(shown.screen, "quote.quoteId") as string | undefined) ?? "", revision: shown.revision };
}

/** Reach ST-09: the package is authorized and the three slots are queued. */
async function authorized(engine: StudioEngine, actor = actorFor()) {
  const base = await quotedFlow(engine, actor), result = good(await authorize(engine, actor, base.flow.projectId, base.revision, base.quoteId), "authorize_bundle");
  return { ...base, projectId: base.flow.projectId, result, revision: result.revision };
}
type Authorized = Awaited<ReturnType<typeof authorized>>;

type Card = { slotNumber: number; directionId: string; directionTitle: string; status: string; versionId: string | null; safePreviewUrl: string | null; operation: { state: string; operationId: string; persistedVersionId?: string; caseId?: string; receipt: Record<string, unknown> } | null; receiptId: string | null; isSelected: boolean };
const cardsOf = (screen: StudioScreenV1): Card[] => at(screen, "conceptCards") as Card[];
const opIdOf = (screen: StudioScreenV1, slot: number): string => (cardsOf(screen)[slot - 1] as Card).operation!.operationId;
const advance = async (engine: StudioEngine, actor: StudioActor, projectId: string, operationId: string) => engine.execute(actor, { projectId }, { kind: "advance", idempotencyKey: key(), operationId });
/** Advance one slot `times` steps and return the last screen. */
async function advanceSlot(engine: StudioEngine, actor: StudioActor, state: Authorized, slot: number, times: number) {
  let last = (await current(engine, actor, state.projectId)).screen;
  const operationId = opIdOf(last, slot);
  for (let i = 0; i < times; i += 1) last = good(await advance(engine, actor, state.projectId, operationId), `advance slot ${slot} #${i + 1}`).screen;
  return last;
}
const advanceAll = async (engine: StudioEngine, actor: StudioActor, state: Authorized, times: number) => { let last = (await current(engine, actor, state.projectId)).screen; for (const slot of [1, 2, 3]) last = await advanceSlot(engine, actor, state, slot, times); return last; };
const financials = (screen: StudioScreenV1) => at(screen, "bundleFinancials") as Record<string, number | string[]>;
const noWork = async (engine: StudioEngine, actor: StudioActor, projectId: string, revision: number) => {
  const read = await current(engine, actor, projectId);
  assert.equal(read.revision, revision, "a rejection changes no revision");
  assert.notEqual(at(read.screen, "screenId"), "ST-09", "no slot was started");
  assert.equal(at(read.screen, "status.bundleFinancials"), null, "nothing was held");
  assert.equal((at(read.screen, "status.plan.conceptSlots") as unknown[]).length, 0, "no slot was allocated");
};

// ---------- authorize: three slots, one per approved direction (item 7) ----------

test("authorize: allocates exactly three slots, one per approved direction, with the sample hold held and nothing settled (ST-08 -> ST-09)", async () => {
  const engine = engineFor(), actor = actorFor(), state = await authorized(engine, actor), { screen } = state.result;
  assert.equal(screen.screenId, "ST-09"); assert.equal(screen.stage, "concepts_running");
  const cards = cardsOf(screen);
  assert.equal(cards.length, 3);
  assert.deepEqual(cards.map(card => card.directionId), state.flow.directionIds, "one slot per approved direction, in order");
  assert.deepEqual(cards.map(card => card.slotNumber), [1, 2, 3]);
  assert.equal(new Set(cards.map(card => card.operation?.operationId)).size, 3, "three distinct operations");
  for (const card of cards) {
    assert.equal(card.status, "submitted"); assert.equal(card.versionId, null); assert.equal(card.safePreviewUrl, null);
    assert.equal(card.operation?.state, "queued"); assert.equal(card.operation?.receipt.kind, "reserved"); assert.equal(card.operation?.receipt.settledUnits, 0);
  }
  const status = screen.status!, plan = status.plan;
  assert.equal(plan.kind, "bundle_authorized");
  assert.ok(planHasValidConceptSlotMapping(plan), "slots map one to one onto the approved directions (invariant 1)");
  assert.equal(status.packageState, "authorized"); assert.equal(status.deliveredConceptCount, 0);
  const money = financials(screen);
  assert.equal(money.cumulativelySettledUnits, 0, "the hold is held, never settled before delivery");
  assert.ok((money.currentlyReservedUnits as number) > 0 && money.currentlyReservedUnits === money.maximumAuthorizedHoldUnits, "the whole sample hold is reserved");
  assert.equal(money.currentlyHeldForReviewUnits, 0); assert.equal(money.cumulativelyReleasedUnits, 0);
  assert.equal(money.quoteId, state.quoteId);
  assert.deepEqual(screen.availableActions, ["view_partial", "open_support"]);
});

test("authorize: a plan approval alone never allocates a slot; the slots appear only after the press (PE6-02)", async () => {
  const engine = engineFor(), actor = actorFor(), base = await quotedFlow(engine, actor);
  assert.equal((at(base.shown.screen, "status.plan.conceptSlots") as unknown[]).length, 0);
  const refreshed = await current(engine, actor, base.flow.projectId);
  assert.equal(at(refreshed.screen, "screenId"), "ST-08", "reading never authorizes");
});

test("authorize: replaying the same key returns the same screen and allocates nothing twice; a different body under the key conflicts", async () => {
  const engine = engineFor(), actor = actorFor(), base = await quotedFlow(engine, actor), idempotencyKey = key();
  const first = good(await authorize(engine, actor, base.flow.projectId, base.revision, base.quoteId, idempotencyKey), "first");
  const replay = await authorize(engine, actor, base.flow.projectId, base.revision, base.quoteId, idempotencyKey);
  assert.ok(replay.ok && replay.replayed && canonicalJson(replay.screen) === canonicalJson(first.screen) && replay.revision === first.revision);
  const conflict = bad(await authorize(engine, actor, base.flow.projectId, base.revision, base.quoteId, idempotencyKey, "another-consent"), "IDEMPOTENCY_CONFLICT");
  assert.equal(conflict.revision, first.revision);
  const ops = cardsOf((await current(engine, actor, base.flow.projectId)).screen).map(card => card.operation?.operationId);
  assert.deepEqual(ops, cardsOf(first.screen).map(card => card.operation?.operationId), "the same three operations");
});

test("authorize: a second press with a new key is refused; the package is never billed twice", async () => {
  const engine = engineFor(), actor = actorFor(), state = await authorized(engine, actor), before = cardsOf(state.result.screen).map(card => card.operation?.operationId);
  const second = bad(await authorize(engine, actor, state.projectId, state.revision, state.quoteId), "WRONG_STAGE", "second press");
  assert.equal(second.revision, state.revision);
  const now = await current(engine, actor, state.projectId);
  assert.deepEqual(cardsOf(now.screen).map(card => card.operation?.operationId), before);
  assert.equal(financials(now.screen).currentlyReservedUnits, financials(state.result.screen).currentlyReservedUnits, "one hold, not two");
});

test("authorize: twenty racing presses with the same revision give exactly one package", async () => {
  const engine = engineFor(), actor = actorFor(), base = await quotedFlow(engine, actor);
  const racers = await Promise.all(Array.from({ length: 20 }, () => authorize(engine, actor, base.flow.projectId, base.revision, base.quoteId)));
  assert.equal(racers.filter(result => result.ok).length, 1, "one winner");
  assert.equal(racers.filter(result => !result.ok && result.code === "STALE_REVISION").length, 19, "the rest are stale");
  assert.equal((await current(engine, actor, base.flow.projectId)).revision, base.revision + 1);
});

// ---------- authorize: refusals change nothing (CF-01 to CF-07, D-01, D-05) ----------

test("authorize refused: insufficient credits (CF-05) keeps the quote visible, holds nothing, and a top-up never authorizes by itself (CF-06)", async () => {
  const engine = engineFor("insufficient-credits"), actor = actorFor(), base = await quotedFlow(engine, actor);
  assert.equal(at(base.shown.screen, "quote.authorizationHint.canAuthorize"), false, "the quote shows");
  const idempotencyKey = key();
  const refused = bad(await authorize(engine, actor, base.flow.projectId, base.revision, base.quoteId, idempotencyKey), "INSUFFICIENT_CREDITS");
  assert.equal(refused.screen?.errorCode, "INSUFFICIENT_CREDITS");
  await noWork(engine, actor, base.flow.projectId, base.revision);
  // A top-up in the simulation: the wallet now covers the package, but the old press stays refused and nothing starts by itself.
  const topped = await engine.simulate(actor, base.flow.projectId, { wallet: "sufficient" });
  assert.ok(topped.ok);
  const replay = await authorize(engine, actor, base.flow.projectId, base.revision, base.quoteId, idempotencyKey);
  assert.ok(!replay.ok && replay.replayed && replay.code === "INSUFFICIENT_CREDITS", "the old press is a stored rejection");
  await noWork(engine, actor, base.flow.projectId, topped.revision!);
  // A new press, a new key, a current revision: now it authorizes.
  const fresh = good(await authorize(engine, actor, base.flow.projectId, topped.revision!, base.quoteId), "after the top-up, a new press");
  assert.equal(fresh.screen.screenId, "ST-09");
});

test("authorize refused: a changed price policy or capability snapshot makes the quote stale (CF-03, CF-06), and a new quote is needed", async () => {
  const engine = engineFor(), actor = actorFor(), base = await quotedFlow(engine, actor);
  const changed = await engine.simulate(actor, base.flow.projectId, { pricePolicyVersion: "mock-price-policy-1" });
  assert.ok(changed.ok);
  bad(await authorize(engine, actor, base.flow.projectId, changed.revision!, base.quoteId), "QUOTE_STALE", "changed price");
  await noWork(engine, actor, base.flow.projectId, changed.revision!);
  const requote = good(await quote(engine, actor, base.flow, changed.revision!), "ask for the quote again");
  const newId = at(requote.screen, "quote.quoteId") as string;
  assert.notEqual(newId, base.quoteId, "a changed price version changes the quote id");
  bad(await authorize(engine, actor, base.flow.projectId, requote.revision, base.quoteId), "QUOTE_STALE", "the old quote id");
  good(await authorize(engine, actor, base.flow.projectId, requote.revision, newId), "the new quote");
});

test("authorize refused: Standard final qualified at the offer and revoked before the press (CF-03)", async () => {
  const engine = engineFor("standard-revoked-before-authorize"), actor = actorFor(), base = await quotedFlow(engine, actor);
  assert.equal(at(base.shown.screen, "quote.authorizationHint.canAuthorize"), true, "offered while qualified");
  const revoked = await engine.simulate(actor, base.flow.projectId, { applyScenarioRevocation: true });
  assert.ok(revoked.ok);
  bad(await authorize(engine, actor, base.flow.projectId, revoked.revision!, base.quoteId), "QUOTE_STALE", "after revocation");
  await noWork(engine, actor, base.flow.projectId, revoked.revision!);
});

test("authorize refused: no qualified Standard final (CF-01), concept route unavailable (CF-04), no downstream use (D-01) and rights not eligible (D-05) are refused with their own reason", async () => {
  for (const [scenario, code] of [
    ["standard-final-unqualified", "STANDARD_FINAL_UNQUALIFIED"], ["director-ok-concept-unavailable", "CONCEPT_MODEL_UNQUALIFIED"],
    ["no-qualified-downstream-use", "DOWNSTREAM_USE_UNAVAILABLE"], ["rights-unavailable-planning-works", "RIGHTS_INELIGIBLE"],
  ] as const) {
    const engine = engineFor(scenario), actor = actorFor(), base = await quotedFlow(engine, actor);
    assert.equal(at(base.shown.screen, "quote"), null, `${scenario}: no quote exists`);
    const refused = bad(await authorize(engine, actor, base.flow.projectId, base.revision, "mq-vynvori-" + "0".repeat(32)), code, scenario);
    assert.equal(refused.screen?.errorCode, code);
    await noWork(engine, actor, base.flow.projectId, base.revision);
  }
});

test("authorize refused: not signed in (CF-07) holds nothing and the plan stays; a wrong or foreign quote id, a wrong stage and a bad request change nothing", async () => {
  const engine = engineFor(), guest = actorFor("owner-aaaaaaaa", "vynvori", false), base = await quotedFlow(engine, guest);
  bad(await authorize(engine, guest, base.flow.projectId, base.revision, base.quoteId), "AUTH_REQUIRED", "guest");
  await noWork(engine, guest, base.flow.projectId, base.revision);
  const actor = actorFor();
  bad(await authorize(engine, actor, base.flow.projectId, base.revision, "mq-memeskins-" + "a".repeat(32)), "QUOTE_STALE", "another brand's quote id");
  bad(await authorize(engine, actor, base.flow.projectId, base.revision, "not-a-quote-id"), "QUOTE_STALE", "a made-up quote id");
  await noWork(engine, actor, base.flow.projectId, base.revision);
  // Before any quote exists the press is at the wrong stage.
  const early = await approved(engine, actor);
  bad(await authorize(engine, actor, early.projectId, early.revision, base.quoteId), "WRONG_STAGE", "before the quote");
  // The request is parsed strictly: a client can send no price, eligibility, stage, owner or storefront.
  for (const extra of [{ price: 1 }, { canAuthorize: true }, { stage: "concepts_ready" }, { ownerKey: "owner-bbbbbbbb" }, { storefrontId: "memeskins" }, { quoteBody: {} }]) {
    bad(await engine.execute(actor, { projectId: base.flow.projectId }, { kind: "authorize_bundle", idempotencyKey: key(), expectedRevision: base.revision, quoteId: base.quoteId, consentId: "c-1", ...extra }), "INVALID_COMMAND", JSON.stringify(extra));
  }
  bad(await engine.execute(actor, { projectId: base.flow.projectId }, { kind: "authorize_bundle", idempotencyKey: key(), expectedRevision: base.revision, quoteId: base.quoteId }), "INVALID_COMMAND", "no consent");
  await noWork(engine, actor, base.flow.projectId, base.revision);
});

test("authorize: another owner and another brand cannot see or press the project (NOT_FOUND), and the quote id carries its brand", async () => {
  const engine = engineFor(), actor = actorFor(), base = await quotedFlow(engine, actor);
  assert.match(base.quoteId, /^mq-vynvori-[0-9a-f]{32}$/);
  bad(await authorize(engine, actorFor("owner-bbbbbbbb"), base.flow.projectId, base.revision, base.quoteId), "NOT_FOUND", "another owner");
  bad(await authorize(engine, actorFor("owner-aaaaaaaa", "memeskins"), base.flow.projectId, base.revision, base.quoteId), "NOT_FOUND", "another brand");
  const other = await engine.screen(actorFor("owner-aaaaaaaa", "memeskins"), base.flow.projectId);
  assert.ok(!other.ok && other.code === "NOT_FOUND");
  await noWork(engine, actor, base.flow.projectId, base.revision);
});

test("authorize after a promo: the paid package is separate; a paid concept for the promo's direction gets its own version and receipt, and nothing is offset (CF-09)", async () => {
  const engine = engineFor("promo-then-bundle"), actor = actorFor(), flow = await approved(engine, actor);
  const chosen = flow.directionIds[1];
  const promo = good(await engine.execute(actor, { projectId: flow.projectId }, { kind: "quote_promo", idempotencyKey: key(), expectedRevision: flow.revision, directionId: chosen }), "quote_promo");
  const promoQuote = await engine.promoQuote(actor, flow.projectId);
  assert.ok(promoQuote && promoQuote.offerKind === "promo_single_preview");
  let rev = promo.revision;
  const promoOp = at(good(await engine.execute(actor, { projectId: flow.projectId }, { kind: "authorize_promo", idempotencyKey: key(), expectedRevision: rev, quoteId: promoQuote.quoteId, consentId: "consent-promo-1" }), "authorize_promo").screen, "promoOperation.operationId") as string;
  let last: StudioResult = promo;
  for (let i = 0; i < 3; i += 1) last = good(await advance(engine, actor, flow.projectId, promoOp), "advance promo");
  assert.ok(last.ok); rev = last.revision;
  const promoVersion = at(last.screen, "promoOperation.persistedVersionId") as string;
  const shown = good(await quote(engine, actor, flow, rev), "bundle quote after promo");
  assert.equal(at(shown.screen, "quote.promoOffsetCredits"), 0, "the promo offsets nothing");
  const state = { ...await (async () => { const r = good(await authorize(engine, actor, flow.projectId, shown.revision, at(shown.screen, "quote.quoteId") as string), "authorize after promo"); return { projectId: flow.projectId, revision: r.revision, result: r, quoteId: "", flow, shown, }; })() } as Authorized;
  const done = await advanceAll(engine, actor, state, 3);
  const cards = cardsOf(done);
  assert.equal(cards[1]!.directionId, chosen);
  assert.ok(cards[1]!.versionId && cards[1]!.versionId !== promoVersion, "the paid concept has its own asset, never the promo's bytes");
  const ops = at(done, "status.customerOperations") as { operationId: string }[];
  assert.equal(ops.length, 4, "the promo operation and three concept operations");
  assert.equal(new Set(ops.map(operation => operation.operationId)).size, 4);
  assert.equal(at(done, "status.promoStatus"), "claimed");
});

// ---------- scripted outcomes: 0/3 to 3/3 (item 8; CF-12) ----------

test("batch: 0/3 to 3/3 are three independent cards, the count is accurate, and each step needs its own explicit advance (CF-12)", async () => {
  const engine = engineFor("batch-0-1-2-3"), actor = actorFor(), state = await authorized(engine, actor);
  // Reads never advance anything.
  for (let i = 0; i < 3; i += 1) assert.equal(at((await current(engine, actor, state.projectId)).screen, "screenId"), "ST-09");
  const first = opIdOf(state.result.screen, 1);
  // slot 1: queued -> running -> persisting -> delivered; the others do not move.
  let screen = await advanceSlot(engine, actor, state, 1, 1);
  assert.deepEqual(cardsOf(screen).map(card => card.operation?.state), ["running", "queued", "queued"]);
  assert.equal(screen.screenId, "ST-09", "nothing delivered yet");
  screen = await advanceSlot(engine, actor, state, 1, 2);
  assert.equal(cardsOf(screen)[0]!.status, "delivered");
  assert.equal(screen.screenId, "ST-10"); assert.equal(screen.stage, "concepts_partial");
  assert.equal(at(screen, "status.deliveredConceptCount"), 1); assert.equal(at(screen, "status.packageState"), "partial");
  const one = cardsOf(screen)[0]!;
  assert.ok(one.versionId && one.safePreviewUrl, "a delivered card shows its stored version and a house-art sample");
  assert.equal(one.operation?.receipt.kind, "settled"); assert.equal(one.operation?.persistedVersionId, one.versionId);
  assert.equal(financials(screen).cumulativelySettledUnits, (financials(screen).quotedTotalUnits as number) / 3, "only the delivered slot settles");
  assert.equal(opIdOf(screen, 1), first, "the same operation id throughout");
  // Slot 3 may finish before slot 2: cards are independent and carry no fake sequential labels.
  screen = await advanceSlot(engine, actor, state, 3, 3);
  assert.deepEqual(cardsOf(screen).map(card => card.status), ["delivered", "submitted", "delivered"]);
  assert.equal(at(screen, "status.deliveredConceptCount"), 2);
  assert.equal(screen.screenId, "ST-10");
  const blocked = bad(await engine.execute(actor, { projectId: state.projectId }, { kind: "select_version", idempotencyKey: key(), expectedRevision: (await current(engine, actor, state.projectId)).revision, versionId: cardsOf(screen)[0]!.versionId! }), "WRONG_STAGE", "select at 2/3");
  assert.ok(blocked.screen);
  screen = await advanceSlot(engine, actor, state, 2, 3);
  assert.equal(screen.screenId, "ST-11"); assert.equal(screen.stage, "concepts_review");
  assert.equal(at(screen, "status.deliveredConceptCount"), 3);
  assert.equal(at(screen, "status.packageState"), "refinements_open", "3/3 stored and settled opens the package (customer name of open_for_refinements)");
  assert.equal(toCustomerPackageState("open_for_refinements"), "refinements_open");
  assert.equal(financials(screen).currentlyReservedUnits, 0); assert.equal(financials(screen).cumulativelySettledUnits, financials(screen).quotedTotalUnits);
  assert.deepEqual((at(screen, "status.refinements") as { state: string; ordinal: number }[]).map(slot => [slot.ordinal, slot.state]), [[1, "available"], [2, "available"]]);
  assert.deepEqual(screen.availableActions, ["select_concept", "skip_refinement", "authorize_refinement", "open_support"]);
  // Past the end of every path an advance changes nothing.
  const revision = (await current(engine, actor, state.projectId)).revision;
  const extra = good(await advance(engine, actor, state.projectId, first), "advance past the end");
  assert.equal(extra.revision, revision, "no new revision for a no-op advance");
});

test("advance: an unknown operation, another owner's operation and another brand's operation are NOT_FOUND; the Director job still advances through the same command", async () => {
  const engine = engineFor("batch-0-1-2-3"), actor = actorFor(), state = await authorized(engine, actor), op = opIdOf(state.result.screen, 1);
  bad(await advance(engine, actor, state.projectId, "op-unknown"), "NOT_FOUND", "unknown operation");
  bad(await advance(engine, actorFor("owner-bbbbbbbb"), state.projectId, op), "NOT_FOUND", "another owner");
  bad(await advance(engine, actorFor("owner-aaaaaaaa", "memeskins"), state.projectId, op), "NOT_FOUND", "another brand");
  assert.equal(at((await current(engine, actor, state.projectId)).screen, "conceptCards.0.operation.state"), "queued", "nothing moved");
});

// ---------- partial states: unknown, zero-charge, storage failure, lost route ----------

test("one slot unknown among three (CF-14): the other two deliver, the unknown keeps its operation id and its hold, a case opens, and nothing is retried", async () => {
  const engine = engineFor("two-persisted-third-unknown"), actor = actorFor(), state = await authorized(engine, actor);
  const third = opIdOf(state.result.screen, 3);
  await advanceSlot(engine, actor, state, 1, 3); await advanceSlot(engine, actor, state, 2, 3);
  const screen = await advanceSlot(engine, actor, state, 3, 3);
  assert.equal(screen.screenId, "ST-10");
  const cards = cardsOf(screen);
  assert.deepEqual(cards.map(card => card.status), ["delivered", "delivered", "under_review"]);
  assert.equal(opIdOf(screen, 3), third, "the same operation id");
  assert.equal(cards[2]!.operation?.receipt.kind, "under_review"); assert.equal(cards[2]!.versionId, null, "never shown as delivered");
  assert.equal(screen.errorCode, "PROVIDER_OUTCOME_UNKNOWN");
  assert.equal(at(screen, "status.packageState"), "partial"); assert.equal(at(screen, "status.deliveredConceptCount"), 2);
  const money = financials(screen);
  assert.ok((money.currentlyHeldForReviewUnits as number) > 0, "the hold for the unknown slot is kept"); assert.equal(money.currentlyReservedUnits, 0);
  assert.equal(money.cumulativelySettledUnits, (money.quotedTotalUnits as number) * 2 / 3, "never settled from a vendor message alone (invariant 5)");
  assert.equal(money.cumulativelyReleasedUnits, 0, "never released while unknown");
  assert.equal(screen.supportCases.length, 1); assert.equal(screen.supportCases[0]!.kind, "partial_bundle"); assert.equal(screen.supportCases[0]!.state, "under_review");
  assert.equal(cards[2]!.operation?.caseId, screen.supportCases[0]!.caseId);
  // No second paid attempt: advancing again, or pressing authorize again, changes nothing.
  const revision = (await current(engine, actor, state.projectId)).revision;
  assert.equal(good(await advance(engine, actor, state.projectId, third), "advance the unknown").revision, revision);
  bad(await authorize(engine, actor, state.projectId, revision, state.quoteId), "WRONG_STAGE", "authorize again");
  assert.equal(Object.keys((await current(engine, actor, state.projectId)).screen.status!.customerOperations).length, 3, "still three operations");
  // Compare is open, choosing is not (D-04).
  bad(await engine.execute(actor, { projectId: state.projectId }, { kind: "select_version", idempotencyKey: key(), expectedRevision: revision, versionId: cards[0]!.versionId! }), "WRONG_STAGE", "select at 2/3");
  assert.ok(!screen.availableActions.includes("select_concept"));
});

test("one slot verified zero-charge (CF-13): its hold is released on the same operation, a case opens, the retry is never automatic, and the package is not billed twice", async () => {
  const engine = engineFor("two-persisted-third-zero-charge"), actor = actorFor(), state = await authorized(engine, actor);
  const third = opIdOf(state.result.screen, 3);
  await advanceSlot(engine, actor, state, 1, 3); await advanceSlot(engine, actor, state, 2, 3);
  const screen = await advanceSlot(engine, actor, state, 3, 2);
  const card = cardsOf(screen)[2]!;
  assert.equal(card.status, "verified_uncharged_failure"); assert.equal(card.operation?.receipt.kind, "released"); assert.equal(card.versionId, null);
  assert.equal(opIdOf(screen, 3), third);
  const money = financials(screen);
  assert.equal(money.cumulativelyReleasedUnits, (money.quotedTotalUnits as number) / 3, "the held share is released, not settled");
  assert.equal(money.cumulativelySettledUnits, (money.quotedTotalUnits as number) * 2 / 3);
  assert.equal(money.currentlyReservedUnits, 0); assert.equal(money.currentlyHeldForReviewUnits, 0);
  assert.equal(screen.supportCases[0]!.kind, "partial_bundle"); assert.match(screen.supportCases[0]!.publicMessage, /not charged/);
  assert.equal(at(screen, "status.packageState"), "partial", "no automatic completion for 2/3");
  // The terminal operation id is never reused and a repeat press bills nothing: a retry is a new authorization with fresh consent, not this one.
  const revision = (await current(engine, actor, state.projectId)).revision;
  assert.equal(good(await advance(engine, actor, state.projectId, third), "advance past uncharged").revision, revision);
  bad(await authorize(engine, actor, state.projectId, revision, state.quoteId), "WRONG_STAGE", "press again with a new key");
  assert.deepEqual(cardsOf((await current(engine, actor, state.projectId)).screen).map(item => item.operation?.operationId), cardsOf(screen).map(item => item.operation?.operationId));
});

test("a stored concept that cannot be saved (D-03, CF-11): not delivered, the hold is kept, a case opens, and the vendor never appears as a debit", async () => {
  const engine = engineFor("billed-but-storage-failed"), actor = actorFor(), state = await authorized(engine, actor);
  await advanceSlot(engine, actor, state, 1, 3); await advanceSlot(engine, actor, state, 2, 3);
  const screen = await advanceSlot(engine, actor, state, 3, 3);
  const card = cardsOf(screen)[2]!;
  assert.equal(card.status, "under_review"); assert.equal(card.versionId, null); assert.equal(card.safePreviewUrl, null);
  assert.equal(card.operation?.state, "under_review"); assert.equal(screen.errorCode, "ARTIFACT_PERSISTENCE_UNCONFIRMED");
  assert.equal(screen.supportCases[0]!.state, "open"); assert.match(screen.supportCases[0]!.publicMessage, /not saved safely/);
  const money = financials(screen);
  assert.ok((money.currentlyHeldForReviewUnits as number) > 0); assert.equal(money.cumulativelyReleasedUnits, 0);
  assert.equal(at(screen, "status.deliveredConceptCount"), 2);
});

test("the concept route fails after authorization (D-02, PE6-13): operations and holds are kept, one case opens, nothing is retried or forfeited", async () => {
  const engine = engineFor("route-revoked-after-bundle-paid"), actor = actorFor(), state = await authorized(engine, actor);
  const ids = [1, 2, 3].map(slot => opIdOf(state.result.screen, slot));
  const screen = await advanceAll(engine, actor, state, 2);
  assert.equal(screen.screenId, "ST-09"); assert.equal(at(screen, "status.deliveredConceptCount"), 0);
  assert.deepEqual(cardsOf(screen).map(card => card.status), ["remedy_required", "remedy_required", "remedy_required"]);
  assert.deepEqual([1, 2, 3].map(slot => opIdOf(screen, slot)), ids, "the operation ids are kept");
  assert.equal(screen.supportCases.length, 1, "one case for the package"); assert.equal(screen.supportCases[0]!.kind, "lost_capability");
  const recovery = screen.recovery as unknown as { kind: string; phase: string; mayStartPaidConcepts: boolean; packageId: string; supportCaseId: string };
  assert.equal(recovery.kind, "concept_route_unavailable"); assert.equal(recovery.phase, "after_authorization"); assert.equal(recovery.mayStartPaidConcepts, false);
  assert.equal(recovery.supportCaseId, screen.supportCases[0]!.caseId); assert.equal(recovery.packageId, financials(screen).packageId);
  assert.equal(screen.errorCode, "CONCEPT_MODEL_UNQUALIFIED");
  const money = financials(screen);
  assert.equal(money.currentlyHeldForReviewUnits, money.maximumAuthorizedHoldUnits, "every hold is kept"); assert.equal(money.cumulativelySettledUnits, 0); assert.equal(money.cumulativelyReleasedUnits, 0);
  assert.deepEqual(money.supportCaseIds, [screen.supportCases[0]!.caseId]);
  const revision = (await current(engine, actor, state.projectId)).revision;
  for (const id of ids) assert.equal(good(await advance(engine, actor, state.projectId, id), "advance past the lost route").revision, revision, "no blind retry");
});

test("3/3 stored with settlement pending (CF-15): the artwork shows with an accurate held receipt, the package waits, and one explicit advance per slot settles it", async () => {
  const engine = engineFor("three-stored-settlement-pending"), actor = actorFor(), state = await authorized(engine, actor);
  let screen = await advanceAll(engine, actor, state, 3);
  assert.equal(screen.screenId, "ST-11"); assert.equal(at(screen, "status.deliveredConceptCount"), 3);
  assert.equal(at(screen, "status.packageState"), "delivered_3_of_3", "stored, but not yet open: the receipts are still held");
  for (const card of cardsOf(screen)) { assert.ok(card.versionId); assert.equal(card.operation?.state, "delivered"); assert.equal(card.operation?.receipt.kind, "reserved"); assert.equal(card.operation?.receipt.settledUnits, 0); }
  let money = financials(screen);
  assert.equal(money.cumulativelySettledUnits, 0); assert.equal(money.currentlyReservedUnits, money.maximumAuthorizedHoldUnits);
  assert.deepEqual(at(screen, "status.refinements"), [], "no refinement is offered until the package is open");
  assert.deepEqual(screen.availableActions, ["select_concept", "open_support"]);
  // Choosing is allowed once the three are stored; it moves no money and does not open the package.
  const versionId = cardsOf(screen)[1]!.versionId!, before = await current(engine, actor, state.projectId);
  const chosen = good(await engine.execute(actor, { projectId: state.projectId }, { kind: "select_version", idempotencyKey: key(), expectedRevision: before.revision, versionId }), "select while settlement pending");
  assert.equal(at(chosen.screen, "status.packageState"), "delivered_3_of_3");
  assert.equal(canonicalJson(financials(chosen.screen)), canonicalJson(money), "choosing changes no receipt");
  for (const slot of [1, 2, 3]) screen = await advanceSlot(engine, actor, state, slot, 1);
  assert.equal(at(screen, "status.packageState"), "refinements_open");
  money = financials(screen);
  assert.equal(money.cumulativelySettledUnits, money.quotedTotalUnits); assert.equal(money.currentlyReservedUnits, 0);
  assert.equal(cardsOf(screen).find(card => card.isSelected)?.versionId, versionId, "the choice survives settlement");
  assert.deepEqual(screen.availableActions, ["select_concept", "skip_refinement", "authorize_refinement", "open_support"]);
  assert.equal((at(screen, "status.refinements") as { sourceVersionId: string }[])[0]!.sourceVersionId, versionId);
});

// ---------- select (item 8) ----------

test("select: opens at 3/3, is idempotent, changes no receipt, and only names a stored concept of this package", async () => {
  const engine = engineFor("batch-0-1-2-3"), actor = actorFor(), state = await authorized(engine, actor), screen = await advanceAll(engine, actor, state, 3);
  const versions = cardsOf(screen).map(card => card.versionId!), moneyBefore = canonicalJson(financials(screen));
  assert.equal(cardsOf(screen).filter(card => card.isSelected).length, 0);
  let revision = (await current(engine, actor, state.projectId)).revision;
  const selectKey = key();
  const chosen = good(await engine.execute(actor, { projectId: state.projectId }, { kind: "select_version", idempotencyKey: selectKey, expectedRevision: revision, versionId: versions[1]! }), "select");
  assert.equal(chosen.revision, revision + 1);
  assert.deepEqual(cardsOf(chosen.screen).map(card => card.isSelected), [false, true, false]);
  assert.equal(canonicalJson(financials(chosen.screen)), moneyBefore, "a selection moves no money");
  assert.equal(at(chosen.screen, "status.packageState"), "refinements_open"); assert.equal(chosen.screen.screenId, "ST-11");
  // The same key replays; the same version with a new key changes nothing; another version moves the choice and nothing else.
  const replay = await engine.execute(actor, { projectId: state.projectId }, { kind: "select_version", idempotencyKey: selectKey, expectedRevision: revision, versionId: versions[1]! });
  assert.ok(replay.ok && replay.replayed && canonicalJson(replay.screen) === canonicalJson(chosen.screen));
  revision = chosen.revision;
  assert.equal(good(await engine.execute(actor, { projectId: state.projectId }, { kind: "select_version", idempotencyKey: key(), expectedRevision: revision, versionId: versions[1]! }), "same version").revision, revision);
  const moved = good(await engine.execute(actor, { projectId: state.projectId }, { kind: "select_version", idempotencyKey: key(), expectedRevision: revision, versionId: versions[2]! }), "another version");
  assert.deepEqual(cardsOf(moved.screen).map(card => card.isSelected), [false, false, true]);
  assert.equal(canonicalJson(financials(moved.screen)), moneyBefore);
  // A stale revision returns the current screen; an unknown, foreign or promo version is not a concept of this package.
  const stale = bad(await engine.execute(actor, { projectId: state.projectId }, { kind: "select_version", idempotencyKey: key(), expectedRevision: revision, versionId: versions[0]! }), "STALE_REVISION", "stale");
  assert.equal(stale.screen?.screenId, "ST-11");
  bad(await engine.execute(actor, { projectId: state.projectId }, { kind: "select_version", idempotencyKey: key(), expectedRevision: moved.revision, versionId: "mock-version-concept-1" }), "NOT_FOUND", "a fixture version id");
  bad(await engine.execute(actorFor("owner-bbbbbbbb"), { projectId: state.projectId }, { kind: "select_version", idempotencyKey: key(), expectedRevision: moved.revision, versionId: versions[0]! }), "NOT_FOUND", "another owner");
  bad(await engine.execute(actor, { projectId: state.projectId }, { kind: "select_version", idempotencyKey: key(), expectedRevision: moved.revision, versionId: versions[0]!, price: 1 }), "INVALID_COMMAND", "extra field");
});

test("select: refused before a package exists and at every partial state; the delivered concepts stay viewable", async () => {
  const engine = engineFor("two-persisted-third-unknown"), actor = actorFor(), base = await quotedFlow(engine, actor);
  bad(await engine.execute(actor, { projectId: base.flow.projectId }, { kind: "select_version", idempotencyKey: key(), expectedRevision: base.revision, versionId: "anything-at-all" }), "WRONG_STAGE", "before authorization");
  const state = await authorized(engine, actor);
  for (const slot of [1, 2, 3]) await advanceSlot(engine, actor, state, slot, 3);
  const now = await current(engine, actor, state.projectId);
  assert.equal(at(now.screen, "screenId"), "ST-10");
  assert.equal(cardsOf(now.screen).filter(card => card.versionId && card.safePreviewUrl).length, 2, "two stored concepts can be looked at");
});

// ---------- brief edits and promo interplay after authorization (CF-20) ----------

test("a brief edit after the package is authorized is refused; the purchased slots stay on their original directions (CF-20)", async () => {
  const engine = engineFor("batch-0-1-2-3"), actor = actorFor(), state = await authorized(engine, actor), directions = cardsOf(state.result.screen).map(card => card.directionId);
  bad(await engine.execute(actor, { projectId: state.projectId }, { kind: "save_brief", idempotencyKey: key(), expectedRevision: state.revision, brief: { ...brief(), motif: "a different arch" } }), "WRONG_STAGE", "edit after authorization");
  assert.deepEqual(cardsOf((await current(engine, actor, state.projectId)).screen).map(card => card.directionId), directions);
  bad(await quote(engine, actor, state.flow, state.revision), "WRONG_STAGE", "a new quote after authorization");
});

// ---------- every screen the engine produced (last, so it sees them all) ----------

test("static: the post-authorization engine files exist, import no database, commerce, identity or provider code, and use no clock, randomness, timer or synthetic amount", () => {
  assert.ok(existsSync(POST_DIR));
  const files = readdirSync(POST_DIR).filter(name => name.endsWith(".ts"));
  for (const expected of ["authorize", "slots", "outcomes", "select"]) assert.ok(files.includes(`${expected}.ts`), `${expected}.ts`);
  const forbidden = /\bMath\.random\b|\bDate\.now\b|\bnew Date\s*\(|\bsetTimeout\b|\bsetInterval\b|\brandomUUID\b|\brandomBytes\b|@vynvori\/(db|commerce)|auth-runtime|medusa|\bfetch\s*\(|SYNTHETIC_|fixtures\/amounts/;
  for (const name of files) assert.ok(!forbidden.test(readFileSync(join(POST_DIR, name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")), `${name} is deterministic, isolated and reads no synthetic amount`);
  assert.ok(canTransitionPlaneCBundle("authorized", "partial") && !canTransitionPlaneCBundle("partial", "open_for_refinements"), "the graph the engine is held to");
});

test("projection: every screen the engine produced parses with the strict schema, leaks no internal field, shows no money, no provider wording and no progress percentage", () => {
  assert.ok(seen.length > 120, `${seen.length} screens checked`);
  const strings = (value: unknown, out: string[] = []): string[] => {
    if (typeof value === "string") out.push(value); else if (Array.isArray(value)) value.forEach(item => strings(item, out)); else if (value && typeof value === "object") Object.values(value).forEach(item => strings(item, out));
    return out;
  };
  const PROVIDER = /vendor|invoice|provider id|provider job|providerjob|\bcost\b/i, MONEY = /[$€£¥]|\b(USD|AUD|EUR|GBP|BDT|CAD)\b/;
  let concept = 0;
  for (const { where, screen } of seen) {
    assert.ok(StudioScreenV1Schema.safeParse(screen).success, `${where} parses`);
    assert.deepEqual(findLeakedInternalFields(screen), [], `${where} leaks nothing`);
    for (const text of strings(screen)) { assert.ok(!PROVIDER.test(text), `${where}: provider wording in "${text}"`); assert.ok(!MONEY.test(text), `${where}: money in "${text}"`); }
    assert.ok(!/"\w*(percent|progress)\w*"/i.test(JSON.stringify(screen)), `${where} has no progress percentage`);
    if (["ST-09", "ST-10", "ST-11"].includes(screen.screenId)) {
      concept += 1;
      assert.equal(cardsOf(screen).length, 3, `${where} shows exactly three cards`);
      for (const card of cardsOf(screen)) if (card.operation && card.operation.state !== "delivered") assert.equal(card.versionId, null, `${where}: only a delivered card shows a version`);
    }
  }
  assert.ok(concept > 40, `${concept} concept screens checked`);
});
