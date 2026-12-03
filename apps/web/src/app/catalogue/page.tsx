import Link from "next/link";
import { notFound } from "next/navigation";
import { activeBrand } from "@/brands";
import { FilterSheet } from "@/components/memeskins/filter-sheet";
import { FilterRail, PageHead, SkinTile } from "@/components/memeskins/parts";
import { Slot } from "@/components/sections/shared";
import { activeFilterCount, catalogueHref, currentVersion, filterSkins, inPrint, NO_FILTERS, parseFilters, retired, type Sort } from "@/lib/catalogue";
import { privatePageMetadata } from "@/lib/seo/metadata";

// The house catalogue of a brand that has one. Filters live in the URL query and are plain links, so every filtered view
// has an address and works without script. Preview only: nothing here prices, sizes, stocks or sells a part.
// Not indexed: registering catalogue routes as public is a decision for the SEO phase.
export const metadata = privatePageMetadata("Catalogue");

const SORT_LABEL: Record<Sort, string> = { new: "newest drop", no: "part number" };
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export default async function CataloguePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const catalogue = activeBrand().catalogue;
  if (!catalogue) notFound();
  const filters = parseFilters(catalogue, await searchParams), list = filterSkins(catalogue, filters), on = activeFilterCount(filters);
  return <div className="ms-wrap">
    <PageHead kicker={`Parts catalogue · v${currentVersion(catalogue)}`} title="Catalogue" aside={<p className="ms-mono muted">{inPrint(catalogue).length} in print · {retired(catalogue).length} retired · prices <Slot>not set</Slot></p>} />
    <div className="ms-cat">
      <aside className="ms-cat-rail" aria-label="Filter the catalogue"><FilterRail catalogue={catalogue} filters={filters} idPrefix="ms-rail" /></aside>
      <div className="ms-cat-main">
        <div className="ms-cat-bar">
          <p className="ms-mono" role="status">{plural(list.length, "part")}{on ? ` · ${plural(on, "filter")} on` : ""}</p>
          <p className="ms-mono ms-cat-sort"><span className="muted">sort</span>{(Object.keys(SORT_LABEL) as Sort[]).map(sort => <Link key={sort} href={catalogueHref({ ...filters, sort })} scroll={false} {...(filters.sort === sort ? { "aria-current": "true" as const } : {})}>{SORT_LABEL[sort]}</Link>)}</p>
        </div>
        {list.length
          ? <ul className="ms-grid">{list.map(part => <SkinTile key={part.id} catalogue={catalogue} part={part} />)}</ul>
          : <div className="ms-state"><h2 className="display d3">No passwords match.</h2><p>Try a less niche level, or another shelf.</p><Link className="button button-outline" href={catalogueHref({ ...NO_FILTERS, sort: filters.sort })} scroll={false}>Reset filters</Link></div>}
      </div>
    </div>
    <div className="ms-fbar">
      <FilterSheet label={on ? `Filter · ${on} on` : "Filter"} showLabel={`Show ${plural(list.length, "part")}`}><FilterRail catalogue={catalogue} filters={filters} idPrefix="ms-sheet" /></FilterSheet>
      {on ? <Link className="button" href={catalogueHref({ ...NO_FILTERS, sort: filters.sort })} scroll={false}>Reset</Link> : null}
    </div>
  </div>;
}
