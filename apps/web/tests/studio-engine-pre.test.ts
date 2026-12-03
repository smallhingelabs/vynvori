import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  findLeakedInternalFields, planHasValidConceptSlotMapping, promoNeverOffsetsBundle, quoteGrantsEligibleBundleAuthorization, StudioScreenV1Schema, type StudioScreenV1,
} from "@vynvori/contracts";
import { quoteIdBelongsToStorefront, studioScope } from "../src/studio/scope";
import { SCENARIOS, type Scenario } from "../src/studio/fixtures/scenarios";
import { createStudioEngine, type StudioActor, type StudioEngine } from "../src/studio/engine/commands";
import { createMemoryStudioStore } from "../src/studio/engine/memory-store";
import { canonicalJson } from "../src/studio/engine/idempotency";
import { draftContentHash } from "../src/studio/engine/plan";
import { normalizeBrief } from "../src/studio/engine/brief";
import { customerCodeFor } from "../src/studio/engine/projection";
import type { StudioResult } from "../src/studio/engine/store";
import type { BriefInput } from "../src/studio/types";

// M6a SM1 (ADR-0026 D2 to D5, items 1 to 6). Pure, deterministic, in one process: no database, no network, no provider, no clock.
const ENGINE_DIR = resolve(import.meta.dirname, "../src/studio/engine");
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

const guided = (over: Partial<Extract<BriefInput, { entryMode: "guided" }>> = {}): BriefInput => ({
  entryMode: "guided", niche: "night markets", aesthetic: "quiet geometry", palette: ["ink", "bone"], motif: "a folded arch", exactText: ["SAMPLE"], referenceMood: null, restrictions: [], rightsAcknowledged: true, ...over,
});
const free = (over: Partial<Extract<BriefInput, { entryMode: "free" }>> = {}): BriefInput => ({
  entryMode: "free", prompt: "a folded arch in ink and bone for night markets", exactText: ["SAMPLE"], referenceNote: null, restrictions: [], rightsAcknowledged: true, ...over,
});

const scenarioNamed = (id: string): Scenario => { const found = SCENARIOS.find(item => item.id === id); assert.ok(found, id); return found; };
const engineFor = (scenarioId: string | null = null) => ({ engine: createStudioEngine({ store: createMemoryStudioStore(), scenarioId }) });

async function create(engine: StudioEngine, actor = actorFor(), brief: BriefInput = guided()) {
  const result = good(await engine.execute(actor, { projectId: null }, { kind: "save_brief", idempotencyKey: key(), expectedRevision: 0, brief }), "create");
  return { projectId: result.projectId, revision: result.revision };
}
const current = async (engine: StudioEngine, actor: StudioActor, projectId: string) => { const r = await engine.screen(actor, projectId); assert.ok(r.ok); return r; };

type Draft = { draftPlanId: string; planRevision: number; briefVersionId: string; directions: { directionId: string; title: string; rationale: string; visualIntent: string; risks: string[] }[] };

/** Start the Director, advance it, and read the draft the customer was shown. */
async function planned(engine: StudioEngine, actor = actorFor(), brief: BriefInput = guided()) {
  const { projectId } = await create(engine, actor, brief);
  let now = await current(engine, actor, projectId);
  const started = good(await engine.execute(actor, { projectId }, { kind: "start_director", idempotencyKey: key(), expectedRevision: now.revision, briefRevision: 1 }), "start_director");
  const jobId = at(started.screen, "plannerJobId") as string;
  assert.equal(started.screen.screenId, "ST-04");
  const advanced = good(await engine.execute(actor, { projectId }, { kind: "advance", idempotencyKey: key(), operationId: jobId }), "advance director");
  assert.equal(advanced.screen.screenId, "ST-05");
  now = await current(engine, actor, projectId);
  return { projectId, jobId, revision: now.revision, draft: at(now.screen, "plan") as Draft };
}

const approvalFor = (draft: Draft, briefRevision = 1) => ({
  draftPlanId: draft.draftPlanId, planRevision: draft.planRevision, briefRevision,
  directionIds: draft.directions.map(direction => direction.directionId),
  contentHash: draftContentHash({ draftPlanId: draft.draftPlanId, planRevision: draft.planRevision, briefRevision, directions: draft.directions }),
});

/** Reach the offer choice (ST-06) with an approved plan. */
async function approved(engine: StudioEngine, actor = actorFor(), brief: BriefInput = guided()) {
  const plan = await planned(engine, actor, brief);
  const result = good(await engine.execute(actor, { projectId: plan.projectId }, { kind: "approve_plan", idempotencyKey: key(), expectedRevision: plan.revision, approval: approvalFor(plan.draft) }), "approve_plan");
  assert.equal(result.screen.screenId, "ST-06");
  const status = result.screen.status;
  assert.ok(status && status.plan.kind === "approved");
  return { ...plan, revision: result.revision, planVersionId: status.plan.planVersionId, directionIds: plan.draft.directions.map(direction => direction.directionId) as [string, string, string] };
}
type Flow = Awaited<ReturnType<typeof approved>>;

const quoted = (engine: StudioEngine, actor: StudioActor, flow: Flow) =>
  engine.execute(actor, { projectId: flow.projectId }, { kind: "quote_bundle", idempotencyKey: key(), expectedRevision: flow.revision, approvedPlanVersionId: flow.planVersionId, directionIds: flow.directionIds });

// ---------- item 1: Guide Me and Create Freely normalize to one brief ----------

test("brief: Guide Me and Create Freely normalize to the same brief shape, and the same input gives the same brief (R05-A02, R05-A03)", () => {
  const a = normalizeBrief(guided(), 1), b = normalizeBrief(guided(), 1), c = normalizeBrief(free(), 1);
  assert.deepEqual(a, b);
  assert.deepEqual(Object.keys(a).sort(), Object.keys(c).sort(), "both entries produce one shape");
  assert.equal(a.entryMode, "guided"); assert.equal(c.entryMode, "free");
  assert.deepEqual(normalizeBrief(free({ prompt: "  a   folded\n arch  " }), 1), normalizeBrief(free({ prompt: "a folded arch" }), 1), "whitespace is normalized");
  assert.equal(normalizeBrief(guided({ referenceMood: "calm" }), 1).referenceCount, 1);
});

