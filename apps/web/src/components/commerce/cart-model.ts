import "../editor/zod-jitless";
import { CommerceQuoteViewV1Schema, type CommerceQuoteViewV1 } from "@vynvori/contracts/commerce-quote";

/**
 * M4 S11 cart model (ADR-0030 D14; plan S11). Pure: the open cart's state is DERIVED from what the server and the bag hold, never
 * from a number this module chooses. Every money and delivery figure the server has not supplied stays a visible slot. Prices are
 * the signed quote's own (`unitPriceMinor`, in the currency's minor unit); the delivery rate, duties and taxes have no source yet
 * and are always slots. No price, rate, region or payment provider is defined here.
 */

/** A tender the SERVER offers (the payments plan's generic choice), never a payment-provider id. P5b fills the list. */
export type Tender = "card" | "ctokens";
export const TENDERS: readonly Tender[] = ["card", "ctokens"];

/** One personalized line in the bag: the quote view the server issued, and what the page needs to show its proof. */
export type BagLine = Readonly<{
  quote: CommerceQuoteViewV1;
  compositionId: string;
  /** The Medusa line id once the server added it to the cart; null before. */
  lineId: string | null;
  /** The size label of the quoted variant, from the brand's catalogue projection; null shows a slot. */
  sizeLabel: string | null;
}>;
export type Bag = Readonly<{ cartId: string | null; lines: readonly BagLine[]; orderId: string | null }>;
export const EMPTY_BAG: Bag = Object.freeze({ cartId: null, lines: Object.freeze([]), orderId: null });

/** What the server says it can do right now (from deployment configuration, read on the server; nothing here is a value). */
export type CartCapabilities = Readonly<{
  regionReady: boolean;
  priceReady: boolean;
  /** Delivery options for the region: no server source exists yet, so this is false until a later step supplies one. */
  shippingReady: boolean;
  tenders: readonly Tender[];
}>;

/** The S7 error codes the cart reacts to (`COMMERCE_` + code). Anything else is `unavailable`. */
export type CommerceFailure =
  | "AUTH_REQUIRED" | "REAUTH_REQUIRED" | "COMMERCE_SETUP_REQUIRED" | "QUOTE_EXPIRED" | "QUOTE_REJECTED" | "NOT_CONFIGURED"
  | "RATE_LIMITED" | "NOT_FOUND" | "DISABLED" | "UNAVAILABLE";
const FAILURES: readonly CommerceFailure[] = ["AUTH_REQUIRED", "REAUTH_REQUIRED", "COMMERCE_SETUP_REQUIRED", "QUOTE_EXPIRED", "QUOTE_REJECTED", "NOT_CONFIGURED", "RATE_LIMITED", "NOT_FOUND", "DISABLED", "UNAVAILABLE"];

/** Reads `{ error: { code: "COMMERCE_X" } }` from a response body; anything unexpected is UNAVAILABLE. */
export function failureFrom(body: unknown): CommerceFailure {
  const code = body && typeof body === "object" && "error" in body && body.error && typeof body.error === "object" && "code" in body.error ? (body.error as { code: unknown }).code : null;
  if (typeof code !== "string" || !code.startsWith("COMMERCE_")) return "UNAVAILABLE";
  const bare = code.slice("COMMERCE_".length) as CommerceFailure;
  return FAILURES.includes(bare) ? bare : "UNAVAILABLE";
}

export type Money = Readonly<{ amountMinor: number; currency: string }>;
export type CartState =
  | Readonly<{ kind: "empty" }>
  | Readonly<{ kind: "sign_in"; reason: "AUTH_REQUIRED" | "REAUTH_REQUIRED" | "COMMERCE_SETUP_REQUIRED" }>
  | Readonly<{ kind: "unavailable"; retryable: boolean }>
  | Readonly<{ kind: "region_unavailable"; lines: readonly BagLine[] }>
  | Readonly<{ kind: "price_unavailable"; lines: readonly BagLine[] }>
  | Readonly<{ kind: "quote_expired"; lines: readonly BagLine[]; expired: readonly string[] }>
  | Readonly<{ kind: "ready"; lines: readonly BagLine[]; subtotal: Money | null; sandbox: boolean; tenders: readonly Tender[]; checkout: "allowed" | "no_delivery" | "no_tender" }>
  | Readonly<{ kind: "order_placed"; orderId: string }>;

/**
 * The one derivation. Order of precedence: a placed order; a server failure; an empty bag; then the bag's own problems (the region,
 * then prices, then expiry), and only then a cart that may check out. Expiry is judged on the quote's own `expiresAt` against the
 * clock passed in, and also when the server answered QUOTE_EXPIRED.
 */
