// Reading a brand's house catalogue: part numbers, what is in print, filtering and ordering. Pure functions, no DOM.
// The catalogue is display content for the preview (src/brands/schema.ts). It carries no price, size, stock or date.
import type { Catalogue, Drop, Skin } from "../brands";

export const partNo = (catalogue: Catalogue, part: Skin | string) => `${catalogue.partPrefix}-${typeof part === "string" ? part : part.id}`;
/** The current catalogue version: the newest drop. */
export const currentVersion = (catalogue: Catalogue) => (catalogue.drops[0] as Drop).version;
export const findSkin = (catalogue: Catalogue, id: string) => catalogue.skins.find(part => part.id === id);
export const inPrint = (catalogue: Catalogue) => catalogue.skins.filter(part => part.retiredIn === undefined);
export const retired = (catalogue: Catalogue) => catalogue.skins.filter(part => part.retiredIn !== undefined);
export const shelfName = (catalogue: Catalogue, key: string) => catalogue.shelves.find(shelf => shelf.key === key)?.name ?? key;
export const nicheLabel = (catalogue: Catalogue, level: number) => catalogue.niche[level - 1] ?? "";
/** Versions compare by number, part by part: 0.10 is newer than 0.9. */
export function compareVersions(a: string, b: string): number {
  const [a1 = 0, a2 = 0] = a.split(".").map(Number), [b1 = 0, b2 = 0] = b.split(".").map(Number);
  return a1 - b1 || a2 - b2;
}

export const SORTS = ["new", "no"] as const;
export type Sort = (typeof SORTS)[number];
export type Filters = { shelf: string | null; niche: number | null; fresh: boolean; sort: Sort };
export const NO_FILTERS: Filters = { shelf: null, niche: null, fresh: false, sort: "new" };

type Query = Record<string, string | string[] | undefined>;
const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
/** Filters from a URL query. Anything that is not a known shelf, a level from 1 to 4 or a known sort is ignored, never echoed. */
export function parseFilters(catalogue: Catalogue, query: Query): Filters {
  const shelf = one(query.shelf), niche = Number(one(query.niche)), sort = one(query.sort);
  return {
    shelf: shelf !== undefined && catalogue.shelves.some(entry => entry.key === shelf) ? shelf : null,
    niche: Number.isInteger(niche) && niche >= 1 && niche <= 4 ? niche : null,
    fresh: one(query.fresh) === "1",
    sort: (SORTS as readonly string[]).includes(sort ?? "") ? (sort as Sort) : "new",
  };
}
/** The catalogue URL for a set of filters. Defaults are left out, so the bare path means "everything, newest first". */
export function catalogueHref(filters: Filters): string {
  const query = new URLSearchParams();
  if (filters.shelf) query.set("shelf", filters.shelf);
  if (filters.niche) query.set("niche", String(filters.niche));
  if (filters.fresh) query.set("fresh", "1");
  if (filters.sort !== "new") query.set("sort", filters.sort);
  const text = query.toString();
  return text ? `/catalogue?${text}` : "/catalogue";
}
export const activeFilterCount = (filters: Filters) => Number(filters.shelf !== null) + Number(filters.niche !== null) + Number(filters.fresh);

/** Parts matching the filters. Parts in print come first; retired parts stay visible at the end, struck through. */
export function filterSkins(catalogue: Catalogue, filters: Filters): Skin[] {
  const current = currentVersion(catalogue);
  return catalogue.skins
    .filter(part => (filters.shelf === null || part.shelf === filters.shelf) && (filters.niche === null || part.niche === filters.niche) && (!filters.fresh || part.addedIn === current))
    .sort((a, b) => Number(a.retiredIn !== undefined) - Number(b.retiredIn !== undefined)
      || (filters.sort === "new" ? compareVersions(b.addedIn, a.addedIn) : 0)
      || a.id.localeCompare(b.id));
}
/** Up to four parts in print to show beside one: the same shelf first, then the everyone shelf (the catalogue's first). */
export function neighbours(catalogue: Catalogue, part: Skin, limit = 4): Skin[] {
  const everyone = catalogue.shelves[0]?.key;
  return inPrint(catalogue).filter(other => other.id !== part.id && (other.shelf === part.shelf || other.shelf === everyone))
    .sort((a, b) => Number(b.shelf === part.shelf) - Number(a.shelf === part.shelf) || a.id.localeCompare(b.id)).slice(0, limit);
}