test("brief: a new project starts at revision 0 -> 1 and is brief_ready; the same key replays the same project; a different body conflicts", async () => {
  const { engine } = engineFor(), actor = actorFor(), idempotencyKey = key();
  const first = good(await engine.execute(actor, { projectId: null }, { kind: "save_brief", idempotencyKey, expectedRevision: 0, brief: guided() }), "create");
  assert.equal(first.revision, 1); assert.equal(first.screen.screenId, "ST-03"); assert.equal(at(first.screen, "guestClaimStatus"), "claimed");
  const replay = await engine.execute(actor, { projectId: null }, { kind: "save_brief", idempotencyKey, expectedRevision: 0, brief: guided() });
  assert.ok(replay.ok && replay.replayed && replay.projectId === first.projectId && canonicalJson(replay.screen) === canonicalJson(first.screen));
  const conflict = bad(await engine.execute(actor, { projectId: null }, { kind: "save_brief", idempotencyKey, expectedRevision: 0, brief: guided({ motif: "something else" }) }), "IDEMPOTENCY_CONFLICT");
  assert.equal(conflict.replayed, false);
  const other = good(await engine.execute(actor, { projectId: null }, { kind: "save_brief", idempotencyKey: key(), expectedRevision: 0, brief: guided() }), "second project");
  assert.notEqual(other.projectId, first.projectId, "a new key makes a new project");
  bad(await engine.execute(actor, { projectId: null }, { kind: "save_brief", idempotencyKey: key(), expectedRevision: 3, brief: guided() }), "STALE_REVISION", "create at revision 3");
});

test("brief: an identical save changes nothing; a real edit bumps the brief revision", async () => {
  const { engine } = engineFor(), actor = actorFor(), { projectId, revision } = await create(engine);
  const same = good(await engine.execute(actor, { projectId }, { kind: "save_brief", idempotencyKey: key(), expectedRevision: revision, brief: guided() }), "identical save");
  assert.equal(same.revision, revision, "no revision bump for an identical save");
  const edited = good(await engine.execute(actor, { projectId }, { kind: "save_brief", idempotencyKey: key(), expectedRevision: revision, brief: guided({ motif: "a second arch" }) }), "edit");
  assert.equal(edited.revision, revision + 1);
  assert.equal(at(edited.screen, "brief.revision"), 2);
});

// ---------- item 2: the Director is bounded and non-billable ----------

test("director: one job per brief revision, no plan until an explicit advance, and a draft that has no hash and no version (PE6-01)", async () => {
  const { engine } = engineFor(), actor = actorFor(), { projectId, revision } = await create(engine);
  const first = good(await engine.execute(actor, { projectId }, { kind: "start_director", idempotencyKey: key(), expectedRevision: revision, briefRevision: 1 }), "start");
  const jobId = at(first.screen, "plannerJobId");
  assert.equal(first.screen.screenId, "ST-04");
  assert.equal(at(first.screen, "status.plan.kind"), "unapproved", "no plan yet");
  const again = good(await engine.execute(actor, { projectId }, { kind: "start_director", idempotencyKey: key(), expectedRevision: first.revision, briefRevision: 1 }), "start again");
  assert.equal(again.revision, first.revision, "asking again starts nothing and changes nothing");
  assert.equal(at(again.screen, "plannerJobId"), jobId, "the same job");
  // Reads and refreshes never advance anything.
  for (let i = 0; i < 3; i += 1) assert.equal(at((await current(engine, actor, projectId)).screen, "screenId"), "ST-04");
  const advanced = good(await engine.execute(actor, { projectId }, { kind: "advance", idempotencyKey: key(), operationId: jobId as string }), "advance");
  const plan = at(advanced.screen, "plan") as Record<string, unknown>;
  assert.equal(plan.kind, "draft");
  assert.equal(plan.approvalHash, undefined); assert.equal(plan.planVersionId, undefined); assert.equal(plan.approvedAt, undefined);
  const directions = plan.directions as { directionId: string }[];
  assert.equal(new Set(directions.map(direction => direction.directionId)).size, 3, "three distinct directions");
  assert.equal((plan.conceptSlots as unknown[]).length, 0, "concept slots are empty before approval (PE6-02)");
  const finished = good(await engine.execute(actor, { projectId }, { kind: "advance", idempotencyKey: key(), operationId: jobId as string }), "advance a saved job");
  assert.equal(finished.revision, advanced.revision, "a saved job does not move again");
});

test("director: the same inputs give the same plan ids on any engine instance", async () => {
  const a = await planned(createStudioEngine({ store: createMemoryStudioStore() }), actorFor(), guided());
  assert.equal(a.draft.directions.length, 3);
  // A project id is derived from scope + key, so the same key on a fresh engine reproduces the same project and the same plan.
  const fixedKey = "key-fixedkey1";
  const make = async () => {
    const engine = createStudioEngine({ store: createMemoryStudioStore() }), actor = actorFor();
    const made = good(await engine.execute(actor, { projectId: null }, { kind: "save_brief", idempotencyKey: fixedKey, expectedRevision: 0, brief: guided() }), "fixed create");
    const started = good(await engine.execute(actor, { projectId: made.projectId }, { kind: "start_director", idempotencyKey: "key-fixedkey2", expectedRevision: 1, briefRevision: 1 }), "fixed start");
    const advanced = good(await engine.execute(actor, { projectId: made.projectId }, { kind: "advance", idempotencyKey: "key-fixedkey3", operationId: at(started.screen, "plannerJobId") as string }), "fixed advance");
    return { projectId: made.projectId, plan: canonicalJson(at(advanced.screen, "plan")) };
  };
  assert.deepEqual(await make(), await make());
});

