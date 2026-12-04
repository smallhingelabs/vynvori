// Canonical request hashing and deterministic ids for the M6a mock engine (ADR-0026 D3).
//
// Same Idempotency-Key and same canonical request hash replays the stored result; the same key with a different hash is a conflict and
// changes nothing. The hash covers the command kind, the target project and every body field EXCEPT the key itself, in sorted-key
// canonical JSON, so the order of fields in a request never matters. Ids are derived from their inputs with SHA-256, never from a clock
// or from randomness, so replays and tests are exact.
import { createHash } from "node:crypto";
import type { IdempotencyEntry } from "./store";

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item === undefined ? null : item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).filter(([, nested]) => nested !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, nested]) => `${JSON.stringify(key)}:${canonicalJson(nested)}`).join(",")}}`;
}

export const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");

/** `{prefix}-{20 hex}`: stable for the same parts, different for any change in any part (parts are JSON-encoded as an array). */
export function deterministicId(prefix: string, ...parts: readonly string[]): string {
  return `${prefix}-${sha256Hex(JSON.stringify([prefix, ...parts])).slice(0, 20)}`;
}

/** The canonical hash of one request. The Idempotency-Key is deliberately excluded: it names the request, it is not part of it. */
export function requestHash(commandKind: string, projectId: string | null, command: Readonly<Record<string, unknown>>): string {
  const { idempotencyKey: _key, ...body } = command;
  return sha256Hex(canonicalJson({ kind: commandKind, projectId, body }));
}

export type ReplayDecision = Readonly<{ kind: "fresh" }> | Readonly<{ kind: "replay"; entry: IdempotencyEntry }> | Readonly<{ kind: "conflict" }>;

export function replayDecision(existing: IdempotencyEntry | null, hash: string): ReplayDecision {
  if (existing === null) return { kind: "fresh" };
  return existing.requestHash === hash ? { kind: "replay", entry: existing } : { kind: "conflict" };
}
