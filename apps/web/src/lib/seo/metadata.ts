// Per-page metadata built from the route registry, so titles, descriptions, canonicals and share cards agree.
import type { Metadata, MetadataRoute } from "next";
import { activeBrand, type Brand } from "../../brands";
import { CATALOGUE_PATH, PRIVATE_PREFIXES, publicRoutes, routeFor, routeIndexable } from "./routes";
import { absoluteUrl, indexingOpen, SEO_STATE, type SeoState, validOrigin } from "./site";

/** The home page title and the suffix for every other page, from the brand. */
export const defaultTitle = (brand: Brand = activeBrand()) => `${brand.name} — ${brand.tagline}`;
export const titleTemplate = (brand: Brand = activeBrand()) => `%s / ${brand.name}`;
export const DEFAULT_TITLE = defaultTitle();
export const TITLE_TEMPLATE = titleTemplate();
export const SHARE_IMAGE_ALT = activeBrand().shareCard.alt;

const NOINDEX = { index: false, follow: false } as const;
// Served by src/app/opengraph-image.tsx and twitter-image.tsx; relative URLs resolve against metadataBase.
const shareImage = (brand: Brand) => ({
  og: { url: "/opengraph-image", width: 1200, height: 630, alt: brand.shareCard.alt, type: "image/png" },
  twitter: { url: "/twitter-image", width: 1200, height: 630, alt: brand.shareCard.alt, type: "image/png" },
}) as const;

/** Site-wide defaults for the root layout. */
export function rootMetadata(state: SeoState = SEO_STATE, brand: Brand = activeBrand()): Metadata {
  const origin = validOrigin(state), home = routeFor("/", publicRoutes(brand)), name = brand.name, title = defaultTitle(brand);
  return {
    ...(origin ? { metadataBase: new URL(origin) } : {}),
    applicationName: name,
    title: { default: title, template: titleTemplate(brand) },
    description: home.description,
    robots: indexingOpen(state) ? { index: true, follow: true } : NOINDEX,
    openGraph: { type: "website", siteName: name, locale: "en", title, description: home.description },
    twitter: { card: "summary_large_image", title, description: home.description },
    formatDetection: { telephone: false, email: false, address: false },
  };
}

/** Metadata for a public page. Canonical URLs only exist once a real origin is set. */
export function publicPageMetadata(path: string, state: SeoState = SEO_STATE, brand: Brand = activeBrand()): Metadata {
  const route = routeFor(path, publicRoutes(brand)), canonical = absoluteUrl(state, route.path), image = shareImage(brand);
  const shareTitle = route.title ? `${route.title} / ${brand.name}` : defaultTitle(brand);
  return {
    ...(route.title ? { title: route.title } : { title: { absolute: defaultTitle(brand) } }),
    description: route.description,
    ...(canonical ? { alternates: { canonical } } : {}),
    // A public route waiting on its own gate stays reachable for links but is not indexed.
    robots: routeIndexable(state, route) ? { index: true, follow: true } : { index: false, follow: indexingOpen(state) },
    // A page that sets openGraph replaces the parent's, file-based image included, so the share card is named again here.
    openGraph: { type: "website", siteName: brand.name, title: shareTitle, description: route.description, images: [image.og], ...(canonical ? { url: canonical } : {}) },
    twitter: { card: "summary_large_image", title: shareTitle, description: route.description, images: [image.twitter] },
  };
}

/**
 * Metadata for the catalogue list. A view with a filter or a sort in the URL is a re-ordering of the same list, so it is
 * never indexed and its canonical stays the bare list (publicPageMetadata sets that from the route, not from the query).
 */
export function cataloguePageMetadata(filtered: boolean, state: SeoState = SEO_STATE, brand: Brand = activeBrand()): Metadata {
  const base = publicPageMetadata(CATALOGUE_PATH, state, brand);
  return filtered ? { ...base, robots: { index: false, follow: indexingOpen(state) } } : base;
}

/** Metadata for owned or private screens: never indexed, never canonical, never in the sitemap. */
export function privatePageMetadata(title: string): Metadata {
  return { title, robots: NOINDEX };
}

export function buildRobots(state: SeoState): MetadataRoute.Robots {
  if (!indexingOpen(state)) return { rules: [{ userAgent: "*", disallow: "/" }] };
  const disallow = [...PRIVATE_PREFIXES];
  const rules: MetadataRoute.Robots["rules"] = [{ userAgent: "*", allow: "/", disallow }];
  if (state.aiTraining === "block") rules.push({ userAgent: [...AI_TRAINING_AGENTS], disallow: "/" });
  const sitemap = absoluteUrl(state, "/sitemap.xml");
  return { rules, ...(sitemap ? { sitemap } : {}) };
}

/** Crawlers whose purpose is model training. AI search and answer agents (OAI-SearchBot, ChatGPT-User, Claude-SearchBot, Claude-User, PerplexityBot) follow "*". */
export const AI_TRAINING_AGENTS = ["GPTBot", "ClaudeBot", "Google-Extended", "Applebot-Extended", "CCBot", "meta-externalagent", "Bytespider"] as const;

export function buildSitemap(state: SeoState, brand: Brand = activeBrand()): MetadataRoute.Sitemap {
  return publicRoutes(brand).filter(route => routeIndexable(state, route)).flatMap(route => {
    const url = absoluteUrl(state, route.path);
    // No lastModified: there is no content timestamp to report, and a build time would be a guess.
    return url ? [{ url, changeFrequency: route.changeFrequency, priority: route.priority }] : [];
  });
}

export function routeDescription(path: string, brand: Brand = activeBrand()): string { return routeFor(path, publicRoutes(brand)).description; }
