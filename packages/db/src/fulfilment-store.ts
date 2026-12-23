import "server-only";
import { REF, UUID, type Query } from "./production-jobs";

/**
 * Fulfilment sync store (M5 S12; ADR-0031 D9, D12 and the S12 addendum). It talks to production 0009 through its definer commands only:
 * this module never inserts, updates or deletes a table, and it never touches Medusa.
 *
 *  - `recordShipmentEvidence` stores one source event once and lets the database move the job as far as the evidence allows. `shipped`
 *    needs the carrier AND Medusa on one tracking reference; `delivered` needs both deliveries. Nothing moves backwards.
 *  - `advanceFulfilment` is the staff step (printing to awaiting_dispatch), each on its own recorded evidence.
 *  - `reverseReleasedJobs` stops every released, undelivered job of an order (refund, cancel or open dispute).
 *
 * Every deliberate refusal is a typed `FulfilmentError`; unknown and foreign ids are the same `NOT_FOUND`. This module opens no
 * connection and reads no environment.
 */
export const FULFILMENT_REFUSAL_CODES = Object.freeze([
  "ACTOR_NOT_ALLOWED", "EVIDENCE_REQUIRED", "FULFILMENT_CONFLICT", "INPUT_INVALID", "NOT_FOUND", "ON_HOLD", "READ_COMMITTED_REQUIRED",
  "REASON_REQUIRED", "REPLAY_CONTENT_MISMATCH", "STATE_CONFLICT",
] as const);
export type FulfilmentRefusalCode = (typeof FULFILMENT_REFUSAL_CODES)[number];
const KNOWN = new Set<string>(FULFILMENT_REFUSAL_CODES);
export class FulfilmentError extends Error {
  constructor(readonly code: FulfilmentRefusalCode) { super(code); this.name = "FulfilmentError"; }
}
/** Maps the definers' deliberate refusals to typed errors; anything else (a guard trigger, a dropped connection) is rethrown unchanged. */
export function mapFulfilmentError(error: unknown): never {
  if (error instanceof FulfilmentError) throw error;
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  if (code === "P0002" && message === "NOT_FOUND") throw new FulfilmentError("NOT_FOUND");
  if (code === "23514" && typeof message === "string" && KNOWN.has(message)) throw new FulfilmentError(message as FulfilmentRefusalCode);
  if (code === "23514" || code === "23505" || code === "23503" || code === "22P02" || code === "22023") throw new FulfilmentError("INPUT_INVALID");
  throw error;
}
const requireThat = (ok: boolean) => { if (!ok) throw new FulfilmentError("INPUT_INVALID"); };
async function one(db: Query, text: string, values: unknown[]) {
  try {
    const row = (await db.query(text, values)).rows[0];
    if (!row) throw new FulfilmentError("NOT_FOUND");
    return row;
  } catch (error) { return mapFulfilmentError(error); }
}

export const TRACKING_REF = /^[A-Za-z0-9-]{1,64}$/;
const MEDUSA_ID = /^[A-Za-z0-9_]{1,128}$/;
const STOREFRONT = /^[a-z][a-z0-9-]{1,30}$/;
export const MEDUSA_FULFILMENT_STATUSES = Object.freeze(["created", "shipped", "delivered", "canceled"] as const);
export const CARRIER_STATUSES = Object.freeze(["handed_over", "in_transit", "delivery_problem", "delivered"] as const);
export type MedusaFulfilmentStatus = (typeof MEDUSA_FULFILMENT_STATUSES)[number];
export type CarrierStatus = (typeof CARRIER_STATUSES)[number];

export type ShipmentEvidence = Readonly<{ eventId: string; storefrontId: string; releaseId: string; occurredAt: string }> & (
  | Readonly<{ source: "medusa"; status: MedusaFulfilmentStatus; medusaFulfillmentId: string; trackingRef: string | null }>
  | Readonly<{ source: "carrier"; status: CarrierStatus; trackingRef: string }>
);
/** Stores one event once. `created` is false for an identical replay; `state` is the job's state after the evidence was applied. */
export async function recordShipmentEvidence(db: Query, input: ShipmentEvidence): Promise<Readonly<{ created: boolean; state: string }>> {
  if (!UUID.test(String(input?.releaseId)) || !STOREFRONT.test(String(input.storefrontId))) throw new FulfilmentError("NOT_FOUND");
  requireThat(typeof input.eventId === "string" && REF.test(input.eventId) && typeof input.occurredAt === "string" && !Number.isNaN(Date.parse(input.occurredAt)));
  let fulfillmentId: string | null = null;
  if (input.source === "medusa") {
    requireThat((MEDUSA_FULFILMENT_STATUSES as readonly unknown[]).includes(input.status) && typeof input.medusaFulfillmentId === "string" && MEDUSA_ID.test(input.medusaFulfillmentId)
      && (input.status === "shipped" ? typeof input.trackingRef === "string" && TRACKING_REF.test(input.trackingRef) : input.trackingRef === null));
    fulfillmentId = input.medusaFulfillmentId;
  } else {
    requireThat(input.source === "carrier" && (CARRIER_STATUSES as readonly unknown[]).includes(input.status) && typeof input.trackingRef === "string" && TRACKING_REF.test(input.trackingRef));
  }
  const row = await one(db, "SELECT created, job_state FROM vynvori_production.record_shipment_evidence($1,$2,$3,$4,$5,$6,$7,$8)",
    [input.source, input.eventId, input.storefrontId, input.releaseId, input.status, fulfillmentId, input.trackingRef, input.occurredAt]);
  return { created: row.created === true, state: String(row.job_state) };
}

