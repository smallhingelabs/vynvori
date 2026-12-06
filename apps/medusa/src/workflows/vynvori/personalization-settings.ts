/**
 * M4 S6 deployment settings for personalized lines (ADR-0030 D4-D7, D14). The settings hold the quote key ring, so they live
 * only in the container: they are never workflow input or output (a stored workflow would persist them) and never a response.
 *
 * Fail closed: until a loader registers validated settings (typed configuration; no defaults, no invented values), every
 * personalized add, completion and fulfilment check refuses.
 */
import { MedusaError } from "@medusajs/framework/utils";
import type { QuoteKeyRing } from "../../commerce/commerce-quote-core";

export const PERSONALIZATION_SETTINGS_KEY = "vynvoriPersonalizationSettings";

export type PersonalizationSettings = Readonly<{
  /** This deployment's brand -> Medusa sales channel map. A brand that is absent cannot quote or check out here. */
  channelForStorefront: ReadonlyMap<string, string>;
  /** True only when this Medusa is the commerce sandbox (D14); `sandbox_quote_only` quotes bind only then. */
  sandbox: boolean;
  /** Verify-only use: the key ring the BFF signs with. */
  keyRing: QuoteKeyRing;
  /** Cart lock wait and lease, seconds (the add-line wrapper takes the lock the nested add does not, S1 fact). */
  lockTimeoutSeconds: number;
  lockTtlSeconds: number;
}>;

type Resolver = { resolve<T>(key: string, options?: { allowUnregistered?: boolean }): T };

export const personalizationUnavailable = () => new MedusaError(MedusaError.Types.NOT_ALLOWED, "Personalized checkout is not available");

/** Returns the registered settings, or throws NOT_ALLOWED. Never returns partial settings. */
export function resolvePersonalizationSettings(container: Resolver): PersonalizationSettings {
  let settings: PersonalizationSettings | undefined;
  try { settings = container.resolve<PersonalizationSettings | undefined>(PERSONALIZATION_SETTINGS_KEY, { allowUnregistered: true }); } catch { settings = undefined; }
  if (!settings || !(settings.channelForStorefront instanceof Map) || settings.channelForStorefront.size === 0 || typeof settings.sandbox !== "boolean"
    || !settings.keyRing || !(settings.keyRing.keys instanceof Map) || !Number.isInteger(settings.lockTimeoutSeconds) || settings.lockTimeoutSeconds < 1
    || !Number.isInteger(settings.lockTtlSeconds) || settings.lockTtlSeconds < 1) throw personalizationUnavailable();
  return settings;
}
