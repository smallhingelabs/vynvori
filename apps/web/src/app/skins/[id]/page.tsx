import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { activeBrand } from "@/brands";
import { Explainer } from "@/components/memeskins/explainer";
import { Pips, SkinTile, Tag, teeLabel } from "@/components/memeskins/parts";
import { SkinGallery } from "@/components/memeskins/skin-gallery";
import { Slot } from "@/components/sections/shared";
import { catalogueHref, findSkin, neighbours, nicheLabel, NO_FILTERS, partNo, shelfName } from "@/lib/catalogue";
import { breadcrumbJsonLd, JsonLdScripts } from "@/lib/seo/json-ld";
import { privatePageMetadata, publicPageMetadata } from "@/lib/seo/metadata";
import { CATALOGUE_PATH, partTitle, skinPath } from "@/lib/seo/routes";

// One part of the house catalogue: pictures, the joke, the one-tap explainer and an honest spec sheet.
// Preview only. There is no price, size, stock, review or delivery promise here: each is a visible slot until it is
// verified (AGENTS.md rule 3), and the buy control is disabled. Paying never starts printing (rule 8).
type Params = { params: Promise<{ id: string }> };

export const dynamicParams = false;
export function generateStaticParams() { return (activeBrand().catalogue?.skins ?? []).map(part => ({ id: part.id })); }
export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const catalogue = activeBrand().catalogue, part = catalogue ? findSkin(catalogue, (await params).id) : undefined;
  if (!catalogue || !part) return privatePageMetadata("Part not found");
  // A part in print is a registered route behind the catalogue-public gate (closed). A retired part keeps its page for old
  // links but is never indexed: it is not for sale.
  return part.retiredIn === undefined ? publicPageMetadata(skinPath(part.id)) : privatePageMetadata(partTitle(activeBrand(), part.id));
}

