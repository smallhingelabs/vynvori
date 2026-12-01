// The storefront route registry for search: which pages may ever be indexed, under which gate, and with what copy.
// Paths follow docs/technical/18 "Public routes". Only routes that exist in src/app are listed.
import { indexingOpen, type SeoState } from "./site";

/** launch: founder's indexing approval only. verified-offer: also needs a verified Medusa price and availability. gallery-moderation: also needs moderation live. */
export type IndexGate = "launch" | "verified-offer" | "gallery-moderation";

export type PublicRoute = {
  readonly path: string;
  /** Page title without the "/ VYNVORI" suffix. null = the site default title (home). */
  readonly title: string | null;
  readonly description: string;
  readonly gate: IndexGate;
  readonly changeFrequency: "weekly" | "monthly";
  readonly priority: number;
};

// Copy states only what is true by design today. No prices, dates, stock, ratings or delivery times.
export const PUBLIC_ROUTES = [
  { path: "/", title: null, gate: "launch", changeFrequency: "weekly", priority: 1,
    description: "Your own art on a black oversized tee. You approve the proof, and a person in Dhaka checks the print before it ships." },
  { path: "/customize", title: "Start designing", gate: "launch", changeFrequency: "monthly", priority: 0.9,
    description: "Bring your own art: drop it into the print zone of a black oversized tee, place it, and check the proof. No account or AI credits needed to start." },
  { path: "/studio", title: "AI Design Studio", gate: "launch", changeFrequency: "monthly", priority: 0.7,
    description: "No art yet? Describe it. The VYNVORI AI Design Studio turns a point of view into three directions for a black oversized tee." },
  { path: "/products/black-oversized-tshirt", title: "Black oversized tee", gate: "verified-offer", changeFrequency: "weekly", priority: 0.8,
    description: "The black oversized tee that carries your art: dropped shoulder, DTF print front or back, made in Dhaka and checked by a person before it ships." },
  { path: "/gallery", title: "Community", gate: "gallery-moderation", changeFrequency: "weekly", priority: 0.4,
    description: "Personal first, shared by choice. Projects start private, and showing one publicly never grants download, remix or resale rights." },
] as const satisfies readonly PublicRoute[];

export type PublicPath = (typeof PUBLIC_ROUTES)[number]["path"];

/**
 * Paths no crawler should fetch, ever: owned drafts, account, bag and checkout, auth callbacks and the API.
 * Prefixes end in "/" where the bare path is public (for example /customize is public, /customize/<id> is not).
 */
export const PRIVATE_PREFIXES = [
  "/account", "/cart", "/checkout", "/customize/", "/studio/brief/", "/studio/projects/", "/api/", "/auth/",
] as const;

export function routeFor(path: PublicPath): PublicRoute {
  const route = PUBLIC_ROUTES.find(entry => entry.path === path);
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