export const STAFF_FULFILMENT_STEPS = Object.freeze(["printing", "printed", "packed", "awaiting_dispatch"] as const);
export type StaffFulfilmentStep = (typeof STAFF_FULFILMENT_STEPS)[number];
/** One staff step, on its recorded evidence. Returns the state after it (evidence already recorded may carry the job further). */
export async function advanceFulfilment(db: Query, input: Readonly<{
  jobId: string; to: StaffFulfilmentStep; actorUserId: string; actorRole: string; evidenceRef: string;
}>): Promise<string> {
  if (!UUID.test(String(input?.jobId))) throw new FulfilmentError("NOT_FOUND");
  requireThat((STAFF_FULFILMENT_STEPS as readonly unknown[]).includes(input.to) && UUID.test(String(input.actorUserId)) && typeof input.evidenceRef === "string" && REF.test(input.evidenceRef));
  const row = await one(db, "SELECT vynvori_production.advance_production_fulfilment($1,$2,$3,$4,$5) AS s", [input.jobId, input.to, input.actorUserId, input.actorRole, input.evidenceRef]);
  return String(row.s);
}

export type ReversalReason = "ORDER_CANCELED" | "PAYMENT_REFUNDED" | "PAYMENT_PARTIALLY_REFUNDED" | "PAYMENT_DISPUTED";
export type ReleaseReversal = Readonly<{ moved: number; alreadyStopped: number; delivered: number }>;
/** D9 after release: every released, undelivered job of the order goes to production_exception. Safe to repeat. */
export async function reverseReleasedJobs(db: Query, input: Readonly<{ medusaOrderId: string; reason: ReversalReason; evidenceRef: string }>): Promise<ReleaseReversal> {
  requireThat(typeof input?.medusaOrderId === "string" && MEDUSA_ID.test(input.medusaOrderId) && typeof input.evidenceRef === "string" && REF.test(input.evidenceRef));
  const row = await one(db, "SELECT moved, already_stopped, already_delivered FROM vynvori_production.reverse_released_jobs($1,$2,$3)", [input.medusaOrderId, input.reason, input.evidenceRef]);
  return { moved: Number(row.moved), alreadyStopped: Number(row.already_stopped), delivered: Number(row.already_delivered) };
}

/** Everything one sync pass needs to know about a release. INTERNAL (server only): it carries Medusa ids. */
export type FulfilmentRelease = Readonly<{
  releaseId: string; jobId: string; storefrontId: string; medusaOrderId: string; medusaLineItemId: string; state: string; onHold: boolean;
  qaDecisionId: string; releasedAt: string;
  /** Tracking references with carrier evidence that a parcel left; more than one distinct reference needs a human. */
  shippedTrackingRefs: readonly string[]; deliveredTrackingRefs: readonly string[];
}>;
const RELEASE_SQL = `SELECT r.id::text AS release_id, j.id::text AS job_id, j.storefront_id, j.medusa_order_id, j.medusa_line_item_id, j.state, r.qa_decision_ids[1]::text AS qa_decision_id,
       r.released_at, vynvori_production.production_job_on_hold(j.id) AS on_hold,
       ARRAY(SELECT DISTINCT e.tracking_ref FROM vynvori_production.shipment_evidence e WHERE e.release_id = r.id AND e.source = 'carrier' AND e.status IN ('handed_over','in_transit','delivered') ORDER BY 1) AS shipped_refs,
       ARRAY(SELECT DISTINCT e.tracking_ref FROM vynvori_production.shipment_evidence e WHERE e.release_id = r.id AND e.source = 'carrier' AND e.status = 'delivered' ORDER BY 1) AS delivered_refs
  FROM vynvori_production.partner_releases r JOIN vynvori_production.production_jobs j ON j.id = r.production_job_id`;
const asRelease = (row: Record<string, unknown>): FulfilmentRelease => ({
  releaseId: String(row.release_id), jobId: String(row.job_id), storefrontId: String(row.storefront_id), medusaOrderId: String(row.medusa_order_id),
  medusaLineItemId: String(row.medusa_line_item_id), state: String(row.state), onHold: row.on_hold !== false, qaDecisionId: String(row.qa_decision_id),
  releasedAt: (row.released_at as Date).toISOString(), shippedTrackingRefs: (row.shipped_refs as string[]).map(String), deliveredTrackingRefs: (row.delivered_refs as string[]).map(String),
});
export async function getFulfilmentRelease(db: Query, storefrontId: string, releaseId: string): Promise<FulfilmentRelease | null> {
  if (!UUID.test(String(releaseId)) || !STOREFRONT.test(String(storefrontId))) return null;
  const row = (await db.query(`${RELEASE_SQL} WHERE r.id = $1 AND r.storefront_id = $2`, [releaseId, storefrontId])).rows[0];
  return row ? asRelease(row) : null;
}
/** Releases still on their way, by release id, strictly after `afterReleaseId`. Delivered and stopped jobs are finished here. */
export async function openFulfilmentReleases(db: Query, storefrontId: string, limit: number, afterReleaseId: string | null): Promise<FulfilmentRelease[]> {
  requireThat(STOREFRONT.test(String(storefrontId)) && Number.isSafeInteger(limit) && limit >= 1 && limit <= 500 && (afterReleaseId === null || UUID.test(afterReleaseId)));
  const { rows } = await db.query(`${RELEASE_SQL}
    WHERE r.storefront_id = $1 AND j.state IN ('released_to_partner','printing','printed','packed','awaiting_dispatch','shipped') AND ($2::uuid IS NULL OR r.id > $2::uuid)
    ORDER BY r.id LIMIT $3`, [storefrontId, afterReleaseId, limit]);
  return rows.map(asRelease);
}
