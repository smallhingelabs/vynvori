/**
 * M4 S4 quote core (ADR-0030 D2, D4, D17). NO I/O and no imports beyond node:crypto, so the BFF imports this file and Medusa
 * imports a BYTE-IDENTICAL copy at apps/medusa/src/commerce/commerce-quote-core.ts (a test pins the two by SHA-256; never edit
 * one without the other). It holds:
 *   - the canonical encoding of a quote's signed fields (every field except contentSha256, signature and idempotencyKey);
 *   - HMAC-SHA256 signing under a key id, and verification against a ring of at most two accepted keys (rotation);
 *   - expiry with an injected clock: `now >= expiresAt` is expired, and a quote issued in the future is refused;
 *   - the personalization key a Medusa line carries (derived from the quote id);
 *   - the ONE minor-to-major amount conversion (Medusa stores major-unit decimals, fact 1), in integer arithmetic.
 * No key, lifetime, price or currency choice is defined here: keys and lifetimes are per-deployment values the caller supplies.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const QUOTE_SCHEMA_VERSION = "commerce-quote.v1";
/** Structural floor for an HMAC-SHA256 key (its block-size security level), not a chosen value. */
export const QUOTE_KEY_MIN_BYTES = 32;
/** Rotation keeps the new key and the previous one; more accepted keys would only widen what verifies. */
export const QUOTE_KEY_RING_MAX = 2;

/** The signed fields, exactly as the stored record holds them (see CommerceQuoteRecordV1 in contracts/commerce-internal). */
export type QuoteSignedFields = {
  schemaVersion: string; quoteId: string; ownerUserId: string; storefrontId: string; medusaSalesChannelId: string;
  compositionId: string; compositionVersionId: string; sceneSha256: string; printProfileId: string; printProfileVersion: string;
  profileStatus: string; medusaVariantId: string; zones: readonly string[]; medusaRegionId: string; currency: string;
  components: readonly { kind: string; policyLineId: string; zoneId: string | null; amountMinor: number }[];
  unitPriceMinor: number; quantity: number; pricePolicyVersion: string; taxPolicyVersion: string; issuedAt: string; expiresAt: string;
  keyId: string;
};
export type QuoteSignature = { contentSha256: string; signature: string };
export type QuoteKeyRing = { readonly signingKeyId: string; readonly keys: ReadonlyMap<string, Uint8Array> };

export class QuoteCoreError extends Error {
  constructor(readonly code: "KEY_RING_INVALID" | "ENCODING_INVALID" | "AMOUNT_INVALID" | "CURRENCY_UNSUPPORTED") { super(code); this.name = "QuoteCoreError"; }
}

const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;
const HEX64 = /^[a-f0-9]{64}$/;
/** The only timestamp form a quote carries (Date#toISOString): it round-trips byte-for-byte through the store. */
const ISO_MS_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** Domain separation: these key bytes sign quotes only, even if the same bytes were ever reused for another MAC. */
const HMAC_DOMAIN = "vynvori.commerce-quote.v1\n";
const SIGNED_KEYS: readonly (keyof QuoteSignedFields)[] = [
  "schemaVersion", "quoteId", "ownerUserId", "storefrontId", "medusaSalesChannelId", "compositionId", "compositionVersionId", "sceneSha256",
  "printProfileId", "printProfileVersion", "profileStatus", "medusaVariantId", "zones", "medusaRegionId", "currency", "components",
  "unitPriceMinor", "quantity", "pricePolicyVersion", "taxPolicyVersion", "issuedAt", "expiresAt", "keyId",
];
const COMPONENT_KEYS = ["amountMinor", "kind", "policyLineId", "zoneId"] as const;

function encodeScalar(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (value === null) return "null";
  if (typeof value === "number" && Number.isSafeInteger(value) && !Object.is(value, -0)) return String(value);
  throw new QuoteCoreError("ENCODING_INVALID");
}
/**
 * Canonical encoding: a fixed, explicit field order (sorted names), integers only, strings JSON-escaped, arrays in order. Every
 * signed field must be present with the expected shape and nothing else is read, so an extra or missing field cannot slip past
 * the signature, and the encoding never depends on how a store or jsonb ordered the keys.
 */
