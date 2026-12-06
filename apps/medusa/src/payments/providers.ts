// Payments (ADR-0029 D11): which payment providers this Medusa registers. Startup parses the payment configuration
// (review A7), so a malformed value stops startup even where no provider registers. A provider registers only on the
// commerce sandbox Medusa (`M4_MEDUSA_COMMERCE_SANDBOX` exactly "true", M4 D14) and only when its tender is fully
// configured. Card is Stripe test mode only (the parser refuses a live key). No flag is read or opened here.
import { parsePaymentsConfig, type PaymentsConfig } from "./config";

type Env = Readonly<Record<string, string | undefined>>;
export type PaymentProviderRegistration = Readonly<{ resolve: string; id: string; options: Record<string, unknown> }>;

/** The registration id of the card provider; its Medusa id is `pp_vynvori-stripe_card`. */
export const CARD_PROVIDER_REGISTRATION_ID = "card";
export const CARD_PROVIDER_ID = "pp_vynvori-stripe_card";

export function paymentProviderRegistrations(env: Env, config: PaymentsConfig = parsePaymentsConfig(env)): readonly PaymentProviderRegistration[] {
  if (env.M4_MEDUSA_COMMERCE_SANDBOX !== "true") return [];
  const providers: PaymentProviderRegistration[] = [];
  if (config.card.open) {
    providers.push({
      resolve: "./src/modules/vynvori-stripe",
      id: CARD_PROVIDER_REGISTRATION_ID,
      options: { apiKey: config.card.secretKey, webhookSecret: config.card.webhookSecret, serviceTag: config.card.serviceTag, suffixes: config.card.suffixes },
    });
  }
  return providers;
}

/**
 * The payment provider ids a sandbox region of `currency` gets, from those this Medusa has registered and enabled: card on
 * every region. (P4 adds ctokens on USD regions only, ADR-0029 D1/D6.)
 */
export function regionPaymentProviderIds(currency: string, registered: readonly string[]): string[] {
  void currency;
  return [CARD_PROVIDER_ID].filter(id => registered.includes(id));
}
