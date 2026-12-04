// Projection: ProjectRecord -> parsed StudioScreenV1 for ST-00 to ST-11 (ADR-0026 D6). SM2a added ST-09 to ST-11 in one dispatch; SM2b adds ST-12 to ST-17.
//
// The engine returns ONLY screens parsed with the strict public schema, so an unknown field, a stage that disagrees with its screen id or a
// missing field fails here, not in a browser. Receipts carry customer units only. No money, no currency, no provider field, no percentage.
// Artwork is house art; nothing here claims anything was generated. The screen's `errorCode` is a public CustomerErrorCode or null.
import {
  CustomerErrorCodeSchema, StudioScreenV1Schema, type CustomerErrorCode, type PlanStateV1, type SafeActionV1, type StudioScreenV1, type StudioStatusV3,
} from "@vynvori/contracts";
import { briefDisplay, briefVersionId } from "./brief";
import { promoStatusOf, promoView } from "./offers";
import { planProjection } from "./plan";
import { promoOperationView } from "./promo";
import { bundleProjection, type BundleProjection } from "./post/slots";
import { availabilityOf, bundleQuoteView, environmentFor, type Environment } from "./quote";
import type { EngineContext, EngineFailureCode, ProjectRecord, ScreenView } from "./store";
import { OFFER_DISCLOSURES } from "./offers";

/** The public code for an engine failure, or null when the failure has no customer-facing code (a stage or a request problem). */
export function customerCodeFor(code: EngineFailureCode): CustomerErrorCode | null {
  const parsed = CustomerErrorCodeSchema.safeParse(code);
  return parsed.success ? parsed.data : null;
}

type Loose = Record<string, unknown>;
export type ProjectionOptions = Readonly<{ view?: ScreenView; errorCode?: CustomerErrorCode | null }>;

const projectRoute = (projectId: string) => `/studio/projects/${projectId}`;

function planState(record: ProjectRecord, bundle: BundleProjection | null): PlanStateV1 {
  if (record.approved && bundle) {
    // The three slots map one to one onto the approved directions; bundleProjection checked it through planHasValidConceptSlotMapping.
    return { kind: "bundle_authorized", planVersionId: record.approved.planVersionId, approvalHash: record.approved.approvalHash, directions: planProjection(record.projectId, { kind: "approved", plan: record.approved }).directions, conceptSlots: [...bundle.slots] } as PlanStateV1;
  }
  if (record.approved) return { kind: "approved", planVersionId: record.approved.planVersionId, approvalHash: record.approved.approvalHash, directions: planProjection(record.projectId, { kind: "approved", plan: record.approved }).directions, conceptSlots: [] };
  return record.draft ? { kind: "unapproved", draftPlanId: record.draft.draftPlanId, conceptSlots: [] } : { kind: "unapproved", conceptSlots: [] };
}

function statusOf(ctx: EngineContext, record: ProjectRecord, env: Environment, allowed: readonly SafeActionV1[], errorCode: CustomerErrorCode | null): StudioStatusV3 {
  const quoteId = record.promo.quote?.quoteId ?? "", bundle = record.bundle ? bundleProjection(record) : null;
  const promoOperations = Object.values(record.operations).filter(operation => operation.kind === "promo").map(operation => promoOperationView(operation, quoteId));
  return {
    schemaVersion: "studio-status.v3", projectId: record.projectId as StudioStatusV3["projectId"], plan: planState(record, bundle), deliveredConceptCount: bundle?.deliveredCount ?? 0, packageState: bundle?.packageState ?? null,
    promoStatus: promoStatusOf(promoView(ctx, record)), customerOperations: [...promoOperations, ...(bundle?.operations ?? [])],
    bundleFinancials: bundle?.financials ?? null, capabilities: availabilityOf(env), allowedActions: [...allowed], currentErrorCode: errorCode ?? bundle?.errorCode ?? null, refinements: [...(bundle?.refinements ?? [])] as StudioStatusV3["refinements"],
  };
}

function screenOf(ctx: EngineContext, record: ProjectRecord, env: Environment, screenId: string, stage: string, route: string, shape: Loose,
  allowed: readonly SafeActionV1[], errorCode: CustomerErrorCode | null, recovery?: Loose): StudioScreenV1 {
  return StudioScreenV1Schema.parse({
    schemaVersion: "studio-screen.v1", route, projectId: record.projectId, status: statusOf(ctx, record, env, allowed, errorCode), availableActions: [...allowed], errorCode,
    supportCases: record.cases.map(({ caseId, kind, state, publicMessage }) => ({ caseId, kind, state, publicMessage })), history: [],
    ...(recovery === undefined ? {} : { recovery }), screenId, stage, ...shape,
  });
}

/**
 * ST-09 to ST-11: the three concept cards, each with its own customer-safe receipt, and the package's aggregate summary. ST-11 (all three
 * stored) is where choosing opens; the refinement actions are offered only while the package is open for refinements (SM2b runs them).
 */
function conceptScreen(ctx: EngineContext, record: ProjectRecord, env: Environment, screenId: string, stage: string, route: string, errorCode: CustomerErrorCode | null): StudioScreenV1 {
  const bundle = bundleProjection(record);
  const allowed: SafeActionV1[] = screenId === "ST-11"
    ? ["select_concept", ...(record.bundle?.state === "open_for_refinements" ? (["skip_refinement", "authorize_refinement"] as const) : []), "open_support"]
    : ["view_partial", "open_support"];
  return screenOf(ctx, record, env, screenId, stage, route, { conceptCards: bundle.cards, bundleFinancials: bundle.financials }, allowed, errorCode ?? bundle.errorCode, bundle.recovery ?? undefined);
}

