/**
 * M4 S6: reads the personalized-checkout settings from the environment (names granted by the founder 2026-12-06; commented key
 * names only in .env.example, never values). Fail closed:
 * - `M4_MEDUSA_COMMERCE_SANDBOX` unset: nothing is registered and every personalized route, add and completion refuses.
 *   It is a Medusa-side deployment marker only; whether a brand may sell at all is still the BFF's `commerce.sandbox` flag
 *   (ADR-0028). Only the exact value "true" is accepted; any other value is a startup error, never "on".
 * - Marker set: every other value is required and validated; a missing or invalid one is a startup error. Nothing is defaulted.
 *
 * Formats (JSON values, no secrets in logs or errors):
 * - M4_QUOTE_VERIFY_KEYS_JSON: {"signingKeyId": "<id>", "keys": {"<id>": "<base64url, >= 32 bytes>", ...}} (one or two keys).
 * - M4_MEDUSA_SALES_CHANNEL_IDS_JSON: {"<storefrontId>": "<sales channel id>", ...}; channels must be distinct.
 * - M4_CART_LOCK_TIMEOUT_SECONDS, M4_CART_LOCK_TTL_SECONDS: whole seconds (wait 1-120, lease 1-600; the lease must exceed the wait).
 */
import { assertKeyRing, type QuoteKeyRing } from "./commerce-quote-core";

type Env = Readonly<Record<string, string | undefined>>;
export type PersonalizationConfig = Readonly<{
  channelForStorefront: ReadonlyMap<string, string>; sandbox: true; keyRing: QuoteKeyRing; lockTimeoutSeconds: number; lockTtlSeconds: number;
}>;

export class PersonalizationConfigError extends Error {
  constructor(readonly key: string) { super(`Missing or invalid ${key}`); this.name = "PersonalizationConfigError"; }
}

const STOREFRONT = /^[a-z][a-z0-9-]{1,30}$/;
const CHANNEL = /^sc_[A-Za-z0-9]{1,64}$/;
const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;
const B64URL = /^[A-Za-z0-9_-]{43,512}$/;

function json(env: Env, key: string): Record<string, unknown> {
  const raw = env[key];
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 8192) throw new PersonalizationConfigError(key);
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new PersonalizationConfigError(key); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PersonalizationConfigError(key);
  return value as Record<string, unknown>;
}
function seconds(env: Env, key: string, max: number): number {
  const raw = env[key];
  if (typeof raw !== "string" || !/^[1-9]\d{0,3}$/.test(raw) || Number(raw) > max) throw new PersonalizationConfigError(key);
  return Number(raw);
}

/** Returns null when the sandbox marker is unset; throws PersonalizationConfigError for anything else that is not exactly valid. */
export function personalizationConfig(env: Env): PersonalizationConfig | null {
  const marker = env.M4_MEDUSA_COMMERCE_SANDBOX;
  if (marker === undefined || marker === "") return null;
  if (marker !== "true") throw new PersonalizationConfigError("M4_MEDUSA_COMMERCE_SANDBOX");

  const ring = json(env, "M4_QUOTE_VERIFY_KEYS_JSON");
  const keysRaw = ring.keys as Record<string, unknown> | undefined;
  if (Object.keys(ring).sort().join(",") !== "keys,signingKeyId" || typeof ring.signingKeyId !== "string" || !keysRaw || typeof keysRaw !== "object" || Array.isArray(keysRaw))
    throw new PersonalizationConfigError("M4_QUOTE_VERIFY_KEYS_JSON");
  const keys = new Map<string, Uint8Array>();
  for (const [id, encoded] of Object.entries(keysRaw)) {
    if (!KEY_ID.test(id) || typeof encoded !== "string" || !B64URL.test(encoded)) throw new PersonalizationConfigError("M4_QUOTE_VERIFY_KEYS_JSON");
    keys.set(id, new Uint8Array(Buffer.from(encoded, "base64url")));
  }
  const keyRing: QuoteKeyRing = { signingKeyId: ring.signingKeyId, keys };
  try { assertKeyRing(keyRing); } catch { throw new PersonalizationConfigError("M4_QUOTE_VERIFY_KEYS_JSON"); }

  const channels = json(env, "M4_MEDUSA_SALES_CHANNEL_IDS_JSON");
  const channelForStorefront = new Map<string, string>();
  for (const [storefront, channel] of Object.entries(channels)) {
    if (!STOREFRONT.test(storefront) || typeof channel !== "string" || !CHANNEL.test(channel)) throw new PersonalizationConfigError("M4_MEDUSA_SALES_CHANNEL_IDS_JSON");
    channelForStorefront.set(storefront, channel);
  }
  if (channelForStorefront.size === 0 || channelForStorefront.size > 16 || new Set(channelForStorefront.values()).size !== channelForStorefront.size)
    throw new PersonalizationConfigError("M4_MEDUSA_SALES_CHANNEL_IDS_JSON");

  const lockTimeoutSeconds = seconds(env, "M4_CART_LOCK_TIMEOUT_SECONDS", 120);
  const lockTtlSeconds = seconds(env, "M4_CART_LOCK_TTL_SECONDS", 600);
  if (lockTtlSeconds <= lockTimeoutSeconds) throw new PersonalizationConfigError("M4_CART_LOCK_TTL_SECONDS");
  return Object.freeze({ channelForStorefront, sandbox: true as const, keyRing, lockTimeoutSeconds, lockTtlSeconds });
}
