// The storefront route registry for search: which pages may ever be indexed, under which gate, and with what copy.
// Paths follow docs/technical/18 "Public routes". Only routes that exist in src/app are listed.
import { activeBrand, type Brand, getContent, type PageKey } from "../../brands";
import { findSkin, inPrint, partNo } from "../catalogue";
import { indexingOpen, type SeoState } from "./site";

/**
 * launch: founder's indexing approval only. verified-offer: also needs a verified Medusa price and availability.
 * gallery-moderation: also needs moderation live. catalogue-public: also needs the founder's separate decision that the
 * house catalogue (list, drops log and part pages) may be indexed.
 */
export type IndexGate = "launch" | "verified-offer" | "gallery-moderation" | "catalogue-public";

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

/** A public route may also belong to a brand's catalogue ("/catalogue", "/drops", "/skins/004"), so a path is any string. */
export const CATALOGUE_PATH = "/catalogue", DROPS_PATH = "/drops", SKIN_PREFIX = "/skins/";
export const skinPath = (id: string) => `${SKIN_PREFIX}${id}`;

/** Longest description a part page may carry: search results cut near 160 characters, so this leaves room for a short sentence more. */
const MAX_PART_DESCRIPTION = 200;
/** A part page description: the one-line joke blurb, then the plain-words meaning. Trimmed at a word, never in the middle of one. */
export function partDescription(brand: Brand, id: string): string {
  const catalogue = brand.catalogue, part = catalogue ? findSkin(catalogue, id) : undefined;
  if (!catalogue || !part) throw new Error(`Brand ${brand.id} has no part ${id}`);
  const text = `${part.blurb} In plain words: ${part.explain.def}`;
  if (text.length <= MAX_PART_DESCRIPTION) return text;
  return `${text.slice(0, MAX_PART_DESCRIPTION - 1).replace(/\s+\S*$/, "")}…`;
}
export const partTitle = (brand: Brand, id: string): string => {
  const catalogue = brand.catalogue, part = catalogue ? findSkin(catalogue, id) : undefined;
  if (!catalogue || !part) throw new Error(`Brand ${brand.id} has no part ${id}`);
  return `${part.name} · ${partNo(catalogue, part)}`;
};

/**
 * The public routes of one brand: the shared structure with that brand's titles and descriptions, then, for a brand with
 * a catalogue, the catalogue, the drops log and every part in print. Retired parts keep their pages for old links but are
 * not registered: they are not for sale, so they are neither indexed nor listed.
 */
export function publicRoutes(brand: Brand): readonly PublicRoute[] {
  const base: PublicRoute[] = ROUTE_STRUCTURE.map(({ page, ...route }) => {
    const { title, description } = getContent(brand, page);
    return { ...route, title, description };
  });
  const catalogue = brand.catalogue;
  if (!catalogue) return base;
  return [
    ...base,
    { path: CATALOGUE_PATH, title: catalogue.meta.catalogue.title, description: catalogue.meta.catalogue.description, gate: "catalogue-public", changeFrequency: "weekly", priority: 0.8 },
    { path: DROPS_PATH, title: catalogue.meta.drops.title, description: catalogue.meta.drops.description, gate: "catalogue-public", changeFrequency: "weekly", priority: 0.6 },
    ...inPrint(catalogue).map((part): PublicRoute => ({ path: skinPath(part.id), title: partTitle(brand, part.id), description: partDescription(brand, part.id), gate: "catalogue-public", changeFrequency: "monthly", priority: 0.5 })),
  ];
}

export const PUBLIC_ROUTES = publicRoutes(activeBrand());

/**
 * Paths no crawler should fetch, ever: owned drafts, account, bag and checkout, auth callbacks and the API.
 * Prefixes end in "/" where the bare path is public (for example /customize is public, /customize/<id> is not).
 */
export const PRIVATE_PREFIXES = [
  "/account", "/cart", "/checkout", "/customize/", "/studio/brief/", "/studio/projects/", "/studio/guide", "/studio/free", "/studio/fixtures/", "/api/", "/auth/",
] as const;

export function routeFor(path: string, routes: readonly PublicRoute[] = PUBLIC_ROUTES): PublicRoute {
  const route = routes.find(entry => entry.path === path);
  if (!route) throw new Error(`Unknown public route ${path}`);
  return route;
}

export function routeIndexable(state: SeoState, route: PublicRoute): boolean {
  if (!indexingOpen(state)) return false;
  if (route.gate === "verified-offer") return state.verifiedOffer;
  if (route.gate === "gallery-moderation") return state.galleryModerationLive;
  if (route.gate === "catalogue-public") return state.cataloguePublic;
  return true;
}

export function isPrivatePath(path: string): boolean {
  return PRIVATE_PREFIXES.some(prefix => (prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix || path.startsWith(`${prefix}/`)));
}
