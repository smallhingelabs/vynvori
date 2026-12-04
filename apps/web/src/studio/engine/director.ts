// The bounded, non-billable Director and plan approval (ADR-0026 D5 items 2 to 4).
//
// One Director job exists per brief revision: asking again for the same revision returns the same job and starts nothing (the bound).
// A job moves only on an explicit `advance` (constraint 6): no timer saves a plan. The `director-quota-reached` scenario ends the job at
// quota_reached with the brief saved, no plan, no approval and NO invented retry time (PE6-11). Approval freezes exactly three distinct
// directions against the brief revision the customer read and is idempotent; concept slots stay empty before and right after it (PE6-02).
import { approveDraft, buildDraftPlan, draftContentHash } from "./plan";
import { deterministicId } from "./idempotency";
import { environmentFor } from "./quote";
import { moveStage, ok, reject, type EngineContext, type Outcome, type ProjectRecord } from "./store";
import type { PlanApproval } from "../types";

export const DIRECTOR_QUOTA_SCENARIO = "director-quota-reached";

export function startDirector(ctx: EngineContext, record: ProjectRecord, command: Readonly<{ briefRevision: number }>): Outcome {
  const brief = record.brief;
  if (!brief) return reject("WRONG_STAGE", "Save a brief first.");
  if (command.briefRevision !== brief.revision) return reject("PLAN_STALE", "The brief changed after you read it.");
  // The bound: one job per brief revision. Asking again returns it and changes nothing.
  if (record.director && record.director.briefRevision === brief.revision) return ok(record);
  if (record.stage !== "brief_ready") return reject("WRONG_STAGE", "Planning starts from a saved brief.");
  if (!brief.rightsAcknowledged) return reject("RIGHTS_ACK_REQUIRED", "Confirm that you have the right to use your material before planning.");
  if (environmentFor(record, ctx.scenario).capabilities.director !== "available") return reject("DIRECTOR_UNAVAILABLE", "Planning is unavailable right now. Your brief is saved.");
  const jobId = deterministicId("dj", record.projectId, String(brief.revision));
  if (ctx.scenario?.id === DIRECTOR_QUOTA_SCENARIO) {
    // brief_ready -> director_planning -> brief_ready: the graph's own quota edge. No plan, no approval, no retry time.
    return ok({ ...moveStage(record, "director_planning", "brief_ready"), director: { jobId, briefRevision: brief.revision, state: "quota_reached" } });
  }
  return ok({ ...moveStage(record, "director_planning"), director: { jobId, briefRevision: brief.revision, state: "planning" } });
}

/** Advance the Director job one step: planning -> plan_saved with a draft plan. Moves nothing else, and a saved or capped job stays put. */
export function advanceDirector(record: ProjectRecord): Outcome {
  const job = record.director;
  if (!job || job.state !== "planning" || !record.brief || record.brief.revision !== job.briefRevision) return ok(record);
  const planRevision = record.planRevision + 1;
  const draft = buildDraftPlan(record.projectId, record.brief, planRevision);
  return ok({ ...moveStage(record, "director_review"), draft, planRevision, director: { ...job, state: "plan_saved" } });
}

/** approve_plan. Idempotent: approving the plan that is already approved returns it unchanged. */
export function approvePlan(ctx: EngineContext, record: ProjectRecord, approval: PlanApproval): Outcome {
  const brief = record.brief;
  if (!brief) return reject("WRONG_STAGE", "Save a brief first.");
  if (record.approved) {
    const done = record.approved;
    const same = approval.draftPlanId === done.draftPlanId && approval.planRevision === done.approvedPlanRevision && approval.briefRevision === done.briefRevision
      && approval.contentHash === draftContentHash({ draftPlanId: done.draftPlanId, planRevision: done.approvedPlanRevision, briefRevision: done.briefRevision, directions: done.directions });
    return same ? ok(record) : reject("PLAN_STALE", "A different plan is already approved.");
  }
  if (record.stage !== "director_review" || !record.draft) return reject("PLAN_NOT_APPROVED", "There is no plan to approve yet.");
  const checked = approveDraft(record.projectId, record.draft, brief, approval, ctx.clock.nowIso());
  if (!checked.ok) return reject("PLAN_STALE", checked.reason);
  // Concept slots are empty before and right after approval: nothing is allocated until a bundle is authorized (SM2a).
  return ok({ ...moveStage(record, "plan_approved", "offer_choice"), approved: checked.approved, draft: null });
}
