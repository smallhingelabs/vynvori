// Payments (ADR-0029 D11): which payment providers this Medusa registers. Startup parses the payment configuration
// (review A7), so a malformed value stops startup even where no provider registers. A provider registers only on the
// commerce sandbox Medusa (`M4_MEDUSA_COMMERCE_SANDBOX` exactly "true", M4 D14) and only when its tender is fully
// configured. Card is Stripe test mode only (the parser refuses a live key). ctokens also needs the Portal bridge, because
// only a verified Portal account can pay with ctokens (D5) and the provider checks the issuer. No flag is read or opened here.
import { bridgeSettings, type BridgeSettings } from "../auth/bridge-settings";
import { parsePaymentsConfig, type PaymentsConfig } from "./config";

type Env = Readonly<Record<string, string | undefined>>;
export type PaymentProviderRegistration = Readonly<{ resolve: string; id: string; options: Record<string, unknown> }>;

/** The registration id of the card provider; its Medusa id is `pp_vynvori-stripe_card`. */
export const CARD_PROVIDER_REGISTRATION_ID = "card";
export const CARD_PROVIDER_ID = "pp_vynvori-stripe_card";
/** The registration id of the ctokens provider; its Medusa id is `pp_ctokens_ctokens`. */
export const CTOKENS_PROVIDER_REGISTRATION_ID = "ctokens";
export const CTOKENS_PROVIDER_ID = "pp_ctokens_ctokens";
/** ctokens are priced in USD only (100 ctokens = 1 USD, D6), so only USD regions offer them. */
export const CTOKENS_REGION_CURRENCY = "usd";

export function paymentProviderRegistrations(
  env: Env,
  config: PaymentsConfig = parsePaymentsConfig(env),
  bridge: BridgeSettings = bridgeSettings(env),
): readonly PaymentProviderRegistration[] {
  if (env.M4_MEDUSA_COMMERCE_SANDBOX !== "true") return [];
  const providers: PaymentProviderRegistration[] = [];
  if (config.card.open) {
    providers.push({
      resolve: "./src/modules/vynvori-stripe",
      id: CARD_PROVIDER_REGISTRATION_ID,
      options: { apiKey: config.card.secretKey, webhookSecret: config.card.webhookSecret, serviceTag: config.card.serviceTag, suffixes: config.card.suffixes },
    });
  }
  if (config.ctokens.open && bridge.enabled) {
    providers.push({
      resolve: "./src/modules/ctokens",
      id: CTOKENS_PROVIDER_REGISTRATION_ID,
      options: { relics: config.ctokens.relics, maxPerOrder: config.ctokens.maxPerOrder, maxPerCustomerPerDay: config.ctokens.maxPerCustomerPerDay, portalIssuer: bridge.issuer },
    });
  }
  return providers;
}

/**
 * The payment provider ids a sandbox region of `currency` gets, from those this Medusa has registered and enabled: card on
 * every region, ctokens on USD regions only (ADR-0029 D1/D6).
 */
export function regionPaymentProviderIds(currency: string, registered: readonly string[]): string[] {
  const wanted = currency.toLowerCase() === CTOKENS_REGION_CURRENCY ? [CARD_PROVIDER_ID, CTOKENS_PROVIDER_ID] : [CARD_PROVIDER_ID];
  return wanted.filter(id => registered.includes(id));
}
