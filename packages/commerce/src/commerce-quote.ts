import "server-only";
/**
 * M4 S4 quote service (ADR-0030 D2, D3, D6; reconciliation C-08). Issues a signed, immutable quote for ONE frozen composition
 * version, and verifies a quote for a caller's own authenticated context. Security-critical:
 *
 * - The request carries ids only (composition, version, Medusa variant, Idempotency-Key). It is parsed strictly, so a price,
 *   discount, owner, brand, zone or currency field in it is a rejected request, never read. The owner is the verified session's
 *   profile id and the brand is the deploy's `BRAND`, both supplied by the server-side caller, never by the browser.
 * - Owner check first: the composition is read through the store with owner access, so another user's work is NOT_FOUND.
 * - Refused: an untagged composition (COMPOSITION_UNTAGGED); a tag that differs from the deploy brand (NOT_FOUND, C-08); a
 *   version that is not the composition's current version or whose draft was edited after the freeze (VERSION_STALE); a
 *   blocked version; a profile the deployment does not mark quotable; a `sandbox_quote_only` profile outside a sandbox deploy;
 *   an `approved` profile on a preview-only version (doc 16); zones no price-policy option offers; a variant outside the brand's
 *   catalogue. Every refusal happens BEFORE the idempotent insert, so a replay is re-checked too.
 * - Prices come only from the price-policy port; a missing port or policy is PRICE_POLICY_NOT_CONFIGURED (closed). Keys,
 *   lifetime, channel, region and tax-policy version come from typed per-deployment config; nothing is defaulted here.
 */
import { createHash } from "node:crypto";
import { CommerceQuoteRecordV1Schema, type CommerceQuoteRecordV1 } from "@vynvori/contracts/commerce-internal";
import { CommerceQuoteViewV1Schema, type CommerceQuoteViewV1, type QuoteProfileStatusV1 } from "@vynvori/contracts/commerce-quote";
import type { CompositionRecord, VersionRecord } from "@vynvori/contracts/composition-port";
import { StorefrontIdSchema } from "@vynvori/contracts/storefront";
import type { CatalogPricePolicyPort } from "./commerce-catalog";
import { assertKeyRing, QUOTE_SCHEMA_VERSION, signQuote, verifyQuote, type QuoteKeyRing, type QuoteVerification } from "./commerce-quote-core";

export type CommerceQuoteErrorCode =
  | "QUOTE_NOT_CONFIGURED" | "INVALID_REQUEST" | "NOT_FOUND" | "COMPOSITION_UNTAGGED" | "VERSION_STALE" | "VERSION_BLOCKED"
  | "PROFILE_NOT_QUOTABLE" | "NOTHING_TO_PRINT" | "PRICE_POLICY_NOT_CONFIGURED" | "ZONES_NOT_OFFERED" | "VARIANT_NOT_OFFERED"
  | "IDEMPOTENCY_CONFLICT" | "QUOTE_REPLAY_STALE";
export class CommerceQuoteError extends Error {
  constructor(readonly code: CommerceQuoteErrorCode) { super(code); this.name = "CommerceQuoteError"; }
}

/** Only the two composition reads the quote needs; the PostgreSQL CompositionStore satisfies it. */
export interface QuoteCompositionPort {
  get(id: string, access: { kind: "owner"; userId: string }, now: Date): Promise<CompositionRecord | null>;
  getVersion(compositionId: string, versionId: string, access: { kind: "owner"; userId: string }, now: Date): Promise<VersionRecord | null>;
}
/** Idempotent persistence (S3 `insertQuote`): same (owner, key) and request hash returns the stored row; another hash conflicts. */
export interface QuoteStorePort {
  insert(record: CommerceQuoteRecordV1, requestSha256: string): Promise<{ quote: CommerceQuoteRecordV1; replayed: boolean }>;
}
/** Which profiles this deployment may quote, and under which status. `null` (or no port) means not quotable: closed. */
export interface ProfileQuoteStatusPort {
  statusFor(printProfileId: string, printProfileVersion: string): QuoteProfileStatusV1 | null;
}
/** Whether a Medusa variant is offered in the brand's catalogue (S7 wires it to the channel-scoped catalogue). */
export interface VariantCataloguePort {
  isOffered(storefrontId: string, medusaVariantId: string, signal: AbortSignal): Promise<boolean>;
}

