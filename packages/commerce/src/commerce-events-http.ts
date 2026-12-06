import "server-only";
import { HINT_EVENT_NAMES, verifyEventSignature, type CommerceHintV1, type EventKeyRing } from "./commerce-event-signature";
import type { IntakeEvent } from "./commerce-ingest";

/**
 * M4 S9 signed event receiver (ADR-0030 D8). Medusa's subscribers post id-only hints; this checks, in order and before any
 * state is touched: method, content type, declared and actual size, the HMAC signature over the exact bytes with a timestamp
 * window, then the strict hint shape and the producer. Only then is the hint handed to `handle`, which records it in the
 * inbox and ingests it through the same `ingestCapturedPayment` the reconciler uses (an authoritative Medusa fetch always comes
 * first). Answers carry no detail: 202 accepted, 400/401/405/413/415 refused, 503 when recording failed (the pull reconciler
 * is the delivery guarantee, so a lost hint costs only latency). Replays are absorbed by the inbox's unique (producer, event id)
 * and (producer, nonce). No key, skew or size default exists here.
 */
export type ReceiverConfig = Readonly<{ keyRing: EventKeyRing; skewSeconds: number; maxBytes: number }>;
export type HintHandler = (event: IntakeEvent, hint: Readonly<CommerceHintV1>, signal: AbortSignal) => Promise<unknown>;
export type ReceiverDeps = Readonly<{ config: ReceiverConfig; now: () => number; handle: HintHandler }>;

const HINT_KEYS = ["captureId", "eventId", "eventName", "nonce", "occurredAt", "orderId", "producer", "schemaVersion"];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const answer = (status: number) => new Response(status === 202 ? '{"status":"accepted"}' : `{"code":"${status === 503 ? "UNAVAILABLE" : "REFUSED"}"}`,
  { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** Strict shape: exactly the hint keys, ids only, a known event name. Returns null on anything else. */
export function parseHint(value: unknown): Readonly<CommerceHintV1> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const hint = value as Record<string, unknown>;
  if (Object.keys(hint).sort().join(",") !== HINT_KEYS.join(",")) return null;
  if (hint.schemaVersion !== "medusa-hint.v1" || typeof hint.producer !== "string" || typeof hint.eventName !== "string" || !(HINT_EVENT_NAMES as readonly string[]).includes(hint.eventName)) return null;
  if (typeof hint.eventId !== "string" || !/^[A-Za-z0-9._:-]{1,160}$/.test(hint.eventId) || typeof hint.nonce !== "string" || !/^[A-Za-z0-9._:-]{16,160}$/.test(hint.nonce)) return null;
  if (typeof hint.orderId !== "string" || !/^order_[A-Za-z0-9]{1,64}$/.test(hint.orderId)) return null;
  if (hint.captureId !== null && (typeof hint.captureId !== "string" || !/^[A-Za-z0-9_]{1,128}$/.test(hint.captureId))) return null;
  if (typeof hint.occurredAt !== "string" || !ISO.test(hint.occurredAt) || Number.isNaN(Date.parse(hint.occurredAt))) return null;
  return Object.freeze(hint as unknown as CommerceHintV1);
}

async function boundedBody(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > maxBytes) return null;
      chunks.push(part.value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  return new Uint8Array(Buffer.concat(chunks));
}

export async function receiveCommerceEvent(deps: ReceiverDeps, request: Request): Promise<Response> {
  const { config } = deps;
  if (!Number.isSafeInteger(config.maxBytes) || config.maxBytes < 1 || !Number.isSafeInteger(config.skewSeconds) || config.skewSeconds < 1) return answer(503);
  if (request.method !== "POST") return answer(405);
  const type = (request.headers.get("content-type") ?? "").toLowerCase().replace(/\s+/g, "");
  if (type !== "application/json" && type !== "application/json;charset=utf-8") return answer(415);
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d{1,12}$/.test(declared) || Number(declared) > config.maxBytes)) return answer(413);
  // Browser-shaped requests never reach this server-to-server endpoint.
  if (request.headers.get("cookie") !== null || request.headers.get("origin") !== null) return answer(401);
  const body = await boundedBody(request, config.maxBytes).catch(() => null);
  if (body === null) return answer(413);
  let signature;
  try { signature = verifyEventSignature(request.headers.get("x-vynvori-event-signature"), body, config.keyRing, deps.now(), config.skewSeconds); }
  catch { return answer(503); }
  if (!signature.ok) return answer(401);
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(body).toString("utf8")); } catch { return answer(400); }
  const hint = parseHint(parsed);
  if (!hint) return answer(400);
  if (hint.producer !== "vynvori-medusa") return answer(401);
  const event: IntakeEvent = Object.freeze({
    producer: hint.producer, eventId: hint.eventId, nonce: hint.nonce, eventType: `medusa.${hint.eventName}`, envelope: { ...hint } as unknown as Record<string, unknown>,
  });
  try { await deps.handle(event, hint, request.signal); } catch { return answer(503); }
  return answer(202);
}
