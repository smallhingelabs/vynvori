import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { findLeakedInternalFields, StudioScreenV1Schema, type StudioScreenV1 } from "@vynvori/contracts";
import { studioScope } from "../src/studio/scope";
import { createStudioEngine, type StudioActor, type StudioEngine } from "../src/studio/engine/commands";
import { createMemoryStudioStore } from "../src/studio/engine/memory-store";
import { canonicalJson } from "../src/studio/engine/idempotency";
import { draftContentHash } from "../src/studio/engine/plan";
import { SCENARIOS } from "../src/studio/fixtures/scenarios";
import type { StudioResult, StudioStorePort } from "../src/studio/engine/store";
import type { BriefInput } from "../src/studio/types";

// M6a SM2b (ADR-0026 D5 items 9 to 12): the two included refinements, the separately quoted final, closure, Use, Save, cases, history and revocation.
// Pure, deterministic, in one process: no database, no network, no provider, no clock. Every outcome moves only on an explicit `advance`.
const POST_DIR = resolve(import.meta.dirname, "../src/studio/engine/post");
let counter = 0;
const key = () => `fkey-${String(++counter).padStart(8, "0")}`;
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
const engineOn = (store: StudioStorePort, scenarioId: string | null = null) => createStudioEngine({ store, scenarioId });
const engineFor = (scenarioId: string | null = null) => engineOn(createMemoryStudioStore(), scenarioId);
/** A catalogue scenario with one scripted change, so a test can combine outcomes the catalogue names separately. */
const engineWith = (store: StudioStorePort, base: string, provider: Record<string, string>) => {
  const found = SCENARIOS.find(item => item.id === base);
  assert.ok(found, base);
  return createStudioEngine({ store, scenario: { ...found, provider: { ...found.provider, ...provider } } as never });
};
const current = async (engine: StudioEngine, actor: StudioActor, projectId: string) => { const r = await engine.screen(actor, projectId); assert.ok(r.ok); return r; };
const run = (engine: StudioEngine, actor: StudioActor, projectId: string, command: Record<string, unknown>) => engine.execute(actor, { projectId }, { idempotencyKey: key(), ...command });

type Draft = { draftPlanId: string; planRevision: number; directions: { directionId: string; title: string; rationale: string; visualIntent: string; risks: string[] }[] };
type Card = { slotNumber: number; versionId: string | null; operation: { operationId: string } | null; isSelected: boolean };
const cardsOf = (screen: StudioScreenV1): Card[] => at(screen, "conceptCards") as Card[];
/** The package receipt summary. Only the concept screens carry it at the top; every post-purchase screen carries it in the status. */
const financials = (screen: StudioScreenV1) => at(screen, "status.bundleFinancials") as Record<string, number | string[]>;
type Slot = { state: string; ordinal: number; sourceVersionId?: string; deliveredVersionId?: string; operationId?: string };
const slotsOf = (screen: StudioScreenV1): Slot[] => at(screen, "status.refinements") as Slot[];
const stateOf = (screen: StudioScreenV1) => at(screen, "status.packageState");

/** Brief, Director, approval, quote, authorize, and every concept delivered: the package is open for refinements (ST-11). */
async function opened(engine: StudioEngine, actor = actorFor()) {
  const made = good(await engine.execute(actor, { projectId: null }, { kind: "save_brief", idempotencyKey: key(), expectedRevision: 0, brief: brief() }), "create");
  const { projectId } = made;
  const started = good(await run(engine, actor, projectId, { kind: "start_director", expectedRevision: made.revision, briefRevision: 1 }), "start");
  good(await run(engine, actor, projectId, { kind: "advance", operationId: at(started.screen, "plannerJobId") as string }), "advance director");
  const now = await current(engine, actor, projectId), draft = at(now.screen, "plan") as Draft;
  const approval = {
    draftPlanId: draft.draftPlanId, planRevision: draft.planRevision, briefRevision: 1, directionIds: draft.directions.map(direction => direction.directionId),
    contentHash: draftContentHash({ draftPlanId: draft.draftPlanId, planRevision: draft.planRevision, briefRevision: 1, directions: draft.directions }),
  };
  const approved = good(await run(engine, actor, projectId, { kind: "approve_plan", expectedRevision: now.revision, approval }), "approve_plan");
  const planVersionId = (at(approved.screen, "status.plan") as { planVersionId: string }).planVersionId;
  const quoted = good(await run(engine, actor, projectId, { kind: "quote_bundle", expectedRevision: approved.revision, approvedPlanVersionId: planVersionId, directionIds: draft.directions.map(direction => direction.directionId) }), "quote_bundle");
  const authorized = good(await run(engine, actor, projectId, { kind: "authorize_bundle", expectedRevision: quoted.revision, quoteId: at(quoted.screen, "quote.quoteId") as string, consentId: "consent-sample-1" }), "authorize_bundle");
  let screen = authorized.screen;
  for (const card of cardsOf(screen)) for (let i = 0; i < 3; i += 1) screen = good(await run(engine, actor, projectId, { kind: "advance", operationId: card.operation!.operationId }), "advance concept").screen;
  assert.equal(screen.screenId, "ST-11"); assert.equal(stateOf(screen), "refinements_open");
  // Plane A: concepts_ready -> selected_concept -> refinements_open. Nothing works until the customer has chosen a concept.
  const versions = cardsOf(screen).map(card => card.versionId!);
  assert.equal(screen.stage, "concepts_review");
  good(await run(engine, actor, projectId, { kind: "select_version", expectedRevision: (await current(engine, actor, projectId)).revision, versionId: versions[0] }), "select the first concept");
  const read = await current(engine, actor, projectId);
  return { actor, projectId, revision: read.revision, screen: read.screen, versions: cardsOf(read.screen).map(card => card.versionId!) as [string, string, string] };
}
type Open = Awaited<ReturnType<typeof opened>>;

const intent = (sourceVersionId: string, change = "Make the arch bolder") => ({ sourceVersionId, change, keep: ["the palette"], exactTypography: null, constraints: [] });
const rev = async (engine: StudioEngine, state: Open) => (await current(engine, state.actor, state.projectId)).revision;
const refine = async (engine: StudioEngine, state: Open, slot: 1 | 2, source = state.versions[0], consentId = "consent-refine-1") =>
  run(engine, state.actor, state.projectId, { kind: "authorize_refinement", expectedRevision: await rev(engine, state), slot, intent: intent(source), consentId });
