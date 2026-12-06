/**
 * M4 S6 + Payments P5a (ADR-0029 D1, D4, D5): open the cart's payment session for the tender the customer picked.
 * The browser names only a tender from the closed set; the route maps it to the provider and builds the provider's input on
 * the server (brand from the cart's sales channel, Portal identity from the live-verified bridge, ctokens spent today from
 * Medusa's own payments). Medusa 2.23.1 deep-merges session data (payments fact pay.session_data_deep_merge), so no browser
 * value is ever passed through. Whether the region offers the provider is Medusa's own region check.
 * `sandbox` is the M4 sandbox's system provider (ADR-0030 D7): it exists only while the sandbox settings say so.
 */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";
import { z } from "@medusajs/framework/zod";
import { createPaymentCollectionForCartWorkflow, createPaymentSessionsWorkflow } from "@medusajs/medusa/core-flows";
import { brandForChannel, PROVIDER_FOR_TENDER, sessionData, type Tender, TenderRefused } from "../../../../../../payments/tender";
import { actorFields, CommerceStepError, commerceStep } from "../../../commerce-route";
import { customerSpentTodayCtokens } from "../../../payments-step";

export const SANDBOX_TENDER = "sandbox";
const SANDBOX_PROVIDER_ID = "pp_system_default";
export const PaymentSessionSchema = z.object({ ...actorFields, tender: z.enum(["card", "ctokens", SANDBOX_TENDER]) }).strict();

/** `sandbox` (the system provider, which takes no money) only on the commerce sandbox; the settings are server-registered. */
export function assertTenderAllowed(tender: string, sandbox: boolean): void {
  if (tender === SANDBOX_TENDER && sandbox !== true) throw new CommerceStepError(422, "TENDER_UNAVAILABLE");
}

type Query = { graph(config: { entity: string; fields: string[]; filters: Record<string, unknown> }): Promise<{ data: unknown[] }> };

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  await commerceStep(req, res, { schema: PaymentSessionSchema, step: "payment-session" }, async ({ body, customerId, identity, settings, cart, scope }) => {
    if (cart!.completed_at || cart!.items.length === 0) throw new CommerceStepError(409, "CART_NOT_OPEN");
    assertTenderAllowed(body.tender, settings.sandbox);
    const query = scope.resolve<Query>(ContainerRegistrationKeys.QUERY);
    const collectionOf = async () => ((await query.graph({ entity: "cart", fields: ["payment_collection.id"], filters: { id: cart!.id } })).data[0] as { payment_collection?: { id?: string } | null } | undefined)?.payment_collection?.id;
    let collectionId = await collectionOf();
    if (!collectionId) {
      await createPaymentCollectionForCartWorkflow(scope).run({ input: { cart_id: cart!.id } });
      collectionId = await collectionOf();
    }
    if (!collectionId) throw new CommerceStepError(503, "COMMERCE_UNAVAILABLE");
    let providerId = SANDBOX_PROVIDER_ID;
    let data: Record<string, unknown> = {};
    if (body.tender !== SANDBOX_TENDER) {
      const tender = body.tender as Tender;
      try {
        const brand = brandForChannel(settings.channelForStorefront, cart!.sales_channel_id);
        const spent = tender === "ctokens" ? await customerSpentTodayCtokens(query, customerId, new Date()) : 0;
        data = sessionData({ tender, brand, cartId: cart!.id, paymentCollectionId: collectionId, identity, spentTodayCtokens: spent });
      } catch (error) {
        if (error instanceof TenderRefused) throw new CommerceStepError(error.code === "TENDER_UNAVAILABLE" ? 422 : 503, error.code);
        throw error;
      }
      providerId = PROVIDER_FOR_TENDER[tender];
    }
    const { result: session } = await createPaymentSessionsWorkflow(scope).run({ input: { payment_collection_id: collectionId, provider_id: providerId, customer_id: customerId, data } });
    // Card is confirmed in the browser with Stripe.js, which needs the intent's client secret. It goes only to the proven owner.
    const clientSecret = body.tender === "card" ? (session as { data?: { client_secret?: unknown } }).data?.client_secret : undefined;
    if (body.tender === "card" && (typeof clientSecret !== "string" || !/^pi_[A-Za-z0-9]+_secret_[A-Za-z0-9]+$/.test(clientSecret))) throw new CommerceStepError(503, "COMMERCE_UNAVAILABLE");
    return { cartId: cart!.id, paymentCollectionId: collectionId, tender: body.tender, ...(clientSecret ? { cardClientSecret: clientSecret } : {}) };
  });
}
