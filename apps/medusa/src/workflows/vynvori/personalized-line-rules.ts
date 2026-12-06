/**
 * M4 S6 personalization rules (ADR-0030 D4, D5, D6, D7). Pure functions, no I/O: the add-line workflow and the cart-completion
 * hook call them with data they have already loaded, and the unit tests call them directly.
 *
 * Security model:
 * - A quote is trusted only after `verifyQuote` (the byte-identical core, D17): signature, content hash, clock, invariants.
 * - Binding comes from the AUTHENTICATED context, never from the request: the private bridge proves which customer is asking
 *   and which Vynvori owner that customer maps to; the deploy's own channel map says which sales channel a brand sells in.
 * - Every rejection of a tampered, expired, foreign-owner, foreign-brand, foreign-channel or foreign-cart attempt is the SAME
 *   error (`QUOTE_REJECTED`), so a caller cannot probe which check failed. Only a cart that cannot take a line (completed, or
 *   a conflicting line for the quote) is distinct, and neither reveals another user's data.
 * - The line is built here, from the verified quote only: variant, quantity 1, the server unit price (the one conversion in the
 *   core), and the personalization metadata. Nothing from the browser reaches it.
 */
import { majorToMinor, minorToMajor, personalizationKey, verifyQuote, type QuoteKeyRing, type QuoteSignature, type QuoteSignedFields } from "../../commerce/commerce-quote-core";

export type SignedQuote = QuoteSignedFields & QuoteSignature;

export type CartLine = Readonly<{
  id: string; variant_id: string | null; quantity: number | string; unit_price: number | string; is_custom_price?: boolean | null;
  metadata?: Record<string, unknown> | null; adjustments?: readonly unknown[] | null;
}>;
export type CartSnapshot = Readonly<{
  id: string; customer_id: string | null; sales_channel_id: string | null; region_id: string | null; currency_code: string;
  completed_at?: string | Date | null; items: readonly CartLine[];
  promotions?: readonly unknown[] | null; shipping_methods?: readonly Readonly<{ adjustments?: readonly unknown[] | null }>[] | null;
}>;

/** Who is asking, as the private bridge proved it, plus this deployment's own configuration. */
export type PersonalizationContext = Readonly<{
  /** The Medusa customer the bridge authenticated (ADR-0013). */
  customerId: string;
  /** The Vynvori profile id the BFF bound to that customer (commerce actor mapping); the quote owner must equal it. */
  ownerUserId: string;
  /** Sales channels of the publishable key the request came through (Medusa's publishable-key context). */
  publishableChannelIds: readonly string[];
  /** This deployment's brand-to-sales-channel map (typed configuration; no default). */
  channelForStorefront: ReadonlyMap<string, string>;
  /** True only when the Medusa side is marked sandbox (D14); gates `sandbox_quote_only`. */
  sandbox: boolean;
  keyRing: QuoteKeyRing;
  now: Date;
}>;

export type PersonalizedLineMetadata = Readonly<{
  vynvori: "personalized-line.v1"; quoteId: string; personalizationKey: string; compositionVersionId: string; sceneSha256: string; storefrontId: string;
}>;
export type PersonalizedLineInput = Readonly<{ variant_id: string; quantity: 1; unit_price: string; metadata: PersonalizedLineMetadata }>;

export type PersonalizationErrorCode = "QUOTE_REJECTED" | "CART_NOT_OPEN" | "LINE_CONFLICT" | "CART_NOT_COMPLETABLE";
export class PersonalizationError extends Error {
  constructor(readonly code: PersonalizationErrorCode) { super(code); this.name = "PersonalizationError"; }
}
const reject = (): never => { throw new PersonalizationError("QUOTE_REJECTED"); };

/** The exact metadata a personalized line carries (contracts' PersonalizedLineMetadataV1, hand-copied: Medusa is CommonJS). */
export function lineMetadataFor(quote: SignedQuote): PersonalizedLineMetadata {
  return Object.freeze({
    vynvori: "personalized-line.v1", quoteId: quote.quoteId, personalizationKey: personalizationKey(quote.quoteId),
    compositionVersionId: quote.compositionVersionId, sceneSha256: quote.sceneSha256, storefrontId: quote.storefrontId,
  });
}

const sameMetadata = (actual: unknown, expected: PersonalizedLineMetadata) => {
  if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
  const record = actual as Record<string, unknown>, keys = Object.keys(expected) as (keyof PersonalizedLineMetadata)[];
  return Object.keys(record).length === keys.length && keys.every(key => record[key] === expected[key]);
};
function majorToMinorSafe(value: number | string, currency: string): number | null {
  try { return majorToMinor(typeof value === "number" ? value : String(value), currency); } catch { return null; }
}

/**
 * Verifies the quote and binds it to the authenticated context and this cart. Throws QUOTE_REJECTED for every mismatch.
 * The completion re-check runs the same binding.
 */
