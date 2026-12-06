/**
 * M4 S6: the one request path every personalized-checkout Store route shares (ADR-0030; founder grant 2026-12-06).
 * Order of checks, all before any write:
 * 1. JSON only; the URL must be exactly the canonical step path (no query, no alternate spelling).
 * 2. Settings registered (sandbox marker and every value valid), else 503.
 * 3. Strict body schema: flat strings only, so the bridge proof signs every field the step uses. Nothing else is read.
 * 4. Private bridge: proof over path + body, customer bearer, central identity and customer binding (ADR-0013).
 * 5. Publishable-key channels; for a cart step, the cart must belong to the proven customer and sell in one of those channels.
 * The step then builds every Medusa input on the server. Errors are fixed codes with no detail about which check failed.
 */
import { randomUUID } from "node:crypto";
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";
import { z } from "@medusajs/framework/zod";
import { PrivateBridgeError, type privateMedusaBridge } from "../../../auth/private-bridge";
import { CentralIdentityError } from "../../../auth/central-identity";
import { loadCartSnapshot } from "../../../workflows/vynvori/add-personalized-line";
import { resolvePersonalizationSettings, type PersonalizationSettings } from "../../../workflows/vynvori/personalization-settings";
import type { CartSnapshot } from "../../../workflows/vynvori/personalized-line-rules";

const ID = /^[A-Za-z0-9_-]{1,256}$/;
const text = (max: number) => z.string().min(1).max(max).refine(value => !/[\x00-\x1f\x7f]/.test(value) && value.trim() === value);
export const actorFields = { authIdentityId: z.string().regex(ID), customerId: z.string().regex(ID) };
export const uuidField = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
export const medusaId = (prefix: string) => z.string().regex(new RegExp(`^${prefix}_[A-Za-z0-9]{1,64}$`));
export const fields = { text, id: medusaId };

export type StepError = Readonly<{ status: number; code: string }>;
export class CommerceStepError extends Error { constructor(readonly status: number, readonly code: string) { super(code); this.name = "CommerceStepError"; } }
const notFound = () => new CommerceStepError(404, "NOT_FOUND");

/** Maps any failure to a fixed status and code. Medusa workflow errors keep their message, which S6 code sets to fixed strings. */
export function stepError(error: unknown): StepError {
  if (error instanceof CommerceStepError) return { status: error.status, code: error.code };
  if (error instanceof PrivateBridgeError) return { status: error.status, code: error.code };
  if (error instanceof CentralIdentityError) return error.code === "reauth_required" ? { status: 401, code: "BRIDGE_REAUTH_REQUIRED" } : { status: 403, code: "BRIDGE_FORBIDDEN" };
  const message = error instanceof Error ? error.message : "";
  if (message === "Quote rejected") return { status: 422, code: "QUOTE_REJECTED" };
  if (message === "Personalized line conflict") return { status: 409, code: "LINE_CONFLICT" };
  if (message === "Cart is not open") return { status: 409, code: "CART_NOT_OPEN" };
  if (message === "Cart cannot be completed") return { status: 422, code: "CART_NOT_COMPLETABLE" };
  if (message === "Cart total changed") return { status: 409, code: "TOTAL_CHANGED" };
  if (message === "Personalized checkout is not available") return { status: 503, code: "COMMERCE_UNAVAILABLE" };
  const type = (error as { type?: unknown } | null)?.type;
  if (type === "invalid_data" || type === "not_allowed" || type === "not_found" || type === "conflict") return { status: 422, code: "COMMERCE_STEP_REFUSED" };
  return { status: 503, code: "COMMERCE_UNAVAILABLE" };
}

export type StepContext<B> = Readonly<{
  body: B; customerId: string; identity: Readonly<{ issuer: string; subject: string }>; publishableChannelIds: readonly string[]; settings: PersonalizationSettings; cart: CartSnapshot | null; scope: MedusaRequest["scope"];
}>;

type Query = { graph(config: { entity: string; fields: string[]; filters: Record<string, unknown> }): Promise<{ data: unknown[] }> };

export async function commerceStep<S extends z.ZodTypeAny>(
  req: MedusaRequest, res: MedusaResponse, options: Readonly<{ schema: S; step: string | null }>,
  work: (context: StepContext<z.infer<S>>) => Promise<Record<string, unknown>>,
) {
  res.setHeader("Cache-Control", "no-store"); res.setHeader("Referrer-Policy", "no-referrer");
  try {
    if (!req.is("application/json")) throw new CommerceStepError(415, "INVALID_REQUEST");
    const cartId = options.step === null ? null : (req.params as Record<string, string | undefined>).id;
    if (cartId !== null && (typeof cartId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(cartId))) throw notFound();
    const path = cartId === null ? "/store/vynvori/carts" : `/store/vynvori/carts/${cartId}/${options.step}`;
    if (req.originalUrl !== path) throw notFound();
    let settings: PersonalizationSettings;
    try { settings = resolvePersonalizationSettings(req.scope); } catch { throw new CommerceStepError(503, "COMMERCE_UNAVAILABLE"); }
    const parsed = options.schema.safeParse(req.body);
    if (!parsed.success) throw new CommerceStepError(400, "INVALID_REQUEST");
    const body = parsed.data as z.infer<S> & Record<string, string>;
    const bridge = req.scope.resolve<ReturnType<typeof privateMedusaBridge> | undefined>("vynvoriTcmBridge", { allowUnregistered: true });
    if (!bridge) throw new CommerceStepError(503, "COMMERCE_UNAVAILABLE");
    const actor = await bridge.commerceActor({ authorization: req.get("authorization"), origin: req.get("origin"), cookie: req.get("cookie"),
      proof: req.get("x-vynvori-bridge"), customerBearer: req.get("x-vynvori-customer-bearer") }, path, body);
    const channels = (req as unknown as { publishable_key_context?: { sales_channel_ids?: unknown } }).publishable_key_context?.sales_channel_ids;
    if (!Array.isArray(channels) || channels.length === 0 || !channels.every(id => typeof id === "string")) throw notFound();
    let cart: CartSnapshot | null = null;
    if (cartId !== null) {
      cart = await loadCartSnapshot(req.scope.resolve<Query>(ContainerRegistrationKeys.QUERY), cartId).catch(() => { throw notFound(); });
      if (cart.customer_id !== actor.customerId || cart.sales_channel_id === null || !channels.includes(cart.sales_channel_id)) throw notFound();
    }
    // No post-write identity re-check: the identity was verified live with the central authority just above, and a re-check after
    // a committed write would only turn a done step into an ambiguous 401.
    const result = await work({ body, customerId: actor.customerId, identity: { issuer: actor.issuer, subject: actor.subject }, publishableChannelIds: channels as string[], settings, cart, scope: req.scope });
    res.status(200).json(result);
  } catch (error) {
    const { status, code } = stepError(error);
    res.status(status).json({ error: { code, message: "Commerce request could not be completed.", correlationId: randomUUID() } });
  }
}