export function canonicalQuoteEncoding(fields: QuoteSignedFields): string {
  const parts: string[] = [];
  for (const key of [...SIGNED_KEYS].sort()) {
    const value = (fields as Record<string, unknown>)[key];
    if (key === "zones") {
      if (!Array.isArray(value) || value.length === 0) throw new QuoteCoreError("ENCODING_INVALID");
      parts.push(JSON.stringify(key) + ":[" + value.map(zone => { if (typeof zone !== "string") throw new QuoteCoreError("ENCODING_INVALID"); return encodeScalar(zone); }).join(",") + "]");
    } else if (key === "components") {
      if (!Array.isArray(value) || value.length === 0) throw new QuoteCoreError("ENCODING_INVALID");
      parts.push(JSON.stringify(key) + ":[" + value.map(component => {
        if (typeof component !== "object" || component === null || Array.isArray(component)) throw new QuoteCoreError("ENCODING_INVALID");
        const record = component as Record<string, unknown>;
        if (Object.keys(record).length !== COMPONENT_KEYS.length) throw new QuoteCoreError("ENCODING_INVALID");
        return "{" + COMPONENT_KEYS.map(name => { if (!(name in record)) throw new QuoteCoreError("ENCODING_INVALID"); return JSON.stringify(name) + ":" + encodeScalar(record[name]); }).join(",") + "}";
      }).join(",") + "]");
    } else {
      if (value === null || (typeof value !== "string" && typeof value !== "number")) throw new QuoteCoreError("ENCODING_INVALID");
      parts.push(JSON.stringify(key) + ":" + encodeScalar(value));
    }
  }
  return "{" + parts.join(",") + "}";
}

/** Picks exactly the signed fields from a full record (drops contentSha256, signature, idempotencyKey and anything else). */
export function signedFieldsOf(record: QuoteSignedFields): QuoteSignedFields {
  const out: Record<string, unknown> = {};
  for (const key of SIGNED_KEYS) out[key] = (record as Record<string, unknown>)[key];
  return out as QuoteSignedFields;
}

/** Throws unless the ring has 1..2 keys of at least 32 bytes with valid ids, and the signing key is one of them. */
export function assertKeyRing(ring: QuoteKeyRing): void {
  if (!ring || !(ring.keys instanceof Map) || ring.keys.size < 1 || ring.keys.size > QUOTE_KEY_RING_MAX || !ring.keys.has(ring.signingKeyId)) throw new QuoteCoreError("KEY_RING_INVALID");
  const seen = new Set<string>();
  for (const [id, key] of ring.keys) {
    if (!KEY_ID.test(id) || !(key instanceof Uint8Array) || key.byteLength < QUOTE_KEY_MIN_BYTES) throw new QuoteCoreError("KEY_RING_INVALID");
    const hex = Buffer.from(key).toString("hex");
    if (seen.has(hex) || key.every(byte => byte === key[0])) throw new QuoteCoreError("KEY_RING_INVALID"); // duplicate or constant bytes
    seen.add(hex);
  }
}

const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const hmacHex = (key: Uint8Array, text: string) => createHmac("sha256", key).update(HMAC_DOMAIN + text, "utf8").digest("hex");

/** Signs under the ring's signing key. `fields.keyId` must already name that key (it is itself a signed field). */
export function signQuote(fields: QuoteSignedFields, ring: QuoteKeyRing): QuoteSignature {
  assertKeyRing(ring);
  if (fields.keyId !== ring.signingKeyId) throw new QuoteCoreError("KEY_RING_INVALID");
  const encoding = canonicalQuoteEncoding(fields);
  return { contentSha256: sha256Hex(encoding), signature: hmacHex(ring.keys.get(ring.signingKeyId) as Uint8Array, encoding) };
}

export type QuoteVerification =
  | { ok: true }
  | { ok: false; reason: "MALFORMED" | "UNKNOWN_KEY" | "HASH_MISMATCH" | "BAD_SIGNATURE" | "NOT_YET_VALID" | "EXPIRED" };

/**
 * Verifies a stored or presented quote: shape, content hash, HMAC under an accepted key (constant-time compare), then the clock.
 * `now >= expiresAt` is expired; `now < issuedAt` is refused. Owner, brand and channel binding are the CALLER's checks against
 * its own authenticated context (see commerce-quote.ts verifyQuoteFor), because the core has no notion of who is asking.
 */
