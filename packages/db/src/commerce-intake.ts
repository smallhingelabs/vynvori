import "server-only";
import { randomUUID } from "node:crypto";
import {
  OrderCanceledEventV1Schema, OrderPaidVerifiedEventV1Schema, PaymentRefundedEventV1Schema, type OrderPaidVerifiedEventV1,
} from "@vynvori/contracts/commerce-events";
import {
  CommerceStoreError, enqueueOutbox, getQuoteForOwner, markInboxEvent, receiveInboxEvent, type CommerceDb, type InboxEvent,
} from "./commerce-store";

/**
 * M4 S8 order intake (ADR-0030 D9, D10). The ONE transaction that turns a fetched-and-verified capture into Neon state: the inbox
 * row, the order mirror, the capture history row, one production job per personalized line (only through the production
 * journal's definer function `intake_production_job`), and one `commerce.order_paid_verified.v1` outbox row. Verification itself
 * happens before this, in `@vynvori/commerce` (commerce-ingest.ts); this module trusts nothing it is handed beyond its shape and
 * re-checks what the database can check (owner, version, uniqueness). Quarantine and parking are their own transactions that
 * create no order, job, entitlement or outbox row. It never connects to Medusa's database, and it imports nothing from the ledger
 * (D13). No number has a default.
 */
export type CommerceConn = CommerceDb & { release(destroy?: boolean): void };
/** A pg Pool (or anything that hands out an exclusive connection). A bare Client is not accepted: it cannot isolate transactions. */
export type CommercePool = { connect(): Promise<CommerceConn> };

export type IntakeEvent = Readonly<{ producer: string; eventId: string; nonce: string; eventType: string; envelope: Record<string, unknown> }>;
export type VerifiedOrder = Readonly<{
  medusaOrderId: string; ownerUserId: string; medusaCustomerId: string; storefrontId: string; medusaSalesChannelId: string;
  medusaRegionId: string; shippingOptionIds: readonly string[]; currency: string; totalMinor: number; capturedMinor: number;
  medusaCaptureId: string; disputeStatus: "none" | "unknown"; sandbox: boolean; placedAt: string; verifiedAt: string;
}>;
export type VerifiedLine = Readonly<{
  medusaLineItemId: string; quoteId: string; compositionId: string; compositionVersionId: string; sceneSha256: string;
  printProfileId: string; printProfileVersion: string;
}>;
export type IntakeOutcome =
  | { kind: "ingested"; inboxId: string; jobs: { medusaLineItemId: string; jobId: string; created: boolean }[]; outboxId: string }
  | { kind: "already_ingested"; inboxId: string }
  | { kind: "duplicate"; inboxId: string; status: InboxEvent["status"] }
  | { kind: "event_conflict"; inboxId: string }
  /** The order is already mirrored but this event's verified facts differ (total, owner, brand or line/quote set): quarantined. */
  | { kind: "order_drift"; inboxId: string }
  /** A quote on this order already backs a job on another order or line: NOTHING was committed; the caller quarantines. */
  | { kind: "quote_reused" };
