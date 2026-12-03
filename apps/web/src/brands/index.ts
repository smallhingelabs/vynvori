// The brand seam. One deploy serves one brand, chosen when the app is built or started from the BRAND environment
// variable. Unset means "vynvori" so existing deploys need no change; any other value must name a registered brand,
// and an unknown value throws rather than falling back (fail closed).
//
// getContent(brand, page) is the only way components read marketing copy and designed sections. Today it reads
// schema-validated modules in this folder. A CMS can later replace what sits behind it (a fetch at build or revalidation
// time, parsed with the same pageSchema) without touching a component.
import { memeskins } from "./memeskins";
import { vynvori } from "./vynvori";
import type { Brand, PageContent, PageKey } from "./schema";

export type { Catalogue, Drop, PatchNotesSection, ShelvesSection, Skin } from "./schema";
export type { Brand, HeroSection, HouseGridSection, Look, MakeBandSection, PageContent, PasswordHeroSection, PageKey, Section, SectionType, SpecTableSection, StorySection, StudioBandSection } from "./schema";
export { PAGE_KEYS } from "./schema";

/** Every brand this codebase can build. Keys must equal each brand's id (tests/brands.test.ts). */
export const BRANDS: Readonly<Record<string, Brand>> = Object.freeze({ vynvori, memeskins });
export const DEFAULT_BRAND_ID = "vynvori";

export function resolveBrand(raw: string | undefined, registry: Readonly<Record<string, Brand>> = BRANDS): Brand {
  const id = raw === undefined ? DEFAULT_BRAND_ID : raw;
  const brand = Object.hasOwn(registry, id) ? registry[id] : undefined;
  if (!brand) throw new Error(`Unknown BRAND ${JSON.stringify(id)}. Registered brands: ${Object.keys(registry).join(", ")}.`);
  return brand;
}

let active: Brand | undefined;
/** The brand of this deploy. Resolved once per process from process.env.BRAND. */
/** Where a brand's web-app icons are served from: the house set at /icons, a brand's own set in its folder. */
export const iconBase = (brand: Brand): string => (brand.icons === "own" ? `/icons/${brand.id}` : "/icons");
export function activeBrand(): Brand { return active ??= resolveBrand(process.env.BRAND); }

/** Copy and ordered sections for one page of a brand. The only read path for marketing content. */
export function getContent(brand: Brand, page: PageKey): PageContent {
  const content = brand.pages[page];
  if (!content) throw new Error(`Brand ${brand.id} has no content for page ${page}`);
  return content;
}
