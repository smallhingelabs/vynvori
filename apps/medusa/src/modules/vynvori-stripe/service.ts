/**
 * Payments P2 (ADR-0029 D2): `vynvori-stripe`, a thin card provider over the stock @medusajs/payment-stripe 2.23.1
 * provider for the shared Stripe account. It extends the stock provider and does not fork it. What it changes:
 *
 * - initiatePayment builds the PaymentIntent request only from server values. The request `data` may hold exactly
 *   `session_id` (Medusa's) and `vynvori` (the server-built card input from the M4 S6 payment-session route); any other
 *   key refuses, because Medusa deep-merges session data (payments facts pay.session_data_merge and
 *   pay.session_data_deep_merge). `capture_method`, `metadata`, `payment_method_options`, `statement_descriptor*`,
 *   `confirm`, `off_session`, `return_url` and `payment_method_configuration` are never read from the request.
 * - metadata.service / brand / cart_id / payment_collection_id / session_id and the brand's statement-descriptor suffix
 *   come from typed configuration (P1). An unknown brand or an unset suffix refuses to initiate.
 * - Capture is automatic, card only (`payment_method_types: ["card"]`), so a succeeded intent is the only paid state.
 * - One Stripe call per invocation with Medusa's idempotency key. The stock provider's retry loop on connection errors
 *   is not used: a failed create throws and Medusa removes the session (fact pay.initiate_refusal_leaves_no_session).
 * - authorizePayment refuses an intent whose service tag, session id, amount or currency is not this session's.
 * - cancelPayment (Medusa's compensation after its own write failed) refunds a succeeded intent with the key
 *   `vyn:cancel:<session_id>`, because a succeeded intent cannot be cancelled. If that refund fails, it records a
 *   finding and throws: Medusa keeps no trace of a failed cancel (fact pay.cancel_throws_after_medusa_write_failure).
 * - getWebhookActionAndData verifies the signature (base class) and returns not_supported for any intent whose
 *   metadata.service is not this deployment's tag, so other services on the shared account are ignored.
 * - No Stripe Customer (founder decision 2026-12-07, card "Turn it off"): the stock base creates one as the payment account
 *   holder for a signed-in Medusa customer, sending the customer's email, name, phone and billing address to the shared
 *   account. createAccountHolder answers empty (Medusa then keeps no account holder), the update and delete answer empty
 *   without a call, no saved payment method is listed, and saving or deleting one refuses. Fact pay8.card_session_creates_no_stripe_customer.
 * Nothing here logs a key, a client secret or a card detail. Findings carry a code and Medusa ids only.
 */
import { inspect } from "node:util";
import { MedusaError, PaymentActions, PaymentSessionStatus } from "@medusajs/framework/utils";
import StripeProviderService from "@medusajs/payment-stripe/dist/services/stripe-provider";
import { getSmallestUnit } from "@medusajs/payment-stripe/dist/utils/get-smallest-unit";
import { PAYMENT_BRAND_IDS, type PaymentBrandId } from "../../payments/config";
import type { CardDisputeView, CardIntentView, Fetched, StripeReconcilePort } from "../../payments/reconcile";

export const VYNVORI_STRIPE_IDENTIFIER = "vynvori-stripe";
/** The data key every server-owned payment value lives under (contracts PAYMENT_DATA_KEY; pinned by a test). */
export const PAYMENT_DATA_KEY = "vynvori";
/** The request key of the server-built session input, kept apart from the stored key because Medusa deep-merges session data (P5a). */
export const PAYMENT_INPUT_KEY = "vynvori_input";

export type VynvoriStripeOptions = Readonly<{
  apiKey: string;
  webhookSecret: string;
  serviceTag: string;
  suffixes: Readonly<Partial<Record<PaymentBrandId, string>>>;
}>;

/** The card input the M4 S6 payment-session route builds on the server. Strict: anything else refuses. */
export type CardSessionInput = Readonly<{ schemaVersion: "payments-card-input.v1"; brand: PaymentBrandId; cartId: string; paymentCollectionId: string }>;
/** Stored under data.vynvori. Same shape as contracts CardPaymentDataV1 (pinned by a test). */
export type CardPaymentData = Readonly<{
  schemaVersion: "payments-card.v1"; tender: "card"; brand: PaymentBrandId; service: string; cartId: string; paymentCollectionId: string; sessionId: string;
  statementDescriptorSuffix: string;
}>;

