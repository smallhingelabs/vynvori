/**
 * Customer-visible production contracts (M5 S1; ADR-0031 D8, D14; doc 11). Shapes only: no behaviour, no value, no default.
 * Everything here may cross a public route, so nothing may carry a key from `FORBIDDEN_PUBLIC_FIELDS` (a contracts test pins that:
 * no hashes of print masters, no staff ids, no evidence references, no partner references).
 *
 * The customer-visible order status is a READ-ONLY projection of Medusa payment and fulfilment evidence plus the Neon production
 * state (D1). It is never a third writable state; S10 implements the mapping and this file only fixes the labels it may emit.
 */
import { z } from "zod";
import { IsoDateSchema } from "./ids";
import { StorefrontIdSchema } from "./storefront";

/** The twelve doc 11 labels, in doc order. `Printing` must never be emitted before human QA (a rule of the S10 mapping, tested there). */
export const PRODUCTION_STATUS_LABELS = Object.freeze([
  "Checking artwork", "Preparing proof", "Awaiting human quality approval", "Awaiting customer proof approval",
  "Approved for production", "Sent to print partner", "Printing", "Packed", "Awaiting dispatch", "Shipped", "Delivered",
  "Support review",
] as const);
export const ProductionStatusLabelSchema = z.enum(PRODUCTION_STATUS_LABELS);
export type ProductionStatusLabel = z.infer<typeof ProductionStatusLabelSchema>;

const MedusaIdSchema = z.string().regex(/^[A-Za-z0-9_]{1,128}$/);

/**
 * Typed production error codes. A denial never says why: absent, foreign and unauthorized requests all return `NOT_FOUND` (constraint 6).
 * `PROFILE_INCOMPLETE` and `PRINT_PROFILE_UNAPPROVED` name the profile state, which is not secret. Sorted.
 */
export const PRODUCTION_ERROR_CODES = Object.freeze([
  "APPROVAL_STALE", "HOLD_ACTIVE", "NOT_FOUND", "PAYMENT_NOT_VERIFIED", "PRINT_PROFILE_UNAPPROVED", "PROFILE_INCOMPLETE",
  "PROOF_HASH_MISMATCH", "RELEASE_NOT_PERMITTED", "RENDER_FAILED", "RIGHTS_NOT_CLEARED", "STATE_CONFLICT", "UNSUPPORTED_OUTPUT_FORMAT",
] as const);
export const ProductionErrorCodeSchema = z.enum(PRODUCTION_ERROR_CODES);
export type ProductionErrorCode = z.infer<typeof ProductionErrorCodeSchema>;

export const ProductionErrorV1Schema = z.object({
  schemaVersion: z.literal("production-error.v1"),
  code: ProductionErrorCodeSchema,
  correlationId: z.string().regex(/^[A-Za-z0-9._:-]{1,160}$/),
}).strict();
export type ProductionErrorV1 = z.infer<typeof ProductionErrorV1Schema>;

/**
 * One line of the customer order view (D14). `proofApprovalPending` is true only while the customer owes an explicit, hash-bound approval of a
 * new proof (D8). No ETA field exists: an ETA appears only from an approved rate-table version (S13), through a later schema version.
 */
export const ProductionLineStatusV1Schema = z.object({
  medusaLineItemId: MedusaIdSchema,
  label: ProductionStatusLabelSchema,
  proofApprovalPending: z.boolean(),
  updatedAt: IsoDateSchema,
}).strict();
export type ProductionLineStatusV1 = z.infer<typeof ProductionLineStatusV1Schema>;

export const ProductionOrderStatusV1Schema = z.object({
  schemaVersion: z.literal("production-order-status.v1"),
  medusaOrderId: MedusaIdSchema,
  storefrontId: StorefrontIdSchema,
  lines: z.array(ProductionLineStatusV1Schema).min(1),
}).strict();
export type ProductionOrderStatusV1 = z.infer<typeof ProductionOrderStatusV1Schema>;

/**
 * The customer's approval of a re-rendered proof (D8). It names the proof the customer actually saw by its SHA-256 (the field is
 * `shownProofSha256`, a name that is not on the public deny-list because the customer legitimately holds the proof they were shown). It
 * is not a QA decision, and a QA decision is not this approval. The idempotency key travels in a header, not here.
 */
export const CustomerProofApprovalRequestV1Schema = z.object({
  schemaVersion: z.literal("customer-proof-approval.v1"),
  medusaLineItemId: MedusaIdSchema,
  shownProofSha256: z.string().regex(/^[0-9a-f]{64}$/),
  decision: z.enum(["approve", "decline"]),
}).strict();
export type CustomerProofApprovalRequestV1 = z.infer<typeof CustomerProofApprovalRequestV1Schema>;
