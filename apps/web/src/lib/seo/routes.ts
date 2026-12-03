// The storefront route registry for search: which pages may ever be indexed, under which gate, and with what copy.
// Paths follow docs/technical/18 "Public routes". Only routes that exist in src/app are listed.
import { activeBrand, type Brand, getContent, type PageKey } from "../../brands";
import { indexingOpen, type SeoState } from "./site";

/** launch: founder's indexing approval only. verified-offer: also needs a verified Medusa price and availability. gallery-moderation: also needs moderation live. */
export type IndexGate = "launch" | "verified-offer" | "gallery-moderation";

export type PublicRoute = {
  readonly path: string;
  /** Page title without the "/ <brand>" suffix. null = the site default title (home). */
  readonly title: string | null;
  readonly description: string;
  readonly gate: IndexGate;
  readonly changeFrequency: "weekly" | "monthly";
  readonly priority: number;
};

// Structure is shared by every brand: which pages exist, under which gate, and how often they change. Titles and
// descriptions come from the brand's page content (getContent). Copy states only what is true by design today.
export const ROUTE_STRUCTURE = [
  { path: "/", page: "home", gate: "launch", changeFrequency: "weekly", priority: 1 },
  { path: "/customize", page: "customize", gate: "launch", changeFrequency: "monthly", priority: 0.9 },
  { path: "/studio", page: "studio", gate: "launch", changeFrequency: "monthly", priority: 0.7 },
  { path: "/products/black-oversized-tshirt", page: "product", gate: "verified-offer", changeFrequency: "weekly", priority: 0.8 },
  { path: "/gallery", page: "gallery", gate: "gallery-moderation", changeFrequency: "weekly", priority: 0.4 },
] as const satisfies readonly { path: string; page: PageKey; gate: IndexGate; changeFrequency: "weekly" | "monthly"; priority: number }[];

export type PublicPath = (typeof ROUTE_STRUCTURE)[number]["path"];

/** The public routes of one brand: the shared structure with that brand's titles and descriptions. */
export function publicRoutes(brand: Brand): readonly (PublicRoute & { readonly path: PublicPath })[] {
  return ROUTE_STRUCTURE.map(({ page, ...route }) => {
    const { title, description } = getContent(brand, page);
    return { ...route, title, description };
  });
}

export const PUBLIC_ROUTES = publicRoutes(activeBrand());

/**
 * Paths no crawler should fetch, ever: owned drafts, account, bag and checkout, auth callbacks and the API.
 * Prefixes end in "/" where the bare path is public (for example /customize is public, /customize/<id> is not).
 */
export const PRIVATE_PREFIXES = [
  "/account", "/cart", "/checkout", "/customize/", "/studio/brief/", "/studio/projects/", "/studio/guide", "/studio/free", "/studio/fixtures/", "/api/", "/auth/",
] as const;

export function routeFor(path: PublicPath, routes: readonly PublicRoute[] = PUBLIC_ROUTES): PublicRoute {
  const route = routes.find(entry => entry.path === path);
  if (!route) throw new Error(`Unknown public route ${path}`);
  return route;
}

export function routeIndexable(state: SeoState, route: PublicRoute): boolean {
  if (!indexingOpen(state)) return false;
  if (route.gate === "verified-offer") return state.verifiedOffer;
  if (route.gate === "gallery-moderation") return state.galleryModerationLive;
  return true;
}

export function isPrivatePath(path: string): boolean {
  return PRIVATE_PREFIXES.some(prefix => (prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix || path.startsWith(`${prefix}/`)));
}
