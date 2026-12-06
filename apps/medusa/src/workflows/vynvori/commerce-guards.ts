/**
 * M4 S6 guards for cart completion and fulfilment (ADR-0030 D6, D7; AGENTS.md rule 8). Pure decisions plus one settings
 * lookup; the hook file registers them on Medusa's workflows.
 *
 * Scope: a guard applies to a cart or order that carries a personalized line, or that sells in one of this deployment's
 * brand channels. Other channels (the harness's synthetic channels, future non-brand channels) keep stock behaviour, so the
 * executed S1 and payments facts stay true. Browser access to stock cart writes stays closed by the foundation boundary.
 *
 * Fulfilment (plan D12): a paid order is not permission to print. A guarded order may be fulfilled only for lines that a
 * valid release marker on the order lists; M5 S12 (human pre-print QA) is the marker's ONLY writer and M4 never sets it, so in
 * M4 every fulfilment of a guarded order is refused. The throw in `fulfillmentCreated` rolls the whole fulfilment back (S1
 * fact fulfilment.guard_rolls_back). Admin HTTP writes that carry the marker key are refused by the boundary, so staff cannot
 * forge a release through the Admin API.
 */
import { BigNumber } from "@medusajs/framework/utils";
import { majorToMinor } from "../../commerce/commerce-quote-core";
import { PERSONALIZATION_SETTINGS_KEY, resolvePersonalizationSettings, type PersonalizationSettings } from "./personalization-settings";

export const PERSONALIZED_LINE_TAG = "personalized-line.v1";

type MetadataCarrier = Readonly<{ metadata?: Record<string, unknown> | null }>;
export type GuardedSnapshot = Readonly<{ sales_channel_id: string | null; items?: readonly MetadataCarrier[] | null }>;

export const hasPersonalizedLine = (snapshot: GuardedSnapshot): boolean =>
  (snapshot.items ?? []).some(item => item?.metadata != null && typeof item.metadata === "object" && item.metadata.vynvori === PERSONALIZED_LINE_TAG);

export const brandChannelsOf = (settings: PersonalizationSettings | null): ReadonlySet<string> => new Set(settings ? settings.channelForStorefront.values() : []);

/** True when the snapshot is under the S6 rules (personalized line anywhere, or a brand channel of this deployment). */
export function isGuarded(snapshot: GuardedSnapshot, brandChannels: ReadonlySet<string>): boolean {
  return hasPersonalizedLine(snapshot) || (snapshot.sales_channel_id !== null && brandChannels.has(snapshot.sales_channel_id));
}

type Resolver = { resolve<T>(key: string, options?: { allowUnregistered?: boolean }): T };
/**
 * Settings if registered and valid, else null. Absent settings shrink the brand-channel set to nothing; they never open a
 * guarded path, because a personalized cart then fails `resolvePersonalizationSettings` and a fulfilment is refused anyway.
 */
export function optionalPersonalizationSettings(container: Resolver): PersonalizationSettings | null {
  let registered: unknown;
  try { registered = container.resolve<unknown>(PERSONALIZATION_SETTINGS_KEY, { allowUnregistered: true }); } catch { registered = undefined; }
  if (registered === undefined || registered === null) return null;
  return resolvePersonalizationSettings(container); // registered but invalid: throw, never treat as "no brands"
}

/** The completion payload the custom complete route passes beside the cart id. Proven identity only, never browser input. */
export type CompletionProof = Readonly<{
  quotes: readonly unknown[]; customerId: string; ownerUserId: string; publishableChannelIds: readonly string[];
  /** M4 S11c: the total the customer confirmed, in minor units of `currencyCode` (checked against the locked cart). */
  expectedTotalMinor: number; currencyCode: string;
}>;
export function completionProofOf(input: unknown): CompletionProof | null {
  const proof = (input as { vynvori?: unknown } | null)?.vynvori as Partial<CompletionProof> | undefined;
  if (!proof || typeof proof !== "object" || !Array.isArray(proof.quotes) || typeof proof.customerId !== "string" || proof.customerId === ""
    || typeof proof.ownerUserId !== "string" || proof.ownerUserId === "" || !Array.isArray(proof.publishableChannelIds)
    || !proof.publishableChannelIds.every(id => typeof id === "string")
    || typeof proof.expectedTotalMinor !== "number" || !Number.isSafeInteger(proof.expectedTotalMinor) || proof.expectedTotalMinor < 0
    || typeof proof.currencyCode !== "string" || !/^[a-z]{3}$/.test(proof.currencyCode)) return null;
  return proof as CompletionProof;
}

