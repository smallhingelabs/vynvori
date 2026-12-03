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

## Adding a section type
1. Add its schema to `schema.ts` and to `sectionSchema` and `SECTION_TYPES`.
2. Add its renderer in `components/sections/home.tsx`. The `switch` in `Sections` is exhaustive, so the type check fails until you do.
3. Allow it on a page in `ALLOWED_SECTIONS`.

## Adding a brand
Copy `vynvori.ts`, change the copy, register it in `BRANDS`. Keep `seo` closed (`origin: null`, `launchApproved: false`).
`tests/brands.test.ts` and `tests/seo.test.ts` then cover it automatically. Logo geometry (`components/home/symbol.tsx`),
house art and CSS tokens are still VYNVORI's: a second brand needs those made brand-selectable first.

## Swapping in a CMS later
Replace the body of `getContent` with a fetch at build or revalidation time and parse the result with `pageSchema`. No
component changes. Triggers for doing so are in `strategy/cms-decision.md`.
