// ADR-0029 P3: the relics merchant client used by the ctokens payment provider (P4).
//
// Rules (Payments-Plan P3):
// - One HTTP call per invocation, with the configured timeout. There is no retry anywhere.
//   A timeout, 5xx, redirect, network failure or unrecognised answer is an unknown outcome;
//   only the reconciler (ADR-0029 D10) resolves it.
// - Every answer is parsed strictly (relics-schemas.ts). Unknown shapes are unknown outcomes.
// - Unset configuration closes the client: no call is made.
// - The client secret goes in the JSON body of the payment-authorization calls, as relics
//   requires. The balance read is the one relics route that takes client credentials as an
//   HTTP Basic header (no body on GET); the secret never goes in a URL, a log or an error.
// - The client only ever uses the routes listed in RELICS_CLIENT_ROUTES. It has no credit,
//   transfer, admin or checkout call, and it never uses the relics admin key.
import { Buffer } from "node:buffer";
import type { z } from "@medusajs/framework/zod";
import { classifyRelicsFailure, RelicsClientError, type RelicsOperation, type RelicsResult } from "./relics-errors";
import {
  AuthorizationSchema,
  BalanceSchema,
  CaptureSchema,
  CurrencyEntrySchema,
  CurrencyListSchema,
  ErrorEnvelopeSchema,
  RefundSchema,
  RELICS_CURRENCY_KEY,
  type RelicsAuthorization,
  type RelicsCapture,
  type RelicsRefund,
  type RelicsReversal,
  ReversalSchema,
  successEnvelope,
} from "./relics-schemas";

/** Every route this client can reach. A static test pins this list. */
export const RELICS_CLIENT_ROUTES = {
  currencies: { method: "GET", path: "/api/relics/currencies" },
  balance: { method: "GET", path: "/api/discord/external-currency/balance" },
  authorize: { method: "POST", path: "/api/relics/payment-authorizations" },
  capture: { method: "POST", path: "/api/relics/payment-authorizations/{authorizationId}/capture" },
  reversal: { method: "POST", path: "/api/relics/payment-authorizations/{authorizationId}/reversal" },
  refund: { method: "POST", path: "/api/relics/payment-authorizations/{authorizationId}/refund" },
} as const satisfies Record<RelicsOperation, { method: "GET" | "POST"; path: string }>;

/**
 * Relics request timeout: 1 to 60 seconds, 15 seconds when unset (founder decision 2026-12-05, ADR-0029 P1). Values
 * outside the range are invalid, never clamped.
 */
export const RELICS_TIMEOUT_MIN_MS = 1_000;
export const RELICS_TIMEOUT_MAX_MS = 60_000;
export const RELICS_TIMEOUT_DEFAULT_MS = 15_000;

/** Per-deployment configuration. An unset URL, client id or secret means the client is closed; an unset timeout is 15 s. */
export type RelicsClientConfig = {
  baseUrl?: string;
  clientId?: string;
  clientSecret?: string;
  timeoutMs?: number;
};

export type RelicsTransport = (input: string, init: RequestInit) => Promise<Response>;

/** A Portal user `_id`: the verified TCM subject (ADR-0029 D9). */
const ACCOUNT_ID = /^[a-f0-9]{24}$/;
/** Printable ASCII, no spaces, 1 to 200 characters (relics' operation-id bound is 200). */
const REFERENCE = /^[\x21-\x7e]{1,200}$/;
const AUTHORIZATION_ID = /^pay_auth_[A-Za-z0-9_-]{1,600}$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MAX_NOTE = 500;

export type RelicsRate = { relicsPerUnit: number; unitCurrency: string };
export type RelicsBalance = { accountId: string; balance: number };
export type RelicsAuthorizeInput = {
  accountId: string;
  amount: number;
  merchantReference: string;
  orderId?: string;
  statementDescriptor?: string;
  notes?: string;
};
export type RelicsAuthorizeResult = {
  authorization: RelicsAuthorization;
  /**
   * Relics replays an existing hold by reference without comparing amount or account
   * (ADR-0029 facts, TP-3). The provider must refuse when either is false.
   */
  matchesRequest: { amount: boolean; accountId: boolean };
};

