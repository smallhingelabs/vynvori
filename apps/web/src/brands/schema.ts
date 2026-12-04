// Brand configuration and page content for one storefront deploy. Everything here is validated with Zod when the brand
// module loads, so a missing key, an unknown section or a stray property fails the build instead of reaching a page.
// Schemas are strict on purpose: content can pick and fill designed sections, never add markup or override fixed copy.
import { z } from "zod";

const text = z.string().min(1);
const lines = (max: number) => z.array(text).min(1).max(max);
const localPath = z.string().regex(/^\/[A-Za-z0-9/_-]*$/, "a site-relative path such as /studio");
const assetPath = z.string().regex(/^\/assets\/[A-Za-z0-9._-]+$/, "a file under /assets");
const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, "a six-digit hex colour");
const link = z.strictObject({ label: text, href: localPath });

/** The house designs a section may show, by key. The artwork itself stays in code (components/home/tee.tsx). */
export const ART_KEYS = ["rupture", "orbit", "chromatic"] as const;
export const artKey = z.enum(ART_KEYS);

/** Facts for llms.txt that carry a proof, QA or returns promise. Content may include one by name; it can never reword it. */
export const SPEC_FACT_KEYS = ["qa-check", "returns", "design-privacy"] as const;

/** The designed look a brand wears. Each look has its own stylesheet scope, header and footer, and section renderers. */
export const LOOKS = ["missing-piece", "password-catalogue"] as const;
export type Look = (typeof LOOKS)[number];

export const PAGE_KEYS = ["home", "customize", "studio", "product", "gallery"] as const;
export type PageKey = (typeof PAGE_KEYS)[number];

// ---- Sections: the fixed catalog of designed blocks a page can list, in order. ----
// "how-it-works" and "promise" carry the proof, human-check and returns promises. They take no copy at all: the wording is
// spec-bound and lives in code (src/lib/spec-copy.ts and the section renderers).
const hero = z.strictObject({
  type: z.literal("hero"),
  /** Short labels in the small line above the headline, joined by diamonds. */
  eyebrow: lines(4),
  headline: lines(4),
  lede: text,
  primary: link,
  secondary: link,
});
const image = z.strictObject({ src: assetPath, width: z.number().int().positive(), height: z.number().int().positive(), alt: text });
// The "password" opener: one house print, half hidden under a strip the visitor peels off. The print is named in full
// here (picture, part number, name and the one-line explainer shown once it is revealed).
const passwordHero = z.strictObject({
  type: z.literal("password-hero"),
  eyebrow: lines(4),
  headline: text,
  lede: text,
  primary: link,
  secondary: link,
  print: z.strictObject({ image, partNo: text, name: text, figure: text, explain: text, href: localPath.optional() }),
  strip: z.strictObject({ title: text, hint: text, tab: text, label: text, sealedCaption: text }),
});
const howItWorks = z.strictObject({ type: z.literal("how-it-works") });
const houseGrid = z.strictObject({
  type: z.literal("house-grid"),
  kicker: text,
  sampleTag: text,
  heading: text,
  seeMore: link,
  featured: z.strictObject({
    art: artKey,
    image: z.strictObject({ src: assetPath, width: z.number().int().positive(), height: z.number().int().positive(), alt: text }),
    detail: text,
    note: text,
  }),
  items: z.array(z.strictObject({ art: artKey, detail: text })).min(1).max(4),
});
const specRow = z.strictObject({
  label: text,
  /** A real value, or a visible placeholder when the value is not known yet. Missing values are never invented. */
  value: z.union([z.strictObject({ text }), z.strictObject({ slot: text })]),
});
const specTable = z.strictObject({
  type: z.literal("spec-table"),
  kicker: text,
  heading: lines(3),
  figureLabel: text,
  caption: text,
  rows: z.array(specRow).min(1).max(12),
  link,
});
const promise = z.strictObject({ type: z.literal("promise") });
const studioBand = z.strictObject({
  type: z.literal("studio-band"),
  kicker: text,
  heading: lines(3),
  lede: text,
  cta: link,
});
const story = z.strictObject({ type: z.literal("story"), kicker: text, heading: text, body: text });
/** The latest drop as patch notes, beside the parts it added. Needs a catalogue. */
const patchNotes = z.strictObject({ type: z.literal("patch-notes"), kicker: text, heading: text, link });
/** The shelves of the catalogue as a ruled index, with the "how niche" picker. Needs a catalogue. */
const shelves = z.strictObject({ type: z.literal("shelves"), kicker: text, heading: text, link, nichePrompt: text });
/** The make-your-own band: a heading, one paragraph, one link and the label on the blank sticker. Its paid-state line is code. */
const makeBand = z.strictObject({ type: z.literal("make-band"), heading: text, lede: text, cta: link, blankLabel: text });

