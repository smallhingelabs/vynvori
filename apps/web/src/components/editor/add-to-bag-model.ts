import "./zod-jitless";
import { CatalogProductV1Schema } from "@vynvori/contracts/commerce-catalog";
import { CommerceQuoteViewV1Schema, type CommerceQuoteViewV1 } from "@vynvori/contracts/commerce-quote";
import { parseBag } from "../commerce/cart-model";

/**
 * M4 S11d (ADR-0030; Root grant 2026-12-06 19:20Z): pure logic behind "Add to bag" on the proof review page (ED-03). Nothing here
 * defines a size, price, currency or limit:
 * - sizes come only from the brand's catalogue projection (`CatalogProductV1`), read from the S5 route;
 * - the price is the signed quote the S7 route issues for exactly this frozen version and the chosen variant;
 * - the bag is the S11 `vynvori.bag.v1` shape, re-read through `parseBag`, so a line this page writes is one the cart can read.
 * Kept free of `@/` imports and React so the node tests can import it.
 */

export type Answer = Readonly<{ status: number; body: unknown }> | null;
export type SizeChoice = Readonly<{ medusaVariantId: string; sizeLabel: string; available: boolean }>;
export type Sizes =
  | Readonly<{ status: "loading" }>
  | Readonly<{ status: "unavailable" }>
  | Readonly<{ status: "ready"; sizes: readonly SizeChoice[] }>;

/** The catalogue route's 200 body, if it is exactly the projection; anything else (closed, unconfigured, malformed) is unavailable. */
export function sizesFrom(answer: Answer): Sizes {
  if (answer?.status !== 200) return { status: "unavailable" };
  const parsed = CatalogProductV1Schema.safeParse(answer.body);
  if (!parsed.success) return { status: "unavailable" };
  return { status: "ready", sizes: parsed.data.sizes.map(size => ({ medusaVariantId: size.medusaVariantId, sizeLabel: size.sizeLabel, available: size.available })) };
}

/**
 * The quote in a quote-route answer, only if it is bound to exactly this frozen version and the chosen variant (ED-03 invariant:
 * any mismatch disables the add). Null otherwise.
 */
export function quoteFor(answer: Answer, versionId: string, medusaVariantId: string): CommerceQuoteViewV1 | null {
  if (answer?.status !== 200 && answer?.status !== 201) return null;
  const body = answer.body && typeof answer.body === "object" ? (answer.body as { quote?: unknown }).quote : undefined;
  const parsed = CommerceQuoteViewV1Schema.safeParse(body);
  if (!parsed.success || parsed.data.compositionVersionId !== versionId || parsed.data.medusaVariantId !== medusaVariantId) return null;
  return parsed.data;
}

/** `COMMERCE_X` -> `X` from an error answer; anything unexpected is UNAVAILABLE. */
export function addFailure(answer: Answer): string {
  const error = answer?.body && typeof answer.body === "object" ? (answer.body as { error?: unknown }).error : undefined;
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^COMMERCE_[A-Z_]{1,64}$/.test(code) ? code.slice("COMMERCE_".length) : "UNAVAILABLE";
}

/** The S11 bag ceiling: `parseBag` reads at most this many lines, so a fuller bag would silently lose one. Structural, not a limit. */
export const BAG_LINE_CEILING = 50;

/**
 * The stored bag with this quote added as a new line (no line id yet: the cart page adds it to the server cart). The existing bag
 * is re-read through `parseBag` for the quote's own storefront, so only lines the cart would keep are written back. The same quote
 * twice is one line. Null when the bag is full.
 */
export function bagWithQuote(raw: string | null, quote: CommerceQuoteViewV1, compositionId: string, sizeLabel: string): string | null {
  const bag = parseBag(raw, quote.storefrontId);
  if (bag.lines.some(existing => existing.quote.quoteId === quote.quoteId)) return JSON.stringify({ cartId: bag.cartId, lines: bag.lines });
  if (bag.lines.length >= BAG_LINE_CEILING) return null;
  return JSON.stringify({ cartId: bag.cartId, lines: [...bag.lines, { quote, compositionId, lineId: null, sizeLabel }] });
}
