import "server-only";
// The only door to the M6a mock Studio engine (ADR-0026 D0 to D3, step SM3a), in the style of composition-runtime.ts.
//
// Closed by default. The switch (studio/settings.ts) is read once per process from the environment and the deploy's brand. While it is
// closed, every operation answers the uniform 404 before it reads a header, a cookie or a body: no engine, store or session registry is
// even created, and no cookie is set. A closed deploy is unchanged.
//
// While it is open, every route runs in this order: request guard (origin, Sec-Fetch-Site, CSRF, content type, size, Idempotency-Key, query)
// -> session (the mock's own opaque capability; no session = the uniform 404) -> engine. The scope is { storefrontId of this deploy,
// ownerKey of the session }: neither ever comes from a header, a body, a query or a path. GET routes call only the engine's read paths and
// start nothing. Nothing here logs.
//
// SM3b adds the post-authorization routes on the same boundary: bundle authorize, the two included refinements (authorize, skip, restore),
// select and use of a version, the final quote and authorize, customer cases, the read of one case and one operation, and the mock-only
// `advance`. A path segment that names a slot or a version becomes a command field; the body may not name it as well. The status route also
// accepts the read-only finish views. Every one of them is closed, guarded, owner-scoped and idempotent exactly like the SM3a routes.
//
// The mock imports no identity, database, commerce, Medusa, provider or storage code (tests/studio-isolation.test.ts follows the import
// closure of this file). State is per process; the mock is local and CI only.
import { activeBrand } from "../brands";
import { studioMockSettings } from "../studio/settings";
import { studioScope, type StudioScope } from "../studio/scope";
import { SCENARIOS } from "../studio/fixtures/scenarios";
import { createStudioEngine, type StudioActor, type StudioEngine } from "../studio/engine/commands";
import { createMemoryStudioStore } from "../studio/engine/memory-store";
import type { Clock, StudioStorePort } from "../studio/engine/store";
import { MockStudioCommandSchema } from "../studio/types";
import { commandFrom, guardMutation, guardRead, idempotencyKeyOf, queryOf, readCookie, readJsonObject, StudioGuardError } from "../studio/server/guard";
import { engineResponse, guardFailure, jsonResponse, notFound, unavailable } from "../studio/server/respond";
import {
  clearCookieHeader, createMockSessionRegistry, CAPABILITY_PATTERN, isKnownScenarioId, newCapability, SessionActionSchema, setCookieHeader, STUDIO_MOCK_COOKIES,
  type MintedSession, type MockSession, type MockSessionRegistry,
} from "../studio/server/session";

type Env = Readonly<Record<string, string | undefined>>;
type BrandLike = Readonly<{ id: string; seo: Readonly<{ launchApproved: boolean }> }>;

export const STUDIO_MOCK_OPERATIONS = [
  "config", "session", "createDraft", "saveBrief", "status", "directorPlans", "planApproval", "offers", "promoQuote", "promoAuthorize", "bundleQuote",
  // SM3b
  "bundleAuthorize", "refinementAuthorize", "refinementSkip", "refinementRestore", "versionSelect", "versionUse", "finalQuote", "finalAuthorize",
  "openCase", "caseView", "operationView", "advance",
] as const;
export type StudioMockOperation = (typeof STUDIO_MOCK_OPERATIONS)[number];

/** The engine command each mutating project route runs. The route decides the kind; the body never does. */
const PROJECT_COMMANDS = Object.freeze({
  saveBrief: "save_brief", directorPlans: "start_director", planApproval: "approve_plan", promoQuote: "quote_promo", promoAuthorize: "authorize_promo", bundleQuote: "quote_bundle",
  // SM3b. `advance` is mock-only: it moves one named operation of this owner's project one step along its script.
  bundleAuthorize: "authorize_bundle", finalQuote: "quote_final", finalAuthorize: "authorize_final", openCase: "open_case", advance: "advance",
} as const);
type ProjectCommandOperation = keyof typeof PROJECT_COMMANDS;

/** SM3b: the mutating routes whose path names a slot or a version. The path decides that field; the body may not name it. */
const PATH_COMMANDS = Object.freeze({
  refinementAuthorize: { kind: "authorize_refinement", field: "slot" }, refinementSkip: { kind: "skip_refinement", field: "slot" },
  refinementRestore: { kind: "restore_refinement", field: "slot" }, versionSelect: { kind: "select_version", field: "versionId" },
  versionUse: { kind: "use_version", field: "versionId" },
} as const);
type PathCommandOperation = keyof typeof PATH_COMMANDS;

