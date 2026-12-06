import "server-only";
import { activeBrand } from "../../brands";
import { commerceGateOpen, parsePricePolicy, parseQuoteConfig } from "../../server/commerce-runtime";
import type { CartCapabilities } from "./cart-model";

type Env = Readonly<Record<string, string | undefined>>;
/**
 * M4 S11: what the open cart may show, read on the server from the same configuration the S7 routes use. Null while the D14 gate
 * is closed: the page then renders the preview unchanged. Delivery options come from Medusa (S11b); no tender source exists yet, so tenders stay
 * empty (the payments plan's P5b supplies tenders as `card | ctokens`, never a provider id).
 */
export function cartCapabilities(env: Env): CartCapabilities | null {
  if (!commerceGateOpen(env)) return null;
  const storefrontId = activeBrand().id;
  return Object.freeze({
    regionReady: parseQuoteConfig(env, storefrontId, true)?.medusaRegionId !== undefined,
    priceReady: parsePricePolicy(env) !== undefined && parseQuoteConfig(env, storefrontId, true) !== null,
    // M4 S11b: delivery options now come from Medusa through the shipping-options route, so the delivery step is offered wherever the
    // region is configured; an empty list from Medusa still keeps payment unavailable.
    shippingReady: parseQuoteConfig(env, storefrontId, true)?.medusaRegionId !== undefined,
    tenders: Object.freeze([]),
  });
}
