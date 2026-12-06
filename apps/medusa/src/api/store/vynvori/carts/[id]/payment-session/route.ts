/**
 * M4 S6: open a payment session for the cart. The session `data` is always the empty object built here: Medusa 2.23.1
 * deep-merges session data (payments fact pay.session_data_deep_merge), so no browser value may ever be passed through.
 * Which providers a region offers is Medusa's own region check; tender-specific data belongs to the provider (ADR-0029).
 */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";
import { z } from "@medusajs/framework/zod";
import { createPaymentCollectionForCartWorkflow, createPaymentSessionsWorkflow } from "@medusajs/medusa/core-flows";
import { actorFields, CommerceStepError, commerceStep } from "../../../commerce-route";

export const PaymentSessionSchema = z.object({ ...actorFields, providerId: z.string().regex(/^pp_[a-z0-9_-]{1,100}$/) }).strict();

type Query = { graph(config: { entity: string; fields: string[]; filters: Record<string, unknown> }): Promise<{ data: unknown[] }> };

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  await commerceStep(req, res, { schema: PaymentSessionSchema, step: "payment-session" }, async ({ body, customerId, cart, scope }) => {
    if (cart!.completed_at || cart!.items.length === 0) throw new CommerceStepError(409, "CART_NOT_OPEN");
    const query = scope.resolve<Query>(ContainerRegistrationKeys.QUERY);
    const collectionOf = async () => ((await query.graph({ entity: "cart", fields: ["payment_collection.id"], filters: { id: cart!.id } })).data[0] as { payment_collection?: { id?: string } | null } | undefined)?.payment_collection?.id;
    let collectionId = await collectionOf();
    if (!collectionId) {
      await createPaymentCollectionForCartWorkflow(scope).run({ input: { cart_id: cart!.id } });
      collectionId = await collectionOf();
    }
    if (!collectionId) throw new CommerceStepError(503, "COMMERCE_UNAVAILABLE");
    await createPaymentSessionsWorkflow(scope).run({ input: { payment_collection_id: collectionId, provider_id: body.providerId, customer_id: customerId, data: {} } });
    return { cartId: cart!.id, paymentCollectionId: collectionId };
  });
}