export function deriveCartState(input: Readonly<{ bag: Bag; capabilities: CartCapabilities; failure: CommerceFailure | null; now: number }>): CartState {
  const { bag, capabilities, failure, now } = input;
  if (bag.orderId) return { kind: "order_placed", orderId: bag.orderId };
  if (failure === "AUTH_REQUIRED" || failure === "REAUTH_REQUIRED" || failure === "COMMERCE_SETUP_REQUIRED") return { kind: "sign_in", reason: failure };
  if (failure === "UNAVAILABLE" || failure === "RATE_LIMITED" || failure === "DISABLED" || failure === "NOT_FOUND") return { kind: "unavailable", retryable: failure === "UNAVAILABLE" || failure === "RATE_LIMITED" };
  const lines = bag.lines;
  if (lines.length === 0) return { kind: "empty" };
  if (!capabilities.regionReady) return { kind: "region_unavailable", lines };
  if (!capabilities.priceReady || failure === "NOT_CONFIGURED") return { kind: "price_unavailable", lines };
  const expired = lines.filter(line => !(Date.parse(line.quote.expiresAt) > now)).map(line => line.quote.quoteId);
  if (failure === "QUOTE_EXPIRED" || failure === "QUOTE_REJECTED" || expired.length > 0)
    return { kind: "quote_expired", lines, expired: expired.length > 0 ? expired : lines.map(line => line.quote.quoteId) };
  const currencies = new Set(lines.map(line => line.quote.currency));
  const sum = lines.reduce((total, line) => total + line.quote.unitPriceMinor, 0);
  const subtotal = currencies.size === 1 && Number.isSafeInteger(sum) ? { amountMinor: sum, currency: lines[0]!.quote.currency } : null;
  const tenders = capabilities.tenders.filter(tender => TENDERS.includes(tender));
  const checkout = !capabilities.shippingReady ? "no_delivery" : tenders.length === 0 ? "no_tender" : "allowed";
  return { kind: "ready", lines, subtotal, sandbox: lines.some(line => line.quote.profileStatus === "sandbox_quote_only"), tenders, checkout };
}

/** Formats a minor-unit amount with the currency's own number of fraction digits (from Intl, not a constant). */
export function formatMoney(money: Money, locale = "en"): string {
  const format = new Intl.NumberFormat(locale, { style: "currency", currency: money.currency.toUpperCase() });
  const digits = format.resolvedOptions().maximumFractionDigits ?? 0;
  return format.format(money.amountMinor / 10 ** digits);
}

/** The short version reference shown on a line: the first eight characters of the frozen version id. */
export const shortVersion = (versionId: string) => versionId.replace(/-/g, "").slice(0, 8);

const ID = /^[A-Za-z0-9_]{1,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * Reads the bag the browser kept (sessionStorage). Untrusted: every line is re-validated against the quote-view contract and the
 * deploy's brand, and anything that does not parse is dropped, never repaired. The server re-verifies every quote anyway.
 * Any stored order id is ignored.
 */
export function parseBag(raw: string | null, storefrontId: string): Bag {
  if (!raw) return EMPTY_BAG;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return EMPTY_BAG; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return EMPTY_BAG;
  const record = value as Record<string, unknown>;
  const cartId = typeof record.cartId === "string" && ID.test(record.cartId) ? record.cartId : null;
  const lines: BagLine[] = [];
  for (const item of Array.isArray(record.lines) ? record.lines.slice(0, 50) : []) {
    if (!item || typeof item !== "object") continue;
    const line = item as Record<string, unknown>, quote = CommerceQuoteViewV1Schema.safeParse(line.quote);
    if (!quote.success || quote.data.storefrontId !== storefrontId || typeof line.compositionId !== "string" || !UUID.test(line.compositionId)) continue;
    if (lines.some(existing => existing.quote.quoteId === quote.data.quoteId)) continue;
    lines.push({ quote: quote.data, compositionId: line.compositionId, lineId: typeof line.lineId === "string" && ID.test(line.lineId) ? line.lineId : null,
      sizeLabel: typeof line.sizeLabel === "string" && /^[A-Za-z0-9 ]{1,12}$/.test(line.sizeLabel) ? line.sizeLabel : null });
  }
  // A placed order is never read from storage: only the server's answer to placing it may show one.
  return { cartId, lines, orderId: null };
}
export const BAG_STORAGE_KEY = "vynvori.bag.v1";