export type HeldOutcome = { kind: "quarantined" | "parked"; inboxId: string; findingRaised: boolean } | { kind: "duplicate"; inboxId: string; status: InboxEvent["status"] } | { kind: "event_conflict"; inboxId: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MEDUSA_ID = /^[A-Za-z0-9_]{1,128}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const STOREFRONT = /^[a-z][a-z0-9-]{1,30}$/;
const CODE = /^[A-Z][A-Z0-9_]{1,63}$/;
const PROJECT = /^.{1,256}$/s;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** The outbox topic M5 consumes (reconciliation C-04). */
export const ORDER_PAID_VERIFIED_TOPIC = "commerce.order_paid_verified.v1";
/** Technical bound: S6 completes carts of at most this many personalized lines (commerce-http MAX_CHECKOUT_QUOTES). */
const MAX_LINES = 50;

const invalid = (): never => { throw new CommerceStoreError("INVALID_ARGUMENT"); };
const check = (ok: boolean) => { if (!ok) invalid(); };
const amount = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

async function inTransaction<T>(pool: CommercePool, work: (tx: CommerceDb) => Promise<T>): Promise<T> {
  if (!pool || typeof pool.connect !== "function") invalid();
  const conn = await pool.connect();
  let broken = false;
  try {
    await conn.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const result = await work(conn);
    await conn.query("COMMIT");
    return result;
  } catch (error) {
    try { await conn.query("ROLLBACK"); } catch { broken = true; }
    throw error;
  } finally { conn.release(broken); }
}

/** Inserts the event once (or finds it) and locks its row for the rest of the transaction, so concurrent deliveries serialize. */
async function lockedInbox(tx: CommerceDb, event: IntakeEvent): Promise<{ event: InboxEvent; conflict: boolean }> {
  const received = await receiveInboxEvent(tx, { producer: event.producer, eventId: event.eventId, nonce: event.nonce, eventType: event.eventType, envelope: event.envelope });
  if (received.outcome === "duplicate" && !received.samePayload) return { event: received.event, conflict: true };
  const row = (await tx.query<{ status: InboxEvent["status"] }>(`SELECT status FROM vynvori_commerce.integration_inbox WHERE id = $1::bigint FOR UPDATE`, [received.event.id])).rows[0];
  if (!row) throw new CommerceStoreError("CORRUPT_ROW");
  return { event: { ...received.event, status: row.status }, conflict: false };
}

async function raiseFinding(tx: CommerceDb, input: { key: string; code: string; medusaOrderId: string | null; inboxId: string | null; detail: Record<string, unknown> }): Promise<boolean> {
  const inserted = await tx.query(
    `INSERT INTO vynvori_commerce.reconciliation_findings(id,finding_key,code,medusa_order_id,inbox_id,detail,state)
     VALUES($1,$2,$3,$4,$5::bigint,$6::jsonb,'open') ON CONFLICT (finding_key) DO NOTHING`,
    [randomUUID(), input.key, input.code, input.medusaOrderId, input.inboxId, JSON.stringify(input.detail)]);
  return inserted.rowCount === 1;
}

function checkEvent(event: IntakeEvent) {
  check(isRecord(event) && typeof event.producer === "string" && typeof event.eventId === "string" && typeof event.nonce === "string"
    && typeof event.eventType === "string" && isRecord(event.envelope));
}
/** Coarse detail only: ids and codes, never an address, payment detail, artwork or prompt (doc 10). */
function checkDetail(detail: Record<string, unknown>) {
  check(isRecord(detail) && Object.keys(detail).length <= 16 && Object.values(detail).every(value =>
    value === null || typeof value === "boolean" || (typeof value === "number" && Number.isSafeInteger(value)) || (typeof value === "string" && /^[A-Za-z0-9._:@-]{0,160}$/.test(value))));
}

// ---- Reads used by verification (owner mapping, frozen version) ---------------------------------------------------------

/** The verified user mapped to a Medusa customer in this Medusa project, only when the M1b mapping is `ready`. Never by email. */
export async function ownerForMedusaCustomer(db: CommerceDb, projectId: string, medusaCustomerId: string): Promise<string | null> {
  check(typeof projectId === "string" && PROJECT.test(projectId) && typeof medusaCustomerId === "string" && MEDUSA_ID.test(medusaCustomerId));
  const rows = (await db.query<{ user_id: string }>(
    `SELECT user_id::text AS user_id FROM vynvori_identity.commerce_mappings WHERE project_id = $1 AND customer_id = $2 AND state = 'ready'`,
    [projectId, medusaCustomerId])).rows;
  return rows.length === 1 ? rows[0]!.user_id : null;
}
/** The frozen version's scene hash, or null when the version is gone (it cannot be: quotes hold it ON DELETE RESTRICT). */
export async function sceneOfVersion(db: CommerceDb, compositionId: string, versionId: string): Promise<string | null> {
  check(typeof compositionId === "string" && UUID.test(compositionId) && typeof versionId === "string" && UUID.test(versionId));
  const row = (await db.query<{ scene_sha256: string }>(
    `SELECT scene_sha256 FROM vynvori_composition.composition_versions WHERE composition_id = $1 AND id = $2`, [compositionId, versionId])).rows[0];
  return row ? row.scene_sha256 : null;
}
export { getQuoteForOwner };

// ---- The intake transaction (D9) ----------------------------------------------------------------------------------------

function checkIntake(order: VerifiedOrder, lines: readonly VerifiedLine[]) {
  check(isRecord(order) && MEDUSA_ID.test(order.medusaOrderId) && UUID.test(order.ownerUserId) && MEDUSA_ID.test(order.medusaCustomerId)
    && STOREFRONT.test(order.storefrontId) && MEDUSA_ID.test(order.medusaSalesChannelId) && MEDUSA_ID.test(order.medusaRegionId)
    && Array.isArray(order.shippingOptionIds) && order.shippingOptionIds.length >= 1 && order.shippingOptionIds.every(id => typeof id === "string" && MEDUSA_ID.test(id))
    && typeof order.currency === "string" && /^[a-z]{3}$/.test(order.currency) && amount(order.totalMinor) && order.capturedMinor === order.totalMinor
    && MEDUSA_ID.test(order.medusaCaptureId) && (order.disputeStatus === "none" || order.disputeStatus === "unknown") && typeof order.sandbox === "boolean"
    && ISO.test(order.placedAt) && ISO.test(order.verifiedAt));
  check(Array.isArray(lines) && lines.length >= 1 && lines.length <= MAX_LINES);
  const seenLines = new Set<string>(), seenQuotes = new Set<string>();
  for (const line of lines) {
    check(isRecord(line) && MEDUSA_ID.test(line.medusaLineItemId) && UUID.test(line.quoteId) && UUID.test(line.compositionId) && UUID.test(line.compositionVersionId)
      && HEX64.test(line.sceneSha256) && typeof line.printProfileId === "string" && line.printProfileId.length > 0 && typeof line.printProfileVersion === "string" && line.printProfileVersion.length > 0);
    check(!seenLines.has(line.medusaLineItemId) && !seenQuotes.has(line.quoteId));
    seenLines.add(line.medusaLineItemId); seenQuotes.add(line.quoteId);
  }
}

/**
 * Records one verified capture in ONE transaction. Idempotent three ways: the same event again is `duplicate`; a different event
 * for an order already mirrored (push and pull racing) is `already_ingested` and creates nothing; and every row has its own unique
 * key (order id, (order, line) for jobs, the outbox key). The caller must have verified everything first (commerce-ingest.ts).
 */
export async function recordVerifiedIntake(pool: CommercePool, event: IntakeEvent, order: VerifiedOrder, lines: readonly VerifiedLine[]): Promise<IntakeOutcome> {
  checkEvent(event); checkIntake(order, lines);
  try {
    return await intakeTransaction(pool, event, order, lines);
  } catch (error) {
    // The whole transaction rolled back: nothing (not even the inbox row) was committed. The caller quarantines in its own one.
    const pg = error as { code?: unknown; constraint?: unknown };
    if (pg && pg.code === "23505" && pg.constraint === "production_jobs_quote_once") return { kind: "quote_reused" };
    throw error;
  }
}

async function intakeTransaction(pool: CommercePool, event: IntakeEvent, order: VerifiedOrder, lines: readonly VerifiedLine[]): Promise<IntakeOutcome> {
  return inTransaction(pool, async tx => {
    const inbox = await lockedInbox(tx, event);
    if (inbox.conflict) return { kind: "event_conflict", inboxId: inbox.event.id };
    if (inbox.event.status === "processed" || inbox.event.status === "quarantined") return { kind: "duplicate", inboxId: inbox.event.id, status: inbox.event.status };
    const mirrored = (await tx.query(
      `INSERT INTO vynvori_commerce.commerce_orders(medusa_order_id,owner_user_id,medusa_customer_id,storefront_id,medusa_sales_channel_id,medusa_region_id,
         shipping_option_ids,currency,total_minor,captured_minor,medusa_capture_id,dispute_status_at_intake,sandbox,inbox_id,placed_at,verified_at)
       VALUES($1,$2,$3,$4,$5,$6,$7::text[],$8,$9,$10,$11,$12,$13,$14::bigint,$15,$16) ON CONFLICT (medusa_order_id) DO NOTHING`,
      [order.medusaOrderId, order.ownerUserId, order.medusaCustomerId, order.storefrontId, order.medusaSalesChannelId, order.medusaRegionId,
        [...order.shippingOptionIds], order.currency, order.totalMinor, order.capturedMinor, order.medusaCaptureId, order.disputeStatus, order.sandbox,
        inbox.event.id, order.placedAt, order.verifiedAt])).rowCount === 1;
    if (!mirrored) {
      // Another event (the push or the pull) already ingested this order. Nothing new is created; but if THIS event's verified
      // facts differ from the mirror (Medusa changed the order, or a line was added), it is quarantined with a finding rather
      // than silently marked done (security review M2). The capture id may differ legitimately (push names one capture, the
      // pull records the latest), so it is not compared.
      const mirror = (await tx.query<{ owner_user_id: string; storefront_id: string; currency: string; total_minor: string }>(
        `SELECT owner_user_id::text AS owner_user_id, storefront_id, currency, total_minor::text AS total_minor FROM vynvori_commerce.commerce_orders WHERE medusa_order_id = $1`,
        [order.medusaOrderId])).rows[0];
      const jobs = (await tx.query<{ line: string; quote: string }>(
        `SELECT medusa_line_item_id AS line, quote_id::text AS quote FROM vynvori_production.production_jobs WHERE medusa_order_id = $1`, [order.medusaOrderId])).rows;
      const mirroredLines = jobs.map(job => `${job.line}:${job.quote}`).sort().join(","), eventLines = lines.map(line => `${line.medusaLineItemId}:${line.quoteId}`).sort().join(",");
      if (!mirror || mirror.owner_user_id !== order.ownerUserId || mirror.storefront_id !== order.storefrontId || mirror.currency !== order.currency
        || mirror.total_minor !== String(order.totalMinor) || mirroredLines !== eventLines) {
        await markInboxEvent(tx, inbox.event.id, "quarantined", "ORDER_DRIFT");
        await raiseFinding(tx, { key: `inbox:${inbox.event.id}:quarantine`, code: "ORDER_DRIFT", medusaOrderId: order.medusaOrderId, inboxId: inbox.event.id,
          detail: { mirroredLines: jobs.length, eventLines: lines.length } });
        return { kind: "order_drift", inboxId: inbox.event.id };
      }
      await markInboxEvent(tx, inbox.event.id, "processed", null);
      return { kind: "already_ingested", inboxId: inbox.event.id };
    }
    await tx.query(
      `INSERT INTO vynvori_commerce.commerce_order_events(medusa_order_id,kind,medusa_ref_id,amount_minor,inbox_id) VALUES($1,'payment_captured',$2,$3,$4::bigint)`,
      [order.medusaOrderId, order.medusaCaptureId, order.capturedMinor, inbox.event.id]);
    const jobs: { medusaLineItemId: string; jobId: string; created: boolean }[] = [];
    for (const line of lines) {
      const row = (await tx.query<{ job_id: string; created: boolean }>(
        `SELECT job_id::text AS job_id, created FROM vynvori_production.intake_production_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [randomUUID(), order.medusaOrderId, line.medusaLineItemId, order.ownerUserId, order.storefrontId, line.quoteId, line.compositionId,
          line.compositionVersionId, line.sceneSha256, line.printProfileId, line.printProfileVersion])).rows[0];
      if (!row) throw new CommerceStoreError("CORRUPT_ROW");
      jobs.push({ medusaLineItemId: line.medusaLineItemId, jobId: row.job_id, created: row.created });
    }
    const key = `order_paid_verified:${order.medusaOrderId}`;
    const message: OrderPaidVerifiedEventV1 = OrderPaidVerifiedEventV1Schema.parse({
      eventId: key, eventType: ORDER_PAID_VERIFIED_TOPIC, occurredAt: order.verifiedAt, producer: "vynvori-commerce", schemaVersion: 1,
      aggregateType: "order", aggregateId: order.medusaOrderId, correlationId: `${event.producer}:${event.eventId}`.slice(0, 160).replace(/[^A-Za-z0-9._:-]/g, "_"), idempotencyKey: key,
      payload: { medusaOrderId: order.medusaOrderId, storefrontId: order.storefrontId, verifiedAt: order.verifiedAt,
        lines: lines.map((line, index) => ({ medusaLineItemId: line.medusaLineItemId, productionJobId: jobs[index]!.jobId, quoteId: line.quoteId,
          compositionVersionId: line.compositionVersionId, sceneSha256: line.sceneSha256 })) },
    });
    const outbox = await enqueueOutbox(tx, { topic: ORDER_PAID_VERIFIED_TOPIC, aggregateId: order.medusaOrderId, idempotencyKey: key, payload: message as unknown as Record<string, unknown> });
    await markInboxEvent(tx, inbox.event.id, "processed", null);
    return { kind: "ingested", inboxId: inbox.event.id, jobs, outboxId: outbox.id };
  });
}

/**
 * Quarantines the event (D9: any verification mismatch): the inbox row moves to quarantined with a coarse code and a finding is
 * raised for a human. Nothing else is created, and nothing auto-corrects. An already processed event is never quarantined.
 */
export async function recordQuarantine(pool: CommercePool, event: IntakeEvent, input: { code: string; medusaOrderId: string | null; detail: Record<string, unknown> }): Promise<HeldOutcome> {
  checkEvent(event); check(isRecord(input) && CODE.test(input.code) && (input.medusaOrderId === null || MEDUSA_ID.test(input.medusaOrderId))); checkDetail(input.detail);
  return inTransaction(pool, async tx => {
    const inbox = await lockedInbox(tx, event);
    if (inbox.conflict) return { kind: "event_conflict", inboxId: inbox.event.id };
    if (inbox.event.status === "processed") return { kind: "duplicate", inboxId: inbox.event.id, status: inbox.event.status };
    if (inbox.event.status !== "quarantined") await markInboxEvent(tx, inbox.event.id, "quarantined", input.code);
    const raised = await raiseFinding(tx, { key: `inbox:${inbox.event.id}:quarantine`, code: input.code, medusaOrderId: input.medusaOrderId, inboxId: inbox.event.id, detail: input.detail });
    return { kind: "quarantined", inboxId: inbox.event.id, findingRaised: raised };
  });
}

/**
 * Parks the event: Medusa was unavailable (`withFinding: false`, the reconciler retries), or the order holds a line kind M4 does
 * not handle, such as a credit package (`withFinding: true`: grants nothing, a human looks). A parked event can still be processed
 * or quarantined later; a processed or quarantined one is left as it is.
 */
export async function recordParked(pool: CommercePool, event: IntakeEvent, input: { code: string; medusaOrderId: string | null; detail: Record<string, unknown>; withFinding: boolean }): Promise<HeldOutcome> {
  checkEvent(event); check(isRecord(input) && CODE.test(input.code) && (input.medusaOrderId === null || MEDUSA_ID.test(input.medusaOrderId)) && typeof input.withFinding === "boolean"); checkDetail(input.detail);
  return inTransaction(pool, async tx => {
    const inbox = await lockedInbox(tx, event);
    if (inbox.conflict) return { kind: "event_conflict", inboxId: inbox.event.id };
    if (inbox.event.status === "processed" || inbox.event.status === "quarantined") return { kind: "duplicate", inboxId: inbox.event.id, status: inbox.event.status };
    if (inbox.event.status === "received") await markInboxEvent(tx, inbox.event.id, "parked", input.code);
    const raised = input.withFinding
      ? await raiseFinding(tx, { key: `inbox:${inbox.event.id}:park:${input.code}`, code: input.code, medusaOrderId: input.medusaOrderId, inboxId: inbox.event.id, detail: input.detail })
      : false;
    return { kind: "parked", inboxId: inbox.event.id, findingRaised: raised };
  });
}

// ---- M4 S10 refund, cancel and out-of-order (ADR-0030 D10) ---------------------------------------------------------------

/** The authoritative refund and cancel state of one order, as fetched from Medusa by `ingestReversal` (commerce-ingest.ts). */
export type VerifiedReversal = Readonly<{
  medusaOrderId: string; orderCanceled: boolean; capturedMinor: number; refundedMinor: number;
  refunds: readonly Readonly<{ medusaRefundId: string; amountMinor: number }>[]; verifiedAt: string;
}>;
export type ReversalOutcome =
  /** Jobs moved to `cancelled_before_release` (and entitlements to refunded or revoked) in this transaction. */
  | { kind: "reversed"; inboxId: string; jobsCancelled: number; refundsRecorded: number; canceledRecorded: boolean }
  /** A partial refund: history recorded and an open finding raised; jobs stay pending (held for a human; M5 re-fetches). */
  | { kind: "partial_refund"; inboxId: string; refundsRecorded: number }
  /** Everything was already recorded, or the jobs were already cancelled (a late refund): history appended, nothing else moved. */
  | { kind: "recorded"; inboxId: string; refundsRecorded: number; canceledRecorded: boolean }
  /** Medusa shows nothing captured (an authorized-only cancel): nothing to reverse. */
  | { kind: "nothing_captured"; inboxId: string }
  /** Captured but not ingested yet: parked (with one finding per order) and looked at again by the reconciler. */
  | { kind: "not_ingested"; inboxId: string }
  | { kind: "duplicate"; inboxId: string; status: InboxEvent["status"] }
  | { kind: "event_conflict"; inboxId: string };
export const ORDER_CANCELED_TOPIC = "commerce.order_canceled.v1";
export const PAYMENT_REFUNDED_TOPIC = "commerce.payment_refunded.v1";
/** Technical bound on refunds per order in one fetch (Medusa answers one order's payment state). */
const MAX_REFUNDS = 200;

function checkReversal(reversal: VerifiedReversal) {
  check(isRecord(reversal) && MEDUSA_ID.test(reversal.medusaOrderId) && typeof reversal.orderCanceled === "boolean" && amount(reversal.capturedMinor)
    && amount(reversal.refundedMinor) && reversal.refundedMinor <= reversal.capturedMinor && ISO.test(reversal.verifiedAt)
    && Array.isArray(reversal.refunds) && reversal.refunds.length <= MAX_REFUNDS);
  const seen = new Set<string>();
  let sum = 0;
  for (const refund of reversal.refunds) {
    check(isRecord(refund) && MEDUSA_ID.test(refund.medusaRefundId) && amount(refund.amountMinor) && !seen.has(refund.medusaRefundId));
    seen.add(refund.medusaRefundId); sum += refund.amountMinor;
  }
  check(sum === reversal.refundedMinor);
}

/**
 * Records one order's refunds and cancel (D10) in ONE transaction. History is appended (one `commerce_order_events` row per
 * refund id and one per cancel, each unique), never erased. When the order is fully reversed (cancelled, or refunded up to the
 * captured amount the mirror verified), every job still pending moves to `cancelled_before_release` through the production
 * definer, and every live entitlement moves to `refunded` (money returned) or `revoked`. A partial refund only records and raises
 * a finding: the job stays pending, and the release step (M5) re-fetches the payment state. One outbox row per newly recorded
 * refund and per cancel. Idempotent: the same event is `duplicate`; another event for the same facts records nothing new.
 */
export async function recordReversal(pool: CommercePool, event: IntakeEvent, reversal: VerifiedReversal): Promise<ReversalOutcome> {
  checkEvent(event); checkReversal(reversal);
  return inTransaction(pool, async tx => {
    const inbox = await lockedInbox(tx, event);
    if (inbox.conflict) return { kind: "event_conflict", inboxId: inbox.event.id };
    if (inbox.event.status === "processed" || inbox.event.status === "quarantined") return { kind: "duplicate", inboxId: inbox.event.id, status: inbox.event.status };
    const orderId = reversal.medusaOrderId;
    const mirror = (await tx.query<{ captured_minor: string; inbox_id: string }>(
      `SELECT captured_minor::text AS captured_minor, inbox_id::text AS inbox_id FROM vynvori_commerce.commerce_orders WHERE medusa_order_id = $1`, [orderId])).rows[0];
    if (!mirror) {
      if (reversal.capturedMinor === 0) { await markInboxEvent(tx, inbox.event.id, "processed", null); return { kind: "nothing_captured", inboxId: inbox.event.id }; }
      // Captured, refunded or cancelled, and not ingested (yet): an intake may be in flight, or the capture was quarantined. The
      // event waits for the reconciler; a human is told once per order.
      if (inbox.event.status === "received") await markInboxEvent(tx, inbox.event.id, "parked", "ORDER_NOT_INGESTED");
      await raiseFinding(tx, { key: `order:${orderId}:reversal_before_intake`, code: "REVERSAL_BEFORE_INTAKE", medusaOrderId: orderId, inboxId: inbox.event.id,
        detail: { refundedMinor: reversal.refundedMinor, orderCanceled: reversal.orderCanceled } });
      return { kind: "not_ingested", inboxId: inbox.event.id };
    }
    // One reversal per order at a time (security review H1): every reversal of this order locks the inbox row of the event that
    // created the mirror, a row the runtime already updates, so no new privilege is needed. Two reversals that each saw only their
    // own refund would otherwise both judge the order "partial" under READ COMMITTED and leave its jobs pending. No cycle: a
    // reversal holds only its own event's row before this, and intake never locks another event's row.
    await tx.query(`SELECT 1 FROM vynvori_commerce.integration_inbox WHERE id = $1::bigint FOR UPDATE`, [mirror.inbox_id]);
    const correlationId = `${event.producer}:${event.eventId}`.slice(0, 160).replace(/[^A-Za-z0-9._:-]/g, "_");
    let refundsRecorded = 0, canceledRecorded = false;
    const newRefunds: string[] = [];
    for (const refund of reversal.refunds) {
      const added = (await tx.query(
        `INSERT INTO vynvori_commerce.commerce_order_events(medusa_order_id,kind,medusa_ref_id,amount_minor,inbox_id) VALUES($1,'payment_refunded',$2,$3,$4::bigint)
         ON CONFLICT (medusa_order_id, kind, medusa_ref_id) DO NOTHING`, [orderId, refund.medusaRefundId, refund.amountMinor, inbox.event.id])).rowCount === 1;
      if (!added) continue;
      refundsRecorded++; newRefunds.push(refund.medusaRefundId);
      const key = `payment_refunded:${refund.medusaRefundId}`;
      const message = PaymentRefundedEventV1Schema.parse({
        eventId: key, eventType: PAYMENT_REFUNDED_TOPIC, occurredAt: reversal.verifiedAt, producer: "vynvori-reconciler", schemaVersion: 1,
        aggregateType: "order", aggregateId: orderId, correlationId, idempotencyKey: key, payload: { medusaOrderId: orderId, medusaRefundId: refund.medusaRefundId } });
      await enqueueOutbox(tx, { topic: PAYMENT_REFUNDED_TOPIC, aggregateId: orderId, idempotencyKey: key, payload: message as unknown as Record<string, unknown> });
    }
    if (reversal.orderCanceled) {
      canceledRecorded = (await tx.query(
        `INSERT INTO vynvori_commerce.commerce_order_events(medusa_order_id,kind,medusa_ref_id,amount_minor,inbox_id) VALUES($1,'order_canceled',$1,NULL,$2::bigint)
         ON CONFLICT (medusa_order_id, kind, medusa_ref_id) DO NOTHING`, [orderId, inbox.event.id])).rowCount === 1;
      if (canceledRecorded) {
        const key = `order_canceled:${orderId}`;
        const message = OrderCanceledEventV1Schema.parse({
          eventId: key, eventType: ORDER_CANCELED_TOPIC, occurredAt: reversal.verifiedAt, producer: "vynvori-reconciler", schemaVersion: 1,
          aggregateType: "order", aggregateId: orderId, correlationId, idempotencyKey: key, payload: { medusaOrderId: orderId } });
        await enqueueOutbox(tx, { topic: ORDER_CANCELED_TOPIC, aggregateId: orderId, idempotencyKey: key, payload: message as unknown as Record<string, unknown> });
      }
    }
    // Fully reversed against the captured amount the MIRROR verified at intake, not a number this event carries.
    const recordedRefunds = (await tx.query<{ refunded: string }>(
      `SELECT COALESCE(sum(amount_minor), 0)::text AS refunded FROM vynvori_commerce.commerce_order_events WHERE medusa_order_id = $1 AND kind = 'payment_refunded'`, [orderId])).rows[0];
    if (!recordedRefunds) throw new CommerceStoreError("CORRUPT_ROW");
    const refunded = BigInt(recordedRefunds.refunded), captured = BigInt(mirror.captured_minor);
    const canceled = reversal.orderCanceled || (await tx.query(
      `SELECT 1 FROM vynvori_commerce.commerce_order_events WHERE medusa_order_id = $1 AND kind = 'order_canceled'`, [orderId])).rowCount === 1;
    if (canceled || refunded >= captured) {
      const reason = canceled ? "ORDER_CANCELED" : "FULL_REFUND";
      const moved = (await tx.query<{ moved: number }>(`SELECT vynvori_production.cancel_production_jobs_before_release($1, $2) AS moved`, [orderId, reason])).rows[0];
      await tx.query(
        `UPDATE vynvori_commerce.digital_entitlements SET status = $2 WHERE medusa_order_id = $1 AND status IN ('paid_pending_artifact', 'under_review', 'ready')`,
        [orderId, refunded > 0n ? "refunded" : "revoked"]);
      await markInboxEvent(tx, inbox.event.id, "processed", null);
      if (!moved) throw new CommerceStoreError("CORRUPT_ROW");
      const jobsCancelled = Number(moved.moved);
      // A job that is neither pending nor cancelled (production_exception today; a released state once M5 adds one) is not
      // touched by the cancel function: a human is told (security review L2).
      const stuck = (await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM vynvori_production.production_jobs WHERE medusa_order_id = $1 AND state <> 'cancelled_before_release'`, [orderId])).rows[0];
      if (stuck && stuck.n > 0) await raiseFinding(tx, { key: `order:${orderId}:reversal_not_applied`, code: "REVERSAL_NOT_APPLIED", medusaOrderId: orderId,
        inboxId: inbox.event.id, detail: { jobs: stuck.n, orderCanceled: canceled } });
      if (jobsCancelled === 0) return { kind: "recorded", inboxId: inbox.event.id, refundsRecorded, canceledRecorded };
      return { kind: "reversed", inboxId: inbox.event.id, jobsCancelled, refundsRecorded, canceledRecorded };
    }
    for (const refundId of newRefunds) {
      await raiseFinding(tx, { key: `order:${orderId}:partial_refund:${refundId}`, code: "PARTIAL_REFUND", medusaOrderId: orderId, inboxId: inbox.event.id,
        detail: { refundedMinor: Number(refunded), capturedMinor: Number(captured) } });
    }
    await markInboxEvent(tx, inbox.event.id, "processed", null);
    if (newRefunds.length > 0) return { kind: "partial_refund", inboxId: inbox.event.id, refundsRecorded };
    return { kind: "recorded", inboxId: inbox.event.id, refundsRecorded, canceledRecorded };
  });
}

// ---- M4 S9 reconciler state (commerce 0004; ADR-0030 D8) ----------------------------------------------------------------

export type ReconcilePosition = Readonly<{ updatedAt: string; orderId: string }>;
export type ReconcileLease = Readonly<{ stream: string; token: string; after: ReconcilePosition | null }>;
const STREAM = /^[a-z][a-z0-9_]{1,40}$/;
const ORDER_ID = /^order_[A-Za-z0-9]{1,64}$/;

async function withConnection<T>(pool: CommercePool, work: (db: CommerceDb) => Promise<T>): Promise<T> {
  if (!pool || typeof pool.connect !== "function") invalid();
  const conn = await pool.connect();
  try { return await work(conn); } finally { conn.release(); }
}

/**
 * Takes the stream's lease for `leaseSeconds` (the operator's argument; no default) unless another run holds a live one, in
 * which case it returns null and the caller stops. The row is created on first use with no position (start of the listing).
 */
export async function claimReconcileCursor(pool: CommercePool, stream: string, leaseSeconds: number): Promise<ReconcileLease | null> {
  check(typeof stream === "string" && STREAM.test(stream) && Number.isSafeInteger(leaseSeconds) && leaseSeconds >= 1 && leaseSeconds <= 86400);
  return withConnection(pool, async db => {
    await db.query(`INSERT INTO vynvori_commerce.reconcile_cursors(stream) VALUES($1) ON CONFLICT (stream) DO NOTHING`, [stream]);
    const row = (await db.query<{ token: string; after_updated_at: string | null; after_id: string | null }>(
      `UPDATE vynvori_commerce.reconcile_cursors SET lease_token = gen_random_uuid(), lease_until = now() + make_interval(secs => $2)
        WHERE stream = $1 AND (lease_until IS NULL OR lease_until <= now())
        RETURNING lease_token::text AS token, to_char(after_updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS after_updated_at, after_id`,
      [stream, leaseSeconds])).rows[0];
    if (!row) return null;
    return { stream, token: row.token, after: row.after_updated_at && row.after_id ? { updatedAt: row.after_updated_at, orderId: row.after_id } : null };
  });
}

/** Moves the position forward under a live lease. False when the lease was lost (expired or taken): the caller stops. */
export async function advanceReconcileCursor(pool: CommercePool, lease: ReconcileLease, to: ReconcilePosition): Promise<boolean> {
  check(isRecord(lease) && STREAM.test(lease.stream) && UUID.test(lease.token) && isRecord(to) && ISO.test(to.updatedAt) && ORDER_ID.test(to.orderId));
  return withConnection(pool, async db => (await db.query(
    `UPDATE vynvori_commerce.reconcile_cursors SET after_updated_at = $3::timestamptz, after_id = $4
      WHERE stream = $1 AND lease_token = $2::uuid AND lease_until > now()`, [lease.stream, lease.token, to.updatedAt, to.orderId])).rowCount === 1);
}

/** Ends the run's lease (a crashed run's lease simply expires). */
export async function releaseReconcileCursor(pool: CommercePool, lease: ReconcileLease): Promise<void> {
  check(isRecord(lease) && STREAM.test(lease.stream) && UUID.test(lease.token));
  await withConnection(pool, db => db.query(
    `UPDATE vynvori_commerce.reconcile_cursors SET lease_token = NULL, lease_until = NULL WHERE stream = $1 AND lease_token = $2::uuid`, [lease.stream, lease.token]));
}

export type RecheckEvent = Readonly<{ inboxId: string; event: IntakeEvent }>;
/**
 * Inbox events that are waiting to be looked at again: `received` (a receiver that crashed after recording, before ingesting)
 * and `parked` for a reason that can change by itself (Medusa unavailable, not captured yet; S9's parked `NOT_HANDLED_YET` refund
 * and cancel hints, which S10 now handles; and S10's refund or cancel that came before intake, ONLY once the order has a mirror,
 * so one that never will (a quarantined capture) is not fetched again on every run: security review M1). The order id is read
 * from the stored envelope as a pointer only; the re-check fetches Medusa again. Keyset pages by inbox id, strictly after `afterInboxId`
 * (null: from the start), at most `limit` (the caller's page size). Paging, not "the oldest N", so that events which stay parked
 * (an order authorized but never captured) cannot starve newer ones.
 */
export async function eventsToRecheck(pool: CommercePool, limit: number, afterInboxId: string | null): Promise<RecheckEvent[]> {
  check(Number.isSafeInteger(limit) && limit >= 1 && limit <= 500 && (afterInboxId === null || (typeof afterInboxId === "string" && /^[1-9][0-9]{0,18}$/.test(afterInboxId))));
  return withConnection(pool, async db => (await db.query<{ id: string; producer: string; event_id: string; nonce: string; event_type: string; envelope: Record<string, unknown> }>(
    `SELECT id::text AS id, producer, event_id, nonce, event_type, envelope FROM vynvori_commerce.integration_inbox
      WHERE (status = 'received' OR (status = 'parked' AND (status_reason IN ('MEDUSA_UNAVAILABLE', 'NOT_CAPTURED', 'NOT_HANDLED_YET')
          OR (status_reason = 'ORDER_NOT_INGESTED' AND EXISTS (SELECT 1 FROM vynvori_commerce.commerce_orders o
            WHERE o.medusa_order_id = COALESCE(integration_inbox.envelope->>'orderId', integration_inbox.envelope->>'aggregateId'))))))
        AND id > $2::bigint
      ORDER BY id LIMIT $1`, [limit, afterInboxId ?? "0"])).rows
    .map(row => Object.freeze({ inboxId: row.id, event: Object.freeze({ producer: row.producer, eventId: row.event_id, nonce: row.nonce, eventType: row.event_type, envelope: row.envelope }) })));
}
