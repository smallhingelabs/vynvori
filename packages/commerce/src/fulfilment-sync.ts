import "server-only";
import type { MedusaPaymentStateV1 } from "@vynvori/contracts/commerce-internal";
import type { PaymentVerificationPort } from "@vynvori/contracts/production-internal";
import {
  FULFILMENT_COMMAND_PATH, FULFILMENT_COMMAND_REFUSALS, FULFILMENT_SIGNATURE_HEADER, FULFILMENT_TRACKING_REF, commandAudience, isIsoInstant, parseFulfilmentState, signFulfilment, updateAudience,
  verifyFulfilment, type FulfilmentCommandRefusal, type FulfilmentCommandV1, type FulfilmentKeyRing, type FulfilmentStateV1,
} from "./fulfilment-signature";

/**
 * M5 S12 Medusa fulfilment sync (ADR-0031 D9, D12 and the S12 addendum). Two planes, no shared transaction: Medusa owns the fulfilment,
 * Neon owns the production job, and this module carries facts between them.
 *
 *  - `syncRelease` is one bounded pass over one release. It asks Medusa for payment truth first: a refund, a cancel or an open dispute
 *    stops the job and nothing else happens. Then it READS the fulfilment, and only commands what the read shows is missing. An answer
 *    that does not arrive is `outcome_unknown`: the pass ends, and the next pass reads again before it commands. No loop, no blind retry.
 *  - `receiveFulfilmentUpdate` is the signed inbound door. A carrier status is evidence, stored once per event id. A Medusa update is
 *    only a hint: it triggers a pass, and nothing in it is believed.
 *  - `shipped` and `delivered` are decided by the database from the evidence of both sources, never here.
 *
 * Nothing has a default. No amount, address or customer value is read, sent, stored or logged here.
 */
export type SyncRelease = Readonly<{
  releaseId: string; storefrontId: string; medusaOrderId: string; medusaLineItemId: string; state: string; onHold: boolean; qaDecisionId: string; releasedAt: string;
  shippedTrackingRefs: readonly string[]; deliveredTrackingRefs: readonly string[];
}>;
type ReversalReason = "ORDER_CANCELED" | "PAYMENT_REFUNDED" | "PAYMENT_PARTIALLY_REFUNDED" | "PAYMENT_DISPUTED";
export type SyncEvidence = Readonly<{ eventId: string; storefrontId: string; releaseId: string; occurredAt: string }> & (
  | Readonly<{ source: "medusa"; status: "created" | "shipped" | "delivered" | "canceled"; medusaFulfillmentId: string; trackingRef: string | null }>
  | Readonly<{ source: "carrier"; status: "handed_over" | "in_transit" | "delivery_problem" | "delivered"; trackingRef: string }>
);
export interface FulfilmentStorePort {
  /** This storefront's release, or null: another brand's release does not exist here. */
  release(releaseId: string): Promise<SyncRelease | null>;
  openReleases(limit: number, afterReleaseId: string | null): Promise<readonly SyncRelease[]>;
  recordEvidence(evidence: SyncEvidence): Promise<Readonly<{ created: boolean; state: string }>>;
  reverse(input: Readonly<{ medusaOrderId: string; reason: ReversalReason; evidenceRef: string }>): Promise<Readonly<{ moved: number; alreadyStopped: number; delivered: number }>>;
}
export type FulfilmentAnswer =
  | Readonly<{ kind: "ok"; fulfilment: FulfilmentStateV1 | null }>
  | Readonly<{ kind: "refused"; code: FulfilmentCommandRefusal }>
  | Readonly<{ kind: "unavailable" }>;
export interface FulfilmentMedusaPort { send(command: FulfilmentCommandV1, signal: AbortSignal): Promise<FulfilmentAnswer> }
export type SyncDeps = Readonly<{
  payments: PaymentVerificationPort; medusa: FulfilmentMedusaPort; store: FulfilmentStorePort;
  /** `production.print_release`, evaluated by the caller. Only `true` lets a pass create a fulfilment; a throw is closed. */
  releaseEnabled: () => boolean;
}>;

export type SyncOutcome = Readonly<{ outcome:
  | "medusa_unavailable" | "outcome_unknown" | "order_missing" | "reversed" | "withheld_hold" | "withheld_flag" | "withheld_payment" | "withheld_state" | "tracking_ambiguous" | "tracking_missing" | "tracking_mismatch" | "synced"
  | `refused:${FulfilmentCommandRefusal}`; state: string }>;