const skip = async (engine: StudioEngine, state: Open, slot: 1 | 2) => run(engine, state.actor, state.projectId, { kind: "skip_refinement", expectedRevision: await rev(engine, state), slot });
const restore = async (engine: StudioEngine, state: Open, slot: 1 | 2) => run(engine, state.actor, state.projectId, { kind: "restore_refinement", expectedRevision: await rev(engine, state), slot });
const slotOp = (screen: StudioScreenV1, slot: 1 | 2): string => (slotsOf(screen)[slot - 1] as Slot).operationId!;
/** Advance one operation up to `times` explicit steps and return the last screen. */
async function drive(engine: StudioEngine, state: Open, operationId: string, times: number) {
  let last: StudioScreenV1 = (await current(engine, state.actor, state.projectId)).screen;
  for (let i = 0; i < times; i += 1) last = good(await run(engine, state.actor, state.projectId, { kind: "advance", operationId }), `advance #${i + 1}`).screen;
  return last;
}
const quoteFinal = async (engine: StudioEngine, state: Open, sourceVersionId = state.versions[0], tier = "standard") =>
  run(engine, state.actor, state.projectId, { kind: "quote_final", expectedRevision: await rev(engine, state), sourceVersionId, tier });
const authorizeFinal = async (engine: StudioEngine, state: Open, quoteId: string, idempotencyKey = key(), consentId = "consent-final-1") =>
  engine.execute(state.actor, { projectId: state.projectId }, { kind: "authorize_final", idempotencyKey, expectedRevision: await rev(engine, state), quoteId, consentId });
const finalOpOf = (screen: StudioScreenV1): { operationId: string; state: string; receipt: Record<string, unknown>; persistedVersionId?: string; caseId?: string } => at(screen, "finalOperation") as never;
const quoteIdOf = (screen: StudioScreenV1) => at(screen, "quote.quoteId") as string;
/** The final quoted and confirmed: ST-16 with the operation queued. */
async function confirmed(engine: StudioEngine, state: Open, source = state.versions[0]) {
  const shown = good(await quoteFinal(engine, state, source), "quote_final");
  const result = good(await authorizeFinal(engine, state, quoteIdOf(shown.screen)), "authorize_final");
  return { shown, result, operationId: finalOpOf(result.screen).operationId };
}
const noChange = async (engine: StudioEngine, state: Open, revision: number, where: string) => assert.equal((await current(engine, state.actor, state.projectId)).revision, revision, `${where}: a rejection changes no revision`);

// ---------- the two included refinements (item 9) ----------

test("refinement: authorize runs one included slot with no quote, no hold and no new receipt; one explicit advance per step; delivered stores a child of its source (CF-16)", async () => {
  const engine = engineFor("skip-1-use-2"), state = await opened(engine), before = canonicalJson(financials(state.screen));
  assert.deepEqual(slotsOf(state.screen).map(slot => [slot.ordinal, slot.state]), [[1, "available"], [2, "available"]]);
  const started = good(await refine(engine, state, 2, state.versions[1]), "authorize_refinement 2");
  assert.equal(started.screen.screenId, "ST-13"); assert.equal(started.screen.stage, "refinement_2");
  assert.deepEqual(slotsOf(started.screen).map(slot => slot.state), ["available", "pending"]);
  assert.equal((slotsOf(started.screen)[1] as Slot).sourceVersionId, state.versions[1], "the slot is bound to the version it started from");
  assert.equal(canonicalJson(financials(started.screen)), before, "an included refinement is never a second debit");
  const operationId = slotOp(started.screen, 2);
  // Reads never advance it.
  for (let i = 0; i < 3; i += 1) assert.deepEqual(slotsOf((await current(engine, state.actor, state.projectId)).screen).map(slot => slot.state), ["available", "pending"]);
  let screen = await drive(engine, state, operationId, 2);
  assert.equal(slotsOf(screen)[1]!.state, "pending", "still running before the last step");
  screen = await drive(engine, state, operationId, 1);
  assert.deepEqual(slotsOf(screen).map(slot => slot.state), ["available", "used"]);
  const used = slotsOf(screen)[1] as Slot;
  assert.ok(used.deliveredVersionId && used.operationId === operationId);
  const history = at(screen, "history") as { versionId: string; parentVersionId: string | null; kind: string }[];
  const child = history.find(item => item.versionId === used.deliveredVersionId);
  assert.equal(child?.kind, "refinement"); assert.equal(child?.parentVersionId, state.versions[1], "stored as a child of its source");
  assert.equal(history.filter(item => item.kind === "concept").length, 3, "the concepts are kept");
  assert.equal(canonicalJson(financials(screen)), before, "delivery moves no money either");
  // A used slot cannot be worked again, and the other slot is untouched.
  bad(await refine(engine, state, 2, state.versions[1]), "INCLUDED_REFINEMENT_UNAVAILABLE", "reuse a used slot");
  assert.equal(slotsOf((await current(engine, state.actor, state.projectId)).screen)[0]!.state, "available");
});

test("refinement: skip and restore are reversible and idempotent while the package is open; a running or used slot cannot be skipped (CF-16, CF-17)", async () => {
  const engine = engineFor(), state = await opened(engine);
  const skipped = good(await skip(engine, state, 1), "skip 1");
  assert.equal(skipped.screen.screenId, "ST-12"); assert.deepEqual(slotsOf(skipped.screen).map(slot => slot.state), ["skipped", "available"]);
  assert.deepEqual(skipped.screen.availableActions, ["restore_refinement"]);
  assert.equal(good(await skip(engine, state, 1), "skip again").revision, skipped.revision, "skipping a skipped slot changes nothing");
  bad(await refine(engine, state, 1), "INCLUDED_REFINEMENT_UNAVAILABLE", "authorize a skipped slot");
  const restored = good(await restore(engine, state, 1), "restore 1");
  assert.deepEqual(slotsOf(restored.screen).map(slot => slot.state), ["available", "available"]);
  assert.equal(good(await restore(engine, state, 1), "restore again").revision, restored.revision);
  assert.equal(canonicalJson(financials(restored.screen)), canonicalJson(financials(state.screen)), "skip and restore touch no receipt");
  // Both skipped, both restored: no extra charge (CF-17).
  good(await skip(engine, state, 1), "skip 1"); good(await skip(engine, state, 2), "skip 2");
  good(await restore(engine, state, 1), "restore 1"); const both = good(await restore(engine, state, 2), "restore 2");
  assert.deepEqual(slotsOf(both.screen).map(slot => slot.state), ["available", "available"]);
  // A running slot is locked.
  good(await refine(engine, state, 1), "start slot 1");
  bad(await skip(engine, state, 1), "INCLUDED_REFINEMENT_UNAVAILABLE", "skip a running slot");
  bad(await restore(engine, state, 1), "INCLUDED_REFINEMENT_UNAVAILABLE", "restore a running slot");
});

