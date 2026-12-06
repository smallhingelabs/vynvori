import "server-only";
import type { VerifiedCentralIdentity } from "./central-identity";
export type CustomerMappingRef = Readonly<{ userId: string; projectId: string; authIdentityId: string; customerId: string }>;
export type CustomerCredential = Readonly<{ token: string; expiresAt: number }>;
export type CustomerRead = Readonly<{ action: "read_customer" | "read_orders" }> | Readonly<{ action: "read_cart"; resourceId: string }>;
export type OwnedCustomerData = Readonly<{ kind: "customer"; customer: Readonly<{ id: string; email: string | null; firstName: string | null; lastName: string | null }> }>;
export type OwnedOrdersData = Readonly<{ kind: "orders"; orders: readonly Readonly<{ id: string; status: string; createdAt: string }>[]; hasMore: boolean }>;
export type OwnedCartData = Readonly<{ kind: "cart"; cart: Readonly<{ id: string }> }>;
export type OwnedCustomerResult = OwnedCustomerData | OwnedOrdersData | OwnedCartData;
export interface PrivateCustomerTransport {
  exchange(value: { identity: VerifiedCentralIdentity; mapping: CustomerMappingRef; accessToken: string }): Promise<CustomerCredential>;
  owned(value: { identity: VerifiedCentralIdentity; mapping: CustomerMappingRef; accessToken: string; customerToken: string; request: CustomerRead }): Promise<OwnedCustomerResult>;
  /** M4 S7: one S6 `/store/vynvori/*` step as this customer. Optional so M1b-only transports stay valid; absent means unavailable. */
  commerceStep?(value: { identity: VerifiedCentralIdentity; mapping: CustomerMappingRef; accessToken: string; customerToken: string; step: CommerceStepRequest }): Promise<CommerceStepResult>;
}
/**
 * M4 S7 (ADR-0030; founder grant 2026-12-06). The S6 steps and their flat string inputs. The actor fields (`authIdentityId`,
 * `customerId`) are added by the transport from the session's own mapping, never by the caller. `cartId` names the path only.
 */
export type CommerceStepRequest =
  | Readonly<{ step: "create-cart"; publishableKey: string; input: Readonly<{ storefrontId: string; regionId: string }> }>
  | Readonly<{ step: "personalized-lines"; publishableKey: string; cartId: string; input: Readonly<{ ownerUserId: string; quote: string }> }>
  | Readonly<{ step: "shipping"; publishableKey: string; cartId: string; input: Readonly<Record<string, string>> }>
  | Readonly<{ step: "payment-session"; publishableKey: string; cartId: string; input: Readonly<{ tender: PaymentTender }> }>
  | Readonly<{ step: "ctokens-balance"; publishableKey: string; cartId: string; input: Readonly<Record<string, never>> }>
  | Readonly<{ step: "complete"; publishableKey: string; cartId: string; input: Readonly<{ ownerUserId: string; quotes: string; expectedTotalMinor: string; currencyCode: string }> }>
  | Readonly<{ step: "order"; publishableKey: string; cartId: string; input: Readonly<Record<string, never>> }>
  | Readonly<{ step: "shipping-options"; publishableKey: string; cartId: string; input: Readonly<Record<string, never>> }>
  | Readonly<{ step: "summary"; publishableKey: string; cartId: string; input: Readonly<Record<string, never>> }>;
/** Payments P5a (ADR-0029 D1): the closed tender set. `sandbox` is the M4 sandbox's system provider (ADR-0030 D7). */
export const PAYMENT_TENDERS = ["card", "ctokens", "sandbox"] as const;
export type PaymentTender = (typeof PAYMENT_TENDERS)[number];
/** The ctokens confirmation figures (P5a), whole ctokens, read on the server for the proven owner. */
export type CtokensBalanceView = Readonly<{ totalCtokens: number; balanceCtokens: number; afterCtokens: number; sufficient: boolean; withinCaps: boolean }>;
/**
 * M4 S11b (ADR-0030 D15): one delivery option of an owner's cart, as Medusa answers it. The amount is Medusa's flat option price in
 * minor units of the cart's currency; nothing on the website computes or defaults it.
 */
export type ShippingOptionView = Readonly<{ id: string; name: string; amountMinor: number; insufficientInventory: boolean }>;
export type ShippingOptionsView = Readonly<{ currencyCode: string; options: readonly ShippingOptionView[] }>;
/**
 * M4 S11b-2 (ADR-0030 D15): the owner's cart totals as Medusa computes them, in minor units of the cart's currency, and each line's id
 * with the quote id it carries (null for a line that is not personalized). The checkout's confirmed total (S11c) comes from here.
 */
export type CartSummaryView = Readonly<{
  currencyCode: string; itemTotalMinor: number; shippingTotalMinor: number; taxTotalMinor: number; totalMinor: number;
  lines: readonly Readonly<{ lineId: string; quoteId: string | null }>[];
}>;
/**
 * Only ids, the payment-session tender and card client secret, the ctokens confirmation figures and the delivery options (S11b) leave a step; anything
 * else in Medusa's answer is dropped by the transport.
 */
export type CommerceStepResult = Readonly<{
  /** M4 S11c: the order a cart became (`orderId: null` while it has none). Only the `order` step answers it. */
  cartOrder?: Readonly<{ orderId: string | null }>;
  cartId?: string; lineId?: string; paymentCollectionId?: string; orderId?: string; tender?: PaymentTender; cardClientSecret?: string; ctokens?: CtokensBalanceView; shipping?: ShippingOptionsView; summary?: CartSummaryView;
}>;
/** The fixed S6 refusal codes the website maps (D16). Anything unrecognised is `UNAVAILABLE`. */
export type CommerceStepErrorCode = "NOT_FOUND" | "QUOTE_REJECTED" | "LINE_CONFLICT" | "CART_NOT_OPEN" | "CART_NOT_COMPLETABLE" | "STEP_REFUSED" | "TENDER_UNAVAILABLE" | "TOTAL_CHANGED" | "REAUTH_REQUIRED" | "UNAVAILABLE";
export class CommerceStepError extends Error {
  constructor(readonly code: CommerceStepErrorCode) { super(code); this.name = "CommerceStepError"; }
}
export class CustomerAccessError extends Error {
  constructor(readonly code: "not_found" | "reauth_required" | "unavailable" | "disabled") { super(code); this.name = "CustomerAccessError"; }
}