const base = (release: SyncRelease) => ({ schemaVersion: "fulfilment-command.v1" as const, storefrontId: release.storefrontId, releaseId: release.releaseId, medusaOrderId: release.medusaOrderId, medusaLineItemId: release.medusaLineItemId });
const open = (evaluate: () => boolean) => { try { return evaluate() === true; } catch { return false; } };

/** D9 after release. Order of severity: a cancel, then a full or partial refund, then an open dispute. `unknown` is not a dispute. */
export function reversalOf(payment: MedusaPaymentStateV1): ReversalReason | null {
  if (payment.orderCanceled) return "ORDER_CANCELED";
  if (payment.refunds.length > 0 || payment.refundedMinor > 0) return payment.refundedMinor >= payment.capturedMinor ? "PAYMENT_REFUNDED" : "PAYMENT_PARTIALLY_REFUNDED";
  return payment.disputeStatus === "open" ? "PAYMENT_DISPUTED" : null;
}

/**
 * D9 for one order, whatever its jobs' states: the refund and cancel hints call this, so a released job stops as soon as Medusa says so
 * instead of at the next pass. Medusa is asked again; the hint itself is never believed. Null when there is nothing to reverse.
 */
export async function reverseOrder(deps: Pick<SyncDeps, "payments" | "store">, medusaOrderId: string, signal: AbortSignal): Promise<ReversalReason | null> {
  const paid = await deps.payments.fetchPaymentState(medusaOrderId, signal);
  if (paid.kind === "unavailable") throw new Error("Payment state unavailable");
  const reason = paid.kind === "found" ? reversalOf(paid.value) : null;
  if (reason) await deps.store.reverse({ medusaOrderId, reason, evidenceRef: `medusa-order:${medusaOrderId}` });
  return reason;
}

/** Stores what a Medusa read proved. The event ids come from Medusa's own fulfilment id, so a repeated read adds nothing. */
async function recordState(deps: SyncDeps, release: SyncRelease, seen: FulfilmentStateV1): Promise<string> {
  const facts: [Extract<SyncEvidence, { source: "medusa" }>["status"], string | null][] = [["created", seen.createdAt], ["canceled", seen.canceledAt], ["shipped", seen.shippedAt], ["delivered", seen.deliveredAt]];
  let state = release.state;
  for (const [status, occurredAt] of facts) {
    // Evidence is permanent, so a shipment is stored only once its one tracking number is also the carrier's. A missing or mistyped number
    // is reported by the caller instead, and once somebody corrects the label in Medusa, the next pass stores the corrected fact.
    if (occurredAt === null || (status === "shipped" && (seen.trackingRef === null || !release.shippedTrackingRefs.includes(seen.trackingRef)))) continue;
    state = (await deps.store.recordEvidence({
      source: "medusa", eventId: `${status}:${seen.fulfillmentId}`, storefrontId: release.storefrontId, releaseId: release.releaseId, status, occurredAt,
      medusaFulfillmentId: seen.fulfillmentId, trackingRef: status === "shipped" ? seen.trackingRef : null,
    })).state;
  }
  return state;
}