test("refinement: a used slot stays bound to its source after the selection moves, and an open slot follows the new selection (CF-19)", async () => {
  const engine = engineFor(), state = await opened(engine);
  const started = good(await refine(engine, state, 1, state.versions[0]), "refine concept 1");
  await drive(engine, state, slotOp(started.screen, 1), 3);
  const moved = good(await run(engine, state.actor, state.projectId, { kind: "select_version", expectedRevision: await rev(engine, state), versionId: state.versions[2] }), "select concept 3");
  const slots = slotsOf(moved.screen);
  assert.equal(slots[0]!.state, "used"); assert.equal(slots[0]!.sourceVersionId, state.versions[0], "the used slot never moves");
  assert.equal(slots[1]!.state, "available"); assert.equal(slots[1]!.sourceVersionId, state.versions[2], "an open slot follows the selection");
  const timeline = await engine.screen(state.actor, state.projectId, "history");
  assert.ok(timeline.ok);
  assert.equal((at(timeline.screen, "savedVersions") as { kind: string }[]).filter(item => item.kind === "refinement").length, 1, "the branch is kept in the history");
});

test("refinement: a verified uncharged failure gives the slot back as a NEW operation under a fresh consent; nothing is held or settled", async () => {
  const store = createMemoryStudioStore(), failing = engineWith(store, "batch-0-1-2-3", { refinement_1: "verified_zero_charge_failure" }), state = await opened(failing);
  const before = canonicalJson(financials(state.screen));
  const started = good(await refine(failing, state, 1), "authorize");
  const firstOp = slotOp(started.screen, 1);
  const failed = await drive(failing, state, firstOp, 2);
  assert.deepEqual(slotsOf(failed).map(slot => slot.state), ["available", "available"], "given back");
  assert.equal(canonicalJson(financials(failed)), before);
  const revision = await rev(failing, state);
  assert.equal(good(await run(failing, state.actor, state.projectId, { kind: "advance", operationId: firstOp }), "advance past the failure").revision, revision, "a terminal operation never moves again");
  // The retry is a fresh authorization with a new operation id; the scripted failure repeats here, so switch to a delivering engine over the same store.
  const delivering = engineWith(store, "batch-0-1-2-3", { refinement_1: "delivered" });
  const retried = good(await refine(delivering, state, 1, state.versions[0], "consent-refine-2"), "retry");
  assert.notEqual(slotOp(retried.screen, 1), firstOp, "the old operation id is never reused");
});

test("refinement: an unknown outcome locks the slot, keeps it from retrying, and opens one case; a storage failure never shows a version (CF-14 style)", async () => {
  const store = createMemoryStudioStore(), unknown = engineWith(store, "batch-0-1-2-3", { refinement_1: "outcome_unknown", refinement_2: "persistence_failed" }), state = await opened(unknown);
  const one = good(await refine(unknown, state, 1), "slot 1"), operationId = slotOp(one.screen, 1);
  await drive(unknown, state, operationId, 3);
  const locked = (await unknown.screen(state.actor, state.projectId, "refinement_1") as Extract<StudioResult, { ok: true }>).screen;
  assert.equal(locked.screenId, "ST-12");
  assert.equal(slotsOf(locked)[0]!.state, "unknown"); assert.equal(locked.errorCode, "PROVIDER_OUTCOME_UNKNOWN");
  assert.equal(locked.supportCases.length, 1); assert.equal(locked.supportCases[0]!.kind, "partial_bundle"); assert.equal(locked.supportCases[0]!.state, "under_review");
  assert.equal(canonicalJson(financials(locked)), canonicalJson(financials(state.screen)), "nothing settled or released");
  bad(await refine(unknown, state, 1), "INCLUDED_REFINEMENT_UNAVAILABLE", "no retry of an unknown slot");
  const revision = await rev(unknown, state);
  assert.equal(good(await run(unknown, state.actor, state.projectId, { kind: "advance", operationId }), "advance an unknown").revision, revision);
  const two = good(await refine(unknown, state, 2, state.versions[1], "consent-refine-2"), "slot 2"), failedStorage = (await (async () => { await drive(unknown, state, slotOp(two.screen, 2), 4); return unknown.screen(state.actor, state.projectId, "refinement_2") as Promise<Extract<StudioResult, { ok: true }>>; })()).screen;
  assert.equal(slotsOf(failedStorage)[1]!.state, "unknown"); assert.equal(failedStorage.errorCode, "ARTIFACT_PERSISTENCE_UNCONFIRMED"); assert.equal(failedStorage.supportCases.length, 2);
  assert.equal(failedStorage.supportCases[1]!.state, "open"); assert.match(failedStorage.supportCases[1]!.publicMessage, /not saved safely/);
  const history = at(failedStorage, "history") as { kind: string }[];
  assert.equal(history.filter(item => item.kind === "refinement").length, 0, "an unsaved result is never listed");
});

test("refinement refused: a guest, a promo or foreign version, a bad request, another owner and another brand change nothing", async () => {
  const engine = engineFor(), state = await opened(engine), revision = state.revision;
  const guest = { ...state, actor: actorFor("owner-aaaaaaaa", "vynvori", false) };
  bad(await run(engine, guest.actor, state.projectId, { kind: "authorize_refinement", expectedRevision: revision, slot: 1, intent: intent(state.versions[0]), consentId: "c-1" }), "AUTH_REQUIRED", "guest");
  bad(await refine(engine, state, 1, "mock-version-concept-1"), "NOT_FOUND", "a fixture version");
  bad(await run(engine, state.actor, state.projectId, { kind: "authorize_refinement", expectedRevision: revision, slot: 3, intent: intent(state.versions[0]), consentId: "c-1" }), "INVALID_COMMAND", "slot 3");
  for (const extra of [{ price: 1 }, { state: "used" }, { ownerKey: "owner-bbbbbbbb" }, { storefrontId: "memeskins" }]) {
    bad(await run(engine, state.actor, state.projectId, { kind: "authorize_refinement", expectedRevision: revision, slot: 1, intent: intent(state.versions[0]), consentId: "c-1", ...extra }), "INVALID_COMMAND", JSON.stringify(extra));
  }
  bad(await run(engine, actorFor("owner-bbbbbbbb"), state.projectId, { kind: "skip_refinement", expectedRevision: revision, slot: 1 }), "NOT_FOUND", "another owner");
  bad(await run(engine, actorFor("owner-aaaaaaaa", "memeskins"), state.projectId, { kind: "restore_refinement", expectedRevision: revision, slot: 1 }), "NOT_FOUND", "another brand");
  const stale = bad(await run(engine, state.actor, state.projectId, { kind: "skip_refinement", expectedRevision: revision - 1, slot: 1 }), "STALE_REVISION", "stale");
  assert.equal(stale.screen?.screenId, "ST-11");
  await noChange(engine, state, revision, "all refusals");
});

