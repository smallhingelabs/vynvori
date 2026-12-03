// Search and share settings for the storefront. Everything that would make the site indexable is off.
// docs/technical/18 "SEO and indexing technical policy" and 25 "Navigation and indexing" are the rules this follows.

import { activeBrand } from "../../brands";

// The settings live on the brand (src/brands/<brand>.ts), one state per brand, and every one ships closed.
// Only the founder opens one, in its own reviewed PR, together with the X-Robots-Tag header in next.config.mjs
// (tests/seo.test.ts fails if the two disagree).
//
// origin: the public origin, for example "https://example.com". SLOT: no public domain has been chosen. While it is null
// there are no canonical URLs, no sitemap entries and no JSON-LD, because each of those needs an absolute URL that would
// otherwise be guessed.
// launchApproved: the founder's launch decision for search indexing.
// verifiedOffer, galleryModerationLive: per-route gates from docs/technical/25. Product pages are crawlable only with
// verified Medusa price and availability, and the gallery only after moderation and privacy approval. Both are false until
// those systems are real.
// cataloguePublic: the founder's separate decision that a brand's house catalogue (list, drops log and part pages) may be
// indexed. It needs launchApproved and an origin as well. It stays false until the founder says otherwise.
// aiTraining: AI crawlers that collect training data. "block" because the house and campaign art on public pages is
// cleared for internal review only (ASSET-PROVENANCE.md). AI search and answer crawlers follow the normal rules for "*".
export type SeoState = {
  readonly origin: string | null;
  readonly launchApproved: boolean;
  readonly verifiedOffer: boolean;
  readonly galleryModerationLive: boolean;
  readonly cataloguePublic: boolean;
  readonly aiTraining: "allow" | "block";
};

/** The display name of this deploy's brand. */
export const SITE_NAME = activeBrand().name;
/** The search state of this deploy's brand. */
export const SEO_STATE: SeoState = activeBrand().seo;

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