export async function syncRelease(deps: SyncDeps, release: SyncRelease, signal: AbortSignal): Promise<SyncOutcome> {
  const paid = await deps.payments.fetchPaymentState(release.medusaOrderId, signal).catch(() => ({ kind: "unavailable" as const }));
  if (paid.kind === "unavailable") return { outcome: "medusa_unavailable", state: release.state };
  if (paid.kind !== "found") return { outcome: "order_missing", state: release.state };
  const payment = paid.value, reason = reversalOf(payment);
  if (reason) {
    await deps.store.reverse({ medusaOrderId: release.medusaOrderId, reason, evidenceRef: `medusa-order:${release.medusaOrderId}` });
    return { outcome: "reversed", state: (await deps.store.release(release.releaseId))?.state ?? release.state };
  }
  const payable = payment.capturedMinor >= payment.orderTotalMinor && payment.captures.length > 0 && payment.disputeStatus === "none";
  /** The pass may hold an old copy of the release. Before every command it is read again: a hold or a stopped job wins. */
  const withheld = async (states: readonly string[]): Promise<SyncOutcome | null> => {
    const now = await deps.store.release(release.releaseId);
    if (!now || !states.includes(now.state)) return { outcome: "withheld_state", state: now?.state ?? release.state };
    return now.onHold ? { outcome: "withheld_hold", state: now.state } : null;
  };
  const send = (command: FulfilmentCommandV1) => deps.medusa.send(command, signal).catch(() => ({ kind: "unavailable" as const }));

  const read = await send({ ...base(release), command: "read" });
  if (read.kind === "unavailable") return { outcome: "medusa_unavailable", state: release.state };
  if (read.kind === "refused") return { outcome: `refused:${read.code}`, state: release.state };
  let seen = read.fulfilment;
  if (!seen) {
    if (!payable) return { outcome: "withheld_payment", state: release.state };
    if (!open(deps.releaseEnabled)) return { outcome: "withheld_flag", state: release.state };
    const stop = await withheld(["released_to_partner", "printing", "printed", "packed", "awaiting_dispatch"]);
    if (stop) return stop;
    const created = await send({ ...base(release), command: "release", qaDecisionId: release.qaDecisionId, releasedAt: release.releasedAt });
    if (created.kind === "refused") return { outcome: `refused:${created.code}`, state: release.state };
    if (created.kind === "unavailable" || !created.fulfilment) return { outcome: "outcome_unknown", state: release.state };
    seen = created.fulfilment;
  }
  let state = await recordState(deps, release, seen);
  if (seen.canceledAt) return { outcome: "synced", state };
  if (seen.shippedAt && seen.trackingRef === null) return { outcome: "tracking_missing", state };
  if (seen.shippedAt && release.shippedTrackingRefs.length > 0 && !release.shippedTrackingRefs.includes(seen.trackingRef!)) return { outcome: "tracking_mismatch", state };

  // Medusa is told that the parcel left only after staff recorded it as awaiting dispatch AND the carrier has it.
  if (!seen.shippedAt && state === "awaiting_dispatch" && release.shippedTrackingRefs.length > 0) {
    if (release.shippedTrackingRefs.length > 1) return { outcome: "tracking_ambiguous", state };
    if (!payable) return { outcome: "withheld_payment", state };
    const stop = await withheld(["awaiting_dispatch"]);
    if (stop) return stop;
    const shipped = await send({ ...base(release), command: "ship", trackingRef: release.shippedTrackingRefs[0]! });
    if (shipped.kind === "refused") return { outcome: `refused:${shipped.code}`, state };
    if (shipped.kind === "unavailable" || !shipped.fulfilment) return { outcome: "outcome_unknown", state };
    seen = shipped.fulfilment;
    state = await recordState(deps, release, seen);
  }
  if (seen.shippedAt && !seen.deliveredAt && state === "shipped" && seen.trackingRef !== null && release.deliveredTrackingRefs.includes(seen.trackingRef)) {
    const delivered = await send({ ...base(release), command: "deliver" });
    if (delivered.kind === "refused") return { outcome: `refused:${delivered.code}`, state };
    if (delivered.kind === "unavailable" || !delivered.fulfilment) return { outcome: "outcome_unknown", state };
    state = await recordState(deps, release, delivered.fulfilment);
  }
  return { outcome: "synced", state };
}

/** `next` is where the following call continues: a release id after a page limit or an outage, null after a completed pass. */
export type SyncReport = { status: "completed" | "medusa_unavailable" | "store_failed" | "page_limit"; seen: number; outcomes: Record<string, number>; next: string | null };
/**
 * One bounded pass over the open releases of this storefront: the delivery guarantee behind the signed updates. One release that cannot
 * be read or stored never stops the others; `maxConsecutiveFailures` in a row mean that Medusa or the store itself is down, and the pass
 * stops. The caller decides when the next pass runs and passes `next` back as `after`, so no release is starved.
 */
export async function syncOpenReleases(deps: SyncDeps, options: Readonly<{ pageSize: number; maxPages: number; maxConsecutiveFailures: number; after: string | null; signal: AbortSignal }>): Promise<SyncReport> {
  const { pageSize, maxPages, maxConsecutiveFailures, signal } = options;
  if (![pageSize, maxPages, maxConsecutiveFailures].every(value => Number.isSafeInteger(value) && value >= 1)) throw new Error("Invalid sync options");
  const report: SyncReport = { status: "completed", seen: 0, outcomes: {}, next: options.after };
  let failures = 0;
  for (let page = 0; page < maxPages; page++) {
    let releases: readonly SyncRelease[];
    try { releases = await deps.store.openReleases(pageSize, report.next); } catch { return { ...report, status: "store_failed" }; }
    for (const release of releases) {
      let outcome: string;
      try { outcome = (await syncRelease(deps, release, signal)).outcome; }
      catch (error) { const code = storeRefusal(error); outcome = code === null ? "store_failed" : `store_refused:${code}`; }
      report.seen++; report.outcomes[outcome] = (report.outcomes[outcome] ?? 0) + 1; report.next = release.releaseId;
      if (outcome !== "medusa_unavailable" && outcome !== "store_failed") failures = 0;
      else if (++failures >= maxConsecutiveFailures) return { ...report, status: outcome };
    }
    if (releases.length < pageSize) return { ...report, next: null };
  }
  return { ...report, status: "page_limit" };
}
/** A typed refusal of the store (a conflict a human must look at), told apart from a store that is down. */
function storeRefusal(error: unknown): string | null {
  const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
  return name === "FulfilmentError" && typeof code === "string" ? code : null;
}