test("director: quota reached leaves a saved brief, no plan, no approval and no invented retry time (PE6-11)", async () => {
  const { engine } = engineFor("director-quota-reached"), actor = actorFor(), { projectId, revision } = await create(engine);
  const started = good(await engine.execute(actor, { projectId }, { kind: "start_director", idempotencyKey: key(), expectedRevision: revision, briefRevision: 1 }), "start");
  assert.equal(started.screen.screenId, "ST-04");
  const recovery = at(started.screen, "recovery") as Record<string, unknown>;
  assert.equal(recovery.kind, "director_quota_reached"); assert.equal(recovery.canStartDirector, false); assert.equal(recovery.retryEligibleAtIso, null);
  assert.equal(at(started.screen, "status.plan.kind"), "unapproved");
  const jobId = at(started.screen, "plannerJobId") as string;
  const advanced = good(await engine.execute(actor, { projectId }, { kind: "advance", idempotencyKey: key(), operationId: jobId }), "advance");
  assert.equal(advanced.revision, started.revision, "a capped job does not move");
  assert.equal(at(advanced.screen, "status.plan.kind"), "unapproved");
  const retry = good(await engine.execute(actor, { projectId }, { kind: "start_director", idempotencyKey: key(), expectedRevision: started.revision, briefRevision: 1 }), "start again");
  assert.equal(retry.revision, started.revision, "no new job");
  bad(await engine.execute(actor, { projectId }, { kind: "approve_plan", idempotencyKey: key(), expectedRevision: started.revision, approval: { draftPlanId: "x", planRevision: 1, briefRevision: 1, directionIds: ["a", "b", "c"], contentHash: "0".repeat(64) } }), "PLAN_NOT_APPROVED", "approve with no plan");
});

test("director: it needs the rights acknowledgement and an available director", async () => {
  const { engine } = engineFor(), actor = actorFor(), { projectId, revision } = await create(engine, actorFor(), guided({ rightsAcknowledged: false }));
  bad(await engine.execute(actor, { projectId }, { kind: "start_director", idempotencyKey: key(), expectedRevision: revision, briefRevision: 1 }), "RIGHTS_ACK_REQUIRED");
  const off = createStudioEngine({ scenario: { ...scenarioNamed("promo-two-devices"), capability: { director: "unavailable" } } });
  const made = await create(off);
  bad(await off.execute(actorFor(), { projectId: made.projectId }, { kind: "start_director", idempotencyKey: key(), expectedRevision: made.revision, briefRevision: 1 }), "DIRECTOR_UNAVAILABLE");
  bad(await engine.execute(actor, { projectId }, { kind: "start_director", idempotencyKey: key(), expectedRevision: revision, briefRevision: 7 }), "PLAN_STALE", "wrong brief revision");
});

// ---------- items 3 and 4: plan approval freezes three directions; a brief edit makes a new plan ----------

test("plan approval: freezes exactly three directions against the brief revision, is idempotent, and allocates no concept slot (PE6-01, PE6-02)", async () => {
  const { engine } = engineFor(), actor = actorFor(), plan = await planned(engine), idempotencyKey = key();
  const approval = approvalFor(plan.draft);
  const first = good(await engine.execute(actor, { projectId: plan.projectId }, { kind: "approve_plan", idempotencyKey, expectedRevision: plan.revision, approval }), "approve");
  assert.equal(first.screen.screenId, "ST-06");
  const status = first.screen.status;
  assert.ok(status && status.plan.kind === "approved");
  assert.equal(status.plan.conceptSlots.length, 0, "no concept slot right after approval");
  assert.ok(planHasValidConceptSlotMapping(status.plan));
  assert.equal(status.plan.directions.length, 3);
  assert.match(status.plan.approvalHash, /^[0-9a-f]{64}$/);
  const replay = await engine.execute(actor, { projectId: plan.projectId }, { kind: "approve_plan", idempotencyKey, expectedRevision: plan.revision, approval });
  assert.ok(replay.ok && replay.replayed && canonicalJson(replay.screen) === canonicalJson(first.screen));
  const again = good(await engine.execute(actor, { projectId: plan.projectId }, { kind: "approve_plan", idempotencyKey: key(), expectedRevision: first.revision, approval }), "approve again, new key");
  assert.equal(again.revision, first.revision, "approving the approved plan changes nothing");
  const view = await engine.screen(actor, plan.projectId, "director_review");
  assert.ok(view.ok && at(view.screen, "plan.kind") === "approved" && view.screen.screenId === "ST-05", "the approved plan can be read again, immutable");
});

test("plan approval: any mismatch means the customer read a different plan, and nothing changes", async () => {
  const { engine } = engineFor(), actor = actorFor(), plan = await planned(engine), base = approvalFor(plan.draft);
  const attempts: [string, Record<string, unknown>][] = [
    ["wrong hash", { ...base, contentHash: "f".repeat(64) }],
    ["wrong draft id", { ...base, draftPlanId: "dp-other" }],
    ["wrong plan revision", { ...base, planRevision: 9 }],
    ["wrong brief revision", { ...base, briefRevision: 9 }],
    ["a direction swapped", { ...base, directionIds: [base.directionIds[0], base.directionIds[1], "dir-not-in-plan"] }],
  ];
  for (const [label, approval] of attempts) {
    const result = bad(await engine.execute(actor, { projectId: plan.projectId }, { kind: "approve_plan", idempotencyKey: key(), expectedRevision: plan.revision, approval }), "PLAN_STALE", label);
    assert.equal(result.revision, plan.revision, `${label}: no state change`);
  }
  // Two equal direction ids never parse as an approval at all.
  bad(await engine.execute(actor, { projectId: plan.projectId }, { kind: "approve_plan", idempotencyKey: key(), expectedRevision: plan.revision, approval: { ...base, directionIds: [base.directionIds[0], base.directionIds[0], base.directionIds[1]] } }), "INVALID_COMMAND", "duplicate directions");
  assert.equal(at((await current(engine, actor, plan.projectId)).screen, "screenId"), "ST-05", "still waiting for approval");
});

