// ADR-0029 P1: typed per-deployment payment configuration. Unset means closed; a value that is set but malformed stops
// startup with an error that names the key, never the value. Key names were allocated by Root in P0 (.env.example).
// No value is defined here: no suffix, service tag, cap, URL, client id or key.
//
// The two tenders open independently:
// - card opens when the Stripe test-mode secret, the webhook secret and the service tag are all set. A brand without a
//   suffix still refuses at initiate (ADR-0029 D2), so `cardSuffix(brand)` is the per-brand gate.
// - ctokens opens when the four relics values and both caps are set (D4). The daily cap is counted per UTC calendar day,
//   the plan's stated fallback while the founder has not named a zone.
// Opening here is configuration only: the flags (`payments.live`, `payments.ctokens_live`) and the sandbox gate stay
// separate and closed.
import { inspect } from "node:util";
import type { RelicsClientConfig } from "../modules/ctokens/relics-client";

type Env = Readonly<Record<string, string | undefined>>;

/**
 * The storefront ids the payment configuration knows. A copy of the brand registry keys in apps/web/src/brands (the
 * CommonJS Medusa build cannot import the web app); a test pins both equal.
 */
export const PAYMENT_BRAND_IDS = ["vynvori", "memeskins"] as const;
export type PaymentBrandId = (typeof PAYMENT_BRAND_IDS)[number];

export const PAYMENTS_ENV_KEYS = {
  stripeSecretKey: "PAYMENTS_STRIPE_SECRET_KEY",
  stripeWebhookSecret: "PAYMENTS_STRIPE_WEBHOOK_SECRET",
  serviceTag: "PAYMENTS_SERVICE_TAG",
  stripeSuffixPrefix: "PAYMENTS_STRIPE_SUFFIX_",
  relicsBaseUrl: "PAYMENTS_RELICS_BASE_URL",
  relicsClientId: "PAYMENTS_RELICS_CLIENT_ID",
  relicsClientSecret: "PAYMENTS_RELICS_CLIENT_SECRET",
  relicsTimeoutMs: "PAYMENTS_RELICS_TIMEOUT_MS",
  ctokensMaxPerOrder: "PAYMENTS_CTOKENS_MAX_PER_ORDER",
  ctokensMaxPerCustomerPerDay: "PAYMENTS_CTOKENS_MAX_PER_CUSTOMER_PER_DAY",
} as const;

export class PaymentsConfigError extends Error {
  readonly key: string;
  constructor(key: string, problem: string) {
    super(`Invalid payment configuration: ${key} ${problem}`);
    this.name = "PaymentsConfigError";
    this.key = key;
  }
}

export type ClosedReason = "unset" | "partial";

export type CardConfig =
  | { open: false; reason: ClosedReason }
  | { open: true; secretKey: string; webhookSecret: string; serviceTag: string; suffixes: Readonly<Partial<Record<PaymentBrandId, string>>> };

export type CtokensConfig =
  | { open: false; reason: ClosedReason }
  | { open: true; relics: Required<RelicsClientConfig>; maxPerOrder: number; maxPerCustomerPerDay: number; capWindow: "utc_day" };

export type PaymentsConfig = Readonly<{ card: CardConfig; ctokens: CtokensConfig }>;

/**
 * Service tag: what `metadata.service` carries on every PaymentIntent (D2). Letters, digits, dot, dash, underscore.
 * A copy of SERVICE_TAG_PATTERN in packages/contracts/src/commerce-payments.ts (CommonJS cannot import it); a test pins
 * both equal.
 */
export const SERVICE_TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Stripe test-mode keys only: a standard or restricted test secret. A live key is refused here (payments.live is false). */
const STRIPE_TEST_SECRET = /^(sk|rk)_test_[A-Za-z0-9]{10,255}$/;
const STRIPE_WEBHOOK_SECRET = /^whsec_[A-Za-z0-9]{10,255}$/;
/**
 * The largest delay a Node timer accepts (2^31 - 1 ms). Above it, `AbortSignal.timeout` either throws
 * (ERR_OUT_OF_RANGE) or, from 2^31 to 2^32 - 1, fires after 1 ms, so every relics call would end as an unknown outcome.
 * This is the runtime's limit, not a policy value: the founder may set any timeout up to it.
 */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;
/** The relics client id goes into an HTTP Basic header as `id:secret`, so it must not contain a colon. */
const RELICS_CLIENT_ID = /^[\x21-\x39\x3b-\x7e]{1,200}$/;
const REDACTED = "[redacted]";

/**
 * Freezes `value` and makes JSON.stringify, console.log and util.inspect print `[redacted]` for each secret field, so a
 * logged config or an error context never carries a key. The fields stay readable by code that asks for them.
 */
function redacting<T extends object>(value: T, secretFields: readonly (keyof T)[]): Readonly<T> {
  const shown = () => Object.fromEntries(Object.entries(value).map(([key, field]) => [key, secretFields.includes(key as keyof T) ? REDACTED : field]));
  Object.defineProperty(value, "toJSON", { value: shown, enumerable: false });
  Object.defineProperty(value, inspect.custom, { value: (_depth: number, options: object) => inspect(shown(), options), enumerable: false });
  return Object.freeze(value);
}

/**
 * Stripe's rules for a Latin statement-descriptor suffix (docs.stripe.com/get-started/account/statement-descriptors,
 * read 2026-12-05): Latin characters only, at most 22 characters, at least one letter, none of `< > \ ' " *`.
 * Checked here as printable ASCII without those six, no leading or trailing space. Whether prefix plus suffix fits the
 * 22-character complete descriptor depends on the account prefix, which the repository does not know (checked in P8).
 */