export const sectionSchema = z.discriminatedUnion("type", [hero, passwordHero, howItWorks, houseGrid, specTable, promise, studioBand, story, makeBand, patchNotes, shelves]);
export type Section = z.infer<typeof sectionSchema>;
export type SectionType = Section["type"];
export const SECTION_TYPES = ["hero", "password-hero", "how-it-works", "house-grid", "spec-table", "promise", "studio-band", "story", "make-band", "patch-notes", "shelves"] as const satisfies readonly SectionType[];
export type HeroSection = Extract<Section, { type: "hero" }>;
export type PasswordHeroSection = Extract<Section, { type: "password-hero" }>;
export type MakeBandSection = Extract<Section, { type: "make-band" }>;
export type PatchNotesSection = Extract<Section, { type: "patch-notes" }>;
export type ShelvesSection = Extract<Section, { type: "shelves" }>;
/** Section types that draw from the brand's catalogue and so need one. */
export const CATALOGUE_SECTION_TYPES: readonly SectionType[] = ["patch-notes", "shelves"];
/** The section types that may open a home page. */
export const OPENER_TYPES: readonly SectionType[] = ["hero", "password-hero"];
export type HouseGridSection = Extract<Section, { type: "house-grid" }>;
export type SpecTableSection = Extract<Section, { type: "spec-table" }>;
export type StudioBandSection = Extract<Section, { type: "studio-band" }>;
export type StorySection = Extract<Section, { type: "story" }>;

// ---- Pages ----
// Only the home page has a designed section list today. Every other page keeps its body in code (it is state- and
// spec-bound) and brings only its search title and description, which is what the sections array [] means.
export const pageSchema = z.strictObject({
  /** Page title without the brand suffix. null means the site default title (the home page). */
  title: z.string().min(1).nullable(),
  description: text,
  sections: z.array(sectionSchema).max(12),
});
export type PageContent = z.infer<typeof pageSchema>;

/** Sections each page may list. A page that lists none is rendered entirely from code. */
export const ALLOWED_SECTIONS: Readonly<Record<PageKey, readonly SectionType[]>> = {
  home: SECTION_TYPES, customize: [], studio: [], product: [], gallery: [],
};

