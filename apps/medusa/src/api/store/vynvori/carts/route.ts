/** M4 S6: create the proven customer's cart in the brand's own sales channel (ADR-0030 D5, D6). No guest carts (Q7). */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import { z } from "@medusajs/framework/zod";
import { createCartWorkflow } from "@medusajs/medusa/core-flows";
import { actorFields, CommerceStepError, commerceStep, fields } from "../commerce-route";

export const CreateCartSchema = z.object({ ...actorFields, storefrontId: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/), regionId: fields.id("reg") }).strict();

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  await commerceStep(req, res, { schema: CreateCartSchema, step: null }, async ({ body, customerId, publishableChannelIds, settings, scope }) => {
    const channel = settings.channelForStorefront.get(body.storefrontId);
    if (channel === undefined || !publishableChannelIds.includes(channel)) throw new CommerceStepError(404, "NOT_FOUND");
    const { result } = await createCartWorkflow(scope).run({ input: { region_id: body.regionId, sales_channel_id: channel, customer_id: customerId } });
    return { cartId: result.id };
  });
}
