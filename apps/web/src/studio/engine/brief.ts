// Brief normalization (ADR-0026 D5 item 1; R05-A02 and R05-A03). Guide Me and Create Freely both produce ONE NormalizedBrief shape, and the
// same input always produces the same brief. Pure: no clock, no randomness. Brief text is data; it is only ever rendered as text.
import type { CreativeBriefDisplayV1 } from "@vynvori/contracts";
import { NormalizedBriefSchema, MOCK_STUDIO_SCHEMA_VERSION, type BriefInput, type NormalizedBrief } from "../types";
import { moveStage, newProjectRecord, ok, reject, type EngineContext, type Outcome, type ProjectRecord } from "./store";

const collapse = (text: string): string => text.replace(/\s+/g, " ").trim();
const list = (items: readonly string[]): string[] => items.map(collapse).filter(item => item.length > 0);

function summaryOf(input: BriefInput): string {
  if (input.entryMode === "guided") {
    const palette = list(input.palette);
    return collapse(`${input.aesthetic}: ${input.motif}${palette.length ? `, palette ${palette.join(" / ")}` : ""}, for ${input.niche}`);
  }
  return collapse(input.prompt).slice(0, 400);
}

const referenceCountOf = (input: BriefInput): number =>
  (input.entryMode === "guided" ? input.referenceMood : input.referenceNote) === null ? 0 : 1;

/** Normalize either entry to the one brief shape, at the given revision. The result is parsed with the strict schema. */
export function normalizeBrief(input: BriefInput, revision: number): NormalizedBrief {
  return NormalizedBriefSchema.parse({
    schemaVersion: MOCK_STUDIO_SCHEMA_VERSION, revision, entryMode: input.entryMode, summary: summaryOf(input),
    exactText: list(input.exactText), restrictions: list(input.restrictions), referenceCount: referenceCountOf(input), rightsAcknowledged: input.rightsAcknowledged,
  });
}

/** True when two briefs say the same thing, whatever their revision. An identical save changes nothing (no revision bump, no stale plan). */
export function sameBriefContent(a: NormalizedBrief, b: NormalizedBrief): boolean {
  const { revision: _a, ...left } = a, { revision: _b, ...right } = b;
  return JSON.stringify(left) === JSON.stringify(right);
}

/** The public display projection of a brief (ST-01 to ST-04). */
export function briefDisplay(projectId: string, brief: NormalizedBrief): CreativeBriefDisplayV1 {
  return { briefId: `${projectId}-brief`, revision: brief.revision, entryMode: brief.entryMode, summary: brief.summary, exactText: [...brief.exactText], referenceCount: brief.referenceCount, rightsAcknowledged: brief.rightsAcknowledged };
}

/** The version id a plan or a recovery projection uses to name the brief the customer read. */
export const briefVersionId = (projectId: string, revision: number): string => `${projectId}-brief-r${revision}`;

/** Stages from which a brief edit restarts planning. A promo that is running, or any stage after the bundle is authorized, cannot be restarted from here. */
const EDITABLE_STAGES: readonly ProjectRecord["stage"][] = ["brief_ready", "director_planning", "director_review", "plan_approved", "offer_choice", "promo_quote", "promo_review", "bundle_quote"];

/**
 * save_brief. With no project yet it creates one (brief_draft -> brief_ready). With a project it saves a new brief revision, or does
 * nothing when the content is unchanged. A real change after planning restarts planning: the draft and the approved plan are retired (an
 * old plan version is then STALE, never unknown), the shown quote is dropped, and an already consumed promo claim stays consumed (CF-20).
 * That restart is not an edge of the forward Plane A graph; doc 22 says a revision creates a new plan version, so it is a named rule here.
 */
export function saveBrief(ctx: EngineContext, existing: ProjectRecord | null, projectId: string, input: BriefInput): Outcome {
  if (existing === null) {
    const brief = normalizeBrief(input, 1);
    return ok(moveStage({ ...newProjectRecord(projectId, ctx.scenario?.id ?? null), brief }, "brief_ready"));
  }
  if (!existing.brief) return reject("WRONG_STAGE", "This project has no brief to edit.");
  const next = normalizeBrief(input, existing.brief.revision + 1);
  if (sameBriefContent(existing.brief, next)) return ok(existing);
  if (!EDITABLE_STAGES.includes(existing.stage)) return reject("WRONG_STAGE", "The brief cannot be edited while a preview is running or after a package is authorized.");
  const retired = existing.approved ? [...existing.retiredPlanVersionIds, existing.approved.planVersionId] : existing.retiredPlanVersionIds;
  return ok({
    ...existing, brief: next, stage: "brief_ready", draft: null, approved: null, retiredPlanVersionIds: retired, bundleQuote: null,
    promo: { ...existing.promo, chosenDirectionId: null, quote: null },
  });
}