/** Per-deployment values. Every one is required; S7 parses them from typed configuration and never defaults one. */
export type QuoteConfig = Readonly<{
  storefrontId: string;
  medusaSalesChannelId: string;
  medusaRegionId: string;
  taxPolicyVersion: string;
  lifetimeSeconds: number;
  keyRing: QuoteKeyRing;
  /** True only on a sandbox deployment (commerce.sandbox open); gates `sandbox_quote_only` (D3). */
  sandboxDeployment: boolean;
}>;
/** Structural ceiling on a quote lifetime (one day), not a chosen value. */
export const QUOTE_LIFETIME_SECONDS_CEILING = 86_400;

export type QuoteDeps = Readonly<{
  compositions: QuoteCompositionPort;
  quotes: QuoteStorePort;
  pricePolicy: CatalogPricePolicyPort | null;
  profiles: ProfileQuoteStatusPort | null;
  variants: VariantCataloguePort | null;
  config: QuoteConfig | null;
  now: () => Date;
  newQuoteId: () => string;
}>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MEDUSA_ID = /^[A-Za-z0-9_]{1,128}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;
const POLICY_VERSION = /^[A-Za-z0-9._:-]{1,64}$/;
const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;

/** The customer's request. Exactly these keys: anything else (a price, owner, brand, zone, currency...) is INVALID_REQUEST. */
export type IssueQuoteRequest = Readonly<{ compositionId: string; compositionVersionId: string; medusaVariantId: string; idempotencyKey: string }>;
const REQUEST_KEYS = ["compositionId", "compositionVersionId", "idempotencyKey", "medusaVariantId"] as const;

export function parseIssueQuoteRequest(body: unknown): IssueQuoteRequest {
  if (typeof body !== "object" || body === null || Array.isArray(body) || Object.getPrototypeOf(body) !== Object.prototype) throw new CommerceQuoteError("INVALID_REQUEST");
  const record = body as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== REQUEST_KEYS.length || keys.some((key, index) => key !== REQUEST_KEYS[index])) throw new CommerceQuoteError("INVALID_REQUEST");
  const { compositionId, compositionVersionId, medusaVariantId, idempotencyKey } = record;
  if (typeof compositionId !== "string" || !UUID.test(compositionId) || typeof compositionVersionId !== "string" || !UUID.test(compositionVersionId)
    || typeof medusaVariantId !== "string" || !MEDUSA_ID.test(medusaVariantId) || typeof idempotencyKey !== "string" || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
    throw new CommerceQuoteError("INVALID_REQUEST");
  }
  return Object.freeze({ compositionId, compositionVersionId, medusaVariantId, idempotencyKey });
}

function assertConfig(config: QuoteConfig | null): QuoteConfig {
  if (!config) throw new CommerceQuoteError("QUOTE_NOT_CONFIGURED");
  const lifetime = config.lifetimeSeconds;
  const valid = StorefrontIdSchema.safeParse(config.storefrontId).success && MEDUSA_ID.test(config.medusaSalesChannelId ?? "") && MEDUSA_ID.test(config.medusaRegionId ?? "")
    && POLICY_VERSION.test(config.taxPolicyVersion ?? "") && Number.isInteger(lifetime) && lifetime >= 1 && lifetime <= QUOTE_LIFETIME_SECONDS_CEILING
    && typeof config.sandboxDeployment === "boolean";
  if (!valid) throw new CommerceQuoteError("QUOTE_NOT_CONFIGURED");
  try { assertKeyRing(config.keyRing); } catch { throw new CommerceQuoteError("QUOTE_NOT_CONFIGURED"); }
  return config;
}

const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
/** Request hash for idempotency: the parsed request plus the server-supplied owner and brand, in a fixed order. */
const requestHash = (owner: string, storefrontId: string, request: IssueQuoteRequest) =>
  sha256Hex(JSON.stringify(["issue-quote.v1", owner, storefrontId, request.compositionId, request.compositionVersionId, request.medusaVariantId]));

/** Zones the version actually prints on: pages with at least one layer, unique and sorted (the quote's zone order). */
export function printedZones(version: VersionRecord): string[] {
  return [...new Set(version.scene.pages.filter(page => page.layers.length > 0).map(page => page.zoneId))].sort();
}