type ParsedConfig = { baseUrl: string; clientId: string; clientSecret: string; timeoutMs: number };

function parseConfig(config: RelicsClientConfig): { ok: true; value: ParsedConfig } | { ok: false; reason: "config_missing" | "config_invalid" } {
  const { baseUrl, clientId, clientSecret } = config;
  const timeoutMs = config.timeoutMs ?? RELICS_TIMEOUT_DEFAULT_MS;
  if (baseUrl === undefined || baseUrl === "" || clientId === undefined || clientId === "" || clientSecret === undefined || clientSecret === "") {
    return { ok: false, reason: "config_missing" };
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < RELICS_TIMEOUT_MIN_MS || timeoutMs > RELICS_TIMEOUT_MAX_MS) return { ok: false, reason: "config_invalid" };
  if (!REFERENCE.test(clientId) || /[\x00-\x1f\x7f]/.test(clientSecret)) return { ok: false, reason: "config_invalid" };
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return { ok: false, reason: "config_invalid" };
  }
  const secureScheme = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
  if (!secureScheme || url.username || url.password || url.search || url.hash) return { ok: false, reason: "config_invalid" };
  const base = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  return { ok: true, value: { baseUrl: base, clientId, clientSecret, timeoutMs } };
}

/** relics derives the authorization id from the client id and the merchant reference. */
export function relicsAuthorizationId(clientId: string, merchantReference: string): string {
  return `pay_auth_${Buffer.from(`${clientId}:${merchantReference}`).toString("base64url")}`;
}

function isText(value: string | undefined, max: number): boolean {
  return value === undefined || (value.length <= max && !/[\x00-\x1f\x7f]/.test(value));
}

export class RelicsClient {
  readonly #config: ParsedConfig | undefined;
  readonly #closedReason: "config_missing" | "config_invalid" | undefined;
  readonly #transport: RelicsTransport;

  constructor(config: RelicsClientConfig, transport: RelicsTransport = (input, init) => globalThis.fetch(input, init)) {
    const parsed = parseConfig(config);
    this.#config = parsed.ok ? parsed.value : undefined;
    this.#closedReason = parsed.ok ? undefined : parsed.reason;
    this.#transport = transport;
  }

  /** True when configuration is complete and valid. Says nothing about relics itself. */
  get isOpen(): boolean {
    return this.#config !== undefined;
  }

  /** Reads the ctokens rate (relics per unit of the payout currency). Public route; no credentials sent. */
  async readCtokensRate(): Promise<RelicsResult<RelicsRate>> {
    const result = await this.#call("currencies", RELICS_CLIENT_ROUTES.currencies.path, { method: "GET" }, CurrencyListSchema);
    if (!result.ok) return result;
    const entries = result.value.data.currencies.filter(
      (entry) => typeof entry === "object" && entry !== null && (entry as { key?: unknown }).key === RELICS_CURRENCY_KEY,
    );
    if (entries.length === 0) return this.#refused("currencies", "currency_not_found");
    if (entries.length > 1) return this.#unknown("currencies", "malformed_response");
    const entry = CurrencyEntrySchema.safeParse(entries[0]);
    if (!entry.success) return this.#unknown("currencies", "malformed_response");
    if (!entry.data.enabled) return this.#refused("currencies", "currency_not_found");
    return { ok: true, value: { relicsPerUnit: entry.data.settlement.payoutRatioRelics, unitCurrency: entry.data.settlement.payoutCurrency } };
  }

  /**
   * Reads an account's stored ctokens balance with client credentials. Relics returns the stored
   * balance, not net of active holds, so this is a display value and never an authorization.
   */
  async readCtokensBalance(accountId: string): Promise<RelicsResult<RelicsBalance>> {
    if (!ACCOUNT_ID.test(accountId)) return this.#invalid("balance");
    const config = this.#config;
    if (!config) return this.#closed("balance");
    const query = new URLSearchParams({ userId: accountId, relicType: RELICS_CURRENCY_KEY });
    const authorization = `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64")}`;
    const result = await this.#call("balance", `${RELICS_CLIENT_ROUTES.balance.path}?${query}`, { method: "GET", headers: { authorization } }, BalanceSchema);
    if (!result.ok) return result;
    const { data } = result.value;
    if (data.userId !== accountId || data.relicType !== RELICS_CURRENCY_KEY || data.currencyKey !== RELICS_CURRENCY_KEY || data.balance !== result.value.balance) {
      return this.#unknown("balance", "response_mismatch");
    }
    return { ok: true, value: { accountId, balance: data.balance } };
  }