/** The screens that need no project: the entry (ST-00) and the two empty brief forms (ST-01 and ST-02). */
export function entryScreen(which: "entry" | "guided" | "free" = "entry"): StudioScreenV1 {
  const base = { schemaVersion: "studio-screen.v1", projectId: null, status: null, availableActions: [], errorCode: null, supportCases: [], history: [] };
  if (which === "guided") return StudioScreenV1Schema.parse({ ...base, route: "/studio/guide", screenId: "ST-01", stage: "guided_brief", brief: null });
  if (which === "free") return StudioScreenV1Schema.parse({ ...base, route: "/studio/free", screenId: "ST-02", stage: "free_brief", brief: null });
  return StudioScreenV1Schema.parse({ ...base, route: "/studio", screenId: "ST-00", stage: "entry", entryModes: ["guide_me", "create_freely"], byoLink: "/customize" });
}

/** Build the screen for a project's current stage (or a read-only earlier view). The same record always gives the same screen. */
export function projectScreen(ctx: EngineContext, record: ProjectRecord, options: ProjectionOptions = {}): StudioScreenV1 {
  const env = environmentFor(record, ctx.scenario), { projectId } = record, brief = record.brief;
  if (!brief) throw new Error("A project without a brief has no screen");
  const errorCode = options.errorCode ?? null, route = projectRoute(projectId), display = briefDisplay(projectId, brief);

  // Read-only earlier views never change state.
  if (options.view === "brief_review" || (record.stage === "brief_ready" && !(record.director?.state === "quota_reached" && record.director.briefRevision === brief.revision))) {
    const claim = errorCode === "AUTH_REQUIRED" ? "sign_in_required" : ctx.signedIn ? "claimed" : "guest";
    return screenOf(ctx, record, env, "ST-03", "brief_review", `/studio/brief/${projectId}`, { brief: display, guestClaimStatus: claim }, ["resume"], errorCode);
  }
  if (options.view === "director_review" && (record.draft || record.approved)) {
    const plan = record.approved ? planProjection(projectId, { kind: "approved", plan: record.approved }) : planProjection(projectId, { kind: "draft", plan: record.draft! });
    return screenOf(ctx, record, env, "ST-05", "director_review", route, { plan }, record.approved ? ["inspect_quote"] : ["approve_plan"], errorCode);
  }

  switch (record.stage) {
    case "brief_ready": // reached only when the Director quota ended the job: the brief is saved, no plan, no retry time is promised
      return screenOf(ctx, record, env, "ST-04", "director_planning", route, { brief: display, plannerJobId: record.director?.jobId ?? "none" }, ["resume"], errorCode, {
        kind: "director_quota_reached", projectId, savedBriefVersionId: briefVersionId(projectId, brief.revision), canStartDirector: false, retryEligibleAtIso: null,
        customerMessage: "Your brief is saved. The planning allowance is used up for now, and no retry time is promised.",
      });
    case "director_planning":
      return screenOf(ctx, record, env, "ST-04", "director_planning", route, { brief: display, plannerJobId: record.director?.jobId ?? "none" }, ["resume"], errorCode);
    case "director_review":
      return screenOf(ctx, record, env, "ST-05", "director_review", route, { plan: planProjection(projectId, { kind: "draft", plan: record.draft! }) }, ["approve_plan"], errorCode);
    case "plan_approved":
    case "offer_choice":
    case "promo_quote": {
      const view = promoView(ctx, record), allowed: SafeActionV1[] = view.state === "eligible" ? ["authorize_promo", "inspect_quote"] : ["inspect_quote"];
      return screenOf(ctx, record, env, "ST-06", "offer_choice", route, { promo: view, offerDisclosures: [...OFFER_DISCLOSURES] }, allowed, errorCode);
    }
    case "promo_pending":
    case "promo_review": {
      const view = promoView(ctx, record), operationRecord = record.promo.operationId ? record.operations[record.promo.operationId] : undefined;
      const operation = operationRecord ? promoOperationView(operationRecord, record.promo.quote?.quoteId ?? "") : null;
      const held = operationRecord?.outcome === "persistence_failed" && operationRecord.publicState === "under_review";
      const recovery = held ? {
        kind: "promo_artifact_persistence_under_review", projectId, operationId: operationRecord.operationId, claimState: "held_for_reconciliation", supportCaseId: operationRecord.caseId,
        canClaimAnotherPromo: false, customerMessage: "The preview was not saved safely. Your free preview claim is held while this is checked, and it is not shown as delivered.",
      } : undefined;
      const allowed: SafeActionV1[] = record.cases.length > 0 ? ["inspect_quote", "open_support"] : ["inspect_quote"];
      return screenOf(ctx, record, env, "ST-07", "promo_review", route, { promo: { ...view, chosenDirectionId: record.promo.chosenDirectionId }, promoOperation: operation }, allowed, errorCode, recovery);
    }
    case "bundle_quote": {
      const quote = bundleQuoteView(ctx.scope, record, env);
      const allowed: SafeActionV1[] = quote.quote === null ? ["open_support"] : quote.canAuthorize ? ["inspect_quote", "authorize_bundle"] : ["inspect_quote"];
      return screenOf(ctx, record, env, "ST-08", "concept_quote", route, { quote: quote.quote }, allowed, errorCode ?? quote.errorCode);
    }
    case "bundle_authorized":
    case "concepts_running":
      return conceptScreen(ctx, record, env, "ST-09", "concepts_running", route, errorCode);
    case "concepts_partial":
      return conceptScreen(ctx, record, env, "ST-10", "concepts_partial", route, errorCode);
    case "concepts_ready":
    case "selected_concept":
    case "refinements_open":
      return conceptScreen(ctx, record, env, "ST-11", "concepts_review", route, errorCode);
    default:
      throw new Error(`Stage ${record.stage} has no screen before M6a SM2b`);
  }
}
