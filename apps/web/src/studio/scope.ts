// Storefront scope for every mock record (ADR-0026 D2 and D7, constraint 9 of M6a-Plan).
//
// The public contracts carry no storefront field, so the scope is a server-side envelope. `storefrontId` comes from the deploy's
// brand (activeBrand().id) and is never read from a request, a header, a cookie or a body. `ownerKey` comes from the opaque mock
// session capability (SM3a), never from the client either. Every record key, idempotency scope and quote id below is built from
// both, so a project made under one brand is NOT_FOUND under another for the same owner.
//
// Pure and deterministic: node:crypto hashing only, no clock, no randomness.
import { createHash } from "node:crypto";

/** Same shape as the storefront tag of ADR-0025 (#85): information only here, never an access boundary on its own. */
export const STOREFRONT_ID_PATTERN = /^[a-z][a-z0-9-]{1,30}$/;
/** Opaque, separator-free: neither the owner key nor any record id may contain ":" so scoped keys cannot be forged by concatenation. */
export const OWNER_KEY_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const RECORD_ID_PATTERN = /^[A-Za-z0-9_-]{1,96}$/;
const COMMAND_KIND_PATTERN = /^[a-z][a-z_]{1,40}$/;

export const isStorefrontId = (value: unknown): value is string => typeof value === "string" && STOREFRONT_ID_PATTERN.test(value);

export type StudioScope = Readonly<{ storefrontId: string; ownerKey: string }>;

function must(pattern: RegExp, value: unknown, label: string): string {
  if (typeof value !== "string" || !pattern.test(value)) throw new Error(`Invalid ${label}`);
  return value;
}

/** Build a scope. Throws on a malformed storefront id or owner key: callers map that to the uniform 404, never to a detailed error. */
export function studioScope(storefrontId: string, ownerKey: string): StudioScope {
  return Object.freeze({ storefrontId: must(STOREFRONT_ID_PATTERN, storefrontId, "storefront id"), ownerKey: must(OWNER_KEY_PATTERN, ownerKey, "owner key") });
}

/** Key of one stored record: `{storefrontId}:{ownerKey}:{recordKind}:{recordId}`. */
export function recordKey(scope: StudioScope, recordKind: string, recordId: string): string {
  return [scope.storefrontId, scope.ownerKey, must(COMMAND_KIND_PATTERN, recordKind, "record kind"), must(RECORD_ID_PATTERN, recordId, "record id")].join(":");
}

/** Idempotency scope (D3): `{storefrontId}:{ownerKey}:{commandKind}`. The key itself is stored beside it, never inside it. */
export function idempotencyScope(scope: StudioScope, commandKind: string): string {
  return [scope.storefrontId, scope.ownerKey, must(COMMAND_KIND_PATTERN, commandKind, "command kind")].join(":");
}

/**
 * Deterministic quote id (D7): derived from the storefront, the project, the plan hash and the price-policy version, so a quote id
 * from one brand does not validate under another and a changed plan or price version changes the id. Fields are JSON-encoded as an
 * array so no separator can blur two fields together.
 */
export function quoteIdFor(input: Readonly<{ storefrontId: string; projectId: string; planHash: string; pricePolicyVersion: string }>): string {
  const storefrontId = must(STOREFRONT_ID_PATTERN, input.storefrontId, "storefront id");
  const digest = createHash("sha256").update(JSON.stringify([storefrontId, input.projectId, input.planHash, input.pricePolicyVersion])).digest("hex");
  return `mq-${storefrontId}-${digest.slice(0, 32)}`;
}

/** True only for a quote id minted for this storefront. A format check, not an authorization. */
export function quoteIdBelongsToStorefront(quoteId: string, storefrontId: string): boolean {
  return isStorefrontId(storefrontId) && new RegExp(`^mq-${storefrontId}-[0-9a-f]{32}$`).test(quoteId);
}