export default async function SkinPage({ params }: Params) {
  const catalogue = activeBrand().catalogue, part = catalogue ? findSkin(catalogue, (await params).id) : undefined;
  if (!catalogue || !part) notFound();
  const no = partNo(catalogue, part), gone = part.retiredIn, more = neighbours(catalogue, part);
  const spec: [string, ReactNode][] = [
    ["Part", no], ["Blank", "black oversized tee"], ["Print", "DTF transfer, front"], ["Print zone", <Slot key="z">mm</Slot>], ["Fabric", <Slot key="f">GSM</Slot>],
    ["Fit", "oversized, dropped shoulder"], ["Printed in", "Dhaka"], ["Checked by", "a person"], ["Added in", `v${part.addedIn}`],
    ...(gone ? [["Retired in", `v${gone}`] as [string, ReactNode]] : []), ["Price", <Slot key="p">price</Slot>], ["Care", <Slot key="c">care instructions</Slot>],
  ];
  return <div className="ms-wrap">
    {/* Breadcrumb data only: the part has no verified offer, so no Product block (docs/technical/18). Nothing until a public origin is set. */}
    <JsonLdScripts blocks={[part.retiredIn === undefined ? breadcrumbJsonLd([{ name: activeBrand().name, path: "/" }, { name: "Catalogue", path: CATALOGUE_PATH }, { name: part.name, path: skinPath(part.id) }]) : null]} />
    <div className="ms-pdp">
      <SkinGallery art={part.art} partNo={no} label={teeLabel(part)} />
      <div className="ms-buy">
        <p className="ms-buy-meta meta"><span>{no}</span><Link className="muted ms-link" href={catalogueHref({ ...NO_FILTERS, shelf: part.shelf })}>{shelfName(catalogue, part.shelf)}</Link><span className="muted">added in v{part.addedIn}</span></p>
        <h1 className="display">{part.name}</h1>
        <p className="lede">{part.blurb}</p>
        <Explainer partNo={no} {...part.explain} />
        <p className="ms-niche-m ms-mono"><span className="muted">NICHE</span><Pips catalogue={catalogue} level={part.niche} /><span>{nicheLabel(catalogue, part.niche)}</span></p>
        {gone
          ? <>
            <p className="ms-mono"><s className="muted">retired in v{gone}</s> · <Link className="ms-link" href="/drops">see v{gone} in the drops log</Link></p>
            <button type="button" className="button ms-block" disabled>Retired in v{gone}. Not for sale.</button>
            <p><Link className="ms-link" href="/customize">Make your own instead <span aria-hidden="true">→</span></Link></p>
          </>
          : <>
            <p className="ms-price-row"><Slot>price</Slot></p>
            <p className="ms-mono ms-buy-size"><span className="ms-lbl">Size</span><Slot>size set, awaiting verified catalog</Slot><a className="ms-link" href="#fit">fit notes ↓</a></p>
            <button type="button" className="button ms-block" disabled aria-describedby="ms-buy-off">Purchasing unavailable</button>
            <p className="ms-mono muted" id="ms-buy-off">Private preview. Nothing can be added to a bag or ordered yet.</p>
          </>}
        <p className="ms-quiet ms-mono muted"><span>printed in Dhaka.</span><span>checked by a person.</span><span>paying does not start printing.</span></p>
      </div>
    </div>

    <div className="ms-pdp-more">
      <section aria-labelledby="ms-sp-h"><h2 className="display d3" id="ms-sp-h">Spec sheet</h2><dl className="ms-spec">{spec.map(([term, value]) => <div key={term}><dt>{term}</dt><dd>{value}</dd></div>)}</dl></section>
      <section aria-labelledby="ms-fit-h" id="fit"><h2 className="display d3" id="ms-fit-h">Fit notes</h2><ul className="ms-fit">
        <li><span className="ms-fit-k is-buff">+ BUFF</span><b>Chest: wider than a regular tee by <Slot>cm</Slot>.</b><p className="muted">In plain words: roomy on purpose.</p></li>
        <li><span className="ms-fit-k is-buff">+ BUFF</span><b>Shoulders: dropped.</b><p className="muted">In plain words: the seam sits below your shoulder.</p></li>
        <li><span className="ms-fit-k">− NERF</span><b>Size chart: not measured yet.</b><p className="muted">In plain words: the numbers arrive when the supplier’s measurements are checked.</p></li>
      </ul></section>
      <section className="ms-wide" aria-labelledby="ms-ph-h"><h2 className="display d3" id="ms-ph-h">Real prints</h2>
        <div className="ms-photos">{["The ink, close", "On a person", "After a wash"].map(name => <div key={name} className="ms-ph"><span className="meta">{name}</span><Slot>photo</Slot></div>)}</div>
        <p className="ms-mono muted ms-photos-note">No mockups and no AI models here. These fill in when real shirts exist.</p>
      </section>
      <section aria-labelledby="ms-rv-h"><h2 className="display d3" id="ms-rv-h">Reviews</h2><p><b>No reviews yet.</b></p><p className="muted">Nothing has shipped, so there is nothing to show. We don’t write our own.</p></section>
      <section aria-labelledby="ms-dl-h"><h2 className="display d3" id="ms-dl-h">Boring stuff</h2><dl className="ms-spec">
        <div><dt>Delivery</dt><dd><Slot>where and how long</Slot></dd></div><div><dt>Returns</dt><dd><Slot>policy</Slot></dd></div><div><dt>Duties</dt><dd><Slot>wording</Slot></dd></div>
      </dl></section>
    </div>

    {more.length ? <section className="ms-more" aria-labelledby="ms-mo-h">
      <header className="ms-sec-head"><h2 className="display d3" id="ms-mo-h">Next to it on the shelf</h2><Link className="ms-link meta" href={catalogueHref({ ...NO_FILTERS, shelf: part.shelf })}>{shelfName(catalogue, part.shelf)} <Tag>{catalogue.shelfTag}</Tag> <span aria-hidden="true">→</span></Link></header>
      <ul className="ms-grid ms-grid-b">{more.map(other => <SkinTile key={other.id} catalogue={catalogue} part={other} />)}</ul>
    </section> : null}
  </div>;
}