test("brief edit after approval: a new plan is needed, the old plan version and its quote are stale, and nothing is lost (CF-20, PE6-01)", async () => {
  const { engine } = engineFor(), actor = actorFor(), flow = await approved(engine);
  const shown = good(await quoted(engine, actor, flow), "quote");
  const edited = good(await engine.execute(actor, { projectId: flow.projectId }, { kind: "save_brief", idempotencyKey: key(), expectedRevision: shown.revision, brief: guided({ motif: "a different arch" }) }), "edit");
  assert.equal(edited.screen.screenId, "ST-03", "back to the saved brief");
  assert.equal(at(edited.screen, "status.plan.kind"), "unapproved", "the approved plan is retired");
  const stale = bad(await engine.execute(actor, { projectId: flow.projectId }, { kind: "quote_bundle", idempotencyKey: key(), expectedRevision: edited.revision, approvedPlanVersionId: flow.planVersionId, directionIds: flow.directionIds }), "PLAN_STALE", "quote with the old plan version");
  assert.equal(stale.revision, edited.revision);
  // A new Director job for the new brief revision, a new plan revision and different direction ids.
  const started = good(await engine.execute(actor, { projectId: flow.projectId }, { kind: "start_director", idempotencyKey: key(), expectedRevision: edited.revision, briefRevision: 2 }), "new job");
  const advanced = good(await engine.execute(actor, { projectId: flow.projectId }, { kind: "advance", idempotencyKey: key(), operationId: at(started.screen, "plannerJobId") as string }), "advance");
  const next = at(advanced.screen, "plan") as { planRevision: number; directions: { directionId: string }[] };
  assert.equal(next.planRevision, 2);
  assert.ok(next.directions.every(direction => !flow.directionIds.includes(direction.directionId)), "new directions");
});

// ---------- item 5: the promo is one identity-bound claim ----------

async function promoQuoted(engine: StudioEngine, actor: StudioActor, flow: Flow) {
  const result = good(await engine.execute(actor, { projectId: flow.projectId }, { kind: "quote_promo", idempotencyKey: key(), expectedRevision: flow.revision, directionId: flow.directionIds[1] }), "quote_promo");
  const quote = await engine.promoQuote(actor, flow.projectId);
  assert.ok(quote && quote.offerKind === "promo_single_preview");
  return { ...flow, revision: result.revision, promoQuoteId: quote.quoteId as string };
}
const authorizePromoCommand = (flow: { promoQuoteId: string; revision: number }, idempotencyKey = key()) => ({ kind: "authorize_promo", idempotencyKey, expectedRevision: flow.revision, quoteId: flow.promoQuoteId, consentId: "consent-1" });

test("promo: needs the simulated sign-in, takes one atomic claim, and walks queued, running, persisting, delivered only on explicit advances (CF-08, CF-09)", async () => {
  const { engine } = engineFor("promo-two-devices"), actor = actorFor(), flow = await promoQuoted(engine, actor, await approved(engine, actor));
  const signedOut = actorFor("owner-aaaaaaaa", "vynvori", false);
  const refused = bad(await engine.execute(signedOut, { projectId: flow.projectId }, authorizePromoCommand(flow)), "AUTH_REQUIRED", "signed out");
  assert.equal(refused.revision, flow.revision, "nothing held, plan saved");
  const authorized = good(await engine.execute(actor, { projectId: flow.projectId }, authorizePromoCommand(flow)), "authorize_promo");
  assert.equal(authorized.screen.screenId, "ST-07");
  const operationId = at(authorized.screen, "promoOperation.operationId") as string;
  assert.equal(at(authorized.screen, "promoOperation.state"), "queued");
  assert.equal(at(authorized.screen, "promo.state"), "already_used", "the claim is taken");
  const states: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    const step = good(await engine.execute(actor, { projectId: flow.projectId }, { kind: "advance", idempotencyKey: key(), operationId }), `advance ${i}`);
    states.push(at(step.screen, "promoOperation.state") as string);
  }
  assert.deepEqual(states, ["running", "artifact_persisting", "delivered", "delivered"]);
  const done = await current(engine, actor, flow.projectId);
  assert.equal(at(done.screen, "promoOperation.receipt.kind"), "settled");
  assert.ok(StudioScreenV1Schema.safeParse(done.screen).success);
  // A refresh never advances anything.
  assert.equal((await current(engine, actor, flow.projectId)).revision, done.revision);
  // The promo never offsets the paid package: a bundle quote carries no offset (CF-09).
  const bundle = good(await engine.execute(actor, { projectId: flow.projectId }, { kind: "quote_bundle", idempotencyKey: key(), expectedRevision: done.revision, approvedPlanVersionId: flow.planVersionId, directionIds: flow.directionIds }), "bundle after promo");
  const bundleQuote = at(bundle.screen, "quote") as Parameters<typeof promoNeverOffsetsBundle>[1];
  assert.equal(at(bundle.screen, "quote.promoOffsetCredits"), 0);
  const promo = await engine.promoQuote(actor, flow.projectId);
  assert.ok(promo && promoNeverOffsetsBundle(promo, bundleQuote));
});

test("promo: two presses race for one claim; the loser is rejected with no state change and a replay returns the winner (CF-08)", async () => {
  const store = createMemoryStudioStore(), engine = createStudioEngine({ store, scenarioId: "promo-two-devices" }), actor = actorFor();
  const flow = await promoQuoted(engine, actor, await approved(engine, actor));
  const sameKey = key();
  const [one, two] = await Promise.all([
    engine.execute(actor, { projectId: flow.projectId }, authorizePromoCommand(flow, sameKey)),
    engine.execute(actor, { projectId: flow.projectId }, authorizePromoCommand(flow, key())),
  ]);
  const results = [one, two];
  assert.equal(results.filter(result => result.ok).length, 1, "exactly one press wins");
  const loser = results.find(result => !result.ok);
  assert.ok(loser && !loser.ok && ["PROMO_ALREADY_USED", "STALE_REVISION"].includes(loser.code), `the loser is rejected, got ${loser && !loser.ok ? loser.code : "none"}`);
  assert.equal((await store.listClaims(actor.scope)).length, 1, "one claim exists");
  if (one.ok) { const replay = await engine.execute(actor, { projectId: flow.projectId }, authorizePromoCommand(flow, sameKey)); assert.ok(replay.ok && replay.replayed); }
});

