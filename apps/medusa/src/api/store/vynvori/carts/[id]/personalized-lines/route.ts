/** M4 S6: add one personalized line from a signed quote (ADR-0030 D4, D5). The line is built on the server from the verified quote. */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import { z } from "@medusajs/framework/zod";
import { addPersonalizedLineWorkflow } from "../../../../../../workflows/vynvori/add-personalized-line";
import type { SignedQuote } from "../../../../../../workflows/vynvori/personalized-line-rules";
import { actorFields, CommerceStepError, commerceStep, uuidField } from "../../../commerce-route";

export const AddPersonalizedLineSchema = z.object({ ...actorFields, ownerUserId: uuidField, quote: z.string().min(2).max(16384) }).strict();

/** Parses the signed quote the BFF forwarded; its fields are trusted only after the workflow verifies the signature. */
export function parseQuote(raw: string): SignedQuote {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new CommerceStepError(422, "QUOTE_REJECTED"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CommerceStepError(422, "QUOTE_REJECTED");
  return value as SignedQuote;
}

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  await commerceStep(req, res, { schema: AddPersonalizedLineSchema, step: "personalized-lines" }, async ({ body, customerId, publishableChannelIds, cart, scope }) => {
    const quote = parseQuote(body.quote);
    const { result } = await addPersonalizedLineWorkflow(scope).run({
      input: { cartId: cart!.id, quote, customerId, ownerUserId: body.ownerUserId, publishableChannelIds },
    });
    return { cartId: result.cartId, lineId: result.lineId };
  });
}
