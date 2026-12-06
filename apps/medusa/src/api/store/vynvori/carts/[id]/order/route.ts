/**
 * M4 S11c (ADR-0030; Root delegated go 2026-12-06): the order a completed cart became, for the cart's own customer. It lets the
 * website recover when a checkout answer was lost (a timeout after Medusa completed the cart) without trying to complete again.
 * Owner, channel and proof are checked by `commerceStep` before this runs; the order must also belong to the same customer.
 * A cart that has not become an order answers `orderId: null` (the owner may know that much about their own cart).
 * A POST because every commerce step is a bridge-proofed POST over a flat body. Read only.
 */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";
import { z } from "@medusajs/framework/zod";
import { actorFields, commerceStep } from "../../../commerce-route";

export const CartOrderSchema = z.object({ ...actorFields }).strict();
const ORDER_ID = /^order_[A-Za-z0-9]{1,64}$/;

type Query = { graph(config: { entity: string; fields: string[]; filters: Record<string, unknown> }): Promise<{ data: unknown[] }> };

/** The order id for this cart and customer, or null. Pure over the two reads, so it is tested without a container. */
export async function orderForCart(query: Query, cartId: string, customerId: string): Promise<string | null> {
  const { data: links } = await query.graph({ entity: "order_cart", fields: ["cart_id", "order_id"], filters: { cart_id: cartId } });
  const ids = (links as { cart_id?: unknown; order_id?: unknown }[]).filter(link => link?.cart_id === cartId).map(link => link.order_id);
  if (ids.length === 0) return null;
  if (ids.length !== 1 || typeof ids[0] !== "string" || !ORDER_ID.test(ids[0])) throw new Error("order link unreadable");
  const { data: [order] } = await query.graph({ entity: "order", fields: ["id", "customer_id"], filters: { id: ids[0] } });
  const row = order as { id?: unknown; customer_id?: unknown } | undefined;
  if (!row || row.id !== ids[0]) throw new Error("order unreadable");
  // An order of another customer from this customer's cart should be impossible; never reveal it if it happens.
  return row.customer_id === customerId ? ids[0] : null;
}

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  await commerceStep(req, res, { schema: CartOrderSchema, step: "order" }, async ({ cart, customerId, scope }) => {
    const orderId = await orderForCart(scope.resolve<Query>(ContainerRegistrationKeys.QUERY), cart!.id, customerId);
    return { cartId: cart!.id, orderId };
  });
}
