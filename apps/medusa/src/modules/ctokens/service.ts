/**
 * Payments P4 (ADR-0029 D3, D4, D6, D9): the `ctokens` payment provider over relics' merchant API (P3 client).
 *
 * - initiatePayment makes NO money call. The request `data` may hold exactly Medusa's `session_id` and the server-built
 *   `vynvori` input (`payments-ctokens-input.v1`: brand, issuer, subject, spentTodayCtokens) from the payment-session
 *   route; anything else refuses (P1 facts 3 and 8). It refuses a non-USD session, a non-Portal issuer, a subject that is
 *   not 24 hex, an amount that is not whole cents, the per-order cap and the daily cap, and a ctokens rate other than
 *   100 per USD. It stores the contract's CtokensPaymentDataV1 under data.vynvori with the rate snapshot.
 * - authorizePayment re-reads the rate (must equal the snapshot), authorizes with `vyn:<session_id>:<amount_ctokens>`,
 *   proceeds only on an `active` hold whose amount and account match, captures with `vyn:settle:<session_id>`, and
 *   returns `captured`. Insufficient funds or any refused capture reverses the hold and returns `error`. An unknown outcome
 *   returns `pending` with no second call and raises a finding; the reconciler (P6) resolves it. A replayed hold in any
 *   state but `active` (captured, released, refunded...) is never captured again: it refuses and raises a finding.
 * - cancelPayment (Medusa's compensation) refunds what was captured with `vyn:cancel:<session_id>`, or reverses an
 *   uncaptured hold; a failure raises a finding and throws (P1 fact 10: Medusa keeps no trace otherwise).
 * - refundPayment refunds whole ctokens with `vyn:refund:<Medusa idempotency key>`; relics refusing (paid out, or any
 *   other reason) or an unknown outcome raises a finding and throws, with no retry. A repeat by Medusa with the same key resumes safely.
 * - No webhooks: relics emits no events.
 * Nothing here logs the client secret, a balance or a request body. Findings carry a code and Medusa ids only.
 */
import { inspect } from "node:util";
import { AbstractPaymentProvider, BigNumber, MedusaError, PaymentActions, PaymentSessionStatus } from "@medusajs/framework/utils";
import { PAYMENT_BRAND_IDS, type PaymentBrandId } from "../../payments/config";
import { RelicsClient, relicsAuthorizationId, type RelicsClientConfig, type RelicsTransport } from "./relics-client";
import type { RelicsClientError } from "./relics-errors";

export const CTOKENS_IDENTIFIER = "ctokens";
export const PAYMENT_DATA_KEY = "vynvori";
/**
 * The request key of the server-built session input. It is NOT the stored key: Medusa 2.23.1 deep-merges the request data
 * with the provider's answer (P1 fact pay.session_data_deep_merge), so input under `vynvori` would leave its keys inside the
 * stored payment data and break its strict parse at authorize (P5a harness fact). Under its own key it stays beside it.
 */
export const PAYMENT_INPUT_KEY = "vynvori_input";
/** relics' current fixed rate: 100 ctokens per USD (D6). Any other rate closes the tender. */
export const CTOKENS_PER_USD = 100;

export type CtokensProviderOptions = Readonly<{
  relics: RelicsClientConfig;
  maxPerOrder: number;
  maxPerCustomerPerDay: number;
  /** The TCM Portal issuer (ADR-0012). Only its subjects are ctokens accounts (D9). */
  portalIssuer: string;
}>;

export type CtokensSessionInput = Readonly<{
  schemaVersion: "payments-ctokens-input.v1"; brand: PaymentBrandId; issuer: string; subject: string;
  /** Captured ctokens for this customer in the current UTC day, computed by the server route from Medusa's payments. */
  spentTodayCtokens: number;
}>;

/** Stored under data.vynvori: the contract's CtokensPaymentDataV1 (pinned by a test). */
export type CtokensPaymentData = {
  schemaVersion: "payments-ctokens.v1"; tender: "ctokens"; brand: PaymentBrandId; sessionId: string; accountId: string; amountCtokens: number;
  rate: { relicsPerUnit: number; unitCurrency: string }; merchantReference: string;
  authorizationId?: string; settlementReference?: string; capturedCtokens?: number; refundedCtokens?: number;
};

