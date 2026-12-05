/**
 * INTERNAL ONLY. M4 signed quote record and the `MedusaCommercePort` data types (ADR-0030 D2, D7 to D10; reconciliation A3,
 * G-02). Owner ids, signatures, key ids, content hashes, idempotency data, capture and refund ids live here and must never be
 * serialized through a public route (`findLeakedInternalFields` and the leak-scan test). `server-only` makes an accidental
 * client-bundle import fail the build, as in `./internal` and `./ledger-internal`. Exported by subpath only.
 * No signing key, lifetime, price or limit value is defined here.
 */
import "server-only";
import { z } from "zod";
import { HashSha256Schema, IsoDateSchema, QuoteIdSchema, VersionIdSchema } from "./ids";
import { CommerceCurrencyCodeSchema, CommercePriceComponentV1Schema, CommerceZoneIdSchema, MinorAmountSchema, QuoteProfileStatusV1Schema } from "./commerce-quote";
import { StorefrontIdSchema } from "./storefront";

const PolicyVersionSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/);
const MedusaIdSchema = z.string().regex(/^[A-Za-z0-9_]{1,128}$/);
/** HMAC key id (D2). Two active ids allow rotation; the keys themselves never appear in any contract. */
export const QuoteKeyIdSchema = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);

/**
 * The immutable, signed quote row (D2). `contentSha256` is the SHA-256 of the canonical encoding of every field except
 * `contentSha256`, `signature` and `idempotencyKey`; `signature` is HMAC-SHA256 (lower-case hex) over the same encoding
 * under `keyId`. Any change to owner, brand, channel, variant, zones, region, currency, components or a policy version
 * changes the hash, so a tampered quote fails verification. Renewal inserts a new quote; a quote is never edited.
 */
export const CommerceQuoteRecordV1Schema = z.object({
  schemaVersion: z.literal("commerce-quote.v1"),
  quoteId: QuoteIdSchema,
  /** Verified `issuer + subject` user key (the M1b profile id); never an email. */
  ownerUserId: z.string().min(1),
  storefrontId: StorefrontIdSchema,
  medusaSalesChannelId: MedusaIdSchema,
  compositionId: z.string().min(1),
  compositionVersionId: VersionIdSchema,
  sceneSha256: HashSha256Schema,
  printProfileId: z.string().min(1),
  printProfileVersion: z.string().min(1),
  profileStatus: QuoteProfileStatusV1Schema,
  medusaVariantId: MedusaIdSchema,
  zones: z.array(CommerceZoneIdSchema).min(1),
  medusaRegionId: MedusaIdSchema,
  currency: CommerceCurrencyCodeSchema,
  components: z.array(CommercePriceComponentV1Schema).min(1),
  unitPriceMinor: MinorAmountSchema,
  quantity: z.literal(1),
  pricePolicyVersion: PolicyVersionSchema,
  /** Medusa owns tax; the quote records the version it was shown under and computes nothing. */
  taxPolicyVersion: PolicyVersionSchema,
  issuedAt: IsoDateSchema,
  /** `now == expiresAt` is expired (injected clock). */
  expiresAt: IsoDateSchema,
  keyId: QuoteKeyIdSchema,
  contentSha256: HashSha256Schema,
  signature: HashSha256Schema,
  /** Client `Idempotency-Key`; creation is idempotent on it plus the canonical request hash. */
  idempotencyKey: z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/),
}).strict()
  .refine(quote => quote.zones.every((zone, index) => index === 0 || (quote.zones[index - 1] as string) < zone), "zones must be unique and sorted")
  .refine(quote => quote.components.reduce((sum, component) => sum + component.amountMinor, 0) === quote.unitPriceMinor, "components must sum to unitPriceMinor")
  .refine(quote => Date.parse(quote.expiresAt) > Date.parse(quote.issuedAt), "expiresAt must be after issuedAt");
export type CommerceQuoteRecordV1 = z.infer<typeof CommerceQuoteRecordV1Schema>;

// ---- MedusaCommercePort data (authoritative fetch; S8 implements the port, M5 re-reads it at release) -------------------

/**
 * Dispute state. No processor dispute source exists yet, so an absent source reads `unknown`, never `none` (G-02).
 * The Stripe provider (payments P6) is the first source of `open`.
 */
