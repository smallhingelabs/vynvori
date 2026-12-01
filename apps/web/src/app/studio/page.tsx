import type { Metadata } from "next";
import Image from "next/image";
import { HOUSE_ART } from "@/components/home/tee";
import { LinkButton } from "@/components/link-button";
import { Button } from "@/components/ui/button";
import { publicPageMetadata } from "@/lib/seo/metadata";
export const metadata: Metadata = publicPageMetadata("/studio");

const Crops = () => <><i className="crop c1" aria-hidden="true" /><i className="crop c2" aria-hidden="true" /><i className="crop c3" aria-hidden="true" /><i className="crop c4" aria-hidden="true" /></>;

// ST entry. Generation, briefs, sign-in and packages are all closed; the three studies below are house art, never generated output.
export default function Studio() {
  return <section className="studio-surface st-page">
    <div className="st-head">
      <div className="st-head-copy">
        <p className="meta">AI Design Studio · idea to wear</p>
        <h1 className="display d1">A COLLECTION<br />{" "}OF ONE.</h1>
        <p className="lede">No art yet? Describe it. Start with a point of view, shape an original world, then give it form on a garment or keep it as art.</p>
        <p id="studio-availability" className="notice">Studio entry preview. Brief drafting, sign-in, promotional eligibility and generation are unavailable. No AI credits are used.</p>
      </div>
      <figure className="st-hero dir-sheet"><Crops />
        <Image src="/assets/studio-sentinel-study.svg" width={900} height={1200} alt="Illustrative Midnight Sentinel: an ivory geometric helmet, crown and wings against black, with the words After Dark" priority />
        <figcaption className="meta">House study · illustrative artwork</figcaption>
      </figure>
    </div>
    <div className="st-modes">
      <article className="st-mode"><p className="meta">01 · Guided</p><h2 className="display d3">Guide Me</h2><p>A visual brief, one considered choice at a time. Good when you know the feeling, not the picture.</p><Button variant="outline" disabled aria-describedby="studio-availability">Guide Me — coming later</Button></article>
      <article className="st-mode"><p className="meta">02 · Freeform</p><h2 className="display d3">Create Freely</h2><p>Your words. Your references. An open beginning.</p><Button variant="outline" disabled aria-describedby="studio-availability">Create Freely — coming later</Button></article>
    </div>
    <section className="st-how" aria-labelledby="st-how">
      <div className="st-how-copy">
        <h2 className="meta" id="st-how">How a run will work</h2>
        <p className="lede">You get three directions. Pick one and it goes on the shirt, then into the same editor and proof as your own art.</p>
        <p><span className="slot-tag">Sample studies, not generated</span></p>
      </div>
      <ol className="st-dirs">{HOUSE_ART.map((art, index) => <li key={art.src} className="dir-sheet"><Crops /><Image src={art.src} width={600} height={800} alt={`House study: ${art.name}`} /><p className="meta">Direction {index + 1}</p></li>)}</ol>
    </section>
    <div className="st-byo"><p className="meta">Already have art?</p><LinkButton href="/customize" outline>Bring Your Own Art</LinkButton></div>
  </section>;
}