/** Finding codes this provider raises; a subset of contracts PAYMENT_FINDING_CODES (pinned by a test). */
export const CARD_FINDING_CODES = ["unknown_outcome", "refund_refused", "amount_mismatch"] as const;
export type CardFindingCode = (typeof CARD_FINDING_CODES)[number];

const medusaId = (prefix: string) => new RegExp(`^${prefix}_[A-Za-z0-9]{1,64}$`);
const CART_ID = medusaId("cart");
const COLLECTION_ID = medusaId("pay_col");
const SESSION_ID = medusaId("payses");

type Data = Record<string, unknown>;
type Logger = { error(message: string): void };
type StripeLike = {
  paymentIntents: {
    create(params: Data, options: { idempotencyKey?: string }): Promise<Data>;
    retrieve(id: string, params?: Data): Promise<Data>;
    cancel(id: string, params: undefined, options: { idempotencyKey?: string }): Promise<Data>;
    search(params: Data): Promise<{ data: Data[]; has_more: boolean; next_page?: string | null }>;
  };
  refunds: { create(params: Data, options: { idempotencyKey?: string }): Promise<Data> };
  disputes: { list(params: Data): Promise<{ data: Data[]; has_more: boolean }> };
};

const INTENT_ID = /^pi_[A-Za-z0-9]{1,255}$/;
const PAGE_LIMIT = 100;

/** The P6 view of one PaymentIntent: ids, states and minor amounts only, never a client secret or a card detail. */
export function intentView(intent: Data): CardIntentView | null {
  if (typeof intent.id !== "string" || !INTENT_ID.test(intent.id) || typeof intent.status !== "string" || typeof intent.currency !== "string") return null;
  const metadata = isRecord(intent.metadata) ? intent.metadata : {};
  const charge = isRecord(intent.latest_charge) ? intent.latest_charge : null;
  const whole = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);
  const received = whole(intent.amount_received ?? 0);
  // An unexpanded or missing charge has refunded nothing only when nothing was received.
  const refunded = charge ? whole(charge.amount_refunded) : received === 0 ? 0 : null;
  const created = whole(intent.created);
  if (received === null || refunded === null || created === null) return null;
  return {
    id: intent.id, status: intent.status, currency: intent.currency.toLowerCase(),
    service: typeof metadata.service === "string" ? metadata.service : null,
    sessionId: typeof metadata.session_id === "string" && SESSION_ID.test(metadata.session_id) ? metadata.session_id : null,
    receivedMinor: received, refundedMinor: refunded, createdAt: new Date(created * 1000),
  };
}

function refuse(message: string): never {
  throw new MedusaError(MedusaError.Types.NOT_ALLOWED, message);
}

const isRecord = (value: unknown): value is Data => typeof value === "object" && value !== null && !Array.isArray(value);

/** Parses the server-built card input, refusing any key the route did not build. Exported for tests. */
export function parseCardSessionInput(data: unknown): { sessionId: string; input: CardSessionInput } {
  if (!isRecord(data)) refuse("Card payment needs the server-built session input");
  if (Object.keys(data).some(key => key !== "session_id" && key !== PAYMENT_INPUT_KEY)) refuse("Card payment refuses request data it did not build");
  const sessionId = data.session_id;
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) refuse("Card payment needs a payment session id");
  const input = data[PAYMENT_INPUT_KEY];
  if (!isRecord(input)) refuse("Card payment needs the server-built session input");
  if (Object.keys(input).sort().join(",") !== "brand,cartId,paymentCollectionId,schemaVersion" || input.schemaVersion !== "payments-card-input.v1") {
    refuse("Card payment input has an unexpected shape");
  }
  if (typeof input.brand !== "string" || !(PAYMENT_BRAND_IDS as readonly string[]).includes(input.brand)) refuse("Card payment refuses an unknown brand");
  if (typeof input.cartId !== "string" || !CART_ID.test(input.cartId)) refuse("Card payment input has an unexpected shape");
  if (typeof input.paymentCollectionId !== "string" || !COLLECTION_ID.test(input.paymentCollectionId)) refuse("Card payment input has an unexpected shape");
  return { sessionId, input: input as unknown as CardSessionInput };
}

