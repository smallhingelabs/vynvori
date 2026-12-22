// M5 S12 fulfilment signature core (ADR-0031 S12 addendum). This file is byte-identical in packages/commerce/src and
// apps/medusa/src/workflows/vynvori (Medusa cannot import packages); a test pins the two copies. No I/O; imports only node:crypto.
//
// Two one-way messages, each with its own domain and its own key ring, so a key or a signature of one never works for the other:
//   command  VYNVORI signs, Medusa verifies   (M5_FULFILMENT_COMMAND_KEYS_JSON)
//   update   the fulfilment service signs, VYNVORI verifies (M5_FULFILMENT_UPDATE_KEYS_JSON)
// The MAC also covers an audience (a command: the Medusa origin and project; an update: the storefront), so a captured message cannot be
// replayed there. The time window is configuration (M5_FULFILMENT_SIGNATURE_SKEW_SECONDS). Nothing here has a default.
import { createHmac, timingSafeEqual } from "node:crypto";

export type FulfilmentDirection = "command" | "update";
export const FULFILMENT_SIGNATURE_HEADER = "x-vynvori-fulfilment-signature";
const DOMAIN: Readonly<Record<FulfilmentDirection, string>> = { command: "vynvori.fulfilment-command.v1\n", update: "vynvori.fulfilment-update.v1\n" };
const KEYS_ENV: Readonly<Record<FulfilmentDirection, string>> = { command: "M5_FULFILMENT_COMMAND_KEYS_JSON", update: "M5_FULFILMENT_UPDATE_KEYS_JSON" };
/** Every other key ring a deployment may hold. A fulfilment key equal to any of their keys is refused. */
const OTHER_RINGS = [
  "M1B_BRIDGE_PROOF_KEYS_JSON", "M1B_CREDENTIAL_KEYS_JSON", "M4_EVENT_SIGNING_KEYS_JSON", "M4_MEDUSA_SERVICE_PROOF_KEYS_JSON", "M4_QUOTE_SIGNING_KEYS_JSON", "M4_QUOTE_VERIFY_KEYS_JSON",
] as const;
const KEY_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Structural ceiling, not a chosen value: one hour. */
const SKEW_CEILING = 3600;

type Env = Readonly<Record<string, string | undefined>>;
export type FulfilmentKeyRing = { readonly signingKeyId: string; readonly keys: ReadonlyMap<string, Uint8Array> };

const asRecord = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid key ring");
  return value as Record<string, unknown>;
};
/** Hex of every key in a ring of either known format. A ring that is set but unreadable throws: an overlap check never passes on it. */
function keyBytes(raw: string): Set<string> {
  const ring = asRecord(JSON.parse(raw)), values = Object.hasOwn(ring, "keys") ? asRecord(ring.keys) : ring, out = new Set<string>();
  for (const value of Object.values(values)) {
    if (typeof value !== "string") throw new Error("Invalid key ring");
    out.add(Buffer.from(value, "base64").toString("hex"));
  }
  return out;
}

/**
 * `{"signingKeyId": "<id>", "keys": {"<id>": "<base64url, at least 32 bytes>"}}`, one or two keys. Undefined when unset or invalid in
 * any way, including a key shared with any other ring of this deployment.
 */
export function fulfilmentKeyRing(env: Env, direction: FulfilmentDirection): FulfilmentKeyRing | undefined {
  try {
    const raw = env[KEYS_ENV[direction]];
    if (!raw || raw.length > 4096) return undefined;
    const ring = asRecord(JSON.parse(raw));
    if (Object.keys(ring).sort().join(",") !== "keys,signingKeyId" || typeof ring.signingKeyId !== "string") return undefined;
    const keys = new Map<string, Uint8Array>();
    for (const [id, encoded] of Object.entries(asRecord(ring.keys))) {
      if (!KEY_ID.test(id) || typeof encoded !== "string") return undefined;
      const bytes = Buffer.from(encoded, "base64url");
      if (bytes.length < 32 || bytes.toString("base64url") !== encoded) return undefined;
      keys.set(id, new Uint8Array(bytes));
    }
    if (keys.size < 1 || keys.size > 2 || !keys.has(ring.signingKeyId)) return undefined;
    const others = [...OTHER_RINGS, KEYS_ENV[direction === "command" ? "update" : "command"]];
    for (const name of others) {
      const other = env[name];
      if (!other) continue;
      const taken = keyBytes(other);
      for (const key of keys.values()) if (taken.has(Buffer.from(key).toString("hex"))) return undefined;
    }
    return Object.freeze({ signingKeyId: ring.signingKeyId, keys });
  } catch { return undefined; }
}
export function fulfilmentSkewSeconds(env: Env): number | undefined {
  const raw = env.M5_FULFILMENT_SIGNATURE_SKEW_SECONDS;
  if (raw === undefined || !/^[1-9][0-9]{0,3}$/.test(raw)) return undefined;
  return Number(raw) <= SKEW_CEILING ? Number(raw) : undefined;
}

function mac(key: Uint8Array, direction: FulfilmentDirection, audience: string, timestamp: string, body: Uint8Array): Buffer {
  if (audience === "" || audience.length > 1024 || /[\r\n]/.test(audience)) throw new Error("Invalid audience");
  return createHmac("sha256", key).update(DOMAIN[direction]).update(audience).update("\n").update(timestamp).update("\n").update(body).digest();
}

/** `f1.<keyId>.<unixSeconds>.<base64url HMAC-SHA256>` over the domain, the audience, the timestamp and the exact body bytes. */
export function signFulfilment(direction: FulfilmentDirection, audience: string, body: Uint8Array, ring: FulfilmentKeyRing, nowMs: number): string {
  const timestamp = String(Math.floor(nowMs / 1000));
  return `f1.${ring.signingKeyId}.${timestamp}.${mac(ring.keys.get(ring.signingKeyId)!, direction, audience, timestamp, body).toString("base64url")}`;
}

