/** M4 S6: set the shipping address and one shipping option. Only the validated fields below reach Medusa. */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import { z } from "@medusajs/framework/zod";
import { addShippingMethodToCartWorkflow, updateCartWorkflow } from "@medusajs/medusa/core-flows";
import { actorFields, CommerceStepError, commerceStep, fields } from "../../../commerce-route";

export const ShippingSchema = z.object({
  ...actorFields, shippingOptionId: fields.id("so"),
  firstName: fields.text(200), lastName: fields.text(200), address1: fields.text(200), address2: fields.text(200).optional(),
  city: fields.text(200), province: fields.text(200).optional(), postalCode: fields.text(32), countryCode: z.string().regex(/^[a-z]{2}$/),
  phone: fields.text(40).optional(),
}).strict();

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  await commerceStep(req, res, { schema: ShippingSchema, step: "shipping" }, async ({ body, cart, scope }) => {
    if (cart!.completed_at) throw new CommerceStepError(409, "CART_NOT_OPEN");
    const shipping_address = {
      first_name: body.firstName, last_name: body.lastName, address_1: body.address1, city: body.city, postal_code: body.postalCode, country_code: body.countryCode,
      ...(body.address2 ? { address_2: body.address2 } : {}), ...(body.province ? { province: body.province } : {}), ...(body.phone ? { phone: body.phone } : {}),
    };
    await updateCartWorkflow(scope).run({ input: { id: cart!.id, shipping_address } });
    await addShippingMethodToCartWorkflow(scope).run({ input: { cart_id: cart!.id, options: [{ id: body.shippingOptionId }] } });
    return { cartId: cart!.id };
  });
}