export type IssuedQuote = Readonly<{ view: CommerceQuoteViewV1; record: CommerceQuoteRecordV1; replayed: boolean }>;

/**
 * Issues (or idempotently replays) a quote. `ownerUserId` is the verified session's profile id (issuer + subject mapping,
 * never an email); `body` is the raw customer request. The signal bounds the policy and catalogue reads.
 */
export async function issueQuote(deps: QuoteDeps, ownerUserId: string, body: unknown, signal: AbortSignal): Promise<IssuedQuote> {
  const config = assertConfig(deps.config);
  if (typeof ownerUserId !== "string" || !UUID.test(ownerUserId)) throw new CommerceQuoteError("NOT_FOUND");
  const request = parseIssueQuoteRequest(body);
  const now = deps.now();
  const access = { kind: "owner", userId: ownerUserId } as const;

  // Owner check first: the store scopes the read to this owner, so foreign and missing compositions are indistinguishable.
  const composition = await deps.compositions.get(request.compositionId, access, now);
  if (!composition || composition.ownerUserId !== ownerUserId) throw new CommerceQuoteError("NOT_FOUND");
  if (composition.storefrontId === null || composition.storefrontId === undefined) throw new CommerceQuoteError("COMPOSITION_UNTAGGED");
  if (composition.storefrontId !== config.storefrontId) throw new CommerceQuoteError("NOT_FOUND"); // another brand's work (C-08)
  const version = await deps.compositions.getVersion(request.compositionId, request.compositionVersionId, access, now);
  if (!version || version.compositionId !== composition.id) throw new CommerceQuoteError("NOT_FOUND");
  // Only the current frozen version, and only while the draft still equals it: an edit after the freeze makes it stale.
  if (composition.currentVersionId !== version.id || composition.currentVersionSceneSha256 !== version.sceneSha256 || composition.sceneSha256 !== version.sceneSha256) {
    throw new CommerceQuoteError("VERSION_STALE");
  }
  if (version.preflightState !== "preview_only") throw new CommerceQuoteError("VERSION_BLOCKED");

  const profileStatus = deps.profiles?.statusFor(version.printProfileId, version.printProfileVersion) ?? null;
  if (profileStatus === null) throw new CommerceQuoteError("PROFILE_NOT_QUOTABLE");
  if (profileStatus === "sandbox_quote_only" && !config.sandboxDeployment) throw new CommerceQuoteError("PROFILE_NOT_QUOTABLE");
  // Doc 16: a real (approved) profile never quotes a preview-only version. Every M3 version is preview-only today.
  if (profileStatus === "approved" && version.preflightState === "preview_only") throw new CommerceQuoteError("PROFILE_NOT_QUOTABLE");

  const zones = printedZones(version);
  if (zones.length === 0) throw new CommerceQuoteError("NOTHING_TO_PRINT");

  const policy = deps.pricePolicy ? await deps.pricePolicy.read(config.storefrontId, signal) : null;
  if (!policy) throw new CommerceQuoteError("PRICE_POLICY_NOT_CONFIGURED");
  const sameZones = (optionZones: readonly string[]) => { const sorted = [...new Set(optionZones)].sort(); return sorted.length === zones.length && sorted.every((zone, i) => zone === zones[i]); };
  const offered = policy.printOptions.filter(option => sameZones(option.zones));
  if (offered.length !== 1) throw new CommerceQuoteError("ZONES_NOT_OFFERED"); // none, or an ambiguous policy: never pick one
  const option = offered[0]!;

  if (!deps.variants || !(await deps.variants.isOffered(config.storefrontId, request.medusaVariantId, signal))) throw new CommerceQuoteError("VARIANT_NOT_OFFERED");

  const issuedAt = new Date(now.getTime());
  const unsigned = {
    schemaVersion: QUOTE_SCHEMA_VERSION, quoteId: deps.newQuoteId(), ownerUserId, storefrontId: config.storefrontId,
    medusaSalesChannelId: config.medusaSalesChannelId, compositionId: composition.id, compositionVersionId: version.id,
    sceneSha256: version.sceneSha256, printProfileId: version.printProfileId, printProfileVersion: version.printProfileVersion,
    profileStatus, medusaVariantId: request.medusaVariantId, zones, medusaRegionId: config.medusaRegionId, currency: policy.currency,
    components: [{ kind: "print_option" as const, policyLineId: option.printOptionId, zoneId: null, amountMinor: option.priceMinor }],
    unitPriceMinor: option.priceMinor, quantity: 1 as const, pricePolicyVersion: policy.pricePolicyVersion, taxPolicyVersion: config.taxPolicyVersion,
    issuedAt: issuedAt.toISOString(), expiresAt: new Date(issuedAt.getTime() + config.lifetimeSeconds * 1000).toISOString(),
    keyId: config.keyRing.signingKeyId,
  };
  if (!UUID.test(unsigned.quoteId) || !KEY_ID.test(unsigned.keyId)) throw new CommerceQuoteError("QUOTE_NOT_CONFIGURED");
  const signature = signQuote(unsigned, config.keyRing);
  const parsed = CommerceQuoteRecordV1Schema.safeParse({ ...unsigned, ...signature, idempotencyKey: request.idempotencyKey });
  if (!parsed.success) throw new CommerceQuoteError("PRICE_POLICY_NOT_CONFIGURED"); // a policy value outside the contract: closed

  let stored: { quote: CommerceQuoteRecordV1; replayed: boolean };
  try { stored = await deps.quotes.insert(parsed.data, requestHash(ownerUserId, config.storefrontId, request)); }
  catch (error) {
    if (error instanceof Error && (error as { code?: unknown }).code === "IDEMPOTENCY_CONFLICT") throw new CommerceQuoteError("IDEMPOTENCY_CONFLICT");
    throw error;
  }
  // A replay returns the stored quote only while it is still valid and was priced under the policy in force now; otherwise the
  // client must ask again under a NEW Idempotency-Key (a key never renews an old quote, and never re-prices silently).
  if (stored.replayed && (!verifyQuote(stored.quote, config.keyRing, now).ok || stored.quote.pricePolicyVersion !== policy.pricePolicyVersion)) {
    throw new CommerceQuoteError("QUOTE_REPLAY_STALE");
  }
  return Object.freeze({ view: toView(stored.quote), record: stored.quote, replayed: stored.replayed });
}

