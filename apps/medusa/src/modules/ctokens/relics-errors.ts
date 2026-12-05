// ADR-0029 P3: error classes for the relics merchant client.
//
// Kept local to the ctokens module on purpose (Payments-Plan P3 ran ahead of P1 by the
// founder's choice of 2026-12-05). P1 re-exports these from packages/contracts later.
//
// Three classes only:
// - refused          relics answered with a known 4xx meaning: nothing moved for this call.
// - unknown_outcome  timeout, 5xx, redirect, network failure, malformed or unrecognised
//                    answer. The call may or may not have taken effect. Never retried here;
//                    only the reconciler (ADR-0029 D10) resolves it.
// - config_closed    the client is not configured (unset means closed). No call was made.

export const RELICS_ERROR_KINDS = ["refused", "unknown_outcome", "config_closed"] as const;
export type RelicsErrorKind = (typeof RELICS_ERROR_KINDS)[number];

export const RELICS_OPERATIONS = ["currencies", "balance", "authorize", "capture", "reversal", "refund"] as const;
export type RelicsOperation = (typeof RELICS_OPERATIONS)[number];

export const RELICS_REFUSAL_REASONS = [
  "invalid_request",
  "client_rejected",
  "client_not_configured",
  "currency_not_allowed",
  "currency_not_found",
  "currency_misconfigured",
  "client_limit_exceeded",
  "insufficient_funds",
  "account_not_found",
  "reference_conflict",
  "authorization_not_found",
  "foreign_authorization",
  "authorization_not_capturable",
  "authorization_not_reversible",
  "capture_conflict",
  "refund_not_allowed",
  "not_captured",
  "over_refund",
  "paid_out",
  "settlement_mismatch",
  "treasury_unavailable",
  "treasury_insufficient",
] as const;
export type RelicsRefusalReason = (typeof RELICS_REFUSAL_REASONS)[number];

export const RELICS_UNKNOWN_REASONS = [
  "timeout",
  "network",
  "server_error",
  "redirect",
  "malformed_response",
  "unrecognised_refusal",
  "response_mismatch",
] as const;
export type RelicsUnknownReason = (typeof RELICS_UNKNOWN_REASONS)[number];

export type RelicsConfigReason = "config_missing" | "config_invalid";

export type RelicsErrorReason = RelicsRefusalReason | RelicsUnknownReason | RelicsConfigReason;

/**
 * A classified relics failure. The message never carries upstream text, request bodies,
 * credentials or balances: only the operation, the class and the reason code.
 */
export class RelicsClientError extends Error {
  readonly kind: RelicsErrorKind;
  readonly reason: RelicsErrorReason;
  readonly operation: RelicsOperation;
  /** HTTP status when relics answered; undefined when no answer was read. */
  readonly httpStatus: number | undefined;
  /** false only when the client refused before sending anything. */
  readonly called: boolean;

  constructor(input: { kind: RelicsErrorKind; reason: RelicsErrorReason; operation: RelicsOperation; httpStatus?: number; called: boolean }) {
    super(`relics ${input.operation} ${input.kind}: ${input.reason}`);
    this.name = "RelicsClientError";
    this.kind = input.kind;
    this.reason = input.reason;
    this.operation = input.operation;
    this.httpStatus = input.httpStatus;
    this.called = input.called;
  }

  toJSON() {
    return { name: this.name, kind: this.kind, reason: this.reason, operation: this.operation, httpStatus: this.httpStatus, called: this.called };
  }
}

export type RelicsResult<T> = { ok: true; value: T } | { ok: false; error: RelicsClientError };

type Matcher = { status: number; text: string | RegExp; reason: RelicsRefusalReason };

const exact = (status: number, text: string, reason: RelicsRefusalReason): Matcher => ({ status, text, reason });
const pattern = (status: number, text: RegExp, reason: RelicsRefusalReason): Matcher => ({ status, text, reason });

const CLIENT_403: Matcher[] = [
  exact(403, "Client is not configured for relic payment authorizations", "client_not_configured"),
  exact(403, "Authorization does not belong to this client", "foreign_authorization"),
];

/**
 * Pinned relics error texts, read from service.relics at dce63b9 (2026-11-16) on 2026-12-05.
 * Relics gives no structured error codes on these routes, so the exact text is the contract.
 * A text not listed here is an unknown outcome, so a relics change is noticed, never guessed.
 * Listed in the ADR-0029 P3 section; the classification test pins every row.
 */
