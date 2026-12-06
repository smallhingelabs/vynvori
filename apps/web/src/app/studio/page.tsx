import type { Metadata } from "next";
import Image from "next/image";
import { activeBrand } from "@/brands";
import { HOUSE_ART } from "@/components/home/tee";
import { LinkButton } from "@/components/link-button";
import { Button } from "@/components/ui/button";
import { publicPageMetadata } from "@/lib/seo/metadata";
import { GOLDEN_SCREENS, SCENARIOS } from "@/studio/fixtures";
import { SimulationFrame } from "@/studio/frame";
import { EntryScreen } from "@/studio/screens/entry";
import { SimControls } from "@/studio/screens/sim-controls";
import "@/studio/screens/entry.css";
import "@/studio/screens/sim-controls.css";
import { studioMockSettings } from "@/studio/settings";
export const metadata: Metadata = publicPageMetadata("/studio");
// The M6a mock switch is read per request, so a build never freezes it open or closed. With the switch closed (every deployment) the page below is
// the same closed preview as before and its HTML is unchanged.
export const dynamic = "force-dynamic";

const Crops = () => <><i className="crop c1" aria-hidden="true" /><i className="crop c2" aria-hidden="true" /><i className="crop c3" aria-hidden="true" /><i className="crop c4" aria-hidden="true" /></>;

// ST-00. Closed (the default): the preview below. Open (M6A_STUDIO_MOCK, local and CI only): the simulated entry screen from the golden fixture.
export default function Studio() {
  const brand = activeBrand();
  if (!studioMockSettings(process.env, brand).open) return <ClosedPreview />;
  const shopHref = brand.navigation.main.find(item => item.label === "Shop")?.href;
  return <SimulationFrame controls={<SimControls mode="start" scenarios={SCENARIOS.map(({ id, title }) => ({ id, title }))} />}>
    <div className="studio-surface st-page"><EntryScreen screen={GOLDEN_SCREENS["ST-00"]!} shopHref={shopHref} /></div>
  </SimulationFrame>;
}

// Generation, briefs, sign-in and packages are all closed; the three studies below are house art, never generated output.
function ClosedPreview() {
  // The sample studies are always house art, never generated output. A brand with a catalogue shows its own prints.
  const prints = activeBrand().catalogue?.skins.filter(part => part.retiredIn === undefined).slice(-3).reverse() ?? null;
  const lead = prints?.[0];
  return <section className="studio-surface st-page">
    <div className="st-head">
      <div className="st-head-copy">
        <p className="meta">AI Design Studio · idea to wear</p>
        <h1 className="display d1">A COLLECTION<br />{" "}OF ONE.</h1>
        <p className="lede">No art yet? Describe it. Start with a point of view, shape an original world, then give it form on a garment or keep it as art.</p>
        <p id="studio-availability" className="notice">Studio entry preview. Brief drafting, sign-in, promotional eligibility and generation are unavailable. No AI credits are used.</p>
      </div>
      <figure className="st-hero dir-sheet"><Crops />
        {lead
          ? <Image className="on-black" src={lead.art.src} width={lead.art.width} height={lead.art.height} alt={`House print: ${lead.art.alt}`} sizes="(max-width: 1020px) 300px, 400px" priority />
          : <Image src="/assets/studio-sentinel-study.svg" width={900} height={1200} alt="Illustrative Midnight Sentinel: an ivory geometric helmet, crown and wings against black, with the words After Dark" priority />}
        <figcaption className="meta">{lead ? "House print · placeholder art" : "House study · illustrative artwork"}</figcaption>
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
      <ol className="st-dirs">{prints
        ? prints.map((part, index) => <li key={part.id} className="dir-sheet"><Crops /><Image className="on-black" src={part.art.src} width={part.art.width} height={part.art.height} alt={`House print: ${part.art.alt}`} sizes="(max-width: 720px) 30vw, 220px" /><p className="meta">Direction {index + 1}</p></li>)
        : HOUSE_ART.map((art, index) => <li key={art.src} className="dir-sheet"><Crops /><Image src={art.src} width={600} height={800} alt={`House study: ${art.name}`} /><p className="meta">Direction {index + 1}</p></li>)}</ol>
    </section>
    <div className="st-byo"><p className="meta">Already have art?</p><LinkButton href="/customize" outline>Bring Your Own Art</LinkButton></div>
  </section>;
}