export function isValidStatementSuffix(value: string): boolean {
  return value.length >= 1 && value.length <= 22 && /^[\x20-\x7e]+$/.test(value) && !/[<>\\'"*]/.test(value) && /[A-Za-z]/.test(value) && value.trim() === value;
}

function read(env: Env, key: string): string | undefined {
  const value = env[key];
  if (value === undefined || value === "") return undefined;
  if (value.trim() !== value || /[\x00-\x1f\x7f]/.test(value)) throw new PaymentsConfigError(key, "has surrounding whitespace or control characters");
  return value;
}

function positiveInteger(env: Env, key: string, max = Number.MAX_SAFE_INTEGER): number | undefined {
  const value = read(env, key);
  if (value === undefined) return undefined;
  if (!/^[1-9][0-9]{0,15}$/.test(value) || !Number.isSafeInteger(Number(value))) throw new PaymentsConfigError(key, "must be a positive whole number");
  if (Number(value) > max) throw new PaymentsConfigError(key, `must be at most ${max}`);
  return Number(value);
}

function closedOrPartial(values: readonly unknown[]): ClosedReason {
  return values.every(value => value === undefined) ? "unset" : "partial";
}

export function parsePaymentsConfig(env: Env): PaymentsConfig {
  const k = PAYMENTS_ENV_KEYS;

  // Card.
  const secretKey = read(env, k.stripeSecretKey);
  if (secretKey !== undefined && !STRIPE_TEST_SECRET.test(secretKey)) throw new PaymentsConfigError(k.stripeSecretKey, "must be a Stripe test-mode secret or restricted key");
  const webhookSecret = read(env, k.stripeWebhookSecret);
  if (webhookSecret !== undefined && !STRIPE_WEBHOOK_SECRET.test(webhookSecret)) throw new PaymentsConfigError(k.stripeWebhookSecret, "must be a Stripe webhook signing secret");
  const serviceTag = read(env, k.serviceTag);
  if (serviceTag !== undefined && !SERVICE_TAG.test(serviceTag)) throw new PaymentsConfigError(k.serviceTag, "has characters outside letters, digits, dot, dash and underscore");
  const suffixes: Partial<Record<PaymentBrandId, string>> = {};
  for (const key of Object.keys(env)) {
    if (!key.startsWith(k.stripeSuffixPrefix)) continue;
    const brand = key.slice(k.stripeSuffixPrefix.length).toLowerCase().replaceAll("_", "-");
    if (key.slice(k.stripeSuffixPrefix.length) !== key.slice(k.stripeSuffixPrefix.length).toUpperCase() || !(PAYMENT_BRAND_IDS as readonly string[]).includes(brand)) {
      throw new PaymentsConfigError(key, "names an unknown brand");
    }
    const suffix = read(env, key);
    if (suffix === undefined) continue;
    if (!isValidStatementSuffix(suffix)) throw new PaymentsConfigError(key, "is outside Stripe's statement-descriptor suffix rules");
    suffixes[brand as PaymentBrandId] = suffix;
  }
  const card: CardConfig = secretKey !== undefined && webhookSecret !== undefined && serviceTag !== undefined
    ? redacting({ open: true as const, secretKey, webhookSecret, serviceTag, suffixes: Object.freeze(suffixes) }, ["secretKey", "webhookSecret"])
    : { open: false, reason: closedOrPartial([secretKey, webhookSecret, serviceTag]) };

  // ctokens.
  const baseUrl = read(env, k.relicsBaseUrl);
  if (baseUrl !== undefined) {
    let url: URL;
    try { url = new URL(baseUrl); } catch { throw new PaymentsConfigError(k.relicsBaseUrl, "is not a URL"); }
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new PaymentsConfigError(k.relicsBaseUrl, "must be an https origin or path with no credentials, query or fragment");
  }
  const clientId = read(env, k.relicsClientId);
  if (clientId !== undefined && !RELICS_CLIENT_ID.test(clientId)) throw new PaymentsConfigError(k.relicsClientId, "must be printable ASCII without spaces or colons");
  const clientSecret = read(env, k.relicsClientSecret);
  const timeoutMs = positiveInteger(env, k.relicsTimeoutMs, MAX_TIMER_DELAY_MS);
  const maxPerOrder = positiveInteger(env, k.ctokensMaxPerOrder);
  const maxPerCustomerPerDay = positiveInteger(env, k.ctokensMaxPerCustomerPerDay);
  if (maxPerOrder !== undefined && maxPerCustomerPerDay !== undefined && maxPerOrder > maxPerCustomerPerDay) {
    throw new PaymentsConfigError(k.ctokensMaxPerOrder, "is larger than the daily cap");
  }
  const ctokensValues = [baseUrl, clientId, clientSecret, timeoutMs, maxPerOrder, maxPerCustomerPerDay];
  const ctokens: CtokensConfig = ctokensValues.every(value => value !== undefined)
    ? Object.freeze({ open: true as const, relics: redacting({ baseUrl: baseUrl as string, clientId: clientId as string, clientSecret: clientSecret as string, timeoutMs: timeoutMs as number }, ["clientSecret"]), maxPerOrder: maxPerOrder as number, maxPerCustomerPerDay: maxPerCustomerPerDay as number, capWindow: "utc_day" as const })
    : { open: false, reason: closedOrPartial(ctokensValues) };

  return Object.freeze({ card, ctokens });
}

/** The brand's statement suffix when card is open and the brand has one; otherwise undefined, and card refuses (D2). */
export function cardSuffix(config: PaymentsConfig, brand: string): string | undefined {
  if (!config.card.open || !(PAYMENT_BRAND_IDS as readonly string[]).includes(brand)) return undefined;
  return config.card.suffixes[brand as PaymentBrandId];
}

/** The start of the UTC calendar day containing `at`: the daily cap window (D4, plan P4). */
export function ctokensCapWindowStart(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
}
