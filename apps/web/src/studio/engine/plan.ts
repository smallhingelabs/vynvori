// The Director's draft plan, its content hash and plan approval (ADR-0026 D5 items 3 and 4).
//
// The draft has no approval hash and no version and cannot authorize anything. Approval freezes exactly three distinct directions
// against the brief revision the customer read, and is idempotent. The content hash is derived ONLY from what the draft screen shows
// (id, revisions, directions), so a client can compute it from the ST-05 projection with `draftContentHash`; the server recomputes it
// and rejects any mismatch. The approval hash is separate and never leaves the server until the plan is approved.
import type { DirectorPlanProjectionV1 } from "@vynvori/contracts";
import { briefVersionId } from "./brief";
import { canonicalJson, deterministicId, sha256Hex } from "./idempotency";
import type { ApprovedPlan, DraftDirection, DraftPlan, ThreeDirections } from "./store";
import type { NormalizedBrief, PlanApproval } from "../types";

/** Neutral sample titles (house art stands in for any image). A brand may later set its own through the content seam. */
const SAMPLE_TITLES = ["Sample direction 1: folded geometry", "Sample direction 2: quiet type", "Sample direction 3: night market"] as const;

/** Build the draft plan for one brief revision. The same project, brief and plan revision always give the same plan. */
export function buildDraftPlan(projectId: string, brief: NormalizedBrief, planRevision: number): DraftPlan {
  const directions = SAMPLE_TITLES.map((title, index): DraftDirection => ({
    directionId: deterministicId("dir", projectId, String(brief.revision), String(planRevision), String(index + 1)),
    title, rationale: "Sample rationale shown as a placeholder.", visualIntent: "Sample visual intent. House art stands in for any image.",
    risks: ["Simulation: rights and quality wording is a placeholder."],
  })) as unknown as ThreeDirections;
  return { draftPlanId: deterministicId("dp", projectId, String(brief.revision), String(planRevision)), planRevision, briefRevision: brief.revision, directions };
}

/** What a client can compute from the draft it was shown. The server recomputes it and compares. */
export function draftContentHash(draft: Readonly<{ draftPlanId: string; planRevision: number; briefRevision: number; directions: readonly DraftDirection[] }>): string {
  return sha256Hex(canonicalJson({
    draftPlanId: draft.draftPlanId, planRevision: draft.planRevision, briefRevision: draft.briefRevision,
    directions: draft.directions.map(({ directionId, title, rationale, visualIntent, risks }) => ({ directionId, title, rationale, visualIntent, risks })),
  }));
}

export type ApprovalCheck = Readonly<{ ok: true; approved: ApprovedPlan }> | Readonly<{ ok: false; reason: string }>;

/** Check a plan-approval request against the draft the server holds, then freeze it. Any mismatch means the customer read a different plan. */
export function approveDraft(projectId: string, draft: DraftPlan, brief: NormalizedBrief, approval: PlanApproval, approvedAt: string): ApprovalCheck {
  if (approval.draftPlanId !== draft.draftPlanId) return { ok: false, reason: "That is not the current draft plan." };
  if (approval.planRevision !== draft.planRevision) return { ok: false, reason: "The plan changed after you read it." };
  if (approval.briefRevision !== brief.revision || draft.briefRevision !== brief.revision) return { ok: false, reason: "The brief changed after you read the plan." };
  const shown = draft.directions.map(direction => direction.directionId);
  const sent = approval.directionIds.map(String);
  if (sent.length !== 3 || new Set(sent).size !== 3 || !shown.every(id => sent.includes(id))) return { ok: false, reason: "The approval must name the three directions you were shown." };
  if (approval.contentHash !== draftContentHash(draft)) return { ok: false, reason: "The plan content does not match what you read." };
  const approvalHash = sha256Hex(canonicalJson({ contentHash: approval.contentHash, briefRevision: draft.briefRevision, planRevision: draft.planRevision, directionIds: [...shown].sort() }));
  return {
    ok: true,
    approved: {
      planVersionId: deterministicId("plan", projectId, approvalHash), approvalHash, approvedPlanRevision: draft.planRevision, briefRevision: draft.briefRevision,
      draftPlanId: draft.draftPlanId, approvedAt, directions: draft.directions,
    },
  };
}

const directionView = (direction: DraftDirection) => ({ directionId: direction.directionId, title: direction.title, rationale: direction.rationale, visualIntent: direction.visualIntent, risks: [...direction.risks] });

/** The ST-05 projection of the current plan: the draft (no hash, no version) or the approved plan (immutable). */
export function planProjection(projectId: string, plan: Readonly<{ kind: "draft"; plan: DraftPlan }> | Readonly<{ kind: "approved"; plan: ApprovedPlan }>): DirectorPlanProjectionV1 {
  if (plan.kind === "draft") {
    const { plan: draft } = plan;
    return { kind: "draft", draftPlanId: draft.draftPlanId, planRevision: draft.planRevision, briefVersionId: briefVersionId(projectId, draft.briefRevision), directions: draft.directions.map(directionView) as unknown as DirectorPlanProjectionV1["directions"], conceptSlots: [] } as DirectorPlanProjectionV1;
  }
  const { plan: approved } = plan;
  return {
    kind: "approved", planVersionId: approved.planVersionId, approvedPlanRevision: approved.approvedPlanRevision, briefVersionId: briefVersionId(projectId, approved.briefRevision),
    approvalHash: approved.approvalHash, approvedAt: approved.approvedAt, directions: approved.directions.map(directionView) as unknown as DirectorPlanProjectionV1["directions"], conceptSlots: [],
  } as DirectorPlanProjectionV1;
}
