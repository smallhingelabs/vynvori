/**
 * M5 S12 fulfilment rules (ADR-0031 S12 addendum): pure decisions over one `query.graph` order row, for the release, ship and deliver
 * workflows. No I/O. Every refusal is a `FulfilmentRefused` with a code from the shared list; an order Medusa cannot read properly
 * throws instead, and the route then answers "unavailable", never "refused".
 */
import { MedusaError } from "@medusajs/framework/utils";
import { ORDER_READ_FIELDS, orderReadResponse } from "../../commerce/service-read";
import { parseReleaseMarker, PERSONALIZED_LINE_TAG, RELEASE_MARKER_KEY, type ReleaseMarker } from "./commerce-guards";
import { FULFILMENT_COMMAND_REFUSALS, FULFILMENT_TRACKING_REF, type FulfilmentCommandRefusal, type FulfilmentCommandV1, type FulfilmentStateV1 } from "./fulfilment-signature";

/** Metadata key on a Medusa fulfilment that names the VYNVORI release it belongs to: the idempotency key of the release. */
export const FULFILMENT_RELEASE_KEY = "vynvori_release_id";
const PREFIX = "VYNVORI_FULFILMENT_";

/** The code travels inside the message because a workflow rethrows only the error's message and type. */
export const refused = (code: FulfilmentCommandRefusal) => new MedusaError(MedusaError.Types.NOT_ALLOWED, `${PREFIX}${code}`);
export function refusalCodeOf(error: unknown): FulfilmentCommandRefusal | null {
  const message = (error as { message?: unknown } | null)?.message;
  if (typeof message !== "string" || !message.startsWith(PREFIX)) return null;
  const code = message.slice(PREFIX.length) as FulfilmentCommandRefusal;
  return (FULFILMENT_COMMAND_REFUSALS as readonly string[]).includes(code) ? code : null;
}

export const FULFILMENT_ORDER_FIELDS = [
  ...ORDER_READ_FIELDS, "metadata", "fulfillments.id", "fulfillments.metadata", "fulfillments.created_at", "fulfillments.shipped_at",
  "fulfillments.delivered_at", "fulfillments.canceled_at", "fulfillments.items.line_item_id", "fulfillments.labels.tracking_number",
] as const;

type Row = Record<string, unknown>;
const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter((item): item is Row => !!item && typeof item === "object") : []);
const iso = (value: unknown): string => {
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) throw new Error("Invalid date");
  return date.toISOString();
};
const isoOrNull = (value: unknown) => (value === null || value === undefined ? null : iso(value));
const releaseOf = (fulfillment: Row): unknown => (fulfillment.metadata as Row | null | undefined)?.[FULFILMENT_RELEASE_KEY];
const linesOf = (fulfillment: Row): Set<unknown> => new Set(rows(fulfillment.items).map(item => item.line_item_id));

/** A tracking number is reported only when the fulfilment carries exactly one well-formed one; anything else is null. */
export function stateOf(fulfillment: Row): FulfilmentStateV1 {
  if (typeof fulfillment.id !== "string") throw new Error("Invalid fulfilment");
  const numbers = [...new Set(rows(fulfillment.labels).map(label => label.tracking_number))], shippedAt = isoOrNull(fulfillment.shipped_at);
  const tracking = shippedAt !== null && numbers.length === 1 && typeof numbers[0] === "string" && FULFILMENT_TRACKING_REF.test(numbers[0]) ? numbers[0] : null;
  return { fulfillmentId: fulfillment.id, createdAt: iso(fulfillment.created_at), shippedAt, deliveredAt: isoOrNull(fulfillment.delivered_at), canceledAt: isoOrNull(fulfillment.canceled_at), trackingRef: tracking };
}

type Target = Pick<FulfilmentCommandV1, "medusaOrderId" | "medusaLineItemId" | "releaseId" | "storefrontId">;
/** The order must be this brand's, and the line must be a personalized line of this storefront. Anything else is one refusal. */
function lineOf(order: Row | undefined, target: Target, channelForStorefront: ReadonlyMap<string, string>): { order: Row; line: Row } {
  if (!order || order.id !== target.medusaOrderId) throw refused("NOT_FOUND");
  const channel = channelForStorefront.get(target.storefrontId), line = rows(order.items).find(item => item.id === target.medusaLineItemId);
  const metadata = line?.metadata as Row | null | undefined;
  if (!line || channel === undefined || order.sales_channel_id !== channel || metadata?.vynvori !== PERSONALIZED_LINE_TAG || metadata.storefrontId !== target.storefrontId) throw refused("NOT_FOUND");
  return { order, line };
}
/** The fulfilment of this release, or null. It must hold exactly this line: a fulfilment that names the release but another line is not ours. */
export function releaseFulfilment(order: Row, target: Target): Row | null {
  const mine = rows(order.fulfillments).filter(fulfillment => releaseOf(fulfillment) === target.releaseId);
  if (mine.length === 0) return null;
  const lines = linesOf(mine[0]!);
  if (mine.length > 1 || lines.size !== 1 || !lines.has(target.medusaLineItemId)) throw refused("ORDER_MISMATCH");
  return mine[0]!;
}