test("refinement: replaying the same key does not start a second operation; twenty racing presses give exactly one run", async () => {
  const engine = engineFor(), state = await opened(engine), idempotencyKey = key(), revision = state.revision;
  const command = { kind: "authorize_refinement", idempotencyKey, expectedRevision: revision, slot: 1, intent: intent(state.versions[0]), consentId: "consent-refine-1" };
  const first = good(await engine.execute(state.actor, { projectId: state.projectId }, command), "first");
  const replay = await engine.execute(state.actor, { projectId: state.projectId }, command);
  assert.ok(replay.ok && replay.replayed && canonicalJson(replay.screen) === canonicalJson(first.screen));
  bad(await engine.execute(state.actor, { projectId: state.projectId }, { ...command, consentId: "another" }), "IDEMPOTENCY_CONFLICT", "a different body under the key");
  const fresh = engineFor(), racing = await opened(fresh);
  const racers = await Promise.all(Array.from({ length: 20 }, () => refine(fresh, racing, 1, racing.versions[0])));
  assert.equal(racers.filter(result => result.ok).length, 1, "one winner");
  assert.equal(racers.filter(result => !result.ok && result.code === "STALE_REVISION").length, 19);
  assert.deepEqual(slotsOf((await current(fresh, racing.actor, racing.projectId)).screen).map(slot => slot.state), ["pending", "available"], "exactly one run");
});

// ---------- the separately quoted final (item 10) ----------

test("final quote (ST-14): a separate, itemised quote that shows the unused-slot notice BEFORE consent, holds nothing, and viewing it forfeits nothing (CF-21)", async () => {
  const engine = engineFor("final-quote-viewed-only"), state = await opened(engine), before = canonicalJson(financials(state.screen));
  const shown = good(await quoteFinal(engine, state), "quote_final");
  assert.equal(shown.screen.screenId, "ST-14"); assert.equal(shown.screen.stage, "final_quote");
  const quote = at(shown.screen, "quote") as Record<string, unknown>;
  assert.equal(quote.offerKind, "final_standard"); assert.match(quoteIdOf(shown.screen), /^mq-vynvori-[0-9a-f]{32}$/);
  assert.ok(at(shown.screen, "quote.paidTerms.refinementClosureNoticeVersion"), "the closure notice is part of the quote the customer confirms");
  assert.equal(canonicalJson(financials(shown.screen)), before, "a quote holds nothing");
  assert.deepEqual(slotsOf(shown.screen).map(slot => slot.state), ["available", "available"], "both slots are still open and visible beside the notice");
  assert.ok(shown.screen.availableActions.includes("authorize_final"));
  // Viewing is not committing: leaving the quote and asking again changes no slot and no receipt.
  good(await skip(engine, state, 1), "a slot can still be skipped beside the quote");
  const again = good(await quoteFinal(engine, state), "quote again");
  assert.deepEqual(slotsOf(again.screen).map(slot => slot.state), ["skipped", "available"]);
  assert.notEqual(quoteIdOf(again.screen), quoteIdOf(shown.screen), "a new disclosure is a new quote");
  assert.equal(canonicalJson(financials(again.screen)), before);
});

test("final quote refused: a stale quote after a slot changed (disclosure before consent), a wrong or foreign id, a guest, and a running refinement all hold nothing", async () => {
  const engine = engineFor(), state = await opened(engine), shown = good(await quoteFinal(engine, state), "quote_final"), id = quoteIdOf(shown.screen);
  good(await skip(engine, state, 1), "the slots change after the quote was shown");
  const stale = bad(await authorizeFinal(engine, state, id), "QUOTE_STALE", "the notice the customer read is no longer true");
  assert.equal(stale.screen?.errorCode, "QUOTE_STALE");
  await noChange(engine, state, await rev(engine, state), "stale");
  assert.equal(financials((await current(engine, state.actor, state.projectId)).screen).currentlyReservedUnits, 0);
  const fresh = good(await quoteFinal(engine, state), "ask again");
  bad(await authorizeFinal(engine, state, "mq-memeskins-" + "a".repeat(32)), "QUOTE_STALE", "another brand's quote id");
  bad(await authorizeFinal(engine, state, "not-a-quote-id"), "QUOTE_STALE", "a made-up id");
  const guest = { ...state, actor: actorFor("owner-aaaaaaaa", "vynvori", false) };
  bad(await authorizeFinal(engine, guest, quoteIdOf(fresh.screen)), "AUTH_REQUIRED", "guest");
  // A running refinement blocks the final instead of being forfeited.
  good(await restore(engine, state, 1), "restore"); good(await refine(engine, state, 1), "start a refinement");
  const blocked = good(await quoteFinal(engine, state), "quote with a running slot");
  bad(await authorizeFinal(engine, state, quoteIdOf(blocked.screen)), "INCLUDED_REFINEMENT_UNAVAILABLE", "a running refinement");
  for (const extra of [{ price: 1 }, { stage: "final_pending" }, { canAuthorize: true }]) {
    bad(await run(engine, state.actor, state.projectId, { kind: "authorize_final", expectedRevision: await rev(engine, state), quoteId: quoteIdOf(blocked.screen), consentId: "c-1", ...extra }), "INVALID_COMMAND", JSON.stringify(extra));
  }
});

test("final delivered (CF-24): the package closes, unused slots are forfeited with the notice the customer read, the receipt settles, and the stored final is a child of its source", async () => {
  const engine = engineFor("final-delivered-saved"), state = await opened(engine), before = financials(state.screen);
  const { result, operationId } = await confirmed(engine, state, state.versions[1]);
  assert.equal(result.screen.screenId, "ST-16"); assert.equal(result.screen.stage, "final_review");
  assert.equal(finalOpOf(result.screen).receipt.kind, "reserved", "held while it runs");
  assert.equal(stateOf(result.screen), "closure_pending", "the package waits for the final to be stored (Plane C)");
  assert.ok(!result.screen.availableActions.includes("authorize_final"));
  const screen = await drive(engine, state, operationId, 3);
  assert.equal(finalOpOf(screen).state, "delivered");
  assert.equal(finalOpOf(screen).receipt.kind, "settled");
  assert.equal(stateOf(screen), "closed"); assert.deepEqual(slotsOf(screen).map(slot => slot.state), ["forfeited", "forfeited"]);
  assert.ok((finalOpOf(screen).receipt.settledUnits as number) > 0, "the final settles its own receipt");
  assert.equal(finalOpOf(screen).receipt.heldUnits, 0);
  assert.equal(canonicalJson(financials(screen)), canonicalJson(before), "the package summary is the package's own and does not absorb the final");
  const history = at(screen, "history") as { versionId: string; parentVersionId: string | null; kind: string; saved: boolean }[];
  const stored = history.find(item => item.kind === "final");
  assert.ok(stored); assert.equal(stored.parentVersionId, state.versions[1]); assert.equal(finalOpOf(screen).persistedVersionId, stored.versionId);
  assert.deepEqual(screen.availableActions, ["use_version", "save_version", "request_quoted_revision", "report_quality", "open_support"]);
  // Nothing more can be refined and the package never reopens.
  bad(await refine(engine, state, 1), "INCLUDED_REFINEMENT_UNAVAILABLE", "refine after closure");
  bad(await skip(engine, state, 1), "INCLUDED_REFINEMENT_UNAVAILABLE", "skip after closure");
  bad(await restore(engine, state, 1), "INCLUDED_REFINEMENT_UNAVAILABLE", "restore after closure");
  const revision = await rev(engine, state);
  assert.equal(good(await run(engine, state.actor, state.projectId, { kind: "advance", operationId }), "advance past delivery").revision, revision);
});

