import type { Metadata } from "next";
import Link from "next/link";
import { activeBrand } from "@/brands";
import { Tee } from "@/components/home/tee";
import { PartsTee } from "@/components/memeskins/parts-tee";

// 404 in the Missing Piece look: the shirt is there, the print slot is empty, and the diamond hovers where the page should be.
// Next.js serves this with status 404 and a noindex robots tag. The heading text is what scripts/browser-web.mjs checks.
export const metadata: Metadata = { title: "Page not found" };
export default function NotFound() {
  // The password-catalogue look: the same heading, an empty shirt outline, and the catalogue as the way back.
  if (activeBrand().look === "password-catalogue") return <section className="nf-page" aria-labelledby="nf-h">
    <div className="nf-copy">
      <p className="meta">404 · Part not found</p>
      <h1 className="display d2" id="nf-h">THIS PAGE IS NOT HERE.</h1>
      <p className="lede">The link may be old, or the page never existed. If it was a shirt, its joke may have died. The log says which.</p>
      <div className="cta-row"><Link className="button button-primary btn-lg" href="/catalogue">Browse the catalogue</Link><Link className="ms-link" href="/drops">Check the drops log</Link></div>
    </div>
    <div className="nf-fig"><PartsTee outline label="An empty shirt outline, drawn with a dashed line" /></div>
  </section>;
  return <section className="nf-page" aria-labelledby="nf-h">
    <div className="nf-copy">
      <p className="meta">404 · Missing piece</p>
      <h1 className="display d2" id="nf-h">THIS PAGE IS NOT HERE.</h1>
      <p className="lede">The link may be old, or the page never existed. The piece you came for might not exist yet either. You could make it.</p>
      <div className="cta-row"><Link className="button button-primary btn-lg" href="/customize">Start designing</Link><Link className="text-link" href="/">Back to the home page</Link></div>
    </div>
    <div className="nf-fig">
      <Tee zone="line" label="Black oversized T-shirt, front, with an empty print zone" overlay={<svg className="nf-piece" viewBox="0 0 260 260" aria-hidden="true"><path d="M130 0 L260 130 L130 260 L0 130 Z" /></svg>} />
    </div>
  </section>;
}