// ---- the signed inbound door -------------------------------------------------------------------------------------------------------

export type FulfilmentUpdateV1 = Readonly<{ schemaVersion: "commerce.fulfillment_updated.v1"; eventId: string; releaseId: string; occurredAt: string }> & (
  | Readonly<{ source: "medusa"; status: null; trackingRef: null }>
  | Readonly<{ source: "carrier"; status: "handed_over" | "in_transit" | "delivery_problem" | "delivered"; trackingRef: string }>
);
const UPDATE_KEYS = "eventId,occurredAt,releaseId,schemaVersion,source,status,trackingRef";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function parseFulfilmentUpdate(value: unknown): FulfilmentUpdateV1 | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).sort().join(",") !== UPDATE_KEYS || v.schemaVersion !== "commerce.fulfillment_updated.v1") return null;
  if (typeof v.eventId !== "string" || !/^[A-Za-z0-9._:-]{8,160}$/.test(v.eventId) || typeof v.releaseId !== "string" || !UUID.test(v.releaseId)) return null;
  if (!isIsoInstant(v.occurredAt)) return null;
  if (v.source === "medusa") return v.status === null && v.trackingRef === null ? (v as unknown as FulfilmentUpdateV1) : null;
  if (v.source !== "carrier" || !["handed_over", "in_transit", "delivery_problem", "delivered"].includes(v.status as string)) return null;
  return typeof v.trackingRef === "string" && FULFILMENT_TRACKING_REF.test(v.trackingRef) ? (v as unknown as FulfilmentUpdateV1) : null;
}

export type UpdateReceiverDeps = Readonly<{ keyRing: FulfilmentKeyRing; skewSeconds: number; storefrontId: string; now: () => number; sync: SyncDeps }>;
/** Structural ceiling: an update is a few ids. */
const UPDATE_MAX_BYTES = 4096;
const CODES: Readonly<Record<number, string>> = { 400: "REFUSED", 401: "REFUSED", 404: "NOT_FOUND", 405: "REFUSED", 409: "CONFLICT", 413: "REFUSED", 415: "REFUSED", 503: "UNAVAILABLE" };
const answer = (status: number) => new Response(status === 202 ? '{"status":"accepted"}' : JSON.stringify({ code: CODES[status] }), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

async function boundedBody(request: Request): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > UPDATE_MAX_BYTES) return null;
      chunks.push(part.value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  return new Uint8Array(Buffer.concat(chunks));
}

/**
 * Checks, in order and before any state is read: method, content type, size, no browser headers, the signature over the exact bytes for
 * THIS storefront inside the time window, then the strict shape. 202 means the update is safely stored (carrier) or a pass ran (Medusa).
 * A carrier update is acknowledged once its evidence is committed: the pass that follows is an optimisation, and the pull repeats it.
 */