test("promo: a second project of the same owner cannot claim again, and its offer says the preview is used (CF-08)", async () => {
  const store = createMemoryStudioStore(), engine = createStudioEngine({ store, scenarioId: "promo-two-devices" }), actor = actorFor();
  const first = await promoQuoted(engine, actor, await approved(engine, actor));
  good(await engine.execute(actor, { projectId: first.projectId }, authorizePromoCommand(first)), "claim on project 1");
  const second = await approved(engine, actor, guided({ motif: "another arch" }));
  const offer = await current(engine, actor, second.projectId);
  assert.equal(at(offer.screen, "promo.state"), "already_used");
  bad(await engine.execute(actor, { projectId: second.projectId }, { kind: "quote_promo", idempotencyKey: key(), expectedRevision: second.revision, directionId: second.directionIds[0] }), "PROMO_ALREADY_USED");
  // Another owner under the same brand has their own claim.
  const other = actorFor("owner-bbbbbbbb"), third = await approved(engine, other);
  assert.equal(at((await current(engine, other, third.projectId)).screen, "promo.state"), "eligible");
});

test("promo: an unknown outcome and a failed persistence both end under review, hold the claim, open a case, are never delivered and are not offered again (CF-10, CF-11, PE6-10)", async () => {
  for (const [scenarioId, outcome] of [["promo-unknown-then-zero-charge", "outcome_unknown"], ["promo-persistence-fails", "persistence_failed"]] as const) {
    const store = createMemoryStudioStore(), engine = createStudioEngine({ store, scenarioId }), actor = actorFor();
    const flow = await promoQuoted(engine, actor, await approved(engine, actor));
    const authorized = good(await engine.execute(actor, { projectId: flow.projectId }, authorizePromoCommand(flow)), `${outcome} authorize`);
    const operationId = at(authorized.screen, "promoOperation.operationId") as string;
    let last = authorized;
    for (let i = 0; i < 4; i += 1) last = good(await engine.execute(actor, { projectId: flow.projectId }, { kind: "advance", idempotencyKey: key(), operationId }), `${outcome} advance ${i}`);
    assert.equal(at(last.screen, "promoOperation.state"), "under_review", outcome);
    assert.equal(at(last.screen, "promoOperation.receipt.kind"), "under_review");
    assert.equal(at(last.screen, "promoOperation.receipt.heldUnits"), 0);
    assert.equal(last.screen.supportCases.length, 1, "a case opens");
    assert.notEqual(at(last.screen, "promoOperation.state"), "delivered", "never shown as delivered");
    assert.equal(at(last.screen, "promo.state"), "under_review", "not offered again");
    assert.equal((await store.listClaims(actor.scope))[0]?.state, "claim_unknown");
    if (outcome === "persistence_failed") assert.equal(at(last.screen, "recovery.kind"), "promo_artifact_persistence_under_review");
    bad(await engine.execute(actor, { projectId: flow.projectId }, { kind: "quote_promo", idempotencyKey: key(), expectedRevision: last.revision, directionId: flow.directionIds[0] }), "PROMO_UNAVAILABLE", `${outcome} re-offer`);
  }
});

test("promo: a verified zero-charge failure kills that claim, and a later claim needs a fresh quote, fresh consent and a new key", async () => {
  const scenario: Scenario = { ...scenarioNamed("promo-two-devices"), provider: { promo: "verified_zero_charge_failure" } };
  const store = createMemoryStudioStore(), engine = createStudioEngine({ store, scenario }), actor = actorFor();
  const flow = await promoQuoted(engine, actor, await approved(engine, actor));
  const authorized = good(await engine.execute(actor, { projectId: flow.projectId }, authorizePromoCommand(flow)), "authorize");
  const operationId = at(authorized.screen, "promoOperation.operationId") as string;
  let last = authorized;
  for (let i = 0; i < 2; i += 1) last = good(await engine.execute(actor, { projectId: flow.projectId }, { kind: "advance", idempotencyKey: key(), operationId }), `advance ${i}`);
  assert.equal(at(last.screen, "promoOperation.state"), "verified_uncharged_failure");
  assert.equal(at(last.screen, "promoOperation.receipt.kind"), "released");
  assert.equal((await store.listClaims(actor.scope))[0]?.state, "verified_uncharged_failure");
  assert.equal(at(last.screen, "promo.state"), "eligible", "the dead claim does not count");
  const again = await promoQuoted(engine, actor, { ...flow, revision: last.revision });
  assert.notEqual(again.promoQuoteId, flow.promoQuoteId, "a fresh quote");
  const second = good(await engine.execute(actor, { projectId: flow.projectId }, authorizePromoCommand(again)), "a new claim under a new key");
  assert.notEqual(at(second.screen, "promoOperation.operationId"), operationId, "a brand-new operation");
  assert.equal((await store.listClaims(actor.scope)).length, 2);
});

// ---------- item 6: the quote ----------

test("quote: a qualified Standard final and a downstream use give a quote the guard accepts, with authorization offered (CF-02)", async () => {
  const { engine } = engineFor("apparel-route-unverified"), actor = actorFor(), flow = await approved(engine, actor);
  const result = good(await quoted(engine, actor, flow), "quote");
  assert.equal(result.screen.screenId, "ST-08");
  const quote = at(result.screen, "quote") as Parameters<typeof quoteGrantsEligibleBundleAuthorization>[0] & { quoteId: string; authorizationHint: { canAuthorize: boolean }; promoOffsetCredits: number; downstreamEligibility: { uses: { kind: string; status: string }[]; quotedEligibleUses: string[] } };
  assert.ok(quoteGrantsEligibleBundleAuthorization(quote));
  assert.equal(quote.authorizationHint.canAuthorize, true);
  assert.ok(result.screen.availableActions.includes("authorize_bundle"));
  assert.ok(quoteIdBelongsToStorefront(quote.quoteId, "vynvori") && !quoteIdBelongsToStorefront(quote.quoteId, "memeskins"));
  assert.deepEqual(quote.downstreamEligibility.quotedEligibleUses, ["digital_art_export"]);
  assert.equal(quote.downstreamEligibility.uses.find(use => use.kind === "personalized_garment")?.status, "under_review", "the garment route is a separate gate");
  assert.equal(quote.promoOffsetCredits, 0);
  assert.equal(at(result.screen, "errorCode"), null);
});

