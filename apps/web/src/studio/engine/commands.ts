// The StudioPort and the mock engine behind it (ADR-0026 D1 to D4).
//
// One pipeline runs every command: parse strictly, hash canonically, replay or conflict by Idempotency-Key, check the expected revision,
// run one handler, project the new screen, and commit project + idempotency entry + claim atomically. A business rejection is stored under
// its key (a later top-up never makes an old press authorize; a new press needs a new key). A stale revision, an unknown project and a bad
// request are not business decisions and are not stored. The engine has no clock of its own: time is an injected value, and the
// simulation moves only on the explicit `advance` command.
//
// SM1 handles brief, Director, plan approval, the offer, the promo, the bundle quote and `advance` for the Director job and the promo. SM2a adds
// authorize_bundle, select_version and `advance` for the three concept slots. SM2b adds the two included refinements, the separately quoted final,
// closure, Use, Save, the quoted revision, customer cases and `advance` for refinements and finals; with it every command of the schema is built.
import type { QuoteViewV3 } from "@vynvori/contracts";
import { studioScope, type StudioScope } from "../scope";
import { createMemoryStudioStore } from "./memory-store";
import { MockStudioCommandSchema, type MockStudioCommand } from "../types";
import { SCENARIOS, type Scenario } from "../fixtures/scenarios";
import { saveBrief } from "./brief";
import { advanceDirector, approvePlan, startDirector } from "./director";
import { canonicalJson, deterministicId, replayDecision, requestHash } from "./idempotency";
import { authorizePromo, quotePromo } from "./promo";
import { authorizeBundle } from "./post/authorize";
import { openCase } from "./post/cases";
import { advanceFinal, authorizeFinal, quoteFinal, requestQuotedRevision } from "./post/final";
import { saveVersion, chooseVersion } from "./post/history";
import { advanceOperation } from "./post/outcomes";
import { advanceRefinement, authorizeRefinement, restoreRefinement, skipRefinement } from "./post/refinements";
import { applyRevocation } from "./post/revocation";
import { selectVersion } from "./post/select";
import { customerCodeFor, entryScreen, projectScreen } from "./projection";
import { promoQuoteView, quoteBundle, scenarioById, LATE_REVOCATION_SCENARIOS, environmentFor } from "./quote";
import {
  reject, type Capability, type CapabilityField, type Clock, type CommitInput, type EngineContext, type EngineFailureCode, type Outcome, type ProjectRecord, type ScreenView,
  type SimulationPatch, type StudioResult, type StudioStorePort,
} from "./store";
import type { SampleWalletKind } from "../fixtures/sample-quotes";
import type { StudioScreenV1 } from "@vynvori/contracts";

/** Who is acting. The scope comes from the server (brand + opaque session), never from a request; `signedIn` is the simulated identity state. */
export type StudioActor = Readonly<{ scope: StudioScope; signedIn: boolean }>;
export type ProjectTarget = Readonly<{ projectId: string | null }>;

/** The mock-only controls a scenario needs between commands: a revocation, a price-policy change, a rights change, a top-up. Not a customer command. */
export type SimulationChange = Readonly<{
  capability?: Readonly<Partial<Record<CapabilityField, Capability>>>; rightsEligible?: boolean; pricePolicyVersion?: string; wallet?: SampleWalletKind;
  /** Apply the scenario's own revocation (CF-03): its `capability` is the state AFTER the revocation. */
  applyScenarioRevocation?: boolean;
}>;

export interface StudioPort {
  execute(actor: StudioActor, target: ProjectTarget, command: unknown): Promise<StudioResult>;
  /** Read-only: builds the current screen, optionally an earlier read-only view. Starts nothing, advances nothing. */
  screen(actor: StudioActor, projectId: string, view?: ScreenView): Promise<StudioResult>;
  entry(which?: "entry" | "guided" | "free"): StudioScreenV1;
  /** The promo quote the customer was shown, for the consent step. Null when none exists. */
  promoQuote(actor: StudioActor, projectId: string): Promise<QuoteViewV3 | null>;
}