const STORED_KEYS = ["brand", "cartId", "paymentCollectionId", "schemaVersion", "service", "sessionId", "statementDescriptorSuffix", "tender"].join(",");

class VynvoriStripeProviderService extends StripeProviderService {
  static identifier = VYNVORI_STRIPE_IDENTIFIER;
  private readonly vyn: VynvoriStripeOptions;
  private readonly findings: Logger | undefined;

  static validateOptions(input: object) {
    const options = input as Record<string, unknown>;
    for (const key of ["apiKey", "webhookSecret", "serviceTag"] as const) {
      if (typeof options[key] !== "string" || options[key] === "") throw new Error(`vynvori-stripe: option ${key} is required`);
    }
    if (!isRecord(options.suffixes)) throw new Error("vynvori-stripe: option suffixes is required");
  }

  constructor(cradle: Record<string, unknown>, options: VynvoriStripeOptions) {
    // Capture is automatic (Q6). The base class receives only the keys it needs.
    super(cradle, { apiKey: options.apiKey, webhookSecret: options.webhookSecret, capture: true });
    this.vyn = Object.freeze({ ...options, suffixes: Object.freeze({ ...options.suffixes }) });
    let logger: Logger | undefined;
    try { logger = cradle.logger as Logger | undefined; } catch { logger = undefined; }
    this.findings = logger;
    // The base classes keep the options (with the keys) on the instance as `config` and `options_`: logging or
    // serialising the provider shows its identifier only.
    for (const field of ["config", "options_", "vyn", "stripe_", "container_"]) {
      if (Object.prototype.hasOwnProperty.call(this, field)) Object.defineProperty(this, field, { enumerable: false });
    }
  }

  toJSON() {
    return { provider: VYNVORI_STRIPE_IDENTIFIER };
  }

  [inspect.custom]() {
    return `VynvoriStripeProvider(${VYNVORI_STRIPE_IDENTIFIER})`;
  }

  private statusOf(intent: Data): { status: string; data: unknown } {
    return (this as unknown as { getStatus(intent: unknown): { status: string; data: unknown } }).getStatus(intent);
  }

  private get client(): StripeLike {
    return (this as unknown as { stripe_: StripeLike }).stripe_;
  }

  /** Records a finding for a human (P6 persists them). Code and Medusa ids only: never a key, secret or card detail. */
  protected finding(code: CardFindingCode, sessionId: string | undefined, detail: string) {
    this.findings?.error(`PAYMENT_FINDING ${JSON.stringify({ tender: "card", code, sessionId: sessionId ?? null, detail })}`);
  }

  // biome-ignore lint/suspicious/noExplicitAny: the stock base declares Medusa's provider input types
  async initiatePayment(input: any): Promise<any> {
    const { sessionId, input: card } = parseCardSessionInput(input?.data);
    const suffix = this.vyn.suffixes[card.brand];
    if (!suffix) refuse("Card payment is not configured for this brand");
    const idempotencyKey = input?.context?.idempotency_key;
    if (typeof idempotencyKey !== "string" || idempotencyKey !== sessionId) refuse("Card payment needs Medusa's session idempotency key");
    const stored: CardPaymentData = {
      schemaVersion: "payments-card.v1", tender: "card", brand: card.brand, service: this.vyn.serviceTag,
      cartId: card.cartId, paymentCollectionId: card.paymentCollectionId, sessionId, statementDescriptorSuffix: suffix,
    };
    const request: Data = {
      amount: getSmallestUnit(input.amount, input.currency_code),
      currency: input.currency_code,
      capture_method: "automatic",
      payment_method_types: ["card"],
      statement_descriptor_suffix: suffix,
      metadata: { service: this.vyn.serviceTag, brand: card.brand, cart_id: card.cartId, payment_collection_id: card.paymentCollectionId, session_id: sessionId },
    };
    // One call. A throw (a connection error included, whose outcome is unknown) fails initiation and Medusa removes the
    // session. An intent created anyway is unconfirmed, holds no money, and the P6 pass finds it.
    const intent = await this.client.paymentIntents.create(request, { idempotencyKey });
    const status = this.statusOf(intent);
    return { id: String(intent.id), status: status.status, data: { ...(status.data as unknown as Data), [PAYMENT_DATA_KEY]: stored } };
  }

