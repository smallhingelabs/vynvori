/**
 * INTERNAL ONLY. Payment tender contracts for ADR-0029 (Payments-Plan P1): the tender set, the server-owned part of each
 * provider's Medusa payment `data`, the relics client's error classes and the payments-reconciliation finding codes.
 * `server-only`, exported by subpath only, like `./commerce-internal`. Added under the payments contracts grant of
 * 2026-12-05 (registry, Payments-Plan P0). No secret, key, price, cap or rate value is defined here.
 *
 * Executed fact (P1, `pay.session_data_merge`): Medusa 2.23.1 stores a payment session's `data` as the request's `data`
 * merged with the provider's answer, so any key a caller sends persists unless the provider overwrites it. Each provider
 * therefore keeps everything it relies on under ONE key it owns (`vynvori`) and reads nothing else from `data`.
 */
import "server-only";
import { z } from "zod";
import { StorefrontIdSchema } from "./storefront";

/** One tender per order (ADR-0029 D1). */
export const PAYMENT_TENDERS = ["card", "ctokens"] as const;
export const PaymentTenderSchema = z.enum(PAYMENT_TENDERS);
export type PaymentTender = z.infer<typeof PaymentTenderSchema>;

/** The single key under which a VYNVORI provider keeps its server-owned session and payment data. */
export const PAYMENT_DATA_KEY = "vynvori";

const MedusaIdSchema = z.string().regex(/^[A-Za-z0-9_]{1,128}$/);
/** The verified TCM Portal subject used as the relics account (ADR-0029 D9): 24 lower-case hex. */
export const CtokensAccountIdSchema = z.string().regex(/^[a-f0-9]{24}$/);
/** relics derives `pay_auth_<base64url(clientId:merchantReference)>`. */
export const RelicsAuthorizationIdSchema = z.string().regex(/^pay_auth_[A-Za-z0-9_-]{1,600}$/);
/** Printable ASCII without spaces, 1 to 200 characters (relics' operation-id bound). */
export const RelicsReferenceSchema = z.string().regex(/^[\x21-\x7e]{1,200}$/);
const PositiveIntSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

/** The service tag on every PaymentIntent (D2): letters, digits, dot, dash, underscore. Pinned equal to the Medusa parser. */
export const SERVICE_TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Server-owned card data (ADR-0029 D2), stored under `data.vynvori` by `vynvori-stripe`. The Stripe PaymentIntent fields
 * the stock provider stores beside it are Stripe's own; this records what VYNVORI set and must match the intent.
 */
export const CardPaymentDataV1Schema = z
  .object({
    schemaVersion: z.literal("payments-card.v1"),
    tender: z.literal("card"),
    brand: StorefrontIdSchema,
    service: z.string().regex(SERVICE_TAG_PATTERN),
    cartId: MedusaIdSchema,
    paymentCollectionId: MedusaIdSchema,
    sessionId: MedusaIdSchema,
    statementDescriptorSuffix: z.string().min(1).max(22),
  })
  .strict();
export type CardPaymentDataV1 = z.infer<typeof CardPaymentDataV1Schema>;

/** The relics rate snapshot (ADR-0029 D6): relics per unit of the payout currency, read from relics, never a constant. */
export const CtokensRateSnapshotSchema = z.object({ relicsPerUnit: z.number().positive(), unitCurrency: z.string().regex(/^[A-Z]{3}$/) }).strict();

/** Server-owned ctokens data (ADR-0029 D3), stored under `data.vynvori` by the `ctokens` provider. */
export const CtokensPaymentDataV1Schema = z
  .object({
    schemaVersion: z.literal("payments-ctokens.v1"),
    tender: z.literal("ctokens"),
    brand: StorefrontIdSchema,
    sessionId: MedusaIdSchema,
    accountId: CtokensAccountIdSchema,
    amountCtokens: PositiveIntSchema,
    rate: CtokensRateSnapshotSchema,
    merchantReference: RelicsReferenceSchema,
    authorizationId: RelicsAuthorizationIdSchema.optional(),
    settlementReference: RelicsReferenceSchema.optional(),
    capturedCtokens: PositiveIntSchema.optional(),
    refundedCtokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict();
export type CtokensPaymentDataV1 = z.infer<typeof CtokensPaymentDataV1Schema>;

export const PaymentDataV1Schema = z.discriminatedUnion("tender", [CardPaymentDataV1Schema, CtokensPaymentDataV1Schema]);
export type PaymentDataV1 = z.infer<typeof PaymentDataV1Schema>;

/**
 * Relics client error classes (Payments-Plan P3). The ctokens module keeps a local copy because the CommonJS Medusa build
 * cannot import this ES module (M4 S1 fact `build.direct_import_of_commerce_core_rejected`); a Medusa test pins both equal.
 */
export const RELICS_ERROR_KINDS = ["refused", "unknown_outcome", "config_closed"] as const;
export const RELICS_REFUSAL_REASONS = [
  "invalid_request", "client_rejected", "client_not_configured", "currency_not_allowed", "currency_not_found", "currency_misconfigured",
  "client_limit_exceeded", "insufficient_funds", "account_not_found", "reference_conflict", "authorization_not_found", "foreign_authorization",
  "authorization_not_capturable", "authorization_not_reversible", "capture_conflict", "refund_not_allowed", "not_captured", "over_refund",
  "paid_out", "settlement_mismatch", "treasury_unavailable", "treasury_insufficient",
] as const;
export const RELICS_UNKNOWN_REASONS = ["timeout", "network", "server_error", "redirect", "malformed_response", "unrecognised_refusal", "response_mismatch"] as const;
export const RelicsErrorKindSchema = z.enum(RELICS_ERROR_KINDS);
export const RelicsRefusalReasonSchema = z.enum(RELICS_REFUSAL_REASONS);
export const RelicsUnknownReasonSchema = z.enum(RELICS_UNKNOWN_REASONS);

/**
 * Payments reconciliation finding codes (ADR-0029 D10, Payments-Plan P6). Every finding goes to a human; none triggers a
 * retry of a capture or refund.
 */
export const PAYMENT_FINDING_CODES = [
  "stripe_intent_without_medusa_payment",
  "medusa_payment_without_stripe_intent",
  "amount_mismatch",
  "account_mismatch",
  "relics_replay_mismatch",
  "unknown_outcome",
  "orphan_hold_reversed",
  "orphan_hold_reversal_failed",
  "refund_refused",
  "refund_after_payout",
  "foreign_service_event",
  "dispute_opened",
] as const;
export const PaymentFindingCodeSchema = z.enum(PAYMENT_FINDING_CODES);
export type PaymentFindingCode = z.infer<typeof PaymentFindingCodeSchema>;
