// The screen registry of the M6a mock Studio: ST-00 to ST-17 mapped to the one component group that renders each.
// SM0 ships typed stubs for the four groups. SM4 to SM7 each replace exactly one group file and keep its export name, so this file does not change
// when a group is built. SM8 edits this file only to wire the project routes: the id lookup, the view list and the action context the browser needs.
import type { ComponentType } from "react";
import { ConceptsScreen } from "./concepts";
import { EntryScreen } from "./entry";
import { FinishScreen } from "./finish";
import { PlanningScreen } from "./planning";
import type { StudioScreenV1 } from "@vynvori/contracts";
import { draftContentHash } from "../engine/plan";
import type { StudioScreenProps } from "../types";

export type ScreenGroup = "entry" | "planning" | "concepts" | "finish";
export type ScreenEntry = Readonly<{ group: ScreenGroup; title: string; Component: ComponentType<StudioScreenProps> }>;

const entry = (title: string): ScreenEntry => ({ group: "entry", title, Component: EntryScreen });
const planning = (title: string): ScreenEntry => ({ group: "planning", title, Component: PlanningScreen });
const concepts = (title: string): ScreenEntry => ({ group: "concepts", title, Component: ConceptsScreen });
const finish = (title: string): ScreenEntry => ({ group: "finish", title, Component: FinishScreen });

export const SCREEN_REGISTRY: Readonly<Record<string, ScreenEntry>> = Object.freeze({
  "ST-00": entry("Entry and creation mode"),
  "ST-01": entry("Guide Me"),
  "ST-02": entry("Create Freely"),
  "ST-03": entry("Brief review and sign-in boundary"),
  "ST-04": planning("Director planning"),
  "ST-05": planning("Three-direction plan review"),
  "ST-06": planning("Offer choice"),
  "ST-07": planning("Promotional preview"),
  "ST-08": planning("Package quote and consent"),
  "ST-09": concepts("Concept progress"),
  "ST-10": concepts("Partial concepts and resolution"),
  "ST-11": concepts("Concept comparison and selection"),
  "ST-12": finish("Guided refinement 1"),
  "ST-13": finish("Guided refinement 2"),
  "ST-14": finish("Final readiness and quote"),
  "ST-15": finish("Final unavailable"),
  "ST-16": finish("Final execution and review"),
  "ST-17": finish("History and next action"),
});

// ---------- SM8: the project pages and the action context ----------

/** The registry entry for a screen id, or undefined. A lookup by id never reaches an inherited property. */
export const screenEntryFor = (screenId: string): ScreenEntry | undefined => (Object.hasOwn(SCREEN_REGISTRY, screenId) ? SCREEN_REGISTRY[screenId] : undefined);

/** The read-only views a project page accepts in its `?view=` query (the same list the status route accepts). */
export const PROJECT_VIEWS = ["brief_review", "director_review", "concepts", "refinement_1", "refinement_2", "final", "history"] as const;
export type ProjectView = (typeof PROJECT_VIEWS)[number];
export const isProjectView = (value: unknown): value is ProjectView => typeof value === "string" && (PROJECT_VIEWS as readonly string[]).includes(value);

type Loose = Readonly<Record<string, unknown>>;
const asLoose = (value: unknown): Loose => (typeof value === "object" && value !== null ? (value as Loose) : {});
const RUNNING_STATES: readonly string[] = ["queued", "running", "artifact_persisting"];

/**
 * What the browser needs to turn one safe action into one request. It is built on the server from the parsed screen, so the client never computes a
 * hash, never reads a price and never invents an id: it only adds the Idempotency-Key and the revision it was shown. Every field is a string, a number
 * or a list of them. No money, no capability and no storefront or owner value is in it.
 */
export type StudioActionContext = Readonly<{
  projectId: string; screenId: string; stage: string; revision: number;
  /** ST-03: the brief revision the Director is asked about, and whether the simulated sign-in has happened. */
  briefRevision: number | null; claimed: boolean;
  /** ST-05: the approval body. The content hash is the server's own `draftContentHash`. */
  approval: Readonly<{ draftPlanId: string; planRevision: number; briefRevision: number; directionIds: readonly string[]; contentHash: string }> | null;
  /** ST-06, ST-07 and ST-08: what a bundle quote is asked with. Null before a plan is approved. */
  bundle: Readonly<{ approvedPlanVersionId: string; directionIds: readonly string[] }> | null;
  /** ST-06: the three directions a free preview can be chosen on. */
  promoDirectionIds: readonly string[];
  /** ST-08 and ST-14: the quote on screen. */
  quoteId: string | null;
  /** ST-12 and ST-13: the slot and the version it starts from. */
  slot: 1 | 2 | null; sourceVersionId: string | null;
  /** ST-16 and ST-17: the version Use acts on, and the one a report names. */
  useVersionId: string | null; reportVersionId: string | null;
  /** The version a final quote would start from (the selected concept, or a refinement's source). */
  finalSourceVersionId: string | null;
  /** Operations the simulation can still move one step, in the order the screen shows them. */
  running: readonly Readonly<{ operationId: string; label: string }>[];
  /** Read-only views of this project that apply now, for the frame's navigation. */
  views: readonly Readonly<{ label: string; href: string }>[];
}>;

const OPEN_PACKAGE: readonly string[] = ["delivered_3_of_3", "refinements_open", "closure_pending", "closed", "remedy_pending"];

