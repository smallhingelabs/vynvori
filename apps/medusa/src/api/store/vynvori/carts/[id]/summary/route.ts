/**
 * M4 S11b-2 (ADR-0030 D15; Root grant 2026-12-06 19:09Z): the cart's own totals, so the website can show the customer the total
 * Medusa will charge and send that confirmed total back at checkout (S11c). Read through the same bridge-proofed path as every S6
 * step (ownership, channel and proof are checked by `commerceStep` before this runs).
 *
 * Only figures and ids leave Medusa: the currency, the item, delivery, tax and grand totals in minor units (read from Medusa's raw
 * decimal values, as the S11c completion check reads them), and each line's id with the quote id it carries (null for a line that
 * is not personalized). No address, customer, provider or payment data. A total that does not read cleanly is UNAVAILABLE, never
 * a guess.
 */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";
import { z } from "@medusajs/framework/zod";
import { amountMinor } from "../../../../../../workflows/vynvori/commerce-guards";
import { actorFields, CommerceStepError, commerceStep } from "../../../commerce-route";

export const CartSummarySchema = z.object({ ...actorFields }).strict();
/** Technical bound: the website's bag holds at most 50 lines; a cart over this is refused rather than truncated. */
export const MAX_SUMMARY_LINES = 50;
const LINE_ID = /^cali_[A-Za-z0-9]{1,64}$/;
const QUOTE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CURRENCY = /^[a-z]{3}$/;

export const SUMMARY_FIELDS = [
  "id", "currency_code", "completed_at",
  "total", "raw_total", "item_total", "raw_item_total", "shipping_total", "raw_shipping_total", "tax_total", "raw_tax_total",
  "items.id", "items.metadata",
];

export type CartSummaryView = Readonly<{
  cartId: string; currencyCode: string; itemTotalMinor: number; shippingTotalMinor: number; taxTotalMinor: number; totalMinor: number;
  lines: readonly Readonly<{ lineId: string; quoteId: string | null }>[];
}>;

/** Maps Medusa's cart (as Query returns it with SUMMARY_FIELDS) to the minimal view. Pure; throws UNAVAILABLE on anything unreadable. */
export function cartSummaryView(cart: unknown): CartSummaryView {
  const unavailable = () => new CommerceStepError(503, "COMMERCE_UNAVAILABLE");
  if (!cart || typeof cart !== "object") throw unavailable();
  const row = cart as Record<string, unknown>;
  const currency = row.currency_code;
  if (typeof row.id !== "string" || typeof currency !== "string" || !CURRENCY.test(currency)) throw unavailable();
  const figure = (name: string) => {
    const minor = amountMinor(row[`raw_${name}`], row[name], currency);
    if (minor === null || !Number.isSafeInteger(minor) || minor < 0) throw unavailable();
    return minor;
  };
  const items = row.items ?? [];
  if (!Array.isArray(items) || items.length > MAX_SUMMARY_LINES) throw unavailable();
  const lines = items.map(item => {
    const line = item && typeof item === "object" ? item as Record<string, unknown> : null;
    if (!line || typeof line.id !== "string" || !LINE_ID.test(line.id)) throw unavailable();
    const metadata = line.metadata && typeof line.metadata === "object" ? line.metadata as Record<string, unknown> : null;
    const quoteId = metadata?.vynvori === "personalized-line.v1" && typeof metadata.quoteId === "string" && QUOTE_ID.test(metadata.quoteId) ? metadata.quoteId : null;
    return Object.freeze({ lineId: line.id, quoteId });
  }).sort((a, b) => (a.lineId < b.lineId ? -1 : a.lineId > b.lineId ? 1 : 0));
  return Object.freeze({
    cartId: row.id, currencyCode: currency,
    itemTotalMinor: figure("item_total"), shippingTotalMinor: figure("shipping_total"), taxTotalMinor: figure("tax_total"), totalMinor: figure("total"),
    lines: Object.freeze(lines),
  });
}

type Query = { graph(config: { entity: string; fields: string[]; filters: Record<string, unknown> }): Promise<{ data: unknown[] }> };

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  await commerceStep(req, res, { schema: CartSummarySchema, step: "summary" }, async ({ cart, scope }) => {
    if (cart!.completed_at) throw new CommerceStepError(409, "CART_NOT_OPEN");
    const { data } = await scope.resolve<Query>(ContainerRegistrationKeys.QUERY).graph({ entity: "cart", fields: SUMMARY_FIELDS, filters: { id: cart!.id } });
    if (data.length !== 1) throw new CommerceStepError(503, "COMMERCE_UNAVAILABLE");
    const view = cartSummaryView(data[0]);
    if (view.cartId !== cart!.id) throw new CommerceStepError(503, "COMMERCE_UNAVAILABLE");
    return { ...view };
  });
}
