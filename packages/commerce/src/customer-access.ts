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
  | Readonly<{ step: "payment-session"; publishableKey: string; cartId: string; input: Readonly<{ providerId: string }> }>
  | Readonly<{ step: "complete"; publishableKey: string; cartId: string; input: Readonly<{ ownerUserId: string; quotes: string }> }>;
/** Only ids leave a step; anything else in Medusa's answer is dropped by the transport. */
export type CommerceStepResult = Readonly<{ cartId?: string; lineId?: string; paymentCollectionId?: string; orderId?: string }>;
/** The fixed S6 refusal codes the website maps (D16). Anything unrecognised is `UNAVAILABLE`. */
export type CommerceStepErrorCode = "NOT_FOUND" | "QUOTE_REJECTED" | "LINE_CONFLICT" | "CART_NOT_OPEN" | "CART_NOT_COMPLETABLE" | "STEP_REFUSED" | "REAUTH_REQUIRED" | "UNAVAILABLE";
export class CommerceStepError extends Error {
  constructor(readonly code: CommerceStepErrorCode) { super(code); this.name = "CommerceStepError"; }
}
export class CustomerAccessError extends Error {
  constructor(readonly code: "not_found" | "reauth_required" | "unavailable" | "disabled") { super(code); this.name = "CustomerAccessError"; }
}
