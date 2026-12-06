/**
 * M4 S9 hint publisher (ADR-0030 D8, coordinator decision 2026-12-06 under the founder's delegated go): Medusa subscribers turn
 * five events into signed `medusa-hint.v1` envelopes that carry ids only and post them, best effort, to the BFF receiver.
 * A hint is never authority: the receiver always fetches the order through the service-read route before ingesting, and the
 * pull reconciler is the delivery guarantee. So a lost, failed or slow post is logged by kind only and never retried here.
 *
 * Configuration (commented key names only in .env.example; no value and no default in the repository):
 * - M4_EVENT_SIGNING_KEYS_JSON: {"signingKeyId": "<id>", "keys": {"<id>": "<base64url, >= 32 bytes>"}} (one or two keys).
 * - M4_EVENT_RECEIVER_URL: absolute https URL of the receiver; http only for 127.0.0.1 when M2_ENV is "local".
 * Both unset: publishing is off and every subscriber returns without doing anything. One set without the other, or any invalid
 * value: a configuration error, and nothing is posted.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { HINT_EVENT_NAMES, assertEventKeyRing, signEvent, type CommerceHintV1, type EventKeyRing, type HintEventName } from "./commerce-event-signature";

type Env = Readonly<Record<string, string | undefined>>;
export type HintPublisherSettings = Readonly<{ receiverUrl: string; keyRing: EventKeyRing }>;
export const EVENT_SIGNATURE_HEADER = "x-vynvori-event-signature";
/** Transport timeout for one best-effort post. A protocol constant of this client, not a business limit. */
export const HINT_POST_TIMEOUT_MS = 5_000;

const KEY_ID = /^[A-Za-z0-9_-]{1,64}$/;
const B64URL = /^[A-Za-z0-9_-]{43,512}$/;

export function hintPublisherSettings(env: Env): HintPublisherSettings | null {
  const rawKeys = env.M4_EVENT_SIGNING_KEYS_JSON, rawUrl = env.M4_EVENT_RECEIVER_URL;
  if ((rawKeys === undefined || rawKeys === "") && (rawUrl === undefined || rawUrl === "")) return null;
  try {
    if (!rawKeys || rawKeys.length > 4096 || !rawUrl || rawUrl.length > 2048) throw new Error();
    const url = new URL(rawUrl);
    const local = env.M2_ENV === "local" && url.protocol === "http:" && url.hostname === "127.0.0.1";
    if ((url.protocol !== "https:" && !local) || url.username || url.password || url.search || url.hash || url.href !== rawUrl) throw new Error();
    const parsed: unknown = JSON.parse(rawKeys);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    const ring = parsed as Record<string, unknown>;
    if (Object.keys(ring).sort().join(",") !== "keys,signingKeyId" || typeof ring.signingKeyId !== "string") throw new Error();
    const supplied = ring.keys;
    if (!supplied || typeof supplied !== "object" || Array.isArray(supplied)) throw new Error();
    const keys = new Map<string, Uint8Array>();
    for (const [id, encoded] of Object.entries(supplied as Record<string, unknown>)) {
      if (!KEY_ID.test(id) || typeof encoded !== "string" || !B64URL.test(encoded)) throw new Error();
      keys.set(id, new Uint8Array(Buffer.from(encoded, "base64url")));
    }
    const keyRing: EventKeyRing = { signingKeyId: ring.signingKeyId, keys };
    assertEventKeyRing(keyRing);
    return Object.freeze({ receiverUrl: url.href, keyRing });
  } catch { throw new Error("Invalid event hint configuration"); }
}

type Graph = (config: { entity: string; fields: string[]; filters: Record<string, unknown> }) => Promise<{ data: unknown[] }>;
type Row = Record<string, unknown>;
const ORDER_ID = /^order_[A-Za-z0-9]{1,64}$/;
const ENTITY_ID = /^[a-z]+_[A-Za-z0-9]{1,64}$/;
const asRow = (value: unknown): Row | null => (value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : null);
const orderOfCollection = (payment: Row | null): string | null => {
  const order = asRow(asRow(payment?.payment_collection)?.order);
  return typeof order?.id === "string" && ORDER_ID.test(order.id) ? order.id : null;
};