  /** Places a hold. `merchantReference` is relics' idempotency key for this client. */
  async authorize(input: RelicsAuthorizeInput): Promise<RelicsResult<RelicsAuthorizeResult>> {
    if (
      !ACCOUNT_ID.test(input.accountId) ||
      !Number.isSafeInteger(input.amount) ||
      input.amount <= 0 ||
      !REFERENCE.test(input.merchantReference) ||
      (input.orderId !== undefined && !REFERENCE.test(input.orderId)) ||
      !isText(input.statementDescriptor, MAX_NOTE) ||
      !isText(input.notes, MAX_NOTE)
    ) {
      return this.#invalid("authorize");
    }
    const config = this.#config;
    if (!config) return this.#closed("authorize");
    const body: Record<string, unknown> = {
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      accountId: input.accountId,
      amount: input.amount,
      relicType: RELICS_CURRENCY_KEY,
      merchantReference: input.merchantReference,
    };
    if (input.orderId !== undefined) body.orderId = input.orderId;
    if (input.statementDescriptor !== undefined) body.statementDescriptor = input.statementDescriptor;
    if (input.notes !== undefined) body.notes = input.notes;
    const result = await this.#post("authorize", RELICS_CLIENT_ROUTES.authorize.path, body, successEnvelope(AuthorizationSchema));
    if (!result.ok) return result;
    const authorization = result.value.data;
    if (
      authorization.authorizationId !== relicsAuthorizationId(config.clientId, input.merchantReference) ||
      authorization.clientId !== config.clientId ||
      authorization.merchantReference !== input.merchantReference ||
      authorization.relicType !== RELICS_CURRENCY_KEY
    ) {
      return this.#unknown("authorize", "response_mismatch");
    }
    return {
      ok: true,
      value: { authorization, matchesRequest: { amount: authorization.amount === input.amount, accountId: authorization.accountId === input.accountId } },
    };
  }

  /** Settles a hold to the merchant treasury. Idempotent per (authorization, settlementReference). */
  async capture(authorizationId: string, input: { settlementReference: string; notes?: string }): Promise<RelicsResult<RelicsCapture>> {
    if (!AUTHORIZATION_ID.test(authorizationId) || !REFERENCE.test(input.settlementReference) || !isText(input.notes, MAX_NOTE)) return this.#invalid("capture");
    const config = this.#config;
    if (!config) return this.#closed("capture");
    const body: Record<string, unknown> = { clientId: config.clientId, clientSecret: config.clientSecret, settlementReference: input.settlementReference };
    if (input.notes !== undefined) body.notes = input.notes;
    const result = await this.#post("capture", this.#authorizationPath("capture", authorizationId), body, successEnvelope(CaptureSchema));
    if (!result.ok) return result;
    const capture = result.value.data;
    if (
      capture.authorizationId !== authorizationId ||
      capture.clientId !== config.clientId ||
      capture.status !== "confirmed" ||
      capture.relicType !== RELICS_CURRENCY_KEY ||
      capture.settlementReference !== input.settlementReference ||
      capture.amountCaptured !== capture.amount
    ) {
      return this.#unknown("capture", "response_mismatch");
    }
    return { ok: true, value: capture };
  }

  /** Releases an uncaptured hold. Relics refuses once the hold is captured. */
  async reverse(authorizationId: string, input: { reversalReference: string; notes?: string }): Promise<RelicsResult<RelicsReversal>> {
    if (!AUTHORIZATION_ID.test(authorizationId) || !REFERENCE.test(input.reversalReference) || !isText(input.notes, MAX_NOTE)) return this.#invalid("reversal");
    const config = this.#config;
    if (!config) return this.#closed("reversal");
    const body: Record<string, unknown> = { clientId: config.clientId, clientSecret: config.clientSecret, reversalReference: input.reversalReference };
    if (input.notes !== undefined) body.notes = input.notes;
    const result = await this.#post("reversal", this.#authorizationPath("reversal", authorizationId), body, successEnvelope(ReversalSchema));
    if (!result.ok) return result;
    const reversal = result.value.data;
    if (reversal.authorizationId !== authorizationId || reversal.clientId !== config.clientId || reversal.status !== "released" || reversal.relicType !== RELICS_CURRENCY_KEY) {
      return this.#unknown("reversal", "response_mismatch");
    }
    return { ok: true, value: reversal };
  }