/** Same shape as a record id in studio/scope.ts. Anything else cannot name a project and is the uniform 404. */
const PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,96}$/;
const STATUS_VIEWS = ["brief_review", "director_review", "concepts", "refinement_1", "refinement_2", "final", "history"] as const;
/** The two included refinement slots. Any other path segment cannot name a slot and is the uniform 404. */
const SLOT_SEGMENTS: Readonly<Record<string, 1 | 2>> = Object.freeze({ "1": 1, "2": 2 });

export type StudioMockRuntime = Readonly<{
  open: boolean;
  handle(operation: StudioMockOperation, request: Request, params?: Readonly<Record<string, string>>): Promise<Response>;
  /** Server-side only (tests and the later page loader): the actor a request's mock session names, or null. Never reachable over HTTP. */
  actorOf(request: Request): StudioActor | null;
  /** Server-side only: the engine for a scenario. Every engine shares the runtime's one store. */
  engineFor(scenarioId: string | null): StudioEngine;
}>;

export type StudioMockRuntimeOptions = Readonly<{ store?: StudioStorePort; clock?: Clock }>;

const CLOSED: StudioMockRuntime = Object.freeze({
  open: false,
  handle: async () => notFound(),
  actorOf: () => null,
  engineFor: () => { throw new Error("The Studio simulation is closed"); },
});