const refusals: [string, string, string[]][] = [
  ["standard-final-unqualified", "STANDARD_FINAL_UNQUALIFIED", ["CF-01"]],
  ["director-ok-concept-unavailable", "CONCEPT_MODEL_UNQUALIFIED", ["CF-04", "PE6-12"]],
  ["no-qualified-downstream-use", "DOWNSTREAM_USE_UNAVAILABLE", ["D-01"]],
  ["rights-unavailable-planning-works", "RIGHTS_INELIGIBLE", ["D-05"]],
];
for (const [scenarioId, code, cases] of refusals) {
  test(`quote: ${scenarioId} offers no quote and names ${code}; planning still works and the plan stays saved (${cases.join(", ")})`, async () => {
    const { engine } = engineFor(scenarioId), actor = actorFor(), flow = await approved(engine, actor);
    const result = good(await quoted(engine, actor, flow), "quote");
    assert.equal(result.screen.screenId, "ST-08");
    assert.equal(at(result.screen, "quote"), null, "no quote exists, so no eligibility is asserted");
    assert.equal(at(result.screen, "errorCode"), code);
    assert.deepEqual(result.screen.availableActions, ["open_support"]);
    assert.equal(at(result.screen, "status.plan.kind"), "approved", "the plan is kept");
  });
}

test("quote: an insufficient wallet still shows the quote with authorization disabled; a simulated top-up enables it but authorizes nothing (CF-05, CF-06)", async () => {
  const { engine } = engineFor("insufficient-credits"), actor = actorFor(), flow = await approved(engine, actor);
  const shown = good(await quoted(engine, actor, flow), "quote");
  assert.notEqual(at(shown.screen, "quote"), null, "the quote is browsable");
  assert.equal(at(shown.screen, "quote.authorizationHint.canAuthorize"), false);
  assert.deepEqual(at(shown.screen, "quote.authorizationHint.reasonCodes"), ["INSUFFICIENT_CREDITS"]);
  assert.equal(at(shown.screen, "errorCode"), "INSUFFICIENT_CREDITS");
  assert.ok(!shown.screen.availableActions.includes("authorize_bundle"));
  const toppedUp = good(await engine.simulate(actor, flow.projectId, { wallet: "sufficient" }), "top-up");
  assert.equal(at(toppedUp.screen, "quote.authorizationHint.canAuthorize"), true);
  assert.equal(at(toppedUp.screen, "screenId"), "ST-08", "a top-up never moves the customer on or authorizes anything");
  assert.equal((at(toppedUp.screen, "status.customerOperations") as unknown[]).length, 0);
});

test("quote: a revoked qualification or a changed price makes the shown quote stale, and a new quote needs a new request (CF-03, CF-06)", async () => {
  const revoked = engineFor("standard-revoked-before-authorize").engine, actor = actorFor(), flow = await approved(revoked, actor);
  const shown = good(await quoted(revoked, actor, flow), "quote while qualified");
  assert.equal(at(shown.screen, "quote.authorizationHint.canAuthorize"), true, "qualified at the offer");
  const after = good(await revoked.simulate(actor, flow.projectId, { applyScenarioRevocation: true }), "revocation");
  assert.equal(at(after.screen, "quote"), null);
  assert.equal(at(after.screen, "errorCode"), "QUOTE_STALE", "a quote that was shown is stale, not unknown");

  const { engine } = engineFor(), flow2 = await approved(engine, actor, guided({ motif: "price test" }));
  const first = good(await quoted(engine, actor, flow2), "quote"), firstId = at(first.screen, "quote.quoteId") as string;
  const changed = good(await engine.simulate(actor, flow2.projectId, { pricePolicyVersion: "mock-price-policy-1" }), "price policy change");
  assert.equal(at(changed.screen, "quote.authorizationHint.canAuthorize"), false);
  assert.ok((at(changed.screen, "quote.authorizationHint.reasonCodes") as string[]).includes("QUOTE_STALE"));
  const fresh = good(await engine.execute(actor, { projectId: flow2.projectId }, { kind: "quote_bundle", idempotencyKey: key(), expectedRevision: changed.revision, approvedPlanVersionId: flow2.planVersionId, directionIds: flow2.directionIds }), "re-quote");
  assert.notEqual(at(fresh.screen, "quote.quoteId"), firstId, "a changed price changes the quote id");
  assert.equal(at(fresh.screen, "quote.authorizationHint.canAuthorize"), true);
});

test("quote: a wrong plan version, wrong directions or no approval is rejected, stored under its key, and changes nothing", async () => {
  const { engine } = engineFor(), actor = actorFor();
  const early = await planned(engine, actor);
  bad(await engine.execute(actor, { projectId: early.projectId }, { kind: "quote_bundle", idempotencyKey: key(), expectedRevision: early.revision, approvedPlanVersionId: "plan-x", directionIds: ["a", "b", "c"] }), "PLAN_NOT_APPROVED", "before approval");
  const flow = await approved(engine, actor, guided({ motif: "quote rejects" }));
  const idempotencyKey = key(), command = { kind: "quote_bundle", idempotencyKey, expectedRevision: flow.revision, approvedPlanVersionId: "plan-wrong", directionIds: flow.directionIds };
  const first = bad(await engine.execute(actor, { projectId: flow.projectId }, command), "PLAN_STALE", "wrong plan version");
  assert.equal(first.revision, flow.revision);
  const replay = await engine.execute(actor, { projectId: flow.projectId }, command);
  assert.ok(!replay.ok && replay.replayed && replay.code === "PLAN_STALE", "the business rejection is stored under its key");
  bad(await engine.execute(actor, { projectId: flow.projectId }, { ...command, idempotencyKey: key(), approvedPlanVersionId: flow.planVersionId, directionIds: [flow.directionIds[0], flow.directionIds[1], "dir-elsewhere"] }), "PLAN_STALE", "wrong directions");
});

