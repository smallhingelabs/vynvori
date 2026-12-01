// Search and share settings for the storefront. Everything that would make the site indexable is off.
// docs/technical/18 "SEO and indexing technical policy" and 25 "Navigation and indexing" are the rules this follows.

export const SITE_NAME = "VYNVORI";

/**
 * The public storefront origin, for example "https://example.com".
 * SLOT: no public domain has been chosen. While this is null there are no canonical URLs, no sitemap entries
 * and no JSON-LD, because each of those needs an absolute URL that would otherwise be guessed.
 */
export const SITE_ORIGIN: string | null = null;

/**
 * The founder's launch decision for search indexing. Only the founder flips this, in its own reviewed PR,
 * together with removing the `X-Robots-Tag: noindex, nofollow` header in next.config.mjs
 * (tests/seo.test.ts fails if the two disagree).
 */
export const INDEXING_APPROVED = false;

/**
 * Per-route gates from docs/technical/25: product pages are crawlable only with verified Medusa price and availability,
 * and the gallery only after moderation and privacy approval. Both are false until those systems are real.
 */
export const VERIFIED_OFFER = false;
export const GALLERY_MODERATION_LIVE = false;

/**
 * AI crawlers that collect training data. "block" because the house and campaign art on public pages is cleared for
 * internal review only (ASSET-PROVENANCE.md). AI search and answer crawlers follow the normal rules for "*".
 */
export const AI_TRAINING_CRAWLERS: "allow" | "block" = "block";

export type SeoState = {
  readonly origin: string | null;
  readonly launchApproved: boolean;
  readonly verifiedOffer: boolean;
  readonly galleryModerationLive: boolean;
  readonly aiTraining: "allow" | "block";
};

export const SEO_STATE: SeoState = {
  origin: SITE_ORIGIN, launchApproved: INDEXING_APPROVED, verifiedOffer: VERIFIED_OFFER,
  galleryModerationLive: GALLERY_MODERATION_LIVE, aiTraining: AI_TRAINING_CRAWLERS,
};

const ORIGIN_SHAPE = /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/** A usable origin: https, a bare host, no path, port or trailing slash. */
export function validOrigin(state: SeoState): string | null {
  return typeof state.origin === "string" && ORIGIN_SHAPE.test(state.origin) ? state.origin : null;
}

/** Indexing needs both the founder's approval and a real origin; neither alone opens it. */
export function indexingOpen(state: SeoState): boolean {
  return state.launchApproved && validOrigin(state) !== null;
}

export function absoluteUrl(state: SeoState, path: string): string | null {
  const origin = validOrigin(state);
  return origin ? new URL(path, `${origin}/`).toString() : null;
}