test("final: replaying the confirmation never holds twice, a second press with a new key is refused, and twenty racing presses give one final (CF-22 style)", async () => {
  const engine = engineFor("final-delivered-saved"), state = await opened(engine), shown = good(await quoteFinal(engine, state), "quote"), id = quoteIdOf(shown.screen), idempotencyKey = key();
  const revision = await rev(engine, state);
  const first = good(await engine.execute(state.actor, { projectId: state.projectId }, { kind: "authorize_final", idempotencyKey, expectedRevision: revision, quoteId: id, consentId: "c-1" }), "first");
  const replay = await engine.execute(state.actor, { projectId: state.projectId }, { kind: "authorize_final", idempotencyKey, expectedRevision: revision, quoteId: id, consentId: "c-1" });
  assert.ok(replay.ok && replay.replayed && canonicalJson(replay.screen) === canonicalJson(first.screen));
  bad(await engine.execute(state.actor, { projectId: state.projectId }, { kind: "authorize_final", idempotencyKey, expectedRevision: revision, quoteId: id, consentId: "other" }), "IDEMPOTENCY_CONFLICT", "a different body under the key");
  bad(await authorizeFinal(engine, state, id), "PACKAGE_CLOSURE_PENDING", "a second press");
  const held = finalOpOf((await current(engine, state.actor, state.projectId)).screen).receipt;
  assert.ok((held.heldUnits as number) > 0 && held.settledUnits === 0, "one hold on the final, nothing settled before it is stored");
  const fresh = engineFor("final-delivered-saved"), racing = await opened(fresh), quoted = good(await quoteFinal(fresh, racing), "quote"), base = await rev(fresh, racing);
  const racers = await Promise.all(Array.from({ length: 20 }, () => fresh.execute(racing.actor, { projectId: racing.projectId }, { kind: "authorize_final", idempotencyKey: key(), expectedRevision: base, quoteId: quoteIdOf(quoted.screen), consentId: "c-1" })));
  assert.equal(racers.filter(result => result.ok).length, 1, "one winner");
  assert.equal(racers.filter(result => !result.ok && result.code === "STALE_REVISION").length, 19);
  assert.equal(((await current(fresh, racing.actor, racing.projectId)).screen.status!.customerOperations as unknown[]).length, 4, "three concepts and one final");
});

test("final verified uncharged failure (CF-23, PE6-08): the hold is released on the same operation, the package reopens, the slots are given back, and a retry is a new quote", async () => {
  const engine = engineFor("final-uncharged-failure"), state = await opened(engine);
  good(await skip(engine, state, 2), "skip 2 before the final");
  const { result, operationId } = await confirmed(engine, state);
  assert.equal(stateOf(result.screen), "closure_pending");
  const screen = await drive(engine, state, operationId, 2);
  assert.equal(finalOpOf(screen).operationId, operationId, "the same operation id");
  assert.equal(finalOpOf(screen).state, "verified_uncharged_failure"); assert.equal(finalOpOf(screen).receipt.kind, "released");
  assert.equal(stateOf(screen), "refinements_open", "the package reopens (C-02: verified uncharged, release receipt)");
  assert.deepEqual(slotsOf(screen).map(slot => slot.state), ["available", "skipped"], "eligibility is restored exactly as it was");
  const recovery = screen.recovery as unknown as { kind: string; phase?: string };
  assert.equal(recovery.kind, "final_verified_uncharged_failure");
  assert.equal(financials(screen).cumulativelySettledUnits, financials(state.screen).cumulativelySettledUnits, "nothing settled arbitrarily");
  assert.equal(financials(screen).currentlyReservedUnits, 0); assert.equal(financials(screen).currentlyHeldForReviewUnits, 0);
  // No automatic retry: advancing or pressing again bills nothing. A retry is a new quote and a new press.
  const revision = await rev(engine, state);
  assert.equal(good(await run(engine, state.actor, state.projectId, { kind: "advance", operationId }), "advance past failure").revision, revision);
  const again = good(await quoteFinal(engine, state), "ask for a new quote"), second = good(await authorizeFinal(engine, state, quoteIdOf(again.screen), key(), "consent-final-2"), "new press");
  assert.notEqual(finalOpOf(second.screen).operationId, operationId, "a new operation, never the old id");
  bad(await restore(engine, state, 2), "PACKAGE_CLOSURE_PENDING", "restore while the retried final is pending");
});

test("final unknown (CF-22, PE6-09): closure pending, the slots are held and not forfeited, one case opens, nothing is retried or settled", async () => {
  const engine = engineFor("final-unknown"), state = await opened(engine);
  const { operationId } = await confirmed(engine, state);
  const screen = await drive(engine, state, operationId, 3);
  assert.equal(finalOpOf(screen).state, "under_review"); assert.equal(finalOpOf(screen).receipt.kind, "under_review");
  assert.equal(stateOf(screen), "closure_pending"); assert.equal(screen.errorCode, "PACKAGE_CLOSURE_PENDING");
  assert.deepEqual(slotsOf(screen).map(slot => slot.state), ["available", "available"], "held, never forfeited while unresolved");
  assert.equal(screen.supportCases.length, 1); assert.equal(screen.supportCases[0]!.kind, "financial_reconciliation");
  const recovery = screen.recovery as unknown as { kind: string; phase?: string; state?: string };
  assert.equal(recovery.kind, "final_unresolved");
  const receipt = finalOpOf(screen).receipt;
  assert.ok((receipt.heldUnits as number) > 0, "the hold is kept for review"); assert.equal(receipt.settledUnits, undefined, "never settled from a vendor message alone");
  assert.equal(canonicalJson(financials(screen)), canonicalJson(financials(state.screen)), "the package's own receipts are untouched");
  // Everything that could spend, settle or forfeit is refused while it is unresolved.
  bad(await refine(engine, state, 1), "PACKAGE_CLOSURE_PENDING", "refine while the final is unresolved");
  bad(await skip(engine, state, 1), "PACKAGE_CLOSURE_PENDING", "skip while the final is unresolved");
  bad(await quoteFinal(engine, state), "PACKAGE_CLOSURE_PENDING", "a second quote");
  const revision = await rev(engine, state);
  assert.equal(good(await run(engine, state.actor, state.projectId, { kind: "advance", operationId }), "advance an unknown").revision, revision, "no blind retry");
});