export const MedusaDisputeStatusV1Schema = z.enum(["none", "open", "unknown"]);
export type MedusaDisputeStatusV1 = z.infer<typeof MedusaDisputeStatusV1Schema>;

const MovementSchema = z.object({ amountMinor: MinorAmountSchema, createdAt: IsoDateSchema }).strict();

/**
 * Payment and refund state of one order, read from Medusa's payment collection (D7, D9). "Paid" is
 * `capturedMinor === orderTotalMinor`; Medusa's order status stays `pending` after capture (ADR-0030 fact 8) and is not read.
 * Refunds are listed from the fetched refunds, because a cancel of a captured order emits no `payment.refunded` (fact 10).
 */
export const MedusaPaymentStateV1Schema = z.object({
  medusaOrderId: MedusaIdSchema,
  currency: CommerceCurrencyCodeSchema,
  orderTotalMinor: MinorAmountSchema,
  authorizedMinor: MinorAmountSchema,
  capturedMinor: MinorAmountSchema,
  refundedMinor: MinorAmountSchema,
  captures: z.array(MovementSchema.extend({ medusaPaymentId: MedusaIdSchema, medusaCaptureId: MedusaIdSchema }).strict()),
  refunds: z.array(MovementSchema.extend({ medusaPaymentId: MedusaIdSchema, medusaRefundId: MedusaIdSchema }).strict()),
  orderCanceled: z.boolean(),
  disputeStatus: MedusaDisputeStatusV1Schema,
  fetchedAt: IsoDateSchema,
}).strict()
  .refine(state => state.captures.reduce((sum, capture) => sum + capture.amountMinor, 0) === state.capturedMinor, "captures must sum to capturedMinor")
  .refine(state => state.refunds.reduce((sum, refund) => sum + refund.amountMinor, 0) === state.refundedMinor, "refunds must sum to refundedMinor")
  .refine(state => state.refundedMinor <= state.capturedMinor, "refunded cannot exceed captured");
export type MedusaPaymentStateV1 = z.infer<typeof MedusaPaymentStateV1Schema>;

/** One order line as fetched. `metadata` is untrusted (client-writable through stock routes); intake re-verifies the quote. */
export const MedusaOrderLineV1Schema = z.object({
  medusaLineItemId: MedusaIdSchema,
  medusaVariantId: MedusaIdSchema.nullable(),
  quantity: z.number().int().positive(),
  unitPriceMinor: MinorAmountSchema,
  isCustomPrice: z.boolean(),
  metadata: z.record(z.string(), z.unknown()).nullable(),
}).strict();
export type MedusaOrderLineV1 = z.infer<typeof MedusaOrderLineV1Schema>;

/** The order as fetched for intake (D9): customer, channel, region, ship method (G-09) and lines. */
export const MedusaOrderSnapshotV1Schema = z.object({
  medusaOrderId: MedusaIdSchema,
  medusaCustomerId: MedusaIdSchema,
  medusaSalesChannelId: MedusaIdSchema,
  medusaRegionId: MedusaIdSchema,
  currency: CommerceCurrencyCodeSchema,
  totalMinor: MinorAmountSchema,
  shippingOptionIds: z.array(MedusaIdSchema),
  lines: z.array(MedusaOrderLineV1Schema).min(1),
  placedAt: IsoDateSchema,
}).strict();
export type MedusaOrderSnapshotV1 = z.infer<typeof MedusaOrderSnapshotV1Schema>;

/** Outcome of an authoritative read. `unavailable` is never read as "no order" or "not paid": the caller parks and retries. */
export type MedusaFetchOutcome<T> =
  | { kind: "found"; value: T }
  | { kind: "not_found" }
  | { kind: "unavailable"; reason: "timeout" | "transport" | "invalid_response" };

/**
 * The one read port for commerce state (S8 implements it through the private bridge; tests use a synthetic port). Amounts
 * are converted from Medusa's major-unit decimals to minor units inside the implementation, with the currency exponent.
 */
export interface MedusaCommercePort {
  fetchOrder(medusaOrderId: string, signal: AbortSignal): Promise<MedusaFetchOutcome<MedusaOrderSnapshotV1>>;
  fetchPaymentState(medusaOrderId: string, signal: AbortSignal): Promise<MedusaFetchOutcome<MedusaPaymentStateV1>>;
}