// ---- The house catalogue (optional) ----
// A brand may list its own house designs as numbered parts on shelves, released in versioned drops. This is display
// content for the preview: it holds no price, size, stock or date. When commerce opens, Medusa stays the system of record
// for what can be bought, and each part maps to a Medusa product.
const version = z.string().regex(/^\d+\.\d+$/, "a version such as 0.4");
const partId = z.string().regex(/^\d{3}$/, "a three-digit part number such as 004");
const shelfKey = z.string().regex(/^[a-z][a-z0-9-]{1,20}$/);
const skin = z.strictObject({
  id: partId,
  name: text,
  shelf: shelfKey,
  /** 1 = everyone gets it … 4 = only your guild. */
  niche: z.number().int().min(1).max(4),
  addedIn: version,
  retiredIn: version.optional(),
  blurb: text,
  art: image,
  /** The one-tap explainer for people who do not get the joke. */
  explain: z.strictObject({ head: text, pos: text, def: text, say: text }),
});
const dropLine = z.union([
  z.strictObject({ kind: z.enum(["added", "retired"]), part: partId }),
  z.strictObject({ kind: z.literal("note"), text }),
]);
export const catalogueSchema = z.strictObject({
  /** The prefix of a part number, as in SKN-004. */
  partPrefix: z.string().regex(/^[A-Z]{2,5}$/),
  /** Shown beside shelf names and drops while they are stand-ins. */
  shelfTag: text,
  dropTag: text,
  shelves: z.array(z.strictObject({ key: shelfKey, name: text })).min(1).max(12),
  /** Labels for niche levels 1 to 4. */
  niche: z.tuple([text, text, text, text]),
  skins: z.array(skin).min(1).max(200),
  /** Newest first. The first drop is the current catalogue version. */
  drops: z.array(z.strictObject({ version, lines: z.array(dropLine).min(1).max(20) })).min(1).max(100),
  /** Search titles and descriptions of the two list pages. A part page takes its title and description from the part itself. */
  meta: z.strictObject({ catalogue: z.strictObject({ title: text, description: text }), drops: z.strictObject({ title: text, description: text }) }),
});
export type Catalogue = z.infer<typeof catalogueSchema>;
export type Skin = Catalogue["skins"][number];
export type Drop = Catalogue["drops"][number];

// ---- The brand ----
const seoState = z.strictObject({
  /** The public origin, https and a bare host, or null while none has been chosen. null keeps every canonical, sitemap entry and JSON-LD block off. */
  origin: z.string().nullable(),
  /** The founder's launch decision for indexing. Only the founder changes this, in its own reviewed PR. */
  launchApproved: z.boolean(),
  verifiedOffer: z.boolean(),
  galleryModerationLive: z.boolean(),
  /** Whether the catalogue, drops log and part pages may be indexed once indexing is open. A separate founder decision; ships false. */
  cataloguePublic: z.boolean(),
  aiTraining: z.enum(["allow", "block"]),
});

const navItem = z.strictObject({ label: text, href: localPath });
const specFact = z.strictObject({ spec: z.enum(SPEC_FACT_KEYS) });

export const brandSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
  /** The display name in the header, footer, titles and structured data. */
  name: text,
  /** The title suffix, as in "VYNVORI — The piece nobody else has". */
  tagline: text,
  /** Which designed look this brand wears (stylesheet scope, header, footer and section renderers). */
  look: z.enum(LOOKS),
  /** The engine credit shown in the footer of a satellite brand ("powered by ..."). null for the engine's own brand. */
  poweredBy: z.strictObject({ name: text, wordmark: image }).nullable(),
  /** "house": the icon files in src/app and public/icons. "own": the brand's set in public/icons/<id>/ (scripts/generate-brand-icons.ts). */
  icons: z.enum(["house", "own"]),
  palette: z.strictObject({ ink: hex, mineral: hex, paper: hex, muted: hex, accent: hex }),
  seo: seoState,
  navigation: z.strictObject({ main: z.array(navItem).min(1).max(8), tabs: z.array(navItem).min(1).max(5), footer: z.array(navItem).min(1).max(8) }),
  footer: z.strictObject({ place: text, descriptor: text }),
  shareCard: z.strictObject({ eyebrow: text, headline: lines(4), checkedLabel: text, slotLabel: text, alt: text }),
  llms: z.strictObject({ summary: text, facts: z.array(z.union([text, specFact])).min(1).max(12) }),
  /** The brand's house catalogue, or null when it has none. */
  catalogue: catalogueSchema.nullable(),
  pages: z.strictObject({ home: pageSchema, customize: pageSchema, studio: pageSchema, product: pageSchema, gallery: pageSchema }),
});
export type Brand = z.infer<typeof brandSchema>;
export type SeoConfig = Brand["seo"];

/**
 * Validates a brand definition and the cross-field rules a schema cannot express. Throws with every problem listed.
 * A brand module calls this at load, so an invalid brand fails the build.
 */