/** The fixed message the complete route maps to TOTAL_CHANGED (409). */
export const TOTAL_CHANGED_MESSAGE = "Cart total changed";
/**
 * M4 S11c: true only when the cart Medusa is about to complete (read by the workflow under its completion lock) costs exactly
 * what the customer confirmed, in the same currency. A total that cannot be read is never treated as a match.
 */
export function confirmedTotalMatches(cart: Readonly<{ total?: unknown; currency_code?: unknown }> | null | undefined, proof: Pick<CompletionProof, "expectedTotalMinor" | "currencyCode">): boolean {
  if (!cart || cart.currency_code !== proof.currencyCode || cart.total === undefined || cart.total === null) return false;
  let major: number;
  try { major = new BigNumber(cart.total as never).numeric; } catch { return false; }
  if (!Number.isFinite(major) || major < 0) return false;
  let minor: number;
  try { minor = majorToMinor(String(major), proof.currencyCode); } catch { return false; }
  return minor === proof.expectedTotalMinor;
}

/** Order metadata key of the release marker (plan D12). Shape defined here; M5 S12 is its only writer. */
export const RELEASE_MARKER_KEY = "vynvori_release_v1";
export type ReleaseMarker = Readonly<{ schemaVersion: "vynvori-release.v1"; releasedLineIds: readonly string[]; qaDecisionId: string; releasedAt: string }>;
const ISO_MS_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The marker if it is exactly well-formed, else null (a malformed marker releases nothing). */
export function parseReleaseMarker(metadata: unknown): ReleaseMarker | null {
  const raw = (metadata as Record<string, unknown> | null | undefined)?.[RELEASE_MARKER_KEY] as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const keys = Object.keys(raw).sort().join(",");
  if (keys !== "qaDecisionId,releasedAt,releasedLineIds,schemaVersion" || raw.schemaVersion !== "vynvori-release.v1") return null;
  if (typeof raw.qaDecisionId !== "string" || !ID.test(raw.qaDecisionId)) return null;
  if (typeof raw.releasedAt !== "string" || !ISO_MS_Z.test(raw.releasedAt) || Number.isNaN(Date.parse(raw.releasedAt))) return null;
  const ids = raw.releasedLineIds;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500 || !ids.every(id => typeof id === "string" && ID.test(id)) || new Set(ids).size !== ids.length) return null;
  return raw as unknown as ReleaseMarker;
}

/** True only when every fulfilled line is listed by a valid marker. An empty fulfilment is never released. */
export function fulfilmentReleased(orderMetadata: unknown, fulfilledLineIds: readonly (string | null | undefined)[]): boolean {
  const marker = parseReleaseMarker(orderMetadata);
  if (!marker || fulfilledLineIds.length === 0) return false;
  const released = new Set(marker.releasedLineIds);
  return fulfilledLineIds.every(id => typeof id === "string" && released.has(id));
}

/** True when a request body carries the marker key anywhere (Admin writes must never set or alter it). */
export function carriesReleaseMarker(body: unknown, depth = 0): boolean {
  if (depth > 32) return true; // pathological nesting: refuse rather than miss a key
  if (Array.isArray(body)) return body.some(item => carriesReleaseMarker(item, depth + 1));
  if (!body || typeof body !== "object") return false;
  return Object.entries(body as Record<string, unknown>).some(([key, value]) => key.toLowerCase() === RELEASE_MARKER_KEY || carriesReleaseMarker(value, depth + 1));
}
