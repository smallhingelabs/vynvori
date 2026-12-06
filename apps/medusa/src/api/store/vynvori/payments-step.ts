/**
 * Payments P5a (ADR-0029 D1, D4, D5): server reads the payment steps share. Every value comes from Medusa or relics on the
 * server; nothing here reads the request beyond the step's own validated body.
 */
import { RelicsClient } from "../../../modules/ctokens/relics-client";
import { toCtokens } from "../../../modules/ctokens/service";
import { ctokensCapWindowStart } from "../../../payments/config";
import { CTOKENS_PROVIDER_ID, CTOKENS_PROVIDER_REGISTRATION_ID, paymentProviderRegistrations } from "../../../payments/providers";
import { spentTodayCtokens, TenderRefused } from "../../../payments/tender";

type Query = { graph(config: { entity: string; fields: string[]; filters: Record<string, unknown> }): Promise<{ data: unknown[] }> };

/**
 * ctokens captured on this customer's orders since the start of the current cap window (UTC day). Orders are pre-filtered a day
 * wide, so an order created just before midnight whose payment was captured after it still counts; the capture time decides.
 */
export async function customerSpentTodayCtokens(query: Query, customerId: string, now: Date): Promise<number> {
  const windowStart = ctokensCapWindowStart(now);
  const { data } = await query.graph({
    entity: "order",
    fields: ["id", "payment_collections.payments.provider_id", "payment_collections.payments.amount", "payment_collections.payments.captured_at"],
    filters: { customer_id: customerId, created_at: { $gte: new Date(windowStart.getTime() - 86_400_000).toISOString() } },
  });
  return spentTodayCtokens(data, windowStart);
}

type Locks = { execute<T>(keys: string | string[], job: () => Promise<T>, args?: { timeout?: number }): Promise<T> };

/**
 * The ctokens caps again at completion (security review P5a HIGH 1). The session snapshot of spent-today is taken when the session
 * opens, so two carts opened before either captured would each pass it. Completion of a cart that holds a ctokens session runs
 * under one lock per customer, and re-reads Medusa's own captures just before authorize (which captures): spent + this cart
 * must fit the daily cap, and this cart the per-order cap. Anything unreadable or a closed tender refuses.
 */
export async function withCtokensCapAtCompletion<T>(query: Query, locks: Locks, cartId: string, customerId: string, timeoutSeconds: number,
  caps: Readonly<{ maxPerOrder: number; maxPerCustomerPerDay: number }> | undefined, complete: () => Promise<T>): Promise<T> {
  const { data: [row] } = await query.graph({ entity: "cart", fields: ["id", "payment_collection.payment_sessions.provider_id"], filters: { id: cartId } });
  const sessions = ((row as { payment_collection?: { payment_sessions?: { provider_id?: unknown }[] } | null } | undefined)?.payment_collection?.payment_sessions ?? []);
  if (!sessions.some(session => session.provider_id === CTOKENS_PROVIDER_ID)) return complete();
  return locks.execute(`vynvori:ctokens-cap:${customerId}`, async () => {
    if (!caps) throw new TenderRefused("TENDER_UNAVAILABLE");
    const limits = caps;
    const total = await cartTotalCtokens(query, cartId);
    const spent = await customerSpentTodayCtokens(query, customerId, new Date());
    if (total > limits.maxPerOrder || spent + total > limits.maxPerCustomerPerDay) throw new TenderRefused("TENDER_UNAVAILABLE");
    return complete();
  }, { timeout: timeoutSeconds });
}

/** The cart's total in ctokens, for a USD cart only (D6). Anything else refuses the tender. */
export async function cartTotalCtokens(query: Query, cartId: string): Promise<number> {
  const { data: [row] } = await query.graph({ entity: "cart", fields: ["id", "currency_code", "total"], filters: { id: cartId } });
  const cart = row as { currency_code?: unknown; total?: unknown } | undefined;
  if (!cart || cart.currency_code !== "usd") throw new TenderRefused("TENDER_UNAVAILABLE");
  const ctokens = toCtokens(cart.total);
  if (ctokens === undefined) throw new TenderRefused("TENDER_UNAVAILABLE");
  return ctokens;
}

export type CtokensLimits = Readonly<{ client: RelicsClient; maxPerOrder: number; maxPerCustomerPerDay: number; portalIssuer: string }>;

/**
 * The ctokens tender exactly as this Medusa registered it: the same gate as the provider (sandbox marker, full configuration,
 * Portal bridge). Closed returns undefined, so a route can refuse without naming why.
 */
export function ctokensLimits(env: Readonly<Record<string, string | undefined>> = process.env): CtokensLimits | undefined {
  const registration = paymentProviderRegistrations(env).find(entry => entry.id === CTOKENS_PROVIDER_REGISTRATION_ID);
  if (!registration) return undefined;
  const options = registration.options as { relics: ConstructorParameters<typeof RelicsClient>[0]; maxPerOrder: number; maxPerCustomerPerDay: number; portalIssuer: string };
  return Object.freeze({ client: new RelicsClient(options.relics), maxPerOrder: options.maxPerOrder, maxPerCustomerPerDay: options.maxPerCustomerPerDay, portalIssuer: options.portalIssuer });
}
