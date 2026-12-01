// Per-page metadata built from the route registry, so titles, descriptions, canonicals and share cards agree.
import type { Metadata, MetadataRoute } from "next";
import { PRIVATE_PREFIXES, PUBLIC_ROUTES, type PublicPath, routeFor, routeIndexable } from "./routes";
import { absoluteUrl, indexingOpen, SEO_STATE, type SeoState, SITE_NAME, validOrigin } from "./site";

export const DEFAULT_TITLE = `${SITE_NAME} — The piece nobody else has`;
export const TITLE_TEMPLATE = `%s / ${SITE_NAME}`;
export const SHARE_IMAGE_ALT = "VYNVORI. The piece nobody else has. A dashed print slot on black, with the vermilion diamond from the logo dropping into it.";

const NOINDEX = { index: false, follow: false } as const;
// Served by src/app/opengraph-image.tsx and twitter-image.tsx; relative URLs resolve against metadataBase.
const SHARE_IMAGE = {
  og: { url: "/opengraph-image", width: 1200, height: 630, alt: SHARE_IMAGE_ALT, type: "image/png" },
  twitter: { url: "/twitter-image", width: 1200, height: 630, alt: SHARE_IMAGE_ALT, type: "image/png" },
} as const;

/** Site-wide defaults for the root layout. */
export function rootMetadata(state: SeoState = SEO_STATE): Metadata {
  const origin = validOrigin(state), home = routeFor("/");
  return {
    ...(origin ? { metadataBase: new URL(origin) } : {}),
    applicationName: SITE_NAME,
    title: { default: DEFAULT_TITLE, template: TITLE_TEMPLATE },
    description: home.description,
    robots: indexingOpen(state) ? { index: true, follow: true } : NOINDEX,
    openGraph: { type: "website", siteName: SITE_NAME, locale: "en", title: DEFAULT_TITLE, description: home.description },
    twitter: { card: "summary_large_image", title: DEFAULT_TITLE, description: home.description },
    formatDetection: { telephone: false, email: false, address: false },
  };
}

/** Metadata for a public page. Canonical URLs only exist once a real origin is set. */
export function publicPageMetadata(path: PublicPath, state: SeoState = SEO_STATE): Metadata {
  const route = routeFor(path), canonical = absoluteUrl(state, route.path);
  const shareTitle = route.title ? `${route.title} / ${SITE_NAME}` : DEFAULT_TITLE;
  return {
    ...(route.title ? { title: route.title } : { title: { absolute: DEFAULT_TITLE } }),
    description: route.description,
    ...(canonical ? { alternates: { canonical } } : {}),
    // A public route waiting on its own gate stays reachable for links but is not indexed.
    robots: routeIndexable(state, route) ? { index: true, follow: true } : { index: false, follow: indexingOpen(state) },
    // A page that sets openGraph replaces the parent's, file-based image included, so the share card is named again here.
    openGraph: { type: "website", siteName: SITE_NAME, title: shareTitle, description: route.description, images: [SHARE_IMAGE.og], ...(canonical ? { url: canonical } : {}) },
    twitter: { card: "summary_large_image", title: shareTitle, description: route.description, images: [SHARE_IMAGE.twitter] },
  };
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

export function buildSitemap(state: SeoState): MetadataRoute.Sitemap {
  return PUBLIC_ROUTES.filter(route => routeIndexable(state, route)).flatMap(route => {
    const url = absoluteUrl(state, route.path);
    // No lastModified: there is no content timestamp to report, and a build time would be a guess.
    return url ? [{ url, changeFrequency: route.changeFrequency, priority: route.priority }] : [];
  });
}

export function routeDescription(path: PublicPath): string { return routeFor(path).description; }