  /** The stored card data, strictly. Data that is not exactly this deployment's card data refuses (fail closed). */
  protected stored(data: Data | undefined): CardPaymentData {
    const value = data?.[PAYMENT_DATA_KEY];
    if (!isRecord(value) || Object.keys(value).sort().join(",") !== STORED_KEYS || value.schemaVersion !== "payments-card.v1" || value.tender !== "card"
      || value.service !== this.vyn.serviceTag || typeof value.sessionId !== "string" || !SESSION_ID.test(value.sessionId)) {
      refuse("Card payment data has an unexpected shape");
    }
    return value as unknown as CardPaymentData;
  }

  /**
   * Founder decision 2026-12-07 ("Turn it off"): no Stripe Customer on the shared account. An empty answer is Medusa's "no
   * account holder was created" (payment module createAccountHolder), so no customer data leaves Medusa. None of these calls Stripe.
   */
  // biome-ignore lint/suspicious/noExplicitAny: Medusa's provider input types
  async createAccountHolder(_input: any): Promise<any> {
    return {};
  }

  // biome-ignore lint/suspicious/noExplicitAny: Medusa's provider input types
  async updateAccountHolder(_input: any): Promise<any> {
    return {};
  }

  // biome-ignore lint/suspicious/noExplicitAny: Medusa's provider input types
  async deleteAccountHolder(_input: any): Promise<any> {
    return {};
  }

  // biome-ignore lint/suspicious/noExplicitAny: Medusa's provider input types
  async listPaymentMethods(_input: any): Promise<any> {
    return [];
  }

  // biome-ignore lint/suspicious/noExplicitAny: Medusa's provider input types
  async savePaymentMethod(_input: any): Promise<any> {
    refuse("Card payment does not save payment methods");
  }

  // biome-ignore lint/suspicious/noExplicitAny: Medusa's provider input types
  async deletePaymentMethod(_input: any): Promise<any> {
    refuse("Card payment does not save payment methods");
  }

  // biome-ignore lint/suspicious/noExplicitAny: Medusa's provider input types
  async authorizePayment(input: any): Promise<any> {
    const data: Data = input?.data ?? {};
    const stored = this.stored(data);
    const id = data.id;
    if (typeof id !== "string") refuse("Card payment has no PaymentIntent");
    const intent = await this.client.paymentIntents.retrieve(id, { expand: ["payment_method"] });
    const metadata = isRecord(intent.metadata) ? intent.metadata : {};
    if (metadata.service !== this.vyn.serviceTag || metadata.session_id !== stored.sessionId || intent.amount !== data.amount || intent.currency !== data.currency) {
      this.finding("amount_mismatch", stored.sessionId, "PaymentIntent does not match the session");
      return { status: PaymentSessionStatus.ERROR, data };
    }
    const status = this.statusOf(intent);
    return { status: status.status, data: { ...(status.data as unknown as Data), [PAYMENT_DATA_KEY]: stored } };
  }

