import "server-only";
import type { Query } from "./production-jobs";
import { REF, UUID, CODE } from "./production-jobs";
import { OPS_ROLES, STOREFRONT, callShipping, iso, requireShipping } from "./shipping-tables";

/**
 * Australian consolidation batches and the per-customer chain of custody (M5 S13; ADR-0031 D16 and the S13 addendum). It talks to
 * production 0006 (`shipping_batches`, `shipping_batch_lines`, `shipping_batch_line_events`) through definer commands only.
 *
 * Rules this module cannot loosen:
 *  - Nothing opens, attaches or settles unless `australiaBatchEnabled()` returns exactly `true` (`shipping.australia_batch`, evaluated by
 *    the caller from the typed flag registry; a throw is closed) AND the database finds an active, approved AU rate table of its own.
 *  - A line holds ONLY references and the facts a courier needs: the Medusa order and line item ids (copied by the database from the
 *    job, never supplied), an opaque recipient reference into Medusa's address book (no name or address lives in Neon), the declared
 *    value, parcel facts, customs document references and later the carrier tracking. What was attached never changes.
 *  - A decision (from the pure evaluator in packages/commerce) is accepted only for the active table it names, only with the trigger the
 *    database's own clock and line count support, and only if it accounts for every attached line exactly once. The database does NOT
 *    recompute costs.
 *  - Only the line's own customer can accept an alternative or choose a refund; anyone else gets NOT_FOUND.
 *
 * The caller supplies a `query` (a pg Pool or PoolClient); this module opens no connection and reads no environment.
 */
export type BatchActor = Readonly<{ actorUserId: string; actorRole: string }>;
type Flag = Readonly<{ australiaBatchEnabled: () => boolean }>;
const flagValue = (evaluate: () => boolean) => { try { return evaluate() === true; } catch { return false; } };
const opsActor = (actor: BatchActor) => UUID.test(actor.actorUserId) && OPS_ROLES.has(actor.actorRole);

export async function openShippingBatch(db: Query, flag: Flag, input: BatchActor & Readonly<{ batchId: string; storefrontId: string }>): Promise<boolean> {
  requireShipping(UUID.test(input.batchId) && STOREFRONT.test(input.storefrontId) && opsActor(input));
  return callShipping(db, "SELECT vynvori_production.open_shipping_batch($1,$2,$3,$4,$5) AS created",
    [input.batchId, input.storefrontId, input.actorUserId, input.actorRole, flagValue(flag.australiaBatchEnabled)], row => row.created === true);
}

export type AttachLineInput = BatchActor & Readonly<{
  lineId: string; batchId: string; jobId: string;
  /** Opaque reference to the recipient's shipping address in Medusa. */
  recipientRef: string;
  declaredValueMinor: number; currency: string;
  weightGrams: number; lengthMm: number; widthMm: number; heightMm: number;
  customsDocumentRefs: readonly string[];
  /** From the order as it was sold: when the customer's contractual wait ends, and the delivery date promised. */
  waitCeilingAt: string; promisedDeliveryBy: string;
  /** The rate table version the customer's ETA was grounded in at checkout. */
  quotedRateTableId: string;
}>;
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
const validTime = (value: string) => typeof value === "string" && !Number.isNaN(Date.parse(value));

export async function attachShippingBatchLine(db: Query, flag: Flag, input: AttachLineInput): Promise<boolean> {
  requireShipping(UUID.test(input.lineId) && UUID.test(input.batchId) && UUID.test(input.jobId) && UUID.test(input.quotedRateTableId) && REF.test(input.recipientRef)
    && positive(input.declaredValueMinor) && /^[A-Z]{3}$/.test(input.currency) && positive(input.weightGrams) && positive(input.lengthMm) && positive(input.widthMm)
    && positive(input.heightMm) && input.customsDocumentRefs.length >= 1 && input.customsDocumentRefs.every(ref => REF.test(ref))
    && validTime(input.waitCeilingAt) && validTime(input.promisedDeliveryBy) && opsActor(input));
  return callShipping(db, "SELECT vynvori_production.attach_shipping_batch_line($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::timestamptz,$13::timestamptz,$14,$15,$16,$17) AS attached",
    [input.lineId, input.batchId, input.jobId, input.recipientRef, input.declaredValueMinor, input.currency, input.weightGrams, input.lengthMm, input.widthMm, input.heightMm,
      JSON.stringify(input.customsDocumentRefs), input.waitCeilingAt, input.promisedDeliveryBy, input.quotedRateTableId, input.actorUserId, input.actorRole, flagValue(flag.australiaBatchEnabled)],
    row => row.attached === true);
}

/** Removes an attached line from an open batch (an order cancelled, a hold, a wrong parcel). The line and its history stay. */
export async function detachShippingBatchLine(db: Query, input: BatchActor & Readonly<{ lineId: string; reasonCode: string; evidenceRef: string }>): Promise<boolean> {
  requireShipping(UUID.test(input.lineId) && CODE.test(input.reasonCode) && REF.test(input.evidenceRef) && opsActor(input));
  return callShipping(db, "SELECT vynvori_production.detach_shipping_batch_line($1,$2,$3,$4,$5) AS removed", [input.lineId, input.actorUserId, input.actorRole, input.reasonCode, input.evidenceRef], row => row.removed === true);
}