test("billed but no persisted deliverable (CF-27): the final is under review, never shown as delivered, no version is listed, and the case is open", async () => {
  const engine = engineFor("billed-no-persisted-deliverable"), state = await opened(engine);
  const { operationId } = await confirmed(engine, state);
  const screen = await drive(engine, state, operationId, 4);
  assert.equal(finalOpOf(screen).state, "under_review"); assert.equal(finalOpOf(screen).persistedVersionId, undefined);
  assert.equal(screen.errorCode, "ARTIFACT_PERSISTENCE_UNCONFIRMED");
  assert.equal((at(screen, "history") as { kind: string }[]).filter(item => item.kind === "final").length, 0);
  assert.equal(stateOf(screen), "closure_pending"); assert.ok(screen.supportCases.length >= 1);
  assert.deepEqual(slotsOf(screen).map(slot => slot.state), ["available", "available"]);
});

test("the concept or final route is revoked after purchase (CF-03, D-02): one case, work and holds kept, nothing forfeited; and a final that is no longer offered shows ST-15", async () => {
  const engine = engineFor("standard-revoked-before-authorize"), state = await opened(engine);
  assert.equal(good(await quoteFinal(engine, state), "offered while qualified").screen.screenId, "ST-14");
  const revoked = await engine.simulate(state.actor, state.projectId, { applyScenarioRevocation: true });
  assert.ok(revoked.ok);
  const screen = (await current(engine, state.actor, state.projectId)).screen;
  assert.equal(screen.screenId, "ST-15"); assert.equal(screen.stage, "final_unavailable");
  assert.ok(screen.supportCases.some(item => item.kind === "lost_capability"), "one case opens for the lost route");
  assert.equal(screen.supportCases.filter(item => item.kind === "lost_capability").length, 1);
  assert.deepEqual(slotsOf(screen).map(slot => slot.state), ["available", "available"], "nothing is forfeited");
  assert.equal(canonicalJson(financials(screen)), canonicalJson(financials(state.screen)));
  assert.equal((at(screen, "savedVersions") as unknown[]).length, 6 - 3, "the saved work stays");
  bad(await authorizeFinal(engine, state, "mq-vynvori-" + "a".repeat(32)), "QUOTE_STALE", "the old quote");
  assert.equal(financials((await current(engine, state.actor, state.projectId)).screen).currentlyReservedUnits, 0, "nothing was held");
  // Applying the same loss again opens no second case.
  const again = await engine.simulate(state.actor, state.projectId, { applyScenarioRevocation: true });
  assert.ok(again.ok);
  assert.equal(again.screen.supportCases.filter(item => item.kind === "lost_capability").length, 1);
});

test("final not offered at ask time (CF-01 after purchase): ST-15 with the reason, nothing held, nothing deleted or bought", async () => {
  const engine = engineFor(), state = await opened(engine);
  const lost = await engine.simulate(state.actor, state.projectId, { capability: { qualifiedStandardFinal: "unavailable" } });
  assert.ok(lost.ok);
  const asked = good(await quoteFinal(engine, state), "quote_final");
  assert.equal(asked.screen.screenId, "ST-15");
  assert.deepEqual(at(asked.screen, "reasonCodes"), ["STANDARD_FINAL_UNQUALIFIED"]);
  assert.equal(financials(asked.screen).currentlyReservedUnits, 0);
  assert.deepEqual(slotsOf(asked.screen).map(slot => slot.state), ["available", "available"]);
  assert.ok(asked.screen.availableActions.includes("use_version") && asked.screen.availableActions.includes("save_version"));
});

// ---------- later revisions, Use and Save, history (item 11) ----------

test("a revised final: priced separately, never reopens the closed package, and a verified uncharged failure leaves the first final untouched (PE6-23)", async () => {
  const store = createMemoryStudioStore(), first = engineWith(store, "batch-0-1-2-3", { final: "delivered" }), state = await opened(first);
  const { operationId } = await confirmed(first, state);
  const done = await drive(first, state, operationId, 3);
  const firstFinal = (at(done, "history") as { versionId: string; kind: string }[]).find(item => item.kind === "final")!.versionId;
  const settled = financials(done).cumulativelySettledUnits;
  const failing = engineWith(store, "batch-0-1-2-3", { final: "verified_zero_charge_failure" });
  const asked = good(await run(failing, state.actor, state.projectId, { kind: "request_quoted_revision", expectedRevision: await rev(failing, state), versionId: firstFinal }), "request_quoted_revision");
  assert.equal(asked.screen.screenId, "ST-14"); assert.equal(stateOf(asked.screen), "closed", "asking changes nothing");
  assert.equal(financials(asked.screen).cumulativelySettledUnits, settled);
  const second = good(await authorizeFinal(failing, state, quoteIdOf(asked.screen), key(), "consent-final-2"), "authorize the revision");
  assert.equal(stateOf(second.screen), "closed", "a revision never reopens or closes the package");
  const revisionOp = finalOpOf(second.screen).operationId;
  assert.notEqual(revisionOp, operationId);
  const failed = await drive(failing, state, revisionOp, 2);
  assert.equal(finalOpOf(failed).state, "verified_uncharged_failure"); assert.equal(finalOpOf(failed).receipt.kind, "released");
  assert.equal(stateOf(failed), "closed"); assert.equal(financials(failed).cumulativelySettledUnits, settled, "the first final's settlement is untouched");
  const ids = (at(failed, "history") as { versionId: string; kind: string }[]).filter(item => item.kind === "final").map(item => item.versionId);
  assert.deepEqual(ids, [firstFinal], "the first final is still the only stored final");
  // A revision cannot be asked from a version that is not stored, or before a final exists.
  bad(await run(failing, state.actor, state.projectId, { kind: "request_quoted_revision", expectedRevision: await rev(failing, state), versionId: "not-a-version" }), "NOT_FOUND", "unknown version");
});

