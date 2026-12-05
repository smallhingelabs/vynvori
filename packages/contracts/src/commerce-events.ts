/**
 * INTERNAL ONLY. M4 cross-system commerce events in the doc 10 envelope (ADR-0030 D8; event spellings fixed by
 * reconciliation C-04, which M5 consumes). Payloads carry ids only: a receiver always fetches authoritative state from
 * Medusa before acting (doc 10; ADR-0030 fact 9). The HMAC signature, timestamp and nonce travel in transport headers
 * (S9), not here. `server-only`: capture and refund ids must never reach a public projection. Exported by subpath only.
 */
import "server-only";
import { z } from "zod";
import { HashSha256Schema, IsoDateSchema, QuoteIdSchema, VersionIdSchema } from "./ids";
import { StorefrontIdSchema } from "./storefront";

const MedusaIdSchema = z.string().regex(/^[A-Za-z0-9_]{1,128}$/);

export const COMMERCE_EVENT_TYPES = Object.freeze([
  "commerce.payment_captured.v1", "commerce.order_paid_verified.v1", "commerce.order_canceled.v1", "commerce.payment_refunded.v1",
] as const);
export const CommerceEventTypeSchema = z.enum(COMMERCE_EVENT_TYPES);
export type CommerceEventType = z.infer<typeof CommerceEventTypeSchema>;

/** `vynvori-medusa`: Medusa subscribers (push). `vynvori-reconciler`: the pull reconciler. `vynvori-commerce`: Neon outbox. */
export const CommerceEventProducerSchema = z.enum(["vynvori-medusa", "vynvori-reconciler", "vynvori-commerce"]);
export type CommerceEventProducer = z.infer<typeof CommerceEventProducerSchema>;

export const PaymentCapturedPayloadV1Schema = z.object({
  medusaOrderId: MedusaIdSchema,
  medusaPaymentId: MedusaIdSchema,
  /** Medusa's `payment.captured` carries only the payment id; the capture id is known only after a fetch. */
  medusaCaptureId: MedusaIdSchema.nullable(),
}).strict();

export const OrderPaidVerifiedPayloadV1Schema = z.object({
  medusaOrderId: MedusaIdSchema,
  storefrontId: StorefrontIdSchema,
  verifiedAt: IsoDateSchema,
  lines: z.array(z.object({
    medusaLineItemId: MedusaIdSchema,
    productionJobId: z.string().min(1),
    quoteId: QuoteIdSchema,
    compositionVersionId: VersionIdSchema,
    sceneSha256: HashSha256Schema,
  }).strict()).min(1),
}).strict();

export const OrderCanceledPayloadV1Schema = z.object({ medusaOrderId: MedusaIdSchema }).strict();

export const PaymentRefundedPayloadV1Schema = z.object({
  medusaOrderId: MedusaIdSchema,
  /** Triggered by Medusa's `payment.refund.created`, which fires on refunds and on cancels of captured orders (fact 10). */
  medusaRefundId: MedusaIdSchema.nullable(),
}).strict();

const envelope = <T extends CommerceEventType, P extends z.ZodType<{ medusaOrderId: string }>>(eventType: T, producers: readonly CommerceEventProducer[], payload: P) => z.object({
  eventId: z.string().regex(/^[A-Za-z0-9._:-]{1,160}$/),
  eventType: z.literal(eventType),
  occurredAt: IsoDateSchema,
  producer: CommerceEventProducerSchema.refine(producer => producers.includes(producer), `producer not allowed for ${eventType}`),
  schemaVersion: z.literal(1),
  aggregateType: z.literal("order"),
  aggregateId: MedusaIdSchema,
  correlationId: z.string().regex(/^[A-Za-z0-9._:-]{1,160}$/),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9._:-]{1,200}$/),
  payload,
}).strict().refine(event => event.aggregateId === (event as { payload: { medusaOrderId: string } }).payload.medusaOrderId, "aggregateId must equal payload.medusaOrderId");

export const PaymentCapturedEventV1Schema = envelope("commerce.payment_captured.v1", ["vynvori-medusa", "vynvori-reconciler"], PaymentCapturedPayloadV1Schema);
export const OrderPaidVerifiedEventV1Schema = envelope("commerce.order_paid_verified.v1", ["vynvori-commerce"], OrderPaidVerifiedPayloadV1Schema);
export const OrderCanceledEventV1Schema = envelope("commerce.order_canceled.v1", ["vynvori-medusa", "vynvori-reconciler"], OrderCanceledPayloadV1Schema);
export const PaymentRefundedEventV1Schema = envelope("commerce.payment_refunded.v1", ["vynvori-medusa", "vynvori-reconciler"], PaymentRefundedPayloadV1Schema);

export type PaymentCapturedEventV1 = z.infer<typeof PaymentCapturedEventV1Schema>;
export type OrderPaidVerifiedEventV1 = z.infer<typeof OrderPaidVerifiedEventV1Schema>;
export type OrderCanceledEventV1 = z.infer<typeof OrderCanceledEventV1Schema>;
export type PaymentRefundedEventV1 = z.infer<typeof PaymentRefundedEventV1Schema>;

/** Every M4 commerce event. Unknown event types and versions are rejected (doc 10: a breaking change is a new version). */
export const CommerceEventV1Schema = z.union([PaymentCapturedEventV1Schema, OrderPaidVerifiedEventV1Schema, OrderCanceledEventV1Schema, PaymentRefundedEventV1Schema]);
export type CommerceEventV1 = z.infer<typeof CommerceEventV1Schema>;
