# Brands and content

One deploy serves one brand. `BRAND` (environment variable, read once per process) names it; unset means `vynvori`, any
other value must be registered in `index.ts` or the app refuses to start (fail closed). A second brand is a second deploy
with its own domain, search state and secrets. No brand is chosen from the request host.

| File | What it holds |
|---|---|
| `schema.ts` | Zod schemas for the brand and for each page section, plus `defineBrand()` for the rules a schema cannot express. Strict: unknown keys fail. |
| `<brand>.ts` | One brand: name, palette, **its own search state** (`seo`), navigation, share card, llms.txt summary, and per-page copy with the ordered section list. Calls `defineBrand()` at load, so a bad brand fails the build. |
| `index.ts` | The registry, `resolveBrand()`, `activeBrand()` and **`getContent(brand, page)`**, the only way components read marketing copy and sections. |

Not here, on purpose (`src/lib/spec-copy.ts` and the section renderers): proof, human-check and returns promises,
private-preview and state notices, rights wording, quote and checkout terms. Content picks where these appear and can
never reword them. `how-it-works` and `promise` sections take no copy at all, and `promise` plus `how-it-works` cannot be
left out of the home page.

## Looks
A brand names its `look`. The look decides the stylesheet scope (`<html data-brand="…">`), the header and footer, and how the
two disclosure sections are drawn. Two exist:

| Look | Brand | Where it lives |
|---|---|---|
| `missing-piece` | vynvori | `app/globals.css`, `app/missing-piece.css`, `components/sections/home.tsx` |
| `password-catalogue` | memeskins | `app/memeskins.css` (every rule scoped to `html[data-brand="memeskins"]` or an `ms-` class; `tests/memeskins.test.ts` enforces it), `components/sections/password.tsx`, `components/memeskins/` |

Shared screens (editor, studio, proof, bag, account) read the role variables (`--surface`, `--foreground`, `--accent` and the
rest); a look points those at its own palette and fonts. `poweredBy` is the engine credit a satellite brand shows in its footer.

## Fonts
next/font preloads every font the root layout can reach, so a brand's fonts live in `src/brand-fonts/<brand id>.ts`, not in
the layout. The layout imports the bare specifier `brand-fonts`; `next.config.mjs` aliases it (webpack and Turbopack) to the
module of the `BRAND` being built, or to `vynvori.ts` when the brand has none. A deploy therefore bundles and preloads only
its own fonts. Each module exports `fontClassName` (the class names for `<html>`); `tests/brand-fonts.test.ts` requires one
module per registered brand. Declare a brand's font variables there and point its stylesheet at them.

## House catalogue
A brand may carry a `catalogue`: numbered parts on shelves, four niche levels and versioned drops (patch notes). It is display
content for the preview and has no field for a price, a size, stock or a date; the pages show those as slots. `defineBrand`
checks that every part sits on a known shelf and that each `addedIn` and `retiredIn` matches a line in that drop. The routes
`/catalogue`, `/skins/[id]` and `/drops` exist only for a brand with a catalogue (404 otherwise). They are registered search routes
behind their own gate, `seo.cataloguePublic`, which ships `false` and is the founder's separate decision: with it closed they are
noindex and absent from the sitemap and llms.txt even after indexing opens. Once open, parts in print are listed; retired parts and
filtered or re-sorted catalogue views are never indexed. The catalogue's search copy is `catalogue.meta`; a part's comes from the part.
Commerce stays with Medusa: when selling opens, prices, variants and stock come from there, never from this file.

## Adding a section type
1. Add its schema to `schema.ts` and to `sectionSchema` and `SECTION_TYPES`.
2. Add its renderer in `components/sections/home.tsx`. The `switch` in `Sections` is exhaustive, so the type check fails until you do.
3. Allow it on a page in `ALLOWED_SECTIONS`.

## Adding a brand
Copy `vynvori.ts`, change the copy, register it in `BRANDS`. Keep `seo` closed (`origin: null`, `launchApproved: false`, `cataloguePublic: false`).
`tests/brands.test.ts` and `tests/seo.test.ts` then cover it automatically. Pick a `look` (or add one, see above) and add `src/brand-fonts/<id>.ts` (see Fonts).
A brand says whether it uses the house icon files (`icons: "house"`: `app/favicon.ico`, `icon.svg`, `apple-icon.png`,
`public/icons`) or its own set (`icons: "own"`: `public/icons/<id>/`, written by `scripts/generate-brand-icons.ts` and served
at the standard icon URLs by the rewrites in `next.config.mjs`). The share card (`lib/seo/share-card.tsx`), the 404 page, the
empty bag and the studio's sample studies follow the brand's look or catalogue. The error page is shared and names no brand.

## Swapping in a CMS later
Replace the body of `getContent` with a fetch at build or revalidation time and parse the result with `pageSchema`. No
component changes. Triggers for doing so are in `strategy/cms-decision.md`.