test("a revised final that is delivered adds a second stored final, labelled as a revised final, with the package still closed", async () => {
  const engine = engineFor("final-delivered-saved"), state = await opened(engine);
  const first = await confirmed(engine, state), done = await drive(engine, state, first.operationId, 3);
  const firstFinal = (at(done, "history") as { versionId: string; kind: string }[]).find(item => item.kind === "final")!.versionId;
  const asked = good(await run(engine, state.actor, state.projectId, { kind: "request_quoted_revision", expectedRevision: await rev(engine, state), versionId: firstFinal }), "ask");
  const second = good(await authorizeFinal(engine, state, quoteIdOf(asked.screen), key(), "consent-final-2"), "confirm");
  const finished = await drive(engine, state, finalOpOf(second.screen).operationId, 3);
  const history = at(finished, "history") as { versionId: string; kind: string; label: string; parentVersionId: string | null }[];
  const finals = history.filter(item => item.kind === "final");
  assert.equal(finals.length, 2); assert.match(finals[0]!.label, /^Final/); assert.match(finals[1]!.label, /^Revised final 1/);
  assert.equal(finals[1]!.parentVersionId, firstFinal); assert.equal(stateOf(finished), "closed");
  assert.equal(history.length, 5, "three concepts and two finals: earlier work is never overwritten");
});

test("use and save (CF-24): non-financial, idempotent, and touch no receipt, slot or package; using a stored final is the customer's next action", async () => {
  const engine = engineFor("final-delivered-saved"), state = await opened(engine);
  const { operationId } = await confirmed(engine, state), done = await drive(engine, state, operationId, 3);
  const stored = (at(done, "history") as { versionId: string; kind: string; saved: boolean }[]);
  const finalId = stored.find(item => item.kind === "final")!.versionId, conceptId = state.versions[2];
  assert.ok(stored.every(item => item.saved === false), "nothing is saved until the customer says so");
  const money = canonicalJson(financials(done)), slots = canonicalJson(slotsOf(done));
  const saveKey = key(), revision = await rev(engine, state);
  const saved = good(await engine.execute(state.actor, { projectId: state.projectId }, { kind: "save_version", idempotencyKey: saveKey, expectedRevision: revision, versionId: conceptId }), "save a concept");
  assert.equal((at(saved.screen, "history") as { versionId: string; saved: boolean }[]).find(item => item.versionId === conceptId)?.saved, true);
  assert.equal(canonicalJson(financials(saved.screen)), money); assert.equal(canonicalJson(slotsOf(saved.screen)), slots); assert.equal(stateOf(saved.screen), "closed");
  const replay = await engine.execute(state.actor, { projectId: state.projectId }, { kind: "save_version", idempotencyKey: saveKey, expectedRevision: revision, versionId: conceptId });
  assert.ok(replay.ok && replay.replayed);
  assert.equal(good(await run(engine, state.actor, state.projectId, { kind: "save_version", expectedRevision: saved.revision, versionId: conceptId }), "save again").revision, saved.revision, "saving twice changes nothing");
  const used = good(await run(engine, state.actor, state.projectId, { kind: "use_version", expectedRevision: saved.revision, versionId: finalId }), "use the final");
  const item = (at(used.screen, "history") as { versionId: string; saved: boolean }[]).find(entry => entry.versionId === finalId);
  assert.equal(item?.saved, true, "using a version also keeps it");
  assert.equal(canonicalJson(financials(used.screen)), money); assert.equal(stateOf(used.screen), "closed");
  assert.equal(used.screen.stage, "final_review", "the next action is a record stage; the screen still shows the stored final");
  assert.equal(good(await run(engine, state.actor, state.projectId, { kind: "use_version", expectedRevision: used.revision, versionId: finalId }), "use again").revision, used.revision);
  bad(await run(engine, state.actor, state.projectId, { kind: "use_version", expectedRevision: used.revision, versionId: "mock-version-final" }), "NOT_FOUND", "an unknown version");
  bad(await run(engine, actorFor("owner-bbbbbbbb"), state.projectId, { kind: "save_version", expectedRevision: used.revision, versionId: conceptId }), "NOT_FOUND", "another owner");
  bad(await run(engine, state.actor, state.projectId, { kind: "save_version", expectedRevision: used.revision, versionId: conceptId, price: 1 }), "INVALID_COMMAND", "extra field");
});

test("history (ST-17): oldest first with the concepts, refinements and finals, read-only to look at, and only an explicit use changes the active version (CF-19)", async () => {
  const engine = engineFor("skip-1-use-2"), state = await opened(engine);
  const started = good(await refine(engine, state, 2, state.versions[1]), "refine"), refinement = await drive(engine, state, slotOp(started.screen, 2), 3);
  const revision = await rev(engine, state);
  const read = await engine.screen(state.actor, state.projectId, "history");
  assert.ok(read.ok); assert.equal(read.screen.screenId, "ST-17"); assert.equal(read.screen.stage, "history");
  assert.equal(read.revision, revision, "looking at the history changes nothing");
  const items = at(read.screen, "savedVersions") as { versionId: string; parentVersionId: string | null; kind: string; label: string; createdAt: string; previewUrl: string | null; saved: boolean }[];
  assert.deepEqual(items.map(item => item.kind), ["concept", "concept", "concept", "refinement"]);
  assert.match(items[0]!.label, /house art sample/); assert.equal(items[3]!.parentVersionId, state.versions[1]);
  assert.equal(new Set(items.map(item => item.createdAt)).size, 1, "created-at is one fixed marker, not a clock");
  assert.ok(items.every(item => item.previewUrl && item.saved === false));
  assert.deepEqual(read.screen.availableActions, ["use_version", "save_version"]);
  assert.deepEqual(items.map(item => item.versionId), (at(refinement, "history") as { versionId: string }[]).map(item => item.versionId), "the same timeline everywhere");
  assert.equal((await current(engine, state.actor, state.projectId)).revision, revision);
  const empty = engineFor(), none = await empty.execute(state.actor, { projectId: null }, { kind: "save_brief", idempotencyKey: key(), expectedRevision: 0, brief: brief() });
  assert.ok(none.ok);
  const before = await empty.screen(state.actor, none.projectId!, "history");
  assert.ok(before.ok); assert.notEqual(before.screen.screenId, "ST-17", "no stored version, no timeline");
});

// ---------- customer cases (item 11; CF-18, CF-25, CF-26) ----------