/** Build the action context for a parsed screen of a project. Pure, deterministic and free of any request, cookie or clock. */
export function actionContextFor(screen: StudioScreenV1, revision: number): StudioActionContext | null {
  if (screen.projectId === null) return null;
  const s = asLoose(screen), status = asLoose(s.status), projectId = screen.projectId, base = `/studio/projects/${projectId}`;
  const plan = asLoose(status.plan), brief = asLoose(s.brief), card = (item: unknown) => asLoose(item);
  const claimed = s.guestClaimStatus === "claimed";
  const briefRevision = typeof brief.revision === "number" ? brief.revision : null;

  let approval: StudioActionContext["approval"] = null;
  if (screen.screenId === "ST-05") {
    const draft = asLoose(s.plan);
    const revisionOfBrief = /-brief-r(\d+)$/.exec(String(draft.briefVersionId ?? ""))?.[1];
    if (draft.kind === "draft" && revisionOfBrief !== undefined) {
      const directions = (Array.isArray(draft.directions) ? draft.directions : []).map(card) as unknown as Parameters<typeof draftContentHash>[0]["directions"];
      const briefRev = Number(revisionOfBrief);
      approval = {
        draftPlanId: String(draft.draftPlanId), planRevision: Number(draft.planRevision), briefRevision: briefRev,
        directionIds: directions.map(direction => direction.directionId),
        contentHash: draftContentHash({ draftPlanId: String(draft.draftPlanId), planRevision: Number(draft.planRevision), briefRevision: briefRev, directions }),
      };
    }
  }

  const approvedKinds = ["approved", "bundle_authorized"];
  const bundle = approvedKinds.includes(String(plan.kind)) && typeof plan.planVersionId === "string"
    ? { approvedPlanVersionId: plan.planVersionId, directionIds: (Array.isArray(plan.directions) ? plan.directions : []).map(item => String(card(item).directionId)) }
    : null;
  const promoDirectionIds = screen.screenId === "ST-06" ? (bundle?.directionIds ?? []) : [];

  const quote = asLoose(s.quote), quoteId = typeof quote.quoteId === "string" ? quote.quoteId : null;
  const slotValue = asLoose(s.slot).ordinal;
  const slot = slotValue === 1 || slotValue === 2 ? slotValue : null;

  const cards = Array.isArray(s.conceptCards) ? s.conceptCards.map(card) : [];
  const selected = cards.find(item => item.isSelected === true && typeof item.versionId === "string");
  const finalOperation = asLoose(s.finalOperation);
  const finalVersion = typeof finalOperation.persistedVersionId === "string" ? finalOperation.persistedVersionId : typeof s.finalVersionId === "string" ? s.finalVersionId : null;
  const saved = (Array.isArray(s.savedVersions) ? s.savedVersions : []).map(card).filter(item => item.saved === true && typeof item.versionId === "string");
  const latestFinal = [...saved].reverse().find(item => item.kind === "final") ?? saved.at(-1);
  const useVersionId = screen.screenId === "ST-16" ? finalVersion : screen.screenId === "ST-17" ? (typeof latestFinal?.versionId === "string" ? latestFinal.versionId : null) : null;
  const sourceVersionId = typeof s.sourceVersionId === "string" ? s.sourceVersionId : null;
  const finalSourceVersionId = typeof selected?.versionId === "string" ? selected.versionId : sourceVersionId ?? (typeof quote.sourceVersionId === "string" ? quote.sourceVersionId : null);

  const running: { operationId: string; label: string }[] = [];
  const add = (operationId: unknown, label: string) => { if (typeof operationId === "string" && !running.some(item => item.operationId === operationId)) running.push({ operationId, label }); };
  if (screen.screenId === "ST-04" && screen.recovery?.kind !== "director_quota_reached") add(s.plannerJobId, "planning");
  for (const operation of Array.isArray(status.customerOperations) ? status.customerOperations.map(card) : []) {
    if (RUNNING_STATES.includes(String(operation.state))) add(operation.operationId, String(operation.state).replace(/_/g, " "));
  }
  for (const item of Array.isArray(status.refinements) ? status.refinements.map(card) : []) if (item.state === "pending") add(item.operationId, `refinement ${String(item.ordinal)}`);

  const packageState = typeof status.packageState === "string" ? status.packageState : null;
  const views: { label: string; href: string }[] = [{ label: "Current step", href: base }];
  if (packageState !== null) views.push({ label: "Concepts", href: `${base}?view=concepts` });
  if (packageState !== null && OPEN_PACKAGE.includes(packageState)) {
    views.push({ label: "Refinement 1", href: `${base}?view=refinement_1` }, { label: "Refinement 2", href: `${base}?view=refinement_2` }, { label: "Final", href: `${base}?view=final` });
  }
  if (saved.length > 0 || screen.screenId === "ST-17") views.push({ label: "History", href: `${base}/history` });

  return Object.freeze({
    projectId, screenId: screen.screenId, stage: screen.stage, revision, briefRevision, claimed, approval, bundle, promoDirectionIds, quoteId, slot, sourceVersionId,
    useVersionId, reportVersionId: screen.screenId === "ST-16" ? finalVersion : null, finalSourceVersionId, running: Object.freeze(running), views: Object.freeze(views),
  });
}
