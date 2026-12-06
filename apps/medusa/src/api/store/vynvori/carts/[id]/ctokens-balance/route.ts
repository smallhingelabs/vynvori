/**
 * Payments P5a (ADR-0029 D4, D5, D6): what the ctokens confirmation screen shows for this cart: the customer's relics balance
 * before and after, the cart total in ctokens, and whether both caps allow it. Read on the server for the proven owner only;
 * the browser never talks to relics. A POST because every commerce step is a bridge-proofed POST over a flat body.
 * The tender closed (not registered, not a USD cart, not a Portal identity) answers TENDER_UNAVAILABLE without saying which.
 * relics' balance is its stored balance, not net of holds (P3 fact), so `after` is a preview; authorize is the real check.
 */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";
import { z } from "@medusajs/framework/zod";
import { TenderRefused } from "../../../../../../payments/tender";
import { actorFields, CommerceStepError, commerceStep } from "../../../commerce-route";
import { cartTotalCtokens, ctokensLimits, customerSpentTodayCtokens } from "../../../payments-step";

export const CtokensBalanceSchema = z.object({ ...actorFields }).strict();
const SUBJECT = /^[0-9a-f]{24}$/;

type Query = { graph(config: { entity: string; fields: string[]; filters: Record<string, unknown> }): Promise<{ data: unknown[] }> };

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  await commerceStep(req, res, { schema: CtokensBalanceSchema, step: "ctokens-balance" }, async ({ customerId, identity, cart, scope }) => {
    if (cart!.completed_at || cart!.items.length === 0) throw new CommerceStepError(409, "CART_NOT_OPEN");
    const limits = ctokensLimits();
    if (!limits || identity.issuer !== limits.portalIssuer || !SUBJECT.test(identity.subject)) throw new CommerceStepError(422, "TENDER_UNAVAILABLE");
    const query = scope.resolve<Query>(ContainerRegistrationKeys.QUERY);
    let totalCtokens: number;
    let spentToday: number;
    try {
      totalCtokens = await cartTotalCtokens(query, cart!.id);
      spentToday = await customerSpentTodayCtokens(query, customerId, new Date());
    } catch (error) {
      if (error instanceof TenderRefused) throw new CommerceStepError(error.code === "TENDER_UNAVAILABLE" ? 422 : 503, error.code);
      throw error;
    }
    const balance = await limits.client.readCtokensBalance(identity.subject);
    if (!balance.ok) throw new CommerceStepError(503, "COMMERCE_UNAVAILABLE");
    const withinCaps = totalCtokens <= limits.maxPerOrder && spentToday + totalCtokens <= limits.maxPerCustomerPerDay;
    return {
      cartId: cart!.id, totalCtokens, balanceCtokens: balance.value.balance, afterCtokens: balance.value.balance - totalCtokens,
      sufficient: balance.value.balance >= totalCtokens, withinCaps,
    };
  });
}
