import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ProductGallery } from "@/components/product-gallery";
import { Button } from "@/components/ui/button";
import { breadcrumbJsonLd, JsonLdScripts, productJsonLd } from "@/lib/seo/json-ld";
import { publicPageMetadata, routeDescription } from "@/lib/seo/metadata";
import { routeFor } from "@/lib/seo/routes";
const PATH = "/products/black-oversized-tshirt";
// Not indexed until a verified Medusa price and availability exist (docs/technical/25); see src/lib/seo/routes.ts.
export const metadata: Metadata = publicPageMetadata(PATH);
// Only the handle listed here exists. With dynamicParams off, an unknown handle takes the normal not-found path and is answered
// server-side with HTTP 404 and the branded page. Left on, Next streams its bare error shell and only the browser, after
// hydration, swaps in the branded 404 (a raw fetch, a crawler or a link checker never sees it).
export const dynamicParams = false;
export function generateStaticParams() { return [{ handle: "black-oversized-tshirt" }]; }

// Missing values stay visible as slots (AGENTS.md: no invented prices, sizes, measurements or delivery terms).
function Slot({ children }: { children: string }) {
  return <span className="slot">[ {children} ]<span className="sr-only"> not set yet</span></span>;
}

export default async function Product({ params }: { params: Promise<{ handle: string }> }) {
  const { handle } = await params;
  if (handle !== "black-oversized-tshirt") notFound();
  // SLOT: verified offer. No Medusa price or availability is verified, so the offer is null and no Product data is emitted.
  const product = productJsonLd({ path: PATH, name: routeFor(PATH).title ?? "", description: routeDescription(PATH), image: "/assets/blank-garment.png" }, null);
  return <section className="pdp" aria-labelledby="pdp-h">
    <JsonLdScripts blocks={[product, breadcrumbJsonLd([{ name: "Home", path: "/" }, { name: routeFor(PATH).title ?? "", path: PATH }])]} />
    <ProductGallery />
    <div className="pdp-info">
      <p className="meta">The blank <span className="slot-tag">Illustrative garment</span></p>
      <h1 className="display d2" id="pdp-h">The black<br />{" "}canvas.</h1>
      <p className="pdp-line"><Slot>price</Slot><span className="meta muted">Black oversized tee · front or back print</span></p>
      <p className="lede">One shirt, made to carry your art. Checked by a person in Dhaka before it ships.</p>
      <div className="pdp-sizes"><p className="meta">Size</p><p><Slot>size set, awaiting verified catalog</Slot></p></div>
      <div className="pdp-actions">
        <Button disabled aria-describedby="purchase-status" className="btn-lg">Purchasing unavailable</Button>
        <Link className="button button-outline btn-lg" href="/customize">Put your own art on it</Link>
      </div>
      <p className="meta muted" id="purchase-status">Private preview. No checkout is connected. No stock or delivery promise is made.</p>
      <div className="pdp-details">
        <details><summary>Size and fit</summary><p>Oversized with a dropped shoulder. Chest and length per size are not confirmed yet: <Slot>size chart</Slot></p></details>
        <details><summary>Fabric and print</summary><p>DTF transfer, front or back. Fabric weight and composition await supplier verification: <Slot>fabric</Slot></p></details>
        <details><summary>Delivery and duties</summary><p>United States and Australia first. Rates, regions and delivery times are not confirmed: <Slot>rates</Slot></p></details>
        <details><summary>If something is wrong</summary><p>You approve a proof before anything is made, and a person checks every print against it. Custom pieces can&apos;t come back for a change of mind; if the mistake is ours, the reprint is too. <Slot>policy text</Slot></p></details>
      </div>
    </div>
  </section>;
}