  /** Refunds part or all of a captured authorization. Idempotent per refundReference. */
  async refund(authorizationId: string, input: { refundReference: string; amount: number }): Promise<RelicsResult<RelicsRefund>> {
    if (!AUTHORIZATION_ID.test(authorizationId) || !REFERENCE.test(input.refundReference) || !Number.isSafeInteger(input.amount) || input.amount <= 0) {
      return this.#invalid("refund");
    }
    const config = this.#config;
    if (!config) return this.#closed("refund");
    const body = { clientId: config.clientId, clientSecret: config.clientSecret, refundReference: input.refundReference, amount: input.amount };
    const result = await this.#post("refund", this.#authorizationPath("refund", authorizationId), body, successEnvelope(RefundSchema));
    if (!result.ok) return result;
    const refund = result.value.data;
    if (
      refund.authorizationId !== authorizationId ||
      refund.clientId !== config.clientId ||
      refund.relicType !== RELICS_CURRENCY_KEY ||
      refund.refundReference !== input.refundReference ||
      refund.amountRefunded !== input.amount ||
      refund.totalRefunded < refund.amountRefunded
    ) {
      return this.#unknown("refund", "response_mismatch");
    }
    return { ok: true, value: refund };
  }

  #authorizationPath(operation: "capture" | "reversal" | "refund", authorizationId: string): string {
    return RELICS_CLIENT_ROUTES[operation].path.replace("{authorizationId}", encodeURIComponent(authorizationId));
  }

  #post<T extends z.ZodTypeAny>(operation: RelicsOperation, path: string, body: Record<string, unknown>, schema: T) {
    return this.#call(operation, path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, schema);
  }

  /** The single network call site. One request, no retry, bounded by the configured timeout. */
  async #call<T extends z.ZodTypeAny>(operation: RelicsOperation, path: string, init: RequestInit, schema: T): Promise<RelicsResult<z.infer<T>>> {
    const config = this.#config;
    if (!config) return this.#closed(operation);
    let status: number;
    let text: string;
    try {
      const response = await this.#transport(`${config.baseUrl}${path}`, {
        ...init,
        headers: { accept: "application/json", ...(init.headers as Record<string, string> | undefined) },
        redirect: "manual",
        signal: AbortSignal.timeout(config.timeoutMs),
      });
      status = response.status;
      text = await response.text();
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      return this.#unknown(operation, timedOut ? "timeout" : "network");
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    if (status >= 200 && status < 300) {
      const parsed = schema.safeParse(json);
      return parsed.success ? { ok: true, value: parsed.data } : this.#unknown(operation, "malformed_response");
    }
    const envelope = ErrorEnvelopeSchema.safeParse(json);
    return { ok: false, error: classifyRelicsFailure(operation, status, envelope.success ? envelope.data.error : undefined) };
  }

  #closed(operation: RelicsOperation): { ok: false; error: RelicsClientError } {
    return { ok: false, error: new RelicsClientError({ kind: "config_closed", reason: this.#closedReason ?? "config_missing", operation, called: false }) };
  }

  #invalid(operation: RelicsOperation): { ok: false; error: RelicsClientError } {
    return { ok: false, error: new RelicsClientError({ kind: "refused", reason: "invalid_request", operation, called: false }) };
  }

  #refused(operation: RelicsOperation, reason: "currency_not_found"): { ok: false; error: RelicsClientError } {
    return { ok: false, error: new RelicsClientError({ kind: "refused", reason, operation, called: true }) };
  }

  #unknown(operation: RelicsOperation, reason: "timeout" | "network" | "malformed_response" | "response_mismatch"): { ok: false; error: RelicsClientError } {
    return { ok: false, error: new RelicsClientError({ kind: "unknown_outcome", reason, operation, called: true }) };
  }
}
