/**
 * M4 S9 service read (ADR-0030 S9; Root decision 2026-12-06 under the founder's delegated go). A NEW trust path, flagged for the
 * founder's review: a server-to-server read of ONE order's ids, amounts and line metadata, for the S9 receiver and reconciler.
 * It binds no user, so it has its own proof domain, prefix ("s1"), key ring and single path (`serviceReadProof` in medusa-proof).
 * The response carries no email, name, address, phone or payment-provider data: only the fields of the S2 contracts
 * `MedusaOrderSnapshotV1` and `MedusaPaymentStateV1`. Dispute state comes from the Payments P6 dispute marker that the payments
 * pass writes on card payments (`payment.metadata.vynvori_dispute`, ADR-0029 D10): `open` for an open or lost dispute, `none`
 * when every live payment carries a clear marker no older than PAYMENTS_DISPUTE_FRESH_SECONDS (unset: never `none`), else `unknown` (the pass marks card payments only: ctokens has no
 * dispute source, and an unmarked card payment has not been checked yet). Payment metadata is read for that marker only and never crosses the boundary.
 */
import { serviceReadProof } from "../auth/medusa-proof";
import { majorToMinor } from "./commerce-quote-core";
import { disputeFreshSeconds, orderDisputeStatus } from "../payments/reconcile";

type Env = Readonly<Record<string, string | undefined>>;
export const SERVICE_READ_PATH = "/vynvori/internal/orders/read";
export const SERVICE_READ_SETTINGS_KEY = "vynvoriServiceReadSettings";
export type ServiceReadSettings = Readonly<{ origin: string; projectId: string; proof: ReturnType<typeof serviceReadProof> }>;

/** Null (route answers 404 as if absent) unless configured; throws on any invalid value. Never a default key, origin or project. */
export function serviceReadSettings(env: Env): ServiceReadSettings | null {
  if (env.M4_MEDUSA_SERVICE_PROOF_KEYS_JSON === undefined && env.M4_MEDUSA_SERVICE_PROOF_KEY_ID === undefined) return null;
  try {
    if (!["local", "staging"].includes(env.M2_ENV ?? "")) throw new Error();
    const origin = new URL(env.M1B_MEDUSA_ORIGIN ?? ""), projectId = env.M1B_MEDUSA_PROJECT_ID, keyId = env.M4_MEDUSA_SERVICE_PROOF_KEY_ID;
    const local = env.M2_ENV === "local" && origin.protocol === "http:" && origin.hostname === "127.0.0.1";
    const staging = env.M2_ENV === "staging" && origin.protocol === "https:" && origin.hostname.endsWith(".run.app");
    if ((!local && !staging) || origin.origin !== env.M1B_MEDUSA_ORIGIN || !projectId || projectId.length > 256 || !keyId) throw new Error();
    const supplied: unknown = JSON.parse(env.M4_MEDUSA_SERVICE_PROOF_KEYS_JSON ?? "");
    if (!supplied || typeof supplied !== "object" || Array.isArray(supplied) || Object.keys(supplied).length < 1 || Object.keys(supplied).length > 2) throw new Error();
    const keys: Record<string, Uint8Array> = Object.create(null);
    for (const [keyName, value] of Object.entries(supplied)) {
      if (typeof value !== "string") throw new Error();
      const key = Buffer.from(value, "base64");
      if (key.length !== 32 || key.toString("base64") !== value) throw new Error();
      keys[keyName] = key;
    }
    // A service key must never equal a user-bridge key or an event-signing key (security review MEDIUM-3): a leaked key of
    // either kind must not read orders. Compared as decoded bytes, so another encoding of the same key is refused too.
    const otherKeys = otherKeyBytes(env);
    if (Object.values(keys).some(key => otherKeys.has(Buffer.from(key).toString("hex")))) throw new Error();
    return Object.freeze({ origin: origin.origin, projectId, proof: serviceReadProof({ origin: origin.origin, projectId, keyId, keys }) });
  } catch { throw new Error("Invalid service read configuration"); }
}

/**
 * Hex of every user-bridge key (`M1B_BRIDGE_PROOF_KEYS_JSON`, `{"<id>": "<base64>"}`) and every event-signing key
 * (`M4_EVENT_SIGNING_KEYS_JSON`, `{"signingKeyId", "keys": {"<id>": "<base64url>"}}`). Node's base64 decoder reads both
 * alphabets. A value that is set but does not parse throws: the overlap check never passes on a ring it could not read.
 */
function otherKeyBytes(env: Env): Set<string> {
  const out = new Set<string>();
  const add = (values: unknown) => {
    if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error();
    for (const value of Object.values(values as Record<string, unknown>)) if (typeof value === "string") out.add(Buffer.from(value, "base64").toString("hex"));
  };
  if (env.M1B_BRIDGE_PROOF_KEYS_JSON) add(JSON.parse(env.M1B_BRIDGE_PROOF_KEYS_JSON));
  if (env.M4_EVENT_SIGNING_KEYS_JSON) add((JSON.parse(env.M4_EVENT_SIGNING_KEYS_JSON) as { keys?: unknown } | null)?.keys);
  return out;
}