export type HintTarget = Readonly<{ orderId: string; captureId: string | null }>;
/**
 * Maps an event's `{ id }` to the order it concerns. Workflow events carry the order or payment id; module events carry the
 * capture or refund id. The only reads are ids; the hint never carries an amount, a status or a customer field.
 */
export async function resolveHintTarget(graph: Graph, eventName: HintEventName, id: unknown): Promise<HintTarget | null> {
  if (typeof id !== "string" || !ENTITY_ID.test(id)) return null;
  switch (eventName) {
    case "order.placed":
    case "order.canceled":
      return ORDER_ID.test(id) ? { orderId: id, captureId: null } : null;
    case "payment.captured": {
      const row = asRow((await graph({ entity: "payment", fields: ["id", "payment_collection.order.id", "captures.id", "captures.created_at"], filters: { id } })).data[0]);
      const orderId = orderOfCollection(row);
      if (!orderId) return null;
      const captures = (Array.isArray(row?.captures) ? (row!.captures as unknown[]) : []).map(asRow)
        .filter((c): c is Row => typeof c?.id === "string" && ENTITY_ID.test(c.id));
      captures.sort((a, b) => new Date(String(b.created_at)).getTime() - new Date(String(a.created_at)).getTime());
      return { orderId, captureId: captures.length ? (captures[0]!.id as string) : null };
    }
    case "payment.capture.created": {
      const row = asRow((await graph({ entity: "capture", fields: ["id", "payment.payment_collection.order.id"], filters: { id } })).data[0]);
      const orderId = orderOfCollection(asRow(row?.payment));
      return orderId ? { orderId, captureId: id } : null;
    }
    case "payment.refund.created": {
      const row = asRow((await graph({ entity: "refund", fields: ["id", "payment.payment_collection.order.id"], filters: { id } })).data[0]);
      const orderId = orderOfCollection(asRow(row?.payment));
      return orderId ? { orderId, captureId: null } : null;
    }
  }
}

export function buildHint(eventName: HintEventName, target: HintTarget, nowMs: number): CommerceHintV1 {
  return {
    schemaVersion: "medusa-hint.v1", producer: "vynvori-medusa", eventId: randomUUID(), nonce: randomBytes(24).toString("base64url"),
    eventName, orderId: target.orderId, captureId: target.captureId, occurredAt: new Date(nowMs).toISOString(),
  };
}

export type PublishOutcome = "off" | "ignored" | "unresolved" | "posted" | "rejected" | "failed" | "misconfigured";
export type PublishDeps = Readonly<{
  settings: () => HintPublisherSettings | null; graph: Graph; fetch: typeof fetch; now: () => number;
  log: (outcome: PublishOutcome, eventName: string, status?: number) => void;
}>;

/** Never throws: a subscriber failure must not affect the workflow that emitted the event. */
export async function publishHint(deps: PublishDeps, eventName: string, data: unknown): Promise<PublishOutcome> {
  const done = (outcome: PublishOutcome, status?: number) => { try { deps.log(outcome, eventName, status); } catch { /* logging is best effort */ } return outcome; };
  let settings: HintPublisherSettings | null;
  try { settings = deps.settings(); } catch { return done("misconfigured"); }
  if (!settings) return done("off");
  if (!(HINT_EVENT_NAMES as readonly string[]).includes(eventName)) return done("ignored");
  try {
    const target = await resolveHintTarget(deps.graph, eventName as HintEventName, asRow(data)?.id);
    if (!target) return done("unresolved");
    const now = deps.now();
    const body = new TextEncoder().encode(JSON.stringify(buildHint(eventName as HintEventName, target, now)));
    const response = await deps.fetch(settings.receiverUrl, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(HINT_POST_TIMEOUT_MS),
      headers: { "content-type": "application/json", [EVENT_SIGNATURE_HEADER]: signEvent(body, settings.keyRing, now) }, body,
    });
    await response.body?.cancel().catch(() => undefined);
    return done(response.status === 202 ? "posted" : "rejected", response.status);
  } catch { return done("failed"); }
}