export const RELICS_PINNED_REFUSALS: Readonly<Record<RelicsOperation, readonly Matcher[]>> = {
  currencies: [],
  balance: [
    exact(400, "A canonical Portal user _id is required for cTokens", "invalid_request"),
    exact(400, "userId is required", "invalid_request"),
    exact(403, "Developer client is disabled for relic integrations", "client_not_configured"),
    exact(403, "Developer client is not allowed to use this relic branch", "currency_not_allowed"),
    exact(404, "Relic branch not found", "currency_not_found"),
  ],
  authorize: [
    exact(400, "accountId and merchantReference are required", "invalid_request"),
    exact(400, "amount must be a positive integer", "invalid_request"),
    exact(400, "notes cannot exceed 500 characters", "invalid_request"),
    exact(400, "expiresAt must be a valid date", "invalid_request"),
    pattern(400, /^Amount exceeds client authorization limit of \d+$/, "client_limit_exceeded"),
    pattern(400, /^Insufficient available relics\. Available: -?[0-9.e+-]+, Requested: \d+$/, "insufficient_funds"),
    exact(400, "User not found", "account_not_found"),
    exact(403, "Client is not configured for relic payment authorizations", "client_not_configured"),
    exact(403, "This client is not allowed to authorize that currency", "currency_not_allowed"),
    exact(404, "Relic branch not found", "currency_not_found"),
    exact(409, "Authorization reference already exists for another client", "reference_conflict"),
  ],
  capture: [
    exact(400, "authorizationId is required", "invalid_request"),
    exact(400, "notes cannot exceed 500 characters", "invalid_request"),
    exact(400, "No treasury account configured for this client", "client_not_configured"),
    exact(400, "Relic branch payout ratio is not configured correctly", "currency_misconfigured"),
    pattern(400, /^Authorization cannot be captured from status [a-z_]+$/, "authorization_not_capturable"),
    exact(400, "Reservation not found or expired", "authorization_not_capturable"),
    exact(400, "User not found", "account_not_found"),
    exact(400, "Insufficient relics to confirm reservation", "insufficient_funds"),
    ...CLIENT_403,
    exact(403, "This client is not allowed to capture that currency", "currency_not_allowed"),
    exact(404, "Authorization not found", "authorization_not_found"),
    exact(409, "Capture request conflicts with the confirmed authorization", "capture_conflict"),
    exact(409, "Operation ID conflicts with a different request", "capture_conflict"),
    pattern(
      409,
      /^Reservation was already confirmed (to a different settlement user|with a different settlement reference|by a different client|with a different capture request)$/,
      "capture_conflict",
    ),
  ],
  reversal: [
    exact(400, "authorizationId is required", "invalid_request"),
    exact(400, "notes cannot exceed 500 characters", "invalid_request"),
    pattern(400, /^Authorization cannot be reversed from status [a-z_]+$/, "authorization_not_reversible"),
    ...CLIENT_403,
    exact(403, "This client is not allowed to reverse that currency", "currency_not_allowed"),
    exact(404, "Authorization not found", "authorization_not_found"),
    exact(404, "Reservation not found or already processed", "authorization_not_reversible"),
  ],
  refund: [
    exact(400, "A refundReference (up to 200 characters) and positive integer amount are required", "invalid_request"),
    exact(403, "Client is not allowed to refund this authorization", "refund_not_allowed"),
    exact(404, "Authorization not found for this client", "authorization_not_found"),
    exact(409, "Only captured authorizations can be refunded", "not_captured"),
    exact(409, "Captured settlement lot does not match the authorization", "settlement_mismatch"),
    exact(409, "Refund exceeds the remaining captured amount", "over_refund"),
    exact(409, "Captured value is already allocated or paid out; merchant settlement review is required", "paid_out"),
    exact(409, "Merchant treasury is unavailable", "treasury_unavailable"),
    exact(409, "Insufficient available merchant treasury balance", "treasury_insufficient"),
    exact(409, "Operation ID conflicts with a different request", "reference_conflict"),
  ],
};

/**
 * Classifies a non-2xx relics answer. 401 is classified by status alone: on every route the
 * client uses, relics returns 401 only from the credential check that runs before any write,
 * and the text can be Portal's own error description. Every other 4xx needs a pinned text.
 */
export function classifyRelicsFailure(operation: RelicsOperation, httpStatus: number, errorText: string | undefined): RelicsClientError {
  const unknown = (reason: RelicsUnknownReason) => new RelicsClientError({ kind: "unknown_outcome", reason, operation, httpStatus, called: true });
  if (httpStatus >= 300 && httpStatus < 400) return unknown("redirect");
  if (httpStatus >= 500 || httpStatus < 300) return unknown("server_error");
  if (httpStatus === 401) return new RelicsClientError({ kind: "refused", reason: "client_rejected", operation, httpStatus, called: true });
  if (errorText === undefined) return unknown("unrecognised_refusal");
  for (const matcher of RELICS_PINNED_REFUSALS[operation]) {
    if (matcher.status !== httpStatus) continue;
    const hit = typeof matcher.text === "string" ? matcher.text === errorText : matcher.text.test(errorText);
    if (hit) return new RelicsClientError({ kind: "refused", reason: matcher.reason, operation, httpStatus, called: true });
  }
  return unknown("unrecognised_refusal");
}