  // biome-ignore lint/suspicious/noExplicitAny: Medusa's provider input types
  async cancelPayment(input: any): Promise<any> {
    const data: Data = input?.data ?? {};
    const id = data.id;
    if (typeof id !== "string") return { data };
    const stored = this.stored(data);
    try {
      const canceled = await this.client.paymentIntents.cancel(id, undefined, { idempotencyKey: input?.context?.idempotency_key });
      return { data: { ...canceled, [PAYMENT_DATA_KEY]: stored } };
    } catch (error) {
      const raw = (error as { payment_intent?: unknown; raw?: { payment_intent?: unknown } }) ?? {};
      const intent = isRecord(raw.payment_intent) ? raw.payment_intent : isRecord(raw.raw?.payment_intent) ? raw.raw.payment_intent : undefined;
      if (intent?.status === "canceled") return { data: { ...intent, [PAYMENT_DATA_KEY]: stored } };
      if (intent?.status !== "succeeded") {
        this.finding("unknown_outcome", stored.sessionId, "cancel failed and the PaymentIntent state is unknown");
        throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, "Card cancel outcome is unknown");
      }
    }
    // A succeeded intent cannot be cancelled: refund it in full with a deterministic key (ADR-0029 P1, card compensation).
    try {
      await this.client.refunds.create({ payment_intent: id }, { idempotencyKey: `vyn:cancel:${stored.sessionId}` });
    } catch {
      this.finding("refund_refused", stored.sessionId, "compensation refund of a succeeded PaymentIntent failed");
      throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, "Card compensation refund failed");
    }
    return { data: { ...data, vyn_compensation_refunded: true, [PAYMENT_DATA_KEY]: stored } };
  }

  /**
   * Payments P6: the read calls of the reconciliation pass. Intents are searched by this deployment's service tag only (the tag
   * pattern has no quote, so it cannot break out of the search string). One call per page, page count bounded by the caller; a
   * failed call answers `{ ok: false }` and the pass reports itself partial. Nothing here writes to Stripe.
   */
  reconcilePort(): StripeReconcilePort {
    const tag = this.vyn.serviceTag;
    // The tag goes inside a quoted Stripe search string: refuse anything but the configured pattern's characters (no quote).
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(tag)) throw new Error("vynvori-stripe: service tag unusable in a search");
    const client = this.client;
    const unix = (at: Date) => Math.floor(at.getTime() / 1000);
    return {
      listServiceIntents: async (since, maxPages): Promise<Fetched<{ intents: CardIntentView[]; complete: boolean }>> => {
        const intents: CardIntentView[] = [];
        let page: string | undefined;
        try {
          for (let count = 0; count < maxPages; count++) {
            const result = await client.paymentIntents.search({
              query: `metadata['service']:'${tag}' AND created>=${unix(since)}`, limit: PAGE_LIMIT, expand: ["data.latest_charge"], ...(page ? { page } : {}),
            });
            for (const raw of result.data) {
              const view = intentView(raw);
              if (!view) return { ok: false };
              if (view.service === tag) intents.push(view);
            }
            if (!result.has_more || !result.next_page) return { ok: true, value: { intents, complete: true } };
            page = result.next_page;
          }
        } catch { return { ok: false }; }
        return { ok: true, value: { intents, complete: false } };
      },
      retrieveIntent: async (id): Promise<Fetched<CardIntentView | null>> => {
        if (!INTENT_ID.test(id)) return { ok: true, value: null };
        try {
          const view = intentView(await client.paymentIntents.retrieve(id, { expand: ["latest_charge"] }));
          return view ? { ok: true, value: view } : { ok: false };
        } catch (error) {
          return (error as { statusCode?: unknown })?.statusCode === 404 ? { ok: true, value: null } : { ok: false };
        }
      },
      listDisputes: async (since, maxPages): Promise<Fetched<{ disputes: CardDisputeView[]; complete: boolean }>> => {
        const disputes: CardDisputeView[] = [];
        let after: string | undefined;
        try {
          for (let count = 0; count < maxPages; count++) {
            const result = await client.disputes.list({ created: { gte: unix(since) }, limit: PAGE_LIMIT, ...(after ? { starting_after: after } : {}) });
            for (const raw of result.data) {
              if (typeof raw.id !== "string" || typeof raw.status !== "string") return { ok: false };
              if (typeof raw.payment_intent === "string") disputes.push({ paymentIntentId: raw.payment_intent, status: raw.status });
            }
            const last = result.data.at(-1);
            if (!result.has_more || !last) return { ok: true, value: { disputes, complete: true } };
            after = String(last.id);
          }
        } catch { return { ok: false }; }
        return { ok: true, value: { disputes, complete: false } };
      },
    };
  }

  // biome-ignore lint/suspicious/noExplicitAny: Medusa's provider input types
  async getWebhookActionAndData(payload: any): Promise<any> {
    // Signature first: constructWebhookEvent throws on a forged or unsigned body.
    const event = this.constructWebhookEvent(payload) as unknown as { data?: { object?: { metadata?: unknown } } };
    const metadata = event.data?.object?.metadata;
    if (!isRecord(metadata) || metadata.service !== this.vyn.serviceTag) return { action: PaymentActions.NOT_SUPPORTED };
    return super.getWebhookActionAndData(payload);
  }
}

export default VynvoriStripeProviderService;
