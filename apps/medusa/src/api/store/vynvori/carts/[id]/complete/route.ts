/**
 * M4 S6: complete the cart. The signed quotes ride beside the cart id to the completion `validate` hook, which re-checks every
 * line under the stock completion lock before payment authorization (ADR-0030 D5, D7).
 */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import { z } from "@medusajs/framework/zod";
import { completeCartWorkflow } from "@medusajs/medusa/core-flows";
import { actorFields, CommerceStepError, commerceStep, uuidField } from "../../../commerce-route";

export const CompleteSchema = z.object({ ...actorFields, ownerUserId: uuidField, quotes: z.string().min(2).max(131072) }).strict();

export function parseQuotes(raw: string): unknown[] {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new CommerceStepError(422, "CART_NOT_COMPLETABLE"); }
  if (!Array.isArray(value) || value.length === 0 || value.length > 50 || !value.every(item => item && typeof item === "object" && !Array.isArray(item)))
    throw new CommerceStepError(422, "CART_NOT_COMPLETABLE");
  return value;
}

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  await commerceStep(req, res, { schema: CompleteSchema, step: "complete" }, async ({ body, customerId, publishableChannelIds, cart, scope }) => {
    const quotes = parseQuotes(body.quotes);
    const { result } = await completeCartWorkflow(scope).run({
      input: { id: cart!.id, vynvori: { quotes, customerId, ownerUserId: body.ownerUserId, publishableChannelIds } } as { id: string },
    });
    return { orderId: result.id };
  });
}