/** Paid in full, nothing refunded, not cancelled and no dispute (`open` and `unknown` both refuse): the same rule as the release (D9). */
function assertPayable(order: Row, now: Date): void {
  const { payment } = orderReadResponse(order, now);
  if (payment.orderCanceled || payment.capturedMinor < payment.orderTotalMinor || payment.captures.length === 0 || payment.refunds.length > 0 || payment.disputeStatus !== "none") throw refused("NOT_PAYABLE");
}

export function planRead(order: Row | undefined, target: Target, channels: ReadonlyMap<string, string>): FulfilmentStateV1 | null {
  const found = releaseFulfilment(lineOf(order, target, channels).order, target);
  return found ? stateOf(found) : null;
}

export type ReleasePlan = Readonly<{ kind: "exists" }> | Readonly<{ kind: "create"; quantity: number; previousMetadata: Row | null; metadata: Row }>;
/**
 * An existing fulfilment of this release is the answer (a repeated command creates nothing), also when it was cancelled later: a
 * cancelled release is a human's case and is never created again. Another live fulfilment of the same line refuses.
 */
export function planRelease(order: Row | undefined, command: Extract<FulfilmentCommandV1, { command: "release" }>, channels: ReadonlyMap<string, string>, now: Date): ReleasePlan {
  const { order: row, line } = lineOf(order, command, channels);
  if (releaseFulfilment(row, command)) return { kind: "exists" };
  if (rows(row.fulfillments).some(fulfillment => !fulfillment.canceled_at && linesOf(fulfillment).has(command.medusaLineItemId))) throw refused("ALREADY_FULFILLED");
  assertPayable(row, now);
  const quantity = Number(line.quantity);
  if (!Number.isSafeInteger(quantity) || quantity < 1) throw new Error("Invalid quantity");
  const previousMetadata = (row.metadata as Row | null | undefined) ?? null, previous = parseReleaseMarker(previousMetadata);
  // A marker that is present but malformed is not repaired here: someone else wrote it, and this module is meant to be its only writer.
  if (previousMetadata && previousMetadata[RELEASE_MARKER_KEY] !== undefined && previousMetadata[RELEASE_MARKER_KEY] !== null && !previous) throw refused("ORDER_MISMATCH");
  const marker: ReleaseMarker = {
    schemaVersion: "vynvori-release.v1", releasedLineIds: [...new Set([...(previous?.releasedLineIds ?? []), command.medusaLineItemId])],
    qaDecisionId: command.qaDecisionId, releasedAt: command.releasedAt,
  };
  return { kind: "create", quantity, previousMetadata, metadata: { ...(previousMetadata ?? {}), [RELEASE_MARKER_KEY]: marker } };
}

export type StepPlan = Readonly<{ kind: "done" }> | Readonly<{ kind: "run"; fulfillmentId: string }>;
/** Already shipped with this tracking reference is done; with another one it is a mismatch for a human, never an overwrite. */
export function planShip(order: Row | undefined, command: Extract<FulfilmentCommandV1, { command: "ship" }>, channels: ReadonlyMap<string, string>, now: Date): StepPlan {
  const { order: row } = lineOf(order, command, channels), found = releaseFulfilment(row, command);
  if (!found) throw refused("NOT_FOUND");
  const state = stateOf(found);
  if (state.canceledAt) throw refused("FULFILMENT_CANCELED");
  if (state.shippedAt) { if (state.trackingRef !== command.trackingRef) throw refused("TRACKING_MISMATCH"); return { kind: "done" }; }
  assertPayable(row, now);
  return { kind: "run", fulfillmentId: state.fulfillmentId };
}
/** Medusa 2.23.1 itself lets an unshipped fulfilment be marked delivered, so the shipped check is made here. */
export function planDeliver(order: Row | undefined, command: Extract<FulfilmentCommandV1, { command: "deliver" }>, channels: ReadonlyMap<string, string>): StepPlan {
  const { order: row } = lineOf(order, command, channels), found = releaseFulfilment(row, command);
  if (!found) throw refused("NOT_FOUND");
  const state = stateOf(found);
  if (state.canceledAt) throw refused("FULFILMENT_CANCELED");
  if (!state.shippedAt) throw refused("NOT_SHIPPED");
  return state.deliveredAt ? { kind: "done" } : { kind: "run", fulfillmentId: state.fulfillmentId };
}