/** The shape of `ShippingBatchDecisionV1` in packages/commerce (`toBatchDecision`). Validated by the database, which also binds it to the active table. */
export type BatchDecisionInput = Readonly<{
  schemaVersion: "shipping-batch-decision.v1"; trigger: "threshold" | "deadline"; tableId: string; tableSha256: string; evaluatedAt: string;
  dispatchLineIds: readonly string[];
  directLines: readonly Readonly<{ lineId: string }>[];
  consentLines: readonly Readonly<{ lineId: string; alternatives: readonly Readonly<{ method: string }>[] }>[];
}>;

export async function settleShippingBatch(db: Query, flag: Flag, input: BatchActor & Readonly<{ batchId: string; decision: BatchDecisionInput }>):
  Promise<Readonly<{ state: "dispatched" | "closed"; manifestSha256: string; replayed: boolean }>> {
  requireShipping(UUID.test(input.batchId) && opsActor(input) && typeof input.decision === "object" && input.decision !== null);
  return callShipping(db, "SELECT out_state, out_manifest_sha256, out_replayed FROM vynvori_production.settle_shipping_batch($1,$2::jsonb,$3,$4,$5)",
    [input.batchId, JSON.stringify(input.decision), input.actorUserId, input.actorRole, flagValue(flag.australiaBatchEnabled)],
    row => ({ state: row.out_state as "dispatched" | "closed", manifestSha256: String(row.out_manifest_sha256), replayed: row.out_replayed === true }));
}

/** Sets once the international bundle's tracking (omit `lineId`) or a line's own carrier tracking. A different value later is REPLAY_CONTENT_MISMATCH. */
export async function recordShippingTracking(db: Query, input: BatchActor & Readonly<{ batchId: string; lineId?: string; trackingRef: string }>): Promise<boolean> {
  requireShipping(UUID.test(input.batchId) && (input.lineId === undefined || UUID.test(input.lineId)) && REF.test(input.trackingRef) && opsActor(input));
  return callShipping(db, "SELECT vynvori_production.record_shipping_tracking($1,$2,$3,$4,$5) AS recorded", [input.batchId, input.lineId ?? null, input.trackingRef, input.actorUserId, input.actorRole], row => row.recorded === true);
}

/** The customer's own consent or refund choice for an offered alternative. `ownerUserId` is the verified customer; any other id gets NOT_FOUND. */
export async function recordShippingCustomerDecision(db: Query, input: Readonly<{ lineId: string; ownerUserId: string } & (
  { decision: "accept_alternative"; method: "direct" | "consolidated_late" } | { decision: "cancel_and_refund" })>): Promise<boolean> {
  requireShipping(UUID.test(input.lineId) && UUID.test(input.ownerUserId));
  const method = input.decision === "accept_alternative" ? input.method : null;
  requireShipping(input.decision === "cancel_and_refund" || method === "direct" || method === "consolidated_late");
  return callShipping(db, "SELECT vynvori_production.record_shipping_customer_decision($1,$2,$3,$4) AS recorded", [input.lineId, input.decision, method, input.ownerUserId], row => row.recorded === true);
}

export type BatchLineForEvaluation = Readonly<{
  lineId: string;
  parcel: Readonly<{ weightGrams: number; lengthMm: number; widthMm: number; heightMm: number; declaredValueMinor: number }>;
  attachedAt: string; waitCeilingAt: string; promisedDeliveryBy: string;
}>;
/** The attached lines of a batch in the shape the pure evaluator takes. Read-only. */
export async function listAttachedLinesForEvaluation(db: Query, batchId: string): Promise<BatchLineForEvaluation[]> {
  requireShipping(UUID.test(batchId));
  const rows = (await db.query(
    `SELECT id, weight_grams, length_mm, width_mm, height_mm, declared_value_minor, attached_at, wait_ceiling_at, promised_delivery_by
       FROM vynvori_production.shipping_batch_lines WHERE batch_id = $1 AND line_state = 'attached' ORDER BY id`, [batchId])).rows;
  return rows.map(row => ({
    lineId: String(row.id),
    parcel: { weightGrams: Number(row.weight_grams), lengthMm: Number(row.length_mm), widthMm: Number(row.width_mm), heightMm: Number(row.height_mm), declaredValueMinor: Number(row.declared_value_minor) },
    attachedAt: iso(row.attached_at), waitCeilingAt: iso(row.wait_ceiling_at), promisedDeliveryBy: iso(row.promised_delivery_by),
  }));
}

/** The frozen manifest of a settled batch with the tracking recorded since: one entry per dispatched line. `null` until the batch is settled. */
export async function getShippingBatchManifest(db: Query, batchId: string): Promise<Record<string, unknown> | null> {
  requireShipping(UUID.test(batchId));
  const row = (await db.query("SELECT vynvori_production.shipping_batch_manifest($1) AS manifest", [batchId])).rows[0];
  return row && row.manifest ? (row.manifest as Record<string, unknown>) : null;
}