export function assertQuoteBinds(quote: SignedQuote, cart: CartSnapshot, context: PersonalizationContext): void {
  let ok = false;
  try { ok = verifyQuote(quote, context.keyRing, context.now).ok; } catch { ok = false; }
  if (!ok) reject();
  const channel = context.channelForStorefront.get(quote.storefrontId);
  if (quote.ownerUserId !== context.ownerUserId) reject();
  if (cart.customer_id === null || cart.customer_id !== context.customerId) reject();
  if (channel === undefined || quote.medusaSalesChannelId !== channel || cart.sales_channel_id !== channel || !context.publishableChannelIds.includes(channel)) reject();
  if (cart.region_id !== quote.medusaRegionId || cart.currency_code !== quote.currency) reject();
  if (quote.profileStatus === "sandbox_quote_only" && context.sandbox !== true) reject();
  if (quote.profileStatus !== "sandbox_quote_only" && quote.profileStatus !== "approved") reject();
}

export type AddPlan = Readonly<{ kind: "exists"; lineId: string }> | Readonly<{ kind: "add"; item: PersonalizedLineInput }>;

/**
 * Decides what the add-line workflow does, under the cart lock. An existing line for the same quote (same personalization key,
 * variant, quantity 1, server price and exact metadata) is an idempotent re-add: nothing is added (fact 3 would otherwise merge
 * it into quantity 2). Any other line carrying that key is a conflict and is never "fixed" here.
 */
export function planPersonalizedAdd(quote: SignedQuote, cart: CartSnapshot, context: PersonalizationContext): AddPlan {
  if (cart.completed_at) throw new PersonalizationError("CART_NOT_OPEN");
  assertQuoteBinds(quote, cart, context);
  const metadata = lineMetadataFor(quote), unitPrice = minorToMajor(quote.unitPriceMinor, quote.currency);
  const claiming = cart.items.filter(line => line.metadata && (line.metadata as Record<string, unknown>).personalizationKey === metadata.personalizationKey);
  if (claiming.length > 1) throw new PersonalizationError("LINE_CONFLICT");
  if (claiming.length === 1) {
    const line = claiming[0]!;
    if (line.variant_id === quote.medusaVariantId && Number(line.quantity) === 1 && line.is_custom_price === true
      && majorToMinorSafe(line.unit_price, quote.currency) === quote.unitPriceMinor && sameMetadata(line.metadata, metadata)) return { kind: "exists", lineId: line.id };
    throw new PersonalizationError("LINE_CONFLICT");
  }
  return { kind: "add", item: Object.freeze({ variant_id: quote.medusaVariantId, quantity: 1, unit_price: unitPrice, metadata }) };
}

/**
 * Cart-completion re-check (the `validate` hook). The cart may complete only if EVERY line is a personalized line backed by
 * exactly one of the supplied quotes, each quote still verifies and binds (signature, expiry, owner, brand, channel, region,
 * currency, sandbox), and the line matches its quote exactly: variant, quantity 1, custom server price equal to the quote,
 * metadata. A stock line, forged metadata, a repeated or extra quote, any promotion or adjustment, or an empty cart refuses it.
 */
export function assertCartCompletable(cart: CartSnapshot, quotes: readonly SignedQuote[], context: PersonalizationContext): void {
  const fail = (): never => { throw new PersonalizationError("CART_NOT_COMPLETABLE"); };
  if (cart.completed_at || cart.items.length === 0 || !Array.isArray(quotes) || quotes.length !== cart.items.length) fail();
  // The quote is the whole price: no promotion and no line or shipping adjustment may change what the customer pays for a
  // personalized line (S6 security review, MEDIUM-1). Promotions for personalized goods would need their own founder decision.
  if ((cart.promotions ?? []).length > 0 || cart.items.some(line => (line.adjustments ?? []).length > 0)
    || (cart.shipping_methods ?? []).some(method => (method.adjustments ?? []).length > 0)) fail();
  const byId = new Map<string, SignedQuote>();
  for (const quote of quotes) { if (!quote || typeof quote.quoteId !== "string" || byId.has(quote.quoteId)) fail(); byId.set(quote.quoteId, quote); }
  const used = new Set<string>();
  for (const line of cart.items) {
    const quoteId = line.metadata ? (line.metadata as Record<string, unknown>).quoteId : undefined;
    const quote = typeof quoteId === "string" ? byId.get(quoteId) : undefined;
    if (!quote || used.has(quote.quoteId)) return fail();
    used.add(quote.quoteId);
    try { assertQuoteBinds(quote, cart, context); } catch { fail(); }
    if (line.variant_id !== quote.medusaVariantId || Number(line.quantity) !== 1 || line.is_custom_price !== true
      || majorToMinorSafe(line.unit_price, quote.currency) !== quote.unitPriceMinor || !sameMetadata(line.metadata, lineMetadataFor(quote))) fail();
  }
}
