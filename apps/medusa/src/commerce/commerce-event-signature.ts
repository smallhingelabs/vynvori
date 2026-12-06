// M4 S9 commerce event signature core (ADR-0030 D8). This file is byte-identical in packages/commerce/src and apps/medusa/src/commerce
// (the Medusa copy signs, the BFF receiver verifies; Medusa cannot import packages). It has no I/O and imports only node:crypto.
// The key ring, the timestamp skew and the body limit are configuration (M4_EVENT_SIGNING_KEYS_JSON,
// M4_EVENT_TIMESTAMP_SKEW_SECONDS, M4_EVENT_MAX_BYTES); none has a default here.
import { createHmac, timingSafeEqual } from "node:crypto";

export const EVENT_SIGNATURE_DOMAIN = "vynvori.commerce-event.v1\n";
export const EVENT_KEY_MIN_BYTES = 32;
export const EVENT_KEY_RING_MAX = 2;
/** Medusa events that hint at a capture, a refund or a cancel (coordinator decision 2026-12-06 under the delegated go). */
export const HINT_EVENT_NAMES = ["order.placed", "payment.capture.created", "payment.captured", "payment.refund.created", "order.canceled"] as const;
export type HintEventName = (typeof HINT_EVENT_NAMES)[number];
/** Ids only: ingestion always fetches the order from Medusa before believing anything. */
export type CommerceHintV1 = {
  schemaVersion: "medusa-hint.v1"; producer: "vynvori-medusa"; eventId: string; nonce: string; eventName: HintEventName;
  orderId: string; captureId: string | null; occurredAt: string;
};
export type EventKeyRing = { readonly signingKeyId: string; readonly keys: ReadonlyMap<string, Uint8Array> };

export function assertEventKeyRing(ring: EventKeyRing): void {
  if (!ring || !(ring.keys instanceof Map) || ring.keys.size < 1 || ring.keys.size > EVENT_KEY_RING_MAX || !ring.keys.has(ring.signingKeyId)) throw new Error("Invalid event key ring");
  for (const [id, key] of ring.keys) if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || !(key instanceof Uint8Array) || key.length < EVENT_KEY_MIN_BYTES) throw new Error("Invalid event key ring");
}

function mac(key: Uint8Array, timestamp: string, body: Uint8Array): Buffer {
  return createHmac("sha256", key).update(EVENT_SIGNATURE_DOMAIN).update(timestamp).update("\n").update(body).digest();
}

/** `e1.<keyId>.<unixSeconds>.<base64url HMAC-SHA256>` over the domain, the timestamp and the exact body bytes. */
export function signEvent(body: Uint8Array, ring: EventKeyRing, nowMs: number): string {
  assertEventKeyRing(ring);
  const timestamp = String(Math.floor(nowMs / 1000));
  return `e1.${ring.signingKeyId}.${timestamp}.${mac(ring.keys.get(ring.signingKeyId)!, timestamp, body).toString("base64url")}`;
}

export type EventSignatureCheck = { ok: true } | { ok: false; reason: "malformed" | "unknown_key" | "stale" | "mismatch" };
/** Constant-time on the MAC; the skew is the configured window in seconds, in both directions. */
export function verifyEventSignature(header: string | null | undefined, body: Uint8Array, ring: EventKeyRing, nowMs: number, skewSeconds: number): EventSignatureCheck {
  assertEventKeyRing(ring);
  if (!Number.isSafeInteger(skewSeconds) || skewSeconds < 1) throw new Error("Invalid skew");
  if (typeof header !== "string" || header.length > 256) return { ok: false, reason: "malformed" };
  const parts = header.split(".");
  if (parts.length !== 4 || parts[0] !== "e1" || !/^[A-Za-z0-9_-]{1,64}$/.test(parts[1]!) || !/^\d{10}$/.test(parts[2]!) || !/^[A-Za-z0-9_-]{43}$/.test(parts[3]!)) return { ok: false, reason: "malformed" };
  const key = ring.keys.get(parts[1]!);
  if (!key) return { ok: false, reason: "unknown_key" };
  if (Math.abs(Math.floor(nowMs / 1000) - Number(parts[2])) > skewSeconds) return { ok: false, reason: "stale" };
  const actual = Buffer.from(parts[3]!, "base64url"), expected = mac(key, parts[2]!, body);
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? { ok: true } : { ok: false, reason: "mismatch" };
}