test("quote: a quote id, a project and a stored result never cross brands (cross-brand NOT_FOUND)", async () => {
  const store = createMemoryStudioStore(), engine = createStudioEngine({ store }), here = actorFor("owner-aaaaaaaa", "vynvori"), there = actorFor("owner-aaaaaaaa", "memeskins");
  const flow = await approved(engine, here), shown = good(await quoted(engine, here, flow), "quote");
  bad(await engine.screen(there, flow.projectId), "NOT_FOUND", "read under another brand");
  bad(await engine.execute(there, { projectId: flow.projectId }, { kind: "start_director", idempotencyKey: key(), expectedRevision: 1, briefRevision: 1 }), "NOT_FOUND", "write under another brand");
  assert.equal(await engine.promoQuote(there, flow.projectId), null);
  assert.equal(quoteIdBelongsToStorefront(at(shown.screen, "quote.quoteId") as string, "memeskins"), false);
  // The same idempotency key under another brand is a different scope, so it makes its own project.
  const sharedKey = key();
  const a = good(await engine.execute(here, { projectId: null }, { kind: "save_brief", idempotencyKey: sharedKey, expectedRevision: 0, brief: guided() }), "brand a");
  const b = good(await engine.execute(there, { projectId: null }, { kind: "save_brief", idempotencyKey: sharedKey, expectedRevision: 0, brief: guided() }), "brand b");
  assert.ok(a.projectId !== b.projectId && !b.replayed);
  // Another owner under the same brand cannot read the project either.
  bad(await engine.screen(actorFor("owner-bbbbbbbb"), flow.projectId), "NOT_FOUND", "another owner");
});

// ---------- idempotency, revision and concurrency (D3) ----------

test("replay: every command returns its stored screen again, byte for byte, and a different body under the same key conflicts without changing anything", async () => {
  const { engine } = engineFor("promo-two-devices"), actor = actorFor();
  const log: { target: string | null; command: Record<string, unknown>; result: StudioResult }[] = [];
  const run = async (target: string | null, command: Record<string, unknown>) => { const result = await engine.execute(actor, { projectId: target }, command); log.push({ target, command, result }); return result; };
  const made = good(await run(null, { kind: "save_brief", idempotencyKey: key(), expectedRevision: 0, brief: free() }), "create");
  const projectId = made.projectId;
  const started = good(await run(projectId, { kind: "start_director", idempotencyKey: key(), expectedRevision: made.revision, briefRevision: 1 }), "start");
  const jobId = at(started.screen, "plannerJobId") as string;
  good(await run(projectId, { kind: "advance", idempotencyKey: key(), operationId: jobId }), "advance");
  const now = await current(engine, actor, projectId), draft = at(now.screen, "plan") as Draft;
  const approvedResult = good(await run(projectId, { kind: "approve_plan", idempotencyKey: key(), expectedRevision: now.revision, approval: approvalFor(draft) }), "approve");
  const directions = at(approvedResult.screen, "status.plan.directions") as { directionId: string }[];
  const promo = good(await run(projectId, { kind: "quote_promo", idempotencyKey: key(), expectedRevision: approvedResult.revision, directionId: directions[0]?.directionId }), "quote_promo");
  for (const entry of log) {
    const replay = await engine.execute(actor, { projectId: entry.target }, entry.command);
    assert.ok(replay.ok && replay.replayed, `${String(entry.command.kind)} replays`);
    assert.equal(canonicalJson(replay.screen), canonicalJson((entry.result as Extract<StudioResult, { ok: true }>).screen), `${String(entry.command.kind)} returns the same screen`);
  }
  const before = (await current(engine, actor, projectId)).revision;
  const conflict = bad(await engine.execute(actor, { projectId }, { kind: "quote_promo", idempotencyKey: log[log.length - 1]?.command.idempotencyKey as string, expectedRevision: promo.revision, directionId: directions[1]?.directionId }), "IDEMPOTENCY_CONFLICT");
  assert.equal(conflict.revision, before, "a conflict changes nothing");
  assert.equal((await current(engine, actor, projectId)).revision, before);
});

test("revision: a stale expected revision returns the current screen, is not stored, and the same key works with the right revision", async () => {
  const { engine } = engineFor(), actor = actorFor(), { projectId, revision } = await create(engine);
  const idempotencyKey = key();
  const stale = bad(await engine.execute(actor, { projectId }, { kind: "start_director", idempotencyKey, expectedRevision: revision + 5, briefRevision: 1 }), "STALE_REVISION");
  assert.equal(stale.revision, revision);
  assert.equal(stale.screen?.screenId, "ST-03", "the current screen comes back so the client can re-sync");
  const retried = good(await engine.execute(actor, { projectId }, { kind: "start_director", idempotencyKey, expectedRevision: revision, briefRevision: 1 }), "retry with the right revision");
  assert.equal(retried.revision, revision + 1);
});

test("concurrency: 100 interleaved commands in one process leave the store consistent", async () => {
  const store = createMemoryStudioStore(), engine = createStudioEngine({ store }), actor = actorFor();
  const keys = Array.from({ length: 50 }, () => key());
  const jobs: Promise<StudioResult>[] = [];
  for (const idempotencyKey of keys) jobs.push(engine.execute(actor, { projectId: null }, { kind: "save_brief", idempotencyKey, expectedRevision: 0, brief: guided() }));
  for (const idempotencyKey of keys.slice(0, 25)) jobs.push(engine.execute(actor, { projectId: null }, { kind: "save_brief", idempotencyKey, expectedRevision: 0, brief: guided() }));
  for (const idempotencyKey of keys.slice(0, 25)) jobs.push(engine.execute(actor, { projectId: null }, { kind: "save_brief", idempotencyKey, expectedRevision: 0, brief: guided({ motif: "different body" }) }));
  const results = await Promise.all(jobs);
  assert.equal(results.length, 100);
  // Replays and conflicts raced their own creations, so each is either the stored result or a conflict, never a second project.
  const created = results.slice(0, 50);
  assert.ok(created.every(result => result.ok && result.revision === 1), "every creation succeeded at revision 1");
  const ids = created.map(result => (result.ok ? result.projectId : ""));
  assert.equal(new Set(ids).size, 50, "fifty distinct projects");
  for (const result of results.slice(50)) assert.ok(result.ok ? ids.includes(result.projectId) : result.code === "IDEMPOTENCY_CONFLICT", "a racing replay names the original project; a different body conflicts");
  for (const id of ids) { const read = await engine.screen(actor, id); assert.ok(read.ok && read.revision === 1, "no project was written twice"); }

  // Twenty presses on one project with the same expected revision: exactly one commits, the rest see a stale revision.
  const { projectId, revision } = await create(engine);
  const racers = await Promise.all(Array.from({ length: 20 }, () => engine.execute(actor, { projectId }, { kind: "start_director", idempotencyKey: key(), expectedRevision: revision, briefRevision: 1 })));
  assert.equal(racers.filter(result => result.ok && result.revision === revision + 1).length, 1, "one winner");
  assert.equal(racers.filter(result => !result.ok && result.code === "STALE_REVISION").length, 19, "the rest are stale");
  assert.equal((await current(engine, actor, projectId)).revision, revision + 1);
});