/** The browser's view: no owner, signature, key id, hash or idempotency data. */
export function toView(record: CommerceQuoteRecordV1): CommerceQuoteViewV1 {
  return CommerceQuoteViewV1Schema.parse({
    schemaVersion: "commerce-quote-view.v1", quoteId: record.quoteId, storefrontId: record.storefrontId, compositionVersionId: record.compositionVersionId,
    medusaVariantId: record.medusaVariantId, zones: record.zones, currency: record.currency, components: record.components,
    unitPriceMinor: record.unitPriceMinor, quantity: 1, profileStatus: record.profileStatus, issuedAt: record.issuedAt, expiresAt: record.expiresAt,
  });
}

export type QuoteContext = Readonly<{ ownerUserId: string; storefrontId: string; medusaSalesChannelId: string; sandboxDeployment: boolean }>;
export type ContextVerification = QuoteVerification | { ok: false; reason: "OWNER_MISMATCH" | "STOREFRONT_MISMATCH" | "CHANNEL_MISMATCH" | "SANDBOX_ONLY" };

/**
 * Verifies a quote for the caller's own authenticated context (the S6/S7 re-checks): signature and clock through the core, then
 * binding. Callers never trust an issue response instead of this check, and they also compare the quote's variant, region and
 * currency with the cart and line they act on (this function does not know them). A quote replayed under another owner, another brand or another channel is refused, and a `sandbox_quote_only` quote
 * is refused outside a sandbox deployment (D3).
 */
export function verifyQuoteFor(record: CommerceQuoteRecordV1, context: QuoteContext, keyRing: QuoteKeyRing, now: Date): ContextVerification {
  const core = verifyQuote(record, keyRing, now);
  if (!core.ok) return core;
  if (record.ownerUserId !== context.ownerUserId) return { ok: false, reason: "OWNER_MISMATCH" };
  if (record.storefrontId !== context.storefrontId) return { ok: false, reason: "STOREFRONT_MISMATCH" };
  if (record.medusaSalesChannelId !== context.medusaSalesChannelId) return { ok: false, reason: "CHANNEL_MISMATCH" };
  if (record.profileStatus === "sandbox_quote_only" && context.sandboxDeployment !== true) return { ok: false, reason: "SANDBOX_ONLY" };
  return { ok: true };
}
