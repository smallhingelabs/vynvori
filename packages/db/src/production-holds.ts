import "server-only";
import { CODE, REF, UUID, callProduction, requireThat, type Query } from "./production-jobs";

/**
 * Production holds (M5 S6; ADR-0031 D13 and the S6 addendum). A hold stops one job, one order line or a whole storefront (the IP-complaint
 * path) until it is lifted; an active hold of any scope that covers a job blocks its release in the database. Holds and lifts are
 * append-only rows written only by the definers `place_production_hold` and `lift_production_hold`, idempotent on the hold id. The actor
 * role snapshot (from S8's verified staff assertion) must be `qa_reviewer`, `fulfilment_operator` or `administrator`, and the order's own
 * customer can never place or lift a hold on their job. No storefront has a code path of its own.
 */
const MEDUSA_ID = /^[A-Za-z0-9_]{1,128}$/;
const STOREFRONT = /^[a-z][a-z0-9-]{1,30}$/;

export type HoldScope =
  | Readonly<{ scope: "job"; jobId: string }>
  | Readonly<{ scope: "line_item"; medusaOrderId: string; medusaLineItemId: string }>
  | Readonly<{ scope: "storefront"; storefrontId: string }>;

export type PlaceHoldInput = Readonly<{ holdId: string; target: HoldScope; reasonCode: string; evidenceRef: string; actorUserId: string; actorRole: string }>;

export async function placeHold(db: Query, input: PlaceHoldInput): Promise<boolean> {
  const t = input.target;
  requireThat(UUID.test(input.holdId) && UUID.test(input.actorUserId) && CODE.test(input.reasonCode) && REF.test(input.evidenceRef)
    && (t.scope === "job" ? UUID.test(t.jobId) : t.scope === "line_item" ? MEDUSA_ID.test(t.medusaOrderId) && MEDUSA_ID.test(t.medusaLineItemId) : STOREFRONT.test(t.storefrontId)));
  return callProduction(db, "SELECT vynvori_production.place_production_hold($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS created",
    [input.holdId, t.scope, t.scope === "job" ? t.jobId : null, t.scope === "line_item" ? t.medusaOrderId : null, t.scope === "line_item" ? t.medusaLineItemId : null,
      t.scope === "storefront" ? t.storefrontId : null, input.reasonCode, input.evidenceRef, input.actorUserId, input.actorRole],
    row => row.created === true);
}

export async function liftHold(db: Query, input: Readonly<{ holdId: string; actorUserId: string; actorRole: string; reasonCode: string; evidenceRef: string }>): Promise<boolean> {
  requireThat(UUID.test(input.holdId) && UUID.test(input.actorUserId) && CODE.test(input.reasonCode) && REF.test(input.evidenceRef));
  return callProduction(db, "SELECT vynvori_production.lift_production_hold($1,$2,$3,$4,$5) AS created",
    [input.holdId, input.actorUserId, input.actorRole, input.reasonCode, input.evidenceRef], row => row.created === true);
}

/** True while any active hold (job, line item or storefront scope) covers the job. Read-only. */
export async function isJobOnHold(db: Query, jobId: string): Promise<boolean> {
  requireThat(UUID.test(jobId));
  return callProduction(db, "SELECT vynvori_production.production_job_on_hold($1) AS held", [jobId], row => row.held === true);
}
