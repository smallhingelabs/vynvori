/**
 * M4 S6 hook registrations (ADR-0030 D6, D7). Medusa loads this file from src/workflows at startup.
 * - completeCartWorkflow.validate: a guarded cart completes only through the custom route's proof and only if every line
 *   matches exactly one verified, bound quote (re-checked here under the stock completion lock), and (S11c) only if the locked
 *   cart's total equals the total the customer confirmed.
 * - createOrderFulfillmentWorkflow.fulfillmentCreated: a guarded order is fulfilled only for lines a valid release marker
 *   lists (plan D12; M5 S12 is the only writer, so M4 releases nothing). The throw rolls the fulfilment back.
 */
import { ContainerRegistrationKeys, MedusaError } from "@medusajs/framework/utils";
import { completeCartWorkflow, createOrderFulfillmentWorkflow } from "@medusajs/medusa/core-flows";
import { loadCartSnapshot, toMedusaError } from "../vynvori/add-personalized-line";
import { brandChannelsOf, completionProofOf, confirmedTotalMatches, fulfilmentReleased, isGuarded, optionalPersonalizationSettings, TOTAL_CHANGED_MESSAGE, type GuardedSnapshot } from "../vynvori/commerce-guards";
import { resolvePersonalizationSettings } from "../vynvori/personalization-settings";
import { assertCartCompletable, PersonalizationError, type SignedQuote } from "../vynvori/personalized-line-rules";

type Query = { graph(config: { entity: string; fields: string[]; filters: Record<string, unknown> }): Promise<{ data: unknown[] }> };

export async function guardCartCompletion(input: unknown, container: { resolve<T>(key: string, options?: { allowUnregistered?: boolean }): T }, lockedCart?: unknown): Promise<void> {
  const settings = optionalPersonalizationSettings(container);
  const cartId = (input as { id?: unknown } | null)?.id;
  if (typeof cartId !== "string") throw toMedusaError(new PersonalizationError("CART_NOT_COMPLETABLE"));
  const cart = await loadCartSnapshot(container.resolve<Query>(ContainerRegistrationKeys.QUERY), cartId)
    .catch(() => { throw toMedusaError(new PersonalizationError("CART_NOT_COMPLETABLE")); });
  // A completed cart creates no new order (stock idempotent re-completion returns the existing one), so there is nothing to guard.
  if (cart.completed_at) return;
  if (!isGuarded(cart, brandChannelsOf(settings))) return;
  const active = settings ?? resolvePersonalizationSettings(container);
  const proof = completionProofOf(input);
  if (!proof) throw toMedusaError(new PersonalizationError("CART_NOT_COMPLETABLE"));
  try {
    assertCartCompletable(cart, proof.quotes as readonly SignedQuote[], {
      customerId: proof.customerId, ownerUserId: proof.ownerUserId, publishableChannelIds: proof.publishableChannelIds,
      channelForStorefront: active.channelForStorefront, sandbox: active.sandbox, keyRing: active.keyRing, now: new Date(),
    });
  } catch (error) { throw toMedusaError(error); }
  // M4 S11c: the customer confirmed a total; the cart the workflow read under its completion lock must cost exactly that, or
  // nothing is authorized and no order is created (the throw stops the workflow before payment authorization).
  if (!confirmedTotalMatches(lockedCart as { total?: unknown; currency_code?: unknown } | undefined, proof)) throw new MedusaError(MedusaError.Types.CONFLICT, TOTAL_CHANGED_MESSAGE);
}

export const fulfilmentRefused = () => new MedusaError(MedusaError.Types.NOT_ALLOWED, "Order is not released for fulfilment");

export async function guardFulfilment(fulfillmentId: unknown, container: { resolve<T>(key: string, options?: { allowUnregistered?: boolean }): T }): Promise<void> {
  if (typeof fulfillmentId !== "string" || fulfillmentId === "") throw fulfilmentRefused();
  let brandChannels: ReadonlySet<string>;
  try { brandChannels = brandChannelsOf(optionalPersonalizationSettings(container)); } catch { throw fulfilmentRefused(); }
  type Row = { items?: { line_item_id?: string | null }[] | null; order?: GuardedSnapshot & { metadata?: unknown } };
  let row: Row | undefined;
  try {
    const { data } = await container.resolve<Query>(ContainerRegistrationKeys.QUERY).graph({
      entity: "fulfillment", filters: { id: fulfillmentId },
      fields: ["id", "items.line_item_id", "order.id", "order.sales_channel_id", "order.metadata", "order.items.id", "order.items.metadata"],
    });
    row = data[0] as Row | undefined;
  } catch { row = undefined; }
  const order = row?.order;
  // Fail closed: a fulfilment whose order cannot be read is refused rather than assumed unguarded.
  if (!order || typeof order !== "object") throw fulfilmentRefused();
  if (isGuarded(order, brandChannels) && !fulfilmentReleased(order.metadata, (row?.items ?? []).map(item => item?.line_item_id))) throw fulfilmentRefused();
}

completeCartWorkflow.hooks.validate(async ({ input, cart }, { container }) => { await guardCartCompletion(input, container, cart); });
createOrderFulfillmentWorkflow.hooks.fulfillmentCreated(async ({ fulfillment }, { container }) => { await guardFulfilment(fulfillment?.id, container); });