export interface StudioEngine extends StudioPort {
  readonly scenarioId: string | null;
  simulate(actor: StudioActor, projectId: string, change: SimulationChange): Promise<StudioResult>;
}

/** `scenario` lets a test pass a catalogue entry with one scripted change (for example a promo that fails with a verified zero charge); it wins over `scenarioId`. */
export type StudioEngineOptions = Readonly<{ store?: StudioStorePort; clock?: Clock; scenarioId?: string | null; scenario?: Scenario }>;

/** The clock used when a caller injects none: one fixed marker instant, so a replay is byte-identical. */
export const FIXED_CLOCK: Clock = Object.freeze({ nowIso: () => "2000-01-01T00:00:00.000Z" });

/** Commands the engine implements. Every kind of the command schema is built; a kind outside this list is refused as not built. */
const BUILT_KINDS: ReadonlySet<string> = new Set([
  "save_brief", "start_director", "approve_plan", "quote_promo", "authorize_promo", "quote_bundle", "advance", "authorize_bundle", "select_version",
  "authorize_refinement", "skip_refinement", "restore_refinement", "quote_final", "authorize_final", "use_version", "save_version", "request_quoted_revision", "open_case",
]);
const RETRIES = 4;

export function createStudioEngine(options: StudioEngineOptions = {}): StudioEngine {
  const store = options.store ?? createMemoryStudioStore(), clock = options.clock ?? FIXED_CLOCK, scenarioId = options.scenario?.id ?? options.scenarioId ?? null;
  if (scenarioId !== null && !SCENARIOS.some(item => item.id === scenarioId)) throw new Error(`Unknown scenario ${scenarioId}`);
  const scenario = options.scenario ?? scenarioById(scenarioId);

  const context = async (actor: StudioActor): Promise<EngineContext> => ({ scope: actor.scope, signedIn: actor.signedIn, scenario, clock, claims: await store.listClaims(actor.scope) });
  const validScope = (actor: StudioActor): boolean => { try { studioScope(actor.scope.storefrontId, actor.scope.ownerKey); return true; } catch { return false; } };

  const failure = (code: EngineFailureCode, message: string, projectId: string | null, revision: number | null, screen: StudioScreenV1 | null, replayed = false): StudioResult =>
    ({ ok: false, replayed, code, message, projectId, revision, screen });

  /** The current screen for a failure that is not stored, so the client can re-sync. */
  const currentScreen = async (ctx: EngineContext, record: ProjectRecord | null): Promise<StudioScreenV1 | null> => (record ? projectScreen(ctx, record) : null);

  function run(ctx: EngineContext, command: MockStudioCommand, record: ProjectRecord | null, newProjectId: string): Outcome {
    if (!BUILT_KINDS.has(command.kind)) return reject("WRONG_STAGE", "This action is not built yet in this simulation.");
    if (command.kind === "save_brief") return saveBrief(ctx, record, newProjectId, command.brief);
    if (!record) return reject("NOT_FOUND", "Unknown project.");
    switch (command.kind) {
      case "start_director": return startDirector(ctx, record, command);
      case "approve_plan": return approvePlan(ctx, record, command.approval);
      case "quote_promo": return quotePromo(ctx, record, { directionId: command.directionId });
      case "authorize_promo": return authorizePromo(ctx, record, { quoteId: command.quoteId });
      case "quote_bundle": return quoteBundle(ctx, record, { approvedPlanVersionId: command.approvedPlanVersionId, directionIds: command.directionIds });
      case "authorize_bundle": return authorizeBundle(ctx, record, { quoteId: command.quoteId });
      case "select_version": return selectVersion(ctx, record, { versionId: command.versionId });
      case "authorize_refinement": return authorizeRefinement(ctx, record, { slot: command.slot, intent: command.intent, consentId: command.consentId });
      case "skip_refinement": return skipRefinement(ctx, record, { slot: command.slot });
      case "restore_refinement": return restoreRefinement(ctx, record, { slot: command.slot });
      case "quote_final": return quoteFinal(ctx, record, { sourceVersionId: command.sourceVersionId, tier: command.tier });
      case "authorize_final": return authorizeFinal(ctx, record, { quoteId: command.quoteId });
      case "use_version": return chooseVersion(ctx, record, { versionId: command.versionId });
      case "save_version": return saveVersion(ctx, record, { versionId: command.versionId });
      case "request_quoted_revision": return requestQuotedRevision(ctx, record, { versionId: command.versionId });
      case "open_case": return openCase(ctx, record, { caseKind: command.caseKind, versionId: command.versionId });
      case "advance": {
        if (record.director?.jobId === command.operationId) return advanceDirector(record);
        const operation = record.operations[command.operationId];
        if (operation?.kind === "refinement") return advanceRefinement(ctx, record, operation);
        if (operation?.kind === "final") return advanceFinal(ctx, record, operation);
        return advanceOperation(ctx, record, command.operationId);
      }
      default: return reject("WRONG_STAGE", "This action is not built yet in this simulation.");
    }
  }

  async function execute(actor: StudioActor, target: ProjectTarget, raw: unknown): Promise<StudioResult> {
    if (!validScope(actor)) return failure("NOT_FOUND", "Unknown project.", null, null, null);
    const parsed = MockStudioCommandSchema.safeParse(raw);
    if (!parsed.success) return failure("INVALID_COMMAND", "The request is not valid.", null, null, null);
    const command = parsed.data, scope = actor.scope;
    if (command.kind !== "save_brief" && target.projectId === null) return failure("NOT_FOUND", "Unknown project.", null, null, null);
    if (command.kind === "save_brief" && target.projectId === null && command.expectedRevision !== 0) return failure("STALE_REVISION", "A new project starts at revision 0.", null, 0, null);
    const hash = requestHash(command.kind, target.projectId, command as unknown as Record<string, unknown>);
    const newProjectId = target.projectId ?? deterministicId("mp", scope.storefrontId, scope.ownerKey, command.kind, command.idempotencyKey);
    let last: ProjectRecord | null = null;

    for (let attempt = 0; attempt < RETRIES; attempt += 1) {
      const decision = replayDecision(await store.getIdempotency(scope, command.kind, command.idempotencyKey), hash);
      if (decision.kind === "replay") return { ...decision.entry.result, replayed: true };
      const ctx = await context(actor), record = await store.getProject(scope, newProjectId);
      last = record;
      if (decision.kind === "conflict") return failure("IDEMPOTENCY_CONFLICT", "That Idempotency-Key was used for a different request.", record?.projectId ?? null, record?.revision ?? null, await currentScreen(ctx, record));
      if (target.projectId !== null && !record) return failure("NOT_FOUND", "Unknown project.", null, null, null);
      if (target.projectId === null && record) return failure("IDEMPOTENCY_CONFLICT", "That request was already used.", null, null, null);
      const revision = record?.revision ?? 0;
      if ("expectedRevision" in command && command.expectedRevision !== revision) {
        return failure("STALE_REVISION", "The project changed. Here is the current state.", record?.projectId ?? null, record?.revision ?? null, await currentScreen(ctx, record));
      }

      const outcome = run(ctx, command, record, newProjectId);
      let entry: CommitInput["entry"], projectWrite: CommitInput["project"], claim: CommitInput["claim"];
      if (outcome.kind === "reject") {
        if (outcome.code === "NOT_FOUND") return failure("NOT_FOUND", outcome.message, null, null, null);
        const screen = record ? projectScreen(ctx, record, { errorCode: customerCodeFor(outcome.code) }) : null;
        entry = { requestHash: hash, result: failure(outcome.code, outcome.message, record?.projectId ?? null, record?.revision ?? null, screen) };
        projectWrite = record ? { kind: "assert", projectId: record.projectId, expectedRevision: record.revision } : { kind: "none" };
      } else {
        const changed = outcome.record !== record;
        const next: ProjectRecord = changed ? { ...outcome.record, revision: revision + 1 } : outcome.record;
        // The screen shows the state AFTER this command, including the claim it just took or settled.
        const claims = outcome.claim?.kind === "insert" ? [...ctx.claims, outcome.claim.claim]
          : outcome.claim?.kind === "update" ? ctx.claims.map(item => (item.claimId === outcome.claim?.claim.claimId ? outcome.claim.claim : item)) : ctx.claims;
        const screen = projectScreen({ ...ctx, claims }, next, outcome.view ? { view: outcome.view } : {});
        entry = { requestHash: hash, result: { ok: true, replayed: false, projectId: next.projectId, revision: next.revision, screen } };
        projectWrite = !changed && record ? { kind: "assert", projectId: record.projectId, expectedRevision: record.revision } : record ? { kind: "swap", record: next, expectedRevision: record.revision } : { kind: "create", record: next };
        claim = outcome.claim;
      }
      const committed = await store.commit({ scope, commandKind: command.kind, idempotencyKey: command.idempotencyKey, entry, project: projectWrite, ...(claim ? { claim } : {}) });
      if (committed.ok) return entry.result;
      // Another command committed first. Read again: the replay, the stale revision or the taken claim now decides.
    }
    const ctx = await context(actor);
    return failure("STALE_REVISION", "The project changed. Here is the current state.", last?.projectId ?? null, last?.revision ?? null, await currentScreen(ctx, last));
  }

  return {
    scenarioId,
    execute,
    entry: which => entryScreen(which),
    async screen(actor, projectId, view) {
      if (!validScope(actor)) return failure("NOT_FOUND", "Unknown project.", null, null, null);
      const record = await store.getProject(actor.scope, projectId);
      if (!record || !record.brief) return failure("NOT_FOUND", "Unknown project.", null, null, null);
      const ctx = await context(actor);
      return { ok: true, replayed: false, projectId: record.projectId, revision: record.revision, screen: projectScreen(ctx, record, view ? { view } : {}) };
    },
    async promoQuote(actor, projectId) {
      if (!validScope(actor)) return null;
      const record = await store.getProject(actor.scope, projectId);
      if (!record) return null;
      return promoQuoteView(actor.scope, record, environmentFor(record, scenario));
    },
    async simulate(actor, projectId, change) {
      if (!validScope(actor)) return failure("NOT_FOUND", "Unknown project.", null, null, null);
      const record = await store.getProject(actor.scope, projectId);
      if (!record) return failure("NOT_FOUND", "Unknown project.", null, null, null);
      const ctx = await context(actor), previous = record.simulation;
      const revoked: Partial<Record<CapabilityField, Capability>> = {};
      if (change.applyScenarioRevocation && scenario && LATE_REVOCATION_SCENARIOS.has(scenario.id)) {
        for (const [field, value] of Object.entries(scenario.capability)) if (value === "available" || value === "unavailable" || value === "under_review") revoked[field as CapabilityField] = value;
      }
      const simulation: SimulationPatch = {
        capability: { ...previous.capability, ...revoked, ...(change.capability ?? {}) }, rightsEligible: change.rightsEligible ?? previous.rightsEligible,
        pricePolicyVersion: change.pricePolicyVersion ?? previous.pricePolicyVersion, wallet: change.wallet ?? previous.wallet,
      };
      // A route lost after purchase opens one case and nothing else: work, entitlements and holds stay, and nothing expires or is forfeited.
      const changed: ProjectRecord = { ...record, simulation };
      const next: ProjectRecord = { ...applyRevocation(changed, environmentFor(record, scenario), environmentFor(changed, scenario)), revision: record.revision + 1 };
      const screen = projectScreen(ctx, next);
      const entry = { requestHash: "simulation", result: { ok: true as const, replayed: false, projectId, revision: next.revision, screen } };
      const key = deterministicId("sim", projectId, String(record.revision), canonicalJson(change));
      const committed = await store.commit({ scope: actor.scope, commandKind: "simulate", idempotencyKey: key, entry, project: { kind: "swap", record: next, expectedRevision: record.revision } });
      return committed.ok ? entry.result : failure("STALE_REVISION", "The project changed. Here is the current state.", projectId, record.revision, await currentScreen(ctx, record));
    },
  };
}