/** Constant time on the MAC. The window applies in both directions; anything unreadable is false. */
export function verifyFulfilment(direction: FulfilmentDirection, audience: string, header: unknown, body: Uint8Array, ring: FulfilmentKeyRing, nowMs: number, skewSeconds: number): boolean {
  if (!Number.isSafeInteger(skewSeconds) || skewSeconds < 1 || skewSeconds > SKEW_CEILING) return false;
  if (typeof header !== "string" || header.length > 256) return false;
  const parts = header.split(".");
  if (parts.length !== 4 || parts[0] !== "f1" || !KEY_ID.test(parts[1]!) || !/^\d{10}$/.test(parts[2]!) || !/^[A-Za-z0-9_-]{43}$/.test(parts[3]!)) return false;
  const key = ring.keys.get(parts[1]!);
  if (!key || Math.abs(Math.floor(nowMs / 1000) - Number(parts[2])) > skewSeconds) return false;
  const actual = Buffer.from(parts[3]!, "base64url"), expected = mac(key, direction, audience, parts[2]!, body);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** The audience of a command: one Medusa origin and one project. */
export const commandAudience = (origin: string, projectId: string): string => `${origin}|${projectId}`;
/** The audience of an update: one storefront. Deployments of one brand are told apart by their keys, so they must never share a ring. */
export const updateAudience = (storefrontId: string): string => `storefront|${storefrontId}`;

// ---- the command and its answer (shared shape) -------------------------------------------------------------------------------------

export const FULFILMENT_COMMAND_PATH = "/vynvori/internal/fulfilment/command";
type CommandBase = { schemaVersion: "fulfilment-command.v1"; storefrontId: string; releaseId: string; medusaOrderId: string; medusaLineItemId: string };
export type FulfilmentCommandV1 =
  | (CommandBase & { command: "read" })
  | (CommandBase & { command: "release"; qaDecisionId: string; releasedAt: string })
  | (CommandBase & { command: "ship"; trackingRef: string })
  | (CommandBase & { command: "deliver" });
/** What Medusa holds for one release. Times are Medusa's own; `trackingRef` is null until shipped. */
export type FulfilmentStateV1 = { fulfillmentId: string; createdAt: string; shippedAt: string | null; deliveredAt: string | null; canceledAt: string | null; trackingRef: string | null };
export const FULFILMENT_COMMAND_REFUSALS = ["ALREADY_FULFILLED", "FULFILMENT_CANCELED", "NOT_FOUND", "NOT_PAYABLE", "NOT_SHIPPED", "ORDER_MISMATCH", "TRACKING_MISMATCH"] as const;
export type FulfilmentCommandRefusal = (typeof FULFILMENT_COMMAND_REFUSALS)[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** A real instant: Date.parse alone rolls 30 February over to March. */
export const isIsoInstant = (value: unknown): value is string => typeof value === "string" && ISO.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
export const FULFILMENT_TRACKING_REF = /^[A-Za-z0-9-]{1,64}$/;
const BASE_KEYS = ["command", "medusaLineItemId", "medusaOrderId", "releaseId", "schemaVersion", "storefrontId"];
const EXTRA_KEYS: Readonly<Record<FulfilmentCommandV1["command"], readonly string[]>> = { read: [], release: ["qaDecisionId", "releasedAt"], ship: ["trackingRef"], deliver: [] };

/** Exactly the keys of the command, every value checked; null for anything else. */
export function parseFulfilmentCommand(value: unknown): FulfilmentCommandV1 | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>, name = v.command;
  if (typeof name !== "string" || !Object.hasOwn(EXTRA_KEYS, name)) return null;
  const expected = [...BASE_KEYS, ...EXTRA_KEYS[name as FulfilmentCommandV1["command"]]].sort().join(",");
  if (Object.keys(v).sort().join(",") !== expected || v.schemaVersion !== "fulfilment-command.v1") return null;
  if (typeof v.storefrontId !== "string" || !/^[a-z][a-z0-9-]{1,30}$/.test(v.storefrontId) || typeof v.releaseId !== "string" || !UUID.test(v.releaseId)) return null;
  if (typeof v.medusaOrderId !== "string" || !/^order_[A-Za-z0-9]{1,64}$/.test(v.medusaOrderId) || typeof v.medusaLineItemId !== "string" || !/^[A-Za-z0-9_]{1,128}$/.test(v.medusaLineItemId)) return null;
  if (name === "release" && (typeof v.qaDecisionId !== "string" || !UUID.test(v.qaDecisionId) || !isIsoInstant(v.releasedAt))) return null;
  if (name === "ship" && (typeof v.trackingRef !== "string" || !FULFILMENT_TRACKING_REF.test(v.trackingRef))) return null;
  return v as unknown as FulfilmentCommandV1;
}

export function parseFulfilmentState(value: unknown): FulfilmentStateV1 | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).sort().join(",") !== "canceledAt,createdAt,deliveredAt,fulfillmentId,shippedAt,trackingRef") return null;
  if (typeof v.fulfillmentId !== "string" || !/^[A-Za-z0-9_]{1,128}$/.test(v.fulfillmentId) || !isIsoInstant(v.createdAt)) return null;
  for (const key of ["shippedAt", "deliveredAt", "canceledAt"]) if (v[key] !== null && !isIsoInstant(v[key])) return null;
  if (v.trackingRef !== null && (typeof v.trackingRef !== "string" || !FULFILMENT_TRACKING_REF.test(v.trackingRef))) return null;
  return v as unknown as FulfilmentStateV1;
}