export function createStudioMockRuntime(env: Env, brand: BrandLike, options: StudioMockRuntimeOptions = {}): StudioMockRuntime {
  const settings = studioMockSettings(env, brand);
  if (!settings.open) return CLOSED;
  const storefrontId = settings.storefrontId;
  const store = options.store ?? createMemoryStudioStore(), sessions: MockSessionRegistry = createMockSessionRegistry(storefrontId);
  const engines = new Map<string, StudioEngine>();

  function engineFor(scenarioId: string | null): StudioEngine {
    if (scenarioId !== null && !isKnownScenarioId(scenarioId)) throw new Error("Unknown scenario");
    const name = scenarioId ?? "";
    let engine = engines.get(name);
    if (!engine) {
      engine = createStudioEngine({ store, scenarioId, ...(options.clock ? { clock: options.clock } : {}) });
      engines.set(name, engine);
    }
    return engine;
  }

  const scopeOf = (session: MockSession): StudioScope => studioScope(storefrontId, session.ownerKey);
  const actorFor = (session: MockSession): StudioActor => Object.freeze({ scope: scopeOf(session), signedIn: session.signedIn });
  const sessionOf = (request: Request): Readonly<{ capability: string | null; session: MockSession | null }> => {
    const capability = readCookie(request, STUDIO_MOCK_COOKIES.session);
    return { capability, session: sessions.resolve(capability) };
  };
  const projectIdOf = (params: Readonly<Record<string, string>>): string | null => {
    const id = params.id;
    return typeof id === "string" && PROJECT_ID_PATTERN.test(id) ? id : null;
  };
  const sessionView = (session: MockSession | null) => ({ present: session !== null, signedIn: session?.signedIn ?? false, scenarioId: session?.scenarioId ?? null });

  /** GET /api/v1/studio/config: the entry screen, the simulated session state, the catalogue of scenarios and the CSRF token. Starts nothing. */
  function config(request: Request): Response {
    guardRead(request);
    queryOf(request);
    const existing = readCookie(request, STUDIO_MOCK_COOKIES.csrf), { session } = sessionOf(request);
    // Re-use a well-formed token so two tabs keep working; otherwise mint one. Same-origin script reads it, as with /api/auth/csrf.
    const csrfToken = existing !== null && CAPABILITY_PATTERN.test(existing) ? existing : newCapability();
    return jsonResponse({
      schemaVersion: "mock-studio.config.v1", simulation: true, storefrontId, session: sessionView(session),
      scenarios: SCENARIOS.map(scenario => scenario.id), screen: engineFor(session?.scenarioId ?? null).entry("entry"), csrfToken,
    }, 200, existing === csrfToken ? [] : [setCookieHeader(STUDIO_MOCK_COOKIES.csrf, csrfToken)]);
  }

  /** POST /api/v1/studio/config/session: start (choose a scenario), Sign in (simulation), sign out. */
  async function session(request: Request): Promise<Response> {
    guardMutation(request);
    queryOf(request);
    const parsed = SessionActionSchema.safeParse(await readJsonObject(request));
    if (!parsed.success) throw new StudioGuardError("INVALID_REQUEST");
    const action = parsed.data, current = sessionOf(request);
    if (action.action === "sign_out") {
      sessions.revoke(current.capability);
      return jsonResponse({ session: sessionView(null) }, 200, [clearCookieHeader(STUDIO_MOCK_COOKIES.session)]);
    }
    let minted: MintedSession;
    if (action.action === "start") {
      if (action.scenarioId !== null && !isKnownScenarioId(action.scenarioId)) throw new StudioGuardError("INVALID_REQUEST");
      sessions.revoke(current.capability);
      minted = sessions.mint({ signedIn: false, scenarioId: action.scenarioId });
    } else {
      // Sign in keeps the owner and the scenario and rotates the capability, so a value seen before sign-in is dead after it.
      sessions.revoke(current.capability);
      minted = current.session
        ? sessions.mint({ signedIn: true, scenarioId: current.session.scenarioId, ownerKey: current.session.ownerKey })
        : sessions.mint({ signedIn: true, scenarioId: null });
    }
    return jsonResponse({ session: sessionView(minted.session) }, 200, [setCookieHeader(STUDIO_MOCK_COOKIES.session, minted.capability)]);
  }

  /** POST /api/v1/studio/drafts: save a first brief as a new project. With no session, a guest session is started for this request. */
  async function createDraft(request: Request): Promise<Response> {
    guardMutation(request);
    queryOf(request);
    const key = idempotencyKeyOf(request), command = commandFrom("save_brief", key, await readJsonObject(request));
    // Validate before a guest session is minted, so a malformed request never adds a session.
    if (!MockStudioCommandSchema.safeParse(command).success) return engineResponse({ ok: false, replayed: false, code: "INVALID_COMMAND", message: "", projectId: null, revision: null, screen: null });
    const current = sessionOf(request), minted = current.session ? null : sessions.mint({ signedIn: false, scenarioId: null });
    const owner = (minted?.session ?? current.session)!;
    const result = await engineFor(owner.scenarioId).execute(actorFor(owner), { projectId: null }, command);
    return engineResponse(result, 201, minted ? [setCookieHeader(STUDIO_MOCK_COOKIES.session, minted.capability)] : []);
  }

  /** The mutating project routes: guard, then session and project id (else the uniform 404), then one engine command. */
  async function projectCommand(operation: ProjectCommandOperation, request: Request, params: Readonly<Record<string, string>>): Promise<Response> {
    guardMutation(request);
    queryOf(request);
    const key = idempotencyKeyOf(request), command = commandFrom(PROJECT_COMMANDS[operation], key, await readJsonObject(request));
    const { session } = sessionOf(request), projectId = projectIdOf(params);
    if (!session || !projectId) return notFound();
    return engineResponse(await engineFor(session.scenarioId).execute(actorFor(session), { projectId }, command));
  }

  /** The slot or version a path segment names, or null when the segment cannot name one (the uniform 404). */
  const pathValueOf = (field: "slot" | "versionId", params: Readonly<Record<string, string>>): 1 | 2 | string | null => {
    if (field === "slot") return typeof params.slot === "string" && Object.hasOwn(SLOT_SEGMENTS, params.slot) ? SLOT_SEGMENTS[params.slot]! : null;
    return typeof params.version === "string" && PROJECT_ID_PATTERN.test(params.version) ? params.version : null;
  };

  /**
   * SM3b: a mutating project route whose path names a slot or a version. The guard and the body checks run first (none of them depends on
   * whether the project, slot or version exists); a body that names the path's field itself is refused, so the path is the only source.
   */
  async function pathCommand(operation: PathCommandOperation, request: Request, params: Readonly<Record<string, string>>): Promise<Response> {
    guardMutation(request);
    queryOf(request);
    const { kind, field } = PATH_COMMANDS[operation], key = idempotencyKeyOf(request), body = await readJsonObject(request);
    if (Object.hasOwn(body, field)) throw new StudioGuardError("INVALID_REQUEST");
    const value = pathValueOf(field, params), { session } = sessionOf(request), projectId = projectIdOf(params);
    if (!session || !projectId || value === null) return notFound();
    const command = commandFrom(kind, key, { ...body, [field]: value });
    return engineResponse(await engineFor(session.scenarioId).execute(actorFor(session), { projectId }, command));
  }

  /**
   * SM3b: GET one customer case or one operation of the owner's project. Read-only: it builds the current screen and returns only the item's
   * customer-safe projection (SupportCaseViewV1; PublicOperationV3 or the refinement slot that names it). An unknown item is the uniform 404.
   */
  async function readItem(operation: "caseView" | "operationView", request: Request, params: Readonly<Record<string, string>>): Promise<Response> {
    guardRead(request);
    queryOf(request);
    const raw = operation === "caseView" ? params.caseId : params.opId, itemId = typeof raw === "string" && PROJECT_ID_PATTERN.test(raw) ? raw : null;
    const { session } = sessionOf(request), projectId = projectIdOf(params);
    if (!session || !projectId || !itemId) return notFound();
    const result = await engineFor(session.scenarioId).screen(actorFor(session), projectId);
    if (!result.ok) return engineResponse(result);
    const base = { projectId: result.projectId, revision: result.revision };
    if (operation === "caseView") {
      const found = result.screen.supportCases.find(item => item.caseId === itemId);
      return found ? jsonResponse({ ...base, case: found }) : notFound();
    }
    const status = result.screen.status;
    const found = status?.customerOperations.find(item => item.operationId === itemId) ?? null;
    const slot = status?.refinements.find(item => "operationId" in item && item.operationId === itemId) ?? null;
    return found || slot ? jsonResponse({ ...base, operation: found, refinement: slot }) : notFound();
  }

  /** GET status and GET offers. Read paths only: they build a screen from the stored record and change nothing. */
  async function read(operation: "status" | "offers", request: Request, params: Readonly<Record<string, string>>): Promise<Response> {
    guardRead(request);
    const query = queryOf(request, operation === "status" ? { view: STATUS_VIEWS } : {});
    const { session } = sessionOf(request), projectId = projectIdOf(params);
    if (!session || !projectId) return notFound();
    const engine = engineFor(session.scenarioId), actor = actorFor(session), view = query.view as (typeof STATUS_VIEWS)[number] | undefined;
    const result = await engine.screen(actor, projectId, view);
    if (!result.ok) return engineResponse(result);
    if (operation === "status") return engineResponse(result);
    return jsonResponse({ projectId: result.projectId, revision: result.revision, screen: result.screen, promoQuote: await engine.promoQuote(actor, projectId) });
  }

  async function dispatch(operation: StudioMockOperation, request: Request, params: Readonly<Record<string, string>>): Promise<Response> {
    switch (operation) {
      case "config": return config(request);
      case "session": return session(request);
      case "createDraft": return createDraft(request);
      case "status": case "offers": return read(operation, request, params);
      case "saveBrief": case "directorPlans": case "planApproval": case "promoQuote": case "promoAuthorize": case "bundleQuote":
      case "bundleAuthorize": case "finalQuote": case "finalAuthorize": case "openCase": case "advance":
        return projectCommand(operation, request, params);
      case "refinementAuthorize": case "refinementSkip": case "refinementRestore": case "versionSelect": case "versionUse":
        return pathCommand(operation, request, params);
      case "caseView": case "operationView": return readItem(operation, request, params);
      default: return notFound();
    }
  }

  return Object.freeze({
    open: true,
    async handle(operation, request, params = {}) {
      try { return await dispatch(operation, request, params); }
      catch (error) { return error instanceof StudioGuardError ? guardFailure(error) : unavailable(); }
    },
    actorOf(request) {
      try { const { session } = sessionOf(request); return session ? actorFor(session) : null; } catch { return null; }
    },
    engineFor,
  });
}

let current: StudioMockRuntime | undefined;
/** The process's runtime. Built once from process.env and the deploy's brand; a brand that cannot be resolved keeps the mock closed. */
export function studioMockRuntime(): StudioMockRuntime {
  if (current) return current;
  try { current = createStudioMockRuntime(process.env, activeBrand()); } catch { current = CLOSED; }
  return current;
}

export async function invokeStudioMockRoute(operation: StudioMockOperation, request: Request, params: Readonly<Record<string, string>> = {}): Promise<Response> {
  return studioMockRuntime().handle(operation, request, params);
}