export async function receiveFulfilmentUpdate(deps: UpdateReceiverDeps, request: Request): Promise<Response> {
  if (request.method !== "POST") return answer(405);
  const type = (request.headers.get("content-type") ?? "").toLowerCase().replace(/\s+/g, "");
  if (type !== "application/json" && type !== "application/json;charset=utf-8") return answer(415);
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d{1,12}$/.test(declared) || Number(declared) > UPDATE_MAX_BYTES)) return answer(413);
  if (request.headers.get("cookie") !== null || request.headers.get("origin") !== null) return answer(401);
  const body = await boundedBody(request).catch(() => null);
  if (body === null) return answer(413);
  if (!verifyFulfilment("update", updateAudience(deps.storefrontId), request.headers.get(FULFILMENT_SIGNATURE_HEADER), body, deps.keyRing, deps.now(), deps.skewSeconds)) return answer(401);
  let update: FulfilmentUpdateV1 | null;
  try { update = parseFulfilmentUpdate(JSON.parse(Buffer.from(body).toString("utf8"))); } catch { update = null; }
  if (!update) return answer(400);
  try {
    if (update.source === "carrier") {
      await deps.sync.store.recordEvidence({ source: "carrier", eventId: update.eventId, storefrontId: deps.storefrontId, releaseId: update.releaseId, status: update.status, trackingRef: update.trackingRef, occurredAt: update.occurredAt });
    }
    const release = await deps.sync.store.release(update.releaseId);
    if (!release) return answer(404);
    // Finished jobs need no pass: a late update about them is stored (above) and changes nothing.
    if (release.state === "delivered" || release.state === "production_exception") return answer(202);
    const outcome = await syncRelease(deps.sync, release, request.signal).catch(error => { if (update.source === "carrier") return null; throw error; });
    if (update.source === "medusa" && (outcome?.outcome === "medusa_unavailable" || outcome?.outcome === "outcome_unknown")) return answer(503);
    return answer(202);
  } catch (error) {
    const code = storeRefusal(error);
    return answer(code === "NOT_FOUND" ? 404 : code === "REPLAY_CONTENT_MISMATCH" || code === "FULFILMENT_CONFLICT" ? 409 : code === "INPUT_INVALID" ? 400 : 503);
  }
}

// ---- the Medusa command client -----------------------------------------------------------------------------------------------------

export type FulfilmentClientConfig = Readonly<{ deployment: "local" | "staging"; origin: string; projectId: string; keyRing: FulfilmentKeyRing }>;
/**
 * One signed POST per command, no retry and no redirect. Only a 200 with a well-formed body and a 409 with a known code are answers;
 * a timeout, any other status or an unreadable body is `unavailable`, because Medusa may or may not have acted.
 */
export function fulfilmentMedusaClient(input: FulfilmentClientConfig, serviceIdentity: (audience: string) => Promise<string>, transport: typeof fetch = fetch, now: () => number = Date.now): FulfilmentMedusaPort {
  const config = Object.freeze({ ...input }), url = new URL(config.origin);
  const local = config.deployment === "local" && url.protocol === "http:" && url.hostname === "127.0.0.1";
  const staging = config.deployment === "staging" && url.protocol === "https:" && url.hostname.endsWith(".run.app");
  if ((!local && !staging) || url.origin !== config.origin || !config.projectId || config.projectId.length > 256) throw new Error("Invalid fulfilment client configuration");
  const audience = commandAudience(config.origin, config.projectId), unavailable: FulfilmentAnswer = Object.freeze({ kind: "unavailable" });
  return Object.freeze({
    async send(command: FulfilmentCommandV1, signal: AbortSignal): Promise<FulfilmentAnswer> {
      try {
        const iam = await serviceIdentity(config.origin);
        if (!iam || iam.length > 16384 || /[\x00-\x20\x7f]/.test(iam)) return unavailable;
        const body = JSON.stringify(command);
        const response = await transport(new URL(FULFILMENT_COMMAND_PATH, config.origin), {
          method: "POST", body, cache: "no-store", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
          headers: { "content-type": "application/json", accept: "application/json", "x-serverless-authorization": `Bearer ${iam}`, [FULFILMENT_SIGNATURE_HEADER]: signFulfilment("command", audience, Buffer.from(body, "utf8"), config.keyRing, now()) },
        });
        if ((response.status !== 200 && response.status !== 409) || !response.body) { await response.body?.cancel().catch(() => {}); return unavailable; }
        const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
        try { while (true) { const part = await reader.read(); if (part.done) break; size += part.value.length; if (size > 16384) return unavailable; chunks.push(part.value); } }
        finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
        const data = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> | null;
        if (response.status === 409) return data?.kind === "refused" && (FULFILMENT_COMMAND_REFUSALS as readonly unknown[]).includes(data.code) ? { kind: "refused", code: data.code as FulfilmentCommandRefusal } : unavailable;
        if (data?.kind !== "ok") return unavailable;
        if (data.fulfilment === null) return command.command === "read" ? { kind: "ok", fulfilment: null } : unavailable;
        const fulfilment = parseFulfilmentState(data.fulfilment);
        return fulfilment ? { kind: "ok", fulfilment } : unavailable;
      } catch { return unavailable; }
    },
  });
}