// ---------- the request boundary ----------

test("request boundary: an unknown field, a malformed key, a client-sent storefront or owner, an unknown kind or a bad scope never reaches a handler", async () => {
  const { engine } = engineFor(), actor = actorFor(), { projectId, revision } = await create(engine);
  const base = { kind: "start_director", idempotencyKey: key(), expectedRevision: revision, briefRevision: 1 };
  for (const [label, command] of [
    ["extra field", { ...base, price: 1 }], ["storefront", { ...base, storefrontId: "memeskins" }], ["owner", { ...base, ownerKey: "owner-bbbbbbbb" }], ["eligibility", { ...base, canAuthorize: true }],
    ["short key", { ...base, idempotencyKey: "short" }], ["key with a separator", { ...base, idempotencyKey: "abc:defghijk" }], ["unknown kind", { ...base, kind: "refund" }], ["no kind", {}], ["null", null],
  ] as const) bad(await engine.execute(actor, { projectId }, command), "INVALID_COMMAND", label);
  assert.equal((await current(engine, actor, projectId)).revision, revision);
  bad(await engine.execute({ scope: { storefrontId: "Bad Brand", ownerKey: "x" }, signedIn: true }, { projectId }, base), "NOT_FOUND", "malformed scope");
  bad(await engine.execute(actor, { projectId: null }, base), "NOT_FOUND", "project command with no project");
  bad(await engine.execute(actor, { projectId: "mp-not-there" }, base), "NOT_FOUND", "unknown project");
  bad(await engine.execute(actor, { projectId }, { kind: "advance", idempotencyKey: key(), operationId: "op-unknown" }), "NOT_FOUND", "unknown operation");
});

test("request boundary: commands that belong to later steps are refused plainly and change nothing", async () => {
  const { engine } = engineFor(), actor = actorFor(), flow = await approved(engine, actor), shown = good(await quoted(engine, actor, flow), "quote");
  // authorize_bundle and select_version are SM2a (studio-engine-concepts.test.ts); the refinement and final commands still belong to SM2b.
  const result = bad(await engine.execute(actor, { projectId: flow.projectId }, { kind: "quote_final", idempotencyKey: key(), expectedRevision: shown.revision, sourceVersionId: "mock-version-concept-1", tier: "standard" }), "WRONG_STAGE", "quote_final before SM2b");
  assert.equal(result.revision, shown.revision);
  bad(await engine.execute(actor, { projectId: flow.projectId }, { kind: "skip_refinement", idempotencyKey: key(), expectedRevision: shown.revision, slot: 1 }), "WRONG_STAGE", "skip_refinement before SM2b");
  assert.equal(customerCodeFor("WRONG_STAGE"), null); assert.equal(customerCodeFor("PLAN_STALE"), "PLAN_STALE"); assert.equal(customerCodeFor("PROMO_ALREADY_USED"), "PROMO_ALREADY_USED");
});

test("clock: the engine reads no clock; the approval time is the injected one", async () => {
  const store = createMemoryStudioStore(), engine = createStudioEngine({ store, clock: { nowIso: () => "2031-05-06T07:08:09.000Z" } });
  const flow = await approved(engine);
  const view = await engine.screen(actorFor(), flow.projectId, "director_review");
  assert.ok(view.ok);
  assert.equal(at(view.screen, "plan.approvedAt"), "2031-05-06T07:08:09.000Z");
  assert.throws(() => createStudioEngine({ scenarioId: "no-such-scenario" }), /Unknown scenario/);
});

// ---------- static and projection checks (last, so they see every screen the tests produced) ----------

test("static: the engine files exist, import no database, commerce, identity or provider code, and use no clock, randomness or timer", () => {
  assert.ok(existsSync(ENGINE_DIR));
  const files = readdirSync(ENGINE_DIR).filter(name => name.endsWith(".ts"));
  for (const expected of ["store", "memory-store", "idempotency", "commands", "brief", "director", "plan", "offers", "promo", "quote", "projection"]) assert.ok(files.includes(`${expected}.ts`), `${expected}.ts`);
  const forbidden = /\bMath\.random\b|\bDate\.now\b|\bnew Date\s*\(|\bsetTimeout\b|\bsetInterval\b|\brandomUUID\b|\brandomBytes\b|@vynvori\/(db|commerce)|auth-runtime|medusa|\bfetch\s*\(|SYNTHETIC_/;
  for (const name of files) assert.ok(!forbidden.test(readFileSync(join(ENGINE_DIR, name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")), `${name} is deterministic, isolated and reads no synthetic amount`);
});

test("projection: every screen the engine produced parses with the strict schema, leaks no internal field, shows no money and no provider wording", () => {
  assert.ok(seen.length > 60, `${seen.length} screens checked`);
  const strings = (value: unknown, out: string[] = []): string[] => {
    if (typeof value === "string") out.push(value); else if (Array.isArray(value)) value.forEach(item => strings(item, out)); else if (value && typeof value === "object") Object.values(value).forEach(item => strings(item, out));
    return out;
  };
  const PROVIDER = /vendor|invoice|provider id|provider job|providerjob|\bcost\b/i, MONEY = /[$€£¥]|\b(USD|AUD|EUR|GBP|BDT|CAD)\b/;
  for (const { where, screen } of seen) {
    assert.ok(StudioScreenV1Schema.safeParse(screen).success, `${where} parses`);
    assert.deepEqual(findLeakedInternalFields(screen), [], `${where} leaks nothing`);
    for (const text of strings(screen)) { assert.ok(!PROVIDER.test(text), `${where}: provider wording in "${text}"`); assert.ok(!MONEY.test(text), `${where}: money in "${text}"`); }
    assert.ok(!/"\w*(percent|progress)\w*"/i.test(JSON.stringify(screen)), `${where} has no progress percentage`);
  }
});