/** Finding codes this provider raises; a subset of contracts PAYMENT_FINDING_CODES (pinned by a test). */
export const CTOKENS_FINDING_CODES = ["relics_replay_mismatch", "unknown_outcome", "orphan_hold_reversal_failed", "refund_refused", "refund_after_payout", "amount_mismatch"] as const;
export type CtokensFindingCode = (typeof CTOKENS_FINDING_CODES)[number];

const SESSION_ID = /^payses_[A-Za-z0-9]{1,64}$/;
const SUBJECT = /^[a-f0-9]{24}$/;
const INPUT_KEYS = "brand,issuer,schemaVersion,spentTodayCtokens,subject";
const STORED_REQUIRED = ["accountId", "amountCtokens", "brand", "merchantReference", "rate", "schemaVersion", "sessionId", "tender"];
const STORED_OPTIONAL = ["authorizationId", "capturedCtokens", "refundedCtokens", "settlementReference"];

type Data = Record<string, unknown>;
type Logger = { error(message: string): void };

const isRecord = (value: unknown): value is Data => typeof value === "object" && value !== null && !Array.isArray(value);
function refuse(message: string): never {
  throw new MedusaError(MedusaError.Types.NOT_ALLOWED, message);
}

/** A Medusa amount (major-unit decimal, number or BigNumber) as whole US cents = ctokens; undefined when not whole cents. */
export function toCtokens(amount: unknown): number | undefined {
  let value: number;
  try { value = new BigNumber(amount as never).numeric; } catch { return undefined; }
  if (!Number.isFinite(value) || value <= 0) return undefined;
  const cents = Math.round(value * CTOKENS_PER_USD);
  if (Math.abs(value * CTOKENS_PER_USD - cents) > 1e-6 || !Number.isSafeInteger(cents)) return undefined;
  return cents;
}

export function parseCtokensSessionInput(data: unknown): { sessionId: string; input: CtokensSessionInput } {
  if (!isRecord(data)) refuse("ctokens payment needs the server-built session input");
  if (Object.keys(data).some(key => key !== "session_id" && key !== PAYMENT_INPUT_KEY)) refuse("ctokens payment refuses request data it did not build");
  const sessionId = data.session_id;
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) refuse("ctokens payment needs a payment session id");
  const input = data[PAYMENT_INPUT_KEY];
  if (!isRecord(input) || Object.keys(input).sort().join(",") !== INPUT_KEYS || input.schemaVersion !== "payments-ctokens-input.v1") refuse("ctokens payment input has an unexpected shape");
  if (typeof input.brand !== "string" || !(PAYMENT_BRAND_IDS as readonly string[]).includes(input.brand)) refuse("ctokens payment refuses an unknown brand");
  if (typeof input.issuer !== "string" || typeof input.subject !== "string") refuse("ctokens payment input has an unexpected shape");
  if (typeof input.spentTodayCtokens !== "number" || !Number.isSafeInteger(input.spentTodayCtokens) || input.spentTodayCtokens < 0) refuse("ctokens payment input has an unexpected shape");
  return { sessionId, input: input as unknown as CtokensSessionInput };
}

const findingCodeFor = (error: RelicsClientError): CtokensFindingCode =>
  error.reason === "paid_out" ? "refund_after_payout" : error.kind === "unknown_outcome" ? "unknown_outcome" : "refund_refused";

class CtokensProviderService extends AbstractPaymentProvider<CtokensProviderOptions> {
  static identifier = CTOKENS_IDENTIFIER;
  readonly #options: CtokensProviderOptions;
  readonly #client: RelicsClient;
  readonly #logger: Logger | undefined;

  static validateOptions(input: object) {
    const options = input as Data;
    if (!isRecord(options.relics) || typeof options.portalIssuer !== "string" || options.portalIssuer === "") throw new Error("ctokens: options relics and portalIssuer are required");
    for (const key of ["maxPerOrder", "maxPerCustomerPerDay"]) {
      if (typeof options[key] !== "number" || !Number.isSafeInteger(options[key]) || (options[key] as number) <= 0) throw new Error(`ctokens: option ${key} is required`);
    }
    if ((options.maxPerOrder as number) > (options.maxPerCustomerPerDay as number)) throw new Error("ctokens: maxPerOrder exceeds maxPerCustomerPerDay");
  }

