/**
 * M4 S6: complete the cart. The signed quotes ride beside the cart id to the completion `validate` hook, which re-checks every
 * line under the stock completion lock before payment authorization (ADR-0030 D5, D7). M4 S11c: the total the customer confirmed
 * rides the same way and must equal the locked cart's total, else TOTAL_CHANGED and nothing is authorized.
 */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import { z } from "@medusajs/framework/zod";
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils";
import { completeCartWorkflow } from "@medusajs/medusa/core-flows";
import { TenderRefused } from "../../../../../../payments/tender";
import { actorFields, CommerceStepError, commerceStep, uuidField } from "../../../commerce-route";
import { ctokensLimits, withCtokensCapAtCompletion } from "../../../payments-step";

/** M4 S11c: `expectedTotalMinor` and `currencyCode` are the total the customer confirmed; flat strings so the bridge proof signs them. */
export const CompleteSchema = z.object({
  ...actorFields, ownerUserId: uuidField, quotes: z.string().min(2).max(131072),
  expectedTotalMinor: z.string().regex(/^(0|[1-9][0-9]{0,14})$/), currencyCode: z.string().regex(/^[a-z]{3}$/),
}).strict();

export function parseQuotes(raw: string): unknown[] {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new CommerceStepError(422, "CART_NOT_COMPLETABLE"); }
  if (!Array.isArray(value) || value.length === 0 || value.length > 50 || !value.every(item => item && typeof item === "object" && !Array.isArray(item)))
    throw new CommerceStepError(422, "CART_NOT_COMPLETABLE");
  return value;
}

type Query = Parameters<typeof withCtokensCapAtCompletion>[0];
type Locks = Parameters<typeof withCtokensCapAtCompletion>[1];

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  await commerceStep(req, res, { schema: CompleteSchema, step: "complete" }, async ({ body, customerId, publishableChannelIds, settings, cart, scope }) => {
    const quotes = parseQuotes(body.quotes);
    const complete = async () => (await completeCartWorkflow(scope).run({
      input: { id: cart!.id, vynvori: { quotes, customerId, ownerUserId: body.ownerUserId, publishableChannelIds,
        expectedTotalMinor: Number(body.expectedTotalMinor), currencyCode: body.currencyCode } } as { id: string },
    })).result;
    // Payments P5a (ADR-0029 D4): a ctokens cart completes under the per-customer cap lock, with the caps re-read from Medusa.
    try {
      const result = await withCtokensCapAtCompletion(scope.resolve<Query>(ContainerRegistrationKeys.QUERY), scope.resolve<Locks>(Modules.LOCKING), cart!.id, customerId,
        settings.lockTimeoutSeconds, ctokensLimits(), complete);
      return { orderId: result.id };
    } catch (error) {
      if (error instanceof TenderRefused) throw new CommerceStepError(error.code === "TENDER_UNAVAILABLE" ? 422 : 503, error.code);
      throw error;
    }
  });
}