export function defineBrand(input: unknown): Brand {
  const parsed = brandSchema.safeParse(input);
  if (!parsed.success) throw new Error(`Invalid brand definition:\n${parsed.error.issues.map(issue => `  ${issue.path.join(".") || "(root)"}: ${issue.message}`).join("\n")}`);
  const brand = parsed.data, problems: string[] = [];
  for (const key of PAGE_KEYS) {
    const allowed = ALLOWED_SECTIONS[key], types = brand.pages[key].sections.map(section => section.type);
    for (const type of types) if (!allowed.includes(type)) problems.push(`pages.${key}: section "${type}" is not allowed on this page`);
    if (types.filter(type => OPENER_TYPES.includes(type)).length > 1) problems.push(`pages.${key}: only one opening section is allowed`);
    for (const type of new Set(types)) if (types.filter(other => other === type).length > 1) problems.push(`pages.${key}: section "${type}" appears more than once`);
  }
  const catalogue = brand.catalogue;
  if (catalogue) {
    const shelfKeys = catalogue.shelves.map(shelf => shelf.key), ids = catalogue.skins.map(part => part.id), versions = catalogue.drops.map(drop => drop.version);
    const repeated = (values: string[]) => values.filter((value, index) => values.indexOf(value) !== index);
    for (const key of repeated(shelfKeys)) problems.push(`catalogue.shelves: "${key}" appears more than once`);
    for (const id of repeated(ids)) problems.push(`catalogue.skins: part ${id} appears more than once`);
    for (const value of repeated(versions)) problems.push(`catalogue.drops: version ${value} appears more than once`);
    for (const part of catalogue.skins) {
      if (!shelfKeys.includes(part.shelf)) problems.push(`catalogue.skins.${part.id}: unknown shelf "${part.shelf}"`);
      // Every part must be accounted for by the drop log: added once, in its own version, and retired there if it says so.
      for (const [field, kind] of [["addedIn", "added"], ["retiredIn", "retired"]] as const) {
        const at = part[field]; if (at === undefined) continue;
        const drop = catalogue.drops.find(entry => entry.version === at);
        if (!drop?.lines.some(line => line.kind === kind && line.part === part.id)) problems.push(`catalogue.skins.${part.id}: ${field} ${at} has no matching "${kind}" line in the drop log`);
      }
    }
    for (const drop of catalogue.drops) for (const line of drop.lines) {
      if (line.kind === "note") continue;
      const part = catalogue.skins.find(entry => entry.id === line.part);
      if (!part) problems.push(`catalogue.drops.${drop.version}: unknown part ${line.part}`);
      else if ((line.kind === "added" ? part.addedIn : part.retiredIn) !== drop.version) problems.push(`catalogue.drops.${drop.version}: part ${line.part} is not ${line.kind} in this version`);
    }
  }
  for (const key of PAGE_KEYS) for (const section of brand.pages[key].sections) if (CATALOGUE_SECTION_TYPES.includes(section.type) && !catalogue) problems.push(`pages.${key}: section "${section.type}" needs a catalogue`);
  const opener = brand.pages.home.sections[0]?.type;
  if (!opener || !OPENER_TYPES.includes(opener)) problems.push("pages.home: the first section must be the hero");
  for (const type of ["how-it-works", "promise"] as const) if (!brand.pages.home.sections.some(section => section.type === type)) problems.push(`pages.home: the "${type}" section carries a required disclosure and cannot be left out`);
  if (brand.pages.home.title !== null) problems.push("pages.home: the home page uses the site default title, so its title must be null");
  for (const key of PAGE_KEYS) if (key !== "home" && brand.pages[key].title === null) problems.push(`pages.${key}: a title is required`);
  if (problems.length) throw new Error(`Invalid brand definition "${brand.id}":\n${problems.map(problem => `  ${problem}`).join("\n")}`);
  return Object.freeze(brand);
}