  constructor(cradle: Record<string, unknown>, options: CtokensProviderOptions, transport?: RelicsTransport) {
    super(cradle, options);
    this.#options = Object.freeze({ ...options, relics: Object.freeze({ ...options.relics }) });
    this.#client = new RelicsClient(options.relics, transport);
    let logger: Logger | undefined;
    try { logger = cradle?.logger as Logger | undefined; } catch { logger = undefined; }
    this.#logger = logger;
    // The base class keeps the options (with the client secret) as `config`: hide it from JSON and inspection.
    for (const field of ["config", "container"]) {
      if (Object.prototype.hasOwnProperty.call(this, field)) Object.defineProperty(this, field, { enumerable: false });
    }
  }

  toJSON() {
    return { provider: CTOKENS_IDENTIFIER };
  }

  [inspect.custom]() {
    return `CtokensProvider(${CTOKENS_IDENTIFIER})`;
  }

  #finding(code: CtokensFindingCode, sessionId: string | undefined, detail: string, error?: RelicsClientError) {
    const relics = error ? { operation: error.operation, kind: error.kind, reason: error.reason } : undefined;
    this.#logger?.error(`PAYMENT_FINDING ${JSON.stringify({ tender: "ctokens", code, sessionId: sessionId ?? null, detail, relics })}`);
  }

  #stored(data: Data | undefined): CtokensPaymentData {
    const value = data?.[PAYMENT_DATA_KEY];
    if (!isRecord(value)) refuse("ctokens payment data is missing");
    const keys = Object.keys(value);
    if (!STORED_REQUIRED.every(key => keys.includes(key)) || keys.some(key => !STORED_REQUIRED.includes(key) && !STORED_OPTIONAL.includes(key))
      || value.schemaVersion !== "payments-ctokens.v1" || value.tender !== "ctokens" || typeof value.sessionId !== "string" || !SESSION_ID.test(value.sessionId)
      || typeof value.accountId !== "string" || !SUBJECT.test(value.accountId) || typeof value.amountCtokens !== "number" || !Number.isSafeInteger(value.amountCtokens)
      || value.merchantReference !== `vyn:${value.sessionId}:${value.amountCtokens}` || !isRecord(value.rate)) {
      refuse("ctokens payment data has an unexpected shape");
    }
    return value as unknown as CtokensPaymentData;
  }

  #rateOk(rate: { relicsPerUnit: number; unitCurrency: string }) {
    return rate.relicsPerUnit === CTOKENS_PER_USD && rate.unitCurrency === "USD";
  }

  // biome-ignore lint/suspicious/noExplicitAny: Medusa's provider input types
  async initiatePayment(input: any): Promise<any> {
    const { sessionId, input: request } = parseCtokensSessionInput(input?.data);
    if (input?.context?.idempotency_key !== sessionId) refuse("ctokens payment needs Medusa's session idempotency key");
    if (String(input?.currency_code ?? "").toLowerCase() !== "usd") refuse("ctokens pays USD sessions only");
    if (request.issuer !== this.#options.portalIssuer || !SUBJECT.test(request.subject)) refuse("ctokens needs a verified Portal account");
    const amountCtokens = toCtokens(input?.amount);
    if (amountCtokens === undefined) refuse("ctokens needs a whole number of cents");
    if (amountCtokens > this.#options.maxPerOrder) refuse("ctokens per-order cap exceeded");
    if (request.spentTodayCtokens + amountCtokens > this.#options.maxPerCustomerPerDay) refuse("ctokens daily cap exceeded");
    const rate = await this.#client.readCtokensRate();
    if (!rate.ok) refuse("ctokens rate is unavailable");
    if (!this.#rateOk(rate.value)) refuse("ctokens rate is not 100 per USD");
    const stored: CtokensPaymentData = {
      schemaVersion: "payments-ctokens.v1", tender: "ctokens", brand: request.brand, sessionId, accountId: request.subject, amountCtokens,
      rate: { relicsPerUnit: rate.value.relicsPerUnit, unitCurrency: rate.value.unitCurrency }, merchantReference: `vyn:${sessionId}:${amountCtokens}`,
    };
    return { id: sessionId, status: PaymentSessionStatus.PENDING, data: { [PAYMENT_DATA_KEY]: stored } };
  }

  // biome-ignore lint/suspicious/noExplicitAny: Medusa's provider input types
  async authorizePayment(input: any): Promise<any> {
    const data: Data = input?.data ?? {};
    const stored = this.#stored(data);
    const done = (status: string, extra: Partial<CtokensPaymentData> = {}) => ({ status, data: { [PAYMENT_DATA_KEY]: { ...stored, ...extra } } });
    if (stored.capturedCtokens !== undefined) return done(PaymentSessionStatus.CAPTURED);
    const rate = await this.#client.readCtokensRate();
    if (!rate.ok || rate.value.relicsPerUnit !== stored.rate.relicsPerUnit || rate.value.unitCurrency !== stored.rate.unitCurrency || !this.#rateOk(rate.value)) {
      return done(PaymentSessionStatus.ERROR);
    }
    const held = await this.#client.authorize({ accountId: stored.accountId, amount: stored.amountCtokens, merchantReference: stored.merchantReference });
    if (!held.ok) {
      if (held.error.kind === "unknown_outcome") {
        this.#finding("unknown_outcome", stored.sessionId, "authorize outcome unknown", held.error);
        // The id relics derives from client id and merchant reference marks the session as having reached relics, so the
        // P6 pass replays it (Medusa stores the session data of a pending authorize).
        return done(PaymentSessionStatus.PENDING, { authorizationId: relicsAuthorizationId(this.#options.relics.clientId ?? "", stored.merchantReference) });
      }
      return done(PaymentSessionStatus.ERROR);
    }
    const { authorization, matchesRequest } = held.value;
    if (!matchesRequest.amount || !matchesRequest.accountId) {
      this.#finding("relics_replay_mismatch", stored.sessionId, "replayed hold has another amount or account");
      return done(PaymentSessionStatus.ERROR);
    }
    if (authorization.status !== "active") {
      // A replay of a hold that is already captured, released, refunded or expired is never captured again.
      this.#finding("relics_replay_mismatch", stored.sessionId, `replayed hold is ${authorization.status}`);
      return done(PaymentSessionStatus.ERROR, { authorizationId: authorization.authorizationId });
    }
    const settlementReference = `vyn:settle:${stored.sessionId}`;
    const captured = await this.#client.capture(authorization.authorizationId, { settlementReference });
    if (captured.ok) {
      if (captured.value.amountCaptured !== stored.amountCtokens) {
        this.#finding("amount_mismatch", stored.sessionId, "captured amount differs from the session");
        return done(PaymentSessionStatus.ERROR, { authorizationId: authorization.authorizationId, settlementReference });
      }
      return done(PaymentSessionStatus.CAPTURED, { authorizationId: authorization.authorizationId, settlementReference, capturedCtokens: captured.value.amountCaptured });
    }
    if (captured.error.kind === "unknown_outcome") {
      this.#finding("unknown_outcome", stored.sessionId, "capture outcome unknown", captured.error);
      return done(PaymentSessionStatus.PENDING, { authorizationId: authorization.authorizationId, settlementReference });
    }
    // Refused (insufficient funds included): release the hold so nothing stays reserved.
    const released = await this.#client.reverse(authorization.authorizationId, { reversalReference: `vyn:reverse:${stored.sessionId}` });
    if (!released.ok) this.#finding("orphan_hold_reversal_failed", stored.sessionId, "hold could not be released after a refused capture", released.error);
    return done(PaymentSessionStatus.ERROR, { authorizationId: authorization.authorizationId });
  }

  // biome-ignore lint/suspicious/noExplicitAny: Medusa's provider input types
  async cancelPayment(input: any): Promise<any> {
    const data: Data = input?.data ?? {};
    if (!isRecord(data[PAYMENT_DATA_KEY])) return { data };
    const stored = this.#stored(data);
    if (!stored.authorizationId) return { data };
    if (stored.capturedCtokens !== undefined) {
      const amount = stored.capturedCtokens - (stored.refundedCtokens ?? 0);
      if (amount <= 0) return { data };
      const refunded = await this.#client.refund(stored.authorizationId, { refundReference: `vyn:cancel:${stored.sessionId}`, amount });
      if (!refunded.ok) {
        this.#finding(findingCodeFor(refunded.error), stored.sessionId, "compensation refund failed", refunded.error);
        throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, "ctokens compensation refund failed");
      }
      return { data: { [PAYMENT_DATA_KEY]: { ...stored, refundedCtokens: refunded.value.totalRefunded } } };
    }
    const released = await this.#client.reverse(stored.authorizationId, { reversalReference: `vyn:reverse:${stored.sessionId}` });
    if (!released.ok) {
      this.#finding("orphan_hold_reversal_failed", stored.sessionId, "hold could not be released on cancel", released.error);
      throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, "ctokens hold release failed");
    }
    return { data };
  }

  // biome-ignore lint/suspicious/noExplicitAny: Medusa's provider input types
  async refundPayment(input: any): Promise<any> {
    const data: Data = input?.data ?? {};
    const stored = this.#stored(data);
    const key = input?.context?.idempotency_key;
    if (typeof key !== "string" || key.length === 0) refuse("ctokens refunds need Medusa's idempotency key");
    if (!stored.authorizationId || stored.capturedCtokens === undefined) refuse("ctokens refund of a payment that was not captured");
    const amount = toCtokens(input?.amount);
    if (amount === undefined) refuse("ctokens refunds a whole number of cents");
    const refunded = await this.#client.refund(stored.authorizationId, { refundReference: `vyn:refund:${key}`, amount });
    if (!refunded.ok) {
      this.#finding(findingCodeFor(refunded.error), stored.sessionId, "refund failed; not retried", refunded.error);
      throw new MedusaError(MedusaError.Types.NOT_ALLOWED, "ctokens refund failed");
    }
    return { data: { [PAYMENT_DATA_KEY]: { ...stored, refundedCtokens: refunded.value.totalRefunded } } };
  }

  // biome-ignore lint/suspicious/noExplicitAny: Medusa's provider input types
  async capturePayment(input: any): Promise<any> {
    // Captured inside authorize (P1 fact 1); Medusa never calls this for ctokens.
    const stored = this.#stored(input?.data);
    if (stored.capturedCtokens === undefined) refuse("ctokens captures only inside authorize");
    return { data: input.data };
  }

  // biome-ignore lint/suspicious/noExplicitAny: Medusa's provider input types
  async getPaymentStatus(input: any): Promise<any> {
    const stored = this.#stored(input?.data);
    return { status: stored.capturedCtokens !== undefined ? PaymentSessionStatus.CAPTURED : PaymentSessionStatus.PENDING, data: input.data };
  }

  // biome-ignore lint/suspicious/noExplicitAny: Medusa's provider input types
  async retrievePayment(input: any): Promise<any> {
    return { data: input?.data ?? {} };
  }

  // biome-ignore lint/suspicious/noExplicitAny: Medusa's provider input types
  async updatePayment(input: any): Promise<any> {
    // The session is bound to its amount (it is in the merchant reference); a new amount needs a new session.
    const stored = this.#stored(input?.data);
    if (toCtokens(input?.amount) !== stored.amountCtokens) refuse("ctokens session amount cannot change");
    return { data: { [PAYMENT_DATA_KEY]: stored } };
  }

  // biome-ignore lint/suspicious/noExplicitAny: Medusa's provider input types
  async deletePayment(input: any): Promise<any> {
    const data: Data = input?.data ?? {};
    if (!isRecord(data[PAYMENT_DATA_KEY])) return { data };
    const stored = this.#stored(data);
    if (stored.authorizationId && stored.capturedCtokens === undefined) {
      const released = await this.#client.reverse(stored.authorizationId, { reversalReference: `vyn:reverse:${stored.sessionId}` });
      if (!released.ok) this.#finding("orphan_hold_reversal_failed", stored.sessionId, "hold could not be released on delete", released.error);
    }
    return { data };
  }

  // biome-ignore lint/suspicious/noExplicitAny: Medusa's provider input types
  async getWebhookActionAndData(_payload: any): Promise<any> {
    return { action: PaymentActions.NOT_SUPPORTED };
  }
}

export default CtokensProviderService;
