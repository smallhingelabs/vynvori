/**
 * M4 S11b (ADR-0030 D15; Root grant 2026-12-06): the delivery options this owner's open cart can use, so the website can offer
 * a choice and the payment step can set one. Read through the same bridge-proofed path as every S6 step (ownership, channel and
 * proof are checked by `commerceStep` before this runs). A POST because every commerce step is a bridge-proofed POST over a flat body.
 *
 * Only what the customer needs to choose leaves Medusa: the option id, its name, its flat amount in minor units of the cart's
 * currency, and whether the cart's stock can ship from that option's location. Provider ids, provider data, rules, zones and
 * locations are dropped. Amounts come only from Medusa (the founder's seed file sets them); nothing here prices anything.
 * An option that is not flat-priced, or whose fields do not read cleanly, is left out rather than guessed (D15: no carrier rate).
 */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import { z } from "@medusajs/framework/zod";
import { listShippingOptionsForCartWorkflow } from "@medusajs/medusa/core-flows";
import { majorToMinor } from "../../../../../../commerce/commerce-quote-core";
import { actorFields, CommerceStepError, commerceStep } from "../../../commerce-route";

export const ShippingOptionsSchema = z.object({ ...actorFields }).strict();
/** Technical bound only: more options than this is a misconfigured store, answered as unavailable rather than truncated. */
export const MAX_SHIPPING_OPTIONS = 20;
const OPTION_ID = /^so_[A-Za-z0-9]{1,64}$/;
const NAME_MAX = 200;

export type ShippingOptionView = Readonly<{ id: string; name: string; amountMinor: number; insufficientInventory: boolean }>;

function cleanName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  return name.length > 0 && name.length <= NAME_MAX && !/[\x00-\x1f\x7f]/.test(name) ? name : null;
}

/**
 * Maps Medusa's options to the minimal view. Pure, so it is tested without a container. Throws UNAVAILABLE when the list itself
 * is not a list or is over the bound; drops any single option that is not flat-priced or does not read cleanly. Sorted by amount,
 * then id, so the order never depends on the database.
 */
export function shippingOptionViews(options: unknown, currency: string): ShippingOptionView[] {
  if (!Array.isArray(options) || options.length > MAX_SHIPPING_OPTIONS) throw new CommerceStepError(503, "COMMERCE_UNAVAILABLE");
  const seen = new Set<string>(), out: ShippingOptionView[] = [];
  for (const option of options as unknown[]) {
    if (!option || typeof option !== "object") continue;
    const row = option as Record<string, unknown>;
    if (typeof row.id !== "string" || !OPTION_ID.test(row.id) || seen.has(row.id) || row.price_type !== "flat") continue;
    const name = cleanName(row.name);
    if (name === null || (typeof row.amount !== "number" && typeof row.amount !== "string")) continue;
    if (typeof row.amount === "number" && !Number.isFinite(row.amount)) continue;
    let amountMinor: number;
    try { amountMinor = majorToMinor(row.amount, currency); } catch { continue; }
    if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) continue;
    seen.add(row.id);
    out.push(Object.freeze({ id: row.id, name, amountMinor, insufficientInventory: row.insufficient_inventory === true }));
  }
  return out.sort((a, b) => a.amountMinor - b.amountMinor || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  await commerceStep(req, res, { schema: ShippingOptionsSchema, step: "shipping-options" }, async ({ cart, scope }) => {
    if (cart!.completed_at) throw new CommerceStepError(409, "CART_NOT_OPEN");
    const currency = cart!.currency_code;
    const { result } = await listShippingOptionsForCartWorkflow(scope).run({ input: { cart_id: cart!.id, is_return: false, enabled_in_store: true } });
    return { cartId: cart!.id, currencyCode: currency, shippingOptions: shippingOptionViews(result, currency) };
  });
}
