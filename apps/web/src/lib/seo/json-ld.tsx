// schema.org JSON-LD. Only facts that are true today; anything unverified is a SLOT and is left out, never filled.
// No ratings, reviews, prices, stock, addresses, contact points or social profiles exist yet, so none are emitted.
import { activeBrand, type Brand, iconBase } from "../../brands";
import { absoluteUrl, SEO_STATE, type SeoState, validOrigin } from "./site";

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type JsonLd = { "@context": "https://schema.org"; "@type": string; [key: string]: Json };

/** A price and availability read from Medusa and verified (docs/technical/18). No source exists yet, so callers pass null. */
export type VerifiedOffer = { readonly amount: string; readonly currency: string; readonly availability: "InStock" | "OutOfStock" | "PreOrder" };

export function organizationJsonLd(state: SeoState = SEO_STATE, brand: Brand = activeBrand()): JsonLd | null {
  const url = absoluteUrl(state, "/"), logo = absoluteUrl(state, `${iconBase(brand)}/icon-512.png`);
  if (!url || !logo) return null;
  // SLOT: legal name, address, contact point and sameAs profiles. Add only when they are real.
  return { "@context": "https://schema.org", "@type": "Organization", name: brand.name, url, logo };
}

export function websiteJsonLd(state: SeoState = SEO_STATE, brand: Brand = activeBrand()): JsonLd | null {
  const url = absoluteUrl(state, "/");
  if (!url) return null;
  return { "@context": "https://schema.org", "@type": "WebSite", name: brand.name, url };
}

/**
 * Product data exists only with a verified offer: schema.org Product without a real offer would invite search engines to
 * show a product we cannot sell. Never add aggregateRating or review here until real reviews exist.
 */
export function productJsonLd(input: { path: string; name: string; description: string; image: string }, offer: VerifiedOffer | null, state: SeoState = SEO_STATE, brand: Brand = activeBrand()): JsonLd | null {
  const url = absoluteUrl(state, input.path), image = absoluteUrl(state, input.image);
  if (!offer || !url || !image || !/^\d+(\.\d{1,2})?$/.test(offer.amount) || !/^[A-Z]{3}$/.test(offer.currency)) return null;
  return {
    "@context": "https://schema.org", "@type": "Product", name: input.name, description: input.description, url, image,
    brand: { "@type": "Brand", name: brand.name },
    offers: { "@type": "Offer", url, price: offer.amount, priceCurrency: offer.currency, availability: `https://schema.org/${offer.availability}` },
  };
}

export function breadcrumbJsonLd(trail: readonly { name: string; path: string }[], state: SeoState = SEO_STATE): JsonLd | null {
  if (!validOrigin(state)) return null;
  const itemListElement = trail.map((step, index) => ({ "@type": "ListItem", position: index + 1, name: step.name, item: absoluteUrl(state, step.path) }));
  return { "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement };
}

/**
 * The house catalogue as an ordered list of its parts in print. Names and addresses only: no offer, price, availability,
 * image licence or rating, because none is verified. Null until a public origin exists.
 */
export function catalogueItemListJsonLd(parts: readonly { name: string; path: string }[], state: SeoState = SEO_STATE): JsonLd | null {
  if (!validOrigin(state) || parts.length === 0) return null;
  const itemListElement = parts.map((part, index) => ({ "@type": "ListItem", position: index + 1, name: part.name, url: absoluteUrl(state, part.path) }));
  return { "@context": "https://schema.org", "@type": "ItemList", itemListElement };
}

/** JSON for a <script> data block: "<" is escaped so no value can close the element. */
export function serializeJsonLd(data: JsonLd): string {
  return JSON.stringify(data).replace(/[<\u2028\u2029]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * Renders nothing for blocks that are null (not yet true). A JSON data block, never executed, so CSP is unchanged.
 * React 19 writes <script> text children raw; "<" is already escaped above, so no inner HTML is needed.
 */
export function JsonLdScripts({ blocks }: { blocks: readonly (JsonLd | null)[] }) {
  const present = blocks.filter((block): block is JsonLd => block !== null);
  if (present.length === 0) return null;
  return <>{present.map(block => <script key={block["@type"]} type="application/ld+json">{serializeJsonLd(block)}</script>)}</>;
}