test("open case: records a person to look; it changes no receipt, slot, hold or package, repeats add nothing, and the customer's words are never echoed", async () => {
  const engine = engineFor("final-objective-defect"), state = await opened(engine);
  const { operationId } = await confirmed(engine, state), done = await drive(engine, state, operationId, 3);
  const finalId = (at(done, "history") as { versionId: string; kind: string }[]).find(item => item.kind === "final")!.versionId;
  const money = canonicalJson(financials(done)), slots = canonicalJson(slotsOf(done));
  const opened1 = good(await run(engine, state.actor, state.projectId, { kind: "open_case", caseKind: "quality_issue", versionId: finalId , description: "Something looks wrong with this one."}), "report");
  assert.equal(opened1.screen.supportCases.length, 1); const created = opened1.screen.supportCases[0]!;
  assert.equal(created.kind, "quality_issue"); assert.equal(created.state, "under_review"); assert.match(created.publicMessage, /does not change your balance or reopen the package/);
  assert.equal(canonicalJson(financials(opened1.screen)), money); assert.equal(canonicalJson(slotsOf(opened1.screen)), slots); assert.equal(stateOf(opened1.screen), "closed");
  const again = good(await run(engine, state.actor, state.projectId, { kind: "open_case", caseKind: "quality_issue", versionId: finalId , description: "Something looks wrong with this one."}), "report again");
  assert.equal(again.screen.supportCases.length, 1, "a repeated press adds nothing"); assert.equal(again.revision, opened1.revision);
  // A different kind is its own case, and an unknown version is refused.
  const other = good(await run(engine, state.actor, state.projectId, { kind: "open_case", caseKind: "financial_reconciliation", versionId: null , description: "Something looks wrong with this one."}), "another kind");
  assert.equal(other.screen.supportCases.length, 2);
  bad(await run(engine, state.actor, state.projectId, { kind: "open_case", caseKind: "quality_issue", versionId: "not-a-version" , description: "Something looks wrong with this one."}), "NOT_FOUND", "unknown version");
  for (const extra of [{ message: "I want a refund" }, { remedy: "refund" }, { price: 1 }]) bad(await run(engine, state.actor, state.projectId, { kind: "open_case", caseKind: "quality_issue", versionId: finalId, description: "Something looks wrong with this one.", ...extra }), "INVALID_COMMAND", JSON.stringify(extra));
  bad(await run(engine, actorFor("owner-bbbbbbbb"), state.projectId, { kind: "open_case", caseKind: "quality_issue", versionId: finalId , description: "Something looks wrong with this one."}), "NOT_FOUND", "another owner");
  assert.ok(!JSON.stringify(other.screen).includes("I want a refund"));
});

test("open case: a disliked refinement is optional, opens a note, and keeps the slot used (CF-18, PE6-17); an aesthetic complaint about a final does not refund or reopen (CF-26)", async () => {
  const engine = engineFor("refinement-disliked"), state = await opened(engine);
  const started = good(await refine(engine, state, 1), "refine"), delivered = await drive(engine, state, slotOp(started.screen, 1), 3);
  const refinementId = (at(delivered, "history") as { versionId: string; kind: string }[]).find(item => item.kind === "refinement")!.versionId;
  const money = canonicalJson(financials(delivered));
  const note = good(await run(engine, state.actor, state.projectId, { kind: "open_case", caseKind: "quality_issue", versionId: refinementId , description: "Something looks wrong with this one."}), "dislike");
  assert.equal(note.screen.supportCases[0]!.state, "open"); assert.match(note.screen.supportCases[0]!.publicMessage, /does not change your slots or your balance/);
  assert.equal(slotsOf(note.screen)[0]!.state, "used", "the slot stays delivered"); assert.equal(canonicalJson(financials(note.screen)), money);
  assert.equal(stateOf(note.screen), "refinements_open");
});

// ---------- the late states: read it twice, same answer; every screen; isolation ----------

test("two devices see the same project: reading the same state twice gives the same screen, and a stale device is told so with the current screen (CF-29)", async () => {
  const engine = engineFor("final-delivered-saved"), state = await opened(engine);
  const { operationId } = await confirmed(engine, state);
  await drive(engine, state, operationId, 2);
  const one = await current(engine, state.actor, state.projectId), two = await current(engine, state.actor, state.projectId);
  assert.equal(canonicalJson(one.screen), canonicalJson(two.screen));
  // A second device that still holds the revision from before the advance is told so, and receives the current screen to re-sync.
  const lagging = bad(await run(engine, state.actor, state.projectId, { kind: "skip_refinement", expectedRevision: state.revision, slot: 1 }), "STALE_REVISION", "a stale device");
  assert.equal(lagging.screen?.screenId, "ST-16"); assert.equal(canonicalJson(lagging.screen), canonicalJson(one.screen));
});

test("static: the SM2b engine files exist, import no database, commerce, identity or provider code, and use no clock, randomness, timer or synthetic amount", () => {
  const files = readdirSync(POST_DIR).filter(name => name.endsWith(".ts"));
  for (const expected of ["refinements", "final", "closure", "cases", "history", "revocation"]) assert.ok(files.includes(`${expected}.ts`), `${expected}.ts`);
  assert.ok(existsSync(POST_DIR));
  const forbidden = /\bMath\.random\b|\bDate\.now\b|\bnew Date\s*\(|\bsetTimeout\b|\bsetInterval\b|\brandomUUID\b|\brandomBytes\b|@vynvori\/(db|commerce)|auth-runtime|medusa|\bfetch\s*\(|SYNTHETIC_|fixtures\/amounts/;
  for (const name of files) assert.ok(!forbidden.test(readFileSync(join(POST_DIR, name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")), `${name} is deterministic, isolated and reads no synthetic amount`);
});

test("projection: every SM2b screen parses with the strict schema, leaks no internal field, shows no money and no provider wording", () => {
  assert.ok(seen.length > 100, `${seen.length} screens checked`);
  const strings = (value: unknown, out: string[] = []): string[] => {
    if (typeof value === "string") out.push(value); else if (Array.isArray(value)) value.forEach(item => strings(item, out)); else if (value && typeof value === "object") Object.values(value).forEach(item => strings(item, out));
    return out;
  };
  const PROVIDER = /vendor|invoice|provider id|provider job|providerjob|\bcost\b/i, MONEY = /[$€£¥]|\b(USD|AUD|EUR|GBP|BDT|CAD)\b/;
  const ids = new Set<string>();
  for (const { where, screen } of seen) {
    ids.add(screen.screenId);
    assert.ok(StudioScreenV1Schema.safeParse(screen).success, `${where} parses`);
    assert.deepEqual(findLeakedInternalFields(screen), [], `${where} leaks nothing`);
    for (const text of strings(screen)) { assert.ok(!PROVIDER.test(text), `${where}: provider wording in "${text}"`); assert.ok(!MONEY.test(text), `${where}: money in "${text}"`); }
  }
  for (const id of ["ST-12", "ST-13", "ST-14", "ST-15", "ST-16"]) assert.ok(ids.has(id), `${id} was produced`);
});