const ID = /^[A-Za-z0-9_]{1,128}$/;
const iso = (value: unknown): string => {
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) throw new Error("Invalid date");
  return date.toISOString();
};
const id = (value: unknown): string => { if (typeof value !== "string" || !ID.test(value)) throw new Error("Invalid id"); return value; };
const minor = (value: unknown, currency: string): number => {
  const raw = value !== null && typeof value === "object" && "numeric" in (value as Record<string, unknown>) ? (value as { numeric: unknown }).numeric : value;
  if (typeof raw !== "number" && typeof raw !== "string") throw new Error("Invalid amount");
  return majorToMinor(raw, currency);
};
/** Only the personalized-line keys cross the boundary; another key is reported as `unrecognized: true`, never by value. */
const LINE_METADATA_KEYS = ["vynvori", "quoteId", "personalizationKey", "compositionVersionId", "sceneSha256", "storefrontId"] as const;
function lineMetadata(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>, out: Record<string, unknown> = {};
  for (const key of LINE_METADATA_KEYS) if (typeof source[key] === "string" && (source[key] as string).length <= 256) out[key] = source[key];
  if (Object.keys(source).some(key => !(LINE_METADATA_KEYS as readonly string[]).includes(key))) out.unrecognized = true;
  return out;
}

type Row = Record<string, unknown>;
const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter((item): item is Row => !!item && typeof item === "object") : []);

/** Maps one `query.graph` order row to the two S2 contract shapes. Throws on anything malformed (the route answers 503). */
export function orderReadResponse(order: Row, fetchedAt: Date) {
  const currency = String(order.currency_code ?? "").toLowerCase();
  if (!/^[a-z]{3}$/.test(currency)) throw new Error("Invalid currency");
  const payments = rows(order.payment_collections).flatMap(collection => rows(collection.payments));
  const captures = payments.flatMap(payment => rows(payment.captures).map(capture => ({
    medusaPaymentId: id(payment.id), medusaCaptureId: id(capture.id), amountMinor: minor(capture.amount, currency), createdAt: iso(capture.created_at) })));
  const refunds = payments.flatMap(payment => rows(payment.refunds).map(refund => ({
    medusaPaymentId: id(payment.id), medusaRefundId: id(refund.id), amountMinor: minor(refund.amount, currency), createdAt: iso(refund.created_at) })));
  const authorizedMinor = payments.reduce((sum, payment) => sum + (payment.canceled_at ? 0 : minor(payment.amount ?? 0, currency)), 0);
  const totalMinor = minor(order.total, currency);
  const snapshot = {
    medusaOrderId: id(order.id), medusaCustomerId: id(order.customer_id), medusaSalesChannelId: id(order.sales_channel_id), medusaRegionId: id(order.region_id),
    currency, totalMinor,
    shippingOptionIds: rows(order.shipping_methods).map(method => method.shipping_option_id).filter((value): value is string => typeof value === "string").map(id),
    lines: rows(order.items).map(item => ({
      medusaLineItemId: id(item.id), medusaVariantId: item.variant_id === null || item.variant_id === undefined ? null : id(item.variant_id),
      quantity: Number(item.quantity), unitPriceMinor: minor(item.unit_price, currency), isCustomPrice: item.is_custom_price === true, metadata: lineMetadata(item.metadata),
    })),
    placedAt: iso(order.created_at),
  };
  if (snapshot.lines.length === 0 || snapshot.lines.some(line => !Number.isSafeInteger(line.quantity) || line.quantity < 1)) throw new Error("Invalid lines");
  const payment = {
    medusaOrderId: snapshot.medusaOrderId, currency, orderTotalMinor: totalMinor, authorizedMinor,
    capturedMinor: captures.reduce((sum, capture) => sum + capture.amountMinor, 0), refundedMinor: refunds.reduce((sum, refund) => sum + refund.amountMinor, 0),
    captures, refunds, orderCanceled: (order.canceled_at !== null && order.canceled_at !== undefined) || order.status === "canceled",
    disputeStatus: orderDisputeStatus(payments.map(payment => ({ canceled: !!payment.canceled_at, metadata: payment.metadata })), fetchedAt, disputeFreshSeconds(process.env)),
    fetchedAt: fetchedAt.toISOString(),
  };
  return { order: snapshot, payment };
}

/** The graph fields read: nothing about the customer beyond its id, no address, no provider data. */
export const ORDER_READ_FIELDS = [
  "id", "customer_id", "sales_channel_id", "region_id", "currency_code", "total", "status", "canceled_at", "created_at",
  "items.id", "items.variant_id", "items.quantity", "items.unit_price", "items.is_custom_price", "items.metadata",
  "shipping_methods.shipping_option_id",
  "payment_collections.payments.id", "payment_collections.payments.amount", "payment_collections.payments.canceled_at",
  // Read for the P6 dispute marker only (orderDisputeStatus); it never crosses the boundary.
  "payment_collections.payments.metadata",
  "payment_collections.payments.captures.id", "payment_collections.payments.captures.amount", "payment_collections.payments.captures.created_at",
  "payment_collections.payments.refunds.id", "payment_collections.payments.refunds.amount", "payment_collections.payments.refunds.created_at",
] as const;
