/**
 * M4 S6: add one personalized line from a signed quote (ADR-0030 D4, D5). The workflow takes the cart lock itself (S1 fact:
 * a nested addToCartWorkflow takes none), re-reads the cart under the lock, binds the quote to the authenticated customer,
 * owner, brand channel, region and currency, then either adds the server-built line or returns the existing one (idempotent).
 *
 * The only caller is the bridge-proofed custom route; its input holds only proven identity and the signed quote. Settings
 * (key ring, channel map) are resolved inside the steps from the container and never enter workflow input or output.
 */
import { createStep, createWorkflow, StepResponse, transform, when, WorkflowResponse } from "@medusajs/framework/workflows-sdk";
import { ContainerRegistrationKeys, MedusaError } from "@medusajs/framework/utils";
import { acquireLockStep, addToCartWorkflow, releaseLockStep } from "@medusajs/medusa/core-flows";
import { personalizationKey } from "../../commerce/commerce-quote-core";
import { resolvePersonalizationSettings } from "./personalization-settings";
import { PersonalizationError, planPersonalizedAdd, type AddPlan, type CartSnapshot, type SignedQuote } from "./personalized-line-rules";

export type AddPersonalizedLineInput = Readonly<{
  cartId: string;
  quote: SignedQuote;
  /** Proven by the private bridge (ADR-0013), never read from the browser. */
  customerId: string;
  /** The Vynvori profile the BFF bound to that customer. */
  ownerUserId: string;
  /** Sales channels of the request's publishable key. */
  publishableChannelIds: readonly string[];
}>;

export const CART_FIELDS = [
  "id", "customer_id", "sales_channel_id", "region_id", "currency_code", "completed_at",
  "items.id", "items.variant_id", "items.quantity", "items.unit_price", "items.is_custom_price", "items.metadata",
  "items.adjustments.id", "promotions.id", "shipping_methods.id", "shipping_methods.adjustments.id",
] as const;

/** One mapping from rule errors to HTTP-facing errors. Messages are fixed strings: no field reveals which check failed. */
export function toMedusaError(error: unknown): unknown {
  if (!(error instanceof PersonalizationError)) return error;
  if (error.code === "LINE_CONFLICT") return new MedusaError(MedusaError.Types.CONFLICT, "Personalized line conflict");
  if (error.code === "CART_NOT_OPEN") return new MedusaError(MedusaError.Types.NOT_ALLOWED, "Cart is not open");
  if (error.code === "CART_NOT_COMPLETABLE") return new MedusaError(MedusaError.Types.NOT_ALLOWED, "Cart cannot be completed");
  return new MedusaError(MedusaError.Types.NOT_ALLOWED, "Quote rejected");
}

type Query = { graph(config: { entity: string; fields: string[]; filters: Record<string, unknown> }): Promise<{ data: unknown[] }> };
export async function loadCartSnapshot(query: Query, cartId: string): Promise<CartSnapshot> {
  if (typeof cartId !== "string" || cartId.length === 0 || cartId.length > 128) throw new PersonalizationError("QUOTE_REJECTED");
  const { data } = await query.graph({ entity: "cart", fields: [...CART_FIELDS], filters: { id: cartId } });
  const cart = data[0] as CartSnapshot | undefined;
  if (!cart || cart.id !== cartId) throw new PersonalizationError("QUOTE_REJECTED");
  return { ...cart, items: cart.items ?? [] };
}

/** Lock arguments come from settings; the step fails closed before any lock is taken when settings are absent. */
export const personalizedLineLockStep = createStep("vynvori-personalized-line-lock-args", async (input: { cartId: string }, { container }) => {
  const settings = resolvePersonalizationSettings(container);
  return new StepResponse({ key: input.cartId, timeout: settings.lockTimeoutSeconds, ttl: settings.lockTtlSeconds });
});

export const planPersonalizedLineStep = createStep("vynvori-plan-personalized-line", async (input: AddPersonalizedLineInput, { container }) => {
  const settings = resolvePersonalizationSettings(container);
  try {
    const cart = await loadCartSnapshot(container.resolve<Query>(ContainerRegistrationKeys.QUERY), input.cartId);
    const plan: AddPlan = planPersonalizedAdd(input.quote, cart, {
      customerId: input.customerId, ownerUserId: input.ownerUserId, publishableChannelIds: input.publishableChannelIds,
      channelForStorefront: settings.channelForStorefront, sandbox: settings.sandbox, keyRing: settings.keyRing, now: new Date(),
    });
    return new StepResponse(plan);
  } catch (error) { throw toMedusaError(error); }
});

/** Reads back the one line that carries this quote's personalization key (after an add, or for an idempotent re-add). */
export const findPersonalizedLineStep = createStep("vynvori-find-personalized-line", async (input: { cartId: string; quoteId: string }, { container }) => {
  const cart = await loadCartSnapshot(container.resolve<Query>(ContainerRegistrationKeys.QUERY), input.cartId).catch(error => { throw toMedusaError(error); });
  const key = personalizationKey(input.quoteId);
  const lines = cart.items.filter(line => (line.metadata as Record<string, unknown> | null | undefined)?.personalizationKey === key);
  if (lines.length !== 1) throw toMedusaError(new PersonalizationError("LINE_CONFLICT"));
  return new StepResponse({ cartId: cart.id, lineId: lines[0]!.id });
});

export const addPersonalizedLineWorkflow = createWorkflow("vynvori-add-personalized-line", function (input: AddPersonalizedLineInput) {
  const lock = personalizedLineLockStep(transform({ input }, ({ input }) => ({ cartId: input.cartId })));
  acquireLockStep(lock);
  const plan = planPersonalizedLineStep(input);
  when("vynvori-personalized-line-is-new", { plan }, ({ plan }) => plan.kind === "add").then(() => {
    const addInput = transform({ input, plan }, ({ input, plan }) => ({ cart_id: input.cartId, items: plan.kind === "add" ? [{ ...plan.item, metadata: { ...plan.item.metadata } }] : [] }));
    addToCartWorkflow.runAsStep({ input: addInput });
  });
  const line = findPersonalizedLineStep(transform({ input }, ({ input }) => ({ cartId: input.cartId, quoteId: input.quote.quoteId })));
  releaseLockStep(transform({ input }, ({ input }) => ({ key: input.cartId })));
  return new WorkflowResponse(line);
});