export function verifyQuote(record: QuoteSignedFields & QuoteSignature, ring: QuoteKeyRing, now: Date): QuoteVerification {
  assertKeyRing(ring);
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new QuoteCoreError("ENCODING_INVALID");
  let encoding: string;
  try { encoding = canonicalQuoteEncoding(signedFieldsOf(record)); } catch { return { ok: false, reason: "MALFORMED" }; }
  if (record.schemaVersion !== QUOTE_SCHEMA_VERSION || typeof record.contentSha256 !== "string" || !HEX64.test(record.contentSha256)
    || typeof record.signature !== "string" || !HEX64.test(record.signature)) return { ok: false, reason: "MALFORMED" };
  if (!ISO_MS_Z.test(record.issuedAt) || !ISO_MS_Z.test(record.expiresAt)) return { ok: false, reason: "MALFORMED" };
  const issued = Date.parse(record.issuedAt), expires = Date.parse(record.expiresAt);
  if (Number.isNaN(issued) || Number.isNaN(expires) || expires <= issued) return { ok: false, reason: "MALFORMED" };
  // Structural invariants are re-checked here too (the Medusa copy cannot import the contract schema): one unit, non-negative
  // components that sum to the unit price, zones unique and sorted. A signed record that breaks one is refused, never trusted.
  if (record.quantity !== 1 || record.unitPriceMinor < 0 || record.components.some(c => c.amountMinor < 0)
    || record.components.reduce((sum, c) => sum + c.amountMinor, 0) !== record.unitPriceMinor
    || record.zones.some((zone, index) => index > 0 && (record.zones[index - 1] as string) >= zone)) return { ok: false, reason: "MALFORMED" };
  const key = ring.keys.get(record.keyId);
  if (!key) return { ok: false, reason: "UNKNOWN_KEY" };
  if (!timingSafeEqual(Buffer.from(sha256Hex(encoding), "hex"), Buffer.from(record.contentSha256, "hex"))) return { ok: false, reason: "HASH_MISMATCH" };
  if (!timingSafeEqual(Buffer.from(hmacHex(key, encoding), "hex"), Buffer.from(record.signature, "hex"))) return { ok: false, reason: "BAD_SIGNATURE" };
  const at = now.getTime();
  if (at < issued) return { ok: false, reason: "NOT_YET_VALID" };
  if (at >= expires) return { ok: false, reason: "EXPIRED" };
  return { ok: true };
}

/** The personalization key a Medusa line carries (D4): distinct per quote, so two compositions on one variant never merge. */
export function personalizationKey(quoteId: string): string {
  if (typeof quoteId !== "string" || quoteId.length === 0) throw new QuoteCoreError("ENCODING_INVALID");
  return sha256Hex("vynvori.personalized-line.v1:" + quoteId);
}

/**
 * ISO 4217 minor-unit exponents for the currencies this code can convert. These are facts of the standard, not business choices;
 * which currencies a deployment SELLS is configuration elsewhere. A currency missing here is refused, never guessed.
 */
const CURRENCY_EXPONENT: Readonly<Record<string, number>> = Object.freeze({ usd: 2, aud: 2, eur: 2, gbp: 2, cad: 2, nzd: 2, jpy: 0 });

/**
 * The one minor-to-major conversion (fact 1). Integer arithmetic only: the result is an exact decimal STRING ("29.99"), which
 * Medusa's BigNumber accepts without a binary-float step. `majorToMinor` is its exact inverse and is what a re-check uses.
 */
export function minorToMajor(amountMinor: number, currency: string): string {
  const exponent = Object.prototype.hasOwnProperty.call(CURRENCY_EXPONENT, currency) ? CURRENCY_EXPONENT[currency] : undefined;
  if (exponent === undefined) throw new QuoteCoreError("CURRENCY_UNSUPPORTED");
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) throw new QuoteCoreError("AMOUNT_INVALID");
  if (exponent === 0) return String(amountMinor);
  const digits = String(amountMinor).padStart(exponent + 1, "0");
  return digits.slice(0, digits.length - exponent) + "." + digits.slice(digits.length - exponent);
}
export function majorToMinor(amountMajor: string | number, currency: string): number {
  const exponent = Object.prototype.hasOwnProperty.call(CURRENCY_EXPONENT, currency) ? CURRENCY_EXPONENT[currency] : undefined;
  if (exponent === undefined) throw new QuoteCoreError("CURRENCY_UNSUPPORTED");
  const text = typeof amountMajor === "number" ? String(amountMajor) : amountMajor;
  const match = typeof text === "string" ? /^(\d{1,15})(?:\.(\d+))?$/.exec(text) : null;
  if (!match) throw new QuoteCoreError("AMOUNT_INVALID");
  const fraction = match[2] ?? "";
  if (fraction.length > exponent && /[1-9]/.test(fraction.slice(exponent))) throw new QuoteCoreError("AMOUNT_INVALID"); // sub-minor precision
  const minor = Number(match[1]) * 10 ** exponent + (exponent === 0 ? 0 : Number(fraction.slice(0, exponent).padEnd(exponent, "0")));
  if (!Number.isSafeInteger(minor)) throw new QuoteCoreError("AMOUNT_INVALID");
  return minor;
}
